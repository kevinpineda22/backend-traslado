import { test, mock } from "node:test";
import assert from "node:assert/strict";

import { armarSalida, armarEntrada } from "../src/services/siesaRequisicion.service.js";
import {
  detectarItemsRechazados,
  evaluarOmision,
  lineasAntesDeMovimientos,
  topeOmisionAuto,
} from "../src/services/siesaItemRechazo.service.js";

/* =============================================================================
   Parte PURA de la exclusión automática de ítems rechazados por SIESA.

   Caso real: el ítem 189506 estaba inactivado en el ERP y era el PRIMER
   movimiento. SIESA contestó con f_nro_linea = 3 (línea 1 = registro inicial,
   línea 2 = el documento, línea 3 = movimiento 1).
   ============================================================================= */

process.env.SIESA_IMPORTAR_CO_POR_SEDE = JSON.stringify({ PV001: "001", PV002: "002" });

const item = (k, extra = {}) => ({
  id: `i${k}`,
  codigo_item: String(k).padStart(6, "0"),
  descripcion: `Ítem ${k}`,
  cantidad_despachador: 1,
  factor: 1,
  ...extra,
});

const despachoCon = (n) => ({
  id: "D1",
  origen: "PV001",
  destino: "PV002",
  updated_at: "2026-09-04T12:00:00.000Z",
  traslados_items: Array.from({ length: n }, (_, i) => item(i + 1)),
});

const e470 = (linea, detalle = "Movto Inventario: La unidad de medida en el registro no existe.") => ({
  f_nro_linea: String(linea),
  f_tipo_reg: "470",
  f_subtipo_reg: "0",
  f_version: "5",
  f_nivel: "0",
  f_valor: "UND",
  f_detalle: detalle,
});

test("el offset se DERIVA del plano: encabezado + documentos", () => {
  const payload = armarSalida(despachoCon(3));
  assert.equal(payload.Documentos.length, 1);
  assert.equal(lineasAntesDeMovimientos(payload), 2, "con 1 documento el movimiento 1 es la línea 3");
  assert.equal(lineasAntesDeMovimientos({ Documentos: [{}, {}] }), 3, "con 2 documentos se corre");
});

test("el caso real: línea 3 = primer movimiento = primer ítem", () => {
  const payload = armarSalida(despachoCon(4));
  const r = detectarItemsRechazados([e470(3)], payload);
  assert.deepEqual(r, [
    { codigo: "000001", unidad: "UND", linea: 3, motivo: "Movto Inventario: La unidad de medida en el registro no existe." },
  ]);
});

test("la línea se traduce con el MISMO plano que se mandó (orden de primera aparición)", () => {
  const d = despachoCon(3);
  // Mismo ítem en otro renglón: se consolida y no corre las líneas.
  d.traslados_items.splice(1, 0, item(1, { id: "i1b" }));
  const payload = armarSalida(d);
  assert.equal(payload.Movimientos.length, 3);
  assert.equal(detectarItemsRechazados([e470(5)], payload)[0].codigo, "000003");
});

test("acepta los envoltorios de SIESA (Errores, detalle, string JSON)", () => {
  const payload = armarSalida(despachoCon(3));
  const lista = [e470(4)];
  for (const forma of [lista, { Errores: lista }, { codigo: 1, detalle: lista }, JSON.stringify(lista)]) {
    assert.equal(detectarItemsRechazados(forma, payload)?.[0]?.codigo, "000002");
  }
});

test("varios errores se agrupan por ítem y mantienen el orden", () => {
  const payload = armarSalida(despachoCon(5));
  const r = detectarItemsRechazados([e470(5), e470(3), e470(3, "otro detalle")], payload);
  assert.deepEqual(r.map((x) => x.codigo), ["000003", "000001"]);
  assert.match(r[1].motivo, /unidad de medida .* \| otro detalle/);
});

test("NO es de ítem (null): línea fuera de rango, no numérica, cabecera 450, otro tipo", () => {
  const payload = armarSalida(despachoCon(3));
  assert.equal(detectarItemsRechazados([e470(99)], payload), null, "fuera de rango");
  assert.equal(detectarItemsRechazados([e470(2)], payload), null, "línea del documento, no de un movimiento");
  assert.equal(detectarItemsRechazados([e470(1)], payload), null, "línea del encabezado");
  assert.equal(detectarItemsRechazados([e470("x")], payload), null, "no numérica");
  assert.equal(detectarItemsRechazados([e470("")], payload), null, "vacía");
  assert.equal(detectarItemsRechazados([{ ...e470(3), f_tipo_reg: "450" }], payload), null, "cabecera");
  assert.equal(detectarItemsRechazados([{ ...e470(3), f_tipo_reg: "350" }], payload), null, "otro tipo");
  assert.equal(detectarItemsRechazados("texto plano", payload), null, "no es JSON");
  assert.equal(detectarItemsRechazados(undefined, payload), null, "sin respuesta");
  assert.equal(detectarItemsRechazados([e470(3)], null), null, "sin plano no se puede mapear");
});

