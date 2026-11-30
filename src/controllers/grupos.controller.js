import * as GruposService from "../services/grupos.service.js";

/**
 * GET /api/grupos?destino=00401
 * Grupos de publicación del destino con sus partes y avance (el abierto primero).
 * Responde [] con la bandera apagada o en un destino sin priorización.
 */
export async function listar(req, res, next) {
  try {
    const { destino } = req.query;
    if (!destino) {
      return res.status(400).json({ ok: false, error: "destino es requerido" });
    }
    const data = await GruposService.listarGrupos(String(destino));
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/grupos/:id?usuario=correo
 * Vista agrupada: el grupo, cada parte con su estado, avance y estado SIESA.
 * 404 si no existe o la bandera está apagada.
 */
export async function obtener(req, res, next) {
  try {
    const usuario = req.query.usuario ? String(req.query.usuario) : undefined;
    const data = await GruposService.obtenerGrupo(req.params.id, { usuario });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}
