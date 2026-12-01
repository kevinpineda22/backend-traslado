-- ---------------------------------------------------------------------------
-- Pruebas MANUALES de CONCURRENCIA (dos pestañas) de las migraciones 049, 050 y 051
--   S1a-13  traslados_reclamar_extra       (+40 atómico)
--   S1b-12  traslados_registrar_fallo_cierre (FOR SHARE contra la compuerta)
--   S2-12   traslados_liberar vs traslados_cerrar_parte_resuelta (compuerta de cierre)
--   S3-9    traslados_devolver_a_borrador vs publicar el Borrador (finalizarBorrador)
-- ---------------------------------------------------------------------------
--
-- NO se corre solo. Se pega en el SQL Editor de Supabase, por bloques, en DOS pestañas del
-- navegador. Las pruebas de una sola sesión (sql/tests/049..051_*_checks.sql) no pueden probar
-- la concurrencia real (los locks de transacción son re-entrantes en la misma sesión); estas sí.
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  ESTO ES PRODUCCIÓN. Corré FUERA DE HORARIO y sigue las reglas de abajo.  ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ TOCA
--   · Solo filas con origen 'TST-O' y destino 'TST-D-…' (rutas que NO son bodegas reales).
--     Destinos usados: TST-D-S1A, TST-D-S1A2, TST-D-S1B, TST-D-S1B2, TST-D-S2, TST-D-S3A, TST-D-S3B.
--     Hay un destino por escenario porque el índice único idx_grupos_abierto_unico permite UN
--     grupo abierto por ruta y idx_despachos_borrador_unico UN Borrador por ruta (013): dos
--     escenarios en la misma ruta se estorbarían.
--   · Usuarios ficticios: 'tst-ana', 'tst-beto'. Admin ficticio: 'tst-admin'.
--   · Nada de DDL, nada de LOCK TABLE, nada de TRUNCATE/DROP. Solo INSERT/UPDATE/DELETE de
--     filas TST y objetos temporales (pg_temp) de tu propia sesión.
--   · NUNCA toca SIESA: este archivo es SQL puro; no llama al backend ni a ningún webhook. La
--     requisición SIESA la crea el backend al publicar, y acá la "publicación" (S3) es solo el
--     UPDATE de estado. En src/ no hay setInterval ni cron de SIESA (verificado con rg); lo que
--     no se puede verificar desde el repo es un scheduler EXTERNO (ver "Alertas" abajo).
--   · Locks: las funciones toman pg_advisory_xact_lock(hashtext('traslados_grupo:' || grupo)).
--     Los grupos TST tienen uuid propio, así que solo chocarían con un grupo real si hubiera una
--     colisión de hash de 32 bits (probabilidad despreciable). Cada pestaña fija
--     SET LOCAL lock_timeout = '30s' y statement_timeout = '90s', y las propias funciones traen
--     lock_timeout = '5s': nada puede colgarse más de unos segundos.
--
-- ¿SON INVISIBLES ESTOS DATOS EN LOS PANELES REALES? (revisado en src/models/Despacho.model.js)
--   · findAll / findAllWithResumen / findForAuditor filtran por sede con
--     `origen.eq.<sede> OR destino.eq.<sede>`, y la sede sale del correo de quien consulta:
--     para un usuario CON sede cargada, 'TST-O' / 'TST-D-…' no coinciden y NO ve nada.
--   · PERO un usuario SIN sede (admin que "ve todas") no recibe filtro: ve los despachos TST
--     (partes En_recoleccion/Creado) en el monitor mientras existan.
--   · findBorradores() ("listados en curso" del panel del admin) NO filtra por ruta ni sede:
--     un Borrador TST lo ve CUALQUIER admin. Por eso el SETUP de S3 (el único que crea
--     Borradores) está separado: corrélo justo antes de S3 y limpiá apenas termines.
--   · Alertas por correo: findEstancados exige disponible_at NOT NULL. Todos los despachos TST
--     se crean con disponible_at = NULL (no alertan). La única excepción es el Borrador que S3
--     "publica" (el UPDATE lo deja con disponible_at = now(), igual que finalizarBorrador); los
--     umbrales de alerta son en HORAS, así que alcanza con correr la LIMPIEZA al terminar S3.
--   Moraleja: hacelo fuera de horario, no dejes datos TST de un día para otro.
--
-- CÓMO FUNCIONA EL "DOS PESTAÑAS" ACÁ (leelo una vez)
--   El SQL Editor de Supabase no mantiene una transacción abierta entre dos clicks en "Run":
--   cada Run es una conexión/transacción propia. Por eso la pestaña A hace TODO en un solo Run:
--       BEGIN; <la operación>; SELECT pg_sleep(20); COMMIT; <resultado>
--   o sea RETIENE los locks 20 s (el "uncommitted" del plan) y confirma sola. Durante esos 20 s
--   corrés la pestaña B en la otra pestaña. Si necesitás más margen, cambiá el 20 de pg_sleep.
--   La pestaña B llama a la función con un envoltorio (pg_temp.llamar_esperando) que:
--     · mide cuánto esperó (espera_seg),
--     · cuenta cuántas veces la función venció su lock_timeout interno de 5 s (55P03 = lo que el
--       backend traduce a 503 COLA_OCUPADA) y la reintenta, así B sobrevive aunque A retenga más
--       de 5 s. Un reintento tras un 55P03 equivale a "B sigue esperando"; no cambia el resultado.
--   Cada B termina con una columna `veredicto`:
--       OK        = esperó el lock de A y dio el resultado esperado;
--       INVALIDO  = B no esperó (la corriste cuando A ya había terminado): repetí la prueba;
--       REVISAR   = esperó pero el resultado no es el esperado (error de verdad).
--   Si usás un cliente que SÍ mantiene la sesión (psql, DBeaver, TablePlus) podés hacerlo a mano:
--   en A corré hasta antes del pg_sleep, dejá la transacción abierta, corré B (esperará hasta 5 s
--   por intento), y recién entonces COMMIT en A. Ojo: si A tarda más de 5 s B verá 55P03.
--   Si tu editor serializa las dos pestañas (B no arranca hasta que A termina) verás INVALIDO:
--   usá una conexión directa (psql) para B.
--
-- ORDEN GENERAL
--   1. SETUP-1  (una pestaña, confirma)         → datos de S1a, S1a2, S1b, S1b2 y S2.
--   2. S1a-13, S1a-13b, S1b-12, S1b-12b, S2-12   → cada una: pestaña A, pestaña B (dentro de los
--      20 s), VERIFICACION. Para REPETIR una prueba: LIMPIEZA + SETUP-1 (≈ 2 s).
--   3. SETUP-S3 (justo antes de S3)               → crea los Borradores (visibles en el panel).
--   4. S3-9a, S3-9b                               → ídem.
--   5. LIMPIEZA                                    → borra TODO y prueba que no queda nada.
--   Tiempos: SETUP y LIMPIEZA ≈ 1-2 s; cada prueba ≈ 25-30 s (el hold de A es 20 s) + verificación.
--   NUNCA dejes una pestaña con una transacción abierta: si algo se corta, corré ROLLBACK;.
-- ---------------------------------------------------------------------------


