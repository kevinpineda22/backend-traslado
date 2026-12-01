import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Aviso de capacidad de Llano (S6, spec D7, sin migración):

     GET /api/priorizacion/riesgo-capacidad?destino=  ->  { [codigo]: { veces, ventana } }

   R7.1 un producto se marca si en `veces` de las últimas `ventana` requisiciones estuvo en
   inventario 0 o <= stock de seguridad (foto al publicar). R7.2 una requisición partida o
   publicada varias veces cuenta UNA vez; el producto ausente cuenta como "sin riesgo".
   R7.3 `veces` y `ventana` salen de la config. Solo informa los marcados.
   ============================================================================= */

const LLANO = "00401";
const MACHADO = "01201";

let bd;
let configPriorizacion;
let configFalla;
let lecturasReposicion;
let Priorizacion;
let Controller;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/config/supabase.js", {
    supabase: { from: (t) => bd.supabase.from(t), rpc: (n, a) => bd.supabase.rpc(n, a) },
  });
  mockModulo("../src/models/Config.model.js", {
    obtener: async () => {
      lecturasReposicion++;
      return {
      llano: { A: 1, B: 3, C: 5 },
      machado: { A: 2, B: 4, C: 6 },
      general: { periodoCubrimiento: null },
      };
    },
    obtenerPriorizacion: async () => {
      if (configFalla) throw new Error("Error al leer config: fetch failed");
      return configPriorizacion;
    },
  });
  Priorizacion = await import("../src/services/priorizacion.service.js");
  Controller = await import("../src/controllers/priorizacion.controller.js");
});

