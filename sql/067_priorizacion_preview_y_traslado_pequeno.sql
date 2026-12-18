-- ---------------------------------------------------------------------------
-- 067 — Priorización de Llano: vista previa de la lista + traslado pequeño sin repartir
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  Se aplica ENTERO, UNA vez, en el SQL Editor de Supabase. Exige la 061    ║
-- ║  (urgente primero) y la 049 (+40 atómico). Después se corre               ║
-- ║  sql/tests/067_preview_checks.sql (debe terminar en "TODOS OK").          ║
-- ║  Es idempotente. El backend sigue funcionando sin ella (cae al camino     ║
-- ║  anterior si PostgREST responde PGRST202).                                ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
--   1. El despachador quiere VER la lista que el sistema le asignaría antes de aceptarla
--      («Empezar» / «Volver»). La vista previa no escribe nada y devuelve EXACTAMENTE lo que
--      `traslados_reclamar` asignaría en ese instante (misma función de orden).
--   2. Un traslado pequeño (<= umbral de renglones) no se reparte entre varios despachadores:
--      quien lo empieza se lleva todo lo libre, nadie más lo toma mientras esa persona tenga la
--      sesión activa, y `traslados_repartir` no le quita nada.
--
-- QUÉ CAMBIA
--   traslados_cola_orden(p_grupo, p_usuario)            NUEVA. STABLE. Las CTE de orden de la 061
--       (cand → unidades → duenios → categorias) tal cual, con ROW_NUMBER() sobre el MISMO ORDER BY.
--       La usan reclamar y la vista previa: una sola definición del orden.
--   traslados_grupo_es_pequeno(p_grupo, p_umbral)       NUEVA. true si p_umbral > 0 y el grupo tiene
--       <= p_umbral renglones en TODAS sus partes no inactivas, en cualquier estado salvo Borrador (R7: la
--       medida no baja a medida que se cuenta; una publicación posterior solo la sube. Un Borrador aún no
--       está publicado: no cuenta hasta que se publique).
--   traslados_pequeno_duenio(p_grupo, p_usuario)        NUEVA. Nombre del único otro dueño ACTIVO si
--       quien pide no tiene renglones asignados en el grupo (R7); NULL en cualquier otro caso.
--   traslados_previsualizar_cola(...)                   NUEVA. STABLE, sin locks ni escrituras.
--   traslados_reclamar(..., p_umbral_pequeno DEFAULT 0) Mismo comportamiento con umbral 0. Con grupo
--       pequeño: bloquea a quien no es el dueño (RAISE ANTES de insertar la sesión), asigna TODO lo
--       libre y sube el cupo de la sesión a lo que haga falta. Devuelve además `unidades_asignadas`
--       (claves despacho_id + codigo_item de lo reclamado ahora) y `pequeno`.
--   traslados_reclamar_extra(..., p_umbral_pequeno)     Solo propaga el umbral a reclamar.
--   traslados_repartir(..., p_umbral_pequeno)           Con grupo pequeño no roba nada. Devuelve
--       `unidades_asignadas` con lo robado.
--
-- FIRMAS (sin sobrecargas, ver 054: PGRST203): las firmas de 5/4/5 argumentos se ELIMINAN y se
-- crean las nuevas con `p_umbral_pequeno integer DEFAULT 0` al final. Los llamadores que pasan los
-- argumentos de antes siguen funcionando (usan el default 0 = regla desactivada).
--
-- LLAMADORES (grep sobre sql/, excluidas las pruebas manuales)
--   traslados_reclamar        <- traslados_reclamar_extra (049:204), traslados_repartir
--                                (053:94, 054:383, 061:315); Cola.model.reclamar (JS)
--   traslados_reclamar_extra  <- Cola.model.reclamarExtra (JS)
--   traslados_repartir        <- Cola.model.repartir (JS)
--   Las pruebas sql/tests/047, 048, 049, 050, 053, 054, 056, 059 y 061 llaman a reclamar/repartir con
--   los argumentos de antes (siguen sirviendo por el default). Las que comparan la firma de 5
--   argumentos como texto (047:665, 049:368, 053:255, 054:211, 061:415) corren ANTES de la 067.
--
-- ERROR NUEVO
--   RAISE EXCEPTION 'TRASLADOS_PEQUENO_ASIGNADO' USING DETAIL = <nombre del dueño>
--   (el backend lo traduce a 409 TRASLADO_PEQUENO_ASIGNADO con `duenio`). Sale antes de crear la
--   sesión: quien queda bloqueado no deja una sesión vacía.
--   Salida: el dueño libera / termina su sesión, o un admin usa «forzar cierre» (liberar 'forzado').
--
-- ROLLBACK (manual, NO se corre solo; los datos no se tocan)
--   1) DROP FUNCTION IF EXISTS traslados_previsualizar_cola(uuid, text, integer, integer);
--      DROP FUNCTION IF EXISTS traslados_pequeno_duenio(uuid, text);
--      DROP FUNCTION IF EXISTS traslados_grupo_es_pequeno(uuid, integer);
--      DROP FUNCTION IF EXISTS traslados_reclamar_extra(uuid, text, integer, integer, integer);
--      DROP FUNCTION IF EXISTS traslados_repartir(uuid, text, integer, integer, integer, integer);
--      DROP FUNCTION IF EXISTS traslados_reclamar(uuid, text, integer, integer, boolean, integer);
--      DROP FUNCTION IF EXISTS traslados_cola_orden(uuid, text);
--   2) Volver a crear, en este orden y SOLO los bloques CREATE (sin los DO de precondición que hacen
--      to_regprocedure de la firma de 5 argumentos, 061:49-60):
--        traslados_reclamar        de sql/061_priorizacion_urgente_primero.sql (CREATE + REVOKE/GRANT)
--        traslados_repartir        de sql/061_priorizacion_urgente_primero.sql (CREATE + REVOKE/GRANT)
--        traslados_reclamar_extra  de sql/049_priorizacion_guardas_cola.sql:147-212 (+ REVOKE/GRANT)
--   3) NOTIFY pgrst, 'reload schema';
-- ---------------------------------------------------------------------------

