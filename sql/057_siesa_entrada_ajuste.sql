-- =============================================================================
-- Migration 057: ajuste de inventario automático de la ENTRADA en tránsito
-- cuando SIESA la rechaza porque la BODEGA DESTINO tiene saldo negativo.
-- Ejecutar en el SQL Editor de Supabase (una sola vez), ANTES del deploy.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- La entrada en tránsito (clase 66) puede ser rechazada con un registro 470
-- ("Item sin cantidad disponible Faltante Inv.: -N") cuando la bodega destino
-- tiene saldo negativo del ítem y la entrada no alcanza a dejarlo en cero.
-- Caso real: despacho bf51e140, ítem 4460, bodega 00401.
--
-- El backend inserta las unidades faltantes en la bodega DESTINO con un ajuste de
-- entrada (mismo conector 250295 de la migración 009) y reintenta la entrada UNA
-- vez. Es un write al ERP: dos ajustes serían inventario fantasma duplicado.
--
-- Estado PROPIO, separado de siesa_ajuste_* (que es el de la SALIDA, en el origen):
-- un despacho puede necesitar un ajuste en cada cara.
--
--   siesa_entrada_ajuste_estado:
--     'incierto'→ se marcó ANTES del POST y no hay confirmación: el POST pudo
--                  crear el ajuste (timeout, caída del proceso). NUNCA se repite
--                  solo: hay que mirar en SIESA.
--     'hecho'   → el ajuste ya se importó. NUNCA se repite.
--     'fallido' → SIESA lo rechazó con respuesta (no creó nada); se puede reintentar.
--     NULL      → nunca hizo falta (el caso normal).
--
-- Sin esta migración el backend NO ajusta la entrada (falla cerrado): no habría
-- dónde registrar la idempotencia.
-- ---------------------------------------------------------------------------
ALTER TABLE traslados_despachos
  ADD COLUMN IF NOT EXISTS siesa_entrada_ajuste_estado   VARCHAR(12),
  ADD COLUMN IF NOT EXISTS siesa_entrada_ajuste_docto     TEXT,
  ADD COLUMN IF NOT EXISTS siesa_entrada_ajuste_at        TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS siesa_entrada_ajuste_payload   JSONB,
  ADD COLUMN IF NOT EXISTS siesa_entrada_ajuste_error     TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_despachos_siesa_entrada_ajuste_estado'
  ) THEN
    ALTER TABLE traslados_despachos
      ADD CONSTRAINT chk_despachos_siesa_entrada_ajuste_estado
      CHECK (siesa_entrada_ajuste_estado IS NULL OR siesa_entrada_ajuste_estado IN ('hecho', 'fallido', 'incierto'));
  END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';

-- Verificación: debe devolver las 5 columnas.
SELECT column_name, data_type
  FROM information_schema.columns
 WHERE table_name = 'traslados_despachos'
   AND column_name LIKE 'siesa_entrada_ajuste_%'
 ORDER BY column_name;
