-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/051_priorizacion_devolver_borrador.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047 y la 051 (no necesita la 049 ni la 050).
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios ficticios) dentro de una transacción y
-- compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último bloque lanza
-- SIEMPRE un error controlado "051_devolver_borrador_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   0. Guarda de instalación: existen la 047 (traslados_item_sin_tocar) y el índice único parcial
--      de Borrador de la 013 (idx_despachos_borrador_unico). El texto de la guarda lo ata el test
--      estático de JS (no se copia acá).
--   1. S1: unidad entera al Borrador EXISTENTE de la ruta; devuelve {movidos, borrador_id,
--      desajustes: []}; los campos se reinician como en el camino JS; la foto del renglón (bucket,
--      consumo, cantidad_admin) viaja intacta; no se crea un segundo Borrador; lo que ya había en
--      el Borrador no se toca; los renglones son los mismos ids (UPDATE, no copia); una parte
--      Creado también se devuelve.
--   2. S2: sin Borrador se crea EXACTAMENTE uno con la ruta y el admin de la parte.
--   3. S3: un despacho de la ruta ya publicado (estado Creado) no recibe renglones: se crea
--      otro Borrador.
--   4. S4: nada que mover (todo asignado / tocado / parte vacía) -> {0, null, []} y NO se crea
--      Borrador.
--   5. S5: renglón de un usuario activo, renglón tocado, agotado y unidad con una fila retenida
--      NO se mueven; una unidad multi-presentación libre se mueve ENTERA.
--   6. S7: parte inactiva o fuera de Creado / En_recoleccion = no-op {0, null, []}.
--   7. S8: asignado_a '' (regla X0) se trata como libre y se mueve.
--   8. Idempotencia, PARTE_NO_EXISTE, PARTE_OTRO_GRUPO, GRUPO_REQUERIDO.
--   9. Permisos y definición (SECURITY DEFINER, search_path, lock_timeout, lock del grupo, FOR UPDATE).
--
-- LÍMITE: una sola sesión no prueba la CONCURRENCIA real (los locks de transacción son
-- re-entrantes) ni TRASLADOS_BORRADOR_NO_DISPONIBLE (necesita perder 3 vueltas contra otro admin).
-- La prueba de dos pestañas está en el plan (S3-9): pestaña A hace
-- BEGIN; SELECT traslados_devolver_a_borrador(...) sin confirmar; la pestaña B (finalizar ese
-- mismo Borrador) se bloquea; al confirmar A, B re-evalúa estado = 'Borrador' y publica el Borrador
-- INCLUYENDO los renglones devueltos (residual aceptado: ver el encabezado de la 051). En el orden
-- inverso (B publica primero) A crea un Borrador NUEVO: no escribe en el ya publicado ni duplica
-- Borradores.
--
-- SEGURIDAD PARA PRODUCCIÓN: este archivo NO ejecuta DDL ni locks sobre tablas existentes (ni
-- ALTER, LOCK TABLE, TRUNCATE, DROP ni CREATE INDEX): solo crea objetos temporales (pg_temp) e
-- inserta/actualiza filas de prueba dentro de la transacción, que termina en ROLLBACK.
-- test/priorizacion.devolver-borrador-sql.test.js lo verifica.
-- ---------------------------------------------------------------------------

BEGIN;

CREATE TEMP TABLE _res (n serial PRIMARY KEY, nombre text NOT NULL, ok boolean NOT NULL);
CREATE TEMP TABLE _ids (k text PRIMARY KEY, v uuid NOT NULL);

CREATE FUNCTION pg_temp.chk(p_nombre text, p_cond boolean) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO _res (nombre, ok) VALUES (p_nombre, COALESCE(p_cond, false));
$$;

CREATE FUNCTION pg_temp.id(p_k text) RETURNS uuid
LANGUAGE sql AS $$ SELECT v FROM _ids WHERE k = p_k $$;

CREATE FUNCTION pg_temp.mk_grupo(p_k text, p_estado text DEFAULT 'abierto') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  -- Un solo grupo abierto por ruta: cada escenario usa un destino propio (también para su Borrador).
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', 'TST-' || p_k, p_estado) RETURNING id INTO v;
  INSERT INTO _ids VALUES ('g_' || p_k, v);
  RETURN v;
