-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/067_priorizacion_preview_y_traslado_pequeno.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047, la 049, la 053, la 054, la 055, la 061 y la 067.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios ficticios) dentro de una transacción y
-- compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último bloque lanza
-- SIEMPRE un error controlado "067_preview_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   P1. Equivalencia: la vista previa == lo que reclamar asigna (mismas unidades, cupo, cola_restante,
--       renglones) en varios escenarios (urgente/no urgente, presentaciones, categorías propias /
--       libres / ajenas, sesión parcial).
--   P2. La vista previa no escribe nada (ni sesión, ni asignado_a).
--   P3. Traslado pequeño (cupo 40): reclamar asigna todo; repartir no roba nada.
--   P4. Por encima del umbral == comportamiento de la 061 (mismo orden y cupo).
--   P5. Sesión terminada: con pendientes -> bloqueo; sin pendientes -> vista normal.
--   P6. Una sola firma por función, permisos y definición.
--   R3/R7/R8. Dueño de un traslado pequeño: otro usuario recibe TRASLADOS_PEQUENO_ASIGNADO (antes de
--       crear sesión, también vía repartir), el dueño recibe lo que se publique después, medida del
--       «pequeño» (todos los estados, sin partes inactivas) y quien ya tiene renglones nunca se bloquea.
--   R9. forzar-cierre (liberar 'forzado') termina la propiedad; lo ya tocado se queda con el dueño.
--   X.  reclamar_extra (+40) en un traslado pequeño y en uno grande.
--
-- LÍMITE: una sola sesión no prueba la concurrencia real (los locks son re-entrantes).
-- GOTCHA: en una misma sentencia una subconsulta NO ve las escrituras de una función volátil
-- llamada en esa sentencia; por eso cada función se llama a una variable (r := ...) y las
-- consultas van en sentencias aparte.
--
-- SEGURIDAD PARA PRODUCCIÓN: este archivo NO ejecuta DDL ni locks sobre tablas existentes: solo
-- crea objetos temporales (pg_temp) e inserta/actualiza filas de prueba dentro de la transacción,
-- que termina en ROLLBACK.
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
          p_grupo, now() - interval '1 day', 'admin-prueba-067', p_inactivo)
  RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_grupo text, p_bucket int DEFAULT 5,
                                p_consumo numeric DEFAULT 1, p_asignado text DEFAULT NULL,
                                p_cantidad numeric DEFAULT NULL, p_um text DEFAULT 'UND') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, grupo, bucket, consumo_destino,
                               cantidad_admin, asignado_a, cantidad_despachador)
  VALUES (p_desp, p_codigo, p_um, p_grupo, p_bucket, p_consumo, 1, p_asignado, p_cantidad) RETURNING id INTO v;
  RETURN v;
END $$;

/** n productos de una categoría: códigos prefijo001.., mismo bucket y consumo. */
CREATE FUNCTION pg_temp.mk_cat(p_desp uuid, p_grupo text, p_n int, p_prefijo text, p_bucket int,
                               p_consumo numeric DEFAULT 1, p_asignado text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  FOR k IN 1..p_n LOOP
    PERFORM pg_temp.mk_item(p_desp, p_prefijo || lpad(k::text, 3, '0'), p_grupo, p_bucket, p_consumo, p_asignado);
  END LOOP;
END $$;

CREATE FUNCTION pg_temp.mk_ses(p_grupo uuid, p_usuario text, p_cupo int DEFAULT 60) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo, abierta_at)
  VALUES (p_grupo, p_usuario, 'activa', p_cupo, now() - interval '1 hour');
$$;

CREATE FUNCTION pg_temp.mk_ses_est(p_grupo uuid, p_usuario text, p_estado text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo, abierta_at, cerrada_at)
  VALUES (p_grupo, p_usuario, p_estado, 60, now() - interval '2 hours', now() - interval '1 hour');
$$;

/** Claves 'despacho|codigo' ordenadas de un arreglo jsonb de { despacho_id, codigo_item }. */
CREATE FUNCTION pg_temp.claves(p jsonb) RETURNS text
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg((e->>'despacho_id') || '|' || (e->>'codigo_item'), ',' ORDER BY (e->>'despacho_id'), (e->>'codigo_item')), '')
    FROM jsonb_array_elements(COALESCE(p, '[]'::jsonb)) e
