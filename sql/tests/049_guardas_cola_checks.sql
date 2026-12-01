-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/049_priorizacion_guardas_cola.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de
-- Supabase, DESPUÉS de aplicar la 047, 048 y la 049 COMPLETA.
--
-- Arma sus propios datos (ruta 'TST-O' → 'TST-*', usuarios ficticios) dentro de una
-- transacción y compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el
-- último bloque lanza SIEMPRE un error controlado "049_guardas_cola_checks RESULTADO: ...".
--
-- QUÉ CUBRE (S1a: traslados_reclamar_extra; S1b: traslados_cierre_fallos, punto 8)
--   1. Errores de entrada: grupo NULL, usuario vacío, grupo inexistente, grupo cerrado.
--   2. CUPO_DISPONIBLE y COLA_VACIA (con sesión activa) no tocan el cupo ni asignan nada.
--   3. +40 concedido: suma exactamente 40 (nunca 80 con un segundo pedido).
--   4. Sin sesión activa (G1.5): se comporta como traslados_reclamar de la 047.
--   5. F1: un +40 que no asigna nada lanza COLA_VACIA y el cupo NO queda sumado.
--      F1a solo prueba la guarda con cupo extra 0 (el cupo no se mueve de todos modos): NO
--      demuestra el rollback. La PRUEBA del rollback es F1b: con cupo extra 40, la 047 SUMA el
--      cupo y recién después el envoltorio lanza COLA_VACIA; que el cupo siga en 5 prueba que
--      el RAISE deshizo ese UPDATE.
--      F2: sin sesión y cola vacía = 047; usuario que terminó -> SESION_TERMINADA.
--   6. PARIDAD con `analizarCola` (JS): cada fixture de test/fixtures/priorizacionParidad.js
--      (C01..C14) se replica ACÁ con el mismo id y se comparan los CONTEOS
--      'pendientes/restantes' de traslados_cola_conteo contra los literales del fixture.
--   7. Permisos y definición (SECURITY DEFINER, search_path, lock_timeout).
--   8. S1b: traslados_registrar_fallo_cierre inserta con intentos=1 y suma en cada repetición
--      (primera_at fija), devuelve false sin escribir si la parte no está En_recoleccion, la
--      fila se borra en cascada con la parte, CHECK de motivo/intentos, RLS activa sin policies
--      y sin privilegios para anon/authenticated. Solo escribe en la tabla NUEVA (y borra una
--      parte de prueba para la cascada): todo dentro de la transacción que termina en ROLLBACK.
--
-- LÍMITE: una sola sesión no prueba la CONCURRENCIA real (los locks de transacción son
-- re-entrantes). La prueba de dos pestañas está en el plan (S1a-13): pestaña A hace
-- BEGIN; SELECT traslados_reclamar_extra(...) sin confirmar; la B se bloquea en el lock del
-- grupo; al confirmar A, B responde CUPO_DISPONIBLE (nunca +80).
--
-- SEGURIDAD PARA PRODUCCIÓN: este archivo NO ejecuta DDL ni locks sobre tablas existentes
-- (ni ALTER, LOCK TABLE, TRUNCATE, DROP ni CREATE INDEX): solo crea objetos temporales (pg_temp)
-- e inserta/actualiza filas de prueba dentro de la transacción, que termina en ROLLBACK.
-- test/priorizacion.guardas-sql.test.js lo verifica.
--
-- C10: la columna `motivo` tiene un CHECK que impide '' / ' ', así que esas filas no pueden
-- existir en la tabla real; se prueba el predicado traslados_item_sin_tocar directamente.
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
  -- Un solo grupo abierto por ruta: cada escenario usa un destino propio.
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', 'TST-' || p_k, p_estado) RETURNING id INTO v;
  INSERT INTO _ids VALUES ('g_' || p_k, v);
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_parte(p_k text, p_grupo uuid, p_estado text DEFAULT 'En_recoleccion',
                                 p_inactivo boolean DEFAULT false)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, inactivo)
  VALUES ('llano', 'TST-O', 'TST-D', p_estado, p_grupo, now() - interval '1 day', p_inactivo)
  RETURNING id INTO v;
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

