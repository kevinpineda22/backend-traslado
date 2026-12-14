-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/059_reprogramar_parte.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047 a la 058 y la 059.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios ficticios) dentro de una transacción y
-- compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último bloque lanza
-- SIEMPRE un error controlado "059_reprogramar_parte_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   1. Destino = OTRO grupo abierto de la ruta (el origen cerrado no se reabre): parte nueva en ese
--      grupo, parte_num = mayor + 1, parte_de = origen, copia limpia (fusión, presentaciones,
--      sugerido), orígenes intactos salvo la marca, y la cola del destino la entrega.
--   2. Vista previa: destino, reabre, renglones, muestra ordenada y bandera ya_en_destino (duplicados).
--   3. Sin grupo abierto en la ruta: se reabre el grupo origen. Origen abierto: mismo grupo.
--   4. Exclusiones: parte inactiva, Rechazado, parte en recolección, congelada, renglones recolectados.
--   5. Idempotencia: segundo llamado -> NADA_QUE_REPROGRAMAR; la marca persiste sin la parte nueva.
--   6. Re-reprogramar la parte nueva tras «Cerrar traslado».
--   7. Errores y permisos / definición (las funciones de la 058 ya no existen).
--
-- LÍMITE: una sola sesión no prueba la CONCURRENCIA real (los locks de transacción son
-- re-entrantes) ni la carrera de reapertura (23505).
--
-- SEGURIDAD PARA PRODUCCIÓN: este archivo NO ejecuta DDL ni locks sobre tablas existentes (ni
-- ALTER, LOCK TABLE, TRUNCATE, DROP ni CREATE INDEX): solo crea objetos temporales (pg_temp) e
-- inserta/actualiza filas de prueba dentro de la transacción, que termina en ROLLBACK.
-- ---------------------------------------------------------------------------

BEGIN;

CREATE TEMP TABLE _res (n serial PRIMARY KEY, nombre text NOT NULL, ok boolean NOT NULL);
CREATE TEMP TABLE _ids (k text PRIMARY KEY, v text NOT NULL);

CREATE FUNCTION pg_temp.chk(p_nombre text, p_cond boolean) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO _res (nombre, ok) VALUES (p_nombre, COALESCE(p_cond, false));
$$;

CREATE FUNCTION pg_temp.mk_grupo(p_k text, p_estado text DEFAULT 'cerrado') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  -- Un solo grupo abierto por ruta: cada escenario usa un destino propio.
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', 'TST-' || p_k, p_estado) RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_parte(p_grupo uuid, p_k text, p_num int, p_estado text,
                                 p_inactivo boolean DEFAULT false) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, inactivo, parte_num)
  VALUES ('llano', 'TST-O', 'TST-' || p_k, p_estado, p_grupo, now() - interval '1 day', p_inactivo, p_num)
  RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_cant numeric, p_motivo text DEFAULT 'cerrado_sin_recolectar',
                                p_um text DEFAULT 'UND', p_despachador numeric DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, descripcion, unidad_medida, factor, categoria, bucket,
                               consumo_destino, cantidad_admin, motivo, cantidad_despachador)
  VALUES (p_desp, p_codigo, 'Desc ' || p_codigo, p_um, 1, 'CAT', 5, 2, p_cant, p_motivo, p_despachador)
  RETURNING id INTO v;
  RETURN v;
END $$;

