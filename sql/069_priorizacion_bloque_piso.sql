-- ---------------------------------------------------------------------------
-- 069 — Priorización de Llano: bloque de productos de piso (un solo despachador por bloque)
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  Se aplica ENTERO, UNA vez, en el SQL Editor de Supabase. Exige la 067 y  ║
-- ║  la 068. Después se corre sql/tests/069_bloque_piso_checks.sql (debe      ║
-- ║  terminar en "TODOS OK"). Es idempotente. El backend sigue funcionando    ║
-- ║  sin ella (cae al camino anterior si PostgREST responde PGRST202).        ║
-- ║  La función queda APAGADA hasta que el backend mande `p_categorias_piso`  ║
-- ║  (config priorizacion.bloquePisoActivo + categoriasPisoLlano).            ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
--   Los productos que viven en el piso superior se asignan como UN bloque indivisible a un solo
--   despachador, para que no suban varias personas por pocos productos cada una.
--
-- REGLAS (resumen; el detalle está en .atl/plan-piso-llano.md)
--   R1  Producto de piso = unidad (despacho_id, codigo_item) con alguna fila cuya categoría (subgrupo)
--       normalizada es IGUAL a alguna de la lista configurada. Igualdad exacta, nunca subcadena.
--   R2  Bloque = todas las unidades de piso libres y sin tocar de UNA parte. Nunca se mezclan partes.
--   R3  Posición del bloque = promedio de los rangos de sus unidades en un universo ESTABLE (todas las
--       unidades de las partes vivas, asignadas o no) numerado con el mismo ORDER BY de la 068.
--   R4  Un bloque mayor que p_cupo_inicial se parte en trozos consecutivos de ese tamaño.
--   R5  Reclamar toma tramos ENTEROS mientras quepan y se DETIENE en el primero que no cabe. Excepción
--       anti-inanición: si ni el primer tramo cabe, es un bloque y el usuario no tiene pendientes, se le
--       asigna entero y el cupo sube a lo que de verdad se movió.
--   R8  Repartir roba un bloque entero o no lo roba; un bloque empezado o mayor que p_tanda no cuenta.
--   R10 Sin lista (NULL / vacía) el comportamiento es LITERALMENTE el de la 067/068: la rama
--       `IF NOT v_piso` es copia textual del cuerpo anterior y no agrega claves a ninguna respuesta.
--
-- QUÉ CAMBIA
--   traslados_norm_categoria(text)             NUEVA. IMMUTABLE. Normaliza un nombre de categoría
--       (sin tildes, mayúsculas, espacios colapsados). Espejo exacto de src/services/categoriaPiso.js.
--   traslados_cola_tramos(p_grupo, p_usuario, p_categorias_piso, p_tam_bloque)  NUEVA. STABLE. Las
--       unidades libres numeradas por TRAMO (suelta = 1 unidad; bloque de piso = tramo entero). Con
--       lista vacía coincide con traslados_cola_orden (que NO se modifica).
--   traslados_reclamar(..., p_categorias_piso)           Rama piso activo; devuelve además `piso`.
--   traslados_reclamar_extra(..., p_categorias_piso)     Solo propaga la lista a reclamar.
--   traslados_repartir(..., p_categorias_piso)           Rama piso activo (R8).
--   traslados_previsualizar_cola(..., p_categorias_piso) Rama piso activo; cada unidad suma `piso` y `tramo`.
--
-- FIRMAS (una sola por función, ver 054: PGRST203): las de 6/5/6/4 argumentos se ELIMINAN y se crean las
-- de 7/6/7/5 con `p_categorias_piso text[] DEFAULT NULL` AL FINAL. Los llamadores posicionales de antes
-- siguen funcionando.
--
-- LLAMADORES
--   traslados_reclamar        <- traslados_reclamar_extra, traslados_repartir; Cola.model.reclamar (JS)
--   traslados_reclamar_extra  <- Cola.model.reclamarExtra (JS)
--   traslados_repartir        <- Cola.model.repartir (JS)
--   traslados_previsualizar_cola <- Cola.model.previsualizar (JS)
--
-- PRUEBAS ANTERIORES: los checks de firmas por texto de sql/tests/067_preview_checks.sql y
-- sql/tests/068_orden_estricto_checks.sql (reclamar de 6 args, previsualizar de 4, repartir de 6) describen
-- las firmas ANTERIORES a la 069 y no aplican después de ella (igual que advierte la 068).
--
-- ROLLBACK (manual, NO se corre solo; los datos no se tocan): sql/069_rollback.sql
-- ---------------------------------------------------------------------------

