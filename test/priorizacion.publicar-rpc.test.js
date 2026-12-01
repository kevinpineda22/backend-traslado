import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Publicar parcial vía función PG (S4a.2): `traslados_publicar_parcial`.

   La función corre con el lock por grupo (el mismo de reclamar/liberar/terminar) y cierra
   la ventana de carrera contra finalizar/reabrir. El modelo la usa si existe; si la 047 aún
   no se corrió (PGRST202 / 42883 nombrando la función) cae al camino JS de la S3 sin cambios.
   ============================================================================= */

const BORRADOR = "b0000000-0000-4000-8000-000000000001";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const itemId = (n) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let bd;
let DespachoModel;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/config/supabase.js", {
    supabase: { from: (t) => bd.supabase.from(t), rpc: (n, a) => bd.supabase.rpc(n, a) },
  });
  DespachoModel = await import("../src/models/Despacho.model.js");
});

const cab = () => ({
  id: BORRADOR,
  estado: "Borrador",
  flujo: "llano",
  origen: "00301",
  destino: "00401",
  criterios: [],
  admin_id: null,
  inactivo: false,
});

beforeEach(() => {
  bd = crearBD({ traslados_despachos: [], traslados_items: [] });
  bd.tablas.traslados_despachos.push({
    ...cab(),
    despachador_id: null,
    publicado_at: "2020-01-01T00:00:00.000Z",
  });
  for (let n = 1; n <= 3; n++) {
    bd.tablas.traslados_items.push({
      id: itemId(n),
      despacho_id: BORRADOR,
      codigo_item: String(1000 + n),
      clase: "A",
      bucket: 1,
    });
  }
});

const opsEscritura = () =>
  bd.log.filter((l) => !l.rpc && ["insert", "update", "delete"].includes(l.op));

test("rpc: si la función existe se usa, con los parámetros del contrato y sin tocar tablas desde JS", async () => {
  const parte = { id: "p0000000-0000-4000-8000-000000000001", estado: "Creado", grupo_id: GRUPO };
  bd.rpcs.traslados_publicar_parcial = async () => ({
    data: { despacho: parte, movidos: [{ id: itemId(1), codigo_item: "1001", bucket: 1, clase: "A" }], restantes: 2 },
    error: null,
  });
  const r = await DespachoModel.publicarParcial(cab(), [itemId(1), itemId(2)], GRUPO);
  assert.deepEqual(r.despacho, parte);
  assert.equal(r.movidos.length, 1);
  assert.equal(r.restantes, 2);
  const llamada = bd.log.find((l) => l.rpc === "traslados_publicar_parcial");
  assert.deepEqual(llamada.args, {
    p_borrador: BORRADOR,
    p_item_ids: [itemId(1), itemId(2)],
    p_grupo: GRUPO,
  });
  // Nada de escrituras por el camino JS: la función hace todo en una transacción.
  assert.equal(bd.tablas.traslados_items.every((i) => i.despacho_id === BORRADOR), true);
  assert.equal(bd.tablas.traslados_despachos.length, 1);
});

test("rpc: movidos/restantes ausentes se normalizan (lista vacía y 0)", async () => {
  bd.rpcs.traslados_publicar_parcial = async () => ({
    data: { despacho: { id: "p1" }, movidos: null },
    error: null,
  });
  const r = await DespachoModel.publicarParcial(cab(), [itemId(1)], GRUPO);
  assert.deepEqual(r.movidos, []);
  assert.equal(r.restantes, 0);
});

test("fallback: función inexistente (PGRST202) → camino JS de la S3, la parte nace con publicado_at = ahora", async () => {
  const antes = Date.now();
  const r = await DespachoModel.publicarParcial(cab(), [itemId(1), itemId(2)], GRUPO);
  const despues = Date.now();
  assert.equal(r.movidos.length, 2);
  assert.equal(r.restantes, 1);
  const parte = bd.tablas.traslados_despachos.find((d) => d.id === r.despacho.id);
  assert.equal(parte.grupo_id, GRUPO);
  const t = Date.parse(parte.publicado_at);
  assert.ok(t >= antes && t <= despues, "publicado_at es el momento de la publicación, no el del borrador");
  assert.notEqual(parte.publicado_at, "2020-01-01T00:00:00.000Z");
  assert.equal(bd.log.filter((l) => l.rpc).length, 1, "intentó la función una sola vez");
});