$$;

/** Códigos de producto ordenados de un arreglo jsonb de claves (comparable entre grupos distintos). */
CREATE FUNCTION pg_temp.codigos(p jsonb) RETURNS text
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(e->>'codigo_item', ',' ORDER BY (e->>'codigo_item')), '')
    FROM jsonb_array_elements(COALESCE(p, '[]'::jsonb)) e
$$;

/** Productos (unidades) de un usuario en el grupo. */
CREATE FUNCTION pg_temp.n_de(p_grupo uuid, p_usuario text) RETURNS integer
LANGUAGE sql AS $$
  SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item)::integer
    FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo AND lower(i.asignado_a) = lower(p_usuario)
$$;

CREATE FUNCTION pg_temp.n_asignados(p_grupo uuid) RETURNS integer
LANGUAGE sql AS $$
  SELECT COUNT(*)::integer FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo AND i.asignado_a IS NOT NULL
$$;

CREATE FUNCTION pg_temp.n_sesiones(p_grupo uuid, p_usuario text DEFAULT NULL) RETURNS integer
LANGUAGE sql AS $$
  SELECT COUNT(*)::integer FROM traslados_grupo_sesiones s
   WHERE s.grupo_id = p_grupo AND (p_usuario IS NULL OR lower(s.usuario) = lower(p_usuario))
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

-- ─── P1: la vista previa == lo que reclamar asigna ──────────────────────────

DO $$
DECLARE g uuid; p uuid; pv jsonb; r jsonb;
BEGIN
  -- F1: mezcla urgente / no urgente, categoría propia con sesión parcial.
  g := pg_temp.mk_grupo('P1A'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 5, 'PA', 6, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 20, 'PB', 6);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 10, 'A', 1);
  PERFORM pg_temp.mk_cat(p, 'GRANOS', 8, 'G', 3, 2);
  PERFORM pg_temp.mk_ses(g, 'ana', 20);
  pv := traslados_previsualizar_cola(g, 'ana', 120, 0);
  r := traslados_reclamar(g, 'ana', 120, 40, false);
  PERFORM pg_temp.chk('P1 F1 mismas unidades que reclamar',
    pg_temp.claves(pv->'unidades') = pg_temp.claves(r->'unidades_asignadas')
    AND jsonb_array_length(pv->'unidades') = 15);
  PERFORM pg_temp.chk('P1 F1 cupo, cola_restante y renglones coinciden',
    (pv->>'cupo')::int = (r->>'cupo')::int AND (pv->>'cola_restante')::int = (r->>'cola_restante')::int
    AND jsonb_array_length(pv->'item_ids') = (r->>'nuevos_renglones')::int
    AND (pv->>'faltan')::int = (r->>'nuevas_unidades')::int);
  PERFORM pg_temp.chk('P1 F1 el orden de la vista: urgentes primero (ASEO antes de GRANOS)',
    (pv->'unidades'->0->>'codigo_item') LIKE 'A%');

  -- F2: unidades con varias presentaciones, sin sesión (cupo inicial 4).
  g := pg_temp.mk_grupo('P1B'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'M001', 'CAT', 1, 1, NULL, NULL, 'UND');
  PERFORM pg_temp.mk_item(p, 'M001', 'CAT', 1, 1, NULL, NULL, 'CJ');
  PERFORM pg_temp.mk_item(p, 'M002', 'CAT', 1, 1, NULL, NULL, 'UND');
  PERFORM pg_temp.mk_item(p, 'M002', 'CAT', 1, 1, NULL, NULL, 'CJ');
  PERFORM pg_temp.mk_item(p, 'M003', 'CAT', 2, 1, NULL, NULL, 'UND');
  PERFORM pg_temp.mk_item(p, 'M003', 'CAT', 2, 1, NULL, NULL, 'CJ');
  PERFORM pg_temp.mk_cat(p, 'OTRA', 6, 'Z', 6);
  pv := traslados_previsualizar_cola(g, 'ana', 4, 0);
  r := traslados_reclamar(g, 'ana', 4, 40, false);
  PERFORM pg_temp.chk('P1 F2 presentaciones: mismas 4 unidades y mismos renglones',
    pg_temp.claves(pv->'unidades') = pg_temp.claves(r->'unidades_asignadas')
    AND jsonb_array_length(pv->'unidades') = 4
    AND jsonb_array_length(pv->'item_ids') = (r->>'nuevos_renglones')::int
    AND (pv->>'cola_restante')::int = (r->>'cola_restante')::int AND (pv->>'cupo')::int = 4);

  -- F3: categorías propias, libres y de un compañero activo.
  g := pg_temp.mk_grupo('P1C'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'MIA', 3, 'MI', 6, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'MIA', 6, 'MJ', 6);
  PERFORM pg_temp.mk_cat(p, 'LIBRE', 6, 'LI', 6);
  PERFORM pg_temp.mk_cat(p, 'DEBETO', 3, 'BE', 6, 1, 'beto');
  PERFORM pg_temp.mk_cat(p, 'DEBETO', 6, 'BF', 6);
  PERFORM pg_temp.mk_ses(g, 'ana', 12);
  PERFORM pg_temp.mk_ses(g, 'beto', 12);
  pv := traslados_previsualizar_cola(g, 'ana', 120, 0);
  r := traslados_reclamar(g, 'ana', 120, 40, false);
  PERFORM pg_temp.chk('P1 F3 propia, libre, ajena: mismas unidades y cola_restante',
    pg_temp.claves(pv->'unidades') = pg_temp.claves(r->'unidades_asignadas')
    AND jsonb_array_length(pv->'unidades') = 9
    AND (pv->>'cola_restante')::int = (r->>'cola_restante')::int
    AND (r->>'cola_restante')::int = 9);   -- 3 LIBRE + 6 de la categoría de beto

  -- F4: cola más chica que el cupo.
  g := pg_temp.mk_grupo('P1D'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 3, 'A', 2);
  pv := traslados_previsualizar_cola(g, 'ana', 120, 0);
  r := traslados_reclamar(g, 'ana', 120, 40, false);
  PERFORM pg_temp.chk('P1 F4 cola menor al cupo: 3 unidades y cola_restante 0',
    pg_temp.claves(pv->'unidades') = pg_temp.claves(r->'unidades_asignadas')
    AND jsonb_array_length(pv->'unidades') = 3 AND (pv->>'cola_restante')::int = 0
    AND (r->>'cola_restante')::int = 0);
