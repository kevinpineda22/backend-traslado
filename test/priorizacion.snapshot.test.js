import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Foto de la priorización al publicar (spec D2 R2.5) y registro de revisión de
   buckets (spec D3 R3.1, R3.3). Todo bajo la bandera `priorizacion.activa`:
   apagada (o Machado) NO escribe ni lee ninguna columna/tabla de la 045.
   ============================================================================= */

const LLANO = "00401";
const MACHADO = "01201";

let bd;
let configPriorizacion;
let configFalla = false;
let validators;
let DespachoService;
let DespachoModel;
let Priorizacion;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/config/supabase.js", { supabase: { from: (t) => bd.supabase.from(t) } });
  mockModulo("../src/models/Config.model.js", {
    obtener: async () => ({
      llano: { A: 1, B: 3, C: 5 },
      machado: { A: 2, B: 4, C: 6 },
      general: { periodoCubrimiento: null },
    }),
    obtenerPriorizacion: async () => {
      if (configFalla) throw new Error("Error al leer config de priorización: fetch failed");
      return configPriorizacion;
    },
  });
  mockModulo("../src/services/notificacionesTraslado.service.js", {
    notificarRecoleccionCerrada: async () => {},
    enviarComparativoAuditoria: async () => {},
    enviarErrorSiesa: async () => {},
    enviarInciertoSiesa: async () => {},
    enviarManifiestoCarga: async () => {},
  });
  mockModulo("../src/services/requisicion.service.js", {
    enviarRequisicion: async () => ({ estado: "enviado" }),
  });
  mockModulo("../src/services/siesaTransito.consulta.js", { consultaConfigurada: () => false });
  mockModulo("../src/services/siesaStock.service.js", { getStockLote: async () => ({}) });
  mockModulo("../src/services/analitica.service.js", { analitica: async () => ({}) });
  mockModulo("../src/services/snapshot.service.js", {
    leerBodegas: async () => [],
    leerBodegasItems: async () => [],
  });
  mockModulo("../src/models/Capacidad.model.js", {
    mapaCapacidades: async () => new Map(),
    factoresDeItem: async () => new Map(),
  });
  mockModulo("../src/models/PortafolioExtra.model.js", {
    codigosDe: async () => new Set(),
    extrasSinOrigen: async () => [],
  });
  mockModulo("../src/models/Catalogo.model.js", { porCodigos: async () => new Map() });

  DespachoModel = await import("../src/models/Despacho.model.js");
  DespachoService = await import("../src/services/despacho.service.js");
  Priorizacion = await import("../src/services/priorizacion.service.js");
  ({ validators } = await import("../src/middleware/validators.js"));
});

beforeEach(() => {
  configFalla = false;
  bd = crearBD({
    traslados_despachos: [],
    traslados_items: [],
    traslados_firmas: [],
    traslados_revision_buckets: [],
  });
  configPriorizacion = {
    activa: true,
    activadaAt: "2026-11-01T10:00:00.000Z",
    diasRotacion: 8,
    umbralRevision: 0.3,
    cupoInicial: 120,
    cupoExtra: 40,
    riesgo: { veces: 3, ventana: 5 },
  };
});

/** Ítem como lo manda el panel del admin (snapshot de lo que ve). */
const item = (codigo, extra = {}) => ({
  codigo_item: codigo,
  descripcion: `Producto ${codigo}`,
  unidad_medida: "UND",
  factor: 1,
  rotacion: "A",
  stock_origen: 50,
  stock_destino: 0,
  consumo_destino: 10,
  stock_seguridad: 0,
  sugerido: 20,
  cantidad: 5,
  clase: "A",
  ...extra,
});

const filasItems = () => bd.tablas.traslados_items;
const filasRevision = () => bd.tablas.traslados_revision_buckets;

/* ── aFilaItem: solo agrega clase/bucket cuando vienen ──────────────────── */

test("aFilaItem: un ítem con bucket persiste clase y bucket", async () => {
  await DespachoModel.create({
    destino: LLANO,
    flujo: "llano",
    items: [item("100", { bucket: 1 })],
  });
  assert.equal(filasItems().length, 1);
  assert.equal(filasItems()[0].clase, "A");
  assert.equal(filasItems()[0].bucket, 1);
});

