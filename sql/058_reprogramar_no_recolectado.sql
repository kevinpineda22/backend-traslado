-- ---------------------------------------------------------------------------
-- 058 — Priorización de Llano: «Crear parte con lo no recolectado» (reprogramar)
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  REQUIERE LA 046, LA 047 Y LA 056 YA APLICADAS. Una guarda dentro de la   ║
-- ║  transacción ABORTA con un error claro si falta alguna. Se aplica ENTERO, ║
-- ║  una vez, en el SQL Editor de Supabase; después se corre                  ║
-- ║  sql/tests/058_reprogramar_no_recolectado_checks.sql (debe terminar en    ║
-- ║  "TODOS OK"). Es idempotente.                                             ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
-- «Cerrar traslado» (056) deja los renglones sin recolectar con el motivo 'cerrado_sin_recolectar'
-- y la parte sigue su camino (Pendiente_carga, SIESA, recepción). El negocio quiere volver a
-- enviar EXACTAMENTE esos productos. Esta migración agrega una acción de administrador, por GRUPO,
-- que crea UNA parte nueva con una COPIA de esos renglones.
--
-- QUÉ AGREGA
--   1. traslados_items.reprogramado_en (uuid) y reprogramado_at (timestamptz): marcan el renglón
--      ORIGEN como ya reprogramado y apuntan a la parte nueva. NO es una FK a propósito: si la
--      parte nueva se borra (cerrar el grupo devuelve lo sin tocar al Borrador y elimina la parte
--      vacía) la marca debe PERSISTIR; con ON DELETE SET NULL el renglón volvería a ser elegible y
--      se duplicaría el producto (ya está en el Borrador).
--   2. traslados_despachos.reprogramado_por (text) y reprogramado_at (timestamptz): en la parte
--      NUEVA, quién la creó (admin) y cuándo. NULL = no nació de esta función.
--   3. traslados_reprogramar_no_recolectado_conteo(p_grupo) -> jsonb   (STABLE, solo lectura)
--        Vista previa: renglones elegibles, conteo por parte origen y una muestra.
--   4. traslados_reprogramar_no_recolectado(p_grupo, p_admin) -> jsonb
--        Crea la parte y copia. Devuelve { despacho_id, parte_num, renglones, renglones_origen,
--        partes_origen, grupo_reabierto }.
--
-- REGLA DE ELEGIBILIDAD (misma en la vista previa y en la creación)
-- Un renglón es elegible si, a la vez:
--   · pertenece a una parte del grupo y tiene motivo = 'cerrado_sin_recolectar';
--   · reprogramado_en IS NULL (nunca se copió: idempotencia);
--   · su parte ya salió de la recolección: estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion',
--     'Auditado', 'Recibido_con_inconsistencia') (lista POSITIVA; 'Rechazado' queda fuera a propósito,
--     igual que Borrador, Creado y En_recoleccion). La lista se repite idéntica en cada consulta
--     (plpgsql no permite definirla una vez); un test estático verifica que las copias coincidan;
--   · su parte NO está inactiva.
-- Por qué: «Reactivar» (056) solo actúa sobre partes inactivas en Creado / En_recoleccion, y
-- devuelve a la cola los renglones 'cerrado_sin_recolectar'. Si esos renglones también se
-- copiaran, reactivar después duplicaría el producto. Con esta regla una parte congelada (aún
-- reactivable) queda fuera, y una parte que ya avanzó (Pendiente_carga, Recolectado, Auditado,
-- Recibido...) no puede reactivarse con la 056. RESIDUAL: una parte ya reprogramada que luego se
-- inactive a mano Y vuelva a En_recoleccion podría reactivarse con la 056; es un camino manual
-- improbable y se documenta en vez de reescribir la función de la 056.
--
-- RE-REPROGRAMAR (intencional): los renglones de la parte nueva son renglones normales. Si esa parte
-- se cierra después con «Cerrar traslado», sus renglones 'cerrado_sin_recolectar' vuelven a ser
-- elegibles (cuando la parte salga de la recolección) y se pueden reprogramar en otra parte nueva.
--
-- COPIA, NUNCA MOVER
-- Las partes origen y sus renglones no cambian (historia, recepción, SIESA): solo reciben la
-- marca reprogramado_en / reprogramado_at. Los renglones nuevos nacen SIN TOCAR: sin motivo,
-- dueño, conteos, banderas de SIESA ni recolectado_por. Se copia la identidad y la foto del
-- catálogo (descripción, unidad, factor, rotación, grupo, categoría, stocks, consumo, sugerido,
-- peso, clase, bucket) y la cantidad_admin ORIGINAL.
-- Renglones con el mismo (codigo_item, unidad_medida, factor) en varias partes origen se
-- FUSIONAN en uno solo sumando cantidad_admin y sugerido (la cola trabaja por (parte, codigo_item): dos
-- renglones idénticos en la misma parte serían un duplicado visible). Las presentaciones
-- distintas (otra unidad o factor) se conservan separadas.
--
-- GRUPO CERRADO
-- La cola (047/055) solo trabaja grupos 'abierto'. Si el grupo está 'cerrado' se reabre
-- (estado = 'abierto', cerrado_at = NULL): se cierra de nuevo con el «Cerrar grupo» normal. Hay
-- un único grupo abierto por ruta (idx_grupos_abierto_unico, 046): si ya hay otro abierto para
-- origen -> destino se rechaza con TRASLADOS_GRUPO_REABRIR_CONFLICTO (409) y no se escribe nada.
--
-- PARTE NUEVA
-- estado 'Creado', sin dueño, disponible_at y publicado_at = now(), parte_num = mayor del grupo + 1,
-- parte_de NULL (viene de varias partes; el linaje queda en traslados_items.reprogramado_en),
-- flujo/origen/destino del grupo, criterios y admin_id de la parte origen más reciente.
--
-- ERRORES: TRASLADOS_GRUPO_REQUERIDO, TRASLADOS_USUARIO_VACIO, TRASLADOS_GRUPO_NO_EXISTE,
-- TRASLADOS_NADA_QUE_REPROGRAMAR (sin elegibles; también un segundo clic),
-- TRASLADOS_GRUPO_REABRIR_CONFLICTO, TRASLADOS_ESTADO_CAMBIADO (carrera: se deshace todo).
--
-- SERIALIZACIÓN
-- pg_advisory_xact_lock(hashtext('traslados_grupo:' || grupo)) como PRIMERA sentencia (el mismo de
-- la 047), luego la fila del grupo y los renglones elegibles FOR UPDATE (por id). Un doble clic
-- espera el lock, encuentra los renglones ya marcados y responde NADA_QUE_REPROGRAMAR.
-- `lock_timeout = '5s'`: si no consigue el lock falla con 55P03 (el backend responde 503).
--
-- COMPATIBILIDAD (ADITIVO): dos funciones y cuatro columnas nuevas; nada existente las usa.
-- SEGURIDAD: SECURITY DEFINER + search_path fijo; EXECUTE solo para service_role.
-- Una sola transacción. La verificación va DESPUÉS del COMMIT: el SQL Editor muestra la última.
--
-- ORDEN: 046 -> 047 -> ... -> 056 -> (057) -> 058.
-- ---------------------------------------------------------------------------

