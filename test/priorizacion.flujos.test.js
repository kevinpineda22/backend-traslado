import { test } from "node:test";
import assert from "node:assert/strict";
import { FLUJOS, listarFlujos } from "../src/config/flujos.js";

/* Capacidad `priorizacion` (spec D1 R1.1): SOLO Llano la declara. */

test("Llano declara la capacidad priorizacion; Machado y General no", () => {
  assert.equal(FLUJOS.llano.priorizacion, true);
  assert.equal(Object.hasOwn(FLUJOS.machado, "priorizacion"), false);
  assert.equal(Object.hasOwn(FLUJOS.general, "priorizacion"), false);
});

test("listarFlujos emite `priorizacion: true` solo para Llano", () => {
  const flujos = listarFlujos();
  assert.equal(flujos.find((f) => f.id === "llano").priorizacion, true);
  for (const id of ["machado", "general"]) {
    const f = flujos.find((x) => x.id === id);
    assert.equal(Object.hasOwn(f, "priorizacion"), false, `${id} no emite la llave`);
  }
});

test("el resto de la forma de Llano en listarFlujos no cambia", () => {
  const { priorizacion, ...resto } = listarFlujos().find((f) => f.id === "llano");
  assert.equal(priorizacion, true);
  assert.deepEqual(resto, {
    id: "llano",
    nombre: "Traslado Llano",
    logica: "abc",
    clasifica: true,
    origen: { codigo: "00301", nombre: "Girardota Parque" },
    destinos: [{ codigo: "00401", nombre: "Girardota Llano" }],
  });
});