END $$;

/** Parte del grupo, con la ruta del grupo y un admin conocido (el Borrador creado debe copiarlo). */
CREATE FUNCTION pg_temp.mk_parte(p_k text, p_grupo uuid, p_estado text DEFAULT 'En_recoleccion',
                                 p_inactivo boolean DEFAULT false)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, inactivo, admin_id)
  VALUES ('llano', 'TST-O', (SELECT destino FROM traslados_grupos WHERE id = p_grupo), p_estado, p_grupo,
          now() - interval '1 day', p_inactivo, 'admin-prueba-051')
  RETURNING id INTO v;
  INSERT INTO _ids VALUES (p_k, v);
  RETURN v;
END $$;

/** Despacho SIN grupo de la ruta TST-O -> p_destino (un Borrador, o uno ya publicado con otro estado). */
CREATE FUNCTION pg_temp.mk_ruta(p_k text, p_destino text, p_estado text DEFAULT 'Borrador') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, admin_id)
  VALUES ('llano', 'TST-O', p_destino, p_estado, 'admin-previo-051') RETURNING id INTO v;
  INSERT INTO _ids VALUES (p_k, v);
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_um text DEFAULT 'UND',
                                p_asignado text DEFAULT NULL, p_cantidad numeric DEFAULT NULL,
                                p_agotado boolean DEFAULT false, p_motivo text DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino,
                               cantidad_admin, asignado_a, cantidad_despachador, agotado, motivo)
  VALUES (p_desp, p_codigo, p_um, 5, 1, 1, p_asignado, p_cantidad, p_agotado, p_motivo) RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_ses(p_grupo uuid, p_usuario text, p_estado text,
                               p_abierta timestamptz, p_cerrada timestamptz DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, abierta_at, cerrada_at)
  VALUES (p_grupo, p_usuario, p_estado, p_abierta, p_cerrada);
$$;

/** Mensaje de error (o 'sin error') al ejecutar una sentencia: no aborta la transacción. */
CREATE FUNCTION pg_temp.err(p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN 'sin error';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLERRM;
END $$;

/** Cantidad de Borradores de la ruta TST-O -> p_destino. */
CREATE FUNCTION pg_temp.n_borr(p_destino text) RETURNS integer
LANGUAGE sql AS $$
  SELECT COUNT(*)::integer FROM traslados_despachos
   WHERE estado = 'Borrador' AND origen = 'TST-O' AND destino = p_destino
$$;

/** Id del (único) Borrador de la ruta, o NULL. */
CREATE FUNCTION pg_temp.id_borr(p_destino text) RETURNS uuid
LANGUAGE sql AS $$
  SELECT id FROM traslados_despachos
   WHERE estado = 'Borrador' AND origen = 'TST-O' AND destino = p_destino
$$;

CREATE FUNCTION pg_temp.n_items(p_desp uuid) RETURNS integer
LANGUAGE sql AS $$ SELECT COUNT(*)::integer FROM traslados_items WHERE despacho_id = p_desp $$;

/** Códigos de los renglones de un despacho, ordenados y unidos con coma (para comparar). */
CREATE FUNCTION pg_temp.codigos(p_desp uuid) RETURNS text
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(codigo_item || ':' || unidad_medida, ',' ORDER BY codigo_item, unidad_medida), '')
    FROM traslados_items WHERE despacho_id = p_desp
$$;

-- ─── 0. Guarda de instalación ───────────────────────────────────────────────

DO $$
BEGIN
  -- Lo que la guarda REAL de la 051 exige (el texto de la guarda lo verifica el test JS estático).
  PERFORM pg_temp.chk('guarda 051: traslados_item_sin_tocar (047) existe',
    to_regprocedure('public.traslados_item_sin_tocar(numeric, text, boolean)') IS NOT NULL);
  PERFORM pg_temp.chk('guarda 051: el indice unico parcial de Borrador (013) existe',
    to_regclass('public.idx_despachos_borrador_unico') IS NOT NULL);
END $$;

-- ─── 1. S1: unidad entera al Borrador existente ─────────────────────────────