END $$;

-- ─── P2: la vista previa no escribe ─────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; pv jsonb; antes int; ses_antes int;
BEGIN
  g := pg_temp.mk_grupo('P2'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 10, 'A', 1);
  antes := pg_temp.n_asignados(g);
  ses_antes := pg_temp.n_sesiones(g);
  pv := traslados_previsualizar_cola(g, 'zed', 5, 0);
  PERFORM pg_temp.chk('P2 la vista previa trae 5 unidades', jsonb_array_length(pv->'unidades') = 5);
  PERFORM pg_temp.chk('P2 no asigna renglones', pg_temp.n_asignados(g) = antes);
  PERFORM pg_temp.chk('P2 no crea sesión', pg_temp.n_sesiones(g) = ses_antes AND pg_temp.n_sesiones(g, 'zed') = 0);
  PERFORM pg_temp.chk('P2 sigue todo libre y sin dueño',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND asignado_a IS NOT NULL) = 0);
END $$;

-- ─── P3: traslado pequeño, cupo 40 ──────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; pv jsonb; m text;
BEGIN
  g := pg_temp.mk_grupo('P3'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 30, 'A', 1);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 25, 'P', 6);          -- 55 renglones <= 60

  pv := traslados_previsualizar_cola(g, 'ana', 40, 60);
  r := traslados_reclamar(g, 'ana', 40, 40, false, 60);
  PERFORM pg_temp.chk('P3 pequeño con cupo 40: se asignan las 55 unidades',
    (r->>'nuevas_unidades')::int = 55 AND (r->>'cola_restante')::int = 0 AND (r->>'pequeno')::boolean
    AND (r->>'cupo')::int >= 55 AND pg_temp.n_de(g, 'ana') = 55);
  PERFORM pg_temp.chk('P3 la vista previa ya decía lo mismo (55, pequeno)',
    (pv->>'pequeno')::boolean AND jsonb_array_length(pv->'unidades') = 55 AND (pv->>'cupo')::int >= 55
    AND pg_temp.claves(pv->'unidades') = pg_temp.claves(r->'unidades_asignadas'));

  -- Segundo usuario: dueño único -> bloqueado (R8), también por repartir; no queda sesión.
  m := pg_temp.err(format('SELECT traslados_repartir(%L, ''beto'', 40, 40, 10, 60)', g));
  PERFORM pg_temp.chk('P3 repartir de un segundo usuario: TRASLADOS_PEQUENO_ASIGNADO con el dueño en DETAIL',
    m LIKE 'TRASLADOS_PEQUENO_ASIGNADO|ana%');
  PERFORM pg_temp.chk('P3 el bloqueado no deja sesión vacía', pg_temp.n_sesiones(g, 'beto') = 0);
