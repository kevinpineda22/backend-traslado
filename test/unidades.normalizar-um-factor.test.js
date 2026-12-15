import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizarUmFactor } from "../src/config/unidadesForzadas.js";

// El helper avisa con console.warn al corregir; se silencia para no ensuciar la salida.
const silenciar = (fn) => {
  const original = console.warn;
  const avisos = [];
  console.warn = (m) => avisos.push(m);
  try {
    return { r: fn(), avisos };
  } finally {
    console.warn = original;
  }
};

test("UND con factor 25 se corrige a factor 1 y avisa con el código", () => {
  const { r, avisos } = silenciar(() => normalizarUmFactor("UND", 25, "185325"));
  assert.deepEqual(r, { unidad_medida: "UND", factor: 1 });
  assert.equal(avisos.length, 1);
  assert.match(avisos[0], /185325/);
});

test("UM vacía o 'und' en minúscula también es UND con factor 1", () => {
  assert.deepEqual(silenciar(() => normalizarUmFactor("", 6)).r, { unidad_medida: "UND", factor: 1 });
  assert.deepEqual(silenciar(() => normalizarUmFactor(null, 6)).r, { unidad_medida: "UND", factor: 1 });
  assert.deepEqual(silenciar(() => normalizarUmFactor("und", 25)).r, { unidad_medida: "UND", factor: 1 });
});

test("P25 con factor 25 y P6 con factor 6 no cambian ni avisan", () => {
  const a = silenciar(() => normalizarUmFactor("P25", 25, "1222"));
  assert.deepEqual(a.r, { unidad_medida: "P25", factor: 25 });
  assert.equal(a.avisos.length, 0);
  const b = silenciar(() => normalizarUmFactor("P6", "6", "1231"));
  assert.deepEqual(b.r, { unidad_medida: "P6", factor: 6 });
  assert.equal(b.avisos.length, 0);
});

test("empaque conocido sin factor válido toma el canónico", () => {
  assert.equal(silenciar(() => normalizarUmFactor("P6", undefined)).r.factor, 6);
  assert.equal(silenciar(() => normalizarUmFactor("P25", null)).r.factor, 25);
  assert.equal(silenciar(() => normalizarUmFactor("P30", 0)).r.factor, 30);
  assert.equal(silenciar(() => normalizarUmFactor("P15", "abc")).r.factor, 15);
});

test("UM desconocida conserva el factor positivo dado; sin factor queda en 1", () => {
  assert.deepEqual(silenciar(() => normalizarUmFactor("CJ", 12)).r, { unidad_medida: "CJ", factor: 12 });
  assert.deepEqual(silenciar(() => normalizarUmFactor("CJ", undefined)).r, { unidad_medida: "CJ", factor: 1 });
});

test("empaque conocido con factor no canónico se respeta pero avisa (P15 de Machado = 12, P25+1, P6+25)", () => {
  const a = silenciar(() => normalizarUmFactor("P25", 1, "1222"));
  assert.deepEqual(a.r, { unidad_medida: "P25", factor: 1 });
  assert.equal(a.avisos.length, 1);
  assert.match(a.avisos[0], /1222/);
  const b = silenciar(() => normalizarUmFactor("P6", 25, "1231"));
  assert.deepEqual(b.r, { unidad_medida: "P6", factor: 25 });
  assert.equal(b.avisos.length, 1);
  const c = silenciar(() => normalizarUmFactor("P15", 12, "999"));
  assert.equal(c.r.factor, 12);
});