BEGIN;
SET LOCAL lock_timeout = '3s';

-- Guarda de instalación (dentro de la transacción: si falla no se aplica nada).
DO $$
BEGIN
  IF to_regclass('public.traslados_grupos') IS NULL THEN
    RAISE EXCEPTION '058 requiere la 046 (traslados_grupos no existe)';
  END IF;
  IF to_regprocedure('traslados_item_sin_tocar(numeric, text, boolean)') IS NULL THEN
    RAISE EXCEPTION '058 requiere la 047 (traslados_item_sin_tocar no existe)';
  END IF;
  IF to_regprocedure('traslados_cerrar_traslado(uuid, uuid, text)') IS NULL
     OR (SELECT COUNT(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
            AND column_name IN ('cerrado_sin_recolectar_por', 'cerrado_sin_recolectar_at')) <> 2 THEN
    RAISE EXCEPTION '058 requiere la 056 (traslados_cerrar_traslado no existe)';
  END IF;
END $$;

-- ─── 1. Marcas ──────────────────────────────────────────────────────────────

ALTER TABLE traslados_items
  ADD COLUMN IF NOT EXISTS reprogramado_en uuid,
  ADD COLUMN IF NOT EXISTS reprogramado_at timestamptz;

COMMENT ON COLUMN traslados_items.reprogramado_en IS
  'Parte nueva donde se copió este renglón «cerrado_sin_recolectar» (058). NULL = no reprogramado. Sin FK a propósito: la marca persiste aunque la parte nueva se borre.';
COMMENT ON COLUMN traslados_items.reprogramado_at IS
  'Instante en que se copió el renglón a una parte nueva (058).';

ALTER TABLE traslados_despachos
  ADD COLUMN IF NOT EXISTS reprogramado_por text,
  ADD COLUMN IF NOT EXISTS reprogramado_at  timestamptz;

COMMENT ON COLUMN traslados_despachos.reprogramado_por IS
  'Admin que creó esta parte con «Crear parte con lo no recolectado» (058). NULL = no nació así.';
COMMENT ON COLUMN traslados_despachos.reprogramado_at IS
  'Instante de creación de esta parte con «Crear parte con lo no recolectado» (058).';

-- ─── 2. Vista previa (solo lectura) ─────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reprogramar_no_recolectado_conteo(
  p_grupo  uuid
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_grupo     traslados_grupos%ROWTYPE;
  v_origen    integer;
  v_renglones integer;
  v_partes    jsonb;
  v_muestra   jsonb;
  v_conflicto boolean;
BEGIN
  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_NO_EXISTE'; END IF;

  SELECT COUNT(*) INTO v_origen
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE;

  -- Renglones que se crearían: la fusión por (codigo_item, unidad_medida, factor).
  SELECT COUNT(*) INTO v_renglones FROM (
    SELECT 1
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.grupo_id = p_grupo
       AND i.motivo = 'cerrado_sin_recolectar'
       AND i.reprogramado_en IS NULL
       AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
       AND d.inactivo IS NOT TRUE
     GROUP BY i.codigo_item, i.unidad_medida, i.factor
  ) u;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'parte_id', x.id, 'parte_num', x.parte_num, 'estado', x.estado, 'renglones', x.n)
           ORDER BY COALESCE(x.parte_num, 1), x.id), '[]'::jsonb)
    INTO v_partes
    FROM (
      SELECT d.id, d.parte_num, d.estado, COUNT(*) AS n
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.grupo_id = p_grupo
         AND i.motivo = 'cerrado_sin_recolectar'
         AND i.reprogramado_en IS NULL
         AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
         AND d.inactivo IS NOT TRUE
       GROUP BY d.id, d.parte_num, d.estado
    ) x;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'codigo_item', m.codigo_item, 'descripcion', m.descripcion,
           'unidad_medida', m.unidad_medida, 'cantidad_admin', m.cantidad_admin,
           'parte_num', m.parte_num) ORDER BY COALESCE(m.parte_num, 1), m.codigo_item, m.id), '[]'::jsonb)
    INTO v_muestra
    FROM (
      SELECT i.id, i.codigo_item, i.descripcion, i.unidad_medida, i.cantidad_admin, d.parte_num
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.grupo_id = p_grupo
         AND i.motivo = 'cerrado_sin_recolectar'
         AND i.reprogramado_en IS NULL
         AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
         AND d.inactivo IS NOT TRUE
       ORDER BY i.codigo_item, i.id
       LIMIT 20
    ) m;

  -- ¿Reabrir el grupo chocaría con otro grupo abierto de la misma ruta?
  v_conflicto := v_grupo.estado <> 'abierto'
    AND EXISTS (SELECT 1 FROM traslados_grupos g
                 WHERE g.id <> p_grupo AND g.estado = 'abierto'
                   AND g.origen = v_grupo.origen AND g.destino = v_grupo.destino);

  RETURN jsonb_build_object(
    'grupo_id', p_grupo,
    'grupo_estado', v_grupo.estado,
    'renglones_origen', v_origen,
    'renglones', v_renglones,
    'partes_origen', v_partes,
    'muestra', v_muestra,
    'reabre_grupo', v_grupo.estado <> 'abierto',
    'bloqueado_por_grupo_abierto', v_conflicto
  );
