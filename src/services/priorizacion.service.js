import * as ConfigModel from "../models/Config.model.js";
import * as RevisionModel from "../models/Revision.model.js";
import * as RiesgoModel from "../models/Riesgo.model.js";
import * as GrupoModel from "../models/Grupo.model.js";
import * as ColaModel from "../models/Cola.model.js";
import * as CierreFallosModel from "../models/CierreFallos.model.js";
import * as UbicacionModel from "../models/Ubicacion.model.js";
import * as DespachoModel from "../models/Despacho.model.js";
import { createError } from "../middleware/errorHandler.js";
import { getFlujoPorDestino } from "../config/flujos.js";
import { calcularBucket, compararPrioridad, UNIVERSO_MAX } from "./priorizacionBuckets.js";
import * as Resolucion from "./priorizacionResolucion.js";
import { enParalelo } from "./enParalelo.js";
import { categoriasPisoDe, esPisoPorUnidad, normalizarCategoria, unidadesDePiso } from "./categoriaPiso.js";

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
 * Con `sinCadencias` no lee la config de reposición (devuelve `cadencias: null`): para quien
 * solo necesita la config de priorización (el aviso de capacidad) y ahorra esa consulta.
 *
 * @returns {Promise<{flujo: object, config: object, cadencias: {A:number,B:number,C:number}|null}|null>}
 */
