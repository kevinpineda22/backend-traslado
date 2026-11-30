import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

/* =============================================================================
   getProductosLlano + priorización (spec D2 R2.4 / tasks S1.5).
   Con la bandera prendida, las filas de Llano suman `bucket` y `stock_seguridad`
   (la `clase` ya viaja). Con la bandera apagada, o en Machado, no cambia nada
   (los golden de test/golden lo fijan byte a byte).
   ============================================================================= */

const ORIGEN = "00301";
const DESTINO = "00401";

let getProductosLlano;
let filas = [];
let capacidades = new Map();
let prio = { activa: true };
let lecturasPrio = 0;

const fila = (bodega, codigo, { disponible = 10, consumo = 0, cat = "CATEGORIA TIPO A" } = {}) => ({
  bodega,
  codigo_item: codigo,
  descripcion: `ITEM ${codigo}`,
  um: "UND",
  um_orden: "UND",
  factor: 1,
  volumen: null,
  inventario: disponible,
  disponible,
  consumo_promedio: consumo,
  periodo_cubrimiento: 0,
  rotacion: "",
  criterios: { CAT: cat },
});

const conCapacidad = (codigo, capacidad) =>
  capacidades.set(codigo, [{ capacidad, unidad: "", factor: null, multi_um: false }]);

before(async () => {
  const mayor = Number(process.versions.node.split(".")[0]);
  const m = (ruta, e) => mock.module(ruta, mayor >= 24 ? { exports: e } : { namedExports: e });
  m("../src/services/snapshot.service.js", {
    leerBodegas: async () => filas,
    leerBodegasItems: async () => [],
  });
  m("../src/models/Capacidad.model.js", {
    mapaCapacidades: async () => capacidades,
    factoresDeItem: async () => new Map(),
  });
  m("../src/models/Config.model.js", {
    obtener: async () => ({
      llano: { A: 1, B: 3, C: 5 },
      machado: { A: 1, B: 3, C: 5 },
      general: { periodoCubrimiento: null },
    }),
    obtenerPriorizacion: async () => {
      lecturasPrio += 1;
      return prio;
    },
  });
  m("../src/config/supabase.js", { supabase: {} });
  m("../src/models/PortafolioExtra.model.js", { codigosDe: async () => new Set(), extrasSinOrigen: async () => [] });
  m("../src/models/Catalogo.model.js", { porCodigos: async () => new Map() });
  ({ getProductosLlano } = await import("../src/services/siesa.service.js"));
});

beforeEach(() => {
  filas = [];
  capacidades = new Map();
  prio = { activa: true };
  lecturasPrio = 0;
});

const productos = async (destino = DESTINO, origen = ORIGEN) => {
  const r = await getProductosLlano({ origen, destino });
  assert.equal(r.error, undefined);
  return r.data;
};
const por = (lista, codigo) => lista.find((p) => p.codigo_item === codigo);

test("bandera prendida: cada fila trae clase, bucket y stock_seguridad (cadencias del flujo)", async () => {
  filas = [
    fila(ORIGEN, "1"), fila(DESTINO, "1", { disponible: 0, consumo: 4, cat: "CATEGORIA TIPO A" }), // A agotado → 1
    fila(ORIGEN, "2"), fila(DESTINO, "2", { disponible: 3, consumo: 4, cat: "CATEGORIA TIPO A" }), // seg A = 4×1 → 2
    fila(ORIGEN, "3"), fila(DESTINO, "3", { disponible: 5, consumo: 2, cat: "CATEGORIA TIPO B" }), // seg B = 2×3 = 6 → 5
    fila(ORIGEN, "4"), fila(DESTINO, "4", { disponible: 50, consumo: 2, cat: "CATEGORIA TIPO C" }), // → 8
    fila(ORIGEN, "5"), fila(DESTINO, "5", { disponible: 0, consumo: 2, cat: "SIN CLASIFICACION" }), // → 9
  ];
  for (const c of ["1", "2", "3", "4", "5"]) conCapacidad(c, 100);

  const lista = await productos();
  assert.equal(lista.length, 5);
  assert.deepEqual(
    lista.map((p) => [p.codigo_item, p.clase, p.bucket, p.stock_seguridad]),
    [
      ["1", "A", 1, 4],
      ["2", "A", 2, 4],
      ["3", "B", 5, 6],
      ["4", "C", 8, 10],
      ["5", "ninguno", 9, 0],
    ],
  );
});

test("un código con varias UM: todas las filas comparten bucket y stock_seguridad", async () => {
  filas = [fila(ORIGEN, "7"), fila(DESTINO, "7", { disponible: 0, consumo: 3 })];
  capacidades.set("7", [
    { capacidad: 4, unidad: "CJ", factor: 12, multi_um: false },
    { capacidad: 2, unidad: "BL", factor: 24, multi_um: false },
  ]);
  const lista = await productos();
  assert.equal(lista.length, 2, "dos filas, una por UM");
  assert.deepEqual(lista.map((p) => p.bucket), [1, 1]);
  assert.deepEqual(lista.map((p) => p.stock_seguridad), [3, 3]);
});

test("bandera apagada: no hay bucket ni stock_seguridad", async () => {
  prio = { activa: false };
  filas = [fila(ORIGEN, "1"), fila(DESTINO, "1", { disponible: 0, consumo: 4 })];
  conCapacidad("1", 30);
  const [p] = await productos();
  assert.equal(Object.hasOwn(p, "bucket"), false);
  assert.equal(Object.hasOwn(p, "stock_seguridad"), false);
  assert.equal(p.clase, "A", "la clase ya viajaba antes del cambio");
});

test("config sin la clave (fila ausente → defaults apagados): igual que apagada", async () => {
  prio = {};
  filas = [fila(ORIGEN, "1"), fila(DESTINO, "1", { disponible: 0, consumo: 4 })];
  conCapacidad("1", 30);
  const [p] = await productos();
  assert.equal(Object.hasOwn(p, "bucket"), false);
});

test("Machado con la bandera prendida: ni se lee la config ni se agregan campos", async () => {
  filas = [
    fila("PV001", "1", { disponible: 30 }), fila("01201", "1", { disponible: 5, consumo: 2 }),
  ];
  for (const f of filas) f.criterios = { CAT: "", CAM: "PORTAFOLIO ACTIVO MACHADO" };
  conCapacidad("1", 50);
  const [p] = await productos("01201", "PV001");
  assert.equal(Object.hasOwn(p, "bucket"), false);
  assert.equal(Object.hasOwn(p, "stock_seguridad"), false);
  assert.equal(lecturasPrio, 0, "Machado no consulta la clave priorizacion");
});

test("las filas conservan el orden de siempre (el orden por prioridad es del front)", async () => {
  filas = [
    fila(ORIGEN, "1"), fila(DESTINO, "1", { disponible: 90, consumo: 1, cat: "CATEGORIA TIPO C" }),
    fila(ORIGEN, "2"), fila(DESTINO, "2", { disponible: 0, consumo: 9, cat: "CATEGORIA TIPO A" }),
  ];
  conCapacidad("1", 100);
  conCapacidad("2", 100);
  const lista = await productos();
  assert.deepEqual(lista.map((p) => p.codigo_item), ["1", "2"]);
  assert.deepEqual(lista.map((p) => p.bucket), [8, 1]);
  assert.ok(por(lista, "2").bucket < por(lista, "1").bucket);
});
