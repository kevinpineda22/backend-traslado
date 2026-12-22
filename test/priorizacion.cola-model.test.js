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

/* ── 049 (S1a): reclamarExtra, RPC opcional y mapa de errores ────────────── */

const RESPUESTA_EXTRA = {
  sesion: { id: "s1", usuario: "ana", estado: "activa", cupo: 160 },
  cupo: 160,
  en_uso: 120,
  nuevas_unidades: 40,
  nuevos_renglones: 40,
  partes_tocadas: ["p1"],
  cola_restante: 5,
};

const AUSENTE = (nombre) => ({
  code: "PGRST202",
  message: `Could not find the function public.${nombre}(p_cupo_extra, p_cupo_inicial, p_grupo, p_usuario) in the schema cache`,
});

function espiarWarn() {
  const avisos = [];
  mock.method(console, "warn", (...a) => avisos.push(a.join(" ")));
  return avisos;
}

test("reclamarExtra: parámetros del contrato (SIN p_extra) y devuelve el jsonb tal cual", async () => {
  bd.rpcs.traslados_reclamar_extra = async () => ({ data: RESPUESTA_EXTRA, error: null });
  const r = await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana", cupoInicial: 100, cupoExtra: 30 });
  assert.deepEqual(r, RESPUESTA_EXTRA);
  assert.deepEqual(llamadas("traslados_reclamar_extra")[0].args, {
    p_grupo: GRUPO,
    p_usuario: "ana",
    p_cupo_inicial: 100,
    p_cupo_extra: 30,
  });
});

test("reclamarExtra: función ausente -> null y UN aviso con el mensaje original de PostgREST", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  const avisos = espiarWarn();
  try {
    const original = AUSENTE("traslados_reclamar_extra");
    bd.rpcs.traslados_reclamar_extra = async () => ({ data: null, error: original });
    assert.equal(await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" }), null);
    assert.equal(await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" }), null);
    const propios = avisos.filter((a) => a.includes("traslados_reclamar_extra"));
    assert.equal(propios.length, 1, "warn-once dentro del TTL");
    assert.ok(propios[0].includes(original.message), "incluye el mensaje original");
    assert.match(propios[0], /ventana de carrera/i);
    assert.match(propios[0], /sql\/049/, "la pista de migración viene del llamador (049)");
  } finally {
    mock.restoreAll();
  }
});

test("el aviso de función ausente se repite pasados 10 minutos (TTL)", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  const avisos = espiarWarn();
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    bd.rpcs.traslados_reclamar_extra = async () => ({ data: null, error: AUSENTE("traslados_reclamar_extra") });
    await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" });
    mock.timers.tick(9 * 60 * 1000);
    await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" });
    assert.equal(avisos.filter((a) => a.includes("traslados_reclamar_extra")).length, 1);
    mock.timers.tick(61 * 1000);
    await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" });
    assert.equal(avisos.filter((a) => a.includes("traslados_reclamar_extra")).length, 2);
  } finally {
    mock.timers.reset();
    mock.restoreAll();
  }
});

test("reclamarExtra: datos mal formados -> lanza (NUNCA cae al camino anterior)", async () => {
  for (const data of [null, undefined, "ok", 7, [], { sesion: null }]) {
    bd.rpcs.traslados_reclamar_extra = async () => ({ data, error: null });
    await assert.rejects(Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" }), /traslados_reclamar_extra/);
  }
});

test("funcionAusente por nombre EXACTO: el error de traslados_reclamar_extra no es 'ausente' para traslados_reclamar", async () => {
  bd.rpcs.traslados_reclamar = async () => ({ data: null, error: AUSENTE("traslados_reclamar_extra") });
  await assert.rejects(Cola.reclamar({ grupoId: GRUPO, usuario: "ana" }), (e) => {
    assert.notEqual(e.codigo, "COLA_NO_DISPONIBLE");
    return true;
  });
});

test("funcionAusente por nombre EXACTO: el error de traslados_reclamar no es 'ausente' para traslados_reclamar_extra", async () => {
  bd.rpcs.traslados_reclamar_extra = async () => ({ data: null, error: AUSENTE("traslados_reclamar") });
  await assert.rejects(Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" }), (e) => {
    assert.equal(e.codigo, undefined, "no es COLA_NO_DISPONIBLE ni un 409 de negocio");
    assert.match(e.message, /^Error en traslados_reclamar_extra: /, "error genérico, no ausencia");
    return true;
  });
  assert.equal(llamadas("traslados_reclamar_extra").length, 1, "no se reintenta ni cae a otro camino");
});