END
$$;

-- ─── 3. Crear la parte ──────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reprogramar_no_recolectado(
  p_grupo  uuid,
  p_admin  text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_grupo    traslados_grupos%ROWTYPE;
  v_base     traslados_despachos%ROWTYPE;
  v_nueva    traslados_despachos%ROWTYPE;
  v_origen   integer;
  v_creados  integer;
  v_marcados integer;
  v_partes   jsonb;
  v_reabierto boolean := false;
  v_ahora    timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;
  IF p_admin IS NULL OR btrim(p_admin) = '' THEN RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO'; END IF;

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_NO_EXISTE'; END IF;

  -- Renglones elegibles bloqueados en orden de id (antes de contarlos y marcarlos).
  PERFORM i.id
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE
   ORDER BY i.id
     FOR UPDATE OF i;

  SELECT COUNT(*) INTO v_origen
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE;

  -- Sin elegibles (o un segundo clic): no se reabre ni se crea nada.
  IF v_origen = 0 THEN RAISE EXCEPTION 'TRASLADOS_NADA_QUE_REPROGRAMAR'; END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'parte_id', x.id, 'parte_num', x.parte_num, 'estado', x.estado, 'renglones', x.n)
           ORDER BY COALESCE(x.parte_num, 1), x.id), '[]'::jsonb)
    INTO v_partes
    FROM (
      SELECT d.id, d.parte_num, d.estado, COUNT(*) AS n
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.grupo_id = p_grupo
         AND i.motivo = 'cerrado_sin_recolectar'
         AND i.reprogramado_en IS NULL
         AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
         AND d.inactivo IS NOT TRUE
       GROUP BY d.id, d.parte_num, d.estado
    ) x;

  -- Parte origen más reciente: de ahí se heredan criterios y admin_id.
  SELECT d.* INTO v_base
    FROM traslados_despachos d
   WHERE d.id IN (SELECT (e->>'parte_id')::uuid FROM jsonb_array_elements(v_partes) e)
   ORDER BY COALESCE(d.parte_num, 1) DESC, d.created_at DESC
   LIMIT 1;

  -- Grupo cerrado: se reabre para que la cola lo trabaje (un solo abierto por ruta).
  IF v_grupo.estado <> 'abierto' THEN
    IF EXISTS (SELECT 1 FROM traslados_grupos g
                WHERE g.id <> p_grupo AND g.estado = 'abierto'
                  AND g.origen = v_grupo.origen AND g.destino = v_grupo.destino) THEN
      RAISE EXCEPTION 'TRASLADOS_GRUPO_REABRIR_CONFLICTO';
    END IF;
    BEGIN
      UPDATE traslados_grupos SET estado = 'abierto', cerrado_at = NULL WHERE id = p_grupo;
    EXCEPTION WHEN unique_violation THEN
      -- Otro admin abrió un grupo en la misma ruta entre la verificación y la reapertura (23505).
      RAISE EXCEPTION 'TRASLADOS_GRUPO_REABRIR_CONFLICTO';
    END;
    v_reabierto := true;
  END IF;

  v_ahora := clock_timestamp();

  INSERT INTO traslados_despachos (
    flujo, origen, destino, criterios, admin_id, despachador_id,
    estado, disponible_at, publicado_at, parte_de, parte_num, grupo_id,
    reprogramado_por, reprogramado_at
  ) VALUES (
    COALESCE(v_grupo.flujo, v_base.flujo, 'llano'), v_grupo.origen, v_grupo.destino,
    v_base.criterios, v_base.admin_id, NULL,
    'Creado', now(), now(), NULL,
    (SELECT COALESCE(MAX(COALESCE(x.parte_num, 1)), 1) + 1 FROM traslados_despachos x WHERE x.grupo_id = p_grupo),
    p_grupo,
    btrim(p_admin), v_ahora
  )
  RETURNING * INTO v_nueva;

  -- COPIA limpia: identidad + foto del catálogo + cantidad_admin original. Los renglones con el mismo
  -- (codigo_item, unidad_medida, factor) se fusionan sumando cantidad_admin; el resto de campos sale
  -- del primer renglón (menor id).
  WITH elegibles AS (
    SELECT i.*
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.grupo_id = p_grupo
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
  SELECT v_nueva.id, a.codigo_item, a.descripcion, a.unidad_medida, a.factor, a.rotacion, a.grupo, a.categoria,
         a.stock_origen, a.stock_destino, a.consumo_destino, a.stock_seguridad, a.total_sugerido, a.peso_unitario,
         a.clase, a.bucket, a.total_admin
    FROM agrupados a
   WHERE a.rn = 1;
  GET DIAGNOSTICS v_creados = ROW_COUNT;

  -- Marca los orígenes: nunca se copian de nuevo (idempotencia).
  UPDATE traslados_items i
     SET reprogramado_en = v_nueva.id,
         reprogramado_at = v_ahora
    FROM traslados_despachos d
   WHERE d.id = i.despacho_id
     AND d.grupo_id = p_grupo
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE;
  GET DIAGNOSTICS v_marcados = ROW_COUNT;

  -- Los renglones están bloqueados: si no coincide, algo cambió por fuera del lock. Se deshace todo.
  IF v_creados = 0 OR v_marcados <> v_origen THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

  RETURN jsonb_build_object(
    'despacho_id', v_nueva.id,
    'parte_num', v_nueva.parte_num,
    'renglones', v_creados,
    'renglones_origen', v_origen,
    'partes_origen', v_partes,
    'grupo_reabierto', v_reabierto
  );
END
$$;

-- ─── 4. Permisos ────────────────────────────────────────────────────────────

REVOKE ALL ON FUNCTION traslados_reprogramar_no_recolectado(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_no_recolectado_conteo(uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION traslados_reprogramar_no_recolectado(uuid, text)  TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reprogramar_no_recolectado_conteo(uuid) TO service_role;

-- PostgREST cachea el esquema: sin esto supabase.rpc() puede responder PGRST202. La notificación
-- se entrega al confirmar la transacción.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ─── Verificación (después del COMMIT: es la sentencia cuyo resultado muestra el Editor) ───
-- Esperado: funciones_esperadas_2 = 2 · ejecutables_por_anon_esperadas_0 = 0 ·
-- columnas_items_esperadas_2 = 2 · columnas_despachos_esperadas_2 = 2

SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reprogramar_no_recolectado',
                        'traslados_reprogramar_no_recolectado_conteo'))                     AS funciones_esperadas_2,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reprogramar_no_recolectado',
                        'traslados_reprogramar_no_recolectado_conteo')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                 AS ejecutables_por_anon_esperadas_0,
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'traslados_items'
      AND column_name IN ('reprogramado_en', 'reprogramado_at'))                            AS columnas_items_esperadas_2,
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
      AND column_name IN ('reprogramado_por', 'reprogramado_at'))                           AS columnas_despachos_esperadas_2;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- Las partes creadas con esta función quedan como partes normales (sus renglones no se tocan).
--
-- DROP FUNCTION IF EXISTS traslados_reprogramar_no_recolectado(uuid, text);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_no_recolectado_conteo(uuid);
-- ALTER TABLE traslados_items DROP COLUMN IF EXISTS reprogramado_en, DROP COLUMN IF EXISTS reprogramado_at;
-- ALTER TABLE traslados_despachos DROP COLUMN IF EXISTS reprogramado_por, DROP COLUMN IF EXISTS reprogramado_at;
