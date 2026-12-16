-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/065_reprogramar_pendientes.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 059, la 060 y la 065.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', despachos sueltos ficticios) dentro de una
-- transacción y compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último
-- bloque lanza SIEMPRE un error controlado "065_reprogramar_pendientes_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   1. Caso real (Auditado, enviado a SIESA): ceros con motivo, parciales, completos, motivos
--      opcionales; vista previa con desglose por motivo y motivos por defecto.
--   2. Creación con los motivos por defecto: cantidad = pedido (cero) o remanente (parcial), unidad
--      y factor consistentes, fusión de iguales, origen intacto salvo la marca, SIESA sin tocar.
--   3. Idempotencia (segundo llamado -> NADA_QUE_REPROGRAMAR) y motivos opcionales en una 2.ª pasada.
--   4. Rechazos: motivos inválidos / vacíos, estados no elegibles (Creado, En_recoleccion, Rechazado),
--      inactivo, con grupo.
--   5. Compatibilidad: 'cerrado_sin_recolectar' conserva la cantidad completa; sin la marca del tercer
--      parámetro se usan los motivos por defecto.
--   6. Permisos y definición.
--
-- LÍMITE: una sola sesión no prueba la CONCURRENCIA real (los locks de transacción son re-entrantes).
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

CREATE FUNCTION pg_temp.mk_desp(p_k text, p_estado text, p_inactivo boolean DEFAULT false,
                                p_grupo uuid DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, inactivo)
  VALUES ('general', 'TST-O', 'TST-' || p_k, p_estado, p_grupo, now() - interval '1 day', p_inactivo)
  RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_pedido numeric, p_motivo text DEFAULT NULL,
                                p_um text DEFAULT 'UND', p_despachador numeric DEFAULT NULL,
                                p_factor numeric DEFAULT 1) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, descripcion, unidad_medida, factor, categoria, bucket,
                               consumo_destino, cantidad_admin, motivo, motivo_nota, cantidad_despachador, sugerido)
  VALUES (p_desp, p_codigo, 'Desc ' || p_codigo, p_um, p_factor, 'CAT', 5, 2, p_pedido, p_motivo,
          CASE WHEN p_motivo = 'en_custodia' THEN 'Nota de prueba' END, p_despachador, p_pedido)
  RETURNING id INTO v;
  RETURN v;
END $$;