test("fallback: PG 42883 que nombra la función también cae al camino JS", async () => {
  bd.rpcs.traslados_publicar_parcial = async () => ({
    data: null,
    error: { code: "42883", message: "function traslados_publicar_parcial(uuid, uuid[], uuid) does not exist" },
  });
  const r = await DespachoModel.publicarParcial(cab(), [itemId(3)], GRUPO);
  assert.equal(r.movidos.length, 1);
  assert.equal(bd.tablas.traslados_items.find((i) => i.id === itemId(3)).despacho_id, r.despacho.id);
});

test("NO hay fallback si el 42883 viene de OTRA función dentro de la transacción", async () => {
  bd.rpcs.traslados_publicar_parcial = async () => ({
    data: null,
    error: { code: "42883", message: "function otra_cosa(integer) does not exist" },
  });
  await assert.rejects(DespachoModel.publicarParcial(cab(), [itemId(1)], GRUPO), /otra_cosa/);
  assert.equal(opsEscritura().length, 0, "no se intentó el camino JS");
  assert.equal(bd.tablas.traslados_despachos.length, 1);
});

test("errores de negocio de la función se traducen a HTTP (422 / 409) y no caen al camino JS", async () => {
  const casos = [
    ["TRASLADOS_NINGUNO_PRESENTE", 422],
    ["TRASLADOS_BORRADOR_CAMBIO", 409],
    ["TRASLADOS_NADA_MOVIDO", 409],
    ["TRASLADOS_GRUPO_NO_ABIERTO", 409],
  ];
  for (const [mensaje, status] of casos) {
    bd.rpcs.traslados_publicar_parcial = async () => ({
      data: null,
      error: { code: "P0001", message: mensaje },
    });
    await assert.rejects(DespachoModel.publicarParcial(cab(), [itemId(1)], GRUPO), (e) => {
      assert.equal(e.statusCode, status, mensaje);
      assert.equal(e.expose, true);
      assert.ok(!e.message.startsWith("TRASLADOS_"), "el mensaje es para humanos");
      return true;
    });
  }
  assert.equal(opsEscritura().length, 0);
  assert.equal(bd.tablas.traslados_despachos.length, 1);
});

test("error inesperado de la función se propaga como Error 500 sin fallback", async () => {
  bd.rpcs.traslados_publicar_parcial = async () => ({
    data: null,
    error: { code: "XX000", message: "boom" },
  });
  await assert.rejects(DespachoModel.publicarParcial(cab(), [itemId(1)], GRUPO), (e) => {
    assert.match(e.message, /boom/);
    assert.notEqual(e.statusCode, 409);
    return true;
  });
  assert.equal(opsEscritura().length, 0);
});

test("fallback: avisa con console.warn que se usó el camino JS (la 047 no está aplicada)", async () => {
  const avisos = [];
  const original = console.warn;
  console.warn = (...a) => avisos.push(a.join(" "));
  try {
    await DespachoModel.publicarParcial(cab(), [itemId(1)], GRUPO);
  } finally {
    console.warn = original;
  }
  assert.equal(avisos.length, 1);
  assert.match(avisos[0], /traslados_publicar_parcial/);
  assert.match(avisos[0], /047/);
});

test("rpc OK: no emite el aviso de fallback", async () => {
  bd.rpcs.traslados_publicar_parcial = async () => ({ data: { despacho: { id: "p1" }, movidos: [] }, error: null });
  const avisos = [];
  const original = console.warn;
  console.warn = (...a) => avisos.push(a.join(" "));
  try {
    await DespachoModel.publicarParcial(cab(), [itemId(1)], GRUPO);
  } finally {
    console.warn = original;
  }
  assert.equal(avisos.length, 0);
});

test("rpc sin error pero sin `despacho` (data null o incompleto) lanza un 500, no revienta con undefined", async () => {
  for (const data of [null, {}, { movidos: [] }, { despacho: null, movidos: [] }]) {
    bd.rpcs.traslados_publicar_parcial = async () => ({ data, error: null });
    await assert.rejects(DespachoModel.publicarParcial(cab(), [itemId(1)], GRUPO), (e) => {
      assert.ok(e instanceof Error);
      assert.match(e.message, /traslados_publicar_parcial/);
      assert.notEqual(e.statusCode, 409);
      return true;
    });
  }
  assert.equal(opsEscritura().length, 0);
});

test("NO hay fallback si el error nombra una función que solo CONTIENE el nombre (nombre exacto)", async () => {
  bd.rpcs.traslados_publicar_parcial = async () => ({
    data: null,
    error: { code: "42883", message: "function traslados_publicar_parcial_v2(uuid) does not exist" },
  });
  await assert.rejects(DespachoModel.publicarParcial(cab(), [itemId(1)], GRUPO), /traslados_publicar_parcial_v2/);
  assert.equal(opsEscritura().length, 0, "no se intentó el camino JS");
});
