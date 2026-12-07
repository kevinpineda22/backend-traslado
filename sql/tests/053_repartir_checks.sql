-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/053_priorizacion_repartir.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047, la 049 y la 053.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios ficticios) dentro de una transacción y
-- compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último bloque lanza
-- SIEMPRE un error controlado "053_repartir_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   1. R1: con cola libre se comporta como la 047 (asigna de la cola, robados 0, nadie pierde nada).
--   2. R2: cola vacía -> toma la MITAD de lo sin tocar del compañero, los de PEOR prioridad; el
--      donante se queda con los mejores; el cupo de quien recibe cubre lo que tiene.
--   3. R3: donante por debajo del mínimo -> no se reparte (robados 0).
--   4. R4: lo tocado y la unidad parcialmente tocada no se mueven; la multi-presentación va ENTERA.
--   5. R5: quien pide con pendientes propios -> TRASLADOS_CUPO_DISPONIBLE, nada se mueve.
--   6. R6: sesiones terminadas o liberadas no donan; elige al MÁS cargado de los activos.
--   7. R7: el tope de la tanda manda sobre la mitad.
--   8. R8: SESION_TERMINADA y GRUPO_CERRADO siguen valiendo (vienen de la 047).
--   9. Permisos y definición.
--
-- LÍMITE: una sola sesión no prueba la concurrencia real (los locks de transacción son
-- re-entrantes).
--
-- SEGURIDAD PARA PRODUCCIÓN: este archivo NO ejecuta DDL ni locks sobre tablas existentes: solo
-- crea objetos temporales (pg_temp) e inserta/actualiza filas de prueba dentro de la transacción,
-- que termina en ROLLBACK.
-- ---------------------------------------------------------------------------

BEGIN;

CREATE TEMP TABLE _res (n serial PRIMARY KEY, nombre text NOT NULL, ok boolean NOT NULL);

CREATE FUNCTION pg_temp.chk(p_nombre text, p_cond boolean) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO _res (nombre, ok) VALUES (p_nombre, COALESCE(p_cond, false));
$$;

CREATE FUNCTION pg_temp.mk_grupo(p_k text, p_estado text DEFAULT 'abierto') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', 'TST-' || p_k, p_estado) RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_parte(p_grupo uuid) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, admin_id)
  VALUES ('llano', 'TST-O', (SELECT destino FROM traslados_grupos WHERE id = p_grupo), 'En_recoleccion',
          p_grupo, now() - interval '1 day', 'admin-prueba-053')
  RETURNING id INTO v;
  RETURN v;
END $$;

/** Renglón con prioridad explícita: bucket bajo (1..9, CHECK de la tabla) y consumo alto = más urgente. */
CREATE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_bucket int, p_asignado text DEFAULT NULL,
                                p_cantidad numeric DEFAULT NULL, p_um text DEFAULT 'UND',
                                p_consumo numeric DEFAULT 1) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino,
                               cantidad_admin, asignado_a, cantidad_despachador)
  VALUES (p_desp, p_codigo, p_um, p_bucket, p_consumo, 1, p_asignado, p_cantidad) RETURNING id INTO v;
  RETURN v;
END $$;

/** n renglones 'P001'..'Pnnn' de un dueño, bucket 5 y consumo decreciente (P001 el más urgente). */
CREATE FUNCTION pg_temp.mk_lote(p_desp uuid, p_n int, p_asignado text, p_prefijo text DEFAULT 'P') RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  FOR k IN 1..p_n LOOP
    PERFORM pg_temp.mk_item(p_desp, p_prefijo || lpad(k::text, 3, '0'), 5, p_asignado, NULL, 'UND', 1000 - k);
  END LOOP;
END $$;

CREATE FUNCTION pg_temp.mk_ses(p_grupo uuid, p_usuario text, p_estado text DEFAULT 'activa',
                               p_cupo int DEFAULT 40, p_abierta timestamptz DEFAULT now() - interval '1 hour')
RETURNS void LANGUAGE sql AS $$
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo, abierta_at, cerrada_at)
  VALUES (p_grupo, p_usuario, p_estado, p_cupo, p_abierta,
          CASE WHEN p_estado = 'activa' THEN NULL ELSE now() END);
$$;

/** Unidades (despacho, código) asignadas a un usuario en el grupo. */
CREATE FUNCTION pg_temp.n_de(p_grupo uuid, p_usuario text) RETURNS integer
LANGUAGE sql AS $$
  SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item)::integer
    FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo AND lower(i.asignado_a) = lower(p_usuario)
$$;

