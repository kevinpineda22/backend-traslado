-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/070_reactivar_parte_reabre_grupo.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 070.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios ficticios) dentro de una transacción y
-- compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último bloque lanza
-- SIEMPRE un error controlado "070_reactivar_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   1. Grupo abierto: igual que antes (mismo grupo, mismo parte_num).
--   2. Grupo cerrado sin otro abierto: se reabre y la cola entrega los renglones.
--   3. Grupo cerrado con otro abierto en la ruta: la parte se mueve y toma el número siguiente.
--   4. Casos no reactivables: siguen fallando y no reabren ni mueven nada.
--   5. Permisos y definición.
--   6. Cierre automático: cierra lo terminado / congelado; no cierra con partes vivas o reactivadas.
--
-- LÍMITE: una sola sesión no prueba la CONCURRENCIA real ni la carrera de reapertura (23505).
--
-- SEGURIDAD PARA PRODUCCIÓN: no ejecuta DDL ni locks sobre tablas existentes: solo crea objetos
-- temporales (pg_temp) e inserta/actualiza filas de prueba dentro de una transacción con ROLLBACK.
-- ---------------------------------------------------------------------------

BEGIN;

CREATE TEMP TABLE _res (n serial PRIMARY KEY, nombre text NOT NULL, ok boolean NOT NULL);
CREATE TEMP TABLE _ids (k text PRIMARY KEY, v uuid NOT NULL);

CREATE FUNCTION pg_temp.chk(p_nombre text, p_cond boolean) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO _res (nombre, ok) VALUES (p_nombre, COALESCE(p_cond, false));
$$;

CREATE FUNCTION pg_temp.mk_grupo(p_k text, p_estado text DEFAULT 'abierto') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  -- Un solo grupo abierto por ruta: cada escenario usa un destino propio.
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', 'TST-' || p_k, p_estado) RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_parte(p_grupo uuid, p_estado text DEFAULT 'En_recoleccion',
                                 p_inactivo boolean DEFAULT false) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, inactivo)
  VALUES ('llano', 'TST-O', 'TST-D', p_estado, p_grupo, now() - interval '1 day', p_inactivo)
  RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_asignado text DEFAULT NULL,
                                p_cantidad numeric DEFAULT NULL, p_agotado boolean DEFAULT false,
                                p_motivo text DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino,
                               cantidad_admin, asignado_a, cantidad_despachador, agotado, motivo)
  VALUES (p_desp, p_codigo, 'UND', 5, 1, 1, p_asignado, p_cantidad, p_agotado, p_motivo) RETURNING id INTO v;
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

/** Veredicto de cerrar: 'OK' o el código sin el prefijo TRASLADOS_. */
CREATE FUNCTION pg_temp.cerrar(p_grupo uuid, p_parte uuid, p_usuario text DEFAULT 'disp') RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM traslados_cerrar_traslado(p_grupo, p_parte, p_usuario);
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

CREATE FUNCTION pg_temp.reactivar(p_grupo uuid, p_parte uuid, p_admin text DEFAULT 'admin') RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM traslados_reactivar_parte_cerrada(p_grupo, p_parte, p_admin);
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

CREATE FUNCTION pg_temp.estado(p_parte uuid) RETURNS text
LANGUAGE sql AS $$ SELECT estado FROM traslados_despachos WHERE id = p_parte $$;

CREATE FUNCTION pg_temp.motivo(p_item uuid) RETURNS text
LANGUAGE sql AS $$ SELECT motivo FROM traslados_items WHERE id = p_item $$;

/** Congela una parte nueva (parte_num dado) con dos renglones sin recolectar. */
CREATE FUNCTION pg_temp.mk_congelada(p_grupo uuid, p_k text, p_num int) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  v := pg_temp.mk_parte(p_grupo);
  UPDATE traslados_despachos SET destino = 'TST-' || p_k, parte_num = p_num WHERE id = v;
  PERFORM pg_temp.mk_item(v, 'B');
  PERFORM pg_temp.mk_item(v, 'C', 'bea');
  PERFORM traslados_cerrar_traslado(p_grupo, v, 'disp');
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.cerrar_grupo(p_grupo uuid) RETURNS void
LANGUAGE sql AS $$ UPDATE traslados_grupos SET estado = 'cerrado', cerrado_at = now() WHERE id = p_grupo $$;

