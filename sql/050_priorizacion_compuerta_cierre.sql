DO $$
BEGIN
  IF to_regclass('public.traslados_cierre_fallos') IS NULL THEN
    RAISE EXCEPTION '050 requiere la 049 (traslados_cierre_fallos no existe)';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 050 — Priorización de Llano: compuerta atómica de cierre de una parte
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  REQUIERE LA 049 YA APLICADA. Lo primero que corre (arriba, antes del     ║
-- ║  BEGIN) es una guarda que ABORTA con un error claro si no existe          ║
-- ║  traslados_cierre_fallos. Se aplica ENTERO, una vez, en el SQL Editor     ║
-- ║  de Supabase; después se corre sql/tests/050_compuerta_cierre_checks.sql  ║
-- ║  (debe terminar en "TODOS OK"). Es idempotente (CREATE OR REPLACE).       ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
-- Hoy el backend lee los renglones y las sesiones, decide en JS que una parte está "resuelta"
-- (sin cola y sin dueños bloqueantes) y recién después hace UPDATE estado='Pendiente_carga'. Entre
-- la lectura y el UPDATE puede entrar un `liberar` (devuelve renglones a la cola) y la parte se
-- cierra con cola adentro. Acá la verificación y la escritura son UNA transacción bajo el lock
-- por grupo de la 047.
--
-- QUÉ AGREGA
--   traslados_resolucion_parte(p_grupo, p_parte) -> (en_cola, bloqueantes, total)
--       Helper de SOLO LECTURA (STABLE), espejo de `calcularResolucion` / `estadoPorUsuario` (JS):
--         · última sesión por usuario normalizado (trim + minúsculas): ORDER BY abierta_at DESC y,
--           ante un empate exacto, cerrada_at DESC NULLS FIRST (la sesión abierta, `activa`, gana);
--         · solo cuentan los renglones SIN TOCAR (traslados_item_sin_tocar, el predicado de la 047);
--         · sin dueño (NULL o '', regla X0) = en la cola; con dueño bloquea salvo que la última
--           sesión del dueño sea 'terminada' o 'liberada'; un dueño SIN sesión conocida bloquea;
--         · una parte sin renglones está resuelta (0, 0, 0).
--       El literal ('terminada', 'liberada') es el mismo que ESTADOS_NO_BLOQUEANTES de
--       src/services/priorizacionResolucion.js: un test estático los compara.
--   traslados_cerrar_parte_resuelta(p_grupo, p_parte) -> jsonb { despacho: <fila completa> }
--       1. lock por grupo (PRIMERA sentencia; el mismo de la 047) y rechazo del grupo NULL;
--       2. la fila de la parte FOR UPDATE (NO se bloquea ningún renglón: bloquear renglones aquí
--          podría cruzarse con los UPDATE sin lock del picker y dar deadlock);
--       3. TRASLADOS_PARTE_NO_EXISTE si no existe; TRASLADOS_ESTADO_CAMBIADO si es de otro grupo,
--          está inactiva o ya no está En_recoleccion (una sola "carrera", spec G2.4);
--       4. TRASLADOS_PARTE_SIN_RESOLVER si queda cola o algún dueño bloqueante;
--       5. UPDATE estado='Pendiente_carga', updated_at y recoleccion_finalizada_at con el MISMO
--          reloj (clock_timestamp), condicionado a estado='En_recoleccion': lo mismo que escribe
--          `Despacho.model.updateStatus` para esta transición. (El trigger set_updated_at_despachos
--          pisa updated_at con now(), igual que hoy);
--       6. borra el fallo de cierre de la parte (traslados_cierre_fallos) en la MISMA transacción;
--       7. devuelve la fila completa (to_jsonb) con las mismas columnas que el `.select()` del UPDATE.
--
-- GARANTÍA Y RESIDUAL (spec G2.5, ACEPTADO)
--   · Garantizado: ningún reclamar / liberar / terminar / mover-a-continuación (todos toman el
--     lock del grupo) puede dejar renglones en la cola de una parte que esta función cerró.
--   · RESIDUAL: una escritura del picker SIN lock (POST /recolectar, que resetea un renglón
--     contado a 0) que caiga entre la lectura y la escritura de la compuerta NO está cubierta: la
--     función no toma locks de renglones a propósito (deadlock con esas escrituras). Es la ventana
--     de Recolectado/carga, fuera del alcance de este cambio.
--
-- SERIALIZACIÓN
-- pg_advisory_xact_lock(hashtext('traslados_grupo:' || grupo)) como PRIMERA sentencia (reentrante
-- en la misma sesión) y luego los renglones de despachos. `lock_timeout = '5s'` en cada función:
-- si el lock del grupo o de la fila de la parte no se consigue en 5 s falla con 55P03 y el backend
-- responde 503 COLA_OCUPADA en vez de colgar el cierre con el lock del grupo tomado.
--
-- NORMALIZACIÓN DE USUARIOS (diferencia conocida con la 049; solo casos límite)
-- La 047/049 buscan la SESIÓN de un usuario con lower(btrim(usuario)) (btrim solo quita espacios).
-- Esta 050 compara dueños y sesiones con lower(regexp_replace(x, '^[[:space:]]+|[[:space:]]+$', ''))
-- para igualar el trim() de JS (tab, CR, LF también). Un nombre con tab/salto de línea al borde
-- podría matchear distinto entre ambas, y los espacios Unicode (NBSP...) NO se recortan en SQL.
-- Hoy nada escribe nombres con esos rellenos (el backend recorta con trim() y la 047 guarda con
-- btrim()), así que son casos teóricos; los fixtures R16 (tab) y C14 los fijan.
--
-- COMPATIBILIDAD (ADITIVO)
--   · Dos funciones nuevas; nada existente las referencia. Un backend viejo no las usa.
--   · El backend nuevo prueba la función; si no existe (PGRST202 / 42883 nombrándola) cae al
--     UPDATE de siempre con un aviso en el log ("la ventana de carrera sigue abierta").
--   · Con la bandera `priorizacion.activa` apagada, y para Machado / partes sueltas, el backend no
--     la usa.
--
-- SEGURIDAD: SECURITY DEFINER + search_path fijo; EXECUTE solo para service_role.
-- ORDEN DE DESPLIEGUE: después de la 049 y ANTES de encender `priorizacion.activa`.
-- Una sola transacción: si algo falla no se aplica nada. La verificación del final va DESPUÉS del
-- COMMIT a propósito: el SQL Editor muestra el resultado de la ÚLTIMA sentencia.
-- ---------------------------------------------------------------------------

