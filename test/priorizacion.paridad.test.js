import { test, mock, before } from "node:test";
import assert from "node:assert/strict";
import { COLA, COLA_PARTES, RESOLUCION } from "./fixtures/priorizacionParidad.js";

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

/* ── Resolucion (R*): estadoPorUsuario + calcularResolucion contra los mismos fixtures que el SQL ── */

test("ESTADOS_NO_BLOQUEANTES se exporta y es exactamente {terminada, liberada} (el SQL lo repite literal)", async () => {
  const { ESTADOS_NO_BLOQUEANTES } = await import("../src/services/priorizacionResolucion.js");
  assert.ok(ESTADOS_NO_BLOQUEANTES instanceof Set);
  assert.deepEqual([...ESTADOS_NO_BLOQUEANTES].sort(), ["liberada", "terminada"]);
});

for (const caso of RESOLUCION) {
  // El orden de las sesiones no puede cambiar el veredicto (el empate de abierta_at lo decide el estado).
  for (const [orden, sesiones] of [
    ["orden original", caso.sesiones],
    ["orden inverso", [...caso.sesiones].reverse()],
  ]) {
    test(`paridad ${caso.id} (${orden}): ${caso.descripcion}`, async () => {
      const Resolucion = await import("../src/services/priorizacionResolucion.js");
      const r = Resolucion.calcularResolucion(caso.filas, Resolucion.estadoPorUsuario(sesiones));
      assert.deepEqual(
        { en_cola: r.en_cola, bloqueantes: r.bloqueada_por.length > 0, resuelta: r.resuelta },
        caso.esperado,
      );
    });
  }
}
