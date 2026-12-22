-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/069_priorizacion_bloque_piso.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047...061, la 067, la 068 y la 069. Arma sus propios datos (ruta 'TST-O' -> 'TST-*',
-- usuarios ficticios) dentro de una transacción. Nada se confirma: empieza con BEGIN, termina con
-- ROLLBACK y el último bloque lanza SIEMPRE un error controlado "069_bloque_piso_checks RESULTADO: ...".
--
-- Lista de piso fija: PAPEL HIGIENICO, PROTECTORES, TAMPONES, TOALLAS HIGIENICAS, PAÑITOS, SERVILLETAS,
-- TOALLAS DE COCINA, CARBON. Para trozos chicos se usa un p_cupo_inicial bajo.
--
-- QUÉ CUBRE
--   B1  bloque de promedio alto va primero.        B2  promedio bajo y desempate con la suelta.
--   B3  tramo que no cabe: se detiene.             B4  anti-inanición (cupo fijado después de mover).
--   B5  sin excepción si hay pendientes.           B6  bloque mayor que el cupo inicial: trozos.
--   B7  separación por parte.                      B8  normalización y NO subcadena.
--   B9  interruptor apagado == 067/068 LITERAL.    B10 vista previa == reclamar.
--   B11 +40 con bloque.                            B12 repartir sin partir bloques.
--   B13 repartir: bloque que no cabe o empezado.   B14 traslado pequeño.
--   B15 bloque partido por liberar.                B16 solo unidades sin tocar.
--   B17 permisos y definiciones.                   B18 posición estable entre pedidos.
--   B19 donante con solo un bloque de 60.
--
-- B9 compara contra copias pg_temp de traslados_reclamar y traslados_previsualizar_cola TAL COMO
-- quedaron en la 067 (cuerpos copiados al pie de la letra, con otro nombre).
--
-- SEGURIDAD PARA PRODUCCIÓN: no ejecuta DDL sobre tablas existentes; solo objetos pg_temp y filas
-- de prueba dentro de la transacción, que termina en ROLLBACK.
-- ---------------------------------------------------------------------------

BEGIN;

CREATE TEMP TABLE _res (n serial PRIMARY KEY, nombre text NOT NULL, ok boolean NOT NULL);

CREATE FUNCTION pg_temp.chk(p_nombre text, p_cond boolean) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO _res (nombre, ok) VALUES (p_nombre, COALESCE(p_cond, false));
$$;

CREATE FUNCTION pg_temp.mk_grupo(p_k text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', 'TST-' || p_k, 'abierto') RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_parte(p_grupo uuid, p_estado text DEFAULT 'En_recoleccion',
                                 p_inactivo boolean DEFAULT false) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, admin_id, inactivo)
  VALUES ('llano', 'TST-O', (SELECT destino FROM traslados_grupos WHERE id = p_grupo), p_estado,
          p_grupo, now() - interval '1 day', 'admin-prueba-069', p_inactivo)
  RETURNING id INTO v;
  RETURN v;
END $$;

/** categoria = subgrupo (criterio 002), la columna que mira la lista de piso. */
CREATE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_cat text, p_bucket int DEFAULT 5,
                                p_consumo numeric DEFAULT 1, p_asignado text DEFAULT NULL,
                                p_cantidad numeric DEFAULT NULL, p_um text DEFAULT 'UND') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, grupo, categoria, bucket, consumo_destino,
                               cantidad_admin, asignado_a, cantidad_despachador)
  VALUES (p_desp, p_codigo, p_um, 'GRP', p_cat, p_bucket, p_consumo, 1, p_asignado, p_cantidad) RETURNING id INTO v;
  RETURN v;
END $$;

/** n productos 'prefijo01'.. de una categoría, mismo bucket y consumo. */
CREATE FUNCTION pg_temp.mk_cat(p_desp uuid, p_cat text, p_n int, p_prefijo text, p_bucket int,
                               p_asignado text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  FOR k IN 1..p_n LOOP
    PERFORM pg_temp.mk_item(p_desp, p_prefijo || lpad(k::text, 2, '0'), p_cat, p_bucket, 1, p_asignado);
  END LOOP;
END $$;

CREATE FUNCTION pg_temp.mk_ses(p_grupo uuid, p_usuario text, p_cupo int DEFAULT 60) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo, abierta_at)
  VALUES (p_grupo, p_usuario, 'activa', p_cupo, now() - interval '1 hour');
$$;

CREATE FUNCTION pg_temp.lista() RETURNS text[]
LANGUAGE sql AS $$
  SELECT ARRAY['PAPEL HIGIENICO', 'PROTECTORES', 'TAMPONES', 'TOALLAS HIGIENICAS', 'PAÑITOS',
               'SERVILLETAS', 'TOALLAS DE COCINA', 'CARBON']
$$;

/** Claves 'despacho|codigo' ordenadas de un arreglo jsonb de { despacho_id, codigo_item }. */
CREATE FUNCTION pg_temp.claves(p jsonb) RETURNS text
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg((e->>'despacho_id') || '|' || (e->>'codigo_item'), ',' ORDER BY (e->>'despacho_id'), (e->>'codigo_item')), '')
    FROM jsonb_array_elements(COALESCE(p, '[]'::jsonb)) e
