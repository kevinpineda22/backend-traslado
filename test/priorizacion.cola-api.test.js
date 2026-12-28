import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

/* =============================================================================
   API de la cola por usuario (S4b.1): validadores zod, controlador y rutas.

     POST /api/grupos/:id/cola/solicitar              { usuario, extra? }
     POST /api/grupos/:id/cola/terminar               { usuario }
     POST /api/grupos/:id/cola/liberar                { usuario }
     POST /api/grupos/:id/sesiones/:usuario/forzar-cierre   { admin }
     GET  /api/grupos/:id?usuario=                    (vista del usuario, ver cola-service)

   El servicio se simula: acá se certifica la forma de las entradas y respuestas, que es
   el contrato con el front (S4c).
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
    solicitarCola: registrar("solicitarCola"),
    previsualizarCola: registrar("previsualizarCola"),
    terminarLista: registrar("terminarLista"),
    liberarSesion: registrar("liberarSesion"),
    forzarCierreSesion: registrar("forzarCierreSesion"),
    cerrarParte: registrar("cerrarParte"),
    cerrarGrupo: registrar("cerrarGrupo"),
    continuarParte: registrar("continuarParte"),
    obtenerRevision: async () => [],
  });
  mockModulo("../src/services/grupos.service.js", {
    listarGrupos: async () => [],
    obtenerGrupo: async (...args) => {
      llamadas.push({ nombre: "obtenerGrupo", args });
      return { grupo: {}, partes: [], resumen: {} };
    },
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

/* ── Validadores ─────────────────────────────────────────────────────────── */

test("colaSolicitar: acepta usuario (+extra) y descarta lo que no declara (nadie fija su propio cupo)", async () => {
  const s = await correr(validators.colaSolicitar, {
    body: { usuario: "  ana@x.com ", extra: true, cupo: 9999, cupoInicial: 5000 },
  });
  assert.equal(s.siguio, true);
  assert.deepEqual(s.req.body, { usuario: "ana@x.com", extra: true });
});

test("colaSolicitar: usuario ausente/vacío o extra no booleano -> 400 con detalles", async () => {
  for (const body of [{}, { usuario: "" }, { usuario: "   " }, { usuario: "a", extra: "si" }, { usuario: 5 }]) {
    const s = await correr(validators.colaSolicitar, { body });
    assert.equal(s.status, 400, JSON.stringify(body));
    assert.equal(s.body.ok, false);
    assert.ok(Array.isArray(s.body.detalles));
    assert.equal(s.siguio, false);
  }
});

test("colaUsuario (terminar/liberar): solo usuario", async () => {
  const ok = await correr(validators.colaUsuario, { body: { usuario: "ana" } });
  assert.equal(ok.siguio, true);
  const mal = await correr(validators.colaUsuario, { body: {} });
  assert.equal(mal.status, 400);
});

test("colaForzarCierre: exige admin", async () => {
  const ok = await correr(validators.colaForzarCierre, { body: { admin: "adm@x.com" } });
  assert.equal(ok.siguio, true);
  const mal = await correr(validators.colaForzarCierre, { body: { admin: "" } });
  assert.equal(mal.status, 400);
  const sin = await correr(validators.colaForzarCierre, { body: {} });
  assert.equal(sin.status, 400);
});

/* ── Controlador ─────────────────────────────────────────────────────────── */

test("solicitar: pasa grupo, usuario y extra al servicio y responde { ok, data }", async () => {
  const s = await correr(Controller.solicitar, {
    params: { id: GRUPO },
    body: { usuario: "ana@x.com", extra: true },
  });
  assert.deepEqual(llamadas[0], {
    nombre: "solicitarCola",
    args: [GRUPO, { usuario: "ana@x.com", extra: true }],
  });
  assert.deepEqual(s.body, { ok: true, data: { hecho: "solicitarCola" } });
});

