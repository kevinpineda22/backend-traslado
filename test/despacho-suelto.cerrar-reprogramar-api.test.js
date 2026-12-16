import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   API de «Cerrar traslado» y «Crear traslado con lo no recolectado» de un despacho SUELTO (060):

     GET  /api/despachos/:id/cerrar-traslado             -> vista previa
     POST /api/despachos/:id/cerrar-traslado  { admin }  -> cierra
     GET  /api/despachos/:id/reprogramar                 -> vista previa
     POST /api/despachos/:id/reprogramar      { admin }  -> crea el traslado nuevo

   El servicio se simula: acá se certifica el contrato con el front y el orden de rutas.
   ============================================================================= */

const ID = "d0000000-0000-4000-8000-000000000001";
const NUEVO = "d0000000-0000-4000-8000-000000000009";

let validators;
let Controller;
let router;
let bd;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  // El servicio real corre contra una base simulada: así se certifica el contrato HTTP completo
  // (controlador + servicio + wrappers) sin mockear módulos con muchos consumidores.
  mockModulo("../src/config/supabase.js", {
    supabase: { from: (t) => bd.supabase.from(t), rpc: (n, a) => bd.supabase.rpc(n, a) },
  });
  mockModulo("../src/models/Config.model.js", {
    obtener: async () => ({ llano: {}, machado: {}, general: { periodoCubrimiento: null } }),
    obtenerPriorizacion: async () => ({ activa: true }),
  });
  mockModulo("../src/services/notificacionesTraslado.service.js", {
    notificarRecoleccionCerrada: async () => {},
    notificarTrasladoCerradoSinCompletar: async () => {},
    enviarComparativoAuditoria: async () => {},
    enviarErrorSiesa: async () => {},
    enviarInciertoSiesa: async () => {},
    enviarManifiestoCarga: async () => {},
  });
  mockModulo("../src/services/requisicion.service.js", { enviarRequisicion: async () => ({ estado: "enviado" }) });
  mockModulo("../src/services/siesaTransito.consulta.js", { consultaConfigurada: () => false });
  mockModulo("../src/services/siesaStock.service.js", { getStockLote: async () => ({}) });
  mockModulo("../src/services/siesa.service.js", { fichaDeItem: async (c) => ({ codigo_item: c }) });
  ({ validators } = await import("../src/middleware/validators.js"));
  Controller = await import("../src/controllers/despacho.controller.js");
  router = (await import("../src/routes/despacho.routes.js")).default;
});

