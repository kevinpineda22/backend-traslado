import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   «Cerrar traslado» (056): el motivo `cerrado_sin_recolectar` NO es un faltante.

   Lo escribe solo el sistema al cerrar la parte. Cada lugar que enumera o cuenta motivos tiene
   que dejarlo afuera (agotados, faltantes, novedades, analítica, SIESA, auditor) y nadie puede
   pisar el renglón (RENGLON_CERRADO, también con carrera y también en el lote /recolectar).
   ============================================================================= */

const D = "d0000000-0000-4000-8000-000000000001";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const ANA = "ana@merkahorrosas.com";
const CERRADO = "cerrado_sin_recolectar";

let bd;
let espiaNovedad = null;
let stockLlamadas;
let DespachoModel;
let DespachoService;
let ItemModel;
let NovedadModel;
let Analitica;
let validators;
let Motivos;
let armarSalida;
let ContenedoresService;

const itemId = (n) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/config/supabase.js", {
    supabase: {
      from: (t) => (espiaNovedad ? espiaNovedad(t) : bd.supabase.from(t)),
      rpc: (n, a) => bd.supabase.rpc(n, a),
    },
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
  mockModulo("../src/services/siesaStock.service.js", {
    getStockLote: async ({ items }) => {
      stockLlamadas.push(items);
      return Object.fromEntries(items.map((c) => [c, { disponible: 0 }]));
    },
  });
  mockModulo("../src/services/siesa.service.js", {
    fichaDeItem: async (codigo) => ({ codigo_item: codigo, descripcion: `Ficha ${codigo}` }),
  });

  process.env.SIESA_IMPORTAR_CO_POR_SEDE = JSON.stringify({ "00301": "003", "00401": "004" });
  Motivos = await import("../src/config/motivos.js");
  DespachoModel = await import("../src/models/Despacho.model.js");
  DespachoService = await import("../src/services/despacho.service.js");
  ItemModel = await import("../src/models/Item.model.js");
  NovedadModel = await import("../src/models/Novedad.model.js");
  Analitica = await import("../src/services/analitica.service.js");
  ({ validators } = await import("../src/middleware/validators.js"));
  ContenedoresService = await import("../src/services/contenedores.service.js");
  ({ armarSalida } = await import("../src/services/siesaRequisicion.service.js"));
});

function despacho(over = {}) {
  return {
    id: D,
    estado: "En_recoleccion",
    flujo: "llano",
    origen: "00301",
    destino: "00401",
    inactivo: false,
    despachador_id: null,
    criterios: [],
    admin_id: null,
    parte_num: null,
    grupo_id: GRUPO,
    ...over,
  };
}

function item(n, over = {}) {
  return {
    id: itemId(n),
    despacho_id: D,
    codigo_item: String(1000 + n),
    descripcion: `Producto ${n}`,
    unidad_medida: "UND",
    factor: 1,
    cantidad_admin: 10,
    cantidad_despachador: null,
    cantidad_suelta: null,
    agotado: false,
    motivo: null,
    recolectado_por: null,
    asignado_a: null,
    ...over,
  };
}

const fila = (n) => bd.tablas.traslados_items.find((x) => x.id === itemId(n));

beforeEach(() => {
  stockLlamadas = [];
  espiaNovedad = null;
  bd = crearBD({
    traslados_despachos: [despacho()],
    traslados_items: [],
    traslados_firmas: [],
    traslados_contenedores: [],
    traslados_despachadores: [],
  });
});

/* ── Catálogo ────────────────────────────────────────────────────────────── */

