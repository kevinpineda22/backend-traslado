-- ---------------------------------------------------------------------------
-- 061 — Priorización de Llano: lo URGENTE primero, agrupado por categoría
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  Se aplica ENTERO, UNA vez, en el SQL Editor de Supabase. Exige la 054    ║
-- ║  (por categoría) y la 055. Después se corre                               ║
-- ║  sql/tests/061_urgente_primero_checks.sql (debe terminar en "TODOS OK").  ║
-- ║  Es idempotente.                                                          ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
-- Con la 054/055 "quedarse en la propia categoría" (nivel 1) pesa MÁS que la urgencia. Evidencia en
-- producción: una parte abierta de Llano tenía 71 renglones libres de bucket 1 (A, con stock en
-- cero) sin asignar, mientras los despachadores retenían renglones de bucket 6 de sus categorías.
-- La 054 se hizo para que nadie recorra la bodega entera en cada tanda (picking de 60 categorías
-- al azar); esta migración conserva ese agrupamiento, pero SOLO dentro de cada nivel de urgencia.
--
-- DECISIÓN DE NEGOCIO: "lo urgente primero, agrupado por categoría"
--   URGENTE = bucket 1..5. Bucket NULL cuenta como NO urgente (99). El umbral vive en una sola
--   constante por función (v_bucket_urgente). Una unidad (despacho, código) es urgente si su
--   bucket mínimo es <= al umbral (igual que u.b en la 055).
--
-- QUÉ CAMBIA (mismas firmas: sin sobrecargas ni PGRST203, ver 054)
--   traslados_reclamar
--     Mientras exista alguna unidad libre urgente en el grupo, la tanda se llena PRIMERO con
--     unidades urgentes, con la lógica de categoría de la 055 aplicada dentro de ese nivel (suya,
--     libre, compartida; la más reciente; la categoría con lo más urgente) y completando con otras
--     categorías urgentes si una no alcanza el cupo. Solo cuando no queda urgente libre se sigue
--     con lo no urgente, EXACTAMENTE con el orden de la 055 (se queda en sus categorías).
--     Orden: u.urg DESC, k.nivel, k.ultima DESC, k.b, k.c DESC, k.cat, u.b, u.c DESC, ...
--     Cupo, unidad, guardas, locks, sesión y reapertura de "terminada" (055) no cambian.
--   traslados_repartir
--     Al que se quedó sin trabajo se le pasan primero las unidades URGENTES del donante (siempre
--     enteras), las MÁS urgentes primero (bucket ASC) y agrupadas por categoría, aunque el donante
--     ya haya empezado esa categoría; después las no urgentes con el criterio de la 054.
--     Mismos límites (mitad, tanda, mínimo).
--   traslados_liberar: SIN cambios (no necesita intercambio: lo urgente liberado vuelve a la cola
--     y el siguiente reclamar lo toma primero).
--
-- ROLLBACK: volver a correr de la 055 el bloque de traslados_reclamar y de la 054 (por categoría)
-- el de traslados_repartir. Los datos no se tocan.
-- ---------------------------------------------------------------------------

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean)') IS NULL
     OR to_regprocedure('traslados_repartir(uuid, text, integer, integer, integer)') IS NULL
     OR to_regprocedure('traslados_liberar(uuid, text, text, text)') IS NULL
     OR to_regprocedure('traslados_item_sin_tocar(numeric, text, boolean)') IS NULL THEN
    RAISE EXCEPTION '061 necesita la 047, la 053, la 054 y la 055 aplicadas antes.';
  END IF;
  IF pg_get_functiondef('traslados_repartir(uuid, text, integer, integer, integer)'::regprocedure) !~ '~sin grupo'
     OR pg_get_functiondef('traslados_liberar(uuid, text, text, text)'::regprocedure) !~ 'intercambios'', 0' THEN
    RAISE EXCEPTION '061 va DESPUÉS de 054_priorizacion_por_categoria.sql: esa no está aplicada.';
  END IF;
  IF pg_get_functiondef('traslados_reclamar(uuid, text, integer, integer, boolean)'::regprocedure) !~ 'v_sin_tocar'
     OR pg_get_functiondef('traslados_reclamar(uuid, text, integer, integer, boolean)'::regprocedure) !~ '~sin grupo' THEN
    RAISE EXCEPTION '061 va DESPUÉS de 055_priorizacion_reclamar_categoria_reabrir.sql: esa no está aplicada.';
  END IF;
END $$;