BEGIN;

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF to_regprocedure('traslados_liberar(uuid, text, text, text)') IS NULL
     OR to_regprocedure('traslados_item_sin_tocar(numeric, text, boolean)') IS NULL
     OR to_regprocedure('traslados_cola_conteo(uuid, text)') IS NULL THEN
    RAISE EXCEPTION '067 necesita la 047, la 049, la 053, la 054 y la 055 aplicadas antes.';
  END IF;
  -- Vigente la 061 (firma de 5 argumentos) o ya aplicada la 067 (firma de 6): idempotente.
  IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean, integer)') IS NULL THEN
    IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean)') IS NULL
       OR to_regprocedure('traslados_repartir(uuid, text, integer, integer, integer)') IS NULL
       OR to_regprocedure('traslados_reclamar_extra(uuid, text, integer, integer)') IS NULL THEN
      RAISE EXCEPTION '067 necesita la 061 (y la 049) aplicadas antes.';
    END IF;
    IF pg_get_functiondef('traslados_reclamar(uuid, text, integer, integer, boolean)'::regprocedure) !~ 'v_bucket_urgente'
       OR pg_get_functiondef('traslados_repartir(uuid, text, integer, integer, integer)'::regprocedure) !~ 'v_bucket_urgente' THEN
      RAISE EXCEPTION '067 va DESPUÉS de 061_priorizacion_urgente_primero.sql: esa no está aplicada.';
    END IF;
  END IF;
END $$;

-- Las firmas viejas se eliminan ANTES de crear las nuevas (una sola firma por función).
DROP FUNCTION IF EXISTS traslados_reclamar_extra(uuid, text, integer, integer);
DROP FUNCTION IF EXISTS traslados_repartir(uuid, text, integer, integer, integer);
DROP FUNCTION IF EXISTS traslados_reclamar(uuid, text, integer, integer, boolean);

