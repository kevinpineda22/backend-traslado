-- ---------------------------------------------------------------------------
-- 065 — «Crear segunda parte con pendientes»: amplía «Reprogramar» (059 / 060)
-- ---------------------------------------------------------------------------
--
-- ╔═══════════════════════════════════════════════════════════════════════════╗
-- ║  REQUIERE LA 059 Y LA 060 YA APLICADAS. Una guarda dentro de la           ║
-- ║  transacción ABORTA con un error claro si falta alguna. Se aplica ENTERO, ║
-- ║  una vez, en el SQL Editor de Supabase; después se corre                  ║
-- ║  sql/tests/065_reprogramar_pendientes_checks.sql (debe terminar en        ║
-- ║  "TODOS OK"). Es idempotente (se puede volver a aplicar).                 ║
-- ╚═══════════════════════════════════════════════════════════════════════════╝
--
-- QUÉ RESUELVE
-- «Reprogramar» (059 parte de grupo / 060 despacho suelto) solo copiaba renglones con motivo
-- 'cerrado_sin_recolectar'. Un despacho ya recolectado y enviado (p. ej. Auditado / Recibido) cuyo
-- faltante quedó como surtido parcial, inventario fantasma, en custodia o corta fecha no tenía cómo
-- generar una «segunda parte» con lo pendiente. Esta migración amplía el alcance SIN cambiar los
-- nombres de las funciones ni de los endpoints.
--
-- QUÉ CAMBIA
--   1. Las 4 funciones públicas ganan un último parámetro OPCIONAL `p_motivos text[] DEFAULT NULL`:
--        traslados_reprogramar_despacho_conteo(p_despacho, p_motivos)
--        traslados_reprogramar_despacho(p_despacho, p_admin, p_motivos)
--        traslados_reprogramar_parte_conteo(p_parte, p_motivos)
--        traslados_reprogramar_parte(p_parte, p_admin, p_motivos)
--      Se hace DROP de las firmas anteriores (uuid) / (uuid, text) y se crean las nuevas. NO se deja
--      conviviendo una sobrecarga: PostgREST responde PGRST203 (ambigua) si dos firmas aceptan los
--      mismos parámetros con nombre. Un llamador viejo que manda solo {p_despacho, p_admin} sigue
--      funcionando contra la firma nueva (el tercer parámetro tiene DEFAULT).
--   2. Helpers internos (no expuestos a anon / authenticated):
--        traslados_reprogramar_motivos_validos()       -> text[]
--        traslados_reprogramar_motivos_default()       -> text[]
--        traslados_reprogramar_resolver_motivos(text[]) -> text[]   (NULL = por defecto; valida)
--        traslados_reprogramar_cantidad(motivo, cantidad_admin, cantidad_despachador) -> numeric
--        traslados_reprogramar_um(unidad_medida) / traslados_reprogramar_factor(unidad_medida, factor)
--        traslados_reprogramar_elegibles(p_despacho, p_motivos) -> (item_id, motivo_item, cantidad_copia)
--      La elegibilidad vive en UNA sola función (`..._elegibles`): la vista previa, el bloqueo y la
--      creación la usan, así que no pueden divergir.
--
-- MOTIVOS (lista cerrada, espejo del CHECK chk_items_motivo de la 056)
--   Por defecto (marcados al abrir la vista previa):  'surtido_parcial', 'cerrado_sin_recolectar'
--   Opcionales (desmarcados, el admin los elige):     'inventario_inflado' (Inventario Fantasma),
--                                                     'en_custodia', 'corta_fecha_vencido',
--                                                     'sin_stock' (Agotado: el stock no existía)
--   Cualquier otro valor en p_motivos, o un arreglo vacío -> TRASLADOS_MOTIVOS_INVALIDOS (400).
--   p_motivos NULL = los de por defecto. Los motivos repetidos se ignoran.
--
-- REGLA DE ELEGIBILIDAD (única, en traslados_reprogramar_elegibles)
-- Un renglón es elegible si, a la vez:
--   · pertenece al despacho / parte pedido y su motivo está entre los motivos elegidos;
--   · reprogramado_en IS NULL (nunca se copió: idempotencia, no se copia dos veces);
--   · su despacho está inactivo = false y en un estado que depende del motivo (listas POSITIVAS):
--       - 'cerrado_sin_recolectar': 'Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado',
--         'Recibido_con_inconsistencia' (la de la 059 / 060: ese motivo bloquea el renglón, no se
--         puede completar si el original se reabre);
--       - cualquier OTRO motivo: solo 'Recolectado', 'En_recepcion', 'Auditado',
--         'Recibido_con_inconsistencia'. 'Pendiente_carga' queda fuera porque puede volver a
--         'En_recoleccion' (Despacho.model.js, TRANSICIONES: Pendiente_carga -> En_recoleccion): un
--         renglón con surtido parcial copiado a la segunda parte podría completarse en el original
--         reabierto y entregarse dos veces. Desde Recolectado en adelante no hay vuelta atrás.
--       Borrador, Creado, En_recoleccion y Rechazado quedan fuera en ambos casos;
--   · la cantidad a copiar es > 0 (ver abajo): un renglón sin faltante no se copia.
--
-- CANTIDAD A COPIAR (unidades: ver el bloque siguiente)
--   · motivo 'cerrado_sin_recolectar' -> cantidad_admin (comportamiento histórico: todo lo pedido).
--   · cualquier otro motivo elegible  -> GREATEST(cantidad_admin - COALESCE(cantidad_despachador, 0), 0)
--       - despachado 0 con motivo       -> todo lo pedido
--       - despachado parcial (< pedido) -> el REMANENTE (pedido - despachado)
--       - despachado >= pedido          -> 0 -> el renglón NO es elegible (no hay faltante)
--   Renglones con motivo NULL no son elegibles (no hay motivo que elegir ni que auditar), aunque
--   estén incompletos.
--
-- UNIDADES (verificado contra 002, 012 y despacho.service.js)
--   · cantidad_admin y cantidad_despachador están en la UNIDAD DEL RENGLÓN (unidad_medida / factor);
--     por eso se pueden restar entre sí y la diferencia queda en esa misma unidad. El «pedido» es
--     cantidad_admin (así lo compara efectosPostCierreRecoleccion: recogido < pedido).
--   · cantidad_auditor y diferencia están en UND (cantidad × factor). NO se usan ni se copian.
--   · El renglón nuevo conserva unidad_medida y factor del origen, normalizados con la misma regla
--     de normalizarUmFactor (src/config/unidadesForzadas.js): UM vacía o 'UND' -> ('UND', 1); un
--     empaque conocido (P6, P15, P25, P30) sin factor válido toma el canónico; si no, se respeta el
--     factor positivo y, sin factor válido, 1. Así una copia NUNCA hereda UND con factor 25 (bug
--     de la 062). Renglones del mismo (codigo_item, UM, factor) normalizados se fusionan sumando la
--     cantidad a copiar y `sugerido`; las presentaciones distintas se conservan separadas.
--
-- COPIA, NUNCA MOVER (igual que 059 / 060)
--   El despacho origen queda intacto salvo la marca reprogramado_en / reprogramado_at de los
--   renglones copiados. En particular NO se tocan sus flags SIESA (siesa_*): lo ya enviado a SIESA no
--   se reenvía ni se corrige. El despacho / parte nuevo nace 'Creado', sin dueño, con los campos
--   siesa_* en NULL, disponible_at / publicado_at = now(), parte_de = origen, y los renglones nuevos
--   nacen SIN TOCAR (sin motivo, conteos ni dueño).
--
-- VISTA PREVIA (GET): se conservan TODOS los campos anteriores (`renglones_origen`, `renglones`,
--   `muestra`, ... calculados sobre los motivos elegidos: por defecto si no se pasa p_motivos) y se
--   agregan:
--     motivos_seleccionados  text[]   los motivos con los que se calculó
--     motivos_por_defecto    text[]
--     elegibles_total        integer  renglones elegibles con CUALQUIER motivo
--     por_motivo             jsonb[]  [{motivo, renglones, por_defecto, seleccionado}] en orden fijo,
--                                     con los 6 motivos (renglones = 0 si no hay) para que la
--                                     pantalla pinte casillas. `renglones` cuenta renglones origen.
--   Cada elemento de `muestra` agrega `motivo`, `cantidad_despachador` y `cantidad` (la que se copia).
--   `cantidad_admin` de la muestra sigue siendo la original (compatibilidad).
--
-- SERIALIZACIÓN: sin cambios respecto de 059 / 060 (mismo orden de locks y lock_timeout = '5s').
--
-- ERRORES NUEVOS: TRASLADOS_MOTIVOS_INVALIDOS. Los demás son los de la 059 / 060.
--
-- ORDEN DE DESPLIEGUE: 065 (base) PRIMERO, luego backend, luego frontend.
--   · 065 antes que un backend viejo: compatible (firma nueva con DEFAULT; el backend viejo recibe
--     los campos de siempre).
--   · Backend nuevo SIN la 065: el backend solo manda p_motivos cuando el admin eligió motivos
--     explícitos; una llamada por defecto usa la firma vieja y sigue funcionando como antes (sin
--     desglose por motivo). Una llamada con motivos fallaría con 503 COLA_NO_DISPONIBLE (falla
--     cerrado, no escribe).
--
-- SEGURIDAD: SECURITY DEFINER + search_path fijo; EXECUTE solo para service_role. Una sola
-- transacción. La verificación va DESPUÉS del COMMIT.
-- ORDEN: ... -> 059 -> 060 -> 061 -> 062 -> 063 -> 064 -> 065.
-- ---------------------------------------------------------------------------

