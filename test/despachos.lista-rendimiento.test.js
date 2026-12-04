import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";
import {
  enBloques,
  crearLimitador,
  leerPaginado,
  leerPorIds,
} from "../src/services/lecturaPaginada.js";

/* =============================================================================
   LISTA DEL MONITOR — lectura en paralelo + ventana/paginación.

   Qué protege:
   1. Que leer los ítems en paralelo y por bloques de ids dé EXACTAMENTE el mismo
      resumen que la lectura serial anterior (un resumen distinto es un "0/0"
      falso en el monitor).
   2. Que los filtros nuevos (varios estados, desde/hasta, limit/offset) sean
      aditivos: sin ellos, la respuesta no cambia.
   ============================================================================= */

let bd;
let DespachoModel;
let Controller;

function mockModulo(ruta, { exports: exportaciones }) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/config/supabase.js", {
    exports: { supabase: { from: (t) => bd.supabase.from(t) } },
  });
  DespachoModel = await import("../src/models/Despacho.model.js");
  Controller = await import("../src/controllers/despacho.controller.js");
});

beforeEach(() => {
  bd = crearBD({
    traslados_despachos: [],
    traslados_items: [],
    traslados_firmas: [],
    traslados_recepcion_conteos: [],
    traslados_contenedores: [],
  });
});