-- ─── ORDEN DE LA COLA (la lógica de la 061, extraída) ───────────────────────
-- Devuelve TODAS las unidades libres del grupo numeradas en el orden en que se le asignarían a
-- p_usuario. Quien llama se queda con `orden <= faltan`. No bloquea ni escribe.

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
    SELECT c0.despacho_id, c0.codigo_item, MIN(c0.b) AS b, MAX(c0.c) AS c, MIN(c0.cat) AS cat,
           (MIN(c0.b) <= 5) AS urg   -- umbral de urgencia: igual que v_bucket_urgente de la 061
      FROM cand c0
     GROUP BY c0.despacho_id, c0.codigo_item
  ),
  -- Quién trabaja cada categoría hoy (partes vivas, filas con dueño).
  duenios AS (
    SELECT COALESCE(NULLIF(btrim(i.grupo), ''), '~sin grupo') AS cat,
           bool_or(lower(i.asignado_a) = lower(p_usuario))                AS mia,
           MAX(i.asignado_at) FILTER (WHERE lower(i.asignado_a) = lower(p_usuario)) AS ultima,
           bool_or(lower(i.asignado_a) <> lower(p_usuario)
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
  )
  SELECT u.despacho_id, u.codigo_item,
         ROW_NUMBER() OVER (
           ORDER BY u.urg DESC, k.nivel, k.ultima DESC NULLS LAST, k.b, k.c DESC, k.cat,
                    u.b, u.c DESC, u.codigo_item, u.despacho_id
         ) AS orden
    FROM unidades u
    JOIN categorias k ON k.cat = u.cat AND k.urg = u.urg
$$;

-- ─── TRASLADO PEQUEÑO ───────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_grupo_es_pequeno(
  p_grupo   uuid,
  p_umbral  integer
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(p_umbral, 0) > 0
     AND (SELECT COUNT(*)
            FROM traslados_items i
            JOIN traslados_despachos d ON d.id = i.despacho_id
           WHERE d.grupo_id = p_grupo
             AND d.inactivo IS NOT TRUE
             AND d.estado <> 'Borrador') <= p_umbral
$$;

-- Dueño de un traslado pequeño: el ÚNICO otro usuario con sesión activa que tiene renglones
-- asignados en el grupo (cualquier estado de parte no inactiva), y solo si quien pide no tiene
-- ninguno. Quien ya tiene renglones nunca se bloquea; con 0 o 2+ dueños ajenos rigen las reglas
-- normales.
CREATE OR REPLACE FUNCTION traslados_pequeno_duenio(
  p_grupo    uuid,
  p_usuario  text
) RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH filas AS (
    SELECT lower(btrim(i.asignado_a)) AS u
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.grupo_id = p_grupo
       AND d.inactivo IS NOT TRUE
       AND NULLIF(btrim(i.asignado_a), '') IS NOT NULL
  ),
  activos AS (
    SELECT f.u, MIN(s.usuario) AS nombre
      FROM (SELECT DISTINCT u FROM filas) f
      JOIN traslados_grupo_sesiones s
        ON s.grupo_id = p_grupo AND s.estado = 'activa' AND lower(btrim(s.usuario)) = f.u
     GROUP BY f.u
  )
  SELECT CASE
           WHEN EXISTS (SELECT 1 FROM filas WHERE u = lower(btrim(p_usuario))) THEN NULL
           WHEN (SELECT COUNT(*) FROM activos) = 1 THEN (SELECT nombre FROM activos)
           ELSE NULL
         END
$$;

-- ─── RECLAMAR (061 + orden extraído + traslado pequeño + claves reclamadas) ─

CREATE OR REPLACE FUNCTION traslados_reclamar(
  p_grupo            uuid,
  p_usuario          text,
  p_cupo_inicial     integer DEFAULT 120,
  p_cupo_extra       integer DEFAULT 40,
  p_extra            boolean DEFAULT false,
  p_umbral_pequeno   integer DEFAULT 0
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
END;
$$;

-- ─── +40 atómico (049): solo propaga el umbral ──────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reclamar_extra(
  p_grupo            uuid,
  p_usuario          text,
  p_cupo_inicial     integer DEFAULT 120,
  p_cupo_extra       integer DEFAULT 40,
  p_umbral_pequeno   integer DEFAULT 0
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
  v_resultado := traslados_reclamar(p_grupo, p_usuario, p_cupo_inicial, p_cupo_extra, true, p_umbral_pequeno);

  -- Un +40 que no asigna nada no puede dejar el cupo sumado (se acumularía sin sentido):
  -- el RAISE deshace la transacción entera, incluido el UPDATE de cupo.
  IF v_activa AND COALESCE((v_resultado->>'nuevas_unidades')::integer, 0) = 0 THEN
    RAISE EXCEPTION 'TRASLADOS_COLA_VACIA';
  END IF;

  RETURN v_resultado;
END
$$;

-- ─── REPARTIR (061 + umbral): un traslado pequeño no se reparte ─────────────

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
-- Devuelve jsonb:
--   { cupo, en_uso, faltan, pequeno, cola_restante, bloqueo, duenio, unidades, item_ids }
--   bloqueo  null | 'GRUPO_NO_EXISTE' | 'GRUPO_CERRADO' | 'TRASLADO_PEQUENO_ASIGNADO' | 'SESION_TERMINADA'
--   duenio   nombre del dueño (solo con TRASLADO_PEQUENO_ASIGNADO)
--   unidades [{ despacho_id, codigo_item, orden }] en el orden de asignación
--   item_ids ids de TODOS los renglones de esas unidades
-- Sin locks (STABLE): puede quedar desactualizada un instante; la asignación real manda.

CREATE OR REPLACE FUNCTION traslados_previsualizar_cola(
  p_grupo            uuid,
  p_usuario          text,
  p_cupo_inicial     integer DEFAULT 120,
  p_umbral_pequeno   integer DEFAULT 0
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
BEGIN
  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  IF p_usuario IS NULL OR btrim(p_usuario) = '' THEN
    RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO';
  END IF;
  v_usuario := btrim(p_usuario);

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
END
$$;

-- ─── Permisos: solo service_role (el backend) ───────────────────────────────

REVOKE ALL ON FUNCTION traslados_cola_orden(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_grupo_es_pequeno(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_pequeno_duenio(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_previsualizar_cola(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reclamar_extra(uuid, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer, integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION traslados_cola_orden(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_grupo_es_pequeno(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_pequeno_duenio(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_previsualizar_cola(uuid, text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean, integer) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reclamar_extra(uuid, text, integer, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer, integer) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- Verificación rápida (después del COMMIT). Esperado:
--   funciones_nuevas_esperadas_4 = 4 · una_firma_por_funcion_esperadas_3 = 3 ·
--   version_067_esperadas_3 = 3 · ejecutables_por_anon_esperadas_0 = 0
SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_cola_orden', 'traslados_grupo_es_pequeno',
                        'traslados_pequeno_duenio', 'traslados_previsualizar_cola'))        AS funciones_nuevas_esperadas_4,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_reclamar_extra', 'traslados_repartir')) AS una_firma_por_funcion_esperadas_3,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_reclamar_extra', 'traslados_repartir')
      AND pg_get_functiondef(p.oid) ~ 'p_umbral_pequeno')                                    AS version_067_esperadas_3,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_cola_orden', 'traslados_grupo_es_pequeno',
                        'traslados_pequeno_duenio', 'traslados_previsualizar_cola',
                        'traslados_reclamar', 'traslados_reclamar_extra', 'traslados_repartir')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                  AS ejecutables_por_anon_esperadas_0;
