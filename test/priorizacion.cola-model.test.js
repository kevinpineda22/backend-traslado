import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Cola.model (S4b.1): wrappers de las funciones PG de la cola por usuario (047).

   Lo que se certifica acá es el contrato del lado JS:
     - los parámetros que viajan a cada función;
     - UN reintento (y solo uno) ante deadlock (40P01) o fallo de serialización (40001);
     - cada excepción TRASLADOS_* sale como un error HTTP con `codigo` estable;
     - una función ausente (047 sin aplicar) no se disfraza de error genérico.
   ============================================================================= */

const GRUPO = "c0000000-0000-4000-8000-000000000001";

let bd;
let Cola;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/config/supabase.js", {
    supabase: { from: (t) => bd.supabase.from(t), rpc: (n, a) => bd.supabase.rpc(n, a) },
  });
  Cola = await import("../src/models/Cola.model.js");
});

beforeEach(() => {
  bd = crearBD({ traslados_despachos: [], traslados_items: [], traslados_grupo_sesiones: [] });
});

const llamadas = (nombre) => bd.log.filter((l) => l.rpc === nombre);

test("reclamar: manda los parámetros del contrato y devuelve el jsonb tal cual", async () => {
  const respuesta = {
    sesion: { id: "s1", usuario: "Ana@x.com", estado: "activa", cupo: 120 },
    cupo: 120,
    en_uso: 3,
    nuevas_unidades: 3,
    nuevos_renglones: 4,
    partes_tocadas: ["p1"],
    cola_restante: 10,
  };
  bd.rpcs.traslados_reclamar = async () => ({ data: respuesta, error: null });
  const r = await Cola.reclamar({
    grupoId: GRUPO,
    usuario: "Ana@x.com",
    cupoInicial: 120,
    cupoExtra: 40,
    extra: true,
  });
  assert.deepEqual(r, respuesta);
  assert.deepEqual(llamadas("traslados_reclamar")[0].args, {
    p_grupo: GRUPO,
    p_usuario: "Ana@x.com",
    p_cupo_inicial: 120,
    p_cupo_extra: 40,
    p_extra: true,
  });
});

test("liberar y terminar: parámetros del contrato", async () => {
  bd.rpcs.traslados_liberar = async () => ({ data: { sesion: null, a_cola: 0 }, error: null });
  bd.rpcs.traslados_terminar = async () => ({ data: { sesion: null, sin_tocar: 0 }, error: null });
  await Cola.liberar({ grupoId: GRUPO, usuario: "ana", motivo: "forzado", forzadoPor: "admin@x.com" });
  await Cola.liberar({ grupoId: GRUPO, usuario: "ana", motivo: "jornada" });
  await Cola.terminar({ grupoId: GRUPO, usuario: "ana" });
  assert.deepEqual(llamadas("traslados_liberar")[0].args, {
    p_grupo: GRUPO,
    p_usuario: "ana",
    p_motivo: "forzado",
    p_forzado_por: "admin@x.com",
  });
  assert.deepEqual(llamadas("traslados_liberar")[1].args, {
    p_grupo: GRUPO,
    p_usuario: "ana",
    p_motivo: "jornada",
    p_forzado_por: null,
  });
  assert.deepEqual(llamadas("traslados_terminar")[0].args, { p_grupo: GRUPO, p_usuario: "ana" });
});

for (const codigo of ["40P01", "40001"]) {
  test(`reintenta UNA vez ante ${codigo} y devuelve el resultado del segundo intento`, async () => {
    let n = 0;
    bd.rpcs.traslados_terminar = async () => {
      n += 1;
      if (n === 1) return { data: null, error: { code: codigo, message: "boom" } };
      return { data: { sesion: null, sin_tocar: 2, asignados: 5 }, error: null };
    };
    const r = await Cola.terminar({ grupoId: GRUPO, usuario: "ana" });
    assert.equal(n, 2);
    assert.equal(r.sin_tocar, 2);
  });

  test(`${codigo} dos veces seguidas NO se reintenta una tercera: error 500`, async () => {
    bd.rpcs.traslados_terminar = async () => ({
      data: null,
      error: { code: codigo, message: "boom" },
    });
    await assert.rejects(Cola.terminar({ grupoId: GRUPO, usuario: "ana" }), (e) => {
      assert.notEqual(e.statusCode, 409);
      assert.equal(e.expose, undefined);
      return true;
    });
    assert.equal(llamadas("traslados_terminar").length, 2);
  });
}

