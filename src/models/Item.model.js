import { supabase } from "../config/supabase.js";
import { normalizarUmFactor, FACTOR_UNIDAD } from "../config/unidadesForzadas.js";
import { createError } from "../middleware/errorHandler.js";
import * as ContenedorModel from "./Contenedor.model.js";
import { esMovibleAParte2 } from "./Despacho.model.js";
import {
  MOTIVO_CERRADO_SIN_RECOLECTAR,
  MOTIVOS_SISTEMA,
  estaCerradoSinRecolectar,
} from "../config/motivos.js";

export { MOTIVO_CERRADO_SIN_RECOLECTAR, MOTIVOS_SISTEMA, estaCerradoSinRecolectar };

const TABLE = "traslados_items";

/** Motivos válidos de faltante (espejo del CHECK de las migraciones 004 + 031 + 040). */
export const MOTIVOS_FALTANTE = [
  "sin_stock",
  "surtido_parcial",
  "inventario_inflado",
  "corta_fecha_vencido",
  "en_custodia",
];

// 056: «cerrado_sin_recolectar» NO está en MOTIVOS_FALTANTE a propósito (ver config/motivos.js).

/**
 * Motivos que exigen una nota escrita por quien los marca (`motivo_nota`).
 * Espejo del CHECK `chk_items_motivo_nota` (040) y del front.
 */
export const MOTIVOS_CON_NOTA = ["en_custodia"];

/**
 * Motivos que solo existen para ciertas bodegas de ORIGEN. Un motivo que no está
 * acá vale para todas. "En custodia" vale para todas las bodegas (antes era
 * solo de Plaza / PV001; negocio lo amplió).
 */
export const MOTIVOS_SOLO_ORIGEN = {};

/** ¿Se puede usar este motivo en un despacho que sale de `origen`? */
export function motivoPermitidoEnOrigen(motivo, origen) {
  const sedes = MOTIVOS_SOLO_ORIGEN[motivo];
  return !sedes || sedes.includes(String(origen || "").trim());
}

/**
 * Canonicalización a UND de lo que despachó el despachador.
 *
 * El despachador guarda la cantidad EN LA UNIDAD del renglón (un ítem son varios
 * renglones, uno por UM, y cada UM tiene su propio factor), así que el número
 * crudo no es comparable con nada. `cantidad_despachador × factor` da SIEMPRE el
 * total real en UND, que es la unidad en la que el auditor guarda su conteo.
 *
 * Sin esto, un renglón en P48 con cantidad_despachador=2 (96 UND reales) contra un
 * auditor que contó 96 daba diferencia 94 en vez de 0.
 *
 * El fallback a 1 cubre `factor` nulo o 0: la columna es `numeric(12,4) default 1`
 * pero es nullable, y un factor 0 anularía la cantidad. Misma defensa que usan
 * `compararAuditoria` y `filasComparativo`.
 *
 * @param {{cantidad_despachador?: number, factor?: number}} item
 * @returns {number} total despachado en UND
 */
export function despachadoEnUnd(item) {
  return (Number(item?.cantidad_despachador) || 0) * (Number(item?.factor) || 1);
}

/**
 * Estadísticas de motivos de faltante para el dashboard: por cada motivo, cuántas
 * veces ocurrió, cuántos ítems distintos lo tienen, y el ranking de ítems que más
 * lo repiten. Sirve para ver qué productos fallan más y cómo está el inventario.
 */
