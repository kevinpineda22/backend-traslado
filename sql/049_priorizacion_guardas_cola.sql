-- ---------------------------------------------------------------------------
-- 049 — Priorización de Llano: guardas atómicas de la cola
--       (+40 atómico y, en la S1b, razones de fallo de cierre persistidas)
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  NO APLICAR TODAVÍA. Este archivo se completa en la S1b (tabla            ║
-- ║  traslados_cierre_fallos + traslados_registrar_fallo_cierre). Es UN SOLO  ║
-- ║  archivo y el usuario lo aplica COMPLETO, una vez, cuando la S1b esté     ║
-- ║  commiteada (spec M9). Hoy contiene solo la parte S1a.                    ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE (parte S1a)
-- El "+40" validaba en JS (sin lock) que el usuario no tuviera pendientes y que hubiera cola,
-- y recién después llamaba a `traslados_reclamar(..., true)`. Dos pedidos simultáneos del
-- mismo usuario pasaban ambos la validación y sumaban +80. Acá la validación se REPITE
-- dentro de la transacción, bajo el lock por grupo, y la concesión es la misma transacción.
--
-- QUÉ AGREGA
--   traslados_cola_conteo(p_grupo, p_usuario) -> (pendientes, restantes)
--       Helper de SOLO LECTURA (STABLE) que cuenta como `analizarCola` (JS) sobre las partes
--       vivas. Lo usa el envoltorio y los checks lo comparan con los fixtures de paridad.
--   traslados_reclamar_extra(p_grupo, p_usuario, p_cupo_inicial, p_cupo_extra)
--       Envoltorio de `traslados_reclamar` (047, SIN modificar ni sobrecargar: una sobrecarga
--       daría PGRST203). Toma el lock del grupo y:
--         · CON sesión activa: si hay unidades pendientes -> TRASLADOS_CUPO_DISPONIBLE (409);
--           si no queda nada libre -> TRASLADOS_COLA_VACIA (409); si no delega en
--           traslados_reclamar(..., true). Si esa concesión NO asigna nada (nuevas_unidades = 0:
--           cola vacía por carrera, cupo ya cubierto, filas que la 047 no asigna) lanza
--           TRASLADOS_COLA_VACIA y el cupo sumado se deshace con la transacción: el +40 nunca
--           deja cupo acumulado sin asignación.
--         · SIN sesión activa (spec G1.5): no aplica ninguna guarda y delega directo, o sea se
--           comporta EXACTAMENTE como la 047: abre una sesión con el cupo inicial (sin extra) o
--           lanza TRASLADOS_SESION_TERMINADA si el usuario ya terminó su lista.
--
-- REGLA DE '' (spec X0)
-- `asignado_a = ''` es "sin dueño" (libre), igual que NULL y que `!f.asignado_a` en JS:
-- NULLIF(i.asignado_a, '') IS NULL. Nunca se escribe '' (la 047 escribe NULL), pero si
-- aparece, JS y SQL deben coincidir. test/fixtures/priorizacionParidad.js (casos C*) y
-- sql/tests/049_guardas_cola_checks.sql lo verifican con las mismas filas (los conteos).
-- OJO: `traslados_reclamar` (047, intacta) usa `asignado_a IS NULL` al elegir qué asignar;
-- una fila con '' contaría como cola en el conteo pero esa función no la asignaría. Como
-- nada escribe '', es teórico; si ocurriera, el +40 se rechaza con COLA_VACIA (sin cupo).
--
-- NORMALIZACIÓN DEL USUARIO (F7)
-- JS trim() recorta tabs, saltos de línea y espacios Unicode (NBSP...); btrim() de PG solo
-- espacios. Para que 'Ana<TAB>' cuente igual en JS y SQL, el conteo normaliza con
-- lower(regexp_replace(x, '^[[:space:]]+|[[:space:]]+$', '', 'g')) (tab/CR/LF/espacio). Los
-- espacios Unicode raros (NBSP) NO se recortan en SQL (dependen de la collation): el backend
-- ya recorta el nombre con trim() antes de usarlo (`nombreDe`) y la 047 lo guarda con
-- btrim(), así que hoy nada escribe nombres con relleno. Además lower() asume una base
-- UTF-8 (Supabase lo es): 'Ñandú' y 'ñandú' coinciden en ambos lados (fixture C03).
-- La búsqueda de la SESIÓN sigue siendo la de la 047 (lower(btrim())): decide "hay sesión
-- activa" y debe coincidir con traslados_reclamar.
--
-- SERIALIZACIÓN
-- Mismo lock que la 047: pg_advisory_xact_lock(hashtext('traslados_grupo:' || grupo)) como
-- PRIMERA sentencia (reentrante en la misma sesión, así que el lock de traslados_reclamar
-- no choca), y enseguida rechaza un grupo NULL. Cada función declara `lock_timeout = '5s'`:
-- si el lock del grupo no se consigue en 5 s falla con 55P03 (el backend lo traduce a 503
-- COLA_OCUPADA) en vez de colgar al cliente.
--
-- COMPATIBILIDAD (todo es ADITIVO)
--   · Funciones nuevas: nada existente las referencia.
--   · El backend nuevo prueba la función; si no está (PGRST202 / 42883 nombrándola) cae al
--     camino anterior con un aviso en el log ("la ventana de carrera sigue abierta").
--   · Con la bandera `priorizacion.activa` apagada el backend no la usa.
--
-- SEGURIDAD: SECURITY DEFINER + search_path fijo; EXECUTE solo para service_role.
--
-- ORDEN DE DESPLIEGUE: después de la 047/048 y ANTES de encender `priorizacion.activa`.
-- IDEMPOTENTE (CREATE OR REPLACE). Una sola transacción: si algo falla no se aplica nada.
--
-- Pruebas: sql/tests/049_guardas_cola_checks.sql (BEGIN … ROLLBACK).
-- ---------------------------------------------------------------------------

