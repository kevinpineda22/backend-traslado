-- ---------------------------------------------------------------------------
-- 055 — Priorización de Llano: reclamar por categoría (054 de categoría) + reabrir terminada
-- ---------------------------------------------------------------------------
--
-- QUÉ RESUELVE
-- Hay dos migraciones 054 que redefinen `traslados_reclamar`:
--   · 054_priorizacion_reabrir_terminada.sql: quien presionó "Terminé mi lista" puede volver a
--     pedir si no retiene renglones sin tocar en partes vivas.
--   · 054_priorizacion_por_categoria.sql: la tanda se arma por categoría, pero partió del cuerpo
--     de la 047 y volvió a bloquear "terminada" para siempre.
-- La que se corre última pisa a la otra. Esta 055 une las dos: el cuerpo es EXACTAMENTE el de
-- 054_priorizacion_por_categoria.sql, con el bloque de "terminada" de la 054 de reabrir.
--
-- CÓMO SE APLICA
-- Entera, una vez, en el SQL Editor de Supabase, DESPUÉS de 054_priorizacion_por_categoria.sql.
-- Solo redefine `traslados_reclamar` (misma firma); `traslados_liberar` y `traslados_repartir`
-- quedan como los dejó la 054 de categoría. No toca datos.
--
-- ROLLBACK: volver a correr el bloque de traslados_reclamar de 054_priorizacion_por_categoria.sql.
-- ---------------------------------------------------------------------------

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean)') IS NULL
     OR to_regprocedure('traslados_item_sin_tocar(numeric, text, boolean)') IS NULL THEN
    RAISE EXCEPTION '055 necesita la 047 y la 054 de categoría aplicadas antes.';
  END IF;
  IF pg_get_functiondef('traslados_repartir(uuid, text, integer, integer, integer)'::regprocedure) !~ '~sin grupo' THEN
    RAISE EXCEPTION '055 va DESPUÉS de 054_priorizacion_por_categoria.sql: esa no está aplicada.';
  END IF;
END $$;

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

-- CREATE OR REPLACE conserva los permisos; se repiten por si alguien los tocó a mano.
REVOKE ALL ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean) TO service_role;

NOTIFY pgrst, 'reload schema';

-- Verificación (debe dar true · true):
SELECT
  pg_get_functiondef('traslados_reclamar(uuid, text, integer, integer, boolean)'::regprocedure) ~ 'v_sin_tocar' AS reabre_terminada,
  pg_get_functiondef('traslados_reclamar(uuid, text, integer, integer, boolean)'::regprocedure) ~ '~sin grupo' AS es_por_categoria;
