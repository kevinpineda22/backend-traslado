-- ---------------------------------------------------------------------------
-- 063 — Fecha forzada de los documentos SIESA de un despacho
-- ---------------------------------------------------------------------------
--
-- Se aplica ENTERO, UNA vez, en el SQL Editor de Supabase. Es idempotente
-- (ADD COLUMN IF NOT EXISTS).
--
-- QUÉ HACE
-- Agrega `siesa_fecha_documento` (date, NULLABLE) a traslados_despachos.
--
--   - Si tiene valor, TODOS los documentos SIESA del despacho usan esa fecha:
--     salida (CTS), entrada (CTE), ajuste de salida y ajuste de entrada.
--   - Si es NULL (el caso normal), el comportamiento no cambia: salida y entrada
--     toman `updated_at` en hora Colombia y los ajustes toman la fecha de hoy.
--
-- POR QUÉ
-- `updated_at` lo reescribe el trigger `set_updated_at_despachos` en cada UPDATE
-- (incluidos los del propio pipeline de envío entre la salida y la entrada), así
-- que no hay forma de fijar la fecha de un documento que se reenvía. Esta columna
-- sí se puede fijar.
--
-- ORDEN DE DESPLIEGUE
-- El código lee la columna con `select("*")`: no falla si aún no existe (queda
-- undefined = comportamiento de siempre). Pero para usar la fecha forzada hay que
-- aplicar esta migración ANTES de cualquier UPDATE que la escriba (ej. 064).

ALTER TABLE traslados_despachos
  ADD COLUMN IF NOT EXISTS siesa_fecha_documento date;

COMMENT ON COLUMN traslados_despachos.siesa_fecha_documento IS
  'Fecha forzada (AAAAMMDD en el plano) de todos los documentos SIESA del despacho: salida, entrada y ajustes. NULL = fecha automática (updated_at en hora Colombia; hoy para los ajustes).';
