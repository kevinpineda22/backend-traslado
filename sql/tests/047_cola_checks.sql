-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/047_priorizacion_cola.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase de
-- DESARROLLO, DESPUÉS de aplicar la 045, 046 y 047.
--
-- QUÉ HACE
-- Arma sus propios datos (rutas 'TST-O' → 'TST-D', usuarios ficticios) dentro de una
-- transacción, ejecuta las funciones y compara. Nada se confirma:
--   · empieza con BEGIN y termina con ROLLBACK;
--   · el último bloque lanza SIEMPRE un error controlado "047_cola_checks RESULTADO: ...".
--     Es a propósito: aborta la transacción, así que aunque el editor no llegue al ROLLBACK
--     no queda nada guardado, y el mensaje trae el resumen (TODOS OK o la lista de fallas).
--
-- QUÉ CUBRE
--   1. Orden: bucket ASC, consumo DESC (bucket NULL al final); presentaciones juntas.
--   2. Reclamos disjuntos entre dos usuarios.
--   3. Cupo: 120 inicial, +40 al pedir más, y no pasa de ahí.
--   4. Lock por grupo: el texto de cada función lo toma primero (pg_get_functiondef) y la
--      sesión efectivamente lo retiene tras llamarla (pg_locks).
--   5. Swap: reemplaza SOLO renglones sin tocar de peor prioridad estricta.
--   6. Liberar conserva lo tocado, nunca clasifica (motivo/agotado/cantidad intactos).
--   7. Terminar deja los renglones asignados (y nadie más los puede reclamar).
--   8. Publicar parcial: publicado_at = ahora, errores de negocio, restantes.
--   9. Mover a continuación: solo lo libre y sin tocar; lo asignado/tocado se queda.
--  10. Permisos: anon / authenticated / PUBLIC sin EXECUTE; service_role con EXECUTE.
--
-- LÍMITE: una sola sesión no puede probar la CONCURRENCIA real (los locks de transacción
-- son re-entrantes para la misma sesión). La prueba de dos usuarios a la vez se hace a
-- mano con dos pestañas del editor sobre un grupo de desarrollo (ver S4c.3).
-- ---------------------------------------------------------------------------

BEGIN;

-- ─── Utilidades temporales (desaparecen con el ROLLBACK) ────────────────────

CREATE TEMP TABLE _res (n serial PRIMARY KEY, nombre text NOT NULL, ok boolean NOT NULL);
CREATE TEMP TABLE _ids (k text PRIMARY KEY, v uuid NOT NULL);

CREATE FUNCTION pg_temp.chk(p_nombre text, p_cond boolean) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO _res (nombre, ok) VALUES (p_nombre, COALESCE(p_cond, false));
$$;

CREATE FUNCTION pg_temp.id(p_k text) RETURNS uuid
LANGUAGE sql AS $$ SELECT v FROM _ids WHERE k = p_k $$;

CREATE FUNCTION pg_temp.mk_grupo(p_k text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  -- Un solo grupo abierto por ruta: cada escenario usa un destino propio.
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', 'TST-' || p_k, 'abierto') RETURNING id INTO v;
  INSERT INTO _ids VALUES ('g_' || p_k, v);
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_parte(p_k text, p_grupo uuid, p_estado text DEFAULT 'En_recoleccion')
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at)
  VALUES ('llano', 'TST-O', 'TST-D', p_estado, p_grupo, now() - interval '1 day') RETURNING id INTO v;
  INSERT INTO _ids VALUES (p_k, v);
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_bucket int, p_consumo numeric,
                                p_um text DEFAULT 'UND') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin)
  VALUES (p_desp, p_codigo, p_um, p_bucket, p_consumo, 1) RETURNING id INTO v;
  RETURN v;
END $$;

/** Códigos de producto asignados a un usuario dentro de un grupo, ordenados. */
CREATE FUNCTION pg_temp.de(p_grupo uuid, p_usuario text) RETURNS text
LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(DISTINCT i.codigo_item, ',' ORDER BY i.codigo_item), '')
    FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo AND lower(i.asignado_a) = lower(p_usuario)
$$;

-- ─── 1 y 2. Orden, presentaciones juntas y reclamos disjuntos ───────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; a text; b text;
BEGIN
  g := pg_temp.mk_grupo('ORD');
  p := pg_temp.mk_parte('p_ord', g);
  PERFORM pg_temp.mk_item(p, 'T01', 1, 50);
  PERFORM pg_temp.mk_item(p, 'T02', 1, 90);
  PERFORM pg_temp.mk_item(p, 'T02', 1, 90, 'KL');   -- misma unidad de reclamo que T02 (otra presentación)
  PERFORM pg_temp.mk_item(p, 'T03', 2, 10);
  PERFORM pg_temp.mk_item(p, 'T04', 2, 200);
  PERFORM pg_temp.mk_item(p, 'T05', 3, 5);
  PERFORM pg_temp.mk_item(p, 'T06', 9, 0);
  PERFORM pg_temp.mk_item(p, 'T07', NULL, NULL);

  -- Orden esperado: T02 (b1,c90), T01 (b1,c50), T04 (b2,c200), T03 (b2,c10), T05, T06, T07 (NULL al final).
  r := traslados_reclamar(g, 'alice', 3, 40, false);
  a := pg_temp.de(g, 'alice');
  PERFORM pg_temp.chk('orden: alice (cupo 3) recibe T01,T02,T04', a = 'T01,T02,T04');
  PERFORM pg_temp.chk('orden: las dos presentaciones de T02 viajan juntas',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND codigo_item = 'T02' AND asignado_a = 'alice') = 2);
  PERFORM pg_temp.chk('cupo cuenta productos, no filas (3 unidades, 4 renglones)',
    (r->>'nuevas_unidades')::int = 3 AND (r->>'nuevos_renglones')::int = 4);

  r := traslados_reclamar(g, 'bob', 3, 40, false);
  b := pg_temp.de(g, 'bob');
  PERFORM pg_temp.chk('disjuntos: bob recibe T03,T05,T06', b = 'T03,T05,T06');
  PERFORM pg_temp.chk('disjuntos: ningún renglón asignado a dos usuarios (T07 sigue libre)',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND asignado_a IS NULL) = 1);
  PERFORM pg_temp.chk('reclamar de nuevo no duplica ni pasa el cupo',
    (traslados_reclamar(g, 'alice', 3, 40, false)->>'nuevos_renglones')::int = 0);
  PERFORM pg_temp.chk('usuario con otra capitalización es la MISMA sesión',
    (traslados_reclamar(g, 'ALICE', 3, 40, false)->'sesion'->>'id')
      = (SELECT id::text FROM traslados_grupo_sesiones WHERE grupo_id = g AND usuario = 'alice' AND estado = 'activa'));
  PERFORM pg_temp.chk('una sola sesión activa por usuario y grupo',
    (SELECT COUNT(*) FROM traslados_grupo_sesiones WHERE grupo_id = g AND lower(usuario) = 'alice' AND estado = 'activa') = 1);
