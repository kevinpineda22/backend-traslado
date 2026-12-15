import axios from "axios";
import "dotenv/config";
import { ejecutarConsulta } from "../config/connekta.js";
import { resolverCO, fechaSiesa, fechaForzadaSiesa, unidadSiesa } from "./siesaRequisicion.service.js";
import { sandboxOn } from "../config/sandbox.js";
import { AJUSTE_TIMEOUT_MS } from "../config/siesaTiempos.js";

/* =============================================
   Ajuste de inventario a SIESA (/conectoresimportar, conector 250295
   AJUSTE_DESARROLLO_REQUISICIONES → registro tipo 450, clase 61 / concepto 601:
   ENTRADA de inventario)

   POR QUÉ EXISTE ESTE MÓDULO
   ─────────────────────────
   La requisición de traslado (siesaRequisicion.service, conector 249486) entra a
   SIESA CONTABILIZADA y valida que la BODEGA DE SALIDA tenga existencias. Si el
   ítem está en cero, SIESA rechaza con un registro tipo 470:

     "Movto Inventario: Item sin cantidad disponible Faltante Inv.: -9.000000"

   En AMBIENTE DE DESARROLLO la decisión de negocio es: insertar esas unidades con
   un ajuste de entrada y reintentar el traslado. Este módulo arma y manda ESE
   ajuste. Igual que la requisición, ESCRIBE EN EL ERP: si se dispara dos veces,
   inserta stock fantasma por duplicado. La idempotencia NO vive acá — vive en el
   estado `siesa_ajuste_estado` de la BD (migración 009, requisicion.service).

   ⚠️  Este es un write al ERP que FABRICA inventario. Está detrás de un flag
   (`SIESA_AJUSTE_AUTO`) apagado por defecto: sin él, nada se dispara.

   ── Lo que el conector trae horneado (spec del registro 450, clase 61) ──
   Solo viajan los campos VARIABLES; los fijos viven en la definición del conector:
     f350_id_clase_docto = 61  → Entrada
     f450_id_concepto    = 601 → Entrada
     f350_ind_estado     = 1   → Aprobado/Contabilizado (mueve inventario al instante)
     F_CIA               = 001
     F_CONSEC_AUTO_REG   = 1   → el consecutivo lo asigna SIESA

   ── De dónde sale cada valor variable ──
     FECHA_DOCTO      siesa_fecha_documento si el despacho la tiene; si no, fechaSiesa() en hora Colombia (AAAAMMDD)
     BODEGA           origen del despacho (donde insertamos el stock)
     C.O MOVIMIENTO   resolverCO(origen)
     ITEM / CANTIDAD  del faltante que reportó SIESA (registro 470)
     COSTO_PROMEDIO   consulta `merkahorro_costo_promedio_dev` → CostoPromInst
     UNIDAD_NEGOCIO   FIJA en 001 (confirmado con contabilidad, 2026-08-04)

   ── POR QUÉ LA U.N. YA NO SALE DE LA CONSULTA DE COSTO ──
   Salía del `IdInstalacion` de la fila de MAYOR costo, y eso estaba mal de raíz:
   `IdInstalacion` NO es una unidad de negocio, es el centro de operación de una
   sede (001 Copacabana, 002 Villahermosa, 003 Girardota Parque, 004 Llano,
   006 Vegas, 007 Barbosa, 008 San Juan — los mismos de CENTROS_OPERACION).

   Como se elegía por costo máximo, un ajuste que entraba en Girardota Parque
   podía declarar la U.N. de Barbosa porque esa sede tenía el promedio 40 centavos
   más alto. SIESA lo rechazaba con "60504-La unidad de negocio no existe".
   Medido sobre la consulta real: 4.369 de 21.862 ítems (20%) mandaban una U.N.
   inválida.

   El costo SÍ sigue saliendo del máximo entre instalaciones (valuación
   conservadora); lo que se rompió es el acople entre las dos cosas. El costo es
   una valuación, la U.N. es una dimensión contable: no tienen por qué viajar
   juntas, y hacerlo fue el error.

   Config (.env):
     SIESA_AJUSTE_AUTO            "1" para habilitar el disparo automático
     SIESA_AJUSTE_ID_DOCUMENTO    default 250295
     SIESA_AJUSTE_NOMBRE_DOCUMENTO default AJUSTE_DESARROLLO_REQUISICIONES
     SIESA_AJUSTE_ID_SISTEMA      default 1 (cae a SIESA_IMPORTAR_ID_SISTEMA)
     SIESA_AJUSTE_UNIDAD_MEDIDA   default UND
     SIESA_AJUSTE_UNIDAD_NEGOCIO  override; el default 001 ya es el valor correcto
     SIESA_AJUSTE_CONSULTA_COSTO  default merkahorro_costo_promedio_dev
     SIESA_AJUSTE_PARAM_ITEM      default v121_id_item (parámetro de la consulta)
     SIESA_AJUSTE_COSTO_DEFAULT   costo de respaldo si la consulta no trae el ítem
     SIESA_AJUSTE_COSTO_MAX_PAGINAS tope de páginas del pull de costo (default 300)
     SIESA_AJUSTE_COSTO_TOLERAR_PARCIAL  "1" para seguir con un pull de costo
                                  incompleto (acepta valuar con el costo por
                                  defecto). Apagada por defecto — ver el guard
                                  de completitud en cargarMapaCostos.
     (reusa CONNEKTA_ID_COMPANIA / CONNI_KEY / CONNI_TOKEN / SIESA_IMPORTAR_URL)
   ============================================= */

