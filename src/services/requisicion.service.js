import { supabase } from "../config/supabase.js";
import * as DespachoModel from "../models/Despacho.model.js";
import { extrasSinOrigen } from "../models/PortafolioExtra.model.js";
import { FLUJOS, centroOperacionDeSede } from "../config/flujos.js";
import { tomarLock, liberarLock } from "./lock.service.js";
import {
  importarSalida,
  importarEntrada,
  ConfigSiesaError,
  configFaltante,
} from "./siesaRequisicion.service.js";
import {
  importarAjuste,
  detectarFaltantes,
  ajusteAutoHabilitado,
} from "./siesaAjuste.service.js";
import {
  detectarItemsRechazados,
  evaluarOmision,
  MAX_RONDAS_OMISION,
} from "./siesaItemRechazo.service.js";
import { unidadSiesa } from "./siesaUnidad.js";
import {
  buscarSalida,
  buscarEntrada,
  existeSalida,
  consultaConfigurada,
} from "./siesaTransito.consulta.js";
import { enviarInciertoSiesa } from "./notificacionesTraslado.service.js";
import {
  lockEnvioTtlS,
  AJUSTE_COSTO_MS,
  timeoutConectorMs,
  presupuestoEnvioMs,
  cronInicioMaxMs,
} from "../config/siesaTiempos.js";

/* =============================================
   Orquestación del envío de requisiciones a SIESA

   El único trabajo de este módulo es que una requisición se envíe UNA VEZ.
   Dos envíos = dos requisiciones = movimientos de inventario que nunca pasaron,
   y eso no lo arregla nadie desde la app: hay que ir a pedirle a SIESA que los
   borre. Por eso todo acá está construido alrededor de no duplicar.

   Tres defensas, porque una sola no alcanza:
     1. `siesa_estado = 'enviado'` es terminal. Jamás se reenvía.
     2. Un lock por despacho (tabla compartida) impide que el cron de reintentos
        y el cierre del despachador manden a la vez desde instancias distintas.
     3. La transición a 'enviando' es condicional (`.neq("siesa_estado","enviado")`):
        si otro ya lo marcó, la carrera se pierde en la BD, no en memoria.

   El TOPE de intentos existe por la misma razón: si SIESA acepta pero se corta
   la respuesta, reintentar duplicaría. Preferimos parar y avisar antes que
   insistir a ciegas.
   ============================================= */

const TABLE = "traslados_despachos";
const MAX_INTENTOS = Number(process.env.SIESA_REQUISICION_MAX_INTENTOS) || 5;
// El TTL del lock (lockEnvioTtlS(), mín. 600 s) se DERIVA del presupuesto de envío: el
// lock NO se renueva y tiene que durar más que el peor envío posible. Un proceso caído
// bloquea el despacho a lo sumo ese tiempo (el cron corre cada 10 min). Ver
// config/siesaTiempos.js.
// Tope del historial de intentos que se guarda por despacho. No crece sin límite.
const MAX_LOG_INTENTOS = 50;

const lockDe = (despachoId) => `siesa:requisicion:${despachoId}`;

/**
 * ¿El envío se quedó SIN RESPUESTA? Entonces no sabemos si llegó.
 *
 * Esta es la distinción que faltaba. Un rechazo de SIESA es un fallo: sabemos
 * que NO se procesó y reintentar es seguro. Un timeout no es un fallo, es una
 * INCÓGNITA: SIESA pudo haber procesado la salida y haberse cortado solo la
 * respuesta de vuelta. Reintentar ahí duplica el movimiento en el ERP.
 *
 * Ya pasó: un traslado quedó dos veces en SIESA porque el intento 1 dio timeout
 * a los 60 s, quedó como "pendiente" y el cron lo reintentó.
 *
 * Se es DELIBERADAMENTE conservador: cualquier error sin respuesta cuenta como
 * incierto, aunque algunos (un DNS que no resuelve) nunca hayan llegado a mandar
 * nada. No se pueden distinguir desde acá, y equivocarse hacia "no sé" cuesta que
 * alguien destrabe un traslado; equivocarse hacia "falló" cuesta ir a pedirle a
 * SIESA que borre un movimiento.
 */
