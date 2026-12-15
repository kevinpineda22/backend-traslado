-- ---------------------------------------------------------------------------
-- 060 — «Cerrar traslado» y «Crear traslado con lo no recolectado» para despachos SUELTOS
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  REQUIERE LA 056 Y LA 059 YA APLICADAS (columnas cerrado_sin_recolectar_*,║
-- ║  motivo 'cerrado_sin_recolectar' y columnas reprogramado_*). Una guarda   ║
-- ║  dentro de la transacción ABORTA con un error claro si falta alguna. Se   ║
-- ║  aplica ENTERO, una vez, en el SQL Editor de Supabase; después se corre   ║
-- ║  sql/tests/060_cerrar_reprogramar_despacho_checks.sql (debe terminar en   ║
-- ║  "TODOS OK"). Es idempotente.                                             ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
-- La 056 y la 059 solo sirven para partes de un GRUPO de publicación (Llano con priorización). Un
-- despacho SUELTO (traslados_despachos.grupo_id IS NULL, típicamente flujo 'general') que queda
-- En_recoleccion con renglones que nadie va a registrar no tiene salida: el flujo General no deja
-- finalizar con renglones pendientes. Esta migración da al administrador las dos mismas capacidades.
--
-- QUÉ AGREGA (ninguna tabla ni columna nueva: se reutilizan las de la 056 y la 059)
--   1. traslados_cerrar_despacho_conteo(p_despacho) -> jsonb   (STABLE, solo lectura)
--   2. traslados_cerrar_despacho(p_despacho, p_admin) -> jsonb
--   3. traslados_reprogramar_despacho_conteo(p_despacho) -> jsonb   (STABLE, solo lectura)
--   4. traslados_reprogramar_despacho(p_despacho, p_admin) -> jsonb
--
-- CERRAR TRASLADO (suelto)
--   · Solo grupo_id IS NULL (con grupo: TRASLADOS_PARTE_EN_GRUPO -> usar el flujo del grupo), activo y
--     en estado 'En_recoleccion' (si no: TRASLADOS_ESTADO_NO_CERRABLE).
--   · Marca con motivo 'cerrado_sin_recolectar' TODO renglón sin tocar (traslados_item_sin_tocar, el
--     mismo predicado que la 056) y le deja cantidad_despachador = 0 (COALESCE: un conteo ya
--     registrado no se modifica). Lo contado o clasificado (parcial, agotado, con motivo) NO se toca; un renglón con motivo manual y cantidad 0 queda como está.
--   · RECOLECTADO = al menos un renglón con cantidad_despachador > 0 (algo físico que cargar). Un renglón
--     con solo motivo / agotado manual NO cuenta. Con al menos un renglón recolectado el despacho pasa a 'Pendiente_carga' con el MISMO UPDATE de
--     la 056: updated_at y recoleccion_finalizada_at con el mismo clock_timestamp(), y quién/cuándo en
--     cerrado_sin_recolectar_por / cerrado_sin_recolectar_at (columnas de la 056).
--   · DÓNDE OCURRE LA TRANSICIÓN: en SQL, como en la 056 (la escritura atómica la hace la base).
--     Lo que no es escritura atómica —validar canastillas (validarParaFinalizar), auto-clasificación
--     de parciales del flujo ABC, correo de cierre y correo «cerrado sin completar»— lo hace el
--     servicio Node (despacho.service.js) igual que cambiarEstado / priorizacion.cerrarTraslado.
--     Las canastillas se validan ANTES de llamar a esta función: si hay abiertas o vacías se responde
--     el error normal de canastillas y no se escribe nada.
--   · DESPACHO SIN NADA RECOLECTADO: DESVÍO INTENCIONAL RESPECTO DE LA 056. La 056 congela la parte
--     (inactiva) porque el administrador puede reactivarla devolviendo los renglones a la cola
--     (traslados_reactivar_parte_cerrada). Un despacho suelto no tiene cola ni esa reactivación: el
--     «Reactivar» genérico solo limpia `inactivo` y dejaría los renglones muertos. Por eso aquí NO se
--     marca nada ni se congela: se rechaza con TRASLADOS_NADA_RECOLECTADO (409) y no se escribe nada;
--     el administrador debe descartar/eliminar ese traslado. El conteo lo anticipa con cierra = false.
--   · SERIALIZACIÓN: pg_advisory_xact_lock(hashtext('traslados_despacho:' || id)) como primera
--     sentencia con escritura (la misma clave que usa reprogramar sobre el mismo despacho), luego la
--     fila FOR UPDATE. lock_timeout = '5s' (55P03 -> 503 COLA_OCUPADA). RESIDUAL (igual que la 050/056):
--     una escritura del picker (POST /recolectar) sin lock que caiga entre el marcado y el conteo no
--     está cubierta; el UPDATE de marcado reevalúa el predicado sobre la versión vigente de la fila.
--
-- CREAR TRASLADO CON LO NO RECOLECTADO (suelto)
--   Elegibilidad (misma en la vista previa y en la creación, y misma lista positiva de estados que la
--   059): renglón del despacho con motivo = 'cerrado_sin_recolectar', reprogramado_en IS NULL, cuyo
--   despacho esté en ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado',
--   'Recibido_con_inconsistencia') y no inactivo. Solo grupo_id IS NULL.
--   Crea UN despacho suelto NUEVO: mismo flujo / origen / destino / criterios / admin_id que el
--   origen (los que fija el camino normal de creación y de «dividir»), sin dueño, estado 'Creado',
--   disponible_at y publicado_at = now() (lo ve el despachador como cualquier traslado nuevo),
--   parte_de = origen, parte_num = mayor de la cadena (origen, hijos, raíz y hermanos) + 1, sin grupo, y
--   reprogramado_por / reprogramado_at (columnas de la 059). Los renglones se COPIAN (nunca se mueven)
--   igual que en la 059: identidad, foto del catálogo y cantidad_admin original, sin tocar; los de
--   mismo (codigo_item, unidad_medida, factor) se fusionan sumando cantidad_admin y sugerido. Los
--   renglones origen reciben reprogramado_en / reprogramado_at (idempotencia: un segundo clic ->
--   TRASLADOS_NADA_QUE_REPROGRAMAR). Todo en una transacción; si el conteo de marcados no coincide con
--   el de elegibles se deshace todo (TRASLADOS_ESTADO_CAMBIADO).
--   Lock advisory del despacho origen y renglones elegibles bloqueados en orden de id.
--
-- ERRORES: TRASLADOS_DESPACHO_REQUERIDO, TRASLADOS_USUARIO_VACIO, TRASLADOS_DESPACHO_NO_EXISTE,
-- TRASLADOS_PARTE_EN_GRUPO, TRASLADOS_ESTADO_NO_CERRABLE, TRASLADOS_NADA_RECOLECTADO,
-- TRASLADOS_NADA_QUE_REPROGRAMAR, TRASLADOS_ESTADO_CAMBIADO (carrera: se deshace todo).
--
-- SEGURIDAD: SECURITY DEFINER + search_path fijo; EXECUTE solo para service_role.
-- Una sola transacción. La verificación va DESPUÉS del COMMIT: el SQL Editor muestra la última.
-- ORDEN: ... -> 056 -> 057 -> 058 -> 059 -> 060.
-- ---------------------------------------------------------------------------