const cfg = {
  url: () =>
    process.env.SIESA_IMPORTAR_URL ||
    "https://servicios.siesacloud.com/api/siesa/v3.1/conectoresimportar",
  idCompania: () => process.env.CONNEKTA_ID_COMPANIA || "7375",
  idSistema: () =>
    process.env.SIESA_AJUSTE_ID_SISTEMA || process.env.SIESA_IMPORTAR_ID_SISTEMA || "1",
  idDocumento: () => process.env.SIESA_AJUSTE_ID_DOCUMENTO || "250295",
  nombreDocumento: () =>
    process.env.SIESA_AJUSTE_NOMBRE_DOCUMENTO || "AJUSTE_DESARROLLO_REQUISICIONES",
  key: () => process.env.CONNEKTA_KEY || process.env.CONNI_KEY || "",
  token: () => process.env.CONNEKTA_TOKEN || process.env.CONNI_TOKEN || "",
  unidadMedida: () => process.env.SIESA_AJUSTE_UNIDAD_MEDIDA || "UND",
  // Default 001, no cadena vacía: si mañana la env var no queda atada a un
  // deployment, el ajuste tiene que seguir mandando la U.N. correcta en vez de
  // volver silenciosamente a derivarla mal. Una config faltante no debe poder
  // resucitar el bug.
  unidadNegocio: () => String(process.env.SIESA_AJUSTE_UNIDAD_NEGOCIO || "001").trim(),
  consultaCosto: () =>
    process.env.SIESA_AJUSTE_CONSULTA_COSTO || "merkahorro_costo_promedio_dev",
  paramItem: () => process.env.SIESA_AJUSTE_PARAM_ITEM || "v121_id_item",
  costoDefault: () => {
    const v = process.env.SIESA_AJUSTE_COSTO_DEFAULT;
    return v == null || v === "" ? null : Number(v);
  },
};

/**
 * ¿Está habilitado el ajuste automático? Apagado por defecto — este es un write
 * que fabrica inventario, no se prende solo por mergear código.
 */
export function ajusteAutoHabilitado() {
  return ["1", "true", "on", "si", "sí"].includes(
    String(process.env.SIESA_AJUSTE_AUTO || "").trim().toLowerCase(),
  );
}

/**
 * Estado de la config del ajuste, para diagnóstico read-only (GET /siesa/ajuste/estado).
 * Existe por la misma razón que /health/email: "la variable está cargada en Vercel"
 * NO es lo mismo que "el runtime la ve". `envAutoRaw` muestra EXACTAMENTE qué llega
 * a process.env — si es null, la env var no está atada a este deployment.
 * No expone secretos (keys/tokens quedan afuera).
 */
export function estadoAjusteConfig(sede = "PV001") {
  return {
    autoHabilitado: ajusteAutoHabilitado(),
    envAutoRaw: process.env.SIESA_AJUSTE_AUTO ?? null,
    idDocumento: cfg.idDocumento(),
    nombreDocumento: cfg.nombreDocumento(),
    idSistema: cfg.idSistema(),
    unidadMedida: cfg.unidadMedida(),
    // El valor EFECTIVO, no el crudo del env: lo que importa saber en producción
    // es qué U.N. va a viajar en el payload. `envRaw` en null significa que corre
    // con el default, que ya es el correcto.
    unidadNegocio: cfg.unidadNegocio(),
    envUnidadNegocioRaw: process.env.SIESA_AJUSTE_UNIDAD_NEGOCIO ?? null,
    consultaCosto: cfg.consultaCosto(),
    paramItem: cfg.paramItem(),
    configFalta: configAjusteFaltante(sede),
  };
}

const trim = (v) => String(v ?? "").trim();

/**
 * Clave canónica de ítem para cruzar el costo. La consulta de costo guarda el
 * `IdItem` SIN ceros a la izquierda ("15312") mientras que el faltante de SIESA
 * viene CON ceros ("0015312"). Normalizamos ambos lados sacando los ceros para que
 * crucen. (El código que se manda al conector sigue siendo el original con ceros.)
 */
const normItem = (v) => trim(v).replace(/^0+/, "") || "0";

