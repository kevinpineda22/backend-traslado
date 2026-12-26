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
let rpcExtra;
let estancados;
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
    setActivo: async (id, activo, motivo, opts) => {
      llamadas.push(["setActivo", id, activo, motivo ?? null, opts?.por ?? null]);
      return { id, inactivo: !activo };
    },
    findAllWithResumen: async () => [],
    findEstancados: async () => estancados,
  });
  mockModulo("../src/models/Cola.model.js", {
    reactivarParteCerrada: async (args) => {
      llamadas.push(["reactivarParteCerrada", args]);
      if (rpcFalla) throw rpcFalla;
      return { parte_id: args.parteId, estado: "En_recoleccion", inactivo: false, devueltos_a_cola: 4, despacho: { id: args.parteId, inactivo: false }, ...rpcExtra };
    },
  });
  mockModulo("../src/models/Config.model.js", { obtenerAlertas: async () => ({
    recoleccion: { activa: false }, auditoria: { activa: false }, inactivar: { activa: true, horas: 8 },
  }), guardarAlertas: async () => ({}) });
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
  rpcExtra = {};
  marca = null;
  estancados = [];
});

test("parte congelada por cerrar traslado: NO limpia solo `inactivo`, delega en la reactivación atómica", async () => {
  marca = { id: D, estado: "En_recoleccion", inactivo: true, grupo_id: GRUPO, cerrado_sin_recolectar_at: "2026-12-11T15:30:00Z" };
  const r = await Alertas.reactivar(D, { admin: " adm@x.com " });
  assert.deepEqual(llamadas.map((l) => l[0]), ["marca", "reactivarParteCerrada"]);
  assert.deepEqual(llamadas[1][1], { grupoId: GRUPO, parteId: D, admin: "adm@x.com" });
  assert.equal(r.devueltos_a_cola, 4);
  assert.equal(r.id, D);
});

test("070: pasa el grupo final y si se reabrió o se movió", async () => {
  marca = { id: D, estado: "Creado", inactivo: true, grupo_id: GRUPO, cerrado_sin_recolectar_at: "2026-12-11T15:30:00Z" };
  rpcExtra = { grupo_id: "c0000000-0000-4000-8000-000000000002", grupo_reabierto: false, movido_a_grupo: true };
  const r = await Alertas.reactivar(D);
  assert.deepEqual(
    { grupo_id: r.grupo_id, grupo_reabierto: r.grupo_reabierto, movido_a_grupo: r.movido_a_grupo },
    rpcExtra,
  );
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
    assert.deepEqual(llamadas[1], ["setActivo", D, true, null, "adm"]); // reactivado_por (066)
  }
});

function resFalso() {
  return {
    code: 200,
    json(b) { this.body = b; return this; },
    status(c) { this.code = c; return this; },
  };
}

test("el controlador pasa `admin` del body a la reactivación", async () => {
  marca = null;
  const res = resFalso();
  await Controller.cambiarActividad({ params: { id: D }, body: { activo: true, admin: "adm@x.com" } }, res, () => {});
  assert.equal(res.body.ok, true);
  assert.deepEqual(llamadas, [["marca", D], ["setActivo", D, true, null, "adm@x.com"]]);
});

test("reactivar sin admin deja «monitor» como reactivado_por", async () => {
  marca = null;
  await Alertas.reactivar(D);
  assert.deepEqual(llamadas[1], ["setActivo", D, true, null, "monitor"]);
});

test("inactivar a mano guarda motivo y admin recortados (inactivado_por)", async () => {
  const res = resFalso();
  await Controller.cambiarActividad(
    { params: { id: D }, body: { activo: false, motivo: "  duplicado  ", admin: " adm@x.com " } }, res, () => {});
  assert.equal(res.body.ok, true);
  assert.deepEqual(llamadas, [["setActivo", D, false, "duplicado", "adm@x.com"]]);
});

test("inactivar sin motivo (vacío o solo espacios) responde 400 MOTIVO_REQUERIDO y no toca la base", async () => {
  for (const motivo of [undefined, null, "", "   "]) {
    const res = resFalso();
    await Controller.cambiarActividad({ params: { id: D }, body: { activo: false, motivo, admin: "adm" } }, res, () => {});
    assert.equal(res.code, 400);
    assert.equal(res.body.codigo, "MOTIVO_REQUERIDO");
  }
  assert.deepEqual(llamadas, []);
});

test("motivo o admin que no son string (número, objeto, arreglo) se rechazan, no se coaccionan", async () => {
  for (const [motivo, admin, codigo] of [
    [123, "adm", "MOTIVO_REQUERIDO"],
    [{ x: 1 }, "adm", "MOTIVO_REQUERIDO"],
    [["a"], "adm", "MOTIVO_REQUERIDO"],
    ["x", 42, "ADMIN_REQUERIDO"],
    ["x", { a: 1 }, "ADMIN_REQUERIDO"],
    ["x", ["adm"], "ADMIN_REQUERIDO"],
  ]) {
    const res = resFalso();
    await Controller.cambiarActividad({ params: { id: D }, body: { activo: false, motivo, admin } }, res, () => {});
    assert.equal(res.code, 400);
    assert.equal(res.body.codigo, codigo);
  }
  assert.deepEqual(llamadas, []);
});

test("inactivar sin admin responde 400 ADMIN_REQUERIDO y no toca la base", async () => {
  for (const admin of [undefined, null, "", "  "]) {
    const res = resFalso();
    await Controller.cambiarActividad({ params: { id: D }, body: { activo: false, motivo: "x", admin } }, res, () => {});
    assert.equal(res.code, 400);
    assert.equal(res.body.codigo, "ADMIN_REQUERIDO");
  }
  assert.deepEqual(llamadas, []);
});

test("el barrido automático inactiva con inactivado_por = «sistema (barrido automático)»", async () => {
  estancados = [{ id: D, estado: "Creado", disponible_at: new Date(Date.now() - 10 * 3600e3).toISOString() }];
  await Alertas.barrerAlertas();
  const l = llamadas.find((x) => x[0] === "setActivo");
  assert.equal(l[2], false);
  assert.match(l[3], /^Inactivado automáticamente/);
  assert.equal(l[4], "sistema (barrido automático)");
});
