import * as ConfigModel from "../models/Config.model.js";
import * as RevisionModel from "../models/Revision.model.js";
import * as GrupoModel from "../models/Grupo.model.js";
import * as ColaModel from "../models/Cola.model.js";
import * as DespachoModel from "../models/Despacho.model.js";
import { createError } from "../middleware/errorHandler.js";
import { getFlujoPorDestino } from "../config/flujos.js";
import { calcularBucket, UNIVERSO_MAX } from "./priorizacionBuckets.js";

// Namespace (`import * as`) y no imports con nombre de Config.model: los tests mockean
// ese módulo con una lista fija de exports, y un import con nombre que el mock no trae
// rompe el import del servicio entero.

/* =============================================================================
   Priorización de Llano al PUBLICAR: foto del bucket por ítem y registro de qué
   buckets revisó el admin (spec D2 R2.5 y D3).

   Todo está detrás de `contextoPriorizacion`: devuelve null cuando el destino no es
   de un flujo con la capacidad (Machado, General) o la bandera `activa` está apagada.
   Con null, nada de este módulo lee ni escribe las columnas/tablas de la migración 045.
   ============================================================================= */

const DIA_MS = 24 * 60 * 60 * 1000;
const BUCKETS = [1, 2, 3, 4, 5, 6, 7, 8, 9];

/**
 * Contexto de priorización de un destino, o null si no aplica.
 * Lee la config solo en un flujo que declara la capacidad (Llano): Machado y General
 * no hacen ninguna consulta extra.
 *
 * Con `estricto` un error de lectura de la config LANZA 503 CONFIG_NO_DISPONIBLE en vez de
 * devolver null (lo usan la cola y el candado de asignación, que no pueden fallar abiertos).
 *
 * @returns {Promise<{flujo: object, config: object, cadencias: {A:number,B:number,C:number}}|null>}
 */
export async function contextoPriorizacion(destino, { estricto = false } = {}) {
  const flujo = getFlujoPorDestino(String(destino ?? "").trim());
  if (flujo?.priorizacion !== true) return null;
  // FAIL-SAFE: esta función corre en el camino de publicar de Llano, que hoy funciona
  // sin leer esta config. Si la lectura falla (red, Supabase), se trata como bandera
  // APAGADA: se publica igual, sin foto ni revisión. Nunca debe tumbar una publicación.
  try {
    const config = await ConfigModel.obtenerPriorizacion();
    if (config?.activa !== true) return null;
    const reposicion = await ConfigModel.obtener();
    const cadencias = reposicion[flujo.id] || reposicion.llano;
    return { flujo, config, cadencias };
  } catch (err) {
    // ESTRICTO (cola y candado de propiedad): un error de lectura NO es "bandera apagada".
    // Tratarlo así abriría el candado de asignación justo cuando no sabemos nada.
    if (estricto) {
      console.error(`[priorizacion] no se pudo leer la config (estricto): ${err.message}`);
      throw errorNegocio(
        503,
        "No se pudo leer la configuración de priorización. Reintentá en unos segundos.",
        "CONFIG_NO_DISPONIBLE",
      );
    }
    console.error(
      `[priorizacion] no se pudo leer la config, se sigue como bandera apagada: ${err.message}`,
    );
    return null;
  }
}

/**
 * Agrega a cada ítem su foto de priorización: `clase`, `bucket` y `stock_seguridad`.
 *
 * El bucket lo calcula el BACKEND con el mismo módulo que usa la lista de productos,
 * a partir del snapshot que el panel manda (clase, stock_destino, consumo_destino): el
 * cliente no decide en qué bucket cae. Un ítem sin `clase` no se puede ubicar y se
 * deja intacto (sin bucket).
 *
 * @param {object|null} ctx - resultado de `contextoPriorizacion`
 * El `bucket` que traiga el cliente se DESCARTA siempre: solo vale el calculado acá.
 * (El esquema HTTP ya lo filtra; esto cubre a quien llame al servicio directo.)
 *
 * @returns {object[]} ítems nuevos (no muta); con ctx null y sin bucket de cliente
 *   devuelve la MISMA lista
 */
export function enriquecerItems(ctx, items) {
  if (!Array.isArray(items)) return items;
  if (!ctx && !items.some((it) => it?.bucket !== undefined)) return items;
  return items.map((original) => {
    const { bucket: _descartado, ...it } = original;
    if (!ctx) return it;
    if (typeof it.clase !== "string" || it.clase.trim() === "") return it;
    const { bucket, stock_seguridad } = calcularBucket({
      clase: it.clase,
      inventario: it.stock_destino,
      consumo: it.consumo_destino,
      cadencias: ctx.cadencias,
    });
    const clase = it.clase.trim().toUpperCase();
    return {
      ...it,
      clase: ["A", "B", "C"].includes(clase) ? clase : "ninguno",
      bucket,
      stock_seguridad,
    };
  });
}

