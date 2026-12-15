-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/060_cerrar_reprogramar_despacho.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047 a la 059 y la 060.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', despachos sueltos ficticios) dentro de una
-- transacción y compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último
-- bloque lanza SIEMPRE un error controlado "060_cerrar_reprogramar_despacho_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   1. Vista previa de cerrar: conteos, elegibilidad y razón; no escribe.
--   2. Cerrar: marca lo sin tocar con cantidad 0, no toca lo registrado, pasa a Pendiente_carga
--      con recoleccion_finalizada_at y quién cerró; idempotencia (segundo llamado).
--   3. Rechazos de cerrar: con grupo, estado no cerrable, inactivo, sin nada registrado (no escribe).
--   4. Vista previa y creación de reprogramar: despacho nuevo suelto Creado, parte_de, parte_num,
--      copia limpia con fusión, orígenes marcados; exclusiones; idempotencia; marca persistente.
--   5. Errores y permisos / definición.
--
-- LÍMITE: una sola sesión no prueba la CONCURRENCIA real (los locks de transacción son re-entrantes).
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

CREATE FUNCTION pg_temp.mk_desp(p_k text, p_estado text, p_inactivo boolean DEFAULT false,
                                p_num int DEFAULT NULL, p_grupo uuid DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, inactivo, parte_num)
  VALUES ('general', 'TST-O', 'TST-' || p_k, p_estado, p_grupo, now() - interval '1 day', p_inactivo, p_num)
  RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_cant numeric, p_motivo text DEFAULT NULL,
                                p_um text DEFAULT 'UND', p_despachador numeric DEFAULT NULL,
                                p_agotado boolean DEFAULT false) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, descripcion, unidad_medida, factor, categoria, bucket,
                               consumo_destino, cantidad_admin, motivo, cantidad_despachador, agotado)
  VALUES (p_desp, p_codigo, 'Desc ' || p_codigo, p_um, 1, 'CAT', 5, 2, p_cant, p_motivo, p_despachador, p_agotado)
  RETURNING id INTO v;
  RETURN v;
END $$;

/** Veredicto de una función de escritura: 'OK' o el código sin el prefijo TRASLADOS_. */
CREATE FUNCTION pg_temp.cierra(p_desp uuid, p_admin text DEFAULT 'adm') RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM traslados_cerrar_despacho(p_desp, p_admin);
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

CREATE FUNCTION pg_temp.repro(p_desp uuid, p_admin text DEFAULT 'adm') RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM traslados_reprogramar_despacho(p_desp, p_admin);
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

/** Veredicto de una función de conteo: 'OK' o el código sin el prefijo TRASLADOS_. */
CREATE FUNCTION pg_temp.err_conteo(p_fn text, p_desp uuid) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('SELECT %I($1)', p_fn) USING p_desp;
  RETURN 'OK';
EXCEPTION WHEN OTHERS THEN
  RETURN replace(SQLERRM, 'TRASLADOS_', '');
END $$;

-- ─── 1 y 2. Cerrar: vista previa y cierre ───────────────────────────────────

DO $$
DECLARE
  d uuid; s1 uuid; s2 uuid; c1 uuid; c2 uuid; c3 uuid; c4 uuid;
  cnt jsonb; r jsonb;