-- ═══════════════════════════════════════════════════════════════════════════
-- 1. SETUP-1  (UNA pestaña · se confirma · S1a, S1a2, S1b, S1b2, S2)
-- ═══════════════════════════════════════════════════════════════════════════
-- Pegá desde BEGIN hasta el SELECT final. Se niega a correr si ya hay datos TST.
-- Datos creados (todo con origen TST-O):
--   TST-D-S1A   grupo + parte En_recoleccion con 200 renglones T001..T200. 'tst-ana' tiene sesión
--               activa (cupo 120) y 120 renglones asignados y TOCADOS (T001..T120); 80 libres.
--   TST-D-S1A2  grupo + parte con 8 renglones: 'tst-ana' (sesión activa, cupo 5) tiene C01..C05
--               tocados; C06..C08 libres (los va a reclamar 'tst-beto' en la pestaña A).
--   TST-D-S1B   grupo + parte En_recoleccion con 1 renglón (para FOR UPDATE / registrar fallo).
--   TST-D-S1B2  grupo + parte En_recoleccion SIN renglones (la compuerta la cierra: resuelta).
--   TST-D-S2    grupo + parte con U1, U2 asignados a 'tst-ana' sin tocar. Datos ARTIFICIALES a
--               propósito: 'tst-ana' tiene una sesión 'activa' vieja y una 'liberada' más nueva;
--               la compuerta mira la ÚLTIMA (liberada → no bloquea → "resuelta") pero
--               traslados_liberar busca la 'activa' y SÍ devuelve U1/U2 a la cola. Así, sin el
--               lock, la compuerta cerraría la parte con cola adentro; con el lock debe esperar.

BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION pg_temp.mk_grupo(p_destino text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', p_destino, 'abierto') RETURNING id INTO v;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.mk_parte(p_grupo uuid, p_destino text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  -- disponible_at queda NULL a propósito: findEstancados lo excluye (sin alertas por correo).
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, admin_id)
  VALUES ('llano', 'TST-O', p_destino, 'En_recoleccion', p_grupo, now() - interval '1 day', 'tst-admin')
  RETURNING id INTO v;
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION pg_temp.mk_item(p_desp uuid, p_codigo text, p_asignado text DEFAULT NULL,
                                           p_cantidad numeric DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino,
                               cantidad_admin, asignado_a, asignado_at, cantidad_despachador)
  VALUES (p_desp, p_codigo, 'UND', 5, 1, 1, p_asignado,
          CASE WHEN p_asignado IS NOT NULL THEN now() END, p_cantidad);
$$;

CREATE OR REPLACE FUNCTION pg_temp.mk_ses(p_grupo uuid, p_usuario text, p_estado text, p_cupo integer,
                                          p_abierta timestamptz, p_cerrada timestamptz DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO traslados_grupo_sesiones (grupo_id, usuario, estado, cupo, abierta_at, cerrada_at)
  VALUES (p_grupo, p_usuario, p_estado, p_cupo, p_abierta, p_cerrada);
$$;

DO $$
DECLARE g uuid; p uuid;
BEGIN
  -- Guarda de instalación: las migraciones 047, 049, 050 y 051 deben estar aplicadas.
  IF to_regprocedure('public.traslados_reclamar_extra(uuid, text, integer, integer)') IS NULL
     OR to_regprocedure('public.traslados_registrar_fallo_cierre(uuid, text, text)') IS NULL
     OR to_regprocedure('public.traslados_cerrar_parte_resuelta(uuid, uuid)') IS NULL
     OR to_regprocedure('public.traslados_devolver_a_borrador(uuid, uuid)') IS NULL THEN
    RAISE EXCEPTION 'Faltan funciones: se necesitan las migraciones 047, 049, 050 y 051 aplicadas';
  END IF;

  -- No pisa nada: si hay datos TST, primero la LIMPIEZA.
  IF EXISTS (SELECT 1 FROM traslados_despachos WHERE origen = 'TST-O' AND destino LIKE 'TST-D%')
     OR EXISTS (SELECT 1 FROM traslados_grupos WHERE origen = 'TST-O' AND destino LIKE 'TST-D%') THEN
    RAISE EXCEPTION 'Ya hay datos TST (origen TST-O / destino TST-D%%): corré primero la LIMPIEZA';
  END IF;

  -- S1a: ana con sesión activa (cupo 120), 120 tocados asignados a ella y 80 libres.
  g := pg_temp.mk_grupo('TST-D-S1A');
  p := pg_temp.mk_parte(g, 'TST-D-S1A');
  PERFORM pg_temp.mk_ses(g, 'tst-ana', 'activa', 120, now() - interval '1 hour');
  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino,
                               cantidad_admin, asignado_a, asignado_at, cantidad_despachador)
  SELECT p, 'T' || lpad(n::text, 3, '0'), 'UND', 5, 1000 - n, 1,
         CASE WHEN n <= 120 THEN 'tst-ana' END,
         CASE WHEN n <= 120 THEN now() END,
         CASE WHEN n <= 120 THEN 1 END
    FROM generate_series(1, 200) n;

  -- S1a2: ana (cupo 5) con 5 tocados; 3 libres que se llevará beto.
  g := pg_temp.mk_grupo('TST-D-S1A2');
  p := pg_temp.mk_parte(g, 'TST-D-S1A2');
  PERFORM pg_temp.mk_ses(g, 'tst-ana', 'activa', 5, now() - interval '1 hour');
  PERFORM pg_temp.mk_item(p, 'C01', 'tst-ana', 1);
  PERFORM pg_temp.mk_item(p, 'C02', 'tst-ana', 1);
  PERFORM pg_temp.mk_item(p, 'C03', 'tst-ana', 1);
  PERFORM pg_temp.mk_item(p, 'C04', 'tst-ana', 1);
  PERFORM pg_temp.mk_item(p, 'C05', 'tst-ana', 1);
  PERFORM pg_temp.mk_item(p, 'C06');
  PERFORM pg_temp.mk_item(p, 'C07');
  PERFORM pg_temp.mk_item(p, 'C08');

  -- S1b: parte con un renglón. S1b2: parte vacía (resuelta: la compuerta la cierra).
  g := pg_temp.mk_grupo('TST-D-S1B');
  p := pg_temp.mk_parte(g, 'TST-D-S1B');
  PERFORM pg_temp.mk_item(p, 'F01');
  g := pg_temp.mk_grupo('TST-D-S1B2');
  p := pg_temp.mk_parte(g, 'TST-D-S1B2');

  -- S2: U1 y U2 de ana sin tocar; sesión activa VIEJA + sesión liberada NUEVA (ver el encabezado).
  g := pg_temp.mk_grupo('TST-D-S2');
  p := pg_temp.mk_parte(g, 'TST-D-S2');
  PERFORM pg_temp.mk_item(p, 'U1', 'tst-ana');
  PERFORM pg_temp.mk_item(p, 'U2', 'tst-ana');
  PERFORM pg_temp.mk_ses(g, 'tst-ana', 'activa',   120, now() - interval '2 hours');
  PERFORM pg_temp.mk_ses(g, 'tst-ana', 'liberada', 120, now() - interval '1 hour', now() - interval '30 minutes');
END $$;

COMMIT;

-- Ids creados (solo informativo: las pruebas buscan todo por los valores fijos de arriba).
SELECT g.destino,
       g.id AS grupo_id,
       (SELECT d.id FROM traslados_despachos d WHERE d.grupo_id = g.id) AS parte_id,
       (SELECT COUNT(*) FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
         WHERE d.grupo_id = g.id) AS renglones,
       (SELECT COUNT(*) FROM traslados_grupo_sesiones s WHERE s.grupo_id = g.id) AS sesiones
  FROM traslados_grupos g
 WHERE g.origen = 'TST-O' AND g.destino LIKE 'TST-D%'
 ORDER BY g.destino;
-- Esperado (renglones/sesiones): S1A 200/1 · S1A2 8/1 · S1B 1/0 · S1B2 0/0 · S2 2/2.


