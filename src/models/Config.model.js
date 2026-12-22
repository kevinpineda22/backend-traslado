import { supabase } from "../config/supabase.js";
import { priorizacionForzada } from "../config/sandbox.js";
import { normalizarCategoria } from "../services/categoriaPiso.js";

/* =============================================
   Configuración editable desde el admin.

   `traslados_config` es una tabla clave/valor con JSONB. Dos claves hoy:

   - "reposicion" → los días que usa el cálculo del sugerido:
       · llano:   cadencias A/B/C (días de reposición por clase)
       · machado: ídem, propias de Machado. La clave es el `id` del flujo A/B/C
                  (FLUJOS en config/flujos.js): cada flujo A/B/C lee la suya.
       · general: periodoCubrimiento global que PISA el de SIESA (null = usar el
                  de cada ítem que trae SIESA)

   - "alertas"    → las reglas de inactividad (ver ALERTAS_DEFAULT abajo).
   ============================================= */

const TABLE = "traslados_config";
const CLAVE = "reposicion";
const CLAVE_ALERTAS = "alertas";

// Defaults si nunca se guardó nada (coinciden con CADENCIAS_DEFAULT del cálculo).
const CADENCIAS_DEFAULT = { A: 1, B: 3, C: 5 };
const DEFAULTS = {
  llano: { ...CADENCIAS_DEFAULT },
  machado: { ...CADENCIAS_DEFAULT },
  general: { periodoCubrimiento: null },
};

const numPos = (v, def) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : def;
};

/** Sanea las cadencias de UN flujo A/B/C contra sus defaults. */
const sanearCadencias = (v, def) => ({
  A: numPos(v?.A, def.A),
  B: numPos(v?.B, def.B),
  C: numPos(v?.C, def.C),
});

/** Devuelve la config actual, completando con defaults lo que falte. */
export async function obtener() {
  const { data, error } = await supabase
    .from(TABLE)
    .select("valor")
    .eq("clave", CLAVE)
    .maybeSingle();
  if (error) throw new Error(`Error al leer config: ${error.message}`);

  const v = data?.valor || {};
  return {
    llano: sanearCadencias(v?.llano, DEFAULTS.llano),
    machado: sanearCadencias(v?.machado, DEFAULTS.machado),
    general: {
      periodoCubrimiento:
        v?.general?.periodoCubrimiento == null
          ? null
          : numPos(v.general.periodoCubrimiento, null),
    },
  };
}

/**
 * Upsert de la config (valor completo y saneado).
 *
 * POR QUÉ SE FUSIONA CON LO GUARDADO
 * Una clave de flujo AUSENTE en la entrada no significa "volver al default": significa
 * que quien guarda no la conoce. Un front anterior a Machado hace PUT sin `machado`, y
 * sanearla contra los defaults reiniciaba en silencio las cadencias que el admin había
 * editado. Si la clave falta, se conserva lo vigente (`obtener()`); si viene, se sanea.
 */
export async function guardar(entrada) {
  const vigente = await obtener();
  const config = {
    llano: sanearCadencias(entrada?.llano ?? vigente.llano, DEFAULTS.llano),
    machado: sanearCadencias(entrada?.machado ?? vigente.machado, DEFAULTS.machado),
    general: {
      periodoCubrimiento:
        entrada?.general?.periodoCubrimiento == null ||
        entrada?.general?.periodoCubrimiento === ""
          ? null
          : numPos(entrada.general.periodoCubrimiento, null),
    },
  };

  const { error } = await supabase
    .from(TABLE)
    .upsert(
      { clave: CLAVE, valor: config, updated_at: new Date().toISOString() },
      { onConflict: "clave" },
    );
  if (error) throw new Error(`Error al guardar config: ${error.message}`);
  return config;
}

/* =============================================
   Alertas por inactividad
   ============================================= */

/**
 * Defaults de las alertas. Las tres arrancan APAGADAS: prenderlas manda correos
 * e inactiva traslados, así que es una decisión del encargado, no un efecto de
 * desplegar código. `correos: []` = usar los destinatarios por defecto del
 * backend (DESTINATARIOS.despachos).
 */
export const ALERTAS_DEFAULT = {
  recoleccion: { activa: false, horas: 5, correos: [] },
  auditoria: { activa: false, horas: 5, correos: [] },
  inactivar: { activa: false, horas: 8 },
};

const bool = (v, def) => (typeof v === "boolean" ? v : def);

