-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de sql/061_priorizacion_urgente_primero.sql
-- ---------------------------------------------------------------------------
--
-- NO se corre solo (ni en CI ni al desplegar). Se pega en el SQL Editor de Supabase, DESPUÉS de
-- aplicar la 047, la 049, la 053, la 054, la 055 y la 061.
--
-- Arma sus propios datos (ruta 'TST-O' -> 'TST-*', usuarios ficticios) dentro de una transacción y
-- compara. Nada se confirma: empieza con BEGIN, termina con ROLLBACK y el último bloque lanza
-- SIEMPRE un error controlado "061_urgente_primero_checks RESULTADO: ...".
--
-- QUÉ CUBRE
--   U1. Lo urgente libre se toma ANTES que lo no urgente de la propia categoría.
--   U2. Dentro de lo urgente se agrupa por categoría (la tanda toca las menos categorías posibles).
--   U3. Sin urgente libre, la 055 no cambia: se queda en sus categorías (aunque haya otra más urgente
--       no urgente); y una tanda mixta termina el urgente y completa con su categoría.
--   U4. Umbral: bucket 5 es urgente, 6 no; bucket NULL cuenta como no urgente.
--   U5. Repartir pasa primero las unidades urgentes del donante (aunque su categoría esté empezada).
--   U6. Cupo, +extra y guardas (grupo cerrado, terminada con pendientes, terminada sin pendientes).
--   U7. Liberar no cambia (intercambios 0) y lo urgente liberado lo toma el siguiente reclamar primero.
--   U8. Permisos y definición.
--   U9. Reclamar: unidad multi-presentación, grupo todo urgente, urgente menor al cupo.
--   U10. Repartir: bucket NULL, mínimo, mitad, tanda y orden por bucket dentro de lo urgente.
--
-- LÍMITE: una sola sesión no prueba la concurrencia real (los locks son re-entrantes).
-- GOTCHA: en una misma sentencia una subconsulta NO ve las escrituras de una función volátil
-- llamada en esa sentencia; por eso cada función se llama a una variable (r := ...) y las
-- consultas van en sentencias aparte.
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

CREATE FUNCTION pg_temp.mk_grupo(p_k text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', 'TST-' || p_k, 'abierto') RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_parte(p_grupo uuid) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, admin_id)
  VALUES ('llano', 'TST-O', (SELECT destino FROM traslados_grupos WHERE id = p_grupo), 'En_recoleccion',
          p_grupo, now() - interval '1 day', 'admin-prueba-061')
  RETURNING id INTO v;
  RETURN v;
END $$;

CREATE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_grupo text, p_bucket int DEFAULT 5,
                                p_consumo numeric DEFAULT 1, p_asignado text DEFAULT NULL,
                                p_cantidad numeric DEFAULT NULL, p_um text DEFAULT 'UND') RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, grupo, bucket, consumo_destino,
                               cantidad_admin, asignado_a, cantidad_despachador)
  VALUES (p_desp, p_codigo, p_um, p_grupo, p_bucket, p_consumo, 1, p_asignado, p_cantidad) RETURNING id INTO v;
  RETURN v;
END $$;

/** n productos de una categoría: códigos prefijo001.., mismo bucket y consumo. */
CREATE FUNCTION pg_temp.mk_cat(p_desp uuid, p_grupo text, p_n int, p_prefijo text, p_bucket int,
                               p_consumo numeric DEFAULT 1, p_asignado text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  FOR k IN 1..p_n LOOP
    PERFORM pg_temp.mk_item(p_desp, p_prefijo || lpad(k::text, 3, '0'), p_grupo, p_bucket, p_consumo, p_asignado);
  END LOOP;
END $$;

CREATE FUNCTION pg_temp.mk_ses(p_grupo uuid, p_usuario text, p_cupo int DEFAULT 60) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo, abierta_at)
  VALUES (p_grupo, p_usuario, 'activa', p_cupo, now() - interval '1 hour');
$$;

