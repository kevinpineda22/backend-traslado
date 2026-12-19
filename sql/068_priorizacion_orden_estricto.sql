-- ---------------------------------------------------------------------------
-- 068 — Priorización de Llano: orden ESTRICTO por bucket (las categorías ya no mandan)
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  Se aplica ENTERO, UNA vez, en el SQL Editor de Supabase. Exige la 067.   ║
-- ║  Después se corre sql/tests/068_orden_estricto_checks.sql (debe terminar  ║
-- ║  en "TODOS OK"). Es idempotente. No cambia firmas ni el backend.         ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- DECISIÓN DE NEGOCIO (no negociable)
--   La cola de Llano asigna ESTRICTAMENTE por la prioridad de 9 buckets (spec D2,
--   src/services/priorizacionBuckets.js `compararPrioridad`):
--       bucket ASC (1..9; sin bucket = al final)
--       consumo_destino DESC (sin consumo = 0)
--       código de producto ASC, comparado de forma NATURAL (los tramos numéricos se comparan como
--         números: "A2" < "A10", igual que localeCompare(..., { numeric: true }) del JS)
--       despacho_id ASC (desempate final determinista)
--   La categoría (grupo), el dueño de la categoría, «mi categoría», «última asignación» y la
--   separación urgente / no urgente de la 061 dejan de influir: el orden estricto ya pone los
--   buckets 1–5 antes que los 6–9.
--
-- QUÉ CAMBIA
--   traslados_clave_codigo(text)           NUEVA. IMMUTABLE. Clave de orden natural de un código
--       (tramos de dígitos con prefijo de longitud, tramos de texto en minúscula). Se compara con
--       COLLATE "C". Aproxima localeCompare('es', numeric) para códigos alfanuméricos; los empates
--       los resuelve el código crudo y luego despacho_id.
--   traslados_cola_orden(p_grupo, p_usuario)  MISMA firma y columnas. MISMO conjunto de candidatos y
--       MISMA unidad que la 067: unidad = (despacho_id, codigo_item), las presentaciones colapsan en
--       una; b = MIN(COALESCE(bucket, 99)) y c = MAX(COALESCE(consumo_destino, 0)) de la unidad.
--       Solo cambia el ORDER BY del ROW_NUMBER. `p_usuario` ya no influye (se conserva por la firma).
--   traslados_repartir(...)                MISMA firma y mismo donante / mitad / mínimo / tanda. Antes
--       robaba por categoría entera (urgente primero, luego categorías no empezadas...). Ahora le da a
--       quien está libre las unidades MÁS prioritarias que el donante todavía no tocó, con el mismo
--       orden estricto de traslados_cola_orden (bucket, consumo DESC, código natural, despacho_id).
--       Decisión: el que pide ayuda recibe lo más urgente; al donante le queda lo menos urgente y
--       todo lo que ya empezó. La constante v_bucket_urgente desaparece de repartir (ya no hay corte
--       urgente / no urgente); en traslados_reclamar sigue declarada pero sin uso (la 067 la dejó así).
--   traslados_reclamar / traslados_previsualizar_cola / traslados_reclamar_extra: NO se tocan; usan
--       traslados_cola_orden, así que asignación y vista previa siguen siendo idénticas.
--
-- PRUEBAS ANTERIORES: los checks de sql/tests/058–061 y 067 que afirman orden por categoría (o la
-- constante v_bucket_urgente en repartir, 067 P6) describen el comportamiento ANTERIOR a la 068 y no
-- deben usarse como verificación después de aplicarla. Las migraciones viejas no se editan.
--
-- ROLLBACK (manual, NO se corre solo; los datos no se tocan)
--   1) Volver a ejecutar, de sql/067_priorizacion_preview_y_traslado_pequeno.sql, SOLO los bloques
--      CREATE OR REPLACE de traslados_cola_orden (líneas 109-177) y de traslados_repartir
--      (líneas 495-684) con sus GRANT.
--   2) DROP FUNCTION IF EXISTS traslados_clave_codigo(text);
--   3) NOTIFY pgrst, 'reload schema';
-- ---------------------------------------------------------------------------