for (const code of ["42P01", "PGRST205"]) {
  test(`un error de TABLA (${code}) no es función ausente: propaga`, async () => {
    bd.rpcs.traslados_reclamar_extra = async () => ({
      data: null,
      error: { code, message: 'relation "public.traslados_x" does not exist traslados_reclamar_extra' },
    });
    await assert.rejects(Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" }));
  });
}

test("reclamarExtra: 40P01 se reintenta UNA vez", async () => {
  let n = 0;
  bd.rpcs.traslados_reclamar_extra = async () => {
    n += 1;
    return n === 1 ? { data: null, error: { code: "40P01", message: "deadlock" } } : { data: RESPUESTA_EXTRA, error: null };
  };
  assert.deepEqual(await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" }), RESPUESTA_EXTRA);
  assert.equal(n, 2);
});

test("55P03 (lock_timeout) -> 503 COLA_OCUPADA y NO se reintenta", async () => {
  bd.rpcs.traslados_reclamar_extra = async () => ({
    data: null,
    error: { code: "55P03", message: "canceling statement due to lock timeout" },
  });
  await assert.rejects(Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" }), (e) => {
    assert.equal(e.statusCode, 503);
    assert.equal(e.codigo, "COLA_OCUPADA");
    assert.equal(e.message, "La cola está ocupada en este momento. Reintentá en unos segundos.");
    return true;
  });
  assert.equal(llamadas("traslados_reclamar_extra").length, 1);
});

for (const [excepcion, codigo] of [
  ["TRASLADOS_CUPO_DISPONIBLE", "CUPO_DISPONIBLE"],
  ["TRASLADOS_COLA_VACIA", "COLA_VACIA"],
]) {
  test(`${excepcion} -> HTTP 409 ${codigo}`, async () => {
    bd.rpcs.traslados_reclamar_extra = async () => ({ data: null, error: { code: "P0001", message: excepcion } });
    await assert.rejects(Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana" }), (e) => {
      assert.equal(e.statusCode, 409);
      assert.equal(e.codigo, codigo);
      assert.equal(e.expose, true);
      return true;
    });
    assert.equal(llamadas("traslados_reclamar_extra").length, 1);
  });
}

/* ── 056: Cerrar traslado del despachador ─────────────────────────────────── */

const PARTE = "d0000000-0000-4000-8000-000000000001";

test("cerrarTraslado / conteoCerrarTraslado / reactivarParteCerrada: parámetros del contrato", async () => {
  const resp = { parte_id: PARTE, estado: "Pendiente_carga", inactivo: false };
  bd.rpcs.traslados_cerrar_traslado = async () => ({ data: resp, error: null });
  bd.rpcs.traslados_cerrar_traslado_conteo = async () => ({ data: resp, error: null });
  bd.rpcs.traslados_reactivar_parte_cerrada = async () => ({ data: resp, error: null });
  assert.deepEqual(await Cola.cerrarTraslado({ grupoId: GRUPO, parteId: PARTE, usuario: "disp" }), resp);
  assert.deepEqual(await Cola.conteoCerrarTraslado({ grupoId: GRUPO, parteId: PARTE }), resp);
  assert.deepEqual(await Cola.reactivarParteCerrada({ grupoId: GRUPO, parteId: PARTE, admin: "adm" }), resp);
  assert.deepEqual(llamadas("traslados_cerrar_traslado")[0].args, { p_grupo: GRUPO, p_parte: PARTE, p_usuario: "disp" });
  assert.deepEqual(llamadas("traslados_cerrar_traslado_conteo")[0].args, { p_grupo: GRUPO, p_parte: PARTE });
  assert.deepEqual(llamadas("traslados_reactivar_parte_cerrada")[0].args, { p_grupo: GRUPO, p_parte: PARTE, p_admin: "adm" });
});