/** true si los 2 renglones volvieron a la cola sin dueño ni motivo. */
CREATE FUNCTION pg_temp.devueltos(p_parte uuid) RETURNS boolean
LANGUAGE sql AS $$
  SELECT COUNT(*) = 2 AND bool_and(motivo IS NULL AND asignado_a IS NULL AND cantidad_despachador IS NULL)
    FROM traslados_items WHERE despacho_id = p_parte
$$;

-- ─── 1. Grupo abierto: sin cambios de comportamiento ────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('A1'); p := pg_temp.mk_congelada(g, 'A1', 3);
  UPDATE traslados_despachos SET publicado_at = now() - interval '10 days' WHERE id = p;
  r := traslados_reactivar_parte_cerrada(g, p, 'admin@x.com');
  PERFORM pg_temp.chk('abierto: respuesta con grupo_id propio, sin reabrir ni mover',
    (r->>'grupo_id')::uuid = g AND NOT (r->>'grupo_reabierto')::boolean AND NOT (r->>'movido_a_grupo')::boolean
    AND (r->>'devueltos_a_cola')::int = 2 AND NOT (r->>'inactivo')::boolean);
  PERFORM pg_temp.chk('abierto: la parte conserva grupo y parte_num',
    (SELECT grupo_id = g AND parte_num = 3 AND inactivo IS NOT TRUE FROM traslados_despachos WHERE id = p));
  PERFORM pg_temp.chk('abierto: no cambia publicado_at',
    (SELECT publicado_at = now() - interval '10 days' FROM traslados_despachos WHERE id = p));
  PERFORM pg_temp.chk('abierto: renglones de vuelta en la cola', pg_temp.devueltos(p));
END $$;

-- ─── 2. Cerrado y sin otro grupo abierto: se reabre ─────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; q jsonb;
BEGIN
  g := pg_temp.mk_grupo('B1'); p := pg_temp.mk_congelada(g, 'B1', 4);
  UPDATE traslados_despachos SET publicado_at = now() - interval '10 days' WHERE id = p;
  PERFORM pg_temp.cerrar_grupo(g);
  r := traslados_reactivar_parte_cerrada(g, p, 'admin@x.com');
  PERFORM pg_temp.chk('cerrado solo: grupo_reabierto y no movido',
    (r->>'grupo_id')::uuid = g AND (r->>'grupo_reabierto')::boolean AND NOT (r->>'movido_a_grupo')::boolean);
  PERFORM pg_temp.chk('cerrado solo: grupo abierto y cerrado_at nulo',
    (SELECT estado = 'abierto' AND cerrado_at IS NULL FROM traslados_grupos WHERE id = g));
  PERFORM pg_temp.chk('cerrado solo: la parte conserva grupo y parte_num',
    (SELECT grupo_id = g AND parte_num = 4 AND inactivo IS NOT TRUE FROM traslados_despachos WHERE id = p));
  PERFORM pg_temp.chk('cerrado solo: no cambia publicado_at',
    (SELECT publicado_at = now() - interval '10 days' FROM traslados_despachos WHERE id = p));
  PERFORM pg_temp.chk('cerrado solo: renglones de vuelta en la cola', pg_temp.devueltos(p));
  q := traslados_reclamar(g, 'zoe', 120, 40, false);
  PERFORM pg_temp.chk('cerrado solo: la cola entrega los 2 renglones', (q->>'nuevos_renglones')::int = 2);
END $$;

-- ─── 3. Cerrado y con otro grupo abierto: se mueve ──────────────────────────

