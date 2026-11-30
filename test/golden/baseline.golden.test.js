import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crearBD } from "../helpers/fakeSupabase.js";

/* =============================================================================
   GOLDEN BASELINE — la salida de Machado (y la de Llano con la priorización
   apagada) no cambia ni un byte con `llano-priorizacion-segmentada`.

   Estos tests se escribieron ANTES de tocar código de producción y pasan sobre el
   código sin modificar: capturan la salida actual. La comparación es contra el
   TEXTO JSON (`JSON.stringify`), no contra deepEqual, a propósito: un campo nuevo
   con valor `undefined` o un cambio en el orden de las llaves no lo ve deepEqual
   pero sí cambia la respuesta que recibe el front.

   Se re-ejecutan en CADA slice del cambio. Si uno falla, el cambio rompió a
   Machado: se arregla el cambio, no el fixture.

   Regenerar un fixture (solo si el cambio de comportamiento es INTENCIONAL y
   no afecta a Machado):  GOLDEN_UPDATE=1 npm test
   ============================================================================= */

const AQUI = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(AQUI, "fixtures");

/** Compara `actual` contra el fixture `nombre` (texto JSON, mismo orden de llaves). */
function igualAlGolden(nombre, actual) {
  const ruta = join(FIXTURES, nombre);
  const texto = JSON.stringify(actual, null, 2) + "\n";
  if (process.env.GOLDEN_UPDATE === "1") {
    mkdirSync(FIXTURES, { recursive: true });
    writeFileSync(ruta, texto);
  }
  assert.equal(texto, readFileSync(ruta, "utf8"), `la salida cambió respecto del golden ${nombre}`);
}

/* ── Mocks ───────────────────────────────────────────────────────────────── */

const ORIGEN_LLANO = "00301";
const DESTINO_LLANO = "00401";
const ORIGEN_MACHADO = "PV001";
const DESTINO_MACHADO = "01201";
const ACTIVO = "PORTAFOLIO ACTIVO MACHADO";

let filas = [];
let capacidades = new Map();
let bd;
let stockPorCodigo = {};

const fila = (bodega, codigo, { disponible = 10, consumo = 0, cat = "", cam = "", um = "UND" } = {}) => ({
  bodega,
  codigo_item: codigo,
  descripcion: `ITEM ${codigo}`,
  um,
  um_orden: um,
  factor: 1,
  volumen: null,
  inventario: disponible,
  disponible,
  consumo_promedio: consumo,
  periodo_cubrimiento: 0,
  rotacion: "",
  criterios: { CAT: cat, CAM: cam },
});

const conCapacidad = (codigo, capacidad, extra = {}) =>
  capacidades.set(codigo, [{ capacidad, unidad: "", factor: null, multi_um: false, ...extra }]);

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

let getProductosLlano;
let listarFlujos;
let DespachoModel;
let DespachoService;

before(async () => {
  mockModulo("../../src/services/snapshot.service.js", {
    leerBodegas: async (bodegas) => filas.filter((f) => bodegas.includes(f.bodega)),
    leerBodegasItems: async (bodegas, codigos) =>
      filas.filter((f) => bodegas.includes(f.bodega) && codigos.includes(f.codigo_item)),
  });
  mockModulo("../../src/models/Capacidad.model.js", {
    mapaCapacidades: async () => capacidades,
    factoresDeItem: async () => new Map(),
  });
  mockModulo("../../src/models/Config.model.js", {
    obtener: async () => ({
      llano: { A: 1, B: 3, C: 5 },
      machado: { A: 2, B: 4, C: 6 },
      general: { periodoCubrimiento: null },
    }),
    // Priorización APAGADA (default). Machado no la lee nunca; Llano sí, y con
    // `activa:false` debe comportarse igual que antes del cambio.
    obtenerPriorizacion: async () => ({ activa: false }),
  });
  mockModulo("../../src/models/PortafolioExtra.model.js", {
    codigosDe: async () => new Set(),
    extrasSinOrigen: async () => [],
  });
  mockModulo("../../src/models/Catalogo.model.js", { porCodigos: async () => new Map() });

  // Para el modelo/servicio de despachos (aFilaItem y Pendiente_carga).
  mockModulo("../../src/config/supabase.js", { supabase: { from: (t) => bd.supabase.from(t) } });
  mockModulo("../../src/services/notificacionesTraslado.service.js", {
    notificarRecoleccionCerrada: async () => {},
    enviarComparativoAuditoria: async () => {},
    enviarErrorSiesa: async () => {},
    enviarInciertoSiesa: async () => {},
    enviarManifiestoCarga: async () => {},
  });
  mockModulo("../../src/services/requisicion.service.js", {
    enviarRequisicion: async () => ({ estado: "enviado" }),
  });
  mockModulo("../../src/services/siesaTransito.consulta.js", { consultaConfigurada: () => false });
  mockModulo("../../src/services/siesaStock.service.js", {
    getStockLote: async () => stockPorCodigo,
  });
  mockModulo("../../src/services/analitica.service.js", { analitica: async () => ({}) });

  // El servicio real de SIESA (sin mockear el cálculo del sugerido).
  const siesa = await import("../../src/services/siesa.service.js");
  getProductosLlano = siesa.getProductosLlano;
  ({ listarFlujos } = await import("../../src/config/flujos.js"));
  DespachoModel = await import("../../src/models/Despacho.model.js");
  DespachoService = await import("../../src/services/despacho.service.js");
});