test("cerrarTraslado: una respuesta sin parte_id lanza (no se confunde con éxito)", async () => {
  bd.rpcs.traslados_cerrar_traslado = async () => ({ data: {}, error: null });
  await assert.rejects(Cola.cerrarTraslado({ grupoId: GRUPO, parteId: PARTE, usuario: "disp" }), /formato inesperado/);
});

for (const [fn, rpc, excepcion, codigo, llamar] of [
  ["cerrarTraslado", "traslados_cerrar_traslado", "TRASLADOS_PARTE_NO_CERRABLE", "PARTE_NO_CERRABLE",
    (C) => C.cerrarTraslado({ grupoId: GRUPO, parteId: PARTE, usuario: "disp" })],
  ["reactivarParteCerrada", "traslados_reactivar_parte_cerrada", "TRASLADOS_NO_REACTIVABLE", "NO_REACTIVABLE",
    (C) => C.reactivarParteCerrada({ grupoId: GRUPO, parteId: PARTE, admin: "adm" })],
  ["cerrarTraslado", "traslados_cerrar_traslado", "TRASLADOS_GRUPO_CERRADO", "GRUPO_CERRADO",
    (C) => C.cerrarTraslado({ grupoId: GRUPO, parteId: PARTE, usuario: "disp" })],
]) {
  test(`${fn}: ${excepcion} -> HTTP 409 ${codigo} sin reintento`, async () => {
    bd.rpcs[rpc] = async () => ({ data: null, error: { code: "P0001", message: excepcion } });
    await assert.rejects(llamar(Cola), (e) => {
      assert.equal(e.statusCode, 409);
      assert.equal(e.codigo, codigo);
      assert.equal(e.expose, true);
      return true;
    });
    assert.equal(llamadas(rpc).length, 1);
  });
}

/* ── 067: traslado pequeño y vista previa ────────────────────────────────── */

const ausente = (nombre) => ({
  data: null,
  error: { code: "PGRST202", message: `Could not find the function public.${nombre}(p_umbral_pequeno) in the schema cache` },
});

test("067 umbral 0 (o ausente): NO viaja p_umbral_pequeno (compatible con la firma de antes)", async () => {
  bd.rpcs.traslados_reclamar = async () => ({ data: { sesion: { id: "s" } }, error: null });
  await Cola.reclamar({ grupoId: GRUPO, usuario: "ana" });
  await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 0 });
  for (const l of llamadas("traslados_reclamar")) assert.equal("p_umbral_pequeno" in l.args, false);
});

test("067 reclamar, reclamarExtra y repartir mandan p_umbral_pequeno cuando el umbral es > 0", async () => {
  const ok = async () => ({ data: { sesion: { id: "s" } }, error: null });
  bd.rpcs.traslados_reclamar = ok;
  bd.rpcs.traslados_reclamar_extra = ok;
  bd.rpcs.traslados_repartir = ok;
  await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 });
  await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 });
  await Cola.repartir({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 });
  assert.equal(llamadas("traslados_reclamar")[0].args.p_umbral_pequeno, 60);
  assert.equal(llamadas("traslados_reclamar_extra")[0].args.p_umbral_pequeno, 60);
  assert.equal(llamadas("traslados_repartir")[0].args.p_umbral_pequeno, 60);
});