$$;

/** Códigos asignados a un usuario (unidades distintas), ordenados: 'A,B,C'. */
CREATE FUNCTION pg_temp.cods_de(p_grupo uuid, p_usuario text) RETURNS text
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(x.codigo_item, ',' ORDER BY x.codigo_item), '')
    FROM (SELECT DISTINCT i.codigo_item
            FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
           WHERE d.grupo_id = p_grupo AND lower(i.asignado_a) = lower(p_usuario)) x
$$;

/** Unidades (productos) de un usuario en el grupo. */
CREATE FUNCTION pg_temp.n_de(p_grupo uuid, p_usuario text) RETURNS integer
LANGUAGE sql AS $$
  SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item)::integer
    FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo AND lower(i.asignado_a) = lower(p_usuario)
$$;

/** Códigos de las unidades libres en el orden de tramos, con la lista fija: 'A,B,C'. */
CREATE FUNCTION pg_temp.orden_t(p_grupo uuid, p_tam int DEFAULT 120) RETURNS text
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(t.codigo_item, ',' ORDER BY t.orden), '')
    FROM traslados_cola_tramos(p_grupo, 'ana', pg_temp.lista(), p_tam) t
$$;

/** Tramos con la lista fija: 'A,B|C|D' (un tramo por segmento, en orden). */
CREATE FUNCTION pg_temp.tr_txt(p_grupo uuid, p_tam int DEFAULT 120) RETURNS text
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(x.cods, '|' ORDER BY x.tramo), '')
    FROM (SELECT t.tramo, string_agg(t.codigo_item, ',' ORDER BY t.orden) AS cods
            FROM traslados_cola_tramos(p_grupo, 'ana', pg_temp.lista(), p_tam) t
           GROUP BY t.tramo) x
$$;

