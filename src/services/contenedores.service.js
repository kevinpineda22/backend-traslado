import { supabase } from "../config/supabase.js";
import * as DespachoModel from "../models/Despacho.model.js";
import * as ContenedorModel from "../models/Contenedor.model.js";
import { createError } from "../middleware/errorHandler.js";
import * as Priorizacion from "./priorizacion.service.js";
import { escritorPuedeEscribir } from "../models/Item.model.js";
import { estaCerradoSinRecolectar } from "../config/motivos.js";

/* =============================================
   CONTENEDORES — el despachador agrupa lo que despacha (migración 037)

   Opcionales: un despacho sin contenedores funciona igual que siempre. Cualquier
   despachador del traslado puede crear, llenar, cerrar o reabrir cualquier
   contenedor mientras se recolecta — la recolección es compartida (023) y una
   canastilla no es de nadie: es de quien la tenga en la mano.

   El total por producto lo mantiene `ContenedorModel.recalcularTotal`; acá viven
   las reglas de cuándo se puede tocar qué.
   ============================================= */

const LARGO_MAX_NUMERO = 20;

/** Motivos que afirman que no se recogió nada (espejo de `motivoImplicaCero` del panel). */
const MOTIVOS_DE_CERO = ["sin_stock", "inventario_inflado"];

/** Error con código de negocio, para que el panel distinga el caso. */
function error(status, mensaje, codigo, extra = {}) {
  const e = createError(status, mensaje);
  e.codigo = codigo;
  Object.assign(e, extra);
  return e;
}

/** Lo que hace falta de un renglón para validar y cuadrar una asignación. */
const COLUMNAS_RENGLON =
  "id, despacho_id, unidad_medida, factor, cantidad_admin, cantidad_suelta, cantidad_despachador, descripcion, motivo";

const esUnd = (um) => String(um || "UND").trim().toUpperCase() === "UND";

async function leerRenglon(despachoId, itemId) {
  const { data, error: err } = await supabase
    .from("traslados_items")
    .select(COLUMNAS_RENGLON)
    .eq("id", itemId)
    .eq("despacho_id", despachoId)
    .maybeSingle();
  if (err) throw new Error(`Error al leer el producto: ${err.message}`);
  return data || null;
}

/**
 * Pone la cantidad de una asignación en la unidad ACTUAL del renglón (044).
 *
 * El panel nuevo manda con cada fila la unidad en la que está expresada
 * (`unidad_medida`, `factor`). Sin ella (panel viejo) se asume la del renglón,
 * que es como funcionaba antes. Tres casos:
 *
 *   · Misma unidad → tal cual.
 *   · La fila viene en UND y el renglón está en un empaque (P25) → se pidió contar
 *     una paca incompleta: el renglón pasa a UND con todo lo que ya tenía
 *     (`traslados_renglon_a_und`, una sola transacción) y la fila entra tal cual.
 *   · El renglón ya está en UND y la fila viene en el empaque → es una fila vieja
 *     de la cola de algún celular, contada antes de la conversión: se multiplica
 *     por su factor. Escribirla tal cual guardaría "1" donde había 25.
 *
 * Cualquier otra combinación (P15 contra P30) se rechaza: el panel no la ofrece
 * y adivinar la conversión entre dos empaques es como se inflaron totales antes.
 *
 * @returns {Promise<{cantidad:number, renglon:object, rechazo?:{codigo:string, error:string}}>}
 */