DO $$
DECLARE g uuid; p uuid; b uuid; r jsonb; a uuid; ids_antes uuid[]; ids_despues uuid[];
BEGIN
  g := pg_temp.mk_grupo('S1'); p := pg_temp.mk_parte('p_s1', g);
  b := pg_temp.mk_ruta('b_s1', 'TST-S1');
  PERFORM pg_temp.mk_item(b, 'PRE');                                      -- ya estaba en el Borrador
  a := pg_temp.mk_item(p, 'A', 'UND', NULL, 0);                           -- libre, 0 sin motivo: sin tocar
  -- Rastros que el camino JS también limpia al mudar.
  UPDATE traslados_items SET recolectado_por = 'ana', cantidad_suelta = 2, asignado_at = now() WHERE id = a;
  PERFORM pg_temp.mk_item(p, 'B');                                        -- libre
  PERFORM pg_temp.mk_item(p, 'C', 'UND', 'ana');                          -- asignada: se queda
  SELECT array_agg(id ORDER BY id) INTO ids_antes FROM traslados_items WHERE despacho_id = p AND codigo_item IN ('A', 'B');

  r := traslados_devolver_a_borrador(g, p);
  PERFORM pg_temp.chk('S1 mueve la unidad entera al Borrador existente (A y B; el PRE ya estaba)',
    (r->>'movidos')::int = 2 AND pg_temp.codigos(b) = 'A:UND,B:UND,PRE:UND');
  PERFORM pg_temp.chk('S1 devuelve movidos, borrador_id y desajustes []',
    (r->>'borrador_id')::uuid = b AND r->'desajustes' = '[]'::jsonb AND jsonb_typeof(r->'desajustes') = 'array');
  PERFORM pg_temp.chk('S1 campos reseteados: sin cantidad, motivo, agotado, dueño ni rastros',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = b AND codigo_item IN ('A', 'B')) = 2
    AND NOT EXISTS (SELECT 1 FROM traslados_items
                     WHERE despacho_id = b
                       AND (recolectado_por IS NOT NULL OR cantidad_despachador IS NOT NULL OR cantidad_suelta IS NOT NULL
                            OR motivo IS NOT NULL OR agotado OR asignado_a IS NOT NULL OR asignado_at IS NOT NULL)));
  PERFORM pg_temp.chk('S1 la foto del renglon se conserva (bucket, consumo_destino, cantidad_admin)',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = b AND codigo_item IN ('A', 'B')
        AND bucket = 5 AND consumo_destino = 1 AND cantidad_admin = 1) = 2);
  PERFORM pg_temp.chk('S1 no crea un segundo Borrador', pg_temp.n_borr('TST-S1') = 1);
  PERFORM pg_temp.chk('S1 la parte conserva lo que no se movio (la asignada)', pg_temp.codigos(p) = 'C:UND');
  PERFORM pg_temp.chk('S1 el Borrador conserva lo que ya tenia (PRE)',
    EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = b AND codigo_item = 'PRE'));

  SELECT array_agg(id ORDER BY id) INTO ids_despues FROM traslados_items WHERE despacho_id = b AND codigo_item IN ('A', 'B');
  PERFORM pg_temp.chk('G3.4 los renglones movidos son los mismos ids (UPDATE, no copia ni borrado)', ids_antes = ids_despues);

  -- Idempotencia: ya no queda nada libre.
  PERFORM pg_temp.chk('idempotencia: la segunda llamada devuelve {0, null, []} y no crea ni mueve nada',
    traslados_devolver_a_borrador(g, p) = '{"movidos":0,"borrador_id":null,"desajustes":[]}'::jsonb
    AND pg_temp.n_borr('TST-S1') = 1 AND pg_temp.n_items(b) = 3);

  -- Parte en Creado (también está viva).
  g := pg_temp.mk_grupo('S1C'); p := pg_temp.mk_parte('p_s1c', g, 'Creado');
  PERFORM pg_temp.mk_item(p, 'A');
  r := traslados_devolver_a_borrador(g, p);
  PERFORM pg_temp.chk('S1 una parte en Creado tambien se devuelve',
    (r->>'movidos')::int = 1 AND pg_temp.n_borr('TST-S1C') = 1 AND (r->>'borrador_id')::uuid = pg_temp.id_borr('TST-S1C'));
