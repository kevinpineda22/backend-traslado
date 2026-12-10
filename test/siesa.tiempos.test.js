import { test, mock, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

/* =============================================================================
   Tiempos del envío a SIESA (config/siesaTiempos.js + su uso en el orquestador).

   - Timeout del POST al conector: 120 s por defecto, saneado y topado por env.
   - Presupuesto de envío: un POST nuevo (omisión, ajuste, reintento) solo se inicia si cabe.
   - El lock por despacho se DERIVA y siempre supera presupuesto + timeout.
   - El cron no inicia otro envío si no cabe antes del corte de Vercel.

   Determinismo: el tiempo transcurrido de un envío se simula con mock.timers (Date)
   avanzando el reloj desde los mocks de SIESA; el del cron, con el reloj inyectado
   `reintentarPendientes(limite, { ahora })`. Ningún test duerme de verdad.
   Mismo enfoque de mocks que requisicion.item-omitido.test.js.
   ============================================================================= */

process.env.SIESA_IMPORTAR_CO_POR_SEDE = JSON.stringify({ PV001: "001", PV002: "002" });
// El sandbox cortaría el POST antes de axios; aquí se necesita el camino real (axios va mockeado).
process.env.TRASLADOS_SANDBOX = "false";

let enviarRequisicion;
let reintentarPendientes;
let tiempos;
let axiosPost;
let importarSalidaReal;
let armarSalida;
let armarEntrada;

let row;
const impl = {};
const calls = { salida: 0, entrada: 0, ajuste: 0, lockTtl: [], itemUpdates: [] };

function builder(tabla) {
  let patch = null;
  let listado = false;
  let ids = [];
  const b = {
    update(p) {
      patch = p;
      return b;
    },
    eq: () => b,
    in(_col, vals) {
      ids = vals;
      return b;
    },
    neq: () => b,
    or: () => b,
    order: () => b,
    select: () => b,
    limit() {
      listado = true;
      return b;
    },
    maybeSingle() {
      Object.assign(row, patch);
      return Promise.resolve({
        data: row.siesa_estado === "enviado" ? null : { id: row.id },
        error: null,
      });
    },
    then(resolve) {
      if (listado) return resolve({ data: impl.lista ?? [], error: null });
      if (tabla === "traslados_items") {
        calls.itemUpdates.push({ patch, ids });
        const tocadas = row.traslados_items.filter((it) => ids.includes(it.id));
        tocadas.forEach((it) => Object.assign(it, patch));
        return resolve({ data: tocadas.map((it) => ({ id: it.id })), error: null });
      }
      Object.assign(row, patch);
      return resolve({ data: [], error: null });
    },
  };
  return b;
}

const ENV_TOCADAS = [
  "SIESA_CONECTOR_TIMEOUT_MS",
  "SIESA_PRESUPUESTO_ENVIO_MS",
  "SIESA_CRON_INICIO_MAX_MS",
  "SIESA_OMISION_MAX_MS",
];

const cod = (k) => String(k).padStart(6, "0");
const items = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: `i${i + 1}`,
    codigo_item: cod(i + 1),
    descripcion: `Ítem ${i + 1}`,
    cantidad_despachador: 2,
    factor: 1,
  }));

/** Rechazo 470 (no por stock) de la línea del primer movimiento: SIESA rechaza el ítem 000001. */
const rechazoDelItem1 = {
  f_nro_linea: "3",
  f_tipo_reg: "470",
  f_subtipo_reg: "0",
  f_version: "5",
  f_nivel: "0",
  f_valor: "UND",
  f_detalle: "Movto Inventario: La unidad de medida en el registro no existe.",
};