/** Mensaje de error (o 'sin error') al ejecutar una sentencia: no aborta la transacción. */
CREATE FUNCTION pg_temp.err(p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN 'sin error';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLERRM;
END $$;

/** Veredicto de reprogramar: 'OK' o el código sin el prefijo TRASLADOS_. */
CREATE FUNCTION pg_temp.repro(p_parte uuid, p_admin text DEFAULT 'adm') RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM traslados_reprogramar_parte(p_parte, p_admin);
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

-- ─── 1 y 2. Destino = OTRO grupo abierto de la ruta ─────────────────────────

DO $$
DECLARE
  ga uuid; gb uuid; pa uuid; pin uuid; pr uuid; pp uuid; pc uuid; pb uuid;
  a1 uuid; a2 uuid; a3 uuid; a4 uuid; i1 uuid; r1 uuid; p1 uuid; c1 uuid;
  cnt jsonb; r jsonb; nueva uuid; s jsonb;
BEGIN
  ga := pg_temp.mk_grupo('R1', 'cerrado');                          -- origen (cerrado)
  INSERT INTO traslados_grupos (flujo, origen, destino, estado) VALUES ('llano', 'TST-O', 'TST-R1', 'abierto') RETURNING id INTO gb;
  pa := pg_temp.mk_parte(ga, 'R1', 17, 'Auditado');                 -- la parte a reprogramar
  pin := pg_temp.mk_parte(ga, 'R1', 16, 'Auditado', true);           -- inactiva: excluida
  pr := pg_temp.mk_parte(ga, 'R1', 15, 'Rechazado');                -- Rechazado: excluida
  pp := pg_temp.mk_parte(ga, 'R1', 14, 'En_recoleccion');           -- en recolección: excluida
  pc := pg_temp.mk_parte(ga, 'R1', 13, 'En_recoleccion', true);     -- congelada: excluida
  pb := pg_temp.mk_parte(gb, 'R1', 3, 'En_recoleccion');            -- parte VIVA del destino (parte_num 3)

  a1 := pg_temp.mk_item(pa, 'X1', 4);                               -- cerrado, se fusiona con a4
  a2 := pg_temp.mk_item(pa, 'X2', 7);                               -- cerrado; X2 ya está en el destino
  a3 := pg_temp.mk_item(pa, 'X3', 9, NULL, 'UND', 9);               -- recolectado: no elegible
  a4 := pg_temp.mk_item(pa, 'X1', 6);                               -- mismo (codigo, UM): se fusiona
  PERFORM pg_temp.mk_item(pa, 'X1', 2, 'cerrado_sin_recolectar', 'P25'); -- otra presentación: separada
  i1 := pg_temp.mk_item(pin, 'X4', 5);
  r1 := pg_temp.mk_item(pr, 'X5', 5);
  p1 := pg_temp.mk_item(pp, 'X6', 5);
  c1 := pg_temp.mk_item(pc, 'X7', 5);
  PERFORM pg_temp.mk_item(pb, 'X2', 1, NULL, 'UND');                -- X2 ya vive en el destino
  UPDATE traslados_items SET sugerido = 3 WHERE id IN (a1, a4);

  cnt := traslados_reprogramar_parte_conteo(pa);
  PERFORM pg_temp.chk('conteo: 4 renglones origen, 3 tras fusionar',
    (cnt->>'renglones_origen')::int = 4 AND (cnt->>'renglones')::int = 3);
  PERFORM pg_temp.chk('conteo: destino es OTRO grupo abierto y no reabre',
    (cnt->>'grupo_destino_id')::uuid = gb AND (cnt->>'grupo_origen_id')::uuid = ga
    AND NOT (cnt->>'mismo_grupo')::boolean AND NOT (cnt->>'reabre_grupo')::boolean
    AND (cnt->>'parte_num_bd')::int = 17 AND (cnt->>'parte_origen_id')::uuid = pa AND cnt->>'parte_estado' = 'Auditado');
  PERFORM pg_temp.chk('conteo: muestra ordenada por código y bandera ya_en_destino solo en X2',
    (SELECT array_agg(m->>'codigo_item' ORDER BY ord) = ARRAY['X1','X1','X1','X2']
        AND bool_and(((m->>'ya_en_destino')::boolean) = (m->>'codigo_item' = 'X2'))
       FROM jsonb_array_elements(cnt->'muestra') WITH ORDINALITY t(m, ord))
    AND (cnt->>'duplicados_en_destino')::int = 1);
  PERFORM pg_temp.chk('conteo: no escribe (nada marcado, grupos sin cambios)',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE reprogramado_en IS NOT NULL AND despacho_id = pa)
    AND (SELECT estado FROM traslados_grupos WHERE id = ga) = 'cerrado'
    AND (SELECT COUNT(*) FROM traslados_despachos WHERE grupo_id = gb) = 1);

  r := traslados_reprogramar_parte(pa, '  adm@x.com ');
  nueva := (r->>'despacho_id')::uuid;
  INSERT INTO _ids VALUES ('ga', ga::text), ('gb', gb::text), ('pa', pa::text), ('nueva', nueva::text), ('pin', pin::text), ('pr', pr::text);

  PERFORM pg_temp.chk('respuesta: 3 renglones de 4, parte_num 4 (mayor del destino 3 + 1), grupo destino, sin reabrir',
    (r->>'renglones')::int = 3 AND (r->>'renglones_origen')::int = 4 AND (r->>'parte_num_bd')::int = 4
    AND (r->>'grupo_destino_id')::uuid = gb AND (r->>'grupo_origen_id')::uuid = ga
    AND NOT (r->>'mismo_grupo')::boolean AND NOT (r->>'grupo_reabierto')::boolean
    AND (r->>'parte_origen_id')::uuid = pa AND (r->>'parte_origen_num_bd')::int = 17);
  PERFORM pg_temp.chk('parte nueva: Creado, en el grupo destino, sin dueño, activa, parte_de = origen, con admin y fecha',
    (SELECT estado = 'Creado' AND grupo_id = gb AND despachador_id IS NULL AND inactivo IS NOT TRUE
            AND parte_num = 4 AND parte_de = pa AND reprogramado_por = 'adm@x.com' AND reprogramado_at IS NOT NULL
            AND origen = 'TST-O' AND destino = 'TST-R1' AND flujo = 'llano'
       FROM traslados_despachos WHERE id = nueva));
  PERFORM pg_temp.chk('el grupo origen sigue cerrado y el destino sigue abierto',
    (SELECT estado = 'cerrado' FROM traslados_grupos WHERE id = ga)
    AND (SELECT estado = 'abierto' FROM traslados_grupos WHERE id = gb));
  PERFORM pg_temp.chk('fusión: X1/UND suma cantidad 4 + 6 = 10 y sugerido 3 + 3 = 6 en un solo renglón',
    (SELECT COUNT(*) = 1 AND MAX(cantidad_admin) = 10 AND MAX(sugerido) = 6 FROM traslados_items
      WHERE despacho_id = nueva AND codigo_item = 'X1' AND unidad_medida = 'UND'));
  PERFORM pg_temp.chk('presentación distinta (P25) queda separada con su cantidad',
    (SELECT COUNT(*) = 1 AND MAX(cantidad_admin) = 2 FROM traslados_items
      WHERE despacho_id = nueva AND codigo_item = 'X1' AND unidad_medida = 'P25'));
  PERFORM pg_temp.chk('X2 copiado con cantidad_admin original y foto del catálogo',
    (SELECT cantidad_admin = 7 AND descripcion = 'Desc X2' AND categoria = 'CAT' AND bucket = 5 AND consumo_destino = 2
       FROM traslados_items WHERE despacho_id = nueva AND codigo_item = 'X2'));
  PERFORM pg_temp.chk('nuevos renglones: sin tocar (sin motivo, dueño, conteos, flags SIESA ni marca)',
    (SELECT COUNT(*) = 3 AND bool_and(motivo IS NULL AND asignado_a IS NULL AND asignado_at IS NULL
                AND cantidad_despachador IS NULL AND cantidad_suelta IS NULL AND recolectado_por IS NULL
                AND agotado IS NOT TRUE AND siesa_omitido IS NOT TRUE AND reprogramado_en IS NULL
                AND traslados_item_sin_tocar(cantidad_despachador, motivo, agotado))
       FROM traslados_items WHERE despacho_id = nueva));
  PERFORM pg_temp.chk('orígenes elegibles: intactos (motivo y parte) y marcados con la parte nueva',
    (SELECT COUNT(*) = 4 AND bool_and(motivo = 'cerrado_sin_recolectar' AND despacho_id = pa
                AND reprogramado_en = nueva AND reprogramado_at IS NOT NULL)
       FROM traslados_items WHERE despacho_id = pa AND motivo = 'cerrado_sin_recolectar'));
  PERFORM pg_temp.chk('exclusiones: recolectado, inactiva, Rechazado, en recolección y congelada sin marca ni copia',
    (SELECT COUNT(*) = 5 AND bool_and(reprogramado_en IS NULL) FROM traslados_items WHERE id IN (a3, i1, r1, p1, c1))
    AND NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = nueva AND codigo_item IN ('X3', 'X4', 'X5', 'X6', 'X7')));

  -- La cola del grupo destino entrega los renglones de la parte nueva.
  s := traslados_reclamar(gb, 'ana@x.com', 100, 40, false);
  PERFORM pg_temp.chk('cola: reclamar en el destino entrega los 3 renglones de la parte nueva',
    (SELECT COUNT(*) = 3 FROM traslados_items WHERE despacho_id = nueva AND asignado_a = 'ana@x.com'));
  PERFORM pg_temp.chk('cola: la parte origen no se toca al reclamar',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = pa AND (asignado_a IS NOT NULL OR motivo IS DISTINCT FROM 'cerrado_sin_recolectar') AND id <> a3));
