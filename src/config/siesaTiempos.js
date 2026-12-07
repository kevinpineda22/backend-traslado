/* =============================================
   Tiempos del envío a SIESA (conector Connekta)

   El conector tarda más de 60 s en aceptar documentos grandes (350-620 líneas):
   con el timeout viejo el envío quedaba 'incierto' aunque SIESA sí lo había
   grabado. Se espera más, y como el lock del despacho NO se renueva, todo el
   tiempo de un envío tiene que caber en un PRESUPUESTO menor que el lock:

     lock  >  presupuesto de envío + último POST ya iniciado + holgura

   Un POST nuevo solo se INICIA si cabe completo en el presupuesto; si no cabe, se
   falla con el rechazo original (el documento NO se creó: queda 'pendiente' y el
   cron lo retoma, sin riesgo de duplicar).

   Los valores de entorno se SANEAN: vacío, no numérico o <= 0 usan el default; los
   demás se topan al rango permitido. Una variable mal puesta no puede romper la
   relación lock > presupuesto.

   Vive en un módulo aparte, sin dependencias, para que el orquestador y los
   clientes HTTP lean los mismos números.
   ============================================= */

/** Timeout de CADA llamada del ajuste (el POST y el GET de getDatosItems). */
export const AJUSTE_TIMEOUT_MS = 60_000;

/** Costo de un ajuste en el peor caso: getDatosItems (GET) + POST, ambos con su timeout. */
export const AJUSTE_COSTO_MS = 2 * AJUSTE_TIMEOUT_MS;

const TIMEOUT_CONECTOR_DEFECTO_MS = 120_000;
const TIMEOUT_CONECTOR_MIN_MS = 30_000;
const TIMEOUT_CONECTOR_MAX_MS = 180_000;
const PRESUPUESTO_DEFECTO_MS = 270_000;
const PRESUPUESTO_MAX_MS = 270_000;
const HOLGURA_LOCK_MS = 180_000;
const LOCK_MIN_S = 600;

/** Corte de Vercel y margen de seguridad para que el último envío del cron termine antes. */
const VERCEL_CORTE_MS = 290_000;
const CRON_MARGEN_MS = 20_000;

/** Número finito > 0 del entorno, o null (vacío, "abc", 0, negativo → null). */
const positivoDeEnv = (nombre) => {
  const crudo = process.env[nombre];
  if (crudo == null || String(crudo).trim() === "") return null;
  const n = Number(crudo);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const topar = (n, min, max) => Math.min(Math.max(n, min), max);

/** Timeout (ms) del POST al conector. Env SIESA_CONECTOR_TIMEOUT_MS; default 120000, rango [30000, 180000]. */
export const timeoutConectorMs = () => {
  const n = positivoDeEnv("SIESA_CONECTOR_TIMEOUT_MS");
  return n == null
    ? TIMEOUT_CONECTOR_DEFECTO_MS
    : topar(n, TIMEOUT_CONECTOR_MIN_MS, TIMEOUT_CONECTOR_MAX_MS);
};

/**
 * Presupuesto (ms) de un envío, medido desde que se toma el lock. Env
 * SIESA_PRESUPUESTO_ENVIO_MS; default 270000, rango [timeout del conector, 270000].
 */
export const presupuestoEnvioMs = () => {
  const n = positivoDeEnv("SIESA_PRESUPUESTO_ENVIO_MS") ?? PRESUPUESTO_DEFECTO_MS;
  return topar(n, timeoutConectorMs(), PRESUPUESTO_MAX_MS);
};

/**
 * TTL (s) del lock por despacho. Derivado: siempre supera presupuesto + un POST +
 * 180 s de holgura (la entrada posterior, esperas y lecturas). Mínimo 600 s.
 */
export const lockEnvioTtlS = () =>
  Math.max(LOCK_MIN_S, Math.ceil((presupuestoEnvioMs() + timeoutConectorMs() + HOLGURA_LOCK_MS) / 1000));

/**
 * Tiempo (ms) de corrida del cron hasta el cual todavía se puede INICIAR otro envío:
 * elapsed + presupuesto + 20 s de margen <= 290 s (Vercel corta a ~300 s).
 * SIESA_CRON_INICIO_MAX_MS, si es válida, solo puede ACHICAR ese valor, nunca
 * agrandarlo. El primer envío de la corrida siempre arranca (lo decide el llamador).
 */
export const cronInicioMaxMs = () => {
  const derivado = Math.max(0, VERCEL_CORTE_MS - CRON_MARGEN_MS - presupuestoEnvioMs());
  const n = positivoDeEnv("SIESA_CRON_INICIO_MAX_MS");
  return n == null ? derivado : Math.min(n, derivado);
};
