-- ---------------------------------------------------------------------------
-- 054 — Priorización de Llano: la cola reparte por CATEGORÍA
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  Se aplica ENTERO, UNA vez, en el SQL Editor de Supabase. Exige la 047,   ║
-- ║  la 049 y la 053. Después se corre sql/tests/054_por_categoria_checks.sql ║
-- ║  (debe terminar en "TODOS OK"). Es idempotente.                           ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
-- La 047 arma cada tanda con lo más urgente de TODO el traslado (bucket, consumo), sin mirar
-- la categoría. En un traslado de 1.519 renglones y 44 categorías eso le da a cada persona 3
-- de papel (cuarto piso), 5 de granos, 2 de licores... y la obliga a recorrer la bodega entera
-- en cada tanda (reporte de Girardota Parque -> Llano, 2026-12-10). Antes cada persona tomaba
-- una categoría y la sacaba completa.
--
-- QUÉ CAMBIA
--   traslados_reclamar (MISMA firma de la 047: no hay sobrecarga ni PGRST203)
--     Mismo cupo, misma unidad (despacho, código), mismas guardas. Cambia SOLO el orden en que
--     se eligen las unidades libres. La categoría es `traslados_items.grupo` (plan 001 de SIESA):
--       1. Primero sigue con SUS categorías (donde ya tiene productos asignados), la más reciente
--          primero: quien terminó sus 60 de ASEO recibe los siguientes 60 de ASEO.
--       2. Después, categorías que ningún compañero ACTIVO está trabajando.
--       3. Al final, categorías que un compañero activo también tiene (solo si no queda otra).
--     Dentro de cada nivel va primero la categoría con lo más urgente (la urgencia sigue
--     pesando, ahora entre categorías), y dentro de la categoría, el orden de siempre.
--     Si la categoría no llena el cupo (45 de GRANOS con cupo 60), se completa con la siguiente.
--     Renglones sin grupo cuentan como una categoría más ("sin grupo").
--
--   traslados_liberar (MISMA firma de la 047)
--     Sin el INTERCAMBIO: antes, al finalizar jornada, lo urgente del que se iba se metía en las
--     listas de los compañeros activos a cambio de lo menos urgente de ellos. Eso les mezclaba
--     categorías otra vez. Ahora lo sin tocar vuelve a la cola y lo toma quien siga esa
--     categoría. `intercambios` se sigue devolviendo, siempre en 0.
--
--   traslados_repartir (MISMA firma de la 053)
--     Al que se quedó sin trabajo se le pasan CATEGORÍAS ENTERAS del compañero más cargado:
--     primero las que el compañero todavía no empezó y, entre esas, las menos urgentes. A lo
--     sumo una categoría queda partida (la última, por el tope de la mitad / tanda).
--
-- QUÉ NO CAMBIA: cupos (vienen de la config), guardas de la 049 (reclamar_extra delega en
-- traslados_reclamar y hereda el orden nuevo), terminar, cierre de partes, conteos.
--
-- ROLLBACK: volver a correr de la 047 los bloques CREATE OR REPLACE FUNCTION traslados_reclamar
-- y traslados_liberar, y de la 053 el de traslados_repartir. Los datos no se tocan.
-- ---------------------------------------------------------------------------

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean)') IS NULL
     OR to_regprocedure('traslados_cola_conteo(uuid, text)') IS NULL
     OR to_regprocedure('traslados_repartir(uuid, text, integer, integer, integer)') IS NULL THEN
    RAISE EXCEPTION '054 necesita la 047, la 049 y la 053 aplicadas antes.';
  END IF;
END $$;