/** Veredicto de la escritura: 'OK' o el código sin el prefijo TRASLADOS_. */
CREATE FUNCTION pg_temp.repro(p_desp uuid, p_motivos text[] DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM traslados_reprogramar_despacho(p_desp, 'adm', p_motivos);
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

/** Veredicto de la vista previa: 'OK' o el código sin el prefijo TRASLADOS_. */
CREATE FUNCTION pg_temp.err_conteo(p_desp uuid, p_motivos text[]) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM traslados_reprogramar_despacho_conteo(p_desp, p_motivos);
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

-- ─── 1 a 3. Caso real: vista previa, creación, idempotencia, motivos opcionales ──

DO $$
DECLARE
  d uuid; nuevo uuid; nuevo2 uuid; cnt jsonb; r jsonb;
  completo uuid; cero_sp uuid; parcial uuid; cero_fan uuid; cero_cus uuid; cero_cv uuid; cero_ss uuid;
  cero_nulo uuid; cero_cerrado uuid; sobre uuid; dup1 uuid; dup2 uuid; bug_und uuid;
BEGIN
  d := pg_temp.mk_desp('R1', 'Auditado');
  UPDATE traslados_despachos SET siesa_estado = 'enviado' WHERE id = d;
  completo     := pg_temp.mk_item(d, 'K01', 10, NULL,                 'UND', 10);       -- completo: no elegible
  cero_sp      := pg_temp.mk_item(d, 'K02', 6,  'surtido_parcial',    'UND', 0);        -- cero, default
  parcial      := pg_temp.mk_item(d, 'K03', 10, 'surtido_parcial',    'P6',  4, 6);     -- parcial: remanente 6
  cero_fan     := pg_temp.mk_item(d, 'K04', 3,  'inventario_inflado', 'UND', 0);        -- opcional
  cero_cus     := pg_temp.mk_item(d, 'K05', 2,  'en_custodia',        'UND', 0);        -- opcional
  cero_cv      := pg_temp.mk_item(d, 'K06', 5,  'corta_fecha_vencido','UND', 0);        -- opcional
  cero_ss      := pg_temp.mk_item(d, 'K07', 7,  'sin_stock',          'UND', 0);        -- opcional (agotado)
  cero_nulo    := pg_temp.mk_item(d, 'K08', 4,  NULL,                 'UND', 0);        -- sin motivo: no elegible
  cero_cerrado := pg_temp.mk_item(d, 'K09', 8,  'cerrado_sin_recolectar', 'UND', 0);    -- cantidad completa
  sobre        := pg_temp.mk_item(d, 'K10', 5,  'surtido_parcial',    'UND', 5);        -- sin faltante: no elegible
  dup1         := pg_temp.mk_item(d, 'K11', 3,  'surtido_parcial',    'UND', 1);        -- remanente 2
  dup2         := pg_temp.mk_item(d, 'K11', 4,  'cerrado_sin_recolectar', 'UND', 0);    -- se fusiona con dup1: 2 + 4
  bug_und      := pg_temp.mk_item(d, 'K12', 100, 'surtido_parcial',   'UND', 40, 25);   -- UND con factor 25 (bug 062)

  -- Vista previa con los motivos por defecto (sin 2.º argumento).
  cnt := traslados_reprogramar_despacho_conteo(d);
  PERFORM pg_temp.chk('conteo: por defecto = surtido_parcial + cerrado (K02, K03, K09, K10 fuera, K11 x2, K12): 6 renglones origen, 5 productos',
    (cnt->>'renglones_origen')::int = 6 AND (cnt->>'renglones')::int = 5);
  PERFORM pg_temp.chk('conteo: elegibles_total incluye los opcionales (6 + fantasma + custodia + corta fecha + agotado = 10)',
    (cnt->>'elegibles_total')::int = 10);
  PERFORM pg_temp.chk('conteo: motivos_seleccionados = por defecto y 6 filas en el desglose',
    cnt->'motivos_seleccionados' @> '["surtido_parcial","cerrado_sin_recolectar"]'::jsonb
    AND jsonb_array_length(cnt->'por_motivo') = 6);
  PERFORM pg_temp.chk('conteo: desglose surtido_parcial = 4 (K02, K03, K11, K12) y por_defecto/seleccionado = true',
    (SELECT (e->>'renglones')::int = 4 AND (e->>'por_defecto')::boolean AND (e->>'seleccionado')::boolean
       FROM jsonb_array_elements(cnt->'por_motivo') e WHERE e->>'motivo' = 'surtido_parcial'));
  PERFORM pg_temp.chk('conteo: desglose inventario_inflado = 1 y NO seleccionado ni por defecto',
    (SELECT (e->>'renglones')::int = 1 AND NOT (e->>'por_defecto')::boolean AND NOT (e->>'seleccionado')::boolean
       FROM jsonb_array_elements(cnt->'por_motivo') e WHERE e->>'motivo' = 'inventario_inflado'));
  cnt := traslados_reprogramar_despacho_conteo(d, ARRAY['inventario_inflado', 'en_custodia']);
  PERFORM pg_temp.chk('conteo con motivos elegidos: solo fantasma y custodia (2 renglones)',
    (cnt->>'renglones_origen')::int = 2 AND (cnt->>'renglones')::int = 2);
  PERFORM pg_temp.chk('conteo: no escribe (ningún renglón marcado)',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = d AND reprogramado_en IS NOT NULL));

  -- Creación con los motivos por defecto.
  r := traslados_reprogramar_despacho(d, '  adm@x.com ');
  nuevo := (r->>'despacho_id')::uuid;
  PERFORM pg_temp.chk('crear: 5 renglones nuevos desde 6 de origen',
    (r->>'renglones')::int = 5 AND (r->>'renglones_origen')::int = 6);
  PERFORM pg_temp.chk('crear: despacho nuevo suelto, Creado, sin dueño, sin campos SIESA, parte_de = origen',
    (SELECT estado = 'Creado' AND despachador_id IS NULL AND grupo_id IS NULL AND parte_de = d
            AND reprogramado_por = 'adm@x.com' AND siesa_estado IS NULL AND siesa_docto IS NULL
       FROM traslados_despachos WHERE id = nuevo));
  PERFORM pg_temp.chk('crear: cero con motivo = todo lo pedido (K02 = 6)',
    (SELECT cantidad_admin = 6 AND unidad_medida = 'UND' AND factor = 1 FROM traslados_items WHERE despacho_id = nuevo AND codigo_item = 'K02'));
  PERFORM pg_temp.chk('crear: parcial = remanente en SU unidad (K03 = 10 - 4 = 6, P6 factor 6)',
    (SELECT cantidad_admin = 6 AND unidad_medida = 'P6' AND factor = 6 FROM traslados_items WHERE despacho_id = nuevo AND codigo_item = 'K03'));
  PERFORM pg_temp.chk('crear: cerrado_sin_recolectar conserva la cantidad completa (K09 = 8)',
    (SELECT cantidad_admin = 8 FROM traslados_items WHERE despacho_id = nuevo AND codigo_item = 'K09'));
  PERFORM pg_temp.chk('crear: iguales se fusionan sumando lo a copiar (K11 = 2 + 4 = 6) y un solo renglón',
    (SELECT COUNT(*) = 1 AND MAX(cantidad_admin) = 6 FROM traslados_items WHERE despacho_id = nuevo AND codigo_item = 'K11'));
  PERFORM pg_temp.chk('crear: UND con factor 25 se copia como UND factor 1 (K12 remanente 60)',
    (SELECT cantidad_admin = 60 AND unidad_medida = 'UND' AND factor = 1 FROM traslados_items WHERE despacho_id = nuevo AND codigo_item = 'K12'));
  PERFORM pg_temp.chk('crear: completos, sin faltante, sin motivo y opcionales NO se copian (K01, K04-K08, K10)',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = nuevo AND codigo_item IN ('K01', 'K04', 'K05', 'K06', 'K07', 'K08', 'K10')));
  PERFORM pg_temp.chk('crear: renglones nuevos nacen sin tocar (sin motivo, conteo ni dueño)',
    (SELECT bool_and(motivo IS NULL AND cantidad_despachador IS NULL AND cantidad_auditor IS NULL AND agotado IS NOT TRUE)
       FROM traslados_items WHERE despacho_id = nuevo));
  PERFORM pg_temp.chk('crear: origen intacto salvo la marca (estado, cantidades y motivos iguales)',
    (SELECT estado = 'Auditado' AND siesa_estado = 'enviado' FROM traslados_despachos WHERE id = d)
    AND (SELECT cantidad_despachador = 4 AND motivo = 'surtido_parcial' AND cantidad_admin = 10 FROM traslados_items WHERE id = parcial));
  PERFORM pg_temp.chk('crear: los 6 renglones copiados quedan marcados y los demás no',
    (SELECT COUNT(*) = 6 FROM traslados_items WHERE despacho_id = d AND reprogramado_en = nuevo)
    AND (SELECT reprogramado_en IS NULL FROM traslados_items WHERE id = cero_fan));

  -- Idempotencia: segundo clic.
  PERFORM pg_temp.chk('segundo clic con los mismos motivos -> NADA_QUE_REPROGRAMAR', pg_temp.repro(d) = 'NADA_QUE_REPROGRAMAR');
  PERFORM pg_temp.chk('un segundo clic no creó otro despacho', (SELECT COUNT(*) = 1 FROM traslados_despachos WHERE parte_de = d));

  -- Segunda pasada con motivos opcionales: solo lo que aún no se copió.
  r := traslados_reprogramar_despacho(d, 'adm', ARRAY['inventario_inflado', 'en_custodia', 'inventario_inflado']);
  nuevo2 := (r->>'despacho_id')::uuid;
  PERFORM pg_temp.chk('2.ª pasada con opcionales: 2 renglones (fantasma + custodia) en otro despacho, parte_num mayor',
    (r->>'renglones')::int = 2 AND nuevo2 <> nuevo
    AND (SELECT parte_num > (SELECT parte_num FROM traslados_despachos WHERE id = nuevo) FROM traslados_despachos WHERE id = nuevo2));
  PERFORM pg_temp.chk('2.ª pasada: cantidades completas (K04 = 3, K05 = 2)',
    (SELECT COUNT(*) = 2 AND SUM(cantidad_admin) = 5 FROM traslados_items WHERE despacho_id = nuevo2));
  PERFORM pg_temp.chk('2.ª pasada repetida -> NADA_QUE_REPROGRAMAR',
    pg_temp.repro(d, ARRAY['inventario_inflado', 'en_custodia']) = 'NADA_QUE_REPROGRAMAR');