BEGIN
  d := pg_temp.mk_desp('C1', 'En_recoleccion');
  s1 := pg_temp.mk_item(d, 'S1', 5);                                   -- sin tocar (cantidad NULL)
  s2 := pg_temp.mk_item(d, 'S2', 5, NULL, 'UND', 0);                   -- sin tocar (cantidad 0)
  c1 := pg_temp.mk_item(d, 'C1', 5, NULL, 'UND', 5);                   -- recolectado completo
  c2 := pg_temp.mk_item(d, 'C2', 5, NULL, 'UND', 2);                   -- parcial: queda tal cual
  c3 := pg_temp.mk_item(d, 'C3', 5, 'sin_stock', 'UND', 0, true);      -- agotado manual (cantidad 0)
  c4 := pg_temp.mk_item(d, 'C4', 5, 'inventario_inflado', 'UND', 0);   -- con motivo manual (cantidad 0)
  INSERT INTO _ids VALUES ('d', d::text), ('s1', s1::text), ('s2', s2::text), ('c1', c1::text), ('c2', c2::text), ('c3', c3::text), ('c4', c4::text);

  cnt := traslados_cerrar_despacho_conteo(d);
  PERFORM pg_temp.chk('conteo cerrar: 6 renglones, 2 recolectados (cantidad > 0; motivo/agotado no cuentan), 2 por marcar, elegible y cierra',
    (cnt->>'total')::int = 6 AND (cnt->>'recolectados')::int = 2 AND (cnt->>'marcados')::int = 2
    AND (cnt->>'elegible')::boolean AND (cnt->>'cierra')::boolean AND cnt->>'razon' IS NULL
    AND cnt->>'estado' = 'En_recoleccion' AND (cnt->>'despacho_id')::uuid = d);
  PERFORM pg_temp.chk('conteo cerrar: no escribe',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = d AND motivo = 'cerrado_sin_recolectar')
    AND (SELECT estado FROM traslados_despachos WHERE id = d) = 'En_recoleccion');

  r := traslados_cerrar_despacho(d, '  adm@x.com ');
  PERFORM pg_temp.chk('cerrar: respuesta con estado Pendiente_carga, 2 recolectados y 2 marcados',
    r->>'estado' = 'Pendiente_carga' AND (r->>'recolectados')::int = 2 AND (r->>'marcados')::int = 2
    AND NOT (r->>'inactivo')::boolean AND (r->>'despacho_id')::uuid = d);
  PERFORM pg_temp.chk('cerrar: lo sin tocar queda con el motivo nuevo y cantidad 0',
    (SELECT COUNT(*) = 2 AND bool_and(motivo = 'cerrado_sin_recolectar' AND cantidad_despachador = 0)
       FROM traslados_items WHERE id IN (s1, s2)));
  PERFORM pg_temp.chk('cerrar: lo registrado no se toca (cantidades, motivos y agotado)',
    (SELECT cantidad_despachador = 5 AND motivo IS NULL FROM traslados_items WHERE id = c1)
    AND (SELECT cantidad_despachador = 2 AND motivo IS NULL FROM traslados_items WHERE id = c2)
    AND (SELECT motivo = 'sin_stock' AND agotado FROM traslados_items WHERE id = c3)
    AND (SELECT motivo = 'inventario_inflado' FROM traslados_items WHERE id = c4));
  PERFORM pg_temp.chk('cerrar: despacho en Pendiente_carga con recoleccion_finalizada_at y quién cerró (recortado)',
    (SELECT estado = 'Pendiente_carga' AND recoleccion_finalizada_at IS NOT NULL AND inactivo IS NOT TRUE
            AND cerrado_sin_recolectar_por = 'adm@x.com' AND cerrado_sin_recolectar_at IS NOT NULL
            AND recoleccion_finalizada_at = cerrado_sin_recolectar_at AND grupo_id IS NULL
       FROM traslados_despachos WHERE id = d));
  PERFORM pg_temp.chk('cerrar: segundo llamado -> ESTADO_NO_CERRABLE (idempotente, no reescribe)',
    pg_temp.cierra(d) = 'ESTADO_NO_CERRABLE');
  PERFORM pg_temp.chk('conteo tras cerrar: ya no es elegible (ESTADO_NO_CERRABLE)',
    NOT (traslados_cerrar_despacho_conteo(d)->>'elegible')::boolean
    AND traslados_cerrar_despacho_conteo(d)->>'razon' = 'ESTADO_NO_CERRABLE');
END $$;

-- ─── 3. Rechazos de cerrar ──────────────────────────────────────────────────