export async function estadisticasMotivos() {
  const PAGE = 1000;
  const rows = [];
  let desde = 0;
  for (;;) {
    const { data, error } = await supabase
      .from(TABLE)
      .select("codigo_item, descripcion, motivo")
      .not("motivo", "is", null)
      // Orden estable o las páginas se pisan (ver Despacho.findAllWithResumen).
      .order("id", { ascending: true })
      .range(desde, desde + PAGE - 1);
    if (error) throw new Error(`Error al leer motivos: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < PAGE) break;
    desde += PAGE;
  }

  const porMotivo = {};
  const porItemMotivo = new Map();
  const itemsAfectados = new Set();
  for (const m of MOTIVOS_FALTANTE) porMotivo[m] = { ocurrencias: 0, items: new Set() };

  for (const it of rows) {
    const m = it.motivo;
    if (!porMotivo[m]) continue; // motivo desconocido → ignorar
    const codigo = String(it.codigo_item);
    porMotivo[m].ocurrencias++;
    porMotivo[m].items.add(codigo);
    itemsAfectados.add(codigo);

    const key = `${codigo}|${m}`;
    const prev = porItemMotivo.get(key);
    if (prev) prev.count++;
    else
      porItemMotivo.set(key, {
        codigo_item: codigo,
        descripcion: (it.descripcion || "").trim(),
        motivo: m,
        count: 1,
      });
  }

  const topItems = {};
  for (const m of MOTIVOS_FALTANTE) topItems[m] = [];
  for (const v of porItemMotivo.values()) topItems[v.motivo]?.push(v);
  for (const m of MOTIVOS_FALTANTE) {
    topItems[m] = topItems[m].sort((a, b) => b.count - a.count).slice(0, 20);
  }

  const porMotivoResumen = {};
  for (const m of MOTIVOS_FALTANTE) {
    porMotivoResumen[m] = { ocurrencias: porMotivo[m].ocurrencias, items: porMotivo[m].items.size };
  }

  return {
    por_motivo: porMotivoResumen,
    top_items: topItems,
    total_ocurrencias: rows.length,
    total_items: itemsAfectados.size,
  };
}

/**
 * Registrar la recolección de un item por el despachador.
 * Persiste la cantidad real, si quedó agotado y el motivo del faltante (si lo hay).
 * Tope duro: la cantidad recolectada NO puede superar la pedida por el admin.
 *
 * CANDADO POR RENGLÓN (migración 023)
 * Desde que un despacho lo pueden recolectar VARIAS personas a la vez, el renglón
 * queda de quien lo contó primero: `recolectado_por` se sella en la primera
 * escritura y, a partir de ahí, cualquier otra persona recibe 409. Sin esto, dos
 * personas que cuentan el mismo producto se pisan la cantidad y gana el último
 * POST — que es exactamente el accidente que el candado viejo (a nivel despacho)
 * evitaba a costa de dejar trabajar a uno solo.
 *
 * `recolectadoPor` NULO = escritura del SISTEMA, no de una persona: la
 * auto-clasificación del flujo llano marca motivos sobre renglones que nadie tocó.
 * En ese caso NO se valida el dueño y NO se sella ninguno — un renglón que resolvió
 * el sistema no es de nadie, y sellarlo dejaría al despachador sin poder corregirlo.
 *
 * EL RENGLÓN TIENE QUE SER DEL DESPACHO QUE SE ESTÁ RECOLECTANDO (`despachoId`)
 *
 * Antes se escribía por `id` a secas, y eso se comió un traslado real (27/09/2026,
 * ad75f5e5 → parte 2 818290c6): mientras un celular cerraba la recolección (un
 * POST con TODOS los renglones, que se procesa de a uno durante varios segundos),
 * otro apretó "Enviar primera parte" y los pendientes se mudaron al traslado
 * nuevo. El POST en curso siguió escribiendo por id y le estampó cantidad 0 y
 * dueño a 74 renglones que ya eran de la parte 2: el traslado nuevo nació
 * "contado en cero" sin que nadie lo tocara. Con el filtro, un renglón que se
 * mudó a mitad de camino no se toca: vuelve como RENGLON_FUERA_DEL_DESPACHO.
 *
 * ESCRITURA CONDICIONAL (compare-and-swap)
 * Entre leer el renglón y escribirlo pasan milisegundos en los que otra persona
 * puede tomarlo, o un "dividir" puede mudarlo. El UPDATE se ata a lo que se leyó
 * (mismo despacho, mismo dueño): si algo cambió, no escribe, se relee y se decide
 * de nuevo. Sin esto, dos personas que cuentan el mismo producto a la vez pasaban
 * las dos el chequeo del candado y ganaba la última.
 *
 * @param {string} itemId
 * @param {number} cantidad  - Cantidad real recolectada
 * @param {boolean} [agotado] - true si no hubo stock suficiente en bodega
 * @param {string|null} [motivo] - motivo del faltante: uno de MOTIVOS_FALTANTE, o null
 * CONTENEDORES (migración 037)
 * El total del renglón es `cantidad_suelta + Σ contenedores`. Esta escritura toca
 * SOLO la parte suelta:
 *   · con `cantidadSuelta` (el panel nuevo la manda siempre) se guarda tal cual y
 *     el total se arma acá con lo que hay en contenedores AHORA en la base;
 *   · sin ella (panel viejo, o la auto-clasificación del sistema), `cantidad` es el
 *     total de siempre y lo suelto se deduce restando los contenedores.
 * Con producto en contenedores no se puede marcar agotado ni cambiar la unidad:
 * agotado dice "no hay nada" y hay unidades en una canastilla; y las cantidades de
 * las canastillas están en la unidad actual del renglón.
 *
 * @param {string|null} [recolectadoPor] - correo de quien cuenta; null = el sistema
 * @param {string|null} [despachoId] - despacho al que TIENE que pertenecer el renglón
 * @param {number|null} [cantidadSuelta] - parte sin contenedor (UM del renglón)
 * @param {string|null} [motivoNota] - nota del motivo; solo se guarda para MOTIVOS_CON_NOTA
 * @param {object} [opts]
 * @param {boolean} [opts.exigirAsignacion] - cola por usuario (047): el renglón tiene que estar
 *   ASIGNADO a `recolectadoPor` (sin distinguir mayúsculas). Un renglón sin asignar (NULL) o
 *   asignado a otro se rechaza con 409 ASIGNADO_A_OTRO. Lo pide el servicio solo con la bandera
 *   encendida y una parte agrupada de Llano; sin esto la escritura es la de siempre.
 * @param {{unidad?:string, factor?:number}|null} [opts.conteo] - unidad en la que contó el celular (044);
 *   ver `factorDeCuadre`. Los lotes de la cola del celular lo mandan; el resto no.
 * @throws 409 RENGLON_TOMADO si el renglón ya lo está contando otra persona
 * @throws 409 ASIGNADO_A_OTRO (con `exigirAsignacion`) si el renglón no es de quien escribe
 * @throws 409 RENGLON_FUERA_DEL_DESPACHO si el renglón no es (o dejó de ser) del despacho
 * @throws 409 RENGLON_CERRADO si el renglón quedó «cerrado sin recolectar» (056): ninguna escritura
 *   lo pisa, tampoco un sync offline tardío
 */
export async function updateCantidadDespachador(itemId, cantidad, agotado = false, motivo = null, nueva_um = null, nueva_cant_admin = null, nuevo_factor = null, recolectadoPor = null, despachoId = null, cantidadSuelta = null, motivoNota = null, { exigirAsignacion = false, conteo = null } = {}) {
  const pedidoEscritura = { itemId, cantidad, agotado, motivo, nueva_um, nueva_cant_admin, nuevo_factor, recolectadoPor, despachoId, cantidadSuelta, motivoNota, exigirAsignacion, conteo };

  // Dos vueltas alcanzan: la segunda relee el renglón y, si lo que cambió fue el
  // dueño o el despacho, lanza el error que corresponde. Si vuelve a perder la
  // carrera es porque el renglón se está escribiendo en ráfaga desde otro lado, y
  // lo honesto es decirlo (409) para que el front reintente, no escribir a ciegas.
  for (let intento = 0; intento < 2; intento += 1) {
    const escrito = await intentarEscrituraDespachador(pedidoEscritura);
    if (escrito) return escrito;
  }
  const e = createError(
    409,
    "El producto cambió mientras se guardaba. Se va a reintentar solo.",
  );
  e.codigo = "RENGLON_EN_CARRERA";
  e.item_id = itemId;
  throw e;
}

/** Dos usuarios son el mismo sin distinguir mayúsculas ni espacios en los bordes. */
const mismoUsuario = (a, b) =>
  String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

/**
 * COLA POR USUARIO (047): ¿puede `escritor` escribir este renglón? Es UNA sola regla para todas
 * las puertas de escritura (recolectar, canastillas):
 *   · asignado a él (sin distinguir mayúsculas), o
 *   · corrección legada: sin asignar (NULL), ya contado (no `esMovibleAParte2`) y con
 *     `recolectado_por` = él (filas contadas antes de que existiera la cola).
 * Una fila sin tocar y sin asignar, o asignada a otro, no la escribe nadie más.
 *
 * @param {{asignado_a?: string|null, recolectado_por?: string|null, cantidad_despachador?: any, motivo?: any, agotado?: any}} renglon
 */
export function escritorPuedeEscribir(renglon, escritor) {
  if (!escritor) return false;
  if (renglon.asignado_a) return mismoUsuario(renglon.asignado_a, escritor);
  return (
    !esMovibleAParte2(renglon) &&
    Boolean(renglon.recolectado_por) &&
    mismoUsuario(renglon.recolectado_por, escritor)
  );
}

const esUnd = (um) => String(um || "UND").trim().toUpperCase() === "UND";

/**
 * Por cuánto multiplicar un conteo que llega de la cola del celular (044).
 *
 * Un solo caso, y es real: el celular contó lo suelto en P25 ("1"), el POST se
 * quedó en la cola sin señal, y mientras tanto otro celular pasó el renglón a
 * UND por una paca incompleta. Escrito tal cual, ese "1" sería 1 unidad donde
 * había 25. Con la unidad del conteo a mano (`unidad_conteo`), se multiplica.
 *
 * Cualquier otra diferencia se escribe como siempre (factor 1): rechazarla
 * trabaría el lote entero en la cola del celular, y ese lote lleva conteos de
 * otros productos que sí están bien.
 *
 * @param {{unidad_medida?:string, factor?:number}} renglon - como está HOY en la base
 * @param {{unidad?:string, factor?:number}|null} conteo - en qué contó el celular
 */
export function factorDeCuadre(renglon, conteo) {
  if (!conteo?.unidad) return 1;
  const umConteo = String(conteo.unidad).trim().toUpperCase();
  const umRenglon = String(renglon?.unidad_medida || "UND").trim().toUpperCase();
  if (umConteo === umRenglon) return 1;
  if (esUnd(umRenglon) && !esUnd(umConteo)) return Number(conteo.factor) > 1 ? Number(conteo.factor) : 1;
  return 1;
}

/** Error de un renglón que no pertenece (o ya no) al despacho de la escritura. */
function renglonFueraDelDespacho(itemId, despachoId) {
  const e = createError(
    409,
    "Este producto ya no es parte de este traslado (se movió a otra parte o se quitó). No se guardó nada sobre él.",
  );
  e.codigo = "RENGLON_FUERA_DEL_DESPACHO";
  e.item_id = itemId;
  e.despacho_id = despachoId;
  return e;
}

/**
 * Un intento de escritura. Devuelve la fila escrita, o `null` si el renglón cambió
 * entre la lectura y la escritura (el llamador reintenta y la relectura decide).
 */
async function intentarEscrituraDespachador({ itemId, cantidad, agotado, motivo, nueva_um, nueva_cant_admin, nuevo_factor, recolectadoPor, despachoId, cantidadSuelta, motivoNota, exigirAsignacion, conteo }) {
  // Traer cantidad_admin para validar el tope superior contra el valor real en BD.
  // `asignado_a` (047) solo se pide cuando el servicio exige la asignación: sin eso la
  // consulta es la de siempre y no depende de que la columna exista.
  let lectura = supabase
    .from(TABLE)
    .select(
      exigirAsignacion
        ? "cantidad_admin, unidad_medida, factor, recolectado_por, despacho_id, cantidad_despachador, motivo, agotado, asignado_a"
        : "cantidad_admin, unidad_medida, factor, recolectado_por, despacho_id, cantidad_despachador, motivo",
    )
    .eq("id", itemId);
  if (despachoId) lectura = lectura.eq("despacho_id", despachoId);
  const { data: item, error: errGet } = await lectura.maybeSingle();

  // Un error de lectura NO es "no existe": disfrazarlo de 404 hacía que un corte de
  // red se leyera como un renglón borrado.
  if (errGet) throw new Error(`Error al leer el ítem: ${errGet.message}`);
  if (!item) {
    if (despachoId) throw renglonFueraDelDespacho(itemId, despachoId);
    throw createError(404, "Item no encontrado");
  }

  // 056: un renglón cerrado sin recolectar es definitivo. Va ANTES de los chequeos de dueño y de
  // asignación: da igual de quién sea, nadie lo escribe (el front lo trata como rechazo permanente).
  if (estaCerradoSinRecolectar(item)) {
    const e = createError(
      409,
      "Este producto quedó cerrado sin recolectar: el traslado ya se cerró. No se guardó nada sobre él.",
    );
    e.codigo = "RENGLON_CERRADO";
    e.item_id = itemId;
    throw e;
  }

  // El dueño del renglón se compara normalizado: el correo puede venir con otra
  // capitalización según de dónde salga la sesión, y un "Luis@" contra un "luis@"
  // trabaría a la persona sobre su propio conteo.
  const mismoDueno = (a, b) =>
    String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

  // Con la cola activa, `recolectado_por` de una fila SIN TOCAR es un sello viejo (un 0-fill, o
  // el dueño anterior antes de un swap): quien manda es `asignado_a`. Una fila contada de
  // verdad por otro sigue siendo RENGLON_TOMADO.
  const selloViejo = exigirAsignacion && esMovibleAParte2(item);
  if (
    recolectadoPor &&
    item.recolectado_por &&
    !selloViejo &&
    !mismoDueno(item.recolectado_por, recolectadoPor)
  ) {
    const e = createError(
      409,
      `Este producto lo está contando ${item.recolectado_por}. Elegí otro para no pisar su conteo.`,
    );
    // El front necesita distinguir este choque de un error de red para poder
    // marcar el renglón como ajeno en vez de reintentarlo para siempre.
    e.codigo = "RENGLON_TOMADO";
    e.item_id = itemId;
    e.dueno = item.recolectado_por;
    throw e;
  }

  // COLA POR USUARIO (047): el renglón tiene que ser de quien escribe. Va DESPUÉS del chequeo
  // de arriba para que un renglón ya contado por otro siga siendo RENGLON_TOMADO. Un renglón
  // sin asignar (en la cola) tampoco lo escribe nadie: se reclama primero. Sin escritor
  // identificado no hay forma de probar la propiedad, así que también se rechaza.
  if (exigirAsignacion && !escritorPuedeEscribir(item, recolectadoPor)) {
    const e = createError(
      409,
      item.asignado_a
        ? `Este producto está asignado a ${item.asignado_a}. Elegí otro de tu lista.`
        : "Este producto no está asignado a vos: pedilo desde tu lista antes de registrarlo.",
    );
    e.codigo = "ASIGNADO_A_OTRO";
    e.item_id = itemId;
    e.dueno = item.asignado_a ?? null;
    throw e;
  }

  // Lo que ya está en contenedores (037), leído AHORA de la base.
  const enContenedores =
    (await ContenedorModel.sumaPorItem([itemId])).get(itemId) || 0;
  const cambiaUm = Boolean(nueva_um && nueva_um !== item.unidad_medida);

  if (enContenedores > 0 && agotado) {
    throw createError(
      422,
      `Este producto tiene ${enContenedores} en contenedores: no se puede marcar agotado. Sacalo primero de los contenedores.`,
    );
  }
  if (enContenedores > 0 && cambiaUm) {
    // Paca incompleta (044): pasar a UND sí se puede, porque las canastillas se
    // convierten junto con el renglón en una sola transacción. Se convierte y se
    // devuelve null para que la vuelta siguiente relea el renglón ya en UND.
    if (esUnd(nueva_um) && (Number(item.factor) || 1) > 1) {
      const res = await ContenedorModel.pasarRenglonAUnd(itemId, item.despacho_id);
      if (!res?.ok) throw renglonFueraDelDespacho(itemId, item.despacho_id);
      return null;
    }
    throw createError(
      422,
      "Este producto ya está en contenedores: no se le puede cambiar la unidad. Sacalo primero de los contenedores.",
    );
  }

  // El celular contó en una unidad que el renglón ya no tiene (044): ver cuadrarConteo.
  const k = cambiaUm ? 1 : factorDeCuadre(item, conteo);
  const cantidadCuadrada = (Number(cantidad) || 0) * k;
  const sueltaCuadrada =
    cantidadSuelta !== null && cantidadSuelta !== undefined ? (Number(cantidadSuelta) || 0) * k : null;

  // Parte suelta y total. Ver el encabezado.
  const suelta =
    sueltaCuadrada !== null
      ? Math.max(0, sueltaCuadrada)
      : cantidadCuadrada - enContenedores;
  if (suelta < 0) {
    throw createError(
      422,
      `Este producto tiene ${enContenedores} en contenedores: el total no puede quedar en ${cantidadCuadrada}. Para bajarlo, sacalo del contenedor.`,
    );
  }
  const cant = suelta + enContenedores;

  const pedido = nueva_cant_admin !== null && nueva_cant_admin !== undefined
    ? Number(nueva_cant_admin)
    : Number(item.cantidad_admin) || 0;

  if (cant > pedido) {
    throw createError(
      422,
      `La cantidad recolectada (${cant}) no puede superar la pedida (${pedido})`,
    );
  }

  const motivoLimpio = motivo && MOTIVOS_FALTANTE.includes(motivo) ? motivo : null;

  // La nota viaja atada a su motivo: si el motivo cambió a uno que no la pide, se
  // borra. Si no, quedaría una nota de "en custodia" colgando de un "Agotado".
  const notaLimpia = String(motivoNota ?? "").trim();
  const llevaNota = MOTIVOS_CON_NOTA.includes(motivoLimpio);
  if (llevaNota && !notaLimpia) {
    throw createError(422, "Este motivo necesita una nota de quien lo marca.");
  }

  const updatePayload = {
    cantidad_despachador: cant,
    cantidad_suelta: suelta,
    agotado: !!agotado,
    motivo: motivoLimpio,
    motivo_nota: llevaNota ? notaLimpia : null,
  };

  // Se sella al dueño solo cuando cuenta una PERSONA. El sistema no reclama nada
  // (ver el bloque de arriba), y una re-escritura del mismo dueño no cambia nada.
  if (recolectadoPor) updatePayload.recolectado_por = recolectadoPor;

  // Si envían una unidad nueva y es distinta a la actual, la mutamos
  if (nueva_um && nueva_um !== item.unidad_medida) {
    updatePayload.unidad_medida = nueva_um;
    updatePayload.cantidad_admin = pedido;
    // Factor coherente con la UM nueva: pasar a UND siempre deja factor 1; un
    // empaque conocido sin factor usa el canónico. Sin factor y UM no conocida
    // se conserva el actual, como antes.
    const coherente = normalizarUmFactor(nueva_um, nuevo_factor, item.codigo_item);
    if (nuevo_factor || esUnd(nueva_um) || FACTOR_UNIDAD[String(nueva_um).trim().toUpperCase()]) {
      updatePayload.factor = coherente.factor;
    }
  }

  // UPDATE atado a lo que se leyó: mismo despacho y mismo dueño. Si otra escritura
  // se metió en el medio, no matchea ninguna fila y devolvemos null para releer.
  let escritura = supabase
    .from(TABLE)
    .update(updatePayload)
    .eq("id", itemId)
    .eq("despacho_id", item.despacho_id);
  // Atada también a la unidad y al factor leídos: el multiplicador `k` y el tope `pedido` salen de
  // ellos. Si `pasarRenglonAUnd` (044) convirtió el renglón entre la lectura y esta escritura, no
  // matchea, se relee y se recalcula con la unidad nueva (si no, se escribiría el conteo viejo
  // sobre un renglón ya convertido). `factor` puede ser NULL: ahí hace falta `.is`, no `.eq`.
  escritura = item.unidad_medida == null
    ? escritura.is("unidad_medida", null)
    : escritura.eq("unidad_medida", item.unidad_medida);
  escritura = item.factor == null
    ? escritura.is("factor", null)
    : escritura.eq("factor", item.factor);
  if (recolectadoPor) {
    escritura =
      item.recolectado_por == null
        ? escritura.is("recolectado_por", null)
        : escritura.eq("recolectado_por", item.recolectado_por);
  }
  // Atada también al motivo leído: si el cierre del traslado (056) marcó el renglón entre la lectura
  // y esta escritura, no matchea, se relee y se rechaza con RENGLON_CERRADO (nunca se pisa).
  escritura =
    item.motivo == null
      ? escritura.is("motivo", null)
      : escritura.eq("motivo", item.motivo);
  // Atada también a la asignación leída: si un swap (traslados_liberar) reasigna el renglón
  // entre la lectura y esta escritura, no matchea, se relee y se rechaza con ASIGNADO_A_OTRO.
  if (exigirAsignacion) {
    escritura =
      item.asignado_a == null
        ? escritura.is("asignado_a", null)
        : escritura.eq("asignado_a", item.asignado_a);
  }
  const { data, error } = await escritura.select().maybeSingle();

  if (error) throw new Error(`Error al actualizar cantidad despachador: ${error.message}`);
  return data || null;
}

/**
 * Resetear la recolección de TODOS los ítems de un despacho: los deja como
 * "nunca registrados" (cantidad_despachador null, sin agotado ni motivo). Se usa
 * al ABANDONAR una recolección: el despacho vuelve al pool limpio y el próximo
 * despachador cuenta —y firma— todo desde cero (trazabilidad de la firma).
 * NO revierte mutaciones de UM: esas reflejan el empaque real del producto, no
 * el conteo de una persona.
 */
export async function resetRecoleccionByDespacho(despachoId) {
  const { error } = await supabase
    .from(TABLE)
    // `recolectado_por` se limpia con el resto: si se vuelve a contar todo desde
    // cero, los renglones tienen que quedar libres para que los tome quien esté
    // recolectando ahora. Si no, un despacho recontado quedaría trabado por los
    // dueños de la vuelta anterior — gente que quizá ni está en el turno.
    .update({
      cantidad_despachador: null,
      cantidad_suelta: null,
      agotado: false,
      motivo: null,
      motivo_nota: null,
      recolectado_por: null,
    })
    .eq("despacho_id", despachoId);
  if (error) throw new Error(`Error al resetear la recolección: ${error.message}`);
}

/**
 * Insertar un ítem que el auditor recibió pero NO venía en la lista original del
 * despachador. Queda marcado con `agregado_por_auditor = true`, sin cantidad del
 * admin/despachador (0), y con la diferencia = lo que contó el auditor (todo sobrante).
 *
 * Acá NO hace falta `despachadoEnUnd`: no se despachó nada (cantidad_despachador 0),
 * así que el factor no participa y la diferencia es el conteo del auditor, que ya
 * viene en UND. No "corregir" esto multiplicando por factor.
 *
 * @param {string} despachoId
 * @param {object} item - { codigo_item, descripcion, unidad_medida, cantidad_auditor }
 */
export async function insertItemAuditor(despachoId, item) {
  const cantidadAuditor = Number(item.cantidad_auditor) || 0;
  const codigo = String(item.codigo_item || "").trim() || "S/COD";

  // RED DE SEGURIDAD: no duplicar un renglón que YA está en el despacho.
  //
  // El panel decide si un escaneo es "extra" o no, y ya hubo un bug ahí: cuando
  // el lector daba un EAN, el match fallaba, SIESA resolvía el código bueno y
  // nadie volvía a buscarlo — así el ítem se insertaba como sobrante aunque
  // estuviera en la lista. El renglón quedaba partido en dos: uno con su pedido
  // y otro con pedido 0 y una diferencia en rojo que no era real.
  //
  // Eso se corrigió en el panel, pero la guarda vive acá porque esta es la única
  // puerta por la que entra un renglón agregado: cualquier otro camino que caiga
  // en lo mismo queda cubierto sin depender de que el cliente venga bien.
  //
  // Se SUMA al renglón existente en vez de rechazar: la mercancía se contó de
  // verdad, y perder ese conteo sería peor que el duplicado que estamos evitando.
  // Se comparan NORMALIZADOS y no con un `.eq()`: SIESA muestra los códigos
  // rellenados con ceros a 7 dígitos ("0189202") y nosotros guardamos el número
  // pelado ("189202"). Con la igualdad exacta, un renglón que llegara con el
  // relleno esquivaba esta guarda y se duplicaba igual — que es justo lo que la
  // guarda existe para evitar.
  const sinCeros = (c) => {
    const t = String(c ?? "").trim();
    return t.replace(/^0+/, "") || t;
  };
  const { data: delDespacho } = await supabase
    .from(TABLE)
    .select("id, codigo_item, cantidad_auditor, cantidad_despachador, factor")
    .eq("despacho_id", despachoId);

  const existente = (delDespacho || []).find(
    (r) => sinCeros(r.codigo_item) === sinCeros(codigo),
  );

  if (existente) {
    const total = (Number(existente.cantidad_auditor) || 0) + cantidadAuditor;
    console.warn(
      `[auditoría] ${codigo} ya existe en el despacho ${despachoId}: se suma al renglón ` +
        `(${existente.cantidad_auditor ?? 0} + ${cantidadAuditor} = ${total}) en vez de duplicarlo.`,
    );
    return updateCantidadAuditor(existente.id, total);
  }

  // UM y factor coherentes (UND siempre factor 1). Sin UM se deja null, como antes.
  const umFactor = normalizarUmFactor(item.unidad_medida, item.factor, codigo);
  const { data, error } = await supabase
    .from(TABLE)
    .insert({
      despacho_id: despachoId,
      codigo_item: codigo,
      descripcion: item.descripcion || null,
      unidad_medida: item.unidad_medida ? umFactor.unidad_medida : null,
      factor: umFactor.factor,
      // Grupo y subgrupo del catálogo (los completa `completarFichaItem`). Sin
      // esto el ítem agregado cae al final de la lista, en la bolsa de "Sin
      // grupo", justo donde nadie lo busca: es mercancía que llegó de sorpresa y
      // lo que se quiere es verla junto a sus pares al recorrer el pasillo.
      grupo: item.grupo || null,
      categoria: item.categoria || null,
      cantidad_admin: 0,
      cantidad_despachador: 0,
      cantidad_auditor: cantidadAuditor,
      diferencia: cantidadAuditor,
      agregado_por_auditor: true,
    })
    .select()
    .single();

  if (error) throw new Error(`Error al insertar ítem del auditor: ${error.message}`);
  return data;
}

/**
 * Marcar un ítem como "No recibido" por el auditor (informativo, no toca SIESA).
 * Lee el ítem primero para calcular diferencia correcta, setea cantidad_auditor=0
 * y no_recibido=true. #5.
 */
export async function marcarNoRecibido(itemId, despachoId = null) {
  const item = await leerParaAuditoria(itemId, despachoId);

  // Contado 0 (no llegó) menos lo despachado, ambos en UND.
  const diferencia = 0 - despachadoEnUnd(item);

  let q = supabase
    .from(TABLE)
    .update({
      cantidad_auditor: 0,
      diferencia,
      no_recibido: true,
    })
    .eq("id", itemId);
  if (despachoId) q = q.eq("despacho_id", despachoId);
  const { data, error } = await q.select().single();

  if (error) throw new Error(`Error al marcar no recibido: ${error.message}`);
  return data;
}

/**
 * Lee lo que la auditoría necesita de un renglón para calcular la diferencia.
 * Con `despachoId` exige que el renglón sea de ese despacho: el conteo del auditor
 * de un traslado no puede terminar escrito en otro.
 */
async function leerParaAuditoria(itemId, despachoId) {
  let q = supabase.from(TABLE).select("cantidad_despachador, factor").eq("id", itemId);
  if (despachoId) q = q.eq("despacho_id", despachoId);
  const { data: item, error } = await q.maybeSingle();
  if (error) throw new Error(`Error al leer el ítem: ${error.message}`);
  if (!item) {
    throw createError(
      422,
      despachoId
        ? "Un producto del conteo no pertenece a este traslado. Recargá la recepción."
        : "Item no encontrado",
    );
  }
  return item;
}

/**
 * Actualizar cantidad_auditor y diferencia de un item.
 * `cantidadAuditor` ya viene en UND (el auditor cuenta y envía en UND), así que lo
 * despachado se canonicaliza para comparar en la misma unidad.
 *
 * `no_recibido` se apaga a propósito: si hay un conteo, el producto llegó. Sin
 * esto, un renglón marcado "no recibido" en un intento anterior conservaba la
 * marca aunque el auditor después lo contara.
 */
export async function updateCantidadAuditor(itemId, cantidadAuditor, despachoId = null) {
  // Primero obtenemos el item para calcular diferencia (con factor: ver despachadoEnUnd)
  const item = await leerParaAuditoria(itemId, despachoId);

  const diferencia = (Number(cantidadAuditor) || 0) - despachadoEnUnd(item);

  let q = supabase
    .from(TABLE)
    .update({
      cantidad_auditor: cantidadAuditor,
      diferencia,
      no_recibido: false,
    })
    .eq("id", itemId);
  if (despachoId) q = q.eq("despacho_id", despachoId);
  const { data, error } = await q.select().single();

  if (error) throw new Error(`Error al actualizar cantidad auditor: ${error.message}`);
  return data;
}

/**
 * Actualizar estado aceptado/rechazado de un item.
 */
export async function updateAceptado(itemId, aceptado) {
  const { data, error } = await supabase
    .from(TABLE)
    .update({ aceptado })
    .eq("id", itemId)
    .select()
    .single();

  if (error) throw new Error(`Error al actualizar aceptado: ${error.message}`);
  return data;
}
