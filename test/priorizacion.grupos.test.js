import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Grupos de publicación y publicar por partes (spec D4: R4.1-R4.4, S1-S4).

   Cada publicación parcial es un despacho propio (Creado, con `grupo_id`) y el
   despachador ve UN traslado agrupado. Todo bajo la bandera `priorizacion.activa`:
   apagada (o Machado) no toca la tabla de grupos ni la columna `grupo_id`.
   ============================================================================= */

const LLANO = "00401";
const MACHADO = "01201";
const ORIGEN = "00301";
const BORRADOR = "b0000000-0000-4000-8000-000000000001";

let bd;
let configPriorizacion;
let GrupoModel;
let GruposService;
let DespachoService;
let DespachoModel;
let Priorizacion;
let validators;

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
  mockModulo("../src/services/notificacionesTraslado.service.js", {
    notificarRecoleccionCerrada: async () => {},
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
  mockModulo("../src/services/analitica.service.js", { analitica: async () => ({}) });
  mockModulo("../src/services/snapshot.service.js", {
    leerBodegas: async () => [],
    leerBodegasItems: async () => [],
  });
  mockModulo("../src/models/Capacidad.model.js", {
    mapaCapacidades: async () => new Map(),
    factoresDeItem: async () => new Map(),
  });
  mockModulo("../src/models/PortafolioExtra.model.js", {
    codigosDe: async () => new Set(),
    extrasSinOrigen: async () => [],
  });
  mockModulo("../src/models/Catalogo.model.js", { porCodigos: async () => new Map() });

  GrupoModel = await import("../src/models/Grupo.model.js");
  DespachoModel = await import("../src/models/Despacho.model.js");
  DespachoService = await import("../src/services/despacho.service.js");
  GruposService = await import("../src/services/grupos.service.js");
  Priorizacion = await import("../src/services/priorizacion.service.js");
  ({ validators } = await import("../src/middleware/validators.js"));
});

const itemId = (n) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function itemBD(n, over = {}) {
  return {
    id: itemId(n),
    despacho_id: BORRADOR,
    codigo_item: String(1000 + n),
    descripcion: `Producto ${n}`,
    unidad_medida: "UND",
    clase: "A",
    bucket: 1,
    cantidad_admin: 5,
    ...over,
  };
}

function sembrar({ items = 6, destino = LLANO, estado = "Borrador" } = {}) {
  bd.tablas.traslados_despachos.push({
    id: BORRADOR,
    flujo: destino === MACHADO ? "machado" : "llano",
    origen: ORIGEN,
    destino,
    estado,
    criterios: [],
    admin_id: null,
    despachador_id: null,
    inactivo: false,
  });
  for (let n = 1; n <= items; n++) bd.tablas.traslados_items.push(itemBD(n));
}

beforeEach(() => {
  bd = crearBD({
    traslados_despachos: [],
    traslados_items: [],
    traslados_firmas: [],
    traslados_revision_buckets: [],
    traslados_grupos: [],
  });
  bd.defaults.traslados_grupos = { cerrado_at: null };
  // 070: la base reevalúa bajo el lock; acá basta con cerrar lo que sigue abierto.
  bd.rpcs.traslados_cerrar_grupo_si_terminado = async ({ p_grupo }) => {
    const g = grupos().find((x) => x.id === p_grupo && x.estado === "abierto");
    if (g) Object.assign(g, { estado: "cerrado", cerrado_at: new Date().toISOString() });
    return { data: { cerrado: Boolean(g) }, error: null };
  };
  configPriorizacion = {
    activa: true,
    activadaAt: "2026-11-01T10:00:00.000Z",
    diasRotacion: 8,
    umbralRevision: 0.3,
    cupoInicial: 120,
    cupoExtra: 40,
    riesgo: { veces: 3, ventana: 5 },
  };
});

const despachos = () => bd.tablas.traslados_despachos;
const grupos = () => bd.tablas.traslados_grupos;
const items = () => bd.tablas.traslados_items;
const partes = () => despachos().filter((d) => d.id !== BORRADOR);
const ids = (...ns) => ns.map(itemId);

async function rechaza(promesa, status, codigo) {
  await assert.rejects(promesa, (e) => {
    assert.equal(e.statusCode, status, e.message);
    if (codigo) assert.equal(e.codigo, codigo);
    return true;
  });
}

/* ── Grupo.model ─────────────────────────────────────────────────────────── */

test("Grupo: crea el grupo abierto de la ruta y lo reutiliza", async () => {
  const a = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  const b = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  assert.equal(a.id, b.id);
  assert.equal(grupos().length, 1);
  assert.equal(a.estado, "abierto");
});

test("Grupo: otra ruta, otro grupo", async () => {
  const a = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  const b = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: "PV001", destino: LLANO });
  assert.notEqual(a.id, b.id);
  assert.equal(grupos().length, 2);
});

test("Grupo: si otro admin lo crea en el medio (23505) relee el existente", async () => {
  let inyectado = false;
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_grupos" && op === "insert" && !inyectado) {
      inyectado = true;
      bd.tablas.traslados_grupos.push({
        id: "g-otro",
        flujo: "llano",
        origen: ORIGEN,
        destino: LLANO,
        estado: "abierto",
      });
      return { error: { code: "23505", message: "duplicate key value violates unique constraint" } };
    }
  };
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  assert.equal(g.id, "g-otro");
  assert.equal(grupos().length, 1);
});