DO $$
DECLARE
  g uuid; dg uuid; dc uuid; di uuid; dp uuid; dn uuid; dv uuid; dm uuid; v_res text; v_marc int; v_cods text;
BEGIN
  INSERT INTO traslados_grupos (flujo, origen, destino, estado) VALUES ('llano', 'TST-O', 'TST-G1', 'abierto') RETURNING id INTO g;
  dg := pg_temp.mk_desp('G1', 'En_recoleccion', false, 1, g);
  PERFORM pg_temp.mk_item(dg, 'G1', 5, NULL, 'UND', NULL);
  PERFORM pg_temp.mk_item(dg, 'G2', 5, NULL, 'UND', 3);
  PERFORM pg_temp.chk('cerrar: despacho con grupo -> PARTE_EN_GRUPO y no se escribe',
    pg_temp.cierra(dg) = 'PARTE_EN_GRUPO'
    AND NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = dg AND motivo IS NOT NULL));
  PERFORM pg_temp.chk('conteos con grupo -> PARTE_EN_GRUPO',
    pg_temp.err_conteo('traslados_cerrar_despacho_conteo', dg) = 'PARTE_EN_GRUPO'
    AND pg_temp.err_conteo('traslados_reprogramar_despacho_conteo', dg) = 'PARTE_EN_GRUPO');
  PERFORM pg_temp.chk('reprogramar: despacho con grupo -> PARTE_EN_GRUPO', pg_temp.repro(dg) = 'PARTE_EN_GRUPO');

  dc := pg_temp.mk_desp('C2', 'Creado');
  PERFORM pg_temp.mk_item(dc, 'K1', 5, NULL, 'UND', 3);
  PERFORM pg_temp.chk('cerrar: estado Creado -> ESTADO_NO_CERRABLE', pg_temp.cierra(dc) = 'ESTADO_NO_CERRABLE');

  di := pg_temp.mk_desp('C3', 'En_recoleccion', true);
  PERFORM pg_temp.mk_item(di, 'K2', 5, NULL, 'UND', 3);
  PERFORM pg_temp.chk('cerrar: inactivo -> ESTADO_NO_CERRABLE y el conteo lo dice',
    pg_temp.cierra(di) = 'ESTADO_NO_CERRABLE' AND traslados_cerrar_despacho_conteo(di)->>'razon' = 'ESTADO_NO_CERRABLE');

  dp := pg_temp.mk_desp('C4', 'Pendiente_carga');
  PERFORM pg_temp.chk('cerrar: Pendiente_carga -> ESTADO_NO_CERRABLE', pg_temp.cierra(dp) = 'ESTADO_NO_CERRABLE');

  dn := pg_temp.mk_desp('C5', 'En_recoleccion');
  PERFORM pg_temp.mk_item(dn, 'N1', 5);
  PERFORM pg_temp.mk_item(dn, 'N2', 5, NULL, 'UND', 0);
  PERFORM pg_temp.chk('conteo sin nada recolectado: no elegible, razón NADA_RECOLECTADO, cierra = false',
    NOT (traslados_cerrar_despacho_conteo(dn)->>'elegible')::boolean
    AND traslados_cerrar_despacho_conteo(dn)->>'razon' = 'NADA_RECOLECTADO'
    AND NOT (traslados_cerrar_despacho_conteo(dn)->>'cierra')::boolean);
  PERFORM pg_temp.chk('cerrar sin nada recolectado -> NADA_RECOLECTADO y NO se escribe nada (ni marca ni estado ni inactivo)',
    pg_temp.cierra(dn) = 'NADA_RECOLECTADO'
    AND NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = dn AND motivo IS NOT NULL)
    AND (SELECT estado = 'En_recoleccion' AND inactivo IS NOT TRUE AND cerrado_sin_recolectar_por IS NULL
           FROM traslados_despachos WHERE id = dn));

  dv := pg_temp.mk_desp('C6', 'En_recoleccion');
  PERFORM pg_temp.chk('cerrar sin renglones -> NADA_RECOLECTADO', pg_temp.cierra(dv) = 'NADA_RECOLECTADO');

  -- Solo motivo / agotado manual (cantidad 0): no hay nada físico que cargar -> no se cierra ni se marca.
  dm := pg_temp.mk_desp('C7', 'En_recoleccion');
  PERFORM pg_temp.mk_item(dm, 'M1', 5, 'inventario_inflado', 'UND', 0);
  PERFORM pg_temp.mk_item(dm, 'M2', 5, 'sin_stock', 'UND', 0, true);
  PERFORM pg_temp.mk_item(dm, 'M3', 5);                                  -- sin tocar
  PERFORM pg_temp.chk('conteo: solo motivo/agotado manual NO satisface recolectados (0, no elegible, NADA_RECOLECTADO)',
    (traslados_cerrar_despacho_conteo(dm)->>'recolectados')::int = 0
    AND NOT (traslados_cerrar_despacho_conteo(dm)->>'elegible')::boolean
    AND traslados_cerrar_despacho_conteo(dm)->>'razon' = 'NADA_RECOLECTADO');
  -- OJO: el veredicto se guarda en una variable ANTES de comprobar el estado. Un `fn() = 'OK' AND (SELECT ...)`
  -- en una sola sentencia no sirve: la subconsulta usa la instantánea de la sentencia y NO ve lo que escribe fn().
  v_res := pg_temp.cierra(dm);
  PERFORM pg_temp.chk('cerrar: solo motivo/agotado manual -> NADA_RECOLECTADO y no marca el sin tocar ni cambia el estado'
      || ' (veredicto=' || v_res || ')',
    v_res = 'NADA_RECOLECTADO'
    AND NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = dm AND motivo = 'cerrado_sin_recolectar')
    AND (SELECT estado = 'En_recoleccion' FROM traslados_despachos WHERE id = dm));
  -- Con una sola cantidad > 0 sí se cierra.
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = dm AND codigo_item = 'M1';
  v_res := pg_temp.cierra(dm);
  SELECT COUNT(*) FILTER (WHERE motivo = 'cerrado_sin_recolectar'),
         string_agg(codigo_item, ',' ORDER BY codigo_item) FILTER (WHERE motivo = 'cerrado_sin_recolectar')
    INTO v_marc, v_cods FROM traslados_items WHERE despacho_id = dm;
  PERFORM pg_temp.chk('cerrar: con un renglón con cantidad > 0 sí cierra y marca solo el sin tocar'
      || ' (veredicto=' || v_res || ' esperado OK; marcados=' || v_marc || ' [' || COALESCE(v_cods, '') || '] esperado 1 [M3]; estado='
      || (SELECT estado FROM traslados_despachos WHERE id = dm) || ' esperado Pendiente_carga)',
    v_res = 'OK' AND v_marc = 1 AND v_cods = 'M3'
    AND (SELECT estado = 'Pendiente_carga' FROM traslados_despachos WHERE id = dm));
