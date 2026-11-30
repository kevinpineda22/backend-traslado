-- ---------------------------------------------------------------------------
-- 045 — Priorización de Llano: foto de clase/bucket por ítem y revisión de buckets
-- ---------------------------------------------------------------------------
--
-- QUÉ RESUELVE
-- La priorización segmentada de Llano (clave `priorizacion` de traslados_config)
-- ordena los productos en 9 buckets de urgencia (1 = lo más urgente de reponer).
-- Hoy el bucket solo existe en la pantalla del admin: apenas se publica el despacho
-- se pierde. Dos consecuencias:
--   1. No hay forma de saber, un mes después, por qué un ítem salió en ese traslado
--      ni en qué bucket estaba (la alerta de capacidad lo va a necesitar).
--   2. No hay registro de CUÁNDO el admin revisó cada bucket por última vez, que es
--      lo que dispara el aviso de rotación ("hace más de 8 días que no revisás el
--      bucket 3").
--
-- QUÉ AGREGA
--   traslados_items.clase    clase A/B/C/ninguno que tenía el ítem al publicar.
--   traslados_items.bucket   bucket 1..9 que tenía al publicar.
--   traslados_revision_buckets
--                            una fila por (publicación, bucket): cuántos productos
--                            del bucket había (universo), cuántos se publicaron y si
--                            eso alcanza para darlo por "revisado" (>= umbralRevision).
--
-- LO QUE NO HACE FALTA AGREGAR
-- `stock_destino` (inventario del destino), `consumo_destino` y `stock_seguridad` ya
-- son columnas de traslados_items desde la 002 y el panel ya las llena en cada ítem.
-- La foto de Llano usa esas mismas columnas: no hay backfill que correr. Los despachos
-- anteriores simplemente no tienen clase/bucket (NULL) y la alerta de capacidad los
-- ignora.
--
-- COMPATIBILIDAD (todo es ADITIVO)
--   · Columnas NULLables sin default: el backend desplegado hoy no las conoce y sigue
--     funcionando igual (nunca las selecciona ni las inserta).
--   · Tabla nueva: nada existente la referencia.
--   · Con la bandera `priorizacion.activa` en false, el backend nuevo tampoco las toca.
--
-- ORDEN DE DESPLIEGUE
-- Correr esta migración ANTES de encender la bandera `priorizacion.activa`. Con la
-- bandera apagada el backend nuevo no lee ni escribe nada de esto. Con la bandera
-- encendida y SIN esta migración, publicar un despacho de Llano falla (columnas
-- inexistentes) y el aviso de rotación responde vacío.
--
-- `grupo_id` queda sin FK a propósito: la tabla de grupos llega en la 046. Esa
-- migración puede agregar la FK con un ALTER.
--
-- IDEMPOTENTE: se puede correr más de una vez.
--
-- Correr en el SQL Editor de Supabase.
-- ---------------------------------------------------------------------------

-- ─── Foto por ítem ──────────────────────────────────────────────────────────

ALTER TABLE traslados_items
  ADD COLUMN IF NOT EXISTS clase  TEXT,
  ADD COLUMN IF NOT EXISTS bucket SMALLINT;

-- El CHECK se agrega aparte porque `ADD CONSTRAINT IF NOT EXISTS` no existe en
-- Postgres: se pregunta por el catálogo para que la migración siga siendo idempotente.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_items_bucket_1_9'
  ) THEN
    ALTER TABLE traslados_items
      ADD CONSTRAINT chk_items_bucket_1_9 CHECK (bucket IS NULL OR bucket BETWEEN 1 AND 9);
  END IF;
END $$;

COMMENT ON COLUMN traslados_items.clase IS
  'Clase A/B/C/ninguno del ítem al publicar (solo Llano con priorizacion activa). NULL = no se tomó foto.';
COMMENT ON COLUMN traslados_items.bucket IS
  'Bucket de prioridad 1..9 al publicar (1 = más urgente). Solo Llano con priorizacion activa. NULL = no se tomó foto.';

-- ─── Revisión de buckets ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS traslados_revision_buckets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Bodega SIESA de la sede (hoy solo Llano: 00401).
  destino     text NOT NULL,
  -- Grupo de publicación (046). NULL mientras el despacho no pertenezca a un grupo.
  grupo_id    uuid,
  -- SET NULL y no CASCADE: borrar un despacho no debe borrar la historia de qué se
  -- revisó, o el aviso de rotación volvería a saltar por un bucket que ya se trabajó.
  despacho_id uuid REFERENCES traslados_despachos(id) ON DELETE SET NULL,
  bucket      smallint NOT NULL CHECK (bucket BETWEEN 1 AND 9),
  -- Productos (códigos distintos) que tenía el bucket en la lista del admin al publicar.
  universo    integer NOT NULL CHECK (universo > 0),
  -- Productos (códigos distintos) del bucket que entraron a esta publicación.
  publicados  integer NOT NULL CHECK (publicados >= 0),
  -- publicados / universo >= umbralRevision (30 % por defecto) al momento de publicar.
  revisado    boolean NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE traslados_revision_buckets IS
  'Una fila por (publicación, bucket) de Llano: cuánto del bucket se publicó y si cuenta '
  'como revisado. Alimenta el aviso de rotación de buckets. Solo Supabase.';

-- La consulta del aviso: "última revisión (revisado = true) por bucket de un destino".
CREATE INDEX IF NOT EXISTS idx_revision_buckets_destino_bucket
  ON traslados_revision_buckets (destino, bucket, created_at DESC)
  WHERE revisado;

-- ─── Verificación ───────────────────────────────────────────────────────────

SELECT
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_name = 'traslados_items' AND column_name IN ('clase', 'bucket')) AS columnas_items_esperadas_2,
  (SELECT COUNT(*) FROM information_schema.tables
    WHERE table_name = 'traslados_revision_buckets')                             AS tabla_revision_esperada_1;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- Seguro mientras la bandera esté apagada. Con la bandera encendida, apagarla
-- primero (PUT /api/config/priorizacion { "activa": false }).
--
-- DROP TABLE IF EXISTS traslados_revision_buckets;
-- ALTER TABLE traslados_items DROP CONSTRAINT IF EXISTS chk_items_bucket_1_9;
-- ALTER TABLE traslados_items DROP COLUMN IF EXISTS bucket, DROP COLUMN IF EXISTS clase;