-- SET LOCAL limita la espera de locks del DDL a 3 s y se descarta solo al terminar la transacción.
BEGIN;
SET LOCAL lock_timeout = '3s';

-- ─── Resolución de una parte (espejo de calcularResolucion) ─────────────────
-- Devuelve (en_cola, bloqueantes, total) de UNA parte. Solo lectura: no toma el lock del grupo
-- (lo toma quien la llama) ni valida el estado de la parte (lo hace la compuerta).

CREATE OR REPLACE FUNCTION traslados_resolucion_parte(
  p_grupo  uuid,
  p_parte  uuid
) RETURNS TABLE(en_cola integer, bloqueantes integer, total integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
  WITH ult AS (
    -- Última sesión de cada usuario del grupo. Usuario normalizado como trim().toLowerCase() de JS
    -- ([[:space:]] recorta tab/saltos, no solo espacios como btrim). Empate exacto de abierta_at:
    -- cerrada_at NULL (la sesión abierta) primero.
    SELECT DISTINCT ON (clave) clave, estado
      FROM (
        SELECT lower(regexp_replace(s.usuario, '^[[:space:]]+|[[:space:]]+$', '', 'g')) AS clave,
               s.estado, s.abierta_at, s.cerrada_at
          FROM traslados_grupo_sesiones s
         WHERE s.grupo_id = p_grupo
      ) x
     WHERE clave <> ''
     ORDER BY clave, abierta_at DESC, cerrada_at DESC NULLS FIRST
  ), renglones AS (
    SELECT NULLIF(i.asignado_a, '') AS dueno,
           lower(regexp_replace(i.asignado_a, '^[[:space:]]+|[[:space:]]+$', '', 'g')) AS clave,
           traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado) AS sin_tocar
      FROM traslados_items i
     WHERE i.despacho_id = p_parte
  )
  SELECT (COUNT(*) FILTER (WHERE r.sin_tocar AND r.dueno IS NULL))::integer,
         (COUNT(*) FILTER (WHERE r.sin_tocar AND r.dueno IS NOT NULL
                            AND COALESCE(u.estado, '') NOT IN ('terminada', 'liberada')))::integer,
         COUNT(*)::integer
    FROM renglones r
    LEFT JOIN ult u ON u.clave = r.clave