BEGIN;
SET LOCAL lock_timeout = '3s';

-- Guarda de instalación (dentro de la transacción: si falla no se aplica nada). Acepta la firma
-- anterior o la nueva de cada función, para que la migración sea re-aplicable.
DO $$
BEGIN
  IF (SELECT COUNT(*) FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'traslados_items'
         AND column_name IN ('reprogramado_en', 'reprogramado_at')) <> 2
     OR (SELECT COUNT(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'traslados_despachos'
            AND column_name IN ('reprogramado_por', 'reprogramado_at', 'parte_de', 'parte_num')) <> 4 THEN
    RAISE EXCEPTION '065 requiere la 059 (columnas reprogramado_* no existen)';
  END IF;
  IF to_regclass('public.traslados_grupos') IS NULL THEN
    RAISE EXCEPTION '065 requiere la 046 (traslados_grupos no existe)';
  END IF;
  IF to_regprocedure('traslados_reprogramar_parte(uuid, text)') IS NULL
     AND to_regprocedure('traslados_reprogramar_parte(uuid, text, text[])') IS NULL THEN
    RAISE EXCEPTION '065 requiere la 059 (traslados_reprogramar_parte no existe)';
  END IF;
  IF to_regprocedure('traslados_reprogramar_despacho(uuid, text)') IS NULL
     AND to_regprocedure('traslados_reprogramar_despacho(uuid, text, text[])') IS NULL THEN
    RAISE EXCEPTION '065 requiere la 060 (traslados_reprogramar_despacho no existe)';
  END IF;
END $$;

-- ─── 1. Se retiran las firmas anteriores (sin sobrecargas ambiguas en PostgREST) ──────────

DROP FUNCTION IF EXISTS traslados_reprogramar_despacho_conteo(uuid);
DROP FUNCTION IF EXISTS traslados_reprogramar_despacho(uuid, text);
DROP FUNCTION IF EXISTS traslados_reprogramar_parte_conteo(uuid);
DROP FUNCTION IF EXISTS traslados_reprogramar_parte(uuid, text);

-- ─── 2. Helpers ─────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reprogramar_motivos_validos()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT ARRAY['cerrado_sin_recolectar', 'surtido_parcial', 'sin_stock', 'inventario_inflado',
               'corta_fecha_vencido', 'en_custodia']::text[];
$$;

CREATE OR REPLACE FUNCTION traslados_reprogramar_motivos_default()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT ARRAY['surtido_parcial', 'cerrado_sin_recolectar']::text[];
$$;

-- NULL -> motivos por defecto. Si no, valida contra la lista cerrada (arreglo vacío o motivo
-- desconocido -> TRASLADOS_MOTIVOS_INVALIDOS) y devuelve el arreglo sin repetidos ni nulos.
CREATE OR REPLACE FUNCTION traslados_reprogramar_resolver_motivos(p_motivos text[])
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_limpio text[];
BEGIN
  IF p_motivos IS NULL THEN
    RETURN traslados_reprogramar_motivos_default();
  END IF;

  SELECT COALESCE(array_agg(DISTINCT btrim(m)), ARRAY[]::text[]) INTO v_limpio
    FROM unnest(p_motivos) AS m
   WHERE m IS NOT NULL;

  IF COALESCE(cardinality(v_limpio), 0) = 0
     OR EXISTS (SELECT 1 FROM unnest(v_limpio) AS x
                 WHERE NOT (x = ANY (traslados_reprogramar_motivos_validos()))) THEN
    RAISE EXCEPTION 'TRASLADOS_MOTIVOS_INVALIDOS';
  END IF;

  RETURN v_limpio;
END
$$;

-- Cantidad que se copia de un renglón (en la UNIDAD del renglón; ver el encabezado). 0 = no elegible.
CREATE OR REPLACE FUNCTION traslados_reprogramar_cantidad(
  p_motivo      text,
  p_admin       numeric,
  p_despachador numeric
) RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
           WHEN p_motivo = 'cerrado_sin_recolectar'
             THEN GREATEST(COALESCE(p_admin, 0), 0)
           WHEN p_motivo = ANY (traslados_reprogramar_motivos_validos())
             THEN GREATEST(COALESCE(p_admin, 0) - COALESCE(p_despachador, 0), 0)
           ELSE 0
         END;
$$;

-- (unidad_medida, factor) coherentes: mismas reglas que normalizarUmFactor (JS).
CREATE OR REPLACE FUNCTION traslados_reprogramar_um(p_um text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
           WHEN p_um IS NULL OR btrim(p_um) = '' OR upper(btrim(p_um)) = 'UND' THEN 'UND'
           ELSE p_um
         END;
$$;

CREATE OR REPLACE FUNCTION traslados_reprogramar_factor(p_um text, p_factor numeric)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE
           WHEN p_um IS NULL OR btrim(p_um) = '' OR upper(btrim(p_um)) = 'UND' THEN 1::numeric
           WHEN p_factor IS NOT NULL AND p_factor > 0 THEN p_factor
           WHEN upper(btrim(p_um)) = 'P6'  THEN 6::numeric
           WHEN upper(btrim(p_um)) = 'P15' THEN 15::numeric
           WHEN upper(btrim(p_um)) = 'P25' THEN 25::numeric
           WHEN upper(btrim(p_um)) = 'P30' THEN 30::numeric
           ELSE 1::numeric
         END;
$$;

-- ÚNICA definición de la elegibilidad. p_motivos NULL = cualquier motivo (para el desglose).
CREATE OR REPLACE FUNCTION traslados_reprogramar_elegibles(
  p_despacho uuid,
  p_motivos  text[] DEFAULT NULL
) RETURNS TABLE (item_id uuid, motivo_item text, cantidad_copia numeric)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT i.id,
         i.motivo::text,
         traslados_reprogramar_cantidad(i.motivo::text, i.cantidad_admin, i.cantidad_despachador)
    FROM traslados_items i
    JOIN traslados_despachos d ON d.id = i.despacho_id
   WHERE d.id = p_despacho
     AND i.reprogramado_en IS NULL
     AND d.inactivo IS NOT TRUE
     AND i.motivo IS NOT NULL
     AND (
           (i.motivo = 'cerrado_sin_recolectar'
            AND d.estado IN ('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia'))
        OR (i.motivo <> 'cerrado_sin_recolectar'
            AND d.estado IN ('Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia'))
         )
     AND (p_motivos IS NULL OR i.motivo::text = ANY (p_motivos))
     AND traslados_reprogramar_cantidad(i.motivo::text, i.cantidad_admin, i.cantidad_despachador) > 0;
$$;

-- ─── 3. Despacho suelto: vista previa (solo lectura) ────────────────────────

CREATE OR REPLACE FUNCTION traslados_reprogramar_despacho_conteo(
  p_despacho  uuid,
  p_motivos   text[] DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_src       traslados_despachos%ROWTYPE;
  v_motivos   text[];
  v_origen    integer;
  v_total     integer;
  v_renglones integer;
  v_muestra   jsonb;
  v_desglose  jsonb;
BEGIN
  IF p_despacho IS NULL THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_REQUERIDO'; END IF;
  v_motivos := traslados_reprogramar_resolver_motivos(p_motivos);

  SELECT * INTO v_src FROM traslados_despachos WHERE id = p_despacho;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_NO_EXISTE'; END IF;
  IF v_src.grupo_id IS NOT NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_EN_GRUPO'; END IF;

  SELECT COUNT(*) INTO v_origen FROM traslados_reprogramar_elegibles(p_despacho, v_motivos);
  SELECT COUNT(*) INTO v_total  FROM traslados_reprogramar_elegibles(p_despacho, NULL);

  SELECT COUNT(*) INTO v_renglones FROM (
    SELECT 1
      FROM traslados_reprogramar_elegibles(p_despacho, v_motivos) e
      JOIN traslados_items i ON i.id = e.item_id
     GROUP BY i.codigo_item, traslados_reprogramar_um(i.unidad_medida),
              traslados_reprogramar_factor(i.unidad_medida, i.factor)
  ) u;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'motivo', mv.motivo,
           'renglones', COALESCE(c.n, 0),
           'por_defecto', mv.motivo = ANY (traslados_reprogramar_motivos_default()),
           'seleccionado', mv.motivo = ANY (v_motivos)) ORDER BY mv.ord), '[]'::jsonb)
    INTO v_desglose
    FROM unnest(traslados_reprogramar_motivos_validos()) WITH ORDINALITY AS mv(motivo, ord)
    LEFT JOIN (SELECT e.motivo_item, COUNT(*) AS n
                 FROM traslados_reprogramar_elegibles(p_despacho, NULL) e
                GROUP BY e.motivo_item) c ON c.motivo_item = mv.motivo;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'codigo_item', m.codigo_item, 'descripcion', m.descripcion,
           'unidad_medida', m.unidad_medida, 'cantidad_admin', m.cantidad_admin,
           'cantidad_despachador', m.cantidad_despachador, 'cantidad', m.cantidad_copia,
           'motivo', m.motivo)
           ORDER BY m.codigo_item, m.id), '[]'::jsonb)
    INTO v_muestra
    FROM (
      SELECT i.id, i.codigo_item, i.descripcion, i.unidad_medida, i.cantidad_admin,
             i.cantidad_despachador, i.motivo, e.cantidad_copia
        FROM traslados_reprogramar_elegibles(p_despacho, v_motivos) e
        JOIN traslados_items i ON i.id = e.item_id
       ORDER BY i.codigo_item, i.id
       LIMIT 20
    ) m;

  RETURN jsonb_build_object(
    'despacho_id', p_despacho,
    'despacho_origen_id', p_despacho,
    'estado', v_src.estado,
    'flujo', v_src.flujo,
    'origen', v_src.origen,
    'destino', v_src.destino,
    'renglones_origen', v_origen,
    'renglones', v_renglones,
    'muestra', v_muestra,
    'motivos_seleccionados', to_jsonb(v_motivos),
    'motivos_por_defecto', to_jsonb(traslados_reprogramar_motivos_default()),
    'elegibles_total', v_total,
    'por_motivo', v_desglose
  );
