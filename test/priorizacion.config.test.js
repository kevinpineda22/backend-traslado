import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Config `priorizacion` (spec D1). Clave PROPIA en traslados_config: nunca toca
   la clave `reposicion` (Config.guardar reescribe el valor entero de la suya).
   ============================================================================= */

let bd;
let ConfigModel;
let validators;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/config/supabase.js", { supabase: { from: (t) => bd.supabase.from(t) } });
  ConfigModel = await import("../src/models/Config.model.js");
  ({ validators } = await import("../src/middleware/validators.js"));
});

beforeEach(() => {
  bd = crearBD({ traslados_config: [] });
});

const filaDe = (clave) => bd.tablas.traslados_config.find((r) => r.clave === clave);

const DEFAULTS = {
  activa: false,
  activadaAt: null,
  diasRotacion: 8,
  umbralRevision: 0.3,
  cupoInicial: 120,
  cupoExtra: 40,
  umbralTrasladoPequeno: 60,
  bloquePisoActivo: false,
  categoriasPisoLlano: [],
  riesgo: { veces: 3, ventana: 5 },
};

test("sin fila en la BD: defaults con la bandera APAGADA", async () => {
  assert.deepEqual(await ConfigModel.obtenerPriorizacion(), DEFAULTS);
});

test("el saneo completa con defaults lo que falte o venga inválido", () => {
  const { sanearPriorizacion } = ConfigModel;
  assert.deepEqual(sanearPriorizacion({}), DEFAULTS);
  assert.deepEqual(sanearPriorizacion(null), DEFAULTS);
  const r = sanearPriorizacion({
    activa: "si", // no booleano → default
    diasRotacion: -2, // inválido → default
    umbralRevision: 7, // fuera de (0,1] → default
    cupoInicial: 0, // debe ser > 0 → default
    cupoExtra: "abc",
    riesgo: { veces: 9, ventana: 5 }, // veces > ventana: se acota a la ventana
  });
  assert.equal(r.activa, false);
  assert.equal(r.diasRotacion, 8);
  assert.equal(r.umbralRevision, 0.3);
  assert.equal(r.cupoInicial, 120);
  assert.equal(r.cupoExtra, 40);
  assert.deepEqual(r.riesgo, { veces: 5, ventana: 5 });
});

test("el saneo respeta valores válidos y redondea los enteros", () => {
  const r = ConfigModel.sanearPriorizacion({
    activa: true,
    activadaAt: "2026-11-01T10:00:00.000Z",
    diasRotacion: 10,
    umbralRevision: 0.5,
    cupoInicial: 99.7,
    cupoExtra: 25,
    umbralTrasladoPequeno: 35.4,
    riesgo: { veces: 2, ventana: 4 },
  });
  assert.deepEqual(r, {
    activa: true,
    activadaAt: "2026-11-01T10:00:00.000Z",
    diasRotacion: 10,
    umbralRevision: 0.5,
    cupoInicial: 100,
    cupoExtra: 25,
    umbralTrasladoPequeno: 35,
    bloquePisoActivo: false,
    categoriasPisoLlano: [],
    riesgo: { veces: 2, ventana: 4 },
  });
  assert.equal(ConfigModel.sanearPriorizacion({ activadaAt: "no es fecha" }).activadaAt, null);
});

test("umbralTrasladoPequeno: default 60, 0 = apagado es válido; inválido o ausente = default", () => {
  const u = (v) => ConfigModel.sanearPriorizacion({ umbralTrasladoPequeno: v }).umbralTrasladoPequeno;
  assert.equal(ConfigModel.PRIORIZACION_DEFAULT.umbralTrasladoPequeno, 60);
  assert.equal(u(0), 0);
  assert.equal(u("0"), 0);
  assert.equal(u(45.6), 46);
  assert.equal(u(undefined), 60);
  assert.equal(u(null), 60);
  assert.equal(u(""), 60);
  assert.equal(u(false), 60);
  assert.equal(u(-5), 60);
  assert.equal(u("abc"), 60);
  assert.equal(ConfigModel.sanearPriorizacion({}).umbralTrasladoPequeno, 60);
});

test("guardar conserva umbralTrasladoPequeno vigente si la entrada no lo trae, y 0 se persiste", async () => {
  bd.tablas.traslados_config.push({ clave: "priorizacion", valor: { ...DEFAULTS, umbralTrasladoPequeno: 30 } });
  assert.equal((await ConfigModel.guardarPriorizacion({ cupoExtra: 10 })).umbralTrasladoPequeno, 30);
  assert.equal((await ConfigModel.guardarPriorizacion({ umbralTrasladoPequeno: 0 })).umbralTrasladoPequeno, 0);
  assert.equal(filaDe("priorizacion").valor.umbralTrasladoPequeno, 0);
});

