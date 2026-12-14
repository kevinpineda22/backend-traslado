-- ---------------------------------------------------------------------------
-- 059 — Priorización de Llano: «Reprogramar parte» (por PARTE, no por grupo)
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  REQUIERE LA 058 YA APLICADA (sus columnas reprogramado_*) Y, por ella,   ║
-- ║  la 046, 047 y 056. Una guarda dentro de la transacción ABORTA con un     ║
-- ║  error claro si falta alguna. Se aplica ENTERO, una vez, en el SQL Editor ║
-- ║  de Supabase; después se corre sql/tests/059_reprogramar_parte_checks.sql ║
-- ║  (debe terminar en "TODOS OK"). Es idempotente.                           ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ CAMBIA RESPECTO DE LA 058
-- La 058 reprogramaba por GRUPO (todas las partes juntas) y siempre en el mismo grupo. El negocio
-- necesita reprogramar UNA parte (p. ej. «Parte 17») y que la parte nueva entre al grupo ABIERTO de
-- la ruta, que casi siempre es otro (el grupo de la parte origen suele estar cerrado).
--   · DROP de las dos funciones por grupo de la 058 (queda un solo camino).
--   · Se CONSERVAN las columnas de la 058 (traslados_items.reprogramado_en / reprogramado_at y
--     traslados_despachos.reprogramado_por / reprogramado_at): las partes y marcas ya creadas siguen
--     siendo válidas.
--   · traslados_reprogramar_parte_conteo(p_parte) -> jsonb   (STABLE, solo lectura)
--   · traslados_reprogramar_parte(p_parte, p_admin) -> jsonb
--
-- REGLA DE ELEGIBILIDAD (misma en la vista previa y en la creación; sobre UNA parte)
-- Un renglón es elegible si, a la vez:
--   · pertenece a la parte p_parte y tiene motivo = 'cerrado_sin_recolectar';
--   · reprogramado_en IS NULL (nunca se copió: idempotencia);
--   · su parte ya salió de la recolección: estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion',
--     'Auditado', 'Recibido_con_inconsistencia') (lista POSITIVA; 'Rechazado' queda fuera, igual que
--     Borrador, Creado y En_recoleccion). La lista se repite idéntica en cada consulta (plpgsql no
--     permite definirla una vez); un test estático verifica que las copias coincidan;
--   · su parte NO está inactiva.
-- Por qué: «Reactivar» (056) solo actúa sobre partes inactivas en Creado / En_recoleccion y devuelve
-- a la cola los renglones 'cerrado_sin_recolectar'; copiarlos también duplicaría el producto.
-- Sin renglones elegibles (parte inexistente para este fin, inactiva, Rechazado, ya reprogramada o
-- un segundo clic) -> TRASLADOS_NADA_QUE_REPROGRAMAR y no se escribe nada.
-- RE-REPROGRAMAR (intencional): los renglones de la parte nueva son normales; si esa parte se cierra
-- después con «Cerrar traslado», sus renglones 'cerrado_sin_recolectar' vuelven a ser elegibles.
--
-- GRUPO DESTINO (dónde nace la parte nueva)
--   a) Si el grupo de la parte origen está 'abierto': ese mismo grupo.
--   b) Si está 'cerrado' y hay OTRO grupo 'abierto' en la misma ruta (origen, destino): ese grupo
--      (hay a lo sumo uno: idx_grupos_abierto_unico, 046). El grupo origen NO se reabre.
--   c) Si está 'cerrado' y no hay otro abierto: se reabre el grupo origen (estado = 'abierto',
--      cerrado_at = NULL). Si otro admin abre uno en la ruta justo en ese instante, el UPDATE choca
--      con el índice único (23505) y se responde TRASLADOS_GRUPO_REABRIR_CONFLICTO (409; reintentar
--      cae en el caso b).
-- parte_num = mayor del grupo destino + 1; estado 'Creado'; sin dueño; disponible_at / publicado_at =
-- now(); flujo / origen / destino del grupo destino; criterios y admin_id de la parte origen.
-- parte_de = la parte origen (trazabilidad «viene de»; ver abajo). La reprogramación queda
-- registrada en reprogramado_por / reprogramado_at de la parte nueva y reprogramado_en de los
-- renglones origen (sin FK: la marca persiste aunque la parte nueva se borre).
--
-- parte_de ENTRE GRUPOS
-- parte_de es solo trazabilidad (032). Único uso en el backend: la clave de requisición del aviso de
-- capacidad (priorizacion.service clavesDeRequisicion), que sube por parte_de hasta la raíz y usa el
-- grupo de la raíz: la parte nueva cuenta como parte de la requisición ORIGINAL (no como una
-- requisición más), lo que evita inflar «veces en riesgo». Ni la compuerta de cierre, ni
-- efectosPostCierre, ni cerrar grupo, ni la cola leen parte_de.
--
-- COPIA, NUNCA MOVER
-- La parte origen y sus renglones no cambian salvo la marca reprogramado_en / reprogramado_at. Los
-- renglones nuevos nacen SIN TOCAR (sin motivo, dueño, conteos, flags SIESA ni recolectado_por) con la
-- identidad, la foto del catálogo y la cantidad_admin ORIGINAL. Renglones de la misma parte con el
-- mismo (codigo_item, unidad_medida, factor) se fusionan sumando cantidad_admin y sugerido (el resto
-- sale del de menor id); las presentaciones distintas se conservan separadas.
--
-- IDS Y NÚMEROS: las respuestas identifican las partes por id (parte_id / parte_origen_id /
-- despacho_id / grupo_destino_id). `parte_num_bd` y `parte_origen_num_bd` son el parte_num CRUDO de la
-- base; NO son la etiqueta «Parte N» del Monitor.
--
-- CERRAR GRUPO DESPUÉS: si «Cerrar grupo» corre sobre el grupo destino, lo SIN TOCAR de la parte nueva
-- vuelve al Borrador de la ruta (próxima publicación) y los renglones ORIGEN siguen marcados
-- (reprogramado_en). Es intencional: evita duplicar el producto con el Borrador.
--
-- VISTA PREVIA: renglones elegibles, muestra (20) y datos del destino. Cada renglón de la muestra trae
-- `ya_en_destino`: true si ese codigo_item ya está en una parte VIVA (Creado / En_recoleccion, activa)
-- del grupo destino, para avisar de un posible duplicado. `duplicados_en_destino` cuenta los
-- codigo_item distintos con esa condición sobre TODOS los elegibles.
--
-- SERIALIZACIÓN Y ORDEN DE LOCKS (evita deadlocks)
-- ORDEN FIJO: (1) lock advisory del grupo ORIGEN, (2) fila del grupo origen, (3) fila de la parte
-- origen, (4) si el destino es otro grupo: su lock advisory (hashtext('traslados_grupo:' || destino),
-- el mismo que usa reclamar) y su fila, (5) renglones elegibles por id. El destino se resuelve DESPUÉS
-- de tener el lock del origen y se re-verifica tras bloquearlo (si dejó de estar abierto ->
-- TRASLADOS_ESTADO_CAMBIADO). Quien toma dos locks siempre toma primero el del origen (un grupo
-- cerrado); quien trabaja un grupo abierto (reclamar, otra reprogramación con origen abierto) toma
-- uno solo: no hay ciclo posible. `lock_timeout = '5s'`: 55P03 -> 503 COLA_OCUPADA.
--
-- ERRORES: TRASLADOS_PARTE_REQUERIDA, TRASLADOS_USUARIO_VACIO, TRASLADOS_PARTE_NO_EXISTE,
-- TRASLADOS_PARTE_SIN_GRUPO, TRASLADOS_NADA_QUE_REPROGRAMAR, TRASLADOS_GRUPO_REABRIR_CONFLICTO,
-- TRASLADOS_ESTADO_CAMBIADO (carrera: se deshace todo).
--
-- SEGURIDAD: SECURITY DEFINER + search_path fijo; EXECUTE solo para service_role.
-- Una sola transacción. La verificación va DESPUÉS del COMMIT: el SQL Editor muestra la última.
-- ORDEN: ... -> 056 -> 057 -> 058 -> 059.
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
            AND column_name IN ('reprogramado_por', 'reprogramado_at', 'parte_de')) <> 3 THEN
    RAISE EXCEPTION '059 requiere la 058 (columnas reprogramado_* no existen)';
  END IF;
  IF to_regclass('public.traslados_grupos') IS NULL THEN
    RAISE EXCEPTION '059 requiere la 046 (traslados_grupos no existe)';
  END IF;
  IF to_regprocedure('traslados_item_sin_tocar(numeric, text, boolean)') IS NULL THEN
    RAISE EXCEPTION '059 requiere la 047 (traslados_item_sin_tocar no existe)';
  END IF;
  IF to_regprocedure('traslados_cerrar_traslado(uuid, uuid, text)') IS NULL THEN
    RAISE EXCEPTION '059 requiere la 056 (traslados_cerrar_traslado no existe)';
  END IF;