test("el motivo es del sistema: no está entre los faltantes ni lo acepta el validador", async () => {
  assert.equal(Motivos.MOTIVO_CERRADO_SIN_RECOLECTAR, CERRADO);
  assert.deepEqual(Motivos.MOTIVOS_SISTEMA, [CERRADO]);
  assert.equal(ItemModel.MOTIVOS_FALTANTE.includes(CERRADO), false);
  assert.equal(ItemModel.estaCerradoSinRecolectar({ motivo: CERRADO }), true);
  assert.equal(ItemModel.estaCerradoSinRecolectar({ motivo: "sin_stock" }), false);
  assert.equal(ItemModel.estaCerradoSinRecolectar(null), false);

  const res = { status() { return this; }, json(b) { this.body = b; return this; } };
  let siguio = false;
  const req = { body: { items: [{ id: itemId(1), cantidad: 0, motivo: CERRADO }] } };
  await validators.recolectar(req, res, () => { siguio = true; });
  assert.equal(siguio, false, "un cliente no puede mandar el motivo del sistema");
  assert.equal(res.body?.ok, false);
});

/* ── Guardia de escritura: RENGLON_CERRADO ───────────────────────────────── */

test("escribir un renglón cerrado sin recolectar -> 409 RENGLON_CERRADO y no se toca", async () => {
  bd.tablas.traslados_items.push(item(1, { motivo: CERRADO, asignado_a: ANA }));
  await assert.rejects(
    ItemModel.updateCantidadDespachador(itemId(1), 5, false, null, null, null, null, ANA, D),
    (e) => {
      assert.equal(e.statusCode, 409);
      assert.equal(e.codigo, "RENGLON_CERRADO");
      assert.equal(e.item_id, itemId(1));
      return true;
    },
  );
  assert.equal(fila(1).cantidad_despachador, null);
  assert.equal(fila(1).motivo, CERRADO);
});

test("carrera: el cierre marca el renglón ENTRE la lectura y el UPDATE -> no se pisa, RENGLON_CERRADO", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: ANA }));
  let marcado = false;
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update" && !marcado) {
      marcado = true;
      fila(1).motivo = CERRADO; // lo marca el cierre del traslado en ese instante
    }
  };
  await assert.rejects(
    ItemModel.updateCantidadDespachador(itemId(1), 5, false, null, null, null, null, ANA, D),
    (e) => e.codigo === "RENGLON_CERRADO",
  );
  assert.equal(fila(1).cantidad_despachador, null, "el sync tardío no sobrescribió nada");
  assert.equal(fila(1).motivo, CERRADO);
});

test("lote /recolectar: el renglón cerrado va a `conflictos` con codigo RENGLON_CERRADO y el resto se escribe", async () => {
  bd.tablas.traslados_items.push(
    item(1, { motivo: CERRADO, asignado_a: ANA }),
    item(2, { asignado_a: ANA }),
  );
  const r = await DespachoService.registrarLoteRecoleccion(
    D,
    [
      { id: itemId(1), cantidad: 3 },
      { id: itemId(2), cantidad: 3 },
    ],
    ANA,
  );
  assert.equal(r.conflictos.length, 1);
  assert.equal(r.conflictos[0].item_id, itemId(1));
  assert.equal(r.conflictos[0].codigo, "RENGLON_CERRADO");
  assert.ok(r.conflictos[0].error);
  assert.equal(r.resultados.length, 1);
  assert.equal(fila(1).cantidad_despachador, null);
  assert.equal(fila(2).cantidad_despachador, 3);
});

test("canastillas: un renglón cerrado sin recolectar se rechaza con RENGLON_CERRADO y no se toca", async () => {
  bd.tablas.traslados_items.push(item(1, { motivo: CERRADO, asignado_a: ANA }));
  bd.tablas.traslados_contenedores.push({ id: "k1", despacho_id: D, numero: 1, estado: "abierto" });
  bd.tablas.traslados_contenedor_items = [];
  const r = await ContenedoresService.asignar(D, ANA, [{ contenedor_id: "k1", item_id: itemId(1), cantidad: 2 }]);
  assert.equal(r.resultados.length, 0);
  assert.equal(r.rechazados[0].codigo, "RENGLON_CERRADO");
  assert.equal(fila(1).cantidad_despachador, null);
  assert.equal(fila(1).motivo, CERRADO);
});