/**
 * Probe read-only de la consulta de costo (para GET /siesa/ajuste/estado?probe=ITEM).
 * Usa el endpoint DINÁMICO (que es el correcto para esta consulta). Construye el
 * mapa completo y reporta el total, cuántos ítems quedaron y el dato del ítem
 * consultado. Es un SELECT: no escribe nada en el ERP.
 */
export async function probarConsultaCosto(item) {
  const codigo = trim(item);
  try {
    const cache = await refrescarMapaCostos();
    const costo = cache.mapa.get(normItem(codigo));

    return {
      ok: true,
      consulta: cfg.consultaCosto(),
      endpoint: "dinamica",
      totalRegistros: cache.total,
      paginasLeidas: cache.paginas,
      filasValidas: cache.filas,
      // Estos tres son el termómetro de la paginación: `filasDistintas` tiene que
      // dar igual a `totalRegistros`. Si da menos, hay filas que ninguna página
      // trajo, y `filasRepetidas` es cuántas vinieron dos veces tapando el faltante.
      filasTraidas: cache.crudas,
      filasDistintas: cache.unicas,
      filasRepetidas: cache.crudas - cache.unicas,
      lecturaParcial: Boolean(cache.parcial),
      itemsEnMapa: cache.mapa.size,
      item: codigo,
      claveNormalizada: normItem(codigo),
      // Se arma igual que en `getDatosItems` para que el probe muestre EXACTAMENTE
      // lo que se le va a mandar al conector, no una versión parecida.
      encontrado: costo == null ? null : { costo, unidadNegocio: cfg.unidadNegocio() },
    };
  } catch (e) {
    return {
      ok: false,
      consulta: cfg.consultaCosto(),
      endpoint: "dinamica",
      item: codigo,
      message: e.message,
    };
  }
}

/**
 * Detecta qué ítems rechazó SIESA por "sin cantidad disponible" y cuánto falta.
 *
 * SIESA devuelve un array de errores; cada faltante es un registro tipo 470 con:
 *   f_valor:  "Item:0005312Bodega:PV001"            (ítem + bodega, sin espacio)
 *   f_detalle:"...Item sin cantidad disponible Faltante Inv.: -9.000000..."
 *
 * Leemos el faltante DIRECTO del error (no lo recalculamos contra el stock en
 * vivo): es exactamente lo que SIESA dice que falta para que el traslado pase, y
 * viene de la misma verificación que rechazó — cualquier recálculo nuestro podría
 * discrepar por la caché de 60s del stock y quedar corto.
 *
 * @param {*} siesaData - cuerpo crudo de la respuesta de SIESA (err.siesaData)
 * @returns {{item:string, bodega:string, cantidad:number}[]} faltantes, deduplicados por ítem
 */
export function detectarFaltantes(siesaData) {
  // Primero intentamos la lectura estructurada (rápida y precisa).
  const estructurado = faltantesEstructurado(siesaData);
  if (estructurado.length) return estructurado;

  // Red de seguridad: SIESA envuelve el error de formas impredecibles
  // ({ codigo, detalle: [...] }, { Errores: [...] }, string, texto plano...). En
  // vez de perseguir cada forma, escaneamos el cuerpo ENTERO serializado: los
  // literales "Item:..Bodega:.." y "Faltante Inv.: -N" están SIEMPRE presentes,
  // sin importar el envoltorio. Si el estructurado ya encontró, este no corre.
  return faltantesDesdeTexto(aTexto(siesaData));
}

/**
 * Lectura estructurada del cuerpo de SIESA. Contempla array pelado, string JSON
 * (axios no lo parsea si el content-type no es application/json), y el envoltorio
 * `{ Errores | errores | detalle | Detalle: [...] }`. Devuelve [] si no matchea
 * ninguna forma conocida — ahí entra el fallback por texto de detectarFaltantes.
 */
function faltantesEstructurado(siesaData) {
  let data = siesaData;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return faltantesDesdeTexto(data);
    }
  }

  const arr = Array.isArray(data)
    ? data
    : data?.Errores ??
      data?.errores ??
      data?.detalle ?? // ← SIESA envuelve la respuesta bajo `detalle`
      data?.Detalle ??
      (data ? [data] : []);
  if (!Array.isArray(arr)) return [];

  const porItem = new Map();
  for (const e of arr) {
    // Una entrada puede venir ella misma como string (array de strings).
    if (typeof e === "string") {
      for (const f of faltantesDesdeTexto(e)) acumularFaltante(porItem, f);
      continue;
    }

    const detalle = String(e?.f_detalle ?? e?.detalle ?? "");
    const esFaltante =
      /sin cantidad disponible/i.test(detalle) || String(e?.f_tipo_reg) === "470";
    if (!esFaltante) continue;

    const m = /Item:\s*(.*?)\s*Bodega:\s*(\S+)/i.exec(String(e?.f_valor ?? ""));
    const item = m ? m[1].trim() : "";
    const bodega = m ? m[2].trim() : "";

    const fm = /Faltante\s*Inv\.?:\s*-?\s*([\d.]+)/i.exec(detalle);
    const cantidad = fm ? Math.abs(Number(fm[1])) : 0;

    acumularFaltante(porItem, { item, bodega, cantidad });
  }
  return [...porItem.values()];
}