-- ─── RECLAMAR por categoría ─────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reclamar(
  p_grupo         uuid,
  p_usuario       text,
  p_cupo_inicial  integer DEFAULT 120,
  p_cupo_extra    integer DEFAULT 40,
  p_extra         boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_sesion     traslados_grupo_sesiones%ROWTYPE;
  v_grupo      traslados_grupos%ROWTYPE;
  v_ultimo     text;
  v_en_uso     integer;
  v_faltan     integer;
  v_renglones  integer := 0;
  v_unidades   integer := 0;
  v_partes     uuid[];
  v_cola       integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  IF p_usuario IS NULL OR btrim(p_usuario) = '' THEN
    RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO';
  END IF;

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TRASLADOS_GRUPO_NO_EXISTE';
  END IF;
  IF v_grupo.estado <> 'abierto' THEN
    RAISE EXCEPTION 'TRASLADOS_GRUPO_CERRADO';
  END IF;

  SELECT * INTO v_sesion
    FROM traslados_grupo_sesiones
   WHERE grupo_id = p_grupo AND lower(usuario) = lower(btrim(p_usuario)) AND estado = 'activa'
   FOR UPDATE;

  IF NOT FOUND THEN
    -- Quien declaró "Terminé mi lista" no vuelve a entrar (ver la 047).
    SELECT s.estado INTO v_ultimo
      FROM traslados_grupo_sesiones s
     WHERE s.grupo_id = p_grupo AND lower(s.usuario) = lower(btrim(p_usuario))
     ORDER BY s.abierta_at DESC, s.cerrada_at DESC NULLS FIRST
     LIMIT 1;
    IF v_ultimo = 'terminada' THEN
      RAISE EXCEPTION 'TRASLADOS_SESION_TERMINADA';
    END IF;

    INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo, abierta_at)
    VALUES (p_grupo, btrim(p_usuario), 'activa', GREATEST(COALESCE(p_cupo_inicial, 120), 0), clock_timestamp())
    RETURNING * INTO v_sesion;
  ELSIF p_extra THEN
    UPDATE traslados_grupo_sesiones
       SET cupo = cupo + GREATEST(COALESCE(p_cupo_extra, 40), 0)
     WHERE id = v_sesion.id
    RETURNING * INTO v_sesion;
  END IF;

  SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item) INTO v_en_uso
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND lower(i.asignado_a) = lower(v_sesion.usuario);

  v_faltan := GREATEST(v_sesion.cupo - v_en_uso, 0);

  IF v_faltan > 0 THEN
    -- Filas candidatas bloqueadas (FOR UPDATE plano, ver SERIALIZACIÓN en la 047).
    PERFORM i.id
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.grupo_id = p_grupo
       AND d.estado IN ('Creado', 'En_recoleccion')
       AND d.inactivo IS NOT TRUE
       AND i.asignado_a IS NULL
       AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)
     ORDER BY i.id
       FOR UPDATE OF i;

    WITH cand AS (
      SELECT i.id, i.despacho_id, i.codigo_item,
             COALESCE(i.bucket, 99)                          AS b,
             COALESCE(i.consumo_destino, 0)                  AS c,
             COALESCE(NULLIF(btrim(i.grupo), ''), '~sin grupo') AS cat
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.grupo_id = p_grupo
         AND d.estado IN ('Creado', 'En_recoleccion')
         AND d.inactivo IS NOT TRUE
         AND i.asignado_a IS NULL
         AND NOT EXISTS (SELECT 1 FROM traslados_items h  -- unidad libre entera: nunca se parte un producto
                           WHERE h.despacho_id = i.despacho_id AND h.codigo_item = i.codigo_item
                             AND (h.asignado_a IS NOT NULL
                               OR NOT traslados_item_sin_tocar(h.cantidad_despachador, h.motivo, h.agotado)))
         AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)
    ),
    unidades AS (
      SELECT despacho_id, codigo_item, MIN(b) AS b, MAX(c) AS c, MIN(cat) AS cat
        FROM cand
       GROUP BY despacho_id, codigo_item
    ),
    -- Quién trabaja cada categoría hoy (partes vivas, filas con dueño).
    duenios AS (
      SELECT COALESCE(NULLIF(btrim(i.grupo), ''), '~sin grupo') AS cat,
             bool_or(lower(i.asignado_a) = lower(v_sesion.usuario))                AS mia,
             MAX(i.asignado_at) FILTER (WHERE lower(i.asignado_a) = lower(v_sesion.usuario)) AS ultima,
             bool_or(lower(i.asignado_a) <> lower(v_sesion.usuario)
                     AND EXISTS (SELECT 1 FROM traslados_grupo_sesiones s
                                  WHERE s.grupo_id = p_grupo AND s.estado = 'activa'
                                    AND lower(s.usuario) = lower(i.asignado_a)))  AS ajena
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.grupo_id = p_grupo
         AND d.estado IN ('Creado', 'En_recoleccion')
         AND d.inactivo IS NOT TRUE
         AND NULLIF(i.asignado_a, '') IS NOT NULL
       GROUP BY 1
    ),
    categorias AS (
      SELECT u.cat,
             MIN(u.b) AS b,
             MAX(u.c) AS c,
             CASE WHEN COALESCE(bool_or(o.mia), false) THEN 0
                  WHEN COALESCE(bool_or(o.ajena), false) THEN 2
                  ELSE 1 END AS nivel,
             MAX(o.ultima) AS ultima
        FROM unidades u
        LEFT JOIN duenios o ON o.cat = u.cat
       GROUP BY u.cat
    ),
    elegidas AS (
      SELECT u.despacho_id, u.codigo_item
        FROM unidades u
        JOIN categorias k ON k.cat = u.cat
       ORDER BY k.nivel, k.ultima DESC NULLS LAST, k.b, k.c DESC, k.cat,
                u.b, u.c DESC, u.codigo_item, u.despacho_id
       LIMIT v_faltan
    ),
    movidos AS (
      UPDATE traslados_items i
         SET asignado_a = v_sesion.usuario, asignado_at = now()
        FROM elegidas e
       WHERE i.despacho_id = e.despacho_id
         AND i.codigo_item = e.codigo_item
         AND i.asignado_a IS NULL
         AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)
      RETURNING i.id, i.despacho_id, i.codigo_item
    )
    SELECT COUNT(*),
           COUNT(DISTINCT despacho_id::text || '|' || codigo_item),
           array_agg(DISTINCT despacho_id)
      INTO v_renglones, v_unidades, v_partes
      FROM movidos;
  END IF;

  SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item) INTO v_cola
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND i.asignado_a IS NULL
     AND NOT EXISTS (SELECT 1 FROM traslados_items h
                       WHERE h.despacho_id = i.despacho_id AND h.codigo_item = i.codigo_item
                         AND (h.asignado_a IS NOT NULL
                               OR NOT traslados_item_sin_tocar(h.cantidad_despachador, h.motivo, h.agotado)))
     AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado);

  RETURN jsonb_build_object(
    'sesion', jsonb_build_object(
      'id', v_sesion.id, 'usuario', v_sesion.usuario, 'estado', v_sesion.estado, 'cupo', v_sesion.cupo
    ),
    'cupo', v_sesion.cupo,
    'en_uso', v_en_uso + v_unidades,
    'nuevas_unidades', v_unidades,
    'nuevos_renglones', v_renglones,
    'partes_tocadas', to_jsonb(COALESCE(v_partes, ARRAY[]::uuid[])),
    'cola_restante', v_cola
  );