test("Grupo: cerrar sella estado y fecha, y el próximo get-or-create abre uno nuevo", async () => {
  const a = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  await GrupoModel.cerrar(a.id);
  assert.equal(grupos()[0].estado, "cerrado");
  assert.ok(grupos()[0].cerrado_at);
  const b = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  assert.notEqual(a.id, b.id);
});

/* ── Publicar parcial ────────────────────────────────────────────────────── */

test("S1: 3 publicaciones → 3 despachos Creado del mismo grupo; el borrador sigue abierto", async () => {
  sembrar({ items: 7 });
  const r1 = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1, 2) });
  const r2 = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(3, 4) });
  const r3 = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(5) });

  assert.equal(partes().length, 3);
  assert.ok(partes().every((d) => d.estado === "Creado"));
  assert.equal(new Set(partes().map((d) => d.grupo_id)).size, 1);
  assert.equal(grupos().length, 1);
  assert.equal(r1.grupo.id, r3.grupo.id);
  assert.equal(r1.movidos, 2);
  assert.equal(r2.movidos, 2);
  assert.equal(r3.movidos, 1);

  const borrador = despachos().find((d) => d.id === BORRADOR);
  assert.equal(borrador.estado, "Borrador", "el borrador no se cierra");
  assert.deepEqual(
    items().filter((i) => i.despacho_id === BORRADOR).map((i) => i.id).sort(),
    ids(6, 7).sort(),
  );
});

test("R4.4: la parte nace Creado, sin dueño, con hitos de publicación y la ruta del borrador", async () => {
  sembrar();
  const { despacho } = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) });
  const fila = despachos().find((d) => d.id === despacho.id);
  assert.equal(fila.estado, "Creado");
  assert.equal(fila.despachador_id, null);
  assert.equal(fila.origen, ORIGEN);
  assert.equal(fila.destino, LLANO);
  assert.equal(fila.flujo, "llano");
  assert.ok(fila.disponible_at);
  assert.ok(fila.publicado_at);
});

test("R4.3: los publicados salen del borrador y el borrador sigue editable", async () => {
  sembrar({ items: 3 });
  await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1, 2) });
  assert.equal(items().filter((i) => i.despacho_id === BORRADOR).length, 1);
  // Sigue aceptando ítems nuevos.
  const r = await DespachoService.agregarAlListado({
    origen: ORIGEN,
    destino: LLANO,
    flujo: "llano",
    items: [
      {
        codigo_item: "9999",
        descripcion: "Nuevo",
        unidad_medida: "UND",
        factor: 1,
        rotacion: "A",
        stock_origen: 5,
        stock_destino: 0,
        consumo_destino: 1,
        stock_seguridad: 0,
        sugerido: 1,
        cantidad: 1,
        clase: "A",
      },
    ],
  });
  assert.equal(r.creado, false);
  assert.equal(r.agregados, 1);
});

test("S3: sin ítems seleccionados se rechaza y no se crea despacho ni grupo", async () => {
  sembrar();
  await rechaza(GruposService.publicarParcial(BORRADOR, { itemIds: [] }), 422);
  await rechaza(GruposService.publicarParcial(BORRADOR, {}), 422);
  assert.equal(partes().length, 0);
  assert.equal(grupos().length, 0);
});

test("S3: ids que no están en el borrador tampoco crean nada", async () => {
  sembrar({ items: 2 });
  await rechaza(GruposService.publicarParcial(BORRADOR, { itemIds: ids(50, 51) }), 422);
  assert.equal(partes().length, 0);
  assert.equal(grupos().length, 0, "W3: ids viejos no dejan un grupo huérfano");
});

test("solo mueve ítems del borrador: un id ajeno se ignora y se informa", async () => {
  sembrar({ items: 2 });
  bd.tablas.traslados_despachos.push({ id: "otro", estado: "Creado", flujo: "llano", destino: LLANO });
  bd.tablas.traslados_items.push(itemBD(9, { despacho_id: "otro" }));
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1, 9) });
  assert.equal(r.movidos, 1);
  assert.equal(items().find((i) => i.id === itemId(9)).despacho_id, "otro");
});

test("rechaza si el despacho no es un borrador (409) o no existe (404)", async () => {
  sembrar({ estado: "Creado" });
  await rechaza(GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) }), 409);
  await rechaza(GruposService.publicarParcial("no-existe", { itemIds: ids(1) }), 404);
  assert.equal(partes().length, 0);
});

test("bandera OFF: publicar parcial se rechaza y no toca grupos ni ítems", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  sembrar();
  await rechaza(GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) }), 409, "PRIORIZACION_INACTIVA");
  assert.equal(partes().length, 0);
  assert.equal(grupos().length, 0);
  assert.equal(items().every((i) => i.despacho_id === BORRADOR), true);
});

test("Machado: publicar parcial no existe, aunque la bandera esté ON", async () => {
  sembrar({ destino: MACHADO });
  await rechaza(GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) }), 409, "PRIORIZACION_INACTIVA");
  assert.equal(partes().length, 0);
  assert.equal(
    bd.log.some((l) => l.tabla === "traslados_grupos"),
    false,
  );
});