/**
 * `{bucket: n}` del cliente → Map(bucket → n) solo con buckets 1..9 y n entero en
 * 1..UNIVERSO_MAX. Lo demás se IGNORA.
 *
 * OJO: `universo` es dato REPORTADO por el cliente (el backend no recalcula cuántos
 * productos veía el admin). El límite de confianza es el de un panel de administración:
 * un admin puede declarar un universo falso y marcar un bucket como revisado o no. Acá
 * solo se garantiza que el valor sea acotado y bien formado.
 */
function sanearUniverso(universo) {
  const mapa = new Map();
  if (!universo || typeof universo !== "object") return mapa;
  for (const [k, v] of Object.entries(universo)) {
    const bucket = Number(k);
    if (!BUCKETS.includes(bucket) || String(bucket) !== k) continue;
    if (Number.isInteger(v) && v > 0 && v <= UNIVERSO_MAX) mapa.set(bucket, v);
  }
  return mapa;
}

/**
 * Registra, por bucket publicado, cuánto se publicó y si cuenta como revisado
 * (publicados / universo >= `umbralRevision`, medido AL PUBLICAR — R3.1).
 *
 * - `universo` lo manda el panel: cuántos productos tenía cada bucket en la lista que
 *   el admin estaba viendo. Un bucket que no viene ahí (o con 0) no se registra.
 * - Se cuentan CÓDIGOS distintos: las filas por unidad de medida son un producto.
 * - Sin `items`, se leen del despacho (caso de finalizar un borrador).
 * - Es BEST-EFFORT: la publicación ya ocurrió y es lo que importa; si registrar falla
 *   (p. ej. 045 sin correr) se deja constancia en el log y se sigue.
 *
 * @returns {Promise<{bucket:number, pct:number, revisado:boolean}[]>}
 */
export async function registrarRevision(ctx, { despachoId, destino, universo, items, grupoId = null }) {
  if (!ctx) return [];
  const uni = sanearUniverso(universo);
  if (uni.size === 0) return [];

  try {
    const fuente = items ?? (await RevisionModel.itemsConBucket(despachoId));
    const codigosPorBucket = new Map();
    for (const it of fuente) {
      const b = Number(it.bucket);
      if (!BUCKETS.includes(b)) continue;
      if (!codigosPorBucket.has(b)) codigosPorBucket.set(b, new Set());
      codigosPorBucket.get(b).add(String(it.codigo_item).trim());
    }

    const resumen = [];
    const filas = [];
    for (const [bucket, n] of uni) {
      const publicados = codigosPorBucket.get(bucket)?.size ?? 0;
      if (publicados === 0) continue;
      // Si la lista cambió entre que se cargó y se publicó, el universo nunca puede
      // ser menor que lo publicado (el porcentaje no pasa de 100 %).
      const total = Math.max(n, publicados);
      const pct = publicados / total;
      // Tolerancia de punto flotante: 3/10 debe dar exactamente el 30 %.
      const revisado = pct >= ctx.config.umbralRevision - 1e-9;
      filas.push({
        destino,
        grupo_id: grupoId,
        despacho_id: despachoId,
        bucket,
        universo: total,
        publicados,
        revisado,
      });
      resumen.push({ bucket, pct, revisado });
    }
    await RevisionModel.insertar(filas);
    return resumen;
  } catch (err) {
    console.error(`[priorizacion] no se pudo registrar la revisión de ${despachoId}:`, err.message);
    return [];
  }
}

/**
 * Estado de rotación de los 9 buckets de un destino.
 * `referencia` = última revisión; si el bucket nunca se revisó, la fecha en que se
 * activó la función (R3.3). `diasSinRevision` = días completos desde la referencia.
 *
 * Esta función NO decide si hay aviso: eso depende de qué buckets tienen productos en
 * la lista que el admin tiene cargada (un bucket vacío nunca avisa) y lo resuelve el
 * front con `diasRotacion` de la config.
 *
 * @returns {Promise<{bucket:number, ultimaRevision:string|null, referencia:string|null, diasSinRevision:number|null}[]>}
 *   [] con la bandera apagada o en un flujo sin priorización.
 */