async function cuadrarUnidad(despachoId, renglon, fila) {
  const cantidad = Math.max(0, Number(fila.cantidad) || 0);
  if (!fila.unidad_medida) return { cantidad, renglon };

  const umFila = String(fila.unidad_medida).trim().toUpperCase();
  const umRenglon = String(renglon.unidad_medida || "UND").trim().toUpperCase();
  if (umFila === umRenglon) return { cantidad, renglon };

  if (esUnd(umFila) && (Number(renglon.factor) || 1) > 1) {
    const res = await ContenedorModel.pasarRenglonAUnd(renglon.id, despachoId);
    if (!res?.ok) {
      return {
        cantidad,
        renglon,
        rechazo: {
          codigo: "RENGLON_FUERA_DEL_DESPACHO",
          error: "Este producto ya no es parte de este traslado (se movió a otra parte o se quitó).",
        },
      };
    }
    return { cantidad, renglon: (await leerRenglon(despachoId, renglon.id)) || renglon };
  }

  if (esUnd(umRenglon)) {
    return { cantidad: cantidad * (Number(fila.factor) || 1), renglon };
  }

  return {
    cantidad,
    renglon,
    rechazo: {
      codigo: "UNIDAD_DISTINTA",
      error: `"${renglon.descripcion || "Este producto"}" está en ${umRenglon} y se intentó guardar en ${umFila}. Vuelva a escanearlo.`,
    },
  };
}

/**
 * Pasa un renglón a UND (044): la paca incompleta. Lo pedido, lo suelto, el total
 * y lo de cada canastilla se multiplican por el factor en una sola transacción.
 *
 * Lo pide el panel ANTES de meter las unidades en la canastilla, con señal, para
 * que el celular relea el renglón y las canastillas ya convertidos. Si lo hiciera
 * solo la cola de `asignar`, la pantalla mezclaría unidades hasta la próxima
 * relectura — y sin señal, por mucho rato.
 *
 * @returns {Promise<{convertido:boolean, factor:number, unidad_anterior?:string, item:object|null}>}
 */
export async function pasarRenglonAUnd(despachoId, itemId, despachadorId) {
  const despacho = await DespachoModel.assertPuedeRecolectar(despachoId, despachadorId);

  // Cola por usuario (047): convertir el renglón reescribe lo pedido, lo suelto y el total, así que
  // es OTRA puerta de escritura y exige la misma propiedad que `/recolectar` y `asignar`. Sin
  // bandera / Machado / despacho suelto no hay lectura extra: el flujo es el de siempre.
  const exigirAsignacion = await Priorizacion.exigeAsignacion({
    id: despachoId,
    destino: despacho?.destino,
    grupo_id: despacho?.grupo_id ?? null,
  });
  if (exigirAsignacion) {
    const { data: r, error: errLeer } = await supabase
      .from("traslados_items")
      .select("id, descripcion, asignado_a, recolectado_por, agotado, motivo, cantidad_despachador")
      .eq("id", itemId)
      .eq("despacho_id", despachoId)
      .maybeSingle();
    if (errLeer) throw new Error(`Error al leer el producto: ${errLeer.message}`);
    // Un renglón que ya no está en el despacho cae en RENGLON_FUERA_DEL_DESPACHO más abajo.
    if (r && !escritorPuedeEscribir(r, despachadorId)) {
      throw error(
        409,
        r.asignado_a
          ? `"${r.descripcion || "Este producto"}" está asignado a ${r.asignado_a}.`
          : `"${r.descripcion || "Este producto"}" no está asignado a vos: pedilo desde tu lista.`,
        "ASIGNADO_A_OTRO",
        { item_id: itemId, dueno: r.asignado_a ?? null },
      );
    }
  }

  const res = await ContenedorModel.pasarRenglonAUnd(itemId, despachoId);
  if (!res?.ok) {
    throw error(
      409,
      "Este producto ya no es parte de este traslado (se movió a otra parte o se quitó).",
      res?.codigo || "RENGLON_FUERA_DEL_DESPACHO",
    );
  }
  return {
    convertido: Boolean(res.convertido),
    factor: Number(res.factor) || 1,
    unidad_anterior: res.unidad_anterior || null,
    item: await leerRenglon(despachoId, itemId),
  };
}