test("S4: dos admins publican a la vez con ítems repetidos → ningún ítem en dos partes", async () => {
  sembrar({ items: 6 });
  // El índice único parcial de la base: un segundo grupo abierto en la ruta choca (23505).
  // El hook corre ANTES de la escritura, así que el primero en pasar "reserva" la ruta.
  let reservado = false;
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla !== "traslados_grupos" || op !== "insert") return;
    if (reservado || grupos().some((g) => g.estado === "abierto" && g.destino === LLANO)) {
      return { error: { code: "23505", message: "duplicate key" } };
    }
    reservado = true;
  };
  const resultados = await Promise.allSettled([
    GruposService.publicarParcial(BORRADOR, { itemIds: ids(1, 2, 3, 4) }),
    GruposService.publicarParcial(BORRADOR, { itemIds: ids(3, 4, 5, 6) }),
  ]);
  const movidos = resultados
    .filter((r) => r.status === "fulfilled")
    .reduce((s, r) => s + r.value.movidos, 0);
  assert.equal(movidos, 6, "cada ítem se movió exactamente una vez");
  // Un ítem tiene UN despacho: ninguna parte comparte filas y ninguno quedó en el borrador.
  const porParte = new Map();
  for (const it of items()) porParte.set(it.despacho_id, (porParte.get(it.despacho_id) ?? 0) + 1);
  assert.equal(items().length, 6);
  assert.equal(porParte.get(BORRADOR) ?? 0, 0);
  assert.equal(
    [...porParte.entries()].reduce((s, [, n]) => s + n, 0),
    6,
  );
  assert.equal(partes().length, resultados.filter((r) => r.status === "fulfilled").length);
  assert.equal(grupos().length, 1, "los dos cayeron en el mismo grupo");
});

test("si un ítem se publicó en el medio, la parte solo lleva lo que seguía en el borrador", async () => {
  sembrar({ items: 3 });
  // Otro admin se lleva el ítem 2 justo antes de que se escriba el movimiento.
  let robado = false;
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update" && !robado) {
      robado = true;
      bd.tablas.traslados_items.find((i) => i.id === itemId(2)).despacho_id = "otra-parte";
    }
  };
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1, 2) });
  assert.equal(r.movidos, 1);
  assert.equal(items().find((i) => i.id === itemId(2)).despacho_id, "otra-parte");
});

test("si no se movió nada (carrera) la parte vacía se borra y responde 409", async () => {
  sembrar({ items: 2 });
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update") {
      for (const it of bd.tablas.traslados_items) it.despacho_id = "otra-parte";
    }
  };
  await rechaza(GruposService.publicarParcial(BORRADOR, { itemIds: ids(1, 2) }), 409);
  assert.equal(partes().length, 0, "no queda un despacho fantasma");
});

test("si la escritura de ítems falla se deshace: ítems de vuelta y sin parte huérfana", async () => {
  sembrar({ items: 3 });
  let n = 0;
  bd.hooks.antesDe = async (tabla, op, consulta) => {
    // Falla solo el movimiento hacia la parte (no el rollback hacia el borrador).
    if (tabla === "traslados_items" && op === "update" && consulta.patch.despacho_id !== BORRADOR) {
      n += 1;
      if (n === 1) return { error: { message: "boom" } };
    }
  };
  await assert.rejects(GruposService.publicarParcial(BORRADOR, { itemIds: ids(1, 2, 3) }));
  assert.equal(partes().length, 0);
  assert.equal(items().every((i) => i.despacho_id === BORRADOR), true);
});

test("registra la revisión de los buckets publicados, ligada a la parte y al grupo", async () => {
  sembrar({ items: 4 });
  const r = await GruposService.publicarParcial(BORRADOR, {
    itemIds: ids(1, 2),
    universo: { 1: 4 },
  });
  const filas = bd.tablas.traslados_revision_buckets;
  assert.equal(filas.length, 1);
  assert.equal(filas[0].bucket, 1);
  assert.equal(filas[0].publicados, 2);
  assert.equal(filas[0].revisado, true); // 2 de 4 = 50%
  assert.equal(filas[0].despacho_id, r.despacho.id);
  assert.equal(filas[0].grupo_id, r.grupo.id);
  assert.deepEqual(r.revision, [{ bucket: 1, pct: 0.5, revisado: true }]);
});

test("sin `universo` la publicación va igual y revision queda vacía", async () => {
  sembrar();
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) });
  assert.deepEqual(r.revision, []);
  assert.equal(partes().length, 1);
});

test("la revisión es best-effort: si falla, la parte igual se publicó", async () => {
  sembrar();
  bd.hooks.antesDe = async (tabla, op) =>
    tabla === "traslados_revision_buckets" && op === "insert"
      ? { error: { code: "42P01", message: "no existe" } }
      : undefined;
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1), universo: { 1: 2 } });
  assert.equal(r.movidos, 1);
  assert.equal(partes().length, 1);
});

/* ── Validador HTTP ──────────────────────────────────────────────────────── */

function correrValidador(body) {
  let paso = false;
  let status = null;
  const res = {
    status(s) {
      status = s;
      return this;
    },
    json() {
      return this;
    },
  };
  const req = { body };
  validators.publicarParcial(req, res, () => (paso = true));
  return { paso, status, body: req.body };
}

test("validator publicarParcial: exige itemIds no vacío de uuids y acota universo", () => {
  assert.equal(correrValidador({ itemIds: [itemId(1)] }).paso, true);
  assert.equal(correrValidador({ itemIds: [itemId(1)], universo: { 3: 40 } }).paso, true);
  assert.equal(correrValidador({ itemIds: [] }).status, 400);
  assert.equal(correrValidador({}).status, 400);
  assert.equal(correrValidador({ itemIds: ["no-uuid"] }).status, 400);
  assert.equal(correrValidador({ itemIds: [itemId(1)], universo: { 10: 1 } }).status, 400);
  assert.equal(correrValidador({ itemIds: [itemId(1)], universo: { 1: 2.5 } }).status, 400);
});