beforeEach(() => {
  configFalla = false;
  lecturasReposicion = 0;
  bd = crearBD({ traslados_despachos: [], traslados_items: [] });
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

let seq = 0;
/** Despacho publicado `dia` días después del 2026-11-01. */
function despacho(dia, extra = {}) {
  const id = extra.id ?? `d${++seq}`;
  const fecha = new Date(Date.UTC(2026, 10, 1 + dia, 12)).toISOString();
  bd.tablas.traslados_despachos.push({
    id,
    destino: LLANO,
    estado: "Pendiente_carga",
    inactivo: false,
    grupo_id: null,
    parte_de: null,
    publicado_at: fecha,
    created_at: fecha,
    ...extra,
  });
  return id;
}
/** Renglón con la foto de inventario. `riesgo` = en riesgo (inv 0). */
function renglon(despachoId, codigo, { inv = 0, seg = 5 } = {}) {
  bd.tablas.traslados_items.push({
    id: `i${++seq}`,
    despacho_id: despachoId,
    codigo_item: codigo,
    stock_destino: inv,
    stock_seguridad: seg,
  });
}

const riesgo = (destino = LLANO) => Priorizacion.obtenerRiesgoCapacidad(destino);

test("3 de 5 requisiciones en riesgo: se marca; 2 de 5: no", async () => {
  for (let d = 1; d <= 5; d++) {
    const id = despacho(d);
    renglon(id, "A3", d <= 3 ? { inv: 0 } : { inv: 100 }); // 3 en riesgo
    renglon(id, "A2", d <= 2 ? { inv: 0 } : { inv: 100 }); // 2 en riesgo
  }
  assert.deepEqual(await riesgo(), { A3: { veces: 3, ventana: 5 } });
});

test("en riesgo = inventario <= stock de seguridad (con seguridad 0 solo el inventario 0)", async () => {
  const ids = [1, 2, 3].map((d) => despacho(d));
  for (const id of ids) {
    renglon(id, "IGUAL", { inv: 5, seg: 5 }); // <= seguridad: riesgo
    renglon(id, "SEG0", { inv: 4, seg: 0 }); // seguridad 0 e inventario > 0: no
    renglon(id, "SINSEG", { inv: 0, seg: null }); // sin seguridad pero inventario 0: riesgo
    renglon(id, "SOBRA", { inv: 6, seg: 5 }); // por encima: no
  }
  assert.deepEqual(Object.keys(await riesgo()).sort(), ["IGUAL", "SINSEG"]);
});

test("una requisición con 3 partes del mismo grupo cuenta UNA vez", async () => {
  // Un grupo con 3 partes, todas con el producto en riesgo, + 1 requisición sana: 1 vez, no 3.
  for (const n of [1, 2, 3]) renglon(despacho(1, { grupo_id: "g1", id: `p${n}` }), "X", { inv: 0 });
  const sana = despacho(2);
  renglon(sana, "X", { inv: 50 });
  assert.deepEqual(await riesgo(), {}, "1 de 2 no llega a 3");

  // Con dos requisiciones más en riesgo llega a 3 (grupo + 2), nunca por las partes.
  renglon(despacho(3), "X", { inv: 0 });
  renglon(despacho(4), "X", { inv: 0 });
  assert.deepEqual(await riesgo(), { X: { veces: 3, ventana: 4 } });
});

test("división legacy (sin grupo): las partes cuentan por su despacho raíz (parte_de)", async () => {
  const raiz = despacho(1, { id: "raiz" });
  renglon(raiz, "L", { inv: 0 });
  renglon(despacho(1, { parte_de: raiz, id: "hija1" }), "L", { inv: 0 });
  renglon(despacho(1, { parte_de: "hija1", id: "nieta" }), "L", { inv: 0 }); // cadena
  renglon(despacho(2), "L", { inv: 0 });
  assert.deepEqual(await riesgo(), {}, "raíz+hijas = 1, más 1 = 2 de 3 requeridas");
  renglon(despacho(3), "L", { inv: 0 });
  assert.deepEqual(await riesgo(), { L: { veces: 3, ventana: 3 } });
});

test("un producto ausente de una requisición cuenta como sin riesgo", async () => {
  const ids = [1, 2, 3, 4, 5].map((d) => despacho(d));
  renglon(ids[0], "P", { inv: 0 });
  renglon(ids[1], "P", { inv: 0 });
  // ausente en las otras 3
  for (const id of ids.slice(2)) renglon(id, "OTRO", { inv: 99 });
  assert.deepEqual(await riesgo(), {});
});

test("menos requisiciones que la ventana: evalúa las que hay; ventana = las evaluadas", async () => {
  for (let d = 1; d <= 3; d++) renglon(despacho(d), "Q", { inv: 0 });
  assert.deepEqual(await riesgo(), { Q: { veces: 3, ventana: 3 } });
});

test("solo cuentan las últimas `ventana` requisiciones (las viejas no)", async () => {
  // 3 viejas en riesgo + 5 nuevas sanas: nada.
  for (let d = 1; d <= 3; d++) renglon(despacho(d), "V", { inv: 0 });
  for (let d = 10; d <= 14; d++) renglon(despacho(d), "V", { inv: 80 });
  assert.deepEqual(await riesgo(), {});
});

test("Borrador e inactivos no son requisiciones", async () => {
  for (let d = 1; d <= 3; d++) renglon(despacho(d), "Z", { inv: 0 });
  renglon(despacho(4, { estado: "Borrador" }), "Z", { inv: 80 });
  renglon(despacho(5, { inactivo: true }), "Z", { inv: 80 });
  assert.deepEqual(await riesgo(), { Z: { veces: 3, ventana: 3 } });
});

test("renglones sin foto (stock_destino null) no cuentan como riesgo", async () => {
  for (let d = 1; d <= 3; d++) {
    bd.tablas.traslados_items.push({
      id: `n${d}`,
      despacho_id: despacho(d),
      codigo_item: "N",
      stock_destino: null,
      stock_seguridad: null,
    });
  }
  assert.deepEqual(await riesgo(), {});
});

test("multi-UM: dos renglones del mismo codigo en una requisición cuentan una vez", async () => {
  for (let d = 1; d <= 2; d++) {
    const id = despacho(d);
    renglon(id, "M", { inv: 0 });
    renglon(id, "M", { inv: 0 });
  }
  assert.deepEqual(await riesgo(), {}, "2 requisiciones, no 4");
});

test("veces y ventana salen de la config (R7.3)", async () => {
  configPriorizacion.riesgo = { veces: 2, ventana: 4 };
  for (let d = 1; d <= 4; d++) renglon(despacho(d), "C", d <= 2 ? { inv: 0 } : { inv: 70 });
  assert.deepEqual(await riesgo(), { C: { veces: 2, ventana: 4 } });
});

test("bandera apagada: {} y NO toca despachos ni renglones", async () => {
  configPriorizacion.activa = false;
  renglon(despacho(1), "A", { inv: 0 });
  bd.log.length = 0;
  assert.deepEqual(await riesgo(), {});
  assert.equal(bd.log.length, 0);
});

test("Machado: {} sin ninguna consulta (ni siquiera la config)", async () => {
  renglon(despacho(1, { destino: MACHADO }), "A", { inv: 0 });
  bd.log.length = 0;
  assert.deepEqual(await riesgo(MACHADO), {});
  assert.equal(bd.log.length, 0);
});

test("config ilegible: se trata como bandera apagada ({}), no tumba la pantalla", async () => {
  configFalla = true;
  assert.deepEqual(await riesgo(), {});
});

test("sin despachos: {}", async () => {
  assert.deepEqual(await riesgo(), {});
});

test("el destino de otra sede no mezcla requisiciones", async () => {
  for (let d = 1; d <= 3; d++) renglon(despacho(d, { destino: "00402" }), "O", { inv: 0 });
  assert.deepEqual(await riesgo(), {});
});

/* ── Correcciones del juicio (F1–F8) ─────────────────────────────────────── */

const selectsDe = (tabla) => bd.log.filter((l) => l.tabla === tabla && l.op === "select");

test("F1 itemsDe pagina con orden estable por id y cuenta TODOS los renglones (> 1000)", async () => {
  configPriorizacion.riesgo = { veces: 3, ventana: 3 };
  const ids = [1, 2, 3].map((d) => despacho(d));
  for (const id of ids) for (let n = 0; n < 1100; n++) renglon(id, `C${n}`, { inv: 0 });
  const r = await riesgo();
  assert.equal(Object.keys(r).length, 1100);
  assert.deepEqual(r.C0, { veces: 3, ventana: 3 });
  assert.deepEqual(r.C1099, { veces: 3, ventana: 3 });
  const lecturas = selectsDe("traslados_items");
  assert.ok(lecturas.length >= 2, "pagina");
  for (const l of lecturas) assert.deepEqual(l.orden, [["id", { ascending: true }]]);
});

test("F2 cadena mixta: hijo sin grupo y padre con grupo cuentan UNA requisición", async () => {
  configPriorizacion.riesgo = { veces: 3, ventana: 5 };
  renglon(despacho(1, { id: "padre", grupo_id: "g1" }), "K", { inv: 0 });
  renglon(despacho(1, { id: "hijo", parte_de: "padre" }), "K", { inv: 0 });
  renglon(despacho(2), "K", { inv: 0 });
  renglon(despacho(3), "K", { inv: 0 });
  assert.deepEqual(await riesgo(), { K: { veces: 3, ventana: 3 } });
});

test("F2 el padre con grupo fuera de la lectura reciente (inactivo) se resuelve por id", async () => {
  configPriorizacion.riesgo = { veces: 2, ventana: 5 };
  despacho(1, { id: "padre", grupo_id: "g1", inactivo: true });
  renglon(despacho(1, { id: "hijo", parte_de: "padre" }), "K", { inv: 0 });
  renglon(despacho(1, { id: "hermano", grupo_id: "g1" }), "K", { inv: 0 });
  renglon(despacho(2), "K", { inv: 0 });
  assert.deepEqual(await riesgo(), { K: { veces: 2, ventana: 2 } }, "hijo y hermano = g1, +1");
});

test("F2 cadena profunda: sube hasta la raíz fuera de la lectura reciente", async () => {
  configPriorizacion.riesgo = { veces: 2, ventana: 5 };
  despacho(1, { id: "raiz", inactivo: true });
  despacho(1, { id: "m1", parte_de: "raiz", inactivo: true });
  renglon(despacho(1, { id: "h1", parte_de: "m1" }), "K", { inv: 0 });
  renglon(despacho(1, { id: "h2", parte_de: "raiz" }), "K", { inv: 0 });
  renglon(despacho(2), "K", { inv: 0 });
  assert.deepEqual(await riesgo(), { K: { veces: 2, ventana: 2 } }, "h1 y h2 comparten raíz");
});

test("F2 tope de 5 niveles: una cadena más larga no se recorre sin fin y no tumba", async () => {
  configPriorizacion.riesgo = { veces: 2, ventana: 5 };
  for (let n = 0; n < 9; n++) {
    despacho(1, { id: `n${n}`, parte_de: n < 8 ? `n${n + 1}` : null, inactivo: true });
  }
  renglon(despacho(1, { id: "hoja1", parte_de: "n0" }), "K", { inv: 0 });
  renglon(despacho(1, { id: "hoja2", parte_de: "n0" }), "K", { inv: 0 });
  assert.deepEqual(await riesgo(), {}, "dos hojas del mismo padre = una requisición");
  assert.ok(selectsDe("traslados_despachos").length <= 1 + 5, "a lo sumo 5 vueltas por niveles");
});

test("F2 ciclo en parte_de: termina (no cuelga)", async () => {
  renglon(despacho(1, { id: "a", parte_de: "b" }), "K", { inv: 0 });
  renglon(despacho(1, { id: "b", parte_de: "a" }), "K", { inv: 0 });
  assert.deepEqual(await riesgo(), {});
});

test("F3 despachosRecientes ordena por publicado_at desc (nulls al final) y created_at desc", async () => {
  renglon(despacho(1), "K", { inv: 0 });
  await riesgo();
  assert.deepEqual(selectsDe("traslados_despachos")[0].orden, [
    ["publicado_at", { ascending: false, nullsFirst: false }],
    ["created_at", { ascending: false }],
  ]);
});

test("F3 al llegar al tope de 500 despachos avisa por consola", async () => {
  const avisos = [];
  const m = mock.method(console, "warn", (...a) => avisos.push(a.join(" ")));
  try {
    for (let n = 0; n < 500; n++) despacho(1 + (n % 20));
    await riesgo();
    assert.equal(avisos.length, 1);
    assert.match(avisos[0], /500/);
    avisos.length = 0;
    bd.tablas.traslados_despachos.length = 499;
    await riesgo();
    assert.equal(avisos.length, 0, "bajo el tope no avisa");
  } finally {
    m.mock.restore();
  }
});

test("F3 la ventana efectiva se acota a 20 aunque la config pida más", async () => {
  configPriorizacion.riesgo = { veces: 3, ventana: 50 };
  for (let d = 1; d <= 25; d++) renglon(despacho(d), "K", { inv: 0 });
  assert.deepEqual(await riesgo(), { K: { veces: 20, ventana: 20 } });
});

test("veces se acota a la ventana efectiva: con veces > 20 igual se puede marcar", async () => {
  configPriorizacion.riesgo = { veces: 30, ventana: 50 };
  for (let d = 1; d <= 25; d++) renglon(despacho(d), "K", { inv: 0 });
  assert.deepEqual(await riesgo(), { K: { veces: 20, ventana: 20 } });
});

test("F5 sin la columna grupo_id (42703) se relee sin ella", async () => {
  for (let d = 1; d <= 3; d++) renglon(despacho(d), "K", { inv: 0 });
  bd.hooks.antesDe = (tabla, op, c) =>
    tabla === "traslados_despachos" && /grupo_id/.test(c.cols)
      ? { error: { code: "42703", message: "column traslados_despachos.grupo_id does not exist" } }
      : undefined;
  assert.deepEqual(await riesgo(), { K: { veces: 3, ventana: 3 } });
});

test("F5 también sin grupo_id al subir por parte_de (PGRST204)", async () => {
  configPriorizacion.riesgo = { veces: 2, ventana: 5 };
  despacho(1, { id: "raiz", inactivo: true });
  renglon(despacho(1, { id: "h1", parte_de: "raiz" }), "K", { inv: 0 });
  renglon(despacho(1, { id: "h2", parte_de: "raiz" }), "K", { inv: 0 });
  renglon(despacho(2), "K", { inv: 0 });
  bd.hooks.antesDe = (tabla, op, c) =>
    tabla === "traslados_despachos" && /grupo_id/.test(c.cols)
      ? { error: { code: "PGRST204", message: "Could not find the 'grupo_id' column of 'traslados_despachos' in the schema cache" } }
      : undefined;
  assert.deepEqual(await riesgo(), { K: { veces: 2, ventana: 2 } });
});

test("F5 un error que solo menciona grupo_id (sin código de columna) NO se traga", async () => {
  renglon(despacho(1), "K", { inv: 0 });
  bd.hooks.antesDe = (tabla, op, c) =>
    tabla === "traslados_despachos" && /grupo_id/.test(c.cols)
      ? { error: { code: "57014", message: "timeout leyendo grupo_id" } }
      : undefined;
  await assert.rejects(riesgo(), /timeout/);
});

test("F5 columna inexistente pero OTRA (42703 de otra columna) tampoco se traga", async () => {
  renglon(despacho(1), "K", { inv: 0 });
  bd.hooks.antesDe = (tabla) =>
    tabla === "traslados_despachos"
      ? { error: { code: "42703", message: "column traslados_despachos.otra does not exist" } }
      : undefined;
  await assert.rejects(riesgo(), /otra/);
});

test("F6 no lee la config de reposición (cadencias) y los lotes de renglones van acotados en paralelo", async () => {
  configPriorizacion.riesgo = { veces: 3, ventana: 5 };
  for (let d = 1; d <= 5; d++) for (let p = 0; p < 18; p++) renglon(despacho(d, { grupo_id: `g${d}` }), "K", { inv: 0 });
  let enVuelo = 0;
  let maximo = 0;
  bd.hooks.antesDe = async (tabla) => {
    if (tabla !== "traslados_items") return;
    enVuelo++;
    maximo = Math.max(maximo, enVuelo);
    await new Promise((r) => setTimeout(r, 5));
    enVuelo--;
  };
  assert.deepEqual(await riesgo(), { K: { veces: 5, ventana: 5 } });
  assert.equal(lecturasReposicion, 0);
  assert.ok(maximo >= 2 && maximo <= 4, `paralelismo ${maximo}`);
});

test("F8 controlador: sin destino responde 400 y no llama al servicio", async () => {
  const salida = { status: 200, body: undefined, siguio: false };
  const res = {
    status(s) {
      salida.status = s;
      return this;
    },
    json(b) {
      salida.body = b;
      return this;
    },
  };
  await Controller.obtenerRiesgoCapacidad({ query: {} }, res, () => (salida.siguio = true));
  assert.equal(salida.status, 400);
  assert.deepEqual(salida.body, { ok: false, error: "destino es requerido" });
  assert.equal(salida.siguio, false);
  assert.equal(bd.log.length, 0);
});

test("F8 controlador: con destino responde { ok, data }", async () => {
  for (let d = 1; d <= 3; d++) renglon(despacho(d), "K", { inv: 0 });
  let body;
  await Controller.obtenerRiesgoCapacidad({ query: { destino: LLANO } }, { json: (b) => (body = b) }, () => {});
  assert.deepEqual(body, { ok: true, data: { K: { veces: 3, ventana: 3 } } });
});