-- ═══════════════════════════════════════════════════════════════════════════
-- 2. S1a-13 — "+40" simultáneo del mismo usuario (traslados_reclamar_extra)
-- ═══════════════════════════════════════════════════════════════════════════
-- Idea: ana tiene 120 asignados y TODOS tocados (pendientes = 0) y hay 80 libres. Un +40 válido
-- le suma 40 (cupo 160). Dos +40 simultáneos NO pueden dar +80: el segundo, que espera el lock
-- del grupo, al despertar ve que ya tiene 40 unidades sin tocar → TRASLADOS_CUPO_DISPONIBLE.
--
-- ORDEN:  (1) Run pestaña A  →  (2) en los siguientes ~10 s, Run pestaña B (queda esperando)
--         →  (3) A termina a los ~20 s y muestra su resultado; B termina enseguida con su veredicto
--         →  (4) Run VERIFICACION.
--
-- ESPERADO
--   A: nuevas_unidades = 40, cupo = 160, en_uso = 160, cola_restante = 40.
--   B: resultado ...TRASLADOS_CUPO_DISPONIBLE, espera_seg ≈ lo que le faltaba a A, veredicto OK.
--   VERIFICACION: asignadas_ana = 160 (NO 200), cupo_ana = 160 (NO 200), libres = 40 (NO 0).

-- ─── PESTAÑA A (S1a-13) ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';
CREATE TEMP TABLE IF NOT EXISTS _a_s1a (resultado text);
DELETE FROM _a_s1a;
INSERT INTO _a_s1a
SELECT traslados_reclamar_extra(
         (SELECT id FROM traslados_grupos WHERE origen = 'TST-O' AND destino = 'TST-D-S1A'),
         'tst-ana', 120, 40)::text;
SELECT pg_sleep(20);   -- A retiene el lock del grupo (transacción abierta) mientras corrés B
COMMIT;
SELECT resultado AS a_resultado_esperado_nuevas_unidades_40_cupo_160 FROM _a_s1a;

-- ─── PESTAÑA B (S1a-13) · correla ~5 s después de lanzar A ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';

CREATE OR REPLACE FUNCTION pg_temp.llamar_esperando(p_sql text, p_max integer DEFAULT 8)
RETURNS TABLE(resultado text, bloqueos integer, espera_seg numeric)
LANGUAGE plpgsql AS $$
DECLARE t0 timestamptz := clock_timestamp();
BEGIN
  bloqueos := 0;
  LOOP
    BEGIN
      EXECUTE p_sql INTO resultado;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN          -- 55P03: venció el lock_timeout interno de 5 s
        bloqueos := bloqueos + 1;
        IF bloqueos >= p_max THEN resultado := 'ABANDONADO tras ' || p_max || ' esperas de 5 s'; EXIT; END IF;
      WHEN OTHERS THEN
        resultado := 'ERROR ' || SQLSTATE || ': ' || SQLERRM; EXIT;
    END;
  END LOOP;
  espera_seg := round(extract(epoch FROM clock_timestamp() - t0)::numeric, 1);
  RETURN NEXT;
END $$;

CREATE TEMP TABLE IF NOT EXISTS _b_s1a (resultado text, bloqueos integer, espera_seg numeric);
DELETE FROM _b_s1a;
INSERT INTO _b_s1a
SELECT * FROM pg_temp.llamar_esperando(format(
  'SELECT traslados_reclamar_extra(%L::uuid, %L, 120, 40)::text',
  (SELECT id FROM traslados_grupos WHERE origen = 'TST-O' AND destino = 'TST-D-S1A'), 'tst-ana'));
COMMIT;
SELECT resultado, bloqueos AS esperas_de_5s_vencidas, espera_seg,
       CASE
         WHEN bloqueos = 0 AND espera_seg < 1 THEN 'INVALIDO: B no esperó (¿corrió después de A?). LIMPIEZA + SETUP-1 y repetí.'
         WHEN resultado LIKE '%TRASLADOS_CUPO_DISPONIBLE%' THEN 'OK: B esperó el lock de A y fue rechazado (no hubo segundo +40).'
         ELSE 'REVISAR: se esperaba TRASLADOS_CUPO_DISPONIBLE.'
       END AS veredicto
  FROM _b_s1a;

-- ─── VERIFICACION (S1a-13) · cualquier pestaña, cuando A y B terminaron ───
SELECT
  (SELECT COUNT(*) FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
     JOIN traslados_grupos g ON g.id = d.grupo_id
    WHERE g.origen = 'TST-O' AND g.destino = 'TST-D-S1A' AND lower(i.asignado_a) = 'tst-ana') AS asignadas_ana_esperado_160_no_200,
  (SELECT s.cupo FROM traslados_grupo_sesiones s JOIN traslados_grupos g ON g.id = s.grupo_id
    WHERE g.origen = 'TST-O' AND g.destino = 'TST-D-S1A' AND lower(s.usuario) = 'tst-ana'
      AND s.estado = 'activa') AS cupo_ana_esperado_160_no_200,
  (SELECT COUNT(*) FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
     JOIN traslados_grupos g ON g.id = d.grupo_id
    WHERE g.origen = 'TST-O' AND g.destino = 'TST-D-S1A' AND i.asignado_a IS NULL) AS libres_esperado_40_no_0;


-- ═══════════════════════════════════════════════════════════════════════════
-- 3. S1a-13b — la cola se vacía entre las dos llamadas → COLA_VACIA, cupo intacto
-- ═══════════════════════════════════════════════════════════════════════════
-- Idea: ana (cupo 5, todo tocado: pendientes = 0) pide +40 mientras beto, en la pestaña A,
-- reclama los 3 únicos renglones libres (sin confirmar). Al despertar, B ve cola = 0 → COLA_VACIA
-- y el cupo de ana NO se suma (sin la guarda quedaría en 45: +40 "fantasma").
--
-- ORDEN: (1) Run A  →  (2) en ~10 s Run B  →  (3) esperar a que ambas terminen  →  (4) VERIFICACION.
--
-- ESPERADO
--   A: beto recibe nuevas_unidades = 3, cola_restante = 0.
--   B: ...TRASLADOS_COLA_VACIA, veredicto OK.
--   VERIFICACION: cupo_ana = 5 (NO 45), asignadas_ana = 5, asignadas_beto = 3, libres = 0.

-- ─── PESTAÑA A (S1a-13b) ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';
CREATE TEMP TABLE IF NOT EXISTS _a_s1a2 (resultado text);
DELETE FROM _a_s1a2;
INSERT INTO _a_s1a2
SELECT traslados_reclamar(
         (SELECT id FROM traslados_grupos WHERE origen = 'TST-O' AND destino = 'TST-D-S1A2'),
         'tst-beto', 120, 40, false)::text;
SELECT pg_sleep(20);
COMMIT;
SELECT resultado AS a_resultado_esperado_nuevas_unidades_3_cola_0 FROM _a_s1a2;

-- ─── PESTAÑA B (S1a-13b) · ~5 s después de lanzar A ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';

CREATE OR REPLACE FUNCTION pg_temp.llamar_esperando(p_sql text, p_max integer DEFAULT 8)
RETURNS TABLE(resultado text, bloqueos integer, espera_seg numeric)
LANGUAGE plpgsql AS $$
DECLARE t0 timestamptz := clock_timestamp();
BEGIN
  bloqueos := 0;
  LOOP
    BEGIN
      EXECUTE p_sql INTO resultado;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        bloqueos := bloqueos + 1;
        IF bloqueos >= p_max THEN resultado := 'ABANDONADO tras ' || p_max || ' esperas de 5 s'; EXIT; END IF;
      WHEN OTHERS THEN
        resultado := 'ERROR ' || SQLSTATE || ': ' || SQLERRM; EXIT;
    END;
  END LOOP;
  espera_seg := round(extract(epoch FROM clock_timestamp() - t0)::numeric, 1);
  RETURN NEXT;