test("terminar y liberar: usuario del body", async () => {
  await correr(Controller.terminar, { params: { id: GRUPO }, body: { usuario: "ana" } });
  await correr(Controller.liberar, { params: { id: GRUPO }, body: { usuario: "ana" } });
  assert.deepEqual(llamadas.map((l) => l.nombre), ["terminarLista", "liberarSesion"]);
  assert.deepEqual(llamadas[0].args, [GRUPO, { usuario: "ana" }]);
});

test("forzarCierre: el usuario sale de la URL (ya decodificada) y el admin del body", async () => {
  const s = await correr(Controller.forzarCierre, {
    params: { id: GRUPO, usuario: "ana@x.com" },
    body: { admin: "adm@x.com" },
  });
  assert.deepEqual(llamadas[0], {
    nombre: "forzarCierreSesion",
    args: [GRUPO, { usuario: "ana@x.com", admin: "adm@x.com" }],
  });
  assert.equal(s.body.ok, true);
});

test("un error del servicio se delega a next (errorHandler arma el JSON con su codigo)", async () => {
  falla = Object.assign(new Error("inactiva"), { statusCode: 409, codigo: "PRIORIZACION_INACTIVA", expose: true });
  const s = await correr(Controller.solicitar, { params: { id: GRUPO }, body: { usuario: "ana" } });
  assert.equal(s.siguio, true);
  assert.equal(s.error.codigo, "PRIORIZACION_INACTIVA");
  assert.equal(s.body, undefined);
});

test("GET /:id sigue pasando ?usuario= al servicio", async () => {
  await correr(Controller.obtener, { params: { id: GRUPO }, query: { usuario: "ana@x.com" } });
  assert.deepEqual(llamadas[0], {
    nombre: "obtenerGrupo",
    args: [GRUPO, { usuario: "ana@x.com", resolucion: false }],
  });
});

test("GET /:id?resolucion=1 (admin) pide la resolución de cada parte; cualquier otro valor no", async () => {
  await correr(Controller.obtener, { params: { id: GRUPO }, query: { resolucion: "1" } });
  await correr(Controller.obtener, { params: { id: GRUPO }, query: { resolucion: "true" } });
  await correr(Controller.obtener, { params: { id: GRUPO }, query: { resolucion: "no" } });
  assert.deepEqual(
    llamadas.map((l) => l.args[1].resolucion),
    [true, true, false],
  );
});

test("GET /:id?sesiones=1 (admin) pide el resumen por despachador; sin el parámetro el servicio recibe lo de siempre", async () => {
  await correr(Controller.obtener, { params: { id: GRUPO }, query: { sesiones: "1" } });
  await correr(Controller.obtener, { params: { id: GRUPO }, query: { sesiones: "no" } });
  assert.deepEqual(llamadas[0].args, [GRUPO, { usuario: undefined, resolucion: false, sesiones: true }]);
  assert.deepEqual(llamadas[1].args, [GRUPO, { usuario: undefined, resolucion: false }]);
});

test("GET /:id?porDia=1 pide el despachado por día; sin el parámetro el servicio recibe lo de siempre", async () => {
  await correr(Controller.obtener, { params: { id: GRUPO }, query: { porDia: "1" } });
  await correr(Controller.obtener, { params: { id: GRUPO }, query: { porDia: "no" } });
  assert.deepEqual(llamadas[0].args, [GRUPO, { usuario: undefined, resolucion: false, porDia: true }]);
  assert.deepEqual(llamadas[1].args, [GRUPO, { usuario: undefined, resolucion: false }]);
});

/* ── Cierre administrativo (S4b.5 / S4b.6) ───────────────────────────────── */

const PARTE = "b0000000-0000-4000-8000-000000000001";

test("parteParam: :parteId debe ser un uuid (400 si no)", async () => {
  const ok = await correr(validators.parteParam, { params: { parteId: PARTE } });
  assert.equal(ok.siguio, true);
  const mal = await correr(validators.parteParam, { params: { parteId: "x" } });
  assert.equal(mal.status, 400);
  assert.equal(mal.siguio, false);
});