END
$$;

-- ─── 4. Despacho suelto: crear la segunda parte ─────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reprogramar_despacho(
  p_despacho  uuid,
  p_admin     text,
  p_motivos   text[] DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_src       traslados_despachos%ROWTYPE;
  v_nuevo     traslados_despachos%ROWTYPE;
  v_motivos   text[];
  v_origen    integer;
  v_creados   integer;
  v_marcados  integer;
  v_ahora     timestamptz;
  v_parte_num integer;
BEGIN
  IF p_despacho IS NULL THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_REQUERIDO'; END IF;
  IF p_admin IS NULL OR btrim(p_admin) = '' THEN RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO'; END IF;
  v_motivos := traslados_reprogramar_resolver_motivos(p_motivos);

  -- (1) lock advisory del despacho origen (el mismo que cerrar), (2) su fila, (3) renglones por id.
  PERFORM pg_advisory_xact_lock(hashtext('traslados_despacho:' || p_despacho));

  SELECT * INTO v_src FROM traslados_despachos WHERE id = p_despacho FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_DESPACHO_NO_EXISTE'; END IF;
  IF v_src.grupo_id IS NOT NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_EN_GRUPO'; END IF;

  PERFORM i.id
    FROM traslados_items i
    JOIN traslados_reprogramar_elegibles(p_despacho, v_motivos) e ON e.item_id = i.id
   ORDER BY i.id
     FOR UPDATE OF i;

  SELECT COUNT(*) INTO v_origen FROM traslados_reprogramar_elegibles(p_despacho, v_motivos);

  -- Sin elegibles (o un segundo clic): no se crea nada.
  IF v_origen = 0 THEN RAISE EXCEPTION 'TRASLADOS_NADA_QUE_REPROGRAMAR'; END IF;

  v_ahora := clock_timestamp();

  -- parte_num = mayor de la cadena (origen, sus hijos y, si es hijo, su raíz y hermanos) + 1.
  SELECT COALESCE(MAX(COALESCE(x.parte_num, 1)), 1) + 1 INTO v_parte_num
    FROM traslados_despachos x
   WHERE x.id = p_despacho OR x.parte_de = p_despacho
      OR (v_src.parte_de IS NOT NULL AND (x.id = v_src.parte_de OR x.parte_de = v_src.parte_de));

  INSERT INTO traslados_despachos (
    flujo, origen, destino, criterios, admin_id, despachador_id,
    estado, disponible_at, publicado_at, parte_de, parte_num, grupo_id,
    reprogramado_por, reprogramado_at
  ) VALUES (
    COALESCE(v_src.flujo, 'general'), v_src.origen, v_src.destino,
    v_src.criterios, v_src.admin_id, NULL,
    'Creado', now(), now(), p_despacho, v_parte_num, NULL,
    btrim(p_admin), v_ahora
  )
  RETURNING * INTO v_nuevo;

  -- COPIA limpia: identidad + foto del catálogo; cantidad_admin = cantidad a copiar (en la unidad del
  -- renglón); (unidad_medida, factor) normalizados. Iguales se fusionan sumando.
  WITH elegibles AS (
    SELECT i.*,
           e.cantidad_copia,
           traslados_reprogramar_um(i.unidad_medida) AS um_n,
           traslados_reprogramar_factor(i.unidad_medida, i.factor) AS factor_n
      FROM traslados_reprogramar_elegibles(p_despacho, v_motivos) e
      JOIN traslados_items i ON i.id = e.item_id
  ), agrupados AS (
    SELECT e.*,
           SUM(e.cantidad_copia) OVER w AS total_admin,
           SUM(e.sugerido) OVER w AS total_sugerido,
           ROW_NUMBER() OVER (w ORDER BY e.id) AS rn
      FROM elegibles e
    WINDOW w AS (PARTITION BY e.codigo_item, e.um_n, e.factor_n)
  )
  INSERT INTO traslados_items (
    despacho_id, codigo_item, descripcion, unidad_medida, factor, rotacion, grupo, categoria,
    stock_origen, stock_destino, consumo_destino, stock_seguridad, sugerido, peso_unitario,
    clase, bucket, cantidad_admin
  )
  SELECT v_nuevo.id, a.codigo_item, a.descripcion, a.um_n, a.factor_n, a.rotacion, a.grupo, a.categoria,
         a.stock_origen, a.stock_destino, a.consumo_destino, a.stock_seguridad, a.total_sugerido, a.peso_unitario,
         a.clase, a.bucket, a.total_admin
    FROM agrupados a
   WHERE a.rn = 1;
  GET DIAGNOSTICS v_creados = ROW_COUNT;

  -- Marca los orígenes: nunca se copian de nuevo (idempotencia).
  UPDATE traslados_items i
     SET reprogramado_en = v_nuevo.id,
         reprogramado_at = v_ahora
    FROM traslados_reprogramar_elegibles(p_despacho, v_motivos) e
   WHERE e.item_id = i.id;
  GET DIAGNOSTICS v_marcados = ROW_COUNT;

  -- Los renglones están bloqueados: si no coincide, algo cambió por fuera del lock. Se deshace todo.
  IF v_creados = 0 OR v_marcados <> v_origen THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

  RETURN jsonb_build_object(
    'despacho_id', v_nuevo.id,
    'despacho_origen_id', p_despacho,
    'parte_num_bd', v_nuevo.parte_num,
    'renglones', v_creados,
    'renglones_origen', v_origen,
    'motivos', to_jsonb(v_motivos)
  );
END
$$;

-- ─── 5. Parte de grupo: vista previa (solo lectura) ─────────────────────────

CREATE OR REPLACE FUNCTION traslados_reprogramar_parte_conteo(
  p_parte    uuid,
  p_motivos  text[] DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_src       traslados_despachos%ROWTYPE;
  v_gsrc      traslados_grupos%ROWTYPE;
  v_motivos   text[];
  v_dest      uuid;
  v_origen    integer;
  v_total     integer;
  v_renglones integer;
  v_dups      integer;
  v_muestra   jsonb;
  v_desglose  jsonb;
BEGIN
  IF p_parte IS NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_REQUERIDA'; END IF;
  v_motivos := traslados_reprogramar_resolver_motivos(p_motivos);

  SELECT * INTO v_src FROM traslados_despachos WHERE id = p_parte;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;
  IF v_src.grupo_id IS NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_SIN_GRUPO'; END IF;
  SELECT * INTO v_gsrc FROM traslados_grupos WHERE id = v_src.grupo_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_SIN_GRUPO'; END IF;

  -- Grupo destino: el propio si está abierto; si no, el abierto de la ruta; si no, se reabre el propio.
  IF v_gsrc.estado = 'abierto' THEN
    v_dest := v_gsrc.id;
  ELSE
    SELECT g.id INTO v_dest FROM traslados_grupos g
     WHERE g.id <> v_gsrc.id AND g.estado = 'abierto'
       AND g.origen = v_gsrc.origen AND g.destino = v_gsrc.destino;
    IF v_dest IS NULL THEN v_dest := v_gsrc.id; END IF;
  END IF;

  SELECT COUNT(*) INTO v_origen FROM traslados_reprogramar_elegibles(p_parte, v_motivos);
  SELECT COUNT(*) INTO v_total  FROM traslados_reprogramar_elegibles(p_parte, NULL);

  SELECT COUNT(*) INTO v_renglones FROM (
    SELECT 1
      FROM traslados_reprogramar_elegibles(p_parte, v_motivos) e
      JOIN traslados_items i ON i.id = e.item_id
     GROUP BY i.codigo_item, traslados_reprogramar_um(i.unidad_medida),
              traslados_reprogramar_factor(i.unidad_medida, i.factor)
  ) u;

  SELECT COUNT(DISTINCT i.codigo_item) INTO v_dups
    FROM traslados_reprogramar_elegibles(p_parte, v_motivos) e
    JOIN traslados_items i ON i.id = e.item_id
   WHERE EXISTS (SELECT 1 FROM traslados_items x
                   JOIN traslados_despachos dx ON dx.id = x.despacho_id
                  WHERE dx.grupo_id = v_dest AND dx.estado IN ('Creado', 'En_recoleccion')
                    AND dx.inactivo IS NOT TRUE AND x.codigo_item = i.codigo_item);

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'motivo', mv.motivo,
           'renglones', COALESCE(c.n, 0),
           'por_defecto', mv.motivo = ANY (traslados_reprogramar_motivos_default()),
           'seleccionado', mv.motivo = ANY (v_motivos)) ORDER BY mv.ord), '[]'::jsonb)
    INTO v_desglose
    FROM unnest(traslados_reprogramar_motivos_validos()) WITH ORDINALITY AS mv(motivo, ord)
    LEFT JOIN (SELECT e.motivo_item, COUNT(*) AS n
                 FROM traslados_reprogramar_elegibles(p_parte, NULL) e
                GROUP BY e.motivo_item) c ON c.motivo_item = mv.motivo;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'codigo_item', m.codigo_item, 'descripcion', m.descripcion,
           'unidad_medida', m.unidad_medida, 'cantidad_admin', m.cantidad_admin,
           'cantidad_despachador', m.cantidad_despachador, 'cantidad', m.cantidad_copia,
           'motivo', m.motivo,
           'ya_en_destino', m.ya_en_destino) ORDER BY m.codigo_item, m.id), '[]'::jsonb)
    INTO v_muestra
    FROM (
      SELECT i.id, i.codigo_item, i.descripcion, i.unidad_medida, i.cantidad_admin,
             i.cantidad_despachador, i.motivo, e.cantidad_copia,
             EXISTS (SELECT 1 FROM traslados_items x
                       JOIN traslados_despachos dx ON dx.id = x.despacho_id
                      WHERE dx.grupo_id = v_dest AND dx.estado IN ('Creado', 'En_recoleccion')
                        AND dx.inactivo IS NOT TRUE AND x.codigo_item = i.codigo_item) AS ya_en_destino
        FROM traslados_reprogramar_elegibles(p_parte, v_motivos) e
        JOIN traslados_items i ON i.id = e.item_id
       ORDER BY i.codigo_item, i.id
       LIMIT 20
    ) m;

  RETURN jsonb_build_object(
    'parte_id', p_parte,
    'parte_num_bd', v_src.parte_num,
    'parte_origen_id', p_parte,
    'parte_estado', v_src.estado,
    'grupo_origen_id', v_gsrc.id,
    'grupo_destino_id', v_dest,
    'mismo_grupo', v_dest = v_gsrc.id,
    'reabre_grupo', v_dest = v_gsrc.id AND v_gsrc.estado <> 'abierto',
    'renglones_origen', v_origen,
    'renglones', v_renglones,
    'duplicados_en_destino', v_dups,
    'muestra', v_muestra,
    'motivos_seleccionados', to_jsonb(v_motivos),
    'motivos_por_defecto', to_jsonb(traslados_reprogramar_motivos_default()),
    'elegibles_total', v_total,
    'por_motivo', v_desglose
  );