BEGIN;

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF to_regprocedure('traslados_clave_codigo(text)') IS NULL
     OR to_regprocedure('traslados_cola_orden(uuid, text)') IS NULL
     OR pg_get_functiondef('traslados_cola_orden(uuid, text)'::regprocedure) !~ 'traslados_clave_codigo' THEN
    RAISE EXCEPTION '069 necesita la 068 aplicada antes (orden estricto).';
  END IF;
  -- Vigente la 067/068 (firmas de 6/5/6/4) o ya aplicada la 069 (7/6/7/5): idempotente.
  IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean, integer, text[])') IS NULL THEN
    IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean, integer)') IS NULL
       OR to_regprocedure('traslados_reclamar_extra(uuid, text, integer, integer, integer)') IS NULL
       OR to_regprocedure('traslados_repartir(uuid, text, integer, integer, integer, integer)') IS NULL
       OR to_regprocedure('traslados_previsualizar_cola(uuid, text, integer, integer)') IS NULL THEN
      RAISE EXCEPTION '069 necesita la 067 (firmas con p_umbral_pequeno) aplicada antes.';
    END IF;
    IF pg_get_functiondef('traslados_repartir(uuid, text, integer, integer, integer, integer)'::regprocedure) !~ 'traslados_clave_codigo' THEN
      RAISE EXCEPTION '069 va DESPUÉS de 068_priorizacion_orden_estricto.sql (repartir sin orden estricto).';
    END IF;
  END IF;
END $$;

-- Las firmas viejas se eliminan ANTES de crear las nuevas (una sola firma por función).
DROP FUNCTION IF EXISTS traslados_previsualizar_cola(uuid, text, integer, integer);
DROP FUNCTION IF EXISTS traslados_reclamar_extra(uuid, text, integer, integer, integer);
DROP FUNCTION IF EXISTS traslados_repartir(uuid, text, integer, integer, integer, integer);
DROP FUNCTION IF EXISTS traslados_reclamar(uuid, text, integer, integer, boolean, integer);

-- ─── Normalización de categorías ────────────────────────────────────────────
-- Sin depender de la extensión unaccent. 'carbón ' -> 'CARBON'; 'Pañitos' -> 'PANITOS'.
-- Primero se colapsan los espacios y después se recorta (igual que normalizarCategoria en JS).