END $$;

-- ─── 3. Cupo: 120 inicial, +40, tope ────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('CUP');
  p := pg_temp.mk_parte('p_cup', g);
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin)
  SELECT p, 'C' || lpad(s::text, 4, '0'), 'UND', 5, s, 1 FROM generate_series(1, 200) s;

  r := traslados_reclamar(g, 'carol');                       -- defaults: 120 / 40
  PERFORM pg_temp.chk('cupo: 120 iniciales', (r->>'nuevas_unidades')::int = 120 AND (r->>'cupo')::int = 120);
  PERFORM pg_temp.chk('cupo: lo más urgente primero (consumo 200 y 199 están asignados)',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND asignado_a = 'carol'
       AND consumo_destino IN (200, 199)) = 2);
  PERFORM pg_temp.chk('cupo: queda en la cola lo menos urgente (consumo 1 libre)',
    (SELECT asignado_a IS NULL FROM traslados_items WHERE despacho_id = p AND consumo_destino = 1));

  r := traslados_reclamar(g, 'carol', 120, 40, true);        -- "+40"
  PERFORM pg_temp.chk('cupo: +40 suma exactamente 40', (r->>'nuevas_unidades')::int = 40 AND (r->>'cupo')::int = 160);
  PERFORM pg_temp.chk('cupo: 160 asignados en total',
    (SELECT COUNT(DISTINCT codigo_item) FROM traslados_items WHERE despacho_id = p AND asignado_a = 'carol') = 160);

  r := traslados_reclamar(g, 'carol', 120, 40, false);       -- sin pedir más: no pasa de 160
  PERFORM pg_temp.chk('cupo: sin pedir más no recibe nada', (r->>'nuevos_renglones')::int = 0);
  PERFORM pg_temp.chk('cola restante coincide (40 productos libres)', (r->>'cola_restante')::int = 40);

  -- Los parámetros mandan: el backend pasa los valores de la config.
  r := traslados_reclamar(g, 'dave', 5, 7, false);
  PERFORM pg_temp.chk('cupo inicial viene del parámetro', (r->>'nuevas_unidades')::int = 5);
  r := traslados_reclamar(g, 'dave', 5, 7, true);
  PERFORM pg_temp.chk('cupo extra viene del parámetro', (r->>'nuevas_unidades')::int = 7);
END $$;

-- ─── 4. Lock por grupo ──────────────────────────────────────────────────────

DO $$
DECLARE f text; n int; g uuid; k bigint; antes int; despues int;
BEGIN
  FOREACH f IN ARRAY ARRAY['traslados_reclamar', 'traslados_liberar', 'traslados_terminar',
                           'traslados_publicar_parcial', 'traslados_mover_a_continuacion']
  LOOP
    PERFORM pg_temp.chk('lock: ' || f || ' lo toma como primera sentencia',
      regexp_replace(
        split_part(
          (SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
            WHERE ns.nspname = 'public' AND p.proname = f), 'BEGIN', 2),
        '\s+', ' ', 'g')
      LIKE ' PERFORM pg_advisory_xact_lock(hashtext(''traslados_grupo:'' || p_grupo));%');
    PERFORM pg_temp.chk('lock: ' || f || ' no usa SKIP LOCKED',
      (SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
        WHERE ns.nspname = 'public' AND p.proname = f) NOT ILIKE '%SKIP LOCKED%');
    PERFORM pg_temp.chk('lock: ' || f || ' es SECURITY DEFINER con search_path fijo',
      (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=public, pg_temp']
         FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
        WHERE ns.nspname = 'public' AND p.proname = f));
  END LOOP;

  -- La transacción retiene EL lock de ESE grupo después de llamar a la función: se mira la clave
  -- exacta (classid = mitad alta, objid = mitad baja del bigint, objsubid = 1) en un grupo nuevo,
  -- donde antes de llamar no hay nada.
  g := pg_temp.mk_grupo('LCK');
  k := hashtext('traslados_grupo:' || g);
  SELECT COUNT(*) INTO antes FROM pg_locks
   WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND objsubid = 1
     AND classid = ((k >> 32) & 4294967295)::oid AND objid = (k & 4294967295)::oid;
  PERFORM traslados_reclamar(g, 'lck', 3, 40, false);
  SELECT COUNT(*) INTO despues FROM pg_locks
   WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND objsubid = 1
     AND classid = ((k >> 32) & 4294967295)::oid AND objid = (k & 4294967295)::oid;
  PERFORM pg_temp.chk('lock: antes de llamar la sesión NO tenía el lock de ese grupo', antes = 0);
  PERFORM pg_temp.chk('lock: después de reclamar retiene exactamente el lock de ese grupo', despues = 1);
END $$;

