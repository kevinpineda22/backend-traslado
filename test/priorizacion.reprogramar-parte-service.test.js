import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   «Reprogramar parte» (059): servicio de priorización y wrappers de Cola.model.

   Las funciones PG (059) se simulan con `bd.rpcs` (su lógica real se certifica en
   sql/tests/059_reprogramar_parte_checks.sql). Acá se prueban las guardas (Llano, parte del grupo,
   admin), el contrato de respuesta, la idempotencia y que, sin la migración, falla cerrado.
   ============================================================================= */

const LLANO = "00401";
const MACHADO = "01201";
const GRUPO = "c0000000-0000-4000-8000-000000000001"; // abierto
const GRUPO_CERRADO = "c0000000-0000-4000-8000-000000000002"; // cerrado: el caso real (origen)
const GRUPO_MACHADO = "c0000000-0000-4000-8000-000000000003";
const P17 = "a0000000-0000-4000-8000-000000000017"; // Auditado, en el grupo cerrado
const P_ABIERTO = "a0000000-0000-4000-8000-000000000020"; // en el grupo abierto
const P_MACHADO = "a0000000-0000-4000-8000-000000000030";
const NUEVA = "d0000000-0000-4000-8000-000000000009";

let bd;
let configPriorizacion;
let Priorizacion;
let elegibles;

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
  elegibles = 164;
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
    parte(P17, GRUPO_CERRADO, "Auditado"),
    parte(P_ABIERTO, GRUPO, "Auditado"),
    parte(P_MACHADO, GRUPO_MACHADO, "Auditado"),
  );

  bd.rpcs.traslados_reprogramar_parte_conteo = async (args) => ({
    data: {
      parte_id: args.p_parte,
      parte_origen_id: args.p_parte,
      parte_num_bd: 17,
      parte_estado: "Auditado",
      grupo_origen_id: GRUPO_CERRADO,
      grupo_destino_id: GRUPO,
      mismo_grupo: false,
      reabre_grupo: false,
      renglones_origen: elegibles,
      renglones: elegibles,
      duplicados_en_destino: elegibles ? 1 : 0,
      muestra: elegibles
        ? [{ codigo_item: "A1", descripcion: "Arroz", unidad_medida: "UND", cantidad_admin: 4, ya_en_destino: true }]
        : [],
    },
    error: null,
  });
  // Simula la base: la primera llamada crea la parte; la segunda ya no encuentra elegibles.
  bd.rpcs.traslados_reprogramar_parte = async (args) => {
    if (elegibles === 0) return { data: null, error: { message: "TRASLADOS_NADA_QUE_REPROGRAMAR" } };
    const creados = elegibles;
    elegibles = 0;
    return {
      data: {
        despacho_id: NUEVA,
        parte_num_bd: "9",
        grupo_destino_id: GRUPO,
        grupo_origen_id: GRUPO_CERRADO,
        mismo_grupo: false,
        grupo_reabierto: false,
        parte_origen_id: args.p_parte,
        parte_origen_num_bd: "17",
        renglones: creados,
        renglones_origen: creados,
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

test("previsualizar: un grupo CERRADO es válido; devuelve destino, muestra con ya_en_destino y no escribe", async () => {
  const r = await Priorizacion.previsualizarReprogramarParte(GRUPO_CERRADO, P17);
  assert.equal(r.renglones, 164);
  assert.equal(r.grupo_destino_id, GRUPO);
  assert.equal(r.parte_origen_id, P17);
  assert.equal(r.parte_num_bd, 17);
  assert.equal(r.mismo_grupo, false);
  assert.equal(r.muestra[0].ya_en_destino, true);
  assert.equal(r.duplicados_en_destino, 1);
  assert.deepEqual(bd.log.find((l) => l.rpc).args, { p_parte: P17 });
  assert.deepEqual(llamadasRpc(), ["traslados_reprogramar_parte_conteo"]);
});

test("la guarda de pertenencia usa UNA fila de la parte (no carga los renglones de todas las partes)", async () => {
  await Priorizacion.previsualizarReprogramarParte(GRUPO_CERRADO, P17);
  await Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" });
  assert.equal(bd.log.some((l) => JSON.stringify(l).includes("traslados_items")), false);
});

test("errores de la RPC: PARTE_REQUERIDA es 400", async () => {
  bd.rpcs.traslados_reprogramar_parte = async () => ({ data: null, error: { message: "TRASLADOS_PARTE_REQUERIDA" } });
  await rechaza(Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" }), 400, "PARTE_REQUERIDA");
});

test("previsualizar: Machado, bandera apagada, grupo inexistente y parte ajena se rechazan sin tocar la RPC", async () => {
  await rechaza(Priorizacion.previsualizarReprogramarParte(GRUPO_MACHADO, P_MACHADO), 409, "PRIORIZACION_INACTIVA");
  await rechaza(Priorizacion.previsualizarReprogramarParte("c0000000-0000-4000-8000-0000000000ff", P17), 404);
  await rechaza(Priorizacion.previsualizarReprogramarParte(GRUPO, P17), 404, "PARTE_NO_EXISTE");
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.previsualizarReprogramarParte(GRUPO_CERRADO, P17), 409, "PRIORIZACION_INACTIVA");
  assert.equal(llamadasRpc().length, 0);
});

/* ── Crear ───────────────────────────────────────────────────────────────── */

test("crear: pasa parte y admin recortado a la RPC y normaliza la respuesta", async () => {
  const r = await Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "  adm@x.com " });
  assert.deepEqual(r, {
    despacho_id: NUEVA,
    parte_num_bd: 9,
    grupo_destino_id: GRUPO,
    grupo_origen_id: GRUPO_CERRADO,
    mismo_grupo: false,
    grupo_reabierto: false,
    parte_origen_id: P17,
    parte_origen_num_bd: 17,
    renglones: 164,
    renglones_origen: 164,
  });
  assert.deepEqual(bd.log.find((l) => l.rpc === "traslados_reprogramar_parte").args, { p_parte: P17, p_admin: "adm@x.com" });
});

test("crear: informa si reabrió el grupo origen", async () => {
  const base = bd.rpcs.traslados_reprogramar_parte;
  bd.rpcs.traslados_reprogramar_parte = async (a) => {
    const r = await base(a);
    return { data: { ...r.data, grupo_destino_id: GRUPO_CERRADO, mismo_grupo: true, grupo_reabierto: true }, error: null };
  };
  const r = await Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" });
  assert.equal(r.grupo_reabierto, true);
  assert.equal(r.mismo_grupo, true);
});

test("idempotencia: el segundo llamado responde 409 NADA_QUE_REPROGRAMAR y no crea otra parte", async () => {
  await Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" });
  await rechaza(Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" }), 409, "NADA_QUE_REPROGRAMAR");
  assert.equal(llamadasRpc().filter((n) => n === "traslados_reprogramar_parte").length, 2);
  assert.equal((await Priorizacion.previsualizarReprogramarParte(GRUPO_CERRADO, P17)).renglones, 0);
});

test("admin obligatorio: 400 ADMIN_REQUERIDO sin tocar la RPC", async () => {
  for (const admin of [undefined, "", "   ", 7]) {
    await rechaza(Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin }), 400, "ADMIN_REQUERIDO");
  }
  assert.equal(llamadasRpc().length, 0);
});