test("067 sin la migración (PGRST202 con el argumento nuevo): reintenta UNA vez sin él y avisa una sola vez", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_reclamar = async (args) =>
    "p_umbral_pequeno" in args ? ausente("traslados_reclamar") : { data: { sesion: { id: "s" }, cupo: 1 }, error: null };
  const avisos = [];
  const original = console.warn;
  console.warn = (m) => avisos.push(String(m));
  try {
    const r1 = await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 });
    await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 });
    assert.equal(r1.cupo, 1);
  } finally {
    console.warn = original;
  }
  const args = llamadas("traslados_reclamar").map((l) => "p_umbral_pequeno" in l.args);
  assert.deepEqual(args, [true, false, false], "la ausencia queda en caché: el 2.º pedido ni intenta la firma nueva");
  const de067 = avisos.filter((m) => m.includes("067"));
  assert.equal(de067.length, 1, "un solo aviso dentro de la ventana");
  assert.match(de067[0], /traslados_reclamar\(p_umbral_pequeno\)/);
});

test("067 reclamarExtra y repartir con 049/053 pero sin 067: caen a la firma de antes (no a null)", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  const viejo = (nombre) => async (args) =>
    "p_umbral_pequeno" in args ? ausente(nombre) : { data: { sesion: { id: "s" }, via: nombre }, error: null };
  bd.rpcs.traslados_reclamar_extra = viejo("traslados_reclamar_extra");
  bd.rpcs.traslados_repartir = viejo("traslados_repartir");
  const silencio = console.warn;
  console.warn = () => {};
  try {
    assert.equal((await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "a", umbralPequeno: 60 })).via, "traslados_reclamar_extra");
    assert.equal((await Cola.repartir({ grupoId: GRUPO, usuario: "a", umbralPequeno: 60 })).via, "traslados_repartir");
  } finally {
    console.warn = silencio;
  }
});

test("067 reclamarExtra / repartir sin la 049 / 053 devuelven null aunque haya umbral (camino anterior del servicio)", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  const silencio = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "a", umbralPequeno: 60 }), null);
    assert.equal(await Cola.repartir({ grupoId: GRUPO, usuario: "a", umbralPequeno: 60 }), null);
  } finally {
    console.warn = silencio;
  }
});

test("067 un error de negocio con el argumento nuevo NO se reintenta sin él", async () => {
  bd.rpcs.traslados_reclamar = async () => ({ data: null, error: { code: "P0001", message: "TRASLADOS_GRUPO_CERRADO" } });
  await assert.rejects(Cola.reclamar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 }), (e) => e.codigo === "GRUPO_CERRADO");
  assert.equal(llamadas("traslados_reclamar").length, 1);
});

test("067 TRASLADOS_PEQUENO_ASIGNADO -> 409 TRASLADO_PEQUENO_ASIGNADO con el dueño del DETAIL", async () => {
  bd.rpcs.traslados_reclamar = async () => ({
    data: null,
    error: { code: "P0001", message: "TRASLADOS_PEQUENO_ASIGNADO", details: "ana@x.com" },
  });
  await assert.rejects(Cola.reclamar({ grupoId: GRUPO, usuario: "beto", umbralPequeno: 60 }), (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.codigo, "TRASLADO_PEQUENO_ASIGNADO");
    assert.equal(e.expose, true);
    assert.equal(e.duenio, "ana@x.com");
    return true;
  });
  assert.equal(Cola.ERRORES_COLA.TRASLADOS_PEQUENO_ASIGNADO[0], 409);
  // Sin DETAIL no se inventa un dueño.
  bd.rpcs.traslados_reclamar = async () => ({ data: null, error: { code: "P0001", message: "TRASLADOS_PEQUENO_ASIGNADO" } });
  await assert.rejects(Cola.reclamar({ grupoId: GRUPO, usuario: "beto" }), (e) => e.codigo === "TRASLADO_PEQUENO_ASIGNADO" && e.duenio === undefined);
});

