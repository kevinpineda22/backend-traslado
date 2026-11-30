-- ---------------------------------------------------------------------------
-- 047 — Priorización de Llano: cola por usuario (reclamar / liberar / terminar)
--       y publicación / continuación atómicas por grupo
-- ---------------------------------------------------------------------------
--
-- QUÉ RESUELVE
-- Con la priorización segmentada varios despachadores trabajan A LA VEZ sobre las partes
-- de un mismo grupo (046). Cada uno recibe una tanda de renglones en orden de prioridad
-- (bucket ASC, consumo DESC), sin pisarse con los demás, puede pedir 40 más, y al terminar
-- su jornada devuelve lo que no tocó para que otro lo tome. Si hay renglones mejores libres
-- que los que otro usuario tiene sin tocar, se hace un intercambio (swap) para que lo más
-- urgente se haga primero.
--
-- Todo eso son operaciones de VARIAS filas y VARIOS usuarios que tienen que ser atómicas.
-- PostgREST no puede (un UPDATE no admite ORDER BY ni LIMIT), así que van como funciones PG
-- que el backend llama con supabase.rpc().
--
-- QUÉ AGREGA
--   traslados_items.asignado_a / asignado_at
--                               a quién está asignado el renglón (NULL = en la cola).
--                               Es distinto de `recolectado_por`: asignado ≠ contado.
--   traslados_grupo_sesiones    una sesión por usuario y grupo: 'activa' mientras trabaja,
--                               'terminada' ("Terminé mi lista": lo que no tocó es porque
--                               no lo encontró) o 'liberada' ("Finalizó jornada laboral" o
--                               cierre forzado por el admin: lo que no tocó vuelve a la cola).
--   traslados_item_sin_tocar    el criterio de "renglón sin tocar" (ver más abajo).
--   traslados_reclamar          asigna al usuario los próximos renglones de la cola.
--   traslados_liberar           devuelve a la cola lo SIN TOCAR (con swap); nunca clasifica.
--   traslados_terminar          cierra la sesión dejando los renglones asignados.
--   traslados_publicar_parcial  publica ítems del borrador como una parte nueva del grupo.
--   traslados_mover_a_continuacion
--                               pasa lo libre y sin tocar de una parte a una parte nueva.
--
-- SERIALIZACIÓN
-- Las cinco funciones de escritura toman, como PRIMERA sentencia, el MISMO lock de
-- transacción por grupo: pg_advisory_xact_lock(hashtext('traslados_grupo:' || grupo)),
-- y enseguida rechazan un grupo NULL (TRASLADOS_GRUPO_REQUERIDO).
-- Así reclamar/liberar/swap/publicar/continuar de un grupo nunca se entrelazan, y los
-- intercambios de varios usuarios no pueden tomarse las filas en órdenes cruzados
-- (deadlock). Después se toman las filas con FOR UPDATE plano y en orden de prioridad.
-- NO se usa SKIP LOCKED: con ORDER BY + LIMIT entregaría filas que no son las primeras
-- cuando las primeras están bloqueadas. La contención es por grupo (pocos usuarios).
--
-- RENGLÓN "SIN TOCAR"
-- Es el criterio de `esMovibleAParte2` (src/models/Despacho.model.js, ~línea 723) para un
-- despacho En_recoleccion: sin cantidad (NULL o 0), sin motivo (NULL o '', como `!item.motivo`)
-- y sin `agotado`. Si cambia uno HAY QUE CAMBIAR EL OTRO: test/priorizacion.cola-sql.test.js
-- ata el texto de esta función con el de la JS. `recolectado_por` NO cuenta como "tocado":
-- la sincronización lo estampa también en renglones que nadie contó.
--
-- COMPATIBILIDAD (todo es ADITIVO)
--   · Columnas NULLables sin default: el backend desplegado hoy no las conoce y sigue
--     funcionando igual (nunca las selecciona ni las escribe).
--   · Tabla y funciones nuevas: nada existente las referencia.
--   · Con la bandera `priorizacion.activa` en false, el backend nuevo tampoco las usa.
--   · `publicarParcial` del backend nuevo prueba primero la función; si esta migración
--     aún no está, cae al camino anterior sin error.
--
-- SEGURIDAD DE LAS FUNCIONES
-- SECURITY DEFINER + search_path fijo (Supabase expone en PostgREST toda función del
-- esquema public). Se les quita el permiso a PUBLIC, anon y authenticated: solo las
-- ejecuta el backend con la service_role.
--
-- ORDEN DE DESPLIEGUE
-- Correr DESPUÉS de la 046 y ANTES de encender la bandera `priorizacion.activa` en un
-- entorno con el backend de esta etapa.
--
-- IDEMPOTENTE: se puede correr más de una vez (IF NOT EXISTS / CREATE OR REPLACE).
--
-- Correr en el SQL Editor de Supabase. Las pruebas manuales están en
-- sql/tests/047_cola_checks.sql (BEGIN … ROLLBACK).
-- ---------------------------------------------------------------------------

