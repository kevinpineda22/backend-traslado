import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   «Cerrar traslado» del despachador (056): servicio de priorización.

   Las funciones PG (056) se simulan con `bd.rpcs` (su lógica real se certifica en
   sql/tests/056_cerrar_traslado_checks.sql). Los enganches (canastillas, auto-clasificación y
   correos de despacho.service) se reemplazan por espías: acá se prueba el ORDEN y las guardas.
   ============================================================================= */

const LLANO = "00401";
const MACHADO = "01201";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const GRUPO_CERRADO = "c0000000-0000-4000-8000-000000000002";
const GRUPO_MACHADO = "c0000000-0000-4000-8000-000000000003";
const P1 = "p0000000-0000-4000-8000-000000000001"; // En_recoleccion
const P2 = "p0000000-0000-4000-8000-000000000002"; // Pendiente_carga
const P3 = "p0000000-0000-4000-8000-000000000003"; // En_recoleccion inactiva
const PM = "p0000000-0000-4000-8000-000000000004"; // Machado
const PC = "p0000000-0000-4000-8000-000000000005"; // grupo cerrado

let bd;
let configPriorizacion;
let Priorizacion;
let orden;
let falla; // { paso: "validar" | "efectos" | "aviso" | "resolver", error }
let conteo;
let respuestaCierre;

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
    obtenerPriorizacion: async () => configPriorizacion,
  });
  Priorizacion = await import("../src/services/priorizacion.service.js");
});

beforeEach(() => {
  orden = [];
  falla = null;
  conteo = {
    parte_id: P1,
    estado: "En_recoleccion",
    inactivo: false,
    recolectados: 3,
    marcados: 5,
    activos_afectados: 1,
    usuarios_activos: ["beto@x.com"],
    cierra: true,
  };
  respuestaCierre = {
    parte_id: P1,
    estado: "Pendiente_carga",
    inactivo: false,
    recolectados: 3,
    marcados: 5,
    activos_afectados: 1,
    usuarios_activos: ["beto@x.com"],
    despacho: { id: P1, cerrado_sin_recolectar_at: "2026-12-11T15:30:00Z" },
  };
  configPriorizacion = {
    activa: true,
    activadaAt: "2026-11-01T10:00:00.000Z",
    diasRotacion: 8,
    umbralRevision: 0.3,
    cupoInicial: 100,
    cupoExtra: 30,
    riesgo: { veces: 3, ventana: 5 },
  };
  bd = crearBD({
    traslados_despachos: [],
    traslados_items: [],
    traslados_grupos: [],
    traslados_grupo_sesiones: [],
    traslados_cierre_fallos: [],
  });
  bd.defaults.traslados_grupos = { cerrado_at: null };
  bd.tablas.traslados_grupos.push(
    { id: GRUPO, flujo: "llano", origen: "00301", destino: LLANO, estado: "abierto", created_at: "2026-11-30T08:00:00Z" },
    { id: GRUPO_CERRADO, flujo: "llano", origen: "00301", destino: LLANO, estado: "cerrado", created_at: "2026-11-29T08:00:00Z" },
    { id: GRUPO_MACHADO, flujo: "machado", origen: "00301", destino: MACHADO, estado: "abierto", created_at: "2026-11-30T08:00:00Z" },
  );
  const parte = (id, grupo, estado, over = {}) => ({
    id,
    grupo_id: grupo,
    flujo: "llano",
    origen: "00301",
    destino: grupo === GRUPO_MACHADO ? MACHADO : LLANO,
    estado,
    inactivo: false,
    despachador_id: null,
    publicado_at: "2026-11-30T08:00:00Z",
    ...over,
  });
  bd.tablas.traslados_despachos.push(
    parte(P1, GRUPO, "En_recoleccion"),
    parte(P2, GRUPO, "Pendiente_carga"),
    parte(P3, GRUPO, "En_recoleccion", { inactivo: true }),
    parte(PM, GRUPO_MACHADO, "En_recoleccion"),
    parte(PC, GRUPO_CERRADO, "En_recoleccion"),
  );

  bd.rpcs.traslados_cerrar_traslado_conteo = async (args) => {
    orden.push("rpc:conteo");
    return { data: { ...conteo, parte_id: args.p_parte }, error: null };
  };
  bd.rpcs.traslados_cerrar_traslado = async (args) => {
    orden.push("rpc:cerrar");
    return { data: { ...respuestaCierre, parte_id: args.p_parte }, error: null };
  };
  bd.rpcs.traslados_reactivar_parte_cerrada = async (args) => {
    orden.push("rpc:reactivar");
    return {
      data: { parte_id: args.p_parte, estado: "En_recoleccion", inactivo: false, devueltos_a_cola: 5, despacho: { id: args.p_parte } },
      error: null,
    };
  };

  const paso = (nombre) => async (...args) => {
    orden.push(nombre);
    if (falla?.paso === nombre) throw falla.error;
    return args;
  };
  Priorizacion.registrarEnganchesCierreTraslado({
    validarParaFinalizar: paso("validar"),
    efectosPostCierre: paso("efectos"),
    avisarSinCompletar: async (parteId, cierre) => {
      orden.push("aviso");
      orden.push(cierre);
      if (falla?.paso === "aviso") throw falla.error;
    },
  });
});