/** Ejecuta una sentencia y devuelve 'mensaje|detalle' del error (o 'sin error'). */
CREATE FUNCTION pg_temp.err(p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE d text;
BEGIN
  EXECUTE p_sql;
  RETURN 'sin error';
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS d = PG_EXCEPTION_DETAIL;
  RETURN SQLERRM || '|' || COALESCE(d, '');
END $$;

/** Ejecuta una consulta que devuelve jsonb y DESHACE sus efectos (subtransacción): sirve para correr dos
    versiones de la misma función sobre el mismo estado de partida. */
CREATE FUNCTION pg_temp.probar(p_sql text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE r jsonb;
BEGIN
  BEGIN
    EXECUTE p_sql INTO r;
    RAISE EXCEPTION USING ERRCODE = 'P0099', MESSAGE = r::text;
  EXCEPTION WHEN SQLSTATE 'P0099' THEN
    RETURN SQLERRM::jsonb;
  END;
END $$;

-- ─── Copias pg_temp de la 067 (traslados_reclamar y traslados_previsualizar_cola) ───────────

CREATE FUNCTION pg_temp.reclamar_067(
  p_grupo            uuid,
  p_usuario          text,
  p_cupo_inicial     integer DEFAULT 120,
  p_cupo_extra       integer DEFAULT 40,
  p_extra            boolean DEFAULT false,
  p_umbral_pequeno   integer DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql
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

CREATE FUNCTION pg_temp.prev_067(
  p_grupo            uuid,
  p_usuario          text,
  p_cupo_inicial     integer DEFAULT 120,
  p_umbral_pequeno   integer DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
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

-- ─── B1: bloque de promedio alto va primero y se asigna entero ──────────────

DO $$
DECLARE g uuid; p uuid; pv jsonb; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('B1'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'K1', 'PAPEL HIGIENICO', 1);
  PERFORM pg_temp.mk_item(p, 'K2', 'PAPEL HIGIENICO', 1);
  PERFORM pg_temp.mk_cat(p, 'ARROZ', 5, 'S', 5);
  PERFORM pg_temp.chk('B1 tramos: [K1,K2] primero y las sueltas después', pg_temp.tr_txt(g) = 'K1,K2|S01|S02|S03|S04|S05');
  pv := traslados_previsualizar_cola(g, 'ana', 3, 0, pg_temp.lista());
  r := traslados_reclamar(g, 'ana', 3, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B1 con cupo 3 recibe K1,K2,S01', pg_temp.cods_de(g, 'ana') = 'K1,K2,S01'
    AND (r->>'nuevas_unidades')::int = 3 AND (r->>'piso')::boolean);
  PERFORM pg_temp.chk('B10 B1: la vista previa trae las mismas unidades y el mismo estado que reclamar',
    pg_temp.claves(pv->'unidades') = pg_temp.claves(r->'unidades_asignadas')
    AND (pv->>'cupo')::int = (r->>'cupo')::int AND (pv->>'faltan')::int = 3
    AND (pv->>'cola_restante')::int = (r->>'cola_restante')::int AND (r->>'cola_restante')::int = 4);
  PERFORM pg_temp.chk('B10 B1: la vista previa marca piso y tramo en cada unidad',
    pv->'unidades'->0->>'piso' = 'true' AND pv->'unidades'->1->>'tramo' = '1'
    AND pv->'unidades'->2->>'piso' = 'false' AND pv->'unidades'->2->>'tramo' = '2');
END $$;

-- ─── B2: bloque de promedio bajo y desempate (el bloque va ANTES de la suelta empatada) ───

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('B2'); p := pg_temp.mk_parte(g);
  FOR k IN 1..11 LOOP
    PERFORM pg_temp.mk_item(p, 'U' || lpad(k::text, 2, '0'), CASE WHEN k IN (2, 10) THEN 'CARBON' ELSE 'ARROZ' END, 5, 1);
  END LOOP;
  -- Rangos 1..11; el bloque {2,10} tiene posición 6 y r_min 2: queda después de U05 y ANTES de U06.
  PERFORM pg_temp.chk('B2 el bloque {U02,U10} (pos 6) va antes de la suelta U06 y después de U05',
    pg_temp.orden_t(g) = 'U01,U03,U04,U05,U02,U10,U06,U07,U08,U09,U11');
END $$;

-- ─── B3: el tramo que no cabe detiene la asignación; B4 anti-inanición; B5 sin excepción ────

DO $$
DECLARE g uuid; p uuid; ra jsonb; rb jsonb; pv jsonb;
BEGIN
  -- B3
  g := pg_temp.mk_grupo('B3'); p := pg_temp.mk_parte(g);
  FOR k IN 1..9 LOOP
    PERFORM pg_temp.mk_item(p, 'C' || lpad(k::text, 2, '0'), CASE WHEN k BETWEEN 4 AND 7 THEN 'PAPEL HIGIENICO' ELSE 'ARROZ' END, 5, 1);
  END LOOP;
  pv := traslados_previsualizar_cola(g, 'ana', 5, 0, pg_temp.lista());
  ra := traslados_reclamar(g, 'ana', 5, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B3 A recibe C01..C03 y se DETIENE (no salta el bloque para tomar C08)',
    pg_temp.cods_de(g, 'ana') = 'C01,C02,C03' AND (ra->>'nuevas_unidades')::int = 3 AND (ra->>'cupo')::int = 5);
  PERFORM pg_temp.chk('B10 B3: la vista previa corta igual que reclamar',
    pg_temp.claves(pv->'unidades') = pg_temp.claves(ra->'unidades_asignadas')
    AND (pv->>'cola_restante')::int = (ra->>'cola_restante')::int AND (ra->>'cola_restante')::int = 6);
  rb := traslados_reclamar(g, 'beto', 5, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B3 B recibe el bloque entero y C08', pg_temp.cods_de(g, 'beto') = 'C04,C05,C06,C07,C08');

  -- B4: A recolectó sus 3 (sin pendientes) y pide con faltan 2: el bloque (4) entra por la excepción.
  g := pg_temp.mk_grupo('B4'); p := pg_temp.mk_parte(g);
  FOR k IN 1..9 LOOP
    PERFORM pg_temp.mk_item(p, 'C' || lpad(k::text, 2, '0'), CASE WHEN k BETWEEN 4 AND 7 THEN 'PAPEL HIGIENICO' ELSE 'ARROZ' END, 5, 1);
  END LOOP;
  ra := traslados_reclamar(g, 'ana', 5, 40, false, 0, pg_temp.lista());
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND lower(asignado_a) = 'ana';
  pv := traslados_previsualizar_cola(g, 'ana', 5, 0, pg_temp.lista());
  ra := traslados_reclamar(g, 'ana', 5, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B4 A recibe el bloque entero aunque faltaban 2',
    pg_temp.cods_de(g, 'ana') = 'C01,C02,C03,C04,C05,C06,C07' AND (ra->>'nuevas_unidades')::int = 4);
  PERFORM pg_temp.chk('B4 el cupo queda en GREATEST(5, 3 + 4) = 7, fijado después de mover',
    (ra->>'cupo')::int = 7 AND (ra->'sesion'->>'cupo')::int = 7
    AND (SELECT cupo FROM traslados_grupo_sesiones WHERE grupo_id = g AND usuario = 'ana') = 7
    AND (ra->>'en_uso')::int = 7);
  PERFORM pg_temp.chk('B10 B4: la vista previa replica la excepción (mismas unidades, mismo cupo)',
    pg_temp.claves(pv->'unidades') = pg_temp.claves(ra->'unidades_asignadas')
    AND (pv->>'cupo')::int = (ra->>'cupo')::int AND (pv->>'cola_restante')::int = (ra->>'cola_restante')::int);

  -- B5: A deja 1 sin tocar -> hay pendientes -> no hay excepción.
  g := pg_temp.mk_grupo('B5'); p := pg_temp.mk_parte(g);
  FOR k IN 1..9 LOOP
    PERFORM pg_temp.mk_item(p, 'C' || lpad(k::text, 2, '0'), CASE WHEN k BETWEEN 4 AND 7 THEN 'PAPEL HIGIENICO' ELSE 'ARROZ' END, 5, 1);
  END LOOP;
  ra := traslados_reclamar(g, 'ana', 5, 40, false, 0, pg_temp.lista());
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND lower(asignado_a) = 'ana' AND codigo_item IN ('C01', 'C02');
  pv := traslados_previsualizar_cola(g, 'ana', 5, 0, pg_temp.lista());
  ra := traslados_reclamar(g, 'ana', 5, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B5 con pendientes no hay excepción: A no recibe nada y el cupo no cambia',
    (ra->>'nuevas_unidades')::int = 0 AND (ra->>'cupo')::int = 5 AND (ra->>'cola_restante')::int = 6
    AND pg_temp.cods_de(g, 'ana') = 'C01,C02,C03');
  PERFORM pg_temp.chk('B10 B5: la vista previa tampoco asigna ni sube el cupo',
    jsonb_array_length(pv->'unidades') = 0 AND (pv->>'cupo')::int = 5 AND (pv->>'cola_restante')::int = 6);
END $$;

-- ─── B6: bloque mayor que el cupo inicial -> trozos ─────────────────────────

DO $$
DECLARE g uuid; p uuid; pv jsonb; r jsonb; rb jsonb;
BEGIN
  g := pg_temp.mk_grupo('B6'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'TAMPONES', 7, 'P', 5);
  PERFORM pg_temp.chk('B6 7 unidades de piso con trozo 5 forman dos tramos (5 y 2)',
    pg_temp.tr_txt(g, 5) = 'P01,P02,P03,P04,P05|P06,P07');
  pv := traslados_previsualizar_cola(g, 'ana', 5, 0, pg_temp.lista());
  r := traslados_reclamar(g, 'ana', 5, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B6 el primer usuario recibe solo el trozo de 5',
    pg_temp.cods_de(g, 'ana') = 'P01,P02,P03,P04,P05' AND (r->>'nuevas_unidades')::int = 5);
  PERFORM pg_temp.chk('B10 B6: la vista previa == reclamar',
    pg_temp.claves(pv->'unidades') = pg_temp.claves(r->'unidades_asignadas')
    AND (pv->>'cola_restante')::int = (r->>'cola_restante')::int AND (r->>'cola_restante')::int = 2);
  rb := traslados_reclamar(g, 'beto', 5, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B6 el siguiente recibe el trozo de 2', pg_temp.cods_de(g, 'beto') = 'P06,P07');
END $$;

-- ─── B7: un bloque por parte, nunca mezcladas ───────────────────────────────

DO $$
DECLARE g uuid; p1 uuid; p2 uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('B7'); p1 := pg_temp.mk_parte(g); p2 := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p1, 'A1', 'PROTECTORES'); PERFORM pg_temp.mk_item(p1, 'A3', 'PROTECTORES');
  PERFORM pg_temp.mk_item(p2, 'A2', 'PROTECTORES'); PERFORM pg_temp.mk_item(p2, 'A4', 'PROTECTORES');
  PERFORM pg_temp.chk('B7 dos tramos distintos (uno por parte), aunque los códigos se intercalen',
    pg_temp.tr_txt(g) = 'A1,A3|A2,A4');
  r := traslados_reclamar(g, 'ana', 2, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B7 con cupo exacto para P1 no se asigna piso de P2',
    pg_temp.cods_de(g, 'ana') = 'A1,A3'
    AND NOT EXISTS (SELECT 1 FROM traslados_items i WHERE i.despacho_id = p2 AND i.asignado_a IS NOT NULL));
END $$;

-- ─── B8: normalización, igualdad exacta y NO subcadena ──────────────────────

DO $$
DECLARE rec record; g uuid; p uuid;
BEGIN
  FOR rec IN SELECT * FROM (VALUES
      ('PAPEL HIGIENICO', 'PAPEL HIGIENICO'), ('PROTECTORES', 'PROTECTORES'), ('TAMPONES', 'TAMPONES'),
      ('TOALLAS HIGIENICAS', 'TOALLAS HIGIENICAS'), ('PAÑITOS', 'PANITOS'), ('SERVILLETAS', 'SERVILLETAS'),
      ('TOALLAS DE COCINA', 'TOALLAS DE COCINA'), ('CARBON', 'CARBON'),
      ('Papel Higiénico', 'PAPEL HIGIENICO'), ('  toallas   de cocina ', 'TOALLAS DE COCINA'),
      ('carbón ', 'CARBON'), ('Pañitos', 'PANITOS'),
      ('BICARBONATO', 'BICARBONATO'), ('CARBONATO', 'CARBONATO'),
      ('straße', 'STRAßE'), ('a b', 'A B'), (' a  ', ' A '),
      ('', NULL), (NULL, NULL)
    ) AS v(entrada, esperado)
  LOOP
    PERFORM pg_temp.chk('B8 norm(' || COALESCE(rec.entrada, '<null>') || ')',
      traslados_norm_categoria(rec.entrada) IS NOT DISTINCT FROM rec.esperado);
  END LOOP;

  g := pg_temp.mk_grupo('B8'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'B1', 'BICARBONATO');
  PERFORM pg_temp.mk_item(p, 'B2', 'CARBONATO');
  PERFORM pg_temp.mk_item(p, 'B3', 'carbón ');
  PERFORM pg_temp.mk_item(p, 'B4', 'Pañitos');
  PERFORM pg_temp.mk_item(p, 'B5', 'ARROZ');
  PERFORM pg_temp.chk('B8 solo B3 y B4 son piso; BICARBONATO y CARBONATO no',
    (SELECT string_agg(t.codigo_item, ',' ORDER BY t.codigo_item)
       FROM traslados_cola_tramos(g, 'ana', pg_temp.lista(), 120) t WHERE t.piso) = 'B3,B4'
    AND (SELECT COUNT(*) FROM traslados_cola_tramos(g, 'ana', pg_temp.lista(), 120) t WHERE NOT t.piso) = 3);
END $$;

-- ─── B9: interruptor apagado == 067/068 LITERAL ─────────────────────────────

DO $$
DECLARE g uuid; p uuid; a jsonb; b jsonb; c jsonb; d jsonb; pa jsonb; pb jsonb; pc jsonb;
BEGIN
  g := pg_temp.mk_grupo('B9'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'K1', 'PAPEL HIGIENICO', 1);
  PERFORM pg_temp.mk_item(p, 'K2', 'CARBON', 2);
  PERFORM pg_temp.mk_cat(p, 'ARROZ', 6, 'S', 5);
  PERFORM pg_temp.mk_item(p, 'S01', 'ARROZ', 5, 1, NULL, NULL, 'CJ');   -- presentación: misma unidad
  PERFORM pg_temp.mk_ses(g, 'ana', 4);                                  -- sesión previa: id estable

  a := pg_temp.probar(format('SELECT pg_temp.reclamar_067(%L, %L, 4, 40, false, 0)', g, 'ana'));
  b := pg_temp.probar(format('SELECT traslados_reclamar(%L, %L, 4, 40, false, 0, NULL)', g, 'ana'));
  c := pg_temp.probar(format('SELECT traslados_reclamar(%L, %L, 4, 40, false, 0, %L::text[])', g, 'ana', '{}'));
  d := pg_temp.probar(format('SELECT traslados_reclamar(%L, %L, 4, 40, false, 0, %L::text[])', g, 'ana', '{"  ",""}'));
  PERFORM pg_temp.chk('B9 reclamar con lista NULL: el JSON completo es igual al de la 067', a = b);
  PERFORM pg_temp.chk('B9 reclamar con lista vacía: igual a la 067', a = c);
  PERFORM pg_temp.chk('B9 reclamar con nombres no normalizables: igual a la 067', a = d);
  PERFORM pg_temp.chk('B9 sin lista no hay claves nuevas (piso) en la respuesta',
    NOT (b ? 'piso') AND NOT (c ? 'piso') AND (a->>'nuevas_unidades')::int = 4);

  pa := pg_temp.prev_067(g, 'ana', 4, 0);
  pb := traslados_previsualizar_cola(g, 'ana', 4, 0, NULL);
  pc := traslados_previsualizar_cola(g, 'ana', 4, 0);
  PERFORM pg_temp.chk('B9 vista previa con lista NULL o ausente: igual a la 067', pa = pb AND pa = pc);
  PERFORM pg_temp.chk('B9 la vista previa sin lista no agrega piso ni tramo a las unidades',
    NOT (pa->'unidades'->0 ? 'piso') AND NOT (pb->'unidades'->0 ? 'piso') AND NOT (pb->'unidades'->0 ? 'tramo'));

  PERFORM pg_temp.chk('B9 traslados_cola_tramos sin lista: mismas libres y mismo orden que traslados_cola_orden',
    (SELECT array_agg(o.despacho_id::text || '|' || o.codigo_item ORDER BY o.orden) FROM traslados_cola_orden(g, 'ana') o)
    = (SELECT array_agg(t.despacho_id::text || '|' || t.codigo_item ORDER BY t.orden) FROM traslados_cola_tramos(g, 'ana', NULL, 120) t));
  PERFORM pg_temp.chk('B9 sin lista cada tramo es de una unidad (orden = tramo_hasta)',
    NOT EXISTS (SELECT 1 FROM traslados_cola_tramos(g, 'ana', NULL, 120) t WHERE t.orden <> t.tramo_hasta OR t.piso));
END $$;

-- ─── B11: +40 con bloque ────────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; m text; c0 int;
BEGIN
  -- Remanente 0 y cabeza = bloque de 30: cabe en el +40.
  g := pg_temp.mk_grupo('B11A'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'A1', 'ARROZ', 1, 1, 'ana', 1);
  PERFORM pg_temp.mk_item(p, 'A2', 'ARROZ', 1, 1, 'ana', 1);
  PERFORM pg_temp.mk_item(p, 'A3', 'ARROZ', 1, 1, 'ana', 1);
  PERFORM pg_temp.mk_cat(p, 'CARBON', 30, 'K', 5);
  PERFORM pg_temp.mk_ses(g, 'ana', 3);
  r := traslados_reclamar_extra(g, 'ana', 120, 40, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B11 el +40 asigna el bloque de 30 entero y sube el cupo a 43',
    (r->>'nuevas_unidades')::int = 30 AND (r->>'cupo')::int = 43);

  -- Bloque de 60 con remanente 0: no cabe en +40 y entra por la excepción.
  g := pg_temp.mk_grupo('B11B'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'A1', 'ARROZ', 1, 1, 'ana', 1);
  PERFORM pg_temp.mk_item(p, 'A2', 'ARROZ', 1, 1, 'ana', 1);
  PERFORM pg_temp.mk_item(p, 'A3', 'ARROZ', 1, 1, 'ana', 1);
  PERFORM pg_temp.mk_cat(p, 'CARBON', 60, 'K', 5);
  PERFORM pg_temp.mk_ses(g, 'ana', 3);
  r := traslados_reclamar_extra(g, 'ana', 120, 40, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B11 un bloque de 60 con remanente 0 entra por la excepción (no COLA_VACIA con cola)',
    (r->>'nuevas_unidades')::int = 60 AND (r->>'cupo')::int = 63
    AND (SELECT cupo FROM traslados_grupo_sesiones WHERE grupo_id = g AND usuario = 'ana') = 63);

  -- Cola vacía: sigue COLA_VACIA y el cupo vuelve atrás.
  g := pg_temp.mk_grupo('B11C'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'A1', 'ARROZ', 1, 1, 'ana', 1);
  PERFORM pg_temp.mk_ses(g, 'ana', 1);
  m := pg_temp.err(format('SELECT traslados_reclamar_extra(%L, ''ana'', 120, 40, 0, %L::text[])', g, pg_temp.lista()::text));
  PERFORM pg_temp.chk('B11 con la cola vacía sigue el error TRASLADOS_COLA_VACIA', m LIKE 'TRASLADOS_COLA_VACIA%');
  PERFORM pg_temp.chk('B11 y el cupo no queda sumado',
    (SELECT cupo FROM traslados_grupo_sesiones WHERE grupo_id = g AND usuario = 'ana') = 1);
END $$;

-- ─── B12: repartir no parte bloques ─────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  -- El bloque (4) cabe: se roba entero, más sueltas hasta completar v_n = 10.
  g := pg_temp.mk_grupo('B12A'); p := pg_temp.mk_parte(g);
  FOR k IN 1..4 LOOP PERFORM pg_temp.mk_item(p, 'K' || k, 'CARBON', 1, 1, 'ana'); END LOOP;
  PERFORM pg_temp.mk_cat(p, 'ARROZ', 16, 'S', 5, 'ana');
  PERFORM pg_temp.mk_ses(g, 'ana', 40);
  r := traslados_repartir(g, 'carla', 40, 40, 10, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B12 se roba el bloque entero (K1..K4) más 6 sueltas = 10',
    (r->>'robados')::int = 10 AND r->>'donante' = 'ana'
    AND pg_temp.cods_de(g, 'carla') = 'K1,K2,K3,K4,S01,S02,S03,S04,S05,S06');

  -- El bloque (4) está detrás de 8 sueltas y ya no cabe en lo que falta (2): se SALTA y se sigue.
  g := pg_temp.mk_grupo('B12B'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ARROZ', 8, 'S', 1, 'ana');
  FOR k IN 1..4 LOOP PERFORM pg_temp.mk_item(p, 'K' || k, 'CARBON', 5, 1, 'ana'); END LOOP;
  FOR k IN 9..16 LOOP PERFORM pg_temp.mk_item(p, 'S' || lpad(k::text, 2, '0'), 'ARROZ', 9, 1, 'ana'); END LOOP;
  PERFORM pg_temp.mk_ses(g, 'ana', 40);
  r := traslados_repartir(g, 'carla', 40, 40, 10, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B12 si el bloque no cabe en lo que falta no se parte: nada de K y se completa con sueltas',
    (r->>'robados')::int = 10 AND pg_temp.cods_de(g, 'carla') = 'S01,S02,S03,S04,S05,S06,S07,S08,S09,S10');
END $$;

-- ─── B13: repartir, bloque que no cabe o empezado ───────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  -- Bloque intacto de 15 + 11 sueltas: robable = 26, v_n = 13; el bloque no cabe -> se salta.
  g := pg_temp.mk_grupo('B13A'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'CARBON', 15, 'K', 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'ARROZ', 11, 'S', 5, 'ana');
  PERFORM pg_temp.mk_ses(g, 'ana', 40);
  r := traslados_repartir(g, 'carla', 40, 40, 10, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B13 el bloque de 15 no cabe en v_n = 13: se salta y se roban solo sueltas',
    (r->>'robados')::int = 11 AND pg_temp.cods_de(g, 'carla') NOT LIKE '%K%' AND pg_temp.n_de(g, 'carla') = 11);

  -- Bloque empezado (K1 tocada) + 14 sueltas: lo de piso no cuenta para v_sin_tocar (14 -> v_n 7).
  g := pg_temp.mk_grupo('B13B'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'K1', 'CARBON', 1, 1, 'ana', 2);
  FOR k IN 2..4 LOOP PERFORM pg_temp.mk_item(p, 'K' || k, 'CARBON', 1, 1, 'ana'); END LOOP;
  PERFORM pg_temp.mk_cat(p, 'ARROZ', 14, 'S', 5, 'ana');
  PERFORM pg_temp.mk_ses(g, 'ana', 40);
  r := traslados_repartir(g, 'carla', 40, 40, 10, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B13 del bloque empezado no se roba piso y no cuenta en v_sin_tocar (v_n = 7)',
    (r->>'robados')::int = 7 AND pg_temp.cods_de(g, 'carla') = 'S01,S02,S03,S04,S05,S06,S07');

  -- Bloque empezado + 8 sueltas: sin el piso hay 8 < mínimo 10 -> no hay donante.
  g := pg_temp.mk_grupo('B13C'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'K1', 'CARBON', 1, 1, 'ana', 2);
  FOR k IN 2..4 LOOP PERFORM pg_temp.mk_item(p, 'K' || k, 'CARBON', 1, 1, 'ana'); END LOOP;
  PERFORM pg_temp.mk_cat(p, 'ARROZ', 8, 'S', 5, 'ana');
  PERFORM pg_temp.mk_ses(g, 'ana', 40);
  r := traslados_repartir(g, 'carla', 40, 40, 10, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B13 las 3 unidades de piso sin tocar del bloque empezado no suman al mínimo',
    (r->>'robados')::int = 0 AND jsonb_typeof(r->'donante') = 'null');
END $$;

-- ─── B14: traslado pequeño ──────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; m text; rr jsonb;
BEGIN
  g := pg_temp.mk_grupo('B14'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'PAPEL HIGIENICO', 3, 'K', 1);
  PERFORM pg_temp.mk_cat(p, 'ARROZ', 9, 'S', 5);
  r := traslados_reclamar(g, 'ana', 2, 40, false, 60, pg_temp.lista());
  PERFORM pg_temp.chk('B14 pequeño: el primero se lleva todo (12) y el cupo sube',
    (r->>'pequeno')::boolean AND (r->>'nuevas_unidades')::int = 12 AND pg_temp.n_de(g, 'ana') = 12
    AND (r->>'cupo')::int >= 12);
  m := pg_temp.err(format('SELECT traslados_reclamar(%L, ''beto'', 2, 40, false, 60, %L::text[])', g, pg_temp.lista()::text));
  PERFORM pg_temp.chk('B14 el segundo recibe TRASLADOS_PEQUENO_ASIGNADO', m LIKE 'TRASLADOS_PEQUENO_ASIGNADO|ana%');
  rr := traslados_repartir(g, 'ana', 2, 40, 10, 60, pg_temp.lista());
  PERFORM pg_temp.chk('B14 repartir no roba nada de un traslado pequeño', (rr->>'robados')::int = 0);
END $$;

-- ─── B15: bloque partido por liberar ────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('B15'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'J1', 'ARROZ');
  FOR k IN 1..4 LOOP PERFORM pg_temp.mk_item(p, 'K' || k, 'CARBON', 5, 1, 'ana'); END LOOP;
  PERFORM pg_temp.mk_item(p, 'M1', 'ARROZ');
  PERFORM pg_temp.mk_ses(g, 'ana', 40);
  -- Ana toca K1 y libera el resto (lo que hace traslados_liberar: suelta lo que no tocó).
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND codigo_item = 'K1';
  UPDATE traslados_items SET asignado_a = NULL, asignado_at = NULL
   WHERE despacho_id = p AND lower(asignado_a) = 'ana' AND traslados_item_sin_tocar(cantidad_despachador, motivo, agotado);
  PERFORM pg_temp.chk('B15 las 3 libres forman un bloque con posición promedio de sus rangos de universo (K2..K4 entre J1 y M1)',
    pg_temp.orden_t(g) = 'J1,K2,K3,K4,M1' AND pg_temp.tr_txt(g) = 'J1|K2,K3,K4|M1');
  r := traslados_reclamar(g, 'beto', 4, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B15 el siguiente recibe J1 y el bloque de 3 entero; la tocada queda con Ana',
    pg_temp.cods_de(g, 'beto') = 'J1,K2,K3,K4' AND pg_temp.cods_de(g, 'ana') = 'K1');
END $$;

-- ─── B16: solo unidades sin tocar ───────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('B16'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'K1', 'CARBON', 5, 1, NULL, NULL, 'UND');
  PERFORM pg_temp.mk_item(p, 'K1', 'CARBON', 5, 1, 'zoe', NULL, 'CJ');     -- una presentación asignada
  PERFORM pg_temp.mk_item(p, 'K2', 'CARBON', 5, 1);
  PERFORM pg_temp.mk_item(p, 'K3', 'CARBON', 5, 1, NULL, NULL, 'UND');
  PERFORM pg_temp.mk_item(p, 'K3', 'CARBON', 5, 1, NULL, 2, 'CJ');         -- una presentación tocada
  PERFORM pg_temp.mk_item(p, 'L1', 'ARROZ', 5, 1);
  PERFORM pg_temp.chk('B16 K1 (una presentación asignada) y K3 (una tocada) no entran a los tramos',
    pg_temp.orden_t(g) = 'K2,L1');
  r := traslados_reclamar(g, 'ana', 120, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B16 reclamar solo asigna K2 y L1', pg_temp.cods_de(g, 'ana') = 'K2,L1');
END $$;

-- ─── B17: permisos y definiciones ───────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY['traslados_norm_categoria(text)', 'traslados_cola_tramos(uuid,text,text[],integer)',
      'traslados_reclamar(uuid,text,integer,integer,boolean,integer,text[])',
      'traslados_reclamar_extra(uuid,text,integer,integer,integer,text[])',
      'traslados_repartir(uuid,text,integer,integer,integer,integer,text[])',
      'traslados_previsualizar_cola(uuid,text,integer,integer,text[])'] LOOP
    PERFORM pg_temp.chk('B17 anon NO ejecuta ' || f, NOT has_function_privilege('anon', f, 'EXECUTE'));
    PERFORM pg_temp.chk('B17 authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f, 'EXECUTE'));
    PERFORM pg_temp.chk('B17 service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f, 'EXECUTE'));
  END LOOP;
  PERFORM pg_temp.chk('B17 una sola firma de cada función',
    (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('traslados_norm_categoria', 'traslados_cola_tramos', 'traslados_reclamar',
                          'traslados_reclamar_extra', 'traslados_repartir', 'traslados_previsualizar_cola')) = 6);
  PERFORM pg_temp.chk('B17 norm IMMUTABLE; tramos y vista previa STABLE',
    (SELECT provolatile FROM pg_proc WHERE oid = 'traslados_norm_categoria(text)'::regprocedure) = 'i'
    AND (SELECT provolatile FROM pg_proc WHERE oid = 'traslados_cola_tramos(uuid,text,text[],integer)'::regprocedure) = 's'
    AND (SELECT provolatile FROM pg_proc WHERE oid = 'traslados_previsualizar_cola(uuid,text,integer,integer,text[])'::regprocedure) = 's');
  d := pg_get_functiondef('traslados_previsualizar_cola(uuid,text,integer,integer,text[])'::regprocedure);
  PERFORM pg_temp.chk('B17 la vista previa no toma el lock del grupo', d !~ 'pg_advisory_xact_lock' AND d ~ 'SECURITY DEFINER');
  d := pg_get_functiondef('traslados_cola_orden(uuid,text)'::regprocedure);
  PERFORM pg_temp.chk('B17 traslados_cola_orden sigue idéntica a la 068 (sin piso ni tramos)',
    d ~ 'traslados_clave_codigo' AND d !~ 'piso' AND d !~ 'tramo' AND d ~ 'ORDER BY u\.b ASC, u\.c DESC'
    AND (SELECT provolatile FROM pg_proc WHERE oid = 'traslados_cola_orden(uuid,text)'::regprocedure) = 's');
  d := pg_get_functiondef('traslados_reclamar(uuid,text,integer,integer,boolean,integer,text[])'::regprocedure);
  PERFORM pg_temp.chk('B17 reclamar: lock del grupo, lock_timeout y p_categorias_piso',
    d ~ 'pg_advisory_xact_lock' AND d ~ 'lock_timeout' AND d ~ 'p_categorias_piso' AND d ~ 'v_bucket_urgente');
END $$;

-- ─── B18: la posición del bloque no cambia entre pedidos ────────────────────

DO $$
DECLARE g uuid; p uuid; esperado text[] := ARRAY['U03,U04,U05,U02,U10,U06,U07,U08,U09,U11',
                                                 'U04,U05,U02,U10,U06,U07,U08,U09,U11',
                                                 'U05,U02,U10,U06,U07,U08,U09,U11'];
BEGIN
  g := pg_temp.mk_grupo('B18'); p := pg_temp.mk_parte(g);
  FOR k IN 1..11 LOOP
    PERFORM pg_temp.mk_item(p, 'U' || lpad(k::text, 2, '0'), CASE WHEN k IN (2, 10) THEN 'CARBON' ELSE 'ARROZ' END, 5, 1);
  END LOOP;
  -- Sesiones con cupo 1 y trozo de 120 (como en producción: el cupo de la sesión no es el cupo inicial).
  PERFORM pg_temp.mk_ses(g, 'ana', 1); PERFORM pg_temp.mk_ses(g, 'beto', 1); PERFORM pg_temp.mk_ses(g, 'carla', 1);
  PERFORM traslados_reclamar(g, 'ana', 120, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B18 tras el pedido 1 (se lleva U01) el bloque sigue entre U05 y U06', pg_temp.orden_t(g) = esperado[1]);
  PERFORM traslados_reclamar(g, 'beto', 120, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B18 tras el pedido 2 (U03) el bloque sigue entre U05 y U06', pg_temp.orden_t(g) = esperado[2]);
  PERFORM traslados_reclamar(g, 'carla', 120, 40, false, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B18 tras el pedido 3 (U04) el bloque sigue entre U05 y U06', pg_temp.orden_t(g) = esperado[3]);
  PERFORM pg_temp.chk('B18 cada uno se llevó una suelta',
    pg_temp.cods_de(g, 'ana') = 'U01' AND pg_temp.cods_de(g, 'beto') = 'U03' AND pg_temp.cods_de(g, 'carla') = 'U04');
END $$;

-- ─── B19: donante con un solo bloque de 60 (tanda 40) ───────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('B19'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'PAPEL HIGIENICO', 60, 'K', 5, 'ana');
  PERFORM pg_temp.mk_ses(g, 'ana', 60);
  r := traslados_repartir(g, 'carla', 40, 40, 10, 0, pg_temp.lista());
  PERFORM pg_temp.chk('B19 sin donante: robados = 0 y donante NULL', (r->>'robados')::int = 0 AND jsonb_typeof(r->'donante') = 'null');
  PERFORM pg_temp.chk('B19 el bloque de 60 sigue entero con el donante', pg_temp.n_de(g, 'ana') = 60 AND pg_temp.n_de(g, 'carla') = 0);
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '069_bloque_piso_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'069_bloque_piso_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
