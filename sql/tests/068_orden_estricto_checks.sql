-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/068_priorizacion_orden_estricto.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047...061, la 067 y la 068. Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios
-- ficticios) dentro de una transacción. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y
-- el último bloque lanza SIEMPRE un error controlado "068_orden_estricto_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   O1. bucket 1 de una categoría va antes que bucket 3 de otra; la categoría no influye.
--   O2. consumo DESC dentro del bucket (entre categorías).
--   O3. desempate por código natural (A2 < A10) y luego despacho_id.
--   O4. sin bucket va al final (después del bucket 9).
--   O5. dueños / categorías propias y ajenas ya no alteran el orden.
--   O6. la vista previa == lo que reclamar asigna, en el orden estricto.
--   O7. traslado pequeño sigue asignando todo y bloqueando a otro usuario.
--   O8. repartir roba las unidades más prioritarias del donante.
--   O9. permisos, STABLE y definiciones.
--
-- Los checks de 058-061 y 067 que afirman orden por categoría describen el comportamiento ANTERIOR
-- a la 068 y no aplican después de ella.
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

/** Códigos de las unidades libres en el orden de la cola: 'A,B,C'. */
CREATE FUNCTION pg_temp.orden_de(p_grupo uuid, p_usuario text DEFAULT 'ana') RETURNS text
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(o.codigo_item, ',' ORDER BY o.orden), '')
    FROM traslados_cola_orden(p_grupo, p_usuario) o
$$;

/** Códigos de un arreglo jsonb de unidades en el orden del arreglo. */
CREATE FUNCTION pg_temp.en_orden(p jsonb) RETURNS text
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(e.v->>'codigo_item', ',' ORDER BY e.n), '')
    FROM jsonb_array_elements(COALESCE(p, '[]'::jsonb)) WITH ORDINALITY AS e(v, n)
$$;

-- ─── O1: bucket 1 de X antes que bucket 3 de Y (la categoría no manda) ─────

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('O1'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'Y3', 'CAT-Y', 3, 5);
  PERFORM pg_temp.mk_item(p, 'X7', 'CAT-X', 7, 99);
  PERFORM pg_temp.mk_item(p, 'X1', 'CAT-X', 1, 1);
  PERFORM pg_temp.mk_item(p, 'Y2', 'CAT-Y', 2, 1);
  PERFORM pg_temp.mk_item(p, 'Z6', 'CAT-Z', 6, 500);
  PERFORM pg_temp.chk('O1 orden estricto por bucket entre categorías',
    pg_temp.orden_de(g) = 'X1,Y2,Y3,Z6,X7');
  PERFORM pg_temp.chk('O1 orden numera 1..N sin huecos',
    (SELECT array_agg(orden ORDER BY orden) FROM traslados_cola_orden(g, 'ana')) = ARRAY[1,2,3,4,5]::bigint[]);
END $$;

-- ─── O2: consumo DESC dentro del bucket ─────────────────────────────────────

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('O2'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'C1', 'CAT-A', 4, 5);
  PERFORM pg_temp.mk_item(p, 'C2', 'CAT-B', 4, 50);
  PERFORM pg_temp.mk_item(p, 'C3', 'CAT-C', 4, 20);
  PERFORM pg_temp.mk_item(p, 'C4', 'CAT-A', 4, NULL);      -- sin consumo = 0 (último del bucket)
  PERFORM pg_temp.mk_item(p, 'C5', 'CAT-B', 3, 1);          -- bucket menor gana aunque consuma menos
  PERFORM pg_temp.chk('O2 consumo DESC dentro del bucket', pg_temp.orden_de(g) = 'C5,C2,C3,C1,C4');
END $$;

