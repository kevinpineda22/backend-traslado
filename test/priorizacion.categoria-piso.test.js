import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { categoriasPisoDe, esItemPiso, normalizarCategoria } from "../src/services/categoriaPiso.js";

/* =============================================================================
   Normalizador de categorías de piso (069): espejo de `traslados_norm_categoria`.
   La fixture es la MISMA de los pares literales del check B8 de sql/tests/069_bloque_piso_checks.sql.
   ============================================================================= */

const pares = JSON.parse(readFileSync(new URL("./fixtures/categorias-piso-paridad.json", import.meta.url), "utf8"));
const checks = readFileSync(new URL("../sql/tests/069_bloque_piso_checks.sql", import.meta.url), "utf8");

test("paridad: cada par de la fixture normaliza al valor esperado", () => {
  assert.ok(pares.length >= 16);
  for (const { entrada, esperado } of pares) {
    assert.equal(normalizarCategoria(entrada), esperado, `normalizar(${JSON.stringify(entrada)})`);
  }
});

test("paridad con SQL: el check B8 tiene los mismos pares literales que la fixture", () => {
  const sqlLit = (v) => (v === null ? "NULL" : `'${v}'`);
  for (const { entrada, esperado } of pares) {
    assert.ok(
      checks.includes(`(${sqlLit(entrada)}, ${sqlLit(esperado)})`),
      `falta el par (${sqlLit(entrada)}, ${sqlLit(esperado)}) en el check B8`,
    );
  }
});

test("igualdad exacta, nunca subcadena: BICARBONATO y CARBONATO no son CARBON", () => {
  const lista = categoriasPisoDe({ bloquePisoActivo: true, categoriasPisoLlano: ["CARBON", "Pañitos"] });
  assert.deepEqual(lista, ["CARBON", "PANITOS"]);
  assert.equal(esItemPiso({ categoria: "carbón " }, lista), true);
  assert.equal(esItemPiso({ categoria: "PAÑITOS" }, lista), true);
  assert.equal(esItemPiso({ categoria: "BICARBONATO" }, lista), false);
  assert.equal(esItemPiso({ categoria: "CARBONATO" }, lista), false);
  assert.equal(esItemPiso({ categoria: null }, lista), false);
  assert.equal(esItemPiso({}, lista), false);
  assert.equal(esItemPiso({ categoria: "CARBON" }, []), false);
});

test("categoriasPisoDe: interruptor apagado, ausente o sin nombres devuelve []", () => {
  const cats = ["CARBON", "TAMPONES"];
  assert.deepEqual(categoriasPisoDe({ bloquePisoActivo: false, categoriasPisoLlano: cats }), []);
  assert.deepEqual(categoriasPisoDe({ categoriasPisoLlano: cats }), []);
  assert.deepEqual(categoriasPisoDe({ bloquePisoActivo: true, categoriasPisoLlano: [] }), []);
  assert.deepEqual(categoriasPisoDe({ bloquePisoActivo: true, categoriasPisoLlano: ["  ", null] }), []);
  assert.deepEqual(categoriasPisoDe(null), []);
  assert.deepEqual(categoriasPisoDe(undefined), []);
});

test("categoriasPisoDe: deduplica por clave normalizada", () => {
  assert.deepEqual(
    categoriasPisoDe({ bloquePisoActivo: true, categoriasPisoLlano: ["Carbón", "CARBON", " carbon"] }),
    ["CARBON"],
  );
});