beforeEach(() => {
  filas = [];
  capacidades = new Map();
  stockPorCodigo = {};
  bd = crearBD({ traslados_despachos: [], traslados_items: [], traslados_firmas: [] });
});

/* ── listarFlujos ────────────────────────────────────────────────────────── */

test("golden: listarFlujos de Machado y General no cambia (sin llave `priorizacion`)", () => {
  const flujos = listarFlujos();
  const sinLlano = flujos.filter((f) => f.id !== "llano");
  igualAlGolden("listarFlujos.machado-general.json", sinLlano);
  for (const f of sinLlano) {
    assert.equal(Object.hasOwn(f, "priorizacion"), false, `${f.id} no declara la capacidad`);
  }
});

/* ── getProductosLlano ───────────────────────────────────────────────────── */

function cargarMachado() {
  filas = [
    fila(ORIGEN_MACHADO, "1", { disponible: 30, cam: ACTIVO }),
    fila(DESTINO_MACHADO, "1", { disponible: 12, consumo: 3, cam: ACTIVO }),
    fila(ORIGEN_MACHADO, "2", { disponible: 5, cam: ACTIVO }),
    fila(DESTINO_MACHADO, "2", { disponible: 0, consumo: 0, cam: ACTIVO }),
    fila(ORIGEN_MACHADO, "3", { disponible: 100, cam: ACTIVO }),
    fila(DESTINO_MACHADO, "3", { disponible: 80, consumo: 9, cam: ACTIVO }),
    // Sin CAM activo: no sale.
    fila(ORIGEN_MACHADO, "4", { disponible: 9, cam: "OTRO" }),
    fila(DESTINO_MACHADO, "4", { disponible: 1, cam: "OTRO" }),
  ];
  conCapacidad("1", 50);
  conCapacidad("2", 20);
  conCapacidad("3", 60);
  conCapacidad("4", 10);
}

test("golden: getProductosLlano de Machado (sin clase, sin bucket, sin stock_seguridad)", async () => {
  cargarMachado();
  const r = await getProductosLlano({ origen: ORIGEN_MACHADO, destino: DESTINO_MACHADO });
  assert.equal(r.error, undefined);
  assert.equal(r.data.length, 3, "los tres con CAM activo y capacidad");
  igualAlGolden("productos.machado.json", r);
  for (const p of r.data) {
    assert.equal(Object.hasOwn(p, "bucket"), false);
    assert.equal(Object.hasOwn(p, "stock_seguridad"), false);
  }
});

function cargarLlano() {
  filas = [
    fila(ORIGEN_LLANO, "10", { disponible: 40, cat: "CATEGORIA TIPO A" }),
    fila(DESTINO_LLANO, "10", { disponible: 0, consumo: 4, cat: "CATEGORIA TIPO A" }),
    fila(ORIGEN_LLANO, "11", { disponible: 40, cat: "CATEGORIA TIPO B" }),
    fila(DESTINO_LLANO, "11", { disponible: 6, consumo: 2, cat: "CATEGORIA TIPO B" }),
    fila(ORIGEN_LLANO, "12", { disponible: 40, cat: "CATEGORIA TIPO C" }),
    fila(DESTINO_LLANO, "12", { disponible: 0, consumo: 1, cat: "CATEGORIA TIPO C" }),
    fila(ORIGEN_LLANO, "13", { disponible: 40, cat: "SIN CLASIFICACION" }),
    fila(DESTINO_LLANO, "13", { disponible: 3, consumo: 5, cat: "SIN CLASIFICACION" }),
  ];
  conCapacidad("10", 30);
  conCapacidad("11", 24);
  conCapacidad("12", 10);
  conCapacidad("13", 15);
}

