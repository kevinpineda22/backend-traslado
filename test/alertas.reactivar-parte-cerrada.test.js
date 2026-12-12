import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

/* =============================================================================
   «Reactivar» del Monitor (PATCH /api/alertas/:id/activo) sobre una parte congelada por
   «Cerrar traslado» (056).

   Limpiar solo `inactivo` dejaría sus renglones «Cerrado sin recolectar» muertos: la parte
   reactivada no tendría nada que recolectar. Para esas partes se delega en la reactivación
   atómica (devuelve los renglones a la cola); el resto de traslados sigue como siempre.
   ============================================================================= */

const D = "d0000000-0000-4000-8000-000000000001";
const GRUPO = "c0000000-0000-4000-8000-000000000001";

let marca;
let llamadas;
let rpcFalla;
let Alertas;
let Controller;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/models/Despacho.model.js", {
    findMarcaCierreSinRecolectar: async (id) => {
      llamadas.push(["marca", id]);
      return marca;
    },
    setActivo: async (id, activo, motivo) => {
      llamadas.push(["setActivo", id, activo, motivo ?? null]);
      return { id, inactivo: !activo };
    },
    findAllWithResumen: async () => [],
  });
  mockModulo("../src/models/Cola.model.js", {
    reactivarParteCerrada: async (args) => {
      llamadas.push(["reactivarParteCerrada", args]);
      if (rpcFalla) throw rpcFalla;
      return { parte_id: args.parteId, estado: "En_recoleccion", inactivo: false, devueltos_a_cola: 4, despacho: { id: args.parteId, inactivo: false } };
    },
  });
  mockModulo("../src/models/Config.model.js", { obtenerAlertas: async () => ({}), guardarAlertas: async () => ({}) });
  mockModulo("../src/services/lock.service.js", { tomarLock: async () => true, liberarLock: async () => {} });
  mockModulo("../src/services/email.service.js", { emailConfigurado: () => false, sendEmail: async () => ({}) });
  mockModulo("../src/services/notificacionesTraslado.service.js", {
    notificarSinIniciarRecoleccion: async () => {},
    notificarSinIniciarAuditoria: async () => {},
  });
  Alertas = await import("../src/services/alertas.service.js");
  Controller = await import("../src/controllers/alertas.controller.js");
});

beforeEach(() => {
  llamadas = [];
  rpcFalla = null;
  marca = null;
});

test("parte congelada por cerrar traslado: NO limpia solo `inactivo`, delega en la reactivación atómica", async () => {
  marca = { id: D, estado: "En_recoleccion", inactivo: true, grupo_id: GRUPO, cerrado_sin_recolectar_at: "2026-12-11T15:30:00Z" };
  const r = await Alertas.reactivar(D, { admin: " adm@x.com " });
  assert.deepEqual(llamadas.map((l) => l[0]), ["marca", "reactivarParteCerrada"]);
  assert.deepEqual(llamadas[1][1], { grupoId: GRUPO, parteId: D, admin: "adm@x.com" });
  assert.equal(r.devueltos_a_cola, 4);
  assert.equal(r.id, D);
});

test("sin admin en el body usa «monitor» (la RPC exige un nombre)", async () => {
  marca = { id: D, estado: "Creado", inactivo: true, grupo_id: GRUPO, cerrado_sin_recolectar_at: "2026-12-11T15:30:00Z" };
  await Alertas.reactivar(D);
  assert.equal(llamadas[1][1].admin, "monitor");
});

test("si la RPC rechaza (tiene algo recolectado) el error sale y NO se limpia inactivo a mano", async () => {
  marca = { id: D, estado: "En_recoleccion", inactivo: true, grupo_id: GRUPO, cerrado_sin_recolectar_at: "2026-12-11T15:30:00Z" };
  rpcFalla = Object.assign(new Error("no reactivable"), { statusCode: 409, codigo: "NO_REACTIVABLE" });
  await assert.rejects(Alertas.reactivar(D, { admin: "adm" }), (e) => e.codigo === "NO_REACTIVABLE");
  assert.equal(llamadas.some((l) => l[0] === "setActivo"), false);
});

test("cualquier otro traslado inactivo se reactiva como siempre (setActivo)", async () => {
  for (const m of [
    null, // no existe: setActivo decide
    { id: D, estado: "En_recoleccion", inactivo: true, grupo_id: GRUPO, cerrado_sin_recolectar_at: null }, // inactivo por el barrido
    { id: D, estado: "Pendiente_carga", inactivo: true, grupo_id: GRUPO, cerrado_sin_recolectar_at: "2026-12-11T15:30:00Z" }, // cerró con algo recolectado
    { id: D, estado: "En_recoleccion", inactivo: true, grupo_id: null, cerrado_sin_recolectar_at: "2026-12-11T15:30:00Z" },
    { id: D, estado: "En_recoleccion", inactivo: false, grupo_id: GRUPO, cerrado_sin_recolectar_at: "2026-12-11T15:30:00Z" },
  ]) {
    llamadas = [];
    marca = m;
    await Alertas.reactivar(D, { admin: "adm" });
    assert.deepEqual(llamadas.map((l) => l[0]), ["marca", "setActivo"]);
    assert.deepEqual(llamadas[1], ["setActivo", D, true, null]);
  }
});

test("el controlador pasa `admin` del body a la reactivación; inactivar no cambia", async () => {
  marca = null;
  const res = { json(b) { this.body = b; return this; }, status() { return this; } };
  await Controller.cambiarActividad({ params: { id: D }, body: { activo: true, admin: "adm@x.com" } }, res, () => {});
  assert.equal(res.body.ok, true);
  llamadas = [];
  await Controller.cambiarActividad({ params: { id: D }, body: { activo: false, motivo: "x" } }, res, () => {});
  assert.deepEqual(llamadas, [["setActivo", D, false, "x"]]);
});