-- ─── Renglones: a quién están asignados ─────────────────────────────────────

ALTER TABLE traslados_items
  ADD COLUMN IF NOT EXISTS asignado_a  text,
  ADD COLUMN IF NOT EXISTS asignado_at timestamptz;

COMMENT ON COLUMN traslados_items.asignado_a IS
  'Usuario al que la cola asignó el renglón (047). NULL = en la cola / sin asignar. No es lo mismo que recolectado_por.';
COMMENT ON COLUMN traslados_items.asignado_at IS
  'Cuándo se asignó el renglón a asignado_a (047).';

CREATE INDEX IF NOT EXISTS idx_items_despacho_asignado
  ON traslados_items (despacho_id, asignado_a);

-- ─── Sesiones de trabajo por grupo ──────────────────────────────────────────

CREATE TABLE IF NOT EXISTS traslados_grupo_sesiones (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grupo_id      uuid NOT NULL REFERENCES traslados_grupos(id) ON DELETE CASCADE,
  usuario       text NOT NULL,
  estado        text NOT NULL DEFAULT 'activa'
                CHECK (estado IN ('activa', 'terminada', 'liberada')),
  -- Tope de renglones (productos) que puede tener asignados: inicial + los "+40" pedidos.
  cupo          integer NOT NULL DEFAULT 120 CHECK (cupo >= 0),
  abierta_at    timestamptz NOT NULL DEFAULT now(),
  cerrada_at    timestamptz,
  motivo_cierre text,
  cerrada_por   text
);

COMMENT ON TABLE traslados_grupo_sesiones IS
  'Sesión de trabajo de un usuario sobre un grupo de publicación de Llano (cola por usuario). Solo con priorizacion.activa. Solo Supabase.';

-- Una sesión ACTIVA por usuario y grupo (sin distinguir mayúsculas).
CREATE UNIQUE INDEX IF NOT EXISTS idx_grupo_sesiones_activa_unica
  ON traslados_grupo_sesiones (grupo_id, lower(usuario))
  WHERE estado = 'activa';

CREATE INDEX IF NOT EXISTS idx_grupo_sesiones_grupo_estado
  ON traslados_grupo_sesiones (grupo_id, estado);

-- Sin políticas: solo el backend (service_role, que ignora RLS) y las funciones SECURITY
-- DEFINER (dueño de la tabla) la leen y escriben. anon/authenticated no ven nada.
ALTER TABLE traslados_grupo_sesiones ENABLE ROW LEVEL SECURITY;

-- ─── Criterio de "renglón sin tocar" ────────────────────────────────────────
-- Espejo de `esMovibleAParte2` (src/models/Despacho.model.js) para En_recoleccion.
-- El motivo '' cuenta como "sin motivo" igual que en la JS (`!item.motivo`); un motivo con
-- solo espacios cuenta como motivo, también igual que la JS. La columna tiene un CHECK que
-- impide '' en la práctica. Función pura (sin tablas): sin search_path para poder inlinarse.

