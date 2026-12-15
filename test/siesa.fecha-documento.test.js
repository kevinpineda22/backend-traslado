import { test } from "node:test";
import assert from "node:assert/strict";

import {
  armarSalida,
  armarEntrada,
  fechaDocumentoSiesa,
  fechaForzadaSiesa,
} from "../src/services/siesaRequisicion.service.js";
import { fechaAjusteSiesa, armarPayloadAjuste } from "../src/services/siesaAjuste.service.js";

/* =============================================================================
   Fecha forzada de los documentos SIESA (migración 063: siesa_fecha_documento).

   - Con fecha forzada: salida, entrada y ajuste usan ESA fecha, sin corrimiento
     de zona horaria (se parte el 'YYYY-MM-DD', no se pasa por new Date()).
   - Sin fecha forzada: comportamiento de siempre (updated_at en hora Colombia).
   - Fecha inválida: error claro, nunca caer en silencio a otra fecha.
   ============================================================================= */

process.env.SIESA_IMPORTAR_CO_POR_SEDE = JSON.stringify({ "00301": "003", "00401": "004" });

const despachoBase = (extra = {}) => ({
  id: "96a931c0-9361-4996-9195-1cf712a875c7",
  origen: "00301",
  destino: "00401",
  updated_at: "2026-12-15T10:00:00.000Z",
  traslados_items: [
    { id: "i1", codigo_item: "000001", descripcion: "A", cantidad_despachador: 2, factor: 1 },
  ],
  ...extra,
});

const fechaDoc = (payload) => payload.Documentos[0]["FECHA_DOCUMENTO=8 (AAAAMMDD)"];

test("helper: '2026-12-14' -> '20261214' sin corrimiento de zona", () => {
  assert.equal(fechaForzadaSiesa({ siesa_fecha_documento: "2026-12-14" }), "20261214");
  assert.equal(fechaDocumentoSiesa({ siesa_fecha_documento: "2026-12-14" }), "20261214");
});

test("helper: cerca de medianoche UTC no cambia el día forzado", () => {
  // updated_at 00:30 UTC del 15 = 19:30 del 14 en Colombia; la forzada manda igual.
  const d = { siesa_fecha_documento: "2026-12-14", updated_at: "2026-12-15T00:30:00.000Z" };
  assert.equal(fechaDocumentoSiesa(d), "20261214");
  const d2 = { siesa_fecha_documento: "2026-12-15", updated_at: "2026-12-14T23:59:59.000Z" };
  assert.equal(fechaDocumentoSiesa(d2), "20261215");
});

test("helper: null/undefined -> comportamiento anterior (updated_at en hora Colombia)", () => {
  // 00:30 UTC del 15 = 19:30 del 14 en Colombia
  const base = { updated_at: "2026-12-15T00:30:00.000Z" };
  assert.equal(fechaForzadaSiesa({ ...base, siesa_fecha_documento: null }), null);
  assert.equal(fechaDocumentoSiesa({ ...base, siesa_fecha_documento: null }), "20261214");
  assert.equal(fechaDocumentoSiesa(base), "20261214");
  assert.equal(fechaDocumentoSiesa({ updated_at: "2026-12-15T15:00:00.000Z" }), "20261215");
});

test("helper: formato inválido lanza error claro", () => {
  for (const malo of ["14/12/2026", "2026-13-01", "2026-02-30", "20261214", "basura", "2026-12-14T00:00:00Z"]) {
    assert.throws(
      () => fechaDocumentoSiesa({ siesa_fecha_documento: malo }),
      /siesa_fecha_documento inválida/,
      malo,
    );
  }
});

test("armarSalida y armarEntrada usan la fecha forzada", () => {
  const d = despachoBase({ siesa_fecha_documento: "2026-12-14" });
  assert.equal(fechaDoc(armarSalida(d)), "20261214");
  assert.equal(fechaDoc(armarEntrada(d, "1906")), "20261214");
});

test("armarSalida y armarEntrada sin fecha forzada usan updated_at (como antes)", () => {
  const d = despachoBase({ siesa_fecha_documento: null });
  assert.equal(fechaDoc(armarSalida(d)), "20261215");
  assert.equal(fechaDoc(armarEntrada(d, "1906")), "20261215");
});

test("ajuste: usa la fecha forzada si existe y hoy si no", () => {
  assert.equal(fechaAjusteSiesa({ siesa_fecha_documento: "2026-12-14" }), "20261214");
  assert.match(fechaAjusteSiesa({ siesa_fecha_documento: null }), /^\d{8}$/);
  assert.equal(fechaAjusteSiesa({}), fechaAjusteSiesa(null));
  const p = armarPayloadAjuste({
    bodega: "00301",
    co: "003",
    fecha: fechaAjusteSiesa({ siesa_fecha_documento: "2026-12-14" }),
    lineas: [{ item: "000001", unidad: "UND", cantidad: 1, costo: 1, unidadNegocio: "01" }],
  });
  assert.equal(p.Documentos[0].FECHA_DOCTO, "20261214");
  assert.throws(() => fechaAjusteSiesa({ siesa_fecha_documento: "x" }), /inválida/);
});