END $$;

CREATE TEMP TABLE IF NOT EXISTS _b_s1a2 (resultado text, bloqueos integer, espera_seg numeric);
DELETE FROM _b_s1a2;
INSERT INTO _b_s1a2
SELECT * FROM pg_temp.llamar_esperando(format(
  'SELECT traslados_reclamar_extra(%L::uuid, %L, 120, 40)::text',
  (SELECT id FROM traslados_grupos WHERE origen = 'TST-O' AND destino = 'TST-D-S1A2'), 'tst-ana'));
COMMIT;
SELECT resultado, bloqueos AS esperas_de_5s_vencidas, espera_seg,
       CASE
         WHEN bloqueos = 0 AND espera_seg < 1 THEN 'INVALIDO: B no esperó (¿corrió después de A?). LIMPIEZA + SETUP-1 y repetí.'
         WHEN resultado LIKE '%TRASLADOS_COLA_VACIA%' THEN 'OK: B esperó, vio la cola vacía y no sumó cupo.'
         ELSE 'REVISAR: se esperaba TRASLADOS_COLA_VACIA.'
       END AS veredicto
  FROM _b_s1a2;

-- ─── VERIFICACION (S1a-13b) ───
SELECT
  (SELECT s.cupo FROM traslados_grupo_sesiones s JOIN traslados_grupos g ON g.id = s.grupo_id
    WHERE g.origen = 'TST-O' AND g.destino = 'TST-D-S1A2' AND lower(s.usuario) = 'tst-ana'
      AND s.estado = 'activa') AS cupo_ana_esperado_5_no_45,
  (SELECT COUNT(*) FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
     JOIN traslados_grupos g ON g.id = d.grupo_id
    WHERE g.origen = 'TST-O' AND g.destino = 'TST-D-S1A2' AND lower(i.asignado_a) = 'tst-ana') AS asignadas_ana_esperado_5,
  (SELECT COUNT(*) FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
     JOIN traslados_grupos g ON g.id = d.grupo_id
    WHERE g.origen = 'TST-O' AND g.destino = 'TST-D-S1A2' AND lower(i.asignado_a) = 'tst-beto') AS asignadas_beto_esperado_3,
  (SELECT COUNT(*) FROM traslados_items i JOIN traslados_despachos d ON d.id = i.despacho_id
     JOIN traslados_grupos g ON g.id = d.grupo_id
    WHERE g.origen = 'TST-O' AND g.destino = 'TST-D-S1A2' AND i.asignado_a IS NULL) AS libres_esperado_0;


-- ═══════════════════════════════════════════════════════════════════════════
-- 4. S1b-12 — registrar fallo de cierre espera a la fila de la parte (FOR UPDATE vs FOR SHARE)
-- ═══════════════════════════════════════════════════════════════════════════
-- Idea: la compuerta de cierre toma la fila de la parte FOR UPDATE; traslados_registrar_fallo_cierre
-- la toma FOR SHARE. A retiene la fila FOR UPDATE; B tiene que esperar y, al confirmar A, escribir.
-- (A no cambia nada: la parte sigue En_recoleccion → B devuelve true.)
--
-- ORDEN: (1) Run A  →  (2) en ~10 s Run B  →  (3) esperar  →  (4) VERIFICACION.
--
-- ESPERADO
--   A: confirma sin error.
--   B: resultado = true, espera_seg > 0, veredicto OK.
--   VERIFICACION: 1 fila en traslados_cierre_fallos, intentos = 1 (si repetís B solo: intentos = 2).

-- ─── PESTAÑA A (S1b-12) ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';
SELECT id AS parte_bloqueada_for_update
  FROM traslados_despachos
 WHERE origen = 'TST-O' AND destino = 'TST-D-S1B' AND grupo_id IS NOT NULL
   FOR UPDATE;
SELECT pg_sleep(20);   -- A retiene la fila de la parte
COMMIT;                 -- (para probar el otro final cambiá COMMIT por ROLLBACK: B igual debe dar true)
SELECT 'A confirmó: fila liberada' AS a_resultado, clock_timestamp() AS a_fin;

-- ─── PESTAÑA B (S1b-12) · ~5 s después de lanzar A ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';

CREATE OR REPLACE FUNCTION pg_temp.llamar_esperando(p_sql text, p_max integer DEFAULT 8)
RETURNS TABLE(resultado text, bloqueos integer, espera_seg numeric)
LANGUAGE plpgsql AS $$
DECLARE t0 timestamptz := clock_timestamp();
BEGIN
  bloqueos := 0;
  LOOP
    BEGIN
      EXECUTE p_sql INTO resultado;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        bloqueos := bloqueos + 1;
        IF bloqueos >= p_max THEN resultado := 'ABANDONADO tras ' || p_max || ' esperas de 5 s'; EXIT; END IF;
      WHEN OTHERS THEN
        resultado := 'ERROR ' || SQLSTATE || ': ' || SQLERRM; EXIT;
    END;
  END LOOP;
  espera_seg := round(extract(epoch FROM clock_timestamp() - t0)::numeric, 1);
  RETURN NEXT;
END $$;

CREATE TEMP TABLE IF NOT EXISTS _b_s1b (resultado text, bloqueos integer, espera_seg numeric);
DELETE FROM _b_s1b;
INSERT INTO _b_s1b
SELECT * FROM pg_temp.llamar_esperando(format(
  'SELECT traslados_registrar_fallo_cierre(%L::uuid, %L, %L)::text',
  (SELECT id FROM traslados_despachos
    WHERE origen = 'TST-O' AND destino = 'TST-D-S1B' AND grupo_id IS NOT NULL),
  'Prueba manual TST: canastillas abiertas', 'TST_CANASTILLAS'));
COMMIT;
SELECT resultado, bloqueos AS esperas_de_5s_vencidas, espera_seg,
       CASE
         WHEN bloqueos = 0 AND espera_seg < 1 THEN 'INVALIDO: B no esperó (¿corrió después de A?). Repetí.'
         WHEN resultado = 'true' THEN 'OK: B esperó la fila de la parte y registró el fallo.'
         ELSE 'REVISAR: se esperaba true.'
       END AS veredicto
  FROM _b_s1b;

-- ─── VERIFICACION (S1b-12) ───
SELECT f.intentos AS intentos_esperado_1, f.codigo, f.motivo, f.primera_at, f.ultima_at
  FROM traslados_cierre_fallos f
  JOIN traslados_despachos d ON d.id = f.despacho_id
 WHERE d.origen = 'TST-O' AND d.destino = 'TST-D-S1B';


-- ═══════════════════════════════════════════════════════════════════════════
-- 5. S1b-12b — (extra) la compuerta cierra la parte primero: B devuelve false y NO escribe
-- ═══════════════════════════════════════════════════════════════════════════
-- Idea: A cierra la parte (vacía, resuelta) con traslados_cerrar_parte_resuelta sin confirmar.
-- B (registrar fallo) espera la fila; al confirmar A la parte ya no es En_recoleccion → false y
-- no queda ningún fallo de una parte que ya cerró.
--
-- ORDEN: (1) Run A  →  (2) en ~10 s Run B  →  (3) esperar  →  (4) VERIFICACION.
--
-- ESPERADO
--   A: despacho.estado = Pendiente_carga.
--   B: resultado = false, veredicto OK.
--   VERIFICACION: estado = Pendiente_carga, fallos_registrados = 0.

