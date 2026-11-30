/* =============================================================================
   Buckets de prioridad de Llano (priorización segmentada).

   Función PURA: no lee la base ni la config. Quien la llama le pasa la clase, el
   inventario, el consumo y las cadencias.

   Buckets (1 = lo más urgente de reponer):
     1  A con inventario 0
     2  A con inventario > 0 y <= stock de seguridad
     3  B con inventario 0
     4  C con inventario 0
     5  B con inventario > 0 y <= stock de seguridad
     6  resto de A
     7  resto de B
     8  resto de C
     9  SIN CLASIFICACIÓN (clase "ninguno") — siempre al final, con o sin inventario

   stock de seguridad = consumo diario × cadencia de la clase (los mismos días de
   reposición A/B/C que usa el sugerido).

   Se calcula por CÓDIGO de ítem, no por fila de unidad de medida: las filas de un
   mismo código comparten inventario, consumo y clase, así que caen en el mismo
   bucket sin lógica extra.

   El inventario es el DISPONIBLE del destino. La mercancía en tránsito NO se resta:
   un ítem agotado con camión en camino sigue siendo urgente hasta que llegue.
   ============================================================================= */

export const BUCKET_SIN_CLASIFICAR = 9;

/**
 * Tope de productos por bucket que acepta el campo `universo` (dato REPORTADO por el
 * cliente). El catálogo de Llano ronda los 6.400 productos; 100.000 deja holgura sin
 * dejar pasar un valor absurdo.
 */
export const UNIVERSO_MAX = 100_000;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * @param {object} p
 * @param {string|null} p.clase        "A" | "B" | "C" | "ninguno" | null
 * @param {number} p.inventario        disponible del destino (base)
 * @param {number} p.consumo           consumo diario del destino
 * @param {{A:number,B:number,C:number}} p.cadencias
 * @returns {{bucket: number, stock_seguridad: number}}
 */
export function calcularBucket({ clase, inventario, consumo, cadencias }) {
  const claseNorm = String(clase ?? "").trim().toUpperCase();
  const inv = Math.max(0, num(inventario));
  const cons = Math.max(0, num(consumo));

  if (claseNorm !== "A" && claseNorm !== "B" && claseNorm !== "C") {
    return { bucket: BUCKET_SIN_CLASIFICAR, stock_seguridad: 0 };
  }

  const stock_seguridad = cons * num(cadencias?.[claseNorm]);
  const agotado = inv === 0;
  const enSeguridad = inv > 0 && inv <= stock_seguridad;

  if (claseNorm === "A") {
    if (agotado) return { bucket: 1, stock_seguridad };
    return { bucket: enSeguridad ? 2 : 6, stock_seguridad };
  }
  if (claseNorm === "B") {
    if (agotado) return { bucket: 3, stock_seguridad };
    return { bucket: enSeguridad ? 5 : 7, stock_seguridad };
  }
  // C: no tiene bucket de seguridad.
  return { bucket: agotado ? 4 : 8, stock_seguridad };
}

/**
 * Comparador de prioridad: bucket ascendente y, dentro del bucket, MAYOR consumo
 * diario primero. El empate total se desempata por código para que el orden sea
 * determinista. Un ítem sin bucket va al final.
 * Sirve para `Array.prototype.sort` sobre filas con `bucket`, `consumo_destino`
 * y `codigo_item`.
 */
export function compararPrioridad(a, b) {
  const ba = a.bucket ?? Infinity;
  const bb = b.bucket ?? Infinity;
  if (ba !== bb) return ba < bb ? -1 : 1;
  const ca = num(a.consumo_destino);
  const cb = num(b.consumo_destino);
  if (ca !== cb) return cb - ca;
  return String(a.codigo_item).localeCompare(String(b.codigo_item), "es", { numeric: true });
}
