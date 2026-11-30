import { test } from "node:test";
import assert from "node:assert/strict";
import { calcularBucket, compararPrioridad } from "../src/services/priorizacionBuckets.js";

/* =============================================================================
   Buckets de prioridad de Llano (spec D2). 1..9, por CÓDIGO (no por fila de UM).
     1 A inv=0 | 2 A inv>0 y inv<=seguridad | 3 B inv=0 | 4 C inv=0
     5 B inv>0 y inv<=seguridad | 6 resto A | 7 resto B | 8 resto C | 9 sin clasificación
   stock_seguridad = consumo × cadencia[clase]. El tránsito no se resta.
   ============================================================================= */

const CAD = { A: 1, B: 3, C: 5 };
const b = (clase, inventario, consumo) => calcularBucket({ clase, inventario, consumo, cadencias: CAD });

test("A sin inventario es bucket 1; B sin inventario 3; C sin inventario 4", () => {
  assert.equal(b("A", 0, 10).bucket, 1);
  assert.equal(b("B", 0, 10).bucket, 3);
  assert.equal(b("C", 0, 10).bucket, 4);
});

test("A con inventario <= seguridad es bucket 2; sobre la seguridad cae a 6", () => {
  // seguridad A = 10 × 1 = 10
  assert.deepEqual(b("A", 10, 10), { bucket: 2, stock_seguridad: 10 });
  assert.deepEqual(b("A", 11, 10), { bucket: 6, stock_seguridad: 10 });
});

test("B con inventario <= seguridad es bucket 5; sobre la seguridad cae a 7", () => {
  // seguridad B = 4 × 3 = 12
  assert.deepEqual(b("B", 12, 4), { bucket: 5, stock_seguridad: 12 });
  assert.deepEqual(b("B", 13, 4), { bucket: 7, stock_seguridad: 12 });
});

test("C con inventario > 0 es bucket 8 (no hay bucket de seguridad para C)", () => {
  assert.equal(b("C", 1, 10).bucket, 8);
  assert.equal(b("C", 5, 1).bucket, 8);
});

test("clase 'ninguno' (o ausente) es bucket 9 aunque el inventario sea 0", () => {
  assert.equal(b("ninguno", 0, 10).bucket, 9);
  assert.equal(b("ninguno", 50, 10).bucket, 9);
  assert.equal(b(undefined, 0, 10).bucket, 9);
  assert.equal(b(null, 3, 1).bucket, 9);
});

test("consumo 0 con inventario > 0: seguridad 0 y bucket 6 (A) / 7 (B)", () => {
  assert.deepEqual(b("A", 5, 0), { bucket: 6, stock_seguridad: 0 });
  assert.deepEqual(b("B", 5, 0), { bucket: 7, stock_seguridad: 0 });
});

test("la clase se normaliza (minúscula, espacios)", () => {
  assert.equal(b(" a ", 0, 1).bucket, 1);
  assert.equal(b("b", 0, 1).bucket, 3);
});

test("inventario negativo se trata como 0 (bucket de agotado)", () => {
  assert.equal(b("A", -4, 2).bucket, 1);
});

test("las cadencias vienen de la config: cambiar la cadencia de A mueve el umbral", () => {
  const r = calcularBucket({ clase: "A", inventario: 15, consumo: 10, cadencias: { A: 2, B: 3, C: 5 } });
  assert.deepEqual(r, { bucket: 2, stock_seguridad: 20 });
});

test("entradas no numéricas no rompen: consumo/inventario basura valen 0", () => {
  assert.deepEqual(calcularBucket({ clase: "A", inventario: "x", consumo: undefined, cadencias: CAD }), {
    bucket: 1,
    stock_seguridad: 0,
  });
});

test("compararPrioridad: bucket ascendente y, dentro del bucket, consumo descendente", () => {
  const items = [
    { codigo_item: "a", bucket: 3, consumo_destino: 10 },
    { codigo_item: "b", bucket: 3, consumo_destino: 25 },
    { codigo_item: "c", bucket: 1, consumo_destino: 1 },
    { codigo_item: "d", bucket: 9, consumo_destino: 99 },
  ];
  assert.deepEqual(
    items.sort(compararPrioridad).map((i) => i.codigo_item),
    ["c", "b", "a", "d"],
  );
});

test("compararPrioridad: empate total desempata por código (orden estable y determinista)", () => {
  const items = [
    { codigo_item: "20", bucket: 2, consumo_destino: 5 },
    { codigo_item: "10", bucket: 2, consumo_destino: 5 },
  ];
  assert.deepEqual(items.sort(compararPrioridad).map((i) => i.codigo_item), ["10", "20"]);
});

test("compararPrioridad: sin bucket va al final", () => {
  const items = [
    { codigo_item: "x", consumo_destino: 100 },
    { codigo_item: "y", bucket: 8, consumo_destino: 1 },
  ];
  assert.deepEqual(items.sort(compararPrioridad).map((i) => i.codigo_item), ["y", "x"]);
});
