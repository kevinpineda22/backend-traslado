-- ---------------------------------------------------------------------------
-- 070 — «Reactivar» una parte congelada cuando su grupo ya se cerró
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  REQUIERE LA 056 (y con ella 046 y 047). Una guarda dentro de la          ║
-- ║  transacción ABORTA si falta algo. Se aplica ENTERO en el SQL Editor de   ║
-- ║  Supabase; después se corre sql/tests/070_reactivar_checks.sql (debe      ║
-- ║  terminar en "TODOS OK"). Es idempotente. Rollback: sql/070_rollback.sql. ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
-- Una parte congelada por «Cerrar traslado» ya no mantiene abierto su grupo (se cierra solo al
-- terminar las demás). La 056 rechazaba reactivarla con TRASLADOS_GRUPO_CERRADO y «Reprogramar
-- parte» (059/065) excluye las partes inactivas: quedaba sin salida.
--
-- QUÉ CAMBIA
-- 1. traslados_reactivar_parte_cerrada (misma firma).
-- Grupo destino, con la regla de la 059:
--   a) grupo abierto: igual que antes;
--   b) cerrado y con OTRO grupo abierto en la ruta (origen, destino): la parte se mueve a ese grupo
--      (grupo_id, parte_num = mayor del destino + 1 y publicado_at = ahora, para que las vistas la
--      numeren al final; si ya había empezado a recolectarse, sale de la mediana «Esperando
--      despachador» porque ese hito queda cruzado); el grupo origen sigue cerrado;
--   c) cerrado y sin otro abierto: se reabre (estado 'abierto', cerrado_at NULL). Si otro admin abre
--      uno justo en ese instante (23505) -> TRASLADOS_GRUPO_REABRIR_CONFLICTO (reintentar cae en b).
-- La respuesta agrega grupo_id (final), grupo_reabierto y movido_a_grupo.
--
-- ORDEN DE LOCKS (el de la 059): advisory del grupo origen, su fila, la fila de la parte y, si el
-- destino es otro grupo, su advisory y su fila. Solo se toman dos locks partiendo de un grupo
-- cerrado: no hay ciclo posible.
--
-- 2. traslados_cerrar_grupo_si_terminado(p_grupo) -> {cerrado} (nueva). El cierre automático del
-- backend leía las partes sin lock: podía cerrar un grupo recién reactivado y dejar una parte viva
-- sin salida. Ahora reevalúa y cierra bajo el lock del grupo. APLICAR ANTES de desplegar el backend:
-- sin esta función el backend no cierra ningún grupo automáticamente.
--
-- CONCURRENCIA: el archivo de checks usa una sola sesión y no la cubre. TRASLADOS_ESTADO_CAMBIADO se
-- verificó en un PostgreSQL 16 local con esquema mínimo, con dos sesiones: (1) la sesión A toma el
-- advisory lock del grupo destino abierto, lo marca 'cerrado' y espera 3 s antes de confirmar;
-- (2) la sesión B reactiva una parte congelada de un grupo cerrado de la misma ruta, queda esperando
-- ese lock y, al confirmar A, falla con TRASLADOS_ESTADO_CAMBIADO sin escribir nada.
--
-- SEGURIDAD: SECURITY DEFINER + search_path fijo; EXECUTE solo para service_role.
-- ---------------------------------------------------------------------------

BEGIN;
SET LOCAL lock_timeout = '3s';

