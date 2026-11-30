import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   CANDADO POR ASIGNACIÓN en la escritura de recolección (S4b.2, spec R5.8 / R5.9).

   Con la bandera encendida, en una parte AGRUPADA de Llano un renglón solo lo escribe
   quien lo tiene asignado (`asignado_a`), sin distinguir mayúsculas; un renglón sin
   asignar (NULL, es decir "en la cola") tampoco lo escribe nadie. Los dos canales de
   conflicto del spec:
     - escritura de UN renglón (`ItemModel.updateCantidadDespachador`) -> HTTP 409
       { codigo: "ASIGNADO_A_OTRO" };
     - lote `/recolectar` -> 200 con `conflictos[]` (codigo RENGLON_TOMADO | ASIGNADO_A_OTRO)
       y el resto de renglones se procesa.
   Bandera apagada, Machado o despacho sin grupo: comportamiento de siempre.
   ============================================================================= */

const D = "d0000000-0000-4000-8000-000000000001";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const ANA = "Ana@Merkahorrosas.com";
const BETO = "beto@merkahorrosas.com";

let bd;
let configPriorizacion;
let DespachoModel;
let DespachoService;
let ItemModel;
let ContenedoresService;
let errorHandler;

const itemId = (n) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function mockModulo(ruta, exportaciones) {
  const mayor = Number(process.versions.node.split(".")[0]);
  mock.module(ruta, mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
}

before(async () => {
  mockModulo("../src/config/supabase.js", {
    supabase: { from: (t) => bd.supabase.from(t), rpc: (n, a) => bd.supabase.rpc(n, a) },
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

  DespachoModel = await import("../src/models/Despacho.model.js");
  DespachoService = await import("../src/services/despacho.service.js");
  ItemModel = await import("../src/models/Item.model.js");
  ContenedoresService = await import("../src/services/contenedores.service.js");
  ({ errorHandler } = await import("../src/middleware/errorHandler.js"));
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
    unidad_medida: "UND",
    factor: 1,
    cantidad_admin: 10,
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
const lote = (...ns) => ns.map((n) => ({ id: itemId(n), cantidad: 3 }));

beforeEach(() => {
  bd = crearBD({
    traslados_despachos: [despacho()],
    traslados_items: [],
    traslados_firmas: [],
    traslados_contenedores: [],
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

/* ── Lote /recolectar ────────────────────────────────────────────────────── */

test("el dueño asignado escribe su renglón (mayúsculas distintas) y queda sellado a su nombre", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: "ana@merkahorrosas.com" }));
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(r.resultados.length, 1);
  assert.deepEqual(r.conflictos, []);
  assert.equal(fila(1).cantidad_despachador, 3);
  assert.equal(fila(1).recolectado_por, ANA);
});

test("renglón asignado a OTRO: va a conflictos con ASIGNADO_A_OTRO, no se escribe, y el resto del lote se procesa", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: BETO }),
    item(2, { asignado_a: ANA }),
    item(3, { asignado_a: ANA }),
  );
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1, 2, 3), ANA);
  assert.equal(r.conflictos.length, 1);
  assert.equal(r.conflictos[0].item_id, itemId(1));
  assert.equal(r.conflictos[0].codigo, "ASIGNADO_A_OTRO");
  assert.equal(r.conflictos[0].dueno, BETO);
  assert.ok(r.conflictos[0].error);
  assert.equal(r.resultados.length, 2, "los otros dos renglones sí se escribieron");
  assert.equal(fila(1).cantidad_despachador, null);
  assert.equal(fila(1).recolectado_por, null);
  assert.equal(fila(2).cantidad_despachador, 3);
});

test("renglón SIN asignar (NULL, en la cola): también se rechaza, con dueno null", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: null }));
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(r.resultados.length, 0);
  assert.equal(r.conflictos[0].codigo, "ASIGNADO_A_OTRO");
  assert.equal(r.conflictos[0].dueno, null);
  assert.equal(fila(1).cantidad_despachador, null);
  assert.equal(fila(1).recolectado_por, null, "no se sella dueño");
});

