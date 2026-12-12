import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

/* =============================================================================
   Correo «Traslado cerrado sin completar» (056) y exclusión del motivo del sistema en los
   correos de faltantes. El mailer está simulado: NINGÚN correo sale de verdad.
   ============================================================================= */

const CERRADO = "cerrado_sin_recolectar";

let enviados;
let configurado;
let falla;
let Notif;
let DESTINATARIOS_REALES;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  delete process.env.TRASLADOS_MAIL_CIERRE_SIN_COMPLETAR;
  // Se importa el módulo REAL una vez para conservar sus listas de destinatarios y se le
  // reemplaza solo el envío y la guarda de credenciales.
  const real = await import("../src/services/email.service.js");
  DESTINATARIOS_REALES = real.DESTINATARIOS;
  mockModulo("../src/services/email.service.js", {
    ...real,
    sendEmail: async (msg) => {
      enviados.push(msg);
      if (falla) throw falla;
      return { success: true };
    },
    emailConfigurado: () => configurado,
  });
  Notif = await import("../src/services/notificacionesTraslado.service.js");
});

beforeEach(() => {
  enviados = [];
  configurado = true;
  falla = null;
});

const despacho = (items, over = {}) => ({
  id: "d0000000-0000-4000-8000-000000000001",
  origen: "00301",
  destino: "00401",
  parte_num: 2,
  traslados_items: items,
  ...over,
});

const it = (codigo, over = {}) => ({
  codigo_item: codigo,
  descripcion: `Producto ${codigo}`,
  unidad_medida: "UND",
  cantidad_admin: 10,
  cantidad_despachador: null,
  motivo: null,
  agotado: false,
  ...over,
});

test("destinatarios por defecto: inventarios y logística, en una lista propia (no la de `inventarios`)", () => {
  assert.deepEqual(DESTINATARIOS_REALES.cierreSinCompletar, [
    "inventarios@merkahorrosas.com",
    "logistica@merkahorrosas.com",
  ]);
  assert.notEqual(DESTINATARIOS_REALES.cierreSinCompletar, DESTINATARIOS_REALES.inventarios);
});

test("envía a la lista propia con asunto «Traslado cerrado sin completar — Parte N origen → destino»", async () => {
  const r = await Notif.notificarTrasladoCerradoSinCompletar(
    despacho([it("A1", { cantidad_despachador: 4 }), it("B2", { motivo: CERRADO })]),
    { usuario: "ana@merkahorrosas.com", cerradoAt: "2026-12-11T15:30:00Z" },
  );
  assert.deepEqual(r, { enviado: true });
  assert.equal(enviados.length, 1);
  assert.deepEqual(enviados[0].to, DESTINATARIOS_REALES.cierreSinCompletar);
  assert.match(enviados[0].subject, /^Traslado cerrado sin completar — Parte 2 .+ → .+/);
});

test("contenido: quién lo cerró, cuándo (hora de Colombia), enviados con cantidad y faltantes con lo pedido", async () => {
  await Notif.notificarTrasladoCerradoSinCompletar(
    despacho([
      it("A1", { descripcion: "Arroz", cantidad_despachador: 4, cantidad_admin: 10 }),
      it("B2", { descripcion: "Sal <b>x</b>", motivo: CERRADO, cantidad_admin: 7 }),
      it("C3", { descripcion: "Agotado", motivo: "sin_stock", agotado: true, cantidad_despachador: 0 }),
    ]),
    { usuario: "ana@merkahorrosas.com", cerradoAt: "2026-12-11T15:30:00Z" },
  );
  const html = enviados[0].html;
  assert.match(html, /ana@merkahorrosas\.com/);
  assert.match(html, /11\/12\/2026, 10:30/, "15:30Z = 10:30 en Bogotá");
  assert.match(html, /Productos enviados \(1\)/);
  assert.match(html, /Cerrado sin recolectar\W+\(1\)/);
  assert.match(html, />A1</);
  assert.match(html, /Arroz/);
  assert.match(html, /4 UND/);
  assert.match(html, /7 UND/);
  assert.match(html, /Sal &lt;b&gt;x&lt;\/b&gt;/, "escapa el HTML de la descripción");
  assert.doesNotMatch(html, /Sal <b>x/);
  assert.doesNotMatch(html, />C3</, "un agotado no es ni enviado ni cerrado sin recolectar");
});

test("parte sin nada recolectado: dice que no se envió nada y que se puede reactivar desde el Monitor", async () => {
  await Notif.notificarTrasladoCerradoSinCompletar(
    despacho([it("B2", { motivo: CERRADO }), it("B3", { motivo: CERRADO })]),
    { usuario: "ana", cerradoAt: "2026-12-11T15:30:00Z", inactivo: true },
  );
  const html = enviados[0].html;
  assert.match(html, /no se envió ningún producto/i);
  assert.match(html, /reactivar desde el Monitor/);
  assert.match(html, /Productos enviados \(0\)/);
});

test("best-effort: sin credenciales no envía; un fallo del mailer no lanza", async () => {
  configurado = false;
  assert.deepEqual(await Notif.notificarTrasladoCerradoSinCompletar(despacho([]), { usuario: "a" }), { enviado: false });
  assert.equal(enviados.length, 0);
  configurado = true;
  falla = new Error("smtp caído");
  const r = await Notif.notificarTrasladoCerradoSinCompletar(despacho([]), { usuario: "a" });
  assert.deepEqual(r, { enviado: false });
});

test("faltantes: un renglón cerrado sin recolectar NO va a compras", async () => {
  const solo = await Notif.notificarFaltantesRecoleccion(despacho([it("B2", { motivo: CERRADO })]));
  assert.equal(solo.enviados, 0);
  assert.equal(enviados.length, 0, "ni un correo si lo único con motivo es el cierre");

  await Notif.notificarFaltantesRecoleccion(
    despacho([it("B2", { motivo: CERRADO }), it("C3", { motivo: "sin_stock", agotado: true, cantidad_despachador: 0 })]),
  );
  assert.equal(enviados.length, 1);
  assert.match(enviados[0].subject, /\(1\)$/);
  assert.match(enviados[0].html, />C3</);
  assert.doesNotMatch(enviados[0].html, />B2</);
});

test("correo de cierre normal: no cuenta el cerrado como «con faltante»", async () => {
  await Notif.notificarCierreRecoleccion(
    despacho([it("A1", { cantidad_despachador: 10 }), it("B2", { motivo: CERRADO })]),
  );
  assert.equal(enviados.length, 1);
  assert.doesNotMatch(enviados[0].subject, /con faltante/);
});

test("comparativo del recibo: el cerrado (aunque tenga cantidad null) no entra", () => {
  const lista = Notif.itemsDelComparativo([it("A1", { cantidad_despachador: 3 }), it("B2", { motivo: CERRADO })]);
  assert.deepEqual(lista.map((x) => x.codigo_item), ["A1"]);
});