before(async () => {
  tiempos = await import("../src/config/siesaTiempos.js");

  // axios mockeado ANTES de cargar el cliente real, para ver el timeout que manda.
  axiosPost = mock.fn(async () => ({ data: { codigo: 0 }, status: 200 }));
  mock.module("axios", { exports: { default: { post: axiosPost } } });
  ({ importarSalida: importarSalidaReal, armarSalida, armarEntrada } = await import(
    "../src/services/siesaRequisicion.service.js"
  ));

  mock.module("../src/config/supabase.js", {
    exports: { supabase: { from: (t) => builder(t) } },
  });
  mock.module("../src/models/Despacho.model.js", {
    exports: {
      findById: async () => ({ ...row, traslados_items: row.traslados_items.map((it) => ({ ...it })) }),
    },
  });
  mock.module("../src/services/lock.service.js", {
    exports: {
      tomarLock: async (_clave, ttl) => {
        calls.lockTtl.push(ttl);
        return true;
      },
      liberarLock: async () => {},
    },
  });
  mock.module("../src/services/siesaRequisicion.service.js", {
    exports: {
      importarSalida: async (d) => {
        calls.salida += 1;
        const primera = calls.salida === 1;
        impl.alSalir?.(calls.salida);
        const payload = armarSalida(d);
        if (primera && impl.rechazarPrimera) {
          const e = new Error("SIESA rechazó la salida en tránsito [HTTP 400]: sin existencias");
          e.siesaData = { detalle: "sin existencias" };
          e.httpStatus = 400;
          throw e;
        }
        if (primera && impl.rechazarItem) {
          const e = new Error("SIESA rechazó la salida en tránsito [HTTP 400]");
          e.siesaData = [rechazoDelItem1];
          e.httpStatus = 400;
          e.payload = payload;
          throw e;
        }
        return { ok: true, docto: "S1", respuesta: { codigo: 0 }, payload };
      },
      importarEntrada: async (d, doc) => {
        calls.entrada += 1;
        return { ok: true, docto: "E1", respuesta: {}, payload: armarEntrada(d, doc) };
      },
      configFaltante: () => [],
      ConfigSiesaError: class ConfigSiesaError extends Error {},
    },
  });
  mock.module("../src/services/siesaAjuste.service.js", {
    exports: {
      importarAjuste: async () => {
        calls.ajuste += 1;
        impl.alAjustar?.();
        return { ok: true, docto: "AJ1", payload: {} };
      },
      // Solo el rechazo "sin existencias" es un faltante; el de ítem (470) NO (lo usa también el detector de omisión).
      detectarFaltantes: (data) => (data?.detalle === "sin existencias" ? [{ item: "000001", cantidad: 2 }] : []),
      ajusteAutoHabilitado: () => true,
    },
  });
  mock.module("../src/models/PortafolioExtra.model.js", {
    exports: { extrasSinOrigen: async () => [] },
  });

  ({ enviarRequisicion, reintentarPendientes } = await import("../src/services/requisicion.service.js"));
});

const nuevoRow = () => ({
    id: "D1",
    origen: "PV001",
    destino: "PV002",
    updated_at: "2026-09-04T12:00:00.000Z",
    siesa_estado: null,
    siesa_intentos: 0,
    siesa_intentos_log: [],
    siesa_salida_at: null,
    siesa_salida_docto: null,
    siesa_ajuste_estado: null,
    traslados_items: items(5),
});

beforeEach(() => {
  Object.assign(calls, { salida: 0, entrada: 0, ajuste: 0, lockTtl: [], itemUpdates: [] });
  axiosPost.mock.resetCalls();
  row = nuevoRow();
  process.env.SIESA_ENTRADA_VERIFICAR = "0";
  process.env.SIESA_ENTRADA_ESPERA_MS = "0";
  delete process.env.SIESA_SOLO_SALIDA;
  delete process.env.SIESA_CONSULTA_TRANSITO;
  for (const k of ENV_TOCADAS) delete process.env[k];
  for (const k of Object.keys(impl)) delete impl[k];
});

afterEach(() => {
  mock.timers.reset();
  for (const k of ENV_TOCADAS) delete process.env[k];
});

/** Reloj simulado: el envío "tarda" lo que digan los mocks de SIESA al llamar `tick`. */
const relojSimulado = () => mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });

/* ─── Valores, saneo y clamps ─── */

test("timeout del conector: 120000 por defecto, override y clamp a [30000, 180000]", () => {
  assert.equal(tiempos.timeoutConectorMs(), 120_000);
  process.env.SIESA_CONECTOR_TIMEOUT_MS = "90000";
  assert.equal(tiempos.timeoutConectorMs(), 90_000);
  process.env.SIESA_CONECTOR_TIMEOUT_MS = "999999";
  assert.equal(tiempos.timeoutConectorMs(), 180_000, "tope superior");
  process.env.SIESA_CONECTOR_TIMEOUT_MS = "5000";
  assert.equal(tiempos.timeoutConectorMs(), 30_000, "tope inferior");
});

