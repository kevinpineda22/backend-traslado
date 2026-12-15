import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   AJUSTES ANTES DE ENCENDER LA BANDERA `priorizacion.activa` (Llano).

   1. `pasarRenglonAUnd` (POST /:id/items/:itemId/pasar-a-und) es OTRA puerta de escritura
      del renglón: con el candado de asignación activo (Llano, bandera encendida, parte
      agrupada) exige que el renglón sea de quien lo pide, igual que `/recolectar` y
      `asignar`. Sin candado: cero consultas extra.
   2. La escritura del despachador (`updateCantidadDespachador`) queda atada a la unidad y
      al factor que se leyeron: si el renglón pasó a UND en el medio, no pega con el
      multiplicador viejo, se relee y se recalcula.
   ============================================================================= */

const D = "d0000000-0000-4000-8000-000000000001";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const ANA = "Ana@Merkahorrosas.com";
const BETO = "beto@merkahorrosas.com";

let bd;
let configPriorizacion;
let Contenedores;
let ItemModel;

const itemId = (n) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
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

before(async () => {
  mockModulo("../src/config/supabase.js", {
    supabase: {
      from: (t) => bd.supabase.from(t),
      rpc: async (fn, args) => {
        if (fn === "traslados_renglon_a_und") {
          bd.log.push({ rpc: fn, args });
          return { data: rpcRenglonAUnd(args), error: null };
        }
        return bd.supabase.rpc(fn, args);
      },
    },
  });
  mockModulo("../src/models/Config.model.js", {
    obtener: async () => ({
      llano: { A: 1, B: 3, C: 5 },
      machado: { A: 2, B: 4, C: 6 },
      general: { periodoCubrimiento: null },
    }),
    obtenerPriorizacion: async () => {
      if (configPriorizacion == null) throw new Error("db caida");
      return configPriorizacion;
    },
  });
  mockModulo("../src/services/notificacionesTraslado.service.js", {
    notificarRecoleccionCerrada: async () => {},
    enviarComparativoAuditoria: async () => {},
    enviarErrorSiesa: async () => {},
    enviarInciertoSiesa: async () => {},
    enviarManifiestoCarga: async () => {},
  });
  mockModulo("../src/services/requisicion.service.js", {
    enviarRequisicion: async () => ({ estado: "enviado" }),
  });
  mockModulo("../src/services/siesaTransito.consulta.js", { consultaConfigurada: () => false });
  mockModulo("../src/services/siesaStock.service.js", { getStockLote: async () => ({}) });
  mockModulo("../src/services/siesa.service.js", {
    fichaDeItem: async (codigo) => ({ codigo_item: codigo, descripcion: `Ficha ${codigo}` }),
  });
  mockModulo("../src/services/analitica.service.js", { analitica: async () => ({}) });

  Contenedores = await import("../src/services/contenedores.service.js");
  ItemModel = await import("../src/models/Item.model.js");
});

function despacho(over = {}) {
  return {
    id: D,
    estado: "En_recoleccion",
    flujo: "llano",
    origen: "00301",
    destino: "00401",
    inactivo: false,
    despachador_id: null,
    criterios: [],
    admin_id: null,
    parte_num: null,
    grupo_id: GRUPO,
    ...over,
  };
}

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
    asignado_a: null,
    ...over,
  };
}

const fila = (n) => bd.tablas.traslados_items.find((x) => x.id === itemId(n));
const lecturasDeItems = () =>
  bd.log.filter((l) => l.tabla === "traslados_items" && l.op === "select").length;

beforeEach(() => {
  bd = crearBD({
    traslados_despachos: [despacho()],
    traslados_items: [],
    traslados_firmas: [],
    traslados_contenedores: [],
    traslados_contenedor_items: [],
  });
  configPriorizacion = {
    activa: true,
    activadaAt: "2026-11-01T10:00:00.000Z",
    diasRotacion: 8,
    umbralRevision: 0.3,
    cupoInicial: 120,
    cupoExtra: 40,
    riesgo: { veces: 3, ventana: 5 },
  };
});

/* ── 1. pasar-a-und respeta la asignación ───────────────────────────────── */

test("pasar-a-und: renglón asignado a OTRO -> 409 ASIGNADO_A_OTRO y NO se convierte", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: BETO }));
  await assert.rejects(Contenedores.pasarRenglonAUnd(D, itemId(1), ANA), (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.codigo, "ASIGNADO_A_OTRO");
    return true;
  });
  assert.equal(fila(1).unidad_medida, "P25", "el renglón ajeno no se tocó");
  assert.equal(fila(1).cantidad_admin, 2);
  assert.equal(bd.log.filter((l) => l.rpc === "traslados_renglon_a_und").length, 0);
});

