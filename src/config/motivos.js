/**
 * Motivos que SOLO pone el sistema (nunca el cliente) y que NO son un faltante de inventario.
 *
 * «Cerrado sin recolectar» (056): el despachador cerró el traslado de Llano y este renglón nunca se
 * tocó. No cuenta como agotado ni como faltante en ningún reporte, no genera ajuste en SIESA y no
 * sale en los correos de compras. Módulo sin dependencias a propósito: lo importan el modelo de
 * ítems, los servicios de correo y los reportes sin arrastrar la base.
 *
 * Espejo del CHECK `chk_items_motivo` (056). No se agrega a `MOTIVOS_FALTANTE` (Item.model).
 */
export const MOTIVO_CERRADO_SIN_RECOLECTAR = "cerrado_sin_recolectar";

/** Motivos que escribe el sistema y que ningún cliente puede enviar. */
export const MOTIVOS_SISTEMA = [MOTIVO_CERRADO_SIN_RECOLECTAR];

/** ¿El renglón quedó cerrado sin recolectar? (no se escribe, no se re-clasifica, no es faltante) */
export const estaCerradoSinRecolectar = (it) => it?.motivo === MOTIVO_CERRADO_SIN_RECOLECTAR;

/**
 * «Crear segunda parte con pendientes» (065): motivos cuyos renglones se pueden copiar a una parte nueva.
 * Espejo de `traslados_reprogramar_motivos_validos()` (sql/065). El orden es el de las casillas de la
 * vista previa.
 */
export const MOTIVOS_REPROGRAMABLES = [
  MOTIVO_CERRADO_SIN_RECOLECTAR,
  "surtido_parcial",
  "sin_stock",
  "inventario_inflado",
  "corta_fecha_vencido",
  "en_custodia",
];

/** Motivos marcados por defecto al abrir la vista previa (espejo de `traslados_reprogramar_motivos_default()`). */
export const MOTIVOS_REPROGRAMAR_POR_DEFECTO = ["surtido_parcial", MOTIVO_CERRADO_SIN_RECOLECTAR];