test("valores basura del entorno caen al default o se topan, nunca rompen", () => {
  // "120" (segundos por error) → mínimo; "" / "abc" / 0 / negativo → default; "1e12" → máximo.
  const casos = [
    ["120", 30_000],
    ["", 120_000],
    ["abc", 120_000],
    ["0", 120_000],
    ["-5", 120_000],
    ["1e12", 180_000],
  ];
  for (const [crudo, esperado] of casos) {
    process.env.SIESA_CONECTOR_TIMEOUT_MS = crudo;
    assert.equal(tiempos.timeoutConectorMs(), esperado, `timeout con "${crudo}"`);
  }
  const presupuestos = [
    ["", 270_000],
    ["abc", 270_000],
    ["1e12", 270_000],
    ["120", 120_000], // nunca menos que el timeout del conector
  ];
  delete process.env.SIESA_CONECTOR_TIMEOUT_MS;
  for (const [crudo, esperado] of presupuestos) {
    process.env.SIESA_PRESUPUESTO_ENVIO_MS = crudo;
    assert.equal(tiempos.presupuestoEnvioMs(), esperado, `presupuesto con "${crudo}"`);
  }
});

test("el POST real al conector usa ese timeout (salida y entrada comparten postConector)", async () => {
  const despacho = { ...row, traslados_items: row.traslados_items.map((it) => ({ ...it, unidad_medida: "UND" })) };

  await importarSalidaReal(despacho);
  assert.equal(axiosPost.mock.callCount(), 1);
  assert.equal(axiosPost.mock.calls[0].arguments[2].timeout, 120_000);

  process.env.SIESA_CONECTOR_TIMEOUT_MS = "45000";
  await importarSalidaReal(despacho);
  assert.equal(axiosPost.mock.calls[1].arguments[2].timeout, 45_000);
});

test("presupuesto de envío: clamp a [timeout, 270000]", () => {
  assert.equal(tiempos.presupuestoEnvioMs(), 270_000);
  process.env.SIESA_PRESUPUESTO_ENVIO_MS = "200000";
  assert.equal(tiempos.presupuestoEnvioMs(), 200_000);
  process.env.SIESA_PRESUPUESTO_ENVIO_MS = "9999999";
  assert.equal(tiempos.presupuestoEnvioMs(), 270_000);
  process.env.SIESA_PRESUPUESTO_ENVIO_MS = "50000";
  assert.equal(tiempos.presupuestoEnvioMs(), 120_000, "no puede ser menor que un POST");
});

test("el lock es derivado y supera presupuesto + timeout, también con envs no default", async () => {
  const combinaciones = [
    {},
    { SIESA_CONECTOR_TIMEOUT_MS: "180000", SIESA_PRESUPUESTO_ENVIO_MS: "270000" },
    { SIESA_CONECTOR_TIMEOUT_MS: "30000", SIESA_PRESUPUESTO_ENVIO_MS: "60000" },
    { SIESA_CONECTOR_TIMEOUT_MS: "1e12", SIESA_PRESUPUESTO_ENVIO_MS: "1e12" },
    { SIESA_CONECTOR_TIMEOUT_MS: "abc", SIESA_PRESUPUESTO_ENVIO_MS: "" },
  ];
  for (const env of combinaciones) {
    for (const k of ENV_TOCADAS) delete process.env[k];
    Object.assign(process.env, env);
    const peorCaso = tiempos.presupuestoEnvioMs() + tiempos.timeoutConectorMs();
    assert.ok(tiempos.lockEnvioTtlS() * 1000 > peorCaso, `lock > presupuesto + timeout con ${JSON.stringify(env)}`);
    assert.ok(tiempos.lockEnvioTtlS() >= 600);
  }

  // Y es el TTL que realmente se pide al tomar el lock.
  for (const k of ENV_TOCADAS) delete process.env[k];
  process.env.SIESA_CONECTOR_TIMEOUT_MS = "180000";
  await enviarRequisicion("D1");
  assert.deepEqual(calls.lockTtl, [tiempos.lockEnvioTtlS()]);
  assert.equal(tiempos.lockEnvioTtlS(), 630);
});

test("el ajuste usa UNA constante de timeout compartida con el orquestador", () => {
  assert.equal(tiempos.AJUSTE_TIMEOUT_MS, 60_000);
  assert.equal(tiempos.AJUSTE_COSTO_MS, 2 * tiempos.AJUSTE_TIMEOUT_MS, "GET getDatosItems + POST");
});