/** Mensaje de error (o 'sin error') al ejecutar una sentencia: no aborta la transacción. */
CREATE FUNCTION pg_temp.err(p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN 'sin error';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLERRM;
END $$;

/** Veredicto del +40: 'OK' | 'CUPO_DISPONIBLE' | 'COLA_VACIA' | 'SESION_TERMINADA' | otro error. */
CREATE FUNCTION pg_temp.veredicto(p_grupo uuid, p_usuario text,
                                  p_inicial int DEFAULT 120, p_extra int DEFAULT 40) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM traslados_reclamar_extra(p_grupo, p_usuario, p_inicial, p_extra);
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

/** Conteos del helper como 'pendientes/restantes' (se comparan con los literales del fixture JS). */
CREATE FUNCTION pg_temp.conteo(p_grupo uuid, p_usuario text) RETURNS text
LANGUAGE sql AS $$
  SELECT c.pendientes || '/' || c.restantes FROM traslados_cola_conteo(p_grupo, p_usuario) c
$$;

CREATE FUNCTION pg_temp.cupo(p_grupo uuid, p_usuario text) RETURNS integer
LANGUAGE sql AS $$
  SELECT cupo FROM traslados_grupo_sesiones
   WHERE grupo_id = p_grupo AND lower(usuario) = lower(p_usuario) AND estado = 'activa'
$$;

-- ─── 1. Errores de entrada ──────────────────────────────────────────────────

DO $$
DECLARE g uuid; gc uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('ENT');
  p := pg_temp.mk_parte('p_ent', g);
  PERFORM pg_temp.mk_item(p, 'E1');

  PERFORM pg_temp.chk('entrada: grupo NULL -> TRASLADOS_GRUPO_REQUERIDO',
    pg_temp.err('SELECT traslados_reclamar_extra(NULL, ''ana'')') = 'TRASLADOS_GRUPO_REQUERIDO');
  PERFORM pg_temp.chk('entrada: usuario NULL -> TRASLADOS_USUARIO_VACIO',
    pg_temp.err(format('SELECT traslados_reclamar_extra(%L, NULL)', g)) = 'TRASLADOS_USUARIO_VACIO');
  PERFORM pg_temp.chk('entrada: usuario en blanco -> TRASLADOS_USUARIO_VACIO',
    pg_temp.err(format('SELECT traslados_reclamar_extra(%L, ''   '')', g)) = 'TRASLADOS_USUARIO_VACIO');
  PERFORM pg_temp.chk('entrada: grupo inexistente -> TRASLADOS_GRUPO_NO_EXISTE',
    pg_temp.err('SELECT traslados_reclamar_extra(''00000000-0000-4000-8000-0000000000aa'', ''ana'')')
      = 'TRASLADOS_GRUPO_NO_EXISTE');

  gc := pg_temp.mk_grupo('CER', 'cerrado');
  PERFORM pg_temp.chk('entrada: grupo cerrado -> TRASLADOS_GRUPO_CERRADO',
    pg_temp.err(format('SELECT traslados_reclamar_extra(%L, ''ana'')', gc)) = 'TRASLADOS_GRUPO_CERRADO');
END $$;

-- ─── 2. CUPO_DISPONIBLE y COLA_VACIA (con sesión activa) no tocan nada ──────

DO $$
DECLARE g uuid; p uuid; c0 int; asignados0 int;
BEGIN
  -- Ana abre sesión con cupo 3 y recibe A,B,C (ninguno contado: 3 pendientes); queda D libre.
  g := pg_temp.mk_grupo('PEN');
  p := pg_temp.mk_parte('p_pen', g);
  PERFORM pg_temp.mk_item(p, 'A'); PERFORM pg_temp.mk_item(p, 'B');
  PERFORM pg_temp.mk_item(p, 'C'); PERFORM pg_temp.mk_item(p, 'D');
  PERFORM traslados_reclamar(g, 'ana', 3, 40, false);
  c0 := pg_temp.cupo(g, 'ana');
  asignados0 := (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND asignado_a IS NOT NULL);

  PERFORM pg_temp.chk('pendientes>0 -> CUPO_DISPONIBLE', pg_temp.veredicto(g, 'ana') = 'CUPO_DISPONIBLE');
  PERFORM pg_temp.chk('CUPO_DISPONIBLE no cambia el cupo', pg_temp.cupo(g, 'ana') = c0);
  PERFORM pg_temp.chk('CUPO_DISPONIBLE no asigna nada',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND asignado_a IS NOT NULL) = asignados0);

  -- Ana cuenta todo lo suyo y la cola se vacía (otro usuario toma D): COLA_VACIA.
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND asignado_a = 'ana';
  PERFORM traslados_reclamar(g, 'bob', 3, 40, false);
  c0 := pg_temp.cupo(g, 'ana');
  PERFORM pg_temp.chk('cola vacía -> COLA_VACIA', pg_temp.veredicto(g, 'ana') = 'COLA_VACIA');
  PERFORM pg_temp.chk('COLA_VACIA no cambia el cupo', pg_temp.cupo(g, 'ana') = c0);