END $$;

-- ─── 2. S2: sin Borrador se crea exactamente uno ────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; bor traslados_despachos%ROWTYPE; cab traslados_despachos%ROWTYPE;
BEGIN
  g := pg_temp.mk_grupo('S2'); p := pg_temp.mk_parte('p_s2', g);
  PERFORM pg_temp.mk_item(p, 'A'); PERFORM pg_temp.mk_item(p, 'B');
  PERFORM pg_temp.chk('S2 precondición: la ruta no tiene Borrador', pg_temp.n_borr('TST-S2') = 0);

  r := traslados_devolver_a_borrador(g, p);
  PERFORM pg_temp.chk('S2 sin Borrador crea exactamente uno y mueve ahi las dos filas',
    pg_temp.n_borr('TST-S2') = 1 AND (r->>'movidos')::int = 2
    AND (r->>'borrador_id')::uuid = pg_temp.id_borr('TST-S2')
    AND pg_temp.n_items(pg_temp.id_borr('TST-S2')) = 2 AND pg_temp.n_items(p) = 0);

  SELECT * INTO bor FROM traslados_despachos WHERE id = pg_temp.id_borr('TST-S2');
  SELECT * INTO cab FROM traslados_despachos WHERE id = p;
  PERFORM pg_temp.chk('S2 el Borrador creado copia la ruta, el admin y los criterios de la parte',
    bor.estado = 'Borrador' AND bor.flujo = 'llano' AND bor.origen = 'TST-O' AND bor.destino = 'TST-S2'
    AND bor.admin_id = 'admin-prueba-051' AND bor.criterios IS NOT DISTINCT FROM cab.criterios
    AND bor.despachador_id IS NULL AND bor.grupo_id IS NULL);
END $$;

-- ─── 3. S3: no se escribe en un despacho ya publicado ───────────────────────

DO $$
DECLARE g uuid; p uuid; pub uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('S3'); p := pg_temp.mk_parte('p_s3', g);
  pub := pg_temp.mk_ruta('pub_s3', 'TST-S3', 'Creado');   -- el Borrador de la ruta ya se publicó
  PERFORM pg_temp.mk_item(p, 'A');

  r := traslados_devolver_a_borrador(g, p);
  PERFORM pg_temp.chk('S3 nunca escribe en un despacho publicado de la ruta (Creado)',
    pg_temp.n_items(pub) = 0 AND (SELECT estado FROM traslados_despachos WHERE id = pub) = 'Creado'
    AND (r->>'movidos')::int = 1);
  PERFORM pg_temp.chk('S3 un Borrador finalizado ya no cuenta: se crea otro y los renglones van ahi',
    pg_temp.n_borr('TST-S3') = 1 AND (r->>'borrador_id')::uuid = pg_temp.id_borr('TST-S3')
    AND (r->>'borrador_id')::uuid <> pub AND pg_temp.n_items(pg_temp.id_borr('TST-S3')) = 1);
END $$;

-- ─── 4. S4: nada que mover ──────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; vacio constant jsonb := '{"movidos":0,"borrador_id":null,"desajustes":[]}'::jsonb;
BEGIN
  g := pg_temp.mk_grupo('S4'); p := pg_temp.mk_parte('p_s4', g);
  PERFORM pg_temp.mk_item(p, 'C', 'UND', 'ana');        -- asignada
  PERFORM pg_temp.mk_item(p, 'D', 'UND', NULL, 3);      -- tocada
  r := traslados_devolver_a_borrador(g, p);
  PERFORM pg_temp.chk('S4 nada que mover devuelve {0, null, []}', r = vacio);
  PERFORM pg_temp.chk('S4 no crea Borrador cuando no hay nada que mover', pg_temp.n_borr('TST-S4') = 0);
  PERFORM pg_temp.chk('S4 las filas quedan donde estaban', pg_temp.n_items(p) = 2);

  g := pg_temp.mk_grupo('S4V'); p := pg_temp.mk_parte('p_s4v', g);
  PERFORM pg_temp.chk('S4 una parte sin renglones devuelve {0, null, []} y no crea Borrador',
    traslados_devolver_a_borrador(g, p) = vacio AND pg_temp.n_borr('TST-S4V') = 0);

  -- Con un Borrador ya existente y nada que mover: no lo toca.
  g := pg_temp.mk_grupo('S4B'); p := pg_temp.mk_parte('p_s4b', g);
  PERFORM pg_temp.mk_ruta('b_s4b', 'TST-S4B');
  PERFORM pg_temp.mk_item(p, 'C', 'UND', 'ana');
  PERFORM pg_temp.chk('S4 con Borrador existente y nada que mover devuelve vacio sin borrarlo ni tocarlo',
    traslados_devolver_a_borrador(g, p) = vacio AND pg_temp.n_borr('TST-S4B') = 1
    AND pg_temp.n_items(pg_temp.id('b_s4b')) = 0);