$$;

REVOKE ALL ON FUNCTION traslados_resolucion_parte(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_resolucion_parte(uuid, uuid)
  TO service_role;

-- ─── Compuerta de cierre ────────────────────────────────────────────────────
-- Devuelve jsonb { despacho: <fila de traslados_despachos tras el UPDATE> }.

CREATE OR REPLACE FUNCTION traslados_cerrar_parte_resuelta(
  p_grupo  uuid,
  p_parte  uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_cab          traslados_despachos%ROWTYPE;
  v_en_cola      integer;
  v_bloqueantes  integer;
  v_ahora        timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  SELECT * INTO v_cab FROM traslados_despachos WHERE id = p_parte FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;

  -- Otro grupo, inactiva o ya no En_recoleccion: alguien movió la parte (carrera).
  IF v_cab.grupo_id IS DISTINCT FROM p_grupo OR v_cab.inactivo IS TRUE OR v_cab.estado <> 'En_recoleccion' THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

  SELECT r.en_cola, r.bloqueantes INTO v_en_cola, v_bloqueantes
    FROM traslados_resolucion_parte(p_grupo, p_parte) r;
  IF v_en_cola > 0 OR v_bloqueantes > 0 THEN RAISE EXCEPTION 'TRASLADOS_PARTE_SIN_RESOLVER'; END IF;

  v_ahora := clock_timestamp();
  UPDATE traslados_despachos
     SET estado = 'Pendiente_carga', updated_at = v_ahora, recoleccion_finalizada_at = v_ahora
   WHERE id = p_parte AND estado = 'En_recoleccion'
  RETURNING * INTO v_cab;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

  DELETE FROM traslados_cierre_fallos WHERE despacho_id = p_parte;

  RETURN jsonb_build_object('despacho', to_jsonb(v_cab));
END
$$;

REVOKE ALL ON FUNCTION traslados_cerrar_parte_resuelta(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_cerrar_parte_resuelta(uuid, uuid)
  TO service_role;

-- PostgREST cachea el esquema: sin esto supabase.rpc() puede responder PGRST202. La notificación
-- se entrega al confirmar la transacción.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ─── Verificación (después del COMMIT: es la sentencia cuyo resultado muestra el Editor) ───
-- Esperado: funciones_esperadas_2 = 2 · ejecutables_por_anon_esperadas_0 = 0 ·
-- fallos_tabla_049_esperada_1 = 1

SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_cerrar_parte_resuelta', 'traslados_resolucion_parte'))  AS funciones_esperadas_2,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_cerrar_parte_resuelta', 'traslados_resolucion_parte')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                AS ejecutables_por_anon_esperadas_0,
  (SELECT COUNT(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'traslados_cierre_fallos'
      AND c.relkind = 'r')                                                                 AS fallos_tabla_049_esperada_1;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- El backend vuelve solo al camino anterior al no encontrar la función. Primero la compuerta
-- (usa el helper), después el helper.
--
-- DROP FUNCTION IF EXISTS traslados_cerrar_parte_resuelta(uuid, uuid);
-- DROP FUNCTION IF EXISTS traslados_resolucion_parte(uuid, uuid);
-- Recién con la 050 desinstalada se puede quitar la 049 (traslados_cierre_fallos).