-- ─── RECLAMAR: urgente primero, por categoría ───────────────────────────────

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
  -- Umbral de urgencia: bucket 1..5 es urgente; 6..9 y sin bucket (99) no. Único lugar donde se define.
  v_bucket_urgente CONSTANT integer := 5;
  v_sesion     traslados_grupo_sesiones%ROWTYPE;
  v_grupo      traslados_grupos%ROWTYPE;
  v_ultimo     text;
  v_en_uso     integer;
  v_faltan     integer;
  v_renglones  integer := 0;
  v_unidades   integer := 0;
  v_partes     uuid[];
  v_cola       integer;
  v_sin_tocar  integer := 0;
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
    -- 055: "terminada" solo bloquea mientras el usuario retenga renglones SIN TOCAR en partes
    -- vivas (se clasifican como "no encontrado" al cerrar). Sin pendientes, vuelve a pedir.
    IF v_ultimo = 'terminada' THEN
      SELECT COUNT(*) INTO v_sin_tocar
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.grupo_id = p_grupo
         AND d.estado IN ('Creado', 'En_recoleccion')
         AND d.inactivo IS NOT TRUE
         AND lower(i.asignado_a) = lower(btrim(p_usuario))
         AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado);
      IF v_sin_tocar > 0 THEN
        RAISE EXCEPTION 'TRASLADOS_SESION_TERMINADA';
      END IF;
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
      SELECT despacho_id, codigo_item, MIN(b) AS b, MAX(c) AS c, MIN(cat) AS cat,
             (MIN(b) <= v_bucket_urgente) AS urg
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
      SELECT u.cat, u.urg,
             MIN(u.b) AS b,
             MAX(u.c) AS c,
             CASE WHEN COALESCE(bool_or(o.mia), false) THEN 0
                  WHEN COALESCE(bool_or(o.ajena), false) THEN 2
                  ELSE 1 END AS nivel,
             MAX(o.ultima) AS ultima
        FROM unidades u
        LEFT JOIN duenios o ON o.cat = u.cat
       GROUP BY u.cat, u.urg
    ),
    -- 061: primero TODO lo urgente libre (u.urg DESC), agrupado por categoría con la lógica de la 055
    -- (suya, libre, compartida) calculada solo entre unidades urgentes; recién cuando no queda
    -- urgente libre se sigue con lo no urgente, con el orden de la 055 (se queda en sus categorías).
    elegidas AS (
      SELECT u.despacho_id, u.codigo_item
        FROM unidades u
        JOIN categorias k ON k.cat = u.cat AND k.urg = u.urg
       ORDER BY u.urg DESC, k.nivel, k.ultima DESC NULLS LAST, k.b, k.c DESC, k.cat,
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

-- ─── REPARTIR: las unidades urgentes del donante pasan primero ──────────────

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
  -- Umbral de urgencia: bucket 1..5 es urgente; 6..9 y sin bucket (99) no. Único lugar donde se define.
  v_bucket_urgente CONSTANT integer := 5;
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
           MIN(f.cat)                           AS cat,
           (MIN(COALESCE(f.bucket, 99)) <= v_bucket_urgente) AS urg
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
    SELECT cat, urg, MIN(b) AS b, MAX(c) AS c FROM unidades GROUP BY cat, urg
  ),
  elegidas AS (
    -- 061: primero las unidades URGENTES del donante (u.urg DESC). Quien está libre recibe lo MÁS
    -- urgente (bucket ASC, consumo DESC), por categoría; ahí no importa si el donante ya empezó la
    -- categoría (solo se mueven unidades enteras sin tocar). Lo no urgente va como en la 054:
    -- categorías enteras, primero las no empezadas, de la menos urgente a la más urgente.
    SELECT u.despacho_id, u.codigo_item
      FROM unidades u
      JOIN categorias k ON k.cat = u.cat
      JOIN urgencia g ON g.cat = u.cat AND g.urg = u.urg
     ORDER BY u.urg DESC,
              CASE WHEN u.urg THEN false ELSE k.empezada END,
              CASE WHEN u.urg THEN g.b END ASC, CASE WHEN u.urg THEN g.c END DESC,
              CASE WHEN u.urg THEN u.cat END ASC, CASE WHEN u.urg THEN u.b END ASC,
              CASE WHEN u.urg THEN u.c END DESC, CASE WHEN u.urg THEN u.codigo_item END ASC,
              CASE WHEN NOT u.urg THEN g.b END DESC, CASE WHEN NOT u.urg THEN g.c END ASC,
              CASE WHEN NOT u.urg THEN u.cat END DESC,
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
REVOKE ALL ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer) TO service_role;

NOTIFY pgrst, 'reload schema';

-- Verificación rápida (debe dar 2 · 0 · 3):
SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_repartir')
      AND pg_get_functiondef(p.oid) ~ 'v_bucket_urgente')                                   AS version_061_esperadas_2,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_liberar', 'traslados_repartir')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                 AS ejecutables_por_anon_esperadas_0,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_liberar', 'traslados_repartir'))   AS funciones_esperadas_3;
