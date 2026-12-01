import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Etiqueta personal de ubicación Bodega / Punto de venta (S5, spec D6, migración 048).

     PUT /api/items/:itemId/ubicacion   { usuario, ubicacion: "bodega" | "pv" }
     GET /api/grupos/:id?usuario=       cada renglón propio trae `ubicacion` (default "bodega")

   R6.1 por usuario y por renglón, default Bodega. R6.3 no toca asignación, cupo ni lo que
   ven los demás. La marca sobrevive a un swap (vive en una tabla aparte de `asignado_a`).
   Antes de aplicar la 048 el backend degrada: leer = todo en Bodega (con aviso en el log),
   guardar = 503 UBICACION_NO_DISPONIBLE.
   ============================================================================= */

const LLANO = "00401";
const MACHADO = "01201";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const P1 = "p0000000-0000-4000-8000-000000000001"; // En_recoleccion, agrupada
const PM = "p0000000-0000-4000-8000-000000000002"; // Machado, sin grupo
const PL = "p0000000-0000-4000-8000-000000000003"; // Llano sin grupo
const I1 = "a0000000-0000-4000-8000-000000000001";
const I2 = "a0000000-0000-4000-8000-000000000002";
const I3 = "a0000000-0000-4000-8000-000000000003"; // de Beto
const IM = "a0000000-0000-4000-8000-000000000004"; // Machado
const IL = "a0000000-0000-4000-8000-000000000005"; // Llano sin grupo

let bd;
let configPriorizacion;
let configFalla;
let Priorizacion;
let GruposService;
let UbicacionModel;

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
    obtenerPriorizacion: async () => {
      if (configFalla) throw new Error("db caída");
      return configPriorizacion;
    },
  });
  Priorizacion = await import("../src/services/priorizacion.service.js");
  GruposService = await import("../src/services/grupos.service.js");
  UbicacionModel = await import("../src/models/Ubicacion.model.js");
});

const items = () => bd.tablas.traslados_items;
const marcas = () => bd.tablas.traslados_item_ubicacion;
const lecturasMarcas = () => bd.log.filter((l) => l.tabla === "traslados_item_ubicacion");
const escriturasItems = () => bd.log.filter((l) => l.tabla === "traslados_items" && l.op !== "select");

function fila(id, despachoId, codigo, over = {}) {
  return {
    id,
    despacho_id: despachoId,
    codigo_item: codigo,
    descripcion: `Producto ${codigo}`,
    bucket: 3,
    consumo_destino: 1,
    cantidad_despachador: null,
    motivo: null,
    agotado: false,
    asignado_a: null,
    ...over,
  };
}