test("067 previsualizar: parámetros del contrato, devuelve el jsonb y null si la 067 no está aplicada", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  const silencio = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await Cola.previsualizar({ grupoId: GRUPO, usuario: "ana" }), null);
  } finally {
    console.warn = silencio;
  }
  Cola.reiniciarAvisosSoloPruebas();
  const respuesta = { cupo: 100, en_uso: 0, faltan: 100, pequeno: false, cola_restante: 0, bloqueo: null, duenio: null, unidades: [], item_ids: [] };
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: respuesta, error: null });
  const r = await Cola.previsualizar({ grupoId: GRUPO, usuario: "ana", cupoInicial: 100, umbralPequeno: 60 });
  assert.deepEqual(r, respuesta);
  assert.deepEqual(llamadas("traslados_previsualizar_cola").at(-1).args, {
    p_grupo: GRUPO, p_usuario: "ana", p_cupo_inicial: 100, p_umbral_pequeno: 60,
  });
  // Un formato inesperado LANZA (no se confunde con ausencia).
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: { raro: true }, error: null });
  await assert.rejects(Cola.previsualizar({ grupoId: GRUPO, usuario: "ana" }), /formato inesperado/);
});

test("067 previsualizar: la ausencia (PGRST202) se recuerda y no se vuelve a llamar dentro del TTL", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  const silencio = console.warn;
  console.warn = () => {};
  const reloj = mock.method(Date, "now", () => 1_000_000);
  try {
    assert.equal(await Cola.previsualizar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 }), null);
    assert.equal(await Cola.previsualizar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 }), null);
    assert.equal(llamadas("traslados_previsualizar_cola").length, 1, "el 2.º pedido no toca la base");
    reloj.mock.mockImplementation(() => 1_000_000 + 10 * 60 * 1000 + 1);
    assert.equal(await Cola.previsualizar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 }), null);
    assert.equal(llamadas("traslados_previsualizar_cola").length, 2, "vencido el TTL se vuelve a probar");
  } finally {
    reloj.mock.restore();
    console.warn = silencio;
  }
});

test("067 reclamar: tras detectar la 067 ausente no reintenta la firma nueva hasta vencer el TTL (10 min)", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_reclamar = async (args) =>
    "p_umbral_pequeno" in args ? ausente("traslados_reclamar") : { data: { sesion: { id: "s" } }, error: null };
  const silencio = console.warn;
  console.warn = () => {};
  const reloj = mock.method(Date, "now", () => 5_000_000);
  try {
    await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 });
    await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 });
    assert.deepEqual(llamadas("traslados_reclamar").map((l) => "p_umbral_pequeno" in l.args), [true, false, false]);
    reloj.mock.mockImplementation(() => 5_000_000 + 10 * 60 * 1000 + 1);
    await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60 });
    assert.deepEqual(
      llamadas("traslados_reclamar").map((l) => "p_umbral_pequeno" in l.args),
      [true, false, false, true, false],
      "vencido el TTL se vuelve a probar la firma nueva",
    );
  } finally {
    reloj.mock.restore();
    console.warn = silencio;
  }
});

test("067 itemsPorIds: filas completas por id, en lotes; vacío no consulta", async () => {
  for (let i = 0; i < 120; i += 1) bd.tablas.traslados_items.push({ id: `i${i}`, despacho_id: "p1", codigo_item: String(i), descripcion: "x" });
  assert.deepEqual(await Cola.itemsPorIds([]), []);
  bd.log.length = 0;
  const filas = await Cola.itemsPorIds(Array.from({ length: 120 }, (_, i) => `i${i}`));
  assert.equal(filas.length, 120);
  assert.equal(bd.log.filter((l) => l.tabla === "traslados_items" && l.op === "select").length, 3, "120 ids = 3 lotes de 50");
  assert.ok(filas.every((f) => f.descripcion === "x"));
});

/* ── 069: bloque de piso (p_categorias_piso) ─────────────────────────────── */

const PISO = ["CARBON", "PANITOS"];
const ausente069 = (nombre) => ({
  data: null,
  error: { code: "PGRST202", message: `Could not find the function public.${nombre}(p_categorias_piso) in the schema cache` },
});
const sinAviso = async (fn) => {
  const original = console.warn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.warn = original;
  }
};