async function rechaza(promesa, status, codigo) {
  await assert.rejects(promesa, (e) => {
    assert.equal(e.statusCode, status, e.message);
    if (codigo) assert.equal(e.codigo, codigo);
    return true;
  });
}

/* ── Previsualizar ───────────────────────────────────────────────────────── */

test("previsualizar: devuelve los conteos de la RPC y no escribe", async () => {
  const r = await Priorizacion.previsualizarCierreTraslado(GRUPO, P1);
  assert.deepEqual(r, { ...conteo, parte_id: P1 });
  assert.deepEqual(orden, ["rpc:conteo"]);
});

test("previsualizar: bandera apagada, Machado, grupo cerrado, parte ajena o no cerrable se rechazan sin tocar la RPC", async () => {
  await rechaza(Priorizacion.previsualizarCierreTraslado(GRUPO_MACHADO, PM), 409, "PRIORIZACION_INACTIVA");
  await rechaza(Priorizacion.previsualizarCierreTraslado(GRUPO_CERRADO, PC), 409, "GRUPO_CERRADO");
  await rechaza(Priorizacion.previsualizarCierreTraslado(GRUPO, PM), 404, "PARTE_NO_EXISTE");
  await rechaza(Priorizacion.previsualizarCierreTraslado(GRUPO, P2), 409, "PARTE_NO_CERRABLE");
  await rechaza(Priorizacion.previsualizarCierreTraslado(GRUPO, P3), 409, "PARTE_NO_CERRABLE");
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.previsualizarCierreTraslado(GRUPO, P1), 409, "PRIORIZACION_INACTIVA");
  assert.deepEqual(orden, []);
});

/* ── Cerrar traslado ─────────────────────────────────────────────────────── */

test("con algo recolectado: canastillas ANTES de escribir, luego efectos del cierre normal, resolución y correo", async () => {
  const r = await Priorizacion.cerrarTraslado(GRUPO, P1, { usuario: "  ana@x.com " });
  assert.deepEqual(orden.slice(0, 5), ["rpc:conteo", "validar", "rpc:cerrar", "efectos", "aviso"]);
  assert.deepEqual(orden[5], { usuario: "ana@x.com", cerradoAt: "2026-12-11T15:30:00Z", inactivo: false });
  assert.equal(bd.log.find((l) => l.rpc === "traslados_cerrar_traslado").args.p_usuario, "ana@x.com");
  assert.deepEqual(r, {
    parte: P1,
    estado: "Pendiente_carga",
    inactivo: false,
    recolectados: 3,
    marcados: 5,
    activos_afectados: 1,
    usuarios_activos: ["beto@x.com"],
  });
});

test("canastillas abiertas (validar falla): el error sale tal cual y NO se escribe nada", async () => {
  const e = new Error("Hay canastillas abiertas");
  e.statusCode = 409;
  e.codigo = "CONTENEDORES_ABIERTOS";
  falla = { paso: "validar", error: e };
  await rechaza(Priorizacion.cerrarTraslado(GRUPO, P1, { usuario: "ana" }), 409, "CONTENEDORES_ABIERTOS");
  assert.equal(orden.includes("rpc:cerrar"), false);
  assert.equal(orden.includes("efectos"), false);
});

test("sin nada recolectado: la parte queda inactiva; no hay canastillas, ni efectos de cierre, ni SIESA; sí correo", async () => {
  conteo = { ...conteo, recolectados: 0, cierra: false };
  respuestaCierre = { ...respuestaCierre, estado: "En_recoleccion", inactivo: true, recolectados: 0 };
  const r = await Priorizacion.cerrarTraslado(GRUPO, P1, { usuario: "ana" });
  assert.equal(orden.includes("validar"), false);
  assert.equal(orden.includes("efectos"), false);
  assert.equal(orden.includes("aviso"), true);
  assert.equal(orden.at(-1).inactivo, true);
  assert.equal(r.estado, "En_recoleccion");
  assert.equal(r.inactivo, true);
  assert.equal(r.recolectados, 0);
});