/* ── Finalizar el borrador se une al grupo abierto ───────────────────────── */

test("finalizar con la bandera ON une el despacho al grupo abierto y NO lo cierra", async () => {
  sembrar({ items: 4 });
  const p = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1, 2) });
  await DespachoService.finalizarListado(BORRADOR, null, {});
  const fin = despachos().find((d) => d.id === BORRADOR);
  assert.equal(fin.estado, "Creado");
  assert.equal(fin.grupo_id, p.grupo.id);
  assert.equal(grupos()[0].estado, "abierto");
  assert.equal(grupos().length, 1);
});

test("finalizar SIN publicaciones previas (bandera ON) crea el grupo y la parte entra a la cola", async () => {
  sembrar({ items: 3 });
  const r = await DespachoService.finalizarListado(BORRADOR, null, {});
  assert.equal(grupos().length, 1);
  assert.equal(grupos()[0].estado, "abierto");
  const fin = despachos().find((d) => d.id === BORRADOR);
  assert.equal(fin.estado, "Creado");
  assert.equal(fin.grupo_id, grupos()[0].id);
  // La respuesta sigue siendo el despacho (aditivo: ahora con grupo_id).
  assert.equal(r.id, BORRADOR);
  assert.equal(r.grupo_id, grupos()[0].id);
  // Ningún borrador queda vivo y las filas siguen en el mismo despacho.
  assert.equal(despachos().filter((d) => d.estado === "Borrador").length, 0);
});

test("finalizar con el listado vacío: 422 y NO crea grupo", async () => {
  sembrar({ items: 0 });
  await assert.rejects(() => DespachoService.finalizarListado(BORRADOR, null, {}), { statusCode: 422 });
  assert.equal(grupos().length, 0);
});

test("finalizar: ítems sin bucket (anteriores a la activación) también quedan agrupados", async () => {
  sembrar({ items: 2 });
  for (const it of bd.tablas.traslados_items) delete it.bucket;
  await DespachoService.finalizarListado(BORRADOR, null, {});
  assert.equal(despachos().find((d) => d.id === BORRADOR).grupo_id, grupos()[0].id);
});

test("finalizar con la bandera OFF: sin grupo y sin tocar la tabla de grupos", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  sembrar({ items: 2 });
  await DespachoService.finalizarListado(BORRADOR, null, {});
  const fin = despachos().find((d) => d.id === BORRADOR);
  assert.equal(Object.hasOwn(fin, "grupo_id"), false);
  assert.equal(
    bd.log.some((l) => l.tabla === "traslados_grupos"),
    false,
  );
});

test("finalizar en Machado: nunca se une a un grupo", async () => {
  sembrar({ items: 2, destino: MACHADO });
  await DespachoService.finalizarListado(BORRADOR, null, {});
  assert.equal(Object.hasOwn(despachos().find((d) => d.id === BORRADOR), "grupo_id"), false);
  assert.equal(
    bd.log.some((l) => l.tabla === "traslados_grupos"),
    false,
  );
});

test("finalizar es best-effort con el grupo: si 046 no está aplicada igual se publica", async () => {
  sembrar({ items: 2 });
  bd.hooks.antesDe = async (tabla) =>
    tabla === "traslados_grupos"
      ? { error: { code: "42P01", message: 'relation "traslados_grupos" does not exist' } }
      : undefined;
  const r = await DespachoService.finalizarListado(BORRADOR, null, {});
  assert.equal(r.estado, "Creado");
});

const DESPACHADOR = "d0000000-0000-4000-8000-000000000001";

test("finalizar con despachadorId y priorización activa: parte agrupada y SIN dueño", async () => {
  sembrar({ items: 2 });
  await DespachoService.finalizarListado(BORRADOR, DESPACHADOR, {});
  const fin = despachos().find((d) => d.id === BORRADOR);
  assert.equal(fin.grupo_id, grupos()[0].id);
  assert.equal(fin.despachador_id, null);
});

test("finalizar con despachadorId y bandera OFF: conserva el despachador como antes", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  sembrar({ items: 2 });
  await DespachoService.finalizarListado(BORRADOR, DESPACHADOR, {});
  assert.equal(despachos().find((d) => d.id === BORRADOR).despachador_id, DESPACHADOR);
});

test("finalizar con despachadorId en Machado: conserva el despachador", async () => {
  sembrar({ items: 2, destino: MACHADO });
  await DespachoService.finalizarListado(BORRADOR, DESPACHADOR, {});
  assert.equal(despachos().find((d) => d.id === BORRADOR).despachador_id, DESPACHADOR);
});

test("asignarGrupo: no pisa un despacho que ya tiene grupo ni uno que no es Creado", async () => {
  sembrar({ items: 1, estado: "Creado" });
  despachos()[0].grupo_id = "g-previo";
  assert.equal(await DespachoModel.asignarGrupo(BORRADOR, "g-nuevo"), false);
  assert.equal(despachos()[0].grupo_id, "g-previo");
  despachos()[0].grupo_id = null;
  despachos()[0].estado = "En_recoleccion";
  assert.equal(await DespachoModel.asignarGrupo(BORRADOR, "g-nuevo"), false);
  assert.equal(despachos()[0].grupo_id, null);
  despachos()[0].estado = "Creado";
  assert.equal(await DespachoModel.asignarGrupo(BORRADOR, "g-nuevo"), true);
  assert.equal(despachos()[0].grupo_id, "g-nuevo");
});

