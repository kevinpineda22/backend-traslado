-- ---------------------------------------------------------------------------
-- 053 — Priorización de Llano: repartir con un compañero (robo de trabajo)
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  Se aplica ENTERO, UNA vez, en el SQL Editor de Supabase. Exige la 047 y  ║
-- ║  la 049. Después se corre sql/tests/053_repartir_checks.sql (debe        ║
-- ║  terminar en "TODOS OK"). Es idempotente. El backend funciona sin ella:   ║
-- ║  si la función no existe, "Pedir mi lista" se comporta como antes.        ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
-- La cola reparte por orden de llegada. Cuando la cola se vacía, quien llega tarde (o quien
-- terminó rápido) se queda sin nada aunque un compañero tenga decenas de productos sin tocar
-- (Girardota Parque -> Llano, 2026-12-07: 240 productos en dos listas, el tercero sin nada).
-- Cuánta gente va a entrar no se sabe de antemano, así que no se puede "dividir entre todos"
-- al principio. Se reparte cuando hace falta: el que se quedó sin trabajo le toma la MITAD de
-- lo que el compañero más cargado tiene SIN TOCAR.
--
-- QUÉ AGREGA
--   traslados_repartir(p_grupo, p_usuario, p_cupo_inicial, p_tanda, p_minimo) -> jsonb
--     Bajo el lock del grupo (el mismo de 047/049/050/051):
--       1. Delega en traslados_reclamar(..., p_extra => false): abre o reutiliza la sesión,
--          valida grupo abierto y SESION_TERMINADA, y asigna lo que haya libre. Si asignó algo
--          o todavía queda cola, devuelve eso y NO reparte (la cola manda).
--       2. Si quien pide tiene pendientes propios -> TRASLADOS_CUPO_DISPONIBLE (no se reparte
--          a quien todavía tiene trabajo).
--       3. Donante = el usuario con sesión ACTIVA (otro) con más productos enteros sin tocar.
--          Si tiene menos de p_minimo, no se reparte: está por terminar y moverle productos
--          cuesta más de lo que ahorra.
--       4. Se pasan LEAST(mitad, p_tanda) productos del donante a quien pide: los de PEOR
--          prioridad (los que el donante iba a hacer al final), nunca lo tocado, siempre la
--          unidad (despacho, código) ENTERA. Se sube el cupo de quien pide para que cubra lo
--          que tiene.
--     Devuelve la forma de traslados_reclamar + { robados, donante }.
--
-- QUÉ NO HACE
--   · No toca sesiones terminadas ni liberadas: solo ACTIVAS. Lo de una terminada se clasifica
--     al cerrar; lo de una liberada ya volvió a la cola.
--   · No escribe cantidades, motivos ni agotados.
--   · No modifica traslados_reclamar ni la sobrecarga (PGRST203): es una función aparte.
--
-- CONTEO SIN SUBIR DEL DONANTE: si el donante contó un producto en el celular y todavía no
-- subió, para el servidor está sin tocar y puede pasar al compañero. Al subir, /recolectar lo
-- rechaza con ASIGNADO_A_OTRO y el panel guarda el conteo aparte (ya existía para el swap de
-- la 047). Riesgo acotado: se toman primero los de peor prioridad, los últimos de su lista.
-- ---------------------------------------------------------------------------

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean)') IS NULL
     OR to_regprocedure('traslados_cola_conteo(uuid, text)') IS NULL THEN
    RAISE EXCEPTION '053 necesita la 047 y la 049 aplicadas antes.';
  END IF;
END $$;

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

  -- 1. Sesión, grupo abierto, SESION_TERMINADA y lo libre: la 047, sin sumar cupo.
  v_base := traslados_reclamar(p_grupo, p_usuario, p_cupo_inicial, 0, false);
  IF COALESCE((v_base->>'nuevas_unidades')::integer, 0) > 0
     OR COALESCE((v_base->>'cola_restante')::integer, 0) > 0 THEN
    RETURN v_base || jsonb_build_object('robados', 0, 'donante', NULL);
  END IF;

  v_sesion_id := (v_base->'sesion'->>'id')::uuid;
  v_yo := v_base->'sesion'->>'usuario';

  -- 2. Con trabajo propio sin hacer no se reparte.
  SELECT c.pendientes INTO v_pendientes FROM traslados_cola_conteo(p_grupo, v_yo) c;
  IF COALESCE(v_pendientes, 0) > 0 THEN
    RAISE EXCEPTION 'TRASLADOS_CUPO_DISPONIBLE';
  END IF;

  -- 3. Donante: sesión ACTIVA de otro, con más productos enteros sin tocar.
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

  -- 4. Filas del donante bloqueadas en orden fijo (ver SERIALIZACIÓN en la 047).
  PERFORM i.id
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND lower(i.asignado_a) = v_donante
   ORDER BY i.id
     FOR UPDATE OF i;

  WITH unidades AS (
    SELECT i.despacho_id, i.codigo_item,
           MIN(COALESCE(i.bucket, 99))          AS b,
           MAX(COALESCE(i.consumo_destino, 0))  AS c
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.grupo_id = p_grupo
       AND d.estado IN ('Creado', 'En_recoleccion')
       AND d.inactivo IS NOT TRUE
     GROUP BY i.despacho_id, i.codigo_item
    HAVING bool_and(lower(i.asignado_a) = v_donante)
       AND bool_and(traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado))
  ),
  elegidas AS (
    -- PEOR prioridad primero: lo que el donante iba a hacer al final.
    SELECT despacho_id, codigo_item
      FROM unidades
     ORDER BY b DESC, c ASC, codigo_item DESC, despacho_id DESC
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

  -- El cupo de quien recibe cubre lo que ahora tiene (si no, "x de cupo" quedaría al revés).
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

REVOKE ALL ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer)
  TO service_role;

-- Verificación rápida (debe dar 1 · 0):
-- funcion_esperada_1 · ejecutable_por_anon_esperada_0
SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_repartir')            AS funcion_esperada_1,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_repartir'
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                     AS ejecutable_por_anon_esperada_0;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- El backend vuelve solo al comportamiento anterior al no encontrar la función.
--
-- DROP FUNCTION IF EXISTS traslados_repartir(uuid, text, integer, integer, integer);