END $$;

DO $$
DECLARE g1 uuid; g2 uuid; p1 uuid; p2 uuid; r jsonb;
BEGIN
  -- Dos dueños activos (no hay un único dueño: nadie queda bloqueado): repartir NO roba en un
  -- traslado pequeño y SÍ en el mismo traslado con la regla apagada.
  FOR i IN 1..2 LOOP
    DECLARE g uuid; p uuid;
    BEGIN
      g := pg_temp.mk_grupo('P3R' || i); p := pg_temp.mk_parte(g);
      PERFORM pg_temp.mk_cat(p, 'ASEO', 15, 'A', 1, 1, 'ana');
      PERFORM pg_temp.mk_cat(p, 'PAPEL', 15, 'P', 6, 1, 'beto');
      PERFORM pg_temp.mk_ses(g, 'ana', 40);
      PERFORM pg_temp.mk_ses(g, 'beto', 40);
      IF i = 1 THEN g1 := g; ELSE g2 := g; END IF;
    END;
  END LOOP;
  r := traslados_repartir(g1, 'carla', 40, 40, 10, 60);
  PERFORM pg_temp.chk('P3 repartir en traslado pequeño con 2 dueños: robados 0',
    (r->>'robados')::int = 0 AND (r->>'donante') IS NULL AND (r->'unidades_asignadas') = '[]'::jsonb);
  r := traslados_repartir(g2, 'carla', 40, 40, 10, 0);
  PERFORM pg_temp.chk('P3 control: con umbral 0 repartir sí roba (mitad de 15 = 7) y devuelve las claves',
    (r->>'robados')::int = 7 AND jsonb_array_length(r->'unidades_asignadas') = 7);
END $$;

-- ─── P4: por encima del umbral == 061 ───────────────────────────────────────

DO $$
DECLARE ga uuid; gb uuid; pa uuid; pb uuid; ra jsonb; rb jsonb; r jsonb;
BEGIN
  FOR i IN 1..2 LOOP
    DECLARE g uuid; p uuid;
    BEGIN
      g := pg_temp.mk_grupo('P4' || i); p := pg_temp.mk_parte(g);
      PERFORM pg_temp.mk_cat(p, 'PAPEL', 5, 'PA', 6, 1, 'ana');
      PERFORM pg_temp.mk_cat(p, 'PAPEL', 25, 'PB', 6);
      PERFORM pg_temp.mk_cat(p, 'ASEO', 20, 'A', 1);
      PERFORM pg_temp.mk_cat(p, 'GRANOS', 25, 'G', 4);     -- 75 renglones > 60
      PERFORM pg_temp.mk_ses(g, 'ana', 20);
      IF i = 1 THEN ga := g; ELSE gb := g; END IF;
    END;
  END LOOP;
  ra := traslados_reclamar(ga, 'ana', 120, 40, false, 60);
  rb := traslados_reclamar(gb, 'ana', 120, 40, false, 0);
  PERFORM pg_temp.chk('P4 grupo grande: no es pequeño y asigna el cupo (15) igual que sin umbral',
    NOT (ra->>'pequeno')::boolean AND (ra->>'nuevas_unidades')::int = 15
    AND (rb->>'nuevas_unidades')::int = 15
    AND pg_temp.codigos(ra->'unidades_asignadas') = pg_temp.codigos(rb->'unidades_asignadas')
    AND (ra->>'cola_restante')::int = (rb->>'cola_restante')::int);
  r := traslados_reclamar(ga, 'beto', 10, 40, false, 60);
  PERFORM pg_temp.chk('P4 grupo grande: otro usuario NO se bloquea y recibe su cupo (10)',
    (r->>'nuevas_unidades')::int = 10 AND NOT (r->>'pequeno')::boolean);
  PERFORM pg_temp.chk('P4 con umbral 0 la regla está apagada aunque el grupo sea chico',
    NOT traslados_grupo_es_pequeno(ga, 0) AND traslados_grupo_es_pequeno(ga, 1000) AND NOT traslados_grupo_es_pequeno(ga, 74));
