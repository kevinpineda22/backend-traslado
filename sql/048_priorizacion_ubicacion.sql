-- ---------------------------------------------------------------------------
-- 048 — Priorización de Llano: etiqueta personal de ubicación (Bodega / Punto de venta)
-- ---------------------------------------------------------------------------
--
-- QUÉ RESUELVE
-- Cada despachador, sobre SUS renglones de la cola, puede marcar dónde está el producto:
-- Bodega (por defecto) o Punto de venta (PV), y filtrar su lista por esa marca. Es una
-- ayuda personal para organizar el recorrido (spec D6, R6.1-R6.3):
--   · la marca es de la PERSONA, no del renglón: otro usuario no la ve ni la hereda;
--   · no afecta la asignación, el cupo ni lo que ven los demás;
--   · una asignación NUEVA arranca en Bodega (spec S1), sin modificar la 047 (ver abajo).
--
-- QUÉ AGREGA
--   traslados_item_ubicacion(item_id, usuario, ubicacion, asignacion_at, updated_at)
--     PK (item_id, usuario). `usuario` va en minúsculas (el backend lo normaliza y un CHECK
--     lo exige): una persona no puede tener dos marcas por diferencia de mayúsculas.
--     Ausencia de fila = Bodega. ON DELETE CASCADE: si el renglón se borra, la marca también.
--
-- UNA ASIGNACIÓN NUEVA ARRANCA EN BODEGA (sin tocar la 047)
-- La 047 no sabe de esta tabla: al hacer swap / liberar / reclamar solo cambia asignado_a y
-- asignado_at del renglón. Para que un dueño nuevo (o el mismo dueño, tras volver a recibir
-- el renglón) parta en Bodega, la regla vive en el backend, con dos piezas:
--   · ESCRIBIR: PUT /api/items/:id/ubicacion exige que el renglón esté asignado AHORA al que
--     escribe (lower(btrim(asignado_a)) = usuario), si no responde 409 UBICACION_NO_PROPIA, y
--     copia el asignado_at ACTUAL del renglón en la columna `asignacion_at` de la marca
--     (snapshot de la asignación a la que pertenece);
--   · LEER: una marca vale solo si asignacion_at IS NOT DISTINCT FROM el asignado_at actual del
--     renglón; si no, es de una asignación anterior y se trata como Bodega.
-- Es una igualdad exacta de un valor de la base contra otro valor de la base: no se comparan
-- relojes (updated_at lo pone el backend y es solo informativo). La fila vieja no se borra
-- (inofensiva): la marca sobrevive en la tabla pero no en la vista.
--
-- NO HAY FUNCIONES NI LOCKS: es un upsert de UNA fila por (renglón, usuario). No toca el
-- estado del grupo (ni asignado_a, ni sesiones), así que no necesita el lock por grupo de
-- la 047 y no puede competir con reclamar/liberar/terminar.
--
-- COMPATIBILIDAD (todo es ADITIVO)
--   · Solo una tabla NUEVA. No se modifica ninguna tabla ni función existente.
--   · El backend desplegado hoy no la conoce y no la usa: sigue funcionando igual.
--   · El backend nuevo, SIN esta migración, responde 503 UBICACION_NO_DISPONIBLE al guardar
--     una marca y muestra todo en Bodega al leer (con un aviso en el log). Nada más cambia.
--   · Con la bandera `priorizacion.activa` en false nada de esto se usa.
--
-- SEGURIDAD
-- RLS activado SIN políticas y sin permisos para PUBLIC / anon / authenticated: solo el
-- backend (service_role) lee y escribe. Supabase expone en PostgREST toda tabla de `public`.
--
-- ORDEN DE DESPLIEGUE
-- traslados_items existe desde la 001, así que la 048 se puede aplicar en cualquier momento.
-- Las pruebas manuales (sql/tests/048_ubicacion_checks.sql) SÍ necesitan la 047 aplicada
-- (asignado_at y las funciones de la cola).
--
-- LOCKS: el ALTER TABLE ... ENABLE ROW LEVEL SECURITY y el REFERENCES a traslados_items piden
-- un lock breve sobre tablas existentes. Se fija lock_timeout = 3s: si hay tráfico que los
-- bloquea, la migración falla sin colgar a nadie. En ese caso, simplemente vuelva a correrla
-- (es idempotente) en un momento más tranquilo.
--
-- IDEMPOTENTE: se puede correr más de una vez (IF NOT EXISTS).
--
-- Correr en el SQL Editor de Supabase. Las pruebas manuales están en
-- sql/tests/048_ubicacion_checks.sql (BEGIN … ROLLBACK).
-- ---------------------------------------------------------------------------

SET lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS traslados_item_ubicacion (
  item_id    uuid        NOT NULL REFERENCES traslados_items(id) ON DELETE CASCADE,
  usuario    text        NOT NULL
             CONSTRAINT traslados_item_ubicacion_usuario_chk
             CHECK (usuario <> '' AND usuario = lower(btrim(usuario))),
  ubicacion  text        NOT NULL
             CONSTRAINT traslados_item_ubicacion_ubicacion_chk
             CHECK (ubicacion IN ('bodega', 'pv')),
  asignacion_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, usuario)
);

-- Si una versión previa de esta migración ya creó la tabla (solo desarrollo), se agrega la columna.
ALTER TABLE traslados_item_ubicacion ADD COLUMN IF NOT EXISTS asignacion_at timestamptz;

COMMENT ON COLUMN traslados_item_ubicacion.asignacion_at IS
  'asignado_at del renglón cuando se escribió la marca (snapshot). La marca solo vale si sigue igual al asignado_at actual; si no, es de una asignación anterior (= bodega). NULL = el renglón no tenía asignado_at.';

COMMENT ON TABLE traslados_item_ubicacion IS
  'Etiqueta PERSONAL de ubicación (bodega | pv) que un usuario le pone a un renglón de la cola de Llano (048). Sin fila = bodega. No afecta asignación ni cupo. Solo Supabase.';

-- Sin políticas: solo service_role (ignora RLS) accede.
ALTER TABLE traslados_item_ubicacion ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE traslados_item_ubicacion FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE traslados_item_ubicacion TO service_role;

-- PostgREST cachea el esquema: sin esto la tabla puede responder "no existe" (PGRST205)
-- hasta que se recargue sola.
NOTIFY pgrst, 'reload schema';

-- Devolver el lock_timeout de la sesión a su valor normal (el SQL Editor puede reutilizarla).
RESET lock_timeout;

-- ─── Verificación ───────────────────────────────────────────────────────────

SELECT
  (SELECT COUNT(*) FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'traslados_item_ubicacion')   AS tabla_esperada_1,
  (SELECT relrowsecurity FROM pg_class
    WHERE oid = 'public.traslados_item_ubicacion'::regclass)                     AS rls_esperado_true,
  (SELECT COUNT(*) FROM pg_policies
    WHERE tablename = 'traslados_item_ubicacion')                                AS politicas_esperadas_0,
  has_table_privilege('anon', 'public.traslados_item_ubicacion', 'SELECT')       AS anon_select_esperado_false,
  has_table_privilege('service_role', 'public.traslados_item_ubicacion', 'SELECT') AS service_role_select_esperado_true;

-- ─── ROLLBACK (manual; NO se corre solo) ────────────────────────────────────
-- Seguro en cualquier momento: nada más la referencia. Con la bandera encendida el backend
-- vuelve a mostrar todo en Bodega y responde 503 UBICACION_NO_DISPONIBLE al guardar.
--
-- DROP TABLE IF EXISTS traslados_item_ubicacion;
