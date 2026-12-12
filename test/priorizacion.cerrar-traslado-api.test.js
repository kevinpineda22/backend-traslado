import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

/* =============================================================================
   API de «Cerrar traslado» (056): rutas, validadores y controlador.

     GET  /api/grupos/:id/partes/:parteId/cerrar-traslado            -> conteos
     POST /api/grupos/:id/partes/:parteId/cerrar-traslado  { usuario } -> cierra
     POST /api/grupos/:id/partes/:parteId/reactivar        { admin }   -> reactiva

   El servicio se simula: acá se certifica el contrato con el front (etapa 3).
   ============================================================================= */

const GRUPO = "c0000000-0000-4000-8000-000000000001";
const PARTE = "b0000000-0000-4000-8000-000000000001";

let validators;
let Controller;
let router;
let llamadas;
let falla;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  const registrar = (nombre) => async (...args) => {
    llamadas.push({ nombre, args });
    if (falla) throw falla;
    return { hecho: nombre };
  };
  mockModulo("../src/services/priorizacion.service.js", {
    previsualizarCierreTraslado: registrar("previsualizarCierreTraslado"),
    cerrarTraslado: registrar("cerrarTraslado"),
    reactivarParteCerrada: registrar("reactivarParteCerrada"),
    obtenerRevision: async () => [],
  });
  mockModulo("../src/services/grupos.service.js", {
    listarGrupos: async () => [],
    obtenerGrupo: async () => ({}),
  });
  ({ validators } = await import("../src/middleware/validators.js"));
  Controller = await import("../src/controllers/grupos.controller.js");
  router = (await import("../src/routes/grupos.routes.js")).default;
});

beforeEach(() => {
  llamadas = [];
  falla = null;
});

function correr(middleware, req) {
  const salida = { status: 200, body: undefined, siguio: false, error: undefined };
  const res = {
    status(s) {
      salida.status = s;
      return this;
    },
    json(b) {
      salida.body = b;
      return this;
    },
  };
  salida.req = { params: {}, query: {}, body: {}, ...req };
  return Promise.resolve(
    middleware(salida.req, res, (e) => {
      salida.siguio = true;
      salida.error = e;
    }),
  ).then(() => salida);
}

test("rutas: GET/POST cerrar-traslado y POST reactivar con sus validadores (cierre: cualquier despachador; reactivar: admin)", () => {
  const rutas = router.stack
    .filter((l) => l.route)
    .map((l) => ({
      metodo: Object.keys(l.route.methods)[0],
      ruta: l.route.path,
      pasos: l.route.stack.map((s) => s.handle),
    }));
  const buscar = (metodo, ruta) => rutas.find((r) => r.metodo === metodo && r.ruta === ruta);

  assert.deepEqual(buscar("get", "/:id/partes/:parteId/cerrar-traslado")?.pasos, [
    validators.idParam,
    validators.parteParam,
    Controller.previsualizarCierreTraslado,
  ]);
  assert.deepEqual(buscar("post", "/:id/partes/:parteId/cerrar-traslado")?.pasos, [
    validators.idParam,
    validators.parteParam,
    validators.colaUsuario,
    Controller.cerrarTraslado,
  ]);
  assert.deepEqual(buscar("post", "/:id/partes/:parteId/reactivar")?.pasos, [
    validators.idParam,
    validators.parteParam,
    validators.colaAdmin,
    Controller.reactivarParteCerrada,
  ]);
});

test("validadores: cerrar-traslado exige `usuario`; reactivar exige `admin`", async () => {
  assert.equal((await correr(validators.colaUsuario, { body: { usuario: "ana@x.com" } })).siguio, true);
  assert.equal((await correr(validators.colaUsuario, { body: {} })).status, 400);
  assert.equal((await correr(validators.colaAdmin, { body: { admin: "adm@x.com" } })).siguio, true);
  assert.equal((await correr(validators.colaAdmin, { body: { usuario: "ana" } })).status, 400);
});

test("GET: grupo y parte de la URL; responde { ok, data }", async () => {
  const s = await correr(Controller.previsualizarCierreTraslado, { params: { id: GRUPO, parteId: PARTE } });
  assert.deepEqual(llamadas[0], { nombre: "previsualizarCierreTraslado", args: [GRUPO, PARTE] });
  assert.deepEqual(s.body, { ok: true, data: { hecho: "previsualizarCierreTraslado" } });
});

test("POST cerrar-traslado: usuario del body", async () => {
  const s = await correr(Controller.cerrarTraslado, {
    params: { id: GRUPO, parteId: PARTE },
    body: { usuario: "ana@x.com" },
  });
  assert.deepEqual(llamadas[0], { nombre: "cerrarTraslado", args: [GRUPO, PARTE, { usuario: "ana@x.com" }] });
  assert.equal(s.body.ok, true);
});

test("POST reactivar: admin del body", async () => {
  await correr(Controller.reactivarParteCerrada, {
    params: { id: GRUPO, parteId: PARTE },
    body: { admin: "adm@x.com" },
  });
  assert.deepEqual(llamadas[0], { nombre: "reactivarParteCerrada", args: [GRUPO, PARTE, { admin: "adm@x.com" }] });
});

test("un error del servicio se delega a next (con su codigo)", async () => {
  falla = Object.assign(new Error("ya no"), { statusCode: 409, codigo: "PARTE_NO_CERRABLE", expose: true });
  for (const fn of [Controller.previsualizarCierreTraslado, Controller.cerrarTraslado, Controller.reactivarParteCerrada]) {
    const s = await correr(fn, { params: { id: GRUPO, parteId: PARTE }, body: { usuario: "a", admin: "a" } });
    assert.equal(s.error.codigo, "PARTE_NO_CERRABLE");
    assert.equal(s.body, undefined);
  }
});