END $$;

-- ─── 4. Rechazos ────────────────────────────────────────────────────────────

DO $$
DECLARE d uuid; g uuid;
BEGIN
  d := pg_temp.mk_desp('E1', 'Recolectado');
  PERFORM pg_temp.mk_item(d, 'Z01', 5, 'surtido_parcial', 'UND', 0);
  PERFORM pg_temp.chk('motivos vacíos -> MOTIVOS_INVALIDOS', pg_temp.repro(d, ARRAY[]::text[]) = 'MOTIVOS_INVALIDOS');
  PERFORM pg_temp.chk('motivo desconocido -> MOTIVOS_INVALIDOS', pg_temp.repro(d, ARRAY['surtido_parcial', 'inventado']) = 'MOTIVOS_INVALIDOS');
  PERFORM pg_temp.chk('arreglo con solo NULL -> MOTIVOS_INVALIDOS', pg_temp.repro(d, ARRAY[NULL]::text[]) = 'MOTIVOS_INVALIDOS');
  PERFORM pg_temp.chk('los motivos inválidos no escriben nada',
    NOT EXISTS (SELECT 1 FROM traslados_despachos WHERE parte_de = d)
    AND NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = d AND reprogramado_en IS NOT NULL));
  PERFORM pg_temp.chk('conteo con motivos inválidos también falla (MOTIVOS_INVALIDOS)',
    pg_temp.err_conteo(d, ARRAY['inventado']) = 'MOTIVOS_INVALIDOS');

  FOR g IN
    SELECT pg_temp.mk_desp('E' || s.n::text, s.estado, s.inact)
      FROM (VALUES (2, 'Creado', false), (3, 'En_recoleccion', false), (4, 'Rechazado', false), (5, 'Auditado', true)) AS s(n, estado, inact)
  LOOP
    PERFORM pg_temp.mk_item(g, 'Z02', 5, 'surtido_parcial', 'UND', 0);
    PERFORM pg_temp.chk('estado no elegible (' || (SELECT estado || CASE WHEN inactivo THEN ' inactivo' ELSE '' END FROM traslados_despachos WHERE id = g) || ') -> NADA_QUE_REPROGRAMAR',
      pg_temp.repro(g) = 'NADA_QUE_REPROGRAMAR');
  END LOOP;
