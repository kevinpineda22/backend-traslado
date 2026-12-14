-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/058_reprogramar_no_recolectado.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047 a la 056 y la 058.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios ficticios) dentro de una transacción y
-- compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último bloque lanza
-- SIEMPRE un error controlado "058_reprogramar_no_recolectado_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   1. Elegibilidad: copia solo 'cerrado_sin_recolectar' sin reprogramar de partes que ya salieron
--      de la recolección y no están inactivas; ignora partes congeladas (reactivables), partes en
--      recolección y renglones recolectados.
--   2. Copia limpia: una sola parte nueva (Creado, parte_num = mayor + 1, mismo grupo, con el admin
--      y la fecha), renglones sin tocar, cantidad_admin original, fusión de iguales, presentaciones
--      distintas separadas; los orígenes quedan intactos salvo la marca.
--   3. Idempotencia: el segundo llamado da NADA_QUE_REPROGRAMAR y no crea nada; la marca persiste
--      aunque se borre la parte nueva.
--   4. Grupo cerrado: se reabre; con otro grupo abierto en la ruta se rechaza sin escribir.
--   5. La cola (traslados_reclamar) entrega los renglones de la parte nueva.
--   6. Conteo (vista previa) coincide con lo que se crea y no escribe.
--   7. Errores y permisos / definición.
--
-- LÍMITE: una sola sesión no prueba la CONCURRENCIA real (los locks de transacción son
-- re-entrantes).
--
-- SEGURIDAD PARA PRODUCCIÓN: este archivo NO ejecuta DDL ni locks sobre tablas existentes (ni
-- ALTER, LOCK TABLE, TRUNCATE, DROP ni CREATE INDEX): solo crea objetos temporales (pg_temp) e
-- inserta/actualiza filas de prueba dentro de la transacción, que termina en ROLLBACK.
-- ---------------------------------------------------------------------------

BEGIN;

CREATE TEMP TABLE _res (n serial PRIMARY KEY, nombre text NOT NULL, ok boolean NOT NULL);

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
CREATE FUNCTION pg_temp.repro(p_grupo uuid, p_admin text DEFAULT 'adm') RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM traslados_reprogramar_no_recolectado(p_grupo, p_admin);
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

CREATE TEMP TABLE _ids (k text PRIMARY KEY, v text NOT NULL);

-- ─── 1 y 2. Elegibilidad y copia limpia (grupo cerrado) ─────────────────────

DO $$
DECLARE
  g uuid; pa uuid; pb uuid; pc uuid; pd uuid;
  a1 uuid; a2 uuid; a3 uuid; b1 uuid; b2 uuid; c1 uuid; d1 uuid;
  cnt jsonb; r jsonb; nueva uuid;