-- ─── 5. Swap: solo reemplaza renglones SIN TOCAR de peor prioridad ──────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('SWP');
  p := pg_temp.mk_parte('p_swp', g);
  PERFORM pg_temp.mk_item(p, 'S1', 1, 100);
  PERFORM pg_temp.mk_item(p, 'S2', 2, 10);
  PERFORM pg_temp.mk_item(p, 'S3', 3, 10);
  PERFORM pg_temp.mk_item(p, 'S4', 4, 10);
  PERFORM pg_temp.mk_item(p, 'S5', 5, 10);
  PERFORM pg_temp.mk_item(p, 'S6', 6, 10);

  PERFORM traslados_reclamar(g, 'u1', 2, 40, false);   -- S1,S2
  PERFORM traslados_reclamar(g, 'u2', 2, 40, false);   -- S3,S4
  PERFORM pg_temp.chk('swap: estado inicial u1=S1,S2 / u2=S3,S4',
    pg_temp.de(g, 'u1') = 'S1,S2' AND pg_temp.de(g, 'u2') = 'S3,S4');

  r := traslados_liberar(g, 'u1', 'jornada', NULL);
  PERFORM pg_temp.chk('swap: u2 pasa a tener lo mejor (S1,S2)', pg_temp.de(g, 'u2') = 'S1,S2');
  PERFORM pg_temp.chk('swap: lo peor de u2 (S3,S4) vuelve a la cola',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND codigo_item IN ('S3', 'S4') AND asignado_a IS NULL) = 2);
  PERFORM pg_temp.chk('swap: u1 queda sin nada y su sesión es liberada',
    pg_temp.de(g, 'u1') = ''
    AND (SELECT estado FROM traslados_grupo_sesiones WHERE grupo_id = g AND usuario = 'u1') = 'liberada');
  PERFORM pg_temp.chk('swap: 2 intercambios y 2 renglones a la cola',
    (r->>'intercambios')::int = 2 AND (r->>'a_cola')::int = 2);
  PERFORM pg_temp.chk('swap: u2 sigue con 2 productos (1 por 1, sin pasar de su cupo)',
    (SELECT COUNT(DISTINCT codigo_item) FROM traslados_items WHERE despacho_id = p AND asignado_a = 'u2') = 2);
  PERFORM pg_temp.chk('liberar sin sesión activa es idempotente',
    (traslados_liberar(g, 'u1', 'jornada', NULL)->'sesion') = 'null'::jsonb);
  -- Quien fue liberado SÍ puede volver: abre una sesión nueva.
  r := traslados_reclamar(g, 'u1', 1, 40, false);
  PERFORM pg_temp.chk('liberada puede reclamar de nuevo (sesión activa nueva)',
    (r->'sesion'->>'estado') = 'activa' AND (r->>'nuevas_unidades')::int = 1);
END $$;

-- ─── 5b y 6. Swap solo sobre sin tocar; liberar conserva lo tocado y no clasifica

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('REL');
  p := pg_temp.mk_parte('p_rel', g);
  PERFORM pg_temp.mk_item(p, 'K1', 1, 100);
  PERFORM pg_temp.mk_item(p, 'K2', 2, 50);
  PERFORM pg_temp.mk_item(p, 'K3', 3, 10);
  PERFORM pg_temp.mk_item(p, 'K4', 9, 1);
  PERFORM pg_temp.mk_item(p, 'K5', 1, 100);

  PERFORM traslados_reclamar(g, 'u3', 2, 40, false);   -- K1,K5
  PERFORM traslados_reclamar(g, 'u4', 2, 40, false);   -- K2,K3
  -- K5 tocado por u3 (contado); K3 tocado por u4 (con motivo): protegido aunque sea peor.
  UPDATE traslados_items SET cantidad_despachador = 4 WHERE despacho_id = p AND codigo_item = 'K5';
  UPDATE traslados_items SET motivo = 'sin_stock' WHERE despacho_id = p AND codigo_item = 'K3';

  r := traslados_liberar(g, 'u3', 'jornada', NULL);
  PERFORM pg_temp.chk('release: lo tocado (K5) se queda con u3',
    (SELECT asignado_a FROM traslados_items WHERE despacho_id = p AND codigo_item = 'K5') = 'u3');
  PERFORM pg_temp.chk('release: conservados = 1', (r->>'conservados')::int = 1);
  PERFORM pg_temp.chk('swap: lo liberado (K1) pasa a u4, que tenía K2 sin tocar y peor',
    (SELECT asignado_a FROM traslados_items WHERE despacho_id = p AND codigo_item = 'K1') = 'u4');
  PERFORM pg_temp.chk('swap: K2 (sin tocar, peor) vuelve a la cola',
    (SELECT asignado_a IS NULL FROM traslados_items WHERE despacho_id = p AND codigo_item = 'K2'));
  PERFORM pg_temp.chk('swap: K3 (TOCADO, aunque peor) NO se reemplaza',
    (SELECT asignado_a FROM traslados_items WHERE despacho_id = p AND codigo_item = 'K3') = 'u4');
  PERFORM pg_temp.chk('liberar nunca clasifica: K1 sin motivo/agotado/cantidad',
    (SELECT motivo IS NULL AND agotado = false AND cantidad_despachador IS NULL
       FROM traslados_items WHERE despacho_id = p AND codigo_item = 'K1'));
  PERFORM pg_temp.chk('liberar nunca clasifica: ningún renglón nuevo con agotado o motivo',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND (agotado OR motivo IS NOT NULL)) = 1);  -- solo el K3 puesto a mano
  PERFORM pg_temp.chk('la cantidad de K5 quedó intacta',
    (SELECT cantidad_despachador FROM traslados_items WHERE despacho_id = p AND codigo_item = 'K5') = 4);

  -- Igual prioridad NO se intercambia (estrictamente peor).
  g := pg_temp.mk_grupo('EQL');
  p := pg_temp.mk_parte('p_eql', g);
  PERFORM pg_temp.mk_item(p, 'M1', 2, 10);
  PERFORM pg_temp.mk_item(p, 'M2', 2, 10);
  PERFORM traslados_reclamar(g, 'u5', 1, 40, false);   -- M1
  PERFORM traslados_reclamar(g, 'u6', 1, 40, false);   -- M2
  r := traslados_liberar(g, 'u5', 'jornada', NULL);
  PERFORM pg_temp.chk('swap: prioridad igual NO se intercambia',
    (r->>'intercambios')::int = 0 AND pg_temp.de(g, 'u6') = 'M2'
    AND (SELECT asignado_a IS NULL FROM traslados_items WHERE despacho_id = p AND codigo_item = 'M1'));

  -- Cierre forzado: queda quién lo forzó.
  g := pg_temp.mk_grupo('FRZ');
  p := pg_temp.mk_parte('p_frz', g);
  PERFORM pg_temp.mk_item(p, 'F1', 1, 1);
  PERFORM traslados_reclamar(g, 'u7', 5, 40, false);
  PERFORM traslados_liberar(g, 'u7', 'forzado', 'admin1');
  PERFORM pg_temp.chk('forzar cierre: sesión liberada por el admin',
    (SELECT cerrada_por || '/' || motivo_cierre FROM traslados_grupo_sesiones WHERE grupo_id = g) = 'admin1/forzado');