CREATE OR REPLACE FUNCTION traslados_item_sin_tocar(
  p_cantidad numeric,
  p_motivo   text,
  p_agotado  boolean
) RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT (p_cantidad IS NULL OR p_cantidad = 0)
     AND NULLIF(p_motivo, '') IS NULL
     AND p_agotado IS NOT TRUE
$$;

-- ─── RECLAMAR ───────────────────────────────────────────────────────────────
-- Asigna al usuario los próximos renglones sin asignar y sin tocar de las partes vivas
-- (Creado / En_recoleccion) del grupo, en orden de prioridad, hasta completar su cupo.
--   p_cupo_inicial  cupo de una sesión nueva (config priorizacion.cupoInicial, 120)
--   p_cupo_extra    lo que suma "+40" (config priorizacion.cupoExtra, 40)
--   p_extra         true = el usuario pidió más: suma p_cupo_extra a su cupo antes de reclamar
-- La unidad de reclamo es (despacho, código de producto): las presentaciones del mismo
-- producto viajan juntas. El cupo cuenta productos, no filas.
-- Devuelve jsonb { sesion, cupo, en_uso, nuevas_unidades, nuevos_renglones,
--                  partes_tocadas, cola_restante }.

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
    -- Quien declaró "Terminé mi lista" no vuelve a entrar: sus renglones sin tocar se quedan
    -- asignados a él (son los que se clasifican al cerrar) y una sesión activa nueva los haría
    -- pasar por trabajo en curso. Quien fue liberado (jornada / cierre forzado) sí puede volver.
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

-- ─── LIBERAR ────────────────────────────────────────────────────────────────
-- Cierra la sesión activa del usuario y devuelve lo que NO tocó:
--   · Lo tocado (con cantidad, motivo o agotado) se queda asignado a él: es trabajo hecho.
--   · Un producto con presentaciones (unidad) se suelta ENTERO o se queda entero: si una
--     presentación ya fue tocada, las demás de esa unidad también se quedan con él.
--   · Lo sin tocar vuelve a la cola, con SWAP: por cada producto liberado (de mejor a peor
--     prioridad) se busca, entre lo que otros usuarios ACTIVOS tienen sin tocar, lo de
--     PEOR prioridad y estrictamente peor que el liberado. Si existe, el liberado pasa a
--     ese usuario y lo peor vuelve a la cola. Solo se reemplazan renglones SIN TOCAR de
--     menor prioridad; nunca se le quita nada tocado ni nada de igual o mejor prioridad.
-- NUNCA clasifica: no escribe motivo, agotado ni cantidades (Agotado/Fantasma es de la
-- clasificación al cerrar la parte, solo para quien hizo "Terminé mi lista").
--   p_motivo       'jornada' (Finalizó jornada laboral) o 'forzado' (cierre del admin)
--   p_forzado_por  admin que forzó el cierre (NULL = se liberó el propio usuario)
-- Sin sesión activa devuelve { sesion: null, ... } (idempotente).