BEGIN
  g  := pg_temp.mk_grupo('R1', 'cerrado');
  pa := pg_temp.mk_parte(g, 'R1', 1, 'Auditado');
  pb := pg_temp.mk_parte(g, 'R1', 2, 'Recibido_con_inconsistencia');
  pc := pg_temp.mk_parte(g, 'R1', 3, 'En_recoleccion', true);   -- congelada: aún reactivable
  pd := pg_temp.mk_parte(g, 'R1', 4, 'En_recoleccion');         -- todavía en recolección

  a1 := pg_temp.mk_item(pa, 'X1', 4);                           -- cerrado, se fusiona con b1
  a2 := pg_temp.mk_item(pa, 'X2', 7);                           -- cerrado, unico
  a3 := pg_temp.mk_item(pa, 'X3', 9, NULL, 'UND', 9);           -- recolectado: no es elegible
  b1 := pg_temp.mk_item(pb, 'X1', 6);                           -- mismo (codigo, UM): se fusiona
  b2 := pg_temp.mk_item(pb, 'X1', 2, 'cerrado_sin_recolectar', 'P25'); -- otra presentación: separada
  c1 := pg_temp.mk_item(pc, 'X4', 5);                           -- congelada: excluida
  d1 := pg_temp.mk_item(pd, 'X5', 5);                           -- en recolección: excluida

  UPDATE traslados_items SET sugerido = 3 WHERE id IN (a1, b1);

  cnt := traslados_reprogramar_no_recolectado_conteo(g);
  PERFORM pg_temp.chk('conteo: 4 renglones origen, 3 tras fusionar, 2 partes origen',
    (cnt->>'renglones_origen')::int = 4 AND (cnt->>'renglones')::int = 3
    AND jsonb_array_length(cnt->'partes_origen') = 2);
  PERFORM pg_temp.chk('conteo: grupo cerrado reabre y no está bloqueado',
    cnt->>'grupo_estado' = 'cerrado' AND (cnt->>'reabre_grupo')::boolean AND NOT (cnt->>'bloqueado_por_grupo_abierto')::boolean);
  PERFORM pg_temp.chk('conteo: no escribe (nada marcado, grupo sigue cerrado)',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE reprogramado_en IS NOT NULL AND despacho_id IN (pa, pb))
    AND (SELECT estado FROM traslados_grupos WHERE id = g) = 'cerrado');

  r := traslados_reprogramar_no_recolectado(g, '  adm@x.com ');
  nueva := (r->>'despacho_id')::uuid;
  INSERT INTO _ids VALUES ('g1', g::text), ('nueva1', nueva::text), ('pa', pa::text), ('pc', pc::text), ('pd', pd::text);

  PERFORM pg_temp.chk('respuesta: 3 renglones, 4 de origen, parte_num 5, grupo reabierto',
    (r->>'renglones')::int = 3 AND (r->>'renglones_origen')::int = 4 AND (r->>'parte_num')::int = 5
    AND (r->>'grupo_reabierto')::boolean AND jsonb_array_length(r->'partes_origen') = 2);
  PERFORM pg_temp.chk('parte nueva: Creado, mismo grupo, sin dueño, activa, con admin y fecha',
    (SELECT estado = 'Creado' AND grupo_id = g AND despachador_id IS NULL AND inactivo IS NOT TRUE
            AND parte_num = 5 AND reprogramado_por = 'adm@x.com' AND reprogramado_at IS NOT NULL
            AND parte_de IS NULL AND origen = 'TST-O' AND destino = 'TST-R1' AND flujo = 'llano'
       FROM traslados_despachos WHERE id = nueva));
  PERFORM pg_temp.chk('el grupo cerrado quedó abierto (cerrado_at nulo)',
    (SELECT estado = 'abierto' AND cerrado_at IS NULL FROM traslados_grupos WHERE id = g));
  PERFORM pg_temp.chk('fusión: X1/UND suma 4 + 6 = 10 en un solo renglón',
    (SELECT COUNT(*) = 1 AND MAX(cantidad_admin) = 10 FROM traslados_items
      WHERE despacho_id = nueva AND codigo_item = 'X1' AND unidad_medida = 'UND'));
  PERFORM pg_temp.chk('fusión: sugerido también se suma (3 + 3 = 6)',
    (SELECT sugerido = 6 FROM traslados_items WHERE despacho_id = nueva AND codigo_item = 'X1' AND unidad_medida = 'UND'));
  PERFORM pg_temp.chk('conteo: la muestra viene ordenada por parte y código',
    (SELECT array_agg(m->>'codigo_item' ORDER BY ord) = ARRAY['X1','X2','X1','X1']
       FROM jsonb_array_elements(cnt->'muestra') WITH ORDINALITY t(m, ord)));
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
  PERFORM pg_temp.chk('no se copian recolectados, congeladas ni partes en recolección',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = nueva AND codigo_item IN ('X3', 'X4', 'X5')));
  PERFORM pg_temp.chk('orígenes elegibles: intactos (motivo y parte) y marcados con la parte nueva',
    (SELECT COUNT(*) = 4 AND bool_and(motivo = 'cerrado_sin_recolectar' AND despacho_id IN (pa, pb)
                AND reprogramado_en = nueva AND reprogramado_at IS NOT NULL)
       FROM traslados_items WHERE id IN (a1, a2, b1, b2)));
  PERFORM pg_temp.chk('no elegibles: sin marca (recolectado, congelada, en recolección)',
    (SELECT COUNT(*) = 3 AND bool_and(reprogramado_en IS NULL) FROM traslados_items WHERE id IN (a3, c1, d1)));
END $$;

-- ─── 3. Idempotencia y persistencia de la marca ─────────────────────────────

DO $$
DECLARE g uuid := (SELECT v::uuid FROM _ids WHERE k = 'g1'); nueva uuid := (SELECT v::uuid FROM _ids WHERE k = 'nueva1');
        antes int; marcados int;