test("cerrarParte / continuarParte: grupo y parte de la URL, admin del body", async () => {
  const a = await correr(Controller.cerrarParte, {
    params: { id: GRUPO, parteId: PARTE },
    body: { admin: "adm@x.com" },
  });
  await correr(Controller.continuarParte, { params: { id: GRUPO, parteId: PARTE }, body: { admin: "adm@x.com" } });
  assert.deepEqual(llamadas[0], { nombre: "cerrarParte", args: [GRUPO, PARTE, { admin: "adm@x.com" }] });
  assert.deepEqual(llamadas[1], { nombre: "continuarParte", args: [GRUPO, PARTE, { admin: "adm@x.com" }] });
  assert.deepEqual(a.body, { ok: true, data: { hecho: "cerrarParte" } });
});

test("cerrarGrupo: grupo de la URL, admin del body", async () => {
  const s = await correr(Controller.cerrarGrupo, { params: { id: GRUPO }, body: { admin: "adm@x.com" } });
  assert.deepEqual(llamadas[0], { nombre: "cerrarGrupo", args: [GRUPO, { admin: "adm@x.com" }] });
  assert.equal(s.body.ok, true);
});

test("cerrarParte: un error del servicio se delega a next", async () => {
  falla = Object.assign(new Error("sin resolver"), { statusCode: 409, codigo: "PARTE_SIN_RESOLVER", expose: true });
  const s = await correr(Controller.cerrarParte, { params: { id: GRUPO, parteId: PARTE }, body: { admin: "a" } });
  assert.equal(s.error.codigo, "PARTE_SIN_RESOLVER");
});

/* ── Rutas ───────────────────────────────────────────────────────────────── */

test("rutas: cada endpoint existe con idParam + su validador", () => {
  const rutas = router.stack
    .filter((l) => l.route)
    .map((l) => ({
      metodo: Object.keys(l.route.methods)[0],
      ruta: l.route.path,
      pasos: l.route.stack.map((s) => s.handle),
    }));
  const buscar = (metodo, ruta) => rutas.find((r) => r.metodo === metodo && r.ruta === ruta);

  const esperadas = [
    ["post", "/:id/cola/solicitar", validators.colaSolicitar, Controller.solicitar],
    ["post", "/:id/cola/terminar", validators.colaUsuario, Controller.terminar],
    ["post", "/:id/cola/liberar", validators.colaUsuario, Controller.liberar],
    ["post", "/:id/sesiones/:usuario/forzar-cierre", validators.colaForzarCierre, Controller.forzarCierre],
  ];
  const conParte = [
    ["post", "/:id/partes/:parteId/cerrar", Controller.cerrarParte],
    ["post", "/:id/partes/:parteId/continuacion", Controller.continuarParte],
  ];
  for (const [metodo, ruta, handler] of conParte) {
    const r = buscar(metodo, ruta);
    assert.ok(r, `${metodo} ${ruta}`);
    assert.deepEqual(r.pasos, [validators.idParam, validators.parteParam, validators.colaAdmin, handler], ruta);
  }
  const cg = buscar("post", "/:id/cerrar");
  assert.ok(cg, "post /:id/cerrar");
  assert.deepEqual(cg.pasos, [validators.idParam, validators.colaAdmin, Controller.cerrarGrupo]);
  for (const [metodo, ruta, validador, handler] of esperadas) {
    const r = buscar(metodo, ruta);
    assert.ok(r, `${metodo} ${ruta}`);
    assert.deepEqual(r.pasos, [validators.idParam, validador, handler], ruta);
  }
});

/* ── Vista previa de la cola (067) ───────────────────────────────────────── */

test("colaUsuarioQuery: ?usuario= es obligatorio (400) y queda limpio en req.colaUsuario", async () => {
  for (const query of [{}, { usuario: "" }, { usuario: "   " }, { usuario: ["a", "b"] }, { usuario: "x".repeat(201) }]) {
    const s = await correr(validators.colaUsuarioQuery, { query });
    assert.equal(s.status, 400, JSON.stringify(query));
    assert.equal(s.body.ok, false);
    assert.equal(s.body.detalles[0].campo, "usuario");
    assert.equal(s.siguio, false);
  }
  const ok = await correr(validators.colaUsuarioQuery, { query: { usuario: "  ana@x.com " } });
  assert.equal(ok.siguio, true);
  assert.equal(ok.req.colaUsuario, "ana@x.com");
});

