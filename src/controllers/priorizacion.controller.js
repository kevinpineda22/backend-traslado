import * as PriorizacionService from "../services/priorizacion.service.js";

/**
 * GET /api/priorizacion/revision?destino=00401
 * Rotación de los 9 buckets: última revisión, fecha de referencia y días sin revisar.
 * Responde [] con la bandera apagada o en un destino sin priorización.
 */
export async function obtenerRevision(req, res, next) {
  try {
    const { destino } = req.query;
    if (!destino) {
      return res.status(400).json({ ok: false, error: "destino es requerido" });
    }
    const data = await PriorizacionService.obtenerRevision(String(destino));
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/priorizacion/riesgo-capacidad?destino=00401
 * Productos que llegaron a inventario 0 o bajo el stock de seguridad en N de las últimas
 * requisiciones. Responde {} con la bandera apagada o en un destino sin priorización.
 */
export async function obtenerRiesgoCapacidad(req, res, next) {
  try {
    const { destino } = req.query;
    if (!destino) {
      return res.status(400).json({ ok: false, error: "destino es requerido" });
    }
    const data = await PriorizacionService.obtenerRiesgoCapacidad(String(destino));
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}