END $$;

-- ─── 4b. Pendiente_carga: solo cerrado_sin_recolectar (el despacho aún puede reabrirse a En_recoleccion) ──

DO $$
DECLARE d uuid; cnt jsonb; r jsonb; e text;
BEGIN
  d := pg_temp.mk_desp('PC', 'Pendiente_carga');
  PERFORM pg_temp.mk_item(d, 'P01', 6, 'surtido_parcial', 'UND', 2);          -- parcial: NO elegible aquí
  PERFORM pg_temp.mk_item(d, 'P02', 3, 'inventario_inflado', 'UND', 0);       -- opcional: NO elegible aquí
  PERFORM pg_temp.mk_item(d, 'P03', 8, 'cerrado_sin_recolectar', 'UND', 0);   -- SÍ elegible

  cnt := traslados_reprogramar_despacho_conteo(d, ARRAY['surtido_parcial', 'inventario_inflado', 'cerrado_sin_recolectar']);
  PERFORM pg_temp.chk('Pendiente_carga: solo el cerrado_sin_recolectar es elegible (1 renglón)',
    (cnt->>'renglones_origen')::int = 1 AND (cnt->>'elegibles_total')::int = 1);
  PERFORM pg_temp.chk('Pendiente_carga: el desglose no cuenta surtido_parcial ni fantasma',
    (SELECT COALESCE(SUM((x->>'renglones')::int), 0) = 1 FROM jsonb_array_elements(cnt->'por_motivo') x)
    AND (SELECT (x->>'renglones')::int = 0 FROM jsonb_array_elements(cnt->'por_motivo') x WHERE x->>'motivo' = 'surtido_parcial'));
  PERFORM pg_temp.chk('Pendiente_carga: solo surtido_parcial -> NADA_QUE_REPROGRAMAR', pg_temp.repro(d, ARRAY['surtido_parcial']) = 'NADA_QUE_REPROGRAMAR');
  r := traslados_reprogramar_despacho(d, 'adm');
  PERFORM pg_temp.chk('Pendiente_carga: por defecto copia solo el cerrado (P03 = 8) y deja marcado solo ese',
    (r->>'renglones')::int = 1
    AND (SELECT cantidad_admin = 8 FROM traslados_items WHERE despacho_id = (r->>'despacho_id')::uuid AND codigo_item = 'P03')
    AND (SELECT COUNT(*) = 1 FROM traslados_items WHERE despacho_id = d AND reprogramado_en IS NOT NULL));

  -- Una vez Recolectado (ya no se reabre), el parcial y el fantasma pasan a ser elegibles.
  UPDATE traslados_despachos SET estado = 'Recolectado' WHERE id = d;
  cnt := traslados_reprogramar_despacho_conteo(d, ARRAY['surtido_parcial', 'inventario_inflado']);
  PERFORM pg_temp.chk('Recolectado: surtido_parcial e inventario_inflado SÍ son elegibles', (cnt->>'renglones_origen')::int = 2);