END $$;

-- ─── 4 y 5. Exclusiones por parte, idempotencia y marca persistente ─────────

DO $$
DECLARE pa uuid := (SELECT v::uuid FROM _ids WHERE k = 'pa'); nueva uuid := (SELECT v::uuid FROM _ids WHERE k = 'nueva');
        pin uuid := (SELECT v::uuid FROM _ids WHERE k = 'pin'); pr uuid := (SELECT v::uuid FROM _ids WHERE k = 'pr');
        gb uuid := (SELECT v::uuid FROM _ids WHERE k = 'gb'); antes int;
BEGIN
  PERFORM pg_temp.chk('parte inactiva: NADA_QUE_REPROGRAMAR', pg_temp.repro(pin) = 'NADA_QUE_REPROGRAMAR');
  PERFORM pg_temp.chk('parte Rechazado: NADA_QUE_REPROGRAMAR', pg_temp.repro(pr) = 'NADA_QUE_REPROGRAMAR');
  PERFORM pg_temp.chk('conteo de inactiva y de Rechazado: 0 elegibles',
    (traslados_reprogramar_parte_conteo(pin)->>'renglones_origen')::int = 0
    AND (traslados_reprogramar_parte_conteo(pr)->>'renglones_origen')::int = 0);

  SELECT COUNT(*) INTO antes FROM traslados_despachos WHERE grupo_id = gb;
  PERFORM pg_temp.chk('segundo llamado: NADA_QUE_REPROGRAMAR', pg_temp.repro(pa) = 'NADA_QUE_REPROGRAMAR');
  PERFORM pg_temp.chk('segundo llamado: no crea otra parte', (SELECT COUNT(*) FROM traslados_despachos WHERE grupo_id = gb) = antes);
  PERFORM pg_temp.chk('conteo tras reprogramar: 0 elegibles',
    (traslados_reprogramar_parte_conteo(pa)->>'renglones')::int = 0);

  -- La parte nueva se borra (cerrar el grupo la elimina si queda vacía): la marca NO se pierde.
  DELETE FROM traslados_items WHERE despacho_id = nueva;
  DELETE FROM traslados_despachos WHERE id = nueva;
  PERFORM pg_temp.chk('la marca persiste sin la parte nueva (sin FK) y no se vuelve a copiar',
    (SELECT COUNT(*) = 4 FROM traslados_items WHERE despacho_id = pa AND reprogramado_en = nueva)
    AND pg_temp.repro(pa) = 'NADA_QUE_REPROGRAMAR');