/**
 * Extrae faltantes de un texto plano (fallback cuando el cuerpo no es JSON).
 * Cada faltante trae "Item:<code>Bodega:<bod>" y, más adelante en la misma
 * entrada, "Faltante Inv.: -<N>". Los ítems y los faltantes salen en el MISMO
 * orden (uno por registro 470), así que los emparejamos por índice.
 */
function faltantesDesdeTexto(txt) {
  const s = String(txt || "");
  const items = [...s.matchAll(/Item:\s*(.*?)\s*Bodega:\s*([A-Za-z0-9]+)/gi)];
  const falts = [...s.matchAll(/Faltante\s*Inv\.?:\s*-?\s*([\d.]+)/gi)];
  const porItem = new Map();
  items.forEach((m, i) => {
    const cantidad = falts[i] ? Math.abs(Number(falts[i][1])) : 0;
    acumularFaltante(porItem, { item: m[1]?.trim(), bodega: m[2]?.trim(), cantidad });
  });
  return [...porItem.values()];
}

/**
 * Suma un faltante al mapa por ítem. Un mismo ítem no debería repetirse, pero si
 * repite nos quedamos con el faltante MAYOR: insertar de menos dejaría el traslado
 * rechazado igual. Ignora ítems vacíos o con cantidad no positiva.
 */
function acumularFaltante(porItem, { item, bodega, cantidad }) {
  if (!item || !(cantidad > 0)) return;
  const prev = porItem.get(item);
  if (!prev || cantidad > prev.cantidad) porItem.set(item, { item, bodega, cantidad });
}

/* ── Mapa de costos (consulta DINÁMICA, cacheado) ────────────────────────────
   `merkahorro_costo_promedio_dev` es una consulta DINÁMICA (la crearon ellos),
   y las dinámicas NO aceptan parámetros por ítem: devuelven el dataset entero
   paginado (ver docs/ARQUITECTURA.md y config/connekta.js). Así que traemos TODO
   una vez, armamos un mapa item→costo y lo cacheamos. Los ajustes son raros y el
   costo cambia lento, así que un TTL largo alcanza y sobra.

   Solo el COSTO: la unidad de negocio es fija (001) y no depende del ítem, así
   que meterla acá era lo que la ataba a la instalación equivocada.

   ── POR QUÉ ESTA PAGINACIÓN SE MIDE (2026-09-04) ──
   Una consulta registrada que NO termine en `ORDER BY … OFFSET 0 ROWS` no tiene
   orden garantizado entre páginas: la 2 puede repetir filas de la 1 y SALTEARSE
   otras que no aparecen en ninguna. No es teórico — pasó en la consulta de
   tránsito con 113 filas en 2 páginas: tres CTE no volvieron nunca (ver el
   encabezado de siesaTransito.consulta.js).

   Allá se resolvió pidiendo UNA sola página. Acá no se puede: medido el
   2026-09-04 contra producción, el universo son 79.982 filas —80 páginas, porque
   Connekta topea `tamPag` en 1000— que se agregan a 21.942 ítems. Entonces se
   pagina, pero se CUENTA: filas distintas traídas contra el `total` que declara
   Connekta. Si faltan, no se cachea nada y se lanza.

   ESTADO AL 2026-09-04: esa misma medición dio 79.982 distintas de 79.982, cero
   repetidas. O sea que hoy la consulta YA tiene un orden estable detrás — 80
   páginas sin una sola fila repetida no sale por casualidad. El guard no está
   tapando un agujero abierto: está puesto para que, si alguien edita la consulta
   en Connekta y le vuela el ORDER BY, se note acá y no en la valuación de un
   documento contable. Se verifica sin adivinar con
   GET /api/siesa/ajuste/estado?probe=<item>.

   POR QUÉ FALLAR CERRADO. Un ítem que no llega al mapa no se nota: si hay
   `SIESA_AJUSTE_COSTO_DEFAULT` configurado, entra al ERP un ajuste
   CONTABILIZADO valuado con un costo inventado. Y el mapa vive 6 HORAS en caché
   — un pull con agujeros envenena todos los ajustes de esa ventana, en silencio.
   Lanzar deja el despacho 'pendiente' con el motivo en el log y se destraba en un
   minuto; una valuación mal escrita en el ERP la arregla contabilidad.

   EL FIX DE RAÍZ NO VIVE ACÁ: es agregarle a la consulta, en Connekta,
   `ORDER BY … OFFSET 0 ROWS`. El `OFFSET` no es adorno — Connekta envuelve la
   consulta en una subconsulta y SQL Server prohíbe `ORDER BY` ahí sin
   `TOP/OFFSET`; por eso el `ORDER BY` desnudo devuelve un 500 de sintaxis y por
   eso quedó dando vueltas la idea de que "Connekta no acepta ORDER BY". Sí lo
   acepta con `OFFSET 0 ROWS`, y es exactamente lo que arregló
   `merkahorro_traslados_dev` (ver docs/CONTEXTO-Y-PENDIENTES-TRASLADOS.md §4.1).
   Esto de acá es la red, no la solución. */
