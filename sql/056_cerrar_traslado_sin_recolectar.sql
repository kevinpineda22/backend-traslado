-- ---------------------------------------------------------------------------
-- 056 — Priorización de Llano: «Cerrar traslado» del despachador (cierre sin recolectar)
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  REQUIERE LA 047, LA 050 Y LA 055 YA APLICADAS (y la 054 de categoría,    ║
-- ║  que exige la 055). Una guarda dentro de la transacción ABORTA con un     ║
-- ║  error claro si falta alguna. Se aplica ENTERO, una vez, en el SQL Editor ║
-- ║  de Supabase; después se corre sql/tests/056_cerrar_traslado_checks.sql   ║
-- ║  (debe terminar en "TODOS OK"). Es idempotente.                           ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
-- Un despachador de un traslado agrupado de Llano necesita poder dar por cerrada UNA parte aunque
-- queden renglones que nadie va a recolectar. Hoy solo se cierra por la compuerta de la 050, que
-- exige que no quede cola ni dueños bloqueantes.
--
-- QUÉ AGREGA
--   1. Motivo nuevo 'cerrado_sin_recolectar' en el CHECK chk_items_motivo (se conservan todos los
--      valores anteriores: sin_stock, surtido_parcial, inventario_inflado, corta_fecha_vencido,
--      en_custodia). Ninguna otra tabla, vista ni función de SQL enumera los motivos (la lista de
--      JS se actualiza en la etapa 2).
--   2. Columnas traslados_despachos.cerrado_sin_recolectar_por (text) y _at (timestamptz): marcan
--      que la parte se cerró con esta función (para el cierre real y para la reactivación).
--   3. traslados_cerrar_traslado(p_grupo, p_parte, p_usuario) -> jsonb
--        Marca con el motivo nuevo TODOS los renglones SIN TOCAR de la parte (el predicado de la 047,
--        traslados_item_sin_tocar), estén en la cola o asignados a cualquier usuario. Los renglones
--        contados total o parcialmente NO se tocan (su clasificación, p. ej. surtido_parcial, la
--        hace el pipeline de cierre de JS en la etapa 2). Después:
--          · si queda al menos un renglón recolectado (no sin tocar, sin contar los recién marcados):
--            la parte pasa a 'Pendiente_carga' igual que en la compuerta de la 050
--            (recoleccion_finalizada_at y updated_at con el MISMO clock_timestamp()) y se borra su
--            fallo de cierre (traslados_cierre_fallos);
--          · si NO queda ninguno: NO va a Pendiente_carga ni a SIESA. Conserva su estado y queda
--            inactiva (inactivo, inactivo_at, inactivo_motivo = 'Cerrado sin recolectar por <usuario>').
--            Un administrador puede reactivarla.
--        Devuelve { parte_id, estado, inactivo, recolectados, marcados, activos_afectados,
--        usuarios_activos, despacho }. activos_afectados es la CANTIDAD de usuarios distintos (trim +
--        minúsculas) con renglones sin tocar asignados cuya ÚLTIMA sesión del grupo está 'activa'
--        (ORDER BY abierta_at DESC, cerrada_at DESC NULLS FIRST, como la 055); usuarios_activos es la
--        lista de esos usuarios.
--   4. traslados_cerrar_traslado_conteo(p_grupo, p_parte) -> jsonb   (STABLE, solo lectura)
--        Los mismos conteos sin escribir, para el diálogo de confirmación. Agrega `cierra` (true si
--        la parte iría a Pendiente_carga, false si quedaría inactiva).
--   5. traslados_reactivar_parte_cerrada(p_grupo, p_parte, p_admin) -> jsonb
--        Revierte el congelamiento: limpia inactivo/inactivo_at/inactivo_motivo y las columnas
--        cerrado_sin_recolectar_*, pone disponible_at = now() y devuelve a la cola los renglones con
--        motivo 'cerrado_sin_recolectar' (motivo, motivo_nota, cantidad_despachador, asignado_a,
--        asignado_at y recolectado_por en NULL; agotado en false). Se rechaza con
--        TRASLADOS_NO_REACTIVABLE si la parte tiene algún renglón recolectado o no la cerró esta
--        función (no está inactiva, no tiene el marcador, o ya no está en Creado/En_recoleccion).
--
-- PARTES INACTIVAS Y LA COLA (verificado en 047, 049, 053, 054 y 055)
-- reclamar (055), liberar y repartir (054 de categoría), terminar (047) y cola_conteo (049) filtran
-- `d.inactivo IS NOT TRUE` en todos sus recorridos de renglones. Una parte congelada nunca entrega
-- sus renglones marcados a la cola. Además los renglones marcados tienen motivo no vacío, así que
-- traslados_item_sin_tocar da false y tampoco son candidatos aunque la parte se reactivara a medias.
--
-- SERIALIZACIÓN
-- pg_advisory_xact_lock(hashtext('traslados_grupo:' || grupo)) como PRIMERA sentencia de cada función
-- que escribe (el mismo de la 047), luego la fila de la parte FOR UPDATE. No se bloquean renglones
-- explícitamente (como la 050, para no cruzarse con los UPDATE del picker); el UPDATE de marcado
-- vuelve a evaluar el predicado sobre la versión vigente de cada fila. `lock_timeout = '5s'` en cada
-- función: si el lock no se consigue falla con 55P03 y el backend responde 503 COLA_OCUPADA.
-- RESIDUAL (igual que en la 050): una escritura del picker sin lock (POST /recolectar) que caiga
-- entre el marcado y el conteo de recolectados no está cubierta.
--
-- COMPATIBILIDAD (ADITIVO): tres funciones y dos columnas nuevas; nada existente las referencia.
-- SEGURIDAD: SECURITY DEFINER + search_path fijo; EXECUTE solo para service_role.
-- Una sola transacción: si algo falla no se aplica nada. La verificación del final va DESPUÉS del
-- COMMIT a propósito: el SQL Editor muestra el resultado de la ÚLTIMA sentencia.
--
-- ORDEN: 047 -> 048 -> 049 -> 050 -> (051, 052, 053) -> 054_priorizacion_por_categoria -> 055 -> 056.
-- AVISO: recrear el CHECK de traslados_items toma un lock exclusivo y valida toda la tabla; aplicar
-- fuera de horas pico (lock_timeout de 3 s: si no consigue el lock aborta sin aplicar nada).
-- ---------------------------------------------------------------------------

