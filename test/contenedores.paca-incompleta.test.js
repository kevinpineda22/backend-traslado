import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   PACA INCOMPLETA (044) — pidieron 1 P25 y hay 15 sueltas.

   Antes, con canastillas, el renglón no podía salir de P25: solo se podía meter
   0 o 1 paca. En la bodega se terminó mandando 0 y marcando "inventario inflado"
   (ARROZ SUPREMO, 24/11). Ahora el renglón pasa a UND junto con todo lo que ya
   tenía en canastillas y suelto, en una sola operación.

   `traslados_renglon_a_und` es una función de Postgres; acá se simula con la
   misma regla sobre la base en memoria.
   ============================================================================= */

let bd;
let DespachoService;
let Contenedores;
let ItemModel;

const D = "d0000000-0000-4000-8000-000000000001";
const ANA = "ana@merkahorrosas.com";
const itemId = (n) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function item(n, over = {}) {
  return {
    id: itemId(n),
    despacho_id: D,
    codigo_item: String(1000 + n),
    descripcion: `Producto ${n}`,
    unidad_medida: "P25",
    factor: 25,
    cantidad_admin: 2,
    cantidad_despachador: null,
    cantidad_suelta: null,
    agotado: false,
    motivo: null,
    recolectado_por: null,
    ...over,
  };
}

/** La misma regla que sql/044_renglon_a_und.sql, sobre la base en memoria. */
function rpcRenglonAUnd({ p_item_id, p_despacho_id }) {
  const r = bd.tablas.traslados_items.find((x) => x.id === p_item_id && x.despacho_id === p_despacho_id);
  if (!r) return { ok: false, codigo: "RENGLON_FUERA_DEL_DESPACHO" };
  const f = Number(r.factor) || 1;
  if (String(r.unidad_medida || "UND").toUpperCase() === "UND" || f <= 1) {
    return { ok: true, convertido: false, factor: 1 };
  }
  for (const ci of bd.tablas.traslados_contenedor_items) {
    if (ci.item_id === p_item_id) ci.cantidad = Number(ci.cantidad) * f;
  }
  const mult = (v) => (v == null ? null : Number(v) * f);
  const anterior = r.unidad_medida;
  Object.assign(r, {
    unidad_medida: "UND",
    factor: 1,
    cantidad_admin: mult(r.cantidad_admin),
    cantidad_suelta: mult(r.cantidad_suelta),
    cantidad_despachador: mult(r.cantidad_despachador),
  });
  return { ok: true, convertido: true, factor: f, unidad_anterior: anterior };
}

function mockModulo(ruta, { exports: exportaciones }) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

const renglon = (n) => bd.tablas.traslados_items.find((x) => x.id === itemId(n));
const filaEn = (c, n) =>
  bd.tablas.traslados_contenedor_items.find((f) => f.contenedor_id === c.id && f.item_id === itemId(n));
const nuevo = async (numero) => (await Contenedores.crear(D, numero, ANA)).contenedor;
const meter = (c, n, cantidad, unidad) =>
  Contenedores.asignar(D, ANA, [
    { contenedor_id: c.id, item_id: itemId(n), cantidad, ...(unidad || {}) },
  ]);

before(async () => {
  mockModulo("../src/config/supabase.js", {
    exports: {
      supabase: {
        from: (t) => bd.supabase.from(t),
        rpc: async (fn, args) => {
          assert.equal(fn, "traslados_renglon_a_und");
          return { data: rpcRenglonAUnd(args), error: null };
        },
      },
    },
  });
  mockModulo("../src/services/notificacionesTraslado.service.js", {
    exports: {
      notificarRecoleccionCerrada: async () => {},
      enviarComparativoAuditoria: async () => {},
      enviarErrorSiesa: async () => {},
      enviarInciertoSiesa: async () => {},
      enviarManifiestoCarga: async () => {},
    },
  });
  mockModulo("../src/services/requisicion.service.js", {
    exports: { enviarRequisicion: async () => ({ estado: "enviado" }) },
  });
  mockModulo("../src/services/siesaTransito.consulta.js", {
    exports: { consultaConfigurada: () => false },
  });
  mockModulo("../src/services/siesaStock.service.js", {
    exports: { getStockLote: async () => ({}) },
  });
  mockModulo("../src/services/siesa.service.js", {
    exports: { fichaDeItem: async (c) => ({ codigo_item: c }) },
  });
  mockModulo("../src/services/analitica.service.js", {
    exports: { analitica: async () => ({}) },
  });

  DespachoService = await import("../src/services/despacho.service.js");
  Contenedores = await import("../src/services/contenedores.service.js");
  ItemModel = await import("../src/models/Item.model.js");
});