const COSTO_TTL_MS = Number(process.env.SIESA_AJUSTE_COSTO_TTL_MS) || 6 * 60 * 60 * 1000;
const COSTO_TAM_PAG = Number(process.env.SIESA_AJUSTE_COSTO_TAMPAG) || 1000;
const COSTO_MAX_PAGINAS = Number(process.env.SIESA_AJUSTE_COSTO_MAX_PAGINAS) || 300;

/**
 * Válvula de escape para operación: degrada el guard de completitud a un warning
 * y cachea el mapa igual, marcado como parcial. Existe para no dejar el ajuste
 * muerto si el guard resulta más estricto que la consulta real, pero prenderla es
 * aceptar explícitamente que un ajuste puede valuarse con el costo por defecto.
 * Apagada por defecto, como todo lo que termina escribiendo en el ERP.
 */
const tolerarCostoParcial = () =>
  ["1", "true", "on", "si", "sí"].includes(
    String(process.env.SIESA_AJUSTE_COSTO_TOLERAR_PARCIAL || "").trim().toLowerCase(),
  );

/** El pull del costo vino con agujeros: no se cachea el mapa y no se escribe nada. */
export class CostoIncompletoError extends Error {
  constructor(mensaje) {
    super(mensaje);
    this.name = "CostoIncompletoError";
  }
}

let _costoCache = {
  mapa: null,
  time: 0,
  total: 0,
  filas: 0,
  crudas: 0,
  unicas: 0,
  paginas: 0,
  parcial: false,
};

/**
 * Acumula filas al mapa item→costo. La consulta trae una fila por INSTALACIÓN y nos
 * quedamos con la de MAYOR costo (valuación conservadora: si vamos a inventar
 * stock, que no quede subvaluado).
 *
 * `IdInstalacion` se IGNORA a propósito. Antes se guardaba como unidad de negocio
 * y era la causa del rechazo 60504 — ver el encabezado del archivo. Si alguien lo
 * vuelve a necesitar, que salga de una tabla de negocio, no de cuál sede tenía el
 * promedio más alto ese día.
 */
function acumularCostos(mapa, rows) {
  let n = 0;
  for (const r of rows || []) {
    const item = normItem(r.IdItem);
    const costo = Number(r.CostoPromInst);
    if (!item || !Number.isFinite(costo)) continue;
    n += 1;
    const prev = mapa.get(item);
    if (prev == null || costo > prev) mapa.set(item, costo);
  }
  return n;
}

/**
 * Huella de una fila, para contar filas DISTINTAS.
 *
 * Se arma con TODAS las columnas ordenadas por nombre, a propósito. La llave real
 * de esta consulta no la elegimos nosotros (la crearon ellos), y asumir una de
 * menos —`IdItem` solo, por ejemplo— colapsaría filas legítimas de instalaciones
 * distintas y haría gritar al guard sobre un pull sano. Con la fila entera, dos
 * huellas iguales son dos filas indistinguibles: o la consulta las devolvió
 * repetidas, o la paginación nos dio la misma dos veces. En cualquiera de los dos
 * casos aportan un solo dato al mapa.
 */
function huellaFila(r) {
  if (r == null || typeof r !== "object") return String(r);
  return Object.keys(r)
    .sort()
    .map((k) => `${k}=${r[k] == null ? "" : String(r[k]).trim()}`)
    .join("");
}

/**
 * Carga (o reusa de caché) el mapa completo de costos. Pagina toda la consulta
 * dinámica una sola vez por TTL, y verifica que la lectura haya sido COMPLETA
 * antes de cachearla (ver el bloque de arriba: sin ORDER BY las páginas saltean
 * filas, y este mapa se usa para valuar un documento que entra contabilizado).
 */
