import * as DespachoModel from "../models/Despacho.model.js";
import * as GrupoModel from "../models/Grupo.model.js";
import { despachadoEnUnd } from "../models/Item.model.js";
import { fechaISOColombia } from "../config/tiempo.js";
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
  return (
    publicadas.length > 0 &&
    publicadas.every((d) => ESTADOS_TERMINALES.has(d.estado) || esParteCongelada(d))
  );
}

/**
 * Parte congelada por «Cerrar traslado» sin nada recolectado (056): queda inactiva, con
 * `cerrado_sin_recolectar_at`, y conserva su estado (Creado/En_recoleccion) para siempre.
 * No tiene trabajo pendiente, así que no debe mantener abierto el grupo. Se recupera con
 * «Reactivar»: si el grupo ya se cerró, la 070 mueve la parte al abierto de la ruta o reabre el
 * propio. («Reprogramar parte» no sirve: excluye las partes inactivas.)
 */
function esParteCongelada(d) {
  return d.inactivo === true && Boolean(d.cerrado_sin_recolectar_at);
}

/**
 * El grupo abierto de la ruta, o null. Si todas sus partes ya terminaron lo CIERRA y devuelve
 * null: en S3 todavía no existe el cierre explícito del admin (S4b.6), y sin esto el grupo
 * abierto acumularía todo el historial de la ruta. No es un cierre diario: solo se cierra lo
 * que ya no tiene ninguna parte viva. `grupoTerminado` es solo un prefiltro: quien decide es la
 * base (070). Best-effort: si cerrar falla, se trata como abierto.
 */