test("unirAlGrupoAbierto devuelve null si el despacho ya no es un Creado sin grupo", async () => {
  sembrar({ items: 1, estado: "Creado" });
  despachos()[0].grupo_id = "g-previo";
  assert.equal(await GruposService.unirAlGrupoAbierto(despachos()[0]), null);
  assert.equal(despachos()[0].grupo_id, "g-previo");
});

test("reabrir una parte agrupada limpia grupo_id", async () => {
  sembrar({ items: 2, estado: "Creado" });
  despachos()[0].grupo_id = "g1";
  const r = await DespachoService.reabrirListado(BORRADOR);
  assert.equal(r.estado, "Borrador");
  assert.equal(despachos()[0].grupo_id, null);
});

test("reabrir una parte agrupada con productos asignados: 409 y no cambia nada", async () => {
  sembrar({ items: 2, estado: "Creado" });
  despachos()[0].grupo_id = "g1";
  items()[0].asignado_a = "sesion-1";
  await rechaza(DespachoService.reabrirListado(BORRADOR), 409);
  assert.equal(despachos()[0].estado, "Creado");
  assert.equal(despachos()[0].grupo_id, "g1");
});

test("reabrir un despacho sin grupo: no consulta ítems ni escribe grupo_id", async () => {
  sembrar({ items: 2, estado: "Creado" });
  await DespachoService.reabrirListado(BORRADOR);
  assert.equal(Object.hasOwn(despachos()[0], "grupo_id"), false);
});

/* ── Vista agrupada ──────────────────────────────────────────────────────── */

function parte(id, grupoId, over = {}) {
  bd.tablas.traslados_despachos.push({
    id,
    flujo: "llano",
    origen: ORIGEN,
    destino: LLANO,
    estado: "Creado",
    grupo_id: grupoId,
    publicado_at: "2026-11-30T08:00:00.000Z",
    created_at: "2026-11-30T08:00:00.000Z",
    siesa_estado: null,
    ...over,
  });
}

function itemDe(despachoId, n, over = {}) {
  bd.tablas.traslados_items.push(
    itemBD(n, { id: `${despachoId}-${n}`, despacho_id: despachoId, ...over }),
  );
}

test("S1/S2: el grupo expone cada parte con estado, avance y SIESA propios (aislados)", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("p1", g.id, { estado: "Recolectado", siesa_estado: "enviado", siesa_docto: "TR-1", publicado_at: "2026-11-30T08:00:00.000Z" });
  parte("p2", g.id, { estado: "Recolectado", siesa_estado: "fallido", siesa_error: "SIESA caído", publicado_at: "2026-11-30T09:00:00.000Z" });
  parte("p3", g.id, { estado: "En_recoleccion", publicado_at: "2026-11-30T10:00:00.000Z" });
  itemDe("p1", 1, { cantidad_despachador: 5 });
  itemDe("p1", 2, { cantidad_despachador: 3 });
  itemDe("p2", 3, { cantidad_despachador: 2 });
  itemDe("p3", 4, { cantidad_despachador: 4 });
  itemDe("p3", 5); // sin tocar
  itemDe("p3", 6, { cantidad_despachador: 0, motivo: "sin_stock" }); // con motivo: atendido

  const v = await GruposService.obtenerGrupo(g.id, { usuario: "ana@x.com" });
  assert.equal(v.grupo.id, g.id);
  assert.deepEqual(
    v.partes.map((p) => p.id),
    ["p1", "p2", "p3"],
  );
  assert.deepEqual(
    v.partes.map((p) => p.parte_num),
    [1, 2, 3],
  );
  assert.deepEqual(v.partes[0].siesa, { estado: "enviado", error: null, docto: "TR-1" });
  assert.equal(v.partes[1].siesa.estado, "fallido");
  assert.equal(v.partes[1].siesa.error, "SIESA caído");
  assert.equal(v.partes[2].siesa.estado, null);
  assert.deepEqual(v.partes[0].avance, { total: 2, hechos: 2 });
  assert.deepEqual(v.partes[2].avance, { total: 3, hechos: 2 });
  assert.deepEqual(v.resumen, { partes: 3, total: 6, hechos: 5 });
});

test("cada parte expone `inactivo`: una parte congelada por «Cerrar traslado» se distingue de una viva", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("c1", g.id, { estado: "En_recoleccion", inactivo: true, publicado_at: "2026-11-30T08:00:00.000Z" });
  parte("c2", g.id, { estado: "En_recoleccion", inactivo: false, publicado_at: "2026-11-30T09:00:00.000Z" });
  parte("c3", g.id, { estado: "En_recoleccion", publicado_at: "2026-11-30T10:00:00.000Z" });

  const v = await GruposService.obtenerGrupo(g.id, { usuario: "ana@x.com" });
  assert.deepEqual(
    v.partes.map((p) => p.inactivo),
    [true, false, false],
  );
});

test("la vista del grupo no lista partes que volvieron a Borrador", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("p1", g.id);
  parte("p2", g.id, { estado: "Borrador" });
  const v = await GruposService.obtenerGrupo(g.id, {});
  assert.deepEqual(
    v.partes.map((p) => p.id),
    ["p1"],
  );
});