END $$;

-- ─── 1. Se retira el camino por grupo de la 058 ─────────────────────────────

DROP FUNCTION IF EXISTS traslados_reprogramar_no_recolectado(uuid, text);
DROP FUNCTION IF EXISTS traslados_reprogramar_no_recolectado_conteo(uuid);

-- ─── 2. Vista previa (solo lectura) ─────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reprogramar_parte_conteo(
  p_parte  uuid
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_src       traslados_despachos%ROWTYPE;
  v_gsrc      traslados_grupos%ROWTYPE;
  v_dest      uuid;
  v_origen    integer;
  v_renglones integer;
  v_dups      integer;
  v_muestra   jsonb;
BEGIN
  IF p_parte IS NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_REQUERIDA'; END IF;

  SELECT * INTO v_src FROM traslados_despachos WHERE id = p_parte;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;
  IF v_src.grupo_id IS NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_SIN_GRUPO'; END IF;
  SELECT * INTO v_gsrc FROM traslados_grupos WHERE id = v_src.grupo_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_SIN_GRUPO'; END IF;

  -- Grupo destino: el propio si está abierto; si no, el abierto de la ruta; si no, se reabre el propio.
  IF v_gsrc.estado = 'abierto' THEN
    v_dest := v_gsrc.id;
  ELSE
    SELECT g.id INTO v_dest FROM traslados_grupos g
     WHERE g.id <> v_gsrc.id AND g.estado = 'abierto'
       AND g.origen = v_gsrc.origen AND g.destino = v_gsrc.destino;
    IF v_dest IS NULL THEN v_dest := v_gsrc.id; END IF;
  END IF;

  SELECT COUNT(*) INTO v_origen
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.id = p_parte
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE;

  SELECT COUNT(*) INTO v_renglones FROM (
    SELECT 1
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.id = p_parte
       AND i.motivo = 'cerrado_sin_recolectar'
       AND i.reprogramado_en IS NULL
       AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
       AND d.inactivo IS NOT TRUE
     GROUP BY i.codigo_item, i.unidad_medida, i.factor
  ) u;

  SELECT COUNT(DISTINCT i.codigo_item) INTO v_dups
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.id = p_parte
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE
     AND EXISTS (SELECT 1 FROM traslados_items x
                   JOIN traslados_despachos dx ON dx.id = x.despacho_id
                  WHERE dx.grupo_id = v_dest AND dx.estado IN ('Creado', 'En_recoleccion')
                    AND dx.inactivo IS NOT TRUE AND x.codigo_item = i.codigo_item);

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'codigo_item', m.codigo_item, 'descripcion', m.descripcion,
           'unidad_medida', m.unidad_medida, 'cantidad_admin', m.cantidad_admin,
           'ya_en_destino', m.ya_en_destino) ORDER BY m.codigo_item, m.id), '[]'::jsonb)
    INTO v_muestra
    FROM (
      SELECT i.id, i.codigo_item, i.descripcion, i.unidad_medida, i.cantidad_admin,
             EXISTS (SELECT 1 FROM traslados_items x
                       JOIN traslados_despachos dx ON dx.id = x.despacho_id
                      WHERE dx.grupo_id = v_dest AND dx.estado IN ('Creado', 'En_recoleccion')
                        AND dx.inactivo IS NOT TRUE AND x.codigo_item = i.codigo_item) AS ya_en_destino
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.id = p_parte
         AND i.motivo = 'cerrado_sin_recolectar'
         AND i.reprogramado_en IS NULL
         AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
         AND d.inactivo IS NOT TRUE
       ORDER BY i.codigo_item, i.id
       LIMIT 20
    ) m;

  RETURN jsonb_build_object(
    'parte_id', p_parte,
    'parte_num_bd', v_src.parte_num,
    'parte_origen_id', p_parte,
    'parte_estado', v_src.estado,
    'grupo_origen_id', v_gsrc.id,
    'grupo_destino_id', v_dest,
    'mismo_grupo', v_dest = v_gsrc.id,
    'reabre_grupo', v_dest = v_gsrc.id AND v_gsrc.estado <> 'abierto',
    'renglones_origen', v_origen,
    'renglones', v_renglones,
    'duplicados_en_destino', v_dups,
    'muestra', v_muestra
  );
