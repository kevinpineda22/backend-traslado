import * as ConfigModel from "../models/Config.model.js";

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
    const data = await ConfigModel.leerPriorizacionBD();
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