CREATE OR REPLACE FUNCTION traslados_norm_categoria(p text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = public, pg_temp
AS $$
  SELECT NULLIF(upper(btrim(regexp_replace(translate(COALESCE(p, ''),
           'ÁÀÄÂÉÈËÊÍÌÏÎÓÒÖÔÚÙÜÛÑáàäâéèëêíìïîóòöôúùüûñ',
           'AAAAEEEEIIIIOOOOUUUUNaaaaeeeeiiiioooouuuun'), '[ \t\n\r\f\v]+', ' ', 'g'))), '')
$$;

-- ─── TRAMOS DE LA COLA ──────────────────────────────────────────────────────
-- Devuelve las unidades LIBRES del grupo numeradas por tramo. Una unidad suelta es un tramo de 1; los
-- productos de piso libres de una parte forman un tramo (en trozos de p_tam_bloque). La posición de un
-- tramo es el promedio de los rangos de universo de sus unidades; el universo (todas las unidades de las
-- partes vivas) hace que la posición NO cambie cuando alguien reclama. `orden` y `tramo_hasta` se numeran
-- solo sobre las libres: la regla de asignación es `tramo_hasta <= faltan`. No bloquea ni escribe.
-- traslados_cola_orden no se modifica (es la ruta literal con la lista vacía).

CREATE OR REPLACE FUNCTION traslados_cola_tramos(
  p_grupo            uuid,
  p_usuario          text,
  p_categorias_piso  text[]  DEFAULT NULL,
  p_tam_bloque       integer DEFAULT 120
) RETURNS TABLE (despacho_id uuid, codigo_item text, orden bigint, rango bigint, tramo bigint,
                 tramo_tam integer, tramo_hasta bigint, piso boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH lista AS (                           -- se normaliza UNA vez por llamada (no por fila)
    SELECT DISTINCT n.cat
      FROM unnest(COALESCE(p_categorias_piso, ARRAY[]::text[])) AS x
      CROSS JOIN LATERAL (SELECT traslados_norm_categoria(x) AS cat) n
     WHERE n.cat IS NOT NULL
  ),
  filas AS (                                -- filas de las partes VIVAS (universo estable)
    SELECT i.despacho_id, i.codigo_item::text AS codigo_item,
           COALESCE(i.bucket, 99)         AS b,
           COALESCE(i.consumo_destino, 0) AS c,
           (i.asignado_a IS NULL           -- igual que 068 ('' cuenta como asignado)
            AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)) AS fila_libre,
           COALESCE(traslados_norm_categoria(i.categoria) IN (SELECT l.cat FROM lista l), false) AS es_piso
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.grupo_id = p_grupo
       AND d.estado IN ('Creado', 'En_recoleccion')
       AND d.inactivo IS NOT TRUE
  ),
  universo AS (                             -- R3: rango ESTABLE, asignadas o no
    SELECT f.despacho_id, f.codigo_item,
           bool_and(f.fila_libre) AS libre, -- unidad libre entera (equivale a 068)
           bool_or(f.es_piso)     AS piso,
           ROW_NUMBER() OVER (
             ORDER BY MIN(f.b) ASC, MAX(f.c) DESC,
                      traslados_clave_codigo(f.codigo_item) COLLATE "C" ASC,
                      f.codigo_item COLLATE "C" ASC,
                      f.despacho_id ASC
           ) AS r
      FROM filas f
     GROUP BY f.despacho_id, f.codigo_item
  ),
  libres AS (SELECT u.* FROM universo u WHERE u.libre),
  trozos AS (                               -- R2 + R4: bloque por parte, en trozos de p_tam_bloque
    SELECT l.*,
           CASE WHEN l.piso
                THEN (ROW_NUMBER() OVER (PARTITION BY l.despacho_id, l.piso ORDER BY l.r) - 1)
                     / GREATEST(COALESCE(p_tam_bloque, 120), 1)
           END AS trozo
      FROM libres l
  ),
  claves AS (                               -- posición = promedio de rangos de UNIVERSO del tramo
    SELECT t.*,
           CASE WHEN t.piso THEN AVG(t.r) OVER w ELSE t.r::numeric END AS pos,
           CASE WHEN t.piso THEN MIN(t.r) OVER w ELSE t.r END          AS r_min,
           CASE WHEN t.piso THEN COUNT(*) OVER w ELSE 1 END            AS tam
      FROM trozos t
    WINDOW w AS (PARTITION BY t.despacho_id, t.piso, t.trozo)
  ),
  numeradas AS (                            -- orden / tramo numerados SOLO sobre las libres
    SELECT c.*,
           DENSE_RANK() OVER (ORDER BY c.pos, c.r_min)      AS tramo,
           ROW_NUMBER() OVER (ORDER BY c.pos, c.r_min, c.r) AS orden
      FROM claves c
  )
  SELECT n.despacho_id, n.codigo_item, n.orden, n.r AS rango, n.tramo, n.tam::integer AS tramo_tam,
         MAX(n.orden) OVER (PARTITION BY n.tramo) AS tramo_hasta, n.piso
    FROM numeradas n
$$;

-- ─── RECLAMAR (067 + bloque de piso) ────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reclamar(
  p_grupo            uuid,
  p_usuario          text,
  p_cupo_inicial     integer DEFAULT 120,
  p_cupo_extra       integer DEFAULT 40,
  p_extra            boolean DEFAULT false,
  p_umbral_pequeno   integer DEFAULT 0,
  p_categorias_piso  text[]  DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  -- Umbral de urgencia: bucket 1..5 es urgente; 6..9 y sin bucket (99) no. Vive en traslados_cola_orden
  -- (el orden); se deja la constante para que las pruebas y la 061 sigan reconociendo la función.
  v_bucket_urgente CONSTANT integer := 5;
  v_sesion     traslados_grupo_sesiones%ROWTYPE;
  v_grupo      traslados_grupos%ROWTYPE;
  v_ultimo     text;
  v_en_uso     integer;
  v_faltan     integer;
  v_libres     integer;
  v_renglones  integer := 0;
  v_unidades   integer := 0;
  v_partes     uuid[];
  v_claves     jsonb;
  v_cola       integer;
  v_sin_tocar  integer := 0;
  v_pequeno    boolean := false;
  v_duenio     text;
  -- 069: bloque de piso
  v_piso       boolean;
  v_tam_bloque integer;
  v_t_desp     uuid[];
  v_t_cod      text[];
  v_t_hasta    bigint[];
  v_t_piso     boolean[];
  v_excepcion  boolean := false;
  v_pend       integer;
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

  -- 069: hay bloque de piso solo con al menos un nombre normalizable en la lista.
  v_piso := EXISTS (SELECT 1 FROM unnest(COALESCE(p_categorias_piso, ARRAY[]::text[])) AS x
                     WHERE traslados_norm_categoria(x) IS NOT NULL);

  -- 067 (R7/R8): traslado pequeño con otro dueño activo -> nada para quien pide. Va ANTES de la
  -- sesión: no se crea una sesión vacía.
  v_pequeno := COALESCE(p_umbral_pequeno, 0) > 0 AND traslados_grupo_es_pequeno(p_grupo, p_umbral_pequeno);
  IF v_pequeno THEN
    v_duenio := traslados_pequeno_duenio(p_grupo, p_usuario);
    IF v_duenio IS NOT NULL THEN
      RAISE EXCEPTION 'TRASLADOS_PEQUENO_ASIGNADO' USING DETAIL = v_duenio;
    END IF;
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

  -- 067 (R7): traslado pequeño = se asigna TODO lo libre al dueño; el cupo de la sesión sube para
  -- que lo que ya tiene y lo nuevo sigan cuadrando (+40 incluido).
  IF v_pequeno THEN
    SELECT COUNT(*)::integer INTO v_libres FROM traslados_cola_orden(p_grupo, v_sesion.usuario);
    IF v_libres > v_faltan THEN
      v_faltan := v_libres;
      UPDATE traslados_grupo_sesiones
         SET cupo = GREATEST(cupo, v_en_uso + v_libres)
       WHERE id = v_sesion.id
      RETURNING * INTO v_sesion;
    END IF;
  END IF;

  -- 069 (R10): sin lista de piso se ejecuta el cuerpo de la 067 LITERAL (sin claves nuevas).
  IF NOT v_piso THEN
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

      WITH elegidas AS (
        SELECT o.despacho_id, o.codigo_item
          FROM traslados_cola_orden(p_grupo, v_sesion.usuario) o
         WHERE o.orden <= v_faltan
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
             array_agg(DISTINCT despacho_id),
             (SELECT jsonb_agg(jsonb_build_object('despacho_id', x.d, 'codigo_item', x.c) ORDER BY x.d, x.c)
                FROM (SELECT DISTINCT m.despacho_id AS d, m.codigo_item AS c FROM movidos m) x)
        INTO v_renglones, v_unidades, v_partes, v_claves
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
      'unidades_asignadas', COALESCE(v_claves, '[]'::jsonb),
      'pequeno', v_pequeno,
      'cola_restante', v_cola
    );
  END IF;

  -- 069: piso activo. Los tramos se leen DESPUÉS de bloquear las filas candidatas y se materializan
  -- UNA vez (la cabeza decide la excepción anti-inanición y el resto decide qué se mueve).
  IF v_faltan > 0 THEN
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

    v_tam_bloque := GREATEST(COALESCE(p_cupo_inicial, 120), 1);

    SELECT array_agg(t.despacho_id ORDER BY t.orden), array_agg(t.codigo_item ORDER BY t.orden),
           array_agg(t.tramo_hasta ORDER BY t.orden), array_agg(t.piso ORDER BY t.orden)
      INTO v_t_desp, v_t_cod, v_t_hasta, v_t_piso
      FROM traslados_cola_tramos(p_grupo, v_sesion.usuario, p_categorias_piso, v_tam_bloque) t;

    -- R5 (anti-inanición): si ni el primer tramo cabe, es un bloque y no tiene pendientes, se le
    -- asigna entero; si no, nadie quedaría con trabajo aunque haya cola.
    v_excepcion := false;
    IF NOT v_pequeno AND v_t_piso[1] AND v_t_hasta[1] > v_faltan THEN
      SELECT c.pendientes INTO v_pend FROM traslados_cola_conteo(p_grupo, v_sesion.usuario) c;
      IF COALESCE(v_pend, 0) = 0 THEN
        v_faltan := v_t_hasta[1];
        v_excepcion := true;
      END IF;
    END IF;

    WITH elegidas AS (
      SELECT e.d AS despacho_id, e.c AS codigo_item
        FROM unnest(v_t_desp, v_t_cod, v_t_hasta) AS e(d, c, h)
       WHERE e.h <= v_faltan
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
           array_agg(DISTINCT despacho_id),
           (SELECT jsonb_agg(jsonb_build_object('despacho_id', x.d, 'codigo_item', x.c) ORDER BY x.d, x.c)
              FROM (SELECT DISTINCT m.despacho_id AS d, m.codigo_item AS c FROM movidos m) x)
      INTO v_renglones, v_unidades, v_partes, v_claves
      FROM movidos;

    -- El cupo sube DESPUÉS de mover, solo por lo que de verdad se movió.
    IF v_excepcion THEN
      UPDATE traslados_grupo_sesiones
         SET cupo = GREATEST(cupo, v_en_uso + v_unidades)
       WHERE id = v_sesion.id
      RETURNING * INTO v_sesion;
    END IF;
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
    'unidades_asignadas', COALESCE(v_claves, '[]'::jsonb),
    'pequeno', v_pequeno,
    'piso', true,
    'cola_restante', v_cola
  );
END;
$$;

-- ─── +40 atómico (049): solo propaga la lista ───────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reclamar_extra(
  p_grupo            uuid,
  p_usuario          text,
  p_cupo_inicial     integer DEFAULT 120,
  p_cupo_extra       integer DEFAULT 40,
  p_umbral_pequeno   integer DEFAULT 0,
  p_categorias_piso  text[]  DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_grupo       traslados_grupos%ROWTYPE;
  v_activa      boolean;
  v_pendientes  integer;
  v_restantes   integer;
  v_resultado   jsonb;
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

  -- Misma búsqueda de sesión activa que traslados_reclamar (047).
  SELECT EXISTS (SELECT 1 FROM traslados_grupo_sesiones s
                  WHERE s.grupo_id = p_grupo
                    AND lower(s.usuario) = lower(btrim(p_usuario))
                    AND s.estado = 'activa')
    INTO v_activa;

  -- Guardas SOLO si ya hay sesión (el extra se suma sobre una sesión existente). Sin sesión
  -- (G1.5) se delega directo y manda la 047: sesión nueva con cupo inicial, o SESION_TERMINADA.
  IF v_activa THEN
    SELECT c.pendientes, c.restantes INTO v_pendientes, v_restantes
      FROM traslados_cola_conteo(p_grupo, p_usuario) c;

    -- Mismo orden que el pre-check de JS: primero pendientes, después cola vacía.
    IF v_pendientes > 0 THEN
      RAISE EXCEPTION 'TRASLADOS_CUPO_DISPONIBLE';
    END IF;
    IF v_restantes = 0 THEN
      RAISE EXCEPTION 'TRASLADOS_COLA_VACIA';
    END IF;
  END IF;

  -- Sesión (nueva o existente), SESION_TERMINADA, traslado pequeño y el cupo extra: lo hace reclamar.
  v_resultado := traslados_reclamar(p_grupo, p_usuario, p_cupo_inicial, p_cupo_extra, true, p_umbral_pequeno, p_categorias_piso);

  -- Un +40 que no asigna nada no puede dejar el cupo sumado (se acumularía sin sentido):
  -- el RAISE deshace la transacción entera, incluido el UPDATE de cupo.
  IF v_activa AND COALESCE((v_resultado->>'nuevas_unidades')::integer, 0) = 0 THEN
    RAISE EXCEPTION 'TRASLADOS_COLA_VACIA';
  END IF;

  RETURN v_resultado;
END
$$;

-- ─── REPARTIR (068 + bloque de piso) ────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_repartir(
  p_grupo            uuid,
  p_usuario          text,
  p_cupo_inicial     integer DEFAULT 40,
  p_tanda            integer DEFAULT 40,
  p_minimo           integer DEFAULT 10,
  p_umbral_pequeno   integer DEFAULT 0,
  p_categorias_piso  text[]  DEFAULT NULL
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
  -- 069: bloque de piso
  v_piso        boolean;
  v_tanda       integer;
  v_desp        uuid[] := ARRAY[]::uuid[];
  v_cod         text[] := ARRAY[]::text[];
  v_tomadas     integer := 0;
  v_t           record;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  IF p_usuario IS NULL OR btrim(p_usuario) = '' THEN
    RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO';
  END IF;

  v_piso := EXISTS (SELECT 1 FROM unnest(COALESCE(p_categorias_piso, ARRAY[]::text[])) AS x
                     WHERE traslados_norm_categoria(x) IS NOT NULL);

  -- 069 (R10): sin lista de piso se ejecuta el cuerpo de la 068 LITERAL.
  IF NOT v_piso THEN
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
  END IF;

  -- 069: piso activo (R8). Con traslado pequeño, reclamar puede lanzar TRASLADOS_PEQUENO_ASIGNADO.
  v_base := traslados_reclamar(p_grupo, p_usuario, p_cupo_inicial, 0, false, p_umbral_pequeno, p_categorias_piso);
  IF COALESCE((v_base->>'nuevas_unidades')::integer, 0) > 0
     OR COALESCE((v_base->>'cola_restante')::integer, 0) > 0 THEN
    RETURN v_base || jsonb_build_object('robados', 0, 'donante', NULL);
  END IF;

  IF COALESCE(p_umbral_pequeno, 0) > 0 AND traslados_grupo_es_pequeno(p_grupo, p_umbral_pequeno) THEN
    RETURN v_base || jsonb_build_object('robados', 0, 'donante', NULL);
  END IF;

  v_sesion_id := (v_base->'sesion'->>'id')::uuid;
  v_yo := v_base->'sesion'->>'usuario';
  v_tanda := GREATEST(COALESCE(p_tanda, 40), 1);

  SELECT c.pendientes INTO v_pendientes FROM traslados_cola_conteo(p_grupo, v_yo) c;
  IF COALESCE(v_pendientes, 0) > 0 THEN
    RAISE EXCEPTION 'TRASLADOS_CUPO_DISPONIBLE';
  END IF;

  -- Donante: quien tiene MÁS unidades robables. Robable = suelta entera de un solo dueño y sin tocar, o
  -- unidad de piso de un bloque robable (todas las unidades de piso del donante en esa parte enteras,
  -- sin tocar y con tamaño <= tanda). Lo no robable no cuenta ni para el donante ni para el mínimo.
  SELECT x.duenio, COUNT(*)::integer
    INTO v_donante, v_sin_tocar
    FROM (
      WITH lista AS (
        SELECT DISTINCT n.cat
          FROM unnest(COALESCE(p_categorias_piso, ARRAY[]::text[])) AS z
          CROSS JOIN LATERAL (SELECT traslados_norm_categoria(z) AS cat) n
         WHERE n.cat IS NOT NULL
      ),
      unid AS (
        SELECT i.despacho_id, i.codigo_item::text AS codigo_item,
               MIN(COALESCE(i.bucket, 99))         AS b,
               MAX(COALESCE(i.consumo_destino, 0)) AS c,
               bool_and(NULLIF(i.asignado_a, '') IS NOT NULL) AS todas,
               array_agg(DISTINCT lower(i.asignado_a)) FILTER (WHERE NULLIF(i.asignado_a, '') IS NOT NULL) AS duenios,
               bool_and(traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)) AS sin_tocar,
               bool_or(COALESCE(traslados_norm_categoria(i.categoria) IN (SELECT l.cat FROM lista l), false)) AS piso
          FROM traslados_items i
          JOIN traslados_despachos d ON d.id = i.despacho_id
         WHERE d.grupo_id = p_grupo
           AND d.estado IN ('Creado', 'En_recoleccion')
           AND d.inactivo IS NOT TRUE
         GROUP BY i.despacho_id, i.codigo_item
      ),
      por_duenio AS (
        SELECT q.d AS duenio, u.despacho_id, u.codigo_item, u.piso,
               COALESCE(u.todas AND cardinality(u.duenios) = 1 AND u.sin_tocar, false) AS entera
          FROM unid u
          CROSS JOIN LATERAL unnest(u.duenios) AS q(d)
      ),
      bloques AS (
        SELECT p.duenio, p.despacho_id, bool_and(p.entera) AS todo_entero, COUNT(*) AS tam
          FROM por_duenio p
         WHERE p.piso
         GROUP BY p.duenio, p.despacho_id
      )
      SELECT p.duenio, p.despacho_id, p.codigo_item
        FROM por_duenio p
        LEFT JOIN bloques bl ON bl.duenio = p.duenio AND bl.despacho_id = p.despacho_id AND p.piso
       WHERE p.entera
         AND (NOT p.piso OR (bl.todo_entero AND bl.tam <= v_tanda))
    ) x
    JOIN traslados_grupo_sesiones s
      ON s.grupo_id = p_grupo AND s.estado = 'activa' AND lower(s.usuario) = x.duenio
   WHERE x.duenio <> lower(v_yo)
   GROUP BY x.duenio, s.abierta_at
   ORDER BY COUNT(*) DESC, s.abierta_at ASC, x.duenio
   LIMIT 1;

  IF v_donante IS NULL OR v_sin_tocar < GREATEST(COALESCE(p_minimo, 10), 2) THEN
    RETURN v_base || jsonb_build_object('robados', 0, 'donante', NULL);
  END IF;

  v_n := LEAST(v_sin_tocar / 2, v_tanda);

  PERFORM i.id
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND lower(i.asignado_a) = v_donante
   ORDER BY i.id
     FOR UPDATE OF i;

  -- Tramos del donante: suelta = 1 unidad; bloque robable = tramo entero. Mismo universo y mismo ORDER BY
  -- que traslados_cola_tramos. Si un tramo no cabe en lo que falta de v_n se SALTA (el bloque ya tiene
  -- dueño: saltarlo no rompe el orden entre personas) y se sigue con el siguiente.
  FOR v_t IN
    WITH lista AS (
      SELECT DISTINCT n.cat
        FROM unnest(COALESCE(p_categorias_piso, ARRAY[]::text[])) AS z
        CROSS JOIN LATERAL (SELECT traslados_norm_categoria(z) AS cat) n
       WHERE n.cat IS NOT NULL
    ),
    unid AS (
      SELECT i.despacho_id, i.codigo_item::text AS codigo_item,
             bool_and(NULLIF(i.asignado_a, '') IS NOT NULL) AS todas,
             array_agg(DISTINCT lower(i.asignado_a)) FILTER (WHERE NULLIF(i.asignado_a, '') IS NOT NULL) AS duenios,
             bool_and(traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)) AS sin_tocar,
             bool_or(COALESCE(traslados_norm_categoria(i.categoria) IN (SELECT l.cat FROM lista l), false)) AS piso,
             ROW_NUMBER() OVER (
               ORDER BY MIN(COALESCE(i.bucket, 99)) ASC, MAX(COALESCE(i.consumo_destino, 0)) DESC,
                        traslados_clave_codigo(i.codigo_item::text) COLLATE "C" ASC,
                        i.codigo_item::text COLLATE "C" ASC,
                        i.despacho_id ASC
             ) AS r
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.grupo_id = p_grupo
         AND d.estado IN ('Creado', 'En_recoleccion')
         AND d.inactivo IS NOT TRUE
       GROUP BY i.despacho_id, i.codigo_item
    ),
    por_duenio AS (
      SELECT q.d AS duenio, u.despacho_id, u.codigo_item, u.piso, u.r,
             COALESCE(u.todas AND cardinality(u.duenios) = 1 AND u.sin_tocar, false) AS entera
        FROM unid u
        CROSS JOIN LATERAL unnest(u.duenios) AS q(d)
    ),
    bloques AS (
      SELECT p.duenio, p.despacho_id, bool_and(p.entera) AS todo_entero, COUNT(*) AS tam
        FROM por_duenio p
       WHERE p.piso
       GROUP BY p.duenio, p.despacho_id
    ),
    robables AS (
      SELECT p.despacho_id, p.codigo_item, p.piso, p.r
        FROM por_duenio p
        LEFT JOIN bloques bl ON bl.duenio = p.duenio AND bl.despacho_id = p.despacho_id AND p.piso
       WHERE p.duenio = v_donante
         AND p.entera
         AND (NOT p.piso OR (bl.todo_entero AND bl.tam <= v_tanda))
    )
    SELECT array_agg(z.despacho_id ORDER BY z.r) AS ds,
           array_agg(z.codigo_item ORDER BY z.r) AS cs,
           COUNT(*)::integer AS tam
      FROM robables z
     GROUP BY CASE WHEN z.piso THEN 'P|' || z.despacho_id::text
                   ELSE 'S|' || z.despacho_id::text || '|' || z.codigo_item END
     ORDER BY AVG(z.r), MIN(z.r)
  LOOP
    IF v_tomadas + v_t.tam <= v_n THEN
      v_desp := v_desp || v_t.ds;
      v_cod := v_cod || v_t.cs;
      v_tomadas := v_tomadas + v_t.tam;
    END IF;
    EXIT WHEN v_tomadas >= v_n;
  END LOOP;

  WITH movidos AS (
    UPDATE traslados_items i
       SET asignado_a = v_yo, asignado_at = now()
      FROM unnest(v_desp, v_cod) AS e(despacho_id, codigo_item)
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

-- ─── VISTA PREVIA: lo que reclamar asignaría ahora, sin escribir ────────────
-- Devuelve el mismo jsonb que la 067. Con lista de piso, cada unidad suma `piso` y `tramo`.
-- Sin locks (STABLE): puede quedar desactualizada un instante; la asignación real manda.

CREATE OR REPLACE FUNCTION traslados_previsualizar_cola(
  p_grupo            uuid,
  p_usuario          text,
  p_cupo_inicial     integer DEFAULT 120,
  p_umbral_pequeno   integer DEFAULT 0,
  p_categorias_piso  text[]  DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_grupo      traslados_grupos%ROWTYPE;
  v_sesion     traslados_grupo_sesiones%ROWTYPE;
  v_usuario    text;
  v_ultimo     text;
  v_sin_tocar  integer := 0;
  v_cupo       integer := 0;
  v_en_uso     integer := 0;
  v_faltan     integer := 0;
  v_libres     integer := 0;
  v_n          integer := 0;
  v_pequeno    boolean := false;
  v_duenio     text;
  v_bloqueo    text;
  v_unidades   jsonb := '[]'::jsonb;
  v_item_ids   jsonb := '[]'::jsonb;
  -- 069: bloque de piso
  v_piso       boolean;
  v_t_desp     uuid[];
  v_t_cod      text[];
  v_t_orden    bigint[];
  v_t_hasta    bigint[];
  v_t_piso     boolean[];
  v_t_tramo    bigint[];
  v_excepcion  boolean := false;
  v_pend       integer;
BEGIN
  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  IF p_usuario IS NULL OR btrim(p_usuario) = '' THEN
    RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO';
  END IF;
  v_usuario := btrim(p_usuario);

  v_piso := EXISTS (SELECT 1 FROM unnest(COALESCE(p_categorias_piso, ARRAY[]::text[])) AS x
                     WHERE traslados_norm_categoria(x) IS NOT NULL);

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo;
  IF NOT FOUND THEN
    v_bloqueo := 'GRUPO_NO_EXISTE';
  ELSIF v_grupo.estado <> 'abierto' THEN
    v_bloqueo := 'GRUPO_CERRADO';
  ELSE
    v_pequeno := COALESCE(p_umbral_pequeno, 0) > 0 AND traslados_grupo_es_pequeno(p_grupo, p_umbral_pequeno);
    IF v_pequeno THEN
      v_duenio := traslados_pequeno_duenio(p_grupo, v_usuario);
      IF v_duenio IS NOT NULL THEN
        v_bloqueo := 'TRASLADO_PEQUENO_ASIGNADO';
      END IF;
    END IF;
  END IF;

  IF v_bloqueo IS NULL THEN
    SELECT * INTO v_sesion
      FROM traslados_grupo_sesiones
     WHERE grupo_id = p_grupo AND lower(usuario) = lower(v_usuario) AND estado = 'activa';

    IF FOUND THEN
      v_cupo := v_sesion.cupo;
      v_usuario := v_sesion.usuario;
    ELSE
      v_cupo := GREATEST(COALESCE(p_cupo_inicial, 120), 0);
      SELECT s.estado INTO v_ultimo
        FROM traslados_grupo_sesiones s
       WHERE s.grupo_id = p_grupo AND lower(s.usuario) = lower(v_usuario)
       ORDER BY s.abierta_at DESC, s.cerrada_at DESC NULLS FIRST
       LIMIT 1;
      IF v_ultimo = 'terminada' THEN
        SELECT COUNT(*) INTO v_sin_tocar
          FROM traslados_items i
          JOIN traslados_despachos d ON d.id = i.despacho_id
         WHERE d.grupo_id = p_grupo
           AND d.estado IN ('Creado', 'En_recoleccion')
           AND d.inactivo IS NOT TRUE
           AND lower(i.asignado_a) = lower(v_usuario)
           AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado);
        IF v_sin_tocar > 0 THEN
          v_bloqueo := 'SESION_TERMINADA';
        END IF;
      END IF;
    END IF;
  END IF;

  -- 069 (R10): sin lista de piso se ejecuta el cuerpo de la 067 LITERAL (sin claves nuevas).
  IF NOT v_piso THEN
    IF v_bloqueo IS NULL THEN
      SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item) INTO v_en_uso
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.grupo_id = p_grupo
         AND d.estado IN ('Creado', 'En_recoleccion')
         AND d.inactivo IS NOT TRUE
         AND lower(i.asignado_a) = lower(v_usuario);

      v_faltan := GREATEST(v_cupo - v_en_uso, 0);

      SELECT COUNT(*)::integer INTO v_libres FROM traslados_cola_orden(p_grupo, v_usuario);
      -- Igual que reclamar: traslado pequeño = todo lo libre (y el cupo sube a lo necesario).
      IF v_pequeno AND v_libres > v_faltan THEN
        v_faltan := v_libres;
        v_cupo := GREATEST(v_cupo, v_en_uso + v_libres);
      END IF;

      v_n := LEAST(v_faltan, v_libres);

      IF v_n > 0 THEN
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                 'despacho_id', o.despacho_id, 'codigo_item', o.codigo_item, 'orden', o.orden
               ) ORDER BY o.orden), '[]'::jsonb)
          INTO v_unidades
          FROM traslados_cola_orden(p_grupo, v_usuario) o
         WHERE o.orden <= v_faltan;

        SELECT COALESCE(jsonb_agg(i.id ORDER BY i.id), '[]'::jsonb)
          INTO v_item_ids
          FROM traslados_items i
          JOIN traslados_cola_orden(p_grupo, v_usuario) o
            ON o.despacho_id = i.despacho_id AND o.codigo_item = i.codigo_item::text
         WHERE o.orden <= v_faltan;
      END IF;
    END IF;

    RETURN jsonb_build_object(
      'cupo', v_cupo,
      'en_uso', v_en_uso,
      'faltan', v_faltan,
      'pequeno', v_pequeno,
      'cola_restante', GREATEST(v_libres - v_n, 0),
      'bloqueo', v_bloqueo,
      'duenio', v_duenio,
      'unidades', v_unidades,
      'item_ids', v_item_ids
    );
  END IF;

  -- 069: piso activo. Misma selección que reclamar (tramos enteros, detenerse en el primero que no
  -- cabe, excepción anti-inanición), sin locks ni escrituras.
  IF v_bloqueo IS NULL THEN
    SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item) INTO v_en_uso
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.grupo_id = p_grupo
       AND d.estado IN ('Creado', 'En_recoleccion')
       AND d.inactivo IS NOT TRUE
       AND lower(i.asignado_a) = lower(v_usuario);

    v_faltan := GREATEST(v_cupo - v_en_uso, 0);

    SELECT array_agg(t.despacho_id ORDER BY t.orden), array_agg(t.codigo_item ORDER BY t.orden),
           array_agg(t.orden ORDER BY t.orden), array_agg(t.tramo_hasta ORDER BY t.orden),
           array_agg(t.piso ORDER BY t.orden), array_agg(t.tramo ORDER BY t.orden)
      INTO v_t_desp, v_t_cod, v_t_orden, v_t_hasta, v_t_piso, v_t_tramo
      FROM traslados_cola_tramos(p_grupo, v_usuario, p_categorias_piso, GREATEST(COALESCE(p_cupo_inicial, 120), 1)) t;

    v_libres := COALESCE(cardinality(v_t_desp), 0);
    -- Igual que reclamar: traslado pequeño = todo lo libre (y el cupo sube a lo necesario).
    IF v_pequeno AND v_libres > v_faltan THEN
      v_faltan := v_libres;
      v_cupo := GREATEST(v_cupo, v_en_uso + v_libres);
    END IF;

    -- R5 (anti-inanición): igual que reclamar.
    IF v_faltan > 0 AND NOT v_pequeno AND v_t_piso[1] AND v_t_hasta[1] > v_faltan THEN
      SELECT c.pendientes INTO v_pend FROM traslados_cola_conteo(p_grupo, v_usuario) c;
      IF COALESCE(v_pend, 0) = 0 THEN
        v_faltan := v_t_hasta[1];
        v_excepcion := true;
      END IF;
    END IF;

    SELECT COUNT(*)::integer,
           COALESCE(jsonb_agg(jsonb_build_object(
             'despacho_id', e.d, 'codigo_item', e.c, 'orden', e.o, 'piso', e.p, 'tramo', e.t
           ) ORDER BY e.o), '[]'::jsonb)
      INTO v_n, v_unidades
      FROM unnest(v_t_desp, v_t_cod, v_t_orden, v_t_hasta, v_t_piso, v_t_tramo) AS e(d, c, o, h, p, t)
     WHERE e.h <= v_faltan;

    IF v_excepcion THEN
      v_cupo := GREATEST(v_cupo, v_en_uso + v_n);
    END IF;

    IF v_n > 0 THEN
      SELECT COALESCE(jsonb_agg(i.id ORDER BY i.id), '[]'::jsonb)
        INTO v_item_ids
        FROM traslados_items i
        JOIN unnest(v_t_desp, v_t_cod, v_t_hasta) AS e(d, c, h)
          ON e.d = i.despacho_id AND e.c = i.codigo_item::text
       WHERE e.h <= v_faltan;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'cupo', v_cupo,
    'en_uso', v_en_uso,
    'faltan', v_faltan,
    'pequeno', v_pequeno,
    'cola_restante', GREATEST(v_libres - v_n, 0),
    'bloqueo', v_bloqueo,
    'duenio', v_duenio,
    'unidades', v_unidades,
    'item_ids', v_item_ids
  );