CREATE OR REPLACE FUNCTION traslados_liberar(
  p_grupo        uuid,
  p_usuario      text,
  p_motivo       text DEFAULT NULL,
  p_forzado_por  text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sesion        traslados_grupo_sesiones%ROWTYPE;
  v_u             record;
  v_v             record;
  v_filas         integer;
  v_a_cola        integer := 0;
  v_intercambios  integer := 0;
  v_conservados   integer;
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

  -- Toma, en orden de prioridad, las filas asignadas del grupo (las del usuario y las de
  -- otros: candidatas a swap). FOR UPDATE plano.
  PERFORM i.id
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND i.asignado_a IS NOT NULL
   ORDER BY COALESCE(i.bucket, 99), COALESCE(i.consumo_destino, 0) DESC, i.codigo_item, i.despacho_id, i.id
     FOR UPDATE OF i;

  -- Unidades del usuario que se pueden soltar, de mejor a peor prioridad. Una unidad
  -- (despacho, producto) se suelta ENTERA o no se suelta: si alguna de sus presentaciones
  -- ya fue tocada, toda la unidad se queda con él (no se parte un producto entre dos
  -- personas). Un renglón sin dueño dentro de la unidad también la hace no soltable.
  FOR v_u IN
    SELECT i.despacho_id, i.codigo_item,
           MIN(COALESCE(i.bucket, 99))         AS b,
           MAX(COALESCE(i.consumo_destino, 0)) AS c
      FROM traslados_items i
      JOIN traslados_despachos d ON d.id = i.despacho_id
     WHERE d.grupo_id = p_grupo
       AND d.estado IN ('Creado', 'En_recoleccion')
       AND d.inactivo IS NOT TRUE
     GROUP BY i.despacho_id, i.codigo_item
    HAVING COALESCE(bool_and(
             COALESCE(lower(i.asignado_a) = lower(v_sesion.usuario), false)
             AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)), false)
       AND bool_or(lower(i.asignado_a) = lower(v_sesion.usuario))
     ORDER BY b, c DESC, i.codigo_item, i.despacho_id
  LOOP
    -- Peor unidad que otro usuario ACTIVO tiene COMPLETAMENTE sin tocar y que es
    -- estrictamente peor que la liberada.
    SELECT u.despacho_id, u.codigo_item, s.usuario AS dueno
      INTO v_v
      FROM (
        SELECT i.despacho_id, i.codigo_item,
               MIN(lower(i.asignado_a))             AS dueno_l,
               COUNT(DISTINCT lower(i.asignado_a))  AS n_duenos,
               bool_and(i.asignado_a IS NOT NULL
                        AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)) AS limpia,
               MIN(COALESCE(i.bucket, 99))          AS b,
               MAX(COALESCE(i.consumo_destino, 0))  AS c
          FROM traslados_items i
          JOIN traslados_despachos d ON d.id = i.despacho_id
         WHERE d.grupo_id = p_grupo
           AND d.estado IN ('Creado', 'En_recoleccion')
           AND d.inactivo IS NOT TRUE
         GROUP BY i.despacho_id, i.codigo_item
      ) u
      -- Solo dueños con sesión ACTIVA; se usa SU grafía (la de la sesión), no la de la fila.
      JOIN traslados_grupo_sesiones s
        ON s.grupo_id = p_grupo AND s.estado = 'activa' AND lower(s.usuario) = u.dueno_l
     WHERE u.limpia
       AND u.n_duenos = 1
       AND u.dueno_l <> lower(v_sesion.usuario)
       AND (u.b > v_u.b OR (u.b = v_u.b AND u.c < v_u.c))
     ORDER BY u.b DESC, u.c ASC, u.codigo_item DESC, u.despacho_id DESC
     LIMIT 1;

    IF FOUND THEN
      -- El renglón liberado (mejor) pasa al otro usuario; lo suyo, peor, vuelve a la cola.
      UPDATE traslados_items
         SET asignado_a = v_v.dueno, asignado_at = now()
       WHERE despacho_id = v_u.despacho_id
         AND codigo_item = v_u.codigo_item
         AND lower(asignado_a) = lower(v_sesion.usuario)
         AND traslados_item_sin_tocar(cantidad_despachador, motivo, agotado);

      UPDATE traslados_items
         SET asignado_a = NULL, asignado_at = NULL
       WHERE despacho_id = v_v.despacho_id
         AND codigo_item = v_v.codigo_item
         AND lower(asignado_a) = lower(v_v.dueno);
      GET DIAGNOSTICS v_filas = ROW_COUNT;
      v_a_cola := v_a_cola + v_filas;
      v_intercambios := v_intercambios + 1;
    ELSE
      UPDATE traslados_items
         SET asignado_a = NULL, asignado_at = NULL
       WHERE despacho_id = v_u.despacho_id
         AND codigo_item = v_u.codigo_item
         AND lower(asignado_a) = lower(v_sesion.usuario)
         AND traslados_item_sin_tocar(cantidad_despachador, motivo, agotado);
      GET DIAGNOSTICS v_filas = ROW_COUNT;
      v_a_cola := v_a_cola + v_filas;
    END IF;
  END LOOP;

  -- Lo tocado se queda asignado al usuario.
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
    'intercambios', v_intercambios,
    'conservados', v_conservados
  );