test("un solo registro dudoso descarta TODO el rechazo", () => {
  const payload = armarSalida(despachoCon(3));
  assert.equal(detectarItemsRechazados([e470(3), e470(99)], payload), null);
  assert.equal(detectarItemsRechazados([e470(3), { ...e470(4), f_tipo_reg: "450" }], payload), null);
});

test("un faltante de stock NO es de ítem: lo maneja el ajuste", () => {
  const payload = armarSalida(despachoCon(3));
  const faltante = {
    ...e470(3),
    f_valor: "Item:000001Bodega:PV001",
    f_detalle: "Movto Inventario: Item sin cantidad disponible Faltante Inv.: -9.000000",
  };
  assert.equal(detectarItemsRechazados([faltante], payload), null);
  assert.equal(detectarItemsRechazados([faltante, e470(4)], payload), null, "mezcla: primero el ajuste");
  // Un 470 sin f_valor de ítem pero con el texto de faltante tampoco.
  assert.equal(
    detectarItemsRechazados([{ ...e470(3), f_detalle: "Item sin cantidad disponible" }], payload),
    null,
  );
});

test("topes: el menor entre 3 y el 20% (mínimo 1)", () => {
  assert.equal(topeOmisionAuto(1), 1);
  assert.equal(topeOmisionAuto(4), 1);
  assert.equal(topeOmisionAuto(10), 2);
  assert.equal(topeOmisionAuto(15), 3);
  assert.equal(topeOmisionAuto(100), 3);
});

test("evaluarOmision: ok / tope / vacío / inconsistente", () => {
  const d = despachoCon(10); // tope 2
  assert.equal(evaluarOmision(d, ["000001"]).ok, true);
  assert.equal(evaluarOmision(d, ["000001", "000002"]).ok, true);
  assert.equal(evaluarOmision(d, ["000001", "000002", "000003"]).razon, "tope");
  assert.equal(evaluarOmision(d, ["999999"]).razon, "inconsistente");

  // Los ya excluidos solos cuentan contra el tope (también de intentos anteriores).
  d.traslados_items[0].siesa_omitido = true;
  d.traslados_items[0].siesa_omitido_auto = true;
  assert.equal(evaluarOmision(d, ["000002"]).ok, true);
  assert.equal(evaluarOmision(d, ["000002", "000003"]).razon, "tope");
  assert.equal(evaluarOmision(d, ["000001"]).razon, "inconsistente", "ya no está en el plano");

  const solo = despachoCon(1);
  assert.equal(evaluarOmision(solo, ["000001"]).razon, "vacio");
  // Quedan 2 activos (los otros 8 se excluyeron a mano) y SIESA rechaza los dos.
  const casiVacio = despachoCon(10);
  casiVacio.traslados_items.slice(2).forEach((it) => (it.siesa_omitido = true));
  assert.equal(evaluarOmision(casiVacio, ["000001", "000002"]).razon, "vacio");
});

test("SALIDA y ENTRADA excluyen el ítem marcado automáticamente", () => {
  const d = despachoCon(3);
  Object.assign(d.traslados_items[0], {
    siesa_omitido: true,
    siesa_omitido_auto: true,
    siesa_omitido_por: "sistema",
  });
  const salida = armarSalida(d).Movimientos.map((m) => m.ITEM);
  const entrada = armarEntrada(d, "1757").Movimientos.map((m) => m.ITEM);
  assert.deepEqual(salida, ["000002", "000003"]);
  assert.deepEqual(entrada, salida, "las dos caras quedan alineadas");
  // El ítem sigue físicamente en el despacho.
  assert.equal(d.traslados_items.length, 3);
});