test("pasar-a-und: renglón SIN asignar (en la cola) -> ASIGNADO_A_OTRO", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: null }));
  await assert.rejects(Contenedores.pasarRenglonAUnd(D, itemId(1), ANA), (e) => {
    assert.equal(e.codigo, "ASIGNADO_A_OTRO");
    return true;
  });
  assert.equal(fila(1).unidad_medida, "P25");
});

test("pasar-a-und: el dueño asignado (mayúsculas distintas) convierte como siempre", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: "ana@merkahorrosas.com" }));
  const r = await Contenedores.pasarRenglonAUnd(D, itemId(1), ANA);
  assert.equal(r.convertido, true);
  assert.equal(r.factor, 25);
  assert.equal(fila(1).unidad_medida, "UND");
  assert.equal(fila(1).cantidad_admin, 50);
});

test("pasar-a-und: corrección legada (sin asignar, ya contado por mí) sí puede", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: null, cantidad_despachador: 1, recolectado_por: "ana@merkahorrosas.com" }),
  );
  const r = await Contenedores.pasarRenglonAUnd(D, itemId(1), ANA);
  assert.equal(r.convertido, true);
});

test("pasar-a-und: sin despachador identificado en una parte agrupada -> ASIGNADO_A_OTRO", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: ANA }));
  await assert.rejects(Contenedores.pasarRenglonAUnd(D, itemId(1), null), (e) => {
    assert.equal(e.codigo, "ASIGNADO_A_OTRO");
    return true;
  });
});

test("pasar-a-und: bandera APAGADA -> igual que siempre y SIN lectura extra del renglón", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  bd.tablas.traslados_items.push(item(1, { asignado_a: BETO }));
  bd.log.length = 0;
  const r = await Contenedores.pasarRenglonAUnd(D, itemId(1), ANA);
  assert.equal(r.convertido, true);
  // Una sola lectura de items: la de `leerRenglon` para devolver el renglón ya convertido.
  assert.equal(lecturasDeItems(), 1, "ninguna lectura previa para el candado");
});

test("pasar-a-und: Machado (bandera encendida) -> legado, sin lectura extra ni config", async () => {
  bd.tablas.traslados_despachos[0] = despacho({ destino: "01201", flujo: "machado" });
  configPriorizacion = null; // si se leyera la config, fallaría
  bd.tablas.traslados_items.push(item(1, { asignado_a: BETO }));
  bd.log.length = 0;
  const r = await Contenedores.pasarRenglonAUnd(D, itemId(1), ANA);
  assert.equal(r.convertido, true);
  assert.equal(lecturasDeItems(), 1);
  assert.equal(bd.log.filter((l) => l.tabla === "traslados_config").length, 0);
});

test("pasar-a-und: despacho SIN grupo (suelto) -> legado, sin lectura extra", async () => {
  bd.tablas.traslados_despachos[0] = despacho({ grupo_id: null });
  bd.tablas.traslados_items.push(item(1, { asignado_a: null }));
  bd.log.length = 0;
  const r = await Contenedores.pasarRenglonAUnd(D, itemId(1), ANA);
  assert.equal(r.convertido, true);
  assert.equal(lecturasDeItems(), 1);
});

test("pasar-a-und: con el candado activo la lectura previa es UNA sola (+1 sobre el legado)", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: ANA }));
  bd.log.length = 0;
  await Contenedores.pasarRenglonAUnd(D, itemId(1), ANA);
  assert.equal(lecturasDeItems(), 2);
});

test("pasar-a-und: config ilegible en parte AGRUPADA -> 503 CONFIG_NO_DISPONIBLE y no convierte (fail-closed)", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: ANA }));
  configPriorizacion = null;
  await assert.rejects(Contenedores.pasarRenglonAUnd(D, itemId(1), ANA), (e) => {
    assert.equal(e.statusCode, 503);
    assert.equal(e.codigo, "CONFIG_NO_DISPONIBLE");
    return true;
  });
  assert.equal(fila(1).unidad_medida, "P25");
});

/* ── 2. La escritura queda atada a la unidad y al factor leídos ─────────── */