END
$$;

-- ─── Permisos: solo service_role (el backend) ───────────────────────────────

REVOKE ALL ON FUNCTION traslados_norm_categoria(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_cola_tramos(uuid, text, text[], integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean, integer, text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reclamar_extra(uuid, text, integer, integer, integer, text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer, integer, text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_previsualizar_cola(uuid, text, integer, integer, text[]) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION traslados_norm_categoria(text) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_cola_tramos(uuid, text, text[], integer) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean, integer, text[]) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reclamar_extra(uuid, text, integer, integer, integer, text[]) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer, integer, text[]) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_previsualizar_cola(uuid, text, integer, integer, text[]) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- Verificación rápida (después del COMMIT). Esperado:
--   funciones_nuevas_esperadas_2 = 2 · una_firma_por_funcion_esperadas_4 = 4 ·
--   version_069_esperadas_4 = 4 · ejecutables_por_anon_esperadas_0 = 0
SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_norm_categoria', 'traslados_cola_tramos'))                    AS funciones_nuevas_esperadas_2,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_reclamar_extra', 'traslados_repartir',
                        'traslados_previsualizar_cola'))                                         AS una_firma_por_funcion_esperadas_4,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_reclamar_extra', 'traslados_repartir',
                        'traslados_previsualizar_cola')
      AND pg_get_functiondef(p.oid) ~ 'p_categorias_piso')                                       AS version_069_esperadas_4,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_norm_categoria', 'traslados_cola_tramos', 'traslados_reclamar',
                        'traslados_reclamar_extra', 'traslados_repartir', 'traslados_previsualizar_cola')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                      AS ejecutables_por_anon_esperadas_0;
