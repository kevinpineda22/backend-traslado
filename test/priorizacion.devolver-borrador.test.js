import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   S3 (migración 051): devolver al Borrador de la ruta lo que nadie reclamó, de forma ATÓMICA.

     · `Cola.devolverABorrador` envuelve `traslados_devolver_a_borrador` (opcional: sin la 051
       devuelve null y el llamador usa su camino anterior).
     · `Despacho.devolverSinAsignarABorrador(parte, {grupoId})`: con grupo usa la función PG;
       sin la 051 (o sin grupo) cae al camino JS de siempre, que sigue devolviendo `desajustes`.
     · `cerrarGrupo` pasa el grupo. `desajustes` pasa a ser SIEMPRE [] con la función PG.

   La función PG se simula con reglas mínimas (su lógica real se certifica en
   sql/tests/051_devolver_borrador_checks.sql y el contrato de texto en
   test/priorizacion.devolver-borrador-sql.test.js).
   ============================================================================= */

const LLANO = "00401";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const P1 = "p0000000-0000-4000-8000-000000000001"; // En_recoleccion
const P2 = "p0000000-0000-4000-8000-000000000002"; // En_recoleccion
const P3 = "p0000000-0000-4000-8000-000000000003"; // Creado

let bd;
let configPriorizacion;
let Priorizacion;
let Despacho;
let ColaModel;
let avisos;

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
  Despacho = await import("../src/models/Despacho.model.js");
  ColaModel = await import("../src/models/Cola.model.js");
});