END
$$;

-- ─── 6. Parte de grupo: crear la parte nueva ────────────────────────────────

CREATE OR REPLACE FUNCTION traslados_reprogramar_parte(
  p_parte    uuid,
  p_admin    text,
  p_motivos  text[] DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET lock_timeout = '5s'
AS $$
DECLARE
  v_src       traslados_despachos%ROWTYPE;
  v_gsrc      traslados_grupos%ROWTYPE;
  v_gdst      traslados_grupos%ROWTYPE;
  v_nueva     traslados_despachos%ROWTYPE;
  v_motivos   text[];
  v_grupo_id  uuid;
  v_origen    integer;
  v_creados   integer;
  v_marcados  integer;
  v_reabierto boolean := false;
  v_ahora     timestamptz;
BEGIN
  IF p_parte IS NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_REQUERIDA'; END IF;
  IF p_admin IS NULL OR btrim(p_admin) = '' THEN RAISE EXCEPTION 'TRASLADOS_USUARIO_VACIO'; END IF;
  v_motivos := traslados_reprogramar_resolver_motivos(p_motivos);

  -- Lectura sin lock solo para conocer el grupo origen (se relee con lock más abajo).
  SELECT grupo_id INTO v_grupo_id FROM traslados_despachos WHERE id = p_parte;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;
  IF v_grupo_id IS NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_SIN_GRUPO'; END IF;

  -- (1) lock advisory del grupo ORIGEN, (2) su fila, (3) la fila de la parte origen.
  PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || v_grupo_id));
  SELECT * INTO v_gsrc FROM traslados_grupos WHERE id = v_grupo_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_SIN_GRUPO'; END IF;
  SELECT * INTO v_src FROM traslados_despachos WHERE id = p_parte FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;
  IF v_src.grupo_id IS DISTINCT FROM v_grupo_id THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

  -- (4) Grupo destino: el propio si está abierto; si no, el abierto de la ruta (otro lock, siempre
  -- DESPUÉS del origen); si no hay, se reabre el propio (más abajo).
  IF v_gsrc.estado = 'abierto' THEN
    v_gdst := v_gsrc;
  ELSE
    SELECT * INTO v_gdst FROM traslados_grupos g
     WHERE g.id <> v_gsrc.id AND g.estado = 'abierto'
       AND g.origen = v_gsrc.origen AND g.destino = v_gsrc.destino;
    IF FOUND THEN
      PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || v_gdst.id));
      SELECT * INTO v_gdst FROM traslados_grupos g WHERE g.id = v_gdst.id FOR UPDATE;
      -- Re-verificación bajo el lock: si se cerró mientras esperábamos, se aborta (reintentar es seguro).
      IF v_gdst.estado <> 'abierto' THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;
    ELSE
      v_gdst := v_gsrc;
    END IF;
  END IF;

  -- (5) Renglones elegibles de la parte, bloqueados en orden de id.
  PERFORM i.id
    FROM traslados_items i
    JOIN traslados_reprogramar_elegibles(p_parte, v_motivos) e ON e.item_id = i.id
   ORDER BY i.id
     FOR UPDATE OF i;

  SELECT COUNT(*) INTO v_origen FROM traslados_reprogramar_elegibles(p_parte, v_motivos);

  -- Sin elegibles (o un segundo clic): no se reabre ni se crea nada.
  IF v_origen = 0 THEN RAISE EXCEPTION 'TRASLADOS_NADA_QUE_REPROGRAMAR'; END IF;

  -- Sin otro grupo abierto en la ruta: se reabre el grupo origen (un solo abierto por ruta).
  IF v_gdst.estado <> 'abierto' THEN
    BEGIN
      UPDATE traslados_grupos SET estado = 'abierto', cerrado_at = NULL WHERE id = v_gdst.id;
    EXCEPTION WHEN unique_violation THEN
      -- Otro admin abrió un grupo en la misma ruta entre la búsqueda y la reapertura (23505).
      RAISE EXCEPTION 'TRASLADOS_GRUPO_REABRIR_CONFLICTO';
    END;
    v_reabierto := true;
  END IF;

  v_ahora := clock_timestamp();

  INSERT INTO traslados_despachos (
    flujo, origen, destino, criterios, admin_id, despachador_id,
    estado, disponible_at, publicado_at, parte_de, parte_num, grupo_id,
    reprogramado_por, reprogramado_at
  ) VALUES (
    COALESCE(v_gdst.flujo, v_src.flujo, 'llano'), v_gdst.origen, v_gdst.destino,
    v_src.criterios, v_src.admin_id, NULL,
    'Creado', now(), now(), p_parte,
    (SELECT COALESCE(MAX(COALESCE(x.parte_num, 1)), 1) + 1 FROM traslados_despachos x WHERE x.grupo_id = v_gdst.id),
    v_gdst.id,
    btrim(p_admin), v_ahora
  )
  RETURNING * INTO v_nueva;

  -- COPIA limpia (misma que el despacho suelto): cantidad_admin = cantidad a copiar en la unidad del
  -- renglón; (unidad_medida, factor) normalizados; iguales se fusionan sumando.
  WITH elegibles AS (
    SELECT i.*,
           e.cantidad_copia,
           traslados_reprogramar_um(i.unidad_medida) AS um_n,
           traslados_reprogramar_factor(i.unidad_medida, i.factor) AS factor_n
      FROM traslados_reprogramar_elegibles(p_parte, v_motivos) e
      JOIN traslados_items i ON i.id = e.item_id
  ), agrupados AS (
    SELECT e.*,
           SUM(e.cantidad_copia) OVER w AS total_admin,
           SUM(e.sugerido) OVER w AS total_sugerido,
           ROW_NUMBER() OVER (w ORDER BY e.id) AS rn
      FROM elegibles e
    WINDOW w AS (PARTITION BY e.codigo_item, e.um_n, e.factor_n)
  )
  INSERT INTO traslados_items (
    despacho_id, codigo_item, descripcion, unidad_medida, factor, rotacion, grupo, categoria,
    stock_origen, stock_destino, consumo_destino, stock_seguridad, sugerido, peso_unitario,
    clase, bucket, cantidad_admin
  )
  SELECT v_nueva.id, a.codigo_item, a.descripcion, a.um_n, a.factor_n, a.rotacion, a.grupo, a.categoria,
         a.stock_origen, a.stock_destino, a.consumo_destino, a.stock_seguridad, a.total_sugerido, a.peso_unitario,
         a.clase, a.bucket, a.total_admin
    FROM agrupados a
   WHERE a.rn = 1;
  GET DIAGNOSTICS v_creados = ROW_COUNT;

  -- Marca los orígenes: nunca se copian de nuevo (idempotencia).
  UPDATE traslados_items i
     SET reprogramado_en = v_nueva.id,
         reprogramado_at = v_ahora
    FROM traslados_reprogramar_elegibles(p_parte, v_motivos) e
   WHERE e.item_id = i.id;
  GET DIAGNOSTICS v_marcados = ROW_COUNT;

  -- Los renglones están bloqueados: si no coincide, algo cambió por fuera del lock. Se deshace todo.
  IF v_creados = 0 OR v_marcados <> v_origen THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;

  RETURN jsonb_build_object(
    'despacho_id', v_nueva.id,
    'parte_num_bd', v_nueva.parte_num,
    'grupo_destino_id', v_gdst.id,
    'grupo_origen_id', v_gsrc.id,
    'mismo_grupo', v_gdst.id = v_gsrc.id,
    'grupo_reabierto', v_reabierto,
    'parte_origen_id', p_parte,
    'parte_origen_num_bd', v_src.parte_num,
    'renglones', v_creados,
    'renglones_origen', v_origen,
    'motivos', to_jsonb(v_motivos)
  );