END $$;

-- ─── 4. Reprogramar: vista previa, creación, exclusiones e idempotencia ─────

DO $$
DECLARE
  dsrc uuid; din uuid; dre uuid; dpr uuid; dcr uuid; dsib uuid;
  a1 uuid; a2 uuid; a3 uuid; a4 uuid; i1 uuid; r1 uuid; p1 uuid;
  cnt jsonb; r jsonb; nuevo uuid; antes int;
BEGIN
  dsrc := pg_temp.mk_desp('R1', 'Pendiente_carga', false, 3);     -- origen elegible (parte_num 3)
  din  := pg_temp.mk_desp('R1', 'Pendiente_carga', true);         -- inactivo: excluido
  dre  := pg_temp.mk_desp('R1', 'Rechazado');                     -- Rechazado: excluido
  dpr  := pg_temp.mk_desp('R1', 'En_recoleccion');                -- en recolección: excluido

  a1 := pg_temp.mk_item(dsrc, 'X1', 4, 'cerrado_sin_recolectar');        -- se fusiona con a4
  a2 := pg_temp.mk_item(dsrc, 'X2', 7, 'cerrado_sin_recolectar');
  a3 := pg_temp.mk_item(dsrc, 'X3', 9, NULL, 'UND', 9);                   -- recolectado: no elegible
  a4 := pg_temp.mk_item(dsrc, 'X1', 6, 'cerrado_sin_recolectar');         -- mismo (codigo, UM): se fusiona
  PERFORM pg_temp.mk_item(dsrc, 'X1', 2, 'cerrado_sin_recolectar', 'P25'); -- otra presentación: separada
  PERFORM pg_temp.mk_item(dsrc, 'X9', 3, 'sin_stock', 'UND', 0, true);     -- faltante clasificado: no elegible
  i1 := pg_temp.mk_item(din, 'X4', 5, 'cerrado_sin_recolectar');
  r1 := pg_temp.mk_item(dre, 'X5', 5, 'cerrado_sin_recolectar');
  p1 := pg_temp.mk_item(dpr, 'X6', 5, 'cerrado_sin_recolectar');
  UPDATE traslados_items SET sugerido = 3 WHERE id IN (a1, a4);

  cnt := traslados_reprogramar_despacho_conteo(dsrc);
  PERFORM pg_temp.chk('conteo reprogramar: 4 renglones origen, 3 tras fusionar',
    (cnt->>'renglones_origen')::int = 4 AND (cnt->>'renglones')::int = 3
    AND (cnt->>'despacho_origen_id')::uuid = dsrc AND cnt->>'estado' = 'Pendiente_carga'
    AND cnt->>'origen' = 'TST-O' AND cnt->>'destino' = 'TST-R1' AND cnt->>'flujo' = 'general');
  PERFORM pg_temp.chk('conteo reprogramar: muestra ordenada por código, solo los 4 elegibles',
    (SELECT array_agg(m->>'codigo_item' ORDER BY ord) = ARRAY['X1','X1','X1','X2']
       FROM jsonb_array_elements(cnt->'muestra') WITH ORDINALITY t(m, ord)));
  PERFORM pg_temp.chk('conteo reprogramar: no escribe',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE reprogramado_en IS NOT NULL AND despacho_id = dsrc)
    AND (SELECT COUNT(*) FROM traslados_despachos WHERE destino = 'TST-R1') = 4);

  r := traslados_reprogramar_despacho(dsrc, '  adm@x.com ');
  nuevo := (r->>'despacho_id')::uuid;
  INSERT INTO _ids VALUES ('dsrc', dsrc::text), ('nuevo', nuevo::text), ('din', din::text), ('dre', dre::text);

  PERFORM pg_temp.chk('respuesta: 3 renglones de 4, parte_num 4 (origen 3 + 1, sin hermanos), origen = despacho dado',
    (r->>'renglones')::int = 3 AND (r->>'renglones_origen')::int = 4 AND (r->>'parte_num_bd')::int = 4
    AND (r->>'despacho_origen_id')::uuid = dsrc);
  PERFORM pg_temp.chk('despacho nuevo: suelto, Creado, sin dueño, activo, parte_de = origen, misma ruta y flujo, con admin y fecha',
    (SELECT estado = 'Creado' AND grupo_id IS NULL AND despachador_id IS NULL AND inactivo IS NOT TRUE
            AND parte_num = 4 AND parte_de = dsrc AND reprogramado_por = 'adm@x.com' AND reprogramado_at IS NOT NULL
            AND origen = 'TST-O' AND destino = 'TST-R1' AND flujo = 'general'
            AND disponible_at IS NOT NULL AND publicado_at IS NOT NULL
       FROM traslados_despachos WHERE id = nuevo));
  PERFORM pg_temp.chk('fusión: X1/UND suma cantidad 4 + 6 = 10 y sugerido 3 + 3 = 6 en un solo renglón',
    (SELECT COUNT(*) = 1 AND MAX(cantidad_admin) = 10 AND MAX(sugerido) = 6 FROM traslados_items
      WHERE despacho_id = nuevo AND codigo_item = 'X1' AND unidad_medida = 'UND'));
  PERFORM pg_temp.chk('presentación distinta (P25) queda separada con su cantidad',
    (SELECT COUNT(*) = 1 AND MAX(cantidad_admin) = 2 FROM traslados_items
      WHERE despacho_id = nuevo AND codigo_item = 'X1' AND unidad_medida = 'P25'));
  PERFORM pg_temp.chk('X2 copiado con cantidad_admin original y foto del catálogo',
    (SELECT cantidad_admin = 7 AND descripcion = 'Desc X2' AND categoria = 'CAT' AND bucket = 5 AND consumo_destino = 2
       FROM traslados_items WHERE despacho_id = nuevo AND codigo_item = 'X2'));
  PERFORM pg_temp.chk('nuevos renglones: sin tocar (sin motivo, dueño, conteos, flags SIESA ni marca)',
    (SELECT COUNT(*) = 3 AND bool_and(motivo IS NULL AND asignado_a IS NULL AND asignado_at IS NULL
                AND cantidad_despachador IS NULL AND cantidad_suelta IS NULL AND recolectado_por IS NULL
                AND agotado IS NOT TRUE AND siesa_omitido IS NOT TRUE AND reprogramado_en IS NULL
                AND traslados_item_sin_tocar(cantidad_despachador, motivo, agotado))
       FROM traslados_items WHERE despacho_id = nuevo));
  PERFORM pg_temp.chk('orígenes elegibles: intactos (motivo y despacho) y marcados con el despacho nuevo',
    (SELECT COUNT(*) = 4 AND bool_and(motivo = 'cerrado_sin_recolectar' AND despacho_id = dsrc
                AND reprogramado_en = nuevo AND reprogramado_at IS NOT NULL)
       FROM traslados_items WHERE despacho_id = dsrc AND motivo = 'cerrado_sin_recolectar'));
  PERFORM pg_temp.chk('exclusiones: recolectado, faltante clasificado, inactivo, Rechazado y en recolección sin marca ni copia',
    (SELECT COUNT(*) = 4 AND bool_and(reprogramado_en IS NULL) FROM traslados_items WHERE id IN (a3, i1, r1, p1))
    AND NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = nuevo AND codigo_item IN ('X3', 'X4', 'X5', 'X6', 'X9'))
    AND NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = dsrc AND codigo_item = 'X9' AND reprogramado_en IS NOT NULL));
  PERFORM pg_temp.chk('el despacho origen no cambia de estado ni de flags',
    (SELECT estado = 'Pendiente_carga' AND inactivo IS NOT TRUE AND grupo_id IS NULL FROM traslados_despachos WHERE id = dsrc));

  PERFORM pg_temp.chk('despacho inactivo: NADA_QUE_REPROGRAMAR', pg_temp.repro(din) = 'NADA_QUE_REPROGRAMAR');
  PERFORM pg_temp.chk('despacho Rechazado: NADA_QUE_REPROGRAMAR', pg_temp.repro(dre) = 'NADA_QUE_REPROGRAMAR');
  PERFORM pg_temp.chk('despacho en recolección: NADA_QUE_REPROGRAMAR', pg_temp.repro(dpr) = 'NADA_QUE_REPROGRAMAR');
  PERFORM pg_temp.chk('conteo de inactivo, Rechazado y en recolección: 0 elegibles',
    (traslados_reprogramar_despacho_conteo(din)->>'renglones_origen')::int = 0
    AND (traslados_reprogramar_despacho_conteo(dre)->>'renglones_origen')::int = 0
    AND (traslados_reprogramar_despacho_conteo(dpr)->>'renglones_origen')::int = 0);

  SELECT COUNT(*) INTO antes FROM traslados_despachos WHERE destino = 'TST-R1';
  PERFORM pg_temp.chk('segundo llamado: NADA_QUE_REPROGRAMAR', pg_temp.repro(dsrc) = 'NADA_QUE_REPROGRAMAR');
  PERFORM pg_temp.chk('segundo llamado: no crea otro despacho', (SELECT COUNT(*) FROM traslados_despachos WHERE destino = 'TST-R1') = antes);
  PERFORM pg_temp.chk('conteo tras reprogramar: 0 elegibles', (traslados_reprogramar_despacho_conteo(dsrc)->>'renglones')::int = 0);

  -- El despacho nuevo se borra: la marca NO se pierde (sin FK) y no se vuelve a copiar.
  DELETE FROM traslados_items WHERE despacho_id = nuevo;
  DELETE FROM traslados_despachos WHERE id = nuevo;
  PERFORM pg_temp.chk('la marca persiste sin el despacho nuevo y no se vuelve a copiar',
    (SELECT COUNT(*) = 4 FROM traslados_items WHERE despacho_id = dsrc AND reprogramado_en = nuevo)
    AND pg_temp.repro(dsrc) = 'NADA_QUE_REPROGRAMAR');

  -- parte_num con un hermano creado por «dividir» (parte_de = origen, parte_num 2): la nueva no lo repite.
  dsib := pg_temp.mk_desp('R3', 'Pendiente_carga', false, 1);
  PERFORM pg_temp.mk_item(dsib, 'W1', 4, 'cerrado_sin_recolectar');
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, publicado_at, parte_num, parte_de)
  VALUES ('general', 'TST-O', 'TST-R3', 'Creado', now(), 2, dsib);
  r := traslados_reprogramar_despacho(dsib, 'adm');
  PERFORM pg_temp.chk('parte_num con hijo de dividir (2): el reprogramado es 3, no repite',
    (r->>'parte_num_bd')::int = 3);
  -- Hija de una cadena: el origen es parte 2 de una raíz que tiene otra hija 5 -> la nueva es 6.
  dsib := pg_temp.mk_desp('R4', 'Pendiente_carga', false, 1);
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, publicado_at, parte_num, parte_de)
  VALUES ('general', 'TST-O', 'TST-R4', 'Pendiente_carga', now(), 2, dsib) RETURNING id INTO dcr;
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, publicado_at, parte_num, parte_de)
  VALUES ('general', 'TST-O', 'TST-R4', 'Creado', now(), 5, dsib);
  PERFORM pg_temp.mk_item(dcr, 'W2', 4, 'cerrado_sin_recolectar');
  r := traslados_reprogramar_despacho(dcr, 'adm');
  PERFORM pg_temp.chk('parte_num desde una hija: considera raíz y hermanos (5) -> 6',
    (r->>'parte_num_bd')::int = 6);

  -- Re-reprogramar: el despacho nuevo, ya cerrado con «Cerrar traslado», vuelve a ser elegible.
  dcr := pg_temp.mk_desp('R2', 'Pendiente_carga', false, 1);
  PERFORM pg_temp.mk_item(dcr, 'V1', 4, 'cerrado_sin_recolectar');
  r := traslados_reprogramar_despacho(dcr, 'adm');
  PERFORM pg_temp.chk('re-reprogramar: mientras el despacho nuevo está Creado no es elegible',
    pg_temp.repro((r->>'despacho_id')::uuid) = 'NADA_QUE_REPROGRAMAR');
  UPDATE traslados_items SET motivo = 'cerrado_sin_recolectar', cantidad_despachador = 0 WHERE despacho_id = (r->>'despacho_id')::uuid;
  UPDATE traslados_despachos SET estado = 'Pendiente_carga' WHERE id = (r->>'despacho_id')::uuid;
  PERFORM pg_temp.chk('re-reprogramar: tras cerrarlo crea otro (parte_num +1, parte_de = el anterior)',
    (traslados_reprogramar_despacho((r->>'despacho_id')::uuid, 'adm2')->>'parte_num_bd')::int = (r->>'parte_num_bd')::int + 1);
