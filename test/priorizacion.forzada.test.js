import { test, mock, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   TRASLADOS_PRIORIZACION_FORZADA: fuerza `activa: true` SOLO en este proceso y SOLO
   con el sandbox prendido. Es para probar la cola en local sin prender la bandera
   real (la tabla es compartida con producción). Se aplica en el ÚNICO punto de
   lectura (`ConfigModel.obtenerPriorizacion`), así que cola, resolución,
   clasificación, candado y GET grupos ven el mismo valor.
   ============================================================================= */

let bd;
let ConfigModel;
let Priorizacion;
let Sandbox;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

const ENV_KEYS = ["TRASLADOS_SANDBOX", "TRASLADOS_PRIORIZACION_FORZADA", "NODE_ENV", "VERCEL"];
const guardado = {};

before(async () => {
  mockModulo("../src/config/supabase.js", { supabase: { from: (t) => bd.supabase.from(t) } });
  ConfigModel = await import("../src/models/Config.model.js");
  Priorizacion = await import("../src/services/priorizacion.service.js");
  Sandbox = await import("../src/config/sandbox.js");
});

beforeEach(() => {
  for (const k of ENV_KEYS) {
    guardado[k] = process.env[k];
    delete process.env[k];
  }
  bd = crearBD({
    traslados_config: [
      {
        clave: "priorizacion",
        valor: { activa: false, diasRotacion: 12, cupoInicial: 77, cupoExtra: 9, umbralRevision: 0.5 },
      },
    ],
  });
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (guardado[k] === undefined) delete process.env[k];
    else process.env[k] = guardado[k];
  }
});

test("con sandbox + variable: la bandera sale activa y el resto de la config queda como en la BD", async () => {
  process.env.TRASLADOS_SANDBOX = "true";
  process.env.TRASLADOS_PRIORIZACION_FORZADA = "true";
  const c = await ConfigModel.obtenerPriorizacion();
  assert.equal(c.activa, true);
  assert.equal(c.diasRotacion, 12);
  assert.equal(c.cupoInicial, 77);
  assert.equal(c.cupoExtra, 9);
  assert.equal(c.umbralRevision, 0.5);
  assert.equal(c.activadaAt, null, "no se inventa activadaAt");
});

test("sin sandbox la variable se IGNORA", async () => {
  process.env.TRASLADOS_PRIORIZACION_FORZADA = "true";
  assert.equal((await ConfigModel.obtenerPriorizacion()).activa, false);
  process.env.TRASLADOS_SANDBOX = "false";
  assert.equal((await ConfigModel.obtenerPriorizacion()).activa, false);
});

test("en producción el sandbox no cuenta: la variable se ignora", async () => {
  process.env.NODE_ENV = "production";
  process.env.TRASLADOS_SANDBOX = "true";
  process.env.TRASLADOS_PRIORIZACION_FORZADA = "true";
  assert.equal(Sandbox.priorizacionForzada(), false);
  assert.equal((await ConfigModel.obtenerPriorizacion()).activa, false);
});

test("en Vercel nunca se fuerza, aunque NODE_ENV no diga production", async () => {
  process.env.VERCEL = "1";
  process.env.TRASLADOS_SANDBOX = "true";
  process.env.TRASLADOS_PRIORIZACION_FORZADA = "true";
  assert.equal(Sandbox.priorizacionForzada(), false);
  assert.equal((await ConfigModel.obtenerPriorizacion()).activa, false);
});

test("sandbox sin la variable: no cambia nada", async () => {
  process.env.TRASLADOS_SANDBOX = "true";
  assert.equal((await ConfigModel.obtenerPriorizacion()).activa, false);
});