beforeEach(() => {
  UbicacionModel.reiniciarAvisos();
  configFalla = false;
  bd = crearBD({
    traslados_despachos: [],
    traslados_items: [],
    traslados_grupos: [],
    traslados_grupo_sesiones: [],
    traslados_item_ubicacion: [],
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
  bd.tablas.traslados_grupos.push({
    id: GRUPO,
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    estado: "abierto",
    created_at: "2026-11-30T08:00:00Z",
  });
  const parte = (id, over) => ({
    id,
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    estado: "En_recoleccion",
    inactivo: false,
    grupo_id: null,
    despachador_id: null,
    publicado_at: "2026-11-30T08:00:00Z",
    ...over,
  });
  bd.tablas.traslados_despachos.push(
    parte(P1, { grupo_id: GRUPO }),
    parte(PM, { flujo: "machado", destino: MACHADO }),
    parte(PL, {}),
  );
  items().push(
    fila(I1, P1, "A1", { asignado_a: "Ana@x.com", bucket: 1 }),
    fila(I2, P1, "A2", { asignado_a: "ana@x.com", bucket: 2 }),
    fila(I3, P1, "B1", { asignado_a: "beto@x.com", bucket: 3 }),
    fila(IM, PM, "M1"),
    fila(IL, PL, "L1"),
  );
  bd.tablas.traslados_grupo_sesiones.push(
    { id: "s1", grupo_id: GRUPO, usuario: "Ana@x.com", estado: "activa", cupo: 100, abierta_at: "2026-11-30T09:00:00Z" },
    { id: "s2", grupo_id: GRUPO, usuario: "beto@x.com", estado: "activa", cupo: 100, abierta_at: "2026-11-30T09:00:00Z" },
  );
});

async function rechaza(promesa, status, codigo) {
  await assert.rejects(promesa, (e) => {
    assert.equal(e.statusCode, status, e.message);
    if (codigo) assert.equal(e.codigo, codigo);
    return true;
  });
}

const ubicacionesDe = (vista) => Object.fromEntries(vista.items.map((i) => [i.id, i.ubicacion]));

/* ── Guardar ─────────────────────────────────────────────────────────────── */

test("guardar: crea la marca del usuario (en minúsculas y sin espacios) y la devuelve", async () => {
  const r = await Priorizacion.guardarUbicacion(I1, { usuario: "  Ana@X.com ", ubicacion: "pv" });
  assert.deepEqual(r, { item_id: I1, usuario: "ana@x.com", ubicacion: "pv" });
  assert.equal(marcas().length, 1);
  assert.equal(marcas()[0].item_id, I1);
  assert.equal(marcas()[0].usuario, "ana@x.com");
  assert.equal(marcas()[0].ubicacion, "pv");
});

test("guardar: copia el asignado_at ACTUAL del renglón en asignacion_at (snapshot, sin comparar relojes)", async () => {
  items().find((i) => i.id === I1).asignado_at = "2026-11-30T09:00:00+00:00";
  await Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" });
  assert.equal(marcas()[0].asignacion_at, "2026-11-30T09:00:00+00:00");
  // Un renglón sin asignado_at guarda null (no undefined).
  await Priorizacion.guardarUbicacion(I2, { usuario: "ana@x.com", ubicacion: "pv" });
  assert.equal(marcas().find((m) => m.item_id === I2).asignacion_at, null);
});

test("guardar: es un upsert por (renglón, usuario): volver a marcar cambia la marca sin duplicar", async () => {
  await Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" });
  await Priorizacion.guardarUbicacion(I1, { usuario: "ANA@x.com", ubicacion: "bodega" });
  assert.equal(marcas().length, 1);
  assert.equal(marcas()[0].ubicacion, "bodega");
});

test("guardar: dos usuarios marcan SUS renglones sin pisarse (R6.3)", async () => {
  await Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" });
  await Priorizacion.guardarUbicacion(I3, { usuario: "beto@x.com", ubicacion: "bodega" });
  assert.equal(marcas().length, 2);
  assert.equal(marcas().find((m) => m.usuario === "ana@x.com").ubicacion, "pv");
  assert.equal(marcas().find((m) => m.usuario === "beto@x.com").ubicacion, "bodega");
});

test("guardar: el renglón debe estar asignado al que escribe -> 409 UBICACION_NO_PROPIA, sin escribir (S1)", async () => {
  await rechaza(Priorizacion.guardarUbicacion(I1, { usuario: "beto@x.com", ubicacion: "pv" }), 409, "UBICACION_NO_PROPIA");
  items().find((i) => i.id === I1).asignado_a = null;
  await rechaza(Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" }), 409, "UBICACION_NO_PROPIA");
  assert.equal(marcas().length, 0);
});

test("guardar: la dueña se reconoce sin importar mayúsculas ni espacios de lo guardado en asignado_a", async () => {
  items().find((i) => i.id === I2).asignado_a = "  ANA@x.com ";
  const r = await Priorizacion.guardarUbicacion(I2, { usuario: "ana@x.com", ubicacion: "pv" });
  assert.equal(r.ubicacion, "pv");
});

test("guardar: FK 23503 -> 404 ITEM_NO_EXISTE; CHECK 23514 -> 400 USUARIO_VACIO / UBICACION_INVALIDA", async () => {
  const falla = (code, message) => {
    bd.hooks.antesDe = async (tabla) => (tabla === "traslados_item_ubicacion" ? { error: { code, message } } : undefined);
  };
  falla("23503", 'insert violates foreign key constraint "traslados_item_ubicacion_item_id_fkey"');
  await rechaza(Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" }), 404, "ITEM_NO_EXISTE");
  falla("23514", 'violates check constraint "traslados_item_ubicacion_usuario_chk"');
  await rechaza(Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" }), 400, "USUARIO_VACIO");
  falla("23514", 'violates check constraint "traslados_item_ubicacion_ubicacion_chk"');
  await rechaza(Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" }), 400, "UBICACION_INVALIDA");
});

test("guardar: NO escribe en traslados_items ni en sesiones (no afecta asignación ni cupo, R6.3 S4)", async () => {
  const antes = structuredClone({ items: items(), sesiones: bd.tablas.traslados_grupo_sesiones });
  bd.log.length = 0;
  await Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" });
  assert.equal(escriturasItems().length, 0);
  assert.equal(bd.log.filter((l) => l.tabla === "traslados_grupo_sesiones" && l.op !== "select").length, 0);
  assert.equal(bd.log.filter((l) => l.rpc).length, 0, "no llama a ninguna función de la cola");
  assert.deepEqual({ items: items(), sesiones: bd.tablas.traslados_grupo_sesiones }, antes);
});

test("guardar: valor inválido o usuario vacío -> 400 y nada se escribe", async () => {
  await rechaza(Priorizacion.guardarUbicacion(I1, { usuario: "ana", ubicacion: "sotano" }), 400, "UBICACION_INVALIDA");
  await rechaza(Priorizacion.guardarUbicacion(I1, { usuario: "ana", ubicacion: undefined }), 400, "UBICACION_INVALIDA");
  await rechaza(Priorizacion.guardarUbicacion(I1, { usuario: "  ", ubicacion: "pv" }), 400, "USUARIO_VACIO");
  await rechaza(Priorizacion.guardarUbicacion(I1, { ubicacion: "pv" }), 400, "USUARIO_VACIO");
  assert.equal(marcas().length, 0);
});

test("guardar: renglón inexistente -> 404 ITEM_NO_EXISTE", async () => {
  await rechaza(
    Priorizacion.guardarUbicacion("a0000000-0000-4000-8000-0000000000ff", { usuario: "ana", ubicacion: "pv" }),
    404,
    "ITEM_NO_EXISTE",
  );
  assert.equal(marcas().length, 0);
});

test("guardar: bandera apagada -> 409 PRIORIZACION_INACTIVA, sin escribir", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" }), 409, "PRIORIZACION_INACTIVA");
  assert.equal(marcas().length, 0);
});

test("guardar: renglón de Machado -> 409 PRIORIZACION_INACTIVA (flujo sin la capacidad)", async () => {
  await rechaza(Priorizacion.guardarUbicacion(IM, { usuario: "ana", ubicacion: "pv" }), 409, "PRIORIZACION_INACTIVA");
  assert.equal(marcas().length, 0);
});

test("guardar: renglón de una parte SIN grupo -> 409 ITEM_SIN_GRUPO", async () => {
  await rechaza(Priorizacion.guardarUbicacion(IL, { usuario: "ana", ubicacion: "pv" }), 409, "ITEM_SIN_GRUPO");
  assert.equal(marcas().length, 0);
});

test("guardar: config ilegible -> 503 CONFIG_NO_DISPONIBLE (no se confunde con 'bandera apagada')", async () => {
  configFalla = true;
  await rechaza(Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" }), 503, "CONFIG_NO_DISPONIBLE");
});

test("guardar: sin la migración 048 -> 503 UBICACION_NO_DISPONIBLE (falla cerrado, no inventa éxito)", async () => {
  for (const code of ["PGRST205", "42P01"]) {
    bd.hooks.antesDe = async (tabla) =>
      tabla === "traslados_item_ubicacion"
        ? { error: { code, message: `Could not find the table 'public.traslados_item_ubicacion' (${code})` } }
        : undefined;
    await rechaza(
      Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" }),
      503,
      "UBICACION_NO_DISPONIBLE",
    );
  }
});

test("guardar: otro error de la base -> Error plano (500), NO se disfraza de 'no disponible'", async () => {
  bd.hooks.antesDe = async (tabla) =>
    tabla === "traslados_item_ubicacion" ? { error: { code: "XX000", message: "boom" } } : undefined;
  await assert.rejects(Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" }), (e) => {
    assert.notEqual(e.codigo, "UBICACION_NO_DISPONIBLE");
    assert.ok(!e.statusCode || e.statusCode >= 500);
    return true;
  });
});

test("guardar: un código de error que NO nombra la tabla tampoco cuenta como 'sin migración'", async () => {
  bd.hooks.antesDe = async (tabla) =>
    tabla === "traslados_item_ubicacion" ? { error: { code: "42P01", message: 'relation "otra_cosa" does not exist' } } : undefined;
  await assert.rejects(Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" }), (e) => {
    assert.notEqual(e.codigo, "UBICACION_NO_DISPONIBLE");
    return true;
  });
});

/* ── Vista del usuario ───────────────────────────────────────────────────── */

test("vista: sin marcas, todos los renglones del usuario vienen en 'bodega' (R6.1, S1)", async () => {
  const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(ubicacionesDe(v), { [I1]: "bodega", [I2]: "bodega" });
});

test("vista: la marca propia se refleja; la de otro usuario NO se ve (R6.3, S2)", async () => {
  await Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" });
  await Priorizacion.guardarUbicacion(I3, { usuario: "beto@x.com", ubicacion: "pv" });
  // Beto también marcó el renglón de Ana: Ana no lo ve.
  marcas().push({ item_id: I2, usuario: "beto@x.com", ubicacion: "pv", updated_at: "2026-11-30T10:00:00.000Z" });
  const ana = await GruposService.obtenerGrupo(GRUPO, { usuario: "ANA@x.com" });
  assert.deepEqual(ubicacionesDe(ana), { [I1]: "pv", [I2]: "bodega" });
  const beto = await GruposService.obtenerGrupo(GRUPO, { usuario: "beto@x.com" });
  assert.deepEqual(ubicacionesDe(beto), { [I3]: "pv" });
});

test("vista: marcar NO cambia sesión, cupo, asignados ni cola (R6.3, S4)", async () => {
  const antes = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  await Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" });
  await Priorizacion.guardarUbicacion(I2, { usuario: "ana@x.com", ubicacion: "pv" });
  const despues = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(despues.sesion, antes.sesion);
  assert.deepEqual(despues.cola, antes.cola);
  assert.deepEqual(
    despues.items.map((i) => i.id),
    antes.items.map((i) => i.id),
    "mismos renglones y mismo orden",
  );
});

test("vista: tras un swap el nuevo dueño parte en bodega y, si el renglón VUELVE, el anterior también (S1)", async () => {
  await Priorizacion.guardarUbicacion(I2, { usuario: "ana@x.com", ubicacion: "pv" });
  const it = items().find((x) => x.id === I2);
  it.asignado_at = "2026-11-30T09:00:00+00:00";
  await Priorizacion.guardarUbicacion(I2, { usuario: "ana@x.com", ubicacion: "pv" });
  assert.equal(ubicacionesDe(await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" }))[I2], "pv");
  // Swap: I2 pasa de Ana a Beto (nueva asignación).
  it.asignado_a = "beto@x.com";
  it.asignado_at = "2026-11-30T11:00:00+00:00";
  const beto = await GruposService.obtenerGrupo(GRUPO, { usuario: "beto@x.com" });
  assert.equal(ubicacionesDe(beto)[I2], "bodega", "Beto no hereda la marca de Ana");
  assert.equal(marcas().length, 1, "la marca vieja de Ana sigue guardada (la 047 no se toca)");
  // Vuelve a Ana con una asignación NUEVA: la marca anterior es de otra asignación -> bodega.
  it.asignado_a = "ana@x.com";
  it.asignado_at = "2026-11-30T12:00:00+00:00";
  const ana = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.equal(ubicacionesDe(ana)[I2], "bodega", "una asignación nueva arranca en Bodega");
});

test("vista: una sola lectura de marcas (en lotes) y solo de este usuario", async () => {
  await Priorizacion.guardarUbicacion(I1, { usuario: "ana@x.com", ubicacion: "pv" });
  bd.log.length = 0;
  await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  const lecturas = lecturasMarcas();
  assert.equal(lecturas.length, 1);
  assert.equal(lecturas[0].op, "select");
});

test("vista: usuario sin renglones -> cero lecturas de marcas", async () => {
  bd.log.length = 0;
  const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "nadie@x.com" });
  assert.deepEqual(v.items, []);
  assert.equal(lecturasMarcas().length, 0);
});

test("vista SIN usuario (S3): no lee marcas", async () => {
  bd.log.length = 0;
  await GruposService.obtenerGrupo(GRUPO);
  assert.equal(lecturasMarcas().length, 0);
});

test("vista: sin la 048 todo cae en 'bodega' con aviso en el log (degrada, no tumba la vista)", async () => {
  bd.hooks.antesDe = async (tabla) =>
    tabla === "traslados_item_ubicacion"
      ? { error: { code: "PGRST205", message: "Could not find the table 'public.traslados_item_ubicacion' in the schema cache" } }
      : undefined;
  const avisos = [];
  const original = console.warn;
  console.warn = (...a) => avisos.push(a.join(" "));
  try {
    const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
    assert.deepEqual(ubicacionesDe(v), { [I1]: "bodega", [I2]: "bodega" });
    assert.ok(avisos.some((a) => a.includes("traslados_item_ubicacion")), "avisa en el log");
  } finally {
    console.warn = original;
  }
});

test("vista: el aviso de 'sin 048' se emite UNA vez por proceso, no en cada lectura", async () => {
  bd.hooks.antesDe = async (tabla) =>
    tabla === "traslados_item_ubicacion"
      ? { error: { code: "42P01", message: 'relation "traslados_item_ubicacion" does not exist' } }
      : undefined;
  const avisos = [];
  const original = console.warn;
  console.warn = (...a) => avisos.push(a.join(" "));
  try {
    await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
    await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
    assert.equal(avisos.filter((a) => a.includes("traslados_item_ubicacion")).length, 1);
  } finally {
    console.warn = original;
  }
});

test("vista: un error transitorio al leer marcas NO tumba la cola: todo en bodega y un aviso (F4)", async () => {
  bd.hooks.antesDe = async (tabla, op) =>
    tabla === "traslados_item_ubicacion" && op === "select" ? { error: { code: "XX000", message: "boom" } } : undefined;
  const avisos = [];
  const original = console.warn;
  console.warn = (...a) => avisos.push(a.join(" "));
  try {
    const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
    assert.deepEqual(ubicacionesDe(v), { [I1]: "bodega", [I2]: "bodega" });
    assert.equal(avisos.filter((a) => a.includes("[ubicacion]")).length, 1);
  } finally {
    console.warn = original;
  }
});

test("vista: la marca vale solo si su asignacion_at es EXACTAMENTE el asignado_at actual (snapshot)", async () => {
  const it = items().find((x) => x.id === I1);
  it.asignado_at = "2026-11-30T09:00:00+00:00";
  // updated_at es solo informativo: aunque sea ANTERIOR, la marca vale si el snapshot coincide.
  marcas().push({ item_id: I1, usuario: "ana@x.com", ubicacion: "pv", updated_at: "2020-01-01T00:00:00Z", asignacion_at: "2026-11-30T09:00:00+00:00" });
  let v = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.equal(ubicacionesDe(v)[I1], "pv");
  // Y aunque updated_at sea POSTERIOR, si el snapshot no coincide es de otra asignación.
  marcas()[0].asignacion_at = "2026-11-30T08:00:00+00:00";
  marcas()[0].updated_at = "2030-01-01T00:00:00Z";
  v = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.equal(ubicacionesDe(v)[I1], "bodega");
});

test("marcaVigente: mismo instante en otro formato vale; null/null vale; null vs fecha no", () => {
  const { marcaVigente } = UbicacionModel;
  assert.equal(marcaVigente({ ubicacion: "pv", asignacion_at: "2026-11-30T09:00:00+00:00" }, { asignado_at: "2026-11-30T09:00:00.000Z" }), "pv");
  assert.equal(marcaVigente({ ubicacion: "pv", asignacion_at: null }, { asignado_at: null }), "pv");
  assert.equal(marcaVigente({ ubicacion: "pv" }, {}), "pv");
  assert.equal(marcaVigente({ ubicacion: "pv", asignacion_at: null }, { asignado_at: "2026-11-30T09:00:00Z" }), "bodega");
  assert.equal(marcaVigente({ ubicacion: "pv", asignacion_at: "2026-11-30T09:00:00Z" }, { asignado_at: null }), "bodega");
  assert.equal(marcaVigente(undefined, { asignado_at: null }), "bodega");
});

test("leerDe: lotes de 50 (3 consultas para 120 ids) y devuelve las marcas de todos los lotes", async () => {
  const ids = Array.from({ length: 120 }, (_, n) => `a1000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
  marcas().push({ item_id: ids[0], usuario: "ana", ubicacion: "pv", updated_at: "2026-11-30T10:00:00.000Z" });
  marcas().push({ item_id: ids[119], usuario: "ana", ubicacion: "pv", updated_at: "2026-11-30T10:00:00.000Z" });
  bd.log.length = 0;
  const mapa = await UbicacionModel.leerDe(ids, "ANA");
  assert.equal(lecturasMarcas().length, 3);
  assert.equal(mapa.get(ids[0]).ubicacion, "pv");
  assert.equal(mapa.get(ids[119]).ubicacion, "pv");
  assert.equal(mapa.size, 2);
});

test("Machado y partes sin grupo: no tocan la tabla de marcas (cero consultas extra)", async () => {
  bd.log.length = 0;
  await assert.rejects(GruposService.obtenerGrupo("c0000000-0000-4000-8000-0000000000aa", { usuario: "ana" }));
  assert.equal(lecturasMarcas().length, 0);
});

/* ── API: validador, controlador, rutas ──────────────────────────────────── */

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

test("validador ubicacionItem: acepta bodega/pv + usuario; rechaza lo demás; descarta campos ajenos", async () => {
  const { validators } = await import("../src/middleware/validators.js");
  const ok = await correr(validators.ubicacionItem, {
    body: { usuario: " ana@x.com ", ubicacion: "pv", asignado_a: "otro", bucket: 1 },
  });
  assert.equal(ok.siguio, true);
  assert.deepEqual(ok.req.body, { usuario: "ana@x.com", ubicacion: "pv" });
  for (const body of [
    { usuario: "ana", ubicacion: "sotano" },
    { usuario: "ana", ubicacion: "PV" },
    { usuario: "ana" },
    { ubicacion: "pv" },
    { usuario: "", ubicacion: "pv" },
  ]) {
    const mal = await correr(validators.ubicacionItem, { body });
    assert.equal(mal.siguio, false, JSON.stringify(body));
    assert.equal(mal.status, 400, JSON.stringify(body));
  }
});

test("validador itemParam: :itemId debe ser uuid", async () => {
  const { validators } = await import("../src/middleware/validators.js");
  assert.equal((await correr(validators.itemParam, { params: { itemId: I1 } })).siguio, true);
  const mal = await correr(validators.itemParam, { params: { itemId: "x" } });
  assert.equal(mal.siguio, false);
  assert.equal(mal.status, 400);
});

test("controlador: PUT toma el renglón de la URL y usuario/ubicacion del body; responde { ok, data }", async () => {
  const Controller = await import("../src/controllers/items.controller.js");
  const s = await correr(Controller.guardarUbicacion, {
    params: { itemId: I1 },
    body: { usuario: "ana@x.com", ubicacion: "pv" },
  });
  assert.deepEqual(s.body, { ok: true, data: { item_id: I1, usuario: "ana@x.com", ubicacion: "pv" } });
  assert.equal(marcas()[0].ubicacion, "pv");
  // Un error del servicio se delega a next.
  const e = await correr(Controller.guardarUbicacion, {
    params: { itemId: IM },
    body: { usuario: "ana", ubicacion: "pv" },
  });
  assert.equal(e.error.codigo, "PRIORIZACION_INACTIVA");
});

test("rutas: PUT /items/:itemId/ubicacion con itemParam + validador, montada en /api/items", async () => {
  const { validators } = await import("../src/middleware/validators.js");
  const Controller = await import("../src/controllers/items.controller.js");
  const router = (await import("../src/routes/items.routes.js")).default;
  const r = router.stack
    .filter((l) => l.route)
    .map((l) => ({ metodo: Object.keys(l.route.methods)[0], ruta: l.route.path, pasos: l.route.stack.map((s) => s.handle) }))
    .find((x) => x.metodo === "put" && x.ruta === "/:itemId/ubicacion");
  assert.ok(r);
  assert.deepEqual(r.pasos, [validators.itemParam, validators.ubicacionItem, Controller.guardarUbicacion]);

  const { readFile } = await import("node:fs/promises");
  const indice = await readFile(new URL("../src/routes/index.js", import.meta.url), "utf8");
  assert.match(indice, /router\.use\("\/items", itemsRoutes\)/);
});