END $$;

-- ─── 5. Errores ─────────────────────────────────────────────────────────────

DO $$
DECLARE d uuid;
BEGIN
  d := pg_temp.mk_desp('E1', 'Pendiente_carga', false, 1);
  PERFORM pg_temp.mk_item(d, 'E1', 1, 'cerrado_sin_recolectar');
  PERFORM pg_temp.chk('error reprogramar: admin vacío', pg_temp.repro(d, '  ') = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('error reprogramar: admin NULL', pg_temp.repro(d, NULL) = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('error reprogramar: despacho NULL', pg_temp.repro(NULL) = 'DESPACHO_REQUERIDO');
  PERFORM pg_temp.chk('error reprogramar: despacho inexistente', pg_temp.repro(gen_random_uuid()) = 'DESPACHO_NO_EXISTE');
  PERFORM pg_temp.chk('error cerrar: admin vacío / NULL', pg_temp.cierra(d, '  ') = 'USUARIO_VACIO' AND pg_temp.cierra(d, NULL) = 'USUARIO_VACIO');
  PERFORM pg_temp.chk('error cerrar: despacho NULL / inexistente',
    pg_temp.cierra(NULL) = 'DESPACHO_REQUERIDO' AND pg_temp.cierra(gen_random_uuid()) = 'DESPACHO_NO_EXISTE');
  PERFORM pg_temp.chk('error: los conteos validan despacho NULL / inexistente',
    pg_temp.err_conteo('traslados_cerrar_despacho_conteo', NULL) = 'DESPACHO_REQUERIDO'
    AND pg_temp.err_conteo('traslados_reprogramar_despacho_conteo', NULL) = 'DESPACHO_REQUERIDO'
    AND pg_temp.err_conteo('traslados_cerrar_despacho_conteo', gen_random_uuid()) = 'DESPACHO_NO_EXISTE'
    AND pg_temp.err_conteo('traslados_reprogramar_despacho_conteo', gen_random_uuid()) = 'DESPACHO_NO_EXISTE');
  PERFORM pg_temp.chk('error: nada se escribió con los errores previos',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = d AND reprogramado_en IS NOT NULL)
    AND (SELECT COUNT(*) = 1 FROM traslados_despachos WHERE destino = 'TST-E1'));
END $$;

-- ─── 6. Permisos y definición ───────────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'traslados_cerrar_despacho(uuid,text)',
    'traslados_cerrar_despacho_conteo(uuid)',
    'traslados_reprogramar_despacho(uuid,text)',
    'traslados_reprogramar_despacho_conteo(uuid)']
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

  PERFORM pg_temp.chk('definición: las escrituras toman el lock del despacho y los conteos no',
    pg_get_functiondef('traslados_cerrar_despacho(uuid,text)'::regprocedure) ~ 'pg_advisory_xact_lock'
    AND pg_get_functiondef('traslados_reprogramar_despacho(uuid,text)'::regprocedure) ~ 'pg_advisory_xact_lock'
    AND pg_get_functiondef('traslados_cerrar_despacho_conteo(uuid)'::regprocedure) !~ 'pg_advisory_xact_lock'
    AND pg_get_functiondef('traslados_reprogramar_despacho_conteo(uuid)'::regprocedure) !~ 'pg_advisory_xact_lock');
  PERFORM pg_temp.chk('definición: los conteos son STABLE',
    (SELECT COUNT(*) = 2 AND bool_and(provolatile = 's') FROM pg_proc
      WHERE oid IN ('traslados_cerrar_despacho_conteo(uuid)'::regprocedure, 'traslados_reprogramar_despacho_conteo(uuid)'::regprocedure)));
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '060_cerrar_reprogramar_despacho_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'060_cerrar_reprogramar_despacho_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