/* ─── Ajuste automático y presupuesto ─── */

test("control: sin demora el rechazo por stock SÍ ajusta y reintenta", async () => {
  impl.rechazarPrimera = true;

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.ajuste, 1);
  assert.equal(calls.salida, 2, "rechazo + reintento tras el ajuste");
});

test("SIESA tarda en rechazar: el ajuste no cabe → no se ajusta, queda pendiente con motivo claro", async () => {
  relojSimulado();
  impl.rechazarPrimera = true;
  // 100 s de rechazo + ajuste (2 × 60 s) + POST (120 s) = 340 s > 270 s.
  impl.alSalir = () => mock.timers.tick(100_000);

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.ajuste, 0, "no se escribe en SIESA si no hay tiempo para terminar");
  assert.equal(calls.salida, 1, "tampoco se reenvía la salida");
  const msg = row.siesa_intentos_log.at(-1).error;
  assert.match(msg, /SIESA tardó 100 s en rechazar; no alcanzó el tiempo para el ajuste automático/);
  assert.match(msg, /sin existencias/, "se conserva el rechazo original");
  assert.equal(row.siesa_ajuste_estado, null, "no se marca el ajuste como fallido: nunca se intentó");
  assert.equal(row.siesa_intentos, 1, "el intento SÍ se consume: no hay bucle infinito");
});

test("el reloj del presupuesto corre desde el lock: el tiempo previo al POST también cuenta", async () => {
  relojSimulado();
  impl.rechazarPrimera = true;
  // Rechazo inmediato, pero el cuerpo del ajuste ya está en el límite: 30 s caben (30+240=270)...
  impl.alSalir = () => mock.timers.tick(30_000);
  const r = await enviarRequisicion("D1");
  assert.equal(r.estado, "enviado", "justo en el borde del presupuesto todavía cabe");

  // ...y 31 s ya no.
  Object.assign(calls, { salida: 0, entrada: 0, ajuste: 0 });
  row.siesa_estado = null;
  row.siesa_ajuste_estado = null;
  row.siesa_salida_at = null;
  row.siesa_salida_docto = null;
  impl.alSalir = (n) => mock.timers.tick(n === 1 ? 31_000 : 0);
  const r2 = await enviarRequisicion("D1");
  assert.equal(r2.estado, "pendiente");
  assert.equal(calls.ajuste, 0);
});

test("tras el ajuste, si el reintento de la salida ya no cabe: queda pendiente y el ajuste 'hecho'", async () => {
  relojSimulado();
  impl.rechazarPrimera = true;
  impl.alSalir = () => mock.timers.tick(10_000); // 10 s: el ajuste todavía cabe (10 + 240 <= 270)
  impl.alAjustar = () => mock.timers.tick(150_000); // 160 s transcurridos + 120 s de POST > 270 s

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.ajuste, 1);
  assert.equal(calls.salida, 1, "NO se reenvía la salida con el lock por vencer");
  assert.equal(row.siesa_ajuste_estado, "hecho", "la próxima corrida manda la salida sin re-ajustar");
  assert.match(row.siesa_intentos_log.at(-1).error, /ajuste quedó hecho.*sin re-ajustar/);
});

/* ─── Rondas de omisión ─── */

test("omisión: sin demora se omite el ítem rechazado y se reenvía (control)", async () => {
  impl.rechazarItem = true;

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.salida, 2);
  assert.equal(calls.itemUpdates.filter((u) => u.patch.siesa_omitido === true).length, 1);
});

test("omisión: si otra ronda (POST completo) no cabe en el presupuesto, no se abre", async () => {
  relojSimulado();
  impl.rechazarItem = true;
  impl.alSalir = () => mock.timers.tick(151_000); // 151 s + 120 s de POST > 270 s

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 1, "no se reenvía");
  assert.equal(calls.itemUpdates.length, 0, "ni se marca nada");
});

test("omisión: en el borde exacto del presupuesto (150 s) todavía cabe", async () => {
  relojSimulado();
  impl.rechazarItem = true;
  impl.alSalir = (n) => n === 1 && mock.timers.tick(150_000);

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.salida, 2);
});