beforeEach(() => {
  bd = crearBD({
    traslados_despachos: [
      {
        id: D,
        estado: "En_recoleccion",
        flujo: "llano",
        origen: "00301",
        destino: "00401",
        inactivo: false,
        despachador_id: ANA,
        criterios: [],
        parte_num: null,
      },
    ],
    traslados_items: [item(0), item(1, { unidad_medida: "UND", factor: 1, cantidad_admin: 10 })],
    traslados_firmas: [],
    traslados_contenedores: [],
    traslados_contenedor_items: [],
    traslados_recepcion_conteos: [],
  });
  bd.defaults.traslados_contenedores = { estado: "abierto", cerrado_por: null };
});

test("paca incompleta: 1 P25 en A1 + 15 UND en A2 → el renglón queda en UND con 40 de 50", async () => {
  const a1 = await nuevo("A1");
  const a2 = await nuevo("A2");
  await meter(a1, 0, 1, { unidad_medida: "P25", factor: 25 });
  assert.equal(renglon(0).cantidad_despachador, 1);

  const r = await Contenedores.pasarRenglonAUnd(D, itemId(0), ANA);
  assert.equal(r.convertido, true);
  assert.equal(r.factor, 25);
  assert.equal(r.item.unidad_medida, "UND");

  await meter(a2, 0, 15, { unidad_medida: "UND", factor: 1 });

  const x = renglon(0);
  assert.equal(x.unidad_medida, "UND");
  assert.equal(x.factor, 1);
  assert.equal(x.cantidad_admin, 50);
  assert.equal(filaEn(a1, 0).cantidad, 25, "lo que ya estaba en A1 se convierte, no queda en 1");
  assert.equal(filaEn(a2, 0).cantidad, 15);
  assert.equal(x.cantidad_despachador, 40);
});

test("convertir dos veces no multiplica dos veces", async () => {
  await Contenedores.pasarRenglonAUnd(D, itemId(0), ANA);
  const r = await Contenedores.pasarRenglonAUnd(D, itemId(0), ANA);
  assert.equal(r.convertido, false);
  assert.equal(renglon(0).cantidad_admin, 50);
});

test("la fila en UND convierte el renglón sola, aunque el panel no haya llamado antes", async () => {
  const a1 = await nuevo("A1");
  await meter(a1, 0, 15, { unidad_medida: "UND", factor: 1 });
  assert.equal(renglon(0).unidad_medida, "UND");
  assert.equal(renglon(0).cantidad_despachador, 15);
});

test("una fila vieja en P25 que llega después de la conversión se multiplica", async () => {
  const a1 = await nuevo("A1");
  const a2 = await nuevo("A2");
  await Contenedores.pasarRenglonAUnd(D, itemId(0), ANA);
  // Otro celular la tenía en la cola desde antes: "1 paca" en A2.
  await meter(a2, 0, 1, { unidad_medida: "P25", factor: 25 });
  await meter(a1, 0, 10, { unidad_medida: "UND", factor: 1 });
  assert.equal(filaEn(a2, 0).cantidad, 25);
  assert.equal(renglon(0).cantidad_despachador, 35);
});