test("aFilaItem: sin bucket NO escribe las llaves (compatible con 045 sin aplicar)", async () => {
  await DespachoModel.create({
    destino: LLANO,
    flujo: "llano",
    items: [item("100")], // trae `clase` del cliente pero no `bucket`
  });
  assert.equal(filasItems().length, 1);
  assert.equal(Object.hasOwn(filasItems()[0], "clase"), false);
  assert.equal(Object.hasOwn(filasItems()[0], "bucket"), false);
});

/* ── Foto al publicar (DespachoService.crear) ───────────────────────────── */

test("bandera ON, Llano: crear persiste clase, bucket y stock_seguridad calculados por el backend", async () => {
  await DespachoService.crear({
    destino: LLANO,
    flujo: "llano",
    items: [
      item("100", { clase: "A", stock_destino: 0, consumo_destino: 10 }), // A inv 0 → bucket 1
      // B con inv 20 <= 10*3=30 → bucket 5; el cliente mandó stock_seguridad 0 (viejo)
      item("200", { clase: "B", stock_destino: 20, consumo_destino: 10, stock_seguridad: 0 }),
      item("300", { clase: "ninguno", stock_destino: 7, consumo_destino: 1 }), // bucket 9
    ],
  });
  const por = Object.fromEntries(filasItems().map((f) => [f.codigo_item, f]));
  assert.equal(por["100"].bucket, 1);
  assert.equal(por["100"].clase, "A");
  assert.equal(por["100"].stock_seguridad, 10); // 10 × cadencia A (1)
  assert.equal(por["100"].stock_destino, 0);
  assert.equal(por["200"].bucket, 5);
  assert.equal(por["200"].stock_seguridad, 30); // 10 × cadencia B (3)
  assert.equal(por["200"].stock_destino, 20);
  assert.equal(por["300"].bucket, 9);
  assert.equal(por["300"].clase, "ninguno");
});

test("bandera OFF, Llano: nada de la 045 (ni siquiera si el cliente manda clase)", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  await DespachoService.crear({
    destino: LLANO,
    flujo: "llano",
    items: [item("100", { clase: "A", bucket: 1 })],
    universo: { 1: 4 },
  });
  assert.equal(filasItems().length, 1);
  assert.equal(Object.hasOwn(filasItems()[0], "bucket"), false);
  assert.equal(Object.hasOwn(filasItems()[0], "clase"), false);
  assert.equal(filasRevision().length, 0);
  assert.equal(
    bd.log.some((l) => l.tabla === "traslados_revision_buckets"),
    false,
    "con la bandera apagada no se toca la tabla de revisión",
  );
});

test("Machado: nunca se enriquece ni se registra revisión, aunque la bandera esté ON", async () => {
  await DespachoService.crear({
    destino: MACHADO,
    flujo: "machado",
    items: [item("100", { clase: "A", bucket: 1 })],
    universo: { 1: 4 },
  });
  assert.equal(filasItems().length, 1);
  assert.equal(Object.hasOwn(filasItems()[0], "bucket"), false);
  assert.equal(filasRevision().length, 0);
});

/* ── Registro de revisión al publicar ───────────────────────────────────── */

test("revisión: 30% del bucket publicado cuenta como revisado; 27% no (R3.1 S4)", async () => {
  // Bucket 1: 3 de 10 = 30% → revisado. Bucket 3: 3 de 11 ≈ 27% → NO.
  await DespachoService.crear({
    destino: LLANO,
    flujo: "llano",
    universo: { 1: 10, 3: 11 },
    items: [
      item("a1", { clase: "A", stock_destino: 0 }),
      item("a2", { clase: "A", stock_destino: 0 }),
      item("a3", { clase: "A", stock_destino: 0 }),
      item("b1", { clase: "B", stock_destino: 0 }),
      item("b2", { clase: "B", stock_destino: 0 }),
      item("b3", { clase: "B", stock_destino: 0 }),
    ],
  });
  const por = Object.fromEntries(filasRevision().map((r) => [r.bucket, r]));
  assert.equal(filasRevision().length, 2);
  assert.equal(por[1].publicados, 3);
  assert.equal(por[1].universo, 10);
  assert.equal(por[1].revisado, true);
  assert.equal(por[3].publicados, 3);
  assert.equal(por[3].universo, 11);
  assert.equal(por[3].revisado, false);
  assert.equal(por[1].destino, LLANO);
  assert.ok(por[1].despacho_id, "queda ligada al despacho publicado");
});