test("guardar NO persiste la bandera forzada (se escribe lo de la BD, no el override)", async () => {
  process.env.TRASLADOS_SANDBOX = "true";
  process.env.TRASLADOS_PRIORIZACION_FORZADA = "true";
  const r = await ConfigModel.guardarPriorizacion({ cupoExtra: 11 });
  assert.equal(r.activa, false);
  const fila = bd.tablas.traslados_config.find((x) => x.clave === "priorizacion");
  assert.equal(fila.valor.activa, false);
  assert.equal(fila.valor.cupoExtra, 11);
});

async function getPriorizacionHttp() {
  const { obtenerPriorizacion } = await import("../src/controllers/config.controller.js");
  let cuerpo;
  await obtenerPriorizacion({}, { json: (b) => (cuerpo = b) }, (e) => {
    throw e;
  });
  return cuerpo.data;
}

test("GET /config/priorizacion: con override `activa` sigue CRUDA y `activa_efectiva` es true", async () => {
  process.env.TRASLADOS_SANDBOX = "true";
  process.env.TRASLADOS_PRIORIZACION_FORZADA = "true";
  const d = await getPriorizacionHttp();
  assert.equal(d.activa, false, "el admin no ve ni re-guarda el valor forzado");
  assert.equal(d.activa_efectiva, true);
});

test("GET /config/priorizacion: sin override `activa_efectiva` refleja el valor real", async () => {
  assert.equal((await getPriorizacionHttp()).activa_efectiva, false);
  bd.tablas.traslados_config[0].valor.activa = true;
  const d = await getPriorizacionHttp();
  assert.equal(d.activa, true);
  assert.equal(d.activa_efectiva, true);
});

test("PUT: `activa_efectiva` enviado de vuelta se descarta (el schema lo recorta)", async () => {
  const { validators } = await import("../src/middleware/validators.js");
  let body;
  const req = { body: { cupoExtra: 11, activa_efectiva: true } };
  await new Promise((resolve) => {
    validators.configPriorizacion(req, { status: () => ({ json: resolve }) }, () => {
      body = req.body;
      resolve();
    });
  });
  assert.equal("activa_efectiva" in body, false);
});

test("contextoPriorizacion: Llano con override devuelve contexto; Machado sigue null y sin consultas", async () => {
  process.env.TRASLADOS_SANDBOX = "true";
  process.env.TRASLADOS_PRIORIZACION_FORZADA = "true";
  const ctx = await Priorizacion.contextoPriorizacion("00401");
  assert.ok(ctx, "Llano con la bandera forzada tiene contexto");
  assert.equal(ctx.config.activa, true);
  assert.equal(ctx.config.cupoInicial, 77);

  let consultas = 0;
  bd.hooks.antesDe = () => {
    consultas++;
  };
  assert.equal(await Priorizacion.contextoPriorizacion("01201"), null);
  assert.equal(consultas, 0, "el flujo sin priorizacion no lee la config");
});

test("si la lectura falla, el override NO fabrica config: sigue 503 en modo estricto", async () => {
  process.env.TRASLADOS_SANDBOX = "true";
  process.env.TRASLADOS_PRIORIZACION_FORZADA = "true";
  bd.hooks.antesDe = (tabla) => {
    if (tabla === "traslados_config") return { error: { message: "boom" } };
  };
  await assert.rejects(
    () => Priorizacion.contextoPriorizacion("00401", { estricto: true }),
    (e) => e.status === 503 || e.statusCode === 503 || e.code === "CONFIG_NO_DISPONIBLE",
  );
  await assert.rejects(() => ConfigModel.obtenerPriorizacion(), /priorización/);
});

test("avisoPriorizacionForzada: describe los tres casos para el arranque", () => {
  assert.equal(Sandbox.avisoPriorizacionForzada(), null, "sin variable no dice nada");
  process.env.TRASLADOS_PRIORIZACION_FORZADA = "true";
  assert.match(Sandbox.avisoPriorizacionForzada(), /IGNORA/);
  process.env.TRASLADOS_SANDBOX = "true";
  assert.match(Sandbox.avisoPriorizacionForzada(), /PRIORIZACION FORZADA \(solo local\)/);
});