test("usuario obligatorio: 400 USUARIO_VACIO antes de cualquier consulta", async () => {
  for (const usuario of [undefined, "", "   ", 5]) {
    await rechaza(Priorizacion.cerrarTraslado(GRUPO, P1, { usuario }), 400, "USUARIO_VACIO");
  }
  assert.deepEqual(orden, []);
});

test("guardas: Machado / bandera apagada / grupo cerrado / parte ajena / no cerrable -> sin escribir", async () => {
  await rechaza(Priorizacion.cerrarTraslado(GRUPO_MACHADO, PM, { usuario: "ana" }), 409, "PRIORIZACION_INACTIVA");
  await rechaza(Priorizacion.cerrarTraslado(GRUPO_CERRADO, PC, { usuario: "ana" }), 409, "GRUPO_CERRADO");
  await rechaza(Priorizacion.cerrarTraslado(GRUPO, PM, { usuario: "ana" }), 404, "PARTE_NO_EXISTE");
  await rechaza(Priorizacion.cerrarTraslado(GRUPO, P2, { usuario: "ana" }), 409, "PARTE_NO_CERRABLE");
  await rechaza(Priorizacion.cerrarTraslado(GRUPO, P3, { usuario: "ana" }), 409, "PARTE_NO_CERRABLE");
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.cerrarTraslado(GRUPO, P1, { usuario: "ana" }), 409, "PRIORIZACION_INACTIVA");
  assert.equal(bd.log.filter((l) => l.rpc).length, 0);
});

test("sin enganches registrados: 503 CIERRE_NO_DISPONIBLE y no se escribe", async () => {
  Priorizacion.registrarEnganchesCierreTraslado(null);
  await rechaza(Priorizacion.cerrarTraslado(GRUPO, P1, { usuario: "ana" }), 503, "CIERRE_NO_DISPONIBLE");
  assert.equal(bd.log.filter((l) => l.rpc).length, 0);
});

test("errores de la RPC (carrera, grupo cerrado en el medio) llegan con su código", async () => {
  bd.rpcs.traslados_cerrar_traslado = async () => ({ data: null, error: { message: "TRASLADOS_ESTADO_CAMBIADO" } });
  await rechaza(Priorizacion.cerrarTraslado(GRUPO, P1, { usuario: "ana" }), 409, "ESTADO_CAMBIADO");
  bd.rpcs.traslados_cerrar_traslado = async () => ({ data: null, error: { message: "TRASLADOS_PARTE_NO_CERRABLE" } });
  await rechaza(Priorizacion.cerrarTraslado(GRUPO, P1, { usuario: "ana" }), 409, "PARTE_NO_CERRABLE");
});

test("best-effort: un fallo de los efectos o del correo NO tumba la respuesta (el cierre ya está escrito)", async () => {
  falla = { paso: "efectos", error: new Error("stock caído") };
  const r1 = await Priorizacion.cerrarTraslado(GRUPO, P1, { usuario: "ana" });
  assert.equal(r1.estado, "Pendiente_carga");
  assert.equal(orden.includes("aviso"), true, "el correo se intenta igual");

  orden = [];
  falla = { paso: "aviso", error: new Error("smtp caído") };
  const r2 = await Priorizacion.cerrarTraslado(GRUPO, P1, { usuario: "ana" });
  assert.equal(r2.estado, "Pendiente_carga");
});

/* ── Reactivar ───────────────────────────────────────────────────────────── */

test("reactivar: exige admin y delega en la RPC atómica", async () => {
  await rechaza(Priorizacion.reactivarParteCerrada(GRUPO, P3, { admin: " " }), 400, "ADMIN_REQUERIDO");
  assert.deepEqual(orden, []);
  const r = await Priorizacion.reactivarParteCerrada(GRUPO, P3, { admin: " adm@x.com " });
  assert.equal(r.devueltos_a_cola, 5);
  assert.equal(bd.log.find((l) => l.rpc === "traslados_reactivar_parte_cerrada").args.p_admin, "adm@x.com");
});

test("reactivar: parte ajena al grupo -> 404 PARTE_NO_EXISTE; Machado -> PRIORIZACION_INACTIVA", async () => {
  await rechaza(Priorizacion.reactivarParteCerrada(GRUPO, PM, { admin: "adm" }), 404, "PARTE_NO_EXISTE");
  await rechaza(Priorizacion.reactivarParteCerrada(GRUPO_MACHADO, PM, { admin: "adm" }), 409, "PRIORIZACION_INACTIVA");
});