BEGIN;
SET LOCAL lock_timeout = '3s';

-- Guarda de instalación (dentro de la transacción: si falla no se aplica nada).
DO $$
BEGIN
  IF to_regprocedure('traslados_item_sin_tocar(numeric, text, boolean)') IS NULL THEN
    RAISE EXCEPTION '056 requiere la 047 (traslados_item_sin_tocar no existe)';
  END IF;
  IF to_regprocedure('traslados_cerrar_parte_resuelta(uuid, uuid)') IS NULL
     OR to_regclass('public.traslados_cierre_fallos') IS NULL THEN
    RAISE EXCEPTION '056 requiere la 050 (traslados_cerrar_parte_resuelta no existe)';
  END IF;
  IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean)') IS NULL
     OR pg_get_functiondef('traslados_reclamar(uuid, text, integer, integer, boolean)'::regprocedure) !~ 'v_sin_tocar' THEN
    RAISE EXCEPTION '056 requiere la 055 (traslados_reclamar de reabrir terminada y por categoría)';
  END IF;
  IF (SELECT COUNT(*) FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
         AND column_name IN ('inactivo', 'inactivo_at', 'inactivo_motivo', 'disponible_at',
                             'recoleccion_finalizada_at')) <> 5 THEN
    RAISE EXCEPTION '056 requiere las columnas inactivo*, disponible_at y recoleccion_finalizada_at de traslados_despachos';
  END IF;
END $$;

-- ─── 1. Motivo nuevo en el CHECK ────────────────────────────────────────────

ALTER TABLE traslados_items
  DROP CONSTRAINT IF EXISTS chk_items_motivo;

ALTER TABLE traslados_items
  ADD CONSTRAINT chk_items_motivo
  CHECK (
    motivo IS NULL
    OR motivo IN ('sin_stock', 'surtido_parcial', 'inventario_inflado', 'corta_fecha_vencido',
                  'en_custodia', 'cerrado_sin_recolectar')
  );

-- ─── 2. Marcadores en la parte ──────────────────────────────────────────────

ALTER TABLE traslados_despachos
  ADD COLUMN IF NOT EXISTS cerrado_sin_recolectar_por text,
  ADD COLUMN IF NOT EXISTS cerrado_sin_recolectar_at  timestamptz;

COMMENT ON COLUMN traslados_despachos.cerrado_sin_recolectar_por IS
  'Usuario que cerró la parte con «Cerrar traslado» (056). NULL = no se cerró así.';
COMMENT ON COLUMN traslados_despachos.cerrado_sin_recolectar_at IS
  'Instante del cierre con «Cerrar traslado» (056).';

-- ─── 3. Conteo para el diálogo de confirmación (solo lectura) ───────────────