test("renglón ya CONTADO por otro: RENGLON_TOMADO (el conteo manda sobre la asignación)", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: BETO, cantidad_despachador: 7, recolectado_por: BETO }),
  );
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(r.conflictos[0].codigo, "RENGLON_TOMADO");
  assert.equal(r.conflictos[0].dueno, BETO);
  assert.equal(fila(1).cantidad_despachador, 7);
});

test("lote sin despachador_id en una parte agrupada: ningún renglón se escribe (no se puede probar la propiedad)", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: ANA }), item(2, { asignado_a: null }));
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1, 2), null);
  assert.equal(r.resultados.length, 0);
  assert.equal(r.conflictos.length, 2);
  assert.ok(r.conflictos.every((c) => c.codigo === "ASIGNADO_A_OTRO"));
  assert.equal(fila(1).cantidad_despachador, null);
});

test("CARRERA: un swap reasigna el renglón entre la lectura y la escritura -> no se pisa, vuelve ASIGNADO_A_OTRO", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: ANA }));
  let metido = false;
  bd.hooks.antesDe = (tabla, op) => {
    if (!metido && tabla === "traslados_items" && op === "update") {
      metido = true;
      fila(1).asignado_a = BETO; // el swap de traslados_liberar
    }
  };
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(r.resultados.length, 0);
  assert.equal(r.conflictos[0].codigo, "ASIGNADO_A_OTRO");
  assert.equal(r.conflictos[0].dueno, BETO);
  assert.equal(fila(1).cantidad_despachador, null, "la escritura atada a la asignación leída no pegó");
});

test("escritura de UN renglón: 409 con codigo ASIGNADO_A_OTRO, y el errorHandler lo expone en el JSON", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: BETO }));
  let capturado;
  await assert.rejects(
    DespachoService.registrarRecoleccion(itemId(1), 3, false, null, null, null, null, ANA, D, null, null, {
      exigirAsignacion: true,
    }),
    (e) => {
      capturado = e;
      assert.equal(e.statusCode, 409);
      assert.equal(e.codigo, "ASIGNADO_A_OTRO");
      assert.equal(e.dueno, BETO);
      assert.equal(e.item_id, itemId(1));
      return true;
    },
  );
  const salida = {};
  const res = { status: (s) => ((salida.status = s), res), json: (b) => ((salida.body = b), res) };
  errorHandler(capturado, {}, res, () => {});
  assert.equal(salida.status, 409);
  assert.equal(salida.body.codigo, "ASIGNADO_A_OTRO");
});

test("el SISTEMA (recolectadoPor null, clasificación automática) no pasa por el candado de asignación", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: BETO }));
  // exigirAsignacion NO se pasa en las escrituras del sistema: sigue como siempre.
  const escrito = await ItemModel.updateCantidadDespachador(
    itemId(1), 0, true, "sin_stock", null, null, null, null, D,
  );
  assert.equal(escrito.motivo, "sin_stock");
  assert.equal(escrito.recolectado_por, null);
});

/* ── Paridad con el comportamiento de siempre ────────────────────────────── */

// Lecturas de la tabla de despachos: 1 = solo el chequeo de siempre (assertPuedeRecolectar);
// con el candado de asignación activo se suma la del grupo (+1).
const lecturasDeDespachos = () =>
  bd.log.filter((l) => l.tabla === "traslados_despachos" && l.op === "select").length;

test("bandera APAGADA: el renglón ajeno / sin asignar se escribe como siempre, sin consultas de la cola", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  bd.tablas.traslados_items.push(item(1, { asignado_a: BETO }), item(2, { asignado_a: null }));
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1, 2), ANA);
  assert.equal(r.resultados.length, 2);
  assert.deepEqual(r.conflictos, []);
  assert.equal(fila(1).cantidad_despachador, 3);
  assert.equal(lecturasDeDespachos(), 1, "sin lectura extra del grupo");
});