BEGIN;

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF to_regprocedure('traslados_cola_orden(uuid, text)') IS NULL
     OR to_regprocedure('traslados_repartir(uuid, text, integer, integer, integer, integer)') IS NULL
     OR to_regprocedure('traslados_previsualizar_cola(uuid, text, integer, integer)') IS NULL THEN
    RAISE EXCEPTION '068 necesita la 067 aplicada antes (traslados_cola_orden, traslados_repartir de 6 argumentos y traslados_previsualizar_cola).';
  END IF;
END $$;

-- ─── Clave de orden natural de un código ────────────────────────────────────
-- 'AB12C' -> '1ab' || chr(1) || '0002' || '12' || chr(1) || '1c'
--   tramo de dígitos: '0' + longitud (sin ceros a la izquierda, 4 dígitos) + dígitos -> numérico
--   tramo de texto:   '1' + minúsculas                                              -> alfabético
-- Dígitos antes que letras en la misma posición (como ICU). Comparar con COLLATE "C".

CREATE OR REPLACE FUNCTION traslados_clave_codigo(p_codigo text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(string_agg(
           CASE WHEN t.m[1] ~ '^[0-9]'
                THEN '0' || lpad(length(COALESCE(NULLIF(ltrim(t.m[1], '0'), ''), '0'))::text, 4, '0')
                         || COALESCE(NULLIF(ltrim(t.m[1], '0'), ''), '0')
                ELSE '1' || lower(t.m[1])
           END,
           chr(1) ORDER BY t.ord), '')
    FROM regexp_matches(COALESCE(p_codigo, ''), '[0-9]+|[^0-9]+', 'g') WITH ORDINALITY AS t(m, ord)
$$;

-- ─── ORDEN DE LA COLA: estricto por bucket ──────────────────────────────────
-- Devuelve TODAS las unidades libres del grupo numeradas en el orden en que se asignarían.
-- Quien llama se queda con `orden <= faltan`. No bloquea ni escribe.

CREATE OR REPLACE FUNCTION traslados_cola_orden(
  p_grupo    uuid,
  p_usuario  text
) RETURNS TABLE (despacho_id uuid, codigo_item text, orden bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH cand AS (
    SELECT i.id, i.despacho_id, i.codigo_item::text AS codigo_item,
           COALESCE(i.bucket, 99)          AS b,
           COALESCE(i.consumo_destino, 0)  AS c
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
    SELECT c0.despacho_id, c0.codigo_item, MIN(c0.b) AS b, MAX(c0.c) AS c
      FROM cand c0
     GROUP BY c0.despacho_id, c0.codigo_item
  )
  SELECT u.despacho_id, u.codigo_item,
         ROW_NUMBER() OVER (
           ORDER BY u.b ASC, u.c DESC,
                    traslados_clave_codigo(u.codigo_item) COLLATE "C" ASC,
                    u.codigo_item COLLATE "C" ASC,
                    u.despacho_id ASC
         ) AS orden
    FROM unidades u
$$;

-- ─── REPARTIR: roba por el mismo orden estricto ─────────────────────────────

CREATE OR REPLACE FUNCTION traslados_repartir(
  p_grupo            uuid,
  p_usuario          text,
  p_cupo_inicial     integer DEFAULT 40,
  p_tanda            integer DEFAULT 40,
  p_minimo           integer DEFAULT 10,
  p_umbral_pequeno   integer DEFAULT 0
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
  v_claves      jsonb;
  v_en_uso      integer;
  v_cupo        integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  IF p_usuario IS NULL OR btrim(p_usuario) = '' THEN
    RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO';
  END IF;

  -- Con traslado pequeño, reclamar puede lanzar TRASLADOS_PEQUENO_ASIGNADO (R8).
  v_base := traslados_reclamar(p_grupo, p_usuario, p_cupo_inicial, 0, false, p_umbral_pequeno);
  IF COALESCE((v_base->>'nuevas_unidades')::integer, 0) > 0
     OR COALESCE((v_base->>'cola_restante')::integer, 0) > 0 THEN
    RETURN v_base || jsonb_build_object('robados', 0, 'donante', NULL);
  END IF;

  -- 067: un traslado pequeño es de una sola persona; nunca se le quita nada al dueño.
  IF COALESCE(p_umbral_pequeno, 0) > 0 AND traslados_grupo_es_pequeno(p_grupo, p_umbral_pequeno) THEN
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

  WITH unidades AS (
    -- Unidades ENTERAS del donante, todas sin tocar (la unidad es toda del donante: ninguna
    -- presentación de otro ni libre). Misma unidad y misma b / c que traslados_cola_orden.
    SELECT f.despacho_id, f.codigo_item::text AS codigo_item,
           MIN(COALESCE(f.bucket, 99))          AS b,
           MAX(COALESCE(f.consumo_destino, 0))  AS c
      FROM traslados_items f
      JOIN traslados_despachos d ON d.id = f.despacho_id
     WHERE d.grupo_id = p_grupo
       AND d.estado IN ('Creado', 'En_recoleccion')
       AND d.inactivo IS NOT TRUE
       AND lower(f.asignado_a) = v_donante
     GROUP BY f.despacho_id, f.codigo_item
    HAVING bool_and(traslados_item_sin_tocar(f.cantidad_despachador, f.motivo, f.agotado))
       AND COUNT(*) = (SELECT COUNT(*) FROM traslados_items h
                        WHERE h.despacho_id = f.despacho_id AND h.codigo_item = f.codigo_item)
  ),
  elegidas AS (
    -- 068: quien pide recibe lo MÁS prioritario que el donante aún no tocó (orden estricto).
    SELECT u.despacho_id, u.codigo_item
      FROM unidades u
     ORDER BY u.b ASC, u.c DESC,
              traslados_clave_codigo(u.codigo_item) COLLATE "C" ASC,
              u.codigo_item COLLATE "C" ASC,
              u.despacho_id ASC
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
         array_agg(DISTINCT despacho_id),
         (SELECT jsonb_agg(jsonb_build_object('despacho_id', x.d, 'codigo_item', x.c) ORDER BY x.d, x.c)
            FROM (SELECT DISTINCT m.despacho_id AS d, m.codigo_item AS c FROM movidos m) x)
    INTO v_renglones, v_unidades, v_partes, v_claves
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
    'unidades_asignadas', COALESCE(v_claves, '[]'::jsonb),
    'robados', v_unidades,
    'donante', v_donante
  );
END
$$;

-- ─── Permisos: solo service_role (el backend) ───────────────────────────────

REVOKE ALL ON FUNCTION traslados_clave_codigo(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_cola_orden(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer, integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION traslados_clave_codigo(text) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_cola_orden(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer, integer) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- Verificación rápida (después del COMMIT). Esperado:
--   clave_codigo_esperada_1 = 1 · orden_sin_categorias_esperada_1 = 1 · repartir_sin_categorias_esperada_1 = 1 ·
--   ejecutables_por_anon_esperadas_0 = 0
SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_clave_codigo')                      AS clave_codigo_esperada_1,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_cola_orden'
      AND pg_get_functiondef(p.oid) ~ 'traslados_clave_codigo'
      AND pg_get_functiondef(p.oid) !~ 'categorias')                                          AS orden_sin_categorias_esperada_1,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_repartir'
      AND pg_get_functiondef(p.oid) ~ 'traslados_clave_codigo'
      AND pg_get_functiondef(p.oid) !~ 'empezada')                                            AS repartir_sin_categorias_esperada_1,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_clave_codigo', 'traslados_cola_orden', 'traslados_repartir')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                   AS ejecutables_por_anon_esperadas_0;
