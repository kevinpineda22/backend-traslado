import { test, mock, before } from "node:test";
import assert from "node:assert/strict";

/* usaPriorizacion(flujo, config): capacidad del flujo Y bandera de runtime. */

let usaPriorizacion;

before(async () => {
  const mayor = Number(process.versions.node.split(".")[0]);
  const m = (ruta, e) => mock.module(ruta, mayor >= 24 ? { exports: e } : { namedExports: e });
  m("../src/config/supabase.js", { supabase: {} });
  m("../src/services/snapshot.service.js", { leerBodegas: async () => [], leerBodegasItems: async () => [] });
  m("../src/models/Capacidad.model.js", { mapaCapacidades: async () => new Map(), factoresDeItem: async () => new Map() });
  m("../src/models/Config.model.js", { obtener: async () => ({}), obtenerPriorizacion: async () => ({ activa: false }) });
  m("../src/models/PortafolioExtra.model.js", { codigosDe: async () => new Set(), extrasSinOrigen: async () => [] });
  m("../src/models/Catalogo.model.js", { porCodigos: async () => new Map() });
  ({ usaPriorizacion } = await import("../src/services/siesa.service.js"));
});

const llano = { id: "llano", priorizacion: true };
const machado = { id: "machado" };

test("Llano con la bandera prendida: sí", () => {
  assert.equal(usaPriorizacion(llano, { activa: true }), true);
});

test("Llano con la bandera apagada, ausente o inválida: no", () => {
  assert.equal(usaPriorizacion(llano, { activa: false }), false);
  assert.equal(usaPriorizacion(llano, {}), false);
  assert.equal(usaPriorizacion(llano, undefined), false);
  assert.equal(usaPriorizacion(llano, { activa: "true" }), false);
});

test("Machado (sin capacidad) nunca, aunque la bandera esté prendida", () => {
  assert.equal(usaPriorizacion(machado, { activa: true }), false);
  assert.equal(usaPriorizacion(undefined, { activa: true }), false);
  assert.equal(usaPriorizacion(null, { activa: true }), false);
});