-- ─── O3: código natural y despacho_id ───────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; p2 uuid; ids uuid[]; r text;
BEGIN
  g := pg_temp.mk_grupo('O3'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'A10', 'CAT', 5, 7);
  PERFORM pg_temp.mk_item(p, 'A2', 'CAT-2', 5, 7);
  PERFORM pg_temp.mk_item(p, 'A1', 'CAT-3', 5, 7);
  PERFORM pg_temp.mk_item(p, '100', 'CAT', 5, 7);
  PERFORM pg_temp.mk_item(p, '20', 'CAT', 5, 7);
  PERFORM pg_temp.chk('O3 código natural: 20 < 100 < A1 < A2 < A10', pg_temp.orden_de(g) = '20,100,A1,A2,A10');

  -- Mismo código en dos partes: desempata despacho_id ASC.
  g := pg_temp.mk_grupo('O3B'); p := pg_temp.mk_parte(g); p2 := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'SAME', 'CAT', 5, 7);
  PERFORM pg_temp.mk_item(p2, 'SAME', 'CAT', 5, 7);
  SELECT array_agg(o.despacho_id ORDER BY o.orden) INTO ids FROM traslados_cola_orden(g, 'ana') o;
  PERFORM pg_temp.chk('O3 mismo bucket, consumo y código: despacho_id ASC',
    cardinality(ids) = 2 AND ids[1] = LEAST(p, p2) AND ids[2] = GREATEST(p, p2));
END $$;

-- ─── O4: sin bucket al final ────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('O4'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'N1', 'CAT', NULL, 1000);
  PERFORM pg_temp.mk_item(p, 'B9', 'CAT', 9, 1);
  PERFORM pg_temp.mk_item(p, 'B1', 'CAT', 1, 1);
  PERFORM pg_temp.chk('O4 sin bucket va después del bucket 9', pg_temp.orden_de(g) = 'B1,B9,N1');
END $$;

-- ─── O5: dueños y categorías propias / ajenas ya no influyen ────────────────

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('O5'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'MIA0', 'MIA', 6, 1, 'ana');            -- ana ya trabaja MIA
  PERFORM pg_temp.mk_item(p, 'AJ0', 'AJENA', 6, 1, 'beto');          -- beto (activo) trabaja AJENA
  PERFORM pg_temp.mk_item(p, 'MIA1', 'MIA', 6, 10);                  -- libre, categoría propia, bucket 6
  PERFORM pg_temp.mk_item(p, 'AJ1', 'AJENA', 1, 1);                  -- libre, categoría ajena, bucket 1
  PERFORM pg_temp.mk_item(p, 'LIB1', 'LIBRE', 2, 1);                 -- categoría libre, bucket 2
  PERFORM pg_temp.mk_item(p, 'LIB8', 'LIBRE', 8, 1000);              -- categoría libre, bucket 8
  PERFORM pg_temp.mk_ses(g, 'ana', 20);
  PERFORM pg_temp.mk_ses(g, 'beto', 20);
  PERFORM pg_temp.chk('O5 para ana: AJ1(b1), LIB1(b2), MIA1(b6), LIB8(b8) sin importar dueños',
    pg_temp.orden_de(g, 'ana') = 'AJ1,LIB1,MIA1,LIB8');
  PERFORM pg_temp.chk('O5 el orden es el mismo para beto (no depende del usuario)',
    pg_temp.orden_de(g, 'beto') = pg_temp.orden_de(g, 'ana'));
  PERFORM pg_temp.chk('O5 no incluye lo ya asignado', pg_temp.orden_de(g) NOT LIKE '%MIA0%' AND pg_temp.orden_de(g) NOT LIKE '%AJ0%');
END $$;

-- ─── O6: la vista previa == reclamar, en orden estricto ─────────────────────