test("COMPROBACIÓN CRUZADA: si f_valor es otra unidad de medida que la enviada, no es de ítem", () => {
  const payload = armarSalida(despachoCon(3)); // todos van en UND
  assert.equal(detectarItemsRechazados([e470(3)], payload)?.length, 1, "UND coincide");
  assert.equal(detectarItemsRechazados([{ ...e470(3), f_valor: "KL" }], payload), null);
  assert.equal(detectarItemsRechazados([{ ...e470(3), f_valor: "P6" }], payload), null);
  // Un f_valor que no parece unidad (código de ítem, vacío) no se cruza.
  assert.equal(detectarItemsRechazados([{ ...e470(3), f_valor: "000001" }], payload)?.length, 1);
  assert.equal(detectarItemsRechazados([{ ...e470(3), f_valor: "" }], payload)?.length, 1);
});

test("CANARIO: avisa por consola si el movimiento mapeado no es el primero", () => {
  const payload = armarSalida(despachoCon(3));
  const warn = mock.method(console, "warn", () => {});
  try {
    detectarItemsRechazados([e470(3)], payload);
    assert.equal(warn.mock.callCount(), 0, "el primero es el caso conocido");
    detectarItemsRechazados([e470(5)], payload);
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /movimiento 3/);
  } finally {
    warn.mock.restore();
  }
});

/* ─── Rechazo por (ítem, unidad): producción consolida los movimientos por ese par ─── */

/** Un despacho donde el ítem 000001 viaja en DOS unidades de SIESA (UND y KL): dos movimientos. */
function despachoDosUnidades() {
  const d = despachoCon(3);
  d.traslados_items.push(item(1, { id: "i1k", unidad_medida: "KL" }));
  return d;
}

test("UNIDAD: el rechazo trae la unidad del movimiento señalado (no solo el código)", () => {
  const payload = armarSalida(despachoDosUnidades());
  // movimientos: 1 = 000001 UND, 2 = 000002, 3 = 000003, 4 = 000001 KL
  assert.equal(payload.Movimientos.length, 4);
  const kl = detectarItemsRechazados([{ ...e470(6), f_valor: "KL" }], payload);
  assert.deepEqual(kl.map((r) => [r.codigo, r.unidad]), [["000001", "KL"]]);
  const und = detectarItemsRechazados([e470(3)], payload);
  assert.deepEqual(und.map((r) => [r.codigo, r.unidad]), [["000001", "UND"]]);
});

test("UNIDAD: las dos unidades del mismo código rechazadas a la vez son DOS rechazos", () => {
  const payload = armarSalida(despachoDosUnidades());
  const r = detectarItemsRechazados([e470(3), { ...e470(6), f_valor: "KL" }], payload);
  assert.deepEqual(r.map((x) => [x.codigo, x.unidad]), [["000001", "UND"], ["000001", "KL"]]);
});

test("UNIDAD: movimiento sin unidad en el plano -> unidad null (se excluye el código entero)", () => {
  const payload = armarSalida(despachoDosUnidades());
  payload.Movimientos[3].UNIDAD_MEDIDA = "";
  const r = detectarItemsRechazados([{ ...e470(6), f_valor: "" }], payload);
  assert.deepEqual(r.map((x) => [x.codigo, x.unidad]), [["000001", null]]);
});

test("UNIDAD: si una unidad es desconocida, el código entero manda (no quedan dos rechazos del mismo código)", () => {
  const payload = armarSalida(despachoDosUnidades());
  payload.Movimientos[3].UNIDAD_MEDIDA = "";
  const r = detectarItemsRechazados([e470(3), { ...e470(6), f_valor: "" }], payload);
  assert.deepEqual(r.map((x) => [x.codigo, x.unidad]), [["000001", null]]);
});

test("UNIDAD evaluarOmision: una unidad de dos NO vacía el despacho ni cuenta como código nuevo", () => {
  const d = despachoCon(1);
  d.traslados_items.push(item(1, { id: "i1k", unidad_medida: "KL" }));
  assert.equal(evaluarOmision(d, ["000001"]).razon, "vacio", "el código entero sí lo vaciaría");
  assert.equal(evaluarOmision(d, [{ codigo: "000001", unidad: "KL" }]).ok, true);
  assert.equal(evaluarOmision(d, [{ codigo: "000001", unidad: "UND" }]).ok, true);
  assert.equal(evaluarOmision(d, [{ codigo: "000001", unidad: null }]).razon, "vacio");
  assert.equal(evaluarOmision(d, [{ codigo: "000001", unidad: "P6" }]).razon, "inconsistente", "no hay filas en esa unidad");
  assert.equal(
    evaluarOmision(d, [{ codigo: "000001", unidad: "KL" }, { codigo: "000001", unidad: "UND" }]).razon,
    "vacio",
    "las dos unidades juntas dejan el documento sin ítems",
  );
});