CREATE OR REPLACE FUNCTION traslados_cerrar_traslado_conteo(
  p_grupo  uuid,
  p_parte  uuid
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_cab          traslados_despachos%ROWTYPE;
  v_recolectados integer;
  v_marcados     integer;
  v_usuarios     text[];
BEGIN
  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  SELECT * INTO v_cab FROM traslados_despachos WHERE id = p_parte;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;
  IF v_cab.grupo_id IS DISTINCT FROM p_grupo THEN RAISE EXCEPTION 'TRASLADOS_PARTE_OTRO_GRUPO'; END IF;

  SELECT COUNT(*) FILTER (WHERE NOT traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)
                            AND i.motivo IS DISTINCT FROM 'cerrado_sin_recolectar'),
         COUNT(*) FILTER (WHERE traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado))
    INTO v_recolectados, v_marcados
    FROM traslados_items i
   WHERE i.despacho_id = p_parte;

  SELECT COALESCE(array_agg(DISTINCT x.clave ORDER BY x.clave), ARRAY[]::text[]) INTO v_usuarios
    FROM (
      SELECT lower(regexp_replace(i.asignado_a, '^[[:space:]]+|[[:space:]]+$', '', 'g')) AS clave
        FROM traslados_items i
       WHERE i.despacho_id = p_parte
         AND NULLIF(i.asignado_a, '') IS NOT NULL
         AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)
    ) x
   WHERE x.clave <> ''
     AND (SELECT s.estado
            FROM traslados_grupo_sesiones s
           WHERE s.grupo_id = p_grupo
             AND lower(regexp_replace(s.usuario, '^[[:space:]]+|[[:space:]]+$', '', 'g')) = x.clave
           ORDER BY s.abierta_at DESC, s.cerrada_at DESC NULLS FIRST
           LIMIT 1) = 'activa';

  RETURN jsonb_build_object(
    'parte_id', p_parte,
    'estado', v_cab.estado,
    'inactivo', v_cab.inactivo,
    'recolectados', v_recolectados,
    'marcados', v_marcados,
    'activos_afectados', COALESCE(array_length(v_usuarios, 1), 0),
    'usuarios_activos', to_jsonb(v_usuarios),
    'cierra', v_recolectados > 0
  );
END
$$;

-- ─── 4. Cerrar el traslado ──────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_cerrar_traslado(
  p_grupo    uuid,
  p_parte    uuid,
  p_usuario  text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_grupo        traslados_grupos%ROWTYPE;
  v_cab          traslados_despachos%ROWTYPE;
  v_recolectados integer;
  v_marcados     integer;
  v_usuarios     text[];
  v_ahora        timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;
  IF p_usuario IS NULL OR btrim(p_usuario) = '' THEN RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO'; END IF;

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_NO_EXISTE'; END IF;
  IF v_grupo.estado <> 'abierto' THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_CERRADO'; END IF;

  SELECT * INTO v_cab FROM traslados_despachos WHERE id = p_parte FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;
  IF v_cab.grupo_id IS DISTINCT FROM p_grupo THEN RAISE EXCEPTION 'TRASLADOS_PARTE_OTRO_GRUPO'; END IF;
  IF v_cab.inactivo IS TRUE OR v_cab.estado NOT IN ('Creado', 'En_recoleccion') THEN
    RAISE EXCEPTION 'TRASLADOS_PARTE_NO_CERRABLE';
  END IF;

  -- Usuarios activos con renglones sin tocar en la parte (antes de marcar: después ya no lo son).
  SELECT COALESCE(array_agg(DISTINCT x.clave ORDER BY x.clave), ARRAY[]::text[]) INTO v_usuarios
    FROM (
      SELECT lower(regexp_replace(i.asignado_a, '^[[:space:]]+|[[:space:]]+$', '', 'g')) AS clave
        FROM traslados_items i
       WHERE i.despacho_id = p_parte
         AND NULLIF(i.asignado_a, '') IS NOT NULL
         AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)
    ) x
   WHERE x.clave <> ''
     AND (SELECT s.estado
            FROM traslados_grupo_sesiones s
           WHERE s.grupo_id = p_grupo
             AND lower(regexp_replace(s.usuario, '^[[:space:]]+|[[:space:]]+$', '', 'g')) = x.clave
           ORDER BY s.abierta_at DESC, s.cerrada_at DESC NULLS FIRST
           LIMIT 1) = 'activa';

  -- Marca TODO lo sin tocar (en la cola o asignado a cualquiera). asignado_a se conserva.
  UPDATE traslados_items
     SET motivo = 'cerrado_sin_recolectar'
   WHERE despacho_id = p_parte
     AND traslados_item_sin_tocar(cantidad_despachador, motivo, agotado);
  GET DIAGNOSTICS v_marcados = ROW_COUNT;

  -- Recolectados DESPUÉS de marcar: lo que no está sin tocar y no es un renglón recién cerrado.
  SELECT COUNT(*) INTO v_recolectados
    FROM traslados_items i
   WHERE i.despacho_id = p_parte
     AND NOT traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)
     AND i.motivo IS DISTINCT FROM 'cerrado_sin_recolectar';

  v_ahora := clock_timestamp();

  IF v_recolectados > 0 THEN
    -- Mismo UPDATE que la compuerta de la 050 (más el marcador de esta función).
    UPDATE traslados_despachos
       SET estado = 'Pendiente_carga',
           updated_at = v_ahora,
           recoleccion_finalizada_at = v_ahora,
           cerrado_sin_recolectar_por = btrim(p_usuario),
           cerrado_sin_recolectar_at = v_ahora
     WHERE id = p_parte AND estado IN ('Creado', 'En_recoleccion')
    RETURNING * INTO v_cab;
    IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

    DELETE FROM traslados_cierre_fallos WHERE despacho_id = p_parte;
  ELSE
    -- Sin nada recolectado: no va a Pendiente_carga ni a SIESA; se congela (inactiva) con su estado.
    UPDATE traslados_despachos
       SET inactivo = true,
           inactivo_at = v_ahora,
           inactivo_motivo = 'Cerrado sin recolectar por ' || btrim(p_usuario),
           cerrado_sin_recolectar_por = btrim(p_usuario),
           cerrado_sin_recolectar_at = v_ahora
     WHERE id = p_parte AND estado IN ('Creado', 'En_recoleccion')
    RETURNING * INTO v_cab;
    IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;
  END IF;

  RETURN jsonb_build_object(
    'parte_id', p_parte,
    'estado', v_cab.estado,
    'inactivo', v_cab.inactivo,
    'recolectados', v_recolectados,
    'marcados', v_marcados,
    'activos_afectados', COALESCE(array_length(v_usuarios, 1), 0),
    'usuarios_activos', to_jsonb(v_usuarios),
    'despacho', to_jsonb(v_cab)
  );