test("Machado: legado idéntico aunque la bandera esté encendida (no lee config ni grupo)", async () => {
  bd.tablas.traslados_despachos[0] = despacho({ destino: "01201", flujo: "machado", grupo_id: GRUPO });
  bd.tablas.traslados_items.push(item(1, { asignado_a: BETO }));
  bd.log.length = 0;
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(r.resultados.length, 1);
  assert.equal(fila(1).cantidad_despachador, 3);
  assert.equal(lecturasDeDespachos(), 1, "Machado no pregunta por el grupo");
});

test("despacho SIN grupo con la bandera encendida: legado (nadie lo asignó, nada que exigir)", async () => {
  bd.tablas.traslados_despachos[0] = despacho({ grupo_id: null });
  bd.tablas.traslados_items.push(item(1, { asignado_a: null }));
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(r.resultados.length, 1);
  assert.deepEqual(r.conflictos, []);
});

test("sin la capacidad 047 (columna ausente): no se pide asignado_a ni se exige nada", async () => {
  const previo = DespachoModel.capacidades.asignacion;
  DespachoModel.capacidades.asignacion = false;
  try {
    bd.tablas.traslados_items.push(item(1, { asignado_a: BETO }));
    const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
    assert.equal(r.resultados.length, 1);
  } finally {
    DespachoModel.capacidades.asignacion = previo;
  }
});

test("el choque RENGLON_TOMADO de siempre ahora también trae su codigo (campo aditivo)", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  bd.tablas.traslados_items.push(item(1, { cantidad_despachador: 7, recolectado_por: BETO }));
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(r.conflictos.length, 1);
  assert.equal(r.conflictos[0].codigo, "RENGLON_TOMADO");
  assert.equal(r.conflictos[0].dueno, BETO);
});

/* ── Canastillas: la otra puerta de escritura de un renglón ──────────────── */

test("canastillas: asignar producto ajeno a un contenedor se rechaza con ASIGNADO_A_OTRO y no toca el renglón", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: BETO, agotado: true, motivo: "sin_stock", cantidad_despachador: 0 }),
    item(2, { asignado_a: ANA }),
  );
  bd.tablas.traslados_contenedores.push({ id: "k1", despacho_id: D, numero: 1, estado: "abierto" });
  const r = await ContenedoresService.asignar(D, ANA, [
    { contenedor_id: "k1", item_id: itemId(1), cantidad: 2 },
  ]);
  assert.equal(r.resultados.length, 0);
  assert.equal(r.rechazados.length, 1);
  assert.equal(r.rechazados[0].codigo, "ASIGNADO_A_OTRO");
  assert.equal(fila(1).agotado, true, "el renglón ajeno no se tocó");
  assert.equal(fila(1).motivo, "sin_stock");
});

/* ── Fix round (jueces S4b-1) ────────────────────────────────────────────── */

test("lecturas: con el candado activo el lote NO hace lecturas extra del despacho (grupo_id viene de assertPuedeRecolectar)", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: ANA }));
  await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(lecturasDeDespachos(), 1);
});

test("config ilegible en una parte AGRUPADA: el lote falla 503 CONFIG_NO_DISPONIBLE y no escribe nada (fail-closed)", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: BETO }));
  configPriorizacion = null; // el mock de config lanza cuando es null
  await assert.rejects(DespachoService.registrarLoteRecoleccion(D, lote(1), ANA), (e) => {
    assert.equal(e.statusCode, 503);
    assert.equal(e.codigo, "CONFIG_NO_DISPONIBLE");
    return true;
  });
  assert.equal(fila(1).cantidad_despachador, null);
});

test("recolectado_por VIEJO: una fila sin tocar que A selló y se reasignó a B la escribe B (la asignación manda)", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: BETO, cantidad_despachador: 0, recolectado_por: ANA }),
  );
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), BETO);
  assert.equal(r.resultados.length, 1);
  assert.deepEqual(r.conflictos, []);
  assert.equal(fila(1).cantidad_despachador, 3);
  assert.equal(fila(1).recolectado_por, BETO);
});