/**
 * Horas de una alerta. Debe ser > 0: un umbral de 0 horas dispararía la alerta
 * en el mismo barrido en que el traslado se creó, o inactivaría todo al instante.
 * Un valor inválido cae al default en vez de propagarse al barrido.
 */
const horas = (v, def) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : def;
};

/**
 * Sanea la lista de correos. Filtra lo que no tenga forma de dirección: un correo
 * mal escrito hace fallar el envío ENTERO del lote en SMTP, así que se descarta
 * acá y no cuando ya es tarde.
 */
const correos = (v) => {
  if (!Array.isArray(v)) return [];
  const limpios = v
    .map((c) => String(c ?? "").trim().toLowerCase())
    .filter((c) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c));
  return [...new Set(limpios)];
};

/** Normaliza una config de alertas cruda (de la BD o del request) al shape canónico. */
function sanearAlertas(v) {
  return {
    recoleccion: {
      activa: bool(v?.recoleccion?.activa, ALERTAS_DEFAULT.recoleccion.activa),
      horas: horas(v?.recoleccion?.horas, ALERTAS_DEFAULT.recoleccion.horas),
      correos: correos(v?.recoleccion?.correos),
    },
    auditoria: {
      activa: bool(v?.auditoria?.activa, ALERTAS_DEFAULT.auditoria.activa),
      horas: horas(v?.auditoria?.horas, ALERTAS_DEFAULT.auditoria.horas),
      correos: correos(v?.auditoria?.correos),
    },
    inactivar: {
      activa: bool(v?.inactivar?.activa, ALERTAS_DEFAULT.inactivar.activa),
      horas: horas(v?.inactivar?.horas, ALERTAS_DEFAULT.inactivar.horas),
    },
  };
}

/** Config de alertas vigente, completada con defaults. */
export async function obtenerAlertas() {
  const { data, error } = await supabase
    .from(TABLE)
    .select("valor")
    .eq("clave", CLAVE_ALERTAS)
    .maybeSingle();
  if (error) throw new Error(`Error al leer config de alertas: ${error.message}`);

  return sanearAlertas(data?.valor || {});
}

/** Upsert de la config de alertas (saneada). */
export async function guardarAlertas(entrada) {
  const config = sanearAlertas(entrada);

  const { error } = await supabase
    .from(TABLE)
    .upsert(
      { clave: CLAVE_ALERTAS, valor: config, updated_at: new Date().toISOString() },
      { onConflict: "clave" },
    );
  if (error) throw new Error(`Error al guardar config de alertas: ${error.message}`);
  return config;
}

/* =============================================
   Priorización segmentada (Llano)

   Clave PROPIA `priorizacion`. No se mezcla con `reposicion` a propósito:
   `guardar()` de reposición reescribe el valor entero de SU clave, y una bandera
   viviendo ahí se perdería (o se pisaría) con cada guardado de cadencias.

   `activa` es el interruptor de todo el cambio y arranca APAGADO: encenderlo es una
   decisión del encargado, no un efecto de desplegar código. Apagarlo devuelve Llano
   a su comportamiento anterior sin deploy.
   ============================================= */

const CLAVE_PRIORIZACION = "priorizacion";

export const PRIORIZACION_DEFAULT = {
  activa: false,
  // Se sella al pasar activa false → true. Es la referencia de rotación de un
  // bucket que nunca se revisó (ver spec D3).
  activadaAt: null,
  diasRotacion: 8,
  umbralRevision: 0.3,
  cupoInicial: 120,
  cupoExtra: 40,
  // Traslado pequeño (067): un grupo con hasta este número de renglones no se reparte entre varios
  // despachadores. 0 = regla apagada.
  umbralTrasladoPequeno: 60,
  // Bloque de piso (069): los productos de estas categorías (subgrupos) se asignan como UN bloque a un
  // solo despachador. `bloquePisoActivo` es el interruptor (apagarlo no borra la lista); lista vacía =
  // función apagada aunque el interruptor esté prendido.
  bloquePisoActivo: false,
  categoriasPisoLlano: [],
  riesgo: { veces: 3, ventana: 5 },
};

const MAX_CATEGORIAS_PISO = 50;
const MAX_LARGO_CATEGORIA_PISO = 80;

/** Entero > 0 (redondeado) o el default. */
const enteroPos = (v, def) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? n : def;
};

/** Entero >= 0 (redondeado; 0 es un valor válido) o el default. Ausente / nulo / vacío = default. */
const enteroNoNeg = (v, def) => {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return def;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 ? n : def;
};