test("carrera: el renglón pasa a UND entre la lectura y la escritura -> se relee y el conteo se multiplica", async () => {
  // El celular contó "1" en P25 (conteo P25/25). Al leer, el renglón era P25 (k = 1).
  bd.tablas.traslados_items.push(item(1, { cantidad_admin: 2 }));
  let metido = false;
  bd.hooks.antesDe = (tabla, op) => {
    if (!metido && tabla === "traslados_items" && op === "update") {
      metido = true;
      rpcRenglonAUnd({ p_item_id: itemId(1), p_despacho_id: D }); // otro celular: paca incompleta
    }
  };
  const escrito = await ItemModel.updateCantidadDespachador(
    itemId(1), 1, false, null, null, null, null, ANA, D, null, null,
    { conteo: { unidad: "P25", factor: 25 } },
  );
  assert.equal(metido, true);
  assert.equal(escrito.unidad_medida, "UND");
  assert.equal(escrito.cantidad_despachador, 25, "1 paca = 25 UND, no 1 UND con el k viejo");
  assert.equal(fila(1).cantidad_admin, 50);
  assert.equal(fila(1).cantidad_suelta, 25);
});

test("carrera con factor NULL: el UPDATE condicional usa .is(null) y no explota", async () => {
  bd.tablas.traslados_items.push(item(1, { unidad_medida: "UND", factor: null, cantidad_admin: 10 }));
  const escrito = await ItemModel.updateCantidadDespachador(
    itemId(1), 3, false, null, null, null, null, ANA, D,
  );
  assert.equal(escrito.cantidad_despachador, 3);
});

test("camino normal: el UPDATE escribe exactamente lo de siempre (misma fila, mismo parche)", async () => {
  bd.tablas.traslados_items.push(item(1, { unidad_medida: "UND", factor: 1, cantidad_admin: 10 }));
  bd.log.length = 0;
  const escrito = await ItemModel.updateCantidadDespachador(
    itemId(1), 4, false, null, null, null, null, ANA, D,
  );
  assert.equal(escrito.cantidad_despachador, 4);
  assert.equal(escrito.recolectado_por, ANA);
  const updates = bd.log.filter((l) => l.tabla === "traslados_items" && l.op === "update");
  assert.equal(updates.length, 1, "un solo UPDATE, sin reintento");
  assert.deepEqual(Object.keys(updates[0].patch).sort(), [
    "agotado", "cantidad_despachador", "cantidad_suelta", "motivo", "motivo_nota", "recolectado_por",
  ]);
});

test("nueva_um 'UND' sin nuevo_factor deja factor 1 (no arrastra el 25 del empaque)", async () => {
  bd.tablas.traslados_items.push(item(1, { unidad_medida: "P25", factor: 25, cantidad_admin: 2 }));
  const escrito = await ItemModel.updateCantidadDespachador(
    itemId(1), 30, false, null, "UND", 50, null, ANA, D,
  );
  assert.equal(escrito.unidad_medida, "UND");
  assert.equal(escrito.factor, 1);
});

test("nueva_um 'P25' con nuevo_factor 1 se respeta y solo avisa (la capacidad es por destino)", async () => {
  bd.tablas.traslados_items.push(item(1, { unidad_medida: "UND", factor: 1, cantidad_admin: 2 }));
  const original = console.warn;
  const avisos = [];
  console.warn = (m) => avisos.push(String(m));
  try {
    const escrito = await ItemModel.updateCantidadDespachador(
      itemId(1), 1, false, null, "P25", 2, 1, ANA, D,
    );
    assert.equal(escrito.unidad_medida, "P25");
    assert.equal(escrito.factor, 1);
  } finally {
    console.warn = original;
  }
  assert.ok(avisos.some((a) => /no canónico/.test(a) && /P25/.test(a)));
});

test("nueva_um 'P6' sin nuevo_factor toma el factor canónico 6", async () => {
  bd.tablas.traslados_items.push(item(1, { unidad_medida: "UND", factor: 1, cantidad_admin: 2 }));
  const escrito = await ItemModel.updateCantidadDespachador(
    itemId(1), 1, false, null, "P6", 2, null, ANA, D,
  );
  assert.equal(escrito.unidad_medida, "P6");
  assert.equal(escrito.factor, 6);
});

test("ítem agregado por el auditor: UND con factor 25 se guarda con factor 1", async () => {
  bd.tablas.traslados_despachos.push(despacho());
  const r = await ItemModel.insertItemAuditor(D, {
    codigo_item: "777", unidad_medida: "UND", factor: 25, cantidad_auditor: 3,
  });
  assert.equal(r.unidad_medida, "UND");
  assert.equal(r.factor, 1);
});

test("cambio de unidad desde la escritura (nueva_um) sigue funcionando con la condición atada a la unidad vieja", async () => {
  bd.tablas.traslados_items.push(item(1, { unidad_medida: "P25", factor: 25, cantidad_admin: 2 }));
  const escrito = await ItemModel.updateCantidadDespachador(
    itemId(1), 30, false, null, "UND", 50, 1, ANA, D,
  );
  assert.equal(escrito.unidad_medida, "UND");
  assert.equal(escrito.cantidad_admin, 50);
  assert.equal(escrito.cantidad_despachador, 30);
});