test("obtenerGrupo: inexistente → 404; bandera OFF → 404 (los despachos siguen siendo normales)", async () => {
  await rechaza(GruposService.obtenerGrupo("nada", {}), 404);
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(GruposService.obtenerGrupo(g.id, {}), 404);
});

test("listarGrupos: grupos de un destino con sus partes; el abierto primero", async () => {
  const g1 = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("p1", g1.id);
  itemDe("p1", 1, { cantidad_despachador: 1 });
  itemDe("p1", 2);
  await GrupoModel.cerrar(g1.id);
  const g2 = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("p2", g2.id);

  const lista = await GruposService.listarGrupos(LLANO);
  assert.deepEqual(
    lista.map((g) => g.id),
    [g2.id, g1.id],
  );
  assert.equal(lista[1].partes.length, 1);
  assert.deepEqual(lista[1].partes[0].avance, { total: 2, hechos: 1 });
  assert.deepEqual(lista[1].resumen, { partes: 1, total: 2, hechos: 1 });
});

test("listarGrupos: bandera OFF, Machado o sin destino → [] sin leer la tabla de grupos", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  assert.deepEqual(await GruposService.listarGrupos(LLANO), []);
  configPriorizacion = { ...configPriorizacion, activa: true };
  assert.deepEqual(await GruposService.listarGrupos(MACHADO), []);
  assert.equal(
    bd.log.some((l) => l.tabla === "traslados_grupos"),
    false,
  );
});

test("listarGrupos tolera que 046 no esté aplicada (devuelve [])", async () => {
  bd.hooks.antesDe = async (tabla) =>
    tabla === "traslados_grupos"
      ? { error: { code: "42P01", message: "no existe" } }
      : undefined;
  assert.deepEqual(await GruposService.listarGrupos(LLANO), []);
});

/* ── Hook de diferido SIESA/manifiesto (R4.5, se activa en S4) ───────────── */

test("S3.3: sin cola todavía, toda parte está 'resuelta' (el hook no cambia el comportamiento)", async () => {
  const r = await Priorizacion.estadoResolucionParte("cualquiera");
  assert.deepEqual(r, { resuelta: true });
});

test("S3.3: un cierre normal (Recolectado) sigue subiendo la requisición de la parte", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("p1", g.id, { estado: "Pendiente_carga" });
  itemDe("p1", 1, { cantidad_despachador: 2 });
  await DespachoService.cambiarEstado("p1", "Recolectado", null, null);
  assert.equal(despachos().find((d) => d.id === "p1").estado, "Recolectado");
  assert.equal(
    bd.log.some((l) => l.tabla === "traslados_despachos" && l.patch?.siesa_estado === "pendiente"),
    true,
    "la parte quedó marcada pendiente de SIESA",
  );
});

/* ── dividirEnPartes legado ──────────────────────────────────────────────── */

function parteEnRecoleccion(grupoId) {
  bd.tablas.traslados_despachos.push({
    id: "dv",
    flujo: "llano",
    origen: ORIGEN,
    destino: LLANO,
    estado: "En_recoleccion",
    criterios: [],
    admin_id: null,
    despachador_id: "x@x.com",
    inactivo: false,
    ...(grupoId ? { grupo_id: grupoId } : {}),
  });
  bd.tablas.traslados_items.push(
    itemBD(1, { id: "dv-1", despacho_id: "dv", cantidad_despachador: 4 }),
    itemBD(2, { id: "dv-2", despacho_id: "dv", cantidad_despachador: null }),
  );
}

test("dividir legado: bandera ON + parte de un grupo → 409 USAR_CERRAR_PARTE", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parteEnRecoleccion(g.id);
  await rechaza(DespachoService.dividirEnPartes("dv"), 409, "USAR_CERRAR_PARTE");
  assert.equal(despachos().length, 1, "no se creó una parte 2");
});

test("dividir legado: bandera ON y despacho SIN grupo funciona como siempre (sin grupo_id ni asignado_a)", async () => {
  parteEnRecoleccion(null);
  const r = await DespachoService.dividirEnPartes("dv");
  assert.equal(r.movidos, 1);
  const p2 = despachos().find((d) => d.id === r.parte2.id);
  assert.equal(Object.hasOwn(p2, "grupo_id"), false);
  const mov = items().find((i) => i.id === "dv-2");
  assert.equal(Object.hasOwn(mov, "asignado_a"), false);
});

test("dividir legado: bandera OFF + parte agrupada (rollback) copia grupo_id a la parte 2", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parteEnRecoleccion(g.id);
  const r = await DespachoService.dividirEnPartes("dv");
  assert.equal(despachos().find((d) => d.id === r.parte2.id).grupo_id, g.id);
});

test("dividir legado: asignado_a NO se escribe mientras la columna no exista (047 sin aplicar)", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parteEnRecoleccion(g.id);
  const previo = DespachoModel.capacidades.asignacion;
  DespachoModel.capacidades.asignacion = false;
  try {
    await DespachoService.dividirEnPartes("dv");
  } finally {
    DespachoModel.capacidades.asignacion = previo;
  }
  const toques = bd.log.filter((l) => l.tabla === "traslados_items" && l.op !== "select" && l.patch);
  assert.ok(toques.length > 0);
  assert.equal(
    toques.some((l) => Object.hasOwn(l.patch, "asignado_a")),
    false,
  );
});