END $$;

-- ─── 3. Sin grupo abierto: se reabre el origen; origen abierto: mismo grupo ─

DO $$
DECLARE g uuid; p uuid; r jsonb; g2 uuid; p2 uuid; r2 jsonb;
BEGIN
  g := pg_temp.mk_grupo('R2', 'cerrado'); p := pg_temp.mk_parte(g, 'R2', 5, 'Pendiente_carga');
  PERFORM pg_temp.mk_item(p, 'Y1', 3); PERFORM pg_temp.mk_item(p, 'Y2', 5);
  PERFORM pg_temp.chk('conteo sin grupo abierto: destino = origen y reabre',
    (traslados_reprogramar_parte_conteo(p)->>'mismo_grupo')::boolean
    AND (traslados_reprogramar_parte_conteo(p)->>'reabre_grupo')::boolean);
  r := traslados_reprogramar_parte(p, 'adm');
  PERFORM pg_temp.chk('sin grupo abierto: reabre el origen (abierto, cerrado_at nulo) y crea la parte en él',
    (r->>'grupo_reabierto')::boolean AND (r->>'mismo_grupo')::boolean AND (r->>'grupo_destino_id')::uuid = g
    AND (r->>'parte_num_bd')::int = 6
    AND (SELECT estado = 'abierto' AND cerrado_at IS NULL FROM traslados_grupos WHERE id = g)
    AND (SELECT grupo_id = g AND parte_de = p FROM traslados_despachos WHERE id = (r->>'despacho_id')::uuid));
  PERFORM pg_temp.chk('cola del grupo reabierto: reclamar entrega los 2 renglones',
    (traslados_reclamar(g, 'ana@x.com', 100, 40, false)->>'nuevos_renglones')::int = 2);

  -- Origen ya abierto: la parte nueva entra en el mismo grupo sin reabrir nada.
  g2 := pg_temp.mk_grupo('R3', 'abierto'); p2 := pg_temp.mk_parte(g2, 'R3', 1, 'Auditado');
  PERFORM pg_temp.mk_item(p2, 'Z1', 3);
  r2 := traslados_reprogramar_parte(p2, 'adm');
  PERFORM pg_temp.chk('origen abierto: mismo grupo, sin reapertura, parte_num 2',
    (r2->>'mismo_grupo')::boolean AND NOT (r2->>'grupo_reabierto')::boolean AND (r2->>'parte_num_bd')::int = 2);