/** Productos (unidades) de una categoría asignados a un usuario. */
CREATE FUNCTION pg_temp.n_cat(p_grupo uuid, p_usuario text, p_cat text) RETURNS integer
LANGUAGE sql AS $$
  SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item)::integer
    FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo AND lower(i.asignado_a) IS NOT DISTINCT FROM lower(p_usuario)
     AND COALESCE(i.grupo, '') = p_cat
$$;

/** Cuántas categorías distintas tiene asignadas un usuario. */
CREATE FUNCTION pg_temp.n_cats_de(p_grupo uuid, p_usuario text) RETURNS integer
LANGUAGE sql AS $$
  SELECT COUNT(DISTINCT COALESCE(i.grupo, ''))::integer
    FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.grupo_id = p_grupo AND lower(i.asignado_a) = lower(p_usuario)
$$;

/** Sesión con estado y fechas explícitos (para "terminada"). */
CREATE FUNCTION pg_temp.mk_ses_est(p_grupo uuid, p_usuario text, p_estado text) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo, abierta_at, cerrada_at)
  VALUES (p_grupo, p_usuario, p_estado, 60, now() - interval '2 hours', now() - interval '1 hour');
$$;

-- ─── U1: urgente libre antes que lo no urgente de la propia categoría ───────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('U1'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 5, 'PA', 6, 1, 'ana');   -- ya es de ana
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 20, 'PB', 6);            -- libre, no urgente, SU categoría
  PERFORM pg_temp.mk_cat(p, 'ASEO', 10, 'A', 1);              -- libre, urgente, otra categoría

  r := traslados_reclamar(g, 'ana', 15, 40, false);
  PERFORM pg_temp.chk('U1 faltan 10: todas urgentes (ASEO) y ninguna de PAPEL libre',
    (r->>'nuevas_unidades')::int = 10 AND pg_temp.n_cat(g, 'ana', 'ASEO') = 10
    AND pg_temp.n_cat(g, 'ana', 'PAPEL') = 5);
END $$;

-- ─── U2: dentro de lo urgente, por categoría ────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('U2'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 30, 'A', 1);
  PERFORM pg_temp.mk_cat(p, 'GRANOS', 45, 'G', 2);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 20, 'P', 4);
  PERFORM pg_temp.mk_cat(p, 'LICOR', 50, 'L', 7);             -- no urgente

  r := traslados_reclamar(g, 'ana', 40, 40, false);
  PERFORM pg_temp.chk('U2 cupo 40 = ASEO entera (30) + 10 de GRANOS: solo 2 categorias, nada no urgente',
    (r->>'nuevas_unidades')::int = 40 AND pg_temp.n_cat(g, 'ana', 'ASEO') = 30
    AND pg_temp.n_cat(g, 'ana', 'GRANOS') = 10 AND pg_temp.n_cats_de(g, 'ana') = 2);

  -- Categorias con urgente y no urgente mezclados: se lleva solo lo urgente de cada una.
  g := pg_temp.mk_grupo('U2b'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 5, 'A', 1);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 5, 'AN', 7);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 5, 'P', 2);
  r := traslados_reclamar(g, 'beto', 10, 40, false);
  PERFORM pg_temp.chk('U2 cupo 10 = los 5 urgentes de ASEO + los 5 de PAPEL, sin los no urgentes de ASEO',
    (r->>'nuevas_unidades')::int = 10 AND pg_temp.n_cat(g, 'beto', 'ASEO') = 5
    AND pg_temp.n_cat(g, 'beto', 'PAPEL') = 5
    AND (SELECT COUNT(*) FROM traslados_items WHERE despacho_id = p AND bucket = 7 AND asignado_a IS NOT NULL) = 0);
END $$;