test("SIESA_OMISION_MAX_MS: vacío, inválido o <= 0 se ignora; un valor chico solo puede achicar", async () => {
  relojSimulado();
  for (const crudo of ["", "abc", "0", "-1"]) {
    process.env.SIESA_OMISION_MAX_MS = crudo;
    Object.assign(calls, { salida: 0, entrada: 0, itemUpdates: [] });
    row = nuevoRow();
    impl.rechazarItem = true;
    impl.alSalir = () => {};
    const r = await enviarRequisicion("D1");
    assert.equal(r.estado, "enviado", `override "${crudo}" ignorado: se omite y se reenvía`);
  }

  // Un valor válido y chico (1 s) frena una ronda que SÍ cabría en el presupuesto (5 s transcurridos).
  process.env.SIESA_OMISION_MAX_MS = "1000";
  Object.assign(calls, { salida: 0, entrada: 0, itemUpdates: [] });
  row = nuevoRow();
  impl.alSalir = (n) => n === 1 && mock.timers.tick(5_000);
  const r = await enviarRequisicion("D1");
  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 1);

  // Un valor enorme NO agranda: el presupuesto sigue mandando.
  process.env.SIESA_OMISION_MAX_MS = "99999999";
  Object.assign(calls, { salida: 0, entrada: 0, itemUpdates: [] });
  row = nuevoRow();
  impl.alSalir = (n) => n === 1 && mock.timers.tick(200_000);
  const r2 = await enviarRequisicion("D1");
  assert.equal(r2.estado, "pendiente");
  assert.equal(calls.salida, 1);
});

/* ─── Cron: presupuesto de la corrida (reloj inyectado) ─── */

test("cron: umbral derivado = 290 s - 20 s - presupuesto; el env solo puede achicarlo", () => {
  assert.equal(tiempos.cronInicioMaxMs(), 0, "con presupuesto 270 s no sobra margen para un segundo envío");
  process.env.SIESA_PRESUPUESTO_ENVIO_MS = "120000";
  assert.equal(tiempos.cronInicioMaxMs(), 150_000);
  process.env.SIESA_CRON_INICIO_MAX_MS = "60000";
  assert.equal(tiempos.cronInicioMaxMs(), 60_000, "achica");
  process.env.SIESA_CRON_INICIO_MAX_MS = "999999";
  assert.equal(tiempos.cronInicioMaxMs(), 150_000, "no agranda");
  for (const crudo of ["", "abc", "0", "-3"]) {
    process.env.SIESA_CRON_INICIO_MAX_MS = crudo;
    assert.equal(tiempos.cronInicioMaxMs(), 150_000, `"${crudo}" se ignora`);
  }
});

test("cron: el primer envío siempre arranca; con presupuesto por defecto los demás quedan para la próxima corrida", async () => {
  impl.lista = [{ id: "D1" }, { id: "D1" }, { id: "D1" }];
  let t = 0;
  impl.alSalir = () => {
    t += 5_000; // el primer envío "tarda" 5 s
  };

  const r = await reintentarPendientes(20, { ahora: () => t });

  assert.equal(r.procesados, 1);
  assert.equal(r.omitidosPorTiempo, 2);
  assert.equal(calls.salida, 1);
  assert.equal(r.resultados.length, 1);
});

test("cron: con presupuesto menor sí encadena envíos hasta que no caben", async () => {
  process.env.SIESA_PRESUPUESTO_ENVIO_MS = "120000"; // umbral derivado: 150 s
  impl.lista = [{ id: "D1" }, { id: "D1" }, { id: "D1" }];
  // Lecturas del reloj: inicio de la corrida (0 s), antes del 2.º envío (100 s: cabe), antes del 3.º (200 s: no).
  const lecturas = [0, 100_000, 200_000];

  const r = await reintentarPendientes(20, { ahora: () => lecturas.shift() });

  assert.equal(r.procesados, 2);
  assert.equal(r.omitidosPorTiempo, 1);
});

test("cron: sin demora (borde: elapsed == umbral) se procesan todos y omitidosPorTiempo es 0", async () => {
  impl.lista = [{ id: "D1" }, { id: "D1" }];

  const r = await reintentarPendientes(20, { ahora: () => 0 });

  assert.equal(r.procesados, 2);
  assert.equal(r.omitidosPorTiempo, 0);
});

test("cron: sin pendientes mantiene la forma del resultado", async () => {
  impl.lista = [];

  const r = await reintentarPendientes();

  assert.deepEqual(r, { procesados: 0, enviados: 0, omitidosPorTiempo: 0, resultados: [] });
});