/** El contenedor del despacho o 404. */
async function contenedorDe(despachoId, contenedorId) {
  const c = await ContenedorModel.buscar(despachoId, contenedorId);
  if (!c) throw error(404, "Ese contenedor no es de este traslado (o se borró).", "CONTENEDOR_NO_EXISTE");
  return c;
}

export async function listar(despachoId) {
  return ContenedorModel.listarPorDespacho(despachoId);
}

/**
 * Crea un contenedor abierto. El número es el de la canastilla física.
 * @returns {Promise<{contenedor:object, aviso:string|null}>}
 */
/** Normaliza y valida el número digitado; lanza 400 si está vacío o es largo. */
function numeroValido(numero) {
  const n = ContenedorModel.normalizarNumero(numero);
  if (!n) throw error(400, "Escribí el número de la canastilla.", "NUMERO_VACIO");
  if (n.length > LARGO_MAX_NUMERO) {
    throw error(400, `El número no puede tener más de ${LARGO_MAX_NUMERO} caracteres.`, "NUMERO_LARGO");
  }
  return n;
}

// Aviso, no bloqueo: puede ser una canastilla que volvió y se reusa.
async function avisoOtrosDespachos(n, despachoId) {
  const otros = await ContenedorModel.usosEnOtrosDespachos(n, despachoId);
  return otros.length
    ? `Ojo: la canastilla ${n} también figura en otro traslado activo (${otros
        .map((id) => String(id).slice(0, 8))
        .join(", ")}). Verificá que el número esté bien.`
    : null;
}

export async function crear(despachoId, numero, despachadorId) {
  await DespachoModel.assertPuedeRecolectar(despachoId, despachadorId);

  const n = numeroValido(numero);
  const existente = await ContenedorModel.buscarPorNumero(despachoId, n);
  const duplicado = () =>
    error(
      409,
      `La canastilla ${n} ya está en este traslado${existente?.creado_por ? ` (la abrió ${existente.creado_por})` : ""}. Entrá a esa en vez de crear otra.`,
      "NUMERO_DUPLICADO",
      { contenedor_id: existente?.id || null },
    );
  if (existente) throw duplicado();

  const contenedor = await ContenedorModel.crear(despachoId, n, despachadorId);
  if (!contenedor) throw duplicado();

  return { contenedor: { ...contenedor, items: [] }, aviso: await avisoOtrosDespachos(n, despachoId) };
}

/**
 * Cambia el número de una canastilla (se digitó mal). Con o sin productos,
 * abierta o cerrada: es solo la etiqueta, lo que tiene adentro no cambia. Solo
 * en recolección: después, el número es lo que el recibidor busca y lo que
 * salió impreso en el manifiesto.
 * @returns {Promise<{contenedor:object, aviso:string|null}>}
 */
export async function renombrar(despachoId, contenedorId, numero, despachadorId) {
  await DespachoModel.assertPuedeRecolectar(despachoId, despachadorId);
  const c = await contenedorDe(despachoId, contenedorId);
  const n = numeroValido(numero);
  if (n === c.numero) return { contenedor: c, aviso: null };

  const existente = await ContenedorModel.buscarPorNumero(despachoId, n);
  const duplicado = () =>
    error(409, `Ya hay una canastilla ${n} en este traslado. Use otro número.`, "NUMERO_DUPLICADO", {
      contenedor_id: existente?.id || null,
    });
  if (existente) throw duplicado();

  const contenedor = await ContenedorModel.renombrar(c.id, n);
  if (!contenedor) throw duplicado();
  return { contenedor, aviso: await avisoOtrosDespachos(n, despachoId) };
}