END $$;

-- ─── 3. +40 concedido: exactamente 40, nunca 80 ─────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('EXT');
  p := pg_temp.mk_parte('p_ext', g);
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin)
  SELECT p, 'X' || lpad(s::text, 4, '0'), 'UND', 5, s, 1 FROM generate_series(1, 300) s;

  PERFORM traslados_reclamar(g, 'carol', 120, 40, false);
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND asignado_a = 'carol';
  PERFORM pg_temp.chk('+40: cupo inicial 120', pg_temp.cupo(g, 'carol') = 120);

  r := traslados_reclamar_extra(g, 'carol', 120, 40);
  PERFORM pg_temp.chk('+40: concede exactamente 40 unidades', (r->>'nuevas_unidades')::int = 40);
  PERFORM pg_temp.chk('+40: cupo 160', pg_temp.cupo(g, 'carol') = 160 AND (r->>'cupo')::int = 160);

  -- El segundo pedido (los 40 nuevos aún sin contar) NO suma otro +40.
  PERFORM pg_temp.chk('+40 repetido -> CUPO_DISPONIBLE (no +80)', pg_temp.veredicto(g, 'carol') = 'CUPO_DISPONIBLE');
  PERFORM pg_temp.chk('+40 repetido deja el cupo en 160', pg_temp.cupo(g, 'carol') = 160);
END $$;

-- ─── 4. Sin sesión activa: igual que traslados_reclamar (047) ───────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('SIN');
  p := pg_temp.mk_parte('p_sin', g);
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin)
  SELECT p, 'S' || lpad(s::text, 3, '0'), 'UND', 5, s, 1 FROM generate_series(1, 10) s;

  r := traslados_reclamar_extra(g, 'dora', 4, 40);
  PERFORM pg_temp.chk('sin sesión: abre una sesión nueva', (SELECT COUNT(*) FROM traslados_grupo_sesiones
    WHERE grupo_id = g AND lower(usuario) = 'dora' AND estado = 'activa') = 1);
  PERFORM pg_temp.chk('sin sesión: cupo = el inicial (SIN extra)', pg_temp.cupo(g, 'dora') = 4);
  PERFORM pg_temp.chk('sin sesión: asigna solo el cupo inicial', (r->>'nuevas_unidades')::int = 4);
END $$;

-- ─── 5. F1 (+40 sin asignación se deshace) y F2 (G1.5: sin sesión = 047) ────

