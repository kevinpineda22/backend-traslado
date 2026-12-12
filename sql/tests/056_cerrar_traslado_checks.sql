-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/056_cerrar_traslado_sin_recolectar.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047 a la 055 y la 056.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios ficticios) dentro de una transacción y
-- compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último bloque lanza
-- SIEMPRE un error controlado "056_cerrar_traslado_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   1. CHECK de motivos: acepta 'cerrado_sin_recolectar' y los anteriores; rechaza uno inventado.
--   2. Cierre con recolectados: marca solo lo sin tocar (cola y asignado), no toca lo contado,
--      pasa a Pendiente_carga con recoleccion_finalizada_at, borra el fallo de cierre y cuenta
--      solo a los usuarios con la última sesión 'activa'. El conteo da lo mismo sin escribir.
--   3. Cierre sin recolectados: conserva el estado, queda inactiva con el motivo de texto y la cola
--      (traslados_reclamar) no le entrega nada.
--   4. Reactivación: limpia marcadores, devuelve los renglones a la cola (reclamar los toma de
--      nuevo) y se rechaza (NO_REACTIVABLE) si hay recolectados o no la cerró esta función.
--   5. Errores: usuario vacío, grupo cerrado, parte de otro grupo / inexistente / inactiva / ya
--      cerrada.
--   6. Casos límite: agotado y motivo previo cuentan como recolectado.
--   7. Permisos y definición (SECURITY DEFINER, search_path, lock_timeout, lock del grupo primero).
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