END;
$$;

-- ─── LIBERAR sin intercambio ────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_liberar(
  p_grupo        uuid,
  p_usuario      text,
  p_motivo       text DEFAULT NULL,
  p_forzado_por  text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_sesion       traslados_grupo_sesiones%ROWTYPE;
  v_a_cola       integer := 0;
  v_conservados  integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  IF p_usuario IS NULL OR btrim(p_usuario) = '' THEN
    RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO';
  END IF;

  SELECT * INTO v_sesion
    FROM traslados_grupo_sesiones
   WHERE grupo_id = p_grupo AND lower(usuario) = lower(btrim(p_usuario)) AND estado = 'activa'
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('sesion', NULL, 'a_cola', 0, 'intercambios', 0, 'conservados', 0);
  END IF;

  PERFORM i.id
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND lower(i.asignado_a) = lower(v_sesion.usuario)
   ORDER BY i.id
     FOR UPDATE OF i;

  -- Vuelve a la cola cada unidad ENTERA que es toda suya y está toda sin tocar. Si una
  -- presentación ya fue tocada, la unidad entera se queda con él (igual que la 047).
  WITH soltables AS (
    SELECT i.despacho_id, i.codigo_item
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.grupo_id = p_grupo
       AND d.estado IN ('Creado', 'En_recoleccion')
       AND d.inactivo IS NOT TRUE
     GROUP BY i.despacho_id, i.codigo_item
    HAVING COALESCE(bool_and(
             COALESCE(lower(i.asignado_a) = lower(v_sesion.usuario), false)
             AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)), false)
  )
  UPDATE traslados_items i
     SET asignado_a = NULL, asignado_at = NULL
    FROM soltables s
   WHERE i.despacho_id = s.despacho_id
     AND i.codigo_item = s.codigo_item
     AND lower(i.asignado_a) = lower(v_sesion.usuario)
     AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado);
  GET DIAGNOSTICS v_a_cola = ROW_COUNT;

  SELECT COUNT(*) INTO v_conservados
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND lower(i.asignado_a) = lower(v_sesion.usuario);

  UPDATE traslados_grupo_sesiones
     SET estado = 'liberada',
         cerrada_at = now(),
         motivo_cierre = p_motivo,
         cerrada_por = COALESCE(NULLIF(btrim(p_forzado_por), ''), v_sesion.usuario)
   WHERE id = v_sesion.id
  RETURNING * INTO v_sesion;

  RETURN jsonb_build_object(
    'sesion', jsonb_build_object(
      'id', v_sesion.id, 'usuario', v_sesion.usuario, 'estado', v_sesion.estado, 'cupo', v_sesion.cupo
    ),
    'a_cola', v_a_cola,
    'intercambios', 0,
    'conservados', v_conservados
  );