/**
 * Llena (o corrige) lo que hay de varios productos en varios contenedores.
 * Cada fila es el TOTAL de ese producto en ese contenedor, no un incremento: la
 * cola del celular puede reenviar el mismo lote sin duplicar nada.
 *
 * Igual que `/recolectar`, un renglón rechazado no tumba el lote: vuelve en
 * `rechazados` con su código y el resto se escribe. Si un contenedor que alguien
 * cerró trabara el POST entero, la cola quedaría atascada y nada se guardaría.
 *
 * @param {string} despachoId
 * @param {string} despachadorId
 * @param {Array<{contenedor_id:string, item_id:string, cantidad:number}>} asignaciones
 * @returns {Promise<{resultados:object[], rechazados:object[]}>}
 */
export async function asignar(despachoId, despachadorId, asignaciones = []) {
  const despacho = await DespachoModel.assertPuedeRecolectar(despachoId, despachadorId);

  // Cola por usuario (047): meter un producto en una canastilla reescribe su total y puede
  // limpiar su "agotado"/motivo, así que es OTRA puerta de escritura del renglón y exige la
  // misma propiedad que `/recolectar`. Sin bandera / Machado / despacho suelto: como siempre.
  const exigirAsignacion = await Priorizacion.exigeAsignacion({
    id: despachoId,
    destino: despacho?.destino,
    grupo_id: despacho?.grupo_id ?? null,
  });

  const contenedores = new Map(
    (await ContenedorModel.listarPorDespacho(despachoId)).map((c) => [c.id, c]),
  );

  // Gana la última aparición de cada (contenedor, producto).
  const unicas = [
    ...new Map(asignaciones.map((a) => [`${a.contenedor_id}|${a.item_id}`, a])).values(),
  ];

  const itemIds = [...new Set(unicas.map((a) => a.item_id))];
  const { data: renglones, error: errItems } = await supabase
    .from("traslados_items")
    .select(
      exigirAsignacion
        ? `${COLUMNAS_RENGLON}, agotado, recolectado_por, asignado_a`
        : COLUMNAS_RENGLON,
    )
    .in("id", itemIds.length ? itemIds : ["00000000-0000-0000-0000-000000000000"])
    .eq("despacho_id", despachoId);
  if (errItems) throw new Error(`Error al leer los productos: ${errItems.message}`);
  const renglonPorId = new Map((renglones || []).map((r) => [r.id, r]));

  const resultados = [];
  const rechazados = [];
  const rechazar = (a, codigo, mensaje) =>
    rechazados.push({ contenedor_id: a.contenedor_id, item_id: a.item_id, codigo, error: mensaje });

  for (const a of unicas) {
    const c = contenedores.get(a.contenedor_id);
    if (!c) {
      rechazar(a, "CONTENEDOR_NO_EXISTE", "Ese contenedor ya no existe en este traslado.");
      continue;
    }
    if (c.estado !== "abierto") {
      rechazar(
        a,
        "CONTENEDOR_CERRADO",
        `La canastilla ${c.numero} está cerrada${c.cerrado_por ? ` (la cerró ${c.cerrado_por})` : ""}. Reabrila para cambiar lo que tiene.`,
      );
      continue;
    }
    let r = renglonPorId.get(a.item_id);
    if (!r) {
      rechazar(
        a,
        "RENGLON_FUERA_DEL_DESPACHO",
        "Este producto ya no es parte de este traslado (se movió a otra parte o se quitó).",
      );
      continue;
    }

    // 056: un renglón cerrado sin recolectar es definitivo; una canastilla tardía no lo pisa.
    if (estaCerradoSinRecolectar(r)) {
      rechazar(a, "RENGLON_CERRADO", "Este producto quedó cerrado sin recolectar: el traslado ya se cerró.");
      continue;
    }

    if (exigirAsignacion && !escritorPuedeEscribir(r, despachadorId)) {
      rechazar(
        a,
        "ASIGNADO_A_OTRO",
        r.asignado_a
          ? `"${r.descripcion || "Este producto"}" está asignado a ${r.asignado_a}.`
          : `"${r.descripcion || "Este producto"}" no está asignado a vos: pedilo desde tu lista.`,
      );
      continue;
    }

    // ¿En qué unidad viene la cantidad? (044) Ver `cuadrarUnidad`.
    const cuadre = await cuadrarUnidad(despachoId, r, a);
    if (cuadre.rechazo) {
      rechazar(a, cuadre.rechazo.codigo, cuadre.rechazo.error);
      continue;
    }
    if (cuadre.renglon !== r) {
      // El renglón releído trae solo las columnas de siempre: se conservan `asignado_a` y demás
      // de la primera lectura, que son las que atan la escritura de más abajo (CAS).
      r = { ...r, ...cuadre.renglon };
      renglonPorId.set(r.id, r);
    }
    const cantidad = cuadre.cantidad;

    // Tope contra lo que hay AHORA en la base: lo suelto + los OTROS contenedores.
    const filas = await ContenedorModel.asignacionesDeItems([r.id]);
    const enOtros = filas
      .filter((f) => f.contenedor_id !== c.id)
      .reduce((s, f) => s + (Number(f.cantidad) || 0), 0);
    // Renglón contado ANTES de la 037 sin backfill: tiene total, no tiene suelto
    // y nunca pasó por una canastilla ⇒ todo lo contado iba suelto. Si ya tiene
    // canastillas, un suelto NULL es "nada suelto" (lo escribió esta misma ruta).
    const esPrevio = r.cantidad_suelta == null && r.cantidad_despachador != null && filas.length === 0;
    const suelta = esPrevio ? Number(r.cantidad_despachador) || 0 : Number(r.cantidad_suelta) || 0;
    const pedido = Number(r.cantidad_admin) || 0;
    if (suelta + enOtros + cantidad > pedido + 1e-9) {
      const disponible = Math.max(0, pedido - suelta - enOtros);
      rechazar(
        a,
        "TOPE",
        `"${r.descripcion || "Este producto"}": se pidieron ${pedido} y ya hay ${suelta + enOtros} entre suelto y otros contenedores. En la canastilla ${c.numero} caben como máximo ${disponible}.`,
      );
      continue;
    }

    // Se fija lo suelto si todavía no estaba (renglón contado antes de la 037):
    // sin esto el recálculo lo tomaría como 0 y el total perdería esas unidades.
    const patch = {};
    if (esPrevio) patch.cantidad_suelta = suelta;
    // Encontrar el producto y meterlo en una canastilla desmiente "agotado" y los
    // motivos que dicen "no había nada" (Agotado, Inventario Fantasma). Los demás
    // (surtido parcial, corta fecha) explican un faltante que puede seguir siendo
    // cierto con unidades en la canastilla: se conservan. El panel aplica la
    // misma regla al mostrar (utils/contenedoresRecoleccion), así pantalla y base
    // dicen lo mismo sin releer.
    if (cantidad > 0) {
      patch.agotado = false;
      if (MOTIVOS_DE_CERO.includes(r.motivo)) patch.motivo = null;
    }
    // Con la cola activa se escribe SIEMPRE (aunque no haya nada que cambiar): un parche vacío
    // se convierte en un UPDATE inocuo cuyo único fin es re-verificar la propiedad ya mismo.
    if (exigirAsignacion && Object.keys(patch).length === 0) patch.despacho_id = despachoId;
    if (Object.keys(patch).length) {
      let upd = supabase
        .from("traslados_items")
        .update(patch)
        .eq("id", r.id)
        .eq("despacho_id", despachoId);
      // Atado a la asignación leída: un swap entre el chequeo y esta escritura no la deja pasar.
      // (`recalcularTotal` solo deriva el total del desglose: no necesita este candado.)
      if (exigirAsignacion) {
        upd = r.asignado_a == null ? upd.is("asignado_a", null) : upd.eq("asignado_a", r.asignado_a);
      }
      const { data: escrito, error: errPatch } = await upd.select("id");
      if (errPatch) throw new Error(`Error al preparar el producto: ${errPatch.message}`);
      if (exigirAsignacion && !escrito?.length) {
        rechazar(a, "ASIGNADO_A_OTRO", "Este producto cambió de dueño mientras se guardaba: recargá tu lista.");
        continue;
      }
    }

    await ContenedorModel.escribirAsignacion(c.id, r.id, cantidad, despachadorId);
    const total = await ContenedorModel.recalcularTotal(r.id);
    resultados.push({ contenedor_id: c.id, item_id: r.id, cantidad, total });
  }

  return { resultados, rechazados };
}

