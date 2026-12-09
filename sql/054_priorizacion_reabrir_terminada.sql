-- ---------------------------------------------------------------------------
-- 054 — Priorización de Llano: reabrir la lista tras "Terminé mi lista" sin renglones pendientes
-- ---------------------------------------------------------------------------
--
-- QUÉ RESUELVE
-- Desde la 047, quien presionaba "Terminé mi lista" quedaba con la sesión `terminada` y
-- `traslados_reclamar` le respondía TRASLADOS_SESION_TERMINADA para siempre en ese grupo.
-- El bloqueo solo se justifica mientras existan renglones SIN TOCAR asignados al usuario
-- (se clasifican como "no encontrado" al cerrar la parte; una sesión activa nueva los
-- convertiría en trabajo en curso). Si el usuario lo presionó por error al final de la
-- jornada, sin renglones pendientes, quedaba bloqueado con la cola todavía llena.
--
-- QUÉ CAMBIA
-- Una sola cosa en `traslados_reclamar`: si la última sesión del usuario es `terminada`,
-- se levanta TRASLADOS_SESION_TERMINADA únicamente cuando le quedan renglones sin tocar
-- asignados en partes VIVAS del grupo (estado Creado / En_recoleccion y no inactivas;
-- mismo criterio que `ESTADOS_VIVOS` / `vivasDe` en src/services/priorizacion.service.js).
-- Las partes cerradas o inactivas se ignoran (las inactivas En_recoleccion sin parte_num
-- existen en producción y conservan renglones asignados).
-- Sin renglones pendientes, el usuario abre una sesión activa nueva (cupo inicial).
--   · `liberada`: sin cambios (siempre puede volver).
--   · `traslados_repartir` (053) delega en esta función: hereda la nueva regla.
--   · Firma, SECURITY DEFINER, search_path, lock por grupo como primera sentencia y
--     permisos: idénticos a la 047. El resto del cuerpo no cambia.
--
-- COMPATIBILIDAD
-- Antes de aplicarla, el backend recibe el error de siempre (409 SESION_TERMINADA).
--
-- IDEMPOTENTE: CREATE OR REPLACE con la misma firma. Requiere la 047 (y la 053 si se usa repartir).
-- ROLLBACK: volver a correr el CREATE OR REPLACE de traslados_reclamar de sql/047_priorizacion_cola.sql.
-- ---------------------------------------------------------------------------

SET LOCAL lock_timeout = '3s';

DO $$
BEGIN
  IF to_regprocedure('traslados_reclamar(uuid, text, integer, integer, boolean)') IS NULL
     OR to_regprocedure('traslados_item_sin_tocar(numeric, text, boolean)') IS NULL THEN
    RAISE EXCEPTION '054 necesita la 047 aplicada antes.';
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
  v_sin_tocar  integer;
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

  -- Sesión activa del usuario: se reutiliza o se abre una nueva.
  SELECT * INTO v_sesion
    FROM traslados_grupo_sesiones
   WHERE grupo_id = p_grupo AND lower(usuario) = lower(btrim(p_usuario)) AND estado = 'activa'
   FOR UPDATE;

  IF NOT FOUND THEN
    -- Quien declaró "Terminé mi lista" solo vuelve a entrar si NO le quedan renglones sin tocar
    -- asignados en partes vivas del grupo (054): esos renglones son los que se clasifican al
    -- cerrar la parte como "no encontrado", y una sesión activa nueva los haría pasar por
    -- trabajo en curso. Las partes cerradas o inactivas no cuentan. Quien fue liberado
    -- (jornada / cierre forzado) siempre puede volver.
    SELECT s.estado INTO v_ultimo
      FROM traslados_grupo_sesiones s
     WHERE s.grupo_id = p_grupo AND lower(s.usuario) = lower(btrim(p_usuario))
     ORDER BY s.abierta_at DESC, s.cerrada_at DESC NULLS FIRST
     LIMIT 1;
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

  -- Productos que ya tiene asignados en partes vivas (tocados o no: el cupo es de asignación).
  SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item) INTO v_en_uso
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND lower(i.asignado_a) = lower(v_sesion.usuario);

  v_faltan := GREATEST(v_sesion.cupo - v_en_uso, 0);

  IF v_faltan > 0 THEN
    -- Toma las filas candidatas en orden de prioridad (FOR UPDATE plano, ver SERIALIZACIÓN arriba).
    PERFORM i.id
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
     ORDER BY COALESCE(i.bucket, 99), COALESCE(i.consumo_destino, 0) DESC, i.codigo_item, i.despacho_id, i.id
       FOR UPDATE OF i;

    WITH cand AS (
      SELECT i.id, i.despacho_id, i.codigo_item,
             COALESCE(i.bucket, 99)            AS b,
             COALESCE(i.consumo_destino, 0)    AS c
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
      SELECT despacho_id, codigo_item, MIN(b) AS b, MAX(c) AS c
        FROM cand
       GROUP BY despacho_id, codigo_item
    ),
    elegidas AS (
      SELECT despacho_id, codigo_item
        FROM unidades
       ORDER BY b, c DESC, codigo_item, despacho_id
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
     AND NOT EXISTS (SELECT 1 FROM traslados_items h  -- unidad libre entera: nunca se parte un producto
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

REVOKE ALL ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean)
  TO service_role;

NOTIFY pgrst, 'reload schema';