END;
$$;

-- ─── REPARTIR por categorías enteras ────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_repartir(
  p_grupo         uuid,
  p_usuario       text,
  p_cupo_inicial  integer DEFAULT 40,
  p_tanda         integer DEFAULT 40,
  p_minimo        integer DEFAULT 10
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_base        jsonb;
  v_sesion_id   uuid;
  v_yo          text;
  v_pendientes  integer;
  v_donante     text;
  v_sin_tocar   integer := 0;
  v_n           integer := 0;
  v_renglones   integer := 0;
  v_unidades    integer := 0;
  v_partes      uuid[];
  v_en_uso      integer;
  v_cupo        integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  IF p_usuario IS NULL OR btrim(p_usuario) = '' THEN
    RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO';
  END IF;

  v_base := traslados_reclamar(p_grupo, p_usuario, p_cupo_inicial, 0, false);
  IF COALESCE((v_base->>'nuevas_unidades')::integer, 0) > 0
     OR COALESCE((v_base->>'cola_restante')::integer, 0) > 0 THEN
    RETURN v_base || jsonb_build_object('robados', 0, 'donante', NULL);
  END IF;

  v_sesion_id := (v_base->'sesion'->>'id')::uuid;
  v_yo := v_base->'sesion'->>'usuario';

  SELECT c.pendientes INTO v_pendientes FROM traslados_cola_conteo(p_grupo, v_yo) c;
  IF COALESCE(v_pendientes, 0) > 0 THEN
    RAISE EXCEPTION 'TRASLADOS_CUPO_DISPONIBLE';
  END IF;

  SELECT u.duenio, COUNT(*)::integer
    INTO v_donante, v_sin_tocar
    FROM (
      SELECT MIN(lower(i.asignado_a)) AS duenio
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.grupo_id = p_grupo
         AND d.estado IN ('Creado', 'En_recoleccion')
         AND d.inactivo IS NOT TRUE
       GROUP BY i.despacho_id, i.codigo_item
      HAVING bool_and(NULLIF(i.asignado_a, '') IS NOT NULL)
         AND COUNT(DISTINCT lower(i.asignado_a)) = 1
         AND bool_and(traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado))
    ) u
    JOIN traslados_grupo_sesiones s
      ON s.grupo_id = p_grupo AND s.estado = 'activa' AND lower(s.usuario) = u.duenio
   WHERE u.duenio <> lower(v_yo)
   GROUP BY u.duenio, s.abierta_at
   ORDER BY COUNT(*) DESC, s.abierta_at ASC, u.duenio
   LIMIT 1;

  IF v_donante IS NULL OR v_sin_tocar < GREATEST(COALESCE(p_minimo, 10), 2) THEN
    RETURN v_base || jsonb_build_object('robados', 0, 'donante', NULL);
  END IF;

  v_n := LEAST(v_sin_tocar / 2, GREATEST(COALESCE(p_tanda, 40), 1));

  PERFORM i.id
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND lower(i.asignado_a) = v_donante
   ORDER BY i.id
     FOR UPDATE OF i;

  WITH filas_donante AS (
    SELECT i.*, COALESCE(NULLIF(btrim(i.grupo), ''), '~sin grupo') AS cat
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.grupo_id = p_grupo
       AND d.estado IN ('Creado', 'En_recoleccion')
       AND d.inactivo IS NOT TRUE
       AND lower(i.asignado_a) = v_donante
  ),
  unidades AS (
    SELECT f.despacho_id, f.codigo_item,
           MIN(COALESCE(f.bucket, 99))          AS b,
           MAX(COALESCE(f.consumo_destino, 0))  AS c,
           MIN(f.cat)                           AS cat
      FROM filas_donante f
     GROUP BY f.despacho_id, f.codigo_item
    HAVING bool_and(traslados_item_sin_tocar(f.cantidad_despachador, f.motivo, f.agotado))
       -- La unidad es toda del donante (ninguna presentación de otro ni libre).
       AND COUNT(*) = (SELECT COUNT(*) FROM traslados_items h
                        WHERE h.despacho_id = f.despacho_id AND h.codigo_item = f.codigo_item)
  ),
  -- Categorías del donante: ¿ya empezó alguna? (tiene algo tocado en ella)
  categorias AS (
    SELECT f.cat,
           bool_or(NOT traslados_item_sin_tocar(f.cantidad_despachador, f.motivo, f.agotado)) AS empezada
      FROM filas_donante f
     GROUP BY f.cat
  ),
  urgencia AS (
    SELECT cat, MIN(b) AS b, MAX(c) AS c FROM unidades GROUP BY cat
  ),
  elegidas AS (
    -- Categorías enteras: primero las que no empezó, de la menos urgente a la más urgente.
    SELECT u.despacho_id, u.codigo_item
      FROM unidades u
      JOIN categorias k ON k.cat = u.cat
      JOIN urgencia g ON g.cat = u.cat
     ORDER BY k.empezada, g.b DESC, g.c ASC, u.cat DESC,
              u.b DESC, u.c ASC, u.codigo_item DESC, u.despacho_id DESC
     LIMIT v_n
  ),
  movidos AS (
    UPDATE traslados_items i
       SET asignado_a = v_yo, asignado_at = now()
      FROM elegidas e
     WHERE i.despacho_id = e.despacho_id
       AND i.codigo_item = e.codigo_item
       AND lower(i.asignado_a) = v_donante
       AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)
    RETURNING i.id, i.despacho_id, i.codigo_item
  )
  SELECT COUNT(*),
         COUNT(DISTINCT despacho_id::text || '|' || codigo_item),
         array_agg(DISTINCT despacho_id)
    INTO v_renglones, v_unidades, v_partes
    FROM movidos;

  SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item) INTO v_en_uso
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND lower(i.asignado_a) = lower(v_yo);

  UPDATE traslados_grupo_sesiones
     SET cupo = GREATEST(cupo, v_en_uso)
   WHERE id = v_sesion_id
  RETURNING cupo INTO v_cupo;

  RETURN v_base || jsonb_build_object(
    'sesion', (v_base->'sesion') || jsonb_build_object('cupo', v_cupo),
    'cupo', v_cupo,
    'en_uso', v_en_uso,
    'nuevas_unidades', v_unidades,
    'nuevos_renglones', v_renglones,
    'partes_tocadas', to_jsonb(COALESCE(v_partes, ARRAY[]::uuid[])),
    'robados', v_unidades,
    'donante', v_donante
  );
END
$$;

-- CREATE OR REPLACE conserva los permisos; se repiten por si alguien los tocó a mano.
REVOKE ALL ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_liberar(uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_liberar(uuid, text, text, text)                 TO service_role;
GRANT EXECUTE ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer) TO service_role;

-- Verificación rápida (debe dar 3 · 0 · 3):
SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_liberar', 'traslados_repartir'))   AS funciones_esperadas_3,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_liberar', 'traslados_repartir')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                 AS ejecutables_por_anon_esperadas_0,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_liberar', 'traslados_repartir')
      AND pg_get_functiondef(p.oid) ~ '~sin grupo|intercambios'', 0')                      AS version_054_esperadas_3;