END $$;

-- ─── 5. Permisos y definición ───────────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'traslados_reprogramar_despacho_conteo(uuid,text[])', 'traslados_reprogramar_despacho(uuid,text,text[])',
    'traslados_reprogramar_parte_conteo(uuid,text[])', 'traslados_reprogramar_parte(uuid,text,text[])']
  LOOP
    PERFORM pg_temp.chk('permisos: anon NO ejecuta ' || f, NOT has_function_privilege('anon', f::regprocedure, 'EXECUTE'));
    PERFORM pg_temp.chk('permisos: authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f::regprocedure, 'EXECUTE'));
    PERFORM pg_temp.chk('permisos: service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f::regprocedure, 'EXECUTE'));
    d := pg_get_functiondef(f::regprocedure);
    PERFORM pg_temp.chk('definición: SECURITY DEFINER, search_path y lock_timeout en ' || f,
      d ~ 'SECURITY DEFINER' AND d ~ 'search_path' AND d ~ 'lock_timeout');
  END LOOP;

  PERFORM pg_temp.chk('definición: no quedan las firmas anteriores (sin sobrecargas ambiguas)',
    to_regprocedure('traslados_reprogramar_despacho(uuid,text)') IS NULL
    AND to_regprocedure('traslados_reprogramar_despacho_conteo(uuid)') IS NULL
    AND to_regprocedure('traslados_reprogramar_parte(uuid,text)') IS NULL
    AND to_regprocedure('traslados_reprogramar_parte_conteo(uuid)') IS NULL);
  PERFORM pg_temp.chk('definición: los conteos son STABLE y no toman locks',
    (SELECT COUNT(*) = 2 AND bool_and(provolatile = 's') FROM pg_proc
      WHERE oid IN ('traslados_reprogramar_despacho_conteo(uuid,text[])'::regprocedure, 'traslados_reprogramar_parte_conteo(uuid,text[])'::regprocedure))
    AND pg_get_functiondef('traslados_reprogramar_despacho_conteo(uuid,text[])'::regprocedure) !~ 'pg_advisory_xact_lock');
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '065_reprogramar_pendientes_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'065_reprogramar_pendientes_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