DO $$
DECLARE ga uuid; gb uuid; p uuid; pb uuid; r jsonb; q jsonb;
BEGIN
  ga := pg_temp.mk_grupo('C1'); p := pg_temp.mk_congelada(ga, 'C1', 2);
  PERFORM pg_temp.cerrar_grupo(ga);
  gb := pg_temp.mk_grupo('C1');
  pb := pg_temp.mk_parte(gb);
  UPDATE traslados_despachos SET destino = 'TST-C1', parte_num = 7 WHERE id = pb;
  UPDATE traslados_despachos SET publicado_at = now() - interval '10 days' WHERE id = p;   -- parte vieja

  r := traslados_reactivar_parte_cerrada(ga, p, 'admin@x.com');
  PERFORM pg_temp.chk('otro abierto: movido al grupo abierto, sin reabrir',
    (r->>'grupo_id')::uuid = gb AND (r->>'movido_a_grupo')::boolean AND NOT (r->>'grupo_reabierto')::boolean
    AND (r->'despacho'->>'grupo_id')::uuid = gb);
  PERFORM pg_temp.chk('otro abierto: la parte queda en el destino con parte_num 8 (mayor 7 + 1)',
    (SELECT grupo_id = gb AND parte_num = 8 AND inactivo IS NOT TRUE FROM traslados_despachos WHERE id = p));
  PERFORM pg_temp.chk('otro abierto: la parte movida queda ÚLTIMA por la clave de la vista (publicado_at)',
    (SELECT id = p FROM traslados_despachos WHERE grupo_id = gb AND estado <> 'Borrador'
      ORDER BY COALESCE(publicado_at, created_at) DESC, id DESC LIMIT 1));
  PERFORM pg_temp.chk('otro abierto: el origen sigue cerrado y el destino abierto',
    (SELECT estado = 'cerrado' FROM traslados_grupos WHERE id = ga)
    AND (SELECT estado = 'abierto' FROM traslados_grupos WHERE id = gb));
  PERFORM pg_temp.chk('otro abierto: renglones de vuelta en la cola', pg_temp.devueltos(p));
  q := traslados_reclamar(gb, 'zoe', 120, 40, false);
  PERFORM pg_temp.chk('otro abierto: la cola del destino entrega los 2 renglones', (q->>'nuevos_renglones')::int = 2);
  PERFORM pg_temp.chk('otro abierto: con el grupo anterior -> PARTE_OTRO_GRUPO',
    pg_temp.reactivar(ga, p) = 'PARTE_OTRO_GRUPO');
END $$;

-- ─── 4. No reactivables: no reabren ni mueven ───────────────────────────────

