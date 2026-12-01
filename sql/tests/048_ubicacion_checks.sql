-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/048_priorizacion_ubicacion.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase de
-- DESARROLLO, DESPUÉS de aplicar la 047 y la 048 (usa asignado_at y traslados_reclamar/liberar).
--
-- QUÉ HACE
-- Arma sus propios datos (ruta 'TST-O' → 'TST-D', usuarios ficticios) dentro de una
-- transacción, ejercita la tabla y compara. Nada se confirma:
--   · empieza con BEGIN y termina con ROLLBACK;
--   · el último bloque lanza SIEMPRE un error controlado "048_ubicacion_checks RESULTADO: ...".
--     Es a propósito: aborta la transacción, así que aunque el editor no llegue al ROLLBACK
--     no queda nada guardado, y el mensaje trae el resumen (TODOS OK o la lista de fallas).
--
-- QUÉ CUBRE
--   1. Valores válidos: 'bodega' y 'pv'; cualquier otro se rechaza (CHECK).
--   2. PK (item_id, usuario): un usuario no puede tener dos marcas del mismo renglón; dos
--      usuarios SÍ pueden marcar el mismo renglón de forma independiente (R6.1, R6.3).
--   3. El usuario va en minúsculas y sin espacios en los bordes (CHECK).
--   4. Upsert (ON CONFLICT) cambia la marca sin duplicar filas.
--   5. Marcar NO toca la fila del renglón (xmin igual: ni asignado_a ni asignado_at) (R6.3).
--   6. Swap REAL (traslados_liberar de la 047): la marca guarda el snapshot asignacion_at; tras el
--      swap el asignado_at del renglón cambió y YA NO es igual al snapshot (el backend la ignora:
--      una asignación nueva arranca en Bodega, S1); el nuevo dueño no hereda marcas.
--   7. ON DELETE CASCADE: borrar el renglón borra sus marcas.
--   8. FK: no se puede marcar un renglón que no existe.
--   9. RLS activado, sin políticas, y permisos: anon / authenticated / PUBLIC sin acceso;
--      service_role con acceso.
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

-- Grupo + parte + dos renglones asignados a 'ana' (suficiente para ejercitar la tabla).
DO $$
DECLARE g uuid; p uuid; i1 uuid; i2 uuid;
BEGIN
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', 'TST-UBI', 'abierto') RETURNING id INTO g;
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at)
  VALUES ('llano', 'TST-O', 'TST-UBI', 'En_recoleccion', g, now() - interval '1 day') RETURNING id INTO p;
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin,
                               asignado_a, asignado_at)
  VALUES (p, 'U01', 'UND', 1, 10, 1, 'ana', now()) RETURNING id INTO i1;
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin,
                               asignado_a, asignado_at)
  VALUES (p, 'U02', 'UND', 2, 5, 1, 'ana', now()) RETURNING id INTO i2;
  INSERT INTO _ids VALUES ('g', g), ('p', p), ('i1', i1), ('i2', i2);
END $$;

-- ─── 1. Valores válidos ─────────────────────────────────────────────────────

DO $$
DECLARE msg text;
BEGIN
  INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion) VALUES (pg_temp.id('i1'), 'ana', 'pv');
  PERFORM pg_temp.chk('valores: pv se acepta',
    (SELECT ubicacion FROM traslados_item_ubicacion WHERE item_id = pg_temp.id('i1') AND usuario = 'ana') = 'pv');

  INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion) VALUES (pg_temp.id('i2'), 'ana', 'bodega');
  PERFORM pg_temp.chk('valores: bodega se acepta',
    (SELECT ubicacion FROM traslados_item_ubicacion WHERE item_id = pg_temp.id('i2') AND usuario = 'ana') = 'bodega');

  BEGIN
    INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion) VALUES (pg_temp.id('i2'), 'luis', 'sotano');
  EXCEPTION WHEN check_violation THEN msg := 'check';
  END;
  PERFORM pg_temp.chk('valores: una ubicación fuera de (bodega, pv) se rechaza', msg = 'check');

  msg := NULL;
  BEGIN
    INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion) VALUES (pg_temp.id('i2'), 'luis', NULL);
  EXCEPTION WHEN not_null_violation THEN msg := 'nulo';
  END;
  PERFORM pg_temp.chk('valores: ubicación NULL se rechaza', msg = 'nulo');