/**
 * Lista de nombres de categoría de piso: solo strings, recortados, sin vacíos, SIN duplicados por clave
 * normalizada (se conserva la primera escritura), tope de 50 entradas de 80 caracteres. Si no es un
 * array devuelve el default. Se guarda la escritura legible; se normaliza al usar.
 */
function sanearCategoriasPiso(v, def) {
  if (!Array.isArray(v)) return def;
  const vistos = new Set();
  const lista = [];
  for (const crudo of v) {
    if (typeof crudo !== "string") continue;
    const nombre = crudo.trim();
    if (nombre === "" || nombre.length > MAX_LARGO_CATEGORIA_PISO) continue;
    const clave = normalizarCategoria(nombre);
    if (clave === null || vistos.has(clave)) continue;
    vistos.add(clave);
    lista.push(nombre);
    if (lista.length >= MAX_CATEGORIAS_PISO) break;
  }
  return lista;
}

/** Fecha ISO válida o null. */
const fechaIso = (v) => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};

/** Normaliza una config de priorización cruda (de la BD o del request) al shape canónico. */
export function sanearPriorizacion(v) {
  const d = PRIORIZACION_DEFAULT;
  const umbral = Number(v?.umbralRevision);
  const ventana = enteroPos(v?.riesgo?.ventana, d.riesgo.ventana);
  // No puede pedirse más ocurrencias que requisiciones en la ventana.
  const veces = Math.min(enteroPos(v?.riesgo?.veces, d.riesgo.veces), ventana);
  return {
    activa: bool(v?.activa, d.activa),
    activadaAt: fechaIso(v?.activadaAt),
    diasRotacion: horas(v?.diasRotacion, d.diasRotacion),
    umbralRevision: Number.isFinite(umbral) && umbral > 0 && umbral <= 1 ? umbral : d.umbralRevision,
    cupoInicial: enteroPos(v?.cupoInicial, d.cupoInicial),
    cupoExtra: enteroPos(v?.cupoExtra, d.cupoExtra),
    umbralTrasladoPequeno: enteroNoNeg(v?.umbralTrasladoPequeno, d.umbralTrasladoPequeno),
    bloquePisoActivo: bool(v?.bloquePisoActivo, d.bloquePisoActivo),
    categoriasPisoLlano: sanearCategoriasPiso(v?.categoriasPisoLlano, d.categoriasPisoLlano),
    riesgo: { veces, ventana },
  };
}

/** Lee la config tal cual está en la BD (sin override local). Lanza si la lectura falla. */
export async function leerPriorizacionBD() {
  const { data, error } = await supabase
    .from(TABLE)
    .select("valor")
    .eq("clave", CLAVE_PRIORIZACION)
    .maybeSingle();
  if (error) throw new Error(`Error al leer config de priorización: ${error.message}`);
  return sanearPriorizacion(data?.valor || {});
}

/**
 * Config de priorización vigente, completada con defaults (fila ausente = apagada).
 *
 * Único punto de lectura que consume el resto del sistema. Con
 * TRASLADOS_PRIORIZACION_FORZADA (+ sandbox) pisa SOLO `activa` en memoria; si la
 * lectura falla lanza igual (no se fabrica una config).
 */
export async function obtenerPriorizacion() {
  const config = await leerPriorizacionBD();
  return priorizacionForzada() ? { ...config, activa: true } : config;
}

/**
 * Upsert de la config de priorización.
 *
 * Una clave ausente en la entrada conserva lo vigente (mismo criterio que
 * `guardar`: quien guarda puede no conocerla). `activadaAt` NO lo fija el cliente:
 * se sella acá cuando la bandera pasa de apagada a prendida y, si ya estaba
 * prendida, se conserva. Apagar la bandera no lo borra.
 */
export async function guardarPriorizacion(entrada) {
  // Lectura REAL de la BD: el override local nunca se persiste.
  const vigente = await leerPriorizacionBD();
  const fusion = {
    ...vigente,
    ...(entrada || {}),
    riesgo: { ...vigente.riesgo, ...(entrada?.riesgo || {}) },
    activadaAt: vigente.activadaAt,
  };
  const config = sanearPriorizacion(fusion);
  if (config.activa && !vigente.activa) config.activadaAt = new Date().toISOString();

  const { error } = await supabase
    .from(TABLE)
    .upsert(
      { clave: CLAVE_PRIORIZACION, valor: config, updated_at: new Date().toISOString() },
      { onConflict: "clave" },
    );
  if (error) throw new Error(`Error al guardar config de priorización: ${error.message}`);
  return config;
}