test("golden: getProductosLlano de Llano con la priorización APAGADA es idéntico a hoy", async () => {
  cargarLlano();
  const r = await getProductosLlano({ origen: ORIGEN_LLANO, destino: DESTINO_LLANO });
  assert.equal(r.error, undefined);
  assert.equal(r.data.length, 4);
  igualAlGolden("productos.llano-flag-off.json", r);
  for (const p of r.data) {
    assert.equal(Object.hasOwn(p, "bucket"), false, "sin bandera no hay bucket");
    assert.equal(Object.hasOwn(p, "stock_seguridad"), false, "sin bandera no hay stock_seguridad");
  }
});

/* ── aFilaItem (vía create) ──────────────────────────────────────────────── */

test("golden: la fila de traslados_items de un ítem de Machado no cambia (aFilaItem)", async () => {
  await DespachoModel.create({
    flujo: "machado",
    origen: ORIGEN_MACHADO,
    destino: DESTINO_MACHADO,
    items: [
      {
        codigo_item: "1",
        descripcion: "ITEM 1",
        unidad_medida: "UND",
        factor: 1,
        rotacion: "N/A",
        grupo: "G1",
        categoria: null,
        stock_origen: 30,
        stock_destino: 12,
        consumo_destino: 3,
        stock_seguridad: 9,
        sugerido: 38,
        volumen: 250,
        cantidad: 38,
      },
      { codigo_item: "2", descripcion: "ITEM 2", cantidad: 5 },
    ],
  });
  // Sin `id` (uuid aleatorio) ni `despacho_id` (uuid): el resto es lo que persiste.
  const filasItems = bd.tablas.traslados_items.map(({ id, despacho_id, ...resto }) => resto);
  assert.equal(filasItems.length, 2);
  igualAlGolden("aFilaItem.machado.json", filasItems);
  for (const f of filasItems) {
    assert.equal(Object.hasOwn(f, "clase"), false);
    assert.equal(Object.hasOwn(f, "bucket"), false);
  }
});

/* ── Pendiente_carga (auto-clasificación) ────────────────────────────────── */

test("golden: al pasar a Pendiente_carga un despacho de Machado clasifica igual que hoy", async () => {
  const D = "d0000000-0000-4000-8000-000000000001";
  const item = (n, over = {}) => ({
    id: `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    despacho_id: D,
    codigo_item: String(2000 + n),
    descripcion: `Producto ${n}`,
    unidad_medida: "UND",
    factor: 1,
    cantidad_admin: 10,
    cantidad_despachador: null,
    cantidad_auditor: null,
    agotado: false,
    motivo: null,
    recolectado_por: null,
    no_recibido: false,
    ...over,
  });
  bd.tablas.traslados_despachos.push({
    id: D,
    estado: "En_recoleccion",
    flujo: "machado",
    origen: ORIGEN_MACHADO,
    destino: DESTINO_MACHADO,
    inactivo: false,
    despachador_id: "x@merkahorrosas.com",
    criterios: [],
    admin_id: null,
    parte_num: null,
  });
  bd.tablas.traslados_items.push(
    item(0, { cantidad_despachador: 4, recolectado_por: "x@merkahorrosas.com" }), // parcial
    item(1), // sin tocar, sin stock → Agotado
    item(2, { cantidad_despachador: 0 }), // 0 sin motivo, con stock → Fantasma
    item(3, { cantidad_despachador: 0, motivo: "Corta fecha" }), // decisión humana: no se toca
    item(4, { cantidad_despachador: 10, recolectado_por: "x@merkahorrosas.com" }), // completo
  );
  stockPorCodigo = {
    2001: { disponible: 0 },
    2002: { disponible: 7 },
  };

  await DespachoService.cambiarEstado(D, "Pendiente_carga");

  const finales = bd.tablas.traslados_items.map(
    ({ id, despacho_id, ...resto }) => resto,
  );
  igualAlGolden("pendiente-carga.machado.json", finales);
  // Los tres motivos automáticos existen: la prueba no es trivialmente vacía.
  assert.deepEqual(
    finales.map((i) => i.motivo),
    ["surtido_parcial", "sin_stock", "inventario_inflado", "Corta fecha", null],
  );
});
