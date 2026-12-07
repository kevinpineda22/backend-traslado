import { detectarFaltantes } from "./siesaAjuste.service.js";
import { unidadSiesa } from "./siesaUnidad.js";

/* =============================================
   Rechazos de SIESA causados por UN ÍTEM (no por falta de stock)

   Un solo renglón malo (ítem inactivado en el ERP, unidad de medida que no
   existe para ese ítem, etc.) tumba la SALIDA entera. Antes el despacho quedaba
   `fallido` hasta que alguien marcaba el ítem a mano (`siesa_omitido`, mig. 029).
   Este módulo es la parte PURA de hacerlo automático: leer el rechazo, decidir si
   es de un ítem y cuál, y decidir si es seguro excluirlo. Sin red ni BD.

   Ejemplo real (ítem 189506 inactivado, era el PRIMER movimiento):

     [{"f_nro_linea":"3","f_tipo_reg":"470","f_subtipo_reg":"0","f_version":"5",
       "f_nivel":"0","f_valor":"UND",
       "f_detalle":"Movto Inventario: La unidad de medida en el registro no existe."}]

   `f_nro_linea` cuenta líneas del PLANO que armó el conector: 1 = encabezado
   (registro inicial), luego los Documentos y después los Movimientos. Con un
   documento, la línea 3 es el movimiento 1.
   ============================================= */

/** Líneas del plano que van ANTES de los documentos: el registro inicial. */
const LINEAS_ENCABEZADO = 1;

/** Máximo de rondas de "omitir y reenviar" dentro de UN mismo intento. */
export const MAX_RONDAS_OMISION = 3;
/** Tope absoluto de ítems que el sistema excluye solo por despacho. */
export const MAX_OMITIDOS_AUTO = 3;
/** Tope relativo: fracción de los ítems del despacho. Se aplica el MENOR de los dos. */
export const MAX_OMITIDOS_AUTO_PCT = 0.2;

/** Un valor que parece unidad de medida: 2-3 caracteres que empiezan por letra (UND, KL, P6). */
const UNIDAD_MEDIDA_RE = /^[A-Za-z][A-Za-z0-9]{1,2}$/;

const trim = (v) => String(v ?? "").trim();

/**
 * Líneas del plano que preceden al primer movimiento. Se DERIVA del payload que de
 * verdad se mandó (no es un número mágico): encabezado + un renglón por documento.
 */
export function lineasAntesDeMovimientos(payload) {
  const docs = Array.isArray(payload?.Documentos) ? payload.Documentos.length : 0;
  return LINEAS_ENCABEZADO + docs;
}

/** Lista de registros de error, sin importar cómo la envuelva SIESA. null si no hay forma. */
function registrosDe(siesaData) {
  let data = siesaData;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  const arr = Array.isArray(data)
    ? data
    : (data?.Errores ?? data?.errores ?? data?.detalle ?? data?.Detalle ?? null);
  return Array.isArray(arr) && arr.length ? arr : null;
}

/** ¿El registro es un faltante de stock? Esos los maneja el ajuste, no la omisión. */
function esFaltante(e) {
  const detalle = trim(e?.f_detalle ?? e?.detalle);
  return /sin cantidad disponible/i.test(detalle) || detectarFaltantes([e]).length > 0;
}

/**
 * Traduce el rechazo de SIESA a los ítems que lo causaron.
 *
 * Es CONSERVADOR a propósito: devuelve `null` ("no es de ítem, se falla como
 * siempre") ante cualquier registro que no se pueda atribuir sin ambigüedad:
 * tipo distinto de 470 (p. ej. un error de cabecera 450), faltante de stock,
 * `f_nro_linea` no numérico, o una línea fuera del rango de movimientos. Un solo
 * registro dudoso descarta TODO el rechazo: excluir un ítem equivocado es peor que
 * dejar el despacho para revisión humana.
 *
 * La llave del rechazo es (ítem, unidad SIESA): el plano consolida los movimientos por ese par,
 * así que SIESA puede rechazar la unidad KL de un código y no su UND. `unidad` es la
 * UNIDAD_MEDIDA del movimiento señalado, o `null` si el plano no la trae (entonces se
 * excluye el código entero, que es lo conservador). Si para un código hay un rechazo sin
 * unidad, manda ese: queda UN solo elemento `null` para el código.
 *
 * @param {*} siesaData - cuerpo crudo del rechazo (err.siesaData)
 * @param {{Documentos:object[], Movimientos:object[]}} payload - el plano enviado
 * @returns {{codigo:string, unidad:string|null, linea:number, motivo:string}[]|null} un elemento por
 *   (ÍTEM, unidad) (varios errores del mismo par se juntan), en orden de aparición; null si no aplica.
 */