let n = 0;
function fila(despachoId, codigo, over = {}) {
  n += 1;
  return {
    id: `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    despacho_id: despachoId,
    codigo_item: codigo,
    bucket: 4,
    clase: "B",
    stock_destino: 7,
    cantidad_admin: 10,
    cantidad_despachador: null,
    cantidad_suelta: null,
    motivo: null,
    agotado: false,
    recolectado_por: null,
    asignado_a: null,
    asignado_at: null,
    ...over,
  };
}

const rpcs = (nombre) => bd.log.filter((l) => l.rpc === nombre);
const items = () => bd.tablas.traslados_items;
const NOMBRE = "traslados_devolver_a_borrador";
const cab = (id = P1) => ({
  id,
  flujo: "llano",
  origen: "00301",
  destino: LLANO,
  criterios: [{ k: "v" }],
  admin_id: "adm@x.com",
});

/** Simula la función PG: muda lo libre y sin tocar (unidad entera) a un Borrador y devuelve el jsonb. */
function simularDevolver() {
  bd.rpcs[NOMBRE] = async ({ p_grupo, p_parte }) => {
    const origen = bd.tablas.traslados_despachos.find((d) => d.id === p_parte);
    if (!origen) return { data: null, error: { message: "TRASLADOS_PARTE_NO_EXISTE" } };
    if (origen.grupo_id !== p_grupo) return { data: null, error: { message: "TRASLADOS_PARTE_OTRO_GRUPO" } };
    const sinTocar = (f) => f.cantidad_despachador == null || (Number(f.cantidad_despachador) === 0 && !f.motivo && !f.agotado);
    const suyas = items().filter((f) => f.despacho_id === p_parte);
    const libres = suyas.filter(
      (f) => !f.asignado_a && sinTocar(f) && suyas.filter((h) => h.codigo_item === f.codigo_item).every((h) => !h.asignado_a && sinTocar(h)),
    );
    if (libres.length === 0) return { data: { movidos: 0, borrador_id: null, desajustes: [] }, error: null };
    let borrador = bd.tablas.traslados_despachos.find((d) => d.estado === "Borrador");
    if (!borrador) {
      borrador = { id: "borr-pg", estado: "Borrador", origen: origen.origen, destino: origen.destino, flujo: "llano", inactivo: false };
      bd.tablas.traslados_despachos.push(borrador);
    }
    for (const f of libres) Object.assign(f, { despacho_id: borrador.id, asignado_a: null, cantidad_despachador: null, motivo: null });
    return { data: { movidos: libres.length, borrador_id: borrador.id, desajustes: [] }, error: null };
  };
}

beforeEach(() => {
  n = 0;
  ColaModel.reiniciarAvisosSoloPruebas();
  avisos = [];
  console.warn.mock?.restore();
  mock.method(console, "warn", (...a) => avisos.push(a.join(" ")));
  bd = crearBD({
    traslados_despachos: [],
    traslados_items: [],
    traslados_grupos: [],
    traslados_grupo_sesiones: [],
  });
  bd.defaults.traslados_grupos = { cerrado_at: null };
  configPriorizacion = {
    activa: true,
    activadaAt: "2026-11-01T10:00:00.000Z",
    diasRotacion: 8,
    umbralRevision: 0.3,
    cupoInicial: 100,
    cupoExtra: 30,
    riesgo: { veces: 3, ventana: 5 },
  };
  bd.tablas.traslados_grupos.push({ id: GRUPO, flujo: "llano", origen: "00301", destino: LLANO, estado: "abierto", created_at: "2026-11-30T08:00:00Z" });
  const p = (id, estado, hora) => ({
    id,
    grupo_id: GRUPO,
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    criterios: [{ k: "v" }],
    admin_id: "adm@x.com",
    estado,
    inactivo: false,
    despachador_id: null,
    publicado_at: `2026-11-30T${hora}:00:00Z`,
  });
  bd.tablas.traslados_despachos.push(p(P1, "En_recoleccion", "08"), p(P2, "En_recoleccion", "09"), p(P3, "Creado", "10"));
  Priorizacion.registrarCierreDePartes(async (id) => {
    const d = bd.tablas.traslados_despachos.find((x) => x.id === id);
    d.estado = "Pendiente_carga";
    return d;
  });
});

async function rechaza(promesa, status, codigo) {
  await assert.rejects(promesa, (e) => {
    assert.equal(e.statusCode, status, e.message);
    if (codigo) assert.equal(e.codigo, codigo);
    return true;
  });
}

/* ── Cola.devolverABorrador ───────────────────────────────────────────────── */

test("Cola.devolverABorrador: llama a la función con p_grupo / p_parte y devuelve el jsonb tal cual", async () => {
  bd.rpcs[NOMBRE] = async () => ({ data: { movidos: 3, borrador_id: "b1", desajustes: [] }, error: null });
  const r = await ColaModel.devolverABorrador({ grupoId: GRUPO, parteId: P1 });
  assert.deepEqual(r, { movidos: 3, borrador_id: "b1", desajustes: [] });
  assert.deepEqual(rpcs(NOMBRE).map((l) => l.args), [{ p_grupo: GRUPO, p_parte: P1 }]);
});

test("Cola.devolverABorrador: función ausente (PGRST202 con su nombre exacto) -> null y UN aviso que nombra la función y la 051", async () => {
  assert.equal(await ColaModel.devolverABorrador({ grupoId: GRUPO, parteId: P1 }), null);
  assert.equal(await ColaModel.devolverABorrador({ grupoId: GRUPO, parteId: P1 }), null);
  const propios = avisos.filter((a) => a.includes(NOMBRE));
  assert.equal(propios.length, 1, "un aviso por ventana");
  assert.match(propios[0], /051/);
  assert.match(propios[0], /ventana de carrera sigue abierta/);
});

test("Cola.devolverABorrador: PGRST202 de OTRA función NO es ausencia (no hay fallback silencioso)", async () => {
  bd.rpcs[NOMBRE] = async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function public.traslados_otra in the schema cache" } });
  await assert.rejects(ColaModel.devolverABorrador({ grupoId: GRUPO, parteId: P1 }), /Error en traslados_devolver_a_borrador/);
});

test("Cola.devolverABorrador: respuesta con formato inesperado LANZA (nunca se confunde con ausencia)", async () => {
  for (const mala of [{ movidos: "x", borrador_id: null, desajustes: [] }, { movidos: 1, borrador_id: 7, desajustes: [] }, { movidos: 1, borrador_id: null }, [], "ok"]) {
    bd.rpcs[NOMBRE] = async () => ({ data: mala, error: null });
    await assert.rejects(ColaModel.devolverABorrador({ grupoId: GRUPO, parteId: P1 }), /formato inesperado/);
  }
});

test("ERRORES_COLA: TRASLADOS_BORRADOR_NO_DISPONIBLE -> 409 BORRADOR_NO_DISPONIBLE", async () => {
  assert.deepEqual(ColaModel.ERRORES_COLA.TRASLADOS_BORRADOR_NO_DISPONIBLE, [
    409,
    "No se pudo obtener el listado en curso de la ruta. Reintentá cerrar el grupo.",
    "BORRADOR_NO_DISPONIBLE",
  ]);
  bd.rpcs[NOMBRE] = async () => ({ data: null, error: { message: "TRASLADOS_BORRADOR_NO_DISPONIBLE" } });
  await rechaza(ColaModel.devolverABorrador({ grupoId: GRUPO, parteId: P1 }), 409, "BORRADOR_NO_DISPONIBLE");
});

test("errores de negocio y lock_timeout se traducen y NO se reintentan ni caen al camino JS", async () => {
  bd.rpcs[NOMBRE] = async () => ({ data: null, error: { message: "TRASLADOS_PARTE_OTRO_GRUPO" } });
  await rechaza(Despacho.devolverSinAsignarABorrador(cab(), { grupoId: GRUPO }), 409, "PARTE_OTRO_GRUPO");
  bd.rpcs[NOMBRE] = async () => ({ data: null, error: { message: "TRASLADOS_PARTE_NO_EXISTE" } });
  await rechaza(Despacho.devolverSinAsignarABorrador(cab(), { grupoId: GRUPO }), 404, "PARTE_NO_EXISTE");
  bd.rpcs[NOMBRE] = async () => ({ data: null, error: { code: "55P03", message: "canceling statement due to lock timeout" } });
  await rechaza(Despacho.devolverSinAsignarABorrador(cab(), { grupoId: GRUPO }), 503, "COLA_OCUPADA");
  assert.equal(rpcs(NOMBRE).length, 3, "una llamada por intento: sin reintentos");
  assert.equal(bd.log.filter((l) => l.tabla).length, 0, "ninguna consulta JS de respaldo");
});

/* ── Despacho.devolverSinAsignarABorrador ─────────────────────────────────── */

test("con grupoId usa la función PG: devuelve {movidos, borrador_id, desajustes: []} sin leer renglones por JS", async () => {
  simularDevolver();
  items().push(fila(P1, "A"), fila(P1, "B"), fila(P1, "C", { asignado_a: "ana@x.com" }));
  const r = await Despacho.devolverSinAsignarABorrador(cab(), { grupoId: GRUPO });
  assert.deepEqual(r, { movidos: 2, borrador_id: "borr-pg", desajustes: [] });
  assert.deepEqual(
    bd.log.map((l) => l.rpc ?? l.tabla),
    [NOMBRE],
    "una sola llamada: nada de leerFilasVivas ni de crear el Borrador desde JS",
  );
  assert.deepEqual(rpcs(NOMBRE)[0].args, { p_grupo: GRUPO, p_parte: P1 });
});

test("G3.5: aunque la función devuelva desajustes, el resultado de JS siempre trae []", async () => {
  bd.rpcs[NOMBRE] = async () => ({ data: { movidos: 0, borrador_id: null, desajustes: [] }, error: null });
  assert.deepEqual(await Despacho.devolverSinAsignarABorrador(cab(), { grupoId: GRUPO }), { movidos: 0, borrador_id: null, desajustes: [] });
});

test("S4: nada que mudar -> {0, null, []} y no queda ningún Borrador", async () => {
  simularDevolver();
  items().push(fila(P1, "C", { asignado_a: "ana@x.com" }));
  const r = await Despacho.devolverSinAsignarABorrador(cab(), { grupoId: GRUPO });
  assert.deepEqual(r, { movidos: 0, borrador_id: null, desajustes: [] });
  assert.equal(bd.tablas.traslados_despachos.some((d) => d.estado === "Borrador"), false);
});

test("sin la 051 (función ausente): aviso y camino JS de siempre, que sigue devolviendo desajustes poblados", async () => {
  items().push(fila(P1, "A"), fila(P1, "A"), fila(P1, "B"));
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update") {
      const una = items().find((f) => f.codigo_item === "A");
      una.cantidad_despachador = 2; // alguien contó una presentación en el medio
      una.recolectado_por = "ana@x.com";
    }
    return undefined;
  };
  const r = await Despacho.devolverSinAsignarABorrador(cab(), { grupoId: GRUPO });
  assert.equal(rpcs(NOMBRE).length, 1, "se probó la función primero");
  assert.ok(avisos.some((a) => a.includes(NOMBRE)));
  assert.equal(r.movidos, 2);
  assert.deepEqual(r.desajustes, [{ codigo_item: "A", esperadas: 2, movidas: 1 }]);
});

test("camino JS: si no se mudó nada (aunque el Borrador ya existiera) devuelve borrador_id null, igual que la función PG", async () => {
  bd.tablas.traslados_despachos.push({ id: "borr-existente", estado: "Borrador", origen: "00301", destino: LLANO, flujo: "llano", inactivo: false });
  items().push(fila(P1, "A"));
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update") {
      items().find((f) => f.codigo_item === "A").cantidad_despachador = 2; // alguien lo contó en el medio
    }
    return undefined;
  };
  const r = await Despacho.devolverSinAsignarABorrador(cab(), { grupoId: GRUPO });
  assert.equal(r.movidos, 0);
  assert.equal(r.borrador_id, null);
  assert.ok(bd.tablas.traslados_despachos.some((d) => d.id === "borr-existente"), "el Borrador previo no se borra");
});

test("S6/GX.2: sin grupoId (sin grupo no hay lock que tomar) NO llama a la función: camino JS directo", async () => {
  simularDevolver();
  items().push(fila(P1, "A"));
  const r = await Despacho.devolverSinAsignarABorrador(cab());
  assert.equal(rpcs(NOMBRE).length, 0);
  assert.equal(r.movidos, 1);
  assert.ok(r.borrador_id);
  assert.notEqual(r.borrador_id, "borr-pg");
});

/* ── CAMBIOS_DEVOLVER ─────────────────────────────────────────────────────── */

test("CAMBIOS_DEVOLVER: exportado y es lo que resetea el camino JS (campo por campo)", () => {
  assert.deepEqual(Object.keys(Despacho.CAMBIOS_DEVOLVER).sort(), [
    "agotado",
    "asignado_a",
    "asignado_at",
    "cantidad_despachador",
    "cantidad_suelta",
    "motivo",
    "recolectado_por",
  ]);
  assert.equal(Despacho.CAMBIOS_DEVOLVER.agotado, false);
  for (const [k, v] of Object.entries(Despacho.CAMBIOS_DEVOLVER)) if (k !== "agotado") assert.equal(v, null, k);
  assert.ok(Object.isFrozen(Despacho.CAMBIOS_DEVOLVER));
});

test("CAMBIOS_DEVOLVER: el camino JS escribe esos campos MÁS despacho_id (la foto no se toca)", async () => {
  items().push(fila(P1, "A", { cantidad_despachador: 0, recolectado_por: "x", cantidad_suelta: 1 }));
  let escrito = null;
  bd.hooks.antesDe = async (tabla, op, consulta) => {
    if (tabla === "traslados_items" && op === "update") escrito = consulta.patch;
    return undefined;
  };
  await Despacho.devolverSinAsignarABorrador(cab());
  assert.ok(escrito, "el camino JS hizo el UPDATE de renglones");
  assert.deepEqual(Object.keys(escrito).sort(), ["despacho_id", ...Object.keys(Despacho.CAMBIOS_DEVOLVER)].sort());
  const f = items()[0];
  assert.equal(f.bucket, 4);
  assert.equal(f.cantidad_despachador, null);
  assert.equal(f.recolectado_por, null);
});

/* ── cerrarGrupo ──────────────────────────────────────────────────────────── */

test("cerrarGrupo pasa {grupoId}: una llamada a la función por parte viva y acumula movidos / borrador_id; desajustes_borrador []", async () => {
  simularDevolver();
  items().push(fila(P1, "1"), fila(P1, "2", { asignado_a: "ana@x.com", cantidad_despachador: 3 }), fila(P3, "9"));
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  const llamadas = rpcs(NOMBRE).map((l) => l.args);
  assert.deepEqual(
    llamadas.map((a) => a.p_grupo),
    llamadas.map(() => GRUPO),
  );
  assert.deepEqual(llamadas.map((a) => a.p_parte).sort(), [P1, P2, P3].sort());
  assert.equal(r.devueltos_a_borrador, 2);
  assert.equal(r.borrador_id, "borr-pg");
  assert.deepEqual(r.desajustes_borrador, []);
  assert.deepEqual(r.partes_con_error, []);
});

test("cerrarGrupo sin la 051: usa el camino JS y los desajustes siguen llegando en desajustes_borrador", async () => {
  items().push(fila(P1, "A"), fila(P1, "A"), fila(P1, "B"), fila(P1, "K", { asignado_a: "ana@x.com", cantidad_despachador: 3 }));
  let tocado = false;
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update" && !tocado) {
      tocado = true;
      const una = items().find((f) => f.codigo_item === "A");
      una.cantidad_despachador = 2;
    }
    return undefined;
  };
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.ok(rpcs(NOMBRE).length >= 1, "probó la función");
  assert.ok(avisos.some((a) => a.includes(NOMBRE)));
  assert.deepEqual(r.desajustes_borrador, [{ parte_id: P1, codigo_item: "A", esperadas: 2, movidas: 1 }]);
});

test("cerrarGrupo: BORRADOR_NO_DISPONIBLE en una parte se informa en partes_con_error y las demás siguen", async () => {
  simularDevolver();
  const ok = bd.rpcs[NOMBRE];
  bd.rpcs[NOMBRE] = async (args) =>
    args.p_parte === P1 ? { data: null, error: { message: "TRASLADOS_BORRADOR_NO_DISPONIBLE" } } : ok(args);
  items().push(fila(P1, "1"), fila(P3, "9"));
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.equal(r.grupo.estado, "cerrado");
  const e = r.partes_con_error.find((x) => x.parte_id === P1);
  assert.ok(e);
  assert.equal(e.codigo, "BORRADOR_NO_DISPONIBLE");
  assert.equal(items().find((f) => f.codigo_item === "9").despacho_id, "borr-pg");
});