-- ─── 1. CHECK de motivos ────────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('K1'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.chk('CHECK: acepta cerrado_sin_recolectar',
    pg_temp.err(format('INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin, motivo) VALUES (%L, ''K1'', ''UND'', 5, 1, 1, ''cerrado_sin_recolectar'')', p)) = 'sin error');
  PERFORM pg_temp.chk('CHECK: sigue aceptando sin_stock',
    pg_temp.err(format('INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin, motivo) VALUES (%L, ''K2'', ''UND'', 5, 1, 1, ''sin_stock'')', p)) = 'sin error');
  PERFORM pg_temp.chk('CHECK: sigue aceptando surtido_parcial',
    pg_temp.err(format('INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin, motivo) VALUES (%L, ''K3'', ''UND'', 5, 1, 1, ''surtido_parcial'')', p)) = 'sin error');
  PERFORM pg_temp.chk('CHECK: rechaza un motivo inventado',
    pg_temp.err(format('INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin, motivo) VALUES (%L, ''K4'', ''UND'', 5, 1, 1, ''inventado'')', p)) <> 'sin error');
END $$;

-- ─── 2. Cierre con recolectados ─────────────────────────────────────────────

DO $$
DECLARE
  g uuid; p uuid; a uuid; b uuid; c uuid; d uuid; r jsonb; cnt jsonb; t0 timestamptz;
BEGIN
  g := pg_temp.mk_grupo('C1'); p := pg_temp.mk_parte(g);
  a := pg_temp.mk_item(p, 'A', 'ana', 5);       -- recolectado
  b := pg_temp.mk_item(p, 'B');                  -- sin tocar, en la cola
  c := pg_temp.mk_item(p, 'C', 'bea');           -- sin tocar, dueña activa
  d := pg_temp.mk_item(p, 'D', 'ana');           -- sin tocar, dueña terminada
  PERFORM pg_temp.mk_ses(g, 'ana', 'terminada', now() - interval '2 hours', now() - interval '1 hour');
  PERFORM pg_temp.mk_ses(g, ' Bea ', 'activa', now() - interval '1 hour');
  INSERT INTO traslados_cierre_fallos (despacho_id, motivo) VALUES (p, 'fallo previo');

  cnt := traslados_cerrar_traslado_conteo(g, p);
  PERFORM pg_temp.chk('conteo: recolectados 1, marcados 3, activos 1, cierra true',
    (cnt->>'recolectados')::int = 1 AND (cnt->>'marcados')::int = 3
    AND (cnt->>'activos_afectados')::int = 1 AND (cnt->>'cierra')::boolean);
  PERFORM pg_temp.chk('conteo: no escribe (nada marcado, estado igual)',
    pg_temp.motivo(b) IS NULL AND pg_temp.motivo(c) IS NULL AND pg_temp.estado(p) = 'En_recoleccion');

  t0 := clock_timestamp();
  r := traslados_cerrar_traslado(g, p, '  disp@x.com ');
  PERFORM pg_temp.chk('cierre: devuelve los mismos conteos que el conteo',
    (r->>'recolectados')::int = 1 AND (r->>'marcados')::int = 3 AND (r->>'activos_afectados')::int = 1
    AND r->>'parte_id' = p::text);
  PERFORM pg_temp.chk('cierre: la parte pasa a Pendiente_carga y no queda inactiva',
    pg_temp.estado(p) = 'Pendiente_carga' AND r->>'estado' = 'Pendiente_carga' AND (r->>'inactivo')::boolean = false);
  PERFORM pg_temp.chk('cierre: recoleccion_finalizada_at queda posterior al instante previo y el marcador guarda al usuario recortado',
    (SELECT recoleccion_finalizada_at > t0 AND cerrado_sin_recolectar_por = 'disp@x.com' AND cerrado_sin_recolectar_at IS NOT NULL
       FROM traslados_despachos WHERE id = p));
  PERFORM pg_temp.chk('cierre: marca los sin tocar (cola y asignados) y NO toca el recolectado',
    pg_temp.motivo(b) = 'cerrado_sin_recolectar' AND pg_temp.motivo(c) = 'cerrado_sin_recolectar'
    AND pg_temp.motivo(d) = 'cerrado_sin_recolectar' AND pg_temp.motivo(a) IS NULL);
  PERFORM pg_temp.chk('cierre: conserva asignado_a de lo marcado',
    (SELECT asignado_a FROM traslados_items WHERE id = c) = 'bea');
  PERFORM pg_temp.chk('cierre: borra el fallo de cierre',
    NOT EXISTS (SELECT 1 FROM traslados_cierre_fallos WHERE despacho_id = p));
  PERFORM pg_temp.chk('segundo cierre de la misma parte: PARTE_NO_CERRABLE', pg_temp.cerrar(g, p) = 'PARTE_NO_CERRABLE');
END $$;

-- ─── 3. Cierre sin recolectados (parte congelada) y cola ────────────────────

DO $$
DECLARE g uuid; p uuid; b uuid; c uuid; r jsonb; q jsonb;
BEGIN
  g := pg_temp.mk_grupo('C2'); p := pg_temp.mk_parte(g);
  b := pg_temp.mk_item(p, 'B');
  c := pg_temp.mk_item(p, 'C', 'bea');
  PERFORM pg_temp.mk_ses(g, 'bea', 'activa', now() - interval '1 hour');

  r := traslados_cerrar_traslado(g, p, 'disp');
  PERFORM pg_temp.chk('congelada: marcados 2, recolectados 0, activos 1',
    (r->>'marcados')::int = 2 AND (r->>'recolectados')::int = 0 AND (r->>'activos_afectados')::int = 1);
  PERFORM pg_temp.chk('congelada: conserva el estado y queda inactiva con motivo y marcador',
    pg_temp.estado(p) = 'En_recoleccion' AND (r->>'inactivo')::boolean
    AND (SELECT inactivo AND inactivo_at IS NOT NULL AND inactivo_motivo = 'Cerrado sin recolectar por disp'
                AND cerrado_sin_recolectar_por = 'disp' AND recoleccion_finalizada_at IS NULL
           FROM traslados_despachos WHERE id = p));
  PERFORM pg_temp.chk('congelada: nunca pasa a Pendiente_carga',
    pg_temp.estado(p) <> 'Pendiente_carga');
  PERFORM pg_temp.chk('congelada: sus renglones marcados', pg_temp.motivo(b) = 'cerrado_sin_recolectar' AND pg_temp.motivo(c) = 'cerrado_sin_recolectar');

  -- La cola no entrega nada de una parte congelada.
  q := traslados_reclamar(g, 'zoe', 120, 40, false);
  PERFORM pg_temp.chk('cola: reclamar no toma renglones de la parte congelada',
    (q->>'nuevos_renglones')::int = 0 AND (q->>'cola_restante')::int = 0);
  PERFORM pg_temp.chk('cola: el renglón de la cola sigue sin dueño y el asignado conserva el suyo',
    (SELECT asignado_a IS NULL FROM traslados_items WHERE id = b)
    AND (SELECT asignado_a = 'bea' FROM traslados_items WHERE id = c));

  PERFORM pg_temp.chk('cerrar de nuevo una parte inactiva: PARTE_NO_CERRABLE', pg_temp.cerrar(g, p) = 'PARTE_NO_CERRABLE');
END $$;

-- ─── 4. Reactivación ────────────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; b uuid; c uuid; r jsonb; q jsonb; p2 uuid; p3 uuid; p4 uuid;
BEGIN
  g := pg_temp.mk_grupo('R1'); p := pg_temp.mk_parte(g);
  b := pg_temp.mk_item(p, 'B');
  c := pg_temp.mk_item(p, 'C', 'bea');
  PERFORM pg_temp.mk_ses(g, 'bea', 'activa', now() - interval '1 hour');
  PERFORM traslados_cerrar_traslado(g, p, 'disp');
  UPDATE traslados_items SET motivo_nota = 'nota', recolectado_por = 'x', asignado_at = now() WHERE id = c;

  r := traslados_reactivar_parte_cerrada(g, p, 'admin@x.com');
  PERFORM pg_temp.chk('reactivar: devuelve 2 renglones a la cola', (r->>'devueltos_a_cola')::int = 2);
  PERFORM pg_temp.chk('reactivar: limpia inactivo, marcadores y fija disponible_at',
    (SELECT NOT inactivo AND inactivo_at IS NULL AND inactivo_motivo IS NULL
            AND cerrado_sin_recolectar_por IS NULL AND cerrado_sin_recolectar_at IS NULL
            AND disponible_at IS NOT NULL AND estado = 'En_recoleccion'
       FROM traslados_despachos WHERE id = p));
  PERFORM pg_temp.chk('reactivar: renglones sin motivo, sin dueño, sin cantidad y sin agotado',
    (SELECT COUNT(*) = 2 FROM traslados_items
      WHERE despacho_id = p AND motivo IS NULL AND motivo_nota IS NULL AND cantidad_despachador IS NULL
        AND agotado = false AND asignado_a IS NULL AND asignado_at IS NULL AND recolectado_por IS NULL));
  q := traslados_reclamar(g, 'zoe', 120, 40, false);
  PERFORM pg_temp.chk('reactivar: la cola vuelve a entregar los renglones', (q->>'nuevos_renglones')::int = 2);
  PERFORM pg_temp.chk('reactivar de nuevo: NO_REACTIVABLE', pg_temp.reactivar(g, p) = 'NO_REACTIVABLE');

  -- Parte inactiva por otra causa (sin el marcador de esta función).
  p2 := pg_temp.mk_parte(g, 'En_recoleccion', true);
  PERFORM pg_temp.chk('reactivar: inactiva sin marcador -> NO_REACTIVABLE', pg_temp.reactivar(g, p2) = 'NO_REACTIVABLE');

  -- Parte cerrada con recolectados (Pendiente_carga).
  p3 := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p3, 'A', 'ana', 5); PERFORM pg_temp.mk_item(p3, 'B');
  PERFORM traslados_cerrar_traslado(g, p3, 'disp');
  PERFORM pg_temp.chk('reactivar: parte cerrada con recolectados -> NO_REACTIVABLE', pg_temp.reactivar(g, p3) = 'NO_REACTIVABLE');

  -- Congelada pero con un renglón recolectado que apareció después: se rechaza.
  p4 := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_item(p4, 'B');
  PERFORM traslados_cerrar_traslado(g, p4, 'disp');
  PERFORM pg_temp.mk_item(p4, 'Z', 'ana', 3);
  PERFORM pg_temp.chk('reactivar: congelada con un renglón recolectado -> NO_REACTIVABLE', pg_temp.reactivar(g, p4) = 'NO_REACTIVABLE');

  PERFORM pg_temp.chk('reactivar: admin vacío -> USUARIO_VACIO', pg_temp.reactivar(g, p4, ' ') = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('reactivar: parte inexistente -> PARTE_NO_EXISTE',
    pg_temp.reactivar(g, '00000000-0000-4000-8000-000000000000') = 'PARTE_NO_EXISTE');
END $$;

-- ─── 5. Errores de cerrar ───────────────────────────────────────────────────

DO $$
DECLARE g uuid; g2 uuid; gc uuid; p uuid; po uuid; pina uuid; pc uuid; pg2 uuid;
BEGIN
  g := pg_temp.mk_grupo('E1'); g2 := pg_temp.mk_grupo('E2'); gc := pg_temp.mk_grupo('E3', 'cerrado');
  p := pg_temp.mk_parte(g); PERFORM pg_temp.mk_item(p, 'A', 'ana', 1);
  po := pg_temp.mk_parte(g2);
  pina := pg_temp.mk_parte(g, 'En_recoleccion', true);
  pc := pg_temp.mk_parte(g, 'Pendiente_carga');
  pg2 := pg_temp.mk_parte(gc);

  PERFORM pg_temp.chk('error: usuario vacío -> USUARIO_VACIO', pg_temp.cerrar(g, p, '  ') = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('error: usuario NULL -> USUARIO_VACIO', pg_temp.cerrar(g, p, NULL) = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('error: grupo cerrado -> GRUPO_CERRADO', pg_temp.cerrar(gc, pg2) = 'GRUPO_CERRADO');
  PERFORM pg_temp.chk('error: grupo inexistente -> GRUPO_NO_EXISTE',
    pg_temp.cerrar('00000000-0000-4000-8000-000000000000', p) = 'GRUPO_NO_EXISTE');
  PERFORM pg_temp.chk('error: parte de otro grupo -> PARTE_OTRO_GRUPO', pg_temp.cerrar(g, po) = 'PARTE_OTRO_GRUPO');
  PERFORM pg_temp.chk('error: parte inexistente -> PARTE_NO_EXISTE',
    pg_temp.cerrar(g, '00000000-0000-4000-8000-000000000000') = 'PARTE_NO_EXISTE');
  PERFORM pg_temp.chk('error: parte inactiva -> PARTE_NO_CERRABLE', pg_temp.cerrar(g, pina) = 'PARTE_NO_CERRABLE');
  PERFORM pg_temp.chk('error: parte en Pendiente_carga -> PARTE_NO_CERRABLE', pg_temp.cerrar(g, pc) = 'PARTE_NO_CERRABLE');
  PERFORM pg_temp.chk('error: el rechazo no cambió nada',
    pg_temp.estado(pc) = 'Pendiente_carga' AND pg_temp.estado(p) = 'En_recoleccion');
  PERFORM pg_temp.chk('conteo: parte de otro grupo -> error',
    pg_temp.err(format('SELECT traslados_cerrar_traslado_conteo(%L, %L)', g, po)) LIKE '%PARTE_OTRO_GRUPO%');
END $$;

-- ─── 6. Casos límite del predicado ──────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; x uuid; y uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('L1'); p := pg_temp.mk_parte(g);
  x := pg_temp.mk_item(p, 'AG', NULL, NULL, true);                       -- agotado sin motivo: tocado
  y := pg_temp.mk_item(p, 'SS', NULL, NULL, false, 'sin_stock');         -- con motivo: tocado
  PERFORM pg_temp.mk_item(p, 'Q0', NULL, 0);                             -- cantidad 0: sin tocar
  r := traslados_cerrar_traslado(g, p, 'disp');
  PERFORM pg_temp.chk('límite: agotado y motivo previo cuentan como recolectados (cierra a Pendiente_carga)',
    (r->>'recolectados')::int = 2 AND (r->>'marcados')::int = 1 AND pg_temp.estado(p) = 'Pendiente_carga');
  PERFORM pg_temp.chk('límite: agotado y motivo previo no se tocan',
    pg_temp.motivo(x) IS NULL AND pg_temp.motivo(y) = 'sin_stock');

  g := pg_temp.mk_grupo('L2'); p := pg_temp.mk_parte(g, 'Creado');
  r := traslados_cerrar_traslado(g, p, 'disp');
  PERFORM pg_temp.chk('límite: parte sin renglones queda congelada con su estado Creado',
    (r->>'inactivo')::boolean AND pg_temp.estado(p) = 'Creado' AND (r->>'marcados')::int = 0);
END $$;

-- ─── 7. Permisos y definición ───────────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'traslados_cerrar_traslado(uuid,uuid,text)',
    'traslados_cerrar_traslado_conteo(uuid,uuid)',
    'traslados_reactivar_parte_cerrada(uuid,uuid,text)']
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

  PERFORM pg_temp.chk('definición: el conteo es STABLE y sin lock de grupo',
    (SELECT provolatile = 's' FROM pg_proc WHERE oid = 'traslados_cerrar_traslado_conteo(uuid,uuid)'::regprocedure)
    AND pg_get_functiondef('traslados_cerrar_traslado_conteo(uuid,uuid)'::regprocedure) !~ 'pg_advisory_xact_lock');
  PERFORM pg_temp.chk('definición: cerrar y reactivar toman el lock del grupo',
    pg_get_functiondef('traslados_cerrar_traslado(uuid,uuid,text)'::regprocedure) ~ 'pg_advisory_xact_lock'
    AND pg_get_functiondef('traslados_reactivar_parte_cerrada(uuid,uuid,text)'::regprocedure) ~ 'pg_advisory_xact_lock');
  PERFORM pg_temp.chk('definición: sin sobrecargas (una sola firma por función)',
    (SELECT COUNT(*) FROM pg_proc p3 JOIN pg_namespace n ON n.oid = p3.pronamespace
      WHERE n.nspname = 'public' AND p3.proname IN ('traslados_cerrar_traslado',
        'traslados_cerrar_traslado_conteo', 'traslados_reactivar_parte_cerrada')) = 3);
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '056_cerrar_traslado_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'056_cerrar_traslado_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