test("recolectado_por viejo + fila sin tocar: quien NO es el asignado igual recibe ASIGNADO_A_OTRO", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: BETO, cantidad_despachador: 0, recolectado_por: ANA }),
  );
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(r.conflictos[0].codigo, "ASIGNADO_A_OTRO");
});

test("fila CONTADA de verdad por otro (aunque este asignada a mi): sigue siendo RENGLON_TOMADO", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: BETO, cantidad_despachador: 4, recolectado_por: ANA }),
  );
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), BETO);
  assert.equal(r.conflictos[0].codigo, "RENGLON_TOMADO");
  assert.equal(fila(1).cantidad_despachador, 4);
});

test("fila CONTADA con asignado_a NULL (legado previo a la cola): la corrige quien la conto (sin distinguir mayusculas)", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: null, cantidad_despachador: 5, recolectado_por: "ana@merkahorrosas.com" }),
  );
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(r.resultados.length, 1);
  assert.equal(fila(1).cantidad_despachador, 3);
});

test("fila contada con asignado_a NULL: otro usuario -> RENGLON_TOMADO; una fila SIN tocar sin asignar sigue rechazada", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: null, cantidad_despachador: 5, recolectado_por: ANA }),
    item(2, { asignado_a: null }),
  );
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1, 2), BETO);
  assert.equal(r.conflictos.find((c) => c.item_id === itemId(1)).codigo, "RENGLON_TOMADO");
  assert.equal(r.conflictos.find((c) => c.item_id === itemId(2)).codigo, "ASIGNADO_A_OTRO");
});

test("legado de correccion: si entre la lectura y la escritura alguien le asigna la fila a otro, no se pisa", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: null, cantidad_despachador: 5, recolectado_por: ANA }),
  );
  let metido = false;
  bd.hooks.antesDe = (tabla, op) => {
    if (!metido && tabla === "traslados_items" && op === "update") {
      metido = true;
      fila(1).asignado_a = BETO;
    }
  };
  const r = await DespachoService.registrarLoteRecoleccion(D, lote(1), ANA);
  assert.equal(r.resultados.length, 0);
  assert.equal(fila(1).cantidad_despachador, 5);
});

test("iniciar y abandonar sobre una parte AGRUPADA con la bandera encendida: 409 USAR_COLA", async () => {
  bd.tablas.traslados_despachos[0].estado = "Creado";
  const usarCola = (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.codigo, "USAR_COLA");
    return true;
  };
  await assert.rejects(DespachoService.iniciarRecoleccion(D, "x@y.com"), usarCola);
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Creado", "no se toco");
  // abandonar: parte agrupada en recoleccion (con o sin dueno)
  bd.tablas.traslados_despachos[0].estado = "En_recoleccion";
  await assert.rejects(DespachoService.abandonarRecoleccion(D, "x@y.com"), usarCola);
  assert.equal(bd.tablas.traslados_despachos[0].estado, "En_recoleccion", "no se toco");
});

test("iniciar con bandera apagada, despacho suelto o Machado: legado", async () => {
  bd.tablas.traslados_despachos[0].estado = "Creado";
  configPriorizacion = { ...configPriorizacion, activa: false };
  assert.equal((await DespachoService.iniciarRecoleccion(D, "x@y.com")).estado, "En_recoleccion");

  bd.tablas.traslados_despachos[0] = despacho({ estado: "Creado", grupo_id: null });
  configPriorizacion = { ...configPriorizacion, activa: true };
  assert.equal((await DespachoService.iniciarRecoleccion(D, "x@y.com")).estado, "En_recoleccion");

  bd.tablas.traslados_despachos[0] = despacho({ estado: "Creado", destino: "01201", flujo: "machado" });
  assert.equal((await DespachoService.iniciarRecoleccion(D, "x@y.com")).estado, "En_recoleccion");
});