test("069 sin lista (ausente o []): NO viaja p_categorias_piso y los args son idénticos a los de antes", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  const ok = async () => ({ data: { sesion: { id: "s" }, unidades: [], item_ids: [] }, error: null });
  for (const n of ["traslados_reclamar", "traslados_reclamar_extra", "traslados_repartir", "traslados_previsualizar_cola"]) {
    bd.rpcs[n] = ok;
  }
  await Cola.reclamar({ grupoId: GRUPO, usuario: "ana" });
  await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: [] });
  await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana", categoriasPiso: [] });
  await Cola.repartir({ grupoId: GRUPO, usuario: "ana", categoriasPiso: [] });
  await Cola.previsualizar({ grupoId: GRUPO, usuario: "ana" });
  await Cola.previsualizar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: [] });
  for (const n of ["traslados_reclamar", "traslados_reclamar_extra", "traslados_repartir", "traslados_previsualizar_cola"]) {
    for (const l of llamadas(n)) assert.equal("p_categorias_piso" in l.args, false, n);
  }
  assert.deepEqual(llamadas("traslados_previsualizar_cola")[0].args, {
    p_grupo: GRUPO, p_usuario: "ana", p_cupo_inicial: 120, p_umbral_pequeno: 0,
  });
});

test("069 con lista: las 4 funciones mandan p_categorias_piso (y el umbral si es > 0)", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  const ok = async () => ({ data: { sesion: { id: "s" }, unidades: [], item_ids: [] }, error: null });
  for (const n of ["traslados_reclamar", "traslados_reclamar_extra", "traslados_repartir", "traslados_previsualizar_cola"]) {
    bd.rpcs[n] = ok;
  }
  await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO, umbralPequeno: 60 });
  await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO });
  await Cola.repartir({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO });
  await Cola.previsualizar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO });
  assert.deepEqual(llamadas("traslados_reclamar")[0].args.p_categorias_piso, PISO);
  assert.equal(llamadas("traslados_reclamar")[0].args.p_umbral_pequeno, 60);
  assert.deepEqual(llamadas("traslados_reclamar_extra")[0].args.p_categorias_piso, PISO);
  assert.equal("p_umbral_pequeno" in llamadas("traslados_reclamar_extra")[0].args, false);
  assert.deepEqual(llamadas("traslados_repartir")[0].args.p_categorias_piso, PISO);
  assert.deepEqual(llamadas("traslados_previsualizar_cola")[0].args.p_categorias_piso, PISO);
});

test("069 PGRST202 con ambos opcionales: reintenta sin el de la 069 y CONSERVA el umbral", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_reclamar = async (args) =>
    "p_categorias_piso" in args ? ausente069("traslados_reclamar") : { data: { sesion: { id: "s" }, cupo: 7 }, error: null };
  const r = await sinAviso(() => Cola.reclamar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO, umbralPequeno: 60 }));
  assert.equal(r.cupo, 7);
  const args = llamadas("traslados_reclamar").map((l) => [("p_categorias_piso" in l.args), l.args.p_umbral_pequeno]);
  assert.deepEqual(args, [[true, 60], [false, 60]]);
});

test("069 sin la 069 ni la 067: cae a la llamada plana (un intento por opcional, en orden del más nuevo)", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_reclamar = async (args) =>
    "p_categorias_piso" in args
      ? ausente069("traslados_reclamar")
      : "p_umbral_pequeno" in args
        ? ausente("traslados_reclamar")
        : { data: { sesion: { id: "s" }, cupo: 3 }, error: null };
  const r = await sinAviso(() => Cola.reclamar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO, umbralPequeno: 60 }));
  assert.equal(r.cupo, 3);
  assert.deepEqual(
    llamadas("traslados_reclamar").map((l) => [("p_categorias_piso" in l.args), ("p_umbral_pequeno" in l.args)]),
    [[true, true], [false, true], [false, false]],
  );
});

