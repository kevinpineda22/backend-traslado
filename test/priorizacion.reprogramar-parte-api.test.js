import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

/* =============================================================================
   API de «Reprogramar parte» (059): rutas, validadores y controlador.

     GET  /api/grupos/:id/partes/:parteId/reprogramar             -> vista previa
     POST /api/grupos/:id/partes/:parteId/reprogramar  { admin }  -> crea la parte

   El servicio se simula: acá se certifica el contrato con el front.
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
    previsualizarReprogramarParte: registrar("previsualizarReprogramarParte"),
    reprogramarParte: registrar("reprogramarParte"),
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

test("rutas: GET (vista previa) y POST (solo admin) por parte, con sus validadores; ya no hay rutas por grupo", () => {
  const rutas = router.stack
    .filter((l) => l.route)
    .map((l) => ({
      metodo: Object.keys(l.route.methods)[0],
      ruta: l.route.path,
      pasos: l.route.stack.map((s) => s.handle),
    }));
  const buscar = (metodo, ruta) => rutas.find((r) => r.metodo === metodo && r.ruta === ruta);

  assert.deepEqual(buscar("get", "/:id/partes/:parteId/reprogramar")?.pasos, [
    validators.idParam,
    validators.parteParam,
    validators.motivosReprogramarQuery,
    Controller.previsualizarReprogramarParte,
  ]);
  assert.deepEqual(buscar("post", "/:id/partes/:parteId/reprogramar")?.pasos, [
    validators.idParam,
    validators.parteParam,
    validators.reprogramar,
    Controller.reprogramarParte,
  ]);
  assert.equal(rutas.some((r) => r.ruta.includes("reprogramar-no-recolectado")), false);
  assert.equal(Controller.reprogramarNoRecolectado, undefined);
});

test("validador del POST: exige `admin`", async () => {
  assert.equal((await correr(validators.reprogramar, { body: { admin: "adm@x.com" } })).siguio, true);
  assert.equal((await correr(validators.reprogramar, { body: {} })).status, 400);
  assert.equal((await correr(validators.reprogramar, { body: { usuario: "ana" } })).status, 400);
});

test("validador del POST (065): `motivos` es opcional, de lista cerrada y no vacio", async () => {
  const ok = await correr(validators.reprogramar, {
    body: { admin: "adm@x.com", motivos: ["surtido_parcial", "inventario_inflado", "en_custodia"] },
  });
  assert.equal(ok.siguio, true);
  assert.deepEqual(ok.req.body.motivos, ["surtido_parcial", "inventario_inflado", "en_custodia"]);
  assert.equal((await correr(validators.reprogramar, { body: { admin: "a", motivos: [] } })).status, 400);
  assert.equal((await correr(validators.reprogramar, { body: { admin: "a", motivos: ["inventado"] } })).status, 400);
  assert.equal((await correr(validators.reprogramar, { body: { admin: "a", motivos: "surtido_parcial" } })).status, 400);
});

test("query del GET (065): `?motivos=a,b` se valida y se deja en req.motivosReprogramar", async () => {
  const sin = await correr(validators.motivosReprogramarQuery, { query: {} });
  assert.equal(sin.siguio, true);
  assert.equal(sin.req.motivosReprogramar, undefined);
  const con = await correr(validators.motivosReprogramarQuery, {
    query: { motivos: "surtido_parcial, en_custodia,surtido_parcial" },
  });
  assert.deepEqual(con.req.motivosReprogramar, ["surtido_parcial", "en_custodia"]);
  assert.equal((await correr(validators.motivosReprogramarQuery, { query: { motivos: "x" } })).status, 400);
  assert.equal((await correr(validators.motivosReprogramarQuery, { query: { motivos: "" } })).status, 400);
});

test("GET: grupo y parte de la URL; responde { ok, data }", async () => {
  const s = await correr(Controller.previsualizarReprogramarParte, { params: { id: GRUPO, parteId: PARTE } });
  assert.deepEqual(llamadas[0], { nombre: "previsualizarReprogramarParte", args: [GRUPO, PARTE, { motivos: undefined }] });
  assert.deepEqual(s.body, { ok: true, data: { hecho: "previsualizarReprogramarParte" } });
});

test("GET y POST (065): pasan los motivos elegidos al servicio", async () => {
  await correr(Controller.previsualizarReprogramarParte, {
    params: { id: GRUPO, parteId: PARTE },
    motivosReprogramar: ["en_custodia"],
  });
  assert.deepEqual(llamadas[0].args[2], { motivos: ["en_custodia"] });
  await correr(Controller.reprogramarParte, {
    params: { id: GRUPO, parteId: PARTE },
    body: { admin: "adm@x.com", motivos: ["surtido_parcial", "en_custodia"] },
  });
  assert.deepEqual(llamadas[1].args[2], { admin: "adm@x.com", motivos: ["surtido_parcial", "en_custodia"] });
});

test("POST: grupo, parte y admin del body; responde { ok, data }", async () => {
  const s = await correr(Controller.reprogramarParte, {
    params: { id: GRUPO, parteId: PARTE },
    body: { admin: "adm@x.com" },
  });
  assert.deepEqual(llamadas[0], { nombre: "reprogramarParte", args: [GRUPO, PARTE, { admin: "adm@x.com", motivos: undefined }] });
  assert.deepEqual(s.body, { ok: true, data: { hecho: "reprogramarParte" } });
});

test("un error del servicio se delega a next (con su codigo)", async () => {
  falla = Object.assign(new Error("nada"), { statusCode: 409, codigo: "NADA_QUE_REPROGRAMAR", expose: true });
  for (const fn of [Controller.previsualizarReprogramarParte, Controller.reprogramarParte]) {
    const s = await correr(fn, { params: { id: GRUPO, parteId: PARTE }, body: { admin: "a" } });
    assert.equal(s.error.codigo, "NADA_QUE_REPROGRAMAR");
    assert.equal(s.body, undefined);
  }
});