END $$;

-- ─── P5: sesión terminada ───────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; pv jsonb; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('P5'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 6, 'A', 1);
  PERFORM pg_temp.mk_ses_est(g, 'ana', 'terminada');
  PERFORM pg_temp.mk_item(p, 'ANA1', 'ASEO', 1, 1, 'ana');   -- sin tocar, retenido por ana
  pv := traslados_previsualizar_cola(g, 'ana', 120, 0);
  PERFORM pg_temp.chk('P5 terminada con pendientes: bloqueo SESION_TERMINADA y sin unidades',
    pv->>'bloqueo' = 'SESION_TERMINADA' AND jsonb_array_length(pv->'unidades') = 0);
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND codigo_item = 'ANA1';
  pv := traslados_previsualizar_cola(g, 'ana', 120, 0);
  r := traslados_reclamar(g, 'ana', 120, 40, false);
  PERFORM pg_temp.chk('P5 terminada sin pendientes: vista normal y coincide con reclamar (reabre)',
    pv->>'bloqueo' IS NULL AND jsonb_array_length(pv->'unidades') = 6
    AND pg_temp.claves(pv->'unidades') = pg_temp.claves(r->'unidades_asignadas'));
  -- Guardas espejo: grupo inexistente / cerrado.
  pv := traslados_previsualizar_cola('00000000-0000-4000-8000-0000000000bb', 'ana', 120, 0);
  PERFORM pg_temp.chk('P5 grupo inexistente: bloqueo GRUPO_NO_EXISTE', pv->>'bloqueo' = 'GRUPO_NO_EXISTE');
  UPDATE traslados_grupos SET estado = 'cerrado' WHERE id = g;
  pv := traslados_previsualizar_cola(g, 'ana', 120, 0);
  PERFORM pg_temp.chk('P5 grupo cerrado: bloqueo GRUPO_CERRADO y sin unidades',
    pv->>'bloqueo' = 'GRUPO_CERRADO' AND jsonb_array_length(pv->'unidades') = 0);
  PERFORM pg_temp.chk('P5 usuario vacío o grupo nulo se rechazan como en reclamar',
    pg_temp.err(format('SELECT traslados_previsualizar_cola(%L, ''  '')', g)) LIKE 'TRASLADOS_USUARIO_VACIO%'
    AND pg_temp.err('SELECT traslados_previsualizar_cola(NULL, ''ana'')') LIKE 'TRASLADOS_GRUPO_REQUERIDO%');
END $$;

-- ─── R3 / R7 / R8: dueño de un traslado pequeño ─────────────────────────────