BEGIN
  SELECT COUNT(*) INTO antes FROM traslados_despachos WHERE grupo_id = g;
  PERFORM pg_temp.chk('segundo llamado: NADA_QUE_REPROGRAMAR', pg_temp.repro(g) = 'NADA_QUE_REPROGRAMAR');
  PERFORM pg_temp.chk('segundo llamado: no crea otra parte', (SELECT COUNT(*) FROM traslados_despachos WHERE grupo_id = g) = antes);
  PERFORM pg_temp.chk('conteo tras reprogramar: 0 elegibles',
    (traslados_reprogramar_no_recolectado_conteo(g)->>'renglones')::int = 0);

  -- La parte nueva se borra (cerrar el grupo la elimina si queda vacía): la marca NO se pierde.
  DELETE FROM traslados_items WHERE despacho_id = nueva;
  DELETE FROM traslados_despachos WHERE id = nueva;
  SELECT COUNT(*) INTO marcados FROM traslados_items WHERE reprogramado_en = nueva;
  PERFORM pg_temp.chk('la marca persiste sin la parte nueva (sin FK): 4 orígenes siguen marcados', marcados = 4);
  PERFORM pg_temp.chk('...y por eso no se vuelven a copiar', pg_temp.repro(g) = 'NADA_QUE_REPROGRAMAR');
END $$;

-- ─── 4. Grupo abierto, conflicto al reabrir ─────────────────────────────────

DO $$
DECLARE g uuid; p uuid; g2 uuid; r jsonb;
BEGIN
  -- Grupo ya abierto: no cambia su estado y no informa reapertura.
  g := pg_temp.mk_grupo('R2', 'abierto'); p := pg_temp.mk_parte(g, 'R2', 1, 'Pendiente_carga');
  PERFORM pg_temp.mk_item(p, 'Y1', 3);
  r := traslados_reprogramar_no_recolectado(g, 'adm');
  PERFORM pg_temp.chk('grupo abierto: crea la parte sin reabrir nada',
    NOT (r->>'grupo_reabierto')::boolean AND (r->>'parte_num')::int = 2
    AND (SELECT estado FROM traslados_grupos WHERE id = g) = 'abierto');

  -- Grupo cerrado con OTRO abierto en la misma ruta: se rechaza sin escribir.
  g := pg_temp.mk_grupo('R3', 'cerrado'); p := pg_temp.mk_parte(g, 'R3', 1, 'Auditado');
  PERFORM pg_temp.mk_item(p, 'Z1', 3);
  INSERT INTO traslados_grupos (flujo, origen, destino, estado) VALUES ('llano', 'TST-O', 'TST-R3', 'abierto') RETURNING id INTO g2;
  PERFORM pg_temp.chk('conteo: avisa que otro grupo abierto bloquea la reapertura',
    (traslados_reprogramar_no_recolectado_conteo(g)->>'bloqueado_por_grupo_abierto')::boolean);
  PERFORM pg_temp.chk('conflicto: GRUPO_REABRIR_CONFLICTO', pg_temp.repro(g) = 'GRUPO_REABRIR_CONFLICTO');
  PERFORM pg_temp.chk('conflicto: no se escribió nada (grupo cerrado, sin parte nueva, sin marca)',
    (SELECT estado = 'cerrado' FROM traslados_grupos WHERE id = g)
    AND (SELECT COUNT(*) = 1 FROM traslados_despachos WHERE grupo_id = g)
    AND NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = p AND reprogramado_en IS NOT NULL));
END $$;

-- ─── 5. La cola entrega los renglones de la parte nueva ─────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; s jsonb; nueva uuid;
BEGIN
  g := pg_temp.mk_grupo('R4', 'cerrado'); p := pg_temp.mk_parte(g, 'R4', 1, 'Auditado');
  PERFORM pg_temp.mk_item(p, 'Q1', 3); PERFORM pg_temp.mk_item(p, 'Q2', 5);
  r := traslados_reprogramar_no_recolectado(g, 'adm');
  nueva := (r->>'despacho_id')::uuid;
  s := traslados_reclamar(g, 'ana@x.com', 100, 40, false);
  PERFORM pg_temp.chk('cola: reclamar entrega los 2 renglones de la parte nueva',
    (s->>'nuevos_renglones')::int = 2
    AND (SELECT COUNT(*) = 2 FROM traslados_items WHERE despacho_id = nueva AND asignado_a = 'ana@x.com'));
  PERFORM pg_temp.chk('cola: la parte origen no se toca al reclamar',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = p AND (asignado_a IS NOT NULL OR motivo IS DISTINCT FROM 'cerrado_sin_recolectar')));
END $$;

-- ─── 5b. Re-reprogramar y partes excluidas ──────────────────────────────────