test("revisión: 29 de 100 no revisa, 30 de 100 sí (límite exacto)", async () => {
  const mk = (n, pref) =>
    Array.from({ length: n }, (_, i) => item(`${pref}${i}`, { clase: "A", stock_destino: 0 }));
  await DespachoService.crear({ destino: LLANO, flujo: "llano", universo: { 1: 100 }, items: mk(29, "x") });
  assert.equal(filasRevision()[0].revisado, false);
  bd.tablas.traslados_revision_buckets = [];
  await DespachoService.crear({ destino: LLANO, flujo: "llano", universo: { 1: 100 }, items: mk(30, "y") });
  assert.equal(filasRevision()[0].revisado, true);
});

test("revisión: un código en varias UM cuenta UNA vez como publicado", async () => {
  await DespachoService.crear({
    destino: LLANO,
    flujo: "llano",
    universo: { 1: 2 },
    items: [
      item("a1", { clase: "A", stock_destino: 0, unidad_medida: "UND" }),
      item("a1", { clase: "A", stock_destino: 0, unidad_medida: "CJ", factor: 12 }),
    ],
  });
  assert.equal(filasRevision()[0].publicados, 1);
  assert.equal(filasRevision()[0].revisado, true); // 1 de 2 = 50%
});

test("revisión: sin `universo` o para buckets que no se publicaron no se registra nada", async () => {
  await DespachoService.crear({
    destino: LLANO,
    flujo: "llano",
    items: [item("a1", { clase: "A", stock_destino: 0 })],
  });
  assert.equal(filasRevision().length, 0);
  await DespachoService.crear({
    destino: LLANO,
    flujo: "llano",
    universo: { 8: 5 }, // el bucket 8 no está en lo publicado
    items: [item("a2", { clase: "A", stock_destino: 0 })],
  });
  assert.equal(filasRevision().length, 0);
});

test("revisión: si el insert falla, la publicación igual se hizo (no se rompe)", async () => {
  bd.hooks.antesDe = async (tabla, op) =>
    tabla === "traslados_revision_buckets" && op === "insert"
      ? { error: { message: 'relation "traslados_revision_buckets" does not exist', code: "42P01" } }
      : undefined;
  const r = await DespachoService.crear({
    destino: LLANO,
    flujo: "llano",
    universo: { 1: 1 },
    items: [item("a1", { clase: "A", stock_destino: 0 })],
  });
  assert.ok(r.id);
  assert.equal(filasItems().length, 1);
});

test("borrador: agregar al listado estampa el bucket pero NO registra revisión (no se publicó)", async () => {
  const r = await DespachoService.agregarAlListado({
    origen: "00301",
    destino: LLANO,
    flujo: "llano",
    universo: { 1: 1 },
    items: [item("a1", { clase: "A", stock_destino: 0 })],
  });
  assert.equal(r.creado, true);
  assert.equal(filasItems()[0].bucket, 1);
  assert.equal(filasRevision().length, 0);
});

test("finalizar el borrador registra la revisión con los buckets ya estampados", async () => {
  const r = await DespachoService.agregarAlListado({
    origen: "00301",
    destino: LLANO,
    flujo: "llano",
    items: [
      item("a1", { clase: "A", stock_destino: 0 }),
      item("a2", { clase: "A", stock_destino: 0 }),
      item("c1", { clase: "C", stock_destino: 0 }),
    ],
  });
  await DespachoService.finalizarListado(r.despacho.id, null, { universo: { 1: 4, 4: 100 } });
  const por = Object.fromEntries(filasRevision().map((x) => [x.bucket, x]));
  assert.equal(por[1].publicados, 2);
  assert.equal(por[1].revisado, true); // 2 de 4
  assert.equal(por[4].publicados, 1);
  assert.equal(por[4].revisado, false); // 1 de 100
  assert.equal(por[1].despacho_id, r.despacho.id);
});