END
$$;

-- ─── 7. Permisos ────────────────────────────────────────────────────────────

REVOKE ALL ON FUNCTION traslados_reprogramar_despacho_conteo(uuid, text[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_despacho(uuid, text, text[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_parte_conteo(uuid, text[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_parte(uuid, text, text[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_motivos_validos()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_motivos_default()
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_resolver_motivos(text[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_cantidad(text, numeric, numeric)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_um(text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_factor(text, numeric)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION traslados_reprogramar_elegibles(uuid, text[])
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION traslados_reprogramar_despacho_conteo(uuid, text[])        TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reprogramar_despacho(uuid, text, text[])         TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reprogramar_parte_conteo(uuid, text[])           TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reprogramar_parte(uuid, text, text[])            TO service_role;
-- Los helpers los invocan las funciones SECURITY DEFINER (corren como el dueño): no necesitan GRANT.
-- Se concede a service_role solo para poder inspeccionarlos desde el SQL Editor / pruebas.
GRANT EXECUTE ON FUNCTION traslados_reprogramar_elegibles(uuid, text[])              TO service_role;
GRANT EXECUTE ON FUNCTION traslados_reprogramar_cantidad(text, numeric, numeric)     TO service_role;

-- PostgREST cachea el esquema: sin esto supabase.rpc() puede responder PGRST202. La notificación
-- se entrega al confirmar la transacción.
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ─── Verificación (después del COMMIT: es la sentencia cuyo resultado muestra el Editor) ───
-- Esperado: publicas_esperadas_4 = 4 · helpers_esperados_7 = 7 · ejecutables_por_anon_esperadas_0 = 0 ·
-- firmas_viejas_esperadas_0 = 0

SELECT
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reprogramar_despacho', 'traslados_reprogramar_despacho_conteo',
                        'traslados_reprogramar_parte', 'traslados_reprogramar_parte_conteo'))   AS publicas_esperadas_4,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reprogramar_motivos_validos', 'traslados_reprogramar_motivos_default',
                        'traslados_reprogramar_resolver_motivos', 'traslados_reprogramar_cantidad',
                        'traslados_reprogramar_um', 'traslados_reprogramar_factor',
                        'traslados_reprogramar_elegibles'))                                      AS helpers_esperados_7,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname LIKE 'traslados_reprogramar_%'
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))                                      AS ejecutables_por_anon_esperadas_0,
  (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname IN ('traslados_reprogramar_despacho', 'traslados_reprogramar_despacho_conteo',
                        'traslados_reprogramar_parte', 'traslados_reprogramar_parte_conteo')
      AND p.pronargs < CASE WHEN p.proname LIKE '%_conteo' THEN 2 ELSE 3 END)                   AS firmas_viejas_esperadas_0;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- Los despachos creados y los renglones marcados quedan como están (datos normales). Para volver al
-- comportamiento anterior: borrar las firmas nuevas y reaplicar la 059 y la 060.
--
-- DROP FUNCTION IF EXISTS traslados_reprogramar_despacho_conteo(uuid, text[]);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_despacho(uuid, text, text[]);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_parte_conteo(uuid, text[]);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_parte(uuid, text, text[]);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_elegibles(uuid, text[]);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_cantidad(text, numeric, numeric);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_factor(text, numeric);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_um(text);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_resolver_motivos(text[]);
-- DROP FUNCTION IF EXISTS traslados_reprogramar_motivos_default();
-- DROP FUNCTION IF EXISTS traslados_reprogramar_motivos_validos();
-- (y luego reaplicar sql/059_reprogramar_parte.sql y sql/060_cerrar_reprogramar_despacho.sql)
