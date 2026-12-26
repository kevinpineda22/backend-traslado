-- ---------------------------------------------------------------------------
-- ROLLBACK de la 070: restaura traslados_reactivar_parte_cerrada tal como la dejó la 056 y elimina
-- traslados_cerrar_grupo_si_terminado (el backend deja entonces de cerrar grupos automáticamente).
-- No toca datos: los grupos ya reabiertos y las partes ya movidas quedan como están.
-- Se aplica ENTERO en el SQL Editor de Supabase.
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
    RAISE EXCEPTION 'ROLLBACK 070 requiere la 056 (Cerrar traslado)';
  END IF;
  IF to_regclass('public.idx_grupos_abierto_unico') IS NULL THEN
    RAISE EXCEPTION 'ROLLBACK 070 requiere la 046 (un solo grupo abierto por ruta)';
  END IF;
  IF to_regprocedure('traslados_item_sin_tocar(numeric, text, boolean)') IS NULL THEN
    RAISE EXCEPTION 'ROLLBACK 070 requiere la 047 (traslados_item_sin_tocar no existe)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
                    AND column_name = 'parte_num') THEN
    RAISE EXCEPTION 'ROLLBACK 070 requiere la 032 (traslados_despachos.parte_num no existe)';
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
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;
  IF p_admin IS NULL OR btrim(p_admin) = '' THEN RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO'; END IF;

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_NO_EXISTE'; END IF;
  IF v_grupo.estado <> 'abierto' THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_CERRADO'; END IF;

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
         disponible_at = now()
   WHERE id = p_parte
  RETURNING * INTO v_cab;

  RETURN jsonb_build_object(
    'parte_id', p_parte,
    'estado', v_cab.estado,
    'inactivo', v_cab.inactivo,
    'devueltos_a_cola', v_devueltos,
    'despacho', to_jsonb(v_cab)
  );
END
$$;

DROP FUNCTION IF EXISTS traslados_cerrar_grupo_si_terminado(uuid);

REVOKE ALL ON FUNCTION traslados_reactivar_parte_cerrada(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_reactivar_parte_cerrada(uuid, uuid, text) TO service_role;

-- PostgREST cachea el esquema. La notificación se entrega al confirmar la transacción.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ─── Verificación (después del COMMIT: es la sentencia cuyo resultado muestra el Editor) ───
-- Esperado: funcion_esperada_1 = 1 · reabre_o_mueve_esperado_false = false · ejecutables_por_anon_esperadas_0 = 0

SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_reactivar_parte_cerrada') AS funcion_esperada_1,
  pg_get_functiondef('traslados_reactivar_parte_cerrada(uuid, uuid, text)'::regprocedure)
    ~ 'movido_a_grupo'                                                             AS reabre_o_mueve_esperado_false,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_reactivar_parte_cerrada'
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                        AS ejecutables_por_anon_esperadas_0;
