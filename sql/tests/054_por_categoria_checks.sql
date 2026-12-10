-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/054_priorizacion_por_categoria.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047, la 049, la 053 y la 054.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios ficticios) dentro de una transacción y
-- compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último bloque lanza
-- SIEMPRE un error controlado "054_por_categoria_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   C1. Una tanda llena con la categoría más urgente y completa con la siguiente (no salta).
--   C2. La tanda siguiente sigue con SU categoría aunque aparezca otra más urgente.
--   C3. Prefiere una categoría libre antes que una que un compañero activo está trabajando.
--   C4. Unidad multi-presentación entera; "sin grupo" (NULL y '') es una categoría más.
--   C5. Liberar sin intercambio: lo sin tocar vuelve a la cola, nadie más pierde nada.
--   C6. Repartir pasa categorías enteras, primero las que el donante no empezó.
--   C7. Permisos y definición.
--
-- LÍMITE: una sola sesión no prueba la concurrencia real (los locks son re-entrantes).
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

CREATE FUNCTION pg_temp.mk_parte(p_grupo uuid) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, admin_id)
  VALUES ('llano', 'TST-O', (SELECT destino FROM traslados_grupos WHERE id = p_grupo), 'En_recoleccion',
          p_grupo, now() - interval '1 day', 'admin-prueba-054')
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

/** Productos (unidades) de una categoría asignados a un usuario. */
CREATE FUNCTION pg_temp.n_cat(p_grupo uuid, p_usuario text, p_cat text) RETURNS integer
LANGUAGE sql AS $$
  SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item)::integer
    FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo AND lower(i.asignado_a) IS NOT DISTINCT FROM lower(p_usuario)
     AND COALESCE(i.grupo, '') = p_cat
$$;

/** Cuántas categorías distintas tiene asignadas un usuario. */
CREATE FUNCTION pg_temp.n_cats_de(p_grupo uuid, p_usuario text) RETURNS integer
LANGUAGE sql AS $$
  SELECT COUNT(DISTINCT COALESCE(i.grupo, ''))::integer
    FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo AND lower(i.asignado_a) = lower(p_usuario)
$$;

-- ─── C1 y C2: llenar por categoría y seguir con la suya ─────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('C1'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 30, 'A', 1);              -- la más urgente
  PERFORM pg_temp.mk_cat(p, 'GRANOS', 45, 'G', 2);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 20, 'P', 6);

  r := traslados_reclamar(g, 'ana', 60, 60, false);
  PERFORM pg_temp.chk('C1 la tanda de 60 = ASEO entera (30) + 30 de GRANOS; nada de PAPEL',
    (r->>'nuevas_unidades')::int = 60 AND pg_temp.n_cat(g, 'ana', 'ASEO') = 30
    AND pg_temp.n_cat(g, 'ana', 'GRANOS') = 30 AND pg_temp.n_cat(g, 'ana', 'PAPEL') = 0);

  -- Aparece una categoría MÁS urgente (bucket 1) y ana termina su lista.
  PERFORM pg_temp.mk_cat(p, 'LACTEOS', 5, 'L', 1);
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND asignado_a = 'ana';

  r := traslados_reclamar(g, 'ana', 60, 15, true);
  PERFORM pg_temp.chk('C2 la tanda siguiente sigue con GRANOS (los 15 que faltaban) aunque LACTEOS sea mas urgente',
    (r->>'nuevas_unidades')::int = 15 AND pg_temp.n_cat(g, 'ana', 'GRANOS') = 45
    AND pg_temp.n_cat(g, 'ana', 'LACTEOS') = 0);

  r := traslados_reclamar(g, 'beto', 60, 60, false);
  PERFORM pg_temp.chk('C2 el que llega toma lo libre por urgencia: LACTEOS (5) y despues PAPEL (20)',
    (r->>'nuevas_unidades')::int = 25 AND pg_temp.n_cat(g, 'beto', 'LACTEOS') = 5
    AND pg_temp.n_cat(g, 'beto', 'PAPEL') = 20);
END $$;

-- ─── C3: libre antes que compartida ─────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('C3'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 100, 'A', 1);
  PERFORM pg_temp.mk_cat(p, 'GRANOS', 10, 'G', 6);

  r := traslados_reclamar(g, 'ana', 60, 60, false);
  PERFORM pg_temp.chk('C3 ana se lleva 60 de ASEO', pg_temp.n_cat(g, 'ana', 'ASEO') = 60);

  r := traslados_reclamar(g, 'beto', 20, 60, false);
  PERFORM pg_temp.chk('C3 beto (cupo 20) toma GRANOS entera (libre) y recien despues 10 de ASEO (la trabaja ana)',
    pg_temp.n_cat(g, 'beto', 'GRANOS') = 10 AND pg_temp.n_cat(g, 'beto', 'ASEO') = 10);
END $$;

