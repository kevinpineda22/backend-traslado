/**
 * Productos de piso (migración 069): normalización de nombres de categoría (subgrupo).
 *
 * `normalizarCategoria` es el ESPEJO EXACTO de `traslados_norm_categoria` (sql/069): el mismo mapa de 42
 * caracteres del `translate`, después colapso de espacios y recorte, y mayúsculas. NO usa
 * `normalize("NFD")` a propósito (cubre más letras que la base y el JS pintaría un piso que SQL no
 * asigna como bloque). La paridad la fijan `test/fixtures/categorias-piso-paridad.json` y una prueba
 * estática que compara este mapa con el de la migración.
 *
 * El FRONT no normaliza nada: solo lee `item.piso`, que pone el backend con `esItemPiso`.
 */

export const MAPA_ORIGEN = "ÁÀÄÂÉÈËÊÍÌÏÎÓÒÖÔÚÙÜÛÑáàäâéèëêíìïîóòöôúùüûñ";
export const MAPA_DESTINO = "AAAAEEEEIIIIOOOOUUUUNaaaaeeeeiiiioooouuuun";

const TRADUCCION = new Map([...MAPA_ORIGEN].map((c, i) => [c, MAPA_DESTINO[i]]));

const mayuscula = (c) => {
  const m = c.toUpperCase();
  return m.length === 1 ? m : c;
};

/**
 * Nombre de categoría normalizado (sin tildes, espacios colapsados, mayúsculas) o `null` si queda vacío.
 * Colapsa solo espacios en blanco ASCII (la base usa la misma clase explícita, no `\s`, que depende del locale: el NBSP se conserva). Las mayúsculas son por carácter y no expanden (`ß` queda `ß`, como `upper` de la base).
 */
export function normalizarCategoria(valor) {
  if (valor === null || valor === undefined) return null;
  const traducido = [...String(valor)].map((c) => TRADUCCION.get(c) ?? c).join("");
  const limpio = traducido.replace(/[ \t\n\r\f\v]+/g, " ").replace(/^ | $/g, "");
  return limpio === "" ? null : [...limpio].map(mayuscula).join("");
}

/**
 * Lista de categorías de piso vigente: con el interruptor apagado (o sin nombres) devuelve `[]`, que es
 * la señal de "no mandar `p_categorias_piso`". Devuelve nombres normalizados y únicos.
 */
export function categoriasPisoDe(config) {
  if (config?.bloquePisoActivo !== true) return [];
  const lista = Array.isArray(config.categoriasPisoLlano) ? config.categoriasPisoLlano : [];
  return [...new Set(lista.map(normalizarCategoria).filter(Boolean))];
}

/** ¿La categoría del ítem está en la lista de piso (igualdad exacta normalizada, nunca subcadena)? */
export function esItemPiso(item, lista) {
  if (!Array.isArray(lista) || lista.length === 0) return false;
  const cat = normalizarCategoria(item?.categoria);
  return cat !== null && lista.includes(cat);
}

/**
 * Claves `despacho_id|codigo_item` de las UNIDADES de piso: SQL decide por unidad (`bool_or` sobre las
 * filas de (despacho_id, codigo_item)), así que una presentación de piso marca a todas las de su código.
 */
export function unidadesDePiso(filas, lista) {
  const unidades = new Set();
  for (const f of filas || []) {
    if (esItemPiso(f, lista)) unidades.add(`${f.despacho_id}|${f.codigo_item}`);
  }
  return unidades;
}

/** `piso` de un ítem: por unidad (ver `unidadesDePiso`) o por su propia categoría. */
export function esPisoPorUnidad(item, unidades, lista) {
  return unidades.has(`${item.despacho_id}|${item.codigo_item}`) || esItemPiso(item, lista);
}