test("updateStatus: un despacho SIN dueno (parte agrupada de la cola) se cierra aunque se pase despachadorId", async () => {
  bd.tablas.traslados_despachos[0].despachador_id = null;
  const r = await DespachoModel.updateStatus(D, "Pendiente_carga", { despachadorId: "x@y.com" });
  assert.equal(r.estado, "Pendiente_carga");
});

test("updateStatus: con dueno distinto sigue dando 403 (candado legado intacto)", async () => {
  bd.tablas.traslados_despachos[0].despachador_id = "otro@y.com";
  await assert.rejects(
    DespachoModel.updateStatus(D, "Pendiente_carga", { despachadorId: "x@y.com" }),
    (e) => e.statusCode === 403,
  );
});

test("cierre de una parte agrupada con despachador NULL: cambiarEstado a Pendiente_carga funciona", async () => {
  bd.tablas.traslados_items.push(item(1, { asignado_a: ANA, cantidad_despachador: 3, recolectado_por: ANA }));
  const r = await DespachoService.cambiarEstado(D, "Pendiente_carga", null, ANA);
  assert.equal(r.estado, "Pendiente_carga");
});

test("canastillas: un swap entre la lectura y el parche del renglon -> ASIGNADO_A_OTRO y nada se escribe en la canastilla", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: ANA, agotado: true, motivo: "sin_stock", cantidad_despachador: 0 }),
  );
  bd.tablas.traslados_contenedores.push({ id: "k1", despacho_id: D, numero: 1, estado: "abierto" });
  bd.tablas.traslados_contenedor_items = [];
  let metido = false;
  bd.hooks.antesDe = (tabla, op) => {
    if (!metido && tabla === "traslados_items" && op === "update") {
      metido = true;
      fila(1).asignado_a = BETO; // el swap
    }
  };
  const r = await ContenedoresService.asignar(D, ANA, [{ contenedor_id: "k1", item_id: itemId(1), cantidad: 2 }]);
  assert.equal(r.resultados.length, 0);
  assert.equal(r.rechazados[0].codigo, "ASIGNADO_A_OTRO");
  assert.equal(fila(1).agotado, true, "el parche no pego");
  assert.equal(bd.tablas.traslados_contenedor_items.length, 0, "nada se escribio en la canastilla");
});

/* ── Ultima ronda (re-revision de S4b-1) ─────────────────────────────────── */

const consultasDeDespachos = () =>
  bd.log.filter((l) => l.tabla === "traslados_despachos").map((l) => l.op);

test("W1: Machado iniciar hace EXACTAMENTE las mismas consultas de siempre (un UPDATE), sin config ni lecturas extra", async () => {
  bd.tablas.traslados_despachos[0] = despacho({ estado: "Creado", destino: "01201", flujo: "machado", grupo_id: null });
  configPriorizacion = null; // si se leyera la config, fallaria
  bd.log.length = 0;
  const r = await DespachoService.iniciarRecoleccion(D, "x@y.com");
  assert.equal(r.estado, "En_recoleccion");
  assert.deepEqual(consultasDeDespachos(), ["update"]);
  assert.equal(bd.log.filter((l) => l.tabla === "traslados_config").length, 0);
});

test("W1: despacho suelto de Llano (sin grupo) iniciar y abandonar: una sola consulta, sin config", async () => {
  bd.tablas.traslados_despachos[0] = despacho({ estado: "Creado", grupo_id: null });
  configPriorizacion = null;
  bd.log.length = 0;
  await DespachoService.iniciarRecoleccion(D, "x@y.com");
  assert.deepEqual(consultasDeDespachos(), ["update"]);
  bd.log.length = 0;
  await DespachoService.abandonarRecoleccion(D, "x@y.com");
  assert.deepEqual(consultasDeDespachos(), ["update"]);
});

