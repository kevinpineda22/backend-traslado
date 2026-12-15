import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   «Cerrar traslado» y «Crear traslado con lo no recolectado» de un despacho SUELTO (060):
   servicio de despacho y wrappers de Cola.model.

   Las funciones PG (060) se simulan con `bd.rpcs` (su lógica real se certifica en
   sql/tests/060_cerrar_reprogramar_despacho_checks.sql). Acá se prueban las guardas, el orden
   (vista previa -> canastillas -> RPC -> efectos), el contrato de respuesta y que, sin la
   migración, falla cerrado.
   ============================================================================= */

const D = "d0000000-0000-4000-8000-000000000001";
const NUEVO = "d0000000-0000-4000-8000-000000000009";

let bd;
let DespachoService;
let correos;
let cierres;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/config/supabase.js", {
    supabase: { from: (t) => bd.supabase.from(t), rpc: (n, a) => bd.supabase.rpc(n, a) },
  });
  mockModulo("../src/models/Config.model.js", {
    obtener: async () => ({
      llano: { A: 1, B: 3, C: 5 },
      machado: { A: 2, B: 4, C: 6 },
      general: { periodoCubrimiento: null },
    }),
    obtenerPriorizacion: async () => ({ activa: true, activadaAt: "2026-11-01T10:00:00.000Z" }),
  });
  mockModulo("../src/services/notificacionesTraslado.service.js", {
    notificarRecoleccionCerrada: async (d) => {
      cierres.push(d.id);
    },
    notificarTrasladoCerradoSinCompletar: async (d, cierre) => {
      correos.push({ id: d.id, cierre });
    },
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
  mockModulo("../src/services/siesa.service.js", {
    fichaDeItem: async (codigo) => ({ codigo_item: codigo, descripcion: `Ficha ${codigo}` }),
  });
  DespachoService = await import("../src/services/despacho.service.js");
});

beforeEach(() => {
  correos = [];
  cierres = [];
  bd = crearBD({
    traslados_despachos: [
      {
        id: D,
        flujo: "general",
        origen: "00301",
        destino: "00401",
        estado: "En_recoleccion",
        inactivo: false,
        grupo_id: null,
        criterios: [],
        parte_num: null,
        cerrado_sin_recolectar_at: null,
      },
    ],
    traslados_items: [],
    traslados_contenedores: [],
    traslados_contenedor_items: [],
  });

  let cerrado = false;
  let creado = false;
  bd.rpcs.traslados_cerrar_despacho_conteo = async (a) => ({
    data: {
      despacho_id: a.p_despacho,
      estado: cerrado ? "Pendiente_carga" : "En_recoleccion",
      flujo: "general",
      inactivo: false,
      total: 100,
      recolectados: 27,
      marcados: 73,
      elegible: !cerrado,
      razon: cerrado ? "ESTADO_NO_CERRABLE" : null,
      cierra: !cerrado,
    },
    error: null,
  });
  bd.rpcs.traslados_cerrar_despacho = async (a) => {
    cerrado = true;
    return {
      data: {
        despacho_id: a.p_despacho,
        estado: "Pendiente_carga",
        inactivo: false,
        recolectados: 27,
        marcados: 73,
        despacho: { id: a.p_despacho, cerrado_sin_recolectar_at: "2026-12-15T10:00:00Z" },
      },
      error: null,
    };
  };
  bd.rpcs.traslados_reprogramar_despacho_conteo = async (a) => ({
    data: {
      despacho_id: a.p_despacho,
      despacho_origen_id: a.p_despacho,
      estado: "Pendiente_carga",
      flujo: "general",
      origen: "00301",
      destino: "00401",
      renglones_origen: creado ? 0 : 73,
      renglones: creado ? 0 : 73,
      muestra: [],
    },
    error: null,
  });
  bd.rpcs.traslados_reprogramar_despacho = async (a) => {
    if (creado) return { data: null, error: { message: "TRASLADOS_NADA_QUE_REPROGRAMAR" } };
    creado = true;
    return {
      data: {
        despacho_id: NUEVO,
        despacho_origen_id: a.p_despacho,
        parte_num_bd: "2",
        renglones: 73,
        renglones_origen: 73,
      },
      error: null,
    };
  };
});