test("el tope se mira en UND después de convertir", async () => {
  const a1 = await nuevo("A1");
  const { rechazados } = await meter(a1, 0, 51, { unidad_medida: "UND", factor: 1 });
  assert.equal(rechazados[0]?.codigo, "TOPE");
  assert.equal(filaEn(a1, 0), undefined);
});

test("dos empaques distintos se rechazan, no se adivina la conversión", async () => {
  const a1 = await nuevo("A1");
  const { rechazados } = await meter(a1, 0, 1, { unidad_medida: "P15", factor: 15 });
  assert.equal(rechazados[0]?.codigo, "UNIDAD_DISTINTA");
});

test("sin unidad en la fila (panel viejo) se comporta como antes", async () => {
  const a1 = await nuevo("A1");
  await meter(a1, 0, 2);
  assert.equal(renglon(0).unidad_medida, "P25");
  assert.equal(renglon(0).cantidad_despachador, 2);
});

test("lo suelto también se convierte: 1 P25 suelta + paca incompleta en canastilla", async () => {
  await DespachoService.registrarLoteRecoleccion(
    D,
    [{ id: itemId(0), cantidad: 1, agotado: false, cantidad_suelta: 1 }],
    ANA,
  );
  const a1 = await nuevo("A1");
  await meter(a1, 0, 15, { unidad_medida: "UND", factor: 1 });
  assert.equal(renglon(0).cantidad_suelta, 25);
  assert.equal(renglon(0).cantidad_despachador, 40);
});

test("un suelto en P25 que llega de la cola después de la conversión se multiplica", async () => {
  const a1 = await nuevo("A1");
  await meter(a1, 0, 15, { unidad_medida: "UND", factor: 1 });
  await DespachoService.registrarLoteRecoleccion(
    D,
    [{ id: itemId(0), cantidad: 1, agotado: false, cantidad_suelta: 1, unidad_conteo: "P25", factor_conteo: 25 }],
    ANA,
  );
  assert.equal(renglon(0).cantidad_suelta, 25);
  assert.equal(renglon(0).cantidad_despachador, 40);
});

test("/recolectar con nueva_unidad_medida UND y canastillas convierte en vez de rechazar", async () => {
  const a1 = await nuevo("A1");
  await meter(a1, 0, 1, { unidad_medida: "P25", factor: 25 });
  await DespachoService.registrarLoteRecoleccion(
    D,
    [
      {
        id: itemId(0),
        cantidad: 30,
        agotado: false,
        cantidad_suelta: 5,
        nueva_unidad_medida: "UND",
        nueva_cantidad_admin: 50,
        nuevo_factor: 1,
        unidad_conteo: "UND",
        factor_conteo: 1,
      },
    ],
    ANA,
  );
  assert.equal(renglon(0).unidad_medida, "UND");
  assert.equal(filaEn(a1, 0).cantidad, 25);
  assert.equal(renglon(0).cantidad_suelta, 5);
  assert.equal(renglon(0).cantidad_despachador, 30);
});

test("factorDeCuadre: solo multiplica empaque → UND", () => {
  const und = { unidad_medida: "UND", factor: 1 };
  const p25 = { unidad_medida: "P25", factor: 25 };
  assert.equal(ItemModel.factorDeCuadre(und, { unidad: "P25", factor: 25 }), 25);
  assert.equal(ItemModel.factorDeCuadre(und, { unidad: "UND", factor: 1 }), 1);
  assert.equal(ItemModel.factorDeCuadre(p25, { unidad: "P25", factor: 25 }), 1);
  assert.equal(ItemModel.factorDeCuadre(p25, { unidad: "P15", factor: 15 }), 1);
  assert.equal(ItemModel.factorDeCuadre(und, null), 1);
});

test("un renglón que ya está en UND no se toca", async () => {
  const r = await Contenedores.pasarRenglonAUnd(D, itemId(1), ANA);
  assert.equal(r.convertido, false);
  assert.equal(renglon(1).cantidad_admin, 10);
});
