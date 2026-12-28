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
 * GET /api/grupos/:id?usuario=correo&resolucion=1&sesiones=1
 * Vista agrupada: el grupo, cada parte con su estado, avance y estado SIESA.
 * `resolucion=1` (admin) suma a cada parte viva su `resolucion`: esperando / bloqueada por
 * usuario X / resuelta con cierre pendiente (y el motivo si el cierre automático falló).
 * `sesiones=1` (admin) suma `sesiones` (por despachador) al grupo y a cada parte.
 * `productos=1` suma `productos`: { partes (todas), items (todos los renglones, paginados), truncado }.
 * `porDia=1` suma `porDia`: { dias, enCurso, total } (despachado por día de Colombia).
 * 404 si no existe o la bandera está apagada.
 */
export async function obtener(req, res, next) {
  try {
    const usuario = req.query.usuario ? String(req.query.usuario) : undefined;
    const resolucion = ["1", "true"].includes(String(req.query.resolucion ?? ""));
    const sesiones = ["1", "true"].includes(String(req.query.sesiones ?? ""));
    const productos = ["1", "true"].includes(String(req.query.productos ?? ""));
    const porDia = ["1", "true"].includes(String(req.query.porDia ?? ""));
    const data = await GruposService.obtenerGrupo(req.params.id, {
      usuario,
      resolucion,
      ...(sesiones ? { sesiones } : {}),
      ...(productos ? { productos } : {}),
      ...(porDia ? { porDia } : {}),
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/grupos/:id/cola/preview?usuario=correo[&solo_estado=1]
 * Vista previa de la lista que «Empezar» asignaría. SOLO LECTURA (no abre sesión ni asigna).
 * Responde { ok, data: { modo: 'asignada' | 'cola' | 'reparto' | 'bloqueo' | 'no_disponible', ... } }.
 * 400 sin usuario, 409 PRIORIZACION_INACTIVA, 404 grupo inexistente.
 */
export async function previsualizarCola(req, res, next) {
  try {
    const data = await PriorizacionService.previsualizarCola(req.params.id, { usuario: req.colaUsuario, soloEstado: req.colaSoloEstado === true });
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

/**
 * POST /api/grupos/:id/partes/:parteId/cerrar   body { admin }
 * "Cerrar parte" (admin): suelta a quien retiene, pasa la cola a una continuación y pasa la
 * parte a Pendiente_carga. 409 PARTE_SIN_ATENDER | PARTE_SIN_RESOLVER | PARTE_NO_CERRABLE, o el
 * error del cierre (p. ej. CONTENEDORES_ABIERTOS: la parte queda En_recoleccion).
 */
export async function cerrarParte(req, res, next) {
  try {
    const data = await PriorizacionService.cerrarParte(req.params.id, req.params.parteId, {
      admin: req.body.admin,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/grupos/:id/partes/:parteId/continuacion   body { admin }
 * Pasa lo libre y sin tocar de la parte a una parte NUEVA del grupo (sin cerrar nada).
 */
export async function continuarParte(req, res, next) {
  try {
    const data = await PriorizacionService.continuarParte(req.params.id, req.params.parteId, {
      admin: req.body.admin,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/grupos/:id/partes/:parteId/cerrar-traslado
 * Conteos para el diálogo de confirmación de «Cerrar traslado» (solo lectura):
 * { parte_id, estado, inactivo, recolectados, marcados, activos_afectados, usuarios_activos, cierra }.
 * `cierra` false = no se recolectó nada: la parte quedaría inactiva (reactivable por el admin).
 */
export async function previsualizarCierreTraslado(req, res, next) {
  try {
    const data = await PriorizacionService.previsualizarCierreTraslado(req.params.id, req.params.parteId);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/grupos/:id/partes/:parteId/cerrar-traslado   body { usuario }
 * «Cerrar traslado» (cualquier despachador): lo sin tocar queda «Cerrado sin recolectar»; con algo
 * recolectado la parte pasa a Pendiente_carga, sin nada queda inactiva. Respuesta:
 * { parte, estado, inactivo, recolectados, marcados, activos_afectados, usuarios_activos }.
 * 409 PRIORIZACION_INACTIVA | GRUPO_CERRADO | PARTE_NO_CERRABLE | ESTADO_CAMBIADO | CONTENEDORES_ABIERTOS,
 * 503 COLA_OCUPADA.
 */
export async function cerrarTraslado(req, res, next) {
  try {
    const data = await PriorizacionService.cerrarTraslado(req.params.id, req.params.parteId, {
      usuario: req.body.usuario,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/grupos/:id/partes/:parteId/reactivar   body { admin }
 * Reactiva una parte congelada por «Cerrar traslado»: lo marcado vuelve a la cola.
 * 409 NO_REACTIVABLE si tiene algo recolectado o no se cerró sin recolectar.
 */
export async function reactivarParteCerrada(req, res, next) {
  try {
    const data = await PriorizacionService.reactivarParteCerrada(req.params.id, req.params.parteId, {
      admin: req.body.admin,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/grupos/:id/partes/:parteId/reprogramar[?motivos=a,b]
 * Vista previa de «Reprogramar parte» (solo lectura): renglones elegibles, muestra (con `ya_en_destino`)
 * y datos del grupo destino. 409 PRIORIZACION_INACTIVA, 404 PARTE_NO_EXISTE, 503 COLA_NO_DISPONIBLE.
 */
export async function previsualizarReprogramarParte(req, res, next) {
  try {
    const data = await PriorizacionService.previsualizarReprogramarParte(req.params.id, req.params.parteId, {
      motivos: req.motivosReprogramar,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/grupos/:id/partes/:parteId/reprogramar   body { admin, motivos? }
 * Crea UNA parte nueva con una copia de lo pendiente de la parte (motivos elegidos; 065), en el grupo
 * abierto de la ruta (o reabriendo el origen). { despacho_id, parte_num_bd, grupo_destino_id, grupo_origen_id,
 * mismo_grupo, grupo_reabierto, parte_origen_id, parte_origen_num_bd, renglones, renglones_origen }.
 * 409 NADA_QUE_REPROGRAMAR (también un segundo clic) | GRUPO_REABRIR_CONFLICTO.
 */
export async function reprogramarParte(req, res, next) {
  try {
    const data = await PriorizacionService.reprogramarParte(req.params.id, req.params.parteId, {
      admin: req.body.admin,
      motivos: req.body.motivos,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/grupos/:id/cerrar   body { admin }
 * "Cerrar grupo" (admin, explícito): suelta a todos, devuelve la cola al Borrador de la ruta,
 * borra las partes vacías y cierra el grupo. Repetible (idempotente).
 */
export async function cerrarGrupo(req, res, next) {
  try {
    const data = await PriorizacionService.cerrarGrupo(req.params.id, { admin: req.body.admin });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}