/* ── Auto-clasificación: nunca re-clasifica lo cerrado ───────────────────── */

test("efectosPostCierreRecoleccion: no re-clasifica los cerrados; sí marca el surtido parcial", async () => {
  bd.tablas.traslados_despachos[0].estado = "Pendiente_carga";
  bd.tablas.traslados_items.push(
    item(1, { motivo: CERRADO, cantidad_despachador: null }),
    item(2, { motivo: CERRADO, cantidad_despachador: 0 }),
    item(3, { cantidad_despachador: 4 }), // contado a medias
    item(4, { cantidad_despachador: 10 }), // completo
  );
  await DespachoService.efectosPostCierreRecoleccion(D, { alcance: null });
  assert.equal(fila(1).motivo, CERRADO);
  assert.equal(fila(1).cantidad_despachador, null);
  assert.equal(fila(2).motivo, CERRADO);
  assert.equal(fila(2).agotado, false);
  assert.equal(fila(3).motivo, "surtido_parcial");
  assert.equal(fila(4).motivo, null);
  assert.deepEqual(stockLlamadas.flat(), [], "ningún cerrado entra a la consulta de stock");
});

/* ── Auditor / comparativo ───────────────────────────────────────────────── */

test("un cerrado (aunque su cantidad sea null) no salió de origen: el auditor no lo ve", () => {
  assert.equal(DespachoService.noSalioDeOrigen({ motivo: CERRADO, cantidad_despachador: null }), true);
  assert.equal(DespachoService.ocultoParaAuditor({ motivo: CERRADO, cantidad_despachador: null }), true);
  assert.equal(DespachoService.noSalioDeOrigen({ motivo: null, cantidad_despachador: null }), false);
});

/* ── Monitor: contador propio ────────────────────────────────────────────── */

test("monitor: `cerrados_sin_recolectar` es su propio conteo, no agotados ni pendientes ni incompletos", async () => {
  bd.tablas.traslados_despachos[0].estado = "Pendiente_carga";
  bd.tablas.traslados_items.push(
    item(1, { motivo: CERRADO, cantidad_despachador: null }),
    item(2, { motivo: CERRADO, cantidad_despachador: 0 }),
    item(3, { cantidad_despachador: 10 }),
    item(4, { agotado: true, motivo: "sin_stock", cantidad_despachador: 0 }),
  );
  const [d] = await DespachoModel.findAllWithResumen({ incluir_inactivos: true });
  assert.equal(d.resumen.total, 4);
  assert.equal(d.resumen.cerrados_sin_recolectar, 2);
  assert.equal(d.resumen.agotados, 1);
  assert.equal(d.resumen.pendientes, 0);
  assert.equal(d.resumen.incompletos, 0);
  assert.equal(d.resumen.completos, 1);
  assert.equal(d.resumen.motivos[CERRADO], 2);
});

test("monitor: sin cerrados, el resumen NO trae la clave (contrato intacto)", async () => {
  bd.tablas.traslados_items.push(item(1, { cantidad_despachador: 10 }));
  const [d] = await DespachoModel.findAllWithResumen({ incluir_inactivos: true });
  assert.equal("cerrados_sin_recolectar" in d.resumen, false);
});

/* ── Analítica ───────────────────────────────────────────────────────────── */