END $$;

-- ─── 2. PK y marcas independientes por usuario ──────────────────────────────

DO $$
DECLARE msg text;
BEGIN
  INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion) VALUES (pg_temp.id('i1'), 'beto', 'bodega');
  PERFORM pg_temp.chk('independencia: dos usuarios marcan el mismo renglón sin pisarse',
    (SELECT ubicacion FROM traslados_item_ubicacion WHERE item_id = pg_temp.id('i1') AND usuario = 'ana') = 'pv'
    AND (SELECT ubicacion FROM traslados_item_ubicacion WHERE item_id = pg_temp.id('i1') AND usuario = 'beto') = 'bodega');

  BEGIN
    INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion) VALUES (pg_temp.id('i1'), 'ana', 'bodega');
  EXCEPTION WHEN unique_violation THEN msg := 'pk';
  END;
  PERFORM pg_temp.chk('pk: el mismo usuario no puede tener dos marcas del mismo renglón', msg = 'pk');
END $$;

-- ─── 3. Usuario normalizado ─────────────────────────────────────────────────

DO $$
DECLARE m1 text; m2 text; m3 text;
BEGIN
  BEGIN
    INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion) VALUES (pg_temp.id('i2'), 'Ana', 'pv');
  EXCEPTION WHEN check_violation THEN m1 := 'check';
  END;
  PERFORM pg_temp.chk('usuario: con mayúsculas se rechaza (se guarda en minúsculas)', m1 = 'check');

  BEGIN
    INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion) VALUES (pg_temp.id('i2'), ' zoe ', 'pv');
  EXCEPTION WHEN check_violation THEN m2 := 'check';
  END;
  PERFORM pg_temp.chk('usuario: con espacios en los bordes se rechaza', m2 = 'check');

  BEGIN
    INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion) VALUES (pg_temp.id('i2'), '', 'pv');
  EXCEPTION WHEN check_violation THEN m3 := 'check';
  END;
  PERFORM pg_temp.chk('usuario: vacío se rechaza', m3 = 'check');
END $$;

-- ─── 4. Upsert ──────────────────────────────────────────────────────────────

DO $$
BEGIN
  INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion)
  VALUES (pg_temp.id('i1'), 'ana', 'bodega')
  ON CONFLICT (item_id, usuario) DO UPDATE SET ubicacion = EXCLUDED.ubicacion, updated_at = now();
  PERFORM pg_temp.chk('upsert: cambia la marca de ana a bodega',
    (SELECT ubicacion FROM traslados_item_ubicacion WHERE item_id = pg_temp.id('i1') AND usuario = 'ana') = 'bodega');

  INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion)
  VALUES (pg_temp.id('i1'), 'ana', 'pv')
  ON CONFLICT (item_id, usuario) DO UPDATE SET ubicacion = EXCLUDED.ubicacion, updated_at = now();
  PERFORM pg_temp.chk('upsert: y de vuelta a pv, sin duplicar filas',
    (SELECT COUNT(*) FROM traslados_item_ubicacion WHERE item_id = pg_temp.id('i1') AND usuario = 'ana') = 1
    AND (SELECT ubicacion FROM traslados_item_ubicacion WHERE item_id = pg_temp.id('i1') AND usuario = 'ana') = 'pv');
  PERFORM pg_temp.chk('upsert: la marca de otro usuario sobre el mismo renglón no cambia',
    (SELECT ubicacion FROM traslados_item_ubicacion WHERE item_id = pg_temp.id('i1') AND usuario = 'beto') = 'bodega');
END $$;