-- ─── PESTAÑA A (S1b-12b) ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';
CREATE TEMP TABLE IF NOT EXISTS _a_s1b2 (estado_despues text);
DELETE FROM _a_s1b2;
INSERT INTO _a_s1b2
SELECT (traslados_cerrar_parte_resuelta(g.id, d.id)->'despacho'->>'estado')
  FROM traslados_grupos g
  JOIN traslados_despachos d ON d.grupo_id = g.id
 WHERE g.origen = 'TST-O' AND g.destino = 'TST-D-S1B2';
SELECT pg_sleep(20);
COMMIT;
SELECT estado_despues AS a_estado_esperado_Pendiente_carga FROM _a_s1b2;

-- ─── PESTAÑA B (S1b-12b) · ~5 s después de lanzar A ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';

CREATE OR REPLACE FUNCTION pg_temp.llamar_esperando(p_sql text, p_max integer DEFAULT 8)
RETURNS TABLE(resultado text, bloqueos integer, espera_seg numeric)
LANGUAGE plpgsql AS $$
DECLARE t0 timestamptz := clock_timestamp();
BEGIN
  bloqueos := 0;
  LOOP
    BEGIN
      EXECUTE p_sql INTO resultado;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        bloqueos := bloqueos + 1;
        IF bloqueos >= p_max THEN resultado := 'ABANDONADO tras ' || p_max || ' esperas de 5 s'; EXIT; END IF;
      WHEN OTHERS THEN
        resultado := 'ERROR ' || SQLSTATE || ': ' || SQLERRM; EXIT;
    END;
  END LOOP;
  espera_seg := round(extract(epoch FROM clock_timestamp() - t0)::numeric, 1);
  RETURN NEXT;
END $$;

CREATE TEMP TABLE IF NOT EXISTS _b_s1b2 (resultado text, bloqueos integer, espera_seg numeric);
DELETE FROM _b_s1b2;
INSERT INTO _b_s1b2
SELECT * FROM pg_temp.llamar_esperando(format(
  'SELECT traslados_registrar_fallo_cierre(%L::uuid, %L, %L)::text',
  (SELECT id FROM traslados_despachos
    WHERE origen = 'TST-O' AND destino = 'TST-D-S1B2' AND grupo_id IS NOT NULL),
  'Prueba manual TST: no debe quedar', 'TST_NO_DEBE_QUEDAR'));
COMMIT;
SELECT resultado, bloqueos AS esperas_de_5s_vencidas, espera_seg,
       CASE
         WHEN bloqueos = 0 AND espera_seg < 1 THEN 'INVALIDO: B no esperó (¿corrió después de A?). LIMPIEZA + SETUP-1 y repetí.'
         WHEN resultado = 'false' THEN 'OK: B esperó, vio la parte ya cerrada y no escribió.'
         ELSE 'REVISAR: se esperaba false.'
       END AS veredicto
  FROM _b_s1b2;

-- ─── VERIFICACION (S1b-12b) ───
SELECT d.estado AS estado_esperado_Pendiente_carga,
       (SELECT COUNT(*) FROM traslados_cierre_fallos f WHERE f.despacho_id = d.id) AS fallos_registrados_esperado_0
  FROM traslados_despachos d
 WHERE d.origen = 'TST-O' AND d.destino = 'TST-D-S1B2' AND d.grupo_id IS NOT NULL;


-- ═══════════════════════════════════════════════════════════════════════════
-- 6. S2-12 — liberar (A, sin confirmar) vs compuerta de cierre (B)
-- ═══════════════════════════════════════════════════════════════════════════
-- Idea: antes de A, la parte TST-D-S2 parece "resuelta" para quien la lea sin lock (el helper
-- de solo lectura da en_cola 0 / bloqueantes 0, ver pre_* en B). A ejecuta traslados_liberar de
-- ana, que devuelve U1 y U2 a la cola (sin confirmar). B (la compuerta) debe esperar el lock del
-- grupo y, al confirmar A, ver la cola → PARTE_SIN_RESOLVER. La parte NUNCA queda en
-- Pendiente_carga con renglones en la cola.
--
-- ORDEN: (1) Run A  →  (2) en ~10 s Run B  →  (3) esperar  →  (4) VERIFICACION.
--
-- ESPERADO
--   A: a_cola = 2, sesion.estado = liberada.
--   B: pre_en_cola = 0, pre_bloqueantes = 0 (cerraría si no esperara), resultado
--      ...TRASLADOS_PARTE_SIN_RESOLVER, veredicto OK.
--   VERIFICACION: estado = En_recoleccion, en_cola = 2, partes_pendiente_carga_con_cola = 0.

-- ─── PESTAÑA A (S2-12) ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';
CREATE TEMP TABLE IF NOT EXISTS _a_s2 (resultado text);
DELETE FROM _a_s2;
INSERT INTO _a_s2
SELECT traslados_liberar(
         (SELECT id FROM traslados_grupos WHERE origen = 'TST-O' AND destino = 'TST-D-S2'),
         'tst-ana', 'jornada', NULL)::text;
SELECT pg_sleep(20);   -- A retiene el lock del grupo con los renglones ya devueltos a la cola
COMMIT;
SELECT resultado AS a_resultado_esperado_a_cola_2_sesion_liberada FROM _a_s2;

-- ─── PESTAÑA B (S2-12) · ~5 s después de lanzar A ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';

CREATE OR REPLACE FUNCTION pg_temp.llamar_esperando(p_sql text, p_max integer DEFAULT 8)
RETURNS TABLE(resultado text, bloqueos integer, espera_seg numeric)
LANGUAGE plpgsql AS $$
DECLARE t0 timestamptz := clock_timestamp();
BEGIN
  bloqueos := 0;
  LOOP
    BEGIN
      EXECUTE p_sql INTO resultado;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        bloqueos := bloqueos + 1;
        IF bloqueos >= p_max THEN resultado := 'ABANDONADO tras ' || p_max || ' esperas de 5 s'; EXIT; END IF;
      WHEN OTHERS THEN
        resultado := 'ERROR ' || SQLSTATE || ': ' || SQLERRM; EXIT;
    END;
  END LOOP;
  espera_seg := round(extract(epoch FROM clock_timestamp() - t0)::numeric, 1);
  RETURN NEXT;
END $$;

CREATE TEMP TABLE IF NOT EXISTS _b_s2 (pre_en_cola integer, pre_bloqueantes integer, pre_total integer,
                                       resultado text, bloqueos integer, espera_seg numeric);
DELETE FROM _b_s2;
-- Lectura previa SIN lock (lo que vería una compuerta que no esperara): debe dar "resuelta".
INSERT INTO _b_s2 (pre_en_cola, pre_bloqueantes, pre_total)
SELECT r.en_cola, r.bloqueantes, r.total
  FROM traslados_resolucion_parte(
         (SELECT id FROM traslados_grupos WHERE origen = 'TST-O' AND destino = 'TST-D-S2'),
         (SELECT id FROM traslados_despachos WHERE origen = 'TST-O' AND destino = 'TST-D-S2' AND grupo_id IS NOT NULL)) r;
UPDATE _b_s2 SET (resultado, bloqueos, espera_seg) = (
  SELECT l.resultado, l.bloqueos, l.espera_seg FROM pg_temp.llamar_esperando(format(
    'SELECT traslados_cerrar_parte_resuelta(%L::uuid, %L::uuid)::text',
    (SELECT id FROM traslados_grupos WHERE origen = 'TST-O' AND destino = 'TST-D-S2'),
    (SELECT id FROM traslados_despachos WHERE origen = 'TST-O' AND destino = 'TST-D-S2' AND grupo_id IS NOT NULL))) l);