DO $$
DECLARE g uuid; p uuid; pv jsonb; r jsonb; esperado text;
BEGIN
  g := pg_temp.mk_grupo('O6'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'K1', 'CAT-X', 1, 1);
  PERFORM pg_temp.mk_item(p, 'K1', 'CAT-X', 1, 1, NULL, NULL, 'CJ');   -- presentación: misma unidad
  PERFORM pg_temp.mk_item(p, 'K2', 'CAT-Y', 3, 9);
  PERFORM pg_temp.mk_item(p, 'K3', 'CAT-X', 3, 2);
  PERFORM pg_temp.mk_item(p, 'K4', 'CAT-Z', 6, 90);
  PERFORM pg_temp.mk_item(p, 'K5', 'CAT-Y', 6, 80);
  esperado := 'K1,K2,K3';
  pv := traslados_previsualizar_cola(g, 'ana', 3, 0);
  r := traslados_reclamar(g, 'ana', 3, 40, false);
  PERFORM pg_temp.chk('O6 la vista previa trae las 3 primeras en orden estricto', pg_temp.en_orden(pv->'unidades') = esperado);
  PERFORM pg_temp.chk('O6 el orden numera 1,2,3',
    (SELECT array_agg((e->>'orden')::int ORDER BY n) FROM jsonb_array_elements(pv->'unidades') WITH ORDINALITY AS t(e, n)) = ARRAY[1,2,3]);
  PERFORM pg_temp.chk('O6 reclamar asigna exactamente esas unidades',
    pg_temp.claves(pv->'unidades') = pg_temp.claves(r->'unidades_asignadas')
    AND (r->>'nuevas_unidades')::int = 3 AND (r->>'nuevos_renglones')::int = 4
    AND jsonb_array_length(pv->'item_ids') = 4
    AND (pv->>'cola_restante')::int = (r->>'cola_restante')::int AND (r->>'cola_restante')::int = 2);
  PERFORM pg_temp.chk('O6 lo que queda libre es K4,K5 (de menor prioridad)', pg_temp.orden_de(g, 'ana') = 'K4,K5');
END $$;

-- ─── O7: traslado pequeño sigue funcionando ─────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; m text; pv jsonb;
BEGIN
  g := pg_temp.mk_grupo('O7'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'S3', 'CAT-B', 3, 1);
  PERFORM pg_temp.mk_item(p, 'S1', 'CAT-A', 1, 1);
  PERFORM pg_temp.mk_item(p, 'S8', 'CAT-C', 8, 1);
  PERFORM pg_temp.mk_cat(p, 'CAT-D', 12, 'D', 6);           -- 15 renglones <= 60
  pv := traslados_previsualizar_cola(g, 'ana', 2, 60);
  r := traslados_reclamar(g, 'ana', 2, 40, false, 60);
  PERFORM pg_temp.chk('O7 pequeño con cupo 2: reclama las 15 y respeta el orden en la vista previa',
    (r->>'pequeno')::boolean AND (r->>'nuevas_unidades')::int = 15 AND pg_temp.n_de(g, 'ana') = 15
    AND jsonb_array_length(pv->'unidades') = 15
    AND pg_temp.en_orden(pv->'unidades') LIKE 'S1,S3,D%S8');
  m := pg_temp.err(format('SELECT traslados_reclamar(%L, ''beto'', 2, 40, false, 60)', g));
  PERFORM pg_temp.chk('O7 otro usuario: TRASLADOS_PEQUENO_ASIGNADO', m LIKE 'TRASLADOS_PEQUENO_ASIGNADO|ana%');
END $$;