/** Cerrar: la canastilla está llena y se sube al camión. */
export async function cerrar(despachoId, contenedorId, despachadorId) {
  await DespachoModel.assertPuedeRecolectar(despachoId, despachadorId);
  const c = await contenedorDe(despachoId, contenedorId);
  if (c.estado === "cerrado") return c; // idempotente: un doble toque no es un error
  if ((await ContenedorModel.contarContenido(c.id)) === 0) {
    throw error(
      409,
      `La canastilla ${c.numero} está vacía. Metele algo antes de cerrarla, o borrala.`,
      "CONTENEDOR_VACIO",
    );
  }
  return ContenedorModel.actualizarEstado(c.id, "cerrado", despachadorId);
}

/**
 * Reabrir para corregir. Solo mientras se recolecta: una vez cargado el camión,
 * lo declarado es lo que viajó. (Desde "Pendiente de carga" se puede volver a
 * recolección y ahí sí reabrir — el camión todavía no salió.)
 */
export async function reabrir(despachoId, contenedorId, despachadorId) {
  await DespachoModel.assertPuedeRecolectar(despachoId, despachadorId);
  const c = await contenedorDe(despachoId, contenedorId);
  if (c.estado === "abierto") return c;
  return ContenedorModel.actualizarEstado(c.id, "abierto", despachadorId);
}