DO $$
DECLARE g uuid; p uuid; p2 uuid; r jsonb; pv jsonb; m text;
BEGIN
  g := pg_temp.mk_grupo('R3'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 20, 'A', 1);
  r := traslados_reclamar(g, 'ana', 40, 40, false, 60);
  PERFORM pg_temp.chk('R3 ana toma sus 20', (r->>'nuevas_unidades')::int = 20);

  -- Se publican 20 más (otra parte) -> 40 renglones, sigue pequeño.
  p2 := pg_temp.mk_parte(g, 'Creado');
  PERFORM pg_temp.mk_cat(p2, 'ASEO', 20, 'B', 1);

  m := pg_temp.err(format('SELECT traslados_reclamar(%L, ''beto'', 40, 40, false, 60)', g));
  PERFORM pg_temp.chk('R3 beto: TRASLADOS_PEQUENO_ASIGNADO con el dueño en DETAIL', m LIKE 'TRASLADOS_PEQUENO_ASIGNADO|ana%');
  PERFORM pg_temp.chk('R8 beto no deja sesión (el RAISE va antes del INSERT)', pg_temp.n_sesiones(g, 'beto') = 0);
  m := pg_temp.err(format('SELECT traslados_reclamar_extra(%L, ''beto'', 40, 40, 60)', g));
  PERFORM pg_temp.chk('R4 el +40 de beto también se bloquea', m LIKE 'TRASLADOS_PEQUENO_ASIGNADO|ana%'
    AND pg_temp.n_sesiones(g, 'beto') = 0);

  pv := traslados_previsualizar_cola(g, 'beto', 40, 60);
  PERFORM pg_temp.chk('R3 vista previa de beto: bloqueo TRASLADO_PEQUENO_ASIGNADO + duenio ana, sin unidades',
    pv->>'bloqueo' = 'TRASLADO_PEQUENO_ASIGNADO' AND pv->>'duenio' = 'ana' AND jsonb_array_length(pv->'unidades') = 0);
  PERFORM pg_temp.chk('R3 sin umbral (0) beto no se bloquea en la vista previa',
    (traslados_previsualizar_cola(g, 'beto', 40, 0)->>'bloqueo') IS NULL);

  pv := traslados_previsualizar_cola(g, 'ana', 40, 60);
  r := traslados_reclamar(g, 'ana', 40, 40, false, 60);
  PERFORM pg_temp.chk('R3 la siguiente solicitud de ana se lleva las 20 publicadas después (y la vista lo anticipa)',
    (r->>'nuevas_unidades')::int = 20 AND pg_temp.n_de(g, 'ana') = 40
    AND pg_temp.claves(pv->'unidades') = pg_temp.claves(r->'unidades_asignadas'));

  -- Ana libera su sesión: la propiedad termina y beto puede tomar lo libre.
  PERFORM pg_temp.mk_cat(p2, 'ASEO', 5, 'C', 1);
  PERFORM traslados_liberar(g, 'ana', 'jornada', NULL);
  r := traslados_reclamar(g, 'beto', 40, 40, false, 60);
  PERFORM pg_temp.chk('R3 liberada ana: beto reclama todo lo libre (lo que ana devolvió + lo nuevo)',
    (r->>'nuevas_unidades')::int = 45 AND pg_temp.n_de(g, 'beto') = 45);
END $$;

DO $$
DECLARE g uuid; p uuid; pend uuid; r jsonb; m text; pv jsonb;
BEGIN
  -- R7: la medida cuenta partes en CUALQUIER estado, pero no las inactivas.
  g := pg_temp.mk_grupo('R7M'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 20, 'A', 1);
  pend := pg_temp.mk_parte(g, 'Pendiente_carga');
  PERFORM pg_temp.mk_cat(pend, 'PAPEL', 45, 'P', 6, 1, 'ana');         -- 65 renglones en total
  PERFORM pg_temp.mk_parte(g, 'En_recoleccion', true);                  -- inactiva: no cuenta
  PERFORM pg_temp.mk_cat((SELECT id FROM traslados_despachos WHERE grupo_id = g AND inactivo ORDER BY id LIMIT 1),
                         'GRANOS', 200, 'G', 6);
  PERFORM pg_temp.chk('R7 65 renglones (Pendiente_carga cuenta, la parte inactiva no) > 60: no es pequeño',
    NOT traslados_grupo_es_pequeno(g, 60) AND traslados_grupo_es_pequeno(g, 65));

  -- Un Borrador (aún no publicado) no cuenta: con 200 renglones en Borrador el grupo sigue siendo de 65.
  PERFORM pg_temp.mk_cat(pg_temp.mk_parte(g, 'Borrador'), 'GRANOS', 200, 'BR', 6);
  PERFORM pg_temp.chk('R7 una parte Borrador con renglones no hace grande al grupo (sigue en 65)',
    NOT traslados_grupo_es_pequeno(g, 60) AND traslados_grupo_es_pequeno(g, 65));

  -- R7: dueño solo por una parte Pendiente_carga con sesión activa; quien ya tiene renglones no se bloquea.
  g := pg_temp.mk_grupo('R7D'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 10, 'A', 1);
  pend := pg_temp.mk_parte(g, 'Pendiente_carga');
  PERFORM pg_temp.mk_cat(pend, 'PAPEL', 10, 'P', 6, 1, 'ana');
  PERFORM pg_temp.mk_ses(g, 'ana', 40);
  PERFORM pg_temp.chk('R7 dueño por una parte Pendiente_carga: beto bloqueado',
    traslados_pequeno_duenio(g, 'beto') = 'ana');
  PERFORM pg_temp.chk('R7 quien ya tiene renglones nunca se bloquea (ana consigo misma)',
    traslados_pequeno_duenio(g, 'ana') IS NULL);
  PERFORM pg_temp.mk_cat(p, 'MISC', 2, 'BT', 6, 1, 'beto');
  PERFORM pg_temp.mk_ses(g, 'beto', 40);
  r := traslados_reclamar(g, 'beto', 40, 40, false, 60);
  PERFORM pg_temp.chk('R7 beto ya tiene renglones (y hay 2 dueños): se atiende, no se bloquea',
    (r->>'nuevas_unidades')::int = 10);
  PERFORM pg_temp.chk('R7 con dos dueños activos un tercero no se bloquea',
    traslados_pequeno_duenio(g, 'carla') IS NULL);
  -- Un dueño que ya no tiene sesión activa no es dueño.
  UPDATE traslados_grupo_sesiones SET estado = 'terminada', cerrada_at = now() WHERE grupo_id = g AND lower(usuario) = 'ana';
  UPDATE traslados_grupo_sesiones SET estado = 'liberada', cerrada_at = now() WHERE grupo_id = g AND lower(usuario) = 'beto';
  PERFORM pg_temp.chk('R7 sin sesiones activas no hay dueño', traslados_pequeno_duenio(g, 'carla') IS NULL);