test("W3: assertPuedeRecolectar distingue un error de lectura (500) de un despacho inexistente (404)", async () => {
  await assert.rejects(DespachoModel.assertPuedeRecolectar("no-existe", ANA), (e) => e.statusCode === 404);
  bd.hooks.antesDe = (tabla, op) => {
    if (tabla === "traslados_despachos" && op === "select") return { error: { message: "red caida" } };
  };
  await assert.rejects(DespachoModel.assertPuedeRecolectar(D, ANA), (e) => {
    assert.notEqual(e.statusCode, 404);
    assert.equal(e.expose, undefined, "no se expone el detalle: es un 500");
    return true;
  });
});

test("W6: dividir/enviar por partes sobre una parte agrupada con config ilegible -> 503 (estricto), no deja pasar", async () => {
  configPriorizacion = null;
  await assert.rejects(DespachoService.dividirEnPartes(D), (e) => {
    assert.equal(e.statusCode, 503);
    assert.equal(e.codigo, "CONFIG_NO_DISPONIBLE");
    return true;
  });
});

test("W4: canastillas aplica la correccion legada (asignado_a NULL + contado por el escritor) con CAS .is(null)", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: null, cantidad_despachador: 5, cantidad_suelta: 5, recolectado_por: "ana@merkahorrosas.com" }),
  );
  bd.tablas.traslados_contenedores.push({ id: "k1", despacho_id: D, numero: 1, estado: "abierto" });
  bd.tablas.traslados_contenedor_items = [];
  const r = await ContenedoresService.asignar(D, ANA, [{ contenedor_id: "k1", item_id: itemId(1), cantidad: 2 }]);
  assert.equal(r.rechazados.length, 0);
  assert.equal(r.resultados.length, 1);
  // Otro usuario no puede, y una fila sin tocar sin asignar tampoco.
  const r2 = await ContenedoresService.asignar(D, BETO, [{ contenedor_id: "k1", item_id: itemId(1), cantidad: 1 }]);
  assert.equal(r2.rechazados[0].codigo, "ASIGNADO_A_OTRO");
});

test("W4: la correccion legada en canastillas respeta la carrera: si se asigna a otro entre medias, no pega", async () => {
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: null, cantidad_despachador: 5, cantidad_suelta: null, recolectado_por: ANA }),
  );
  bd.tablas.traslados_contenedores.push({ id: "k1", despacho_id: D, numero: 1, estado: "abierto" });
  bd.tablas.traslados_contenedor_items = [];
  let metido = false;
  bd.hooks.antesDe = (tabla, op) => {
    if (!metido && tabla === "traslados_items" && op === "update") {
      metido = true;
      fila(1).asignado_a = BETO;
    }
  };
  const r = await ContenedoresService.asignar(D, ANA, [{ contenedor_id: "k1", item_id: itemId(1), cantidad: 2 }]);
  assert.equal(r.rechazados[0].codigo, "ASIGNADO_A_OTRO");
  assert.equal(bd.tablas.traslados_contenedor_items.length, 0);
});

test("W5: canastillas re-verifica la propiedad AUN con parche vacio (swap antes de escribir en la canastilla)", async () => {
  // contado, con suelto definido y cantidad 0: el parche queda vacio.
  bd.tablas.traslados_items.push(
    item(1, { asignado_a: ANA, cantidad_despachador: 3, cantidad_suelta: 3, recolectado_por: ANA }),
  );
  bd.tablas.traslados_contenedores.push({ id: "k1", despacho_id: D, numero: 1, estado: "abierto" });
  bd.tablas.traslados_contenedor_items = [];
  let metido = false;
  bd.hooks.antesDe = (tabla, op) => {
    if (!metido && tabla === "traslados_items" && op === "update") {
      metido = true;
      fila(1).asignado_a = BETO;
    }
  };
  const r = await ContenedoresService.asignar(D, ANA, [{ contenedor_id: "k1", item_id: itemId(1), cantidad: 0 }]);
  assert.equal(r.rechazados[0]?.codigo, "ASIGNADO_A_OTRO");
  assert.equal(r.resultados.length, 0);
});