END
$$;

-- ─── 3. Crear la parte ──────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reprogramar_parte(
  p_parte  uuid,
  p_admin  text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_src       traslados_despachos%ROWTYPE;
  v_gsrc      traslados_grupos%ROWTYPE;
  v_gdst      traslados_grupos%ROWTYPE;
  v_nueva     traslados_despachos%ROWTYPE;
  v_grupo_id  uuid;
  v_origen    integer;
  v_creados   integer;
  v_marcados  integer;
  v_reabierto boolean := false;
  v_ahora     timestamptz;
BEGIN
  IF p_parte IS NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_REQUERIDA'; END IF;
  IF p_admin IS NULL OR btrim(p_admin) = '' THEN RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO'; END IF;

  -- Lectura sin lock solo para conocer el grupo origen (se relee con lock más abajo).
  SELECT grupo_id INTO v_grupo_id FROM traslados_despachos WHERE id = p_parte;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;
  IF v_grupo_id IS NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_SIN_GRUPO'; END IF;

  -- (1) lock advisory del grupo ORIGEN, (2) su fila, (3) la fila de la parte origen.
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || v_grupo_id));
  SELECT * INTO v_gsrc FROM traslados_grupos WHERE id = v_grupo_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_SIN_GRUPO'; END IF;
  SELECT * INTO v_src FROM traslados_despachos WHERE id = p_parte FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;
  IF v_src.grupo_id IS DISTINCT FROM v_grupo_id THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

  -- (4) Grupo destino: el propio si está abierto; si no, el abierto de la ruta (otro lock, siempre
  -- DESPUÉS del origen); si no hay, se reabre el propio (más abajo).
  IF v_gsrc.estado = 'abierto' THEN
    v_gdst := v_gsrc;
  ELSE
    SELECT * INTO v_gdst FROM traslados_grupos g
     WHERE g.id <> v_gsrc.id AND g.estado = 'abierto'
       AND g.origen = v_gsrc.origen AND g.destino = v_gsrc.destino;
    IF FOUND THEN
      PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || v_gdst.id));
      SELECT * INTO v_gdst FROM traslados_grupos g WHERE g.id = v_gdst.id FOR UPDATE;
      -- Re-verificación bajo el lock: si se cerró mientras esperábamos, se aborta (reintentar es seguro).
      IF v_gdst.estado <> 'abierto' THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;
    ELSE
      v_gdst := v_gsrc;
    END IF;
  END IF;

  -- (5) Renglones elegibles de la parte, bloqueados en orden de id.
  PERFORM i.id
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.id = p_parte
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE
   ORDER BY i.id
     FOR UPDATE OF i;

  SELECT COUNT(*) INTO v_origen
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.id = p_parte
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE;

  -- Sin elegibles (o un segundo clic): no se reabre ni se crea nada.
  IF v_origen = 0 THEN RAISE EXCEPTION 'TRASLADOS_NADA_QUE_REPROGRAMAR'; END IF;

  -- Sin otro grupo abierto en la ruta: se reabre el grupo origen (un solo abierto por ruta).
  IF v_gdst.estado <> 'abierto' THEN
    BEGIN
      UPDATE traslados_grupos SET estado = 'abierto', cerrado_at = NULL WHERE id = v_gdst.id;
    EXCEPTION WHEN unique_violation THEN
      -- Otro admin abrió un grupo en la misma ruta entre la búsqueda y la reapertura (23505).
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
    COALESCE(v_gdst.flujo, v_src.flujo, 'llano'), v_gdst.origen, v_gdst.destino,
    v_src.criterios, v_src.admin_id, NULL,
    'Creado', now(), now(), p_parte,
    (SELECT COALESCE(MAX(COALESCE(x.parte_num, 1)), 1) + 1 FROM traslados_despachos x WHERE x.grupo_id = v_gdst.id),
    v_gdst.id,
    btrim(p_admin), v_ahora
  )
  RETURNING * INTO v_nueva;

  -- COPIA limpia: identidad + foto del catálogo + cantidad_admin original. Renglones con el mismo
  -- (codigo_item, unidad_medida, factor) se fusionan sumando cantidad_admin y sugerido; el resto sale
  -- del primer renglón (menor id).
  WITH elegibles AS (
    SELECT i.*
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.id = p_parte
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
     AND d.id = p_parte
     AND i.motivo = 'cerrado_sin_recolectar'
     AND i.reprogramado_en IS NULL
     AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia')
     AND d.inactivo IS NOT TRUE;
  GET DIAGNOSTICS v_marcados = ROW_COUNT;

  -- Los renglones están bloqueados: si no coincide, algo cambió por fuera del lock. Se deshace todo.
  IF v_creados = 0 OR v_marcados <> v_origen THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

  RETURN jsonb_build_object(
    'despacho_id', v_nueva.id,
    'parte_num_bd', v_nueva.parte_num,
    'grupo_destino_id', v_gdst.id,
    'grupo_origen_id', v_gsrc.id,
    'mismo_grupo', v_gdst.id = v_gsrc.id,
    'grupo_reabierto', v_reabierto,
    'parte_origen_id', p_parte,
    'parte_origen_num_bd', v_src.parte_num,
    'renglones', v_creados,
    'renglones_origen', v_origen
  );
END
$$;

-- ─── 4. Permisos ────────────────────────────────────────────────────────────

REVOKE ALL ON FUNCTION traslados_reprogramar_parte(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_parte_conteo(uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION traslados_reprogramar_parte(uuid, text)  TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reprogramar_parte_conteo(uuid) TO service_role;

-- PostgREST cachea el esquema: sin esto supabase.rpc() puede responder PGRST202. La notificación
-- se entrega al confirmar la transacción.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ─── Verificación (después del COMMIT: es la sentencia cuyo resultado muestra el Editor) ───
-- Esperado: funciones_nuevas_esperadas_2 = 2 · ejecutables_por_anon_esperadas_0 = 0 ·
-- funciones_058_esperadas_0 = 0 · columnas_items_esperadas_2 = 2 · columnas_despachos_esperadas_2 = 2

SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reprogramar_parte', 'traslados_reprogramar_parte_conteo'))   AS funciones_nuevas_esperadas_2,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reprogramar_parte', 'traslados_reprogramar_parte_conteo')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                     AS ejecutables_por_anon_esperadas_0,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reprogramar_no_recolectado',
                        'traslados_reprogramar_no_recolectado_conteo'))                         AS funciones_058_esperadas_0,
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'traslados_items'
      AND column_name IN ('reprogramado_en', 'reprogramado_at'))                                AS columnas_items_esperadas_2,
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
      AND column_name IN ('reprogramado_por', 'reprogramado_at'))                               AS columnas_despachos_esperadas_2;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- Las partes creadas quedan como partes normales. Para volver al camino por grupo, reaplicar la 058
-- (CREATE OR REPLACE de sus dos funciones).
--
-- DROP FUNCTION IF EXISTS traslados_reprogramar_parte(uuid, text);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_parte_conteo(uuid);
