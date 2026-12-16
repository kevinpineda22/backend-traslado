import * as DespachoModel from "../models/Despacho.model.js";
import * as GrupoModel from "../models/Grupo.model.js";
import { createError } from "../middleware/errorHandler.js";
import * as Priorizacion from "./priorizacion.service.js";

/* =============================================================================
   Grupos de publicación de Llano (spec D4, migración 046).

   El admin revisa buckets y publica varias veces en el día. Cada publicación es un
   despacho propio (su requisición SIESA y su manifiesto), pero comparten un GRUPO para
   que el despachador vea un solo traslado con el avance de cada parte.

   Todo está detrás de `contextoPriorizacion`: sin bandera `activa` (o fuera de Llano)
   nada de este módulo lee ni escribe `traslados_grupos` ni `grupo_id`.
   ============================================================================= */

/** Error de negocio con código estable para que el front distinga el motivo. */
function errorNegocio(status, mensaje, codigo) {
  const e = createError(status, mensaje);
  if (codigo) e.codigo = codigo;
  return e;
}

/** Estados en los que una parte ya salió de la recolección: no hay nada más que hacer en el grupo. */
const ESTADOS_TERMINALES = new Set([
  "Recolectado",
  "En_recepcion",
  "Auditado",
  "Rechazado",
  "Recibido_con_inconsistencia",
]);

/**
 * ¿El grupo ya no tiene nada vivo? Con ≥1 parte publicada y todas terminales. Un grupo sin
 * partes (recién abierto) NO cuenta: todavía no hizo nada. Las partes que volvieron a
 * Borrador no son partes publicadas.
 */
function grupoTerminado(despachos) {
  const publicadas = despachos.filter((d) => d.estado !== "Borrador");
  return publicadas.length > 0 && publicadas.every((d) => ESTADOS_TERMINALES.has(d.estado));
}

/**
 * El grupo abierto de la ruta, o null. Si todas sus partes ya terminaron lo CIERRA y devuelve
 * null: en S3 todavía no existe el cierre explícito del admin (S4b.6), y sin esto el grupo
 * abierto acumularía todo el historial de la ruta. No es un cierre diario: solo se cierra lo
 * que ya no tiene ninguna parte viva. Best-effort: si cerrar falla, se trata como abierto.
 */
async function abiertoVigente({ origen, destino }) {
  const grupo = await GrupoModel.buscarAbierto({ origen, destino });
  if (!grupo) return null;
  const partes = await GrupoModel.partesDe([grupo.id]);
  if (!grupoTerminado(partes)) return grupo;
  try {
    await GrupoModel.cerrar(grupo.id);
    return null;
  } catch (err) {
    console.error(`[grupos] no se pudo cerrar el grupo terminado ${grupo.id}: ${err.message}`);
    return grupo;
  }
}

/**
 * Publica ítems seleccionados del borrador como una parte nueva del grupo abierto.
 *
 * @param {string} borradorId
 * @param {object} body
 * @param {string[]} body.itemIds - renglones del borrador a publicar (≥ 1)
 * @param {Object<string, number>} [body.universo] - productos por bucket en la lista del
 *   admin (para medir la revisión; igual que en `finalizarListado`)
 * @returns {Promise<{despacho: object, grupo: object, movidos: number, revision: object[]}>}
 */
export async function publicarParcial(borradorId, { itemIds, universo } = {}) {
  const cab = await DespachoModel.findCabecera(borradorId);
  if (!cab) throw createError(404, "Listado no encontrado");

  const ctx = await Priorizacion.contextoPriorizacion(cab.destino);
  if (!ctx) {
    throw errorNegocio(
      409,
      "Publicar por partes no está habilitado para este destino.",
      "PRIORIZACION_INACTIVA",
    );
  }
  if (cab.estado !== "Borrador") {
    throw createError(409, `Este despacho ya está en estado ${cab.estado}: no es un listado abierto`);
  }
  if (cab.inactivo) {
    throw createError(409, "Este listado está inactivo.");
  }

  // R4 S3: sin ítems seleccionados no se crea nada (ni parte ni grupo).
  const unicos = [...new Set(Array.isArray(itemIds) ? itemIds : [])];
  if (unicos.length === 0) {
    throw createError(422, "Seleccioná al menos un producto para publicar.");
  }

  // Primero se valida que haya algo que publicar: un pedido con ids viejos se rechaza sin
  // dejar un grupo huérfano.
  if ((await DespachoModel.contarPresentes(cab.id, unicos)) === 0) {
    throw createError(
      422,
      "Ninguno de los productos seleccionados está en el listado: ya se publicaron o se quitaron.",
    );
  }

  const grupo =
    (await abiertoVigente({ origen: cab.origen, destino: cab.destino })) ??
    (await GrupoModel.obtenerOCrearAbierto({
      flujo: cab.flujo,
      origen: cab.origen,
      destino: cab.destino,
    }));

  const { despacho, movidos, restantes } = await DespachoModel.publicarParcial(
    cab,
    unicos,
    grupo.id,
  );

  // Medir la revisión con lo que EFECTIVAMENTE entró a esta parte. Best-effort: la parte
  // ya está publicada y eso es lo que importa (ver `registrarRevision`).
  const revision = await Priorizacion.registrarRevision(ctx, {
    despachoId: despacho.id,
    destino: cab.destino,
    universo,
    items: movidos,
    grupoId: grupo.id,
  });

  // `listadoCompleto`: se publicó todo lo que había en el borrador. El panel lo avisa; el
  // borrador vacío se reutiliza si el admin agrega más (no se borra, ver el modelo).
  return { despacho, grupo, movidos: movidos.length, revision, listadoCompleto: restantes === 0 };
}