test("finalizar con la bandera apagada no toca la tabla de revisión ni lee `bucket`", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  const r = await DespachoService.agregarAlListado({
    origen: "00301",
    destino: LLANO,
    flujo: "llano",
    items: [item("a1")],
  });
  await DespachoService.finalizarListado(r.despacho.id, null, { universo: { 1: 1 } });
  assert.equal(filasRevision().length, 0);
});

/* ── GET revisión ───────────────────────────────────────────────────────── */

const AHORA = new Date("2026-11-30T12:00:00.000Z");

test("obtenerRevision: bucket nunca revisado usa activadaAt como referencia", async () => {
  configPriorizacion = { ...configPriorizacion, activadaAt: "2026-11-21T12:00:00.000Z" }; // 9 días
  const r = await Priorizacion.obtenerRevision(LLANO, { ahora: AHORA });
  assert.equal(r.length, 9);
  const b3 = r.find((x) => x.bucket === 3);
  assert.deepEqual(b3, {
    bucket: 3,
    ultimaRevision: null,
    referencia: "2026-11-21T12:00:00.000Z",
    diasSinRevision: 9,
  });
});

test("obtenerRevision: con historia usa la última revisión REVISADA, ignorando las no revisadas", async () => {
  bd.tablas.traslados_revision_buckets.push(
    { destino: LLANO, bucket: 3, revisado: true, created_at: "2026-11-20T12:00:00.000Z" },
    { destino: LLANO, bucket: 3, revisado: true, created_at: "2026-11-25T12:00:00.000Z" },
    { destino: LLANO, bucket: 3, revisado: false, created_at: "2026-11-29T12:00:00.000Z" },
    { destino: "OTRA", bucket: 3, revisado: true, created_at: "2026-11-30T11:00:00.000Z" },
  );
  const r = await Priorizacion.obtenerRevision(LLANO, { ahora: AHORA });
  const b3 = r.find((x) => x.bucket === 3);
  assert.equal(b3.ultimaRevision, "2026-11-25T12:00:00.000Z");
  assert.equal(b3.referencia, "2026-11-25T12:00:00.000Z");
  assert.equal(b3.diasSinRevision, 5);
  // Otro bucket sin historia sigue contando desde activadaAt (2026-11-01 → 29 días).
  assert.equal(r.find((x) => x.bucket === 4).diasSinRevision, 29);
});

test("obtenerRevision: bandera apagada, flujo sin priorización o sin activadaAt", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  assert.deepEqual(await Priorizacion.obtenerRevision(LLANO, { ahora: AHORA }), []);
  configPriorizacion = { ...configPriorizacion, activa: true };
  assert.deepEqual(await Priorizacion.obtenerRevision(MACHADO, { ahora: AHORA }), []);
  configPriorizacion = { ...configPriorizacion, activadaAt: null };
  const r = await Priorizacion.obtenerRevision(LLANO, { ahora: AHORA });
  assert.equal(r.length, 9);
  assert.equal(r[0].referencia, null);
  assert.equal(r[0].diasSinRevision, null);
});

test("obtenerRevision: sin la tabla de la 045 responde con historia vacía (no tumba la pantalla)", async () => {
  bd.hooks.antesDe = async (tabla) =>
    tabla === "traslados_revision_buckets"
      ? { error: { message: "relation does not exist", code: "42P01" } }
      : undefined;
  const r = await Priorizacion.obtenerRevision(LLANO, { ahora: AHORA });
  assert.equal(r.length, 9);
  assert.equal(r[0].ultimaRevision, null);
});

/* ── Controller ─────────────────────────────────────────────────────────── */

function respuesta() {
  const r = { codigo: 200, cuerpo: null };
  r.status = (c) => {
    r.codigo = c;
    return r;
  };
  r.json = (b) => {
    r.cuerpo = b;
    return r;
  };
  return r;
}