END $$;

-- ─── R9: forzar-cierre termina la propiedad ─────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; lib jsonb;
BEGIN
  g := pg_temp.mk_grupo('R9'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 10, 'A', 1);
  r := traslados_reclamar(g, 'ana', 40, 40, false, 60);
  UPDATE traslados_items SET cantidad_despachador = 1
   WHERE despacho_id = p AND asignado_a = 'ana' AND codigo_item IN ('A001', 'A002');   -- 2 ya tocados
  PERFORM pg_temp.chk('R9 antes del cierre beto está bloqueado',
    pg_temp.err(format('SELECT traslados_reclamar(%L, ''beto'', 40, 40, false, 60)', g)) LIKE 'TRASLADOS_PEQUENO_ASIGNADO|ana%');
  lib := traslados_liberar(g, 'ana', 'forzado', 'admin-prueba');
  PERFORM pg_temp.chk('R9 forzar-cierre: lo tocado se queda con ana (conservados), el resto vuelve a la cola',
    (lib->>'conservados')::int >= 2 AND pg_temp.n_de(g, 'ana') = 2);
  r := traslados_reclamar(g, 'beto', 40, 40, false, 60);
  PERFORM pg_temp.chk('R9 tras forzar-cierre beto ya no se bloquea y recibe lo libre (8)',
    (r->>'nuevas_unidades')::int = 8 AND pg_temp.n_de(g, 'beto') = 8);
END $$;

-- ─── X: reclamar_extra (+40) en traslado pequeño y grande ───────────────────

DO $$
DECLARE g uuid; p uuid; p2 uuid; r jsonb;
BEGIN
  -- Pequeño: 10 + 50 publicados después = 60 renglones. El +40 normal daría 40; pequeño da los 50.
  g := pg_temp.mk_grupo('XS'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 10, 'A', 1);
  r := traslados_reclamar(g, 'ana', 10, 40, false, 60);
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND asignado_a = 'ana';
  p2 := pg_temp.mk_parte(g, 'Creado');
  PERFORM pg_temp.mk_cat(p2, 'PAPEL', 50, 'P', 6);
  r := traslados_reclamar_extra(g, 'ana', 10, 40, 60);
  PERFORM pg_temp.chk('X +40 en traslado pequeño: se asignan las 50 libres (no solo 40)',
    (r->>'nuevas_unidades')::int = 50 AND (r->>'cola_restante')::int = 0 AND (r->>'pequeno')::boolean
    AND (r->>'cupo')::int >= 60);

  -- Grande: 100 renglones -> el +40 sigue siendo 40.
  g := pg_temp.mk_grupo('XL'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 10, 'A', 1);
  r := traslados_reclamar(g, 'ana', 10, 40, false, 60);
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND asignado_a = 'ana';
  p2 := pg_temp.mk_parte(g, 'Creado');
  PERFORM pg_temp.mk_cat(p2, 'PAPEL', 90, 'P', 6);
  r := traslados_reclamar_extra(g, 'ana', 10, 40, 60);
  PERFORM pg_temp.chk('X +40 en traslado grande: solo 40 (comportamiento de siempre)',
    (r->>'nuevas_unidades')::int = 40 AND (r->>'cola_restante')::int = 50 AND NOT (r->>'pequeno')::boolean
    AND (r->>'cupo')::int = 50);
  -- Sin el umbral (4 argumentos de antes) todo sigue igual.
  g := pg_temp.mk_grupo('XD'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 5, 'A', 1);
  r := traslados_reclamar_extra(g, 'ana', 3, 40);
  PERFORM pg_temp.chk('X reclamar_extra con los argumentos de antes (umbral por defecto 0) sigue funcionando',
    (r->>'nuevas_unidades')::int = 3 AND NOT (r->>'pequeno')::boolean);