async function cargarMapaCostos({ force = false } = {}) {
  if (!force && _costoCache.mapa && Date.now() - _costoCache.time < COSTO_TTL_MS) {
    return _costoCache;
  }
  const mapa = new Map();
  const huellas = new Set();
  let filas = 0; // filas con ítem y costo utilizables
  let crudas = 0; // filas devueltas, sirvan o no

  const acumular = (datos) => {
    const lote = datos || [];
    crudas += lote.length;
    for (const r of lote) huellas.add(huellaFila(r));
    filas += acumularCostos(mapa, lote);
  };

  const primera = await ejecutarConsulta(cfg.consultaCosto(), 1, COSTO_TAM_PAG);
  acumular(primera.datos);

  const totalPaginas = primera.totalPaginas || 1;
  const total = primera.total || 0;

  // TRUNCAR EN SILENCIO ES PEOR QUE FALLAR.
  //
  // `COSTO_MAX_PAGINAS` nació como tope de seguridad, pero el `Math.min` que tenía
  // acá lo convertía en otra cosa: "leé lo que entre, armá el mapa con eso y
  // cachealo seis horas". Si el universo crece más allá del tope, el mapa queda
  // sin la cola de los ítems y nadie se entera — el síntoma es un costo por
  // defecto, no un error. Se corta y se dice qué subir.
  if (totalPaginas > COSTO_MAX_PAGINAS) {
    throw new CostoIncompletoError(
      `La consulta de costo "${cfg.consultaCosto()}" declara ${totalPaginas} páginas de ` +
        `${COSTO_TAM_PAG} y el tope es ${COSTO_MAX_PAGINAS}. No se arma un mapa a medias para ` +
        `valuar un ajuste: subí SIESA_AJUSTE_COSTO_MAX_PAGINAS o achicá la consulta.`,
    );
  }

  for (let pag = 2; pag <= totalPaginas; pag++) {
    const page = await ejecutarConsulta(cfg.consultaCosto(), pag, COSTO_TAM_PAG);
    acumular(page.datos);
  }

  const unicas = huellas.size;
  const repetidas = crudas - unicas;

  // FILAS REPETIDAS = SÍNTOMA, FILAS QUE FALTAN = ENFERMEDAD.
  //
  // Cuando la paginación se desordena, las dos cosas pasan JUNTAS y se compensan
  // en el conteo: si la página 2 repite N filas de la 1, son N filas que ninguna
  // página trajo. Por eso `crudas` puede dar exacto contra el `total` y el mapa
  // estar igual de agujereado — hay que contar las DISTINTAS.
  //
  // (Así se vio en tránsito: 113 filas en 2 páginas, la CTS 1757 y la CTE 1421
  // duplicadas, y las CTE 1412, 1413 y 1415 que no volvieron nunca.)
  if (total > 0 && unicas < total) {
    const msg =
      `Lectura incompleta del costo en "${cfg.consultaCosto()}": ${unicas} filas distintas de ` +
      `${total} declaradas (${crudas} traídas, ${repetidas} repetidas) en ${totalPaginas} ` +
      `páginas de ${COSTO_TAM_PAG}. Sin ORDER BY la paginación saltea filas: agregale ` +
      `"ORDER BY … OFFSET 0 ROWS" a la consulta en Connekta.`;

    if (!tolerarCostoParcial()) {
      throw new CostoIncompletoError(
        `${msg} No se cachea el mapa; el ajuste queda pendiente. Si necesitás seguir igual, ` +
          `SIESA_AJUSTE_COSTO_TOLERAR_PARCIAL=1 (acepta valuar con el costo por defecto).`,
      );
    }
    console.warn(`[siesa] ⚠️ ${msg} SIESA_AJUSTE_COSTO_TOLERAR_PARCIAL está prendido: sigo igual.`);
  }

  _costoCache = {
    mapa,
    time: Date.now(),
    total,
    filas,
    crudas,
    unicas,
    paginas: totalPaginas,
    parcial: total > 0 && unicas < total,
  };
  return _costoCache;
}

/** Fuerza recarga del mapa de costos (para probes / diagnóstico). */
export async function refrescarMapaCostos() {
  return cargarMapaCostos({ force: true });
}

/**
 * Tira el mapa cacheado. Para los tests y para forzar una relectura sin esperar
 * las 6 horas del TTL. Mismo rol que `invalidarCache` en siesaTransito.consulta.js.
 */
export function invalidarCacheCostos() {
  _costoCache = { mapa: null, time: 0, total: 0, filas: 0, crudas: 0, unicas: 0, paginas: 0, parcial: false };
}

/**
 * Costo + unidad de negocio de cada ítem. El costo sale del mapa cacheado de la
 * consulta dinámica; la U.N. es la MISMA para todos (001) y no depende del ítem
 * ni de la sede — por eso ya no viaja dentro del mapa.
 *
 * Si un ítem no está en el mapa, usa `SIESA_AJUSTE_COSTO_DEFAULT` si está configurado;
 * si no, lanza (no inventamos un costo para escribir en el ERP).
 *
 * @param {string[]} items
 * @returns {Promise<Record<string,{costo:number, unidadNegocio:string}>>}
 */
