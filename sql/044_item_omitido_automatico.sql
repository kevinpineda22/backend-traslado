-- ---------------------------------------------------------------------------
-- 044 — Ítem excluido de SIESA AUTOMÁTICAMENTE (motivo y origen de la marca)
-- ---------------------------------------------------------------------------
--
-- QUÉ RESUELVE
-- La migración 029 creó `siesa_omitido`: el admin saca a mano del plano de SIESA
-- el renglón que rompe la importación (ítem inactivado en el ERP, unidad de medida
-- que no existe, etc.). Mientras alguien no lo marcaba, UN renglón malo tumbaba el
-- traslado entero a `fallido`.
--
-- Ahora, si SIESA rechaza la SALIDA por un ítem concreto (registro 470 que NO es un
-- faltante de stock), el sistema lo marca solo con la misma `siesa_omitido`, reenvía
-- el resto en el mismo intento y deja constancia. El ítem sigue en el despacho:
-- recepción y auditoría lo cuentan; solo queda fuera de los documentos de SIESA
-- (salida y entrada).
--
-- QUÉ AGREGA
--   siesa_omitido_auto   true = lo excluyó el sistema (no una persona).
--   siesa_omitido_motivo el detalle que devolvió SIESA, con el código y la línea.
-- (`siesa_omitido_por` queda en 'sistema' y `siesa_omitido_at` con la hora.)
--
-- ORDEN DE DESPLIEGUE
-- Correr esta migración ANTES de desplegar el backend nuevo. El marcado manual
-- (PATCH /despachos/:id/items/siesa-omitido) ahora también escribe estas columnas,
-- y sin ellas fallaría. Si la exclusión automática no puede escribir, no rompe
-- nada: el despacho falla como antes.
--
-- Idempotente: se puede correr más de una vez.
-- ---------------------------------------------------------------------------

ALTER TABLE traslados_items
  ADD COLUMN IF NOT EXISTS siesa_omitido_motivo TEXT,
  ADD COLUMN IF NOT EXISTS siesa_omitido_auto   BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN traslados_items.siesa_omitido_motivo IS
  'Por que se excluyo de SIESA (detalle del rechazo). Solo lo llena la exclusion automatica.';
COMMENT ON COLUMN traslados_items.siesa_omitido_auto IS
  'true = lo excluyo el sistema tras un rechazo de SIESA por el item; false = marca manual del admin.';

-- Verificacion.
SELECT
  COUNT(*) FILTER (WHERE siesa_omitido)                          AS omitidos,
  COUNT(*) FILTER (WHERE siesa_omitido AND siesa_omitido_auto)   AS omitidos_auto,
  COUNT(*)                                                       AS items_totales
FROM traslados_items;