/**
 * Une un despacho recién finalizado al grupo abierto de su ruta, SIN cerrarlo. Si no hay
 * grupo abierto lo CREA (el llamador ya verificó que la priorización está activa): todo
 * traslado de Llano con priorización pasa por la cola por usuario, que solo opera sobre
 * despachos con `grupo_id`. El despacho finalizado es la parte (ya es "Creado", sin dueño,
 * con `publicado_at`); no hace falta mover filas. La creación es segura ante carreras: el
 * índice único parcial deja un solo grupo abierto por ruta (ver `obtenerOCrearAbierto`).
 * Best-effort: el despacho ya quedó publicado y funciona sin grupo (es un despacho
 * válido por sí solo), así que si falla (p. ej. 046 sin correr) se deja en el log.
 *
 * @returns {Promise<string|null>} id del grupo, o null si no se pudo
 */
export async function unirAlGrupoAbierto(despacho) {
  try {
    const grupo =
      (await abiertoVigente({ origen: despacho.origen, destino: despacho.destino })) ??
      (await GrupoModel.obtenerOCrearAbierto({
        flujo: despacho.flujo,
        origen: despacho.origen,
        destino: despacho.destino,
      }));
    const atado = await DespachoModel.asignarGrupo(despacho.id, grupo.id);
    if (!atado) {
      console.error(`[grupos] ${despacho.id} ya no es un Creado sin grupo: queda legacy`);
      return null;
    }
    return grupo.id;
  } catch (err) {
    console.error(`[grupos] no se pudo unir ${despacho.id} al grupo abierto: ${err.message}`);
    return null;
  }
}

/**
 * Resumen de una parte para la vista agrupada: estado del despacho, estado de SIESA
 * (propio de cada parte: un fallo de una no toca a las otras) y avance.
 *
 * `hechos` = renglones atendidos (contados, o con motivo/agotado puestos): el
 * complemento exacto de `esMovibleAParte2`, el mismo criterio que el monitor.
 */
function armarParte(d, parteNum) {
  const its = d.traslados_items || [];
  const hechos = its.filter((it) => !DespachoModel.esMovibleAParte2(it)).length;
  return {
    id: d.id,
    parte_num: parteNum,
    estado: d.estado,
    // Parte congelada (p. ej. «Cerrar traslado»): sigue en En_recoleccion pero ya no se cuenta.
    inactivo: d.inactivo === true,
    siesa: {
      estado: d.siesa_estado ?? null,
      error: d.siesa_error ?? null,
      docto: d.siesa_docto ?? null,
    },
    avance: { total: its.length, hechos },
  };
}

/**
 * Partes de un grupo en el orden en que se publicaron, numeradas 1..n.
 * Un despacho que volvió a Borrador ("Volver a listado") no es parte: no está publicado.
 * El número se calcula por orden de publicación y no se guarda: así no hay dos "parte 2"
 * si dos admins publican a la vez.
 */
function partesOrdenadas(despachos) {
  const clave = (d) => String(d.publicado_at ?? d.created_at ?? "");
  return despachos
    .filter((d) => d.estado !== "Borrador")
    .sort((a, b) => clave(a).localeCompare(clave(b)) || String(a.id).localeCompare(String(b.id)))
    .map((d, i) => armarParte(d, i + 1));
}