test("un error de negocio NO se reintenta", async () => {
  bd.rpcs.traslados_reclamar = async () => ({
    data: null,
    error: { code: "P0001", message: "TRASLADOS_GRUPO_CERRADO" },
  });
  await assert.rejects(Cola.reclamar({ grupoId: GRUPO, usuario: "ana" }));
  assert.equal(llamadas("traslados_reclamar").length, 1);
});

const MAPA = [
  ["TRASLADOS_SESION_TERMINADA", 409, "SESION_TERMINADA"],
  ["TRASLADOS_GRUPO_CERRADO", 409, "GRUPO_CERRADO"],
  ["TRASLADOS_GRUPO_NO_ABIERTO", 409, "GRUPO_NO_ABIERTO"],
  ["TRASLADOS_GRUPO_NO_EXISTE", 404, "GRUPO_NO_EXISTE"],
  ["TRASLADOS_USUARIO_VACIO", 400, "USUARIO_VACIO"],
  ["TRASLADOS_GRUPO_REQUERIDO", 400, "GRUPO_REQUERIDO"],
  ["TRASLADOS_PARTE_NO_EXISTE", 404, "PARTE_NO_EXISTE"],
  ["TRASLADOS_PARTE_OTRO_GRUPO", 409, "PARTE_OTRO_GRUPO"],
  ["TRASLADOS_PARTE_NO_CONTINUABLE", 409, "PARTE_NO_CONTINUABLE"],
];
for (const [excepcion, status, codigo] of MAPA) {
  test(`${excepcion} -> HTTP ${status} codigo ${codigo}`, async () => {
    bd.rpcs.traslados_reclamar = async () => ({
      data: null,
      error: { code: "P0001", message: excepcion },
    });
    await assert.rejects(Cola.reclamar({ grupoId: GRUPO, usuario: "ana" }), (e) => {
      assert.equal(e.statusCode, status);
      assert.equal(e.codigo, codigo);
      assert.equal(e.expose, true);
      return true;
    });
  });
}

test("función ausente (047 sin aplicar) -> 503 COLA_NO_DISPONIBLE, no un 500 genérico", async () => {
  // Sin handler registrado el fake responde PGRST202 como PostgREST.
  await assert.rejects(Cola.reclamar({ grupoId: GRUPO, usuario: "ana" }), (e) => {
    assert.equal(e.statusCode, 503);
    assert.equal(e.codigo, "COLA_NO_DISPONIBLE");
    return true;
  });
});

test("un error desconocido sale como Error 500 sin exponer el detalle", async () => {
  bd.rpcs.traslados_terminar = async () => ({ data: null, error: { code: "XX000", message: "algo raro" } });
  await assert.rejects(Cola.terminar({ grupoId: GRUPO, usuario: "ana" }), (e) => {
    assert.equal(e.statusCode, undefined);
    assert.ok(e.message.includes("algo raro"));
    return true;
  });
});

/* ── Lecturas ────────────────────────────────────────────────────────────── */

test("sesionDe: la más reciente del usuario, sin distinguir mayúsculas; null si no hay", async () => {
  bd.tablas.traslados_grupo_sesiones.push(
    { id: "s1", grupo_id: GRUPO, usuario: "Ana@X.com", estado: "liberada", abierta_at: "2026-11-30T08:00:00Z" },
    { id: "s2", grupo_id: GRUPO, usuario: "ana@x.com", estado: "activa", abierta_at: "2026-11-30T10:00:00Z" },
    { id: "s3", grupo_id: GRUPO, usuario: "otro@x.com", estado: "activa", abierta_at: "2026-11-30T11:00:00Z" },
  );
  assert.equal((await Cola.sesionDe(GRUPO, "ANA@x.com")).id, "s2");
  assert.equal(await Cola.sesionDe(GRUPO, "nadie@x.com"), null);
});

test("leerFilasVivas: todas las filas de las partes dadas, en lotes paginados", async () => {
  bd.tablas.traslados_items.push(
    { id: "i1", despacho_id: "p1", codigo_item: "1", asignado_a: null },
    { id: "i2", despacho_id: "p2", codigo_item: "2", asignado_a: "ana" },
    { id: "i3", despacho_id: "p3", codigo_item: "3", asignado_a: null },
  );
  const filas = await Cola.leerFilasVivas(["p1", "p2"]);
  assert.deepEqual(filas.map((f) => f.id).sort(), ["i1", "i2"]);
  assert.deepEqual(await Cola.leerFilasVivas([]), []);
});

