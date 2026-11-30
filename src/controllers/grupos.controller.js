import * as GruposService from "../services/grupos.service.js";
import * as PriorizacionService from "../services/priorizacion.service.js";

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

/**
 * POST /api/grupos/:id/cola/solicitar   body { usuario, extra? }
 * "Dame mis productos" (cupo inicial) o "+40" (`extra: true`). Asigna en orden de prioridad
 * y deja en En_recoleccion las partes tocadas. Cola vacía = 200 con 0 nuevos.
 * 409 PRIORIZACION_INACTIVA (bandera apagada / no Llano), GRUPO_CERRADO, SESION_TERMINADA.
 */
export async function solicitar(req, res, next) {
  try {
    const { usuario, extra } = req.body;
    const data = await PriorizacionService.solicitarCola(req.params.id, { usuario, extra });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/grupos/:id/cola/terminar   body { usuario }
 * "Terminé mi lista": lo sin tocar se queda con el usuario y se clasifica al cerrar la parte.
 */
export async function terminar(req, res, next) {
  try {
    const data = await PriorizacionService.terminarLista(req.params.id, {
      usuario: req.body.usuario,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/grupos/:id/cola/liberar   body { usuario }
 * "Finalizó jornada laboral": lo sin tocar vuelve a la cola (con intercambio); nada se clasifica.
 */
export async function liberar(req, res, next) {
  try {
    const data = await PriorizacionService.liberarSesion(req.params.id, {
      usuario: req.body.usuario,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/grupos/:id/sesiones/:usuario/forzar-cierre   body { admin }
 * El admin cierra la sesión de un usuario con la semántica de "Finalizó jornada laboral".
 */
export async function forzarCierre(req, res, next) {
  try {
    const data = await PriorizacionService.forzarCierreSesion(req.params.id, {
      usuario: req.params.usuario,
      admin: req.body.admin,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}