-- Guarda de instalación (dentro de la transacción: si falla no se aplica nada).
DO $$
BEGIN
  IF to_regprocedure('traslados_reactivar_parte_cerrada(uuid, uuid, text)') IS NULL
     OR (SELECT COUNT(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
            AND column_name IN ('cerrado_sin_recolectar_por', 'cerrado_sin_recolectar_at')) <> 2 THEN
    RAISE EXCEPTION '070 requiere la 056 (Cerrar traslado)';
  END IF;
  IF to_regclass('public.idx_grupos_abierto_unico') IS NULL THEN
    RAISE EXCEPTION '070 requiere la 046 (un solo grupo abierto por ruta)';
  END IF;
  IF to_regprocedure('traslados_item_sin_tocar(numeric, text, boolean)') IS NULL THEN
    RAISE EXCEPTION '070 requiere la 047 (traslados_item_sin_tocar no existe)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
                    AND column_name = 'parte_num') THEN
    RAISE EXCEPTION '070 requiere la 032 (traslados_despachos.parte_num no existe)';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION traslados_reactivar_parte_cerrada(
  p_grupo  uuid,
  p_parte  uuid,
  p_admin  text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_grupo      traslados_grupos%ROWTYPE;
  v_cab        traslados_despachos%ROWTYPE;
  v_devueltos  integer;
  v_gdst       traslados_grupos%ROWTYPE;
  v_reabierto  boolean := false;
  v_movido     boolean := false;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;
  IF p_admin IS NULL OR btrim(p_admin) = '' THEN RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO'; END IF;

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_NO_EXISTE'; END IF;

  SELECT * INTO v_cab FROM traslados_despachos WHERE id = p_parte FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;
  IF v_cab.grupo_id IS DISTINCT FROM p_grupo THEN RAISE EXCEPTION 'TRASLADOS_PARTE_OTRO_GRUPO'; END IF;

  -- Solo se reactiva lo que esta función congeló: inactiva, con el marcador y sin haber avanzado.
  IF v_cab.inactivo IS NOT TRUE
     OR v_cab.cerrado_sin_recolectar_por IS NULL
     OR v_cab.estado NOT IN ('Creado', 'En_recoleccion') THEN
    RAISE EXCEPTION 'TRASLADOS_NO_REACTIVABLE';
  END IF;

  -- Con algún renglón recolectado nunca debió congelarse; si aparece, no se toca.
  IF EXISTS (SELECT 1 FROM traslados_items i
              WHERE i.despacho_id = p_parte
                AND NOT traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)
                AND i.motivo IS DISTINCT FROM 'cerrado_sin_recolectar') THEN
    RAISE EXCEPTION 'TRASLADOS_NO_REACTIVABLE';
  END IF;

  -- Grupo destino (misma regla y mismo orden de locks que la 059): el propio si está abierto; si no,
  -- el abierto de la ruta (otro lock, siempre DESPUÉS del origen); si no hay, se reabre el propio.
  IF v_grupo.estado = 'abierto' THEN
    v_gdst := v_grupo;
  ELSE
    SELECT * INTO v_gdst FROM traslados_grupos g
     WHERE g.id <> v_grupo.id AND g.estado = 'abierto'
       AND g.origen = v_grupo.origen AND g.destino = v_grupo.destino;
    IF FOUND THEN
      PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || v_gdst.id));
      SELECT * INTO v_gdst FROM traslados_grupos g WHERE g.id = v_gdst.id FOR UPDATE;
      -- Re-verificación bajo el lock: si se cerró mientras esperábamos, se aborta (reintentar es seguro).
      IF v_gdst.estado <> 'abierto' THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;
      v_movido := true;
    ELSE
      v_gdst := v_grupo;
      BEGIN
        UPDATE traslados_grupos SET estado = 'abierto', cerrado_at = NULL WHERE id = v_grupo.id;
      EXCEPTION WHEN unique_violation THEN
        -- Otro admin abrió un grupo en la misma ruta entre la búsqueda y la reapertura (23505).
        RAISE EXCEPTION 'TRASLADOS_GRUPO_REABRIR_CONFLICTO';
      END;
      v_reabierto := true;
    END IF;
  END IF;

  -- Los renglones vuelven a la cola, sin dueño y sin tocar.
  UPDATE traslados_items
     SET motivo = NULL,
         motivo_nota = NULL,
         cantidad_despachador = NULL,
         agotado = false,
         asignado_a = NULL,
         asignado_at = NULL,
         recolectado_por = NULL
   WHERE despacho_id = p_parte
     AND motivo = 'cerrado_sin_recolectar';
  GET DIAGNOSTICS v_devueltos = ROW_COUNT;

  UPDATE traslados_despachos
     SET inactivo = false,
         inactivo_at = NULL,
         inactivo_motivo = NULL,
         cerrado_sin_recolectar_por = NULL,
         cerrado_sin_recolectar_at = NULL,
         disponible_at = now(),
         grupo_id = v_gdst.id,
         -- Movida = republicada en el destino: las vistas numeran por publicado_at y debe quedar ÚLTIMA,
         -- sin renumerar las partes que ya están ahí.
         publicado_at = CASE WHEN v_movido THEN clock_timestamp() ELSE publicado_at END,
         -- Al cambiar de grupo toma el número siguiente del destino (como la parte nueva de la 059).
         parte_num = CASE WHEN v_movido
                          THEN (SELECT COALESCE(MAX(COALESCE(x.parte_num, 1)), 1) + 1
                                  FROM traslados_despachos x WHERE x.grupo_id = v_gdst.id)
                          ELSE parte_num END
   WHERE id = p_parte
  RETURNING * INTO v_cab;

  RETURN jsonb_build_object(
    'parte_id', p_parte,
    'estado', v_cab.estado,
    'inactivo', v_cab.inactivo,
    'devueltos_a_cola', v_devueltos,
    'grupo_id', v_gdst.id,
    'grupo_reabierto', v_reabierto,
    'movido_a_grupo', v_movido,
    'despacho', to_jsonb(v_cab)
  );