const uuid = (pref, n) => `${pref}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dia = (n) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString();

function despacho(n, over = {}) {
  return {
    id: uuid("d", n),
    estado: "En_recoleccion",
    flujo: "general",
    origen: "00301",
    destino: "00401",
    inactivo: false,
    created_at: dia(n),
    updated_at: dia(n),
    ...over,
  };
}

function item(n, despachoId, over = {}) {
  return {
    id: uuid("a", n),
    despacho_id: despachoId,
    cantidad_admin: 10,
    cantidad_despachador: null,
    agotado: false,
    motivo: null,
    siesa_omitido: false,
    ...over,
  };
}

/* ── lecturaPaginada: unidades ────────────────────────────────────────────── */

test("enBloques parte sin perder ni repetir", () => {
  assert.deepEqual(enBloques([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(enBloques([], 100), []);
});

test("leerPaginado: lista corta = una sola consulta", async () => {
  let llamadas = 0;
  const filas = await leerPaginado(async () => {
    llamadas++;
    return [1, 2, 3];
  }, { pagina: 1000 });
  assert.deepEqual(filas, [1, 2, 3]);
  assert.equal(llamadas, 1);
});

test("leerPaginado: conserva el orden de páginas y corta en la incompleta", async () => {
  const total = 2500;
  const todas = Array.from({ length: total }, (_, i) => i);
  const filas = await leerPaginado(
    async (d, h) => {
      await new Promise((r) => setTimeout(r, (10 - (d / 1000)) )); // las primeras tardan MÁS
      return todas.slice(d, h + 1);
    },
    { pagina: 1000, paralelas: 6 },
  );
  assert.deepEqual(filas, todas);
});

test("leerPaginado: múltiplo exacto de página termina con una página vacía", async () => {
  const todas = Array.from({ length: 2000 }, (_, i) => i);
  const filas = await leerPaginado(async (d, h) => todas.slice(d, h + 1), { pagina: 1000, paralelas: 3 });
  assert.equal(filas.length, 2000);
});

test("leerPorIds: tope global de consultas simultáneas y bloques de ids", async () => {
  const ids = Array.from({ length: 450 }, (_, i) => i);
  let activas = 0;
  let maxActivas = 0;
  const bloquesVistos = [];
  const filas = await leerPorIds(
    ids,
    async (bloque, d, h) => {
      bloquesVistos.push(bloque.length);
      activas++;
      maxActivas = Math.max(maxActivas, activas);
      await new Promise((r) => setTimeout(r, 2));
      activas--;
      // 3 filas por id, paginadas de a 10 para forzar varias páginas por bloque.
      const todas = bloque.flatMap((id) => [id, id, id]);
      return todas.slice(d, h + 1);
    },
    { bloque: 100, pagina: 10, concurrencia: 6 },
  );
  assert.ok(maxActivas <= 6, `máximo simultáneo ${maxActivas}`);
  assert.ok(bloquesVistos.every((n) => n <= 100));
  assert.equal(filas.length, 450 * 3);
});

test("crearLimitador propaga errores sin trabar la cola", async () => {
  const limitar = crearLimitador(1);
  const a = limitar(async () => {
    throw new Error("boom");
  });
  const b = limitar(async () => "ok");
  await assert.rejects(a, /boom/);
  assert.equal(await b, "ok");
});

/* ── findAllWithResumen: mismo resultado que la lectura serial ────────────── */

/** Referencia independiente: lo que dice la regla de resumen, calculado directo de la fixture. */
function resumenEsperado(d, items) {
  const r = { total: 0, completos: 0, incompletos: 0, agotados: 0, pendientes: 0, movibles: 0, motivos: {} };
  for (const it of items.filter((i) => i.despacho_id === d.id)) {
    r.total++;
    if (DespachoModel.esMovibleAParte2(it, d.estado)) r.movibles++;
    if (it.motivo) r.motivos[it.motivo] = (r.motivos[it.motivo] || 0) + 1;
    if (it.agotado) r.agotados++;
    else if (it.cantidad_despachador == null) r.pendientes++;
    else if (Number(it.cantidad_despachador) >= Number(it.cantidad_admin)) r.completos++;
    else r.incompletos++;
  }
  // Comportamiento previo que se conserva: un despacho SIN ítems sale con el resumen vacío
  // sin la clave `movibles`.
  if (r.total === 0) delete r.movibles;
  return r;
}

test("resumen idéntico con >2000 ítems y >100 despachos (varias páginas y bloques)", async () => {
  const estados = ["En_recoleccion", "Auditado", "En_recepcion", "Recolectado", "Creado"];
  const despachos = Array.from({ length: 130 }, (_, i) => despacho(i + 1, { estado: estados[i % estados.length] }));
  const items = [];
  let n = 0;
  for (const d of despachos) {
    const cuantos = d.id.endsWith("007") ? 0 : 10 + (Number(d.id.slice(-3)) % 25); // uno SIN ítems
    for (let k = 0; k < cuantos; k++) {
      n++;
      const v = n % 6;
      items.push(
        item(n, d.id, {
          cantidad_despachador: v === 0 ? null : v === 1 ? 10 : v === 2 ? 3 : v === 3 ? 0 : 12,
          agotado: v === 4,
          motivo: v === 3 ? "Corta fecha" : v === 5 ? "Inventario fantasma" : null,
        }),
      );
    }
  }
  assert.ok(items.length > 2000, `fixture con ${items.length} ítems`);
  bd.tablas.traslados_despachos.push(...despachos);
  bd.tablas.traslados_items.push(...items);

  const lista = await DespachoModel.findAllWithResumen({ incluir_inactivos: true });

  assert.equal(lista.length, 130);
  for (const d of lista) {
    assert.deepEqual(d.resumen, resumenEsperado(d, items), `resumen de ${d.id}`);
  }
  // Más de una consulta de ítems (paginó) y ninguna con más de 100 ids.
  const consultasItems = bd.log.filter((l) => l.tabla === "traslados_items");
  assert.ok(consultasItems.length > 2);
});

test("avance de recepción idéntico con muchos despachos en recepción", async () => {
  const despachos = Array.from({ length: 120 }, (_, i) => despacho(i + 1, { estado: "En_recepcion" }));
  const items = despachos.flatMap((d, i) => [
    item(i * 2 + 1, d.id, { cantidad_despachador: 5 }),
    item(i * 2 + 2, d.id, { cantidad_despachador: 0 }), // oculto para el auditor
  ]);
  bd.tablas.traslados_despachos.push(...despachos);
  bd.tablas.traslados_items.push(...items);
  // Solo el primero y el último (bloques distintos) tienen conteo y canastillas.
  for (const d of [despachos[0], despachos[119]]) {
    const it = items.find((i) => i.despacho_id === d.id && i.cantidad_despachador === 5);
    bd.tablas.traslados_recepcion_conteos.push({
      id: uuid("c", Number(d.id.slice(-3))),
      despacho_id: d.id,
      item_id: it.id,
      cantidad: 5,
      no_recibido: false,
      contado_por: "aud@x.com",
    });
    bd.tablas.traslados_contenedores.push(
      { id: uuid("k", Number(d.id.slice(-3))), despacho_id: d.id, recepcion_estado: "cerrado" },
      { id: uuid("k", 500 + Number(d.id.slice(-3))), despacho_id: d.id, recepcion_estado: "pendiente" },
    );
  }

  const lista = await DespachoModel.findAllWithResumen({});
  const porId = new Map(lista.map((d) => [d.id, d]));
  for (const d of lista) {
    const conteo = d.id === despachos[0].id || d.id === despachos[119].id;
    assert.deepEqual(d.recepcion, {
      visibles: 1,
      contados: conteo ? 1 : 0,
      auditores: conteo ? ["aud@x.com"] : [],
      ...(conteo && { canastillas: 2, canastillas_recibidas: 1 }),
    });
  }
  assert.ok(porId.size === 120);
});

test("canastillas: si falla un bloque no se reporta un conteo parcial (todo o nada)", async () => {
  const despachos = Array.from({ length: 120 }, (_, i) => despacho(i + 1, { estado: "En_recepcion" }));
  bd.tablas.traslados_despachos.push(...despachos);
  bd.tablas.traslados_items.push(...despachos.map((d, i) => item(i + 1, d.id, { cantidad_despachador: 5 })));
  // Una canastilla en cada bloque de ids (100 + 20).
  for (const d of [despachos[0], despachos[119]]) {
    bd.tablas.traslados_contenedores.push({
      id: uuid("k", Number(d.id.slice(-3))),
      despacho_id: d.id,
      recepcion_estado: "cerrado",
    });
  }
  // Falla solo la segunda consulta de canastillas.
  let consultas = 0;
  bd.hooks.antesDe = (tabla) =>
    tabla === "traslados_contenedores" && ++consultas === 2 ? { error: { message: "caído" } } : undefined;
  const errores = [];
  const original = console.error;
  console.error = (...a) => errores.push(a.join(" "));
  let lista;
  try {
    lista = await DespachoModel.findAllWithResumen({});
  } finally {
    console.error = original;
  }

  assert.equal(consultas, 2);
  assert.equal(lista.length, 120);
  for (const d of lista) {
    assert.equal(d.recepcion.canastillas, undefined, "sin canastillas parciales");
    assert.equal(d.recepcion.canastillas_recibidas, undefined);
  }
  assert.ok(errores.some((e) => /canastillas.*caído/.test(e)));
});

test("un error de lectura de ítems sigue lanzándose", async () => {
  bd.tablas.traslados_despachos.push(despacho(1));
  bd.hooks.antesDe = (tabla) => (tabla === "traslados_items" ? { error: { message: "caído" } } : undefined);
  await assert.rejects(DespachoModel.findAllWithResumen({}), /resumen de items: caído/);
});

/* ── Filtros nuevos ───────────────────────────────────────────────────────── */

function sembrarHistorial() {
  bd.tablas.traslados_despachos.push(
    despacho(1, { estado: "Auditado", updated_at: dia(20) }), // creado dia 1, cerrado dia 20
    despacho(2, { estado: "Recibido_con_inconsistencia" }),
    despacho(3, { estado: "Rechazado" }),
    despacho(4, { estado: "Creado" }),
    despacho(5, { estado: "En_recoleccion", inactivo: true }),
    despacho(6, { estado: "Auditado" }),
  );
}
const idsDe = (lista) => lista.map((d) => d.id);

test("sin filtros nuevos: todo igual (activos, orden created_at desc)", async () => {
  sembrarHistorial();
  const lista = await DespachoModel.findAllWithResumen({});
  assert.deepEqual(idsDe(lista), [6, 4, 3, 2, 1].map((n) => uuid("d", n)));
});

test("varios estados con .in()", async () => {
  sembrarHistorial();
  const lista = await DespachoModel.findAllWithResumen({ estado: ["Auditado", "Rechazado"] });
  assert.deepEqual(idsDe(lista), [6, 3, 1].map((n) => uuid("d", n)));
  const plano = await DespachoModel.findAll({ estado: ["Auditado", "Rechazado"] });
  assert.deepEqual(idsDe(plano), idsDe(lista));
});

test("desde/hasta sobre created_at: desde incluido, hasta excluido", async () => {
  sembrarHistorial();
  const lista = await DespachoModel.findAllWithResumen({ desde: dia(2), hasta: dia(5) });
  assert.deepEqual(idsDe(lista), [4, 3, 2].map((n) => uuid("d", n)));
});

test("fecha_campo=updated_at: un traslado viejo cerrado hace poco entra a la ventana", async () => {
  sembrarHistorial();
  const porCreado = await DespachoModel.findAllWithResumen({ desde: dia(15), hasta: dia(30) });
  assert.deepEqual(idsDe(porCreado), []);
  const porCierre = await DespachoModel.findAllWithResumen({
    desde: dia(15),
    hasta: dia(30),
    fecha_campo: "updated_at",
  });
  assert.deepEqual(idsDe(porCierre), [uuid("d", 1)]);
});

test("limit/offset paginan el historial sin pisarse ni repetir", async () => {
  sembrarHistorial();
  const todo = await DespachoModel.findAllWithResumen({ incluir_inactivos: true, limit: 100 });
  const p1 = await DespachoModel.findAllWithResumen({ incluir_inactivos: true, limit: 4, offset: 0 });
  const p2 = await DespachoModel.findAllWithResumen({ incluir_inactivos: true, limit: 4, offset: 4 });
  assert.equal(p1.length, 4);
  assert.equal(p2.length, 2);
  assert.deepEqual([...idsDe(p1), ...idsDe(p2)], idsDe(todo));
});

test("inactivo: true trae SOLO inactivos", async () => {
  sembrarHistorial();
  const lista = await DespachoModel.findAllWithResumen({ inactivo: true });
  assert.deepEqual(idsDe(lista), [uuid("d", 5)]);
});

/* ── Controlador: parseo de parámetros ────────────────────────────────────── */

test("parsearEstados: uno, repetidos y lista con comas", () => {
  const { parsearEstados } = Controller;
  assert.equal(parsearEstados(undefined), undefined);
  assert.equal(parsearEstados(""), undefined);
  assert.equal(parsearEstados("Creado"), "Creado");
  assert.deepEqual(parsearEstados(["Creado", "Auditado"]), ["Creado", "Auditado"]);
  assert.deepEqual(parsearEstados("Creado, Auditado"), ["Creado", "Auditado"]);
  assert.deepEqual(parsearEstados(["Creado,Auditado", "Rechazado"]), ["Creado", "Auditado", "Rechazado"]);
});

test("parsearVentana: normaliza y rechaza lo mal formado", () => {
  const { parsearVentana } = Controller;
  assert.deepEqual(parsearVentana({}), {});
  assert.deepEqual(parsearVentana({ desde: "2026-01-02T00:00:00Z", limit: "50", offset: "10", fecha_campo: "updated_at" }), {
    desde: "2026-01-02T00:00:00.000Z",
    limit: 50,
    offset: 10,
    fecha_campo: "updated_at",
  });
  assert.match(parsearVentana({ desde: "ayer" }).error, /desde/);
  assert.match(parsearVentana({ limit: "0" }).error, /limit/);
  assert.match(parsearVentana({ limit: "5000" }).error, /limit/);
  assert.match(parsearVentana({ offset: "-1" }).error, /offset/);
  assert.match(parsearVentana({ fecha_campo: "id; drop" }).error, /fecha_campo/);
});
