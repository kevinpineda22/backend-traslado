import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Alcance de la auto-clasificación al pasar a Pendiente_carga (S4b.4, spec R8.1/R8.2).

   Parte AGRUPADA de Llano con la priorización encendida: solo se clasifican (Agotado /
   Inventario Fantasma) los renglones sin tocar de una sesión `terminada` y los varados de una
   sesión `liberada`. Nunca los de la cola (sin dueño) ni los de una sesión `activa`.
   Machado, despachos sueltos y bandera apagada: igual que siempre (el golden lo certifica).
   ============================================================================= */

const LLANO = "00401";
const MACHADO = "01201";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const D = "d0000000-0000-4000-8000-000000000001";

const INTERNO = { interno: true }; // el cierre automático / «cerrar parte» del admin (no es HTTP)

let bd;
let configPriorizacion;
let configFalla;
let lecturasConfig;
let stockPorCodigo;
let Despacho;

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
      lecturasConfig += 1;
      if (configFalla) throw new Error("db caída");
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
  mockModulo("../src/services/siesaStock.service.js", { getStockLote: async () => stockPorCodigo });
  mockModulo("../src/services/analitica.service.js", { analitica: async () => ({}) });
  Despacho = await import("../src/services/despacho.service.js");
});

let n = 0;
function fila(codigo, over = {}) {
  n += 1;
  return {
    id: `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    despacho_id: D,
    codigo_item: codigo,
    descripcion: `Producto ${codigo}`,
    unidad_medida: "UND",
    factor: 1,
    cantidad_admin: 10,
    cantidad_despachador: null,
    agotado: false,
    motivo: null,
    recolectado_por: null,
    asignado_a: null,
    ...over,
  };
}

const sesion = (usuario, estado) => ({
  id: `s-${usuario}`,
  grupo_id: GRUPO,
  usuario,
  estado,
  abierta_at: "2026-11-30T08:00:00Z",
});

function sembrar({ destino = LLANO, flujo = "llano", grupo = GRUPO } = {}) {
  bd.tablas.traslados_despachos.push({
    id: D,
    estado: "En_recoleccion",
    flujo,
    origen: "00301",
    destino,
    inactivo: false,
    despachador_id: null,
    criterios: [],
    admin_id: null,
    parte_num: null,
    grupo_id: grupo,
  });
}

const motivoDe = (codigo) => bd.tablas.traslados_items.find((i) => i.codigo_item === codigo)?.motivo ?? null;

beforeEach(() => {
  n = 0;
  configFalla = false;
  lecturasConfig = 0;
  stockPorCodigo = {};
  bd = crearBD({
    traslados_despachos: [],
    traslados_items: [],
    traslados_firmas: [],
    traslados_grupos: [],
    traslados_grupo_sesiones: [],
  });
  configPriorizacion = { activa: true, activadaAt: "2026-11-01T10:00:00.000Z", diasRotacion: 8 };
});

test("R8.1 S1: solo se clasifican los sin tocar de la sesión terminada; no cola, ni activa, ni liberada", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(
    sesion("ana@x.com", "terminada"),
    sesion("bea@x.com", "activa"),
    sesion("cris@x.com", "liberada"),
  );
  bd.tablas.traslados_items.push(
    fila("1001", { asignado_a: "Ana@x.com" }), // terminada, sin stock  -> Agotado
    fila("1002", { asignado_a: "ana@x.com" }), // terminada, con stock  -> Fantasma
    fila("1003", { asignado_a: "bea@x.com" }), // activa: NO
    fila("1004"), // cola (sin dueño): NO
    fila("1005", { asignado_a: "cris@x.com" }), // liberada, varado: NO (jamás se clasifica)
  );
  stockPorCodigo = {
    1001: { disponible: 0 },
    1002: { disponible: 5 },
    1003: { disponible: 0 }, // con stock conocido: si se clasificara, saldría Agotado
    1004: { disponible: 0 },
    1005: { disponible: 0 },
  };
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, INTERNO);
  assert.equal(motivoDe("1001"), "sin_stock");
  assert.equal(motivoDe("1002"), "inventario_inflado");
  assert.equal(motivoDe("1003"), null);
  assert.equal(motivoDe("1004"), null);
  assert.equal(motivoDe("1005"), null);
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Pendiente_carga");
});

test("R8.1 S5 / R5.5a: lo varado de una sesión liberada no se clasifica y NO bloquea: la parte igual resuelve y cierra", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"), sesion("cris@x.com", "liberada"));
  bd.tablas.traslados_items.push(
    fila("1001", { asignado_a: "ana@x.com" }), // terminada: SÍ
    fila("1002", { asignado_a: "cris@x.com" }), // liberada, varado: NO
  );
  stockPorCodigo = { 1001: { disponible: 0 }, 1002: { disponible: 0 } };
  const Priorizacion = await import("../src/services/priorizacion.service.js");
  assert.equal((await Priorizacion.estadoResolucionParte({ id: D, grupo_id: GRUPO, destino: LLANO })).resuelta, true);
  // Manual (sin `interno`): la guardia de resolución deja pasar porque lo liberado no bloquea.
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.equal(motivoDe("1001"), "sin_stock");
  assert.equal(motivoDe("1002"), null);
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Pendiente_carga");
});

test("la transición manual de una parte agrupada lee la config de priorización UNA sola vez", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"));
  bd.tablas.traslados_items.push(fila("1001", { asignado_a: "ana@x.com" }));
  stockPorCodigo = { 1001: { disponible: 0 } };
  lecturasConfig = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.equal(lecturasConfig, 1);
});

test("R8.1 S2: lo sin dueño nunca se etiqueta (ni 0 sin motivo): queda tal cual", async () => {
  sembrar();
  bd.tablas.traslados_items.push(fila("1001"), fila("1002", { cantidad_despachador: 0 }));
  stockPorCodigo = { 1001: { disponible: 0 }, 1002: { disponible: 4 } };
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, INTERNO);
  assert.equal(motivoDe("1001"), null);
  assert.equal(motivoDe("1002"), null);
});

test("R8.1: el surtido parcial se marca en TODO conteo a medias salvo el que sostiene una sesión ACTIVA", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(
    sesion("ana@x.com", "terminada"),
    sesion("bea@x.com", "activa"),
    sesion("cris@x.com", "liberada"),
  );
  bd.tablas.traslados_items.push(
    fila("1001", { cantidad_despachador: 4, asignado_a: "ana@x.com", recolectado_por: "ana@x.com" }), // terminada: SÍ
    fila("1002", { cantidad_despachador: 4, asignado_a: "bea@x.com", recolectado_por: "bea@x.com" }), // activa: NO
    fila("1003", { cantidad_despachador: 4, asignado_a: "cris@x.com", recolectado_por: "cris@x.com" }), // liberada (conservado): SÍ
    fila("1004", { cantidad_despachador: 4, asignado_a: null, recolectado_por: "ana@x.com" }), // legado sin asignado_a: SÍ
  );
  // «Cerrar parte» del admin (interno): no pasa por la guardia de resolución.
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, INTERNO);
  assert.equal(motivoDe("1001"), "surtido_parcial", "terminada");
  assert.equal(motivoDe("1002"), null, "lo que sostiene una sesión activa no se clasifica");
  assert.equal(motivoDe("1003"), "surtido_parcial", "sesión liberada: el conteo parcial se conserva y se marca");
  assert.equal(motivoDe("1004"), "surtido_parcial", "legado asignado_a NULL + recolectado_por");
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Pendiente_carga");
});

test("R8.1: con la bandera APAGADA el surtido parcial sigue sin alcance (como antes)", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "activa"));
  bd.tablas.traslados_items.push(
    fila("1001", { cantidad_despachador: 4, asignado_a: "bea@x.com", recolectado_por: "bea@x.com" }),
    fila("1002", { cantidad_despachador: 4, asignado_a: null, recolectado_por: "bea@x.com" }),
  );
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.equal(motivoDe("1001"), "surtido_parcial");
  assert.equal(motivoDe("1002"), "surtido_parcial");
});

test("R8.1: despacho suelto y Machado clasifican el surtido parcial como siempre, sin consultar sesiones", async () => {
  sembrar({ grupo: null });
  bd.tablas.traslados_items.push(
    fila("1001", { cantidad_despachador: 4, asignado_a: "bea@x.com", recolectado_por: "bea@x.com" }),
  );
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.equal(motivoDe("1001"), "surtido_parcial");
  assert.equal(bd.log.some((l) => l.tabla === "traslados_grupo_sesiones"), false);
  assert.equal(lecturasConfig, 0);
});

test("R8.2 S4: con la bandera APAGADA una parte agrupada clasifica todo lo sin tocar como antes", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  sembrar();
  bd.tablas.traslados_items.push(fila("1001"), fila("1002", { asignado_a: "bea@x.com" }));
  stockPorCodigo = { 1001: { disponible: 0 }, 1002: { disponible: 0 } };
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.equal(motivoDe("1001"), "sin_stock");
  assert.equal(motivoDe("1002"), "sin_stock");
});

test("R8.2: Llano SIN grupo clasifica como siempre y no consulta sesiones ni config", async () => {
  sembrar({ grupo: null });
  bd.tablas.traslados_items.push(fila("1001"), fila("1002", { asignado_a: "bea@x.com" }));
  stockPorCodigo = { 1001: { disponible: 0 }, 1002: { disponible: 0 } };
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.equal(motivoDe("1001"), "sin_stock");
  assert.equal(motivoDe("1002"), "sin_stock");
  assert.equal(bd.log.some((l) => l.tabla === "traslados_grupo_sesiones"), false);
  assert.equal(lecturasConfig, 0);
});

test("R8.2 S3: Machado (sin grupo) no hace ninguna consulta extra por la cola", async () => {
  sembrar({ destino: MACHADO, flujo: "machado", grupo: undefined });
  bd.tablas.traslados_items.push(fila("1001"));
  stockPorCodigo = { 1001: { disponible: 0 } };
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.equal(motivoDe("1001"), "sin_stock");
  assert.equal(lecturasConfig, 0);
  assert.equal(
    bd.log.some((l) => l.tabla === "traslados_grupo_sesiones" || l.tabla === "traslados_grupos" || l.rpc),
    false,
  );
});

test("fail-closed (F2): con la config ilegible en una parte agrupada el cierre responde 503 y la parte NO avanza ni clasifica", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"));
  bd.tablas.traslados_items.push(fila("1001", { asignado_a: "ana@x.com" }));
  stockPorCodigo = { 1001: { disponible: 0 } };
  configFalla = true;
  await assert.rejects(Despacho.cambiarEstado(D, "Pendiente_carga", null, null, INTERNO), (e) => {
    assert.equal(e.statusCode, 503);
    assert.equal(e.codigo, "CONFIG_NO_DISPONIBLE");
    return true;
  });
  assert.equal(motivoDe("1001"), null);
  assert.equal(bd.tablas.traslados_despachos[0].estado, "En_recoleccion");
});

test("F2: si la consulta de stock lanza, el surtido parcial igual queda marcado y la parte avanza", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"));
  bd.tablas.traslados_items.push(
    fila("1001", { asignado_a: "ana@x.com" }),
    fila("1002", { cantidad_despachador: 4, asignado_a: "ana@x.com", recolectado_por: "ana@x.com" }),
  );
  stockPorCodigo = new Proxy({}, { get: () => { throw new Error("siesa caído"); } });
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, INTERNO);
  assert.equal(motivoDe("1002"), "surtido_parcial");
  assert.equal(motivoDe("1001"), null);
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Pendiente_carga");
});

test("F1: la transición MANUAL a Pendiente_carga de una parte agrupada sin resolver -> 409 PARTE_SIN_RESOLVER y no avanza", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "activa"));
  bd.tablas.traslados_items.push(fila("1001", { asignado_a: "bea@x.com" }), fila("1002"));
  await assert.rejects(Despacho.cambiarEstado(D, "Pendiente_carga"), (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.codigo, "PARTE_SIN_RESOLVER");
    assert.match(e.message, /Terminé mi lista/);
    assert.match(e.message, /Finalizó jornada/);
    assert.match(e.message, /administrador/i);
    return true;
  });
  assert.equal(bd.tablas.traslados_despachos[0].estado, "En_recoleccion");
  assert.equal(motivoDe("1001"), null);
});

test("F1: parte sin resolver SOLO por la cola (nadie retiene renglones) -> 409 que pide más renglones, no «Terminé mi lista»", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "activa"));
  bd.tablas.traslados_items.push(
    fila("1001", { cantidad_despachador: 4, asignado_a: "bea@x.com", recolectado_por: "bea@x.com" }),
    fila("1002"),
  );
  await assert.rejects(Despacho.cambiarEstado(D, "Pendiente_carga"), (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.codigo, "PARTE_SIN_RESOLVER");
    assert.match(e.message, /sin asignar en la cola/);
    assert.match(e.message, /\+40/);
    assert.match(e.message, /parte nueva/);
    assert.doesNotMatch(e.message, /Terminé mi lista/);
    return true;
  });
  assert.equal(bd.tablas.traslados_despachos[0].estado, "En_recoleccion");
});

test("F1: quien ya terminó su lista y toca Finalizar -> no se le sugiere «+40»; se le piden SUS pendientes de la parte", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "terminada"));
  bd.tablas.traslados_items.push(
    fila("1001", { asignado_a: "bea@x.com" }),
    fila("1002", { asignado_a: "BEA@x.com " }),
    fila("1003", { cantidad_despachador: 4, asignado_a: "bea@x.com", recolectado_por: "bea@x.com" }),
    fila("1004"),
  );
  await assert.rejects(Despacho.cambiarEstado(D, "Pendiente_carga", null, "Bea@x.com"), (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.codigo, "PARTE_SIN_RESOLVER");
    assert.match(e.message, /Ya terminaste tu lista/);
    assert.match(e.message, /Recorré tus 2 producto\(s\) pendiente\(s\)/);
    assert.doesNotMatch(e.message, /\+40/);
    return true;
  });
  assert.equal(bd.tablas.traslados_despachos[0].estado, "En_recoleccion");
});

test("F1: terminada sin pendientes propios -> solo avisa que la parte se cierra sola", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "terminada"));
  bd.tablas.traslados_items.push(
    fila("1001", { cantidad_despachador: 4, asignado_a: "bea@x.com", recolectado_por: "bea@x.com" }),
    fila("1002"),
  );
  await assert.rejects(Despacho.cambiarEstado(D, "Pendiente_carga", null, "bea@x.com"), (e) => {
    assert.match(e.message, /Ya terminaste tu lista/);
    assert.doesNotMatch(e.message, /Recorré tus/);
    return true;
  });
});

test("F1: la transición manual de una parte agrupada YA resuelta sigue pasando", async () => {
  sembrar();
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"));
  bd.tablas.traslados_items.push(fila("1001", { cantidad_despachador: 3, asignado_a: "ana@x.com" }));
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Pendiente_carga");
});

test("F1: el cierre interno (opción interno) no pasa por la guardia de resolución", async () => {
  sembrar();
  bd.tablas.traslados_items.push(fila("1001"));
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, INTERNO);
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Pendiente_carga");
});

test("F1: el cuerpo HTTP no puede activar la opción interna (el controlador no la reenvía)", async () => {
  const { readFile } = await import("node:fs/promises");
  const src = await readFile(new URL("../src/controllers/despacho.controller.js", import.meta.url), "utf8");
  assert.equal(/interno/.test(src), false);
});

test("el cierre automático de la cola pasa por cambiarEstado: el punto registrado cierra la parte y clasifica", async () => {
  const Priorizacion = await import("../src/services/priorizacion.service.js");
  sembrar();
  bd.tablas.traslados_grupos.push({
    id: GRUPO,
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    estado: "abierto",
    created_at: "2026-11-30T08:00:00Z",
  });
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"));
  bd.tablas.traslados_items.push(fila("1001", { asignado_a: "ana@x.com" }));
  stockPorCodigo = { 1001: { disponible: 0 } };
  bd.rpcs.traslados_terminar = async () => ({ data: { sesion: { estado: "terminada" }, sin_tocar: 1, asignados: 1 }, error: null });
  const r = await Priorizacion.terminarLista(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(r.resolucion.cerradas, [D]);
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Pendiente_carga");
  assert.equal(motivoDe("1001"), "sin_stock");
});

/* ── Latencia del cierre: las escrituras de la auto-clasificación van en paralelo acotado ───── */

async function medirEscriturasEnVuelo() {
  let enVuelo = 0;
  let maximo = 0;
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla !== "traslados_items" || op !== "update") return undefined;
    enVuelo += 1;
    maximo = Math.max(maximo, enVuelo);
    await new Promise((r) => setTimeout(r, 5));
    enVuelo -= 1;
    return undefined;
  };
  return () => maximo;
}

test("latencia: los faltantes totales se clasifican en paralelo acotado (no uno por uno) y quedan todos marcados", async () => {
  sembrar({ grupo: null });
  const codigos = Array.from({ length: 30 }, (_, i) => String(2000 + i));
  for (const c of codigos) bd.tablas.traslados_items.push(fila(c));
  stockPorCodigo = Object.fromEntries(codigos.map((c, i) => [c, { disponible: i % 2 === 0 ? 0 : 5 }]));
  const maximo = await medirEscriturasEnVuelo();
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.ok(maximo() > 1, "las escrituras no se solapan: el cierre es secuencial");
  assert.ok(maximo() <= 8, `demasiada concurrencia contra la base: ${maximo()}`);
  codigos.forEach((c, i) => assert.equal(motivoDe(c), i % 2 === 0 ? "sin_stock" : "inventario_inflado"));
});

test("latencia: los surtidos parciales tambien se marcan en paralelo acotado", async () => {
  sembrar({ grupo: null });
  const codigos = Array.from({ length: 20 }, (_, i) => String(3000 + i));
  for (const c of codigos) bd.tablas.traslados_items.push(fila(c, { cantidad_despachador: 4 }));
  const maximo = await medirEscriturasEnVuelo();
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.ok(maximo() > 1 && maximo() <= 8);
  for (const c of codigos) assert.equal(motivoDe(c), "surtido_parcial");
});

test("latencia: si una escritura falla se corta la clasificacion y la parte igual avanza (como antes)", async () => {
  sembrar({ grupo: null });
  bd.tablas.traslados_items.push(fila("4001"), fila("4002"));
  stockPorCodigo = { 4001: { disponible: 0 }, 4002: { disponible: 0 } };
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update") return { error: { message: "boom" } };
    return undefined;
  };
  await Despacho.cambiarEstado(D, "Pendiente_carga");
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Pendiente_carga");
});

/* ── Diferido SIESA / manifiesto activo (R4.5) ───────────────────────────── */

test("R4.5: cargarCamion de una parte agrupada sin resolver -> 409 PARTE_SIN_RESOLVER y no crea manifiesto", async () => {
  bd.tablas.traslados_despachos.push({
    id: D,
    estado: "Pendiente_carga",
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    inactivo: false,
    despachador_id: null,
    grupo_id: GRUPO,
  });
  bd.tablas.traslados_items.push(fila("1001"));
  await assert.rejects(Despacho.cargarCamion(D, {}, { despachadorId: "x@x.com" }), (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.codigo, "PARTE_SIN_RESOLVER");
    return true;
  });
  assert.equal((bd.tablas.traslados_manifiestos || []).length, 0);
});

test("R4.5 / F4: pasar a Recolectado una parte agrupada sin resolver -> 409 PARTE_SIN_RESOLVER; no avanza ni se pierde la requisición", async () => {
  bd.tablas.traslados_despachos.push({
    id: D,
    estado: "Pendiente_carga",
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    inactivo: false,
    despachador_id: null,
    grupo_id: GRUPO,
  });
  bd.tablas.traslados_items.push(fila("1001"));
  await assert.rejects(Despacho.cambiarEstado(D, "Recolectado"), (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.codigo, "PARTE_SIN_RESOLVER");
    return true;
  });
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Pendiente_carga");
  assert.equal(bd.tablas.traslados_despachos[0].siesa_estado ?? null, null);
});

test("F3: con la config ilegible, cargarCamion de una parte agrupada -> 503 (no falla abierto) y no crea manifiesto", async () => {
  bd.tablas.traslados_despachos.push({
    id: D,
    estado: "Pendiente_carga",
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    inactivo: false,
    despachador_id: null,
    grupo_id: GRUPO,
  });
  bd.tablas.traslados_items.push(fila("1001", { cantidad_despachador: 2, asignado_a: "ana@x.com" }));
  configFalla = true;
  await assert.rejects(Despacho.cargarCamion(D, {}, { despachadorId: "x@x.com" }), (e) => {
    assert.equal(e.statusCode, 503);
    return true;
  });
  assert.equal((bd.tablas.traslados_manifiestos || []).length, 0);
  assert.equal(bd.tablas.traslados_despachos[0].estado, "Pendiente_carga");
});

test("Machado: pasar a Recolectado no hace NINGUNA consulta por la cola (cero consultas extra)", async () => {
  bd.tablas.traslados_despachos.push({
    id: D,
    estado: "Pendiente_carga",
    flujo: "machado",
    origen: "00301",
    destino: MACHADO,
    inactivo: false,
    despachador_id: null,
  });
  bd.tablas.traslados_items.push(fila("1001", { cantidad_despachador: 2 }));
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Recolectado");
  const tocadas = new Set(bd.log.map((l) => l.tabla ?? l.rpc));
  for (const prohibida of ["traslados_grupo_sesiones", "traslados_grupos"]) {
    assert.equal(tocadas.has(prohibida), false, prohibida);
  }
  assert.equal(bd.log.some((l) => l.rpc), false);
});