END
$$;

-- ─── Cierre automático del grupo, bajo el mismo lock ────────────────────────

CREATE OR REPLACE FUNCTION traslados_cerrar_grupo_si_terminado(
  p_grupo  uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_grupo  traslados_grupos%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo FOR UPDATE;
  IF NOT FOUND OR v_grupo.estado <> 'abierto' THEN
    RETURN jsonb_build_object('cerrado', false);
  END IF;

  -- Misma regla que grupoTerminado (grupos.service.js), evaluada bajo el lock: al menos una parte
  -- publicada y todas terminales o congeladas (056).
  IF NOT EXISTS (SELECT 1 FROM traslados_despachos d
                  WHERE d.grupo_id = p_grupo AND d.estado <> 'Borrador')
     OR EXISTS (SELECT 1 FROM traslados_despachos d
                 WHERE d.grupo_id = p_grupo AND d.estado <> 'Borrador'
                   AND d.estado NOT IN ('Recolectado', 'En_recepcion', 'Auditado', 'Rechazado',
                                        'Recibido_con_inconsistencia')
                   AND NOT (d.inactivo IS TRUE AND d.cerrado_sin_recolectar_at IS NOT NULL)) THEN
    RETURN jsonb_build_object('cerrado', false);
  END IF;

  UPDATE traslados_grupos SET estado = 'cerrado', cerrado_at = now() WHERE id = p_grupo;
  RETURN jsonb_build_object('cerrado', true);
END
$$;

REVOKE ALL ON FUNCTION traslados_cerrar_grupo_si_terminado(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_cerrar_grupo_si_terminado(uuid) TO service_role;

REVOKE ALL ON FUNCTION traslados_reactivar_parte_cerrada(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_reactivar_parte_cerrada(uuid, uuid, text) TO service_role;

-- PostgREST cachea el esquema. La notificación se entrega al confirmar la transacción.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ─── Verificación (después del COMMIT: es la sentencia cuyo resultado muestra el Editor) ───
-- Esperado: funcion_esperada_1 = 1 · cierre_esperado_1 = 1 · reabre_o_mueve_esperado_true = true · ejecutables_por_anon_esperadas_0 = 0

SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_reactivar_parte_cerrada') AS funcion_esperada_1,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_cerrar_grupo_si_terminado') AS cierre_esperado_1,
  pg_get_functiondef('traslados_reactivar_parte_cerrada(uuid, uuid, text)'::regprocedure)
    ~ 'movido_a_grupo'                                                             AS reabre_o_mueve_esperado_true,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_reactivar_parte_cerrada'
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                        AS ejecutables_por_anon_esperadas_0;