/**
 * Borrar. Solo VACÍO: borrar uno con producto adentro bajaría el total de esos
 * productos sin que nadie los haya sacado de verdad de la canastilla.
 */
export async function borrar(despachoId, contenedorId, despachadorId) {
  await DespachoModel.assertPuedeRecolectar(despachoId, despachadorId);
  const c = await contenedorDe(despachoId, contenedorId);
  if ((await ContenedorModel.contarContenido(c.id)) > 0) {
    throw error(
      409,
      `La canastilla ${c.numero} tiene productos. Sacalos primero (escaneándolos con la canastilla abierta) o dejala.`,
      "CONTENEDOR_CON_CONTENIDO",
    );
  }
  await ContenedorModel.borrar(c.id);
  return { borrado: c.id };
}

/**
 * Portón de FINALIZAR la recolección. Corre antes de pasar a Pendiente_carga.
 *
 *   1. Ningún contenedor abierto: una canastilla abierta es una que alguien
 *      todavía está llenando. Cerrar el conteo con ella abierta es firmar algo
 *      que puede cambiar.
 *   2. Ningún contenedor vacío (cerrar exige contenido, pero reabrir y vaciar no).
 *   3. Se RECALCULA el total de cada producto que está en contenedores, con la
 *      lista ya quieta, y se verifica el tope. Es la red de las carreras de
 *      milisegundos de `recalcularTotal`: lo que llega a SIESA sale de acá.
 */