END $$;

-- ─── 7. Terminar deja los renglones asignados ───────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('TER');
  p := pg_temp.mk_parte('p_ter', g);
  PERFORM pg_temp.mk_item(p, 'E1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'E2', 1, 5);
  PERFORM pg_temp.mk_item(p, 'E3', 2, 5);

  PERFORM traslados_reclamar(g, 'u8', 3, 40, false);
  UPDATE traslados_items SET cantidad_despachador = 2 WHERE despacho_id = p AND codigo_item = 'E1';
  r := traslados_terminar(g, 'u8');
  PERFORM pg_temp.chk('terminar: sesión terminada', (r->'sesion'->>'estado') = 'terminada');
  PERFORM pg_temp.chk('terminar: los 3 renglones siguen asignados (2 sin tocar)',
    (r->>'asignados')::int = 3 AND (r->>'sin_tocar')::int = 2 AND pg_temp.de(g, 'u8') = 'E1,E2,E3');
  PERFORM pg_temp.chk('terminar: nadie más puede reclamar esos renglones',
    (traslados_reclamar(g, 'u9', 5, 40, false)->>'nuevos_renglones')::int = 0);
  BEGIN
    PERFORM traslados_reclamar(g, 'U8', 3, 40, false);   -- otra capitalización: misma persona
    PERFORM pg_temp.chk('terminada NO puede reclamar de nuevo', false);
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_temp.chk('terminada NO puede reclamar de nuevo (TRASLADOS_SESION_TERMINADA)', SQLERRM = 'TRASLADOS_SESION_TERMINADA');
  END;
  PERFORM pg_temp.chk('terminada: no abrió una sesión activa nueva',
    (SELECT COUNT(*) FROM traslados_grupo_sesiones WHERE grupo_id = g AND lower(usuario) = 'u8' AND estado = 'activa') = 0);
  PERFORM pg_temp.chk('terminar sin sesión activa es idempotente',
    (traslados_terminar(g, 'u8')->'sesion') = 'null'::jsonb);
  PERFORM pg_temp.chk('terminar no escribe motivo/agotado (no clasifica)',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND (agotado OR motivo IS NOT NULL)) = 0);
END $$;

-- ─── 8. Publicar parcial ────────────────────────────────────────────────────

DO $$
DECLARE g uuid; b uuid; i1 uuid; i2 uuid; i3 uuid; r jsonb; msg text; parte uuid;
BEGIN
  g := pg_temp.mk_grupo('PUB');
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, publicado_at)
  VALUES ('llano', 'TST-O', 'TST-PUB', 'Borrador', now() - interval '2 days') RETURNING id INTO b;
  i1 := pg_temp.mk_item(b, 'B1', 1, 10);
  i2 := pg_temp.mk_item(b, 'B2', 2, 10);
  i3 := pg_temp.mk_item(b, 'B3', 3, 10);

  r := traslados_publicar_parcial(b, ARRAY[i1, i2], g);
  parte := (r->'despacho'->>'id')::uuid;
  PERFORM pg_temp.chk('publicar: la parte nace Creado, sin dueño, en el grupo',
    (r->'despacho'->>'estado') = 'Creado' AND (r->'despacho'->>'grupo_id')::uuid = g
    AND (r->'despacho'->>'despachador_id') IS NULL);
  PERFORM pg_temp.chk('publicar: publicado_at es AHORA, no el del borrador',
    (r->'despacho'->>'publicado_at')::timestamptz > now() - interval '1 minute');
  PERFORM pg_temp.chk('publicar: movió 2 y quedó 1 en el borrador',
    jsonb_array_length(r->'movidos') = 2 AND (r->>'restantes')::int = 1);
  PERFORM pg_temp.chk('publicar: los ítems cambiaron de despacho',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = parte) = 2
    AND (SELECT despacho_id FROM traslados_items WHERE id = i3) = b);

  BEGIN
    PERFORM traslados_publicar_parcial(b, ARRAY[i1], g);   -- i1 ya salió
  EXCEPTION WHEN OTHERS THEN msg := SQLERRM;
  END;
  PERFORM pg_temp.chk('publicar: ids que ya salieron → NINGUNO_PRESENTE', msg = 'TRASLADOS_NINGUNO_PRESENTE');

  msg := NULL;
  UPDATE traslados_despachos SET estado = 'Creado' WHERE id = b;     -- alguien lo finalizó
  BEGIN
    PERFORM traslados_publicar_parcial(b, ARRAY[i3], g);
  EXCEPTION WHEN OTHERS THEN msg := SQLERRM;
  END;
  PERFORM pg_temp.chk('publicar: borrador ya finalizado → BORRADOR_CAMBIO', msg = 'TRASLADOS_BORRADOR_CAMBIO');
  UPDATE traslados_despachos SET estado = 'Borrador' WHERE id = b;

  msg := NULL;
  UPDATE traslados_grupos SET estado = 'cerrado', cerrado_at = now() WHERE id = g;
  BEGIN
    PERFORM traslados_publicar_parcial(b, ARRAY[i3], g);
  EXCEPTION WHEN OTHERS THEN msg := SQLERRM;
  END;
  PERFORM pg_temp.chk('publicar: grupo cerrado → GRUPO_NO_ABIERTO', msg = 'TRASLADOS_GRUPO_NO_ABIERTO');