-- SET LOCAL limita la espera de locks del DDL a 3 s y se descarta solo al terminar la
-- transacción (no deja nada en la sesión del SQL Editor).
BEGIN;
SET LOCAL lock_timeout = '3s';

-- ─── Conteo de la cola (espejo de analizarCola) ─────────────────────────────
-- Unidad = (despacho, código de producto) sobre las partes vivas (Creado / En_recoleccion,
-- no inactivas):
--   mia / con_sin_tocar : alguna fila es del usuario / alguna fila de la unidad está sin tocar
--   libre               : TODAS las filas sin dueño (NULL o '') y sin tocar
--   pendientes = unidades mías con algo sin tocar; restantes = unidades libres.
-- Solo lectura: no toma el lock del grupo (lo toma quien la llama).

CREATE OR REPLACE FUNCTION traslados_cola_conteo(
  p_grupo    uuid,
  p_usuario  text
) RETURNS TABLE(pendientes integer, restantes integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
  SELECT (COUNT(*) FILTER (WHERE u.mia AND u.con_sin_tocar))::integer,
         (COUNT(*) FILTER (WHERE u.libre))::integer
    FROM (
      SELECT COALESCE(bool_or(NULLIF(i.asignado_a, '') IS NOT NULL
                              AND lower(regexp_replace(i.asignado_a, '^[[:space:]]+|[[:space:]]+$', '', 'g'))
                                = lower(regexp_replace(p_usuario, '^[[:space:]]+|[[:space:]]+$', '', 'g'))), false) AS mia,
             COALESCE(bool_or(traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)), false) AS con_sin_tocar,
             COALESCE(bool_and(NULLIF(i.asignado_a, '') IS NULL
                               AND traslados_item_sin_tocar(i.cantidad_despachador, i.motivo, i.agotado)), false) AS libre
        FROM traslados_items i
        JOIN traslados_despachos d ON d.id = i.despacho_id
       WHERE d.grupo_id = p_grupo
         AND d.estado IN ('Creado', 'En_recoleccion')
         AND d.inactivo IS NOT TRUE
       GROUP BY i.despacho_id, i.codigo_item
    ) u
$$;