-- ─── U3: sin urgente libre, la 055 no cambia ────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('U3'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 3, 'PA', 8, 1, 'ana');   -- de ana
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 10, 'PB', 8);            -- libre, la suya, poco urgente
  PERFORM pg_temp.mk_cat(p, 'GRANOS', 10, 'G', 6);            -- libre, mas urgente pero no urgente

  r := traslados_reclamar(g, 'ana', 13, 40, false);
  PERFORM pg_temp.chk('U3 sin urgente libre se queda en PAPEL (055) aunque GRANOS tenga bucket menor',
    (r->>'nuevas_unidades')::int = 10 AND pg_temp.n_cat(g, 'ana', 'PAPEL') = 13
    AND pg_temp.n_cat(g, 'ana', 'GRANOS') = 0);

  -- Tanda mixta: termina lo urgente y completa con su categoria.
  g := pg_temp.mk_grupo('U3b'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 2, 'PA', 8, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'ASEO', 4, 'A', 1);               -- urgente libre
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 10, 'PB', 8);
  PERFORM pg_temp.mk_cat(p, 'GRANOS', 10, 'G', 6);
  r := traslados_reclamar(g, 'ana', 12, 40, false);
  PERFORM pg_temp.chk('U3 mixta: 4 urgentes de ASEO y se completa con 6 de su PAPEL, nada de GRANOS',
    (r->>'nuevas_unidades')::int = 10 AND pg_temp.n_cat(g, 'ana', 'ASEO') = 4
    AND pg_temp.n_cat(g, 'ana', 'PAPEL') = 8 AND pg_temp.n_cat(g, 'ana', 'GRANOS') = 0);
END $$;

-- ─── U4: umbral y bucket NULL ───────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('U4'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'OWN', 1, 'O0', 7, 1, 'ana');    -- de ana
  PERFORM pg_temp.mk_item(p, 'ON1', 'OWN', NULL); PERFORM pg_temp.mk_item(p, 'ON2', 'OWN', NULL);
  PERFORM pg_temp.mk_item(p, 'ON3', 'OWN', NULL);             -- libres sin bucket, SU categoria
  PERFORM pg_temp.mk_cat(p, 'CINCO', 3, 'C5', 5);             -- bucket 5: urgente

  r := traslados_reclamar(g, 'ana', 4, 40, false);
  PERFORM pg_temp.chk('U4 bucket 5 es urgente y gana a lo suyo sin bucket (NULL = no urgente)',
    (r->>'nuevas_unidades')::int = 3 AND pg_temp.n_cat(g, 'ana', 'CINCO') = 3
    AND pg_temp.n_cat(g, 'ana', 'OWN') = 1);

  g := pg_temp.mk_grupo('U4b'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'OWN', 1, 'O0', 7, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'OWN', 3, 'O1', 6);               -- bucket 6: NO urgente, su categoria
  PERFORM pg_temp.mk_cat(p, 'OTRA', 3, 'X', 6);               -- bucket 6, otra categoria
  r := traslados_reclamar(g, 'ana', 4, 40, false);
  PERFORM pg_temp.chk('U4 bucket 6 no es urgente: manda la categoria propia (055)',
    (r->>'nuevas_unidades')::int = 3 AND pg_temp.n_cat(g, 'ana', 'OWN') = 4
    AND pg_temp.n_cat(g, 'ana', 'OTRA') = 0);
END $$;

