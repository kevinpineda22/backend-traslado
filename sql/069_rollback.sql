-- ---------------------------------------------------------------------------
-- 069 — ROLLBACK de sql/069_priorizacion_bloque_piso.sql
-- ---------------------------------------------------------------------------
--
-- Manual: NO se corre solo. Se pega ENTERO, UNA vez, en el SQL Editor de Supabase. Entra todo en una
-- transacción y NO toca datos. Antes conviene apagar el interruptor (PUT /api/config/priorizacion
-- { "bloquePisoActivo": false }); si no se apaga, el fallback PGRST202 del backend lo resuelve igual.
--
-- QUÉ HACE
--   1) Exige la 069 aplicada (existe traslados_reclamar con p_categorias_piso); si no, no hace nada.
--   2) Elimina las 6 firmas de la 069 (4 funciones con text[] + traslados_cola_tramos + traslados_norm_categoria).
--   3) Recrea las firmas de la 067/068 con sus cuerpos COPIADOS AL PIE DE LA LETRA:
--        traslados_reclamar, traslados_reclamar_extra, traslados_previsualizar_cola  (067)
--        traslados_repartir                                                          (068, no la de la 067)
--      traslados_cola_orden y traslados_clave_codigo no se tocaron: siguen siendo las de la 068.
--   4) REVOKE / GRANT como en la 067/068 (sin COMMENT: los originales no tienen).
-- ---------------------------------------------------------------------------

BEGIN;

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean, integer, text[])') IS NULL THEN
    RAISE EXCEPTION 'ROLLBACK 069: la 069 no está aplicada (no existe traslados_reclamar con p_categorias_piso). No se hizo nada.';
  END IF;
  IF to_regprocedure('traslados_clave_codigo(text)') IS NULL
     OR to_regprocedure('traslados_cola_orden(uuid, text)') IS NULL
     OR to_regprocedure('traslados_grupo_es_pequeno(uuid, integer)') IS NULL
     OR to_regprocedure('traslados_pequeno_duenio(uuid, text)') IS NULL THEN
    RAISE EXCEPTION 'ROLLBACK 069: faltan funciones de la 067/068 de las que dependen los cuerpos a restaurar.';
  END IF;
END $$;

DROP FUNCTION IF EXISTS traslados_previsualizar_cola(uuid, text, integer, integer, text[]);
DROP FUNCTION IF EXISTS traslados_reclamar_extra(uuid, text, integer, integer, integer, text[]);
DROP FUNCTION IF EXISTS traslados_repartir(uuid, text, integer, integer, integer, integer, text[]);
DROP FUNCTION IF EXISTS traslados_reclamar(uuid, text, integer, integer, boolean, integer, text[]);
DROP FUNCTION IF EXISTS traslados_cola_tramos(uuid, text, text[], integer);
DROP FUNCTION IF EXISTS traslados_norm_categoria(text);

-- ─── traslados_reclamar (067) ───────────────────────────────────────────────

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

-- ─── traslados_reclamar_extra (067) ─────────────────────────────────────────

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

-- ─── traslados_previsualizar_cola (067) ─────────────────────────────────────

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

-- ─── traslados_repartir (068) ───────────────────────────────────────────────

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

REVOKE ALL ON FUNCTION traslados_previsualizar_cola(uuid, text, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reclamar_extra(uuid, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer, integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION traslados_previsualizar_cola(uuid, text, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean, integer) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reclamar_extra(uuid, text, integer, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_repartir(uuid, text, integer, integer, integer, integer) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- Verificación rápida (después del COMMIT). Esperado:
--   firmas_067_068_esperadas_4 = 4 · firmas_069_esperadas_0 = 0 · repartir_068_esperada_1 = 1 ·
--   reclamar_sin_piso_esperada_1 = 1 · ejecutables_por_anon_esperadas_0 = 0
SELECT
  (SELECT COUNT(*) FROM unnest(ARRAY[
      'traslados_reclamar(uuid, text, integer, integer, boolean, integer)',
      'traslados_reclamar_extra(uuid, text, integer, integer, integer)',
      'traslados_repartir(uuid, text, integer, integer, integer, integer)',
      'traslados_previsualizar_cola(uuid, text, integer, integer)']) AS f
     WHERE to_regprocedure(f) IS NOT NULL)                                                        AS firmas_067_068_esperadas_4,
  (SELECT COUNT(*) FROM unnest(ARRAY[
      'traslados_reclamar(uuid, text, integer, integer, boolean, integer, text[])',
      'traslados_reclamar_extra(uuid, text, integer, integer, integer, text[])',
      'traslados_repartir(uuid, text, integer, integer, integer, integer, text[])',
      'traslados_previsualizar_cola(uuid, text, integer, integer, text[])',
      'traslados_cola_tramos(uuid, text, text[], integer)',
      'traslados_norm_categoria(text)']) AS f
     WHERE to_regprocedure(f) IS NOT NULL)                                                        AS firmas_069_esperadas_0,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_repartir'
      AND pg_get_functiondef(p.oid) ~ 'traslados_clave_codigo')                                   AS repartir_068_esperada_1,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_reclamar'
      AND pg_get_functiondef(p.oid) !~ 'p_categorias_piso')                                       AS reclamar_sin_piso_esperada_1,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar', 'traslados_reclamar_extra', 'traslados_repartir',
                        'traslados_previsualizar_cola')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                       AS ejecutables_por_anon_esperadas_0;
