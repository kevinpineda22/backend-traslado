-- ---------------------------------------------------------------------------
-- 046 — Priorización de Llano: grupos de publicación (publicar por partes)
-- ---------------------------------------------------------------------------
--
-- QUÉ RESUELVE
-- Con la priorización segmentada el admin deja de publicar UN traslado por semana y
-- publica varias veces en el día, a medida que revisa buckets. Cada publicación es su
-- propio despacho (su requisición SIESA y su manifiesto), pero el despachador tiene que
-- ver UN solo traslado con el avance de cada parte. Para eso hace falta algo que las
-- una: el GRUPO de publicación.
--
-- QUÉ AGREGA
--   traslados_grupos            un grupo por (origen, destino) mientras está 'abierto'.
--                               Un índice único parcial garantiza UNO abierto a la vez,
--                               así dos admins publicando a la vez caen en el mismo grupo.
--   traslados_despachos.grupo_id  a qué grupo pertenece el despacho (NULL = despacho
--                               normal de siempre). Cada parte sigue siendo un despacho
--                               válido por sí solo: sin grupo funciona igual.
--   FK de traslados_revision_buckets.grupo_id (columna creada en la 045 sin FK).
--
-- COMPATIBILIDAD (todo es ADITIVO)
--   · Columna NULLable sin default: el backend desplegado hoy no la conoce y sigue
--     funcionando igual (nunca la selecciona ni la inserta).
--   · Tabla nueva: nada existente la referencia.
--   · Con la bandera `priorizacion.activa` en false, el backend nuevo tampoco las toca.
--   · ON DELETE SET NULL: borrar un grupo deja a sus partes como despachos sueltos.
--
-- ORDEN DE DESPLIEGUE
-- Correr DESPUÉS de la 045 y ANTES de encender la bandera `priorizacion.activa` en un
-- entorno con el backend de esta etapa. Con la bandera encendida y SIN esta migración,
-- "Publicar seleccionados" falla (tabla inexistente) y el listado de grupos responde
-- vacío; publicar normalmente sigue funcionando (unirse al grupo es best-effort).
--
-- IDEMPOTENTE: se puede correr más de una vez.
--
-- Correr en el SQL Editor de Supabase.
-- ---------------------------------------------------------------------------

-- ─── Grupos de publicación ──────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS traslados_grupos (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Mismo valor que traslados_despachos.flujo (hoy solo 'llano').
  flujo       text NOT NULL DEFAULT 'llano',
  -- Bodegas SIESA de la ruta (ej. 00301 → 00401).
  origen      text NOT NULL,
  destino     text NOT NULL,
  estado      text NOT NULL DEFAULT 'abierto'
              CHECK (estado IN ('abierto', 'cerrado')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  cerrado_at  timestamptz
);

COMMENT ON TABLE traslados_grupos IS
  'Grupo de publicación de Llano: junta los despachos (partes) publicados desde un mismo '
  'borrador. Solo con priorizacion.activa. Solo Supabase.';

-- UN grupo abierto por ruta. Es lo que serializa "obtener o crear el grupo" cuando dos
-- admins publican a la vez: el segundo INSERT choca (23505) y el backend relee el existente.
CREATE UNIQUE INDEX IF NOT EXISTS idx_grupos_abierto_unico
  ON traslados_grupos (origen, destino)
  WHERE estado = 'abierto';

CREATE INDEX IF NOT EXISTS idx_grupos_destino_created
  ON traslados_grupos (destino, created_at DESC);

-- ─── Despachos: a qué grupo pertenecen ──────────────────────────────────────

ALTER TABLE traslados_despachos
  ADD COLUMN IF NOT EXISTS grupo_id uuid REFERENCES traslados_grupos(id) ON DELETE SET NULL;

COMMENT ON COLUMN traslados_despachos.grupo_id IS
  'Grupo de publicación (046). NULL = despacho normal. Cada parte es un despacho válido por sí solo.';

CREATE INDEX IF NOT EXISTS idx_despachos_grupo_id
  ON traslados_despachos (grupo_id)
  WHERE grupo_id IS NOT NULL;

-- ─── FK pendiente de la 045 ─────────────────────────────────────────────────
-- traslados_revision_buckets.grupo_id nació sin FK porque la tabla de grupos no existía.
-- Si ya había filas con un grupo_id que no existe (no debería: el backend lo dejaba NULL),
-- el ALTER fallaría; por eso se agrega NOT VALID y se valida aparte.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_revision_buckets_grupo'
  ) THEN
    ALTER TABLE traslados_revision_buckets
      ADD CONSTRAINT fk_revision_buckets_grupo
      FOREIGN KEY (grupo_id) REFERENCES traslados_grupos(id) ON DELETE SET NULL
      NOT VALID;
  END IF;
END $$;

-- ─── Verificación ───────────────────────────────────────────────────────────

SELECT
  (SELECT COUNT(*) FROM information_schema.tables
    WHERE table_name = 'traslados_grupos')                                       AS tabla_grupos_esperada_1,
  (SELECT COUNT(*) FROM information_schema.columns
    WHERE table_name = 'traslados_despachos' AND column_name = 'grupo_id')       AS columna_grupo_id_esperada_1,
  (SELECT COUNT(*) FROM pg_indexes
    WHERE indexname IN ('idx_grupos_abierto_unico', 'idx_despachos_grupo_id'))   AS indices_esperados_2;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- Seguro mientras la bandera esté apagada. Con la bandera encendida, apagarla
-- primero (PUT /api/config/priorizacion { "activa": false }). Las partes ya
-- publicadas quedan como despachos independientes.
--
-- ALTER TABLE traslados_revision_buckets DROP CONSTRAINT IF EXISTS fk_revision_buckets_grupo;
-- DROP INDEX IF EXISTS idx_despachos_grupo_id;
-- ALTER TABLE traslados_despachos DROP COLUMN IF EXISTS grupo_id;
-- DROP TABLE IF EXISTS traslados_grupos;