END $$;

-- ─── 9. Mover a continuación ────────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; nueva uuid; msg text;
BEGIN
  g := pg_temp.mk_grupo('CON');
  p := pg_temp.mk_parte('p_con', g);
  PERFORM pg_temp.mk_item(p, 'N1', 1, 10);   -- asignado a u10 (se queda)
  PERFORM pg_temp.mk_item(p, 'N2', 2, 10);   -- libre y sin tocar (se muda)
  PERFORM pg_temp.mk_item(p, 'N3', 3, 10);   -- libre pero TOCADO (se queda)
  PERFORM pg_temp.mk_item(p, 'N4', 4, 10);   -- libre y sin tocar (se muda)
  PERFORM traslados_reclamar(g, 'u10', 1, 40, false);   -- N1
  UPDATE traslados_items SET cantidad_despachador = 3 WHERE despacho_id = p AND codigo_item = 'N3';

  r := traslados_mover_a_continuacion(g, p);
  nueva := (r->'despacho'->>'id')::uuid;
  PERFORM pg_temp.chk('continuación: mudó solo N2 y N4', (r->>'movidos')::int = 2
    AND (SELECT string_agg(codigo_item, ',' ORDER BY codigo_item) FROM traslados_items WHERE despacho_id = nueva) = 'N2,N4');
  PERFORM pg_temp.chk('continuación: parte nueva Creado, mismo grupo, parte_de y parte_num',
    (r->'despacho'->>'estado') = 'Creado' AND (r->'despacho'->>'grupo_id')::uuid = g
    AND (r->'despacho'->>'parte_de')::uuid = p AND (r->'despacho'->>'parte_num')::int = 2);
  PERFORM pg_temp.chk('continuación: lo asignado y lo tocado se quedan en la parte origen',
    (SELECT string_agg(codigo_item, ',' ORDER BY codigo_item) FROM traslados_items WHERE despacho_id = p) = 'N1,N3');
  PERFORM pg_temp.chk('continuación: lo mudado nace limpio (sin asignación, cantidad, motivo ni agotado)',
    (SELECT bool_and(asignado_a IS NULL AND cantidad_despachador IS NULL AND motivo IS NULL AND agotado = false
                     AND recolectado_por IS NULL)
       FROM traslados_items WHERE despacho_id = nueva));

  r := traslados_mover_a_continuacion(g, p);   -- ya no queda nada libre
  PERFORM pg_temp.chk('continuación: sin nada que mudar no crea parte',
    (r->>'movidos')::int = 0 AND (r->'despacho') = 'null'::jsonb);

  -- parte_num = mayor del grupo + 1 (no el de la parte origen + 1): la segunda continuación es la 3.
  PERFORM pg_temp.mk_item(p, 'N5', 5, 10);
  r := traslados_mover_a_continuacion(g, p);
  PERFORM pg_temp.chk('continuación: parte_num = max del grupo + 1 (3, no 2)',
    (r->>'movidos')::int = 1 AND (r->'despacho'->>'parte_num')::int = 3);

  BEGIN
    PERFORM traslados_mover_a_continuacion(pg_temp.id('g_ORD'), p);   -- grupo equivocado
  EXCEPTION WHEN OTHERS THEN msg := SQLERRM;
  END;
  PERFORM pg_temp.chk('continuación: parte de otro grupo → PARTE_OTRO_GRUPO', msg = 'TRASLADOS_PARTE_OTRO_GRUPO');

  msg := NULL;
  UPDATE traslados_despachos SET estado = 'Pendiente_carga' WHERE id = p;
  BEGIN
    PERFORM traslados_mover_a_continuacion(g, p);
  EXCEPTION WHEN OTHERS THEN msg := SQLERRM;
  END;
  PERFORM pg_temp.chk('continuación: parte ya cerrada → PARTE_NO_CONTINUABLE', msg = 'TRASLADOS_PARTE_NO_CONTINUABLE');
END $$;

-- ─── 5c. Swap: exclusiones (a quién NO se le puede quitar nada) ─────────────

