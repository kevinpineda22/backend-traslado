import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Vista de productos del grupo: GET /api/grupos/:id?productos=1 (solo lectura).
   Devuelve TODAS las partes y TODOS los renglones, paginados. Sin la bandera la
   respuesta es la de siempre y no se hace ninguna consulta de más.
   ============================================================================= */

const LLANO = "00401";
const ORIGEN = "00301";

let bd;
let configPriorizacion;
let GrupoModel;
let GruposService;
let DespachoModel;
let consultas;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  // Se registra cada consulta (tabla + columnas pedidas) para comprobar qué se lee.
  mockModulo("../src/config/supabase.js", {
    supabase: {
      from: (t) => {
        const q = bd.supabase.from(t);
        const select = q.select.bind(q);
        q.select = (cols, ...r) => {
          consultas.push({ tabla: t, cols: String(cols) });
          return select(cols, ...r);
        };
        return q;
      },
      rpc: (n, a) => bd.supabase.rpc(n, a),
    },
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
  GruposService = await import("../src/services/grupos.service.js");
});

beforeEach(() => {
  consultas = [];
  bd = crearBD({
    traslados_despachos: [],
    traslados_items: [],
    traslados_grupos: [],
  });
  bd.defaults.traslados_grupos = { cerrado_at: null };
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

function parte(id, grupoId, over = {}) {
  bd.tablas.traslados_despachos.push({
    id,
    flujo: "llano",
    origen: ORIGEN,
    destino: LLANO,
    estado: "Creado",
    grupo_id: grupoId,
    inactivo: false,
    despachador_id: null,
    publicado_at: "2026-11-30T08:00:00.000Z",
    created_at: "2026-11-30T08:00:00.000Z",
    updated_at: "2026-11-30T08:30:00.000Z",
    siesa_estado: null,
    siesa_docto: null,
    ...over,
  });
}

function item(despachoId, n, over = {}) {
  bd.tablas.traslados_items.push({
    id: `${despachoId}-${String(n).padStart(5, "0")}`,
    despacho_id: despachoId,
    codigo_item: String(1000 + n),
    descripcion: `Producto ${n}`,
    unidad_medida: "UND",
    factor: 1,
    clase: "A",
    cantidad_admin: 5,
    cantidad_despachador: null,
    cantidad_auditor: null,
    motivo: null,
    agotado: false,
    recolectado_por: null,
    asignado_a: null,
    reprogramado_en: null,
    ...over,
  });
}

const grupoAbierto = () => GrupoModel.obtenerOCrearAbierto({ flujo: "llano", origen: ORIGEN, destino: LLANO });

test("productos=1: trae TODAS las partes (viva, congelada, terminada) ordenadas y todos los renglones", async () => {
  const g = await grupoAbierto();
  parte("p1", g.id, { estado: "Recolectado", despachador_id: "ana@x.com", siesa_estado: "enviado", siesa_docto: "TR-1", publicado_at: "2026-11-30T08:00:00.000Z" });
  parte("p2", g.id, { estado: "En_recoleccion", inactivo: true, publicado_at: "2026-11-30T09:00:00.000Z" });
  parte("p3", g.id, { estado: "Creado", publicado_at: "2026-11-30T10:00:00.000Z" });
  parte("pb", g.id, { estado: "Borrador", publicado_at: "2026-11-30T11:00:00.000Z" });
  item("p1", 1, { cantidad_despachador: 5, recolectado_por: "ana@x.com" });
  item("p2", 2);
  item("p3", 3, { motivo: "cerrado_sin_recolectar", reprogramado_en: "p9" });
  item("pb", 4);

  const v = await GruposService.obtenerGrupo(g.id, { productos: true });
  assert.deepEqual(v.productos.partes.map((p) => [p.id, p.parte_num, p.inactivo]), [
    ["p1", 1, false],
    ["p2", 2, true],
    ["p3", 3, false],
  ]);
  assert.deepEqual(v.productos.partes[0], {
    id: "p1",
    parte_num: 1,
    estado: "Recolectado",
    inactivo: false,
    despachador_id: "ana@x.com",
    siesa_estado: "enviado",
    siesa_docto: "TR-1",
    created_at: "2026-11-30T08:00:00.000Z",
    updated_at: "2026-11-30T08:30:00.000Z",
    // Hitos de la línea del tiempo: null cuando la fila no los tiene.
    recoleccion_iniciada_at: null,
    recoleccion_finalizada_at: null,
    disponible_at: null,
    recepcion_iniciada_at: null,
    auditoria_iniciada_at: null,
    auditoria_finalizada_at: null,
    siesa_enviado_at: null,
    inactivo_at: null,
    inactivo_motivo: null,
    inactivado_por: null,
    reactivado_at: null,
    reactivado_por: null,
    cerrado_sin_recolectar_at: null,
  });
  assert.equal(v.productos.truncado, false);
  assert.deepEqual(v.productos.items.map((i) => [i.despacho_id, i.parte_num]), [
    ["p1", 1],
    ["p2", 2],
    ["p3", 3],
  ]);
  assert.equal(v.productos.items[2].reprogramado_en, "p9");
  assert.equal(v.productos.items[0].recolectado_por, "ana@x.com");
});

test("productos=1: las partes traen sus hitos (línea del tiempo) tal como están en la base", async () => {
  const g = await grupoAbierto();
  parte("h1", g.id, {
    estado: "Auditado",
    recoleccion_iniciada_at: "2026-11-30T08:10:00.000Z",
    recoleccion_finalizada_at: "2026-11-30T09:00:00.000Z",
    disponible_at: "2026-11-30T09:05:00.000Z",
    recepcion_iniciada_at: "2026-11-30T10:00:00.000Z",
    auditoria_finalizada_at: "2026-11-30T10:40:00.000Z",
    siesa_estado: "enviado",
    siesa_docto: "TR-9",
    siesa_enviado_at: "2026-11-30T09:30:00.000Z",
    inactivo_at: "2026-11-30T11:00:00.000Z",
    inactivo_motivo: "duplicado",
    inactivado_por: "admin@x.com",
    reactivado_at: "2026-11-30T12:00:00.000Z",
    reactivado_por: "monitor",
    cerrado_sin_recolectar_at: "2026-11-30T09:10:00.000Z",
  });
  item("h1", 1);
  const [p] = (await GruposService.obtenerGrupo(g.id, { productos: true })).productos.partes;
  assert.equal(p.recoleccion_iniciada_at, "2026-11-30T08:10:00.000Z");
  assert.equal(p.siesa_enviado_at, "2026-11-30T09:30:00.000Z");
  assert.equal(p.inactivado_por, "admin@x.com");
  assert.equal(p.reactivado_por, "monitor");
  assert.equal(p.cerrado_sin_recolectar_at, "2026-11-30T09:10:00.000Z");
  assert.equal(p.auditoria_iniciada_at, null);
});

test("productos=1: cada renglón expone exactamente el contrato", async () => {
  const g = await grupoAbierto();
  parte("p1", g.id);
  item("p1", 1);
  const v = await GruposService.obtenerGrupo(g.id, { productos: true });
  assert.deepEqual(Object.keys(v.productos.items[0]).sort(), [
    "agotado", "asignado_a", "cantidad_admin", "cantidad_auditor", "cantidad_despachador",
    "clase", "codigo_item", "descripcion", "despacho_id", "factor", "id", "motivo",
    "parte_num", "recolectado_por", "reprogramado_en", "unidad_medida",
  ]);
  assert.deepEqual(Object.keys(v.productos).sort(), ["items", "partes", "truncado"]);
});

test("productos=1: más de 1000 renglones se ensamblan completos (paginado, sin duplicados)", async () => {
  const g = await grupoAbierto();
  parte("p1", g.id, { publicado_at: "2026-11-30T08:00:00.000Z" });
  parte("p2", g.id, { publicado_at: "2026-11-30T09:00:00.000Z" });
  for (let n = 1; n <= 1500; n++) item("p1", n);
  for (let n = 1; n <= 700; n++) item("p2", n);

  const v = await GruposService.obtenerGrupo(g.id, { productos: true });
  assert.equal(v.productos.items.length, 2200);
  assert.equal(new Set(v.productos.items.map((i) => i.id)).size, 2200);
  const paginas = consultas.filter((c) => c.tabla === "traslados_items");
  assert.ok(paginas.length >= 3, `se esperaban varias páginas, hubo ${paginas.length}`);
});

test("sin ?productos no hay clave `productos` ni consultas de más", async () => {
  const g = await grupoAbierto();
  parte("p1", g.id);
  item("p1", 1);
  const v = await GruposService.obtenerGrupo(g.id, {});
  assert.equal("productos" in v, false);
  assert.equal(consultas.filter((c) => c.tabla === "traslados_items").length, 0);
  assert.equal(consultas.filter((c) => c.tabla === "traslados_despachos").length, 1);
});

test("productos=1: grupo inexistente sigue siendo 404", async () => {
  await assert.rejects(GruposService.obtenerGrupo("nada", { productos: true }), (e) => e.statusCode === 404);
});

test("el resumen de la lista de despachos incluye grupo_id", async () => {
  const g = await grupoAbierto();
  parte("p1", g.id);
  await DespachoModel.findAllWithResumen({});
  const lista = consultas.find((c) => c.tabla === "traslados_despachos");
  assert.match(lista.cols, /(^|, )grupo_id(,|$)/);
});

test("porDia=1: agrupa por día de Colombia, separa lo que está en curso y totaliza", async () => {
  const g = await grupoAbierto();
  // 04:59Z del 23 todavía es 22 en Colombia; 05:00Z ya es 23.
  parte("d2", g.id, { estado: "Recolectado", recoleccion_finalizada_at: "2026-12-23T05:00:00.000Z" });
  parte("d1", g.id, { estado: "Auditado", recoleccion_finalizada_at: "2026-12-23T04:59:00.000Z" });
  parte("abierta", g.id, { estado: "En_recoleccion" });
  parte("borrador", g.id, { estado: "Borrador", recoleccion_finalizada_at: "2026-12-22T15:00:00.000Z" });
  item("d1", 1, { cantidad_despachador: 2, factor: 48 });
  item("d1", 2, { cantidad_despachador: 0.1, factor: null });
  item("d1", 3, { cantidad_despachador: 0.2 });
  item("d1", 4, { cantidad_despachador: 0 });
  item("d2", 5, { cantidad_despachador: 3 });
  item("abierta", 6, { cantidad_despachador: 4 });
  item("abierta", 7);
  item("borrador", 8, { cantidad_despachador: 9 });

  const v = await GruposService.obtenerGrupo(g.id, { porDia: true });
  assert.deepEqual(v.porDia, {
    dias: [
      { fecha: "2026-12-22", partes: 1, productos: 3, unidades: 96.3, despachoIds: ["d1"] },
      { fecha: "2026-12-23", partes: 1, productos: 1, unidades: 3, despachoIds: ["d2"] },
    ],
    enCurso: { partes: 1, productos: 1, unidades: 4, despachoIds: ["abierta"] },
    total: { partes: 3, productos: 5, unidades: 103.3 },
  });
  assert.equal("productos" in v, false);
});

test("porDia=1: una inactiva sin finalizar no entra; con finalizada cuenta en su día", async () => {
  const g = await grupoAbierto();
  parte("congelada", g.id, { estado: "En_recoleccion", inactivo: true, cerrado_sin_recolectar_at: "2026-12-22T15:00:00.000Z" });
  parte("manual", g.id, { inactivo: true });
  parte("finalizada", g.id, {
    estado: "Recolectado",
    inactivo: true,
    cerrado_sin_recolectar_at: "2026-12-22T15:00:00.000Z",
    recoleccion_finalizada_at: "2026-12-22T15:00:00.000Z",
  });
  item("congelada", 1, { cantidad_despachador: 5 });
  item("manual", 2, { cantidad_despachador: 5 });
  item("finalizada", 3, { cantidad_despachador: 5 });

  const v = await GruposService.obtenerGrupo(g.id, { porDia: true });
  assert.deepEqual(v.porDia, {
    dias: [{ fecha: "2026-12-22", partes: 1, productos: 1, unidades: 5, despachoIds: ["finalizada"] }],
    enCurso: null,
    total: { partes: 1, productos: 1, unidades: 5 },
  });
});

test("porDia=1 con productos=1: cuenta más de 1000 renglones sin volver a leerlos", async () => {
  const g = await grupoAbierto();
  parte("p1", g.id, { estado: "Recolectado", recoleccion_finalizada_at: "2026-12-22T15:00:00.000Z" });
  for (let n = 1; n <= 2200; n++) item("p1", n, { cantidad_despachador: 1 });

  await GruposService.obtenerGrupo(g.id, { productos: true });
  const soloProductos = consultas.filter((c) => c.tabla === "traslados_items").length;
  consultas = [];
  const v = await GruposService.obtenerGrupo(g.id, { productos: true, porDia: true });
  assert.deepEqual(v.porDia.total, { partes: 1, productos: 2200, unidades: 2200 });
  assert.equal(consultas.filter((c) => c.tabla === "traslados_items").length, soloProductos);
});

test("porDia=1: una parte reabierta va a «En curso» aunque conserve su fecha de finalización", async () => {
  const g = await grupoAbierto();
  parte("reabierta", g.id, { estado: "En_recoleccion", recoleccion_finalizada_at: "2026-12-22T15:00:00.000Z" });
  item("reabierta", 1, { cantidad_despachador: 5 });

  const v = await GruposService.obtenerGrupo(g.id, { porDia: true });
  assert.deepEqual(v.porDia, {
    dias: [],
    enCurso: { partes: 1, productos: 1, unidades: 5, despachoIds: ["reabierta"] },
    total: { partes: 1, productos: 1, unidades: 5 },
  });
});