REVOKE ALL ON FUNCTION traslados_cola_conteo(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_cola_conteo(uuid, text)
  TO service_role;

-- ─── +40 atómico ────────────────────────────────────────────────────────────
-- Devuelve lo mismo que traslados_reclamar: jsonb { sesion, cupo, en_uso, nuevas_unidades,
-- nuevos_renglones, partes_tocadas, cola_restante }.

CREATE OR REPLACE FUNCTION traslados_reclamar_extra(
  p_grupo         uuid,
  p_usuario       text,
  p_cupo_inicial  integer DEFAULT 120,
  p_cupo_extra    integer DEFAULT 40
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_grupo       traslados_grupos%ROWTYPE;
  v_activa      boolean;
  v_pendientes  integer;
  v_restantes   integer;
  v_resultado   jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));

  IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;

  IF p_usuario IS NULL OR btrim(p_usuario) = '' THEN
    RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO';
  END IF;

  SELECT * INTO v_grupo FROM traslados_grupos WHERE id = p_grupo;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TRASLADOS_GRUPO_NO_EXISTE';
  END IF;
  IF v_grupo.estado <> 'abierto' THEN
    RAISE EXCEPTION 'TRASLADOS_GRUPO_CERRADO';
  END IF;

  -- Misma búsqueda de sesión activa que traslados_reclamar (047).
  SELECT EXISTS (SELECT 1 FROM traslados_grupo_sesiones s
                  WHERE s.grupo_id = p_grupo
                    AND lower(s.usuario) = lower(btrim(p_usuario))
                    AND s.estado = 'activa')
    INTO v_activa;

  -- Guardas SOLO si ya hay sesión (el extra se suma sobre una sesión existente). Sin sesión
  -- (G1.5) se delega directo y manda la 047: sesión nueva con cupo inicial, o SESION_TERMINADA.
  IF v_activa THEN
    SELECT c.pendientes, c.restantes INTO v_pendientes, v_restantes
      FROM traslados_cola_conteo(p_grupo, p_usuario) c;

    -- Mismo orden que el pre-check de JS: primero pendientes, después cola vacía.
    IF v_pendientes > 0 THEN
      RAISE EXCEPTION 'TRASLADOS_CUPO_DISPONIBLE';
    END IF;
    IF v_restantes = 0 THEN
      RAISE EXCEPTION 'TRASLADOS_COLA_VACIA';
    END IF;
  END IF;

  -- Sesión (nueva o existente), SESION_TERMINADA y el cupo extra: lo hace la 047.
  v_resultado := traslados_reclamar(p_grupo, p_usuario, p_cupo_inicial, p_cupo_extra, true);

  -- Un +40 que no asigna nada no puede dejar el cupo sumado (se acumularía sin sentido):
  -- el RAISE deshace la transacción entera, incluido el UPDATE de cupo de la 047.
  IF v_activa AND COALESCE((v_resultado->>'nuevas_unidades')::integer, 0) = 0 THEN
    RAISE EXCEPTION 'TRASLADOS_COLA_VACIA';
  END IF;

  RETURN v_resultado;
END
$$;

REVOKE ALL ON FUNCTION traslados_reclamar_extra(uuid, text, integer, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION traslados_reclamar_extra(uuid, text, integer, integer)
  TO service_role;

-- ═══ S1b INSERTA AQUÍ (tabla traslados_cierre_fallos y traslados_registrar_fallo_cierre) ═══
-- Todo lo de la S1b va ANTES de la verificación y del NOTIFY; el NOTIFY es lo último del archivo.

-- ─── Verificación ───────────────────────────────────────────────────────────

SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar_extra', 'traslados_cola_conteo'))   AS funciones_esperadas_2,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'traslados_reclamar')            AS reclamar_sin_sobrecarga_esperada_1,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reclamar_extra', 'traslados_cola_conteo')
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                     AS ejecutables_por_anon_esperadas_0;

-- PostgREST cachea el esquema: sin esto supabase.rpc() puede responder PGRST202. La
-- notificación se entrega al confirmar la transacción.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- El backend vuelve solo al camino anterior al no encontrar la función.
--
-- DROP FUNCTION IF EXISTS traslados_reclamar_extra(uuid, text, integer, integer);
-- DROP FUNCTION IF EXISTS traslados_cola_conteo(uuid, text);