END $$;

-- ─── 6. Re-reprogramar la parte nueva tras «Cerrar traslado» ────────────────

DO $$
DECLARE ga uuid; gb uuid; pa uuid; r1 jsonb; r2 jsonb; nueva uuid;
BEGIN
  ga := pg_temp.mk_grupo('R4', 'cerrado');
  INSERT INTO traslados_grupos (flujo, origen, destino, estado) VALUES ('llano', 'TST-O', 'TST-R4', 'abierto') RETURNING id INTO gb;
  pa := pg_temp.mk_parte(ga, 'R4', 1, 'Auditado');
  PERFORM pg_temp.mk_item(pa, 'V1', 4);
  r1 := traslados_reprogramar_parte(pa, 'adm');
  nueva := (r1->>'despacho_id')::uuid;
  PERFORM pg_temp.chk('re-reprogramar: mientras la parte nueva está en recolección no es elegible',
    pg_temp.repro(nueva) = 'NADA_QUE_REPROGRAMAR');
  -- Simula «Cerrar traslado» sobre la parte nueva: renglones sin recolectar y parte en Pendiente_carga.
  UPDATE traslados_items SET motivo = 'cerrado_sin_recolectar' WHERE despacho_id = nueva;
  UPDATE traslados_despachos SET estado = 'Pendiente_carga' WHERE id = nueva;
  r2 := traslados_reprogramar_parte(nueva, 'adm2');
  PERFORM pg_temp.chk('re-reprogramar: crea otra parte en el grupo abierto (parte_num +1, parte_de = la parte anterior)',
    (r2->>'parte_num_bd')::int = (r1->>'parte_num_bd')::int + 1 AND (r2->>'renglones')::int = 1
    AND (r2->>'grupo_destino_id')::uuid = gb AND (r2->>'despacho_id') <> (r1->>'despacho_id')
    AND (SELECT parte_de = nueva FROM traslados_despachos WHERE id = (r2->>'despacho_id')::uuid));
  PERFORM pg_temp.chk('re-reprogramar: la parte original no se vuelve a copiar',
    (SELECT COUNT(*) = 1 FROM traslados_items WHERE despacho_id = pa AND reprogramado_en = nueva)
    AND pg_temp.repro(pa) = 'NADA_QUE_REPROGRAMAR' AND pg_temp.repro(nueva) = 'NADA_QUE_REPROGRAMAR');