test("colaUsuarioQuery: ?solo_estado= opcional (1/true/0/false); otro valor 400", async () => {
  const caso = async (solo_estado) => correr(validators.colaUsuarioQuery, { query: { usuario: "ana", solo_estado } });
  for (const v of ["1", "true"]) assert.equal((await caso(v)).req.colaSoloEstado, true, v);
  for (const v of [undefined, "0", "false"]) assert.equal((await caso(v)).req.colaSoloEstado, false, String(v));
  for (const v of ["si", "2", "", ["1", "1"]]) {
    const s = await caso(v);
    assert.equal(s.status, 400, JSON.stringify(v));
    assert.equal(s.body.detalles[0].campo, "solo_estado");
    assert.equal(s.siguio, false);
  }
});

test("previsualizarCola: solo_estado llega al servicio como soloEstado", async () => {
  await correr(Controller.previsualizarCola, { params: { id: GRUPO }, colaUsuario: "ana@x.com", colaSoloEstado: true });
  assert.deepEqual(llamadas.at(-1).args, [GRUPO, { usuario: "ana@x.com", soloEstado: true }]);
});

test("previsualizarCola: pasa grupo y usuario al servicio, responde { ok, data } y NO llama a ninguna escritura", async () => {
  const s = await correr(Controller.previsualizarCola, { params: { id: GRUPO }, colaUsuario: "ana@x.com" });
  assert.deepEqual(llamadas, [{ nombre: "previsualizarCola", args: [GRUPO, { usuario: "ana@x.com", soloEstado: false }] }]);
  assert.deepEqual(s.body, { ok: true, data: { hecho: "previsualizarCola" } });
});

test("previsualizarCola: un 409 PRIORIZACION_INACTIVA del servicio se delega a next con su código", async () => {
  falla = Object.assign(new Error("inactiva"), { statusCode: 409, codigo: "PRIORIZACION_INACTIVA", expose: true });
  const s = await correr(Controller.previsualizarCola, { params: { id: GRUPO }, colaUsuario: "ana" });
  assert.equal(s.siguio, true);
  assert.equal(s.error.codigo, "PRIORIZACION_INACTIVA");
  assert.equal(s.error.statusCode, 409);
});

test("ruta GET /:id/cola/preview: idParam + colaUsuarioQuery + controlador", () => {
  const r = router.stack
    .filter((l) => l.route)
    .find((l) => l.route.path === "/:id/cola/preview" && l.route.methods.get);
  assert.ok(r, "get /:id/cola/preview");
  assert.deepEqual(
    r.route.stack.map((x) => x.handle),
    [validators.idParam, validators.colaUsuarioQuery, Controller.previsualizarCola],
  );
});

test("errorHandler: TRASLADO_PEQUENO_ASIGNADO responde 409 con codigo y duenio", async () => {
  const { errorHandler } = await import("../src/middleware/errorHandler.js");
  const e = Object.assign(new Error("Este traslado ya lo está haciendo otra persona."), {
    statusCode: 409,
    expose: true,
    codigo: "TRASLADO_PEQUENO_ASIGNADO",
    duenio: "ana@x.com",
  });
  let status;
  let cuerpo;
  const silencio = console.error;
  console.error = () => {};
  try {
    errorHandler(e, {}, { status: (c) => ((status = c), { json: (b) => (cuerpo = b) }) }, () => {});
  } finally {
    console.error = silencio;
  }
  assert.equal(status, 409);
  assert.deepEqual(cuerpo, {
    ok: false,
    error: "Este traslado ya lo está haciendo otra persona.",
    codigo: "TRASLADO_PEQUENO_ASIGNADO",
    duenio: "ana@x.com",
  });
});