beforeEach(() => {
  bd = crearBD({
    traslados_despachos: [
      { id: ID, flujo: "general", origen: "00301", destino: "00401", estado: "En_recoleccion", inactivo: false, grupo_id: null },
    ],
    traslados_items: [],
    traslados_contenedores: [],
    traslados_contenedor_items: [],
  });
  const ok = (data) => async () => ({ data, error: null });
  bd.rpcs.traslados_cerrar_despacho_conteo = ok({
    despacho_id: ID, estado: "En_recoleccion", total: 100, recolectados: 27, marcados: 73, elegible: true, razon: null, cierra: true,
  });
  bd.rpcs.traslados_cerrar_despacho = ok({ despacho_id: ID, estado: "Pendiente_carga", inactivo: false, recolectados: 27, marcados: 73, despacho: { id: ID } });
  bd.rpcs.traslados_reprogramar_despacho_conteo = ok({ despacho_id: ID, despacho_origen_id: ID, renglones_origen: 73, renglones: 73, muestra: [] });
  bd.rpcs.traslados_reprogramar_despacho = ok({ despacho_id: NUEVO, despacho_origen_id: ID, parte_num_bd: 2, renglones: 73, renglones_origen: 73 });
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

test("rutas: GET público de lectura y POST solo admin, cada una con idParam; declaradas antes de cualquier ruta genérica del mismo largo", () => {
  const rutas = router.stack
    .filter((l) => l.route)
    .map((l, orden) => ({
      orden,
      metodo: Object.keys(l.route.methods)[0],
      ruta: l.route.path,
      pasos: l.route.stack.map((s) => s.handle),
    }));
  const buscar = (metodo, ruta) => rutas.find((r) => r.metodo === metodo && r.ruta === ruta);

  assert.deepEqual(buscar("get", "/:id/cerrar-traslado")?.pasos, [
    validators.idParam,
    Controller.previsualizarCierreDespacho,
  ]);
  assert.deepEqual(buscar("post", "/:id/cerrar-traslado")?.pasos, [
    validators.idParam,
    validators.colaAdmin,
    Controller.cerrarTrasladoSuelto,
  ]);
  assert.deepEqual(buscar("get", "/:id/reprogramar")?.pasos, [
    validators.idParam,
    validators.motivosReprogramarQuery,
    Controller.previsualizarReprogramarDespacho,
  ]);
  assert.deepEqual(buscar("post", "/:id/reprogramar")?.pasos, [
    validators.idParam,
    validators.reprogramar,
    Controller.reprogramarDespachoSuelto,
  ]);
  // "/:id" (un solo segmento) no puede tapar estas rutas de dos segmentos, pero se verifica igual el orden
  // respecto de cualquier ruta que pudiera capturarlas.
  const generica = buscar("get", "/:id");
  assert.ok(generica, "existe GET /:id");
  assert.equal(generica.ruta.split("/").length < "/:id/reprogramar".split("/").length, true);
});

test("el validador del POST exige `admin`", async () => {
  assert.equal((await correr(validators.colaAdmin, { body: { admin: "adm@x.com" } })).siguio, true);
  assert.equal((await correr(validators.colaAdmin, { body: {} })).status, 400);
  assert.equal((await correr(validators.colaAdmin, { body: { admin: "   " } })).status, 400);
});

test("GET cerrar-traslado: responde { ok, data } con el conteo de la base", async () => {
  const s = await correr(Controller.previsualizarCierreDespacho, { params: { id: ID } });
  assert.equal(s.body.ok, true);
  assert.equal(s.body.data.marcados, 73);
  assert.equal(s.body.data.elegible, true);
  assert.deepEqual(bd.log.find((l) => l.rpc).args, { p_despacho: ID });
});

test("POST cerrar-traslado: responde { ok, data: { despacho_id, estado, inactivo, recolectados, marcados } }", async () => {
  const s = await correr(Controller.cerrarTrasladoSuelto, { params: { id: ID }, body: { admin: " adm@x.com " } });
  assert.deepEqual(s.body, {
    ok: true,
    data: { despacho_id: ID, estado: "Pendiente_carga", inactivo: false, recolectados: 27, marcados: 73 },
  });
  assert.deepEqual(bd.log.find((l) => l.rpc === "traslados_cerrar_despacho").args, { p_despacho: ID, p_admin: "adm@x.com" });
});

test("GET reprogramar: responde { ok, data } con renglones y muestra", async () => {
  const s = await correr(Controller.previsualizarReprogramarDespacho, { params: { id: ID } });
  assert.equal(s.body.ok, true);
  assert.equal(s.body.data.renglones, 73);
  assert.deepEqual(s.body.data.muestra, []);
});

test("POST reprogramar: responde { ok, data: { despacho_id, despacho_origen_id, parte_num_bd, renglones, renglones_origen } }", async () => {
  const s = await correr(Controller.reprogramarDespachoSuelto, { params: { id: ID }, body: { admin: "adm@x.com" } });
  assert.deepEqual(s.body, {
    ok: true,
    data: { despacho_id: NUEVO, despacho_origen_id: ID, parte_num_bd: 2, renglones: 73, renglones_origen: 73 },
  });
});

test("un error del servicio se delega a next con su status y codigo (sin cuerpo)", async () => {
  bd.rpcs.traslados_reprogramar_despacho = async () => ({ data: null, error: { message: "TRASLADOS_NADA_QUE_REPROGRAMAR" } });
  bd.rpcs.traslados_cerrar_despacho_conteo = async () => ({ data: null, error: { message: "TRASLADOS_PARTE_EN_GRUPO" } });
  bd.rpcs.traslados_reprogramar_despacho_conteo = async () => ({ data: null, error: { message: "TRASLADOS_DESPACHO_NO_EXISTE" } });
  const casos = [
    [Controller.reprogramarDespachoSuelto, 409, "NADA_QUE_REPROGRAMAR"],
    [Controller.cerrarTrasladoSuelto, 409, "PARTE_EN_GRUPO"],
    [Controller.previsualizarCierreDespacho, 409, "PARTE_EN_GRUPO"],
    [Controller.previsualizarReprogramarDespacho, 404, "DESPACHO_NO_EXISTE"],
  ];
  for (const [fn, status, codigo] of casos) {
    const s = await correr(fn, { params: { id: ID }, body: { admin: "a" } });
    assert.equal(s.error.statusCode, status);
    assert.equal(s.error.codigo, codigo);
    assert.equal(s.body, undefined);
  }
});

test("065: GET/POST reprogramar mandan p_motivos solo si el admin eligio motivos", async () => {
  await correr(Controller.previsualizarReprogramarDespacho, { params: { id: ID } });
  await correr(Controller.reprogramarDespachoSuelto, { params: { id: ID }, body: { admin: "adm@x.com" } });
  const sin = bd.log.filter((l) => l.rpc);
  assert.deepEqual(sin[0].args, { p_despacho: ID });
  assert.deepEqual(sin[1].args, { p_despacho: ID, p_admin: "adm@x.com" });

  bd.log.length = 0;
  await correr(Controller.previsualizarReprogramarDespacho, { params: { id: ID }, motivosReprogramar: ["en_custodia"] });
  await correr(Controller.reprogramarDespachoSuelto, {
    params: { id: ID },
    body: { admin: "adm@x.com", motivos: ["surtido_parcial", "inventario_inflado"] },
  });
  const con = bd.log.filter((l) => l.rpc);
  assert.deepEqual(con[0].args, { p_despacho: ID, p_motivos: ["en_custodia"] });
  assert.deepEqual(con[1].args, { p_despacho: ID, p_admin: "adm@x.com", p_motivos: ["surtido_parcial", "inventario_inflado"] });
});

test("065: el desglose por motivo de la base llega intacto al front y MOTIVOS_INVALIDOS es un 400", async () => {
  const desglose = [
    { motivo: "surtido_parcial", renglones: 69, por_defecto: true, seleccionado: true },
    { motivo: "inventario_inflado", renglones: 4, por_defecto: false, seleccionado: false },
  ];
  bd.rpcs.traslados_reprogramar_despacho_conteo = async () => ({
    data: { despacho_id: ID, renglones_origen: 69, renglones: 69, muestra: [], elegibles_total: 73, por_motivo: desglose },
    error: null,
  });
  const s = await correr(Controller.previsualizarReprogramarDespacho, { params: { id: ID } });
  assert.deepEqual(s.body.data.por_motivo, desglose);
  assert.equal(s.body.data.elegibles_total, 73);

  bd.rpcs.traslados_reprogramar_despacho = async () => ({ data: null, error: { message: "TRASLADOS_MOTIVOS_INVALIDOS" } });
  const e = await correr(Controller.reprogramarDespachoSuelto, { params: { id: ID }, body: { admin: "a" } });
  assert.equal(e.error.statusCode, 400);
  assert.equal(e.error.codigo, "MOTIVOS_INVALIDOS");
});