-- ─── C4: unidad entera y "sin grupo" ────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('C4'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p, 'M1', 'GRANOS', 1); PERFORM pg_temp.mk_item(p, 'M1', 'GRANOS', 1, 1, NULL, NULL, 'KL');
  PERFORM pg_temp.mk_item(p, 'S1', NULL, 2); PERFORM pg_temp.mk_item(p, 'S2', '', 2);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 5, 'P', 3);

  r := traslados_reclamar(g, 'ana', 3, 60, false);
  PERFORM pg_temp.chk('C4 la multi-presentacion viaja entera y NULL / vacio forman una sola categoria',
    (r->>'nuevas_unidades')::int = 3 AND (r->>'nuevos_renglones')::int = 4
    AND pg_temp.n_cat(g, 'ana', 'GRANOS') = 1 AND pg_temp.n_cat(g, 'ana', '') = 2
    AND pg_temp.n_cat(g, 'ana', 'PAPEL') = 0);
END $$;

-- ─── C5: liberar sin intercambio ────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('C5'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana'); PERFORM pg_temp.mk_ses(g, 'beto');
  PERFORM pg_temp.mk_cat(p, 'ASEO', 10, 'A', 1, 1, 'ana');          -- lo urgente de ana
  PERFORM pg_temp.mk_item(p, 'AT', 'ASEO', 1, 1, 'ana', 4);          -- tocado: se queda
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 10, 'P', 9, 1, 'beto');         -- lo poco urgente de beto

  r := traslados_liberar(g, 'ana', 'jornada', NULL);
  PERFORM pg_temp.chk('C5 sin intercambio: intercambios 0 y beto conserva sus 10 de PAPEL',
    (r->>'intercambios')::int = 0 AND pg_temp.n_cat(g, 'beto', 'PAPEL') = 10 AND pg_temp.n_cat(g, 'beto', 'ASEO') = 0);
  PERFORM pg_temp.chk('C5 lo sin tocar vuelve a la cola (10) y lo tocado queda con ana',
    (r->>'a_cola')::int = 10 AND (r->>'conservados')::int = 1 AND pg_temp.n_cat(g, NULL, 'ASEO') = 10
    AND r->'sesion'->>'estado' = 'liberada');
END $$;

-- ─── C6: repartir por categorías enteras ────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('C6'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana', 60);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 20, 'A', 1, 1, 'ana');            -- no empezada, urgente
  PERFORM pg_temp.mk_cat(p, 'GRANOS', 10, 'G', 6, 1, 'ana');          -- no empezada, poco urgente
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 6, 'P', 9, 1, 'ana');            -- empezada (abajo)
  PERFORM pg_temp.mk_item(p, 'PT', 'PAPEL', 9, 1, 'ana', 3);

  r := traslados_repartir(g, 'beto', 60, 60, 10);
  -- 36 unidades sin tocar -> la mitad = 18: GRANOS entera (10) + 8 de ASEO; PAPEL (empezada) no.
  PERFORM pg_temp.chk('C6 pasa la mitad (18) por categorias enteras: GRANOS (10) y 8 de ASEO',
    (r->>'robados')::int = 18 AND pg_temp.n_cat(g, 'beto', 'GRANOS') = 10 AND pg_temp.n_cat(g, 'beto', 'ASEO') = 8);
  PERFORM pg_temp.chk('C6 la categoria que el donante ya empezo (PAPEL) se queda entera con el',
    pg_temp.n_cat(g, 'beto', 'PAPEL') = 0 AND pg_temp.n_cat(g, 'ana', 'PAPEL') = 7);
  PERFORM pg_temp.chk('C6 beto recibe a lo sumo 2 categorias', pg_temp.n_cats_de(g, 'beto') = 2);
END $$;

-- ─── C7: permisos y definición ──────────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY['traslados_reclamar(uuid,text,integer,integer,boolean)',
                           'traslados_liberar(uuid,text,text,text)',
                           'traslados_repartir(uuid,text,integer,integer,integer)'] LOOP
    PERFORM pg_temp.chk('permisos: anon NO ejecuta ' || f, NOT has_function_privilege('anon', f, 'EXECUTE'));
    PERFORM pg_temp.chk('permisos: authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f, 'EXECUTE'));
    PERFORM pg_temp.chk('permisos: service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f, 'EXECUTE'));
    d := pg_get_functiondef(f::regprocedure);
    PERFORM pg_temp.chk('definición: SECURITY DEFINER, search_path, lock_timeout y lock del grupo en ' || f,
      d ~ 'SECURITY DEFINER' AND d ~ 'search_path' AND d ~ 'lock_timeout' AND d ~ 'pg_advisory_xact_lock');
  END LOOP;
  PERFORM pg_temp.chk('definición: sin sobrecargas de las tres',
    (SELECT COUNT(*) FROM pg_proc p3 JOIN pg_namespace n ON n.oid = p3.pronamespace
      WHERE n.nspname = 'public'
        AND p3.proname IN ('traslados_reclamar', 'traslados_liberar', 'traslados_repartir')) = 3);
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '054_por_categoria_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'054_por_categoria_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