test("GET /priorizacion/revision: sin destino responde 400; con destino devuelve los 9 buckets", async () => {
  const { obtenerRevision } = await import("../src/controllers/priorizacion.controller.js");
  const sin = respuesta();
  await obtenerRevision({ query: {} }, sin, (e) => assert.fail(e));
  assert.equal(sin.codigo, 400);
  assert.equal(sin.cuerpo.ok, false);

  const con = respuesta();
  await obtenerRevision({ query: { destino: LLANO } }, con, (e) => assert.fail(e));
  assert.equal(con.codigo, 200);
  assert.equal(con.cuerpo.data.length, 9);
  assert.equal(con.cuerpo.data[0].bucket, 1);
});

/* ── Fail-safe: la config de priorización NO puede tumbar la publicación ─── */

test("falla al leer la config: crear publica igual, sin clase/bucket ni revisión (modo bandera apagada)", async () => {
  configFalla = true;
  const r = await DespachoService.crear({
    destino: LLANO,
    flujo: "llano",
    universo: { 1: 1 },
    items: [item("a1", { clase: "A", stock_destino: 0 })],
  });
  assert.ok(r.id);
  assert.equal(filasItems().length, 1);
  assert.equal(Object.hasOwn(filasItems()[0], "bucket"), false);
  assert.equal(Object.hasOwn(filasItems()[0], "clase"), false);
  assert.equal(filasRevision().length, 0);
});

test("falla al leer la config: agregarAlListado y finalizarListado siguen funcionando", async () => {
  configFalla = true;
  const r = await DespachoService.agregarAlListado({
    origen: "00301",
    destino: LLANO,
    flujo: "llano",
    items: [item("a1", { clase: "A", stock_destino: 0 })],
  });
  assert.equal(r.creado, true);
  assert.equal(Object.hasOwn(filasItems()[0], "bucket"), false);
  const fin = await DespachoService.finalizarListado(r.despacho.id, null, { universo: { 1: 1 } });
  assert.equal(fin.estado, "Creado");
  assert.equal(filasRevision().length, 0);
});

test("falla al leer la config: GET revisión responde [] (no 500)", async () => {
  configFalla = true;
  assert.deepEqual(await Priorizacion.obtenerRevision(LLANO, { ahora: AHORA }), []);
});

/* ── `universo` es dato reportado por el cliente: se sanea y se acota ──────── */

test("universo: solo enteros > 0, buckets 1..9 y tope; lo demás se ignora", async () => {
  const mk = (codigo) => item(codigo, { clase: "A", stock_destino: 0 }); // bucket 1
  // Fraccionario, negativo, bucket fuera de rango, bucket no numérico y valor sobre el tope.
  await DespachoService.crear({
    destino: LLANO,
    flujo: "llano",
    universo: { 1: 2.5, 0: 4, 10: 4, abc: 4, 2: -3, 3: 1e9 },
    items: [mk("a1")],
  });
  assert.equal(filasRevision().length, 0, "ningún valor válido: no se registra nada");

  // Un valor válido junto a basura: solo el válido cuenta.
  await DespachoService.crear({
    destino: LLANO,
    flujo: "llano",
    universo: { 1: 2, 10: 4, 2: -3 },
    items: [mk("a2")],
  });
  assert.equal(filasRevision().length, 1);
  assert.equal(filasRevision()[0].bucket, 1);
  assert.equal(filasRevision()[0].universo, 2);
});

function validar(body) {
  const res = { codigo: 200, cuerpo: null };
  res.status = (c) => ((res.codigo = c), res);
  res.json = (b) => ((res.cuerpo = b), res);
  const req = { body };
  let paso = false;
  validators.crearDespacho(req, res, () => (paso = true));
  return { paso, res, req };
}

test("validador HTTP: universo acepta enteros 0..tope con claves 1..9 y rechaza el resto", () => {
  const base = { destino: LLANO, items: [{ codigo_item: "1", cantidad: 1 }] };
  assert.equal(validar({ ...base, universo: { 1: 5, 9: 0 } }).paso, true);
  for (const universo of [{ 1: 2.5 }, { 1: -1 }, { 10: 3 }, { 0: 3 }, { abc: 3 }, { 1: 1e9 }]) {
    const v = validar({ ...base, universo });
    assert.equal(v.paso, false, JSON.stringify(universo));
    assert.equal(v.res.codigo, 400);
  }
});