test("dividir legado: con la columna disponible (S4) limpia asignado_a de lo que se muda", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parteEnRecoleccion(g.id);
  items().find((i) => i.id === "dv-2").asignado_a = "ana@x.com";
  const previo = DespachoModel.capacidades.asignacion;
  DespachoModel.capacidades.asignacion = true;
  try {
    await DespachoService.dividirEnPartes("dv");
  } finally {
    DespachoModel.capacidades.asignacion = previo;
  }
  assert.equal(items().find((i) => i.id === "dv-2").asignado_a, null);
});

test("dividir legado (047 aplicada, S4b): lo que se muda pierde asignado_a/asignado_at; lo contado se queda con su dueño", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parteEnRecoleccion(g.id);
  assert.equal(DespachoModel.capacidades.asignacion, true, "S4b enciende la capacidad");
  const asignar = (id) =>
    Object.assign(items().find((i) => i.id === id), {
      asignado_a: "ana@x.com",
      asignado_at: "2026-11-30T09:00:00.000Z",
    });
  asignar("dv-1"); // contado: no se muda
  asignar("dv-2"); // sin tocar: se muda a la parte 2
  const r = await DespachoService.dividirEnPartes("dv");
  const contado = items().find((i) => i.id === "dv-1");
  const mudado = items().find((i) => i.id === "dv-2");
  assert.equal(mudado.despacho_id, r.parte2.id);
  assert.equal(mudado.asignado_a, null);
  assert.equal(mudado.asignado_at, null);
  assert.equal(contado.despacho_id, "dv");
  assert.equal(contado.asignado_a, "ana@x.com", "lo contado conserva su dueño");
});

test("dividir legado: despacho sin grupo con la columna disponible no escribe asignado_a (byte-identical)", async () => {
  parteEnRecoleccion(null);
  const previo = DespachoModel.capacidades.asignacion;
  DespachoModel.capacidades.asignacion = true;
  try {
    await DespachoService.dividirEnPartes("dv");
  } finally {
    DespachoModel.capacidades.asignacion = previo;
  }
  const toques = bd.log.filter((l) => l.tabla === "traslados_items" && l.patch);
  assert.equal(
    toques.some((l) => Object.hasOwn(l.patch, "asignado_a")),
    false,
  );
});

/* ── Revisión independiente de S3 (W1..W5 + sugerencias) ─────────────────── */

test("W1: si falla el deshacer, la parte NO se borra (sus ítems no se pierden) y se responde 500 con el id", async () => {
  sembrar({ items: 51 }); // 2 tandas de 50
  const todos = Array.from({ length: 51 }, (_, i) => itemId(i + 1));
  let moviendo = 0;
  bd.hooks.antesDe = async (tabla, op, consulta) => {
    if (tabla !== "traslados_items" || op !== "update") return;
    if (consulta.patch.despacho_id === BORRADOR) return { error: { message: "restore boom" } };
    moviendo += 1;
    if (moviendo === 2) return { error: { message: "boom" } };
  };
  await assert.rejects(GruposService.publicarParcial(BORRADOR, { itemIds: todos }), (e) => {
    assert.equal(e.statusCode, 500);
    assert.ok(e.message.includes(partes()[0].id), "el mensaje nombra la parte");
    return true;
  });
  assert.equal(partes().length, 1, "la parte sigue existiendo");
  assert.equal(items().filter((i) => i.despacho_id === partes()[0].id).length, 50);
});

test("W2: un grupo con todas sus partes terminales se cierra y la próxima publicación abre otro", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("old1", g.id, { estado: "Recolectado" });
  parte("old2", g.id, { estado: "Auditado" });
  sembrar({ items: 2 });
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) });
  assert.notEqual(r.grupo.id, g.id);
  assert.equal(grupos().find((x) => x.id === g.id).estado, "cerrado");
  assert.equal(grupos().filter((x) => x.estado === "abierto").length, 1);
});

test("W2: un grupo con alguna parte viva NO se cierra y se reutiliza", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("old1", g.id, { estado: "Recolectado" });
  parte("old2", g.id, { estado: "En_recoleccion" });
  sembrar({ items: 2 });
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) });
  assert.equal(r.grupo.id, g.id);
  assert.equal(grupos().length, 1);
});

test("W2: una parte congelada por «Cerrar traslado» (056) no mantiene abierto el grupo", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("old1", g.id, { estado: "Recolectado" });
  parte("old2", g.id, {
    estado: "En_recoleccion",
    inactivo: true,
    cerrado_sin_recolectar_at: "2026-12-14T20:44:33Z",
  });
  sembrar({ items: 2 });
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) });
  assert.notEqual(r.grupo.id, g.id);
  assert.equal(grupos().find((x) => x.id === g.id).estado, "cerrado");
});

test("W2: una parte inactiva SIN la marca de la 056 sigue manteniendo abierto el grupo", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("old1", g.id, { estado: "Recolectado" });
  parte("old2", g.id, { estado: "En_recoleccion", inactivo: true });
  sembrar({ items: 2 });
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) });
  assert.equal(r.grupo.id, g.id);
});

