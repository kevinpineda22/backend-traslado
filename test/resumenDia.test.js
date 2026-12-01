import { test } from "node:test";
import assert from "node:assert/strict";
import { armarResumenDia, renderResumenHtml, idsAvisadosDelCuerpo } from "../src/services/resumenDia.js";
import { sinInventarios } from "../src/services/email.service.js";
import { rangoDiaColombia, esFechaValida } from "../src/config/tiempo.js";

/* =============================================================================
   Resumen del día de Traslados para inventarios (correo de las 23:00).

   Lo que no se puede romper:
     - un recibo con diferencias muestra SOLO esas filas y dice cuántas cuadraron;
     - un recibo perfecto no desaparece: dice que cuadró;
     - un día vacío lo dice con todas las letras;
     - inventarios ya no recibe correos sueltos, salvo SIESA.
   ============================================================================= */

const despacho = (extra = {}) => ({
  id: "5f4ed946-0000-0000-0000-000000000000",
  origen: "PV001",
  destino: "00301",
  ...extra,
});

test("el día en Colombia va de 05:00 UTC a 05:00 UTC", () => {
  assert.deepEqual(rangoDiaColombia("2026-11-30"), {
    desde: "2026-11-30T05:00:00.000Z",
    hasta: "2026-12-01T05:00:00.000Z",
  });
  assert.equal(esFechaValida("2026-02-30"), false);
});

test("día sin nada: sin_novedades y un texto que lo dice", () => {
  const r = armarResumenDia({ fecha: "2026-11-30" });
  assert.equal(r.sin_novedades, true);
  assert.match(renderResumenHtml(r), /no hubo recolecciones/);
});

test("inventario fantasma: solo los renglones con ese motivo", () => {
  const r = armarResumenDia({
    fecha: "2026-11-30",
    recolecciones: [
      despacho({
        recoleccion_finalizada_at: "2026-11-30T14:00:00Z",
        traslados_items: [
          { codigo_item: "1001", descripcion: "Arroz", motivo: "inventario_inflado" },
          { codigo_item: "1002", descripcion: "Frijol", motivo: "sin_stock" },
        ],
      }),
    ],
  });
  assert.equal(r.totales.productos_inflados, 1);
  const html = renderResumenHtml(r);
  assert.match(html, /Arroz/);
  assert.doesNotMatch(html, /Frijol/);
});

test("recibo con diferencias: lista solo las diferencias y cuenta las que cuadraron", () => {
  const r = armarResumenDia({
    fecha: "2026-11-30",
    recibos: [
      despacho({
        estado: "Recibido_con_inconsistencia",
        auditoria_finalizada_at: "2026-11-30T20:00:00Z",
        traslados_items: [
          { codigo_item: "1", descripcion: "Cuadra", cantidad_despachador: 2, factor: 6, cantidad_auditor: 12 },
          { codigo_item: "2", descripcion: "Falta", cantidad_despachador: 10, factor: 1, cantidad_auditor: 8 },
          { codigo_item: "3", descripcion: "NoLlego", cantidad_despachador: 4, factor: 1, no_recibido: true },
        ],
      }),
    ],
  });
  assert.equal(r.totales.recibos, 1);
  assert.equal(r.totales.recibos_con_diferencias, 1);
  assert.equal(r.totales.recibos_por_decision.inconsistencia, 1);
  const html = renderResumenHtml(r);
  assert.match(html, /Falta/);
  assert.match(html, /NoLlego/);
  assert.doesNotMatch(html, /Cuadra</);
  assert.match(html, /2 con diferencia · 1 cuadraron/);
});

test("recibo perfecto: aparece y dice que cuadró", () => {
  const r = armarResumenDia({
    fecha: "2026-11-30",
    recibos: [
      despacho({
        estado: "Auditado",
        auditoria_finalizada_at: "2026-11-30T20:00:00Z",
        traslados_items: [{ codigo_item: "1", descripcion: "X", cantidad_despachador: 3, factor: 1, cantidad_auditor: 3 }],
      }),
    ],
  });
  assert.equal(r.sin_novedades, false);
  assert.match(renderResumenHtml(r), /Los 1 producto\(s\) cuadraron/);
});

test("SIESA abiertos: se listan con tope y avisa cuántos faltan", () => {
  const abiertos = Array.from({ length: 35 }, (_, i) =>
    despacho({ id: `id-${i}`, siesa_estado: "fallido", siesa_intentos: 3, updated_at: "2026-11-30T15:00:00Z" }),
  );
  const html = renderResumenHtml(armarResumenDia({ fecha: "2026-11-30", siesaAbiertos: abiertos }));
  assert.match(html, /y 5 más/);
});

test("sinInventarios saca a inventarios sin distinguir mayúsculas y deja al resto", () => {
  assert.deepEqual(
    sinInventarios(["inventarios@MERKAHORROSAS.com", "Liderbodegaplaza@merkahorrosas.com"]),
    ["Liderbodegaplaza@merkahorrosas.com"],
  );
  assert.deepEqual(sinInventarios(["Inventarios@merkahorrosas.com"]), []);
});

/* -----------------------------------------------------------------------------
   Tomás (01/12/2026): de noche, NADA que ya le llegó en el día. Los avisos de
   SIESA del momento no se repiten; la sección solo trae los que nunca se le
   avisaron (el filtro está en la consulta, sql/052) y lo dice con todas las letras.
   ----------------------------------------------------------------------------- */

test("SIESA sin avisos pendientes: dice que lo de hoy ya le llegó, no 'no hay problemas'", () => {
  const html = renderResumenHtml(
    armarResumenDia({
      fecha: "2026-11-30",
      manifiestos: [{ despacho_id: "x", created_at: "2026-11-30T15:00:00Z", traslados_despachos: despacho() }],
    }),
  );
  assert.match(html, /que no se le avisaron/);
  assert.match(html, /ya le llegaron por correo en el momento/);
});

test("SIESA silenciosos: aclara que no le llegó correo y que no se repiten", () => {
  const html = renderResumenHtml(
    armarResumenDia({
      fecha: "2026-11-30",
      siesaAbiertos: [despacho({ siesa_estado: "fallido", siesa_intentos: 3, updated_at: "2026-11-30T15:00:00Z" })],
    }),
  );
  assert.match(html, /sin que le llegara un correo/);
  assert.match(html, /no vuelven a aparecer/);
  assert.doesNotMatch(html, /ya se avisó por correo/);
});

test("acuse de avisados: valida uuids, tope y quita repetidos", () => {
  const a = "5f4ed946-0000-0000-0000-000000000001";
  assert.deepEqual(idsAvisadosDelCuerpo({ ids: [a, a.toUpperCase()] }), { ids: [a] });
  assert.ok(idsAvisadosDelCuerpo({}).error);
  assert.ok(idsAvisadosDelCuerpo({ ids: [] }).error);
  assert.ok(idsAvisadosDelCuerpo({ ids: ["111-900"] }).error);
  assert.ok(idsAvisadosDelCuerpo({ ids: [42] }).error);
  assert.ok(idsAvisadosDelCuerpo({ ids: Array(201).fill(a) }).error);
});