export async function obtenerRevision(destino, { ahora = new Date() } = {}) {
  const ctx = await contextoPriorizacion(destino);
  if (!ctx) return [];
  const ultimas = await RevisionModel.ultimasRevisiones(String(destino).trim());
  const activadaAt = ctx.config.activadaAt ?? null;

  return BUCKETS.map((bucket) => {
    const ultimaRevision = ultimas.get(bucket) ?? null;
    const referencia = ultimaRevision ?? activadaAt;
    const diasSinRevision = referencia
      ? Math.floor((ahora.getTime() - Date.parse(referencia)) / DIA_MS)
      : null;
    return { bucket, ultimaRevision, referencia, diasSinRevision };
  });
}

/**
 * HOOK DE DIFERIDO SIESA / MANIFIESTO (spec R4.5) — se activa en S4.
 *
 * Regla de negocio: una parte que todavía tiene renglones de la cola sin asignar y sin
 * tocar NO debe generar su requisición SIESA ni su manifiesto hasta que "se resuelva"
 * (R9.2) o el admin la cierre. Quien emite esos documentos (`cambiarEstado` → Recolectado
 * y `cargarCamion`) pregunta acá antes de hacerlo.
 *
 * EN S3 NO HAY COLA (no existe `asignado_a`), así que toda parte está resuelta por
 * definición y la función devuelve siempre `{ resuelta: true }`: el comportamiento es
 * idéntico al de antes. S4 reemplaza el cuerpo por la evaluación real (renglones sin tocar
 * sin dueño o en manos de una sesión `activa`) sin tocar a los llamadores.
 *
 * Contrato para S4: devolver `{ resuelta: false, motivo }` mantiene la parte sin
 * requisición/manifiesto; nunca debe lanzar (ante la duda, `resuelta: true`).
 *
 * @param {string} _despachoId
 * @returns {Promise<{resuelta: boolean, motivo?: string}>}
 */
export async function estadoResolucionParte(_despachoId) {
  return { resuelta: true };
}

/* =============================================================================
   Cola por usuario (spec D5, S4b.1). La asignación vive en las funciones PG de la 047
   (`Cola.model`); acá van la compuerta (bandera + Llano), los cupos de la config, la
   transición Creado → En_recoleccion de las partes tocadas y la vista del usuario.
   ============================================================================= */

/** Error de negocio con código estable para que el front distinga el motivo. */
function errorNegocio(status, mensaje, codigo) {
  const e = createError(status, mensaje);
  e.codigo = codigo;
  return e;
}

/** Partes en las que todavía se puede trabajar la cola (mismo criterio que la 047). */
const ESTADOS_VIVOS = new Set(["Creado", "En_recoleccion"]);

const normalizar = (s) => String(s ?? "").trim().toLowerCase();

/** El grupo y el contexto de priorización, o el error que corresponda (404 / 409 inactiva). */
async function grupoConContexto(grupoId) {
  const grupo = await GrupoModel.findById(grupoId);
  if (!grupo) throw createError(404, "Grupo no encontrado");
  const ctx = await contextoPriorizacion(grupo.destino, { estricto: true });
  if (!ctx) {
    throw errorNegocio(
      409,
      "La priorización por usuario no está habilitada para este destino.",
      "PRIORIZACION_INACTIVA",
    );
  }
  return { grupo, ctx };
}

function nombreDe(valor, codigo = "USUARIO_VACIO", mensaje = "Falta identificar al usuario.") {
  const nombre = typeof valor === "string" ? valor.trim() : "";
  if (!nombre) throw errorNegocio(400, mensaje, codigo);
  return nombre;
}

/** Partes donde se puede trabajar la cola: vivas y no inactivas. */
const vivasDe = (partes) =>
  partes.filter((d) => ESTADOS_VIVOS.has(d.estado) && d.inactivo !== true);

/**
 * Cuenta, sobre las filas mínimas de las partes vivas, lo que le toca a un usuario.
 * "Sin tocar" = `esMovibleAParte2` (el mismo predicado de la base y de dividir). La unidad es
 * (parte, código de producto): las presentaciones cuentan una vez, y una unidad con cualquier
 * fila asignada o tocada no está libre (igual que `traslados_reclamar`).
 *  - asignados: unidades con alguna fila asignada al usuario (sin distinguir mayúsculas)
 *  - pendientes: de esas, las que todavía tienen algo sin tocar
 *  - restantes: unidades libres en la cola
 *  - grafias: las escrituras exactas de su nombre en `asignado_a`
 */