test("W2: finalizar con un grupo todo terminal lo cierra y abre uno NUEVO para la parte", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("old1", g.id, { estado: "Recolectado" });
  sembrar({ items: 2 });
  await DespachoService.finalizarListado(BORRADOR, null, {});
  assert.equal(grupos().find((x) => x.id === g.id).estado, "cerrado");
  const nuevo = grupos().find((x) => x.estado === "abierto");
  assert.ok(nuevo && nuevo.id !== g.id);
  assert.equal(despachos().find((d) => d.id === BORRADOR).grupo_id, nuevo.id);
});

test("W2: listarGrupos cierra (y no lista como abierto) un grupo con todas las partes terminales", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("old1", g.id, { estado: "Recolectado" });
  const lista = await GruposService.listarGrupos(LLANO);
  assert.equal(lista[0].estado, "cerrado");
  assert.equal(grupos()[0].estado, "cerrado");
});

test("W2: un grupo abierto sin partes todavía no se cierra", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  await GruposService.listarGrupos(LLANO);
  assert.equal(grupos().find((x) => x.id === g.id).estado, "abierto");
});

async function grupoTerminadoSembrado() {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("old1", g.id, { estado: "Recolectado" });
  return g;
}

// Los tres caminos en los que la base no cierra: nunca se cae al cierre sin lock.
for (const [caso, handler] of [
  ["la base ve una parte viva (reactivada entre la lectura y el cierre)", async () => ({ data: { cerrado: false }, error: null })],
  ["la RPC no existe (070 sin aplicar)", null],
  ["la RPC falla", async () => ({ data: null, error: { code: "55P03", message: "lock timeout" } })],
]) {
  test(`070: publicar reutiliza el grupo y no lo cierra si ${caso}`, async () => {
    const g = await grupoTerminadoSembrado();
    if (handler) bd.rpcs.traslados_cerrar_grupo_si_terminado = handler;
    else delete bd.rpcs.traslados_cerrar_grupo_si_terminado;
    sembrar({ items: 2 });
    const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) });
    assert.equal(r.grupo.id, g.id);
    assert.equal(grupos()[0].estado, "abierto");
  });

  test(`070: listarGrupos lo deja abierto si ${caso}`, async () => {
    await grupoTerminadoSembrado();
    if (handler) bd.rpcs.traslados_cerrar_grupo_si_terminado = handler;
    else delete bd.rpcs.traslados_cerrar_grupo_si_terminado;
    const lista = await GruposService.listarGrupos(LLANO);
    assert.equal(lista[0].estado, "abierto");
    assert.equal(grupos()[0].estado, "abierto");
  });
}

test("070: si otro ya lo cerró (cerrado=false) no se publica en el grupo cerrado", async () => {
  const g = await grupoTerminadoSembrado();
  bd.rpcs.traslados_cerrar_grupo_si_terminado = async () => {
    grupos()[0].estado = "cerrado";
    return { data: { cerrado: false }, error: null };
  };
  sembrar({ items: 2 });
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) });
  assert.notEqual(r.grupo.id, g.id);
});

test("070: una parte vieja movida (republicada) queda última y no renumera las del destino", async () => {
  const g = await GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });
  parte("dest1", g.id, { estado: "Creado", publicado_at: "2026-12-20T10:00:00Z", created_at: "2026-12-20T10:00:00Z" });
  parte("dest2", g.id, { estado: "Creado", publicado_at: "2026-12-21T10:00:00Z", created_at: "2026-12-21T10:00:00Z" });
  // Creada mucho antes; la 070 le sella publicado_at al moverla.
  parte("moved", g.id, { estado: "Creado", publicado_at: "2026-12-22T10:00:00Z", created_at: "2026-12-01T10:00:00Z" });
  const [grupo] = await GruposService.listarGrupos(LLANO);
  assert.deepEqual(grupo.partes.map((p) => [p.id, p.parte_num]), [["dest1", 1], ["dest2", 2], ["moved", 3]]);
});

test("W4: si el borrador dejó de ser borrador antes de mover, no se mueve nada y se deshace", async () => {
  sembrar({ items: 3 });
  // Otro admin finaliza el listado justo cuando se crea la parte (entre la cerca y el movimiento).
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_despachos" && op === "insert") {
      despachos().find((d) => d.id === BORRADOR).estado = "Creado";
    }
  };
  await rechaza(GruposService.publicarParcial(BORRADOR, { itemIds: ids(1, 2) }), 409);
  assert.equal(partes().length, 0, "la parte vacía se borra");
  assert.equal(items().every((i) => i.despacho_id === BORRADOR), true);
});

test("W5: publicar TODO el listado lo informa (listadoCompleto) y no borra el borrador", async () => {
  sembrar({ items: 2 });
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1, 2) });
  assert.equal(r.listadoCompleto, true);
  assert.ok(despachos().find((d) => d.id === BORRADOR), "el borrador sigue (se reutiliza al agregar)");
});

test("W5: publicar solo una parte NO marca listadoCompleto", async () => {
  sembrar({ items: 3 });
  const r = await GruposService.publicarParcial(BORRADOR, { itemIds: ids(1) });
  assert.equal(r.listadoCompleto, false);
});

test("sugerencia: validators.idParam exige un uuid en :id (400 si no)", () => {
  const corre = (id) => {
    let paso = false;
    let status = null;
    const res = { status(s) { status = s; return this; }, json() { return this; } };
    validators.idParam({ params: { id } }, res, () => (paso = true));
    return { paso, status };
  };
  assert.equal(corre(BORRADOR).paso, true);
  assert.equal(corre("no-es-uuid").status, 400);
  assert.equal(corre(undefined).status, 400);
});