test("alcance: Machado, bandera apagada, grupo inexistente y parte de otro grupo se rechazan sin escribir", async () => {
  await rechaza(Priorizacion.reprogramarParte(GRUPO_MACHADO, P_MACHADO, { admin: "adm" }), 409, "PRIORIZACION_INACTIVA");
  await rechaza(Priorizacion.reprogramarParte("c0000000-0000-4000-8000-0000000000ff", P17, { admin: "adm" }), 404);
  await rechaza(Priorizacion.reprogramarParte(GRUPO, P17, { admin: "adm" }), 404, "PARTE_NO_EXISTE");
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" }), 409, "PRIORIZACION_INACTIVA");
  assert.equal(llamadasRpc().length, 0);
});

test("errores de la RPC llegan con su código: conflicto al reabrir, carrera, parte sin grupo, cola ocupada", async () => {
  const falla = (error) => async () => ({ data: null, error });
  bd.rpcs.traslados_reprogramar_parte = falla({ message: "TRASLADOS_GRUPO_REABRIR_CONFLICTO" });
  await rechaza(Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" }), 409, "GRUPO_REABRIR_CONFLICTO");
  bd.rpcs.traslados_reprogramar_parte = falla({ code: "23505", message: "TRASLADOS_GRUPO_REABRIR_CONFLICTO" });
  await rechaza(Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" }), 409, "GRUPO_REABRIR_CONFLICTO");
  bd.rpcs.traslados_reprogramar_parte = falla({ message: "TRASLADOS_ESTADO_CAMBIADO" });
  await rechaza(Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" }), 409, "ESTADO_CAMBIADO");
  bd.rpcs.traslados_reprogramar_parte = falla({ message: "TRASLADOS_PARTE_SIN_GRUPO" });
  await rechaza(Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" }), 409, "PARTE_SIN_GRUPO");
  bd.rpcs.traslados_reprogramar_parte = falla({ code: "55P03", message: "lock_not_available" });
  await rechaza(Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" }), 503, "COLA_OCUPADA");
});

test("una respuesta sin despacho_id es un error (no se reporta un éxito falso)", async () => {
  bd.rpcs.traslados_reprogramar_parte = async () => ({ data: { renglones: 3 }, error: null });
  await assert.rejects(Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" }), /formato inesperado/);
});

/* ── Migración sin aplicar: falla cerrado ────────────────────────────────── */

test("sin la 059: crear y previsualizar responden 503 COLA_NO_DISPONIBLE nombrando la migración 059", async () => {
  delete bd.rpcs.traslados_reprogramar_parte;
  delete bd.rpcs.traslados_reprogramar_parte_conteo;
  for (const promesa of [
    Priorizacion.reprogramarParte(GRUPO_CERRADO, P17, { admin: "adm" }),
    Priorizacion.previsualizarReprogramarParte(GRUPO_CERRADO, P17),
  ]) {
    await assert.rejects(promesa, (e) => {
      assert.equal(e.statusCode, 503);
      assert.equal(e.codigo, "COLA_NO_DISPONIBLE");
      assert.match(e.message, /059/);
      return true;
    });
  }
});
