-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/050_priorizacion_compuerta_cierre.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047, 048, la 049 COMPLETA y la 050.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios ficticios) dentro de una transacción y
-- compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último bloque lanza
-- SIEMPRE un error controlado "050_compuerta_cierre_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   0. Guarda de instalación: la tabla de la 049 existe y el patrón de la guarda aborta con el
--      mensaje esperado cuando falta (la guarda real corre al principio de la 050).
--   1. S1: una parte resuelta pasa a Pendiente_carga; recoleccion_finalizada_at pasa de NULL a un
--      instante posterior a uno tomado justo antes de llamar a la compuerta (el trigger
--      set_updated_at_despachos pisa updated_at con now(): por eso no se compara con él); la compuerta borra el
--      fallo de cierre; la fila devuelta tiene las MISMAS llaves y valores que un SELECT *.
--   2. S2-S3, S6-S7: dueño activo, cola (NULL y ''), un `liberar` que devuelve filas a la cola,
--      dueño `liberada` -> PARTE_SIN_RESOLVER / OK, y el estado NO cambia al rechazar.
--   3. S4-S5: ESTADO_CAMBIADO para parte que no está En_recoleccion, inactiva o de otro grupo;
--      el grupo cerrado NO se mira (cerrarGrupo lo cierra antes).
--   4. PARTE_NO_EXISTE y GRUPO_REQUERIDO.
--   5. S12: «Terminé mi lista» entre dos evaluaciones: antes bloquea, después cierra y lo de
--      quien terminó sigue asignado a quien terminó (la clasificación es cosa del backend).
--   6. PARIDAD con `calcularResolucion` (JS): cada fixture R01..R19 de
--      test/fixtures/priorizacionParidad.js se replica ACÁ con el mismo id: el helper
--      traslados_resolucion_parte debe dar 'en_cola/bloqueantes' igual al literal del fixture y la
--      compuerta debe responder OK (resuelta) o PARTE_SIN_RESOLVER.
--   7. Permisos y definición (SECURITY DEFINER, search_path, lock_timeout, helper STABLE).
--
-- LÍMITE: una sola sesión no prueba la CONCURRENCIA real (los locks de transacción son
-- re-entrantes). La prueba de dos pestañas está en el plan (S2-12): pestaña A hace
-- BEGIN; SELECT traslados_liberar(...) devolviendo filas a la cola sin confirmar; la B (la
-- compuerta) se bloquea en el lock del grupo; al confirmar A, B responde PARTE_SIN_RESOLVER y la
-- parte nunca queda en Pendiente_carga con filas en la cola.
--
-- SEGURIDAD PARA PRODUCCIÓN: este archivo NO ejecuta DDL ni locks sobre tablas existentes (ni
-- ALTER, LOCK TABLE, TRUNCATE, DROP ni CREATE INDEX): solo crea objetos temporales (pg_temp) e
-- inserta/actualiza filas de prueba dentro de la transacción, que termina en ROLLBACK.
-- test/priorizacion.compuerta-sql.test.js lo verifica.
--
-- R14 / R15: la columna `motivo` tiene un CHECK que impide '' / ' ', así que esas filas no pueden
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

/** Sesión del grupo con instantes explícitos (para los empates de abierta_at de los fixtures R). */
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

/** Veredicto de la compuerta: 'OK' | 'PARTE_SIN_RESOLVER' | 'ESTADO_CAMBIADO' | 'PARTE_NO_EXISTE' | ... */
CREATE FUNCTION pg_temp.cierre(p_grupo uuid, p_parte uuid) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM traslados_cerrar_parte_resuelta(p_grupo, p_parte);
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

/** Helper de resolución como 'en_cola/bloqueantes' (bloqueantes = ¿hay alguno?): se compara con el fixture JS. */
CREATE FUNCTION pg_temp.resol(p_grupo uuid, p_parte uuid) RETURNS text
LANGUAGE sql AS $$
  SELECT r.en_cola || '/' || (r.bloqueantes > 0)::text FROM traslados_resolucion_parte(p_grupo, p_parte) r
$$;

CREATE FUNCTION pg_temp.estado(p_parte uuid) RETURNS text
LANGUAGE sql AS $$ SELECT estado FROM traslados_despachos WHERE id = p_parte $$;

-- ─── 0. Guarda de instalación ───────────────────────────────────────────────

