-- ---------------------------------------------------------------------------
-- 062 — Corrección de datos: factor 25 con UM 'UND' en el despacho 96a931c0
-- ---------------------------------------------------------------------------
--
-- Se aplica ENTERO, UNA vez, en el SQL Editor de Supabase. Es idempotente: si se
-- vuelve a correr no encuentra filas y no hace nada.
--
-- QUÉ PASÓ
-- En el despacho 96a931c0-9361-4996-9195-1cf712a875c7 se agregaron 4 productos
-- desde el Monitor ("Agregar producto" en edición): 185325, 1222, 1210 y 1199
-- (arroces de 500 g, forzados a P25). El front mezcló la UM (`unidad_medida` =
-- 'UND') con el factor de `unidadesDetalle[0]` (25) y se guardaron como UND con
-- factor 25. El despachador contó 100 bultos; la salida a SIESA envió
-- cantidad_despachador x factor = 2500, y el auditor quedó con 2500 guardado
-- aunque en pantalla veía 100.
--
-- QUÉ HACE
--   1. factor = 1 en esos 4 renglones (UND siempre es factor 1).
--   2. cantidad_auditor = 100 solo donde estaba en 2500 y el despachador contó 100.
--   3. diferencia = cantidad_auditor - (cantidad_despachador x factor), la misma
--      fórmula de la 012 (con factor 1 y auditor 100 queda en 0). Solo se recalcula
--      en renglones ya auditados: si el auditor no contó, diferencia sigue en NULL.
--
-- QUÉ NO HACE
--   No toca columnas siesa_* del despacho: SIESA se corrige a mano por negocio.
--   No toca ningún otro renglón ni despacho.
--
-- GUARDA: la primera corrida debe encontrar EXACTAMENTE 4 renglones. Si encuentra
-- otra cantidad distinta de 0, aborta sin escribir nada.
-- ---------------------------------------------------------------------------

BEGIN;

DO $$
DECLARE
  v_despacho  CONSTANT text   := '96a931c0-9361-4996-9195-1cf712a875c7';
  v_codigos   CONSTANT text[] := ARRAY['185325', '1222', '1210', '1199'];
  v_candidatos integer;
  v_actualizados integer;
BEGIN
  SELECT count(*) INTO v_candidatos
    FROM traslados_items i
   WHERE i.despacho_id::text = v_despacho
     AND i.codigo_item::text = ANY (v_codigos)
     AND i.unidad_medida = 'UND'
     AND i.factor = 25;

  IF v_candidatos = 0 THEN
    RAISE NOTICE '062: nada que corregir (ya aplicada o los renglones no coinciden). No se escribe nada.';
    RETURN;
  END IF;

  IF v_candidatos <> 4 THEN
    RAISE EXCEPTION '062: se esperaban exactamente 4 renglones (UND con factor 25) y hay %. Se aborta sin escribir.', v_candidatos;
  END IF;

  UPDATE traslados_items i
     SET factor = 1,
         cantidad_auditor = CASE
           WHEN i.cantidad_auditor = 2500 AND i.cantidad_despachador = 100 THEN 100
           ELSE i.cantidad_auditor
         END,
         updated_at = now()
   WHERE i.despacho_id::text = v_despacho
     AND i.codigo_item::text = ANY (v_codigos)
     AND i.unidad_medida = 'UND'
     AND i.factor = 25;

  GET DIAGNOSTICS v_actualizados = ROW_COUNT;
  IF v_actualizados <> 4 THEN
    RAISE EXCEPTION '062: se actualizaron % renglones y se esperaban 4. Se revierte.', v_actualizados;
  END IF;

  -- diferencia derivada de las mismas columnas (ver 012): solo renglones auditados.
  UPDATE traslados_items i
     SET diferencia = i.cantidad_auditor
           - (COALESCE(i.cantidad_despachador, 0) * COALESCE(NULLIF(i.factor, 0), 1))
   WHERE i.despacho_id::text = v_despacho
     AND i.codigo_item::text = ANY (v_codigos)
     AND i.unidad_medida = 'UND'
     AND i.factor = 1
     AND i.cantidad_auditor IS NOT NULL
     AND i.diferencia IS DISTINCT FROM (
           i.cantidad_auditor
           - (COALESCE(i.cantidad_despachador, 0) * COALESCE(NULLIF(i.factor, 0), 1))
         );

  RAISE NOTICE '062: % renglones corregidos (factor 25 -> 1).', v_actualizados;
END
$$;

COMMIT;

-- ---------------------------------------------------------------------------
-- DIAGNÓSTICO (solo lectura): otros renglones con UM 'UND' y factor > 1.
-- Lo esperado es que no devuelva filas. Si devuelve alguna, revisarla a mano:
-- este script NO las corrige.
-- ---------------------------------------------------------------------------
SELECT i.id, i.despacho_id, i.codigo_item, i.factor, i.created_at
  FROM traslados_items i
 WHERE upper(i.unidad_medida) = 'UND'
   AND i.factor > 1
 ORDER BY i.created_at DESC;