-- ─── O8: repartir roba lo más prioritario del donante ───────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; robadas text;
BEGIN
  g := pg_temp.mk_grupo('O8'); p := pg_temp.mk_parte(g);
  -- 20 unidades de ana, todas sin tocar; categorías mezcladas (antes mandaba la categoría).
  FOR k IN 1..5  LOOP PERFORM pg_temp.mk_item(p, 'P' || lpad(k::text, 2, '0'), 'CAT-X', 1, 1, 'ana'); END LOOP;
  FOR k IN 6..10 LOOP PERFORM pg_temp.mk_item(p, 'P' || lpad(k::text, 2, '0'), 'CAT-Y', 2, 1, 'ana'); END LOOP;
  FOR k IN 11..20 LOOP PERFORM pg_temp.mk_item(p, 'P' || lpad(k::text, 2, '0'), 'CAT-X', 8, 1, 'ana'); END LOOP;
  PERFORM pg_temp.mk_ses(g, 'ana', 40);
  r := traslados_repartir(g, 'carla', 40, 40, 10, 0);
  SELECT string_agg(i.codigo_item, ',' ORDER BY i.codigo_item) INTO robadas
    FROM traslados_items i WHERE i.despacho_id = p AND lower(i.asignado_a) = 'carla';
  PERFORM pg_temp.chk('O8 repartir roba la mitad (10) del donante ana',
    (r->>'robados')::int = 10 AND (r->>'donante') = 'ana');
  PERFORM pg_temp.chk('O8 carla recibe P01..P10 (buckets 1 y 2 de categorías distintas), no los de bucket 8',
    robadas = 'P01,P02,P03,P04,P05,P06,P07,P08,P09,P10');
  PERFORM pg_temp.chk('O8 ana conserva P11..P20 (lo menos prioritario)',
    (SELECT COUNT(*) FROM traslados_items i WHERE i.despacho_id = p AND lower(i.asignado_a) = 'ana'
        AND i.codigo_item >= 'P11') = 10);

  -- Dentro del mismo bucket: consumo DESC y luego código natural.
  g := pg_temp.mk_grupo('O8B'); p := pg_temp.mk_parte(g);
  FOR k IN 1..12 LOOP
    PERFORM pg_temp.mk_item(p, 'Q' || k::text, 'CAT-' || (k % 3), 4, k, 'ana');   -- consumo = k
  END LOOP;
  PERFORM pg_temp.mk_ses(g, 'ana', 40);
  r := traslados_repartir(g, 'carla', 40, 40, 10, 0);     -- mitad de 12 = 6
  SELECT string_agg(i.codigo_item, ',' ORDER BY i.codigo_item) INTO robadas
    FROM traslados_items i WHERE i.despacho_id = p AND lower(i.asignado_a) = 'carla';
  PERFORM pg_temp.chk('O8 mismo bucket: carla recibe los 6 de mayor consumo (Q7..Q12)',
    (r->>'robados')::int = 6 AND robadas = 'Q10,Q11,Q12,Q7,Q8,Q9');
END $$;

-- ─── O9: permisos y definiciones ────────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY['traslados_clave_codigo(text)', 'traslados_cola_orden(uuid,text)',
                           'traslados_repartir(uuid,text,integer,integer,integer,integer)'] LOOP
    PERFORM pg_temp.chk('O9 anon NO ejecuta ' || f, NOT has_function_privilege('anon', f, 'EXECUTE'));
    PERFORM pg_temp.chk('O9 authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f, 'EXECUTE'));
    PERFORM pg_temp.chk('O9 service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f, 'EXECUTE'));
  END LOOP;
  d := pg_get_functiondef('traslados_cola_orden(uuid,text)'::regprocedure);
  PERFORM pg_temp.chk('O9 orden: SECURITY DEFINER, search_path, sin categorías',
    d ~ 'SECURITY DEFINER' AND d ~ 'search_path' AND d !~ 'categorias' AND d !~ 'duenios' AND d ~ 'traslados_clave_codigo');
  PERFORM pg_temp.chk('O9 orden sigue STABLE',
    (SELECT provolatile FROM pg_proc WHERE oid = 'traslados_cola_orden(uuid,text)'::regprocedure) = 's');
  d := pg_get_functiondef('traslados_repartir(uuid,text,integer,integer,integer,integer)'::regprocedure);
  PERFORM pg_temp.chk('O9 repartir: lock del grupo, lock_timeout y sin categorías',
    d ~ 'pg_advisory_xact_lock' AND d ~ 'lock_timeout' AND d !~ 'empezada' AND d !~ 'urgencia');
  PERFORM pg_temp.chk('O9 una sola firma de orden y de repartir',
    (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname IN ('traslados_cola_orden', 'traslados_repartir')) = 2);
  PERFORM pg_temp.chk('O9 clave natural: A2 < A10 y 007 = 7',
    traslados_clave_codigo('A2') COLLATE "C" < traslados_clave_codigo('A10') COLLATE "C"
    AND traslados_clave_codigo('007') = traslados_clave_codigo('7'));
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '068_orden_estricto_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'068_orden_estricto_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