COMMIT;
SELECT pre_en_cola, pre_bloqueantes, pre_total, resultado, bloqueos AS esperas_de_5s_vencidas, espera_seg,
       CASE
         WHEN bloqueos = 0 AND espera_seg < 1 THEN 'INVALIDO: B no esperó (¿corrió después de A?). LIMPIEZA + SETUP-1 y repetí.'
         WHEN pre_en_cola <> 0 OR pre_bloqueantes <> 0 THEN 'INVALIDO: la parte ya no parecía resuelta antes de A (datos alterados). LIMPIEZA + SETUP-1.'
         WHEN resultado LIKE '%TRASLADOS_PARTE_SIN_RESOLVER%' THEN 'OK: B esperó a A y rechazó el cierre (había cola).'
         ELSE 'REVISAR: se esperaba TRASLADOS_PARTE_SIN_RESOLVER (¿la parte se cerró con cola?).'
       END AS veredicto
  FROM _b_s2;

-- ─── VERIFICACION (S2-12) ───
SELECT d.estado AS estado_esperado_En_recoleccion,
       (SELECT COUNT(*) FROM traslados_items i
         WHERE i.despacho_id = d.id AND NULLIF(i.asignado_a, '') IS NULL) AS en_cola_esperado_2,
       (SELECT COUNT(*) FROM traslados_despachos x
         WHERE x.origen = 'TST-O' AND x.destino LIKE 'TST-D%' AND x.estado = 'Pendiente_carga'
           AND EXISTS (SELECT 1 FROM traslados_items i WHERE i.despacho_id = x.id
                          AND NULLIF(i.asignado_a, '') IS NULL
                          AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado))
       ) AS partes_pendiente_carga_con_cola_esperado_0
  FROM traslados_despachos d
 WHERE d.origen = 'TST-O' AND d.destino = 'TST-D-S2' AND d.grupo_id IS NOT NULL;


-- ═══════════════════════════════════════════════════════════════════════════
-- 7. SETUP-S3  (UNA pestaña · se confirma · justo antes de S3)
-- ═══════════════════════════════════════════════════════════════════════════
-- Crea los Borradores TST (visibles en el panel de "listados en curso" de cualquier admin
-- mientras existan: corré S3 y la LIMPIEZA sin demora). Una ruta por sub-prueba porque hay UN
-- Borrador por ruta (idx_despachos_borrador_unico) y UN grupo abierto por ruta.
-- Por ruta:
--   · grupo abierto + parte En_recoleccion con R1, R2 (libres, sin tocar → se devuelven),
--     R3 (asignado a 'tst-ana' → se queda);
--   · un Borrador (sin grupo, admin 'tst-admin') con un renglón B1.
-- Se niega a correr si ya hay un Borrador TST o grupos de S3.

BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION pg_temp.mk_ruta_s3(p_destino text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE g uuid; p uuid; b uuid;
BEGIN
  INSERT INTO traslados_grupos (flujo, origen, destino, estado)
  VALUES ('llano', 'TST-O', p_destino, 'abierto') RETURNING id INTO g;

  INSERT INTO traslados_despachos (flujo, origen, destino, estado, grupo_id, publicado_at, admin_id)
  VALUES ('llano', 'TST-O', p_destino, 'En_recoleccion', g, now() - interval '1 day', 'tst-admin')
  RETURNING id INTO p;

  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino,
                               cantidad_admin, asignado_a, asignado_at)
  VALUES (p, 'R1', 'UND', 5, 1, 1, NULL, NULL),
         (p, 'R2', 'UND', 5, 1, 1, NULL, NULL),
         (p, 'R3', 'UND', 5, 1, 1, 'tst-ana', now());

  -- Borrador de la ruta, sin disponible_at (como en la vida real: lo sella finalizarBorrador).
  INSERT INTO traslados_despachos (flujo, origen, destino, estado, admin_id)
  VALUES ('llano', 'TST-O', p_destino, 'Borrador', 'tst-admin') RETURNING id INTO b;

  INSERT INTO traslados_items (despacho_id, codigo_item, unidad_medida, bucket, consumo_destino, cantidad_admin)
  VALUES (b, 'B1', 'UND', 5, 1, 1);
END $$;

DO $$
BEGIN
  IF to_regprocedure('public.traslados_devolver_a_borrador(uuid, uuid)') IS NULL
     OR to_regclass('public.idx_despachos_borrador_unico') IS NULL THEN
    RAISE EXCEPTION 'Faltan la 051 (traslados_devolver_a_borrador) o el índice único de Borrador (013)';
  END IF;
  IF EXISTS (SELECT 1 FROM traslados_despachos
              WHERE origen = 'TST-O' AND destino IN ('TST-D-S3A', 'TST-D-S3B'))
     OR EXISTS (SELECT 1 FROM traslados_grupos
                 WHERE origen = 'TST-O' AND destino IN ('TST-D-S3A', 'TST-D-S3B')) THEN
    RAISE EXCEPTION 'Ya hay datos de S3 (TST-D-S3A / TST-D-S3B): corré primero la LIMPIEZA';
  END IF;
  PERFORM pg_temp.mk_ruta_s3('TST-D-S3A');
  PERFORM pg_temp.mk_ruta_s3('TST-D-S3B');
END $$;

COMMIT;

SELECT d.destino, d.estado, d.grupo_id IS NOT NULL AS es_parte_de_grupo, d.id AS despacho_id,
       (SELECT string_agg(i.codigo_item, ',' ORDER BY i.codigo_item) FROM traslados_items i
         WHERE i.despacho_id = d.id) AS renglones
  FROM traslados_despachos d
 WHERE d.origen = 'TST-O' AND d.destino IN ('TST-D-S3A', 'TST-D-S3B')
 ORDER BY d.destino, d.estado;
-- Esperado: por ruta, el Borrador con B1 y la parte En_recoleccion con R1,R2,R3.


-- ═══════════════════════════════════════════════════════════════════════════
-- 8. S3-9a — devolver al Borrador (A, sin confirmar) y publicar ese Borrador (B)
--            ORDEN: A primero (residual ACEPTADO G3.R)
-- ═══════════════════════════════════════════════════════════════════════════
-- Idea: A ejecuta traslados_devolver_a_borrador: toma el Borrador FOR UPDATE y le muda R1 y R2.
-- B simula finalizarBorrador con el MISMO UPDATE del backend (Despacho.model.js,
-- finalizarBorrador): UPDATE ... SET estado='Creado', updated_at, disponible_at, publicado_at
-- WHERE id = ... AND estado = 'Borrador'. B se bloquea en la fila del Borrador. Al confirmar A,
-- Postgres re-evalúa estado = 'Borrador' (sigue cumpliéndose), así que B publica el Borrador
-- INCLUYENDO los renglones devueltos.
--   >>> ESTO ES EL RESIDUAL ACEPTADO G3.R (ver el encabezado de la 051): finalizarBorrador es
--       PostgREST plano y no toma el lock por grupo. NO es un fallo: los renglones devueltos ya
--       pertenecían al traslado. Si B publicara SIN R1/R2 sería lo inesperado de esta prueba.
-- (finalizarBorrador además lee antes los ítems del Borrador para rechazar uno vacío; eso no
--  cambia nada acá: el Borrador tiene B1.)
--
-- ORDEN: (1) Run A  →  (2) en ~10 s Run B  →  (3) esperar  →  (4) VERIFICACION.
--
-- ESPERADO
--   A: movidos = 2, borrador_id = borrador_antes, desajustes = [].
--   B: filas_actualizadas = 1, espera_seg > 0, items_en_publicado = 3 (B1, R1, R2), veredicto OK.
--   VERIFICACION: 0 Borradores en la ruta; un despacho Creado con B1,R1,R2; la parte con R3.