export async function contextoPriorizacion(destino, { estricto = false, sinCadencias = false } = {}) {
  const flujo = getFlujoPorDestino(String(destino ?? "").trim());
  if (flujo?.priorizacion !== true) return null;
  // FAIL-SAFE: esta función corre en el camino de publicar de Llano, que hoy funciona
  // sin leer esta config. Si la lectura falla (red, Supabase), se trata como bandera
  // APAGADA: se publica igual, sin foto ni revisión. Nunca debe tumbar una publicación.
  try {
    const config = await ConfigModel.obtenerPriorizacion();
    if (config?.activa !== true) return null;
    if (sinCadencias) return { flujo, config, cadencias: null };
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

/* =============================================================================
   Aviso de capacidad (spec D7, S6): productos que llegan seguido al destino sin stock.

   Sin migración: lee la foto que la 045 estampa en cada renglón al publicar (`stock_destino`,
   `stock_seguridad`) y el grupo de la 046. Una REQUISICIÓN es la unidad de conteo:
     - con grupo: el grupo (todas sus partes y publicaciones cuentan una vez);
     - sin grupo (división legacy): el despacho raíz, subiendo por `parte_de`;
     - un despacho suelto: él mismo.
   Un producto ausente de una requisición cuenta como "sin riesgo" (R7.2).
   ============================================================================= */

/**
 * Fecha con la que se ordena una requisición: la de su primera publicación. Un despacho sin
 * fecha válida se ordena como el más viejo (0).
 */
const fechaDe = (d) => Date.parse(d.publicado_at ?? d.created_at) || 0;

/**
 * ¿El renglón estaba en riesgo cuando se publicó? Sin foto de inventario no se puede saber.
 * Historia anterior a la activación (sin `stock_seguridad`): solo se evalúa inventario <= 0.
 */
function enRiesgo(it) {
  if (it.stock_destino == null) return false;
  const inv = Number(it.stock_destino);
  if (!Number.isFinite(inv)) return false;
  if (inv <= 0) return true;
  if (it.stock_seguridad == null) return false;
  return inv <= Number(it.stock_seguridad);
}

// Tope de la ventana que se evalúa, sea cual sea la config: acota la lectura de renglones.
const VENTANA_MAXIMA = 20;
// Niveles de `parte_de` que se suben a buscar la raíz. Una cadena real tiene 2 o 3; es solo
// una guarda contra ciclos y datos corruptos.
const NIVELES_RAIZ = 5;
// Lotes de renglones leídos a la vez (lectura informativa: paralelismo modesto).
const PARALELO_ITEMS = 4;

/**
 * Clave de requisición de cada despacho. Primero se resuelve la RAÍZ de su cadena `parte_de`
 * (los padres que no vinieron en la lectura reciente se piden aparte, una vuelta por nivel) y
 * luego se pone la clave: el grupo de la raíz si lo tiene, si no el propio grupo del despacho,
 * si no la raíz misma. Así una cadena mixta (hija sin grupo, padre con grupo) cuenta una vez.
 * @returns {Promise<Map<string, string>>} despacho_id → clave
 */
async function clavesDeRequisicion(despachos) {
  const porId = new Map(despachos.map((d) => [d.id, d]));
  const faltantes = (lista) => [
    ...new Set(lista.filter((d) => d.parte_de && !porId.has(d.parte_de)).map((d) => d.parte_de)),
  ];
  let faltan = faltantes(despachos);
  for (let nivel = 0; faltan.length && nivel < NIVELES_RAIZ; nivel++) {
    const traidos = await RiesgoModel.despachosPorId(faltan);
    for (const t of traidos) porId.set(t.id, t);
    faltan = faltantes(traidos);
  }
  // Raíz: el último eslabón conocido. Si su padre no se pudo resolver (tope o dato faltante),
  // el id de ese padre hace de raíz (sin grupo conocido).
  const raiz = (d) => {
    const visto = new Set();
    let actual = d;
    while (actual.parte_de && porId.has(actual.parte_de) && !visto.has(actual.id)) {
      visto.add(actual.id);
      actual = porId.get(actual.parte_de);
    }
    return actual.parte_de && !porId.has(actual.parte_de)
      ? { id: actual.parte_de, grupo_id: null }
      : actual;
  };
  const claves = new Map();
  for (const d of despachos) {
    const r = raiz(d);
    const grupo = r.grupo_id || d.grupo_id;
    claves.set(d.id, grupo ? `g:${grupo}` : `d:${r.id}`);
  }
  return claves;
}

/**
 * Productos en riesgo de capacidad de un destino: los que estuvieron en inventario 0 o
 * <= stock de seguridad en `riesgo.veces` de las últimas `riesgo.ventana` requisiciones
 * (la ventana efectiva nunca pasa de `VENTANA_MAXIMA`).
 *
 * `ventana` en la respuesta es cuántas requisiciones se evaluaron (menos que la ventana de la
 * config si todavía no hay tantas, S4). Solo se informan los productos marcados.
 *
 * Un código con varias UM (varios renglones por requisición) está en riesgo en esa requisición
 * si CUALQUIERA de sus renglones lo está; la requisición cuenta una sola vez.
 *
 * Con la bandera apagada, en Machado o con la config ilegible devuelve {} sin leer nada de
 * despachos (la lectura es informativa y no debe tumbar la pantalla de generación).
 *
 * @returns {Promise<Record<string, {veces:number, ventana:number}>>}
 */
export async function obtenerRiesgoCapacidad(destino) {
  const ctx = await contextoPriorizacion(destino, { sinCadencias: true });
  if (!ctx) return {};
  const ventana = Math.min(ctx.config.riesgo.ventana, VENTANA_MAXIMA);
  // `veces` nunca puede superar la ventana efectiva: si no, ningún producto llegaría a marcarse.
  const veces = Math.min(ctx.config.riesgo.veces, ventana);
  const dest = String(destino).trim();

  const despachos = await RiesgoModel.despachosRecientes(dest);
  if (!despachos.length) return {};

  const claves = await clavesDeRequisicion(despachos);
  const requisiciones = new Map(); // clave → { fecha, ids[] }
  for (const d of despachos) {
    const k = claves.get(d.id);
    const r = requisiciones.get(k) ?? { fecha: Infinity, ids: [] };
    r.fecha = Math.min(r.fecha, fechaDe(d));
    r.ids.push(d.id);
    requisiciones.set(k, r);
  }
  const ultimas = [...requisiciones.values()].sort((a, b) => b.fecha - a.fecha).slice(0, ventana);

  const claveDeDespacho = new Map();
  ultimas.forEach((r, i) => r.ids.forEach((id) => claveDeDespacho.set(id, i)));
  const todos = [...claveDeDespacho.keys()];
  const lotes = [];
  for (let i = 0; i < todos.length; i += RiesgoModel.LOTE_IDS) {
    lotes.push(todos.slice(i, i + RiesgoModel.LOTE_IDS));
  }
  const items = [];
  await enParalelo(lotes, async (lote) => items.push(...(await RiesgoModel.itemsDe(lote))), PARALELO_ITEMS);

  // codigo → requisiciones (índices) donde estuvo en riesgo. Un Set: partes y UM cuentan una vez.
  const enRiesgoPor = new Map();
  for (const it of items) {
    if (!enRiesgo(it)) continue;
    const i = claveDeDespacho.get(it.despacho_id);
    if (i === undefined) continue;
    const codigo = String(it.codigo_item);
    if (!enRiesgoPor.has(codigo)) enRiesgoPor.set(codigo, new Set());
    enRiesgoPor.get(codigo).add(i);
  }

  const out = {};
  for (const [codigo, set] of enRiesgoPor) {
    if (set.size >= veces) out[codigo] = { veces: set.size, ventana: ultimas.length };
  }
  return out;
}

/* =============================================================================
   Resolución de una parte y cierre automático (spec D9, R9.2, R9.5; S4b.3).

   Una parte En_recoleccion de un grupo está RESUELTA cuando no le queda ningún renglón sin
   tocar que esté sin dueño (cola) o en manos de una sesión `activa` (ver
   `priorizacionResolucion.js`). Al resolverse pasa SOLA a Pendiente_carga, y ese cierre va por
   el mismo `cambiarEstado` de siempre (validación de canastillas, auto-clasificación y correo
   de cierre): acá no se reimplementa nada de eso.
   ============================================================================= */

/**
 * Punto de enganche del cierre de partes. `despacho.service` registra `cambiarEstado` al
 * cargarse. No se importa ese servicio desde acá a propósito: él ya importa este módulo (un
 * ciclo) y arrastraría SIESA, correos y Excel a todo lo que use la cola.
 *
 * @type {((parteId: string) => Promise<unknown>)|null}
 */
let cerrarParteFn = null;

/** @param {((parteId: string) => Promise<unknown>)|null} fn - pasa la parte a Pendiente_carga */
export function registrarCierreDePartes(fn) {
  cerrarParteFn = typeof fn === "function" ? fn : null;
}

/**
 * Enganches de «Cerrar traslado» (056), por la MISMA razón que `registrarCierreDePartes`: el cierre
 * necesita la validación de canastillas, la auto-clasificación y los correos de `despacho.service`,
 * que ya importa este módulo. Los registra `despacho.service` al cargarse.
 *
 * @typedef {object} EnganchesCierreTraslado
 * @property {(parteId: string) => Promise<unknown>} validarParaFinalizar - canastillas abiertas / totales
 * @property {(parteId: string) => Promise<unknown>} efectosPostCierre - clasificación + correo de cierre
 * @property {(parteId: string, cierre: object) => Promise<unknown>} avisarSinCompletar - correo del cierre sin completar
 */
/** @type {EnganchesCierreTraslado|null} */
let enganchesCierreTraslado = null;

/** @param {EnganchesCierreTraslado|null} hooks */
export function registrarEnganchesCierreTraslado(hooks) {
  enganchesCierreTraslado = hooks && typeof hooks === "object" ? hooks : null;
}

/**
 * Último fallo del cierre por parte (para mostrarlo "bloqueada: motivo" al admin).
 * RESPALDO en memoria del proceso (por instancia): la fuente es la tabla `traslados_cierre_fallos`
 * (049, `CierreFallos.model`), que sobrevive a reinicios y ven todas las instancias. El Map se
 * escribe siempre y se lee solo si la tabla no tiene la parte (o no se puede leer / no existe).
 * Que una parte está lista y sin cerrar se deduce siempre de los datos (En_recoleccion +
 * resuelta), con o sin este mapa.
 * `persistido: false` = el INSERT en la tabla falló de forma transitoria (la tabla puede leerse y no
 * tener la fila): mientras la tabla no tenga fila, ese motivo local se sigue mostrando. Con
 * `persistido: true` la tabla es la fuente y una lectura SIN fila significa "ya se limpió" (otra
 * instancia, la compuerta): el Map se purga.
 * @type {Map<string, {motivo: string, codigo: string|null, intentos: number, ultima_at: string, persistido: boolean}>}
 */
const fallosCierre = new Map();

/**
 * Códigos estables de las carreras de estado (los pone `Despacho.model`: `updateStatus` e
 * `iniciarRecoleccion`). Se reconocen por código y no por texto; el texto queda como respaldo
 * para errores viejos sin código.
 */
const CODIGOS_CARRERA = new Set(["TRANSICION_INVALIDA", "ESTADO_CAMBIADO", "PARTE_YA_TOMADA"]);

/** El cierre perdió una carrera: otro ya movió la parte. No es un bloqueo. */
function esCarreraDeCierre(err) {
  if (err?.statusCode !== 409) return false;
  if (CODIGOS_CARRERA.has(err.codigo)) return true;
  return !err.codigo && /cambió de estado|Transición inválida/i.test(String(err.message || ""));
}

const MENSAJE_SIN_RESOLVER = "La parte todavía tiene productos sin resolver.";

/**
 * Motivo que ve el admin cuando el error del cierre no trae mensaje. NO es el default de la RPC
 * (`CierreFallosModel.MOTIVO_POR_DEFECTO`, igual al de la 049): este lleva el consejo de la UI.
 */
const MOTIVO_UI_POR_DEFECTO = "El cierre de la parte falló. Reintentá con «cerrar parte».";

/**
 * Fallos que NO se registran: no son accionables para el admin. Las carreras (otro ya movió la
 * parte), PARTE_SIN_RESOLVER (la parte volvió a tener cola: se resuelve sola) y COLA_OCUPADA
 * (503 por lock_timeout: se reintenta).
 */
function esFalloNoRegistrable(err) {
  return (
    esCarreraDeCierre(err) ||
    err?.codigo === "PARTE_SIN_RESOLVER" ||
    err?.codigo === "PARTE_NO_EXISTE" || // la parte se borró a mitad del cierre: no hay a quién colgarle el fallo
    err?.codigo === "COLA_OCUPADA"
  );
}

/** Mensaje apto para el admin: los errores de negocio se muestran, los internos no. */
function motivoDeFallo(err) {
  if (err?.statusCode && err.statusCode < 500) {
    // Nunca en blanco: la tabla exige motivo <> '' y el admin necesita leer algo.
    return String(err.message ?? "").trim() || MOTIVO_UI_POR_DEFECTO;
  }
  return "El cierre de la parte falló por un error interno. Reintentá con «cerrar parte».";
}

/**
 * Registra el fallo real de un cierre: Map local (siempre) + tabla (best-effort). NUNCA lanza:
 * el error original del cierre es el que importa y no se puede tapar con uno de persistencia.
 */
async function registrarFallo(parteId, err) {
  const motivo = motivoDeFallo(err);
  const codigo = err?.codigo ?? null;
  const ahora = new Date().toISOString();
  const entrada = {
    motivo,
    codigo,
    intentos: (fallosCierre.get(parteId)?.intentos ?? 0) + 1,
    ultima_at: ahora,
    // Nace SIN persistir: una lectura concurrente (resolucionDePartes) que ocurra antes de que el
    // INSERT aterrice debe seguir viendo este motivo en vez de purgarlo. Pasa a true solo al confirmar.
    persistido: false,
  };
  fallosCierre.set(parteId, entrada);
  try {
    const guardado = await CierreFallosModel.registrar(parteId, { motivo, codigo });
    // `false`: la parte ya no está En_recoleccion (se cerró o reabrió mientras tanto): no hay fallo
    // que mostrar. `null` (049 sin aplicar) deja la entrada: la tabla tampoco se podrá leer.
    if (guardado === false) {
      if (fallosCierre.get(parteId) === entrada) fallosCierre.delete(parteId);
    } else {
      entrada.persistido = true;
    }
  } catch (e) {
    // Fallo TRANSITORIO con la tabla quizá legible: sigue persistido:false y el motivo local se
    // muestra mientras la tabla no tenga fila (ver `resolucionDePartes`).
    console.warn(`[cola] no se pudo guardar el fallo de cierre de la parte ${parteId}: ${e?.message}`);
  }
}

/**
 * Olvida el fallo de una parte (cierre exitoso o reapertura): Map + tabla (best-effort). NUNCA lanza.
 */
export async function limpiarFallo(parteId) {
  fallosCierre.delete(parteId);
  try {
    await CierreFallosModel.limpiar(parteId);
  } catch (e) {
    console.warn(`[cola] no se pudo limpiar el fallo de cierre de la parte ${parteId}: ${e?.message}`);
  }
}

/** Forma pública del bloqueo: `at` es alias de `ultima_at` (compatibilidad con el front anterior). */
function aBloqueo(f) {
  if (!f) return null;
  return {
    motivo: f.motivo,
    codigo: f.codigo ?? null,
    intentos: f.intentos ?? 1,
    ultima_at: f.ultima_at,
    at: f.ultima_at,
  };
}

/**
 * Cierra UNA parte ya resuelta por el punto de cierre. Nunca lanza.
 * @returns {Promise<{cerrada: boolean, bloqueo?: {parte_id, motivo, codigo}, sin_resolver?: boolean}>} `sin_resolver`: la compuerta (050) vio la parte con cola o dueños bloqueantes
 *   (no es un fallo: se resuelve sola y no se registra)
 */
async function intentarCerrarParte(parteId) {
  if (!cerrarParteFn) {
    console.warn(`[cola] no hay punto de cierre registrado: la parte ${parteId} queda sin cerrar`);
    return { cerrada: false };
  }
  try {
    await cerrarParteFn(parteId);
  } catch (err) {
    if (esFalloNoRegistrable(err)) {
      if (err?.codigo === "PARTE_SIN_RESOLVER") {
        // No debería pasar: se cierra solo una parte ya resuelta. Si ocurre (la compuerta de la 050
        // la vio con cola o dueño bloqueante) hay que poder encontrarlo en el log.
        // Carrera benigna y documentada (G2.7): un liberar / terminar cambió la parte entre la
        // evaluación y la compuerta. Se resuelve sola: aviso (no error) con el id para rastrearla.
        console.warn(`[cola] la parte ${parteId} se evaluó resuelta pero la compuerta dijo PARTE_SIN_RESOLVER (carrera): se reevalúa`);
        return { cerrada: false, sin_resolver: true };
      }
      if (!esCarreraDeCierre(err)) {
        console.warn(`[cola] cierre de la parte ${parteId} no completado (${err.codigo}): se reintenta`);
      }
      return { cerrada: false };
    }
    const bloqueo = { parte_id: parteId, motivo: motivoDeFallo(err), codigo: err?.codigo ?? null };
    await registrarFallo(parteId, err);
    console.error(`[cola] no se pudo cerrar la parte ${parteId}: ${err?.message}`);
    return { cerrada: false, bloqueo };
  }
  await limpiarFallo(parteId);
  return { cerrada: true };
}

/** Renglones de las partes dadas (columnas mínimas) y estado de sesión de cada usuario del grupo. */
async function leerEstadoDeResolucion(grupoId, parteIds) {
  const [filas, sesiones] = await Promise.all([
    ColaModel.leerFilasVivas(parteIds),
    ColaModel.sesionesDelGrupo(grupoId),
  ]);
  return { filas, sesiones, estados: Resolucion.estadoPorUsuario(sesiones) };
}

function agruparPorParte(filas) {
  const porParte = new Map();
  for (const f of filas) {
    if (!porParte.has(f.despacho_id)) porParte.set(f.despacho_id, []);
    porParte.get(f.despacho_id).push(f);
  }
  return porParte;
}

/**
 * Evalúa las partes En_recoleccion del grupo y cierra las que quedaron resueltas (R9.2).
 * Corre después de cada terminar / liberar / forzar cierre / reclamar.
 *
 * - Una parte SIN renglones no se cierra sola (no hay nada que contar).
 * - Si el cierre falla (p. ej. canastillas abiertas) la parte queda En_recoleccion y sale en
 *   `bloqueadas` con el motivo; el admin lo ve en la vista del grupo.
 * - Puede lanzar si no se pueden LEER los datos: los llamadores de la cola lo tragan
 *   (`evaluarResolucion`) porque la asignación ya se hizo en la base.
 *
 * @returns {Promise<{cerradas: string[], bloqueadas: {parte_id: string, motivo: string, codigo: string|null}[],
 *   sin_resolver: {parte_id: string, mensaje: string}[]}>} `sin_resolver`: partes con renglones que
 *   todavía no están resueltas (cola o dueño bloqueante)
 */
export async function resolverGrupo(grupoId, { partes } = {}) {
  const resultado = { cerradas: [], bloqueadas: [], sin_resolver: [] };
  const todas = partes ?? (await GrupoModel.partesDe([grupoId]));
  const enRecoleccion = todas.filter((d) => d.estado === "En_recoleccion" && d.inactivo !== true);
  if (enRecoleccion.length === 0) return resultado;

  const { filas, estados } = await leerEstadoDeResolucion(
    grupoId,
    enRecoleccion.map((d) => d.id),
  );
  const porParte = agruparPorParte(filas);
  for (const parte of enRecoleccion) {
    const suyas = porParte.get(parte.id) ?? [];
    if (suyas.length === 0) continue;
    const resolucion = Resolucion.calcularResolucion(suyas, estados);
    if (!resolucion.resuelta) {
      resultado.sin_resolver.push({ parte_id: parte.id, mensaje: Resolucion.mensajeResolucion(resolucion) });
      continue;
    }
    const r = await intentarCerrarParte(parte.id);
    if (r.cerrada) resultado.cerradas.push(parte.id);
    if (r.bloqueo) resultado.bloqueadas.push(r.bloqueo);
    // La compuerta (050) la vio con cola / dueños bloqueantes (carrera con un liberar): sigue sin resolver.
    if (r.sin_resolver) {
      resultado.sin_resolver.push({ parte_id: parte.id, mensaje: await mensajeSinResolver(grupoId, parte.id) });
    }
  }
  return resultado;
}

/**
 * Detalle para el admin de una parte que la compuerta dijo sin resolver: se re-lee UNA vez y se usa
 * el mensaje normal de la resolución. Si la lectura falla (o ya se ve resuelta: otra carrera) va el
 * texto neutro; nunca lanza.
 */
async function mensajeSinResolver(grupoId, parteId) {
  try {
    const { filas, estados } = await leerEstadoDeResolucion(grupoId, [parteId]);
    const r = Resolucion.calcularResolucion(filas, estados);
    return r.resuelta ? MENSAJE_SIN_RESOLVER : Resolucion.mensajeResolucion(r);
  } catch {
    return MENSAJE_SIN_RESOLVER;
  }
}

/** `resolverGrupo` para los endpoints de la cola: un fallo de lectura se informa pero no tumba la respuesta. */
async function evaluarResolucion(grupoId) {
  try {
    return await resolverGrupo(grupoId);
  } catch (err) {
    console.error(`[cola] no se pudo evaluar la resolución del grupo ${grupoId}: ${err.message}`);
    return { cerradas: [], bloqueadas: [], error: true };
  }
}

/**
 * Resolución de cada parte VIVA del grupo para la vista del admin (R9.5):
 * `esperando` (renglones en la cola), `bloqueada_por_usuario` (una sesión activa retiene sin
 * tocar) o `resuelta`. Una parte En_recoleccion ya resuelta tiene `cierre_pendiente: true`
 * (nadie la cerró todavía o el cierre falló: `bloqueo` trae el motivo si se conoce).
 * Una parte que ya salió de recolección no tiene resolución.
 *
 * @returns {Promise<{resoluciones: Map<string, object|null>, filas: object[]}>} `filas` son
 *   los renglones mínimos de las partes vivas (se reutilizan para la vista del usuario).
 */
export async function resolucionDePartes(grupoId, despachos, { sesiones: conSesiones = false } = {}) {
  const vivas = vivasDe(despachos);
  const resoluciones = new Map(despachos.map((d) => [d.id, null]));
  if (vivas.length === 0) return { resoluciones, filas: [], ...(conSesiones ? { sesiones: { grupo: [], porParte: new Map() } } : {}) };

  const { filas, sesiones, estados } = await leerEstadoDeResolucion(
    grupoId,
    vivas.map((d) => d.id),
  );
  const porParte = agruparPorParte(filas);
  const calculadas = vivas.map((d) => {
    const r = Resolucion.calcularResolucion(porParte.get(d.id) ?? [], estados);
    return { d, r, cierrePendiente: d.estado === "En_recoleccion" && r.resuelta && r.total > 0 };
  });

  // La tabla de fallos se lee SOLO si alguna parte tiene el cierre pendiente (una consulta, en
  // lote). Si no se puede leer (o no existe todavía) se usa el Map de esta instancia.
  let enBase = null;
  const pendientes = calculadas.filter((c) => c.cierrePendiente).map((c) => c.d.id);
  if (pendientes.length > 0) {
    try {
      enBase = await CierreFallosModel.leerDe(pendientes);
    } catch (e) {
      console.warn(`[cola] no se pudieron leer los fallos de cierre: ${e?.message}`);
    }
  }

  for (const { d, r, cierrePendiente } of calculadas) {
    // La tabla manda cuando se pudo leer: sin fila ahí NO hay bloqueo (un Map viejo de esta
    // instancia no debe inventarlo). El Map solo sirve si la tabla no se pudo leer (enBase === null)
    // o si el INSERT de esta instancia falló de forma transitoria (`persistido: false`): hasta que
    // la tabla tenga fila, ese motivo local es lo único que sabemos.
    let guardado;
    if (!enBase) {
      guardado = fallosCierre.get(d.id);
    } else {
      guardado = enBase.get(d.id);
      if (!guardado) {
        const local = fallosCierre.get(d.id);
        if (local?.persistido === false) guardado = local;
        else if (local) fallosCierre.delete(d.id); // la tabla ya no lo tiene: se limpió en otra parte
      }
    }
    const bloqueo = cierrePendiente ? aBloqueo(guardado) : null;
    resoluciones.set(d.id, {
      estado: r.estado,
      en_cola: r.en_cola,
      bloqueada_por: r.bloqueada_por,
      cierre_pendiente: cierrePendiente,
      bloqueo,
      mensaje: cierrePendiente ? (bloqueo?.motivo ?? "Resuelta: lista para cerrar.") : Resolucion.mensajeResolucion(r),
    });
  }
  // Resumen por despachador (opt-in): sale de los mismos renglones y sesiones ya leídos.
  return { resoluciones, filas, ...(conSesiones ? { sesiones: Resolucion.resumenSesiones(sesiones, filas) } : {}) };
}

/**
 * `contextoPriorizacion` estricto, memoizado en `memo` (un objeto que crea el llamador por
 * invocación): una transición que necesita la config dos veces la lee una sola. Un error NO se
 * memoiza (lanza). Sin `memo`, lee siempre.
 */
async function contextoEstricto(destino, memo) {
  if (memo && "ctx" in memo) return memo.ctx;
  const ctx = await contextoPriorizacion(destino, { estricto: true });
  if (memo) memo.ctx = ctx;
  return ctx;
}

/**
 * HOOK DE DIFERIDO SIESA / MANIFIESTO (spec R4.5).
 *
 * Una parte que todavía tiene renglones sin tocar sin dueño o en manos de una sesión activa
 * NO debe generar su requisición SIESA ni su manifiesto hasta que se resuelva (R9.2) o el
 * admin la cierre. Quien emite esos documentos (`cambiarEstado` → Recolectado y
 * `cargarCamion`) pregunta acá antes de hacerlo.
 *
 * Recibe la fila del despacho que el llamador YA tiene (`id`, `grupo_id`, `destino`): un
 * despacho suelto (sin grupo, caso de Machado) responde sin una sola consulta. Con un id
 * (string) lee la cabecera.
 *
 * FAIL-CLOSED en una parte AGRUPADA de un flujo con priorización: si la config o los renglones /
 * sesiones no se pueden leer, LANZA 503 (CONFIG_NO_DISPONIBLE / RESOLUCION_NO_DISPONIBLE) y el
 * llamador no emite el documento: antes que emitir una requisición de una parte que quizá tiene
 * cola, se frena (reintentar es barato; una requisición de más, no). El fail-open queda solo donde
 * no hay grupo (`grupo_id` nulo: Machado, legado) o la bandera está APAGADA, que no tocan la cola.
 *
 * @param {string|{id: string, grupo_id?: string|null, destino?: string}} parte
 * @returns {Promise<{resuelta: boolean, motivo?: string}>}
 * @throws 503 si en una parte agrupada no se puede determinar
 */
export async function estadoResolucionParte(parte, { memo, usuario } = {}) {
  const cab = typeof parte === "string" ? await leerCabeceraParte(parte) : parte;
  if (!cab?.grupo_id) return { resuelta: true };
  if (getFlujoPorDestino(String(cab.destino ?? "").trim())?.priorizacion !== true) {
    return { resuelta: true };
  }
  // Estricto: un error de config LANZA 503 (no equivale a "bandera apagada").
  if (!(await contextoEstricto(cab.destino, memo))) return { resuelta: true };

  let r;
  let propio = { estado: null, pendientes: 0 };
  try {
    const { filas, estados } = await leerEstadoDeResolucion(cab.grupo_id, [cab.id]);
    r = Resolucion.calcularResolucion(filas, estados);
    propio = situacionDelUsuario(filas, estados, usuario);
  } catch (err) {
    console.error(`[priorizacion] no se pudo evaluar la resolución de la parte ${cab.id}: ${err.message}`);
    throw errorNegocio(
      503,
      "No se pudo verificar si la parte tiene productos sin resolver. Reintentá en unos segundos.",
      "RESOLUCION_NO_DISPONIBLE",
    );
  }
  if (r.resuelta) return { resuelta: true };
  return {
    resuelta: false,
    motivo: `Esta parte todavía tiene productos sin resolver. ${Resolucion.mensajeResolucion(r)}`,
    // Solo cola (nadie retiene renglones sin tocar): el despachador debe pedir más, no soltar lo suyo.
    soloCola: r.bloqueada_por.length === 0 && r.en_cola > 0,
    // Quien intenta cerrar: el estado de su sesión y sus renglones sin tocar EN ESTA parte.
    estadoUsuario: propio.estado,
    pendientesUsuario: propio.pendientes,
  };
}

/** Estado de la sesión más reciente de `usuario` y cuántos renglones sin tocar retiene en `filas`. */
function situacionDelUsuario(filas, estados, usuario) {
  const clave = String(usuario ?? "").trim().toLowerCase();
  if (!clave) return { estado: null, pendientes: 0 };
  const pendientes = (filas || []).filter(
    (f) => String(f.asignado_a ?? "").trim().toLowerCase() === clave && DespachoModel.esMovibleAParte2(f),
  ).length;
  return { estado: estados.get(clave) ?? null, pendientes };
}

/** Cabecera mínima de una parte por id; un error de lectura es 503 (no se sabe si está agrupada). */
async function leerCabeceraParte(id) {
  try {
    return await DespachoModel.findParteDeGrupo(id);
  } catch (err) {
    console.error(`[priorizacion] no se pudo leer la parte ${id}: ${err.message}`);
    throw errorNegocio(503, "No se pudo leer la parte. Reintentá en unos segundos.", "RESOLUCION_NO_DISPONIBLE");
  }
}

/**
 * ¿El paso a Pendiente_carga de esta parte debe ir por la compuerta atómica de la 050?
 * Solo una parte AGRUPADA de un flujo con priorización y con la bandera encendida; una parte suelta
 * (Machado, Llano sin agrupar) o la bandera apagada responden `false` SIN consultas. La config se
 * lee estricta (503 si no se puede: no se asume "sin compuerta") y se comparte vía `memo`.
 *
 * @param {{id: string, grupo_id?: string|null, destino?: string}} actual - fila que `updateStatus` ya leyó
 * @returns {Promise<boolean>}
 */
export async function requiereCompuertaDeCierre(actual, { memo } = {}) {
  if (!actual?.grupo_id) return false;
  if (getFlujoPorDestino(String(actual.destino ?? "").trim())?.priorizacion !== true) return false;
  return Boolean(await contextoEstricto(actual.destino, memo));
}

/**
 * Pasa la parte a Pendiente_carga por `traslados_cerrar_parte_resuelta` (050): re-verifica bajo el
 * lock del grupo que sigue En_recoleccion y está resuelta, escribe el estado y borra su fallo de
 * cierre en la misma transacción.
 * Devuelve la cabecera actualizada, o `null` si la función no está aplicada (el llamador sigue con
 * el UPDATE de siempre). Lanza 409 PARTE_SIN_RESOLVER / ESTADO_CAMBIADO o 503 COLA_OCUPADA.
 * La compuerta ya borró la fila de fallo; el `limpiarFallo` del llamador es idempotente y corre igual.
 */
export async function cerrarParteConCompuerta(actual) {
  const fila = await ColaModel.cerrarParteResuelta({ grupoId: actual.grupo_id, parteId: actual.id });
  if (!fila) return null;
  fallosCierre.delete(actual.id);
  return fila;
}

/**
 * Alcance de la auto-clasificación al pasar a Pendiente_carga (spec R8.1).
 *
 * Con la bandera encendida y una parte AGRUPADA de un flujo con priorización, solo se
 * clasifican los renglones sin tocar de quien declaró terminar (`terminada`); nunca los sin
 * dueño ni los de una sesión `activa` o `liberada`.
 *
 * @param {{id: string, grupo_id?: string|null, destino?: string}} despacho
 * @returns {Promise<((item: object) => boolean)|null>} predicado de alcance, o `null` =
 *   comportamiento de siempre (clasificar todo lo sin tocar). Un despacho suelto (Machado,
 *   Llano sin agrupar) devuelve null SIN consultas. Con la bandera ilegible LANZA 503
 *   (fail-closed): el llamador deja sin clasificar antes que clasificar de más.
 */
export async function alcanceDeClasificacion(despacho, { memo } = {}) {
  if (!despacho?.grupo_id) return null;
  if (getFlujoPorDestino(String(despacho.destino ?? "").trim())?.priorizacion !== true) return null;
  const ctx = await contextoEstricto(despacho.destino, memo);
  if (!ctx) return null;
  const estados = Resolucion.estadoPorUsuario(await ColaModel.sesionesDelGrupo(despacho.grupo_id));
  const clasificables = Resolucion.usuariosClasificables(estados);
  const activos = Resolucion.usuariosActivos(estados);
  const alcance = (item) => Resolucion.esDeClasificable(item, clasificables);
  // Para el surtido parcial (R8.1): se marca todo conteo a medias salvo lo que retiene una sesión
  // `activa`. Misma lectura de sesiones, sin consultas extra.
  alcance.sostenidoPorActiva = (item) => Resolucion.esDeActiva(item, activos);
  return alcance;
}

/* =============================================================================
   Cola por usuario (spec D5, S4b.1). La asignación vive en las funciones PG de la 047
   (`Cola.model`); acá van la compuerta (bandera + Llano), los cupos de la config, la
   transición Creado → En_recoleccion de las partes tocadas y la vista del usuario.
   ============================================================================= */

/** Error de negocio con código estable para que el front distinga el motivo. */
export function errorNegocio(status, mensaje, codigo) {
  const e = createError(status, mensaje);
  e.codigo = codigo;
  return e;
}

/** Partes en las que todavía se puede trabajar la cola (mismo criterio que la 047). */
const ESTADOS_VIVOS = new Set(["Creado", "En_recoleccion"]);

const normalizar = (s) => String(s ?? "").trim().toLowerCase();

/** El grupo y el contexto de priorización, o el error que corresponda (404 / 409 inactiva). */
export async function grupoConContexto(grupoId) {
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
export function analizarCola(filas, usuario) {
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

/**
 * Por debajo de esto un compañero "está por terminar": repartirle cuesta más de lo que ahorra.
 * Es el `p_minimo` de `traslados_repartir` (053); la vista usa el mismo número para no ofrecer
 * un botón que el servidor después rechazaría.
 */
export const MINIMO_REPARTO = 10;

/**
 * Cuántos productos podría pasarle a `usuario` el compañero ACTIVO más cargado (053): unidades
 * enteras de un único dueño, todas sin tocar. Devuelve 0 si nadie llega a `MINIMO_REPARTO`.
 * Es la misma cuenta que hace la base para elegir donante; acá solo informa.
 * @param {object[]} filas - renglones de las partes vivas
 * @param {string} usuario
 * @param {object[]} sesiones - sesiones del grupo (`usuario`, `estado`)
 * @param {number} [tanda] - tope por pedido (`cupoExtra`), igual que `p_tanda` en la base
 * @param {{pequeno?: boolean, categoriasPiso?: string[]}} [opciones] - `pequeno`: traslado pequeño (067):
 *   nunca se reparte, 0. `categoriasPiso` (069): espejo EXACTO de la elegibilidad de `traslados_repartir`:
 *   una unidad de piso cuenta solo si TODAS las unidades de piso del donante en esa parte están enteras y
 *   sin tocar y el bloque tiene `<= tanda` unidades; lo demás no cuenta (ni para el mínimo ni para la mitad).
 *   Es un tope: el salto de bloques que no caben en la mitad puede hacer que se roben menos.
 */
export function compartiblesPara(
  filas,
  usuario,
  sesiones,
  tanda = Infinity,
  { pequeno = false, categoriasPiso = [] } = {},
) {
  if (pequeno) return 0;
  const yo = normalizar(usuario);
  const activos = new Set(
    (sesiones || []).filter((s) => s.estado === "activa").map((s) => normalizar(s.usuario)),
  );
  activos.delete(yo);
  if (activos.size === 0) return 0;

  const unidades = new Map();
  for (const f of filas) {
    const clave = `${f.despacho_id}|${f.codigo_item}`;
    if (!unidades.has(clave)) unidades.set(clave, []);
    unidades.get(clave).push(f);
  }
  const tandaEfectiva = Math.max(Number(tanda) || 0, 1);
  const lista = new Set((categoriasPiso || []).map(normalizarCategoria).filter(Boolean));

  // Una pasada por unidad: dueños, si está entera (un solo dueño, todo sin tocar), si es de piso y su
  // prioridad (MIN bucket, MAX consumo) para el rango de universo.
  const unidadesInfo = [];
  for (const filasUnidad of unidades.values()) {
    const duenios = new Set(filasUnidad.map((f) => (f.asignado_a ? normalizar(f.asignado_a) : "")));
    unidadesInfo.push({
      despacho_id: filasUnidad[0].despacho_id,
      codigo_item: filasUnidad[0].codigo_item,
      bucket: Math.min(...filasUnidad.map((f) => bucketDeFila(f))),
      consumo_destino: Math.max(...filasUnidad.map((f) => Number(f.consumo_destino) || 0)),
      duenios,
      entera: duenios.size === 1 && !duenios.has("") && filasUnidad.every((f) => DespachoModel.esMovibleAParte2(f)),
      piso: lista.size > 0 && filasUnidad.some((f) => lista.has(normalizarCategoria(f.categoria))),
    });
  }
  // Rango de UNIVERSO (todas las unidades vivas): mismo orden estricto que la base.
  const rango = new Map(
    [...unidadesInfo]
      .sort((a, b) => compararPrioridad(a, b) || String(a.despacho_id).localeCompare(String(b.despacho_id)))
      .map((u, i) => [u, i + 1]),
  );

  // Tramos robables por donante: suelta entera = 1 unidad; bloque de piso = todas las unidades de piso del
  // donante en esa parte, solo si TODAS están enteras y sin tocar y son <= tanda.
  const tramosDe = new Map();
  const agregar = (duenio, unidadesTramo) => {
    if (!tramosDe.has(duenio)) tramosDe.set(duenio, []);
    tramosDe.get(duenio).push(unidadesTramo);
  };
  const bloques = new Map();
  for (const u of unidadesInfo) {
    if (u.piso) {
      for (const d of u.duenios) {
        if (d === "") continue;
        const clave = `${d}|${u.despacho_id}`;
        const b = bloques.get(clave) ?? { duenio: d, unidades: [], entero: true };
        b.unidades.push(u);
        b.entero = b.entero && u.entera;
        bloques.set(clave, b);
      }
    } else if (u.entera) {
      const [duenio] = u.duenios;
      if (activos.has(duenio)) agregar(duenio, [u]);
    }
  }
  for (const b of bloques.values()) {
    if (b.entero && b.unidades.length <= tandaEfectiva && activos.has(b.duenio)) agregar(b.duenio, b.unidades);
  }

  // Donante: el de más unidades robables (desempate: sesión más antigua, luego nombre), como la base.
  const abiertaDe = new Map((sesiones || []).filter((s) => s.estado === "activa").map((s) => [normalizar(s.usuario), String(s.abierta_at ?? "")]));
  const total = (d) => tramosDe.get(d).reduce((n, t) => n + t.length, 0);
  const donante = [...tramosDe.keys()].sort(
    (a, b) => total(b) - total(a) || (abiertaDe.get(a) ?? "").localeCompare(abiertaDe.get(b) ?? "") || a.localeCompare(b),
  )[0];
  if (donante === undefined || total(donante) < MINIMO_REPARTO) return 0;

  // Mismo recorrido que traslados_repartir: tramos por posición (promedio de rangos, luego el menor), se
  // toma el que cabe en lo que falta de v_n y se SALTA el que no cabe. Devuelve lo que de verdad se movería.
  const vN = Math.min(Math.floor(total(donante) / 2), tandaEfectiva);
  const tramos = tramosDe
    .get(donante)
    .map((t) => {
      const r = t.map((u) => rango.get(u));
      return { tam: t.length, pos: r.reduce((a, b) => a + b, 0) / r.length, min: Math.min(...r) };
    })
    .sort((a, b) => a.pos - b.pos || a.min - b.min);
  let tomadas = 0;
  for (const t of tramos) {
    if (tomadas + t.tam <= vN) tomadas += t.tam;
    if (tomadas >= vN) break;
  }
  return tomadas;
}

const bucketDeFila = (f) => {
  const n = Number(f.bucket);
  return f.bucket === null || f.bucket === undefined || f.bucket === "" || !Number.isFinite(n) ? 99 : n;
};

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
 * Pide a la base que le pase al usuario parte de la lista del compañero más cargado (053).
 * `null` si la 053 no está aplicada o si el usuario todavía tiene pendientes (la base lo
 * rechaza con CUPO_DISPONIBLE: no es un error para quien pidió, simplemente no hay reparto).
 */
async function intentarRepartir(pedido) {
  try {
    return await ColaModel.repartir({
      grupoId: pedido.grupoId,
      usuario: pedido.usuario,
      cupoInicial: pedido.cupoInicial,
      tanda: pedido.cupoExtra,
      minimo: MINIMO_REPARTO,
      umbralPequeno: pedido.umbralPequeno,
      categoriasPiso: pedido.categoriasPiso,
    });
  } catch (err) {
    if (err?.codigo === "CUPO_DISPONIBLE") return null;
    throw err;
  }
}

/**
 * Lista de piso con la que se PINTA `piso` (vista del usuario, detalle del despacho): la de la config, salvo
 * que se haya detectado que la base no tiene la 069 (SQL asigna con el orden de la 068: marcar «Piso» en la
 * UI mostraría un bloque que no existe).
 */
export function categoriasPisoEfectivas(config) {
  if (ColaModel.ausente069Vigente?.()) return [];
  return categoriasPisoDe(config);
}

/** Umbral de traslado pequeño de la config (0 = regla apagada; ausente = 0). */
function umbralPequenoDe(ctx) {
  const u = Math.trunc(Number(ctx?.config?.umbralTrasladoPequeno));
  return u > 0 ? u : 0;
}

/**
 * ¿Es un traslado pequeño? Misma medida que `traslados_grupo_es_pequeno` (067): renglones de TODAS las
 * partes no inactivas del grupo, en cualquier estado salvo Borrador (aún no publicado). `partes` son las cabeceras de `GrupoModel.partesDe`
 * (traen sus renglones embebidos).
 */
function grupoEsPequeno(partes, umbral) {
  if (!(umbral > 0)) return false;
  const total = partes
    .filter((d) => d.inactivo !== true && d.estado !== "Borrador")
    .reduce((n, d) => n + (d.traslados_items?.length ?? 0), 0);
  return total <= umbral;
}

/** Numeración de partes igual a la de la vista del grupo: orden de publicación, sin los Borrador. */
function numerarPartes(partes) {
  const clave = (d) => String(d.publicado_at ?? d.created_at ?? "");
  const orden = partes
    .filter((d) => d.estado !== "Borrador")
    .sort((a, b) => clave(a).localeCompare(clave(b)) || String(a.id).localeCompare(String(b.id)));
  return new Map(orden.map((d, i) => [d.id, i + 1]));
}

/**
 * Vista previa de la lista que «Empezar» asignaría (067), SOLO LECTURA: no abre sesión, no asigna, no
 * inicia partes. La asignación real sigue siendo `solicitarCola`. Siempre responde 200 con un `modo`:
 *  - `asignada`: ya tiene sesión activa con productos; no hay nada que previsualizar.
 *      { modo, sesion: { estado, cupo, asignados, pendientes } }
 *  - `cola`: lo que se le asignaría, en orden. `items` vacío = no hay nada libre ni que repartir.
 *      { modo, items: [renglón completo + parte_num + orden], unidades: [{ despacho_id, codigo_item, orden }],
 *        cupo, faltan, pequeno, cola_restante, bloqueo: null }
 *  - `reparto`: la cola está vacía pero un compañero podría pasarle `compartibles` productos.
 *      { modo, compartibles, pequeno: false, cola_restante: 0 }
 *  - `bloqueo`: no puede pedir. `bloqueo` = SESION_TERMINADA | GRUPO_CERRADO | GRUPO_NO_EXISTE |
 *      TRASLADO_PEQUENO_ASIGNADO (con `duenio`). { modo, bloqueo, duenio, pequeno }
 *  `soloEstado` (?solo_estado=1): mismos campos pero `modo: 'cola'` trae `items: []`, sin `unidades`, con
 *  `solo_estado: true` y SIN leer los renglones (`itemsPorIds`).
 *  - `no_disponible`: la 067 no está aplicada; el front sigue con el flujo directo. { modo }
 */
export async function previsualizarCola(grupoId, { usuario, soloEstado = false } = {}) {
  const { ctx } = await grupoConContexto(grupoId);
  const nombre = nombreDe(usuario);
  const partes = await GrupoModel.partesDe([grupoId]);
  const vista = await vistaUsuario(ctx, grupoId, partes, nombre);

  if (vista.sesion.estado === "activa" && vista.sesion.asignados > 0) {
    return { modo: "asignada", sesion: vista.sesion };
  }

  const prev = await ColaModel.previsualizar({
    grupoId,
    usuario: nombre,
    cupoInicial: ctx.config.cupoInicial,
    umbralPequeno: umbralPequenoDe(ctx),
    categoriasPiso: categoriasPisoDe(ctx.config),
  });
  if (prev === null) return { modo: "no_disponible" };

  const pequeno = prev.pequeno === true;
  if (prev.bloqueo) {
    return { modo: "bloqueo", bloqueo: prev.bloqueo, duenio: prev.duenio ?? null, pequeno };
  }

  const unidades = prev.unidades ?? [];
  // `solo_estado`: chequeo barato de propiedad (modo/bloqueo/dueño/pequeño/cupo) sin cargar los renglones.
  if (soloEstado && unidades.length > 0) {
    return {
      modo: "cola",
      solo_estado: true,
      items: [],
      cupo: prev.cupo,
      faltan: prev.faltan,
      pequeno,
      cola_restante: prev.cola_restante,
      bloqueo: null,
    };
  }
  if (unidades.length === 0) {
    const compartibles = Number(vista.cola?.compartibles) || 0;
    if (Number(prev.cola_restante) === 0 && Number(prev.faltan) > 0 && compartibles > 0) {
      return { modo: "reparto", compartibles, pequeno: false, cola_restante: 0 };
    }
    return {
      modo: "cola",
      ...(soloEstado ? { solo_estado: true } : {}),
      items: [],
      unidades: [],
      cupo: prev.cupo,
      faltan: prev.faltan,
      pequeno,
      cola_restante: prev.cola_restante,
      bloqueo: null,
    };
  }

  const filas = await ColaModel.itemsPorIds(prev.item_ids ?? []);
  const numeros = numerarPartes(partes);
  const ordenDe = new Map(unidades.map((u) => [`${u.despacho_id}|${u.codigo_item}`, Number(u.orden)]));
  // 069: `piso` / `tramo` los calcula SQL (misma función que asigna); solo se copian si la base los informa.
  const marcaDe = new Map(
    unidades
      .filter((u) => u.piso !== undefined)
      .map((u) => [`${u.despacho_id}|${u.codigo_item}`, { piso: u.piso === true, tramo: u.tramo ?? null }]),
  );
  const items = filas
    .map((it) => ({
      ...it,
      parte_num: numeros.get(it.despacho_id) ?? null,
      orden: ordenDe.get(`${it.despacho_id}|${it.codigo_item}`) ?? null,
      ...(marcaDe.get(`${it.despacho_id}|${it.codigo_item}`) ?? {}),
    }))
    .sort(
      (a, b) =>
        (a.orden ?? Infinity) - (b.orden ?? Infinity) ||
        String(a.unidad_medida ?? "").localeCompare(String(b.unidad_medida ?? "")) ||
        String(a.id).localeCompare(String(b.id)),
    );
  return {
    modo: "cola",
    items,
    unidades,
    cupo: prev.cupo,
    faltan: prev.faltan,
    pequeno,
    cola_restante: prev.cola_restante,
    bloqueo: null,
  };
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

  // "+40" ACOTADO. La AUTORIDAD es SQL (`traslados_reclamar_extra`, 049), que repite estas
  // mismas guardas bajo el lock del grupo; este pre-check de JS es solo una VÍA RÁPIDA para
  // responder sin tocar el lock (y para el camino anterior si la 049 no está aplicada).
  // Solo aplica con sesión ACTIVA: sin ella (nueva, liberada o terminada) manda la 047 (G1.5):
  // sesión nueva con el cupo inicial, o SESION_TERMINADA para quien ya cerró su lista.
  // Cola vacía en el "+40": en vez de rechazar enseguida se intenta repartir (053, abajo).
  let colaVacia = false;
  if (extra === true) {
    const sesion = await ColaModel.sesionDe(grupoId, nombre);
    if (sesion?.estado === "activa") {
      const vivas = vivasDe(await GrupoModel.partesDe([grupoId]));
      const filas = await ColaModel.leerFilasVivas(vivas.map((d) => d.id));
      const { pendientes, restantes } = analizarCola(filas, nombre);
      if (pendientes > 0) {
        throw errorNegocio(
          409,
          "Todavía tiene productos sin registrar en su lista: termínelos antes de pedir más.",
          "CUPO_DISPONIBLE",
        );
      }
      // Nada libre en la cola: sumar cupo no daría nada y se acumularía sin sentido en la base.
      colaVacia = restantes === 0;
    }
  }

  const pedido = {
    grupoId,
    usuario: nombre,
    cupoInicial: ctx.config.cupoInicial,
    cupoExtra: ctx.config.cupoExtra,
    umbralPequeno: umbralPequenoDe(ctx),
    categoriasPiso: categoriasPisoDe(ctx.config),
  };
  // "+40": la autoridad es la función `traslados_reclamar_extra` (049), que re-verifica DENTRO
  // del lock del grupo lo que arriba se miró sin lock. Sin la 049 (`null`; el modelo ya avisó
  // que la ventana de carrera sigue abierta) se usa el camino anterior.
  let r = null;
  if (extra === true && !colaVacia) {
    try {
      r = await ColaModel.reclamarExtra(pedido);
    } catch (err) {
      if (err?.codigo !== "COLA_VACIA") throw err;
      colaVacia = true; // otro se llevó lo último entre la lectura y el lock
    }
  }
  if (r === null && !colaVacia) r = await ColaModel.reclamar({ ...pedido, extra: extra === true });

  // Cola vacía: repartir con el compañero más cargado (053). Solo si la cola no dio nada.
  const sinNada = r !== null && Number(r.nuevas_unidades) === 0 && Number(r.cola_restante) === 0;
  if (colaVacia || sinNada) {
    const reparto = await intentarRepartir(pedido);
    if (reparto && Number(reparto.robados) > 0) r = reparto;
    else if (r === null) throw errorNegocio(409, "No quedan productos en la cola.", "COLA_VACIA");
  }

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
  // R9.2: reclamar también puede dejar resuelta otra parte (p. ej. por un intercambio).
  // `unidades_asignadas`: claves { despacho_id, codigo_item } de lo que ESTA solicitud asignó (067); el
  // front las compara con la vista previa. `null` = la base no las informa (sin la 067).
  return {
    ...r,
    unidades_asignadas: Array.isArray(r?.unidades_asignadas) ? r.unidades_asignadas : null,
    partes_sin_iniciar: sinIniciar,
    resolucion: await evaluarResolucion(grupoId),
  };
}

/** "Terminé mi lista": lo que quedó sin tocar se queda con el usuario y se clasifica al cerrar. */
export async function terminarLista(grupoId, { usuario } = {}) {
  await grupoConContexto(grupoId);
  const r = await ColaModel.terminar({ grupoId, usuario: nombreDe(usuario) });
  return { ...r, resolucion: await evaluarResolucion(grupoId) };
}

/** "Finalizó jornada laboral": lo sin tocar vuelve a la cola (con intercambio); nada se clasifica. */
export async function liberarSesion(grupoId, { usuario } = {}) {
  await grupoConContexto(grupoId);
  const r = await ColaModel.liberar({ grupoId, usuario: nombreDe(usuario), motivo: "jornada" });
  return { ...r, resolucion: await evaluarResolucion(grupoId) };
}

/** El admin cierra la sesión de un usuario con la misma semántica que "Finalizó jornada". */
export async function forzarCierreSesion(grupoId, { usuario, admin } = {}) {
  await grupoConContexto(grupoId);
  const quien = nombreDe(usuario);
  const adminId = nombreDe(admin, "ADMIN_REQUERIDO", "Falta identificar al administrador.");
  const r = await ColaModel.liberar({ grupoId, usuario: quien, motivo: "forzado", forzadoPor: adminId });
  return { ...r, resolucion: await evaluarResolucion(grupoId) };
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
 * @param {{filas?: object[]}} [lecturas] - renglones mínimos de las partes vivas si el llamador
 *   ya los leyó (evita releerlos)
 */
export async function vistaUsuario(ctx, grupoId, partes, usuario, { filas: filasLeidas } = {}) {
  const vivas = vivasDe(partes).map((d) => d.id);
  const [sesion, filas] = await Promise.all([
    ColaModel.sesionDe(grupoId, usuario),
    filasLeidas ?? ColaModel.leerFilasVivas(vivas),
  ]);
  const { asignados, pendientes, restantes, grafias } = analizarCola(filas, usuario);

  const asignadosAMi = await ColaModel.itemsAsignadosA(vivas, grafias);
  // Mismo orden estricto que la cola (spec D2): bucket, consumo DESC, código natural; id al final.
  asignadosAMi.sort((a, b) => compararPrioridad(a, b) || String(a.id).localeCompare(String(b.id)));
  // Etiqueta personal Bodega / PV (048, spec D6): solo la de ESTE usuario; sin marca = bodega.
  // Sin renglones no hay consulta; sin la 048 todo cae en bodega (ver Ubicacion.model). Una
  // marca anterior a `asignado_at` es de una asignación previa y se ignora (S1). Un error
  // transitorio al leer las marcas NO tumba la vista de la cola: todo en bodega y un aviso.
  let marcas = new Map();
  try {
    marcas = await UbicacionModel.leerDe(
      asignadosAMi.map((it) => it.id),
      usuario,
    );
  } catch (e) {
    console.warn(`[ubicacion] no se pudieron leer las etiquetas, se muestra todo en bodega: ${e.message}`);
  }
  // 069: `piso` solo con la lista vigente (sin lista no se agrega la clave: payload igual que antes).
  const categoriasPiso = categoriasPisoEfectivas(ctx.config);
  const unidadesPiso = categoriasPiso.length > 0 ? unidadesDePiso([...filas, ...asignadosAMi], categoriasPiso) : null;
  const mios = asignadosAMi.map((it) => ({
    ...it,
    ubicacion: UbicacionModel.marcaVigente(marcas.get(it.id), it),
    ...(unidadesPiso ? { piso: esPisoPorUnidad(it, unidadesPiso, categoriasPiso) } : {}),
  }));

  return {
    items: mios,
    sesion: {
      estado: sesion?.estado ?? null,
      cupo: sesion?.cupo ?? ctx.config.cupoInicial,
      asignados,
      pendientes,
    },
    // compartibles: cuántos productos le pasaría el compañero más cargado si pide (053). Solo se
    // calcula con la cola vacía (es cuando el botón lo usa) para no leer las sesiones en cada sondeo.
    cola: {
      restantes,
      compartibles: await compartiblesSiHaceFalta(grupoId, filas, usuario, restantes, ctx.config.cupoExtra, {
        pequeno: restantes === 0 && grupoEsPequeno(partes, umbralPequenoDe(ctx)),
        categoriasPiso,
      }),
    },
  };
}

async function compartiblesSiHaceFalta(
  grupoId,
  filas,
  usuario,
  restantes,
  tanda,
  { pequeno = false, categoriasPiso = [] } = {},
) {
  if (restantes > 0 || pequeno) return 0;
  try {
    return compartiblesPara(filas, usuario, await ColaModel.sesionesDelGrupo(grupoId), tanda, {
      pequeno,
      categoriasPiso,
    });
  } catch (e) {
    console.warn(`[cola] no se pudieron leer las sesiones para repartir: ${e.message}`);
    return 0;
  }
}

/**
 * Etiqueta personal de ubicación (spec D6, migración 048): el usuario marca un renglón como
 * 'bodega' o 'pv'. Es SOLO del usuario: no cambia `asignado_a`, el cupo ni lo que ven los
 * demás (R6.3) ni toca el lock de la cola. Solo puede marcar quien tiene el renglón asignado
 * AHORA (comparación sin mayúsculas ni espacios); al cambiar de dueño la marca vieja deja de
 * valer porque su snapshot `asignacion_at` ya no coincide con `asignado_at` (ver Ubicacion.model.marcaVigente).
 *
 * 400 UBICACION_INVALIDA / USUARIO_VACIO, 404 ITEM_NO_EXISTE, 409 PRIORIZACION_INACTIVA
 * (bandera apagada o flujo sin la capacidad), 409 ITEM_SIN_GRUPO (parte suelta: la marca
 * solo existe en la vista agrupada), 409 UBICACION_NO_PROPIA (el renglón no es del usuario), 503 CONFIG_NO_DISPONIBLE, 503 UBICACION_NO_DISPONIBLE (048 sin aplicar).
 *
 * @returns {Promise<{item_id: string, usuario: string, ubicacion: 'bodega'|'pv'}>}
 */
export async function guardarUbicacion(itemId, { usuario, ubicacion } = {}) {
  if (!UbicacionModel.UBICACIONES.includes(ubicacion)) {
    throw errorNegocio(400, "La ubicación debe ser 'bodega' o 'pv'.", "UBICACION_INVALIDA");
  }
  const quien = UbicacionModel.normalizarUsuario(nombreDe(usuario));
  const item = await UbicacionModel.itemConParte(itemId);
  if (!item) throw errorNegocio(404, "El renglón no existe.", "ITEM_NO_EXISTE");
  const ctx = await contextoPriorizacion(item.destino, { estricto: true });
  if (!ctx) {
    throw errorNegocio(
      409,
      "La priorización por usuario no está habilitada para este destino.",
      "PRIORIZACION_INACTIVA",
    );
  }
  if (!item.grupo_id) {
    throw errorNegocio(409, "El renglón no pertenece a un traslado agrupado.", "ITEM_SIN_GRUPO");
  }
  // Solo quien tiene el renglón asignado ahora puede marcarlo: así una asignación nueva
  // arranca en Bodega (S1) y nadie escribe marcas sobre renglones ajenos.
  if (UbicacionModel.normalizarUsuario(item.asignado_a) !== quien) {
    throw errorNegocio(409, "El renglón no está asignado a este usuario.", "UBICACION_NO_PROPIA");
  }
  await UbicacionModel.guardar(itemId, quien, ubicacion, item.asignado_at);
  return { item_id: itemId, usuario: quien, ubicacion };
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

/* =============================================================================
   Continuación y cierre administrativo de partes y grupos (spec R9.1, R9.3, R9.4; S4b.5/6).
   Son acciones EXPLÍCITAS del admin: nada de esto corre solo ni por día (R9.1).
   ============================================================================= */

const nombreAdmin = (admin) => nombreDe(admin, "ADMIN_REQUERIDO", "Falta identificar al administrador.");

/**
 * Cierra a la fuerza (semántica "Finalizó jornada") la sesión de un usuario. Devuelve lo que
 * informó `traslados_liberar` ({usuario, a_cola, intercambios, conservados}) o null si no había
 * sesión activa. OJO: la liberación es de TODO el grupo, no de una parte: lo sin tocar del usuario
 * en las demás partes también vuelve a la cola (`a_cola` lo cuenta).
 */
async function forzarLiberacion(grupoId, usuario, adminId) {
  const r = await ColaModel.liberar({ grupoId, usuario, motivo: "forzado", forzadoPor: adminId });
  if (r?.sesion == null) return null;
  return {
    usuario,
    a_cola: Number(r.a_cola ?? 0),
    intercambios: Number(r.intercambios ?? 0),
    conservados: Number(r.conservados ?? 0),
  };
}

/** Suelta a TODOS los usuarios con sesión activa del grupo (una vez por usuario). @returns {Promise<object[]>} detalle por usuario soltado */
async function liberarActivos(grupoId, adminId) {
  const sesiones = await ColaModel.sesionesDelGrupo(grupoId);
  const liberados = [];
  const vistos = new Set();
  for (const s of sesiones.filter((x) => x.estado === "activa")) {
    const clave = normalizar(s.usuario);
    if (vistos.has(clave)) continue;
    vistos.add(clave);
    const r = await forzarLiberacion(grupoId, s.usuario, adminId);
    if (r) liberados.push(r);
  }
  return liberados;
}

/* =============================================================================
   «Cerrar traslado» del despachador (056)

   Cualquier despachador de una parte AGRUPADA de Llano (flujo con priorización y bandera encendida)
   puede cerrarla aunque queden renglones que nadie va a recolectar. Lo sin tocar queda con el motivo
   `cerrado_sin_recolectar` (no es un faltante). La escritura es atómica en la base (Cola.model); acá
   van las guardas, la validación de canastillas, los efectos del cierre normal y el correo.
   ============================================================================= */

const MENSAJE_PARTE_NO_CERRABLE =
  "La parte ya no se puede cerrar: está inactiva o ya no está en recolección. Actualizá la pantalla.";

/** Grupo + contexto + la parte, verificando que sea de ese grupo. 404 PARTE_NO_EXISTE si no lo es. */
async function parteDelGrupo(grupoId, parteId) {
  const { grupo, ctx } = await grupoConContexto(grupoId);
  const partes = await GrupoModel.partesDe([grupoId]);
  const parte = partes.find((d) => d.id === parteId);
  if (!parte) throw errorNegocio(404, "La parte no pertenece a este grupo.", "PARTE_NO_EXISTE");
  return { grupo, ctx, parte };
}

/**
 * Conteos para el diálogo de confirmación de «Cerrar traslado». Solo lectura.
 * 404 GRUPO / PARTE_NO_EXISTE, 409 PRIORIZACION_INACTIVA (bandera apagada, Machado), GRUPO_CERRADO,
 * PARTE_NO_CERRABLE (inactiva o fuera de Creado / En_recoleccion).
 *
 * @returns {Promise<{parte_id: string, estado: string, inactivo: boolean, recolectados: number,
 *   marcados: number, activos_afectados: number, usuarios_activos: string[], cierra: boolean}>}
 *   `cierra`: true = la parte pasa a Pendiente_carga; false = no se recolectó nada y queda inactiva
 */
export async function previsualizarCierreTraslado(grupoId, parteId) {
  const { grupo, parte } = await parteDelGrupo(grupoId, parteId);
  if (grupo.estado !== "abierto") throw errorNegocio(409, "El grupo ya está cerrado.", "GRUPO_CERRADO");
  if (!ESTADOS_VIVOS.has(parte.estado) || parte.inactivo === true) {
    throw errorNegocio(409, MENSAJE_PARTE_NO_CERRABLE, "PARTE_NO_CERRABLE");
  }
  return ColaModel.conteoCerrarTraslado({ grupoId, parteId });
}

/**
 * «Cerrar traslado»: marca lo sin tocar como «Cerrado sin recolectar» y cierra la parte.
 *
 *   1. Guardas (grupo Llano con priorización, parte del grupo, viva) y usuario obligatorio.
 *   2. Si la parte va a cerrar con algo recolectado: canastillas (`validarParaFinalizar`), igual que
 *      `cambiarEstado` → Pendiente_carga. Si falla, NO se escribe nada.
 *   3. RPC atómica (056). Con algo recolectado la parte queda en Pendiente_carga; sin nada recolectado
 *      queda inactiva (reactivable por el admin desde el Monitor) y no va a SIESA.
 *   4. Parte cerrada: los MISMOS efectos de un cierre normal (auto-clasificación de parciales,
 *      correo de cierre, limpiar fallo). Se clasifica SIN alcance de cola (`alcance: null`): lo sin
 *      tocar ya está marcado y lo contado a medias de una sesión activa ya no puede continuar
 *      porque la parte se cerró. Un renglón con motivo (incluido el recién marcado) no se reclasifica.
 *   5. `resolverGrupo` y el correo «cerrado sin completar» son best-effort: nunca tumban la respuesta
 *      (el cierre ya está escrito).
 *
 * @returns {Promise<{parte: string, estado: string, inactivo: boolean, recolectados: number,
 *   marcados: number, activos_afectados: number, usuarios_activos: string[]}>}
 */
export async function cerrarTraslado(grupoId, parteId, { usuario } = {}) {
  const nombre = nombreDe(usuario);
  const { grupo, parte } = await parteDelGrupo(grupoId, parteId);
  if (grupo.estado !== "abierto") throw errorNegocio(409, "El grupo ya está cerrado.", "GRUPO_CERRADO");
  if (!ESTADOS_VIVOS.has(parte.estado) || parte.inactivo === true) {
    throw errorNegocio(409, MENSAJE_PARTE_NO_CERRABLE, "PARTE_NO_CERRABLE");
  }
  const enganches = enganchesCierreTraslado;
  if (!enganches) {
    throw errorNegocio(503, "El cierre de partes no está disponible.", "CIERRE_NO_DISPONIBLE");
  }

  // 2. Solo si va a Pendiente_carga: una parte sin nada recolectado no pasa por canastillas.
  const previo = await ColaModel.conteoCerrarTraslado({ grupoId, parteId });
  if (previo.cierra) await enganches.validarParaFinalizar(parteId);

  // 3. Escritura atómica bajo el lock del grupo.
  const r = await ColaModel.cerrarTraslado({ grupoId, parteId, usuario: nombre });
  const cerrada = r.estado === "Pendiente_carga";

  // 4. Efectos del cierre normal. Nunca lanzan hacia el usuario: el estado ya se escribió.
  if (cerrada) {
    try {
      await enganches.efectosPostCierre(parteId);
    } catch (err) {
      console.error(`[cola] cerrar traslado: los efectos del cierre de la parte ${parteId} fallaron: ${err?.message}`);
    }
    await limpiarFallo(parteId);
  }

  // 5. Resolución del grupo y aviso, best-effort.
  try {
    await resolverGrupo(grupoId);
  } catch (err) {
    console.error(`[cola] cerrar traslado: no se pudo evaluar la resolución del grupo ${grupoId}: ${err?.message}`);
  }
  try {
    await enganches.avisarSinCompletar(parteId, {
      usuario: nombre,
      cerradoAt: r.despacho?.cerrado_sin_recolectar_at ?? null,
      inactivo: r.inactivo === true,
    });
  } catch (err) {
    console.error(`[cola] cerrar traslado: el correo de la parte ${parteId} falló: ${err?.message}`);
  }

  return {
    parte: parteId,
    estado: r.estado,
    inactivo: r.inactivo === true,
    recolectados: Number(r.recolectados) || 0,
    marcados: Number(r.marcados) || 0,
    activos_afectados: Number(r.activos_afectados) || 0,
    usuarios_activos: Array.isArray(r.usuarios_activos) ? r.usuarios_activos : [],
  };
}

/**
 * Admin: reactiva una parte congelada por «Cerrar traslado» (sin nada recolectado): lo marcado
 * vuelve a la cola. 409 NO_REACTIVABLE si tiene algo recolectado o no se cerró así.
 * Con el grupo cerrado (070) la respuesta trae el grupo final en `grupo_id`.
 *
 * @returns {Promise<{parte_id: string, estado: string, inactivo: boolean, devueltos_a_cola: number, despacho: object,
 *   grupo_id?: string, grupo_reabierto?: boolean, movido_a_grupo?: boolean}>}
 */
export async function reactivarParteCerrada(grupoId, parteId, { admin } = {}) {
  const adminId = nombreAdmin(admin);
  await parteDelGrupo(grupoId, parteId);
  return ColaModel.reactivarParteCerrada({ grupoId, parteId, admin: adminId });
}

/* =============================================================================
   «Reprogramar parte» (059, solo admin, por PARTE)

   Copia (nunca mueve) a UNA parte nueva los renglones con motivo `cerrado_sin_recolectar` de la parte
   dada (que ya salió de la recolección y no está inactiva) aún no reprogramados. La parte nueva entra
   al grupo ABIERTO de la ruta (el del origen si está abierto; si no, el otro abierto; si no hay, se
   reabre el del origen). Los originales quedan intactos y reciben una marca para no copiarse dos
   veces. La regla de elegibilidad y la escritura viven en la base (sql/059); acá van las guardas
   (grupo de Llano con priorización, parte del grupo, admin).
   ============================================================================= */

/**
 * Guarda barata de pertenencia: el grupo de Llano con priorización y UNA fila de la parte (id, grupo_id),
 * sin cargar los renglones de todas las partes como `parteDelGrupo`. 404 PARTE_NO_EXISTE si no es del grupo.
 */
async function parteEnGrupo(grupoId, parteId) {
  await grupoConContexto(grupoId);
  const parte = await DespachoModel.findParteDeGrupo(parteId);
  if (!parte || parte.grupo_id !== grupoId) {
    throw errorNegocio(404, "La parte no pertenece a este grupo.", "PARTE_NO_EXISTE");
  }
  return parte;
}

/**
 * Vista previa de «Reprogramar parte». Solo lectura. El grupo puede estar cerrado (caso normal).
 * 404 GRUPO / PARTE_NO_EXISTE, 409 PRIORIZACION_INACTIVA (no es Llano o bandera apagada),
 * 503 COLA_NO_DISPONIBLE (falta aplicar la 059).
 *
 * @returns {Promise<{parte_id: string, parte_origen_id: string, parte_num_bd: number|null, parte_estado: string,
 *   grupo_origen_id: string, grupo_destino_id: string, mismo_grupo: boolean, reabre_grupo: boolean, renglones_origen: number,
 *   renglones: number, duplicados_en_destino: number,
 *   muestra: {codigo_item: string, descripcion: string, unidad_medida: string, cantidad_admin: number,
 *     ya_en_destino: boolean}[]}>}
 *   `renglones`: los que tendría la parte nueva (tras fusionar iguales); `ya_en_destino`: el producto ya
 *   está en una parte viva del grupo destino (posible duplicado)
 */
export async function previsualizarReprogramarParte(grupoId, parteId, { motivos } = {}) {
  await parteEnGrupo(grupoId, parteId);
  return ColaModel.conteoReprogramarParte({ parteId, motivos });
}

/**
 * Admin: crea UNA parte nueva con una copia de lo «cerrado sin recolectar» pendiente de la parte.
 * Idempotente: sin elegibles (p. ej. un segundo clic) responde 409 NADA_QUE_REPROGRAMAR sin escribir.
 * 400 ADMIN_REQUERIDO, 404 PARTE_NO_EXISTE, 409 PRIORIZACION_INACTIVA | NADA_QUE_REPROGRAMAR |
 * GRUPO_REABRIR_CONFLICTO | ESTADO_CAMBIADO, 503 COLA_OCUPADA | COLA_NO_DISPONIBLE (falta la 059).
 *
 * Si después se corre «Cerrar grupo» sobre el grupo destino, lo SIN TOCAR de la parte nueva vuelve al
 * Borrador (próxima publicación) y los renglones ORIGEN siguen marcados: es intencional, evita duplicar
 * el producto con el Borrador.
 *
 * Se identifica por ids. `parte_num_bd` / `parte_origen_num_bd` son el parte_num CRUDO de la base, NO la
 * etiqueta «Parte N» del Monitor.
 *
 * @returns {Promise<{despacho_id: string, parte_num_bd: number|null, grupo_destino_id: string,
 *   grupo_origen_id: string, mismo_grupo: boolean, grupo_reabierto: boolean, parte_origen_id: string,
 *   parte_origen_num_bd: number|null, renglones: number, renglones_origen: number}>}
 */
export async function reprogramarParte(grupoId, parteId, { admin, motivos } = {}) {
  await parteEnGrupo(grupoId, parteId);
  const adminId = nombreAdmin(admin);
  const r = await ColaModel.reprogramarParte({ parteId, admin: adminId, motivos });
  return {
    despacho_id: r.despacho_id,
    parte_num_bd: Number(r.parte_num_bd) || null,
    grupo_destino_id: r.grupo_destino_id,
    grupo_origen_id: r.grupo_origen_id,
    mismo_grupo: r.mismo_grupo === true,
    grupo_reabierto: r.grupo_reabierto === true,
    parte_origen_id: r.parte_origen_id,
    parte_origen_num_bd: Number(r.parte_origen_num_bd) || null,
    renglones: Number(r.renglones) || 0,
    renglones_origen: Number(r.renglones_origen) || 0,
  };
}

/**
 * Admin: pasa lo libre y sin tocar de una parte a una PARTE NUEVA del mismo grupo (continuación).
 * Es la mitad de "cerrar parte", expuesta sola para que el admin pueda partir sin cerrar.
 */
export async function continuarParte(grupoId, parteId, { admin } = {}) {
  await grupoConContexto(grupoId);
  nombreAdmin(admin);
  return DespachoModel.moverAContinuacion(parteId, { grupoId });
}

/**
 * Admin "cerrar parte" (R9.3): fuerza el cierre de una parte.
 *
 *   1. Suelta a quien RETIENE sin tocar en esta parte (sesiones activas; se repite porque un
 *      intercambio puede pasar renglones a otro activo). Una sesión `terminada` o `liberada`
 *      no se toca (lo de la `terminada` se clasifica al cerrar; lo de la `liberada`, nunca).
 *   2. Pasa lo que quedó en la cola a una continuación (parte nueva en Creado).
 *   3. Transición a Pendiente_carga por el MISMO `cambiarEstado` (canastillas, clasificación y
 *      correo). Si falla, el error llega al admin tal cual y la parte queda En_recoleccion.
 *
 * En un grupo ya cerrado solo se repite el paso 3 (la cola ya volvió al Borrador).
 * Es repetible: cada paso es idempotente.
 *
 * Antes de soltar a nadie se verifica, en SOLO LECTURA, que la parte tenga algo atendido (un
 * renglón tocado o retenido por una sesión terminada): una parte vacía -> 409
 * PARTE_VACIA; una que nadie atendió -> 409 PARTE_SIN_ATENDER, sin efectos secundarios.
 *
 * ADVERTENCIA: soltar a un usuario es de TODO el grupo (lo sin tocar suyo en las demás partes
 * también vuelve a la cola). `liberados_detalle` informa por usuario cuánto volvió (`a_cola`).
 *
 * @returns {Promise<{parte: {id: string, estado: string}, liberados: string[],
 *   liberados_detalle: {usuario: string, a_cola: number, intercambios: number, conservados: number}[],
 *   continuacion: {despacho: object, movidos: number}|null, resolucion: object}>}
 */
export async function cerrarParte(grupoId, parteId, { admin } = {}) {
  const { grupo } = await grupoConContexto(grupoId);
  const adminId = nombreAdmin(admin);
  const partes = await GrupoModel.partesDe([grupoId]);
  const parte = partes.find((d) => d.id === parteId);
  if (!parte) throw errorNegocio(404, "La parte no pertenece a este grupo.", "PARTE_NO_EXISTE");
  if (!ESTADOS_VIVOS.has(parte.estado) || parte.inactivo === true) {
    throw errorNegocio(
      409,
      `La parte está en ${parte.estado}: ya no se puede cerrar desde la cola.`,
      "PARTE_NO_CERRABLE",
    );
  }

  // 0. Solo lectura, ANTES de cualquier efecto: una parte vacía no se cierra, y una que nadie
  //    atendió tampoco (soltar gente para descubrirlo después dejaba sesiones cerradas en vano).
  const previa = await leerEstadoDeResolucion(grupoId, [parteId]);
  if (previa.filas.length === 0) {
    throw errorNegocio(409, "La parte no tiene productos: no hay nada que cerrar.", "PARTE_VACIA");
  }
  if (grupo.estado === "abierto" && !Resolucion.tieneAtencion(previa.filas, previa.estados)) {
    throw errorNegocio(
      409,
      "Nadie atendió esta parte todavía: no hay nada que cerrar. Sus productos vuelven al listado al cerrar el grupo.",
      "PARTE_SIN_ATENDER",
    );
  }

  const liberados = [];
  const liberadosDetalle = [];
  let continuacion = null;
  if (grupo.estado === "abierto") {
    // 1. Soltar a quien retiene. Cada vuelta suelta al menos a uno (o corta si no hay a quién).
    const intentados = new Set();
    for (;;) {
      const { filas, estados } = await leerEstadoDeResolucion(grupoId, [parteId]);
      const pendiente = Resolucion.calcularResolucion(filas, estados).bloqueada_por.find(
        (u) => !intentados.has(normalizar(u)),
      );
      if (!pendiente) break;
      intentados.add(normalizar(pendiente));
      const r = await forzarLiberacion(grupoId, pendiente, adminId);
      if (r) {
        liberados.push(pendiente);
        liberadosDetalle.push(r);
      }
    }

    // 2. La cola de esta parte pasa a una continuación.
    const cont = await DespachoModel.moverAContinuacion(parteId, { grupoId });
    if (cont?.origen_sin_atender) {
      throw errorNegocio(
        409,
        "Nadie atendió esta parte todavía: no hay nada que cerrar. Sus productos vuelven al listado al cerrar el grupo.",
        "PARTE_SIN_ATENDER",
      );
    }
    if (cont?.despacho) continuacion = { despacho: cont.despacho, movidos: cont.movidos };
  }

  // Una parte Creado con renglones atendidos (el inicio de una reclamación que falló) se inicia.
  // Si otro la inició / cerró en el medio (carrera) no es un error: el paso 3 dice cómo quedó.
  if (parte.estado === "Creado") {
    try {
      await DespachoModel.iniciarRecoleccion(parteId, null);
    } catch (err) {
      if (!esCarreraDeCierre(err)) throw err;
    }
  }

  // 3. ¿Resuelta? Si no, se dice por qué (p. ej. un dueño sin sesión conocida).
  const { filas, estados } = await leerEstadoDeResolucion(grupoId, [parteId]);
  const r = Resolucion.calcularResolucion(filas, estados);
  if (!r.resuelta) {
    throw errorNegocio(
      409,
      `La parte sigue sin resolver. ${Resolucion.mensajeResolucion(r)}`,
      "PARTE_SIN_RESOLVER",
    );
  }
  if (!cerrarParteFn) {
    throw errorNegocio(503, "El cierre de partes no está disponible.", "CIERRE_NO_DISPONIBLE");
  }
  try {
    await cerrarParteFn(parteId);
  } catch (err) {
    // Solo fallos reales: una carrera, PARTE_SIN_RESOLVER o COLA_OCUPADA no se guardan. En todo
    // caso el error ORIGINAL es el que sale (registrarFallo nunca lanza).
    if (!esFalloNoRegistrable(err)) await registrarFallo(parteId, err);
    throw err;
  }
  await limpiarFallo(parteId);

  // Soltar a alguien pudo dejar resuelta otra parte.
  return {
    parte: { id: parteId, estado: "Pendiente_carga" },
    liberados,
    liberados_detalle: liberadosDetalle,
    continuacion,
    resolucion: await evaluarResolucion(grupoId),
  };
}

/**
 * Admin "cerrar grupo" (R9.1, R9.4) — acción explícita; no hay cierre automático por día.
 *
 *   1. Cierra el grupo (puerta atómica: la 047 rechaza reclamar sobre un grupo cerrado).
 *   2. Suelta a todas las sesiones activas.
 *   3. Cada parte viva devuelve al Borrador de la ruta lo que nadie reclamó (con su foto). Una
 *      parte que queda SIN renglones (Creado o En_recoleccion) se borra: no hay requisición en
 *      blanco.
 *   4. Las partes En_recoleccion siguen la regla de resolución (R9.2): las resueltas pasan a
 *      Pendiente_carga por `cambiarEstado`; si falla, quedan y se informan bloqueadas.
 *
 * Es idempotente: sobre un grupo ya cerrado repite el barrido (sirve para reintentar un cierre
 * que se cortó a la mitad) y responde `ya_cerrado: true`.
 *
 * El grupo se cierra PRIMERO (nadie puede reclamar después) y recién entonces se suelta a las
 * sesiones activas: así una sola pasada alcanza. Cada parte se procesa aislada: un error en una
 * se informa en `partes_con_error` y las demás siguen. Una parte Creado que conserva renglones
 * se inicia y entra a la resolución; lo que quede sin resolver sale en `partes_sin_resolver`.
 */
export async function cerrarGrupo(grupoId, { admin } = {}) {
  const { grupo } = await grupoConContexto(grupoId);
  const adminId = nombreAdmin(admin);

  const salida = {
    grupo,
    ya_cerrado: grupo.estado !== "abierto",
    liberados: [],
    devueltos_a_borrador: 0,
    borrador_id: null,
    desajustes_borrador: [],
    partes_eliminadas: [],
    partes_cerradas: [],
    partes_bloqueadas: [],
    partes_sin_resolver: [],
    partes_con_error: [],
  };

  if (grupo.estado === "abierto") {
    const cerrado = await GrupoModel.cerrar(grupoId);
    if (cerrado) salida.grupo = cerrado;
    else salida.ya_cerrado = true; // otro admin lo cerró en el medio
  }
  salida.liberados = (await liberarActivos(grupoId, adminId)).map((l) => l.usuario);

  const registrarError = (parteId, err) => {
    console.error(`[cola] cerrar grupo ${grupoId}: la parte ${parteId} falló: ${err?.message}`);
    salida.partes_con_error.push({ parte_id: parteId, error: motivoDeFallo(err), codigo: err?.codigo ?? null });
  };

  const partes = vivasDe(await GrupoModel.partesDe([grupoId]));
  for (const p of partes) {
    try {
      const cab = await DespachoModel.findCabecera(p.id);
      if (!cab) continue;
      // Con el grupo la devolución es atómica (051); `desajustes` llega [] (o poblado en el respaldo JS).
      const dev = await DespachoModel.devolverSinAsignarABorrador(cab, { grupoId });
      salida.devueltos_a_borrador += dev.movidos;
      if (dev.borrador_id) salida.borrador_id = dev.borrador_id;
      salida.desajustes_borrador.push(...(dev.desajustes ?? []).map((d) => ({ parte_id: p.id, ...d })));
      if (await DespachoModel.eliminarParteVacia(p.id)) {
        salida.partes_eliminadas.push(p.id);
        fallosCierre.delete(p.id); // la tabla se limpia sola: ON DELETE CASCADE
      } else if (p.estado === "Creado") {
        // Conserva renglones atendidos: hay que iniciarla para que entre a la resolución.
        try {
          await DespachoModel.iniciarRecoleccion(p.id, null);
        } catch (err) {
          if (!esCarreraDeCierre(err)) throw err;
        }
      }
    } catch (err) {
      registrarError(p.id, err);
    }
  }

  try {
    const r = await resolverGrupo(grupoId);
    salida.partes_cerradas = r.cerradas;
    salida.partes_bloqueadas = r.bloqueadas;
    salida.partes_sin_resolver = r.sin_resolver;
  } catch (err) {
    // El grupo ya está cerrado y la cola devuelta: no se tumba la respuesta por no poder leer.
    registrarError(null, err);
  }
  return salida;
}
