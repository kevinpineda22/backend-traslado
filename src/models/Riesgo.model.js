import { supabase } from "../config/supabase.js";

/* =============================================
   Lecturas del aviso de capacidad de Llano (spec D7). Solo lee: no hay tabla propia ni
   migración, se apoya en la foto que la 045 estampa en cada renglón al publicar
   (`stock_destino`, `stock_seguridad`) y en el grupo de la 046 (`grupo_id`).
   ============================================= */

const PAGINA = 1000;
/** Ids por consulta (la URL de un `.in()` largo se corta). El servicio parte en lotes de este tamaño. */
export const LOTE_IDS = 20;
// Tope de despachos que se leen para encontrar las últimas N requisiciones. Cada requisición
// puede tener varias partes; 500 sobra para una ventana de pocas requisiciones.
const TOPE_DESPACHOS = 500;

/**
 * ¿El error es "la columna no existe"? Se exige el código (PG 42703, o PGRST204 de PostgREST
 * cuando no encuentra la columna en su caché de esquema) Y el nombre de la columna: un
 * timeout o un 500 que solo mencione la columna NO debe confundirse con una migración faltante.
 */
function faltaColumna(error, columna) {
  return (
    !!error &&
    (error.code === "42703" || error.code === "PGRST204") &&
    String(error.message || "").includes(columna)
  );
}

/**
 * Despachos publicados de un destino, los más nuevos primero (por publicación; los que nunca
 * se publicaron, al final; `created_at` desempata). Excluye Borrador (todavía no es una
 * requisición) e inactivos (nunca salen de la bodega).
 * `grupo_id` solo existe con la 046 aplicada: si falta la columna se relee sin ella.
 * Si la lectura llega al tope se avisa: las requisiciones más viejas de la ventana podrían
 * quedar fuera y el conteo de riesgo sería parcial.
 */
export async function despachosRecientes(destino) {
  const armar = (cols) =>
    supabase
      .from("traslados_despachos")
      .select(cols)
      .eq("destino", destino)
      .neq("estado", "Borrador")
      .eq("inactivo", false)
      .order("publicado_at", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .limit(TOPE_DESPACHOS);

  let { data, error } = await armar("id, grupo_id, parte_de, publicado_at, created_at");
  if (faltaColumna(error, "grupo_id")) {
    ({ data, error } = await armar("id, parte_de, publicado_at, created_at"));
  }
  if (error) throw new Error(`Error al leer los despachos recientes: ${error.message}`);
  if ((data || []).length >= TOPE_DESPACHOS) {
    console.warn(
      `[riesgo-capacidad] ${destino}: la lectura llegó al tope de ${TOPE_DESPACHOS} despachos; ` +
        "el aviso de capacidad puede estar incompleto.",
    );
  }
  return data || [];
}

/**
 * Despachos por id (para subir por `parte_de` hasta la raíz de una división legacy).
 * Trae también `grupo_id` (un padre puede pertenecer a un grupo aunque su hija no); sin la 046
 * se relee sin esa columna.
 * @returns {Promise<{id:string, grupo_id?:string|null, parte_de:string|null}[]>}
 */
export async function despachosPorId(ids) {
  const out = [];
  for (let i = 0; i < ids.length; i += LOTE_IDS) {
    const lote = ids.slice(i, i + LOTE_IDS);
    const armar = (cols) => supabase.from("traslados_despachos").select(cols).in("id", lote);
    let { data, error } = await armar("id, grupo_id, parte_de");
    if (faltaColumna(error, "grupo_id")) ({ data, error } = await armar("id, parte_de"));
    if (error) throw new Error(`Error al leer el origen de las partes: ${error.message}`);
    out.push(...(data || []));
  }
  return out;
}

/**
 * Renglones de UN lote (hasta `LOTE_IDS`) de despachos, con la foto de inventario del momento
 * de publicar. Pagina con orden estable por `id`: sin él, PostgREST puede repetir u omitir
 * filas entre páginas y el conteo de riesgo saldría corto.
 * @returns {Promise<{despacho_id:string, codigo_item:string, stock_destino:number|null, stock_seguridad:number|null}[]>}
 */
export async function itemsDe(despachoIds) {
  const out = [];
  for (let desde = 0; ; desde += PAGINA) {
    const { data, error } = await supabase
      .from("traslados_items")
      .select("despacho_id, codigo_item, stock_destino, stock_seguridad")
      .in("despacho_id", despachoIds)
      .order("id", { ascending: true })
      .range(desde, desde + PAGINA - 1);
    if (error) throw new Error(`Error al leer los renglones de las requisiciones: ${error.message}`);
    out.push(...(data || []));
    if ((data || []).length < PAGINA) break;
  }
  return out;
}