function analizarCola(filas, usuario) {
  const yo = normalizar(usuario);
  const unidades = new Map();
  const grafias = new Set();
  for (const f of filas) {
    const clave = `${f.despacho_id}|${f.codigo_item}`;
    if (!unidades.has(clave)) unidades.set(clave, []);
    unidades.get(clave).push(f);
    if (f.asignado_a && normalizar(f.asignado_a) === yo) grafias.add(f.asignado_a);
  }
  let asignados = 0;
  let pendientes = 0;
  let restantes = 0;
  for (const filasUnidad of unidades.values()) {
    if (filasUnidad.some((f) => f.asignado_a && normalizar(f.asignado_a) === yo)) {
      asignados += 1;
      if (filasUnidad.some((f) => DespachoModel.esMovibleAParte2(f))) pendientes += 1;
    }
    if (filasUnidad.every((f) => !f.asignado_a && DespachoModel.esMovibleAParte2(f))) restantes += 1;
  }
  return { asignados, pendientes, restantes, grafias: [...grafias] };
}

/** Ids de las partes Creado del grupo donde el usuario tiene renglones asignados. */
async function partesCreadoConRenglonesDe(grupoId, usuario) {
  const creadas = vivasDe(await GrupoModel.partesDe([grupoId])).filter((d) => d.estado === "Creado");
  if (creadas.length === 0) return [];
  const yo = normalizar(usuario);
  const filas = await ColaModel.leerFilasVivas(creadas.map((d) => d.id));
  const con = new Set(filas.filter((f) => f.asignado_a && normalizar(f.asignado_a) === yo).map((f) => f.despacho_id));
  return creadas.map((d) => d.id).filter((id) => con.has(id));
}

/**
 * "Dame mis productos" / "+40": asigna en orden de prioridad hasta completar el cupo del
 * usuario (cupo inicial de la config; con `extra` suma `cupoExtra`). Los cupos los fija la
 * config, nunca el cliente. Cola vacía = respuesta válida con 0 nuevos.
 *
 * Las partes `Creado` que recibieron renglones pasan a `En_recoleccion` SIN dueño de
 * despacho (una parte agrupada la trabajan varios). Si alguna no se pudo iniciar, la
 * asignación igual queda hecha (es de la base) y se informa en `partes_sin_iniciar`.
 *
 * @returns {Promise<object>} lo que devuelve `traslados_reclamar` + `partes_sin_iniciar`
 */
export async function solicitarCola(grupoId, { usuario, extra = false } = {}) {
  const { grupo, ctx } = await grupoConContexto(grupoId);
  const nombre = nombreDe(usuario);
  if (grupo.estado !== "abierto") {
    throw errorNegocio(409, "El grupo ya está cerrado.", "GRUPO_CERRADO");
  }

  // "+40" ACOTADO: solo se concede cuando el usuario ya no tiene productos pendientes. Así un
  // doble toque o un reintento por red no suma cupo dos veces (el cupo se acumula en la base).
  if (extra === true) {
    const vivas = vivasDe(await GrupoModel.partesDe([grupoId]));
    const filas = await ColaModel.leerFilasVivas(vivas.map((d) => d.id));
    const { pendientes, restantes } = analizarCola(filas, nombre);
    if (pendientes > 0) {
      throw errorNegocio(
        409,
        "Todavía tenés productos sin registrar en tu lista: terminalos antes de pedir más.",
        "CUPO_DISPONIBLE",
      );
    }
    // Nada libre en la cola: sumar cupo no daría nada y se acumularía sin sentido en la base.
    if (restantes === 0) {
      throw errorNegocio(409, "No quedan productos en la cola.", "COLA_VACIA");
    }
  }

  const r = await ColaModel.reclamar({
    grupoId,
    usuario: nombre,
    cupoInicial: ctx.config.cupoInicial,
    cupoExtra: ctx.config.cupoExtra,
    extra: extra === true,
  });

  // Se inician las partes tocadas AHORA y también cualquier parte Creado donde el usuario ya
  // tenga renglones (un inicio que falló antes se cura en la siguiente solicitud).
  const porIniciar = new Set(r?.partes_tocadas ?? []);
  // La asignación YA está hecha en la base: un fallo de lectura acá no puede volverla un 500
  // (el cliente reintentaría y pensaría que no pasó nada). Se sigue con las partes tocadas.
  try {
    for (const id of await partesCreadoConRenglonesDe(grupoId, nombre)) porIniciar.add(id);
  } catch (err) {
    console.error(`[cola] no se pudo buscar partes por iniciar de ${nombre}: ${err.message}`);
  }

  const sinIniciar = [];
  for (const parteId of porIniciar) {
    try {
      // Idempotente: una parte que ya está En_recoleccion se devuelve tal cual.
      await DespachoModel.iniciarRecoleccion(parteId, null);
    } catch (err) {
      sinIniciar.push(parteId);
      console.error(`[cola] no se pudo iniciar la parte ${parteId}: ${err.message}`);
    }
  }
  return { ...r, partes_sin_iniciar: sinIniciar };
}