async function rechaza(promesa, status, codigo) {
  await assert.rejects(promesa, (e) => {
    assert.equal(e.statusCode, status, e.message);
    if (codigo) assert.equal(e.codigo, codigo);
    return true;
  });
}

const llamadasRpc = () => bd.log.filter((l) => l.rpc).map((l) => l.rpc);

/* ── Cerrar traslado ─────────────────────────────────────────────────────── */

test("vista previa de cerrar: devuelve el conteo de la base y no escribe", async () => {
  const r = await DespachoService.previsualizarCierreDespacho(D);
  assert.equal(r.marcados, 73);
  assert.equal(r.recolectados, 27);
  assert.equal(r.cierra, true);
  assert.deepEqual(llamadasRpc(), ["traslados_cerrar_despacho_conteo"]);
  assert.deepEqual(bd.log[0].args, { p_despacho: D });
});

test("cerrar: vista previa -> canastillas -> RPC con admin recortado -> efectos y correo; respuesta normalizada", async () => {
  const r = await DespachoService.cerrarDespachoSuelto(D, { admin: "  adm@x.com " });
  assert.deepEqual(r, { despacho_id: D, estado: "Pendiente_carga", inactivo: false, recolectados: 27, marcados: 73 });
  assert.deepEqual(llamadasRpc(), ["traslados_cerrar_despacho_conteo", "traslados_cerrar_despacho"]);
  assert.deepEqual(bd.log.find((l) => l.rpc === "traslados_cerrar_despacho").args, { p_despacho: D, p_admin: "adm@x.com" });
  // Orden: las canastillas se consultan DESPUÉS de la vista previa y ANTES de escribir.
  const orden = bd.log.map((l) => l.rpc ?? l.tabla ?? l.table ?? "");
  const iCont = bd.log.findIndex((l) => JSON.stringify(l).includes("traslados_contenedores"));
  const iRpc = bd.log.findIndex((l) => l.rpc === "traslados_cerrar_despacho");
  assert.ok(iCont > 0 && iCont < iRpc, `canastillas antes de la RPC (${JSON.stringify(orden)})`);
  assert.deepEqual(cierres, [D]);
  assert.equal(correos.length, 1);
  assert.equal(correos[0].cierre.usuario, "adm@x.com");
  assert.equal(correos[0].cierre.inactivo, false);
});

test("cerrar: con canastillas abiertas lanza su error y NO escribe", async () => {
  bd.tablas.traslados_contenedores.push({
    id: "e0000000-0000-4000-8000-000000000001",
    despacho_id: D,
    numero: 1,
    estado: "abierto",
    created_at: "2026-12-15T08:00:00Z",
  });
  await rechaza(DespachoService.cerrarDespachoSuelto(D, { admin: "adm" }), 409, "CONTENEDORES_ABIERTOS");
  assert.deepEqual(llamadasRpc(), ["traslados_cerrar_despacho_conteo"]);
  assert.equal(correos.length, 0);
});

test("cerrar: nada registrado o estado no cerrable se rechazan con su código sin escribir", async () => {
  const base = bd.rpcs.traslados_cerrar_despacho_conteo;
  bd.rpcs.traslados_cerrar_despacho_conteo = async (a) => ({
    data: { ...(await base(a)).data, elegible: false, razon: "NADA_RECOLECTADO", cierra: false },
    error: null,
  });
  await rechaza(DespachoService.cerrarDespachoSuelto(D, { admin: "adm" }), 409, "NADA_RECOLECTADO");
  bd.rpcs.traslados_cerrar_despacho_conteo = async (a) => ({
    data: { ...(await base(a)).data, elegible: false, razon: "ESTADO_NO_CERRABLE", cierra: false },
    error: null,
  });
  await rechaza(DespachoService.cerrarDespachoSuelto(D, { admin: "adm" }), 409, "ESTADO_NO_CERRABLE");
  assert.equal(llamadasRpc().includes("traslados_cerrar_despacho"), false);
});