-- ─── PESTAÑA A (S3-9a) ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';
CREATE TEMP TABLE IF NOT EXISTS _a_s3a (borrador_antes uuid, resultado text);
DELETE FROM _a_s3a;
INSERT INTO _a_s3a
SELECT (SELECT id FROM traslados_despachos
         WHERE origen = 'TST-O' AND destino = 'TST-D-S3A' AND estado = 'Borrador'),
       traslados_devolver_a_borrador(
         (SELECT id FROM traslados_grupos WHERE origen = 'TST-O' AND destino = 'TST-D-S3A'),
         (SELECT id FROM traslados_despachos
           WHERE origen = 'TST-O' AND destino = 'TST-D-S3A' AND grupo_id IS NOT NULL))::text;
SELECT pg_sleep(20);   -- A retiene el Borrador (FOR UPDATE) con R1/R2 ya movidos
COMMIT;
SELECT borrador_antes, resultado AS a_resultado_esperado_movidos_2_mismo_borrador FROM _a_s3a;

-- ─── PESTAÑA B (S3-9a) · ~5 s después de lanzar A ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';
CREATE TEMP TABLE IF NOT EXISTS _b_s3a (t_ini timestamptz, t_fin timestamptz,
                                        filas_actualizadas integer, items_en_publicado integer);
CREATE TEMP TABLE IF NOT EXISTS _b_s3a_u (id uuid);
DELETE FROM _b_s3a;
DELETE FROM _b_s3a_u;
INSERT INTO _b_s3a (t_ini) VALUES (clock_timestamp());
-- Mismo UPDATE que finalizarBorrador (condicionado a estado = 'Borrador'). Se bloquea hasta que A confirme.
WITH u AS (
  UPDATE traslados_despachos
     SET estado = 'Creado', updated_at = now(), disponible_at = now(), publicado_at = now()
   WHERE id = (SELECT id FROM traslados_despachos
                WHERE origen = 'TST-O' AND destino = 'TST-D-S3A' AND estado = 'Borrador')
     AND estado = 'Borrador'
  RETURNING id)
INSERT INTO _b_s3a_u SELECT id FROM u;
UPDATE _b_s3a
   SET t_fin = clock_timestamp(),
       filas_actualizadas = (SELECT COUNT(*) FROM _b_s3a_u),
       items_en_publicado = (SELECT COUNT(*) FROM traslados_items i WHERE i.despacho_id IN (SELECT id FROM _b_s3a_u));
COMMIT;
SELECT filas_actualizadas, items_en_publicado,
       round(extract(epoch FROM t_fin - t_ini)::numeric, 1) AS espera_seg,
       CASE
         WHEN extract(epoch FROM t_fin - t_ini) < 1 THEN 'INVALIDO: B no esperó (¿corrió después de A?). LIMPIEZA + SETUP-S3 y repetí.'
         WHEN filas_actualizadas = 1 AND items_en_publicado = 3 THEN 'OK (residual G3.R ACEPTADO): B esperó y publicó el Borrador CON los renglones devueltos (B1,R1,R2).'
         WHEN filas_actualizadas = 1 AND items_en_publicado = 1 THEN 'REVISAR: B publicó sin R1/R2 (¿A no devolvió nada?).'
         ELSE 'REVISAR: B no publicó (filas_actualizadas <> 1).'
       END AS veredicto
  FROM _b_s3a;

-- ─── VERIFICACION (S3-9a) ───
SELECT d.estado, d.grupo_id IS NOT NULL AS es_parte_de_grupo,
       (SELECT COUNT(*) FROM traslados_items i WHERE i.despacho_id = d.id) AS items,
       (SELECT string_agg(i.codigo_item, ',' ORDER BY i.codigo_item) FROM traslados_items i
         WHERE i.despacho_id = d.id) AS renglones,
       (SELECT COUNT(*) FROM traslados_despachos b
         WHERE b.origen = 'TST-O' AND b.destino = 'TST-D-S3A' AND b.estado = 'Borrador') AS borradores_en_la_ruta_esperado_0
  FROM traslados_despachos d
 WHERE d.origen = 'TST-O' AND d.destino = 'TST-D-S3A'
 ORDER BY es_parte_de_grupo, d.estado;
-- Esperado: fila Creado (es_parte_de_grupo=false): 3 items "B1,R1,R2"; fila En_recoleccion
-- (es_parte_de_grupo=true): 1 item "R3". Nunca dos Borradores.


-- ═══════════════════════════════════════════════════════════════════════════
-- 9. S3-9b — ORDEN INVERSO: B publica primero (sin confirmar) y A devuelve después
-- ═══════════════════════════════════════════════════════════════════════════
-- Idea: ahora quien retiene es B (publica el Borrador, UPDATE sin confirmar, 20 s). A llama a
-- traslados_devolver_a_borrador: toma la parte, llega al SELECT ... FOR UPDATE del Borrador y se
-- bloquea. Al confirmar B, el Borrador ya es 'Creado': la re-evaluación de estado = 'Borrador'
-- falla, la función NO encuentra Borrador y crea uno NUEVO (ON CONFLICT DO NOTHING) para mudar
-- R1/R2. Garantías a verificar: jamás escribe en el despacho ya publicado, y jamás hay dos
-- Borradores en la ruta.
--
-- ORDEN: (1) Run pestaña B (publicador) PRIMERO  →  (2) en ~10 s Run pestaña A (devolver)
--        →  (3) esperar  →  (4) VERIFICACION.
--
-- ESPERADO
--   B: confirma tras 20 s con filas_actualizadas = 1.
--   A: resultado con movidos = 2 y borrador_id DISTINTO de borrador_antes (uno nuevo), veredicto OK.
--   VERIFICACION: 1 Borrador (el nuevo) con R1,R2; el despacho publicado (Creado) conserva SOLO B1;
--                 la parte conserva R3.

-- ─── PESTAÑA B (S3-9b) · publica y retiene; correla PRIMERO ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';
CREATE TEMP TABLE IF NOT EXISTS _b_s3b (filas_actualizadas integer);
DELETE FROM _b_s3b;
WITH u AS (
  UPDATE traslados_despachos
     SET estado = 'Creado', updated_at = now(), disponible_at = now(), publicado_at = now()
   WHERE id = (SELECT id FROM traslados_despachos
                WHERE origen = 'TST-O' AND destino = 'TST-D-S3B' AND estado = 'Borrador')
     AND estado = 'Borrador'
  RETURNING id)
INSERT INTO _b_s3b SELECT COUNT(*) FROM u;
SELECT pg_sleep(20);   -- B retiene la fila del Borrador ya publicado (sin confirmar)
COMMIT;
SELECT filas_actualizadas AS b_filas_esperado_1 FROM _b_s3b;

-- ─── PESTAÑA A (S3-9b) · devolver; correla ~5 s después de lanzar B ───
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL statement_timeout = '90s';

CREATE OR REPLACE FUNCTION pg_temp.llamar_esperando(p_sql text, p_max integer DEFAULT 8)
RETURNS TABLE(resultado text, bloqueos integer, espera_seg numeric)
LANGUAGE plpgsql AS $$
DECLARE t0 timestamptz := clock_timestamp();
BEGIN
  bloqueos := 0;
  LOOP
    BEGIN
      EXECUTE p_sql INTO resultado;
      EXIT;
    EXCEPTION
      WHEN lock_not_available THEN
        bloqueos := bloqueos + 1;
        IF bloqueos >= p_max THEN resultado := 'ABANDONADO tras ' || p_max || ' esperas de 5 s'; EXIT; END IF;
      WHEN OTHERS THEN
        resultado := 'ERROR ' || SQLSTATE || ': ' || SQLERRM; EXIT;
    END;
  END LOOP;
  espera_seg := round(extract(epoch FROM clock_timestamp() - t0)::numeric, 1);
  RETURN NEXT;