DO $$
DECLARE g uuid; p uuid; p2 uuid; p3 uuid;
BEGIN
  g := pg_temp.mk_grupo('D1');
  p := pg_temp.mk_congelada(g, 'D1', 1);
  PERFORM pg_temp.mk_item(p, 'Z', 'ana', 3);                       -- recolectado aparecido después
  p2 := pg_temp.mk_parte(g, 'En_recoleccion', true);               -- inactiva sin marcador
  p3 := pg_temp.mk_parte(g, 'Pendiente_carga');
  PERFORM pg_temp.cerrar_grupo(g);

  PERFORM pg_temp.chk('no reactivable: con recolectado', pg_temp.reactivar(g, p) = 'NO_REACTIVABLE');
  PERFORM pg_temp.chk('no reactivable: inactiva sin marcador', pg_temp.reactivar(g, p2) = 'NO_REACTIVABLE');
  PERFORM pg_temp.chk('no reactivable: parte que ya avanzó', pg_temp.reactivar(g, p3) = 'NO_REACTIVABLE');
  PERFORM pg_temp.chk('error: admin vacío', pg_temp.reactivar(g, p, ' ') = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('error: parte inexistente',
    pg_temp.reactivar(g, '00000000-0000-4000-8000-000000000000') = 'PARTE_NO_EXISTE');
  PERFORM pg_temp.chk('error: grupo inexistente',
    pg_temp.reactivar('00000000-0000-4000-8000-000000000000', p) = 'GRUPO_NO_EXISTE');
  PERFORM pg_temp.chk('rechazos: el grupo sigue cerrado y la parte congelada',
    (SELECT estado = 'cerrado' AND cerrado_at IS NOT NULL FROM traslados_grupos WHERE id = g)
    AND (SELECT inactivo AND grupo_id = g FROM traslados_despachos WHERE id = p));
END $$;

-- ─── 5. Permisos y definición ───────────────────────────────────────────────

DO $$
DECLARE f text := 'traslados_reactivar_parte_cerrada(uuid,uuid,text)'; d text;
BEGIN
  PERFORM pg_temp.chk('permisos: anon NO ejecuta', NOT has_function_privilege('anon', f, 'EXECUTE'));
  PERFORM pg_temp.chk('permisos: authenticated NO ejecuta', NOT has_function_privilege('authenticated', f, 'EXECUTE'));
  PERFORM pg_temp.chk('permisos: service_role SÍ ejecuta', has_function_privilege('service_role', f, 'EXECUTE'));
  d := pg_get_functiondef(f::regprocedure);
  PERFORM pg_temp.chk('definición: SECURITY DEFINER, search_path, lock_timeout y lock de grupo',
    d ~ 'SECURITY DEFINER' AND d ~ 'search_path' AND d ~ 'lock_timeout' AND d ~ 'pg_advisory_xact_lock');
  PERFORM pg_temp.chk('definición: sin sobrecargas',
    (SELECT COUNT(*) = 1 FROM pg_proc p3 JOIN pg_namespace n ON n.oid = p3.pronamespace
      WHERE n.nspname = 'public' AND p3.proname = 'traslados_reactivar_parte_cerrada'));
END $$;

-- ─── 6. Cierre automático del grupo ─────────────────────────────────────────

CREATE FUNCTION pg_temp.cerrar_si(p_grupo uuid) RETURNS boolean
LANGUAGE sql AS $$ SELECT (traslados_cerrar_grupo_si_terminado(p_grupo)->>'cerrado')::boolean $$;

CREATE FUNCTION pg_temp.abierto(p_grupo uuid) RETURNS boolean
LANGUAGE sql AS $$ SELECT estado = 'abierto' AND cerrado_at IS NULL FROM traslados_grupos WHERE id = p_grupo $$;

DO $$
DECLARE g uuid; p uuid; e text;
BEGIN
  g := pg_temp.mk_grupo('F1');
  PERFORM pg_temp.chk('cierre: sin partes no cierra', NOT pg_temp.cerrar_si(g) AND pg_temp.abierto(g));
  PERFORM pg_temp.mk_parte(g, 'Borrador');
  PERFORM pg_temp.chk('cierre: solo Borrador no cierra', NOT pg_temp.cerrar_si(g) AND pg_temp.abierto(g));
  FOREACH e IN ARRAY ARRAY['Recolectado','En_recepcion','Auditado','Rechazado','Recibido_con_inconsistencia']
  LOOP
    PERFORM pg_temp.mk_parte(g, e);
  END LOOP;
  p := pg_temp.mk_congelada(g, 'F1', 9);
  PERFORM pg_temp.chk('cierre: terminales y congelada -> cierra', pg_temp.cerrar_si(g));
  -- En otra sentencia: la subconsulta usa el snapshot previo a la llamada.
  PERFORM pg_temp.chk('cierre: queda cerrado con cerrado_at',
    (SELECT estado = 'cerrado' AND cerrado_at IS NOT NULL FROM traslados_grupos WHERE id = g));
  PERFORM pg_temp.chk('cierre: ya cerrado no hace nada', NOT pg_temp.cerrar_si(g));

  g := pg_temp.mk_grupo('F2');
  PERFORM pg_temp.mk_parte(g, 'Auditado');
  p := pg_temp.mk_parte(g, 'Creado');
  PERFORM pg_temp.chk('cierre: con una parte viva no cierra', NOT pg_temp.cerrar_si(g) AND pg_temp.abierto(g));
  UPDATE traslados_despachos SET inactivo = true WHERE id = p;
  PERFORM pg_temp.chk('cierre: inactiva sin marca de la 056 no cierra', NOT pg_temp.cerrar_si(g) AND pg_temp.abierto(g));

  g := pg_temp.mk_grupo('F3'); p := pg_temp.mk_congelada(g, 'F3', 1);
  PERFORM traslados_reactivar_parte_cerrada(g, p, 'admin@x.com');
  PERFORM pg_temp.chk('cierre: no cierra el grupo de una parte reactivada', NOT pg_temp.cerrar_si(g) AND pg_temp.abierto(g));

  PERFORM pg_temp.chk('cierre: grupo inexistente no hace nada',
    NOT pg_temp.cerrar_si('00000000-0000-4000-8000-000000000000'));
  PERFORM pg_temp.chk('cierre: permisos solo service_role',
    NOT has_function_privilege('anon', 'traslados_cerrar_grupo_si_terminado(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'traslados_cerrar_grupo_si_terminado(uuid)', 'EXECUTE')
    AND has_function_privilege('service_role', 'traslados_cerrar_grupo_si_terminado(uuid)', 'EXECUTE'));
  PERFORM pg_temp.chk('cierre: SECURITY DEFINER, search_path, lock_timeout y lock de grupo',
    pg_get_functiondef('traslados_cerrar_grupo_si_terminado(uuid)'::regprocedure)
      ~ 'SECURITY DEFINER.*search_path.*lock_timeout.*pg_advisory_xact_lock');
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '070_reactivar_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'070_reactivar_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