test("cerrar: el segundo llamado no repite (ESTADO_NO_CERRABLE)", async () => {
  await DespachoService.cerrarDespachoSuelto(D, { admin: "adm" });
  await rechaza(DespachoService.cerrarDespachoSuelto(D, { admin: "adm" }), 409, "ESTADO_NO_CERRABLE");
});

test("cerrar: admin obligatorio (400 ADMIN_REQUERIDO) sin tocar la RPC", async () => {
  for (const admin of [undefined, "", "   ", 7]) {
    await rechaza(DespachoService.cerrarDespachoSuelto(D, { admin }), 400, "ADMIN_REQUERIDO");
  }
  assert.equal(llamadasRpc().length, 0);
});

test("cerrar: errores de la RPC llegan con su código (en grupo, no existe, carrera, cola ocupada)", async () => {
  const falla = (error) => async () => ({ data: null, error });
  bd.rpcs.traslados_cerrar_despacho_conteo = falla({ message: "TRASLADOS_PARTE_EN_GRUPO" });
  await rechaza(DespachoService.cerrarDespachoSuelto(D, { admin: "adm" }), 409, "PARTE_EN_GRUPO");
  await rechaza(DespachoService.previsualizarCierreDespacho(D), 409, "PARTE_EN_GRUPO");
  bd.rpcs.traslados_cerrar_despacho_conteo = falla({ message: "TRASLADOS_DESPACHO_NO_EXISTE" });
  await rechaza(DespachoService.previsualizarCierreDespacho(D), 404, "DESPACHO_NO_EXISTE");

  restaurarConteo();
  for (const [msg, status, codigo, code] of [
    ["TRASLADOS_ESTADO_CAMBIADO", 409, "ESTADO_CAMBIADO"],
    ["TRASLADOS_ESTADO_NO_CERRABLE", 409, "ESTADO_NO_CERRABLE"],
    ["TRASLADOS_NADA_RECOLECTADO", 409, "NADA_RECOLECTADO"],
    ["lock_not_available", 503, "COLA_OCUPADA", "55P03"],
  ]) {
    bd.rpcs.traslados_cerrar_despacho = falla({ message: msg, code });
    await rechaza(DespachoService.cerrarDespachoSuelto(D, { admin: "adm" }), status, codigo);
  }
});

function restaurarConteo() {
  bd.rpcs.traslados_cerrar_despacho_conteo = async (a) => ({
    data: { despacho_id: a.p_despacho, estado: "En_recoleccion", elegible: true, razon: null, cierra: true },
    error: null,
  });
}

test("cerrar: si los efectos o el correo fallan, la respuesta sigue siendo exitosa (el cierre ya está escrito)", async () => {
  bd.tablas.traslados_despachos.length = 0; // findById devuelve null: los efectos no encuentran el despacho
  const r = await DespachoService.cerrarDespachoSuelto(D, { admin: "adm" });
  assert.equal(r.estado, "Pendiente_carga");
});

test("cerrar: una respuesta sin despacho_id es un error", async () => {
  bd.rpcs.traslados_cerrar_despacho = async () => ({ data: { marcados: 1 }, error: null });
  await assert.rejects(DespachoService.cerrarDespachoSuelto(D, { admin: "adm" }), /formato inesperado/);
});

/* ── Crear traslado con lo no recolectado ────────────────────────────────── */