export function detectarItemsRechazados(siesaData, payload) {
  const movimientos = payload?.Movimientos;
  if (!Array.isArray(movimientos) || movimientos.length === 0) return null;

  const registros = registrosDe(siesaData);
  if (!registros) return null;

  const offset = lineasAntesDeMovimientos(payload);
  const porCodigo = new Map();

  for (const e of registros) {
    if (!e || typeof e !== "object") return null;
    if (trim(e.f_tipo_reg) !== "470") return null;
    if (esFaltante(e)) return null;

    const crudo = trim(e.f_nro_linea);
    if (!/^\d+$/.test(crudo)) return null;
    const indice = Number(crudo) - offset; // número de movimiento, base 1
    if (indice < 1 || indice > movimientos.length) return null;

    const movimiento = movimientos[indice - 1];
    const codigo = trim(movimiento?.ITEM);
    if (!codigo) return null;

    // Comprobación cruzada: si SIESA señala una unidad de medida ("UND", "KL", "P6")
    // tiene que ser la que mandamos en ESE movimiento. Si no coincide, la línea
    // no está apuntando adonde creemos (el plano se corrió) y excluir ese ítem
    // sería adivinar.
    const valor = trim(e.f_valor);
    if (UNIDAD_MEDIDA_RE.test(valor) && valor.toUpperCase() !== trim(movimiento?.UNIDAD_MEDIDA).toUpperCase()) {
      return null;
    }
    // Canario: hasta ahora el caso conocido es el primer movimiento. Cualquier otro
    // índice es legítimo pero vale la pena ver en los logs la primera vez.
    if (indice > 1) {
      console.warn(
        `[requisicion] rechazo de ítem mapeado al movimiento ${indice} (línea ${crudo}, ítem ${codigo}) — ` +
          "verificar que el desfase de líneas del plano sigue siendo el esperado.",
      );
    }

    const unidad = trim(movimiento?.UNIDAD_MEDIDA).toUpperCase() || null;
    const detalle = trim(e.f_detalle ?? e.detalle) || "sin detalle";
    const llave = `${codigo}|${unidad ?? ""}`;
    const previo = porCodigo.get(llave);
    if (previo) {
      if (!previo.motivo.includes(detalle)) previo.motivo += ` | ${detalle}`;
    } else {
      porCodigo.set(llave, { codigo, unidad, linea: Number(crudo), motivo: detalle });
    }
  }

  // Un rechazo sin unidad (conservador) cubre el código entero: absorbe a los demás del mismo código
  // para que `omitirItemsAuto` no encuentre filas ya excluidas por otro elemento de la misma lista.
  const todos = [...porCodigo.values()];
  const resultado = todos.filter((r) => r.unidad === null || !todos.some((x) => x.codigo === r.codigo && x.unidad === null));
  for (const r of todos) {
    if (r.unidad === null) continue;
    const entero = resultado.find((x) => x.codigo === r.codigo && x.unidad === null);
    if (entero && !entero.motivo.includes(r.motivo)) entero.motivo += ` | ${r.motivo}`;
  }

  return resultado.length ? resultado : null;
}

/** Códigos con cantidad recolectada, los ya excluidos solos y las filas que siguen yendo a SIESA. */
function universoDe(despacho) {
  const recolectados = (despacho?.traslados_items || []).filter(
    (it) => Number(it.cantidad_despachador) > 0,
  );
  const todos = new Set(recolectados.map((it) => trim(it.codigo_item)));
  const filasActivas = recolectados.filter((it) => !it.siesa_omitido);
  const yaAuto = new Set(
    recolectados
      .filter((it) => it.siesa_omitido && it.siesa_omitido_auto)
      .map((it) => trim(it.codigo_item)),
  );
  return { todos, yaAuto, filasActivas };
}

/** Tope de ítems que se pueden excluir solos en un despacho de `n` ítems distintos. */
export function topeOmisionAuto(n) {
  return Math.min(MAX_OMITIDOS_AUTO, Math.max(1, Math.floor(n * MAX_OMITIDOS_AUTO_PCT)));
}

/**
 * ¿Es seguro excluir estos ítems? Decide ANTES de tocar nada (todo o nada por ronda).
 *
 * No se permite si:
 *   - algún código no está entre los ítems que hoy van a SIESA (dato inconsistente);
 *   - se superaría el tope por despacho (cuenta también los ya excluidos solos en
 *     intentos anteriores): muchos ítems rotos suelen ser un problema SISTÉMICO
 *     (bodega, motivo, C.O.), no ítems malos, y excluirlos en silencio escondería
 *     un despacho mal armado;
 *   - no quedaría ningún ítem: un documento vacío no se manda.
 *
 * Cada rechazo es un código (excluye todas sus filas) o `{codigo, unidad}` (solo las filas cuya
 * `unidadSiesa` coincide; `unidad` null = el código entero). Con una unidad de dos, el código SIGUE
 * en el plano con la otra: no cuenta para "vacío" y la otra unidad sí tiene que existir.
 *
 * @param {object} despacho
 * @param {Array<string|{codigo:string, unidad?:string|null}>} codigos
 * @returns {{ok:true}|{ok:false, razon:"inconsistente"|"tope"|"vacio", detalle:string}}
 */
export function evaluarOmision(despacho, codigos) {
  const { todos, yaAuto, filasActivas } = universoDe(despacho);
  const rechazos = codigos.map((c) =>
    typeof c === "string"
      ? { codigo: trim(c), unidad: null }
      : { codigo: trim(c.codigo), unidad: trim(c.unidad).toUpperCase() || null },
  );
  const nuevos = [...new Set(rechazos.map((r) => r.codigo))];

  const coincide = (it, r) =>
    trim(it.codigo_item) === r.codigo && (r.unidad === null || unidadSiesa(it) === r.unidad);
  const filaRechazada = (it) => rechazos.some((r) => coincide(it, r));
  if (!rechazos.every((r) => filasActivas.some((it) => coincide(it, r)))) {
    return { ok: false, razon: "inconsistente", detalle: "el ítem rechazado no está en el plano actual" };
  }
  const tope = topeOmisionAuto(todos.size);
  // Unión por código: una segunda unidad del mismo código no es un ítem excluido nuevo.
  const excluidos = new Set([...yaAuto, ...nuevos]);
  if (excluidos.size > tope) {
    return {
      ok: false,
      razon: "tope",
      detalle: `se superaría el tope de ${tope} ítem(s) excluidos automáticamente (${yaAuto.size} ya excluidos)`,
    };
  }
  if (!filasActivas.some((it) => !filaRechazada(it))) {
    return { ok: false, razon: "vacio", detalle: "no quedaría ningún ítem para enviar" };
  }
  return { ok: true };
}