END
$$;

-- ─── 5. Reactivar una parte cerrada sin recolectar ──────────────────────────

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

-- ─── 6. Permisos ────────────────────────────────────────────────────────────

REVOKE ALL ON FUNCTION traslados_cerrar_traslado(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_cerrar_traslado_conteo(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reactivar_parte_cerrada(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION traslados_cerrar_traslado(uuid, uuid, text)           TO service_role;
GRANT EXECUTE ON FUNCTION traslados_cerrar_traslado_conteo(uuid, uuid)          TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reactivar_parte_cerrada(uuid, uuid, text)   TO service_role;

-- PostgREST cachea el esquema: sin esto supabase.rpc() puede responder PGRST202. La notificación
-- se entrega al confirmar la transacción.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ─── Verificación (después del COMMIT: es la sentencia cuyo resultado muestra el Editor) ───
-- Esperado: funciones_esperadas_3 = 3 · ejecutables_por_anon_esperadas_0 = 0 ·
-- columnas_esperadas_2 = 2 · check_incluye_motivo_nuevo = true

SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_cerrar_traslado', 'traslados_cerrar_traslado_conteo',
                        'traslados_reactivar_parte_cerrada'))                               AS funciones_esperadas_3,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_cerrar_traslado', 'traslados_cerrar_traslado_conteo',
                        'traslados_reactivar_parte_cerrada')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                 AS ejecutables_por_anon_esperadas_0,
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
      AND column_name IN ('cerrado_sin_recolectar_por', 'cerrado_sin_recolectar_at'))       AS columnas_esperadas_2,
  (SELECT pg_get_constraintdef(c.oid) ~ 'cerrado_sin_recolectar'
     FROM pg_constraint c
    WHERE c.conname = 'chk_items_motivo'
      AND c.conrelid = 'public.traslados_items'::regclass)                                  AS check_incluye_motivo_nuevo;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- Primero devolver (o limpiar) cualquier renglón con el motivo nuevo y reactivar las partes
-- congeladas; si no, el CHECK anterior fallaría al recrearse.
--
-- UPDATE traslados_items SET motivo = NULL WHERE motivo = 'cerrado_sin_recolectar';
-- DROP FUNCTION IF EXISTS traslados_cerrar_traslado(uuid, uuid, text);
-- DROP FUNCTION IF EXISTS traslados_cerrar_traslado_conteo(uuid, uuid);
-- DROP FUNCTION IF EXISTS traslados_reactivar_parte_cerrada(uuid, uuid, text);
-- ALTER TABLE traslados_items DROP CONSTRAINT IF EXISTS chk_items_motivo;
-- ALTER TABLE traslados_items ADD CONSTRAINT chk_items_motivo CHECK (motivo IS NULL OR motivo IN
--   ('sin_stock', 'surtido_parcial', 'inventario_inflado', 'corta_fecha_vencido', 'en_custodia'));
-- ALTER TABLE traslados_despachos DROP COLUMN IF EXISTS cerrado_sin_recolectar_por,
--   DROP COLUMN IF EXISTS cerrado_sin_recolectar_at;
