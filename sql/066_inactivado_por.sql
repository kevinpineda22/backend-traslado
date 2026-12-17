-- ---------------------------------------------------------------------------
-- 066 — Quién inactiva / reactiva un traslado (trazabilidad del botón «Inactivar»)
-- ---------------------------------------------------------------------------
--
-- Problema: el Monitor puede inactivar un traslado (PATCH /api/alertas/:id/activo) y, mientras está
-- inactivo, desaparece para despachadores y recibidores. La base solo guardaba inactivo / inactivo_at /
-- inactivo_motivo (este último llegaba NULL si el admin no escribía nada), así que era imposible saber
-- QUIÉN lo hizo.
--
-- Esta migración solo agrega tres columnas NULLABLE a traslados_despachos:
--   * inactivado_por  — quién inactivó: el admin del Monitor, o «sistema (barrido automático)».
--                       NULL = filas anteriores a esta migración, o partes congeladas por
--                       «Cerrar traslado» (ahí el responsable sigue en cerrado_sin_recolectar_por, 056).
--   * reactivado_por  — quién reactivó por última vez (admin o «monitor»).
--   * reactivado_at   — cuándo.
--
-- Al reactivar, el backend limpia inactivo_at / inactivo_motivo / inactivado_por (como ya hacía con los
-- dos primeros) y sella reactivado_por / reactivado_at.
--
-- ORDEN DE DESPLIEGUE: 1) esta migración (SQL Editor de Supabase), 2) frontend, 3) backend. El
-- backend nuevo escribe y lee estas columnas: sin la migración, inactivar / reactivar y el listado
-- del Monitor fallan con «column does not exist». El frontend nuevo contra el backend viejo es
-- inofensivo (el campo `admin` se ignora); el backend nuevo contra un Monitor viejo abierto responde
-- 400 al inactivar (falta motivo / admin), por eso el frontend sale antes.
--
-- Idempotente (se puede volver a aplicar). No toca RPCs ni datos existentes.

ALTER TABLE traslados_despachos
  ADD COLUMN IF NOT EXISTS inactivado_por text,
  ADD COLUMN IF NOT EXISTS reactivado_por text,
  ADD COLUMN IF NOT EXISTS reactivado_at  timestamptz;

COMMENT ON COLUMN traslados_despachos.inactivado_por IS
  'Quién inactivó el traslado (066): admin del Monitor o «sistema (barrido automático)». NULL = sin dato. Se limpia al reactivar.';
COMMENT ON COLUMN traslados_despachos.reactivado_por IS
  'Quién reactivó el traslado por última vez (066): admin del Monitor o «monitor».';
COMMENT ON COLUMN traslados_despachos.reactivado_at IS
  'Cuándo se reactivó el traslado por última vez (066).';

-- ─── VERIFICACIÓN (solo lectura) ────────────────────────────────────────────
-- Debe devolver columnas_esperadas_3 = 3.
SELECT COUNT(*) AS columnas_esperadas_3
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND table_name = 'traslados_despachos'
   AND column_name IN ('inactivado_por', 'reactivado_por', 'reactivado_at');

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- Desplegar antes un backend que ya no use las columnas.
--
-- ALTER TABLE traslados_despachos
--   DROP COLUMN IF EXISTS inactivado_por,
--   DROP COLUMN IF EXISTS reactivado_por,
--   DROP COLUMN IF EXISTS reactivado_at;