-- ─── 5. Marcar no toca el renglón ───────────────────────────────────────────

DO $$
DECLARE antes_x text; antes_u timestamptz;
BEGIN
  -- xmin cambia con CUALQUIER UPDATE de la fila (asignado_a, asignado_at, un trigger...).
  SELECT xmin::text INTO antes_x FROM traslados_items WHERE id = pg_temp.id('i2');
  SELECT updated_at INTO antes_u FROM traslados_item_ubicacion WHERE item_id = pg_temp.id('i2') AND usuario = 'ana';
  INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion, updated_at)
  VALUES (pg_temp.id('i2'), 'ana', 'pv', now() + interval '1 second')
  ON CONFLICT (item_id, usuario) DO UPDATE SET ubicacion = EXCLUDED.ubicacion, updated_at = EXCLUDED.updated_at;
  PERFORM pg_temp.chk('asignación: marcar no modifica la fila del renglón (xmin igual)',
    (SELECT xmin::text FROM traslados_items WHERE id = pg_temp.id('i2')) = antes_x);
  PERFORM pg_temp.chk('upsert: la marca de ana sí se actualizó (updated_at avanzó)',
    (SELECT updated_at FROM traslados_item_ubicacion WHERE item_id = pg_temp.id('i2') AND usuario = 'ana')
      > COALESCE(antes_u, '-infinity'::timestamptz));
END $$;

-- ─── 6. Swap real: la marca vieja queda atrás de la asignación nueva ────────

DO $$
DECLARE g uuid; p uuid; s1 uuid; s2 uuid; r jsonb; t_antes timestamptz; t_despues timestamptz;
BEGIN
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', 'TST-UBS', 'abierto') RETURNING id INTO g;
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at)
  VALUES ('llano', 'TST-O', 'TST-UBS', 'En_recoleccion', g, now() - interval '1 day') RETURNING id INTO p;
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin)
  VALUES (p, 'W1', 'UND', 1, 100, 1) RETURNING id INTO s1;
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin)
  VALUES (p, 'W2', 'UND', 4, 10, 1) RETURNING id INTO s2;

  PERFORM traslados_reclamar(g, 'ana', 1, 40, false);     -- W1 (mejor)
  PERFORM traslados_reclamar(g, 'carla', 1, 40, false);   -- W2 (peor)
  PERFORM pg_temp.chk('swap: estado inicial ana=W1 / carla=W2',
    (SELECT asignado_a FROM traslados_items WHERE id = s1) = 'ana'
    AND (SELECT asignado_a FROM traslados_items WHERE id = s2) = 'carla');

  -- Dentro de una transacción now() es constante: se atrasa la asignación original para que el
  -- swap (que escribe now()) produzca un asignado_at DISTINTO del original.
  UPDATE traslados_items SET asignado_at = now() - interval '2 hours' WHERE id IN (s1, s2);
  SELECT asignado_at INTO t_antes FROM traslados_items WHERE id = s1;
  -- La marca de ana se escribe como lo hace el backend: copiando el asignado_at actual.
  INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion, asignacion_at) VALUES (s1, 'ana', 'pv', t_antes);
  PERFORM pg_temp.chk('swap: antes del swap el snapshot de la marca coincide con asignado_at (vigente)',
    (SELECT m.asignacion_at IS NOT DISTINCT FROM i.asignado_at
       FROM traslados_item_ubicacion m JOIN traslados_items i ON i.id = m.item_id
      WHERE m.item_id = s1 AND m.usuario = 'ana'));

  -- Swap real de la 047: al liberar, lo mejor de ana (W1) pasa a carla y lo peor de carla vuelve a la cola.
  r := traslados_liberar(g, 'ana', 'jornada', NULL);
  SELECT asignado_at INTO t_despues FROM traslados_items WHERE id = s1;
  PERFORM pg_temp.chk('swap: W1 pasó a carla (lo ejecutó traslados_liberar)',
    (r->>'intercambios')::int = 1 AND (SELECT asignado_a FROM traslados_items WHERE id = s1) = 'carla');
  PERFORM pg_temp.chk('swap: la marca vieja de ana sigue guardada (la 047 no la toca)',
    (SELECT ubicacion FROM traslados_item_ubicacion WHERE item_id = s1 AND usuario = 'ana') = 'pv');
  PERFORM pg_temp.chk('swap: el snapshot de ana YA NO coincide con el asignado_at nuevo (el backend la ignora: arranca en Bodega)',
    t_despues IS DISTINCT FROM t_antes
    AND (SELECT m.asignacion_at IS DISTINCT FROM i.asignado_at
           FROM traslados_item_ubicacion m JOIN traslados_items i ON i.id = m.item_id
          WHERE m.item_id = s1 AND m.usuario = 'ana'));
  PERFORM pg_temp.chk('swap: carla no hereda la marca (sin fila = bodega)',
    NOT EXISTS (SELECT 1 FROM traslados_item_ubicacion WHERE item_id = s1 AND usuario = 'carla'));