DO $$
DECLARE g uuid; p uuid; pr uuid; r1 jsonb; r2 jsonb; nueva uuid;
BEGIN
  -- Rechazado nunca es elegible (la mercancía no se recibió como entrega válida).
  g := pg_temp.mk_grupo('R7', 'cerrado');
  pr := pg_temp.mk_parte(g, 'R7', 1, 'Rechazado');
  PERFORM pg_temp.mk_item(pr, 'W1', 3);
  PERFORM pg_temp.chk('Rechazado: conteo 0 y crear -> NADA_QUE_REPROGRAMAR',
    (traslados_reprogramar_no_recolectado_conteo(g)->>'renglones_origen')::int = 0
    AND pg_temp.repro(g) = 'NADA_QUE_REPROGRAMAR');

  -- Re-reprogramar (intencional): la parte nueva se cierra con sobrantes y se reprograma otra vez.
  g := pg_temp.mk_grupo('R8', 'cerrado'); p := pg_temp.mk_parte(g, 'R8', 1, 'Auditado');
  PERFORM pg_temp.mk_item(p, 'V1', 4);
  r1 := traslados_reprogramar_no_recolectado(g, 'adm');
  nueva := (r1->>'despacho_id')::uuid;
  PERFORM pg_temp.chk('re-reprogramar: antes de salir de recolección la parte nueva no es elegible',
    pg_temp.repro(g) = 'NADA_QUE_REPROGRAMAR');
  -- Simula «Cerrar traslado» sobre la parte nueva: renglones sin recolectar y parte en Pendiente_carga.
  UPDATE traslados_items SET motivo = 'cerrado_sin_recolectar' WHERE despacho_id = nueva;
  UPDATE traslados_despachos SET estado = 'Pendiente_carga' WHERE id = nueva;
  r2 := traslados_reprogramar_no_recolectado(g, 'adm2');
  PERFORM pg_temp.chk('re-reprogramar: crea otra parte (parte_num +1) solo con lo nuevo',
    (r2->>'parte_num')::int = (r1->>'parte_num')::int + 1 AND (r2->>'renglones')::int = 1
    AND (r2->>'despacho_id') <> (r1->>'despacho_id')
    AND (SELECT COUNT(*) = 1 FROM traslados_items WHERE despacho_id = (r2->>'despacho_id')::uuid AND codigo_item = 'V1'));
  PERFORM pg_temp.chk('re-reprogramar: la primera parte origen no se vuelve a copiar',
    (SELECT COUNT(*) = 1 FROM traslados_items WHERE despacho_id = p AND reprogramado_en = nueva)
    AND pg_temp.repro(g) = 'NADA_QUE_REPROGRAMAR');
END $$;

-- ─── 6. Errores ─────────────────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('R5', 'cerrado'); p := pg_temp.mk_parte(g, 'R5', 1, 'Auditado');
  PERFORM pg_temp.mk_item(p, 'E1', 1);
  PERFORM pg_temp.chk('error: admin vacío', pg_temp.repro(g, '  ') = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('error: admin NULL', pg_temp.repro(g, NULL) = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('error: grupo NULL', pg_temp.repro(NULL) = 'GRUPO_REQUERIDO');
  PERFORM pg_temp.chk('error: grupo inexistente', pg_temp.repro(gen_random_uuid()) = 'GRUPO_NO_EXISTE');
  PERFORM pg_temp.chk('error: nada se escribió con los errores previos',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = p AND reprogramado_en IS NOT NULL)
    AND (SELECT estado FROM traslados_grupos WHERE id = g) = 'cerrado');

  g := pg_temp.mk_grupo('R6', 'cerrado');
  PERFORM pg_temp.chk('error: grupo sin renglones cerrados -> NADA_QUE_REPROGRAMAR y sigue cerrado',
    pg_temp.repro(g) = 'NADA_QUE_REPROGRAMAR' AND (SELECT estado FROM traslados_grupos WHERE id = g) = 'cerrado');
END $$;

-- ─── 7. Permisos y definición ───────────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'traslados_reprogramar_no_recolectado(uuid,text)',
    'traslados_reprogramar_no_recolectado_conteo(uuid)']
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

  PERFORM pg_temp.chk('definición: la creación toma el lock del grupo y el conteo no',
    pg_get_functiondef('traslados_reprogramar_no_recolectado(uuid,text)'::regprocedure) ~ 'pg_advisory_xact_lock'
    AND pg_get_functiondef('traslados_reprogramar_no_recolectado_conteo(uuid)'::regprocedure) !~ 'pg_advisory_xact_lock');
  PERFORM pg_temp.chk('definición: el conteo es STABLE',
    (SELECT provolatile = 's' FROM pg_proc WHERE oid = 'traslados_reprogramar_no_recolectado_conteo(uuid)'::regprocedure));
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '058_reprogramar_no_recolectado_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'058_reprogramar_no_recolectado_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