function resumenDe(partes) {
  return partes.reduce(
    (r, p) => ({
      partes: r.partes + 1,
      total: r.total + p.avance.total,
      hechos: r.hechos + p.avance.hechos,
    }),
    { partes: 0, total: 0, hechos: 0 },
  );
}

/**
 * Grupos de un destino con sus partes y avance (listado del monitor). El abierto primero.
 * [] con la bandera apagada, fuera de Llano o si la 046 no está aplicada.
 */
export async function listarGrupos(destino) {
  if (!destino) return [];
  const ctx = await Priorizacion.contextoPriorizacion(destino);
  if (!ctx) return [];

  const lista = await GrupoModel.listar({ destino: String(destino).trim() });
  if (lista.length === 0) return [];

  const despachos = await GrupoModel.partesDe(lista.map((g) => g.id));
  const porGrupo = new Map();
  for (const d of despachos) {
    if (!porGrupo.has(d.grupo_id)) porGrupo.set(d.grupo_id, []);
    porGrupo.get(d.grupo_id).push(d);
  }

  return (
    await Promise.all(
      lista.map(async (g) => {
        const crudas = porGrupo.get(g.id) || [];
        const partes = partesOrdenadas(crudas);
        let estado = g.estado;
        // Un abierto cuyas partes ya terminaron todas se cierra al leerlo (ver `abiertoVigente`).
        if (estado === "abierto" && grupoTerminado(crudas)) {
          try {
            await GrupoModel.cerrar(g.id);
            estado = "cerrado";
          } catch (err) {
            console.error(`[grupos] no se pudo cerrar el grupo terminado ${g.id}: ${err.message}`);
          }
        }
        return { ...g, estado, partes, resumen: resumenDe(partes) };
      }),
    )
  )
    .sort((a, b) => {
      if (a.estado !== b.estado) return a.estado === "abierto" ? -1 : 1;
      return String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
    });
}

/**
 * Vista agrupada de un grupo: un solo traslado con el avance y el estado SIESA de cada parte.
 *
 * Con `usuario` (`?usuario=`) agrega la vista de su cola (S4b): `items` (SOLO los renglones
 * asignados a él en partes vivas, sin distinguir mayúsculas), `sesion` ({estado, cupo,
 * asignados, pendientes}) y `cola` ({restantes}). Sin `usuario` la respuesta es la de S3.
 * Con `resolucion` (admin) cada parte trae además `resolucion` (ver `resolucionDePartes`).
 * Con `sesiones` (admin) la vista trae `sesiones` (por despachador, todo el grupo) y cada parte
 * la suya: [{usuario, estado, asignados, contados, pendientes, actualizado_at}].
 */
export async function obtenerGrupo(id, { usuario, resolucion = false, sesiones = false } = {}) {
  const grupo = await GrupoModel.findById(id);
  if (!grupo) throw createError(404, "Grupo no encontrado");
  // Con la bandera apagada los despachos del grupo son despachos normales: el grupo no
  // se expone (R1.3).
  // Con `usuario` (la vista de la cola) un error de config es 503, no un falso "no existe".
  const conUsuario = typeof usuario === "string" && usuario.trim() !== "";
  const ctx = await Priorizacion.contextoPriorizacion(grupo.destino, { estricto: conUsuario });
  if (!ctx) throw createError(404, "Grupo no encontrado");

  const despachos = await GrupoModel.partesDe([id]);
  // R9.5 (vista del admin, opt-in con `resolucion`): cada parte viva trae su resolución
  // (esperando / bloqueada por usuario X / lista para cerrar). Sin `resolucion` la vista es la
  // de S3/S4b.1 y no lee sesiones ni renglones de más (la consulta el despachador a menudo).
  // `sesiones` (opt-in, admin) suma el avance por despachador sin consultas adicionales.
  const lectura = resolucion || sesiones ? await Priorizacion.resolucionDePartes(id, despachos, { sesiones }) : null;
  let partes = partesOrdenadas(despachos);
  if (lectura && resolucion) partes = partes.map((p) => ({ ...p, resolucion: lectura.resoluciones.get(p.id) ?? null }));
  if (lectura?.sesiones) partes = partes.map((p) => ({ ...p, sesiones: lectura.sesiones.porParte.get(p.id) ?? [] }));
  const vista = { grupo, partes, resumen: resumenDe(partes) };
  if (lectura?.sesiones) vista.sesiones = lectura.sesiones.grupo;
  const nombre = typeof usuario === "string" ? usuario.trim() : "";
  if (!nombre) return vista;
  return { ...vista, ...(await Priorizacion.vistaUsuario(ctx, id, despachos, nombre, { filas: lectura?.filas })) };
}
