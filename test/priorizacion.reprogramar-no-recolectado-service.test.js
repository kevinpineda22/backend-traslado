import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   «Crear parte con lo no recolectado» (058): servicio de priorización y wrappers de Cola.model.

   Las funciones PG (058) se simulan con `bd.rpcs` (su lógica real se certifica en
   sql/tests/058_reprogramar_no_recolectado_checks.sql). Acá se prueban las guardas (Llano, admin),
   el contrato de respuesta, la idempotencia (segundo clic -> NADA_QUE_REPROGRAMAR) y que, sin la
   migración, falla cerrado.
   ============================================================================= */

const LLANO = "00401";
const MACHADO = "01201";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const GRUPO_CERRADO = "c0000000-0000-4000-8000-000000000002";
const GRUPO_MACHADO = "c0000000-0000-4000-8000-000000000003";
const NUEVA = "d0000000-0000-4000-8000-000000000009";

let bd;
let configPriorizacion;
let Priorizacion;
let elegibles; // renglones pendientes de reprogramar según el "estado" simulado de la base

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
  elegibles = 220;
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
  });
  bd.tablas.traslados_grupos.push(
    { id: GRUPO, flujo: "llano", origen: "00301", destino: LLANO, estado: "abierto", created_at: "2026-11-30T08:00:00Z" },
    { id: GRUPO_CERRADO, flujo: "llano", origen: "00301", destino: LLANO, estado: "cerrado", created_at: "2026-11-29T08:00:00Z" },
    { id: GRUPO_MACHADO, flujo: "machado", origen: "00301", destino: MACHADO, estado: "abierto", created_at: "2026-11-30T08:00:00Z" },
  );

  // Simula la base: la primera llamada crea la parte; la segunda ya no encuentra elegibles.
  bd.rpcs.traslados_reprogramar_no_recolectado_conteo = async (args) => ({
    data: {
      grupo_id: args.p_grupo,
      grupo_estado: args.p_grupo === GRUPO_CERRADO ? "cerrado" : "abierto",
      renglones_origen: elegibles,
      renglones: elegibles,
      partes_origen: elegibles
        ? [
            { parte_id: "p17", parte_num: 17, estado: "Auditado", renglones: 164 },
            { parte_id: "p18", parte_num: 18, estado: "Recibido_con_inconsistencia", renglones: 56 },
          ]
        : [],
      muestra: [{ codigo_item: "A1", descripcion: "Arroz", unidad_medida: "UND", cantidad_admin: 4, parte_num: 17 }],
      reabre_grupo: args.p_grupo === GRUPO_CERRADO,
      bloqueado_por_grupo_abierto: false,
    },
    error: null,
  });
  bd.rpcs.traslados_reprogramar_no_recolectado = async (args) => {
    if (elegibles === 0) return { data: null, error: { message: "TRASLADOS_NADA_QUE_REPROGRAMAR" } };
    const creados = elegibles;
    elegibles = 0;
    return {
      data: {
        despacho_id: NUEVA,
        parte_num: "19",
        renglones: creados,
        renglones_origen: creados,
        partes_origen: [
          { parte_id: "p17", parte_num: 17, estado: "Auditado", renglones: 164 },
          { parte_id: "p18", parte_num: 18, estado: "Recibido_con_inconsistencia", renglones: 56 },
        ],
        grupo_reabierto: args.p_grupo === GRUPO_CERRADO,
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

/* ── Vista previa ────────────────────────────────────────────────────────── */

test("previsualizar: devuelve el conteo de la RPC (por parte origen y muestra) sin escribir", async () => {
  const r = await Priorizacion.previsualizarReprogramarNoRecolectado(GRUPO);
  assert.equal(r.renglones, 220);
  assert.deepEqual(
    r.partes_origen.map((p) => [p.parte_num, p.renglones]),
    [
      [17, 164],
      [18, 56],
    ],
  );
  assert.equal(r.muestra[0].codigo_item, "A1");
  assert.deepEqual(llamadasRpc(), ["traslados_reprogramar_no_recolectado_conteo"]);
});

test("previsualizar: un grupo cerrado SÍ se puede consultar (es el caso real); Machado, bandera apagada o grupo inexistente no", async () => {
  const r = await Priorizacion.previsualizarReprogramarNoRecolectado(GRUPO_CERRADO);
  assert.equal(r.reabre_grupo, true);
  await rechaza(Priorizacion.previsualizarReprogramarNoRecolectado(GRUPO_MACHADO), 409, "PRIORIZACION_INACTIVA");
  await rechaza(Priorizacion.previsualizarReprogramarNoRecolectado("c0000000-0000-4000-8000-0000000000ff"), 404);
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.previsualizarReprogramarNoRecolectado(GRUPO), 409, "PRIORIZACION_INACTIVA");
  assert.equal(llamadasRpc().length, 1, "solo la consulta del grupo cerrado llegó a la base");
});

/* ── Crear ───────────────────────────────────────────────────────────────── */

test("crear: pasa el admin recortado a la RPC y normaliza la respuesta", async () => {
  const r = await Priorizacion.reprogramarNoRecolectado(GRUPO, { admin: "  adm@x.com " });
  assert.deepEqual(r, {
    despacho_id: NUEVA,
    parte_num: 19,
    renglones: 220,
    renglones_origen: 220,
    partes_origen: [
      { parte_id: "p17", parte_num: 17, estado: "Auditado", renglones: 164 },
      { parte_id: "p18", parte_num: 18, estado: "Recibido_con_inconsistencia", renglones: 56 },
    ],
    grupo_reabierto: false,
  });
  const llamada = bd.log.find((l) => l.rpc === "traslados_reprogramar_no_recolectado");
  assert.deepEqual(llamada.args, { p_grupo: GRUPO, p_admin: "adm@x.com" });
});

test("crear en un grupo cerrado: informa que lo reabrió", async () => {
  const r = await Priorizacion.reprogramarNoRecolectado(GRUPO_CERRADO, { admin: "adm" });
  assert.equal(r.grupo_reabierto, true);
});

test("idempotencia: el segundo llamado responde 409 NADA_QUE_REPROGRAMAR y no crea otra parte", async () => {
  await Priorizacion.reprogramarNoRecolectado(GRUPO, { admin: "adm" });
  await rechaza(Priorizacion.reprogramarNoRecolectado(GRUPO, { admin: "adm" }), 409, "NADA_QUE_REPROGRAMAR");
  assert.equal(llamadasRpc().filter((n) => n === "traslados_reprogramar_no_recolectado").length, 2);
  // La vista previa también queda en cero.
  const previa = await Priorizacion.previsualizarReprogramarNoRecolectado(GRUPO);
  assert.equal(previa.renglones, 0);
});

test("admin obligatorio: 400 ADMIN_REQUERIDO sin tocar la RPC de escritura", async () => {
  for (const admin of [undefined, "", "   ", 7]) {
    await rechaza(Priorizacion.reprogramarNoRecolectado(GRUPO, { admin }), 400, "ADMIN_REQUERIDO");
  }
  assert.equal(llamadasRpc().includes("traslados_reprogramar_no_recolectado"), false);
});

test("alcance: Machado, bandera apagada y grupo inexistente se rechazan sin escribir", async () => {
  await rechaza(Priorizacion.reprogramarNoRecolectado(GRUPO_MACHADO, { admin: "adm" }), 409, "PRIORIZACION_INACTIVA");
  await rechaza(Priorizacion.reprogramarNoRecolectado("c0000000-0000-4000-8000-0000000000ff", { admin: "adm" }), 404);
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.reprogramarNoRecolectado(GRUPO, { admin: "adm" }), 409, "PRIORIZACION_INACTIVA");
  assert.equal(llamadasRpc().length, 0);
});

test("errores de la RPC llegan con su código: conflicto al reabrir, carrera, cola ocupada", async () => {
  bd.rpcs.traslados_reprogramar_no_recolectado = async () => ({
    data: null,
    error: { message: "TRASLADOS_GRUPO_REABRIR_CONFLICTO" },
  });
  await rechaza(Priorizacion.reprogramarNoRecolectado(GRUPO_CERRADO, { admin: "adm" }), 409, "GRUPO_REABRIR_CONFLICTO");
  bd.rpcs.traslados_reprogramar_no_recolectado = async () => ({
    data: null,
    error: { message: "TRASLADOS_ESTADO_CAMBIADO" },
  });
  await rechaza(Priorizacion.reprogramarNoRecolectado(GRUPO, { admin: "adm" }), 409, "ESTADO_CAMBIADO");
  bd.rpcs.traslados_reprogramar_no_recolectado = async () => ({
    data: null,
    error: { code: "55P03", message: "lock_not_available" },
  });
  await rechaza(Priorizacion.reprogramarNoRecolectado(GRUPO, { admin: "adm" }), 503, "COLA_OCUPADA");
});

test("una respuesta sin despacho_id es un error (no se reporta un éxito falso)", async () => {
  bd.rpcs.traslados_reprogramar_no_recolectado = async () => ({ data: { renglones: 3 }, error: null });
  await assert.rejects(Priorizacion.reprogramarNoRecolectado(GRUPO, { admin: "adm" }), /formato inesperado/);
});

/* ── Migración sin aplicar: falla cerrado ────────────────────────────────── */

test("sin la 058: crear y previsualizar responden 503 COLA_NO_DISPONIBLE nombrando la migración 058", async () => {
  delete bd.rpcs.traslados_reprogramar_no_recolectado;
  delete bd.rpcs.traslados_reprogramar_no_recolectado_conteo;
  for (const promesa of [
    Priorizacion.reprogramarNoRecolectado(GRUPO, { admin: "adm" }),
    Priorizacion.previsualizarReprogramarNoRecolectado(GRUPO),
  ]) {
    await assert.rejects(promesa, (e) => {
      assert.equal(e.statusCode, 503);
      assert.equal(e.codigo, "COLA_NO_DISPONIBLE");
      assert.match(e.message, /058/);
      return true;
    });
  }
});