END $$;

-- ─── 5. S5: lo que NO se mueve ──────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; b uuid;
BEGIN
  -- S5A: dueño activo, renglón tocado, agotado.
  g := pg_temp.mk_grupo('S5A'); p := pg_temp.mk_parte('p_s5a', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana');                 -- de un usuario con sesión activa
  PERFORM pg_temp.mk_ses(g, 'ana', 'activa', now() - interval '1 hour');
  PERFORM pg_temp.mk_item(p, 'B', 'UND', NULL, 2);               -- tocado (cantidad)
  PERFORM pg_temp.mk_item(p, 'E', 'UND', NULL, NULL, true);      -- agotado
  r := traslados_devolver_a_borrador(g, p);
  PERFORM pg_temp.chk('S5 renglon de un usuario activo no se mueve', (r->>'movidos')::int = 0
    AND EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = p AND codigo_item = 'A' AND asignado_a = 'ana'));
  PERFORM pg_temp.chk('S5 renglon tocado o agotado no se mueve y no queda Borrador',
    pg_temp.n_items(p) = 3 AND pg_temp.n_borr('TST-S5A') = 0);

  -- S5B: unidad (X) con una presentación libre y otra retenida: no se parte; unidad (Y) libre: entera.
  g := pg_temp.mk_grupo('S5B'); p := pg_temp.mk_parte('p_s5b', g);
  PERFORM pg_temp.mk_item(p, 'X', 'UND'); PERFORM pg_temp.mk_item(p, 'X', 'KL', 'ana');
  PERFORM pg_temp.mk_item(p, 'Y', 'UND'); PERFORM pg_temp.mk_item(p, 'Y', 'KL');
  PERFORM pg_temp.mk_item(p, 'Z', 'UND'); PERFORM pg_temp.mk_item(p, 'Z', 'KL', NULL, 4);   -- una presentación tocada
  r := traslados_devolver_a_borrador(g, p);
  PERFORM pg_temp.chk('S5 unidad con una fila retenida se queda ENTERA (no se parte)',
    pg_temp.codigos(p) = 'X:KL,X:UND,Z:KL,Z:UND');
  PERFORM pg_temp.chk('S5 multi-presentacion libre se mueve ENTERA (las dos filas de Y)',
    (r->>'movidos')::int = 2 AND pg_temp.codigos(pg_temp.id_borr('TST-S5B')) = 'Y:KL,Y:UND');
END $$;

-- ─── 6. S7: parte que no está viva ──────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; vacio constant jsonb := '{"movidos":0,"borrador_id":null,"desajustes":[]}'::jsonb;
BEGIN
  g := pg_temp.mk_grupo('S7A'); p := pg_temp.mk_parte('p_s7a', g, 'En_recoleccion', true);
  PERFORM pg_temp.mk_item(p, 'A');
  PERFORM pg_temp.chk('S7 parte inactiva: no-op {0, null, []}, no mueve ni crea nada',
    traslados_devolver_a_borrador(g, p) = vacio AND pg_temp.n_items(p) = 1 AND pg_temp.n_borr('TST-S7A') = 0);

  g := pg_temp.mk_grupo('S7B'); p := pg_temp.mk_parte('p_s7b', g, 'Pendiente_carga');
  PERFORM pg_temp.mk_item(p, 'A');
  PERFORM pg_temp.chk('S7 parte Pendiente_carga: no-op {0, null, []}, no mueve ni crea nada',
    traslados_devolver_a_borrador(g, p) = vacio AND pg_temp.n_items(p) = 1 AND pg_temp.n_borr('TST-S7B') = 0);