END $$;

-- ─── 7. Errores ─────────────────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; sg uuid;
BEGIN
  g := pg_temp.mk_grupo('R5', 'cerrado'); p := pg_temp.mk_parte(g, 'R5', 1, 'Auditado');
  PERFORM pg_temp.mk_item(p, 'E1', 1);
  PERFORM pg_temp.chk('error: admin vacío', pg_temp.repro(p, '  ') = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('error: admin NULL', pg_temp.repro(p, NULL) = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('error: parte NULL', pg_temp.repro(NULL) = 'PARTE_REQUERIDA');
  PERFORM pg_temp.chk('error: parte inexistente', pg_temp.repro(gen_random_uuid()) = 'PARTE_NO_EXISTE');
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, publicado_at, parte_num)
  VALUES ('llano', 'TST-O', 'TST-R5', 'Auditado', now(), 1) RETURNING id INTO sg;
  PERFORM pg_temp.chk('error: parte sin grupo', pg_temp.repro(sg) = 'PARTE_SIN_GRUPO');
  PERFORM pg_temp.chk('error: nada se escribió con los errores previos',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = p AND reprogramado_en IS NOT NULL)
    AND (SELECT estado FROM traslados_grupos WHERE id = g) = 'cerrado'
    AND (SELECT COUNT(*) = 1 FROM traslados_despachos WHERE grupo_id = g));

  g := pg_temp.mk_grupo('R6', 'cerrado'); p := pg_temp.mk_parte(g, 'R6', 1, 'Auditado');
  PERFORM pg_temp.chk('error: parte sin renglones cerrados -> NADA_QUE_REPROGRAMAR y el grupo sigue cerrado',
    pg_temp.repro(p) = 'NADA_QUE_REPROGRAMAR' AND (SELECT estado FROM traslados_grupos WHERE id = g) = 'cerrado');
END $$;

-- ─── 8. Permisos y definición ───────────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'traslados_reprogramar_parte(uuid,text)',
    'traslados_reprogramar_parte_conteo(uuid)']
  LOOP
    PERFORM pg_temp.chk('permisos: anon NO ejecuta ' || f, NOT has_function_privilege('anon', f, 'EXECUTE'));
    PERFORM pg_temp.chk('permisos: authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f, 'EXECUTE'));
    PERFORM pg_temp.chk('permisos: PUBLIC NO ejecuta ' || f,
      (SELECT p2.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p2.proacl) a WHERE a.grantee = 0)
         FROM pg_proc p2 WHERE p2.oid = f::regprocedure));
    PERFORM pg_temp.chk('permisos: service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f, 'EXECUTE'));
    d := pg_get_functiondef(f::regprocedure);
    PERFORM pg_temp.chk('definición: SECURITY DEFINER, search_path y lock_timeout en ' || f,
      d ~ 'SECURITY DEFINER' AND d ~ 'search_path' AND d ~ 'lock_timeout');
  END LOOP;

  PERFORM pg_temp.chk('definición: la creación toma los locks de grupo y el conteo no',
    pg_get_functiondef('traslados_reprogramar_parte(uuid,text)'::regprocedure) ~ 'pg_advisory_xact_lock'
    AND pg_get_functiondef('traslados_reprogramar_parte_conteo(uuid)'::regprocedure) !~ 'pg_advisory_xact_lock');
  PERFORM pg_temp.chk('definición: el conteo es STABLE',
    (SELECT provolatile = 's' FROM pg_proc WHERE oid = 'traslados_reprogramar_parte_conteo(uuid)'::regprocedure));
  PERFORM pg_temp.chk('las funciones por grupo de la 058 ya no existen',
    (SELECT COUNT(*) = 0 FROM pg_proc p3 JOIN pg_namespace n ON n.oid = p3.pronamespace
      WHERE n.nspname = 'public' AND p3.proname IN ('traslados_reprogramar_no_recolectado',
                                                    'traslados_reprogramar_no_recolectado_conteo')));
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '059_reprogramar_parte_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'059_reprogramar_parte_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