END $$;

-- ─── 7 y 8. Cascade y FK ────────────────────────────────────────────────────

DO $$
DECLARE msg text; i3 uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin)
  VALUES (pg_temp.id('p'), 'U03', 'UND', 3, 1, 1) RETURNING id INTO i3;
  INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion) VALUES (i3, 'ana', 'pv'), (i3, 'beto', 'pv');
  DELETE FROM traslados_items WHERE id = i3;
  PERFORM pg_temp.chk('cascade: borrar el renglón borra sus marcas',
    NOT EXISTS (SELECT 1 FROM traslados_item_ubicacion WHERE item_id = i3));

  BEGIN
    INSERT INTO traslados_item_ubicacion (item_id, usuario, ubicacion)
    VALUES ('00000000-0000-4000-8000-00000000dead', 'ana', 'pv');
  EXCEPTION WHEN foreign_key_violation THEN msg := 'fk';
  END;
  PERFORM pg_temp.chk('fk: no se puede marcar un renglón que no existe', msg = 'fk');
END $$;

-- ─── 9. RLS y permisos ──────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM pg_temp.chk('rls: activado en traslados_item_ubicacion',
    (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.traslados_item_ubicacion'::regclass));
  PERFORM pg_temp.chk('rls: sin políticas (solo service_role accede)',
    NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'traslados_item_ubicacion'));
  PERFORM pg_temp.chk('permisos: anon NO lee',
    NOT has_table_privilege('anon', 'public.traslados_item_ubicacion', 'SELECT'));
  PERFORM pg_temp.chk('permisos: anon NO escribe',
    NOT has_table_privilege('anon', 'public.traslados_item_ubicacion', 'INSERT')
    AND NOT has_table_privilege('anon', 'public.traslados_item_ubicacion', 'UPDATE')
    AND NOT has_table_privilege('anon', 'public.traslados_item_ubicacion', 'DELETE'));
  PERFORM pg_temp.chk('permisos: authenticated NO lee ni escribe',
    NOT has_table_privilege('authenticated', 'public.traslados_item_ubicacion', 'SELECT')
    AND NOT has_table_privilege('authenticated', 'public.traslados_item_ubicacion', 'INSERT'));
  PERFORM pg_temp.chk('permisos: PUBLIC sin acceso (la tabla no tiene ACL para PUBLIC)',
    NOT EXISTS (
      SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
       WHERE c.oid = 'public.traslados_item_ubicacion'::regclass AND a.grantee = 0));
  PERFORM pg_temp.chk('permisos: service_role SÍ lee y escribe',
    has_table_privilege('service_role', 'public.traslados_item_ubicacion', 'SELECT')
    AND has_table_privilege('service_role', 'public.traslados_item_ubicacion', 'INSERT')
    AND has_table_privilege('service_role', 'public.traslados_item_ubicacion', 'UPDATE')
    AND has_table_privilege('service_role', 'public.traslados_item_ubicacion', 'DELETE'));
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '048_ubicacion_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'048_ubicacion_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