test("bloque de piso (069): defaults apagado y lista vacía", () => {
  assert.equal(ConfigModel.PRIORIZACION_DEFAULT.bloquePisoActivo, false);
  assert.deepEqual(ConfigModel.PRIORIZACION_DEFAULT.categoriasPisoLlano, []);
  const r = ConfigModel.sanearPriorizacion({});
  assert.equal(r.bloquePisoActivo, false);
  assert.deepEqual(r.categoriasPisoLlano, []);
});

test("bloque de piso: el saneo recorta, descarta vacíos y no-strings, y deduplica por clave normalizada", () => {
  const lista = (v) => ConfigModel.sanearPriorizacion({ categoriasPisoLlano: v }).categoriasPisoLlano;
  assert.deepEqual(lista(["  PAPEL HIGIENICO ", "", "   ", 7, null, { a: 1 }, "CARBON"]), ["PAPEL HIGIENICO", "CARBON"]);
  // "Carbón" y "CARBON" son la misma clave normalizada: se conserva la primera escritura.
  assert.deepEqual(lista(["Carbón", "CARBON", " carbon "]), ["Carbón"]);
  assert.deepEqual(lista(["PAÑITOS", "Pañitos", "PANITOS"]), ["PAÑITOS"]);
  // No es un array → default.
  assert.deepEqual(lista("CARBON"), []);
  assert.deepEqual(lista({ 0: "CARBON" }), []);
  assert.deepEqual(lista(undefined), []);
  // Tope de 50 entradas y 80 caracteres por nombre.
  const muchas = Array.from({ length: 80 }, (_, i) => `CAT ${i}`);
  assert.equal(lista(muchas).length, 50);
  assert.deepEqual(lista(["x".repeat(81), "x".repeat(80)]), ["x".repeat(80)]);
  assert.equal(ConfigModel.sanearPriorizacion({ bloquePisoActivo: true }).bloquePisoActivo, true);
  assert.equal(ConfigModel.sanearPriorizacion({ bloquePisoActivo: "si" }).bloquePisoActivo, false);
});

test("bloque de piso: guardar REEMPLAZA la lista (no fusiona) y conserva lo vigente si falta", async () => {
  await ConfigModel.guardarPriorizacion({ bloquePisoActivo: true, categoriasPisoLlano: ["A", "B"] });
  assert.deepEqual(filaDe("priorizacion").valor.categoriasPisoLlano, ["A", "B"]);
  const r1 = await ConfigModel.guardarPriorizacion({ categoriasPisoLlano: ["C"] });
  assert.deepEqual(r1.categoriasPisoLlano, ["C"]);
  assert.equal(r1.bloquePisoActivo, true);
  // Sin las claves: se conservan.
  const r2 = await ConfigModel.guardarPriorizacion({ cupoExtra: 10 });
  assert.deepEqual(r2.categoriasPisoLlano, ["C"]);
  assert.equal(r2.bloquePisoActivo, true);
  // Apagar el interruptor no borra la lista.
  const r3 = await ConfigModel.guardarPriorizacion({ bloquePisoActivo: false });
  assert.equal(r3.bloquePisoActivo, false);
  assert.deepEqual(r3.categoriasPisoLlano, ["C"]);
  // Lista vacía explícita sí la vacía.
  assert.deepEqual((await ConfigModel.guardarPriorizacion({ categoriasPisoLlano: [] })).categoriasPisoLlano, []);
});

test("activadaAt se sella cuando la bandera pasa de false a true", async () => {
  const antes = Date.now();
  const r = await ConfigModel.guardarPriorizacion({ activa: true });
  assert.equal(r.activa, true);
  const t = Date.parse(r.activadaAt);
  assert.ok(t >= antes && t <= Date.now(), "activadaAt es el momento del cambio");
  assert.equal(filaDe("priorizacion").valor.activadaAt, r.activadaAt, "queda persistido");
});

test("guardar con la bandera YA activa no mueve activadaAt (y el cliente no lo puede fijar)", async () => {
  bd.tablas.traslados_config.push({
    clave: "priorizacion",
    valor: { ...DEFAULTS, activa: true, activadaAt: "2026-11-01T10:00:00.000Z" },
  });
  const r = await ConfigModel.guardarPriorizacion({
    activa: true,
    diasRotacion: 12,
    activadaAt: "2030-01-01T00:00:00.000Z", // se ignora
  });
  assert.equal(r.activadaAt, "2026-11-01T10:00:00.000Z");
  assert.equal(r.diasRotacion, 12);
});

test("apagar conserva activadaAt; volver a prender lo re-sella", async () => {
  bd.tablas.traslados_config.push({
    clave: "priorizacion",
    valor: { ...DEFAULTS, activa: true, activadaAt: "2026-11-01T10:00:00.000Z" },
  });
  const off = await ConfigModel.guardarPriorizacion({ activa: false });
  assert.equal(off.activa, false);
  assert.equal(off.activadaAt, "2026-11-01T10:00:00.000Z");

  const on = await ConfigModel.guardarPriorizacion({ activa: true });
  assert.notEqual(on.activadaAt, "2026-11-01T10:00:00.000Z");
  assert.ok(Date.parse(on.activadaAt) > Date.parse("2026-11-01T10:00:00.000Z"));
});

