import * as ConfigModel from "../models/Config.model.js";
import * as RevisionModel from "../models/Revision.model.js";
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
 * @returns {Promise<{flujo: object, config: object, cadencias: {A:number,B:number,C:number}}|null>}
 */
export async function contextoPriorizacion(destino) {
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