END $$;

-- ─── P6: firmas, permisos y definición ──────────────────────────────────────

DO $$
DECLARE f text; d text; n text;
BEGIN
  FOREACH n IN ARRAY ARRAY['traslados_reclamar', 'traslados_reclamar_extra', 'traslados_repartir',
                           'traslados_cola_orden', 'traslados_grupo_es_pequeno', 'traslados_pequeno_duenio',
                           'traslados_previsualizar_cola'] LOOP
    PERFORM pg_temp.chk('P6 una sola firma de ' || n,
      (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
        WHERE s.nspname = 'public' AND p.proname = n) = 1);
  END LOOP;

  FOREACH f IN ARRAY ARRAY['traslados_reclamar(uuid,text,integer,integer,boolean,integer)',
                           'traslados_reclamar_extra(uuid,text,integer,integer,integer)',
                           'traslados_repartir(uuid,text,integer,integer,integer,integer)',
                           'traslados_cola_orden(uuid,text)',
                           'traslados_grupo_es_pequeno(uuid,integer)',
                           'traslados_pequeno_duenio(uuid,text)',
                           'traslados_previsualizar_cola(uuid,text,integer,integer)',
                           'traslados_liberar(uuid,text,text,text)'] LOOP
    PERFORM pg_temp.chk('P6 permisos: anon NO ejecuta ' || f, NOT has_function_privilege('anon', f, 'EXECUTE'));
    PERFORM pg_temp.chk('P6 permisos: authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f, 'EXECUTE'));
    PERFORM pg_temp.chk('P6 permisos: service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f, 'EXECUTE'));
    d := pg_get_functiondef(f::regprocedure);
    PERFORM pg_temp.chk('P6 definición: SECURITY DEFINER y search_path en ' || f, d ~ 'SECURITY DEFINER' AND d ~ 'search_path');
  END LOOP;

  FOREACH f IN ARRAY ARRAY['traslados_reclamar(uuid,text,integer,integer,boolean,integer)',
                           'traslados_reclamar_extra(uuid,text,integer,integer,integer)',
                           'traslados_repartir(uuid,text,integer,integer,integer,integer)'] LOOP
    d := pg_get_functiondef(f::regprocedure);
    PERFORM pg_temp.chk('P6 definición: lock del grupo y lock_timeout en ' || f, d ~ 'pg_advisory_xact_lock' AND d ~ 'lock_timeout');
  END LOOP;

  PERFORM pg_temp.chk('P6 la vista previa y el orden son STABLE (sin escrituras posibles) y sin lock del grupo',
    (SELECT bool_and(p.provolatile = 's') FROM pg_proc p
      WHERE p.oid IN ('traslados_previsualizar_cola(uuid,text,integer,integer)'::regprocedure,
                      'traslados_cola_orden(uuid,text)'::regprocedure))
    AND pg_get_functiondef('traslados_previsualizar_cola(uuid,text,integer,integer)'::regprocedure) !~ 'pg_advisory_xact_lock');
  PERFORM pg_temp.chk('P6 reclamar y repartir conservan v_bucket_urgente CONSTANT integer := 5',
    pg_get_functiondef('traslados_reclamar(uuid,text,integer,integer,boolean,integer)'::regprocedure) ~ 'v_bucket_urgente CONSTANT integer := 5'
    AND pg_get_functiondef('traslados_repartir(uuid,text,integer,integer,integer,integer)'::regprocedure) ~ 'v_bucket_urgente CONSTANT integer := 5');
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '067_preview_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'067_preview_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