test("analítica: un cerrado en 0 no cuenta como incumplimiento ni en `motivos` ni en el nivel de servicio", async () => {
  bd.tablas.traslados_despachos[0] = despacho({ estado: "Recolectado", created_at: "2026-11-30T08:00:00Z" });
  bd.tablas.traslados_items.push(
    item(1, { cantidad_despachador: 10 }),
    item(2, { motivo: CERRADO, cantidad_despachador: 0, agotado: false }),
    item(3, { motivo: "sin_stock", cantidad_despachador: 0, agotado: true }),
  );
  const a = await Analitica.analitica({});
  const json = JSON.stringify(a);
  assert.equal(json.includes(CERRADO), false, "el motivo del sistema no aparece en ningún reporte");
  // 2 registrados (el completo y el agotado): el cerrado quedó fuera.
  assert.equal(a.muestra.items_registrados, 2);
  assert.equal(a.servicio.lineas, 2);
  assert.equal(a.servicio.pedido_und, 20);
});

/* ── Novedades (integraciones) ───────────────────────────────────────────── */

/** Consulta espía: registra los filtros que el modelo le pone y responde vacío. */
function crearEspiaNovedad(registro) {
  const q = {
    select: () => q,
    in: (c, v) => (registro.push(["in", c, v]), q),
    not: (...a) => (registro.push(["not", ...a]), q),
    eq: () => q,
    gte: () => q,
    lte: () => q,
    order: () => q,
    range: () => q,
    then: (ok) => ok({ data: [], error: null, count: 0 }),
  };
  return () => q;
}

test("novedades: el feed por defecto filtra a los faltantes reales (no incluye el motivo del sistema)", async () => {
  const registro = [];
  espiaNovedad = crearEspiaNovedad(registro);
  await NovedadModel.listarNovedades({});
  assert.deepEqual(registro.find((r) => r[0] === "in" && r[1] === "motivo")?.[2], ItemModel.MOTIVOS_FALTANTE);
  assert.equal(registro.some((r) => r[0] === "not"), false);
});

test("novedades: el tipo es mapeable y se puede pedir expresamente, pero no está en el catálogo", async () => {
  assert.deepEqual(NovedadModel.tiposAMotivos(["CERRADO_SIN_RECOLECTAR"]), [CERRADO]);
  assert.equal(NovedadModel.tiposNovedad().some((t) => t.tipo === "CERRADO_SIN_RECOLECTAR"), false);
  const registro = [];
  espiaNovedad = crearEspiaNovedad(registro);
  await NovedadModel.listarNovedades({ motivos: [CERRADO] });
  assert.deepEqual(registro.find((r) => r[0] === "in" && r[1] === "motivo")?.[2], [CERRADO]);
});

/* ── Estadísticas de motivos (dashboard) ─────────────────────────────────── */

test("estadisticasMotivos ignora el motivo del sistema", async () => {
  bd.tablas.traslados_items.push(
    item(1, { motivo: CERRADO }),
    item(2, { motivo: "sin_stock", cantidad_despachador: 0, agotado: true }),
  );
  const r = await ItemModel.estadisticasMotivos();
  assert.equal(JSON.stringify(r).includes(CERRADO), false);
});

/* ── SIESA: la requisición solo lleva lo recolectado ─────────────────────── */

test("requisición: un renglón cerrado (en 0 o null) no genera movimiento en el plano", () => {
  const despachoSiesa = {
    id: D,
    origen: "00301",
    destino: "00401",
    updated_at: "2026-11-30T12:00:00.000Z",
    traslados_items: [
      { codigo_item: "0010001", cantidad_despachador: 5, factor: 1 },
      { codigo_item: "0010002", cantidad_despachador: 0, factor: 1, motivo: CERRADO },
      { codigo_item: "0010003", cantidad_despachador: null, factor: 1, motivo: CERRADO },
    ],
  };
  const { Movimientos } = armarSalida(despachoSiesa);
  assert.equal(Movimientos.length, 1);
  assert.equal(String(Movimientos[0].ITEM ?? Movimientos[0].Item ?? "").includes("0010001") || JSON.stringify(Movimientos[0]).includes("0010001"), true);
  assert.equal(JSON.stringify(Movimientos).includes("0010002"), false);
  assert.equal(JSON.stringify(Movimientos).includes("0010003"), false);
});
