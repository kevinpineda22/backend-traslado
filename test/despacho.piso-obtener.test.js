import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Bloque de piso (069): `DespachoService.obtener` marca `piso` en cada ítem — es la ÚNICA fuente de
   `piso` para el panel del despachador (el front no normaliza). Solo con grupo, Llano con priorización
   activa, interruptor prendido y lista con nombres. En cualquier otro caso el payload sale IGUAL que
   antes (sin la clave) y un fallo de la config no tumba el detalle.
   ============================================================================= */

const D = "d0000000-0000-4000-8000-000000000069";
const GRUPO = "c0000000-0000-4000-8000-000000000069";
const LLANO = "00401";

let bd;
let config;
let configFalla;
let DespachoService;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/config/supabase.js", { supabase: { from: (t) => bd.supabase.from(t), rpc: (n, a) => bd.supabase.rpc(n, a) } });
  mockModulo("../src/models/Config.model.js", {
    obtener: async () => ({ llano: { A: 1, B: 3, C: 5 }, machado: {}, general: {} }),
    obtenerPriorizacion: async () => {
      if (configFalla) throw new Error("db caída");
      return config;
    },
  });
  mockModulo("../src/services/notificacionesTraslado.service.js", {
    notificarRecoleccionCerrada: async () => {},
    enviarComparativoAuditoria: async () => {},
    enviarErrorSiesa: async () => {},
    enviarInciertoSiesa: async () => {},
    enviarManifiestoCarga: async () => {},
  });
  mockModulo("../src/services/requisicion.service.js", { enviarRequisicion: async () => ({ estado: "enviado" }) });
  mockModulo("../src/services/siesaTransito.consulta.js", { consultaConfigurada: () => false });
  mockModulo("../src/services/siesaStock.service.js", { getStockLote: async () => ({}) });
  mockModulo("../src/services/siesa.service.js", { fichaDeItem: async () => ({}) });
  mockModulo("../src/services/analitica.service.js", { analitica: async () => ({}) });
  DespachoService = await import("../src/services/despacho.service.js");
});

const item = (n, categoria) => ({
  id: `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  despacho_id: D,
  codigo_item: `P${n}`,
  descripcion: `Producto ${n}`,
  categoria,
});

beforeEach(() => {
  configFalla = false;
  config = {
    activa: true,
    cupoInicial: 120,
    cupoExtra: 40,
    bloquePisoActivo: true,
    categoriasPisoLlano: ["CARBON", "Pañitos"],
  };
  bd = crearBD({
    traslados_despachos: [
      { id: D, flujo: "llano", origen: "00301", destino: LLANO, estado: "En_recoleccion", grupo_id: GRUPO, inactivo: false },
    ],
    traslados_items: [item(1, "carbón "), item(2, "PAÑITOS"), item(3, "BICARBONATO"), item(4, null), item(5, "ARROZ")],
    traslados_firmas: [],
  });
});

const pisos = (d) => d.traslados_items.map((it) => it.piso);

test("con grupo, Llano activo, interruptor prendido y lista: marca piso por igualdad exacta normalizada", async () => {
  const d = await DespachoService.obtener(D);
  assert.deepEqual(pisos(d), [true, true, false, false, false]);
});

test("interruptor apagado, lista vacía o priorización inactiva: sin la clave piso", async () => {
  for (const cambio of [{ bloquePisoActivo: false }, { categoriasPisoLlano: [] }, { activa: false }]) {
    config = { ...config, ...cambio };
    const d = await DespachoService.obtener(D);
    assert.ok(d.traslados_items.every((it) => !("piso" in it)), JSON.stringify(cambio));
  }
});

test("sin grupo o fuera de Llano: sin la clave piso y sin leer la config", async () => {
  bd.tablas.traslados_despachos[0].grupo_id = null;
  assert.ok((await DespachoService.obtener(D)).traslados_items.every((it) => !("piso" in it)));
  bd.tablas.traslados_despachos[0].grupo_id = GRUPO;
  bd.tablas.traslados_despachos[0].destino = "01201"; // Machado
  assert.ok((await DespachoService.obtener(D)).traslados_items.every((it) => !("piso" in it)));
});

test("si la config falla, el detalle sale igual (sin piso) y sin error", async () => {
  configFalla = true;
  const original = console.error;
  console.error = () => {};
  try {
    const d = await DespachoService.obtener(D);
    assert.equal(d.traslados_items.length, 5);
    assert.ok(d.traslados_items.every((it) => !("piso" in it)));
  } finally {
    console.error = original;
  }
});

test("un despacho inexistente sigue devolviendo null", async () => {
  assert.equal(await DespachoService.obtener("d0000000-0000-4000-8000-0000000000ff"), null);
});

test("piso por UNIDAD: una presentación de piso marca a todas las filas del mismo codigo_item", async () => {
  bd.tablas.traslados_items.push({ ...item(6, "ARROZ"), codigo_item: "P1" }); // misma unidad que P1 (CARBON)
  const d = await DespachoService.obtener(D);
  assert.deepEqual(d.traslados_items.filter((it) => it.codigo_item === "P1").map((it) => it.piso), [true, true]);
  assert.equal(d.traslados_items.find((it) => it.codigo_item === "P5").piso, false);
});

test("con la 069 ausente en la base (PGRST202 reciente) no se marca piso aunque el interruptor esté prendido", async () => {
  const Cola = await import("../src/models/Cola.model.js");
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_reclamar = async (args) =>
    "p_categorias_piso" in args
      ? { data: null, error: { code: "PGRST202", message: "Could not find the function public.traslados_reclamar(p_categorias_piso)" } }
      : { data: { sesion: { id: "s" } }, error: null };
  const silencio = console.warn;
  console.warn = () => {};
  try {
    await Cola.reclamar({ grupoId: GRUPO, usuario: "ana", categoriasPiso: ["CARBON"] });
  } finally {
    console.warn = silencio;
  }
  assert.equal(Cola.ausente069Vigente(), true);
  const d = await DespachoService.obtener(D);
  assert.ok(d.traslados_items.every((it) => !("piso" in it)));
  Cola.reiniciarAvisosSoloPruebas();
  assert.equal(Cola.ausente069Vigente(), false);
  assert.deepEqual(pisos(await DespachoService.obtener(D)), [true, true, false, false, false]);
});
