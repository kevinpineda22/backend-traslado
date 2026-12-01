import { supabase } from "../config/supabase.js";
import { createError } from "../middleware/errorHandler.js";

/* =============================================================================
   Etiqueta personal de ubicación (migración 048): `traslados_item_ubicacion`.

   Una fila por (renglón, usuario) con 'bodega' | 'pv'. Sin fila = 'bodega'. Es de la
   PERSONA: no toca `asignado_a`, el cupo ni lo que ven los demás.

   Una asignación NUEVA arranca en Bodega (spec S1) sin tocar la 047: al guardar se copia el
   `asignado_at` ACTUAL del renglón en `asignacion_at` (snapshot) y la marca solo vale mientras
   siga siendo igual a ese `asignado_at` (ver `marcaVigente`; no se comparan relojes). Solo la
   puede escribir quien tiene el renglón asignado en ese momento (ver `priorizacion.service`).

   Antes de aplicar la 048 la tabla no existe. Se distingue ese caso (código de PostgREST/PG
   que NOMBRA la tabla) de cualquier otro error:
     - leer  → todo en 'bodega' con un aviso en el log (una vez por proceso);
     - guardar → 503 UBICACION_NO_DISPONIBLE (no se finge un éxito que se perdería).
   ============================================================================= */

export const TABLA = "traslados_item_ubicacion";
export const UBICACION_DEFECTO = "bodega";
export const UBICACIONES = ["bodega", "pv"];

const LOTE_IN = 50;

let avisoSin048Emitido = false;

/** Solo para pruebas: permite volver a ver el aviso "sin 048". */
export function reiniciarAvisos() {
  avisoSin048Emitido = false;
}

/** El usuario se guarda en minúsculas y sin espacios (la tabla lo exige con un CHECK). */
export const normalizarUsuario = (u) => String(u ?? "").trim().toLowerCase();

/** ¿El error dice que la tabla de la 048 no existe todavía? (PGRST205 de PostgREST o 42P01 de PG.) */
export function tablaAusente(error) {
  const codigo = error?.code === "PGRST205" || error?.code === "42P01";
  return codigo && String(error.message || "").includes(TABLA);
}

/** Datos mínimos del renglón y su parte (destino, grupo y dueño actual), o null si no existe. */
export async function itemConParte(itemId) {
  const { data: item, error } = await supabase
    .from("traslados_items")
    .select("id, despacho_id, asignado_a, asignado_at")
    .eq("id", itemId)
    .maybeSingle();
  if (error) throw new Error(`Error al leer el renglón: ${error.message}`);
  if (!item) return null;
  const { data: parte, error: errParte } = await supabase
    .from("traslados_despachos")
    .select("id, destino, grupo_id")
    .eq("id", item.despacho_id)
    .maybeSingle();
  if (errParte) throw new Error(`Error al leer la parte del renglón: ${errParte.message}`);
  if (!parte) return null;
  return {
    item_id: item.id,
    despacho_id: parte.id,
    destino: parte.destino,
    grupo_id: parte.grupo_id ?? null,
    asignado_a: item.asignado_a ?? null,
    asignado_at: item.asignado_at ?? null,
  };
}

function errorDeNegocio(status, mensaje, codigo) {
  const e = createError(status, mensaje);
  e.codigo = codigo;
  return e;
}

/** Fija la marca del usuario sobre el renglón (upsert por (renglón, usuario)). */
export async function guardar(itemId, usuario, ubicacion, asignacionAt = null) {
  const { error } = await supabase
    .from(TABLA)
    .upsert(
      {
        item_id: itemId,
        usuario: normalizarUsuario(usuario),
        ubicacion,
        // Snapshot de la asignación a la que pertenece la marca (ver marcaVigente).
        asignacion_at: asignacionAt ?? null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "item_id,usuario" },
    );
  if (error) {
    if (tablaAusente(error)) {
      throw errorDeNegocio(
        503,
        "La etiqueta de ubicación no está disponible todavía (falta aplicar la migración 048).",
        "UBICACION_NO_DISPONIBLE",
      );
    }
    // El renglón se borró entre la lectura y la escritura (FK).
    if (error.code === "23503") throw errorDeNegocio(404, "El renglón no existe.", "ITEM_NO_EXISTE");
    // Los CHECK de la tabla (defensa en profundidad; el servicio ya valida antes).
    if (error.code === "23514") {
      const msg = String(error.message || "");
      if (msg.includes("usuario_chk")) throw errorDeNegocio(400, "Falta identificar al usuario.", "USUARIO_VACIO");
      if (msg.includes("ubicacion_chk")) {
        throw errorDeNegocio(400, "La ubicación debe ser 'bodega' o 'pv'.", "UBICACION_INVALIDA");
      }
    }
    throw new Error(`Error al guardar la ubicación: ${error.message}`);
  }
}

/**
 * Marcas de un usuario sobre una lista de renglones: Map(item_id → { ubicacion, asignacion_at, updated_at }).
 * Los renglones sin marca no aparecen (el llamador usa el default). Sin ids, cero consultas.
 * Los lotes de 50 van en paralelo. Sin la 048 devuelve un Map vacío (aviso una vez por
 * proceso); cualquier otro error se propaga (la vista decide cómo degradar).
 */
export async function leerDe(itemIds, usuario) {
  const mapa = new Map();
  if (!itemIds?.length) return mapa;
  const quien = normalizarUsuario(usuario);
  const lotes = [];
  for (let i = 0; i < itemIds.length; i += LOTE_IN) lotes.push(itemIds.slice(i, i + LOTE_IN));
  const respuestas = await Promise.all(
    lotes.map((lote) =>
      supabase.from(TABLA).select("item_id, ubicacion, asignacion_at, updated_at").in("item_id", lote).eq("usuario", quien),
    ),
  );
  for (const { error } of respuestas) {
    if (!error) continue;
    if (tablaAusente(error)) {
      if (!avisoSin048Emitido) {
        avisoSin048Emitido = true;
        console.warn(
          `[ubicacion] ${TABLA} no existe (falta aplicar la migración 048): todo se muestra en '${UBICACION_DEFECTO}'`,
        );
      }
      return new Map();
    }
    throw new Error(`Error al leer las ubicaciones de los renglones: ${error.message}`);
  }
  for (const { data } of respuestas) {
    for (const f of data || []) mapa.set(f.item_id, { ubicacion: f.ubicacion, asignacion_at: f.asignacion_at ?? null, updated_at: f.updated_at });
  }
  return mapa;
}

/** ¿Dos timestamps son el mismo instante? (null = null; formatos distintos del mismo instante cuentan.) */
function mismoInstante(a, b) {
  if (a == null || b == null) return a == null && b == null;
  if (String(a) === String(b)) return true;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) ? ta === tb : String(a) === String(b);
}

/**
 * Ubicación que se muestra para un renglón dada su marca. La marca guarda el `asignado_at` que
 * tenía el renglón cuando se escribió (`asignacion_at`): solo vale si sigue siendo EL MISMO
 * (IS NOT DISTINCT FROM). Una asignación nueva (swap, o liberar y reclamar) cambia `asignado_at`
 * y arranca en 'bodega' aunque el mismo usuario tuviera una marca anterior. `updated_at` es
 * solo informativo: no se compara ningún reloj.
 */
export function marcaVigente(marca, item) {
  if (!marca) return UBICACION_DEFECTO;
  return mismoInstante(marca.asignacion_at, item?.asignado_at) ? marca.ubicacion : UBICACION_DEFECTO;
}