export async function getDatosItems(items) {
  const unicos = [...new Set((items || []).map(trim).filter(Boolean))];
  const unidadNegocio = cfg.unidadNegocio();
  const porDefecto = cfg.costoDefault();

  let mapa;
  try {
    ({ mapa } = await cargarMapaCostos());
  } catch (e) {
    // El error de lectura incompleta viaja TAL CUAL: su mensaje ya trae los
    // números y el fix (el ORDER BY en Connekta), y envolverlo en "no se pudo
    // consultar el costo" lo haría parecer una caída de red — que es justo el
    // diagnóstico equivocado, porque la consulta respondió perfecto.
    if (e instanceof CostoIncompletoError) throw e;
    throw new Error(`No se pudo consultar el costo (${cfg.consultaCosto()}): ${e.message}`);
  }

  const out = {};
  for (const item of unicos) {
    const costo = mapa.get(normItem(item));
    if (costo != null) {
      out[item] = { costo, unidadNegocio };
    } else if (porDefecto != null) {
      out[item] = { costo: porDefecto, unidadNegocio };
    } else {
      throw new Error(
        `Sin costo promedio para el ítem ${item} en ${cfg.consultaCosto()}. ` +
          "Configurá SIESA_AJUSTE_COSTO_DEFAULT si querés un costo de respaldo.",
      );
    }
  }
  return out;
}

/**
 * Qué falta para poder mandar el ajuste. Vacío = todo listo.
 * Mismo criterio que la requisición: sin credenciales ni C.O. no hay POST.
 */
export function configAjusteFaltante(sede) {
  const faltan = [];
  if (!cfg.idSistema()) faltan.push("SIESA_AJUSTE_ID_SISTEMA");
  if (!cfg.key()) faltan.push("CONNI_KEY");
  if (!cfg.token()) faltan.push("CONNI_TOKEN");
  if (!resolverCO(sede)) {
    faltan.push(`centro de operación de la sede ${sede || "(sin origen)"}`);
  }
  return faltan;
}

/**
 * Arma el body del conector de ajuste a partir del origen y los faltantes.
 * Los nombres de campo están copiados TAL CUAL del contrato del conector 250295
 * (ej. "C.O MOVIMIENTO" con espacio, "consec_docto" en minúscula). No se "corrigen".
 *
 * @param {object} p
 * @param {string} p.bodega   - origen (bodega de entrada del ajuste)
 * @param {string} p.co       - centro de operación
 * @param {string} p.fecha    - AAAAMMDD
 * @param {{item:string, cantidad:number, costo:number, unidadNegocio:string}[]} p.lineas
 */
export function armarPayloadAjuste({ bodega, co, fecha, lineas }) {
  const documento = {
    // El conector 250295 exige el consecutivo en Documentos por su nombre crudo,
    // y espera los valores como STRING (igual que el resto del body). "0" = lo
    // asigna SIESA (F_CONSEC_AUTO_REG = 1, horneado en el conector).
    f350_consec_docto: "0",
    FECHA_DOCTO: fecha,
    BODEGA: bodega,
  };

  const movimientos = lineas.map((l, i) => ({
    // Consecutivo en "0": el conector va con F_CONSEC_AUTO_REG = 1, lo asigna SIESA.
    // Como string, igual que el resto del body (ver documento arriba).
    consec_docto: "0",
    nro_registro: String(i + 1),
    BODEGA: bodega,
    "C.O MOVIMIENTO": co,
    UNIDAD_MEDIDA: l.unidad || cfg.unidadMedida(),
    CANTIDAD: String(l.cantidad),
    COSTO_PROMEDIO: String(l.costo),
    ITEM: String(l.item),
    UNIDAD_NEGOCIO: String(l.unidadNegocio || ""),
  }));

  return { Documentos: [documento], Movimientos: movimientos };
}

/** ¿La respuesta de SIESA dice que el ajuste salió bien? (mismo criterio que la requisición) */
function respuestaOk(data) {
  if (data == null) return false;
  if (typeof data === "object") {
    if (data.codigo != null && Number(data.codigo) !== 0) return false;
    const errores = data.Errores ?? data.errores;
    if (Array.isArray(errores) && errores.length > 0) return false;
    if (data.error) return false;
  }
  return true;
}

const aTexto = (v) => {
  if (v == null) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
};

function detalleError(data) {
  if (data == null) return "sin respuesta";
  if (typeof data === "string") return data.slice(0, 800);
  const errores = data.Errores ?? data.errores;
  if (Array.isArray(errores) && errores.length) return aTexto(errores).slice(0, 800);
  const d = data.detalle ?? data.mensaje ?? data.error;
  if (d != null) {
    const t = aTexto(d);
    if (t) return t.slice(0, 800);
  }
  return aTexto(data).slice(0, 800);
}

/**
 * Importa un ajuste de ENTRADA a SIESA por los faltantes de un despacho.
 * Una sola pasada, SIN reintento interno (igual que la requisición: reintentar
 * en memoria un write al ERP arriesga duplicar sin registro). El reintento y la
 * idempotencia viven afuera, en requisicion.service + `siesa_ajuste_estado`.
 *
 * @param {object} despacho - cabecera del despacho (necesita `origen`)
 * @param {{item:string, bodega:string, cantidad:number}[]} faltantes
 * @param {{bodega?:string}} [opciones] - bodega donde se ajusta. Por defecto el
 *   ORIGEN del despacho (salida); la entrada pasa el DESTINO. El C.O. se resuelve
 *   siempre a partir de esa bodega.
 * @returns {Promise<{ok:true, docto:string, respuesta:object, payload:object}>}
 * @throws {Error} si falta config, o si SIESA rechaza / no responde
 */