END;
$$;

-- ─── TERMINAR ───────────────────────────────────────────────────────────────
-- "Terminé mi lista": el usuario declara que lo que le quedó sin tocar NO lo encontró.
-- Los renglones se QUEDAN asignados a él (no vuelven a la cola): al cerrar la parte, la
-- clasificación solo mira renglones sin tocar de usuarios con sesión 'terminada'.
-- Sin sesión activa devuelve { sesion: null } (idempotente).

CREATE OR REPLACE FUNCTION traslados_terminar(
  p_grupo    uuid,
  p_usuario  text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_sesion       traslados_grupo_sesiones%ROWTYPE;
  v_sin_tocar    integer;
  v_asignados    integer;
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
    RETURN jsonb_build_object('sesion', NULL, 'sin_tocar', 0, 'asignados', 0);
  END IF;

  UPDATE traslados_grupo_sesiones
     SET estado = 'terminada', cerrada_at = now(), motivo_cierre = 'terminada', cerrada_por = v_sesion.usuario
   WHERE id = v_sesion.id
  RETURNING * INTO v_sesion;

  SELECT COUNT(*),
         COUNT(*) FILTER (WHERE traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado))
    INTO v_asignados, v_sin_tocar
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo
     AND d.estado IN ('Creado', 'En_recoleccion')
     AND d.inactivo IS NOT TRUE
     AND lower(i.asignado_a) = lower(v_sesion.usuario);

  RETURN jsonb_build_object(
    'sesion', jsonb_build_object(
      'id', v_sesion.id, 'usuario', v_sesion.usuario, 'estado', v_sesion.estado, 'cupo', v_sesion.cupo
    ),
    'sin_tocar', v_sin_tocar,
    'asignados', v_asignados
  );
END;
$$;

-- ─── PUBLICAR PARCIAL ───────────────────────────────────────────────────────
-- Saca ítems del borrador y los publica como una parte nueva (Creado, sin dueño) del grupo,
-- todo en UNA transacción y bajo el lock del grupo. Cierra la ventana que dejaba el camino
-- JS entre "verificar que el borrador sigue en Borrador" y mover las filas: el borrador se
-- toma FOR UPDATE, así que finalizar/reabrir/descartar esperan a que termine esta función.
-- La parte nace con publicado_at = now() (el momento de ESTA publicación).
-- Errores (RAISE EXCEPTION, el backend los traduce a HTTP):
--   TRASLADOS_BORRADOR_NO_EXISTE, TRASLADOS_BORRADOR_CAMBIO, TRASLADOS_GRUPO_NO_ABIERTO,
--   TRASLADOS_NINGUNO_PRESENTE, TRASLADOS_NADA_MOVIDO.
-- Devuelve jsonb { despacho (fila completa), movidos [{id,codigo_item,bucket,clase}], restantes }.