CREATE FUNCTION pg_temp.err(p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN 'sin error';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLERRM;
END $$;

-- ─── 1. R1: con cola libre manda la cola ────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('R1'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana'); PERFORM pg_temp.mk_lote(p, 30, 'ana');
  PERFORM pg_temp.mk_lote(p, 5, NULL, 'L');                                   -- 5 libres en la cola

  r := traslados_repartir(g, 'beto', 40, 40, 10);
  PERFORM pg_temp.chk('R1 con cola libre asigna de la cola (5) y no roba',
    (r->>'nuevas_unidades')::int = 5 AND (r->>'robados')::int = 0 AND r->>'donante' IS NULL);
  PERFORM pg_temp.chk('R1 el compañero no pierde nada', pg_temp.n_de(g, 'ana') = 30);
END $$;

-- ─── 2. R2: la mitad, los de peor prioridad ─────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('R2'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana', 'activa', 40); PERFORM pg_temp.mk_lote(p, 20, 'ana');

  r := traslados_repartir(g, 'beto', 40, 40, 10);
  PERFORM pg_temp.chk('R2 cola vacia: toma la mitad (10 de 20) de ana',
    (r->>'robados')::int = 10 AND (r->>'nuevas_unidades')::int = 10 AND r->>'donante' = 'ana'
    AND pg_temp.n_de(g, 'beto') = 10 AND pg_temp.n_de(g, 'ana') = 10);
  PERFORM pg_temp.chk('R2 se lleva los de PEOR prioridad (P011..P020); ana conserva P001..P010',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = p AND asignado_a = 'beto' AND codigo_item <= 'P010')
    AND NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = p AND asignado_a = 'ana' AND codigo_item > 'P010'));
  PERFORM pg_temp.chk('R2 devuelve partes_tocadas y la sesion de beto con cupo >= lo que tiene',
    r->'partes_tocadas' = to_jsonb(ARRAY[p]) AND (r->>'cupo')::int >= 10
    AND (SELECT cupo FROM traslados_grupo_sesiones WHERE grupo_id = g AND usuario = 'beto' AND estado = 'activa') >= 10);
  PERFORM pg_temp.chk('R2 asignado_at queda puesto en lo movido',
    NOT EXISTS (SELECT 1 FROM traslados_items WHERE despacho_id = p AND asignado_a = 'beto' AND asignado_at IS NULL));

  -- Ana todavía tiene 10 sin tocar y beto tiene pendientes: beto no puede volver a pedir.
  PERFORM pg_temp.chk('R2 beto con pendientes propios -> CUPO_DISPONIBLE',
    pg_temp.err(format('SELECT traslados_repartir(%L, ''beto'', 40, 40, 10)', g)) = 'TRASLADOS_CUPO_DISPONIBLE');
END $$;

-- ─── 3. R3: por debajo del mínimo no se reparte ─────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('R3'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana'); PERFORM pg_temp.mk_lote(p, 9, 'ana');

  r := traslados_repartir(g, 'beto', 40, 40, 10);
  PERFORM pg_temp.chk('R3 donante con 9 (< minimo 10): robados 0 y ana conserva los 9',
    (r->>'robados')::int = 0 AND r->>'donante' IS NULL AND pg_temp.n_de(g, 'ana') = 9 AND pg_temp.n_de(g, 'beto') = 0);
  PERFORM pg_temp.chk('R3 igual abre la sesion de beto (como la 047)',
    EXISTS (SELECT 1 FROM traslados_grupo_sesiones WHERE grupo_id = g AND usuario = 'beto' AND estado = 'activa'));
END $$;

-- ─── 4. R4: lo tocado no se mueve; la unidad va entera ──────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('R4'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana');
  PERFORM pg_temp.mk_lote(p, 10, 'ana');                                      -- P001..P010 sin tocar
  PERFORM pg_temp.mk_item(p, 'T1', 9, 'ana', 3);                              -- tocado, peor prioridad
  PERFORM pg_temp.mk_item(p, 'MX', 9, 'ana'); PERFORM pg_temp.mk_item(p, 'MX', 9, 'ana', 2, 'KL');   -- parcialmente tocada
  PERFORM pg_temp.mk_item(p, 'MP', 9, 'ana'); PERFORM pg_temp.mk_item(p, 'MP', 9, 'ana', NULL, 'KL'); -- multi, sin tocar

  r := traslados_repartir(g, 'beto', 40, 40, 10);
  -- 11 unidades sin tocar enteras (P001..P010 + MP) -> la mitad = 5.
  PERFORM pg_temp.chk('R4 cuenta solo unidades sin tocar enteras (11) y pasa 5',
    (r->>'robados')::int = 5 AND (r->>'nuevos_renglones')::int = 6);
  PERFORM pg_temp.chk('R4 lo tocado (T1) y la unidad parcialmente tocada (MX) se quedan con ana',
    (SELECT bool_and(asignado_a = 'ana') FROM traslados_items WHERE despacho_id = p AND codigo_item IN ('T1', 'MX')));
  PERFORM pg_temp.chk('R4 la multi-presentacion MP (peor prioridad sin tocar) pasa ENTERA',
    (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND codigo_item = 'MP' AND asignado_a = 'beto') = 2);
END $$;

-- ─── 5. R5: pendientes propios ──────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('R5'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana'); PERFORM pg_temp.mk_lote(p, 30, 'ana');
  PERFORM pg_temp.mk_ses(g, 'beto'); PERFORM pg_temp.mk_item(p, 'B1', 1, 'beto');

  PERFORM pg_temp.chk('R5 quien tiene pendientes recibe CUPO_DISPONIBLE y no se mueve nada',
    pg_temp.err(format('SELECT traslados_repartir(%L, ''BETO'', 40, 40, 10)', g)) = 'TRASLADOS_CUPO_DISPONIBLE'
    AND pg_temp.n_de(g, 'ana') = 30 AND pg_temp.n_de(g, 'beto') = 1);
END $$;

-- ─── 6. R6: solo donan sesiones activas; el más cargado ─────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('R6'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'term', 'terminada');  PERFORM pg_temp.mk_lote(p, 50, 'term', 'T');
  PERFORM pg_temp.mk_ses(g, 'lib', 'liberada');    PERFORM pg_temp.mk_lote(p, 50, 'lib', 'L');
  PERFORM pg_temp.mk_ses(g, 'ana');                PERFORM pg_temp.mk_lote(p, 12, 'ana', 'A');
  PERFORM pg_temp.mk_ses(g, 'caro');               PERFORM pg_temp.mk_lote(p, 24, 'caro', 'C');

  r := traslados_repartir(g, 'beto', 40, 40, 10);
  PERFORM pg_temp.chk('R6 elige al activo mas cargado (caro, 24) y le toma 12',
    r->>'donante' = 'caro' AND (r->>'robados')::int = 12 AND pg_temp.n_de(g, 'caro') = 12);
  PERFORM pg_temp.chk('R6 terminada, liberada y ana no pierden nada',
    pg_temp.n_de(g, 'term') = 50 AND pg_temp.n_de(g, 'lib') = 50 AND pg_temp.n_de(g, 'ana') = 12);
END $$;

-- ─── 7. R7: el tope de la tanda ──────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('R7'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana', 'activa', 120); PERFORM pg_temp.mk_lote(p, 120, 'ana');

  r := traslados_repartir(g, 'beto', 40, 40, 10);
  PERFORM pg_temp.chk('R7 mitad = 60 pero la tanda topa en 40',
    (r->>'robados')::int = 40 AND pg_temp.n_de(g, 'beto') = 40 AND pg_temp.n_de(g, 'ana') = 80);
END $$;

-- ─── 8. R8: guardas que vienen de la 047 ────────────────────────────────────

DO $$
DECLARE g uuid; p uuid;
BEGIN
  g := pg_temp.mk_grupo('R8'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana'); PERFORM pg_temp.mk_lote(p, 30, 'ana');
  PERFORM pg_temp.mk_ses(g, 'beto', 'terminada');
  PERFORM pg_temp.chk('R8 quien termino su lista no reparte: SESION_TERMINADA',
    pg_temp.err(format('SELECT traslados_repartir(%L, ''beto'', 40, 40, 10)', g)) = 'TRASLADOS_SESION_TERMINADA'
    AND pg_temp.n_de(g, 'ana') = 30);

  g := pg_temp.mk_grupo('R8C', 'cerrado');
  PERFORM pg_temp.chk('R8 grupo cerrado: GRUPO_CERRADO',
    pg_temp.err(format('SELECT traslados_repartir(%L, ''beto'')', g)) = 'TRASLADOS_GRUPO_CERRADO');
  PERFORM pg_temp.chk('R8 grupo NULL: GRUPO_REQUERIDO',
    pg_temp.err('SELECT traslados_repartir(NULL, ''beto'')') = 'TRASLADOS_GRUPO_REQUERIDO');
  PERFORM pg_temp.chk('R8 usuario vacio: USUARIO_VACIO',
    pg_temp.err(format('SELECT traslados_repartir(%L, ''  '')', g)) = 'TRASLADOS_USUARIO_VACIO');
END $$;

-- ─── 9. Permisos y definición ───────────────────────────────────────────────

DO $$
DECLARE f text := 'traslados_repartir(uuid,text,integer,integer,integer)'; d text;
BEGIN
  PERFORM pg_temp.chk('permisos: anon NO ejecuta ' || f, NOT has_function_privilege('anon', f, 'EXECUTE'));
  PERFORM pg_temp.chk('permisos: authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f, 'EXECUTE'));
  PERFORM pg_temp.chk('permisos: PUBLIC NO ejecuta ' || f,
    (SELECT p2.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM aclexplode(p2.proacl) a WHERE a.grantee = 0)
       FROM pg_proc p2 WHERE p2.oid = f::regprocedure));
  PERFORM pg_temp.chk('permisos: service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f, 'EXECUTE'));

  d := pg_get_functiondef(f::regprocedure);
  PERFORM pg_temp.chk('definición: SECURITY DEFINER, search_path, lock_timeout, lock del grupo y FOR UPDATE OF i',
    d ~ 'SECURITY DEFINER' AND d ~ 'search_path' AND d ~ 'lock_timeout'
    AND d ~ 'pg_advisory_xact_lock' AND d ~ 'FOR UPDATE OF i');
  PERFORM pg_temp.chk('definición: sin sobrecargas (una sola firma)',
    (SELECT COUNT(*) FROM pg_proc p3 JOIN pg_namespace n ON n.oid = p3.pronamespace
      WHERE n.nspname = 'public' AND p3.proname = 'traslados_repartir') = 1);
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '053_repartir_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'053_repartir_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