-- ─── U5: repartir pasa primero lo urgente del donante ───────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('U5'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana', 60);
  PERFORM pg_temp.mk_cat(p, 'GRANOS', 10, 'G', 6, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 10, 'P', 9, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'ASEO', 6, 'A', 2, 1, 'ana');

  r := traslados_repartir(g, 'beto', 60, 60, 10);
  -- 26 sin tocar -> la mitad = 13: ASEO urgente (6) y luego 7 de la menos urgente (PAPEL).
  PERFORM pg_temp.chk('U5 pasa 13: las 6 urgentes de ASEO primero y 7 de PAPEL; nada de GRANOS',
    (r->>'robados')::int = 13 AND pg_temp.n_cat(g, 'beto', 'ASEO') = 6
    AND pg_temp.n_cat(g, 'beto', 'PAPEL') = 7 AND pg_temp.n_cat(g, 'beto', 'GRANOS') = 0);

  g := pg_temp.mk_grupo('U5b'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana', 60);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 10, 'P', 9, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'ASEO', 4, 'A', 1, 1, 'ana');
  PERFORM pg_temp.mk_item(p, 'AT', 'ASEO', 1, 1, 'ana', 3);   -- ASEO ya empezada (item tocado)
  r := traslados_repartir(g, 'beto', 60, 60, 10);
  -- 14 sin tocar -> 7: las 4 urgentes de ASEO (aunque empezada) y 3 de PAPEL.
  PERFORM pg_temp.chk('U5 una categoria urgente empezada igual pasa primero (solo lo sin tocar)',
    (r->>'robados')::int = 7 AND pg_temp.n_cat(g, 'beto', 'ASEO') = 4
    AND pg_temp.n_cat(g, 'beto', 'PAPEL') = 3 AND pg_temp.n_cat(g, 'ana', 'ASEO') = 1);
END $$;

-- ─── U6: cupo, +extra y guardas ─────────────────────────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb; m text;
BEGIN
  g := pg_temp.mk_grupo('U6'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 20, 'A', 1);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 20, 'P', 8);

  r := traslados_reclamar(g, 'ana', 5, 3, false);
  PERFORM pg_temp.chk('U6 respeta el cupo: 5 unidades, en_uso 5',
    (r->>'nuevas_unidades')::int = 5 AND (r->>'en_uso')::int = 5 AND (r->>'cupo')::int = 5);
  r := traslados_reclamar(g, 'ana', 5, 3, false);
  PERFORM pg_temp.chk('U6 sin extra no entrega mas', (r->>'nuevas_unidades')::int = 0);
  r := traslados_reclamar(g, 'ana', 5, 3, true);
  PERFORM pg_temp.chk('U6 +extra suma 3 al cupo (8) y siguen siendo urgentes',
    (r->>'nuevas_unidades')::int = 3 AND (r->>'cupo')::int = 8 AND pg_temp.n_cat(g, 'ana', 'ASEO') = 8
    AND pg_temp.n_cat(g, 'ana', 'PAPEL') = 0);
  PERFORM pg_temp.chk('U6 cola_restante cuenta unidades libres (12 urgentes + 20 no urgentes)',
    (r->>'cola_restante')::int = 32);

  BEGIN
    PERFORM traslados_reclamar(NULL, 'ana', 5, 3, false);
    m := 'sin error';
  EXCEPTION WHEN OTHERS THEN m := SQLERRM; END;
  PERFORM pg_temp.chk('U6 guarda: grupo requerido', m LIKE '%TRASLADOS_GRUPO_REQUERIDO%');
  BEGIN
    PERFORM traslados_reclamar(g, '  ', 5, 3, false);
    m := 'sin error';
  EXCEPTION WHEN OTHERS THEN m := SQLERRM; END;
  PERFORM pg_temp.chk('U6 guarda: usuario vacio', m LIKE '%TRASLADOS_USUARIO_VACIO%');

  -- "Terminé mi lista" (055): con renglones sin tocar retenidos bloquea; sin ellos reabre.
  PERFORM pg_temp.mk_ses_est(g, 'beto', 'terminada');
  PERFORM pg_temp.mk_item(p, 'BT', 'ASEO', 1, 1, 'beto');     -- sin tocar, retenido por beto
  BEGIN
    PERFORM traslados_reclamar(g, 'beto', 5, 3, false);
    m := 'sin error';
  EXCEPTION WHEN OTHERS THEN m := SQLERRM; END;
  PERFORM pg_temp.chk('U6 guarda: terminada con pendientes sin tocar sigue bloqueada', m LIKE '%TRASLADOS_SESION_TERMINADA%');
  UPDATE traslados_items SET cantidad_despachador = 1 WHERE despacho_id = p AND codigo_item = 'BT';
  r := traslados_reclamar(g, 'beto', 5, 3, false);
  PERFORM pg_temp.chk('U6 terminada sin pendientes reabre (055) y toma urgente primero',
    (r->>'nuevas_unidades')::int = 4 AND r->'sesion'->>'estado' = 'activa');

  UPDATE traslados_grupos SET estado = 'cerrado' WHERE id = g;
  BEGIN
    PERFORM traslados_reclamar(g, 'ana', 5, 3, false);
    m := 'sin error';
  EXCEPTION WHEN OTHERS THEN m := SQLERRM; END;
  PERFORM pg_temp.chk('U6 guarda: grupo cerrado', m LIKE '%TRASLADOS_GRUPO_CERRADO%');
END $$;

-- ─── U7: liberar sin cambios; lo urgente liberado vuelve y se toma primero ──

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  g := pg_temp.mk_grupo('U7'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana'); PERFORM pg_temp.mk_ses(g, 'beto', 12);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 8, 'A', 1, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 8, 'P', 9, 1, 'beto');
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 8, 'PL', 9);              -- libre, categoria de beto

  r := traslados_liberar(g, 'ana', 'jornada', NULL);
  PERFORM pg_temp.chk('U7 liberar: intercambios 0, 8 a la cola y beto conserva lo suyo',
    (r->>'intercambios')::int = 0 AND (r->>'a_cola')::int = 8 AND pg_temp.n_cat(g, 'beto', 'PAPEL') = 8);

  r := traslados_reclamar(g, 'beto', 12, 40, false);
  PERFORM pg_temp.chk('U7 beto (cupo 12, 8 en uso) toma lo urgente liberado (4 de ASEO) antes que su PAPEL libre',
    (r->>'nuevas_unidades')::int = 4 AND pg_temp.n_cat(g, 'beto', 'ASEO') = 4
    AND pg_temp.n_cat(g, 'beto', 'PAPEL') = 8);
END $$;

-- ─── U9: reclamar, casos de borde del nivel urgente ─────────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  -- Unidad multi-presentación con buckets 3 y 8: su mínimo (3) la hace urgente.
  g := pg_temp.mk_grupo('U9a'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'OWN', 1, 'O0', 7, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'OWN', 1, 'O1', 6);                -- libre, no urgente, SU categoria
  PERFORM pg_temp.mk_item(p, 'M1', 'OTRA', 3); PERFORM pg_temp.mk_item(p, 'M1', 'OTRA', 8, 1, NULL, NULL, 'KL');
  r := traslados_reclamar(g, 'ana', 2, 40, false);
  PERFORM pg_temp.chk('U9 unidad multi-presentacion con buckets 3 y 8 es urgente: gana a lo no urgente propio',
    (r->>'nuevas_unidades')::int = 1 AND (r->>'nuevos_renglones')::int = 2
    AND pg_temp.n_cat(g, 'ana', 'OTRA') = 1 AND pg_temp.n_cat(g, 'ana', 'OWN') = 1);

  -- Grupo todo urgente: manda la categoria con lo mas urgente (bucket 1), entera, hasta el cupo.
  g := pg_temp.mk_grupo('U9b'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 3, 'A', 2);
  PERFORM pg_temp.mk_cat(p, 'GRANOS', 10, 'G', 1);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 5, 'P', 3);
  r := traslados_reclamar(g, 'ana', 5, 40, false);
  PERFORM pg_temp.chk('U9 grupo todo urgente: 5 de GRANOS (bucket 1), una sola categoria',
    (r->>'nuevas_unidades')::int = 5 AND pg_temp.n_cat(g, 'ana', 'GRANOS') = 5 AND pg_temp.n_cats_de(g, 'ana') = 1);

  -- Lo urgente no alcanza el cupo: el resto sale de lo no urgente con el orden de la 055.
  g := pg_temp.mk_grupo('U9c'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 3, 'A', 1);
  PERFORM pg_temp.mk_cat(p, 'GRANOS', 4, 'G', 7);
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 4, 'P', 6);
  r := traslados_reclamar(g, 'ana', 6, 40, false);
  PERFORM pg_temp.chk('U9 urgente (3 de ASEO) menor al cupo: completa con la categoria no urgente mas urgente (PAPEL 3)',
    (r->>'nuevas_unidades')::int = 6 AND pg_temp.n_cat(g, 'ana', 'ASEO') = 3
    AND pg_temp.n_cat(g, 'ana', 'PAPEL') = 3 AND pg_temp.n_cat(g, 'ana', 'GRANOS') = 0);