CREATE OR REPLACE FUNCTION traslados_publicar_parcial(
  p_borrador   uuid,
  p_item_ids   uuid[],
  p_grupo      uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_cab        traslados_despachos%ROWTYPE;
  v_grupo      traslados_grupos%ROWTYPE;
  v_parte      traslados_despachos%ROWTYPE;
  v_presentes  integer;
  v_movidos    jsonb;
  v_n_movidos  integer;
  v_restantes  integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  SELECT * INTO v_cab FROM traslados_despachos WHERE id = p_borrador FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TRASLADOS_BORRADOR_NO_EXISTE';
  END IF;
  IF v_cab.estado <> 'Borrador' OR v_cab.inactivo IS TRUE THEN
    RAISE EXCEPTION 'TRASLADOS_BORRADOR_CAMBIO';
  END IF;

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo;
  IF NOT FOUND OR v_grupo.estado <> 'abierto' THEN
    RAISE EXCEPTION 'TRASLADOS_GRUPO_NO_ABIERTO';
  END IF;

  SELECT COUNT(*) INTO v_presentes
    FROM traslados_items
   WHERE despacho_id = p_borrador AND id = ANY (p_item_ids);
  IF v_presentes = 0 THEN
    RAISE EXCEPTION 'TRASLADOS_NINGUNO_PRESENTE';
  END IF;

  INSERT INTO traslados_despachos (
    flujo, origen, destino, criterios, admin_id, despachador_id,
    estado, disponible_at, publicado_at, grupo_id
  ) VALUES (
    COALESCE(v_cab.flujo, 'llano'), v_cab.origen, v_cab.destino, v_cab.criterios, v_cab.admin_id, NULL,
    'Creado', now(), now(), p_grupo
  )
  RETURNING * INTO v_parte;

  WITH movidos AS (
    UPDATE traslados_items
       SET despacho_id = v_parte.id
     WHERE despacho_id = p_borrador AND id = ANY (p_item_ids)
    RETURNING id, codigo_item, bucket, clase
  )
  SELECT COALESCE(jsonb_agg(to_jsonb(m)), '[]'::jsonb), COUNT(*)
    INTO v_movidos, v_n_movidos
    FROM movidos m;

  IF v_n_movidos = 0 THEN
    -- La excepción deshace también la parte recién creada.
    RAISE EXCEPTION 'TRASLADOS_NADA_MOVIDO';
  END IF;

  SELECT COUNT(*) INTO v_restantes FROM traslados_items WHERE despacho_id = p_borrador;

  UPDATE traslados_despachos SET updated_at = now() WHERE id = p_borrador;

  RETURN jsonb_build_object(
    'despacho', to_jsonb(v_parte),
    'movidos', v_movidos,
    'restantes', v_restantes
  );
END;
$$;

-- ─── MOVER A CONTINUACIÓN ───────────────────────────────────────────────────
-- Pasa a una parte NUEVA (Creado, mismo grupo, parte_de = la parte origen, parte_num = el
-- mayor del grupo + 1) lo que está LIBRE (asignado_a IS NULL) y SIN TOCAR de una parte en
-- Creado / En_recoleccion. Lo asignado a alguien se queda donde está, y un producto con
-- presentaciones se muda ENTERO o no se muda (si una presentación está asignada o tocada,
-- las demás también se quedan). Las filas se mudan limpias (sin cantidad,
-- suelta, motivo, agotado ni recolectado_por), igual que `dividirEnPartes`.
-- Bajo el mismo lock del grupo: no se entrelaza con reclamar/liberar/swap ni con publicar.
-- Si no hay nada que mudar NO crea la parte y devuelve { despacho: null, movidos: 0 }.
-- Si en la parte origen nadie atendió nada (ni renglones tocados ni asignados) tampoco
-- muda: devolvería la parte entera a otra parte vacía. Devuelve
-- { despacho: null, movidos: 0, origen_sin_atender: true } (misma guarda que
-- `dividirEnPartes`: "no hay una primera parte que dejar atrás").
-- Errores: TRASLADOS_GRUPO_NO_ABIERTO, TRASLADOS_PARTE_NO_EXISTE, TRASLADOS_PARTE_OTRO_GRUPO,
-- TRASLADOS_PARTE_NO_CONTINUABLE.

CREATE OR REPLACE FUNCTION traslados_mover_a_continuacion(
  p_grupo  uuid,
  p_parte  uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_grupo     traslados_grupos%ROWTYPE;
  v_cab       traslados_despachos%ROWTYPE;
  v_nueva     traslados_despachos%ROWTYPE;
  v_libres    integer;
  v_atendidos integer;
  v_movidos   integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo;
  IF NOT FOUND OR v_grupo.estado <> 'abierto' THEN
    RAISE EXCEPTION 'TRASLADOS_GRUPO_NO_ABIERTO';
  END IF;

  SELECT * INTO v_cab FROM traslados_despachos WHERE id = p_parte FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE';
  END IF;
  IF v_cab.grupo_id IS DISTINCT FROM p_grupo THEN
    RAISE EXCEPTION 'TRASLADOS_PARTE_OTRO_GRUPO';
  END IF;
  IF v_cab.estado NOT IN ('Creado', 'En_recoleccion') OR v_cab.inactivo IS TRUE THEN
    RAISE EXCEPTION 'TRASLADOS_PARTE_NO_CONTINUABLE';
  END IF;

  -- Toma todas las filas de la parte en orden de prioridad (FOR UPDATE plano).
  PERFORM i.id
    FROM traslados_items i
   WHERE i.despacho_id = p_parte
   ORDER BY COALESCE(i.bucket, 99), COALESCE(i.consumo_destino, 0) DESC, i.codigo_item, i.id
     FOR UPDATE OF i;

  -- Mudables: libres, sin tocar, y de una unidad (producto) sin nada asignado ni tocado.
  SELECT COUNT(*) INTO v_libres
    FROM traslados_items i
   WHERE i.despacho_id = p_parte
     AND i.asignado_a IS NULL
     AND NOT EXISTS (SELECT 1 FROM traslados_items h
                      WHERE h.despacho_id = i.despacho_id AND h.codigo_item = i.codigo_item
                        AND NOT (h.asignado_a IS NULL
                                 AND traslados_item_sin_tocar(h.cantidad_despachador, h.motivo, h.agotado)));

  IF v_libres = 0 THEN
    RETURN jsonb_build_object('despacho', NULL, 'movidos', 0);
  END IF;

  -- Atendido = tocado o asignado. Sin nada atendido no hay una "primera parte" que dejar.
  SELECT COUNT(*) INTO v_atendidos
    FROM traslados_items i
   WHERE i.despacho_id = p_parte
     AND NOT (i.asignado_a IS NULL
              AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado));

  IF v_atendidos = 0 THEN
    RETURN jsonb_build_object('despacho', NULL, 'movidos', 0, 'origen_sin_atender', true);
  END IF;

  INSERT INTO traslados_despachos (
    flujo, origen, destino, criterios, admin_id, despachador_id,
    estado, disponible_at, publicado_at, parte_de, parte_num, grupo_id
  ) VALUES (
    COALESCE(v_cab.flujo, 'llano'), v_cab.origen, v_cab.destino, v_cab.criterios, v_cab.admin_id, NULL,
    'Creado', now(), now(), p_parte,
    (SELECT COALESCE(MAX(COALESCE(x.parte_num, 1)), 1) + 1 FROM traslados_despachos x WHERE x.grupo_id = p_grupo),
    p_grupo
  )
  RETURNING * INTO v_nueva;

  UPDATE traslados_items i
     SET despacho_id = v_nueva.id,
         recolectado_por = NULL,
         cantidad_despachador = NULL,
         cantidad_suelta = NULL,
         motivo = NULL,
         agotado = false,
         asignado_a = NULL,
         asignado_at = NULL
   WHERE i.despacho_id = p_parte
     AND i.asignado_a IS NULL
     AND NOT EXISTS (SELECT 1 FROM traslados_items h
                      WHERE h.despacho_id = i.despacho_id AND h.codigo_item = i.codigo_item
                        AND NOT (h.asignado_a IS NULL
                                 AND traslados_item_sin_tocar(h.cantidad_despachador, h.motivo, h.agotado)));
  GET DIAGNOSTICS v_movidos = ROW_COUNT;

  RETURN jsonb_build_object('despacho', to_jsonb(v_nueva), 'movidos', v_movidos);
END;
$$;

-- ─── Permisos ───────────────────────────────────────────────────────────────
-- Supabase expone en PostgREST toda función de `public`: solo el backend (service_role)
-- puede ejecutarlas. Los REVOKE nombran la firma completa.

REVOKE ALL ON FUNCTION traslados_item_sin_tocar(numeric, text, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_liberar(uuid, text, text, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_terminar(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_publicar_parcial(uuid, uuid[], uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_mover_a_continuacion(uuid, uuid)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION traslados_item_sin_tocar(numeric, text, boolean)          TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reclamar(uuid, text, integer, integer, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION traslados_liberar(uuid, text, text, text)                 TO service_role;
GRANT EXECUTE ON FUNCTION traslados_terminar(uuid, text)                            TO service_role;
GRANT EXECUTE ON FUNCTION traslados_publicar_parcial(uuid, uuid[], uuid)            TO service_role;
GRANT EXECUTE ON FUNCTION traslados_mover_a_continuacion(uuid, uuid)                TO service_role;

-- PostgREST cachea el esquema: sin esto, supabase.rpc() puede responder PGRST202 (función
-- no encontrada) hasta que se recargue solo.
NOTIFY pgrst, 'reload schema';

-- ─── Verificación ───────────────────────────────────────────────────────────

SELECT
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_name = 'traslados_items' AND column_name IN ('asignado_a', 'asignado_at'))  AS columnas_items_esperadas_2,
  (SELECT COUNT(*) FROM information_schema.tables
    WHERE table_name = 'traslados_grupo_sesiones')                                          AS tabla_sesiones_esperada_1,
  (SELECT COUNT(*) FROM pg_indexes
    WHERE indexname IN ('idx_items_despacho_asignado', 'idx_grupo_sesiones_activa_unica',
                        'idx_grupo_sesiones_grupo_estado'))                                 AS indices_esperados_3,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_item_sin_tocar', 'traslados_reclamar', 'traslados_liberar',
                        'traslados_terminar', 'traslados_publicar_parcial',
                        'traslados_mover_a_continuacion'))                                  AS funciones_esperadas_6,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_item_sin_tocar', 'traslados_reclamar', 'traslados_liberar',
                        'traslados_terminar', 'traslados_publicar_parcial',
                        'traslados_mover_a_continuacion')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                 AS ejecutables_por_anon_esperadas_0;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- Seguro mientras la bandera esté apagada. Con la bandera encendida, apagarla
-- primero (PUT /api/config/priorizacion { "activa": false }). El backend nuevo
-- vuelve solo al camino JS de publicarParcial al no encontrar la función.
--
-- DROP FUNCTION IF EXISTS traslados_mover_a_continuacion(uuid, uuid);
-- DROP FUNCTION IF EXISTS traslados_publicar_parcial(uuid, uuid[], uuid);
-- DROP FUNCTION IF EXISTS traslados_terminar(uuid, text);
-- DROP FUNCTION IF EXISTS traslados_liberar(uuid, text, text, text);
-- DROP FUNCTION IF EXISTS traslados_reclamar(uuid, text, integer, integer, boolean);
-- DROP FUNCTION IF EXISTS traslados_item_sin_tocar(numeric, text, boolean);
-- DROP TABLE IF EXISTS traslados_grupo_sesiones;
-- DROP INDEX IF EXISTS idx_items_despacho_asignado;
-- ALTER TABLE traslados_items DROP COLUMN IF EXISTS asignado_at;
-- ALTER TABLE traslados_items DROP COLUMN IF EXISTS asignado_a;