test("vista previa de reprogramar: devuelve el conteo y no escribe", async () => {
  const r = await DespachoService.previsualizarReprogramarDespacho(D);
  assert.equal(r.renglones, 73);
  assert.equal(r.despacho_origen_id, D);
  assert.deepEqual(llamadasRpc(), ["traslados_reprogramar_despacho_conteo"]);
});

test("reprogramar: pasa el admin recortado y normaliza la respuesta", async () => {
  const r = await DespachoService.reprogramarDespachoSuelto(D, { admin: "  adm@x.com " });
  assert.deepEqual(r, { despacho_id: NUEVO, despacho_origen_id: D, parte_num_bd: 2, renglones: 73, renglones_origen: 73 });
  assert.deepEqual(bd.log.find((l) => l.rpc === "traslados_reprogramar_despacho").args, { p_despacho: D, p_admin: "adm@x.com" });
});

test("reprogramar: idempotencia — el segundo llamado responde 409 NADA_QUE_REPROGRAMAR", async () => {
  await DespachoService.reprogramarDespachoSuelto(D, { admin: "adm" });
  await rechaza(DespachoService.reprogramarDespachoSuelto(D, { admin: "adm" }), 409, "NADA_QUE_REPROGRAMAR");
  assert.equal((await DespachoService.previsualizarReprogramarDespacho(D)).renglones, 0);
});

test("reprogramar: admin obligatorio y errores de la RPC con su código", async () => {
  for (const admin of [undefined, "", "   "]) {
    await rechaza(DespachoService.reprogramarDespachoSuelto(D, { admin }), 400, "ADMIN_REQUERIDO");
  }
  assert.equal(llamadasRpc().length, 0);
  const falla = (error) => async () => ({ data: null, error });
  for (const [msg, status, codigo] of [
    ["TRASLADOS_PARTE_EN_GRUPO", 409, "PARTE_EN_GRUPO"],
    ["TRASLADOS_DESPACHO_NO_EXISTE", 404, "DESPACHO_NO_EXISTE"],
    ["TRASLADOS_ESTADO_CAMBIADO", 409, "ESTADO_CAMBIADO"],
    ["TRASLADOS_USUARIO_VACIO", 400, "USUARIO_VACIO"],
    ["TRASLADOS_DESPACHO_REQUERIDO", 400, "DESPACHO_REQUERIDO"],
  ]) {
    bd.rpcs.traslados_reprogramar_despacho = falla({ message: msg });
    await rechaza(DespachoService.reprogramarDespachoSuelto(D, { admin: "adm" }), status, codigo);
  }
  bd.rpcs.traslados_reprogramar_despacho = falla({ code: "55P03", message: "lock_not_available" });
  await rechaza(DespachoService.reprogramarDespachoSuelto(D, { admin: "adm" }), 503, "COLA_OCUPADA");
});

/* ── Migración sin aplicar: falla cerrado ────────────────────────────────── */

test("sin la 060: las cuatro operaciones responden 503 COLA_NO_DISPONIBLE nombrando la migración 060", async () => {
  for (const n of [
    "traslados_cerrar_despacho",
    "traslados_cerrar_despacho_conteo",
    "traslados_reprogramar_despacho",
    "traslados_reprogramar_despacho_conteo",
  ]) {
    delete bd.rpcs[n];
  }
  for (const promesa of [
    DespachoService.previsualizarCierreDespacho(D),
    DespachoService.cerrarDespachoSuelto(D, { admin: "adm" }),
    DespachoService.previsualizarReprogramarDespacho(D),
    DespachoService.reprogramarDespachoSuelto(D, { admin: "adm" }),
  ]) {
    await assert.rejects(promesa, (e) => {
      assert.equal(e.statusCode, 503);
      assert.equal(e.codigo, "COLA_NO_DISPONIBLE");
      assert.match(e.message, /060/);
      return true;
    });
  }
  assert.equal(bd.tablas.traslados_items.length, 0);
});