export async function validarParaFinalizar(despachoId) {
  const contenedores = await ContenedorModel.listarPorDespacho(despachoId);
  if (!contenedores.length) return;

  const abiertos = contenedores.filter((c) => c.estado !== "cerrado");
  if (abiertos.length) {
    throw error(
      409,
      `Cerrá ${abiertos.length === 1 ? "la canastilla" : "las canastillas"} ${abiertos
        .map((c) => c.numero)
        .join(", ")} antes de finalizar.`,
      "CONTENEDORES_ABIERTOS",
    );
  }
  const vacios = contenedores.filter((c) => !c.items.length);
  if (vacios.length) {
    throw error(
      409,
      `${vacios.length === 1 ? "La canastilla" : "Las canastillas"} ${vacios
        .map((c) => c.numero)
        .join(", ")} ${vacios.length === 1 ? "está vacía" : "están vacías"}. Borralas antes de finalizar.`,
      "CONTENEDORES_VACIOS",
    );
  }

  const itemIds = [...new Set(contenedores.flatMap((c) => c.items.map((i) => i.item_id)))];
  for (const id of itemIds) await ContenedorModel.recalcularTotal(id);

  const { data: renglones, error: errItems } = await supabase
    .from("traslados_items")
    .select("id, descripcion, cantidad_admin, cantidad_despachador")
    .in("id", itemIds);
  if (errItems) throw new Error(`Error al verificar los productos: ${errItems.message}`);
  const pasados = (renglones || []).filter(
    (r) => Number(r.cantidad_despachador) > (Number(r.cantidad_admin) || 0) + 1e-9,
  );
  if (pasados.length) {
    throw error(
      409,
      `Entre canastillas y suelto se pasaron de lo pedido en: ${pasados
        .map((r) => `${r.descripcion} (${r.cantidad_despachador} de ${r.cantidad_admin})`)
        .join("; ")}. Corregí antes de finalizar.`,
      "TOPE_EXCEDIDO",
    );
  }
}

/** Abandonar la recolección: los contenedores se van con el conteo. */
export async function borrarTodos(despachoId) {
  return ContenedorModel.borrarDeDespacho(despachoId);
}

/**
 * Resumen para el MANIFIESTO: qué canastillas van en el camión, cuántos productos
 * y unidades lleva cada una y cuánto pesa. `null` si el despacho no usó
 * contenedores (el manifiesto sale como siempre, con una línea por peso).
 *
 * Unidades y peso en UNIDAD BASE (ARQUITECTURA §6.5): `cantidad × factor`. El
 * peso es null en la canastilla que tenga algún producto sin peso en SIESA — un
 * total parcial con cara de completo declara menos de lo que lleva el camión.
 */
export function resumenParaManifiesto(items = [], contenedores = []) {
  if (!contenedores.length) return null;
  const porId = new Map(items.map((it) => [it.id, it]));

  const acumular = (acc, it, cantidad) => {
    const factor = Number(it.factor) || 1;
    const base = cantidad * factor;
    acc.productos += 1;
    acc.unidades += base;
    const p = Number(it.peso_unitario);
    if (it.peso_unitario == null || !Number.isFinite(p) || p <= 0) acc.sinPeso += 1;
    else acc.gramos += p * base;
  };
  const cerrar = (acc) => ({
    productos: acc.productos,
    unidades: Math.round(acc.unidades * 1000) / 1000,
    peso_kg: acc.sinPeso ? null : Math.round((acc.gramos / 1000) * 100) / 100,
  });

  const enContenedores = new Map();
  const salida = contenedores.map((c) => {
    const acc = { productos: 0, unidades: 0, gramos: 0, sinPeso: 0 };
    for (const f of c.items) {
      const it = porId.get(f.item_id);
      if (!it) continue;
      acumular(acc, it, Number(f.cantidad) || 0);
      enContenedores.set(f.item_id, (enContenedores.get(f.item_id) || 0) + (Number(f.cantidad) || 0));
    }
    return { numero: c.numero, ...cerrar(acc) };
  });

  const suelto = { productos: 0, unidades: 0, gramos: 0, sinPeso: 0 };
  for (const it of items) {
    const resto = (Number(it.cantidad_despachador) || 0) - (enContenedores.get(it.id) || 0);
    if (resto > 0) acumular(suelto, it, resto);
  }

  return { contenedores: salida, suelto: cerrar(suelto) };
}