test("itemsAsignadosA: filas completas con cualquiera de las grafías dadas", async () => {
  bd.tablas.traslados_items.push(
    { id: "i1", despacho_id: "p1", asignado_a: "Ana@x.com", descripcion: "A" },
    { id: "i2", despacho_id: "p1", asignado_a: "ana@x.com", descripcion: "B" },
    { id: "i3", despacho_id: "p1", asignado_a: "otro", descripcion: "C" },
    { id: "i4", despacho_id: "p9", asignado_a: "ana@x.com", descripcion: "D" },
  );
  const filas = await Cola.itemsAsignadosA(["p1"], ["Ana@x.com", "ana@x.com"]);
  assert.deepEqual(filas.map((f) => f.id).sort(), ["i1", "i2"]);
  assert.equal(filas[0].descripcion !== undefined, true);
  assert.deepEqual(await Cola.itemsAsignadosA(["p1"], []), []);
});

/* ── Fix round (jueces S4b-1) ────────────────────────────────────────────── */

test("error mapping por clave EXACTA: un mensaje que solo contiene el prefijo de otra clave no se confunde", async () => {
  bd.rpcs.traslados_reclamar = async () => ({
    data: null,
    error: { code: "P0001", message: "TRASLADOS_GRUPO_CERRADO_EXTRA" },
  });
  await assert.rejects(Cola.reclamar({ grupoId: GRUPO, usuario: "ana" }), (e) => {
    assert.equal(e.codigo, undefined, "no es GRUPO_CERRADO");
    assert.equal(e.statusCode, undefined);
    return true;
  });
  // Con texto alrededor (como lo arma PG) sí se reconoce.
  bd.rpcs.traslados_reclamar = async () => ({
    data: null,
    error: { code: "P0001", message: "ERROR: TRASLADOS_GRUPO_CERRADO\nCONTEXT: PL/pgSQL" },
  });
  await assert.rejects(Cola.reclamar({ grupoId: GRUPO, usuario: "ana" }), (e) => e.codigo === "GRUPO_CERRADO");
});

test("leerFilasVivas: más de 50 partes se leen en lotes (no una URL gigante)", async () => {
  const partes = Array.from({ length: 120 }, (_, i) => `p${i}`);
  partes.forEach((p, i) => bd.tablas.traslados_items.push({ id: `i${i}`, despacho_id: p, codigo_item: "1" }));
  bd.log.length = 0;
  const filas = await Cola.leerFilasVivas(partes);
  assert.equal(filas.length, 120);
  const lecturas = bd.log.filter((l) => l.tabla === "traslados_items" && l.op === "select").length;
  assert.equal(lecturas, 3, "120 partes = 3 lotes de 50");
});

test("leerFilasVivas: más de 1000 filas se paginan sin perder ninguna", async () => {
  for (let i = 0; i < 2300; i++) {
    bd.tablas.traslados_items.push({ id: `i${i}`, despacho_id: "p1", codigo_item: String(i) });
  }
  const filas = await Cola.leerFilasVivas(["p1"]);
  assert.equal(filas.length, 2300);
  assert.equal(new Set(filas.map((f) => f.id)).size, 2300);
});

test("sesionDe filtra EN LA CONSULTA (ilike escapado): _ y % del correo no son comodines", async () => {
  bd.tablas.traslados_grupo_sesiones.push(
    { id: "s1", grupo_id: GRUPO, usuario: "a_b@x.com", estado: "activa", abierta_at: "2026-11-30T08:00:00Z" },
    { id: "s2", grupo_id: GRUPO, usuario: "axb@x.com", estado: "activa", abierta_at: "2026-11-30T09:00:00Z" },
    { id: "s3", grupo_id: GRUPO, usuario: "50%@x.com", estado: "activa", abierta_at: "2026-11-30T09:00:00Z" },
  );
  let filtros = 0;
  bd.hooks.antesDe = (tabla, op, consulta) => {
    if (tabla === "traslados_grupo_sesiones") filtros = consulta.filtros.length;
  };
  assert.equal((await Cola.sesionDe(GRUPO, "A_B@x.com")).id, "s1");
  assert.equal(filtros, 2, "grupo + usuario viajan como filtros de la consulta");
  assert.equal(await Cola.sesionDe(GRUPO, "a%@x.com"), null);
  assert.equal((await Cola.sesionDe(GRUPO, "50%@x.com")).id, "s3");
});

test("S2: leerFilasVivas pide un orden estable por id (la paginacion lo necesita)", async () => {
  bd.tablas.traslados_items.push({ id: "i1", despacho_id: "p1", codigo_item: "1" });
  bd.log.length = 0;
  await Cola.leerFilasVivas(["p1"]);
  const lectura = bd.log.find((l) => l.tabla === "traslados_items" && l.op === "select");
  assert.deepEqual(lectura.orden, [["id", { ascending: true }]]);
});