DO $$
BEGIN
  PERFORM pg_temp.chk('guarda 050: la tabla traslados_cierre_fallos (049) existe',
    to_regclass('public.traslados_cierre_fallos') IS NOT NULL);
  -- El MISMO patrón de la guarda de la 050 contra una tabla que no existe: aborta con el mensaje esperado.
  PERFORM pg_temp.chk('guarda 050: el patrón aborta con "050 requiere la 049" si la tabla falta',
    pg_temp.err('DO $g$ BEGIN IF to_regclass(''public.tabla_inexistente_050'') IS NULL THEN RAISE EXCEPTION ''050 requiere la 049 (traslados_cierre_fallos no existe)''; END IF; END $g$')
      LIKE '050 requiere la 049%');
END $$;

-- ─── 1. S1: parte resuelta -> Pendiente_carga ───────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; fila jsonb; llaves_fn text[]; llaves_sel text[]; antes timestamptz;
BEGIN
  g := pg_temp.mk_grupo('S1'); p := pg_temp.mk_parte('p_s1', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana', 2);           -- contada: no cuenta
  PERFORM pg_temp.mk_item(p, 'B', 'UND', 'ana', NULL, true);  -- agotada: no cuenta
  PERFORM traslados_registrar_fallo_cierre(p, 'cierre fallido de prueba', 'X');
  PERFORM pg_temp.chk('S1 precondición: hay un fallo de cierre registrado',
    EXISTS (SELECT 1 FROM traslados_cierre_fallos WHERE despacho_id = p));

  -- `antes` es posterior al inicio de la transacción (now()) y a la creación de la parte: el sello
  -- de la compuerta (clock_timestamp) tiene que ser estrictamente posterior, y NULL antes de cerrar.
  PERFORM pg_temp.chk('S1 recoleccion_finalizada_at nulo antes de cerrar',
    (SELECT recoleccion_finalizada_at IS NULL FROM traslados_despachos WHERE id = p));
  antes := clock_timestamp();
  r := traslados_cerrar_parte_resuelta(g, p);
  PERFORM pg_temp.chk('S1 compuerta cierra la parte resuelta: estado Pendiente_carga y devuelve la fila',
    pg_temp.estado(p) = 'Pendiente_carga' AND r->'despacho'->>'estado' = 'Pendiente_carga'
    AND (r->'despacho'->>'id')::uuid = p);
  PERFORM pg_temp.chk('S1 recoleccion_finalizada_at sellado por la compuerta (posterior al instante previo a la llamada)',
    (SELECT recoleccion_finalizada_at > antes AND updated_at IS NOT NULL
       FROM traslados_despachos WHERE id = p));
  PERFORM pg_temp.chk('S1 la compuerta borra el registro de fallo en la misma transacción',
    NOT EXISTS (SELECT 1 FROM traslados_cierre_fallos WHERE despacho_id = p));

  -- Mismas llaves y valores que un SELECT * (lo que devuelve el UPDATE ... .select() de updateStatus).
  fila := to_jsonb((SELECT d FROM traslados_despachos d WHERE d.id = p));
  SELECT array_agg(k ORDER BY k) INTO llaves_fn FROM jsonb_object_keys(r->'despacho') k;
  SELECT array_agg(k ORDER BY k) INTO llaves_sel FROM jsonb_object_keys(fila) k;
  PERFORM pg_temp.chk('S1 la fila devuelta tiene las mismas llaves que SELECT *', llaves_fn = llaves_sel);
  PERFORM pg_temp.chk('S1 la fila devuelta es la fila guardada (mismos valores)', r->'despacho' = fila);

  -- Repetir sobre la parte ya cerrada: carrera.
  PERFORM pg_temp.chk('S4 parte no En_recoleccion (ya Pendiente_carga) -> ESTADO_CAMBIADO',
    pg_temp.cierre(g, p) = 'ESTADO_CAMBIADO');
END $$;

-- ─── 2. Bloqueos: dueño activo, cola, liberar que devuelve filas ────────────

DO $$
DECLARE g uuid; p uuid; v text;
BEGIN
  -- S2: renglón sin tocar de un dueño con sesión activa.
  g := pg_temp.mk_grupo('S2'); p := pg_temp.mk_parte('p_s2', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana');
  PERFORM pg_temp.mk_ses(g, 'ana', 'activa', now() - interval '1 hour');
  PERFORM pg_temp.chk('S2 dueno activo bloquea -> PARTE_SIN_RESOLVER', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');
  PERFORM pg_temp.chk('S2 el estado no cambia tras PARTE_SIN_RESOLVER', pg_temp.estado(p) = 'En_recoleccion');

  -- S3: un `liberar` devuelve a la cola lo sin tocar de ana DESPUÉS de que JS juzgó la parte resuelta.
  g := pg_temp.mk_grupo('S3'); p := pg_temp.mk_parte('p_s3', g);
  PERFORM pg_temp.mk_item(p, 'A'); PERFORM pg_temp.mk_item(p, 'B');
  PERFORM traslados_reclamar(g, 'ana', 5, 40, false);
  PERFORM pg_temp.chk('S3 precondición: ana retiene lo sin tocar (la parte NO está resuelta)',
    pg_temp.resol(g, p) = '0/true');
  PERFORM traslados_liberar(g, 'ana', 'jornada', NULL);
  PERFORM pg_temp.chk('S3 la cola con filas tras liberar -> PARTE_SIN_RESOLVER (nunca Pendiente_carga con cola)',
    pg_temp.resol(g, p) = '2/false' AND pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER' AND pg_temp.estado(p) = 'En_recoleccion');

  -- S6: dueño con sesión liberada y sin otros bloqueos.
  g := pg_temp.mk_grupo('S6'); p := pg_temp.mk_parte('p_s6', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana');
  PERFORM pg_temp.mk_ses(g, 'ana', 'liberada', now() - interval '2 hour', now() - interval '1 hour');
  PERFORM pg_temp.chk('S6 dueno liberada no bloquea -> OK', pg_temp.cierre(g, p) = 'OK' AND pg_temp.estado(p) = 'Pendiente_carga');

  -- S7: sin dueño (NULL y '') bloquea.
  g := pg_temp.mk_grupo('S7A'); p := pg_temp.mk_parte('p_s7a', g);
  PERFORM pg_temp.mk_item(p, 'A');
  PERFORM pg_temp.chk('S7 sin dueno (NULL) -> PARTE_SIN_RESOLVER', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');
  g := pg_temp.mk_grupo('S7B'); p := pg_temp.mk_parte('p_s7b', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', '');
  PERFORM pg_temp.chk('S7 sin dueno (cadena vacía, X0) -> PARTE_SIN_RESOLVER', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');
END $$;

-- ─── 3. S4-S5: ESTADO_CAMBIADO ──────────────────────────────────────────────

DO $$
DECLARE g uuid; g2 uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('S4A'); p := pg_temp.mk_parte('p_s4a', g, 'Creado');
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana', 1);
  PERFORM pg_temp.chk('S4 parte no En_recoleccion (Creado) -> ESTADO_CAMBIADO', pg_temp.cierre(g, p) = 'ESTADO_CAMBIADO');

  g := pg_temp.mk_grupo('S4B'); p := pg_temp.mk_parte('p_s4b', g, 'En_recoleccion', true);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana', 1);
  PERFORM pg_temp.chk('S4 parte inactiva -> ESTADO_CAMBIADO y no cambia', pg_temp.cierre(g, p) = 'ESTADO_CAMBIADO' AND pg_temp.estado(p) = 'En_recoleccion');

  g := pg_temp.mk_grupo('S5A'); g2 := pg_temp.mk_grupo('S5B');
  p := pg_temp.mk_parte('p_s5', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana', 1);
  PERFORM pg_temp.chk('S5 parte de otro grupo -> ESTADO_CAMBIADO (carrera, no se cierra)',
    pg_temp.cierre(g2, p) = 'ESTADO_CAMBIADO' AND pg_temp.estado(p) = 'En_recoleccion');

  -- El estado del GRUPO no se mira: cerrarGrupo lo cierra primero y después cierra las partes.
  g := pg_temp.mk_grupo('S5C', 'cerrado'); p := pg_temp.mk_parte('p_s5c', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana', 1);
  PERFORM pg_temp.chk('S5 grupo cerrado: la compuerta no mira el estado del grupo -> OK', pg_temp.cierre(g, p) = 'OK');
END $$;

-- ─── 4. Entradas inválidas ──────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('NOEX'); p := pg_temp.mk_parte('p_noex', g);
  PERFORM pg_temp.chk('PARTE_NO_EXISTE: id inexistente',
    pg_temp.err(format('SELECT traslados_cerrar_parte_resuelta(%L, ''00000000-0000-4000-8000-0000000000aa'')', g))
      = 'TRASLADOS_PARTE_NO_EXISTE');
  PERFORM pg_temp.chk('PARTE_NO_EXISTE: parte NULL',
    pg_temp.err(format('SELECT traslados_cerrar_parte_resuelta(%L, NULL)', g)) = 'TRASLADOS_PARTE_NO_EXISTE');
  PERFORM pg_temp.chk('GRUPO_REQUERIDO: grupo NULL',
    pg_temp.err(format('SELECT traslados_cerrar_parte_resuelta(NULL, %L)', p)) = 'TRASLADOS_GRUPO_REQUERIDO');
END $$;

-- ─── 5. S12: «Terminé mi lista» entre dos evaluaciones ──────────────────────

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('S12'); p := pg_temp.mk_parte('p_s12', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', NULL, 2);  -- ya contado por otro
  PERFORM pg_temp.mk_item(p, 'B'); PERFORM pg_temp.mk_item(p, 'C');
  PERFORM traslados_reclamar(g, 'bob', 5, 40, false);  -- bob retiene B y C sin tocar
  PERFORM pg_temp.chk('S12 antes de terminar, la compuerta bloquea (bob activo con filas sin tocar)',
    pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');
  PERFORM traslados_terminar(g, 'bob');
  PERFORM pg_temp.chk('S12 terminar entre evaluaciones: la compuerta ahora cierra y lo de bob queda asignado a bob',
    pg_temp.cierre(g, p) = 'OK' AND pg_temp.estado(p) = 'Pendiente_carga'
    AND (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND lower(asignado_a) = 'bob'
                                               AND cantidad_despachador IS NULL) = 2);
END $$;

-- ─── 6. Paridad con calcularResolucion (fixtures R01..R19) ──────────────────
-- Cada caso: grupo propio con una parte En_recoleccion, las filas y sesiones del fixture. Se compara
-- el helper ('en_cola/hay_bloqueantes') con el literal del fixture y el veredicto de la compuerta
-- (OK si resuelta, PARTE_SIN_RESOLVER si no). Instantes: T1 08:00, T2 09:00, T3 10:00 UTC.

DO $$
DECLARE g uuid; p uuid;
  t1 timestamptz := '2026-11-30 08:00:00+00';
  t2 timestamptz := '2026-11-30 09:00:00+00';
  t3 timestamptz := '2026-11-30 10:00:00+00';
BEGIN
  -- R01: dueño Ana con sesión ana activa
  g := pg_temp.mk_grupo('R01'); p := pg_temp.mk_parte('p_r01', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'Ana'); PERFORM pg_temp.mk_ses(g, 'ana', 'activa', t1);
  PERFORM pg_temp.chk('R01 dueño Ana con sesión ana activa bloquea', pg_temp.resol(g, p) = '0/true');
  PERFORM pg_temp.chk('R01 compuerta', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');

  -- R02: dueño ' ana ' con sesión ANA terminada
  g := pg_temp.mk_grupo('R02'); p := pg_temp.mk_parte('p_r02', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', ' ana '); PERFORM pg_temp.mk_ses(g, 'ANA', 'terminada', t1, t2);
  PERFORM pg_temp.chk('R02 dueño con espacios y sesión ANA terminada no bloquea', pg_temp.resol(g, p) = '0/false');
  PERFORM pg_temp.chk('R02 compuerta', pg_temp.cierre(g, p) = 'OK');

  -- R03: Ñandú con sesión ñandú activa
  g := pg_temp.mk_grupo('R03'); p := pg_temp.mk_parte('p_r03', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'Ñandú'); PERFORM pg_temp.mk_ses(g, 'ñandú', 'activa', t1);
  PERFORM pg_temp.chk('R03 no ASCII: Ñandú con sesión ñandú activa bloquea', pg_temp.resol(g, p) = '0/true');
  PERFORM pg_temp.chk('R03 compuerta', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');

  -- R04: ñandú con sesión Ñandú terminada
  g := pg_temp.mk_grupo('R04'); p := pg_temp.mk_parte('p_r04', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ñandú'); PERFORM pg_temp.mk_ses(g, 'Ñandú', 'terminada', t1, t2);
  PERFORM pg_temp.chk('R04 no ASCII: ñandú con sesión Ñandú terminada no bloquea', pg_temp.resol(g, p) = '0/false');
  PERFORM pg_temp.chk('R04 compuerta', pg_temp.cierre(g, p) = 'OK');

  -- R05: X0 asignado_a ''
  g := pg_temp.mk_grupo('R05'); p := pg_temp.mk_parte('p_r05', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', '');
  PERFORM pg_temp.chk('R05 X0 asignado_a vacío cuenta como cola', pg_temp.resol(g, p) = '1/false');
  PERFORM pg_temp.chk('R05 compuerta', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');

  -- R06: NULL y '' son cola
  g := pg_temp.mk_grupo('R06'); p := pg_temp.mk_parte('p_r06', g);
  PERFORM pg_temp.mk_item(p, 'A'); PERFORM pg_temp.mk_item(p, 'B', 'UND', '');
  PERFORM pg_temp.chk('R06 sin dueño (NULL y vacío): las dos son cola', pg_temp.resol(g, p) = '2/false');
  PERFORM pg_temp.chk('R06 compuerta', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');

  -- R07: liberada antigua + activa nueva
  g := pg_temp.mk_grupo('R07'); p := pg_temp.mk_parte('p_r07', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana');
  PERFORM pg_temp.mk_ses(g, 'ana', 'liberada', t1, t2); PERFORM pg_temp.mk_ses(g, 'ana', 'activa', t3);
  PERFORM pg_temp.chk('R07 liberada antigua y activa nueva: manda la activa', pg_temp.resol(g, p) = '0/true');
  PERFORM pg_temp.chk('R07 compuerta', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');

  -- R08: EMPATE de abierta_at (liberada + activa con el mismo instante): gana la activa
  g := pg_temp.mk_grupo('R08'); p := pg_temp.mk_parte('p_r08', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana');
  PERFORM pg_temp.mk_ses(g, 'ana', 'liberada', t1, t2); PERFORM pg_temp.mk_ses(g, 'ana', 'activa', t1);
  PERFORM pg_temp.chk('R08 empate de abierta_at: gana la activa (bloquea), igual que el JS', pg_temp.resol(g, p) = '0/true');
  PERFORM pg_temp.chk('R08 compuerta', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');

  -- R09: terminada
  g := pg_temp.mk_grupo('R09'); p := pg_temp.mk_parte('p_r09', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana'); PERFORM pg_temp.mk_ses(g, 'ana', 'terminada', t1, t2);
  PERFORM pg_temp.chk('R09 dueño con sesión terminada no bloquea', pg_temp.resol(g, p) = '0/false');
  PERFORM pg_temp.chk('R09 compuerta', pg_temp.cierre(g, p) = 'OK');

  -- R10: liberada
  g := pg_temp.mk_grupo('R10'); p := pg_temp.mk_parte('p_r10', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana'); PERFORM pg_temp.mk_ses(g, 'ana', 'liberada', t1, t2);
  PERFORM pg_temp.chk('R10 dueño con sesión liberada no bloquea', pg_temp.resol(g, p) = '0/false');
  PERFORM pg_temp.chk('R10 compuerta', pg_temp.cierre(g, p) = 'OK');

  -- R11: dueño sin sesión conocida
  g := pg_temp.mk_grupo('R11'); p := pg_temp.mk_parte('p_r11', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana'); PERFORM pg_temp.mk_ses(g, 'bob', 'terminada', t1, t2);
  PERFORM pg_temp.chk('R11 dueño SIN sesión conocida bloquea', pg_temp.resol(g, p) = '0/true');
  PERFORM pg_temp.chk('R11 compuerta', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');

  -- R12: parte vacía
  g := pg_temp.mk_grupo('R12'); p := pg_temp.mk_parte('p_r12', g);
  PERFORM pg_temp.chk('R12 parte vacía: resuelta', pg_temp.resol(g, p) = '0/false');
  PERFORM pg_temp.chk('R12 compuerta', pg_temp.cierre(g, p) = 'OK');

  -- R13: renglones tocados no cuentan aunque el dueño siga activo
  g := pg_temp.mk_grupo('R13'); p := pg_temp.mk_parte('p_r13', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana', 2); PERFORM pg_temp.mk_item(p, 'B', 'UND', 'ana', NULL, true);
  PERFORM pg_temp.mk_ses(g, 'ana', 'activa', t1);
  PERFORM pg_temp.chk('R13 renglones tocados no bloquean aunque el dueño siga activo', pg_temp.resol(g, p) = '0/false');
  PERFORM pg_temp.chk('R13 compuerta', pg_temp.cierre(g, p) = 'OK');

  -- R14 / R15: motivo '' (sin tocar) vs ' ' (tocado). El CHECK de `motivo` impide esas filas:
  -- se prueba el predicado que usa el helper (igual que esMovibleAParte2: `!item.motivo`).
  PERFORM pg_temp.chk('R14 motivo vacío es sin tocar (el dueño activo bloquearía): predicado',
    traslados_item_sin_tocar(NULL, '', false));
  PERFORM pg_temp.chk('R15 motivo " " es motivo (tocado, no bloquea): predicado',
    NOT traslados_item_sin_tocar(NULL, ' ', false));

  -- R16: dueño con tab final
  g := pg_temp.mk_grupo('R16'); p := pg_temp.mk_parte('p_r16', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', E'Ana\t'); PERFORM pg_temp.mk_ses(g, 'ana', 'activa', t1);
  PERFORM pg_temp.chk('R16 dueño con tab final se recorta como trim() de JS y bloquea', pg_temp.resol(g, p) = '0/true');
  PERFORM pg_temp.chk('R16 compuerta', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');

  -- R17: dueño terminado (no bloquea) pero queda un renglón en la cola
  g := pg_temp.mk_grupo('R17'); p := pg_temp.mk_parte('p_r17', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana'); PERFORM pg_temp.mk_item(p, 'B');
  PERFORM pg_temp.mk_ses(g, 'ana', 'terminada', t1, t2);
  PERFORM pg_temp.chk('R17 dueño terminado pero con un renglón en la cola: no resuelta', pg_temp.resol(g, p) = '1/false');
  PERFORM pg_temp.chk('R17 compuerta', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');

  -- R18: cantidad_despachador 0 sin motivo es SIN TOCAR (como null): el dueño activo bloquea
  g := pg_temp.mk_grupo('R18'); p := pg_temp.mk_parte('p_r18', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana', 0); PERFORM pg_temp.mk_ses(g, 'ana', 'activa', t1);
  PERFORM pg_temp.chk('R18 cantidad 0 sin motivo es sin tocar: el dueño activo bloquea', pg_temp.resol(g, p) = '0/true');
  PERFORM pg_temp.chk('R18 compuerta', pg_temp.cierre(g, p) = 'PARTE_SIN_RESOLVER');

  -- R19: la misma fila con el dueño terminado: no bloquea
  g := pg_temp.mk_grupo('R19'); p := pg_temp.mk_parte('p_r19', g);
  PERFORM pg_temp.mk_item(p, 'A', 'UND', 'ana', 0); PERFORM pg_temp.mk_ses(g, 'ana', 'terminada', t1, t2);
  PERFORM pg_temp.chk('R19 cantidad 0 sin motivo con dueño terminado no bloquea', pg_temp.resol(g, p) = '0/false');
  PERFORM pg_temp.chk('R19 compuerta', pg_temp.cierre(g, p) = 'OK');
END $$;

-- ─── 7. Permisos y definición ───────────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'traslados_cerrar_parte_resuelta(uuid,uuid)',
    'traslados_resolucion_parte(uuid,uuid)']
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

  d := pg_get_functiondef('traslados_cerrar_parte_resuelta(uuid,uuid)'::regprocedure);
  PERFORM pg_temp.chk('definición: la compuerta toma el lock del grupo, bloquea la parte y NO bloquea renglones',
    d ~ 'pg_advisory_xact_lock' AND d ~ 'FOR UPDATE' AND d !~ 'FOR UPDATE OF' AND d !~ 'FROM traslados_items');
  PERFORM pg_temp.chk('definición: el helper es STABLE (provolatile = s) y sin lock de grupo',
    (SELECT provolatile = 's' FROM pg_proc WHERE oid = 'traslados_resolucion_parte(uuid,uuid)'::regprocedure)
    AND pg_get_functiondef('traslados_resolucion_parte(uuid,uuid)'::regprocedure) !~ 'pg_advisory_xact_lock');
  PERFORM pg_temp.chk('definición: sin sobrecargas (una sola firma por función)',
    (SELECT COUNT(*) FROM pg_proc p3 JOIN pg_namespace n ON n.oid = p3.pronamespace
      WHERE n.nspname = 'public' AND p3.proname IN ('traslados_cerrar_parte_resuelta', 'traslados_resolucion_parte')) = 2);
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '050_compuerta_cierre_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'050_compuerta_cierre_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