/** "Terminé mi lista": lo que quedó sin tocar se queda con el usuario y se clasifica al cerrar. */
export async function terminarLista(grupoId, { usuario } = {}) {
  await grupoConContexto(grupoId);
  return ColaModel.terminar({ grupoId, usuario: nombreDe(usuario) });
}

/** "Finalizó jornada laboral": lo sin tocar vuelve a la cola (con intercambio); nada se clasifica. */
export async function liberarSesion(grupoId, { usuario } = {}) {
  await grupoConContexto(grupoId);
  return ColaModel.liberar({ grupoId, usuario: nombreDe(usuario), motivo: "jornada" });
}

/** El admin cierra la sesión de un usuario con la misma semántica que "Finalizó jornada". */
export async function forzarCierreSesion(grupoId, { usuario, admin } = {}) {
  await grupoConContexto(grupoId);
  const quien = nombreDe(usuario);
  const adminId = nombreDe(admin, "ADMIN_REQUERIDO", "Falta identificar al administrador.");
  return ColaModel.liberar({ grupoId, usuario: quien, motivo: "forzado", forzadoPor: adminId });
}

/**
 * Vista de la cola para un usuario: sus renglones (de partes vivas), el estado de su sesión
 * y cuántos productos quedan libres en la cola.
 *
 * "Sin tocar" = `esMovibleAParte2` (el mismo predicado de la base y de dividir). La unidad
 * es (parte, código de producto): las presentaciones de un producto cuentan una sola vez, y
 * una unidad con cualquier fila asignada o tocada no está libre (igual que `traslados_reclamar`).
 *
 * @param {object} ctx - contexto de priorización
 * @param {string} grupoId
 * @param {object[]} partes - despachos del grupo (con `id`, `estado`, `inactivo`)
 * @param {string} usuario
 */
export async function vistaUsuario(ctx, grupoId, partes, usuario) {
  const vivas = vivasDe(partes).map((d) => d.id);
  const [sesion, filas] = await Promise.all([
    ColaModel.sesionDe(grupoId, usuario),
    ColaModel.leerFilasVivas(vivas),
  ]);
  const { asignados, pendientes, restantes, grafias } = analizarCola(filas, usuario);

  const mios = await ColaModel.itemsAsignadosA(vivas, grafias);
  const prioridad = (it) => Number(it.bucket ?? 99);
  mios.sort(
    (a, b) =>
      prioridad(a) - prioridad(b) ||
      (Number(b.consumo_destino) || 0) - (Number(a.consumo_destino) || 0) ||
      String(a.codigo_item).localeCompare(String(b.codigo_item)) ||
      String(a.id).localeCompare(String(b.id)),
  );

  return {
    items: mios,
    sesion: {
      estado: sesion?.estado ?? null,
      cupo: sesion?.cupo ?? ctx.config.cupoInicial,
      asignados,
      pendientes,
    },
    cola: { restantes },
  };
}

/**
 * ¿Las escrituras de recolección de este despacho deben exigir que el renglón sea del
 * escritor? Solo con la capacidad 047, un flujo con priorización, una parte AGRUPADA y la
 * bandera encendida. Todo lo demás (Machado, despacho suelto, bandera apagada) conserva el
 * comportamiento de siempre.
 *
 * Sin consultas extra: `grupo_id` y `destino` los trae `assertPuedeRecolectar`, y la config
 * solo se lee para una parte agrupada de Llano. FAIL-CLOSED: si esa lectura falla, lanza 503
 * CONFIG_NO_DISPONIBLE (jamás devuelve false: abriría el candado a ciegas).
 *
 * @param {{id: string, destino: string, grupo_id?: string|null}} despacho
 */
export async function exigeAsignacion(despacho) {
  if (!DespachoModel.capacidades.asignacion) return false;
  if (getFlujoPorDestino(String(despacho.destino ?? "").trim())?.priorizacion !== true) return false;
  if (!despacho.grupo_id) return false;
  return (await contextoPriorizacion(despacho.destino, { estricto: true })) != null;
}
