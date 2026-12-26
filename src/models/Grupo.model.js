import { supabase } from "../config/supabase.js";
import { leerPorIds } from "../services/lecturaPaginada.js";

/* =============================================
   Grupos de publicación de Llano (migración 046).

   Un grupo junta los despachos (partes) que el admin publica desde un mismo
   borrador a lo largo del día. Hay UN grupo `abierto` por ruta (origen, destino):
   lo garantiza el índice único parcial `idx_grupos_abierto_unico`. Solo se toca con
   la bandera `priorizacion.activa` encendida.
   ============================================= */

const TABLE = "traslados_grupos";

// Códigos de PostgREST/Postgres de "la tabla no existe" (la 046 no se corrió).
const TABLA_AUSENTE = new Set(["42P01", "PGRST205"]);
const UNIQUE_VIOLATION = "23505";

export async function buscarAbierto({ origen, destino }) {
  const { data, error } = await supabase
    .from(TABLE)
    .select("*")
    .eq("origen", origen)
    .eq("destino", destino)
    .eq("estado", "abierto")
    .maybeSingle();
  if (error) throw new Error(`Error al buscar el grupo abierto: ${error.message}`);
  return data;
}

/**
 * Devuelve el grupo abierto de la ruta, creándolo si no existe.
 *
 * Dos admins publicando a la vez: los dos ven "no hay grupo" y los dos intentan
 * insertar. El índice único parcial rechaza el segundo con 23505 y acá se relee el
 * ganador, así que los dos terminan en el MISMO grupo sin que haya que serializarlos.
 */
export async function obtenerOCrearAbierto({ flujo, origen, destino }) {
  const existente = await buscarAbierto({ origen, destino });
  if (existente) return existente;

  const { data, error } = await supabase
    .from(TABLE)
    .insert({ flujo: flujo || "llano", origen, destino, estado: "abierto" })
    .select()
    .single();
  if (!error) return data;

  if (error.code === UNIQUE_VIOLATION) {
    const ganador = await buscarAbierto({ origen, destino });
    if (ganador) return ganador;
  }
  throw new Error(`Error al crear el grupo de publicación: ${error.message}`);
}

/** Cierra un grupo sin condiciones: acción explícita del admin (S4). El automático es `cerrarSiTerminado`. */
export async function cerrar(id) {
  const { data, error } = await supabase
    .from(TABLE)
    .update({ estado: "cerrado", cerrado_at: new Date().toISOString() })
    .eq("id", id)
    .eq("estado", "abierto")
    .select()
    .maybeSingle();
  if (error) throw new Error(`Error al cerrar el grupo: ${error.message}`);
  return data;
}

/**
 * Cierre automático: la base reevalúa «todas las partes terminadas» bajo el lock del grupo y recién
 * ahí cierra (070), así no pisa una reactivación simultánea. Devuelve si cerró. Lanza ante cualquier
 * error, incluida la función ausente (070 sin aplicar): nunca se cae al cierre sin lock.
 */
export async function cerrarSiTerminado(id) {
  const { data, error } = await supabase.rpc("traslados_cerrar_grupo_si_terminado", { p_grupo: id });
  if (error) throw new Error(`Error al cerrar el grupo terminado (¿falta sql/070?): ${error.message}`);
  return data?.cerrado === true;
}

/** Un grupo por id, o null (también si la tabla no existe todavía). */
export async function findById(id) {
  const { data, error } = await supabase.from(TABLE).select("*").eq("id", id).maybeSingle();
  if (error) {
    if (TABLA_AUSENTE.has(error.code)) return null;
    throw new Error(`Error al obtener el grupo: ${error.message}`);
  }
  return data;
}

/**
 * Grupos de un destino, los más nuevos primero. [] si la tabla no existe todavía
 * (046 sin correr): el monitor es informativo y no debe romperse por eso.
 */
export async function listar({ destino, limite = 30 }) {
  const { data, error } = await supabase
    .from(TABLE)
    .select("*")
    .eq("destino", destino)
    .order("created_at", { ascending: false })
    .limit(limite);
  if (error) {
    if (TABLA_AUSENTE.has(error.code)) {
      console.warn(`[priorizacion] falta la tabla ${TABLE}: correr sql/046`);
      return [];
    }
    throw new Error(`Error al listar los grupos: ${error.message}`);
  }
  return data || [];
}

/**
 * Partes (despachos) de uno o varios grupos, con los ítems mínimos para calcular el
 * avance. Una sola consulta para todos los grupos pedidos.
 */
export async function partesDe(grupoIds) {
  if (!grupoIds?.length) return [];
  const { data, error } = await supabase
    .from("traslados_despachos")
    .select(
      "id, grupo_id, estado, inactivo, cerrado_sin_recolectar_at, siesa_estado, siesa_error, siesa_docto, " +
        "publicado_at, created_at, " +
        "traslados_items(id, cantidad_despachador, motivo, agotado)",
    )
    .in("grupo_id", grupoIds);
  if (error) throw new Error(`Error al leer las partes del grupo: ${error.message}`);
  return data || [];
}

/**
 * Cabeceras de las partes de un grupo con las columnas extra que pide la vista de productos
 * (`?productos=1`): despachador y fechas. Va aparte de `partesDe` a propósito: esa consulta
 * la usan muchos flujos y no debe cambiar. Trae TODAS las partes, vivas o congeladas.
 */
export async function cabecerasDePartes(grupoId) {
  const { data, error } = await supabase
    .from("traslados_despachos")
    .select(
      "id, estado, inactivo, despachador_id, siesa_estado, siesa_docto, created_at, updated_at, " +
        // Hitos de la línea del tiempo del detalle del traslado (columnas de 010, 039, 007, 013, 056 y 066).
        "recoleccion_iniciada_at, recoleccion_finalizada_at, disponible_at, recepcion_iniciada_at, " +
        "auditoria_iniciada_at, auditoria_finalizada_at, siesa_enviado_at, inactivo_at, inactivo_motivo, " +
        "inactivado_por, reactivado_at, reactivado_por, cerrado_sin_recolectar_at",
    )
    .eq("grupo_id", grupoId);
  if (error) throw new Error(`Error al leer las cabeceras de las partes: ${error.message}`);
  return data || [];
}

/**
 * Todos los renglones de las partes indicadas, PAGINADOS con orden estable (despacho_id, id).
 * Supabase corta en 1000 filas sin avisar; un grupo de Llano las supera. Los ids se parten en
 * bloques y las páginas se leen con `leerPorIds`, igual que el resumen de la lista de despachos.
 */
export async function itemsDePartes(despachoIds) {
  const filas = await leerPorIds(despachoIds, async (bloque, desde, hasta) => {
    const { data, error } = await supabase
      .from("traslados_items")
      .select(
        "id, despacho_id, codigo_item, descripcion, unidad_medida, factor, clase, " +
          "cantidad_admin, cantidad_despachador, cantidad_auditor, motivo, agotado, " +
          "recolectado_por, asignado_a, reprogramado_en",
      )
      .in("despacho_id", bloque)
      .order("despacho_id", { ascending: true })
      .order("id", { ascending: true })
      .range(desde, hasta);
    if (error) throw new Error(`Error al leer los renglones del grupo: ${error.message}`);
    return data;
  });
  // Los bloques se leen en paralelo: se reordena el total para que la salida sea determinista.
  return filas.sort(
    (a, b) => String(a.despacho_id).localeCompare(String(b.despacho_id)) || String(a.id).localeCompare(String(b.id)),
  );
}