END $$;

-- ─── 7. S8: asignado_a vacío = libre (X0) ───────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('S8'); p := pg_temp.mk_parte('p_s8', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', '');      -- cadena vacía
  PERFORM pg_temp.mk_item(p, 'B');                 -- NULL
  r := traslados_devolver_a_borrador(g, p);
  PERFORM pg_temp.chk('S8 asignado_a vacio (X0) se trata como libre y se mueve junto con el NULL',
    (r->>'movidos')::int = 2 AND pg_temp.n_items(p) = 0
    AND NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = pg_temp.id_borr('TST-S8') AND asignado_a IS NOT NULL));
END $$;

-- ─── 8. Entradas inválidas ──────────────────────────────────────────────────

DO $$
DECLARE g uuid; g2 uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('ERR'); g2 := pg_temp.mk_grupo('ERR2'); p := pg_temp.mk_parte('p_err', g);
  PERFORM pg_temp.mk_item(p, 'A');
  PERFORM pg_temp.chk('PARTE_NO_EXISTE: id inexistente',
    pg_temp.err(format('SELECT traslados_devolver_a_borrador(%L, ''00000000-0000-4000-8000-0000000000aa'')', g))
      = 'TRASLADOS_PARTE_NO_EXISTE');
  PERFORM pg_temp.chk('PARTE_NO_EXISTE: parte NULL',
    pg_temp.err(format('SELECT traslados_devolver_a_borrador(%L, NULL)', g)) = 'TRASLADOS_PARTE_NO_EXISTE');
  PERFORM pg_temp.chk('PARTE_OTRO_GRUPO: la parte es de otro grupo y no se mueve nada',
    pg_temp.err(format('SELECT traslados_devolver_a_borrador(%L, %L)', g2, p)) = 'TRASLADOS_PARTE_OTRO_GRUPO'
    AND pg_temp.n_items(p) = 1 AND pg_temp.n_borr('TST-ERR') = 0 AND pg_temp.n_borr('TST-ERR2') = 0);
  PERFORM pg_temp.chk('GRUPO_REQUERIDO: grupo NULL',
    pg_temp.err(format('SELECT traslados_devolver_a_borrador(NULL, %L)', p)) = 'TRASLADOS_GRUPO_REQUERIDO');
END $$;

-- ─── 9. Permisos y definición ───────────────────────────────────────────────

DO $$
DECLARE f text := 'traslados_devolver_a_borrador(uuid,uuid)'; d text;
BEGIN
  PERFORM pg_temp.chk('permisos: anon NO ejecuta ' || f, NOT has_function_privilege('anon', f, 'EXECUTE'));
  PERFORM pg_temp.chk('permisos: authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f, 'EXECUTE'));
  PERFORM pg_temp.chk('permisos: PUBLIC NO ejecuta ' || f,
    (SELECT p2.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p2.proacl) a WHERE a.grantee = 0)
       FROM pg_proc p2 WHERE p2.oid = f::regprocedure));
  PERFORM pg_temp.chk('permisos: service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f, 'EXECUTE'));

  d := pg_get_functiondef(f::regprocedure);
  PERFORM pg_temp.chk('definición: SECURITY DEFINER, search_path y lock_timeout en ' || f,
    d ~ 'SECURITY DEFINER' AND d ~ 'search_path' AND d ~ 'lock_timeout');
  PERFORM pg_temp.chk('definición: lock del grupo, parte FOR UPDATE, renglones FOR UPDATE OF i y ON CONFLICT del Borrador',
    d ~ 'pg_advisory_xact_lock' AND d ~ 'FOR UPDATE' AND d ~ 'FOR UPDATE OF i' AND d ~ 'ON CONFLICT');
  PERFORM pg_temp.chk('definición: sin sobrecargas (una sola firma)',
    (SELECT COUNT(*) FROM pg_proc p3 JOIN pg_namespace n ON n.oid = p3.pronamespace
      WHERE n.nspname = 'public' AND p3.proname = 'traslados_devolver_a_borrador') = 1);
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '051_devolver_borrador_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'051_devolver_borrador_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