function sinRespuesta(err) {
  if (err instanceof ConfigSiesaError) return false; // nunca se mandó nada
  // Ajuste de la ENTRADA cuyo resultado se desconoce: puede haber creado inventario.
  if (err?.ajusteIncierto === true) return true;
  // Con status HTTP hubo respuesta: SIESA contestó, aunque sea un rechazo.
  if (err?.httpStatus != null) return false;
  const codigo = String(err?.code || "").toUpperCase();
  if (["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "EPIPE"].includes(codigo)) return true;
  return /timeout|timed out|socket hang up|network error|aborted/i.test(
    String(err?.message || ""),
  );
}

/**
 * Modo SOLO SALIDA. Mientras SIESA devuelve los consecutivos de la salida de forma
 * inestable, la ENTRADA (que los necesita) se PAUSA: se manda solo la salida y el
 * par se cierra a mano cuando haya consecutivos.
 *
 * Con el modo prendido, una salida aceptada es TERMINAL — el despacho pasa a
 * 'enviado' apenas SIESA acepta la salida, sin intentar la entrada. Al ser terminal
 * (defensa 1), NO se reintenta: es lo que garantiza una única subida a SIESA.
 */
function soloSalida() {
  return ["1", "true", "on", "si", "sí"].includes(
    String(process.env.SIESA_SOLO_SALIDA || "").trim().toLowerCase(),
  );
}

/**
 * ¿Hay que preguntarle a SIESA si la entrada ya existe, antes de crearla?
 *
 * Prendido por default, y se apaga a propósito solo cuando ya no queda nadie
 * creando entradas a mano. Ver `verificarEntradaPrevia` para qué protege.
 */
/**
 * Cuánto se espera, desde que SIESA acepta la SALIDA, antes de mandarle la
 * ENTRADA. La entrada consume el tránsito de la salida, y la salida no queda
 * lista para eso en el mismo instante en que el conector la acepta.
 *
 * En 0 se manda de corrido (es lo que hacía hasta el 09/09/2026, y lo que usan
 * los tests que miran otra cosa).
 */
const esperaEntradaMs = () => {
  const v = Number(process.env.SIESA_ENTRADA_ESPERA_MS);
  return Number.isFinite(v) && v >= 0 ? v : 5 * 60_000;
};

function verificarEntrada() {
  const v = String(process.env.SIESA_ENTRADA_VERIFICAR ?? "1").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(v);
}

/**
 * Consigue el consecutivo de la salida cuando la respuesta del conector no lo
 * trajo. NO manda nada al ERP: lee.
 *
 * Este es el agujero que dejó el par abierto durante dos semanas. SIESA aceptaba
 * la salida pero `doctoDe()` devolvía "", y sin consecutivo la entrada no se
 * puede armar. El número siempre estuvo en SIESA — nos faltaba ir a buscarlo.
 *
 * @returns {Promise<string|null>} el consecutivo, o null si no se pudo resolver
 */
async function resolverConsecutivoSalida(despacho) {
  if (!consultaConfigurada()) return null;
  try {
    // `refrescar` porque la salida se acaba de importar: un cache de hace unos
    // segundos es anterior al documento que estamos buscando.
    const doc = await buscarSalida(despacho.id, { refrescar: true });
    if (!doc) return null;
    console.log(
      `[requisicion] 🔎 despacho ${despacho.id}: consecutivo de salida recuperado de SIESA (${doc.nro}).`,
    );
    return doc.nro;
  } catch (e) {
    console.warn(
      `[requisicion] no se pudo consultar el consecutivo de salida de ${despacho.id}: ${e.message}`,
    );
    return null;
  }
}

/**
 * ¿Ya existe la entrada de este despacho en SIESA?
 *
 * POR QUÉ ESTO EXISTE: hasta 2026-09-03 las entradas las creaba una persona a
 * mano en el ERP (35 de 35 despachos, mismo día, apareo 1:1 verificado). Si el
 * sistema empieza a crearlas sin mirar, durante la transición el destino recibe
 * la mercancía DOS VECES — el espejo exacto del incidente de la salida
 * duplicada del 19/08, del otro lado del tránsito.
 *
 * Si no se puede consultar, se FRENA en vez de mandar a ciegas: es la política
 * que este módulo ya declara arriba. Un traslado trabado se destraba en un
 * minuto; una entrada duplicada hay que ir a que SIESA la borre.
 *
 * @returns {Promise<{ existe: boolean, doc?: object }>}
 * @throws {Error} si hay que verificar y no se pudo — el envío no debe seguir
 */
async function verificarEntradaPrevia(despacho) {
  if (!verificarEntrada()) return { existe: false };

  if (!consultaConfigurada()) {
    const err = new Error(
      "No se puede verificar si la entrada ya existe en SIESA: falta SIESA_CONSULTA_TRANSITO. " +
        "Se frena para no duplicar la entrada. Configurá la consulta o apagá " +
        "SIESA_ENTRADA_VERIFICAR solo si ya nadie las crea a mano.",
    );
    err.fase = "verificacion";
    throw err;
  }

  let doc;
  try {
    doc = await buscarEntrada(despacho.id);
  } catch (e) {
    const err = new Error(`No se pudo verificar la entrada previa en SIESA: ${e.message}`);
    err.fase = "verificacion";
    throw err;
  }

  return doc ? { existe: true, doc } : { existe: false };
}

/**
 * ¿Está en SIESA el documento que CIERRA este despacho?
 *
 * Se le pregunta al ERP, no a nuestra base. Sirve para contrastar lo que una
 * persona declara desde el panel contra lo que realmente hay (ver
 * `resolverIncierto`).
 *
 * QUÉ DOCUMENTO CIERRA depende del modo: en el flujo completo es la ENTRADA (la
 * salida sola deja la mercancía en tránsito, fuera de las dos bodegas); con
 * `SIESA_SOLO_SALIDA` la entrada se hace a mano a propósito, así que lo que se
 * puede exigir es la salida.
 *
 * OJO CON `existe` VS `doc`. No son lo mismo y la diferencia importa:
 * `buscarSalida` devuelve null cuando hay VARIAS salidas del despacho — se niega
 * a elegir una, y con razón. Pero "hay tres" no es "no hay ninguna": tomar ese
 * null por ausencia haría que el panel le dijera a una persona que el documento
 * no está, justo en los despachos más rotos. Por eso la existencia se pregunta
 * aparte, y `doc` queda en null cuando no se puede señalar UNO solo.
 *
 * @returns {Promise<{cara:"entrada"|"salida", existe:boolean, doc:object|null}>}
 * @throws {Error} si no se pudo preguntar — "no sé" NO es "no está"
 */
async function buscarCierreEnSiesa(despachoId, { refrescar = false } = {}) {
  const cara = soloSalida() ? "salida" : "entrada";

  if (!consultaConfigurada()) {
    const err = new Error("No se puede verificar en SIESA: falta SIESA_CONSULTA_TRANSITO.");
    err.noSePudoVerificar = true;
    throw err;
  }

  try {
    if (cara === "salida") {
      const existe = await existeSalida(despachoId, { refrescar });
      const doc = existe ? await buscarSalida(despachoId) : null;
      return { cara, existe, doc };
    }

    const doc = await buscarEntrada(despachoId, { refrescar });
    return { cara, existe: Boolean(doc), doc };
  } catch (e) {
    const err = new Error(`No se pudo consultar SIESA: ${e.message}`);
    err.noSePudoVerificar = true;
    throw err;
  }
}

/**
 * Lo que hay en SIESA, releyendo SOLO si hace falta.
 *
 * Esto cuelga de un click, y Connekta tiene rate limit (~10 llamadas por
 * ventana). Releer siempre costaba una llamada por cada botón apretado: medido en
 * vivo, la primera resolución tardó más de 60 segundos con el rate limit activo y
 * la siguiente 1. Dos personas destrabando despachos a la vez y el botón se
 * cuelga un minuto — y un botón que parece colgado se aprieta otra vez.
 *
 * La relectura solo aporta cuando el cache CONTRADICE lo declarado: ahí sí puede
 * ser que el documento se haya creado hace segundos y el cache (TTL 30s) todavía
 * no lo vea, y bloquear con datos viejos sería un falso freno. Cuando el cache ya
 * coincide con lo que la persona dice haber visto, releer no cambia la decisión:
 * es una llamada regalada.
 *
 * @returns {Promise<{cara:string, existe:boolean, doc:object|null}>}
 */
async function estadoEnSiesaPara(despachoId, resultado) {
  const esperaExista = resultado === "enviado";

  const cacheado = await buscarCierreEnSiesa(despachoId);
  if (cacheado.existe === esperaExista) return cacheado;

  return buscarCierreEnSiesa(despachoId, { refrescar: true });
}

/** Marca el estado del envío en la cabecera del despacho. */
async function marcar(despachoId, patch) {
  const { error } = await supabase.from(TABLE).update(patch).eq("id", despachoId);
  if (error) console.error(`[requisicion] no se pudo marcar ${despachoId}:`, error.message);
}

/**
 * Como `marcar`, pero LANZA si la BD no confirma la escritura. Para los pasos donde
 * seguir sin haber persistido (ej. la marca previa a un POST que crea inventario)
 * es peor que abortar.
 */
async function marcarVerificado(despachoId, patch) {
  const { error } = await supabase.from(TABLE).update(patch).eq("id", despachoId);
  if (error) throw new Error(`no se pudo marcar ${despachoId}: ${error.message}`);
}

/**
 * Historial de intentos, APPEND-ONLY. Antes `siesa_error` guardaba solo el último
 * intento y el anterior se perdía. Para certificar que a SIESA se sube UNA sola vez
 * hay que poder ver CADA intento, no el último: qué pasó, cuándo, en qué fase, si
 * hubo ajuste. Cada entrada es una foto del intento. Se topea a los últimos N.
 *
 * @param {object} despacho - el despacho recién leído (trae `siesa_intentos_log`)
 * @param {object} entrada  - la entrada del intento actual
 * @returns {object[]} el log con la entrada nueva anexada
 */
function anexarIntento(despacho, entrada) {
  const prev = Array.isArray(despacho.siesa_intentos_log) ? despacho.siesa_intentos_log : [];
  return [...prev, entrada].slice(-MAX_LOG_INTENTOS);
}

/** ¿Se hizo un ajuste de inventario para este despacho? (para el log del intento) */
const ajusteDelIntento = (despacho) =>
  despacho.siesa_ajuste_estado === "hecho" ? "hecho" : null;

/** Estado del ajuste de la ENTRADA para el log del intento ({} si nunca hizo falta). */
const ajusteEntradaLog = (despacho) =>
  despacho.siesa_entrada_ajuste_estado
    ? {
        ajuste_entrada: {
          estado: despacho.siesa_entrada_ajuste_estado,
          docto: despacho.siesa_entrada_ajuste_docto ?? null,
        },
      }
    : {};

/**
 * Ítems que el sistema excluyó SOLO de SIESA durante el intento en curso, por
 * despacho. Vive en memoria (WeakMap): alimenta el log del intento y permite
 * REVERTIR las marcas si el intento termina mal; lo que persiste es la marca en
 * `traslados_items`.
 *   lista:     [{codigo_item, descripcion, motivo}] para el log
 *   ids:       ids de las filas que ESTE intento marcó (y solo esas)
 *   revertido: true si ya se deshicieron
 */
const omitidosDelIntento = new WeakMap();

/** Campo del log del intento ({} si no hubo, para no ensuciar el historial). */
const omitidosLog = (despacho) => {
  const e = omitidosDelIntento.get(despacho);
  if (!e?.lista.length) return {};
  return e.revertido ? { omitidos_revertidos: e.lista } : { omitidos: e.lista };
};

/**
 * ¿Un paso que puede tardar `costoMs` cabe en lo que queda del presupuesto del envío?
 * `inicio` es el instante en que se tomó el lock.
 */
const cabeEnPresupuesto = (inicio, costoMs) => Date.now() - inicio + costoMs <= presupuestoEnvioMs();

/**
 * ¿Cabe otra ronda de omisión? La ronda es un POST (hasta `timeoutConectorMs()`).
 * SIESA_OMISION_MAX_MS, si es un número > 0, solo puede ACHICAR el tiempo máximo
 * transcurrido (tope: presupuesto - timeout); vacío, inválido o <= 0 se ignora.
 */
const omisionCabe = (inicio) => {
  if (!cabeEnPresupuesto(inicio, timeoutConectorMs())) return false;
  const crudo = process.env.SIESA_OMISION_MAX_MS;
  const v = crudo == null || String(crudo).trim() === "" ? NaN : Number(crudo);
  if (!Number.isFinite(v) || v <= 0) return true;
  return Date.now() - inicio <= Math.min(v, presupuestoEnvioMs() - timeoutConectorMs());
};

/**
 * Excluye de SIESA (salida Y entrada) los ítems que SIESA rechazó por sí mismos.
 * Es lo que hace a mano la marca `siesa_omitido` (mig. 029), más `siesa_omitido_auto`
 * y el motivo para que se vea que lo hizo el sistema y por qué.
 *
 * El ítem sigue en el despacho: recepción y auditoría lo cuentan igual.
 *
 * Se marcan las FILAS por id (solo las que hoy van a SIESA, nunca las ya excluidas
 * a mano) y se exige que la BD confirme todas: un UPDATE que no toca nada dejaría el
 * reenvío igual al rechazado. Si algo falla (p. ej. falta la mig. 044) se lanza y el
 * llamador cae al comportamiento de siempre: fallar sin omitir.
 */
async function omitirItemsAuto(despacho, rechazados) {
  const ahora = new Date().toISOString();
  const e = omitidosDelIntento.get(despacho) || { lista: [], ids: [], revertido: false };
  omitidosDelIntento.set(despacho, e);

  for (const r of rechazados) {
    const codigo = r.codigo;
    // La unidad rechazada (si se conoce) va al final y se conserva aunque el texto de SIESA se recorte.
    const sufijoUnidad = r.unidad != null ? ` (unidad ${r.unidad})` : "";
    const motivo =
      `SIESA rechazó el ítem ${codigo} (línea ${r.linea} del plano): ${r.motivo}`.slice(0, 500 - sufijoUnidad.length) +
      sufijoUnidad;
    // Solo las filas de la unidad que SIESA rechazó (el plano consolida por (ítem, unidad SIESA)):
    // excluir el código entero sacaría del documento una unidad que SIESA no objetó. Sin unidad
    // determinada (`null`) se excluye el código entero, como siempre.
    const filas = (despacho.traslados_items || []).filter(
      (it) =>
        String(it.codigo_item ?? "").trim() === codigo &&
        !it.siesa_omitido &&
        (r.unidad == null || unidadSiesa(it) === r.unidad),
    );
    const ids = filas.map((it) => it.id);
    if (!ids.length) throw new Error(`el ítem ${codigo} no tiene filas por excluir`);

    // Se registran ANTES de confirmar: si la BD toca algunas y falla, la reversión las ve.
    e.ids.push(...ids);
    const { data, error } = await supabase
      .from("traslados_items")
      .update({
        siesa_omitido: true,
        siesa_omitido_at: ahora,
        siesa_omitido_por: "sistema",
        siesa_omitido_auto: true,
        siesa_omitido_motivo: motivo,
      })
      .in("id", ids)
      .select("id");
    if (error) throw new Error(`no se pudo marcar el ítem ${codigo}: ${error.message}`);
    if ((data?.length ?? 0) !== ids.length) {
      throw new Error(
        `la BD marcó ${data?.length ?? 0} de ${ids.length} fila(s) del ítem ${codigo}`,
      );
    }

    // Y en el objeto en memoria: el reenvío rearma el plano desde acá.
    for (const it of filas) {
      Object.assign(it, {
        siesa_omitido: true,
        siesa_omitido_at: ahora,
        siesa_omitido_por: "sistema",
        siesa_omitido_auto: true,
        siesa_omitido_motivo: motivo,
      });
    }
    // Un mismo código puede rechazarse en dos pasadas (una por unidad): una sola entrada, con las
    // unidades juntadas. La reversión va por id de fila (`e.ids`) y no depende de esta lista.
    const previa = e.lista.find((x) => x.codigo_item === codigo);
    if (previa) {
      if (r.unidad != null && !previa.unidades.includes(r.unidad)) previa.unidades.push(r.unidad);
    } else {
      e.lista.push({
        codigo_item: codigo,
        descripcion: filas[0]?.descripcion ?? null,
        motivo,
        unidades: r.unidad != null ? [r.unidad] : [],
      });
    }
  }
}

/**
 * Deshace las marcas automáticas que ESTE intento escribió, si el intento terminó
 * sin que SIESA aceptara la salida.
 *
 * POR QUÉ. Las marcas se persisten antes de cada reenvío (la entrada y el siguiente
 * armado dependen de ellas), pero una exclusión solo está justificada si con ella el
 * documento ENTRÓ. Un error sistémico (bodega, motivo, C.O.) reportado sobre el
 * movimiento 1 iría vaciando ítems buenos ronda tras ronda; si el intento falla,
 * esas marcas se quedarían y el reintento —ya arreglada la causa— mandaría sin ellos.
 *
 * NO se revierte si la salida ya fue aceptada en este intento (el documento de SIESA
 * ya existe SIN esos ítems: la entrada debe seguir excluyéndolos) ni si el resultado
 * es 'incierto' (puede haber entrado). Solo toca filas de este intento por id: nunca
 * marcas manuales ni automáticas de intentos anteriores.
 */
async function revertirOmitidosAuto(despacho) {
  const e = omitidosDelIntento.get(despacho);
  if (!e || e.revertido || !e.ids.length) return;
  if (despacho.siesa_salida_at) return;

  const limpio = {
    siesa_omitido: false,
    siesa_omitido_at: null,
    siesa_omitido_por: null,
    siesa_omitido_auto: false,
    siesa_omitido_motivo: null,
  };
  const { error } = await supabase.from("traslados_items").update(limpio).in("id", e.ids);
  if (error) {
    console.error(
      `[requisicion] despacho ${despacho.id}: NO se pudieron revertir las exclusiones automáticas ` +
        `(${error.message}). Revisar los ítems con siesa_omitido_auto = true.`,
    );
    return;
  }
  const revertir = new Set(e.ids);
  for (const it of despacho.traslados_items || []) {
    if (revertir.has(it.id)) Object.assign(it, limpio);
  }
  e.revertido = true;
  console.warn(
    `[requisicion] ↩️ despacho ${despacho.id}: el intento falló; se revierten las exclusiones ` +
      `automáticas (${e.lista.map((x) => x.codigo_item).join(", ")}).`,
  );
}

/**
 * Traslada `siesaData`/`httpStatus` de un error a otro que lo envuelve.
 *
 * `importarSalida` adjunta la respuesta CRUDA de SIESA al error. Cuando ese
 * error se re-envuelve en un `new Error(...)` para agregar contexto, esos campos se
 * pierden y el correo al líder de inventarios llega sin el JSON — que es
 * justamente el dato que sirve para diagnosticar.
 */
function conSiesaData(errNuevo, errOriginal) {
  if (errOriginal?.siesaData !== undefined) errNuevo.siesaData = errOriginal.siesaData;
  if (errOriginal?.httpStatus !== undefined) errNuevo.httpStatus = errOriginal.httpStatus;
  return errNuevo;
}

/**
 * GUARDIA DEL AJUSTE: los faltantes que son "portafolio extra" SIN fila en el origen.
 *
 * POR QUÉ EXISTE
 * El ajuste automático CREA inventario en SIESA de producción para que la salida pase.
 * Está pensado para el desfase normal entre lo que el snapshot cree y lo que SIESA
 * valida (existencia vs. posicionado, caché de 60s) sobre un ítem que el origen SÍ
 * maneja. Un producto agregado a mano al portafolio de la sede (traslados_portafolio_extra)
 * que el origen nunca registró es otra cosa: su disponible allí es 0 porque NO EXISTE,
 * no por un desfase, y "ajustarlo" inventaría mercancía que no hay.
 *
 * QUÉ CUBRE Y QUÉ NO
 * Solo bloquea el faltante que cumple las DOS condiciones: ser extra del DESTINO del
 * despacho y no tener fila en el snapshot del ORIGEN. Un ítem normal —tenga o no fila
 * en el origen— y un extra que el origen sí maneja siguen el camino de siempre.
 *
 * FALLA CERRADA: si no se puede verificar (error de Supabase) NO se ajusta. Un ajuste
 * de más es dinero y inventario fantasma en el ERP; un despacho que queda pendiente
 * por un fallo transitorio se reintenta solo en el próximo ciclo.
 *
 * @param {object} despacho - cabecera del despacho (origen y destino)
 * @param {{item:string, cantidad:number}[]} faltantes - lo que SIESA dice que falta
 * @param {Error} err - el rechazo de SIESA que originó el ajuste. Si la verificación falla
 *   se le traslada su `httpStatus`: sin él, un mensaje que casualmente diga "timeout" se
 *   leería como "SIESA no respondió" (incierto) cuando en realidad SIESA SÍ contestó, con
 *   un rechazo, y la salida NO entró.
 * @returns {Promise<string[]>} códigos bloqueados ([] = se puede ajustar)
 */
async function faltantesExtraSinOrigen(despacho, faltantes, err) {
  // SIESA devuelve el ítem con ceros a la izquierda ("0003851") y el portafolio extra y el
  // catálogo lo guardan sin ellos; el modelo normaliza con el normalizador único. Acá solo se
  // EXTRAE el código del texto del faltante (/^\s*0*(\d+)/). Si el texto no es un código
  // plano ("ABC-12", "3851 X") no se puede cruzar con confianza: se marca `noParseables` y
  // el modelo corta si la sede tiene algún extra (falla cerrado, no abierto).
  let noParseables = false;
  const codigos = faltantes.map((f) => {
    const crudo = String(f.item ?? "");
    const plano = /^\s*\d+\s*$/.test(crudo);
    if (!plano) noParseables = true;
    const m = /^\s*0*(\d+)/.exec(crudo);
    // Un código plano viaja CRUDO (con sus ceros): el modelo prueba contra el snapshot la forma
    // cruda y la normalizada. Uno no plano solo aporta el prefijo numérico que se pudo extraer.
    return plano ? crudo.trim() : m ? m[1] : "";
  });
  try {
    return await extrasSinOrigen(despacho.destino, despacho.origen, codigos, { noParseables });
  } catch (e) {
    throw conSiesaData(
      new Error(
        `No se pudo verificar si los faltantes son productos extra sin existencia en el origen, ` +
          `así que NO se hizo el ajuste automático de inventario: ${e.message}`,
      ),
      err,
    );
  }
}

/**
 * Importa la SALIDA en tránsito y, si SIESA la rechaza por FALTANTE DE STOCK y el
 * ajuste automático está habilitado, inserta las unidades faltantes con un ajuste
 * de entrada y reintenta la salida UNA vez.
 *
 * POR QUÉ SOLO ENVUELVE LA SALIDA — el faltante de stock (registro 470) lo
 * dispara la validación de la BODEGA ORIGEN, que solo ocurre en la salida. La
 * entrada se valida contra el docto de tránsito y contra la BODEGA DESTINO (ver
 * `enviarEntradaConAjuste`, que cubre el 470 de la entrada con su propio estado).
 *
 * Idempotencia del ajuste (defensa contra inventario fantasma duplicado):
 *   - El ajuste es un write al ERP. Solo se hace si `siesa_ajuste_estado` NO es
 *     'hecho'. Una vez hecho, jamás se repite: si el traslado sigue fallando por
 *     faltante tras un ajuste previo, se corta y se avisa (necesita ojo humano).
 *   - Corre DENTRO del lock del despacho (lo toma `enviarRequisicion`), así que
 *     no hay dos ajustes simultáneos para el mismo despacho.
 *
 * Devuelve lo mismo que `importarSalida`, o lanza (lo maneja el catch de
 * `enviarRequisicion`, que marca la requisición pendiente/fallida como siempre).
 *
 * @param {object} despacho - cabecera + items (recién leído de la BD)
 */
async function enviarSalidaConAjuste(despacho, estado = { rondas: 0, trasAjuste: false, inicio: Date.now() }) {
  try {
    return await importarSalida(despacho);
  } catch (err) {
    // ── RECHAZO POR UN ÍTEM (no por stock) ──
    // Si SIESA señala renglones concretos (registro 470 que NO es faltante) se los
    // excluye de SIESA (salida y entrada) y se reenvía el resto en este mismo
    // intento, hasta MAX_RONDAS_OMISION veces. Un rechazo es un documento que NO se
    // creó, así que reenviar no duplica nada; y una salida ya aceptada nunca llega
    // acá (enviarTransito la saltea antes de importar).
    // Cualquier duda (línea inmapeable, error de cabecera, tope, documento vacío)
    // deja el flujo de siempre: el error se propaga y el despacho falla.
    const rechazados =
      estado.rondas < MAX_RONDAS_OMISION
        ? detectarItemsRechazados(err.siesaData, err.payload)
        : null;
    if (rechazados) {
      const codigos = rechazados.map((r) => (r.unidad ? `${r.codigo} (${r.unidad})` : r.codigo));
      const veredicto = evaluarOmision(despacho, rechazados);
      // El lock no se renueva y cada POST puede tardar hasta `timeoutConectorMs()`:
      // si otra ronda no cabe en el presupuesto del envío no se abre, para no seguir
      // escribiendo al ERP con el lock vencido (otra instancia podría haberlo tomado).
      const transcurrido = Date.now() - estado.inicio;
      if (veredicto.ok && !omisionCabe(estado.inicio)) {
        veredicto.ok = false;
        veredicto.detalle = `el intento lleva ${Math.round(transcurrido / 1000)} s y el lock no se renueva`;
      }
      if (!veredicto.ok) {
        console.warn(
          `[requisicion] despacho ${despacho.id}: rechazo por ítem(s) ${codigos.join(", ")} ` +
            `NO se excluye (${veredicto.detalle}). Se falla como siempre.`,
        );
        throw err;
      }
      try {
        await omitirItemsAuto(despacho, rechazados);
      } catch (e) {
        console.error(
          `[requisicion] despacho ${despacho.id}: no se pudo excluir el ítem rechazado ` +
            `(${e.message}). Se falla como siempre.`,
        );
        throw err;
      }
      console.log(
        `[requisicion] 🚫 despacho ${despacho.id}: SIESA rechazó el/los ítem(s) ${codigos.join(", ")}. ` +
          `Se excluyen de SIESA y se reenvía el resto (ronda ${estado.rondas + 1}/${MAX_RONDAS_OMISION}).`,
      );
      return enviarSalidaConAjuste(despacho, { ...estado, rondas: estado.rondas + 1 });
    }

    // Tras el ajuste ya no hay más trucos: el error del reintento sube tal cual.
    if (estado.trasAjuste) throw err;

    const autoOn = ajusteAutoHabilitado();
    const faltantes = autoOn ? detectarFaltantes(err.siesaData) : [];
    // Log conclusivo: dice si el flag está prendido y cuántos faltantes se
    // detectaron. Si autoOn=false → falta la env var; si autoOn=true y
    // faltantes=0 → el rechazo no es por stock (o no se pudo parsear la respuesta).
    console.log(
      `[requisicion] despacho ${despacho.id}: rechazo SIESA — ajusteAuto=${autoOn}, faltantes=${faltantes.length}`,
    );

    if (!autoOn) throw err;
    if (!faltantes.length) throw err; // el rechazo NO es por falta de stock

    if (despacho.siesa_ajuste_estado === "hecho") {
      // Ya insertamos stock antes y SIGUE rechazando por faltante. No re-ajustamos
      // (duplicaría inventario). Puede ser otro ítem o un ajuste anterior corto.
      // Se re-adjunta `siesaData`: envolver el error en uno nuevo perdía la
      // respuesta cruda de SIESA, que es justo lo que se manda por correo.
      throw conSiesaData(
        new Error(
          `El traslado sigue sin stock tras un ajuste ya hecho: ${err.message}. ` +
            "No se re-ajusta para no duplicar inventario — revisar manualmente.",
        ),
        err,
      );
    }

    // Guardia: un producto extra que el origen no tiene NO se ajusta (ver
    // faltantesExtraSinOrigen). Se corta ANTES de tocar SIESA y sin marcar el ajuste
    // como fallido: no es un fallo del ajuste, es que nunca debió intentarse.
    const bloqueados = await faltantesExtraSinOrigen(despacho, faltantes, err);
    if (bloqueados.length > 0) {
      throw conSiesaData(
        new Error(
          `No se hizo el ajuste automático de inventario: el/los ítem(s) ${bloqueados.join(", ")} ` +
            `son productos agregados al portafolio de la sede que NO existen en la bodega origen ` +
            `${despacho.origen}. Ajustar crearía inventario en SIESA que no hay. ` +
            `Quitá esos ítems del despacho o cargá primero el ítem en el origen.`,
        ),
        err,
      );
    }

    // Presupuesto: el ajuste (hasta AJUSTE_TIMEOUT_MS) y el reintento de la salida
    // (hasta el timeout del conector) deben caber COMPLETOS, o el lock podría vencer
    // con un write al ERP en vuelo. Si no caben se sube el rechazo original: SIESA no
    // procesó la salida, así que queda 'pendiente' y el próximo cron lo retoma.
    // El ajuste cuesta 2 × AJUSTE_TIMEOUT_MS (getDatosItems es un GET a Connekta y luego el POST).
    // Sí consume el intento (no hay bucle infinito); el mensaje explica por qué no se ajustó.
    if (!cabeEnPresupuesto(estado.inicio, AJUSTE_COSTO_MS + timeoutConectorMs())) {
      const seg = Math.round((Date.now() - estado.inicio) / 1000);
      console.warn(
        `[requisicion] despacho ${despacho.id}: ajuste automático OMITIDO POR TIEMPO — SIESA tardó ${seg} s ` +
          "en rechazar y no caben ajuste + reintento en el presupuesto. Queda pendiente.",
      );
      throw conSiesaData(
        new Error(
          `SIESA tardó ${seg} s en rechazar; no alcanzó el tiempo para el ajuste automático en este intento. ` +
            `Rechazo original: ${err.message}`,
        ),
        err,
      );
    }

    let aj;
    try {
      aj = await importarAjuste(despacho, faltantes);
    } catch (e) {
      await marcar(despacho.id, {
        siesa_ajuste_estado: "fallido",
        siesa_ajuste_error: String(e.message).slice(0, 1000),
      });
      // `e` es el fallo del AJUSTE; `err` es el rechazo original del traslado.
      // Se conserva la respuesta cruda del rechazo original, que es la que explica
      // por qué se intentó ajustar.
      throw conSiesaData(new Error(`Ajuste de inventario falló: ${e.message}`), err);
    }

    await marcar(despacho.id, {
      siesa_ajuste_estado: "hecho",
      siesa_ajuste_docto: aj.docto || null,
      siesa_ajuste_at: new Date().toISOString(),
      siesa_ajuste_payload: aj.payload || null,
      siesa_ajuste_error: null,
    });
    // Y en el objeto en memoria, por si algo lo relee en esta misma pasada.
    despacho.siesa_ajuste_estado = "hecho";

    const itemsTxt = faltantes.map((f) => `${f.item}×${f.cantidad}`).join(", ");
    console.log(
      `[requisicion] 🩹 despacho ${despacho.id}: ajuste de entrada hecho (docto ${
        aj.docto || "s/n"
      }; ${itemsTxt}). Reintentando el traslado.`,
    );

    // El ajuste ya quedó 'hecho'. Si el reintento de la salida ya no cabe en el presupuesto
    // se corta acá: SIESA rechazó la salida (no se creó nada), así que queda 'pendiente' y
    // la próxima corrida manda la salida SIN re-ajustar (ver `siesa_ajuste_estado`).
    if (!cabeEnPresupuesto(estado.inicio, timeoutConectorMs())) {
      const seg = Math.round((Date.now() - estado.inicio) / 1000);
      console.warn(
        `[requisicion] despacho ${despacho.id}: ajuste hecho pero el reintento de la salida no cabe en el ` +
          `presupuesto (${seg} s). Queda pendiente; no se re-ajusta.`,
      );
      throw conSiesaData(
        new Error(
          `El ajuste quedó hecho pero tras ${seg} s no alcanzó el tiempo para reenviar la salida en este intento; ` +
            `se reenviará en la próxima corrida sin re-ajustar. Rechazo original: ${err.message}`,
        ),
        err,
      );
    }

    // Reintento único: si vuelve a fallar, cae al catch de enviarRequisicion (salvo
    // que el nuevo rechazo sea de un ÍTEM, que se maneja arriba).
    return await enviarSalidaConAjuste(despacho, { ...estado, trasAjuste: true });
  }
}

const normCodigo = (v) => String(v ?? "").trim().replace(/^0+/, "") || "0";

/**
 * Valida que TODOS los faltantes de un rechazo de la ENTRADA sean ajustables:
 * pertenecen a la bodega DESTINO que viajó en el plano de la entrada y a ítems que
 * ese mismo plano llevaba. Sin plano (o con cualquier discrepancia) devuelve
 * `{ ok:false }`: ante la duda no se fabrica inventario.
 *
 * @returns {{ok:true, bodega:string} | {ok:false, motivo:string}}
 */
export function validarFaltantesEntrada(despacho, faltantes, payload) {
  const movs = Array.isArray(payload?.Movimientos) ? payload.Movimientos : [];
  if (!movs.length) return { ok: false, motivo: "el rechazo no trae el plano de la entrada" };

  const destino = String(despacho.destino ?? "").trim();
  const bodegas = new Set(movs.map((m) => String(m?.BODEGA_MOVIMIENTO ?? "").trim()));
  if (!destino || bodegas.size !== 1 || !bodegas.has(destino)) {
    return { ok: false, motivo: "la bodega del plano de la entrada no coincide con el destino del despacho" };
  }

  const itemsEnviados = new Set(movs.map((m) => normCodigo(m?.ITEM)));
  const fuera = faltantes.filter(
    (f) => String(f.bodega ?? "").trim() !== destino || !itemsEnviados.has(normCodigo(f.item)),
  );
  if (fuera.length) {
    return {
      ok: false,
      motivo:
        `faltante(s) fuera de la bodega destino ${destino} o de los ítems de la entrada: ` +
        fuera.map((f) => `${f.item}@${f.bodega || "?"}`).join(", "),
    };
  }
  return { ok: true, bodega: destino };
}

/**
 * Importa la ENTRADA en tránsito y, si SIESA la rechaza por FALTANTE DE STOCK en la
 * BODEGA DESTINO (registro 470: el destino tiene saldo negativo del ítem y la
 * entrada no alcanza a dejarlo en cero) y el ajuste automático está habilitado,
 * inserta las unidades faltantes en el DESTINO con un ajuste de entrada y reintenta
 * la entrada UNA vez.
 *
 * Caso real: despacho bf51e140 — salida aceptada y la entrada rechazada 5 veces con
 * "Item:0004460 Bodega:00401 ... Faltante Inv.: -2".
 *
 * Reglas (fallar cerrado — ante la duda se sube el error original):
 *   - Solo se ajusta si TODOS los faltantes son de la bodega destino y de ítems que
 *     la entrada llevaba (`validarFaltantesEntrada`).
 *   - Estado PROPIO (`siesa_entrada_ajuste_*`, sql/057), separado del de la salida: un
 *     despacho puede necesitar un ajuste en cada cara. Si la fila no trae la columna
 *     (migración sin aplicar) no se ajusta: no habría cómo garantizar idempotencia.
 *   - Un solo ajuste por despacho: si ya está 'hecho' y la entrada sigue fallando por
 *     faltante, se corta y se pide revisión manual.
 *   - La salida NO se toca: ya está persistida y `enviarTransito` no la re-manda.
 *
 * @param {object} despacho - cabecera + items (recién leído de la BD)
 * @param {string} salidaDocto - consecutivo de la salida
 * @param {number} inicio - instante en que se tomó el lock (presupuesto del envío)
 */
async function enviarEntradaConAjuste(despacho, salidaDocto, inicio) {
  try {
    return await importarEntrada(despacho, salidaDocto);
  } catch (err) {
    const autoOn = ajusteAutoHabilitado();
    const faltantes = autoOn ? detectarFaltantes(err.siesaData) : [];
    if (!autoOn || !faltantes.length) throw err; // no es un faltante ajustable

    console.log(
      `[requisicion] despacho ${despacho.id}: entrada rechazada por faltante en destino — faltantes=${faltantes.length}`,
    );

    // Sin la migración 057 no hay dónde registrar el ajuste: no se hace.
    if (!("siesa_entrada_ajuste_estado" in despacho)) {
      console.warn(
        `[requisicion] despacho ${despacho.id}: falta la migración 057 (siesa_entrada_ajuste_*). ` +
          "NO se hace el ajuste automático de la entrada.",
      );
      throw err;
    }

    // Solo se (re)ajusta con estado null o 'fallido' (SIESA rechazó y no creó nada).
    // 'hecho' = ya se ajustó; 'incierto' = se mandó el POST y no se sabe si entró:
    // ajustar de nuevo podría duplicar inventario.
    const estadoAjuste = despacho.siesa_entrada_ajuste_estado;
    if (estadoAjuste === "hecho" || estadoAjuste === "incierto") {
      const e = conSiesaData(
        new Error(
          estadoAjuste === "hecho"
            ? `La entrada sigue sin stock en el destino tras un ajuste ya hecho: ${err.message}. ` +
                "No se re-ajusta para no duplicar inventario — revisar manualmente en SIESA."
            : `La entrada fue rechazada por faltante en el destino y un ajuste anterior quedó INCIERTO ` +
                `(se envió y SIESA no respondió): ${err.message}. No se re-ajusta para no duplicar ` +
                "inventario — revisar manualmente en SIESA si el ajuste entró.",
        ),
        err,
      );
      throw e;
    }

    const valido = validarFaltantesEntrada(despacho, faltantes, err.payload);
    if (!valido.ok) {
      console.warn(
        `[requisicion] despacho ${despacho.id}: ajuste de la entrada NO se hace (${valido.motivo}).`,
      );
      throw err;
    }

    // C.O. del destino: debe estar mapeado EXPLÍCITAMENTE. Sin el respaldo de
    // SIESA_IMPORTAR_CO, que mandaría el ajuste a un centro de operación equivocado.
    if (!centroOperacionDeSede(valido.bodega)) {
      console.warn(
        `[requisicion] despacho ${despacho.id}: ajuste de la entrada NO se hace — la bodega destino ` +
          `${valido.bodega} no tiene C.O. explícito en CENTROS_OPERACION.`,
      );
      throw err;
    }

    if (!cabeEnPresupuesto(inicio, AJUSTE_COSTO_MS + timeoutConectorMs())) {
      const seg = Math.round((Date.now() - inicio) / 1000);
      console.warn(
        `[requisicion] despacho ${despacho.id}: ajuste de la entrada OMITIDO POR TIEMPO (${seg} s). Queda pendiente.`,
      );
      throw conSiesaData(
        new Error(
          `SIESA tardó ${seg} s en rechazar; no alcanzó el tiempo para el ajuste automático de la entrada en este intento. ` +
            `Rechazo original: ${err.message}`,
        ),
        err,
      );
    }

    // MARCA PREVIA, verificada, ANTES del POST: si el proceso muere o el POST da
    // timeout, la fila ya dice 'incierto' y nadie re-ajusta a ciegas. Si la marca no
    // se puede escribir, no se manda nada.
    try {
      await marcarVerificado(despacho.id, {
        siesa_entrada_ajuste_estado: "incierto",
        siesa_entrada_ajuste_error: null,
      });
    } catch (e) {
      console.error(`[requisicion] despacho ${despacho.id}: ${e.message}. NO se hace el ajuste de la entrada.`);
      throw err;
    }
    despacho.siesa_entrada_ajuste_estado = "incierto";

    let aj;
    try {
      aj = await importarAjuste(despacho, faltantes, { bodega: valido.bodega });
    } catch (e) {
      // Rechazo definitivo = SIESA contestó (< 500) o ni siquiera se mandó el POST:
      // no se creó nada, queda 'fallido' (se puede reintentar). Cualquier otra cosa
      // (timeout, red, 5xx) es una incógnita y se queda 'incierto'.
      const definitivo = e?.antesDelPost === true || (e?.httpStatus != null && e.httpStatus < 500);
      const msg = String(e.message).slice(0, 1000);
      if (definitivo) {
        await marcar(despacho.id, {
          siesa_entrada_ajuste_estado: "fallido",
          siesa_entrada_ajuste_error: msg,
        });
        despacho.siesa_entrada_ajuste_estado = "fallido";
        throw conSiesaData(new Error(`Ajuste de inventario de la entrada falló: ${e.message}`), err);
      }
      await marcar(despacho.id, { siesa_entrada_ajuste_error: msg });
      const incierto = conSiesaData(
        new Error(
          `El ajuste de inventario de la entrada quedó INCIERTO (${e.message}). No se re-ajusta ni se ` +
            "reintenta la entrada — revisar manualmente en SIESA si el ajuste entró.",
        ),
        err,
      );
      // Sin respuesta de SIESA al ajuste: que `sinRespuesta` lo clasifique incierto
      // aunque el rechazo original de la entrada sí tuvo HTTP status.
      incierto.ajusteIncierto = true;
      throw incierto;
    }

    await marcar(despacho.id, {
      siesa_entrada_ajuste_estado: "hecho",
      siesa_entrada_ajuste_docto: aj.docto || null,
      siesa_entrada_ajuste_at: new Date().toISOString(),
      siesa_entrada_ajuste_payload: aj.payload || null,
      siesa_entrada_ajuste_error: null,
    });
    despacho.siesa_entrada_ajuste_estado = "hecho";

    const itemsTxt = faltantes.map((f) => `${f.item}×${f.cantidad}`).join(", ");
    console.log(
      `[requisicion] 🩹 despacho ${despacho.id}: ajuste en bodega destino ${valido.bodega} hecho (docto ${
        aj.docto || "s/n"
      }; ${itemsTxt}). Reintentando la entrada.`,
    );

    if (!cabeEnPresupuesto(inicio, timeoutConectorMs())) {
      const seg = Math.round((Date.now() - inicio) / 1000);
      throw conSiesaData(
        new Error(
          `El ajuste del destino quedó hecho pero tras ${seg} s no alcanzó el tiempo para reenviar la entrada en este ` +
            `intento; se reenviará en la próxima corrida sin re-ajustar. Rechazo original: ${err.message}`,
        ),
        err,
      );
    }

    // Reintento único: un segundo fallo se propaga tal cual.
    return await importarEntrada(despacho, salidaDocto);
  }
}

/**
 * Envía la transferencia EN TRÁNSITO completa: SALIDA (clase 65) y luego ENTRADA
 * (clase 66) referenciando el consecutivo de la salida. Son DOS writes al ERP en
 * una operación; el orden es obligado y la entrada depende del docto de la salida.
 *
 * IDEMPOTENCIA DEL PAR (defensa contra salida duplicada):
 *   El docto de la salida se PERSISTE apenas SIESA la acepta, ANTES de intentar
 *   la entrada. Si la entrada falla (o el proceso muere), el reintento ve
 *   `siesa_salida_docto` ya cargado y SALTA la salida: manda solo la entrada con
 *   ese consecutivo. Re-mandar la salida duplicaría el movimiento de tránsito.
 *
 * Devuelve el docto de la ENTRADA como `docto` (el que cierra el par) y ambos
 * payloads bajo `payload: { salida, entrada }`. `vacio:true` si no hay ítems.
 *
 * @param {object} despacho - cabecera + items (recién leído de la BD)
 */
async function enviarTransito(despacho, inicio = Date.now()) {
  // IDEMPOTENCIA ANCLADA EN LA HORA DE ACEPTACIÓN, NO EN EL CONSECUTIVO.
  //
  // El bug que duplicaba inventario: SIESA aceptaba la salida (movía inventario)
  // pero el código no lograba LEER el consecutivo (doctoDe → ""). Con el docto
  // vacío, `siesa_salida_docto` quedaba "" (falsy), y un guard que dependa del
  // docto creía que la salida NUNCA entró → la re-mandaba en cada reintento.
  //
  // La prueba de que la salida entró NO es el consecutivo (que puede no leerse),
  // es la HORA en que SIESA la aceptó. Por eso el guard mira `siesa_salida_at`:
  // si tiene valor, la salida ya movió inventario y JAMÁS se re-manda.
  let salidaYaEnviada =
    Boolean(despacho.siesa_salida_at) || Boolean(despacho.siesa_salida_docto);

  // SEGUNDA RED: LA VERDAD ESTÁ EN SIESA, NO EN NUESTRA BASE.
  //
  // El guard de arriba solo sabe lo que alcanzamos a escribir. Los despachos
  // ANTERIORES a la migración 030 tienen `siesa_salida_at` en null porque la
  // columna no existía cuando se mandaron — y varios de ellos SÍ tienen su
  // salida en SIESA (los del 19/08, algunos por triplicado). Para esas filas el
  // guard dice "nunca se mandó" y manda otra: inventario saliendo de bodega de
  // nuevo. Es el mismo desastre del 19/08, servido por un hueco de datos.
  //
  // Si SIESA dice que ya hay una salida de este despacho, ya se mandó. Punto.
  // Se usa `existeSalida` (existencia) y NO `buscarSalida` (cuál): con salidas
  // duplicadas la segunda devuelve null, y tomar eso por "no hay" sería
  // exactamente el bug que esto viene a tapar.
  //
  // Si no se puede consultar, se sigue con el guard de la BD y se avisa: frenar
  // todos los traslados porque Connekta no responde es peor que el riesgo que
  // cubre esta red, que es un caso de datos viejos.
  if (!salidaYaEnviada && consultaConfigurada()) {
    try {
      if (await existeSalida(despacho.id)) {
        salidaYaEnviada = true;
        const ahora = new Date().toISOString();
        await marcar(despacho.id, { siesa_salida_at: ahora });
        despacho.siesa_salida_at = ahora;
        console.warn(
          `[requisicion] 🛡️ despacho ${despacho.id}: SIESA ya tiene la salida pero nuestra ` +
            `base no lo registraba. NO se re-manda. Se ancla ahora para que no vuelva a pasar.`,
        );
      }
    } catch (e) {
      console.warn(
        `[requisicion] no se pudo confirmar en SIESA si la salida de ${despacho.id} ya existe ` +
          `(${e.message}). Se sigue con el estado de la base.`,
      );
    }
  }

  let salidaDocto = despacho.siesa_salida_docto || null;
  let salidaPayload = despacho.siesa_salida_payload || null;
  let salidaRespuesta = despacho.siesa_salida_respuesta || null;

  if (!salidaYaEnviada) {
    let salida;
    try {
      salida = await enviarSalidaConAjuste(despacho, { rondas: 0, trasAjuste: false, inicio });
    } catch (e) {
      if (!e.fase) e.fase = "salida";
      throw e;
    }
    if (salida.vacio) return { vacio: true }; // nada recolectado: no hay par que crear

    salidaDocto = salida.docto || null;
    salidaPayload = salida.payload;
    salidaRespuesta = salida.respuesta || null;

    // Persistir la ACEPTACIÓN de inmediato, anclada en `siesa_salida_at`. Este es
    // el punto crítico de la idempotencia: si el proceso muere después de esto, el
    // reintento ve la salida ya enviada y NO la re-manda (no duplica el tránsito),
    // AUNQUE no se haya podido leer el consecutivo. Guardamos también la respuesta
    // cruda de SIESA — es la constancia de la subida y de dónde sale el docto.
    const ahora = new Date().toISOString();
    await marcar(despacho.id, {
      siesa_salida_docto: salidaDocto,
      siesa_salida_at: ahora,
      siesa_salida_payload: salidaPayload,
      siesa_salida_respuesta: salidaRespuesta,
    });
    despacho.siesa_salida_at = ahora; // por si algo relee en esta misma pasada
    despacho.siesa_salida_docto = salidaDocto;

    console.log(
      `[requisicion] ➡️ despacho ${despacho.id}: salida en tránsito importada (docto ${
        salidaDocto || "SIN CONSECUTIVO LEÍDO"
      }).`,
    );
  } else {
    console.log(
      `[requisicion] ↩️ despacho ${despacho.id}: salida ya enviada (docto ${
        salidaDocto || "s/n"
      }). No se re-manda — se evita duplicar el movimiento.`,
    );
  }

  // MODO SOLO SALIDA — la entrada se pausa a propósito (le faltan los consecutivos
  // de SIESA). La salida ya movió inventario: el despacho es TERMINAL y el par se
  // cierra a mano cuando SIESA entregue los consecutivos. Sin entrada, sin
  // reintento, sin duplicado.
  if (soloSalida()) {
    return {
      soloSalida: true,
      docto: null, // no hay entrada en este modo
      salidaDocto,
      salidaRespuesta,
      payload: { salida: salidaPayload },
    };
  }

  // ── LA SALIDA NECESITA UNOS MINUTOS ANTES DE QUE SE LE PUEDA COLGAR LA ENTRADA ──
  //
  // Que el conector acepte la salida no significa que SIESA ya la tenga lista
  // para que otro documento la consuma. La entrada MODIFICA la salida (le come
  // el tránsito), y si llega antes de tiempo el ERP la rechaza.
  //
  // Medido el 09/09/2026 sobre los despachos reales: los que cerraron bien lo
  // hicieron con 10 a 50 segundos de brecha. Funciona, pero sin margen ninguno.
  // Los dos del 04/09 muestran cómo se ve cuando no alcanza: la entrada falló
  // cuatro veces seguidas, agotó los 5 intentos y terminó cerrándola una persona
  // a mano. (Ojo: ESOS dos fueron el conector con `ind_estado` en 0, que es otra
  // causa y se arregló en el ERP. No los habría salvado esperar. Pero enseñan
  // qué pasa cuando la entrada llega y la salida no está lista: se come el cupo
  // de reintentos y termina en trabajo manual.)
  //
  // POR QUÉ NO ES UN `sleep`. Esto corre dentro del request que cierra el
  // despacho, en una función serverless: dormir cinco minutos ahí revienta por
  // timeout y encima deja al despachador esperando una pantalla. La espera se
  // hace SOLTANDO el traslado: la salida ya está anclada, el despacho queda
  // 'pendiente' y el cron lo retoma. En la pasada siguiente `salidaYaEnviada` es
  // true, la salida se saltea y se manda solo la entrada.
  //
  // Y NO CONSUME INTENTO (lo devuelve `enviarRequisicion`): esperar no es fallar.
  // Si gastara cupo, cinco esperas dejarían el despacho en 'fallido' sin que
  // nada hubiera salido mal.
  if (despacho.siesa_salida_at) {
    const esperados = Date.now() - Date.parse(despacho.siesa_salida_at);
    const faltan = esperaEntradaMs() - esperados;
    // `esperados < 0` = reloj raro (la fila viene del futuro). No se espera:
    // frenar por un dato incoherente sería peor que intentar.
    if (faltan > 0 && esperados >= 0) {
      return { esperandoEntrada: true, faltanMs: faltan, salidaDocto, salidaRespuesta, payload: { salida: salidaPayload } };
    }
  }

  // FLUJO COMPLETO — la entrada referencia el consecutivo de la salida.
  //
  // Si el conector no devolvió el consecutivo, se lo pedimos a SIESA leyendo los
  // documentos de tránsito. Antes, acá el flujo moría: `importarEntrada` lanzaba
  // "No hay consecutivo de salida" y el par quedaba abierto para siempre.
  if (!salidaDocto) {
    salidaDocto = await resolverConsecutivoSalida(despacho);
    if (salidaDocto) {
      await marcar(despacho.id, { siesa_salida_docto: salidaDocto });
      despacho.siesa_salida_docto = salidaDocto;
    }
  }

  // GUARD ANTI-DUPLICADO. Se pregunta SIEMPRE, incluso con el consecutivo en
  // mano: la entrada pudo haberla creado una persona en el ERP mientras esto
  // corría. Si ya existe, no se importa otra — se adopta la que está.
  const previa = await verificarEntradaPrevia(despacho);
  if (previa.existe) {
    console.log(
      `[requisicion] 🛑 despacho ${despacho.id}: la entrada YA existe en SIESA ` +
        `(docto ${previa.doc.nro}, ${previa.doc.fecha || "s/f"}). No se crea otra.`,
    );
    return {
      docto: previa.doc.nro,
      entradaExterna: true,
      salidaDocto,
      salidaRespuesta,
      payload: { salida: salidaPayload, entrada: null },
    };
  }

  let entrada;
  try {
    entrada = await enviarEntradaConAjuste(despacho, salidaDocto, inicio);
  } catch (e) {
    if (!e.fase) e.fase = "entrada";
    throw e;
  }

  // EL MISMO PUNTO CIEGO QUE TUVO LA SALIDA, DEL OTRO LADO DEL TRÁNSITO.
  //
  // `doctoDe()` tampoco lee el consecutivo en la respuesta del conector para la
  // entrada. Medido el 09/09/2026: los 9 despachos subidos entre el 05 y el 09
  // cerraron bien en SIESA (par completo, verificado documento por documento) y
  // los 9 quedaron con `siesa_docto` en NULL.
  //
  // No es un problema de inventario: los documentos existen y están apareados.
  // Es ceguera de auditoría — desde la base no se puede decir qué CTE cerró qué
  // despacho, y hay que ir a preguntarle al ERP de a uno. Lo mismo que pasaba
  // con la salida antes de la mig 030, y se arregla igual: el número siempre
  // estuvo en SIESA, solo faltaba ir a buscarlo.
  let entradaDocto = entrada.docto || null;
  if (!entradaDocto) {
    entradaDocto = await resolverConsecutivoEntrada(despacho);
  }

  return {
    docto: entradaDocto,
    salidaDocto,
    salidaRespuesta,
    payload: { salida: salidaPayload, entrada: entrada.payload },
  };
}

/**
 * Consigue el consecutivo de la ENTRADA cuando la respuesta del conector no lo
 * trajo. Espejo de `resolverConsecutivoSalida`; NO manda nada al ERP: lee.
 *
 * A diferencia de la salida, acá el número no hace falta para seguir — la
 * entrada es el último documento de la cadena, nadie la referencia. Por eso el
 * agujero pasó desapercibido: todo funcionaba, solo que la base no se enteraba
 * de con qué documento había cerrado. Que no rompa nada hoy no lo hace gratis:
 * es el dato que cualquiera va a pedir el día que haya que auditar un traslado.
 *
 * @returns {Promise<string|null>} el consecutivo, o null si no se pudo resolver
 */
async function resolverConsecutivoEntrada(despacho) {
  if (!consultaConfigurada()) return null;
  try {
    // `refrescar` porque la entrada se acaba de importar: un cache de hace unos
    // segundos es anterior al documento que estamos buscando.
    const doc = await buscarEntrada(despacho.id, { refrescar: true });
    if (!doc) return null;
    console.log(
      `[requisicion] 🔎 despacho ${despacho.id}: consecutivo de entrada recuperado de SIESA (${doc.nro}).`,
    );
    return doc.nro;
  } catch (e) {
    // Que no se pueda leer NO invalida el envío: la entrada ya se creó y el par
    // está cerrado. Se pierde el número, no el traslado.
    console.warn(
      `[requisicion] no se pudo consultar el consecutivo de entrada de ${despacho.id}: ${e.message}`,
    );
    return null;
  }
}

/**
 * Envía la requisición de UN despacho a SIESA, si corresponde.
 * Nunca lanza: devuelve qué pasó. El despacho ya está cerrado; esto es un efecto
 * posterior y no puede tumbar nada.
 *
 * @param {object|string} despachoOId - el despacho (con items) o su id
 * @param {object} [opts]
 * @param {boolean} [opts.forzar] - ignora el tope de intentos. Solo para el
 *   reintento MANUAL desde el panel: alguien miró el error, lo corrigió y pide
 *   otra pasada. NO saltea la defensa de 'enviado' (eso duplicaría inventario).
 * @returns {Promise<{estado:'enviado'|'pendiente'|'fallido'|'omitido', motivo?:string,
 *   siesaData?:any, httpStatus?:number}>} `siesaData` es la respuesta CRUDA de SIESA
 *   cuando el fallo vino del ERP (ausente en timeouts y fallos de red).
 */
/** Rechazo de una declaración que SIESA contradice. 409 + `expose` para que el panel lo muestre. */
function errorVerificacion(mensaje) {
  const e = new Error(mensaje);
  e.statusCode = 409;
  e.expose = true;
  e.verificacion = "contradicha";
  return e;
}

/**
 * Contrasta contra SIESA lo que la persona declara desde el panel.
 *
 * Devuelve el `sello` que queda escrito en el historial: la frase que, dentro de
 * seis meses, le va a decir a quien audite si ese cierre se comprobó o se creyó.
 *
 * @param {string} despachoId
 * @param {"enviado"|"reintentar"} resultado
 * @param {boolean} forzar - cerrar aunque SIESA no confirme
 * @returns {Promise<{estado:string, sello:string, doc:object|null}>}
 * @throws {Error} 409 si SIESA contradice la declaración y no se forzó
 */
async function verificarDeclaracion(despachoId, resultado, forzar) {
  let hallazgo;
  try {
    hallazgo = await estadoEnSiesaPara(despachoId, resultado);
  } catch (e) {
    // NO SE PUDO PREGUNTAR ≠ NO ESTÁ. Frenar todos los cierres porque Connekta no
    // responde deja a la gente sin salida frente a un panel en rojo; aceptar en
    // silencio es lo que vinimos a arreglar. Se acepta y se deja dicho.
    if (!e.noSePudoVerificar) throw e;
    console.warn(`[requisicion] despacho ${despachoId}: no se pudo verificar — ${e.message}`);
    return { estado: "no-verificable", sello: `SIN VERIFICAR (${e.message})`, doc: null };
  }

  const { cara, existe, doc } = hallazgo;
  const nombre = cara === "salida" ? "la salida" : "la entrada";

  if (resultado === "enviado") {
    if (existe) {
      return {
        estado: "confirmada",
        sello: `verificado en SIESA: ${nombre} ${doc?.nro ?? "existe (duplicada)"}`,
        doc,
      };
    }
    if (forzar) {
      return { estado: "forzada", sello: `FORZADO: SIESA no encuentra ${nombre}`, doc: null };
    }
    throw errorVerificacion(
      `SIESA no encuentra ${nombre} de este traslado, así que no se puede dar por subido. ` +
        `Marcarlo igual lo deja como TERMINAL y la mercancía queda en tránsito, fuera de las dos ` +
        `bodegas, sin que nadie lo vuelva a ver. Creá ${nombre} en el ERP y volvé a intentar; ` +
        `si estás segura de que está y la consulta no la ve, usá "cerrar sin verificar".`,
    );
  }

  // "reintentar" — devolverlo a la cola sobre un documento que SÍ existe lo manda
  // de nuevo y duplica el movimiento. Es el 19/08 hecho a mano.
  if (existe && !forzar) {
    throw errorVerificacion(
      `SIESA SÍ tiene ${nombre} de este traslado${doc?.nro ? ` (${doc.nro})` : ""}. ` +
        `Devolverlo a la cola lo subiría por segunda vez y duplicaría el movimiento de inventario. ` +
        `Si el documento del ERP está mal, anulalo allá primero.`,
    );
  }
  if (existe) {
    return { estado: "forzada", sello: `FORZADO: vuelve a la cola con ${nombre} ya en SIESA`, doc: null };
  }
  return { estado: "confirmada", sello: `verificado en SIESA: ${nombre} no está`, doc: null };
}

/**
 * Cierra un envío trabado con lo que una persona vio en SIESA.
 *
 * Aplica a los dos estados que quedan esperando a un humano:
 *   · "incierto" → SIESA no respondió y no se sabe si entró (sql/033).
 *   · "fallido"  → se agotaron los intentos. Muchos de estos terminan
 *     resolviéndose A MANO en SIESA, y hasta ahora la app no se enteraba: seguía
 *     mostrándolos en rojo, con un botón de "Forzar reintento" que los habría
 *     mandado OTRA VEZ y duplicado el movimiento. Marcarlos cierra esa puerta,
 *     porque "enviado" sí es terminal.
 *
 * Los dos caminos declaran algo sobre el ERP:
 *
 *   "enviado"    → el documento SÍ está en SIESA. Se marca enviado y no se manda
 *                  nada más. Es terminal, así que ya nadie lo vuelve a tocar.
 *   "reintentar" → NO está. Vuelve a "pendiente" y el cron lo retoma por el
 *                  camino normal.
 *
 * ── LA DECLARACIÓN SE CONTRASTA CONTRA SIESA (2026-09-04) ──
 * Antes se creía sin más, y las dos direcciones podían hacer daño:
 *
 *   · Un "enviado" sobre algo que NO está deja la mercancía en tránsito —fuera
 *     de la bodega origen y de la destino— y `enviado` es TERMINAL: el despacho
 *     desaparece de los tableros, el cron no lo levanta, nadie lo vuelve a ver.
 *     Es un hueco de inventario que se apaga solo.
 *   · Un "reintentar" sobre algo que SÍ está manda el documento de nuevo y
 *     DUPLICA el movimiento. Es el desastre del 19/08 servido a mano.
 *
 * Así que se le pregunta a SIESA y se exige que la realidad coincida con lo que
 * la persona dice haber visto. No es desconfianza: es que a las 6 de la mañana,
 * con veinte despachos en rojo, cualquiera se confunde de fila.
 *
 * `forzar` deja pasar igual — hay casos legítimos donde la consulta no ve el
 * documento (fuera de la ventana del SQL, o creado sin el uuid en las notas) —
 * pero queda escrito en el log que se cerró SIN verificar. La escapatoria existe;
 * silenciosa, no.
 *
 * Cuando la verificación encuentra el documento, se guarda su consecutivo en
 * `siesa_docto`. Antes quedaba en null y no había forma de saber, mirando la
 * base, con qué documento se había cerrado el despacho.
 *
 * No se toca `siesa_intentos`: el historial tiene que seguir mostrando que hubo
 * un envío sin respuesta. Borrar ese rastro es perder la única pista de por qué
 * un documento podría estar duplicado.
 *
 * @param {string} despachoId
 * @param {"enviado"|"reintentar"} resultado - lo que la persona verificó
 * @param {string} [quien] - correo de quien lo resolvió (queda como constancia)
 * @param {object} [opts]
 * @param {boolean} [opts.forzar] - cerrar aunque SIESA no confirme
 */
export async function resolverIncierto(despachoId, resultado, quien = null, { forzar = false } = {}) {
  const { data: despacho } = await supabase
    .from(TABLE)
    .select("id, siesa_estado, siesa_intentos, siesa_intentos_log")
    .eq("id", despachoId)
    .maybeSingle();

  if (!despacho) {
    const e = new Error("Despacho no encontrado");
    e.statusCode = 404;
    e.expose = true;
    throw e;
  }
  if (!["incierto", "fallido"].includes(despacho.siesa_estado)) {
    const e = new Error(
      `Este traslado no necesita resolverse a mano: su envío a SIESA está en ` +
        `"${despacho.siesa_estado}".`,
    );
    e.statusCode = 409;
    e.expose = true;
    throw e;
  }
  if (!["enviado", "reintentar"].includes(resultado)) {
    const e = new Error('resultado debe ser "enviado" o "reintentar"');
    e.statusCode = 400;
    e.expose = true;
    throw e;
  }

  const verificacion = await verificarDeclaracion(despachoId, resultado, forzar);

  const estado = resultado === "enviado" ? "enviado" : "pendiente";
  const firma = quien ? " — " + quien : "";
  const sello =
    resultado === "enviado"
      ? `Resuelto A MANO en SIESA (venia de "${despacho.siesa_estado}") · ${verificacion.sello}${firma}`
      : `Vuelve a la cola (venia de "${despacho.siesa_estado}") · ${verificacion.sello}${firma}`;

  const patch = {
    siesa_estado: estado,
    siesa_enviado_at: resultado === "enviado" ? new Date().toISOString() : null,
    siesa_error: null,
    siesa_intentos_log: anexarIntento(despacho, {
      n: Number(despacho.siesa_intentos) || 0,
      at: new Date().toISOString(),
      estado,
      fase: "resolucion-manual",
      verificacion: verificacion.estado,
      error: sello,
    }),
  };

  // El consecutivo que confirmó la verificación. Sin esto `siesa_docto` quedaba
  // en null y no había forma de saber, mirando la base, con qué documento del ERP
  // se cerró el despacho.
  if (resultado === "enviado" && verificacion.doc?.nro) {
    patch.siesa_docto = String(verificacion.doc.nro);
  }

  await marcar(despachoId, patch);

  console.log(
    `[requisicion] 🔎 despacho ${despachoId} resuelto a mano: ${resultado} ` +
      `(${verificacion.sello})${quien ? ` (${quien})` : ""}`,
  );
  return { estado, resultado, verificacion: verificacion.estado, docto: verificacion.doc?.nro ?? null };
}

/**
 * ¿Este despacho solo está ESPERANDO para mandar la entrada? Salida ya arriba y
 * anclada, nada falló: lo último que pasó fue la espera a que SIESA la deje lista.
 *
 * POR QUÉ EXISTE (2026-11-13). El tope de intentos protege contra insistir sobre
 * algo que falla, pero esperar no es fallar. Un despacho que agotó sus intentos
 * y se destrabó con `?forzar=1` (c7b5e4f4, Machado) subió la salida, entró en la
 * espera… y quedó ahí para siempre: la espera devuelve el contador a su valor
 * previo (7, ya por encima del tope), el cron solo levanta `intentos < tope` y
 * `enviarRequisicion` lo habría pasado a 'fallido' igual. Mercancía en tránsito
 * sin entrada y sin aviso a nadie.
 *
 * Exceptuarlo del tope no abre un bucle: la entrada se intenta UNA vez más; si
 * SIESA la rechaza, el contador ya está agotado y va a 'fallido' con el motivo.
 */
export function soloFaltaEntrada(despacho) {
  if (despacho?.siesa_estado !== "pendiente" || !despacho?.siesa_salida_at) return false;
  const log = Array.isArray(despacho.siesa_intentos_log) ? despacho.siesa_intentos_log : [];
  return log[log.length - 1]?.fase === "espera-entrada";
}

export async function enviarRequisicion(despachoOId, { forzar = false } = {}) {
  const id = typeof despachoOId === "string" ? despachoOId : despachoOId?.id;
  if (!id) return { estado: "omitido", motivo: "sin id" };

  // Defensa 2: un solo enviador a la vez para este despacho, entre instancias.
  const lock = lockDe(id);
  if (!(await tomarLock(lock, lockEnvioTtlS(), "envio-requisicion"))) {
    return { estado: "omitido", motivo: "otro envío en curso" };
  }
  // El presupuesto de tiempo corre desde acá: la lectura, la reserva y la consulta
  // `existeSalida` también gastan lock.
  const inicioEnvio = Date.now();

  try {
    // Releemos SIEMPRE de la BD: quien nos llamó pudo traer un objeto viejo, y
    // "ya se envió" es justo el dato que no podemos permitirnos leer desactualizado.
    const despacho = await DespachoModel.findById(id);
    if (!despacho) return { estado: "omitido", motivo: "no existe" };

    // Defensa 4: un resultado INCIERTO no se manda de nuevo por las buenas.
    //
    // El cron ya no lo levanta (solo toca "pendiente"), pero el botón de rescate
    // del panel sí llegaría hasta acá. Apretarlo sobre un incierto es justo la
    // acción que duplica: no sabemos si el envío anterior entró. Se exige `forzar`,
    // que en el panel corresponde a "ya verifiqué en SIESA y NO está".
    if (despacho.siesa_estado === "incierto" && !forzar) {
      return {
        estado: "omitido",
        motivo:
          "el envío anterior no respondió y no se sabe si entró. Verificá en SIESA " +
          "antes de reintentar: si la salida está, marcala como enviada.",
      };
    }

    // Defensa 1: 'enviado' es terminal.
    if (despacho.siesa_estado === "enviado") {
      return { estado: "omitido", motivo: "ya enviado" };
    }

    // El chequeo de config va DESPUÉS de leer el despacho (el centro de
    // operación depende del origen) y ANTES de contar el intento: una variable
    // de entorno que falta no es SIESA fallando, y reintentar no la va a crear.
    // Si consumiera intentos, un fin de semana de cron dejaría todo en 'fallido'
    // por algo que se arregla cargando una variable.
    const faltan = configFaltante(despacho.origen, despacho.destino);
    if (faltan.length) {
      const motivoCfg = `Configuración incompleta: falta ${faltan.join(", ")}`;
      await marcar(id, {
        siesa_estado: "pendiente",
        siesa_error: motivoCfg,
        siesa_intentos_log: anexarIntento(despacho, {
          n: Number(despacho.siesa_intentos) || 0,
          at: new Date().toISOString(),
          estado: "pendiente",
          fase: "config",
          error: motivoCfg,
        }),
      });
      console.error(`[requisicion] ⚠️ despacho ${id} sin enviar — falta ${faltan.join(", ")}`);
      return { estado: "pendiente", motivo: "config" };
    }

    const intentos = Number(despacho.siesa_intentos) || 0;
    if (intentos >= MAX_INTENTOS && !forzar && !soloFaltaEntrada(despacho)) {
      await marcar(id, { siesa_estado: "fallido" });
      return {
        estado: "fallido",
        motivo: `máximo de intentos alcanzado (${intentos}/${MAX_INTENTOS})`,
        agotado: true,
      };
    }

    // Defensa 3: la carrera se resuelve en la BD. Si otra instancia ya lo marcó
    // como enviado entre nuestro read y este update, no pisamos nada.
    const { data: reservado, error: errReserva } = await supabase
      .from(TABLE)
      .update({ siesa_intentos: intentos + 1 })
      .eq("id", id)
      .neq("siesa_estado", "enviado")
      .select("id")
      .maybeSingle();

    if (errReserva) throw new Error(`No se pudo reservar el envío: ${errReserva.message}`);
    if (!reservado) return { estado: "omitido", motivo: "ya enviado (carrera)" };

    try {
      const r = await enviarTransito(despacho, inicioEnvio);
      const ahora = new Date().toISOString();

      if (r.vacio) {
        // Despacho sin nada recolectado: no hay transferencia que crear.
        await marcar(id, {
          siesa_estado: "enviado",
          siesa_error: null,
          siesa_enviado_at: ahora,
          siesa_docto: null,
          siesa_intentos_log: anexarIntento(despacho, {
            n: intentos + 1,
            at: ahora,
            estado: "enviado",
            fase: "vacio",
            resultado: "sin ítems recolectados",
          }),
        });
        return { estado: "enviado", motivo: "sin ítems recolectados" };
      }

      if (r.esperandoEntrada) {
        // La salida ya está en SIESA y anclada; falta que el ERP la deje lista.
        // Vuelve a la cola y el cron la retoma. NO se marca error: no hubo
        // ninguno, y pintarlo en rojo mandaría a alguien a revisar algo sano.
        //
        // `siesa_intentos` se DEVUELVE al valor previo. La reserva de arriba lo
        // subió para ganar la carrera contra otra instancia, pero esperar no es
        // un intento fallido: si consumiera cupo, cinco esperas dejarían el
        // despacho en 'fallido' sin que nada hubiera salido mal.
        const min = Math.ceil(r.faltanMs / 60_000);
        await marcar(id, {
          siesa_intentos: intentos,
          siesa_estado: "pendiente",
          siesa_salida_docto: r.salidaDocto || null,
          siesa_salida_respuesta: r.salidaRespuesta || null,
          siesa_error: `Salida en SIESA. La entrada se manda en ~${min} min, cuando el ERP la tenga lista.`,
          siesa_intentos_log: anexarIntento(despacho, {
            n: intentos + 1,
            at: ahora,
            estado: "pendiente",
            fase: "espera-entrada",
            resultado: `esperando ${min} min para mandar la entrada`,
            salida_docto: r.salidaDocto || null,
            ...omitidosLog(despacho),
          }),
        });
        console.log(
          `[requisicion] ⏳ despacho ${id}: salida arriba (docto ${
            r.salidaDocto || "s/n"
          }). La entrada espera ~${min} min a que SIESA la deje lista.`,
        );
        return { estado: "pendiente", esperandoEntrada: true, faltanMs: r.faltanMs };
      }

      if (r.soloSalida) {
        // MODO SOLO SALIDA — terminal apenas SIESA acepta la salida. `siesa_docto`
        // toma el consecutivo de la SALIDA (no hay entrada que cierre el par), y
        // `siesa_salida_respuesta` deja la constancia cruda de la subida.
        await marcar(id, {
          siesa_estado: "enviado",
          siesa_error: null,
          siesa_docto: r.salidaDocto || null,
          siesa_enviado_at: ahora,
          siesa_payload: r.payload || null,
          siesa_salida_respuesta: r.salidaRespuesta || null,
          siesa_intentos_log: anexarIntento(despacho, {
            n: intentos + 1,
            at: ahora,
            estado: "enviado",
            fase: "salida",
            resultado: "solo salida",
            salida_docto: r.salidaDocto || null,
            ajuste: ajusteDelIntento(despacho),
          ...ajusteEntradaLog(despacho),
            ...omitidosLog(despacho),
          }),
        });
        console.log(
          `[requisicion] ✅ despacho ${id}: SOLO SALIDA enviada (docto ${
            r.salidaDocto || "SIN CONSECUTIVO LEÍDO"
          }). Entrada pausada.`,
        );
        return { estado: "enviado", soloSalida: true };
      }

      // `siesa_docto` = docto de la ENTRADA (cierra el par). El de la salida ya
      // quedó en `siesa_salida_docto` cuando se importó. `siesa_payload` lleva los
      // dos documentos { salida, entrada } para poder auditar el par completo.
      await marcar(id, {
        siesa_estado: "enviado",
        siesa_error: null,
        siesa_docto: r.docto || null,
        siesa_entrada_externa: Boolean(r.entradaExterna),
        siesa_enviado_at: ahora,
        siesa_payload: r.payload || null,
        siesa_salida_respuesta: r.salidaRespuesta || null,
        siesa_intentos_log: anexarIntento(despacho, {
          n: intentos + 1,
          at: ahora,
          estado: "enviado",
          fase: "entrada",
          // "adoptada" = la entrada ya existía en SIESA y este backend NO la creó.
          resultado: r.entradaExterna ? "entrada adoptada" : "completo",
          salida_docto: r.salidaDocto || null,
          entrada_docto: r.docto || null,
          ajuste: ajusteDelIntento(despacho),
          ...ajusteEntradaLog(despacho),
          ...omitidosLog(despacho),
        }),
      });
      console.log(
        `[requisicion] ✅ despacho ${id} en tránsito completo (salida ${
          r.salidaDocto || "s/n"
        } → entrada ${r.docto || "s/n"}${r.entradaExterna ? ", adoptada de SIESA" : ""})`,
      );
      return { estado: "enviado", entradaExterna: Boolean(r.entradaExterna) };
    } catch (err) {
      const esConfig = err instanceof ConfigSiesaError;
      // Un plano que no se puede armar (PayloadSiesaError: ej. UND con decimales)
      // da lo mismo en cada pasada del cron: va a `fallido` de una, con el motivo
      // a la vista, en vez de quemar los reintentos esperando que se arregle solo.
      const agotado = intentos + 1 >= MAX_INTENTOS || err?.noReintentable === true;
      // SIN RESPUESTA ⇒ "incierto", y ahí se FRENA. El cron solo levanta
      // "pendiente", así que este no se reintenta solo: espera a que alguien mire
      // en SIESA y decida (ver sql/033). Es la política que este módulo ya
      // declaraba en su encabezado — "preferimos parar y avisar antes que insistir
      // a ciegas" — y que hasta ahora no estaba implementada.
      //
      // Config incompleta no consume el cupo de reintentos: no es SIESA fallando.
      const estado = esConfig
        ? "pendiente"
        : sinRespuesta(err)
          ? "incierto"
          : agotado
            ? "fallido"
            : "pendiente";
      const msg = String(err.message).slice(0, 1000);

      // Las exclusiones automáticas de ESTE intento solo valen si la salida entró.
      // Con 'incierto' se conservan: SIESA puede tener el documento sin esos ítems.
      if (estado !== "incierto") await revertirOmitidosAuto(despacho);

      await marcar(id, {
        siesa_estado: estado,
        siesa_error: msg,
        siesa_intentos_log: anexarIntento(despacho, {
          n: intentos + 1,
          at: new Date().toISOString(),
          estado,
          fase: err.fase || "envio",
          error: msg,
          http_status: err.httpStatus ?? null,
          ajuste: ajusteDelIntento(despacho),
          ...ajusteEntradaLog(despacho),
          ...omitidosLog(despacho),
        }),
      });
      if (estado === "incierto") {
        console.error(
          `[requisicion] ⚠️ despacho ${id}: SIESA no respondió (${err.message}). ` +
            "NO se reintenta solo — hay que verificar en SIESA si la salida entró.",
        );
      } else {
        console.error(
          `[requisicion] ❌ despacho ${id} intento ${intentos + 1}/${MAX_INTENTOS}: ${err.message}`,
        );
      }
      // `siesaData` viaja en el retorno (no se persiste) para que el correo de error
      // pueda mostrar el JSON crudo del rechazo. Puede venir undefined: un timeout
      // o un fallo de red no tiene respuesta que adjuntar.
      return {
        estado,
        motivo: err.message,
        siesaData: err.siesaData,
        httpStatus: err.httpStatus,
      };
    }
  } finally {
    await liberarLock(lock);
  }
}

/**
 * Reintenta las requisiciones que quedaron pendientes. Lo llama el cron.
 * Solo toca 'pendiente': 'fallido' agotó sus intentos y necesita que alguien
 * mire qué pasó — insistir solo sería ruido.
 *
 * @param {number} limite - cuántas procesar por corrida
 */
export async function reintentarPendientes(limite = 20, { ahora = Date.now } = {}) {
  const { data, error } = await supabase
    .from(TABLE)
    .select("id")
    .eq("siesa_estado", "pendiente")
    // Con la salida ya anclada entra aunque haya agotado intentos: puede estar
    // solo esperando para mandar la entrada (ver soloFaltaEntrada). Si no está
    // esperando, `enviarRequisicion` lo frena igual por el tope.
    .or(`siesa_intentos.lt.${MAX_INTENTOS},siesa_salida_at.not.is.null`)
    .order("updated_at", { ascending: true })
    .limit(limite);

  if (error) throw new Error(`Error al listar requisiciones pendientes: ${error.message}`);
  if (!data?.length) return { procesados: 0, enviados: 0, omitidosPorTiempo: 0, resultados: [] };

  // En SERIE, no en paralelo: SIESA ya nos tiró deadlocks por concurrencia con
  // el snapshot, y acá cada request ESCRIBE. No hay ningún apuro que justifique
  // el riesgo — son 20 documentos, no 77 páginas.
  //
  // Presupuesto de la corrida: Vercel corta la función a ~300 s y un envío puede
  // tardar hasta `presupuestoEnvioMs()`. Pasado `cronInicioMaxMs()` no se INICIA
  // otro: los que faltan siguen 'pendiente' y los toma la corrida siguiente.
  const inicioCorrida = ahora();
  const resultados = [];
  let omitidosPorTiempo = 0;
  for (const { id } of data) {
    // El primer envío de la corrida siempre arranca; los demás, solo si caben (ver cronInicioMaxMs).
    if (resultados.length > 0 && ahora() - inicioCorrida > cronInicioMaxMs()) {
      omitidosPorTiempo += 1;
      continue;
    }
    resultados.push({ id, ...(await enviarRequisicion(id)) });
  }

  const enviados = resultados.filter((r) => r.estado === "enviado").length;
  console.log(
    `[requisicion] reintento: ${enviados}/${resultados.length} enviados` +
      (omitidosPorTiempo ? ` (${omitidosPorTiempo} quedan para la próxima corrida por tiempo)` : ""),
  );
  return { procesados: resultados.length, enviados, omitidosPorTiempo, resultados };
}

/* =============================================
   BARRIDO DE INCIERTOS — destrabar solo lo que se puede COMPROBAR

   El estado 'incierto' (sql/033) frena en seco cuando SIESA no contesta, y hace
   bien: un timeout puede haber movido inventario. Pero frenar no es lo mismo que
   quedarse quieto para siempre, y hasta ahora era lo mismo — el cron solo levanta
   'pendiente', así que un incierto esperaba a que una persona lo mirara.

   El 09/09/2026 eso costó 1 h 40 y una entrada digitada a mano: el despacho
   5f4ed946 dio timeout en la fase SALIDA, la salida SÍ había entrado (CTS 4808),
   y la respuesta estaba a UNA lectura del ERP de distancia.

   LO QUE HACE: le pregunta a SIESA qué documentos existen de verdad y actúa solo
   cuando la respuesta es inequívoca.

     entrada en el ERP  → el par está cerrado. Se marca 'enviado' y listo.
     solo la salida     → se ANCLA la salida y vuelve a 'pendiente' para que el
                          cron cree la entrada. Anclar solo puede IMPEDIR envíos,
                          nunca provocarlos: `enviarTransito` mira `siesa_salida_at`
                          y salta la salida. Por eso esta rama es estrictamente
                          más segura que dejarlo parado.
     nada en el ERP     → NO se toca. Acá "no veo el documento" tendría que
                          autorizar un envío, y esa es la dirección en la que
                          equivocarse cuesta un movimiento duplicado que hay que
                          ir a pedirle a SIESA que borre. Queda para una persona,
                          salvo que se prenda SIESA_INCIERTO_AUTO_REINTENTO.
     salida duplicada   → tampoco se toca: hay que elegir un consecutivo para que
                          la entrada lo referencie y eso no se adivina.

   LA GRACIA existe porque la carrera es real: el timeout se corta (120 s por defecto) y
   SIESA puede seguir grabando después. Leer el ERP demasiado pronto devolvería
   "no está" sobre algo que está por estar. Se espera antes de mirar.
   ============================================= */

/** Cuánto se espera antes de creerle a una lectura del ERP. */
const GRACIA_INCIERTO_MS = Number(process.env.SIESA_INCIERTO_GRACIA_MS) || 5 * 60_000;

/**
 * ¿Reintentar el envío completo cuando el ERP no tiene NADA de este despacho?
 *
 * Apagado por default, a propósito. Todas las demás lecturas de este módulo usan
 * el ERP para FRENAR un envío; ésta sería la única que lo autoriza, y el apareo
 * cuelga del uuid en las notas del documento: si alguien las edita, el documento
 * queda invisible y "no está" se vuelve mentira. Prenderlo es una decisión de
 * operación, no un default.
 */
function autoReintentoSinRastro() {
  return ["1", "true", "on", "si", "sí"].includes(
    String(process.env.SIESA_INCIERTO_AUTO_REINTENTO || "").trim().toLowerCase(),
  );
}

/**
 * Desde cuándo está incierto este despacho, en ms epoch.
 *
 * Se lee del log de intentos y no de `updated_at`: `updated_at` se mueve con
 * cualquier escritura (el barrido mismo lo movería) y entonces la gracia nunca
 * se cumpliría. El log dice cuándo pasó lo que importa.
 */
function inciertoDesde(despacho) {
  const log = Array.isArray(despacho.siesa_intentos_log) ? despacho.siesa_intentos_log : [];
  const i = indiceDelIncierto(log);
  const t = Date.parse((i >= 0 ? log[i]?.at : null) || despacho.updated_at || "");
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Índice del ENVÍO que quedó incierto — el que se cortó de verdad, no las pasadas
 * del barrido.
 *
 * La distinción no es cosmética. `trabar` también anexa una entrada en 'incierto'
 * (el despacho sigue incierto, y el log tiene que decirlo), así que anclarse en
 * "la última incierta" haría dos cosas mal: la gracia se recontaría desde cada
 * barrido en vez de desde el timeout real, y la marca de "ya avisé" quedaría
 * fuera de la ventana en la corrida siguiente — o sea, un correo cada 10 minutos
 * para siempre. Se ancla en el envío, que es el hecho que empezó todo.
 */
function indiceDelIncierto(log) {
  for (let i = log.length - 1; i >= 0; i -= 1) {
    if (log[i]?.estado === "incierto" && log[i]?.fase !== "auto-incierto") return i;
  }
  return -1;
}

/**
 * ¿Ya se avisó por correo que este despacho quedó trabado?
 *
 * Solo cuenta lo que pasó DESPUÉS del último incierto: un despacho que se
 * destrabó y volvió a caer merece un aviso nuevo. Sin este corte, el segundo
 * incidente sería silencioso.
 *
 * Sirve para no mandar el mismo correo cada 10 minutos, que es la forma más
 * rápida de que la gente le ponga una regla de archivado a los avisos.
 */
function avisadoDesdeElIncierto(despacho) {
  const log = Array.isArray(despacho.siesa_intentos_log) ? despacho.siesa_intentos_log : [];
  const i = indiceDelIncierto(log);
  return log.slice(i < 0 ? 0 : i).some((e) => e?.fase === "auto-incierto" && e?.aviso === true);
}

/**
 * Qué dice el ERP sobre este despacho. Es la única fuente que vale acá.
 *
 * El orden de las preguntas no es casual: la ENTRADA primero, porque si está, el
 * par está cerrado y nada más importa. `existeSalida` antes que `buscarSalida`
 * por la distinción de siempre — la primera contesta "¿se mandó?" y la segunda
 * "¿cuál referencio?", y con duplicados la segunda devuelve null.
 *
 * Las tres consultas comparten el mismo cache: cuestan UNA llamada a Connekta
 * para todo el barrido, no una por despacho.
 *
 * @returns {Promise<{accion:string, salida?:object, entrada?:object}>}
 */
async function clasificarIncierto(despachoId, opts) {
  // `opts.refrescar` va SOLO en la primera pregunta del barrido: releer el ERP
  // deja el cache caliente para todos los demás despachos de la corrida. Las
  // consultas de abajo lo aprovechan, así que el barrido entero cuesta UNA
  // llamada a Connekta, no una por despacho — y Connekta permite unas diez por
  // ventana, compartidas con el resto del backend.
  const entrada = await buscarEntrada(despachoId, opts);
  if (entrada) {
    // Si la entrada está, la salida también (la entrada la referencia). Se busca
    // igual para poder anclarla: cerrar sin ella deja una fila que afirma una
    // entrada sin salida registrada, y eso miente en una auditoría.
    const salida = await buscarSalida(despachoId);
    return { accion: "cerrar", entrada, salida };
  }

  if (!(await existeSalida(despachoId))) return { accion: "sin-rastro" };

  const salida = await buscarSalida(despachoId);
  if (!salida) return { accion: "salida-duplicada" };

  return { accion: "continuar", salida };
}

/**
 * Barre los despachos en 'incierto' y destraba los que el ERP permite destrabar.
 *
 * Lo llama el cron, DESPUÉS de `reintentarPendientes`: lo que este barrido pasa a
 * 'pendiente' lo toma la corrida siguiente. Es a propósito — mandarlo en la misma
 * pasada gastaría dos intentos del cupo en un segundo, y esperar 10 minutos no le
 * hace daño a nadie comparado con la hora y media que costaba antes.
 *
 * Nunca lanza por un despacho: uno que no se puede leer no puede frenar al resto.
 *
 * @param {number} limite - cuántos mirar por corrida
 */
export async function resolverInciertosAutomaticamente(limite = 10) {
  const vacio = { procesados: 0, resueltos: 0, encolados: 0, trabados: 0, resultados: [] };

  // Sin consulta no hay nada que preguntar, y sin preguntar no se toca nada.
  // El correo del timeout ya salió; esto queda para una persona.
  if (!consultaConfigurada()) {
    return { ...vacio, motivo: "falta SIESA_CONSULTA_TRANSITO" };
  }

  const { data, error } = await supabase
    .from(TABLE)
    .select("id, origen, destino, siesa_estado, siesa_error, siesa_intentos, siesa_intentos_log, siesa_salida_at, siesa_salida_docto, updated_at")
    .eq("siesa_estado", "incierto")
    .order("updated_at", { ascending: true })
    .limit(limite);

  if (error) throw new Error(`Error al listar requisiciones inciertas: ${error.message}`);
  if (!data?.length) return vacio;

  const ahora = Date.now();
  const resultados = [];
  let primera = true;

  for (const despacho of data) {
    const esperando = ahora - inciertoDesde(despacho);
    if (esperando < GRACIA_INCIERTO_MS) {
      resultados.push({ id: despacho.id, accion: "en-gracia" });
      continue;
    }

    try {
      // La primera relee el ERP; las demás usan ese mismo cache.
      resultados.push({ id: despacho.id, ...(await aplicarIncierto(despacho, { refrescar: primera })) });
      primera = false;
    } catch (e) {
      console.error(`[requisicion] barrido: falló el despacho ${despacho.id} — ${e.message}`);
      resultados.push({ id: despacho.id, accion: "error", motivo: e.message });

      // SI FALLA LA PRIMERA, SE CORTA. Acá lo único que lanza es la lectura del
      // ERP (`marcar` no lanza, loguea), y con el cache frío las demás van a
      // fallar igual. Seguir sería gastar llamadas de Connekta para juntar el
      // mismo error diez veces. Se vuelve a intentar en la corrida siguiente.
      if (primera) return { ...vacio, resultados, motivo: `no se pudo leer SIESA: ${e.message}` };
    }
  }

  const cuenta = (a) => resultados.filter((r) => r.accion === a).length;
  const resumen = {
    procesados: resultados.length,
    resueltos: cuenta("cerrar"),
    encolados: cuenta("continuar") + cuenta("sin-rastro-reencolado"),
    trabados: cuenta("sin-rastro") + cuenta("salida-duplicada"),
    resultados,
  };
  if (resumen.procesados) {
    console.log(
      `[requisicion] barrido de inciertos: ${resumen.procesados} mirados · ` +
        `${resumen.resueltos} cerrados · ${resumen.encolados} devueltos a la cola · ` +
        `${resumen.trabados} necesitan una persona`,
    );
  }
  return resumen;
}

/**
 * Aplica la decisión sobre UN despacho incierto. Separado del barrido para que
 * cada rama se lea sola y se pueda probar sola.
 *
 * @param {object} despacho - fila leída por el barrido (trae `siesa_intentos_log`)
 */
async function aplicarIncierto(despacho, opts) {
  const { accion, salida, entrada } = await clasificarIncierto(despacho.id, opts);
  const at = new Date().toISOString();
  const n = Number(despacho.siesa_intentos) || 0;

  // Anclar la salida cuando el ERP la muestra. Va en las dos ramas que la ven, y
  // se escribe SIEMPRE que falte: es el dato que impide que se vuelva a mandar.
  const anclaSalida = {};
  if (salida) {
    if (!despacho.siesa_salida_at) anclaSalida.siesa_salida_at = at;
    if (!despacho.siesa_salida_docto) anclaSalida.siesa_salida_docto = salida.nro;
  }

  if (accion === "cerrar") {
    await marcar(despacho.id, {
      ...anclaSalida,
      siesa_estado: "enviado",
      siesa_docto: entrada.nro,
      siesa_error: null,
      siesa_enviado_at: at,
      siesa_intentos_log: anexarIntento(despacho, {
        n,
        at,
        estado: "enviado",
        fase: "auto-incierto",
        resultado: "par cerrado en el ERP",
        salida_docto: salida?.nro || despacho.siesa_salida_docto || null,
        entrada_docto: entrada.nro,
      }),
    });
    console.log(
      `[requisicion] ✅ despacho ${despacho.id}: incierto resuelto solo — el par ya estaba en ` +
        `SIESA (salida ${salida?.nro || "s/n"} → entrada ${entrada.nro}).`,
    );
    await avisar(despacho, {
      situacion: "resuelto",
      detalle: `Verificado contra el ERP: el par ya estaba completo (CTS ${salida?.nro || "s/n"} → CTE ${entrada.nro}).`,
      salidaDocto: salida?.nro,
      entradaDocto: entrada.nro,
    });
    return { accion, entradaDocto: entrada.nro };
  }

  if (accion === "continuar") {
    const motivo =
      `La salida ${salida.nro} está en SIESA: el envío sí había entrado. ` +
      `Vuelve a la cola solo para crear la entrada.`;
    await marcar(despacho.id, {
      ...anclaSalida,
      siesa_estado: "pendiente",
      siesa_error: motivo,
      siesa_intentos_log: anexarIntento(despacho, {
        n,
        at,
        estado: "pendiente",
        fase: "auto-incierto",
        resultado: "salida confirmada en el ERP — falta la entrada",
        salida_docto: salida.nro,
      }),
    });
    console.log(
      `[requisicion] ↪️ despacho ${despacho.id}: incierto destrabado — salida ${salida.nro} ` +
        `confirmada y anclada. Vuelve a 'pendiente' para la entrada.`,
    );
    await avisar(despacho, { situacion: "continua", detalle: motivo, salidaDocto: salida.nro });
    return { accion, salidaDocto: salida.nro };
  }

  if (accion === "salida-duplicada") {
    const motivo =
      "SIESA tiene MÁS DE UNA salida de este despacho. No se elige ninguna para que la " +
      "entrada la referencie: hay que borrar las sobrantes en el ERP y después resolverlo " +
      "desde el panel.";
    return trabar(despacho, motivo, n, at, accion);
  }

  // sin-rastro: el ERP no tiene nada de este despacho.
  if (autoReintentoSinRastro()) {
    const motivo =
      "El ERP no tiene ningún documento de este despacho, así que el envío no llegó. " +
      "Vuelve a la cola (SIESA_INCIERTO_AUTO_REINTENTO está prendido).";
    await marcar(despacho.id, {
      siesa_estado: "pendiente",
      siesa_error: motivo,
      siesa_intentos_log: anexarIntento(despacho, {
        n,
        at,
        estado: "pendiente",
        fase: "auto-incierto",
        resultado: "sin rastro en el ERP — reencolado por configuración",
      }),
    });
    console.warn(`[requisicion] ↪️ despacho ${despacho.id}: sin rastro en SIESA, reencolado.`);
    return { accion: "sin-rastro-reencolado" };
  }

  const motivo =
    "El ERP no muestra ni la salida ni la entrada de este despacho. Puede ser que el envío " +
    "nunca llegó, o que el documento exista con las notas editadas y ya no se lo pueda aparear. " +
    "No se reintenta solo porque equivocarse acá duplica un movimiento de inventario.";
  return trabar(despacho, motivo, n, at, accion);
}

/** Deja el despacho en 'incierto' y avisa UNA vez. */
async function trabar(despacho, motivo, n, at, accion) {
  const avisa = !avisadoDesdeElIncierto(despacho);

  await marcar(despacho.id, {
    siesa_error: motivo,
    siesa_intentos_log: anexarIntento(despacho, {
      n,
      at,
      estado: "incierto",
      fase: "auto-incierto",
      resultado: accion,
      error: motivo,
      aviso: avisa,
    }),
  });
  console.warn(`[requisicion] ⚠️ despacho ${despacho.id}: incierto sin resolver — ${motivo}`);

  if (avisa) await avisar(despacho, { situacion: "trabado", detalle: motivo });
  return { accion, motivo };
}

/**
 * Correo best-effort: que falle el SMTP no puede tumbar el barrido. Si salió,
 * queda anotado (sql/052) para que el resumen de las 23:00 no lo repita.
 */
async function avisar(despacho, payload) {
  try {
    const res = await enviarInciertoSiesa(despacho, payload);
    if (res?.success) {
      await marcar(despacho.id, { siesa_avisado_at: new Date().toISOString() });
    }
  } catch (e) {
    console.error(`[requisicion] aviso de incierto no salió (${despacho.id}): ${e.message}`);
  }
}

/**
 * Resumen para el panel/monitor: cuántas hay en cada estado y si la config está
 * completa para CADA sede origen. Reportar solo el global escondería el caso
 * real: el C.O. cargado para una sede y faltando para otra.
 */
export async function estadoRequisiciones() {
  const { data, error } = await supabase
    .from(TABLE)
    .select("id, origen, destino, siesa_estado, siesa_intentos, siesa_error, siesa_docto")
    .not("siesa_estado", "is", null);

  if (error) throw new Error(`Error al leer estado de requisiciones: ${error.message}`);

  const conteo = { pendiente: 0, enviado: 0, fallido: 0 };
  for (const r of data || []) {
    if (conteo[r.siesa_estado] != null) conteo[r.siesa_estado] += 1;
  }

  // El PORQUÉ de cada una que no llegó. Sin esto hay que ir a bucear a los logs
  // de Vercel para enterarse de algo que el sistema ya sabe — y una cola que
  // cuesta mirar es una cola que nadie mira.
  const problemas = (data || [])
    .filter((r) => r.siesa_estado !== "enviado")
    .map((r) => ({
      id: r.id,
      ruta: `${r.origen} → ${r.destino}`,
      estado: r.siesa_estado,
      intentos: r.siesa_intentos,
      error: r.siesa_error,
    }));

  const origenes = [...new Set(Object.values(FLUJOS).map((f) => f.origen))];
  const config = {};
  for (const sede of origenes) {
    const faltan = configFaltante(sede);
    config[sede] = faltan.length ? { listo: false, falta: faltan } : { listo: true };
  }

  // `problemas` se armaba y se descartaba: el estado reportaba "3 pendientes"
  // sin decir POR QUÉ, y el porqué solo estaba en los logs de Vercel.
  return {
    ...conteo,
    problemas,
    config,
    listoParaEnviar: origenes.every((s) => config[s].listo),
  };
}