DO $$
DECLARE g uuid; p uuid; p2 uuid; g2 uuid; q uuid; r jsonb;
BEGIN
  -- A) víctima con sesión TERMINADA: sus renglones se quedan.
  g := pg_temp.mk_grupo('XA'); p := pg_temp.mk_parte('p_xa', g);
  PERFORM pg_temp.mk_item(p, 'A1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'A2', 5, 10);
  PERFORM traslados_reclamar(g, 'ra', 1, 40, false);          -- A1
  PERFORM traslados_reclamar(g, 'ta', 1, 40, false);          -- A2
  PERFORM traslados_terminar(g, 'ta');
  r := traslados_liberar(g, 'ra', 'jornada', NULL);
  PERFORM pg_temp.chk('swap excluye: víctima con sesión terminada no se toca',
    (r->>'intercambios')::int = 0 AND pg_temp.de(g, 'ta') = 'A2'
    AND (SELECT asignado_a IS NULL FROM traslados_items WHERE despacho_id = p AND codigo_item = 'A1'));

  -- B) víctima con sesión LIBERADA (renglón huérfano asignado a mano): no cuenta como activa.
  g := pg_temp.mk_grupo('XB'); p := pg_temp.mk_parte('p_xb', g);
  PERFORM pg_temp.mk_item(p, 'B1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'B2', 5, 10);
  PERFORM traslados_reclamar(g, 'rb', 1, 40, false);          -- B1
  PERFORM traslados_reclamar(g, 'lb', 1, 40, false);          -- B2
  PERFORM traslados_liberar(g, 'lb', 'jornada', NULL);
  UPDATE traslados_items SET asignado_a = 'lb' WHERE despacho_id = p AND codigo_item = 'B2';
  r := traslados_liberar(g, 'rb', 'jornada', NULL);
  PERFORM pg_temp.chk('swap excluye: víctima con sesión liberada no se toca',
    (r->>'intercambios')::int = 0 AND pg_temp.de(g, 'lb') = 'B2');

  -- C) víctima en una parte NO viva del mismo grupo, y víctima en OTRO grupo.
  g := pg_temp.mk_grupo('XC'); p := pg_temp.mk_parte('p_xc', g);
  p2 := pg_temp.mk_parte('p_xc2', g, 'Pendiente_carga');
  g2 := pg_temp.mk_grupo('XD'); q := pg_temp.mk_parte('p_xd', g2);
  PERFORM pg_temp.mk_item(p, 'C1', 1, 10);
  PERFORM pg_temp.mk_item(p2, 'C2', 5, 10);
  PERFORM pg_temp.mk_item(q, 'C3', 5, 10);
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo) VALUES (g, 'vc', 'activa', 5), (g2, 'vd', 'activa', 5);
  UPDATE traslados_items SET asignado_a = 'vc' WHERE despacho_id = p2;
  UPDATE traslados_items SET asignado_a = 'vd' WHERE despacho_id = q;
  PERFORM traslados_reclamar(g, 'rc', 1, 40, false);          -- C1
  r := traslados_liberar(g, 'rc', 'jornada', NULL);
  PERFORM pg_temp.chk('swap excluye: parte no viva y otro grupo no se tocan',
    (r->>'intercambios')::int = 0
    AND (SELECT asignado_a FROM traslados_items WHERE despacho_id = p2) = 'vc'
    AND (SELECT asignado_a FROM traslados_items WHERE despacho_id = q) = 'vd');

  -- D) usuarios con otra capitalización: una unidad con 'Vic' y 'vic' es UN dueño y se reemplaza entera.
  g := pg_temp.mk_grupo('XE'); p := pg_temp.mk_parte('p_xe', g);
  PERFORM pg_temp.mk_item(p, 'E1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'E2', 5, 10);
  PERFORM pg_temp.mk_item(p, 'E2', 5, 10, 'KL');
  PERFORM traslados_reclamar(g, 're', 1, 40, false);          -- E1
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo) VALUES (g, 'Vic', 'activa', 5);
  UPDATE traslados_items SET asignado_a = 'vic' WHERE despacho_id = p AND codigo_item = 'E2' AND unidad_medida = 'UND';
  UPDATE traslados_items SET asignado_a = 'VIC' WHERE despacho_id = p AND codigo_item = 'E2' AND unidad_medida = 'KL';
  r := traslados_liberar(g, 're', 'jornada', NULL);
  PERFORM pg_temp.chk('swap: dueños con distinta capitalización cuentan como UNO (E2 vuelve entero a la cola)',
    (r->>'intercambios')::int = 1
    AND (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND codigo_item = 'E2' AND asignado_a IS NULL) = 2
    AND (SELECT asignado_a FROM traslados_items WHERE despacho_id = p AND codigo_item = 'E1') = 'Vic');  -- grafía de la SESIÓN activa

  -- E) n_duenos > 1: una unidad repartida entre dos usuarios activos no se toma.
  g := pg_temp.mk_grupo('XF'); p := pg_temp.mk_parte('p_xf', g);
  PERFORM pg_temp.mk_item(p, 'F1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'F2', 5, 10);
  PERFORM pg_temp.mk_item(p, 'F2', 5, 10, 'KL');
  PERFORM traslados_reclamar(g, 'rf', 1, 40, false);          -- F1
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo) VALUES (g, 'x1', 'activa', 5), (g, 'x2', 'activa', 5);
  UPDATE traslados_items SET asignado_a = 'x1' WHERE despacho_id = p AND codigo_item = 'F2' AND unidad_medida = 'UND';
  UPDATE traslados_items SET asignado_a = 'x2' WHERE despacho_id = p AND codigo_item = 'F2' AND unidad_medida = 'KL';
  r := traslados_liberar(g, 'rf', 'jornada', NULL);
  PERFORM pg_temp.chk('swap excluye: unidad con dos dueños no se toma',
    (r->>'intercambios')::int = 0
    AND (SELECT string_agg(asignado_a, ',' ORDER BY asignado_a) FROM traslados_items WHERE despacho_id = p AND codigo_item = 'F2') = 'x1,x2');
END $$;

