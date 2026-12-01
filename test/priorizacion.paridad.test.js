import { test, mock, before } from "node:test";
import assert from "node:assert/strict";
import { COLA, COLA_PARTES } from "./fixtures/priorizacionParidad.js";

/* Paridad JS <-> SQL (GX.6): cada fixture C* corre por `analizarCola`; sql/tests/049 lo replica por id. */

let analizarCola;

before(async () => {
  const mayor = Number(process.versions.node.split(".")[0]);
  const exportaciones = { supabase: { from: () => ({}), rpc: async () => ({}) } };
  mock.module(
    "../src/config/supabase.js",
    mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones },
  );
  ({ analizarCola } = await import("../src/services/priorizacion.service.js"));
});

for (const caso of COLA) {
  test(`paridad ${caso.id}: ${caso.descripcion}`, () => {
    const { pendientes, restantes } = analizarCola(caso.filas, caso.usuario);
    assert.deepEqual({ pendientes, restantes }, caso.esperado);
  });
}

// C13: mismo filtro de partes vivas que `vivasDe` (estado vivo y no inactiva) antes de analizar.
const ESTADOS_VIVOS = new Set(["Creado", "En_recoleccion"]);
for (const caso of COLA_PARTES) {
  test(`paridad ${caso.id}: ${caso.descripcion}`, () => {
    const vivas = new Set(
      caso.partes.filter((d) => ESTADOS_VIVOS.has(d.estado) && d.inactivo !== true).map((d) => d.id),
    );
    const filas = caso.filas.filter((f) => vivas.has(f.despacho_id));
    const { pendientes, restantes } = analizarCola(filas, caso.usuario);
    assert.deepEqual({ pendientes, restantes }, caso.esperado);
  });
}