test("069 la ausencia es COMPARTIDA: la detectada en reclamar evita el argumento en extra, repartir y la vista previa", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_reclamar = async (args) =>
    "p_categorias_piso" in args ? ausente069("traslados_reclamar") : { data: { sesion: { id: "s" } }, error: null };
  const ok = async () => ({ data: { sesion: { id: "s" }, unidades: [], item_ids: [] }, error: null });
  bd.rpcs.traslados_reclamar_extra = ok;
  bd.rpcs.traslados_repartir = ok;
  bd.rpcs.traslados_previsualizar_cola = ok;
  await sinAviso(async () => {
    await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO });
    await Cola.reclamarExtra({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO });
    await Cola.repartir({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO });
    await Cola.previsualizar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO });
  });
  for (const n of ["traslados_reclamar_extra", "traslados_repartir", "traslados_previsualizar_cola"]) {
    assert.equal(llamadas(n).length, 1, `${n}: una sola llamada, sin intentar la firma nueva`);
    assert.equal("p_categorias_piso" in llamadas(n)[0].args, false, n);
  }
});

test("069 vista previa sin la 069: reintenta con la llamada de antes (con el umbral) y marca la ausencia", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_previsualizar_cola = async (args) =>
    "p_categorias_piso" in args
      ? ausente069("traslados_previsualizar_cola")
      : { data: { unidades: [], item_ids: [], cupo: 9 }, error: null };
  const r = await sinAviso(() => Cola.previsualizar({ grupoId: GRUPO, usuario: "ana", umbralPequeno: 60, categoriasPiso: PISO }));
  assert.equal(r.cupo, 9);
  const ls = llamadas("traslados_previsualizar_cola");
  assert.equal(ls.length, 2);
  assert.equal("p_categorias_piso" in ls[1].args, false);
  assert.equal(ls[1].args.p_umbral_pequeno, 60);
});

test("069 con la 067 ausente (la función no existe): previsualizar devuelve null, igual que antes", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_previsualizar_cola = async () => ausente("traslados_previsualizar_cola");
  const r = await sinAviso(() => Cola.previsualizar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO }));
  assert.equal(r, null);
});

test("069 un error de negocio con lista (409 TRASLADOS_PEQUENO_ASIGNADO) se propaga: no se confunde con ausencia", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_reclamar = async () => ({
    data: null,
    error: { code: "P0001", message: "TRASLADOS_PEQUENO_ASIGNADO", details: "ana" },
  });
  await assert.rejects(
    Cola.reclamar({ grupoId: GRUPO, usuario: "beto", categoriasPiso: PISO }),
    (e) => e.statusCode === 409 && e.duenio === "ana",
  );
  assert.equal(llamadas("traslados_reclamar").length, 1);
});

test("069 la ausencia de la 069 se recuerda solo 60 s (la de la 067 sigue en 10 min)", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_reclamar = async (args) =>
    "p_categorias_piso" in args ? ausente069("traslados_reclamar") : { data: { sesion: { id: "s" } }, error: null };
  const reloj = mock.method(Date, "now", () => 9_000_000);
  try {
    await sinAviso(() => Cola.reclamar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO }));
    assert.equal(Cola.ausente069Vigente(), true);
    await sinAviso(() => Cola.reclamar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO }));
    assert.deepEqual(llamadas("traslados_reclamar").map((l) => "p_categorias_piso" in l.args), [true, false, false]);
    reloj.mock.mockImplementation(() => 9_000_000 + 60 * 1000 + 1);
    assert.equal(Cola.ausente069Vigente(), false);
    await sinAviso(() => Cola.reclamar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: PISO }));
    assert.deepEqual(llamadas("traslados_reclamar").map((l) => "p_categorias_piso" in l.args), [true, false, false, true, false]);
  } finally {
    reloj.mock.restore();
  }
});