-- ─── 5d. Unidades parcialmente tocadas: nunca se parten ─────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  -- liberar: U1 (UND tocado + KL sin tocar) se queda ENTERA con el usuario; P2 sí se suelta y
  -- hace swap con lo peor de otro usuario. U1 no se le ofrece a nadie.
  g := pg_temp.mk_grupo('PU'); p := pg_temp.mk_parte('p_pu', g);
  PERFORM pg_temp.mk_item(p, 'U1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'U1', 1, 10, 'KL');
  PERFORM pg_temp.mk_item(p, 'P2', 2, 10);
  PERFORM pg_temp.mk_item(p, 'P3', 5, 10);
  PERFORM traslados_reclamar(g, 'pu', 2, 40, false);          -- U1 (2 filas) + P2
  PERFORM traslados_reclamar(g, 'pv', 1, 40, false);          -- P3
  UPDATE traslados_items SET cantidad_despachador = 3 WHERE despacho_id = p AND codigo_item = 'U1' AND unidad_medida = 'UND';
  r := traslados_liberar(g, 'pu', 'jornada', NULL);
  PERFORM pg_temp.chk('unidad parcial: UND tocado + KL sin tocar se quedan AMBOS con el usuario',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND codigo_item = 'U1' AND asignado_a = 'pu') = 2);
  PERFORM pg_temp.chk('unidad parcial: conservados = 2 filas', (r->>'conservados')::int = 2);
  PERFORM pg_temp.chk('unidad parcial: P2 (entera sin tocar) sí se suelta y hace swap con P3',
    (r->>'intercambios')::int = 1
    AND (SELECT asignado_a FROM traslados_items WHERE despacho_id = p AND codigo_item = 'P2') = 'pv'
    AND (SELECT asignado_a IS NULL FROM traslados_items WHERE despacho_id = p AND codigo_item = 'P3'));
  PERFORM pg_temp.chk('unidad parcial: el KL sin tocar no se clasificó ni se soltó (cantidad/motivo intactos)',
    (SELECT cantidad_despachador IS NULL AND motivo IS NULL AND agotado = false
       FROM traslados_items WHERE despacho_id = p AND codigo_item = 'U1' AND unidad_medida = 'KL'));

  -- reclamar: nunca parte una unidad. W1 tiene UND asignado a pw y KL libre (a mano).
  g := pg_temp.mk_grupo('PW'); p := pg_temp.mk_parte('p_pw', g);
  PERFORM pg_temp.mk_item(p, 'W1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'W1', 1, 10, 'KL');
  PERFORM pg_temp.mk_item(p, 'W2', 2, 10);
  PERFORM traslados_reclamar(g, 'pw', 1, 40, false);          -- W1 entero
  UPDATE traslados_items SET asignado_a = NULL WHERE despacho_id = p AND codigo_item = 'W1' AND unidad_medida = 'KL';
  r := traslados_reclamar(g, 'pw', 5, 40, true);              -- pide más: el KL libre NO se agrega al mismo usuario
  PERFORM pg_temp.chk('reclamar: no toma el hermano libre de una unidad que ya tiene (sin doble cuenta)',
    (SELECT asignado_a IS NULL FROM traslados_items WHERE despacho_id = p AND codigo_item = 'W1' AND unidad_medida = 'KL')
    AND (r->>'nuevas_unidades')::int = 1);                    -- solo W2
  r := traslados_reclamar(g, 'px', 5, 40, false);
  PERFORM pg_temp.chk('reclamar: otro usuario tampoco recibe el KL huérfano (la unidad tiene dueño)',
    (r->>'nuevos_renglones')::int = 0
    AND (SELECT asignado_a IS NULL FROM traslados_items WHERE despacho_id = p AND codigo_item = 'W1' AND unidad_medida = 'KL'));
  PERFORM pg_temp.chk('reclamar: el cupo cuenta unidades distintas (W1 + W2 = 2)',
    (SELECT COUNT(DISTINCT codigo_item) FROM traslados_items WHERE despacho_id = p AND lower(asignado_a) = 'pw') = 2);
END $$;

-- ─── 5e. Partes inactivas, grupo NULL, helper, RLS ──────────────────────────

DO $$
DECLARE g uuid; p uuid; pj uuid; r jsonb; msg text; f text;
BEGIN
  -- inactivo: lo que el usuario tiene en una parte inactiva no cuenta para su cupo ni se suelta.
  g := pg_temp.mk_grupo('INA'); p := pg_temp.mk_parte('p_ina', g);
  pj := pg_temp.mk_parte('p_inb', g);
  PERFORM pg_temp.mk_item(p, 'I1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'I2', 2, 10);
  PERFORM pg_temp.mk_item(pj, 'J1', 3, 10);
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo) VALUES (g, 'ui', 'activa', 1);
  UPDATE traslados_items SET asignado_a = 'ui' WHERE despacho_id = pj;
  UPDATE traslados_despachos SET inactivo = true WHERE id = pj;
  r := traslados_reclamar(g, 'ui', 1, 40, false);
  PERFORM pg_temp.chk('inactivo: lo asignado en una parte inactiva no cuenta para el cupo (recibe I1)',
    (r->>'nuevas_unidades')::int = 1 AND (r->>'en_uso')::int = 1);
  r := traslados_liberar(g, 'ui', 'jornada', NULL);
  PERFORM pg_temp.chk('inactivo: liberar no toca la parte inactiva',
    (SELECT asignado_a FROM traslados_items WHERE despacho_id = pj) = 'ui');

  -- grupo NULL: las cinco funciones lo rechazan (con el lock como primera sentencia).
  FOREACH f IN ARRAY ARRAY['reclamar', 'liberar', 'terminar', 'publicar_parcial', 'mover_a_continuacion']
  LOOP
    msg := NULL;
    BEGIN
      IF f = 'reclamar' THEN PERFORM traslados_reclamar(NULL, 'x', 1, 1, false);
      ELSIF f = 'liberar' THEN PERFORM traslados_liberar(NULL, 'x', NULL, NULL);
      ELSIF f = 'terminar' THEN PERFORM traslados_terminar(NULL, 'x');
      ELSIF f = 'publicar_parcial' THEN PERFORM traslados_publicar_parcial(gen_random_uuid(), ARRAY[gen_random_uuid()], NULL);
      ELSE PERFORM traslados_mover_a_continuacion(NULL, gen_random_uuid());
      END IF;
    EXCEPTION WHEN OTHERS THEN msg := SQLERRM;
    END;
    PERFORM pg_temp.chk('grupo NULL: ' || f || ' → TRASLADOS_GRUPO_REQUERIDO', msg = 'TRASLADOS_GRUPO_REQUERIDO');
  END LOOP;

  -- mover: una parte donde nadie atendió nada no se vacía hacia otra parte.
  g := pg_temp.mk_grupo('MV0'); p := pg_temp.mk_parte('p_mv0', g);
  PERFORM pg_temp.mk_item(p, 'V1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'V2', 2, 10);
  r := traslados_mover_a_continuacion(g, p);
  PERFORM pg_temp.chk('continuación: parte sin nada atendido → origen_sin_atender, no mueve',
    (r->>'movidos')::int = 0 AND (r->'despacho') = 'null'::jsonb AND (r->>'origen_sin_atender')::boolean
    AND (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p) = 2
    AND (SELECT COUNT(*) FROM traslados_despachos WHERE grupo_id = g) = 1);

  -- mover: un producto con una presentación asignada no se parte hacia la continuación.
  g := pg_temp.mk_grupo('MV1'); p := pg_temp.mk_parte('p_mv1', g);
  PERFORM pg_temp.mk_item(p, 'Y1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'Y1', 1, 10, 'KL');
  PERFORM pg_temp.mk_item(p, 'Y2', 2, 10);
  PERFORM traslados_reclamar(g, 'uy', 1, 40, false);          -- Y1 entero
  UPDATE traslados_items SET asignado_a = NULL WHERE despacho_id = p AND codigo_item = 'Y1' AND unidad_medida = 'KL';
  r := traslados_mover_a_continuacion(g, p);
  PERFORM pg_temp.chk('continuación: no parte una unidad (Y1 KL libre se queda con su hermano asignado)',
    (r->>'movidos')::int = 1
    AND (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND codigo_item = 'Y1') = 2);

  -- Helper puro y RLS.
  PERFORM pg_temp.chk('helper: motivo vacío cuenta como sin motivo; solo espacios, no',
    traslados_item_sin_tocar(NULL, '', false) AND NOT traslados_item_sin_tocar(NULL, '  ', false)
    AND NOT traslados_item_sin_tocar(NULL, 'sin_stock', false) AND NOT traslados_item_sin_tocar(NULL, NULL, true)
    AND traslados_item_sin_tocar(0, NULL, NULL) AND NOT traslados_item_sin_tocar(2, NULL, false));
  PERFORM pg_temp.chk('helper: IMMUTABLE y sin search_path fijo (inlinable)',
    (SELECT p2.provolatile = 'i' AND p2.proconfig IS NULL FROM pg_proc p2 WHERE p2.oid = 'traslados_item_sin_tocar(numeric,text,boolean)'::regprocedure));
  PERFORM pg_temp.chk('RLS habilitado en traslados_grupo_sesiones (sin políticas)',
    (SELECT relrowsecurity FROM pg_class WHERE oid = 'traslados_grupo_sesiones'::regclass)
    AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'traslados_grupo_sesiones'));
END $$;

-- ─── 5f. Regla de unidad unificada y grupo cerrado ──────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; msg text;
BEGIN
  -- reclamar: UND tocado y SIN dueño + KL sin tocar → el KL no se reclama (la unidad ya tiene trabajo).
  g := pg_temp.mk_grupo('WT'); p := pg_temp.mk_parte('p_wt', g);
  PERFORM pg_temp.mk_item(p, 'T1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'T1', 1, 10, 'KL');
  PERFORM pg_temp.mk_item(p, 'T2', 2, 10);
  UPDATE traslados_items SET cantidad_despachador = 3 WHERE despacho_id = p AND codigo_item = 'T1' AND unidad_medida = 'UND';
  r := traslados_reclamar(g, 'wt', 5, 40, false);
  PERFORM pg_temp.chk('reclamar: unidad con un hermano TOCADO (sin dueño) no se reclama; solo T2',
    (r->>'nuevas_unidades')::int = 1 AND pg_temp.de(g, 'wt') = 'T2'
    AND (SELECT asignado_a IS NULL FROM traslados_items WHERE despacho_id = p AND codigo_item = 'T1' AND unidad_medida = 'KL'));
  PERFORM pg_temp.chk('reclamar: cola_restante tampoco cuenta esa unidad', (r->>'cola_restante')::int = 0);

  -- mover: grupo cerrado → GRUPO_NO_ABIERTO (igual que publicar).
  g := pg_temp.mk_grupo('MVC'); p := pg_temp.mk_parte('p_mvc', g);
  PERFORM pg_temp.mk_item(p, 'G1', 1, 10);
  PERFORM pg_temp.mk_item(p, 'G2', 2, 10);
  PERFORM traslados_reclamar(g, 'ug', 1, 40, false);
  UPDATE traslados_grupos SET estado = 'cerrado', cerrado_at = now() WHERE id = g;
  BEGIN
    PERFORM traslados_mover_a_continuacion(g, p);
  EXCEPTION WHEN OTHERS THEN msg := SQLERRM;
  END;
  PERFORM pg_temp.chk('continuación: grupo cerrado → GRUPO_NO_ABIERTO', msg = 'TRASLADOS_GRUPO_NO_ABIERTO');
  PERFORM pg_temp.chk('continuación: grupo cerrado no mueve nada',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p) = 2);
END $$;

-- ─── 10. Permisos ───────────────────────────────────────────────────────────

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'traslados_item_sin_tocar(numeric,text,boolean)',
    'traslados_reclamar(uuid,text,integer,integer,boolean)',
    'traslados_liberar(uuid,text,text,text)',
    'traslados_terminar(uuid,text)',
    'traslados_publicar_parcial(uuid,uuid[],uuid)',
    'traslados_mover_a_continuacion(uuid,uuid)']
  LOOP
    PERFORM pg_temp.chk('permisos: anon NO ejecuta ' || f, NOT has_function_privilege('anon', f, 'EXECUTE'));
    PERFORM pg_temp.chk('permisos: authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f, 'EXECUTE'));
    PERFORM pg_temp.chk('permisos: PUBLIC NO ejecuta ' || f,
      (SELECT p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)
         FROM pg_proc p WHERE p.oid = f::regprocedure));
    PERFORM pg_temp.chk('permisos: service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f, 'EXECUTE'));
  END LOOP;
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '047_cola_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'047_cola_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