/** Marca un error ocurrido ANTES de mandar el POST de escritura: no se creó nada. */
function antesDelPost(err) {
  err.antesDelPost = true;
  return err;
}

function unidadesDelDespacho(despacho) {
  const mapa = new Map();
  for (const it of despacho?.traslados_items || []) {
    mapa.set(normItem(it.codigo_item), unidadSiesa(it));
  }
  return mapa;
}

/**
 * Fecha (AAAAMMDD) del documento de ajuste: la forzada del despacho si la tiene
 * (`siesa_fecha_documento`), para que cuadre con la salida y la entrada; si no,
 * hoy en hora Colombia como siempre. Sirve para el ajuste de salida y el de entrada.
 */
export function fechaAjusteSiesa(despacho) {
  return fechaForzadaSiesa(despacho) ?? fechaSiesa(new Date());
}

export async function importarAjuste(despacho, faltantes, { bodega: bodegaAjuste } = {}) {
  const bodega = trim(bodegaAjuste || despacho?.origen);
  const faltan = configAjusteFaltante(bodega);
  if (faltan.length) {
    throw antesDelPost(new Error(`No se puede ajustar inventario: falta ${faltan.join(", ")}`));
  }
  if (!faltantes?.length) {
    return { ok: true, vacio: true, docto: null, respuesta: null, payload: null };
  }

  let datos;
  try {
    datos = await getDatosItems(faltantes.map((f) => f.item));
  } catch (e) {
    throw antesDelPost(e); // es una lectura: el POST de escritura nunca salió
  }
  const unidades = unidadesDelDespacho(despacho);
  const lineas = faltantes.map((f) => ({
    item: f.item,
    // El faltante lo informa SIESA en la unidad de inventario del ítem: un
    // pesable falta en KL. Ajustarlo en UND es el mismo rechazo que trabó la
    // salida ("La unidad de medida en el registro no existe").
    unidad: unidades.get(normItem(f.item)) || cfg.unidadMedida(),
    cantidad: f.cantidad,
    costo: datos[f.item]?.costo ?? 0,
    // Respaldo a la U.N. de config, no a "": una unidad de negocio vacía es un
    // rechazo seguro de SIESA, y este `??` solo se activa si algo raro pasó.
    unidadNegocio: datos[f.item]?.unidadNegocio || cfg.unidadNegocio(),
  }));

  const payload = armarPayloadAjuste({
    bodega,
    co: resolverCO(bodega),
    fecha: fechaAjusteSiesa(despacho),
    lineas,
  });

  // SANDBOX — igual que la requisición: se arma el payload (con costos y unidad
  // de negocio reales, que es lo delicado de este conector) y se corta antes del
  // POST. Este documento ENTRA CONTABILIZADO en el ERP; no es algo que se pruebe
  // "a ver qué pasa".
  if (sandboxOn()) {
    const docto = `SANDBOX-AJ-${String(despacho?.id || "").slice(0, 8).toUpperCase()}`;
    console.warn(
      `[siesa] 🧪 SANDBOX — ajuste de inventario del despacho ${despacho?.id} NO se importó. ` +
        `${lineas.length} línea(s) simuladas como ${docto}.`,
    );
    return { ok: true, sandbox: true, docto, respuesta: { sandbox: true }, payload };
  }

  const { data, status } = await axios.post(cfg.url(), payload, {
    params: {
      idCompania: cfg.idCompania(),
      idSistema: cfg.idSistema(),
      idDocumento: cfg.idDocumento(),
      nombreDocumento: cfg.nombreDocumento(),
    },
    headers: {
      conniKey: cfg.key(),
      conniToken: cfg.token(),
      "Content-Type": "application/json",
    },
    // Constante COMPARTIDA con el orquestador: su guarda de presupuesto cuenta este tiempo.
    timeout: AJUSTE_TIMEOUT_MS,
    validateStatus: () => true,
  });

  if (status >= 400 || !respuestaOk(data)) {
    const rechazo = new Error(`SIESA rechazó el ajuste [HTTP ${status}]: ${detalleError(data)}`);
    // SIESA contestó: el orquestador distingue "rechazo con respuesta" de "sin respuesta".
    rechazo.httpStatus = status;
    rechazo.siesaData = data;
    throw rechazo;
  }

  return {
    ok: true,
    docto: String(data?.detalle?.NroDocto || data?.NroDocto || data?.nro_docto || ""),
    respuesta: data,
    payload,
  };
}