END $$;

-- ─── U10: repartir, orden y límites con el nivel urgente ────────────────────

DO $$
DECLARE g uuid; p uuid; r jsonb;
BEGIN
  -- Bucket NULL es no urgente: va despues de lo urgente y como lo menos urgente de lo demas.
  g := pg_temp.mk_grupo('U10a'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana', 60);
  PERFORM pg_temp.mk_cat(p, 'URG', 2, 'U', 5, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'S', 4, 'S', 6, 1, 'ana');
  FOR k IN 1..10 LOOP PERFORM pg_temp.mk_item(p, 'N' || lpad(k::text, 3, '0'), 'NUL', NULL, 1, 'ana'); END LOOP;
  r := traslados_repartir(g, 'beto', 60, 60, 10);
  -- 16 sin tocar -> 8: URG (2) y despues NUL (6), que es la menos urgente; S (bucket 6) se queda.
  PERFORM pg_temp.chk('U10 bucket NULL en repartir es no urgente: 2 urgentes + 6 de NUL, nada de S',
    (r->>'robados')::int = 8 AND pg_temp.n_cat(g, 'beto', 'URG') = 2
    AND pg_temp.n_cat(g, 'beto', 'NUL') = 6 AND pg_temp.n_cat(g, 'beto', 'S') = 0);

  -- Minimo: con 9 sin tocar y minimo 10 no se pasa nada.
  g := pg_temp.mk_grupo('U10b'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana', 60);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 9, 'A', 1, 1, 'ana');
  r := traslados_repartir(g, 'beto', 60, 60, 10);
  PERFORM pg_temp.chk('U10 minimo: 9 sin tocar (urgentes) < 10, no pasa nada',
    (r->>'robados')::int = 0 AND r->>'donante' IS NULL AND pg_temp.n_cat(g, 'ana', 'ASEO') = 9);

  -- Mitad: con 11 sin tocar pasan 5 (11/2), urgentes primero.
  g := pg_temp.mk_grupo('U10c'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana', 60);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 7, 'A', 1, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 4, 'P', 8, 1, 'ana');
  r := traslados_repartir(g, 'beto', 60, 60, 10);
  PERFORM pg_temp.chk('U10 mitad: 11 sin tocar -> pasan 5, todos urgentes (ASEO)',
    (r->>'robados')::int = 5 AND pg_temp.n_cat(g, 'beto', 'ASEO') = 5 AND pg_temp.n_cats_de(g, 'beto') = 1);

  -- Tanda: con 60 sin tocar y tanda 6 pasan 6 (la mitad serian 30), urgentes primero.
  g := pg_temp.mk_grupo('U10d'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana', 60);
  PERFORM pg_temp.mk_cat(p, 'ASEO', 30, 'A', 2, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'PAPEL', 30, 'P', 8, 1, 'ana');
  r := traslados_repartir(g, 'beto', 60, 6, 10);
  PERFORM pg_temp.chk('U10 tanda: tope de 6, todos urgentes (ASEO)',
    (r->>'robados')::int = 6 AND pg_temp.n_cat(g, 'beto', 'ASEO') = 6);

  -- Entre categorias urgentes el receptor recibe primero el bucket mas bajo (1 antes que 5),
  -- aunque el donante ya haya empezado esa categoria (solo se mueve lo sin tocar).
  g := pg_temp.mk_grupo('U10e'); p := pg_temp.mk_parte(g);
  PERFORM pg_temp.mk_ses(g, 'ana', 60);
  PERFORM pg_temp.mk_cat(p, 'CINCO', 6, 'C', 5, 1, 'ana');
  PERFORM pg_temp.mk_cat(p, 'UNO', 6, 'U', 1, 1, 'ana');
  PERFORM pg_temp.mk_item(p, 'UT', 'UNO', 1, 1, 'ana', 2);    -- UNO empezada
  PERFORM pg_temp.mk_cat(p, 'SEIS', 8, 'S', 6, 1, 'ana');
  r := traslados_repartir(g, 'beto', 60, 60, 10);
  -- 20 sin tocar -> 10: UNO (6, bucket 1) y 4 de CINCO (bucket 5); SEIS no urgente se queda.
  PERFORM pg_temp.chk('U10 el receptor recibe bucket 1 antes que bucket 5: UNO 6 + CINCO 4, nada de SEIS',
    (r->>'robados')::int = 10 AND pg_temp.n_cat(g, 'beto', 'UNO') = 6
    AND pg_temp.n_cat(g, 'beto', 'CINCO') = 4 AND pg_temp.n_cat(g, 'beto', 'SEIS') = 0);
END $$;

-- ─── U8: permisos y definición ──────────────────────────────────────────────

DO $$
DECLARE f text; d text;
BEGIN
  FOREACH f IN ARRAY ARRAY['traslados_reclamar(uuid,text,integer,integer,boolean)',
                           'traslados_liberar(uuid,text,text,text)',
                           'traslados_repartir(uuid,text,integer,integer,integer)'] LOOP
    PERFORM pg_temp.chk('U8 permisos: anon NO ejecuta ' || f, NOT has_function_privilege('anon', f, 'EXECUTE'));
    PERFORM pg_temp.chk('U8 permisos: authenticated NO ejecuta ' || f, NOT has_function_privilege('authenticated', f, 'EXECUTE'));
    PERFORM pg_temp.chk('U8 permisos: service_role SÍ ejecuta ' || f, has_function_privilege('service_role', f, 'EXECUTE'));
    d := pg_get_functiondef(f::regprocedure);
    PERFORM pg_temp.chk('U8 definición: SECURITY DEFINER, search_path, lock_timeout y lock del grupo en ' || f,
      d ~ 'SECURITY DEFINER' AND d ~ 'search_path' AND d ~ 'lock_timeout' AND d ~ 'pg_advisory_xact_lock');
  END LOOP;
  PERFORM pg_temp.chk('U8 definición: reclamar y repartir usan la constante v_bucket_urgente',
    pg_get_functiondef('traslados_reclamar(uuid,text,integer,integer,boolean)'::regprocedure) ~ 'v_bucket_urgente CONSTANT integer := 5'
    AND pg_get_functiondef('traslados_repartir(uuid,text,integer,integer,integer)'::regprocedure) ~ 'v_bucket_urgente CONSTANT integer := 5');
  PERFORM pg_temp.chk('U8 definición: liberar sigue sin intercambio',
    pg_get_functiondef('traslados_liberar(uuid,text,text,text)'::regprocedure) ~ 'intercambios'', 0');
  PERFORM pg_temp.chk('U8 definición: sin sobrecargas de las tres',
    (SELECT COUNT(*) FROM pg_proc p3 JOIN pg_namespace n ON n.oid = p3.pronamespace
      WHERE n.nspname = 'public'
        AND p3.proname IN ('traslados_reclamar', 'traslados_liberar', 'traslados_repartir')) = 3);
END $$;

-- ─── Resultado (siempre termina con un error controlado: nada se confirma) ──

DO $$
DECLARE total int; fallas text;
BEGIN
  SELECT COUNT(*), string_agg(nombre, E'\n  - ') FILTER (WHERE NOT ok) INTO total, fallas FROM _res;
  IF fallas IS NULL THEN
    RAISE EXCEPTION '061_urgente_primero_checks RESULTADO: TODOS OK (% checks). Este error es a proposito: aborta la transaccion y no se guarda nada.', total;
  ELSE
    RAISE EXCEPTION E'061_urgente_primero_checks RESULTADO: HAY FALLAS (% checks):\n  - %', total, fallas;
  END IF;
END $$;

ROLLBACK;