test("una clave ausente en la entrada conserva lo vigente (no vuelve al default)", async () => {
  bd.tablas.traslados_config.push({
    clave: "priorizacion",
    valor: { ...DEFAULTS, cupoInicial: 200, riesgo: { veces: 2, ventana: 4 } },
  });
  const r = await ConfigModel.guardarPriorizacion({ cupoExtra: 10 });
  assert.equal(r.cupoInicial, 200);
  assert.deepEqual(r.riesgo, { veces: 2, ventana: 4 });
  assert.equal(r.cupoExtra, 10);
});

test("NO toca la clave `reposicion` ni la de alertas", async () => {
  bd.tablas.traslados_config.push(
    { clave: "reposicion", valor: { llano: { A: 9, B: 9, C: 9 } } },
    { clave: "alertas", valor: { inactivar: { activa: true, horas: 3 } } },
  );
  await ConfigModel.guardarPriorizacion({ activa: true, cupoInicial: 50 });
  assert.deepEqual(filaDe("reposicion").valor, { llano: { A: 9, B: 9, C: 9 } });
  assert.deepEqual(filaDe("alertas").valor, { inactivar: { activa: true, horas: 3 } });
  // Y al revés: guardar reposición no pisa la priorización.
  await ConfigModel.guardar({ llano: { A: 2, B: 2, C: 2 } });
  assert.equal(filaDe("priorizacion").valor.cupoInicial, 50);
});

test("`obtener()` de reposición sigue devolviendo exactamente sus tres claves", async () => {
  const r = await ConfigModel.obtener();
  assert.deepEqual(Object.keys(r), ["llano", "machado", "general"]);
});

test("validador PUT: rechaza umbral fuera de rango y cupo no positivo; acepta parcial", () => {
  const corre = (body) => {
    let status = null;
    let paso = false;
    validators.configPriorizacion(
      { body },
      { status: (s) => ({ json: () => { status = s; } }) },
      () => { paso = true; },
    );
    return { status, paso };
  };
  assert.deepEqual(corre({ activa: true }), { status: null, paso: true });
  assert.equal(corre({ umbralRevision: 1.5 }).status, 400);
  assert.equal(corre({ cupoInicial: 0 }).status, 400);
  assert.equal(corre({ diasRotacion: -1 }).status, 400);
  assert.equal(corre({ activa: "si" }).status, 400);
  // Traslado pequeño: 0 (apagado) y enteros >= 0 pasan; negativo o decimal no.
  assert.deepEqual(corre({ umbralTrasladoPequeno: 0 }), { status: null, paso: true });
  assert.deepEqual(corre({ umbralTrasladoPequeno: 60 }), { status: null, paso: true });
  assert.equal(corre({ umbralTrasladoPequeno: -1 }).status, 400);
  assert.equal(corre({ umbralTrasladoPequeno: 1.5 }).status, 400);
  assert.equal(corre({ umbralTrasladoPequeno: "60" }).status, 400);
  // Bloque de piso (069).
  assert.deepEqual(corre({ bloquePisoActivo: true, categoriasPisoLlano: ["CARBON", "PAÑITOS"] }), { status: null, paso: true });
  assert.deepEqual(corre({ categoriasPisoLlano: [] }), { status: null, paso: true });
  assert.equal(corre({ bloquePisoActivo: "si" }).status, 400);
  assert.equal(corre({ categoriasPisoLlano: "CARBON" }).status, 400);
  assert.equal(corre({ categoriasPisoLlano: [""] }).status, 400);
  assert.equal(corre({ categoriasPisoLlano: ["   "] }).status, 400);
  assert.equal(corre({ categoriasPisoLlano: [5] }).status, 400);
  assert.equal(corre({ categoriasPisoLlano: Array.from({ length: 51 }, (_, i) => `C${i}`) }).status, 400);
  assert.equal(corre({ categoriasPisoLlano: ["x".repeat(81)] }).status, 400);
});

test("controlador GET/PUT /config/priorizacion responde { ok, data } y deja la clave guardada", async () => {
  const Controller = await import("../src/controllers/config.controller.js");
  const res = () => {
    const r = { cuerpo: null, json(b) { r.cuerpo = b; return r; } };
    return r;
  };

  const get = res();
  await Controller.obtenerPriorizacion({}, get, assert.fail);
  assert.deepEqual(get.cuerpo, { ok: true, data: { ...DEFAULTS, activa_efectiva: false } });

  const put = res();
  await Controller.guardarPriorizacion({ body: { activa: true, cupoInicial: 80 } }, put, assert.fail);
  assert.equal(put.cuerpo.ok, true);
  assert.equal(put.cuerpo.data.activa, true);
  assert.equal(put.cuerpo.data.cupoInicial, 80);
  assert.equal(filaDe("priorizacion").valor.cupoInicial, 80);
});
