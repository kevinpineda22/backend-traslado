import * as ConfigModel from "../models/Config.model.js";
import { priorizacionForzada } from "../config/sandbox.js";

/**
 * GET /api/config
 * Devuelve la config de reposición (cadencias Llano y Machado + cubrimiento General).
 */
export async function obtener(_req, res, next) {
  try {
    const data = await ConfigModel.obtener();
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/config
 * Guarda la config. Body: { llano: { A, B, C }, machado?: { A, B, C }, general: { periodoCubrimiento } }
 */
export async function guardar(req, res, next) {
  try {
    const data = await ConfigModel.guardar(req.body);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/config/priorizacion
 * Config de la priorización segmentada de Llano (bandera `activa` + umbrales).
 */
export async function obtenerPriorizacion(_req, res, next) {
  try {
    // Valor REAL de la BD (no el override local): el admin no debe ver ni re-guardar el forzado.
    const config = await ConfigModel.leerPriorizacionBD();
    // `activa_efectiva` es SOLO lectura (para mostrar): refleja el override local. El PUT la
    // descarta (el schema la recorta), así que re-guardar la config nunca la persiste.
    const data = { ...config, activa_efectiva: priorizacionForzada() ? true : config.activa };
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/config/priorizacion
 * Guarda la config. Body parcial: lo que no viene conserva su valor vigente.
 */
export async function guardarPriorizacion(req, res, next) {
  try {
    const data = await ConfigModel.guardarPriorizacion(req.body);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}