BEGIN;
SET LOCAL lock_timeout = '3s';

-- Guarda de instalación (dentro de la transacción: si falla no se aplica nada).
DO $$
BEGIN
  IF (SELECT COUNT(*) FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'traslados_items'
         AND column_name IN ('reprogramado_en', 'reprogramado_at')) <> 2
     OR (SELECT COUNT(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
            AND column_name IN ('reprogramado_por', 'reprogramado_at', 'parte_de', 'parte_num')) <> 4 THEN
    RAISE EXCEPTION '060 requiere la 059 (columnas reprogramado_* no existen)';
  END IF;
  IF to_regprocedure('traslados_reprogramar_parte(uuid, text)') IS NULL THEN
    RAISE EXCEPTION '060 requiere la 059 (traslados_reprogramar_parte no existe)';
  END IF;
  IF to_regprocedure('traslados_item_sin_tocar(numeric, text, boolean)') IS NULL THEN
    RAISE EXCEPTION '060 requiere la 047 (traslados_item_sin_tocar no existe)';
  END IF;
  IF to_regprocedure('traslados_cerrar_traslado(uuid, uuid, text)') IS NULL
     OR (SELECT COUNT(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
            AND column_name IN ('cerrado_sin_recolectar_por', 'cerrado_sin_recolectar_at',
                                'recoleccion_finalizada_at')) <> 3 THEN
    RAISE EXCEPTION '060 requiere la 056 (traslados_cerrar_traslado y sus columnas no existen)';
  END IF;
END $$;

-- ─── 1. Cerrar traslado: vista previa (solo lectura) ────────────────────────

CREATE OR REPLACE FUNCTION traslados_cerrar_despacho_conteo(
  p_despacho  uuid
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_cab          traslados_despachos%ROWTYPE;
  v_total        integer;
  v_recolectados integer;
  v_marcados     integer;
  v_razon        text;
BEGIN
  IF p_despacho IS NULL THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_REQUERIDO'; END IF;

  SELECT * INTO v_cab FROM traslados_despachos WHERE id = p_despacho;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_NO_EXISTE'; END IF;
  IF v_cab.grupo_id IS NOT NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_EN_GRUPO'; END IF;

  SELECT COUNT(*),
         COUNT(*) FILTER (WHERE COALESCE(i.cantidad_despachador, 0) > 0),
         COUNT(*) FILTER (WHERE traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado))
    INTO v_total, v_recolectados, v_marcados
    FROM traslados_items i
   WHERE i.despacho_id = p_despacho;

  IF v_cab.inactivo IS TRUE OR v_cab.estado <> 'En_recoleccion' THEN
    v_razon := 'ESTADO_NO_CERRABLE';
  ELSIF v_recolectados = 0 THEN
    v_razon := 'NADA_RECOLECTADO';
  END IF;

  RETURN jsonb_build_object(
    'despacho_id', p_despacho,
    'estado', v_cab.estado,
    'flujo', v_cab.flujo,
    'inactivo', v_cab.inactivo,
    'total', v_total,
    'recolectados', v_recolectados,
    'marcados', v_marcados,
    'elegible', v_razon IS NULL,
    'razon', v_razon,
    'cierra', v_razon IS NULL
  );
END
$$;

-- ─── 2. Cerrar traslado ─────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_cerrar_despacho(
  p_despacho  uuid,
  p_admin     text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_cab          traslados_despachos%ROWTYPE;
  v_recolectados integer;
  v_marcados     integer;
  v_ahora        timestamptz;
BEGIN
  IF p_despacho IS NULL THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_REQUERIDO'; END IF;
  IF p_admin IS NULL OR btrim(p_admin) = '' THEN RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO'; END IF;

  PERFORM pg_advisory_xact_lock(hashtext('traslados_despacho:' || p_despacho));

  SELECT * INTO v_cab FROM traslados_despachos WHERE id = p_despacho FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_NO_EXISTE'; END IF;
  IF v_cab.grupo_id IS NOT NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_EN_GRUPO'; END IF;
  IF v_cab.inactivo IS TRUE OR v_cab.estado <> 'En_recoleccion' THEN
    RAISE EXCEPTION 'TRASLADOS_ESTADO_NO_CERRABLE';
  END IF;

  -- Sin nada recolectado (ningún renglón con cantidad_despachador > 0) no se cierra (ver el encabezado):
  -- se rechaza ANTES de escribir. Un motivo o `agotado` manual NO cuenta: no hay nada físico que cargar.
  SELECT COUNT(*) INTO v_recolectados
    FROM traslados_items i
   WHERE i.despacho_id = p_despacho
     AND COALESCE(i.cantidad_despachador, 0) > 0;
  IF v_recolectados = 0 THEN RAISE EXCEPTION 'TRASLADOS_NADA_RECOLECTADO'; END IF;

  -- Marca TODO lo sin tocar (el predicado se reevalúa sobre la versión vigente de cada fila).
  UPDATE traslados_items
     SET motivo = 'cerrado_sin_recolectar',
         cantidad_despachador = COALESCE(cantidad_despachador, 0)
   WHERE despacho_id = p_despacho
     AND traslados_item_sin_tocar(cantidad_despachador, motivo, agotado);
  GET DIAGNOSTICS v_marcados = ROW_COUNT;

  -- Recolectados DESPUÉS de marcar (si un picker escribió en medio, el conteo vigente manda).
  SELECT COUNT(*) INTO v_recolectados
    FROM traslados_items i
   WHERE i.despacho_id = p_despacho
     AND COALESCE(i.cantidad_despachador, 0) > 0;
  IF v_recolectados = 0 THEN RAISE EXCEPTION 'TRASLADOS_NADA_RECOLECTADO'; END IF;

  v_ahora := clock_timestamp();

  -- Mismo UPDATE que la 056 (cierre con algo recolectado).
  UPDATE traslados_despachos
     SET estado = 'Pendiente_carga',
         updated_at = v_ahora,
         recoleccion_finalizada_at = v_ahora,
         cerrado_sin_recolectar_por = btrim(p_admin),
         cerrado_sin_recolectar_at = v_ahora
   WHERE id = p_despacho AND grupo_id IS NULL AND estado = 'En_recoleccion' AND inactivo IS NOT TRUE
  RETURNING * INTO v_cab;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

  RETURN jsonb_build_object(
    'despacho_id', p_despacho,
    'estado', v_cab.estado,
    'inactivo', v_cab.inactivo,
    'recolectados', v_recolectados,
    'marcados', v_marcados,
    'despacho', to_jsonb(v_cab)
  );
END
$$;

-- ─── 3. Crear traslado con lo no recolectado: vista previa (solo lectura) ───

CREATE OR REPLACE FUNCTION traslados_reprogramar_despacho_conteo(
  p_despacho  uuid
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_src       traslados_despachos%ROWTYPE;
  v_origen    integer;
  v_renglones integer;
  v_muestra   jsonb;
BEGIN
  IF p_despacho IS NULL THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_REQUERIDO'; END IF;

  SELECT * INTO v_src FROM traslados_despachos WHERE id = p_despacho;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_NO_EXISTE'; END IF;
  IF v_src.grupo_id IS NOT NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_EN_GRUPO'; END IF;

  SELECT COUNT(*) INTO v_origen
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.id = p_despacho
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE;

  SELECT COUNT(*) INTO v_renglones FROM (
    SELECT 1
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.id = p_despacho
       AND i.motivo = 'cerrado_sin_recolectar'
       AND i.reprogramado_en IS NULL
       AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
       AND d.inactivo IS NOT TRUE
     GROUP BY i.codigo_item, i.unidad_medida, i.factor
  ) u;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'codigo_item', m.codigo_item, 'descripcion', m.descripcion,
           'unidad_medida', m.unidad_medida, 'cantidad_admin', m.cantidad_admin)
           ORDER BY m.codigo_item, m.id), '[]'::jsonb)
    INTO v_muestra
    FROM (
      SELECT i.id, i.codigo_item, i.descripcion, i.unidad_medida, i.cantidad_admin
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.id = p_despacho
         AND i.motivo = 'cerrado_sin_recolectar'
         AND i.reprogramado_en IS NULL
         AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
         AND d.inactivo IS NOT TRUE
       ORDER BY i.codigo_item, i.id
       LIMIT 20
    ) m;

  RETURN jsonb_build_object(
    'despacho_id', p_despacho,
    'despacho_origen_id', p_despacho,
    'estado', v_src.estado,
    'flujo', v_src.flujo,
    'origen', v_src.origen,
    'destino', v_src.destino,
    'renglones_origen', v_origen,
    'renglones', v_renglones,
    'muestra', v_muestra
  );
END
$$;

-- ─── 4. Crear traslado con lo no recolectado ────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reprogramar_despacho(
  p_despacho  uuid,
  p_admin     text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_src      traslados_despachos%ROWTYPE;
  v_nuevo    traslados_despachos%ROWTYPE;
  v_origen   integer;
  v_creados  integer;
  v_marcados integer;
  v_ahora    timestamptz;
  v_parte_num integer;
BEGIN
  IF p_despacho IS NULL THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_REQUERIDO'; END IF;
  IF p_admin IS NULL OR btrim(p_admin) = '' THEN RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO'; END IF;

  -- (1) lock advisory del despacho origen (el mismo que cerrar), (2) su fila, (3) renglones por id.
  PERFORM pg_advisory_xact_lock(hashtext('traslados_despacho:' || p_despacho));

  SELECT * INTO v_src FROM traslados_despachos WHERE id = p_despacho FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_NO_EXISTE'; END IF;
  IF v_src.grupo_id IS NOT NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_EN_GRUPO'; END IF;

  PERFORM i.id
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.id = p_despacho
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE
   ORDER BY i.id
     FOR UPDATE OF i;

  SELECT COUNT(*) INTO v_origen
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.id = p_despacho
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE;

  -- Sin elegibles (o un segundo clic): no se crea nada.
  IF v_origen = 0 THEN RAISE EXCEPTION 'TRASLADOS_NADA_QUE_REPROGRAMAR'; END IF;

  v_ahora := clock_timestamp();

  -- parte_num = mayor de la cadena (origen, sus hijos y, si es hijo, su raíz y hermanos) + 1, bajo el
  -- lock del origen. El mismo criterio que dividirEnPartes en Node (no repite el número de una división).
  SELECT COALESCE(MAX(COALESCE(x.parte_num, 1)), 1) + 1 INTO v_parte_num
    FROM traslados_despachos x
   WHERE x.id = p_despacho OR x.parte_de = p_despacho
      OR (v_src.parte_de IS NOT NULL AND (x.id = v_src.parte_de OR x.parte_de = v_src.parte_de));

  INSERT INTO traslados_despachos (
    flujo, origen, destino, criterios, admin_id, despachador_id,
    estado, disponible_at, publicado_at, parte_de, parte_num, grupo_id,
    reprogramado_por, reprogramado_at
  ) VALUES (
    COALESCE(v_src.flujo, 'general'), v_src.origen, v_src.destino,
    v_src.criterios, v_src.admin_id, NULL,
    'Creado', now(), now(), p_despacho, v_parte_num, NULL,
    btrim(p_admin), v_ahora
  )
  RETURNING * INTO v_nuevo;

  -- COPIA limpia (misma que la 059): identidad + foto del catálogo + cantidad_admin original.
  WITH elegibles AS (
    SELECT i.*
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.id = p_despacho
       AND i.motivo = 'cerrado_sin_recolectar'
       AND i.reprogramado_en IS NULL
       AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
       AND d.inactivo IS NOT TRUE
  ), agrupados AS (
    SELECT e.*,
           SUM(e.cantidad_admin) OVER w AS total_admin,
           SUM(e.sugerido) OVER w AS total_sugerido,
           ROW_NUMBER() OVER (w ORDER BY e.id) AS rn
      FROM elegibles e
    WINDOW w AS (PARTITION BY e.codigo_item, e.unidad_medida, e.factor)
  )
  INSERT INTO traslados_items (
    despacho_id, codigo_item, descripcion, unidad_medida, factor, rotacion, grupo, categoria,
    stock_origen, stock_destino, consumo_destino, stock_seguridad, sugerido, peso_unitario,
    clase, bucket, cantidad_admin
  )
  SELECT v_nuevo.id, a.codigo_item, a.descripcion, a.unidad_medida, a.factor, a.rotacion, a.grupo, a.categoria,
         a.stock_origen, a.stock_destino, a.consumo_destino, a.stock_seguridad, a.total_sugerido, a.peso_unitario,
         a.clase, a.bucket, a.total_admin
    FROM agrupados a
   WHERE a.rn = 1;
  GET DIAGNOSTICS v_creados = ROW_COUNT;

  -- Marca los orígenes: nunca se copian de nuevo (idempotencia).
  UPDATE traslados_items i
     SET reprogramado_en = v_nuevo.id,
         reprogramado_at = v_ahora
    FROM traslados_despachos d
   WHERE d.id = i.despacho_id
     AND d.id = p_despacho
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE;
  GET DIAGNOSTICS v_marcados = ROW_COUNT;

  -- Los renglones están bloqueados: si no coincide, algo cambió por fuera del lock. Se deshace todo.
  IF v_creados = 0 OR v_marcados <> v_origen THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

  RETURN jsonb_build_object(
    'despacho_id', v_nuevo.id,
    'despacho_origen_id', p_despacho,
    'parte_num_bd', v_nuevo.parte_num,
    'renglones', v_creados,
    'renglones_origen', v_origen
  );
END
$$;

-- ─── 5. Permisos ────────────────────────────────────────────────────────────

REVOKE ALL ON FUNCTION traslados_cerrar_despacho(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_cerrar_despacho_conteo(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_despacho(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_despacho_conteo(uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION traslados_cerrar_despacho(uuid, text)             TO service_role;
GRANT EXECUTE ON FUNCTION traslados_cerrar_despacho_conteo(uuid)            TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reprogramar_despacho(uuid, text)        TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reprogramar_despacho_conteo(uuid)       TO service_role;

-- PostgREST cachea el esquema: sin esto supabase.rpc() puede responder PGRST202. La notificación
-- se entrega al confirmar la transacción.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ─── Verificación (después del COMMIT: es la sentencia cuyo resultado muestra el Editor) ───
-- Esperado: funciones_esperadas_4 = 4 · ejecutables_por_anon_esperadas_0 = 0

SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_cerrar_despacho', 'traslados_cerrar_despacho_conteo',
                        'traslados_reprogramar_despacho', 'traslados_reprogramar_despacho_conteo'))  AS funciones_esperadas_4,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_cerrar_despacho', 'traslados_cerrar_despacho_conteo',
                        'traslados_reprogramar_despacho', 'traslados_reprogramar_despacho_conteo')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                          AS ejecutables_por_anon_esperadas_0;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- Los despachos creados y los renglones marcados quedan como están (datos normales).
--
-- DROP FUNCTION IF EXISTS traslados_cerrar_despacho(uuid, text);
-- DROP FUNCTION IF EXISTS traslados_cerrar_despacho_conteo(uuid);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_despacho(uuid, text);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_despacho_conteo(uuid);