DO $$
DECLARE g uuid; p uuid; r_extra jsonb; r_047 jsonb; g2 uuid;
BEGIN
  -- F1a: Ana contó todo; hay cola libre, pero con cupo extra 0 el +40 no asignaría nada. OJO: con
  -- cupo extra 0 el cupo no se mueve aunque NO hubiera rollback, así que esto prueba la guarda
  -- (nuevas_unidades = 0 -> COLA_VACIA), no el rollback: ese lo prueba F1b.
  g := pg_temp.mk_grupo('F1A'); p := pg_temp.mk_parte('p_f1a', g);
  PERFORM pg_temp.mk_item(p, 'A'); PERFORM pg_temp.mk_item(p, 'B'); PERFORM pg_temp.mk_item(p, 'C');
  PERFORM traslados_reclamar(g, 'ana', 2, 40, false);
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND asignado_a = 'ana';
  PERFORM pg_temp.chk('F1a +40 que no asigna nada (cupo extra 0) -> COLA_VACIA', pg_temp.veredicto(g, 'ana', 2, 0) = 'COLA_VACIA');
  PERFORM pg_temp.chk('F1a el cupo sigue igual tras el rechazo (no prueba el rollback: ver F1b)', pg_temp.cupo(g, 'ana') = 2);

  -- F1b (PRUEBA del rollback): una fila con asignado_a '' cuenta como cola en el conteo pero la 047
  -- no la asigna. Con cupo extra 40 la 047 SUMA el cupo (5 -> 45) y no asigna nada; el envoltorio
  -- lanza COLA_VACIA y la transacción deshace esa suma: el cupo vuelve a 5.
  g := pg_temp.mk_grupo('F1B'); p := pg_temp.mk_parte('p_f1b', g);
  PERFORM pg_temp.mk_item(p, 'A');
  PERFORM traslados_reclamar(g, 'ana', 5, 40, false);
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND asignado_a = 'ana';
  PERFORM pg_temp.mk_item(p, 'Z', 'UND', '');
  PERFORM pg_temp.chk('F1b fila con asignado_a vacío (la 047 no la asigna) -> COLA_VACIA', pg_temp.veredicto(g, 'ana') = 'COLA_VACIA');
  PERFORM pg_temp.chk('F1b ROLLBACK: con cupo extra 40 el cupo vuelve a 5 (la suma de la 047 se deshizo)', pg_temp.cupo(g, 'ana') = 5);

  -- F2a: sin sesión y cola vacía -> exactamente lo que hace traslados_reclamar (047).
  g := pg_temp.mk_grupo('F2A'); PERFORM pg_temp.mk_parte('p_f2a', g);
  g2 := pg_temp.mk_grupo('F2B'); PERFORM pg_temp.mk_parte('p_f2b', g2);
  r_extra := traslados_reclamar_extra(g, 'eva', 7, 40);
  r_047 := traslados_reclamar(g2, 'eva', 7, 40, true);
  PERFORM pg_temp.chk('F2 sin sesión y cola vacía: igual que traslados_reclamar (nuevas_unidades)',
    (r_extra->>'nuevas_unidades') = (r_047->>'nuevas_unidades') AND (r_extra->>'nuevas_unidades')::int = 0);
  PERFORM pg_temp.chk('F2 sin sesión y cola vacía: abre sesión con el cupo inicial, sin extra',
    pg_temp.cupo(g, 'eva') = 7 AND pg_temp.cupo(g2, 'eva') = 7);

  -- F2b: quien ya declaró "Terminé mi lista" recibe SESION_TERMINADA (no CUPO_DISPONIBLE),
  -- aunque conserve renglones sin tocar asignados.
  g := pg_temp.mk_grupo('F2C'); p := pg_temp.mk_parte('p_f2c', g);
  PERFORM pg_temp.mk_item(p, 'A'); PERFORM pg_temp.mk_item(p, 'B'); PERFORM pg_temp.mk_item(p, 'C');
  PERFORM traslados_reclamar(g, 'ana', 2, 40, false);
  PERFORM traslados_terminar(g, 'ana');
  PERFORM pg_temp.chk('F2 usuario terminado -> SESION_TERMINADA (no CUPO_DISPONIBLE)',
    pg_temp.veredicto(g, 'ana') = 'SESION_TERMINADA');
END $$;

-- ─── 6. Paridad con analizarCola (fixtures C01..C14) ────────────────────────
-- Cada caso: grupo propio con una parte viva y las filas del fixture. Se comparan los
-- CONTEOS 'pendientes/restantes' del helper (los mismos que usa el envoltorio) con los
-- literales del fixture JS. El usuario NO necesita sesión: el helper solo cuenta.

