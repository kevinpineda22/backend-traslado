import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

/* =============================================================================
   API de «Crear parte con lo no recolectado» (058): rutas, validadores y controlador.

     GET  /api/grupos/:id/reprogramar-no-recolectado             -> vista previa
     POST /api/grupos/:id/reprogramar-no-recolectado  { admin }  -> crea la parte

   El servicio se simula: acá se certifica el contrato con el front.
   ============================================================================= */

const GRUPO = "c0000000-0000-4000-8000-000000000001";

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
    previsualizarReprogramarNoRecolectado: registrar("previsualizarReprogramarNoRecolectado"),
    reprogramarNoRecolectado: registrar("reprogramarNoRecolectado"),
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

test("rutas: GET (vista previa) y POST (solo admin) con sus validadores", () => {
  const rutas = router.stack
    .filter((l) => l.route)
    .map((l) => ({
      metodo: Object.keys(l.route.methods)[0],
      ruta: l.route.path,
      pasos: l.route.stack.map((s) => s.handle),
    }));
  const buscar = (metodo, ruta) => rutas.find((r) => r.metodo === metodo && r.ruta === ruta);

  assert.deepEqual(buscar("get", "/:id/reprogramar-no-recolectado")?.pasos, [
    validators.idParam,
    Controller.previsualizarReprogramarNoRecolectado,
  ]);
  assert.deepEqual(buscar("post", "/:id/reprogramar-no-recolectado")?.pasos, [
    validators.idParam,
    validators.colaAdmin,
    Controller.reprogramarNoRecolectado,
  ]);
});

test("validador del POST: exige `admin`", async () => {
  assert.equal((await correr(validators.colaAdmin, { body: { admin: "adm@x.com" } })).siguio, true);
  assert.equal((await correr(validators.colaAdmin, { body: {} })).status, 400);
  assert.equal((await correr(validators.colaAdmin, { body: { usuario: "ana" } })).status, 400);
});

test("GET: grupo de la URL; responde { ok, data }", async () => {
  const s = await correr(Controller.previsualizarReprogramarNoRecolectado, { params: { id: GRUPO } });
  assert.deepEqual(llamadas[0], { nombre: "previsualizarReprogramarNoRecolectado", args: [GRUPO] });
  assert.deepEqual(s.body, { ok: true, data: { hecho: "previsualizarReprogramarNoRecolectado" } });
});

test("POST: admin del body; responde { ok, data }", async () => {
  const s = await correr(Controller.reprogramarNoRecolectado, {
    params: { id: GRUPO },
    body: { admin: "adm@x.com" },
  });
  assert.deepEqual(llamadas[0], { nombre: "reprogramarNoRecolectado", args: [GRUPO, { admin: "adm@x.com" }] });
  assert.deepEqual(s.body, { ok: true, data: { hecho: "reprogramarNoRecolectado" } });
});

test("un error del servicio se delega a next (con su codigo)", async () => {
  falla = Object.assign(new Error("nada"), { statusCode: 409, codigo: "NADA_QUE_REPROGRAMAR", expose: true });
  for (const fn of [Controller.previsualizarReprogramarNoRecolectado, Controller.reprogramarNoRecolectado]) {
    const s = await correr(fn, { params: { id: GRUPO }, body: { admin: "a" } });
    assert.equal(s.error.codigo, "NADA_QUE_REPROGRAMAR");
    assert.equal(s.body, undefined);
  }
});