async function abiertoVigente({ origen, destino }) {
  const grupo = await GrupoModel.buscarAbierto({ origen, destino });
  if (!grupo) return null;
  const partes = await GrupoModel.partesDe([grupo.id]);
  if (!grupoTerminado(partes)) return grupo;
  try {
    if (await GrupoModel.cerrarSiTerminado(grupo.id)) return null;
    // No cerró: o reapareció una parte viva o ya lo había cerrado otro. Se relee el abierto.
    return await GrupoModel.buscarAbierto({ origen, destino });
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
            if (await GrupoModel.cerrarSiTerminado(g.id)) estado = "cerrado";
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
 * Vista de productos del traslado completo (`?productos=1`, solo lectura).
 *
 * `partes`: TODAS las partes publicadas del grupo (vivas, terminadas o congeladas), por `parte_num`,
 * con el mismo número que la vista agrupada. Los despachos vueltos a Borrador no son partes.
 * `items`: cada renglón de cada parte, paginado y en orden estable. `truncado` queda en false:
 * se lee todo, nunca se corta en silencio.
 *
 * @param {string} grupoId
 * @param {{id: string, parte_num: number}[]} partesNumeradas partes ya numeradas por `partesOrdenadas`
 */
async function productosDelGrupo(grupoId, partesNumeradas) {
  const numPorId = new Map(partesNumeradas.map((p) => [p.id, p.parte_num]));
  const cabeceras = await GrupoModel.cabecerasDePartes(grupoId);
  const partes = cabeceras
    .filter((d) => numPorId.has(d.id))
    .map((d) => ({
      id: d.id,
      parte_num: numPorId.get(d.id),
      estado: d.estado,
      inactivo: d.inactivo === true,
      despachador_id: d.despachador_id ?? null,
      siesa_estado: d.siesa_estado ?? null,
      siesa_docto: d.siesa_docto ?? null,
      created_at: d.created_at ?? null,
      updated_at: d.updated_at ?? null,
      // Hitos (solo lectura) para la línea del tiempo del traslado; null si la parte no llegó ahí.
      recoleccion_iniciada_at: d.recoleccion_iniciada_at ?? null,
      recoleccion_finalizada_at: d.recoleccion_finalizada_at ?? null,
      disponible_at: d.disponible_at ?? null,
      recepcion_iniciada_at: d.recepcion_iniciada_at ?? null,
      auditoria_iniciada_at: d.auditoria_iniciada_at ?? null,
      auditoria_finalizada_at: d.auditoria_finalizada_at ?? null,
      siesa_enviado_at: d.siesa_enviado_at ?? null,
      inactivo_at: d.inactivo_at ?? null,
      inactivo_motivo: d.inactivo_motivo ?? null,
      inactivado_por: d.inactivado_por ?? null,
      reactivado_at: d.reactivado_at ?? null,
      reactivado_por: d.reactivado_por ?? null,
      cerrado_sin_recolectar_at: d.cerrado_sin_recolectar_at ?? null,
    }))
    .sort((a, b) => a.parte_num - b.parte_num);

  const filas = await GrupoModel.itemsDePartes(partes.map((p) => p.id));
  const items = filas
    .map((it) => ({
      id: it.id,
      despacho_id: it.despacho_id,
      parte_num: numPorId.get(it.despacho_id),
      codigo_item: it.codigo_item,
      descripcion: it.descripcion ?? null,
      unidad_medida: it.unidad_medida ?? null,
      factor: it.factor ?? null,
      clase: it.clase ?? null,
      cantidad_admin: it.cantidad_admin ?? null,
      cantidad_despachador: it.cantidad_despachador ?? null,
      cantidad_auditor: it.cantidad_auditor ?? null,
      motivo: it.motivo ?? null,
      agotado: it.agotado === true,
      recolectado_por: it.recolectado_por ?? null,
      asignado_a: it.asignado_a ?? null,
      reprogramado_en: it.reprogramado_en ?? null,
    }))
    .sort((a, b) => a.parte_num - b.parte_num);
  return { partes, items, truncado: false };
}

/**
 * «Despachado por día» (`?porDia=1`): primero manda el estado. Una parte activa en Creado o
 * En_recoleccion va a `enCurso` aunque traiga fecha de finalización (una reabierta conserva la
 * anterior). Las demás cuentan en el día (Colombia) en que finalizaron su recolección; sin fecha
 * van a `enCurso`, salvo las inactivas (congeladas o inactivadas a mano), que no entran en
 * ninguna fila. `productos` son renglones con algo
 * despachado y `unidades` es el total en UND. Cada fila de `dias` y `enCurso` trae en
 * `despachoIds` las partes que cuenta (`total` no).
 *
 * @param {{id: string, estado: string, inactivo: boolean, recoleccion_finalizada_at: string|null}[]} partes publicadas (sin Borrador)
 * @param {{despacho_id: string, cantidad_despachador: number|null, factor: number|null}[]} items
 */
function despachadoPorDia(partes, items) {
  const nueva = () => ({ partes: 0, productos: 0, unidades: 0 });
  const dias = new Map();
  let enCurso = null;
  const total = nueva();
  const filaPorParte = new Map();

  for (const p of partes) {
    const abierta = !p.inactivo && (p.estado === "Creado" || p.estado === "En_recoleccion");
    let fila;
    if (!abierta && p.recoleccion_finalizada_at) {
      const fecha = fechaISOColombia(p.recoleccion_finalizada_at);
      if (!dias.has(fecha)) dias.set(fecha, { fecha, ...nueva(), despachoIds: [] });
      fila = dias.get(fecha);
    } else if (p.inactivo) {
      continue;
    } else {
      fila = enCurso ??= { ...nueva(), despachoIds: [] };
    }
    fila.partes += 1;
    fila.despachoIds.push(p.id);
    total.partes += 1;
    filaPorParte.set(p.id, fila);
  }

  for (const it of items) {
    const fila = filaPorParte.get(it.despacho_id);
    if (!fila || !(Number(it.cantidad_despachador) > 0)) continue;
    const unidades = despachadoEnUnd(it);
    for (const destino of [fila, total]) {
      destino.productos += 1;
      destino.unidades += unidades;
    }
  }

  // Sin esto las sumas con decimales salen como 0.30000000000000004 (factor es numeric(12,4)).
  const redondear = (f) => ({ ...f, unidades: Math.round(f.unidades * 10_000) / 10_000 });
  return {
    dias: [...dias.values()].sort((a, b) => a.fecha.localeCompare(b.fecha)).map(redondear),
    enCurso: enCurso && redondear(enCurso),
    total: redondear(total),
  };
}

/** Lecturas para `despachadoPorDia` cuando no se pidió también la vista de productos. */
async function leerPartesEItems(grupoId, partesNumeradas) {
  const publicadas = new Set(partesNumeradas.map((p) => p.id));
  const partes = (await GrupoModel.cabecerasDePartes(grupoId)).filter((d) => publicadas.has(d.id));
  const items = await GrupoModel.itemsDePartes(partes.map((p) => p.id));
  return { partes, items };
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
 * Con `productos` suma `productos` ({partes, items, truncado}): ver `productosDelGrupo`.
 * Con `porDia` suma `porDia` ({dias, enCurso, total}): ver `despachadoPorDia`.
 */
export async function obtenerGrupo(id, { usuario, resolucion = false, sesiones = false, productos = false, porDia = false } = {}) {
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
  // Opt-in (`?productos=1`): sin la bandera no se hace ninguna consulta de más.
  if (productos) vista.productos = await productosDelGrupo(id, partes);
  // Opt-in (`?porDia=1`): con `productos` reusa lo ya leído.
  if (porDia) {
    const leido = vista.productos ?? (await leerPartesEItems(id, partes));
    vista.porDia = despachadoPorDia(leido.partes, leido.items);
  }
  const nombre = typeof usuario === "string" ? usuario.trim() : "";
  if (!nombre) return vista;
  return { ...vista, ...(await Priorizacion.vistaUsuario(ctx, id, despachos, nombre, { filas: lectura?.filas })) };
}