DO $$
DECLARE g uuid; p uuid; r record;
BEGIN
  -- C01: Ana/ana mismo usuario
  g := pg_temp.mk_grupo('C01'); p := pg_temp.mk_parte('p_c01', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'Ana'); PERFORM pg_temp.mk_item(p, 'B', 'UND', 'ana'); PERFORM pg_temp.mk_item(p, 'C');
  PERFORM pg_temp.chk('C01 Ana/ana mismo usuario', pg_temp.conteo(g, 'ana') = '2/1');

  -- C02: dueño con espacios alrededor
  g := pg_temp.mk_grupo('C02'); p := pg_temp.mk_parte('p_c02', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', ' ana '); PERFORM pg_temp.mk_item(p, 'B');
  PERFORM pg_temp.chk('C02 dueño con espacios se recorta', pg_temp.conteo(g, 'ana') = '1/1');

  -- C03: no ASCII
  g := pg_temp.mk_grupo('C03'); p := pg_temp.mk_parte('p_c03', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'Ñandú'); PERFORM pg_temp.mk_item(p, 'B', 'UND', 'ñandú'); PERFORM pg_temp.mk_item(p, 'C');
  PERFORM pg_temp.chk('C03 Ñandú/ñandú mismo usuario', pg_temp.conteo(g, 'ñandú') = '2/1');

  -- C04: X0 asignado_a '' es cola
  g := pg_temp.mk_grupo('C04'); p := pg_temp.mk_parte('p_c04', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', ''); PERFORM pg_temp.mk_item(p, 'B', 'UND', ''); PERFORM pg_temp.mk_item(p, 'C', 'UND', 'ana');
  PERFORM pg_temp.chk('C04 X0 asignado_a vacío es cola', pg_temp.conteo(g, 'ana') = '1/2');

  -- C04b (variante X0): solo una fila '' y ana SIN sesión: cuenta como cola (0/1) y, sin sesión,
  -- el envoltorio delega directo en la 047 (G1.5): no falla.
  g := pg_temp.mk_grupo('C04b'); p := pg_temp.mk_parte('p_c04b', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', '');
  PERFORM pg_temp.chk('C04b X0 solo filas vacías cuentan como cola', pg_temp.conteo(g, 'ana') = '0/1');
  PERFORM pg_temp.chk('C04b X0 sin sesión: el +40 delega en la 047 (sin error)', pg_temp.veredicto(g, 'ana') = 'OK');

  -- C05: unidad multi-UM con una presentación tocada: ni libre
  g := pg_temp.mk_grupo('C05'); p := pg_temp.mk_parte('p_c05', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND'); PERFORM pg_temp.mk_item(p, 'A', 'KL', NULL, 3); PERFORM pg_temp.mk_item(p, 'B');
  PERFORM pg_temp.chk('C05 unidad con una presentación tocada no es libre', pg_temp.conteo(g, 'ana') = '0/1');

  -- C06: mía con una presentación tocada y otra sin tocar: pendiente
  g := pg_temp.mk_grupo('C06'); p := pg_temp.mk_parte('p_c06', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana'); PERFORM pg_temp.mk_item(p, 'A', 'KL', 'ana', 2);
  PERFORM pg_temp.chk('C06 unidad mía a medias sigue pendiente', pg_temp.conteo(g, 'ana') = '1/0');

  -- C07: mía tocada por completo (cantidad / agotado)
  g := pg_temp.mk_grupo('C07'); p := pg_temp.mk_parte('p_c07', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana', 2); PERFORM pg_temp.mk_item(p, 'B', 'UND', 'ana', NULL, true);
  PERFORM pg_temp.chk('C07 todo contado y sin cola', pg_temp.conteo(g, 'ana') = '0/0');

  -- C08: fila de otro usuario dentro de mi unidad
  g := pg_temp.mk_grupo('C08'); p := pg_temp.mk_parte('p_c08', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana'); PERFORM pg_temp.mk_item(p, 'A', 'KL', 'bob');
  PERFORM pg_temp.chk('C08 fila de otro en mi unidad: mía y no libre', pg_temp.conteo(g, 'ana') = '1/0');

  -- C09: renglones de otro no cuentan para mí
  g := pg_temp.mk_grupo('C09'); p := pg_temp.mk_parte('p_c09', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'bob'); PERFORM pg_temp.mk_item(p, 'B');
  PERFORM pg_temp.chk('C09 renglones de otro no son míos', pg_temp.conteo(g, 'ana') = '0/1');

  -- C10: motivo '' (sin motivo: libre) vs ' ' (motivo: tocado). La columna `motivo` tiene un
  -- CHECK que impide esos valores, así que NO existen como filas reales y estos checks NO
  -- pueden tocar la tabla (se corren en producción: nada de ALTER/LOCK). Se prueba el
  -- predicado que usa el helper, directamente, igual que el criterio de `esMovibleAParte2`
  -- (`!item.motivo`: '' es sin motivo, ' ' es motivo).
  PERFORM pg_temp.chk('C10 motivo vacío es sin tocar y motivo " " es tocado (predicado)',
    traslados_item_sin_tocar(NULL, '', false) AND NOT traslados_item_sin_tocar(NULL, ' ', false));
  -- Con una fila insertable bajo el CHECK (motivo NULL) el helper la cuenta libre:
  g := pg_temp.mk_grupo('C10b'); p := pg_temp.mk_parte('p_c10b', g);
  PERFORM pg_temp.mk_item(p, 'A');
  PERFORM pg_temp.chk('C10b fila sin motivo (NULL) cuenta como libre', pg_temp.conteo(g, 'ana') = '0/1');

  -- C11: cantidad 0 es sin tocar
  g := pg_temp.mk_grupo('C11'); p := pg_temp.mk_parte('p_c11', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana', 0);
  PERFORM pg_temp.chk('C11 cantidad 0 es sin tocar', pg_temp.conteo(g, 'ana') = '1/0');

  -- C12: cola vacía
  g := pg_temp.mk_grupo('C12'); p := pg_temp.mk_parte('p_c12', g);
  PERFORM pg_temp.chk('C12 cola vacía', pg_temp.conteo(g, 'ana') = '0/0');

  -- C13: partes inactivas o Pendiente_carga no aportan; solo la parte viva tiene 1 libre.
  g := pg_temp.mk_grupo('C13');
  p := pg_temp.mk_parte('p_c13_viva', g);
  PERFORM pg_temp.mk_item(p, 'V');
  p := pg_temp.mk_parte('p_c13_inactiva', g, 'En_recoleccion', true);
  PERFORM pg_temp.mk_item(p, 'I1', 'UND', 'ana'); PERFORM pg_temp.mk_item(p, 'I2');
  p := pg_temp.mk_parte('p_c13_pendiente', g, 'Pendiente_carga');
  PERFORM pg_temp.mk_item(p, 'P1', 'UND', 'ana'); PERFORM pg_temp.mk_item(p, 'P2');
  PERFORM pg_temp.chk('C13 partes inactivas / Pendiente_carga excluidas', pg_temp.conteo(g, 'ana') = '0/1');

  -- C14: 'Ana<TAB>' (JS trim() lo recorta; el conteo normaliza con [[:space:]], no con btrim)
  g := pg_temp.mk_grupo('C14'); p := pg_temp.mk_parte('p_c14', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', E'Ana\t'); PERFORM pg_temp.mk_item(p, 'B');
  PERFORM pg_temp.chk('C14 dueño con tab final se recorta como trim() de JS', pg_temp.conteo(g, 'ana') = '1/1');
END $$;

-- ─── 7. Permisos y definición ───────────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'traslados_reclamar_extra(uuid,text,integer,integer)',
    'traslados_cola_conteo(uuid,text)']
  LOOP
    PERFORM pg_temp.chk('permisos: anon NO ejecuta ' || f, NOT has_function_privilege('anon', f, 'EXECUTE'));
    PERFORM pg_temp.chk('permisos: authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f, 'EXECUTE'));
    PERFORM pg_temp.chk('permisos: PUBLIC NO ejecuta ' || f,
      (SELECT p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)
         FROM pg_proc p WHERE p.oid = f::regprocedure));
    PERFORM pg_temp.chk('permisos: service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f, 'EXECUTE'));
    d := pg_get_functiondef(f::regprocedure);
    PERFORM pg_temp.chk('definición: SECURITY DEFINER en ' || f, d ~ 'SECURITY DEFINER');
    PERFORM pg_temp.chk('definición: search_path fijo en ' || f, d ~ 'search_path');
    PERFORM pg_temp.chk('definición: lock_timeout a nivel de función en ' || f, d ~ 'lock_timeout');
  END LOOP;

  d := pg_get_functiondef('traslados_reclamar_extra(uuid,text,integer,integer)'::regprocedure);
  PERFORM pg_temp.chk('definición: el lock del grupo va primero',
    position('pg_advisory_xact_lock' IN d) > 0
    AND position('pg_advisory_xact_lock' IN d) < position('TRASLADOS_GRUPO_REQUERIDO' IN d));
  PERFORM pg_temp.chk('traslados_cola_conteo es STABLE',
    (SELECT p.provolatile FROM pg_proc p WHERE p.oid = 'traslados_cola_conteo(uuid,text)'::regprocedure) = 's');
  PERFORM pg_temp.chk('traslados_reclamar sigue sin sobrecarga (una sola firma)',
    (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'traslados_reclamar') = 1);
END $$;

-- ─── 8. S1b: traslados_cierre_fallos / traslados_registrar_fallo_cierre ─────
-- Solo toca la tabla NUEVA con filas de prueba (y borra una parte de prueba para la cascada).

DO $$
DECLARE
  g uuid; p uuid; p_creado uuid; p_pend uuid; p_vacio uuid; p_chk uuid; p_cas uuid;
  r boolean; primera timestamptz; f text; d text;
BEGIN
  g := pg_temp.mk_grupo('FAL');
  PERFORM pg_temp.chk('S1b tabla existe con RLS activa y sin policies',
    COALESCE((SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relname = 'traslados_cierre_fallos'), false)
    AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'traslados_cierre_fallos'));
  PERFORM pg_temp.chk('S1b anon/authenticated sin privilegios sobre la tabla',
    NOT has_table_privilege('anon', 'traslados_cierre_fallos', 'SELECT,INSERT,UPDATE,DELETE')
    AND NOT has_table_privilege('authenticated', 'traslados_cierre_fallos', 'SELECT,INSERT,UPDATE,DELETE'));
  -- service_role: cada privilegio por separado (la concesión es SELECT, INSERT, UPDATE, DELETE).
  PERFORM pg_temp.chk('S1b service_role SELECT', has_table_privilege('service_role', 'traslados_cierre_fallos', 'SELECT'));
  PERFORM pg_temp.chk('S1b service_role INSERT', has_table_privilege('service_role', 'traslados_cierre_fallos', 'INSERT'));
  PERFORM pg_temp.chk('S1b service_role UPDATE', has_table_privilege('service_role', 'traslados_cierre_fallos', 'UPDATE'));
  PERFORM pg_temp.chk('S1b service_role DELETE', has_table_privilege('service_role', 'traslados_cierre_fallos', 'DELETE'));

  -- Primer fallo: inserta con intentos = 1.
  p := pg_temp.mk_parte('p_fal', g);
  r := traslados_registrar_fallo_cierre(p, 'Cerrá la canastilla 3', 'CONTENEDORES_ABIERTOS');
  PERFORM pg_temp.chk('S1b registrar inserta intentos=1 (y devuelve true)',
    r IS TRUE AND (SELECT intentos FROM traslados_cierre_fallos WHERE despacho_id = p) = 1
    AND (SELECT motivo FROM traslados_cierre_fallos WHERE despacho_id = p) = 'Cerrá la canastilla 3'
    AND (SELECT codigo FROM traslados_cierre_fallos WHERE despacho_id = p) = 'CONTENEDORES_ABIERTOS');
  primera := (SELECT primera_at FROM traslados_cierre_fallos WHERE despacho_id = p);

  -- Segundo y tercer fallo: suman intentos y refrescan motivo / código / ultima_at.
  r := traslados_registrar_fallo_cierre(p, 'Otro motivo', 'OTRO');
  PERFORM pg_temp.chk('S1b registrar repetido suma intentos y refresca motivo/código/ultima_at',
    r IS TRUE AND (SELECT intentos FROM traslados_cierre_fallos WHERE despacho_id = p) = 2
    AND (SELECT motivo FROM traslados_cierre_fallos WHERE despacho_id = p) = 'Otro motivo'
    AND (SELECT codigo FROM traslados_cierre_fallos WHERE despacho_id = p) = 'OTRO'
    AND (SELECT ultima_at FROM traslados_cierre_fallos WHERE despacho_id = p) > primera);
  r := traslados_registrar_fallo_cierre(p, 'Tercero', NULL);
  PERFORM pg_temp.chk('S1b registrar repetido sin código: intentos=3 y código NULL',
    r IS TRUE AND (SELECT intentos FROM traslados_cierre_fallos WHERE despacho_id = p) = 3
    AND (SELECT codigo FROM traslados_cierre_fallos WHERE despacho_id = p) IS NULL);
  PERFORM pg_temp.chk('S1b primera_at no cambia entre intentos',
    (SELECT primera_at FROM traslados_cierre_fallos WHERE despacho_id = p) = primera);
  PERFORM pg_temp.chk('S1b una sola fila por parte',
    (SELECT COUNT(*) FROM traslados_cierre_fallos WHERE despacho_id = p) = 1);

  -- Fuera de En_recoleccion (o inexistente / NULL): false y no escribe nada.
  p_creado := pg_temp.mk_parte('p_fal_creado', pg_temp.mk_grupo('FALC'), 'Creado');
  p_pend := pg_temp.mk_parte('p_fal_pend', pg_temp.mk_grupo('FALP'), 'Pendiente_carga');
  PERFORM pg_temp.chk('S1b registrar devuelve false y no escribe si la parte no está En_recoleccion',
    traslados_registrar_fallo_cierre(p_creado, 'x', NULL) IS FALSE
    AND traslados_registrar_fallo_cierre(p_pend, 'x', NULL) IS FALSE
    AND traslados_registrar_fallo_cierre('00000000-0000-4000-8000-0000000000bb', 'x', NULL) IS FALSE
    AND traslados_registrar_fallo_cierre(NULL, 'x', NULL) IS FALSE
    AND NOT EXISTS (SELECT 1 FROM traslados_cierre_fallos WHERE despacho_id IN (p_creado, p_pend)));

  -- Un motivo vacío o en blanco no rompe el CHECK (motivo <> ''): se guarda un texto por defecto.
  -- La llamada va en su propia sentencia: si se leyera la fila en la MISMA sentencia que la
  -- inserta, la subconsulta usaría la foto previa al INSERT y no la vería (falso negativo).
  p_vacio := pg_temp.mk_parte('p_fal_vacio', pg_temp.mk_grupo('FALV'));
  r := traslados_registrar_fallo_cierre(p_vacio, '   ', NULL);
  PERFORM pg_temp.chk('S1b motivo vacío o en blanco se guarda con un texto por defecto (no rompe el CHECK)',
    r IS TRUE
    AND (SELECT motivo FROM traslados_cierre_fallos WHERE despacho_id = p_vacio) = 'El cierre de la parte falló.');

  -- CHECKs de la tabla (insert directo; err() no aborta la transacción).
  p_chk := pg_temp.mk_parte('p_fal_chk', pg_temp.mk_grupo('FALK'));
  f := pg_temp.err(format('INSERT INTO traslados_cierre_fallos (despacho_id, motivo) VALUES (%L, '''')', p_chk));
  PERFORM pg_temp.chk('S1b CHECK motivo: un motivo vacío se rechaza', f ~* 'check constraint');
  f := pg_temp.err(format('INSERT INTO traslados_cierre_fallos (despacho_id, motivo, intentos) VALUES (%L, ''x'', 0)', p_chk));
  PERFORM pg_temp.chk('S1b CHECK intentos: intentos < 1 se rechaza', f ~* 'check constraint');
  f := pg_temp.err(format('INSERT INTO traslados_cierre_fallos (despacho_id, motivo) VALUES (%L, ''x'')',
                          '00000000-0000-4000-8000-0000000000cc'));
  PERFORM pg_temp.chk('S1b FK: no admite un despacho inexistente', f ~* 'foreign key');

  -- Cascada: borrar la parte borra su fallo.
  p_cas := pg_temp.mk_parte('p_fal_cas', pg_temp.mk_grupo('FALD'));
  PERFORM traslados_registrar_fallo_cierre(p_cas, 'x', NULL);
  PERFORM pg_temp.chk('S1b cascada: hay fila antes de borrar la parte',
    EXISTS (SELECT 1 FROM traslados_cierre_fallos WHERE despacho_id = p_cas));
  DELETE FROM traslados_despachos WHERE id = p_cas;
  PERFORM pg_temp.chk('S1b cascada: borrar la parte borra su fallo',
    NOT EXISTS (SELECT 1 FROM traslados_cierre_fallos WHERE despacho_id = p_cas));

  -- Permisos y definición de la función.
  f := 'traslados_registrar_fallo_cierre(uuid,text,text)';
  PERFORM pg_temp.chk('S1b permisos: anon NO ejecuta', NOT has_function_privilege('anon', f, 'EXECUTE'));
  PERFORM pg_temp.chk('S1b permisos: authenticated NO ejecuta', NOT has_function_privilege('authenticated', f, 'EXECUTE'));
  PERFORM pg_temp.chk('S1b permisos: PUBLIC NO ejecuta',
    (SELECT p2.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p2.proacl) a WHERE a.grantee = 0)
       FROM pg_proc p2 WHERE p2.oid = f::regprocedure));
  PERFORM pg_temp.chk('S1b permisos: service_role SÍ ejecuta', has_function_privilege('service_role', f, 'EXECUTE'));
  d := pg_get_functiondef(f::regprocedure);
  PERFORM pg_temp.chk('S1b definición: SECURITY DEFINER, search_path, lock_timeout y FOR SHARE; sin lock de grupo',
    d ~ 'SECURITY DEFINER' AND d ~ 'search_path' AND d ~ 'lock_timeout' AND d ~ 'FOR SHARE'
    AND d !~ 'pg_advisory_xact_lock');
  PERFORM pg_temp.chk('S1b definición: sin sobrecarga (una sola firma)',
    (SELECT COUNT(*) FROM pg_proc p3 JOIN pg_namespace n ON n.oid = p3.pronamespace
      WHERE n.nspname = 'public' AND p3.proname = 'traslados_registrar_fallo_cierre') = 1);
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '049_guardas_cola_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'049_guardas_cola_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