END $$;

CREATE TEMP TABLE IF NOT EXISTS _a_s3b (borrador_antes uuid, resultado text, bloqueos integer, espera_seg numeric);
DELETE FROM _a_s3b;
-- Id del Borrador tal como lo ve A (el de B aún no confirmó): es el que B está publicando.
INSERT INTO _a_s3b (borrador_antes)
SELECT id FROM traslados_despachos
 WHERE origen = 'TST-O' AND destino = 'TST-D-S3B' AND estado = 'Borrador';
UPDATE _a_s3b SET (resultado, bloqueos, espera_seg) = (
  SELECT l.resultado, l.bloqueos, l.espera_seg FROM pg_temp.llamar_esperando(format(
    'SELECT traslados_devolver_a_borrador(%L::uuid, %L::uuid)::text',
    (SELECT id FROM traslados_grupos WHERE origen = 'TST-O' AND destino = 'TST-D-S3B'),
    (SELECT id FROM traslados_despachos
      WHERE origen = 'TST-O' AND destino = 'TST-D-S3B' AND grupo_id IS NOT NULL))) l);
COMMIT;
SELECT borrador_antes, resultado, bloqueos AS esperas_de_5s_vencidas, espera_seg,
       CASE
         WHEN borrador_antes IS NULL THEN 'INVALIDO: no había Borrador al empezar A (¿B ya había confirmado?). LIMPIEZA + SETUP-S3 y repetí.'
         WHEN bloqueos = 0 AND espera_seg < 1 THEN 'INVALIDO: A no esperó (¿corrió después de B?). LIMPIEZA + SETUP-S3 y repetí.'
         WHEN movidos = 2 AND borrador_nuevo <> borrador_antes
           THEN 'OK: A esperó, no escribió en el Borrador ya publicado y creó uno NUEVO.'
         WHEN borrador_nuevo = borrador_antes
           THEN 'FALLA: A escribió en el despacho ya publicado.'
         ELSE 'REVISAR: resultado inesperado.'
       END AS veredicto
  FROM (SELECT t.*,
               -- el cast a jsonb solo se evalúa si el resultado es un JSON (no un texto de error)
               CASE WHEN t.resultado LIKE '{%' THEN (t.resultado::jsonb->>'movidos')::integer END AS movidos,
               CASE WHEN t.resultado LIKE '{%' THEN (t.resultado::jsonb->>'borrador_id')::uuid END AS borrador_nuevo
          FROM _a_s3b t) x;

-- ─── VERIFICACION (S3-9b) ───
SELECT d.estado, d.grupo_id IS NOT NULL AS es_parte_de_grupo, d.id AS despacho_id,
       (SELECT COUNT(*) FROM traslados_items i WHERE i.despacho_id = d.id) AS items,
       (SELECT string_agg(i.codigo_item, ',' ORDER BY i.codigo_item) FROM traslados_items i
         WHERE i.despacho_id = d.id) AS renglones,
       (SELECT COUNT(*) FROM traslados_despachos b
         WHERE b.origen = 'TST-O' AND b.destino = 'TST-D-S3B' AND b.estado = 'Borrador') AS borradores_en_la_ruta_esperado_1
  FROM traslados_despachos d
 WHERE d.origen = 'TST-O' AND d.destino = 'TST-D-S3B'
 ORDER BY es_parte_de_grupo, d.estado;
-- Esperado: Borrador (nuevo, distinto id): 2 items "R1,R2"; Creado (el publicado): 1 item "B1";
-- En_recoleccion (la parte): 1 item "R3". Exactamente UN Borrador.


-- ═══════════════════════════════════════════════════════════════════════════
-- 10. LIMPIEZA  (UNA pestaña · se confirma · borra TODO lo TST)
-- ═══════════════════════════════════════════════════════════════════════════
-- Solo toca filas con origen 'TST-O' y destino que empieza con 'TST-D'. Orden seguro respecto de
-- las FK: renglones → fallos de cierre → revisiones → sesiones → despachos → grupos.
-- No hay bodegas reales con esos nombres (son códigos numéricos, ej. 00401).
-- Si quedó una pestaña con transacción abierta, corré ROLLBACK; antes (si no, esperará locks).

BEGIN;
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '60s';

DELETE FROM traslados_items
 WHERE despacho_id IN (SELECT id FROM traslados_despachos
                        WHERE origen = 'TST-O' AND destino LIKE 'TST-D%');

DELETE FROM traslados_cierre_fallos
 WHERE despacho_id IN (SELECT id FROM traslados_despachos
                        WHERE origen = 'TST-O' AND destino LIKE 'TST-D%');

DELETE FROM traslados_revision_buckets
 WHERE destino LIKE 'TST-D%';

DELETE FROM traslados_grupo_sesiones
 WHERE grupo_id IN (SELECT id FROM traslados_grupos
                     WHERE origen = 'TST-O' AND destino LIKE 'TST-D%');

DELETE FROM traslados_despachos
 WHERE origen = 'TST-O' AND destino LIKE 'TST-D%';

DELETE FROM traslados_grupos
 WHERE origen = 'TST-O' AND destino LIKE 'TST-D%';

COMMIT;

-- Prueba de que no queda nada (todas las columnas deben ser 0 y todo_limpio = true).
SELECT
  (SELECT COUNT(*) FROM traslados_despachos WHERE origen = 'TST-O' AND destino LIKE 'TST-D%')        AS despachos,
  (SELECT COUNT(*) FROM traslados_items i
    WHERE i.despacho_id IN (SELECT id FROM traslados_despachos WHERE origen = 'TST-O' AND destino LIKE 'TST-D%')) AS items,
  (SELECT COUNT(*) FROM traslados_grupos WHERE origen = 'TST-O' AND destino LIKE 'TST-D%')           AS grupos,
  (SELECT COUNT(*) FROM traslados_grupo_sesiones s
    WHERE s.grupo_id IN (SELECT id FROM traslados_grupos WHERE origen = 'TST-O' AND destino LIKE 'TST-D%')) AS sesiones,
  (SELECT COUNT(*) FROM traslados_cierre_fallos f
    WHERE f.despacho_id IN (SELECT id FROM traslados_despachos WHERE origen = 'TST-O' AND destino LIKE 'TST-D%')) AS fallos_cierre,
  (SELECT COUNT(*) FROM traslados_revision_buckets WHERE destino LIKE 'TST-D%')                      AS revisiones,
  (SELECT COUNT(*) FROM traslados_items WHERE asignado_a IN ('tst-ana', 'tst-beto'))                 AS items_huerfanos_de_usuarios_tst,
  (
    (SELECT COUNT(*) FROM traslados_despachos WHERE origen = 'TST-O' AND destino LIKE 'TST-D%')
  + (SELECT COUNT(*) FROM traslados_grupos WHERE origen = 'TST-O' AND destino LIKE 'TST-D%')
  + (SELECT COUNT(*) FROM traslados_revision_buckets WHERE destino LIKE 'TST-D%')
  + (SELECT COUNT(*) FROM traslados_items WHERE asignado_a IN ('tst-ana', 'tst-beto'))
  ) = 0 AS todo_limpio;
