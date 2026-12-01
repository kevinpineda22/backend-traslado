import { test, mock, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Compuerta atómica de cierre (050, spec G2.1-G2.9, GX.1, GX.3).

   Una parte AGRUPADA de Llano con la bandera encendida pasa a Pendiente_carga por la función PG
   `traslados_cerrar_parte_resuelta` (manual E interno). El SQL real se certifica en
   sql/tests/050_compuerta_cierre_checks.sql; acá se simula la función (mismas reglas, con el
   `calcularResolucion` real) para probar el CABLEADO:

     · `updateStatus(..., { escribir })`: el hook corre después de `antes`; una fila devuelta es
       el resultado; `null` cae al UPDATE de siempre; con `despachadorId` es un error de programación.
     · `cambiarEstado`: usa la compuerta SOLO con Pendiente_carga + parte agrupada de Llano +
       bandera encendida; el resto (Machado, sueltas, bandera apagada, otros destinos) no hace ni
       una consulta de más.
     · Orden de efectos preservado; si la compuerta rechaza no corre nada posterior.
     · El alcance de la clasificación se recalcula tras la compuerta (una sola lectura de sesiones).
     · Función ausente -> camino anterior con aviso; error de TABLA (42P01) -> se propaga.
   ============================================================================= */

const LLANO = "00401";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const P1 = "p0000000-0000-4000-8000-000000000001";
const D = "d0000000-0000-4000-8000-000000000001";
const TABLA = "traslados_cierre_fallos";
const GATE = "traslados_cerrar_parte_resuelta";
const RPC_REGISTRAR = "traslados_registrar_fallo_cierre";

let bd;
let configPriorizacion;
let Priorizacion;
let Despacho;
let DespachoModel;
let Cola;
let Resolucion;
let CierreFallos;
let avisos;
let errores;
let restaurarConsola;
let correos;
let stocks;
let llamadasGate;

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
      if (configPriorizacion instanceof Error) throw configPriorizacion;
      return configPriorizacion;
    },
  });
  mockModulo("../src/services/notificacionesTraslado.service.js", {
    notificarRecoleccionCerrada: async (d) => {
      correos.push(d?.id);
    },
    enviarComparativoAuditoria: async () => {},
    enviarErrorSiesa: async () => {},
    enviarInciertoSiesa: async () => {},
    enviarManifiestoCarga: async () => {},
  });
  mockModulo("../src/services/requisicion.service.js", {
    enviarRequisicion: async () => ({ estado: "enviado" }),
  });
  mockModulo("../src/services/siesaTransito.consulta.js", { consultaConfigurada: () => false });
  mockModulo("../src/services/siesaStock.service.js", {
    getStockLote: async (args) => {
      stocks.push(args);
      // Sin stock: lo sin tocar que se clasifica queda Agotado (sin_stock).
      return Object.fromEntries((args.items || []).map((c) => [c, { disponible: 0 }]));
    },
  });
  mockModulo("../src/services/analitica.service.js", { analitica: async () => ({}) });
  CierreFallos = await import("../src/models/CierreFallos.model.js");
  Cola = await import("../src/models/Cola.model.js");
  DespachoModel = await import("../src/models/Despacho.model.js");
  Resolucion = await import("../src/services/priorizacionResolucion.js");
  Priorizacion = await import("../src/services/priorizacion.service.js");
  Despacho = await import("../src/services/despacho.service.js");
});

let n = 0;
function fila(despachoId, codigo, over = {}) {
  n += 1;
  return {
    id: `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    despacho_id: despachoId,
    codigo_item: codigo,
    descripcion: `Producto ${codigo}`,
    bucket: 5,
    consumo_destino: 1,
    cantidad_admin: 10,
    cantidad_despachador: null,
    motivo: null,
    agotado: false,
    asignado_a: null,
    ...over,
  };
}
const contada = (despachoId, codigo, quien = "ana@x.com") =>
  fila(despachoId, codigo, { cantidad_despachador: 3, asignado_a: quien });
const sinTocar = (despachoId, codigo, quien) => fila(despachoId, codigo, { asignado_a: quien });

const sesion = (usuario, estado, extra = {}) => ({
  id: `s-${usuario}-${estado}`,
  grupo_id: GRUPO,
  usuario,
  estado,
  abierta_at: "2026-11-30T08:00:00+00:00",
  cerrada_at: estado === "activa" ? null : "2026-11-30T09:00:00+00:00",
  ...extra,
});

const errorPg = (token, code = "P0001") => ({ code, message: token });
const errorDeCierre = (mensaje, codigo, statusCode = 409) => Object.assign(new Error(mensaje), { statusCode, codigo });

/** Simula `traslados_cerrar_parte_resuelta` (las reglas del SQL de la 050, con calcularResolucion real). */
function simularCompuerta({ antesDeEvaluar = null } = {}) {
  bd.rpcs[GATE] = async ({ p_grupo, p_parte }) => {
    llamadasGate.push({ p_grupo, p_parte });
    if (antesDeEvaluar) await antesDeEvaluar();
    const d = bd.tablas.traslados_despachos.find((x) => x.id === p_parte);
    if (!d) return { data: null, error: errorPg("TRASLADOS_PARTE_NO_EXISTE") };
    if (d.grupo_id !== p_grupo || d.inactivo === true || d.estado !== "En_recoleccion") {
      return { data: null, error: errorPg("TRASLADOS_ESTADO_CAMBIADO") };
    }
    const items = bd.tablas.traslados_items.filter((i) => i.despacho_id === p_parte);
    const sesiones = bd.tablas.traslados_grupo_sesiones.filter((s) => s.grupo_id === p_grupo);
    const r = Resolucion.calcularResolucion(items, Resolucion.estadoPorUsuario(sesiones));
    if (!r.resuelta) return { data: null, error: errorPg("TRASLADOS_PARTE_SIN_RESOLVER") };
    const ahora = new Date().toISOString();
    Object.assign(d, { estado: "Pendiente_carga", updated_at: ahora, recoleccion_finalizada_at: ahora });
    bd.tablas[TABLA] = (bd.tablas[TABLA] ?? []).filter((f) => f.despacho_id !== p_parte);
    return { data: { despacho: structuredClone(d) }, error: null };
  };
}

/** La compuerta responde SIEMPRE ese error (una carrera que el chequeo de JS no vio). */
function compuertaFalla(error) {
  bd.rpcs[GATE] = async ({ p_grupo, p_parte }) => {
    llamadasGate.push({ p_grupo, p_parte });
    return { data: null, error };
  };
}

function simularRegistrar() {
  bd.rpcs[RPC_REGISTRAR] = async ({ p_despacho, p_motivo, p_codigo }) => {
    const parte = bd.tablas.traslados_despachos.find((d) => d.id === p_despacho);
    if (!parte || parte.estado !== "En_recoleccion") return { data: false, error: null };
    (bd.tablas[TABLA] ||= []).push({ despacho_id: p_despacho, motivo: p_motivo, codigo: p_codigo, intentos: 1 });
    return { data: true, error: null };
  };
}

const filasFallos = () => bd.tablas[TABLA] ?? [];
const consultasAFallos = () => bd.log.filter((l) => l.tabla === TABLA);
const rpcsLlamadas = () => bd.log.filter((l) => l.rpc);
const llamadasAlGate = () => bd.log.filter((l) => l.rpc === GATE);
const lecturasDeSesiones = () => bd.log.filter((l) => l.tabla === "traslados_grupo_sesiones" && l.op === "select");
const actualizacionesDeDespachos = () => bd.log.filter((l) => l.tabla === "traslados_despachos" && l.op === "update");
const parte = (id) => bd.tablas.traslados_despachos.find((d) => d.id === id);

function sembrarParte(id, over = {}) {
  bd.tablas.traslados_despachos.push({
    id,
    grupo_id: GRUPO,
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    estado: "En_recoleccion",
    inactivo: false,
    despachador_id: null,
    criterios: [],
    admin_id: null,
    parte_num: null,
    publicado_at: "2026-11-30T08:00:00Z",
    ...over,
  });
}

beforeEach(async () => {
  n = 0;
  avisos = [];
  errores = [];
  correos = [];
  stocks = [];
  llamadasGate = [];
  const w = mock.method(console, "warn", (...a) => avisos.push(a.join(" ")));
  const e = mock.method(console, "error", (...a) => errores.push(a.join(" ")));
  mock.method(console, "log", () => {});
  restaurarConsola = () => mock.restoreAll();
  void w;
  void e;
  bd = crearBD({
    traslados_despachos: [],
    traslados_items: [],
    traslados_grupos: [],
    traslados_grupo_sesiones: [],
    traslados_firmas: [],
  });
  bd.defaults.traslados_grupos = { cerrado_at: null };
  configPriorizacion = {
    activa: true,
    activadaAt: "2026-11-01T10:00:00.000Z",
    diasRotacion: 8,
    umbralRevision: 0.3,
    cupoInicial: 100,
    cupoExtra: 30,
    riesgo: { veces: 3, ventana: 5 },
  };
  bd.tablas.traslados_grupos.push({
    id: GRUPO,
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    estado: "abierto",
    created_at: "2026-11-30T08:00:00Z",
  });
  CierreFallos.reiniciarAvisosSoloPruebas();
  Cola.reiniciarAvisosSoloPruebas();
  await Priorizacion.limpiarFallo(P1);
  await Priorizacion.limpiarFallo(D);
  bd.log.length = 0;
  avisos.length = 0;
  errores.length = 0;
});

afterEach(() => restaurarConsola());

/* ── Despacho.model.updateStatus: la opción `escribir` ───────────────────── */

test("updateStatus: `escribir` corre DESPUÉS de `antes` y una fila devuelta ES el resultado (sin UPDATE propio)", async () => {
  sembrarParte(D);
  const orden = [];
  const fila = { id: D, estado: "Pendiente_carga", sellada_por_escribir: true };
  const r = await DespachoModel.updateStatus(D, "Pendiente_carga", {
    antes: async () => orden.push("antes"),
    escribir: async (actual, patch) => {
      orden.push("escribir");
      assert.equal(actual.id, D);
      assert.equal(actual.estado, "En_recoleccion");
      assert.equal(patch.estado, "Pendiente_carga");
      assert.ok(patch.updated_at && patch.recoleccion_finalizada_at, "recibe el patch que se escribiría");
      return fila;
    },
  });
  assert.deepEqual(orden, ["antes", "escribir"]);
  assert.equal(r, fila);
  assert.equal(actualizacionesDeDespachos().length, 0, "no hay UPDATE por defecto");
  assert.equal(parte(D).estado, "En_recoleccion");
});

test("updateStatus: `escribir` que devuelve null cae al UPDATE de siempre", async () => {
  sembrarParte(D);
  const r = await DespachoModel.updateStatus(D, "Pendiente_carga", { escribir: async () => null });
  assert.equal(r.estado, "Pendiente_carga");
  assert.equal(actualizacionesDeDespachos().length, 1);
});

test("updateStatus: si `antes` lanza, `escribir` no corre; si `escribir` lanza, no hay UPDATE", async () => {
  sembrarParte(D);
  let corrio = false;
  await assert.rejects(
    DespachoModel.updateStatus(D, "Pendiente_carga", {
      antes: async () => {
        throw new Error("guardia");
      },
      escribir: async () => {
        corrio = true;
        return null;
      },
    }),
    /guardia/,
  );
  assert.equal(corrio, false);
  await assert.rejects(
    DespachoModel.updateStatus(D, "Pendiente_carga", {
      escribir: async () => {
        throw new Error("compuerta");
      },
    }),
    /compuerta/,
  );
  assert.equal(actualizacionesDeDespachos().length, 0);
  assert.equal(parte(D).estado, "En_recoleccion");
});

test("updateStatus: `escribir` junto con `despachadorId` es un error de programación (la compuerta no sabe de dueños)", async () => {
  sembrarParte(D);
  bd.log.length = 0;
  await assert.rejects(
    DespachoModel.updateStatus(D, "Pendiente_carga", { despachadorId: "u1", escribir: async () => null }),
    (e) => e instanceof Error && !e.statusCode && /escribir/.test(e.message) && /despachadorId/.test(e.message),
  );
  assert.equal(bd.log.length, 0, "falla ANTES de leer nada");
});

/* ── Cola.model.cerrarParteResuelta ──────────────────────────────────────── */

test("cerrarParteResuelta: llama a la RPC con (p_grupo, p_parte) y devuelve `data.despacho`", async () => {
  sembrarParte(D);
  simularCompuerta();
  bd.tablas.traslados_items.push(contada(D, "1"));
  const fila = await Cola.cerrarParteResuelta({ grupoId: GRUPO, parteId: D });
  assert.equal(fila.id, D);
  assert.equal(fila.estado, "Pendiente_carga");
  assert.deepEqual(llamadasGate, [{ p_grupo: GRUPO, p_parte: D }]);
});

test("cerrarParteResuelta: función ausente -> null + aviso UNA vez que nombra la función y la 050", async () => {
  assert.equal(await Cola.cerrarParteResuelta({ grupoId: GRUPO, parteId: D }), null);
  assert.equal(await Cola.cerrarParteResuelta({ grupoId: GRUPO, parteId: D }), null);
  const propios = avisos.filter((a) => a.includes(GATE));
  assert.equal(propios.length, 1);
  assert.match(propios[0], /050/);
  assert.match(propios[0], /ventana de carrera/);
});

test("cerrarParteResuelta: una respuesta sin `despacho.id` LANZA (nunca se confunde con ausencia)", async () => {
  for (const data of [{}, { despacho: {} }, { despacho: null }, null, []]) {
    bd.rpcs[GATE] = async () => ({ data, error: null });
    await assert.rejects(Cola.cerrarParteResuelta({ grupoId: GRUPO, parteId: D }), /formato inesperado/, JSON.stringify(data));
  }
});

test("cerrarParteResuelta: tokens -> 409 PARTE_SIN_RESOLVER / 409 ESTADO_CAMBIADO / 503 COLA_OCUPADA (sin reintento)", async () => {
  const casos = [
    [errorPg("TRASLADOS_PARTE_SIN_RESOLVER"), 409, "PARTE_SIN_RESOLVER"],
    [errorPg("TRASLADOS_ESTADO_CAMBIADO"), 409, "ESTADO_CAMBIADO"],
    [errorPg("canceling statement due to lock timeout", "55P03"), 503, "COLA_OCUPADA"],
    [errorPg("TRASLADOS_PARTE_NO_EXISTE"), 404, "PARTE_NO_EXISTE"],
  ];
  for (const [error, status, codigo] of casos) {
    bd.log.length = 0;
    bd.rpcs[GATE] = async () => ({ data: null, error });
    await assert.rejects(Cola.cerrarParteResuelta({ grupoId: GRUPO, parteId: D }), (e) => {
      assert.equal(e.statusCode, status);
      assert.equal(e.codigo, codigo);
      return true;
    });
    assert.equal(llamadasAlGate().length, 1, `${codigo}: una sola llamada`);
  }
});

test("cerrarParteResuelta: 42P01 sobre la tabla de fallos NO es ausencia: se propaga como error plano", async () => {
  bd.rpcs[GATE] = async () => ({
    data: null,
    error: { code: "42P01", message: `relation "public.${TABLA}" does not exist` },
  });
  await assert.rejects(Cola.cerrarParteResuelta({ grupoId: GRUPO, parteId: D }), (e) => {
    assert.equal(e.statusCode, undefined);
    assert.match(e.message, new RegExp(TABLA));
    return true;
  });
  assert.equal(avisos.filter((a) => a.includes(GATE)).length, 0, "sin aviso de ausencia");
});

/* ── Servicio: requiereCompuertaDeCierre ─────────────────────────────────── */

test("requiereCompuertaDeCierre: sin grupo, flujo sin priorización o bandera apagada -> false SIN consultas", async () => {
  assert.equal(await Priorizacion.requiereCompuertaDeCierre({ id: D, grupo_id: null, destino: LLANO }), false);
  assert.equal(await Priorizacion.requiereCompuertaDeCierre({ id: D, grupo_id: GRUPO, destino: "01201" }), false);
  configPriorizacion.activa = false;
  assert.equal(await Priorizacion.requiereCompuertaDeCierre({ id: D, grupo_id: GRUPO, destino: LLANO }), false);
  assert.equal(bd.log.length, 0);
});

test("requiereCompuertaDeCierre: Llano agrupado con la bandera encendida -> true y comparte la config por `memo`", async () => {
  const memo = {};
  assert.equal(await Priorizacion.requiereCompuertaDeCierre({ id: D, grupo_id: GRUPO, destino: LLANO }, { memo }), true);
  assert.ok(memo.ctx, "la config quedó memoizada");
  configPriorizacion = new Error("ya no se lee");
  assert.equal(await Priorizacion.requiereCompuertaDeCierre({ id: D, grupo_id: GRUPO, destino: LLANO }, { memo }), true);
});

test("requiereCompuertaDeCierre: la config ilegible LANZA 503 (fail-closed), no 'sin compuerta'", async () => {
  configPriorizacion = new Error("red caída");
  await assert.rejects(
    Priorizacion.requiereCompuertaDeCierre({ id: D, grupo_id: GRUPO, destino: LLANO }),
    (e) => e.statusCode === 503 && e.codigo === "CONFIG_NO_DISPONIBLE",
  );
});

/* ── cambiarEstado: cuándo se usa la compuerta ───────────────────────────── */

test("cierre MANUAL de una parte agrupada de Llano: pasa por la compuerta (y no hace su propio UPDATE)", async () => {
  sembrarParte(D);
  bd.tablas.traslados_items.push(contada(D, "1"));
  simularCompuerta();
  const r = await Despacho.cambiarEstado(D, "Pendiente_carga", null, null);
  assert.equal(r.estado, "Pendiente_carga");
  assert.deepEqual(llamadasGate, [{ p_grupo: GRUPO, p_parte: D }]);
  assert.equal(actualizacionesDeDespachos().length, 0, "la escritura la hizo la compuerta");
  assert.ok(parte(D).recoleccion_finalizada_at);
});

test("cierre INTERNO (la cola) también pasa por la compuerta", async () => {
  sembrarParte(D);
  bd.tablas.traslados_items.push(contada(D, "1"));
  simularCompuerta();
  const r = await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, { interno: true });
  assert.equal(r.estado, "Pendiente_carga");
  assert.equal(llamadasGate.length, 1);
  assert.equal(actualizacionesDeDespachos().length, 0);
});

test("NO usan la compuerta: Machado, Llano suelto (sin grupo) y bandera apagada (cero RPC)", async () => {
  simularCompuerta();
  // Machado
  sembrarParte(D, { grupo_id: null, destino: "01201", flujo: "machado" });
  bd.tablas.traslados_items.push(contada(D, "1"));
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null);
  assert.equal(rpcsLlamadas().length, 0);
  assert.equal(lecturasDeSesiones().length, 0);
  assert.equal(consultasAFallos().length, 0);
  assert.equal(actualizacionesDeDespachos().length, 1, "el UPDATE de siempre");

  // Llano suelto
  bd.tablas.traslados_despachos.length = 0;
  sembrarParte(D, { grupo_id: null });
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, { interno: true });
  assert.equal(rpcsLlamadas().length, 0);
  assert.equal(lecturasDeSesiones().length, 0);

  // Bandera apagada con parte agrupada
  bd.tablas.traslados_despachos.length = 0;
  sembrarParte(D);
  configPriorizacion.activa = false;
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, { interno: true });
  assert.equal(llamadasAlGate().length, 0);
  assert.equal(actualizacionesDeDespachos().length, 1);
  assert.equal(llamadasGate.length, 0);
});

test("otros destinos (reabrir -> En_recoleccion, Recolectado) de una parte agrupada NO usan la compuerta", async () => {
  simularCompuerta();
  sembrarParte(D, { estado: "Pendiente_carga" });
  bd.tablas.traslados_items.push(contada(D, "1"));
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Recolectado", null, null);
  assert.equal(parte(D).estado, "Recolectado");
  assert.equal(llamadasAlGate().length, 0);

  bd.tablas.traslados_despachos.length = 0;
  sembrarParte(D, { estado: "Pendiente_carga" });
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "En_recoleccion", null, null);
  assert.equal(parte(D).estado, "En_recoleccion");
  assert.equal(llamadasAlGate().length, 0);
});

/* ── cambiarEstado: errores de la compuerta ──────────────────────────────── */

for (const [token, status, codigo] of [
  ["TRASLADOS_PARTE_SIN_RESOLVER", 409, "PARTE_SIN_RESOLVER"],
  ["TRASLADOS_ESTADO_CAMBIADO", 409, "ESTADO_CAMBIADO"],
]) {
  test(`${codigo} de la compuerta: el cierre manual devuelve ${status} y NO corre firma, clasificación ni correo`, async () => {
    sembrarParte(D);
    bd.tablas.traslados_items.push(contada(D, "1"), sinTocar(D, "2", "bob@x.com"));
    bd.tablas.traslados_grupo_sesiones.push(sesion("bob@x.com", "terminada"));
    bd.tablas[TABLA] = [{ despacho_id: D, motivo: "viejo", codigo: null, intentos: 1 }];
    compuertaFalla(errorPg(token));
    await assert.rejects(Despacho.cambiarEstado(D, "Pendiente_carga", "data:firma", null), (e) => {
      assert.equal(e.statusCode, status);
      assert.equal(e.codigo, codigo);
      return true;
    });
    assert.equal(parte(D).estado, "En_recoleccion");
    assert.equal(bd.tablas.traslados_firmas.length, 0, "no se guardó la firma");
    assert.equal(stocks.length, 0, "no se clasificó nada");
    assert.equal(correos.length, 0, "no salió el correo de cierre");
    assert.equal(filasFallos().length, 1, "el registro de fallo no se tocó");
  });
}

test("cierre manual: 503 COLA_OCUPADA (lock_timeout) de la compuerta se propaga sin efectos", async () => {
  sembrarParte(D);
  bd.tablas.traslados_items.push(contada(D, "1"));
  compuertaFalla(errorPg("canceling statement due to lock timeout", "55P03"));
  await assert.rejects(Despacho.cambiarEstado(D, "Pendiente_carga", null, null), (e) => e.statusCode === 503 && e.codigo === "COLA_OCUPADA");
  assert.equal(parte(D).estado, "En_recoleccion");
  assert.equal(correos.length, 0);
});

test("42P01 sobre la tabla de fallos desde la compuerta se PROPAGA (500) y NO cae al UPDATE de siempre", async () => {
  sembrarParte(D);
  bd.tablas.traslados_items.push(contada(D, "1"));
  compuertaFalla({ code: "42P01", message: `relation "public.${TABLA}" does not exist` });
  await assert.rejects(Despacho.cambiarEstado(D, "Pendiente_carga", null, null), (e) => !e.statusCode || e.statusCode >= 500);
  assert.equal(parte(D).estado, "En_recoleccion", "nunca se escribió por el camino anterior");
  assert.equal(actualizacionesDeDespachos().length, 0);
});

/* ── cambiarEstado: función ausente (050 sin aplicar) ────────────────────── */

test("compuerta AUSENTE: camino de siempre (UPDATE propio) y aviso UNA vez nombrando la función y la 050", async () => {
  sembrarParte(D);
  bd.tablas.traslados_items.push(contada(D, "1"));
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null);
  assert.equal(parte(D).estado, "Pendiente_carga");
  assert.equal(actualizacionesDeDespachos().length, 1);
  assert.equal(avisos.filter((a) => a.includes(GATE)).length, 1);
  assert.ok(avisos.some((a) => a.includes(GATE) && a.includes("050")));

  bd.tablas.traslados_despachos.length = 0;
  sembrarParte(D);
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, { interno: true });
  assert.equal(avisos.filter((a) => a.includes(GATE)).length, 1, "el aviso no se repite");
});

/* ── Orden de efectos y recálculo del alcance ────────────────────────────── */

test("G2.6: con la compuerta, el orden es compuerta -> firma -> clasificación -> correo", async () => {
  sembrarParte(D);
  bd.tablas.traslados_items.push(contada(D, "1"), sinTocar(D, "2", "bob@x.com"));
  bd.tablas.traslados_grupo_sesiones.push(sesion("bob@x.com", "terminada"));
  simularCompuerta();
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga", "data:firma", null);
  const iGate = bd.log.findIndex((l) => l.rpc === GATE);
  const iFirma = bd.log.findIndex((l) => l.tabla === "traslados_firmas" && l.op === "insert");
  assert.ok(iGate >= 0 && iFirma > iGate, "la firma va DESPUÉS de la compuerta");
  assert.equal(stocks.length, 1, "se clasificó lo de bob (terminó su lista)");
  const clasificado = bd.tablas.traslados_items.find((i) => i.codigo_item === "2");
  assert.equal(clasificado.motivo, "sin_stock");
  assert.deepEqual(correos, [D], "salió el correo de cierre");
});

test("G2.9 / S12: el que presionó «Terminé mi lista» ENTRE el alcance y la compuerta queda clasificado (alcance recalculado, UNA lectura)", async () => {
  sembrarParte(D);
  bd.tablas.traslados_items.push(contada(D, "1"), sinTocar(D, "2", "bob@x.com"));
  bd.tablas.traslados_grupo_sesiones.push(sesion("bob@x.com", "activa"));
  // Cierre interno (sin guardia de JS): al calcular el alcance bob sigue ACTIVA; justo antes de
  // que la compuerta evalúe, bob termina.
  simularCompuerta({
    antesDeEvaluar: async () => {
      bd.tablas.traslados_grupo_sesiones.find((s) => s.usuario === "bob@x.com").estado = "terminada";
      bd.tablas.traslados_grupo_sesiones.find((s) => s.usuario === "bob@x.com").cerrada_at = "2026-11-30T09:30:00+00:00";
    },
  });
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, { interno: true });
  const iGate = bd.log.findIndex((l) => l.rpc === GATE);
  const lecturasDespues = bd.log.slice(iGate).filter((l) => l.tabla === "traslados_grupo_sesiones" && l.op === "select");
  assert.equal(lecturasDespues.length, 1, "exactamente UNA lectura de sesiones tras la compuerta");
  assert.equal(lecturasDeSesiones().length, 2, "una antes (alcance previo) y una después (recalculo)");
  const clasificado = bd.tablas.traslados_items.find((i) => i.codigo_item === "2");
  assert.equal(clasificado.motivo, "sin_stock", "lo de bob se clasificó con el alcance recalculado");
});

test("G2.9: si la lectura del recálculo FALLA se avisa y se conserva el alcance previo (nunca lanza tras escribir)", async () => {
  sembrarParte(D);
  bd.tablas.traslados_items.push(contada(D, "1"), sinTocar(D, "2", "bob@x.com"));
  bd.tablas.traslados_grupo_sesiones.push(sesion("bob@x.com", "activa"));
  let compuertaCorrio = false;
  simularCompuerta({
    antesDeEvaluar: async () => {
      bd.tablas.traslados_grupo_sesiones[0].estado = "terminada";
      bd.tablas.traslados_grupo_sesiones[0].cerrada_at = "2026-11-30T09:30:00+00:00";
      compuertaCorrio = true;
    },
  });
  bd.hooks.antesDe = (tabla, op) =>
    compuertaCorrio && tabla === "traslados_grupo_sesiones" && op === "select"
      ? { error: { code: "XX000", message: "sesiones caídas" } }
      : undefined;
  const r = await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, { interno: true });
  assert.equal(r.estado, "Pendiente_carga");
  assert.ok(avisos.some((a) => a.includes("sesiones caídas") || a.includes("alcance")), avisos.join("|"));
  const sinClasificar = bd.tablas.traslados_items.find((i) => i.codigo_item === "2");
  assert.equal(sinClasificar.motivo, null, "con el alcance previo lo de bob no se clasifica (como antes de la compuerta)");
});

test("Machado / suelto: NO hay recálculo del alcance (cero lecturas de sesiones)", async () => {
  sembrarParte(D, { grupo_id: null, destino: "01201", flujo: "machado" });
  bd.tablas.traslados_items.push(contada(D, "1"));
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null);
  assert.equal(lecturasDeSesiones().length, 0);
});

/* ── Limpieza del fallo: la compuerta ya lo borró ────────────────────────── */

test("cierre manual por la compuerta: el registro de fallo desaparece (lo borra la compuerta; limpiarFallo igual corre, es idempotente)", async () => {
  sembrarParte(D);
  bd.tablas.traslados_items.push(contada(D, "1"));
  bd.tablas[TABLA] = [{ despacho_id: D, motivo: "viejo", codigo: null, intentos: 3 }];
  simularCompuerta();
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null);
  assert.equal(filasFallos().length, 0);
});

test("sin la compuerta (ausente) el borrado del manual sigue haciéndose desde JS", async () => {
  sembrarParte(D);
  bd.tablas.traslados_items.push(contada(D, "1"));
  bd.tablas[TABLA] = [{ despacho_id: D, motivo: "viejo", codigo: null, intentos: 3 }];
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null);
  assert.equal(filasFallos().length, 0);
  assert.equal(consultasAFallos().filter((l) => l.op === "delete").length, 1);
});

/* ── Cierre de la cola (resolverGrupo / cerrarParte) ─────────────────────── */

test("resolverGrupo: cierra por la compuerta y el fallo previo desaparece", async () => {
  sembrarParte(P1);
  bd.tablas.traslados_items.push(contada(P1, "1"));
  bd.tablas[TABLA] = [{ despacho_id: P1, motivo: "viejo", codigo: null, intentos: 2 }];
  simularCompuerta();
  bd.log.length = 0;
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r.cerradas, [P1]);
  assert.equal(llamadasGate.length, 1);
  assert.equal(filasFallos().length, 0);
});

test("G2.7: PARTE_SIN_RESOLVER de la compuerta en el cierre automático -> sin_resolver, nada registrado, sin error", async () => {
  sembrarParte(P1);
  bd.tablas.traslados_items.push(contada(P1, "1"));
  simularRegistrar();
  compuertaFalla(errorPg("TRASLADOS_PARTE_SIN_RESOLVER"));
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r.cerradas, []);
  assert.deepEqual(r.bloqueadas, []);
  assert.equal(r.sin_resolver.length, 1);
  assert.equal(r.sin_resolver[0].parte_id, P1);
  assert.ok(r.sin_resolver[0].mensaje.length > 0);
  assert.doesNotMatch(r.sin_resolver[0].mensaje, /cambió mientras se cerraba/, "no es el texto crudo del error de la compuerta");
  assert.equal(filasFallos().length, 0);
  assert.equal(bd.log.filter((l) => l.rpc === RPC_REGISTRAR).length, 0);
  // Carrera benigna (G2.7): aviso con el id y el código, NO error.
  assert.ok(avisos.some((a) => a.includes(P1) && a.includes("PARTE_SIN_RESOLVER")), avisos.join("|"));
  assert.equal(errores.length, 0, errores.join("|"));
});

test("F2: el mensaje de sin_resolver del cierre automático es el detalle normal de la resolución (re-lectura)", async () => {
  sembrarParte(P1);
  bd.tablas.traslados_items.push(contada(P1, "1"));
  // Un `liberar` devuelve un renglón a la cola justo antes de que la compuerta responda.
  bd.rpcs[GATE] = async () => {
    bd.tablas.traslados_items.push(fila(P1, "2"));
    return { data: null, error: errorPg("TRASLADOS_PARTE_SIN_RESOLVER") };
  };
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.equal(r.sin_resolver.length, 1);
  assert.equal(r.sin_resolver[0].mensaje, "Esperando: 1 renglón(es) sin asignar en la cola.");
});

test("F2: si la re-lectura falla, el mensaje es el neutro y nunca el texto crudo ni una excepción", async () => {
  sembrarParte(P1);
  bd.tablas.traslados_items.push(contada(P1, "1"));
  let n = 0;
  bd.rpcs[GATE] = async () => {
    n += 1;
    return { data: null, error: errorPg("TRASLADOS_PARTE_SIN_RESOLVER") };
  };
  bd.hooks.antesDe = (tabla, op) => (tabla === "traslados_items" && op === "select" && n > 0 ? { error: { code: "XX000", message: "boom" } } : undefined);
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.equal(r.sin_resolver.length, 1);
  assert.equal(r.sin_resolver[0].mensaje, "La parte todavía tiene productos sin resolver.");
});

test("F4: PARTE_NO_EXISTE de la compuerta (la parte se borró a mitad del cierre) no se registra ni vuelve como bloqueo: solo aviso", async () => {
  sembrarParte(P1);
  bd.tablas.traslados_items.push(contada(P1, "1"));
  simularRegistrar();
  compuertaFalla(errorPg("TRASLADOS_PARTE_NO_EXISTE"));
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r, { cerradas: [], bloqueadas: [], sin_resolver: [] });
  assert.equal(bd.log.filter((l) => l.rpc === RPC_REGISTRAR).length, 0);
  assert.equal(filasFallos().length, 0);
  assert.ok(avisos.some((a) => a.includes(P1) && a.includes("PARTE_NO_EXISTE")), avisos.join("|"));
  assert.equal(errores.length, 0);
});

test("F6: sesionDe usa el mismo orden que estadoPorUsuario: ante un empate de abierta_at gana la sesión abierta", async () => {
  const T = "2026-11-30T08:00:00+00:00";
  const base = { grupo_id: GRUPO, usuario: "ana@x.com", abierta_at: T };
  for (const orden of [
    [{ ...base, id: "a", estado: "liberada", cerrada_at: "2026-11-30T09:00:00+00:00" }, { ...base, id: "b", estado: "activa", cerrada_at: null }],
    [{ ...base, id: "b", estado: "activa", cerrada_at: null }, { ...base, id: "a", estado: "liberada", cerrada_at: "2026-11-30T09:00:00+00:00" }],
  ]) {
    bd.tablas.traslados_grupo_sesiones = structuredClone(orden);
    assert.equal((await Cola.sesionDe(GRUPO, "ANA@x.com")).id, "b");
  }
  // Entre dos cerradas con el mismo abierta_at gana la que cerró después.
  bd.tablas.traslados_grupo_sesiones = [
    { ...base, id: "c1", estado: "liberada", cerrada_at: "2026-11-30T09:00:00+00:00" },
    { ...base, id: "c2", estado: "terminada", cerrada_at: "2026-11-30T09:30:00+00:00" },
  ];
  assert.equal((await Cola.sesionDe(GRUPO, "ana@x.com")).id, "c2");
});

test("G2.7 / S8: ESTADO_CAMBIADO en el cierre automático es una carrera benigna: no se registra ni va a sin_resolver", async () => {
  sembrarParte(P1);
  bd.tablas.traslados_items.push(contada(P1, "1"));
  simularRegistrar();
  compuertaFalla(errorPg("TRASLADOS_ESTADO_CAMBIADO"));
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r, { cerradas: [], bloqueadas: [], sin_resolver: [] });
  assert.equal(bd.log.filter((l) => l.rpc === RPC_REGISTRAR).length, 0);
  assert.equal(filasFallos().length, 0);
});

test("503 COLA_OCUPADA de la compuerta en el cierre automático NO se registra como fallo de cierre", async () => {
  sembrarParte(P1);
  bd.tablas.traslados_items.push(contada(P1, "1"));
  simularRegistrar();
  compuertaFalla(errorPg("canceling statement due to lock timeout", "55P03"));
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r.cerradas, []);
  assert.deepEqual(r.bloqueadas, []);
  assert.equal(bd.log.filter((l) => l.rpc === RPC_REGISTRAR).length, 0);
  assert.equal(filasFallos().length, 0);
  assert.equal(parte(P1).estado, "En_recoleccion");
});

test("cerrarParte (admin): PARTE_SIN_RESOLVER y ESTADO_CAMBIADO de la compuerta salen como 409 y NO se registran", async () => {
  sembrarParte(P1);
  bd.tablas.traslados_items.push(contada(P1, "1"));
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"));
  bd.rpcs.traslados_mover_a_continuacion = async () => ({ data: { despacho: null, movidos: 0 }, error: null });
  simularRegistrar();
  for (const [token, codigo] of [
    ["TRASLADOS_PARTE_SIN_RESOLVER", "PARTE_SIN_RESOLVER"],
    ["TRASLADOS_ESTADO_CAMBIADO", "ESTADO_CAMBIADO"],
  ]) {
    compuertaFalla(errorPg(token));
    await assert.rejects(Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" }), (e) => e.statusCode === 409 && e.codigo === codigo);
  }
  assert.equal(bd.log.filter((l) => l.rpc === RPC_REGISTRAR).length, 0);
});

test("cerrarParte (admin): cierre exitoso por la compuerta y el fallo previo desaparece", async () => {
  sembrarParte(P1);
  bd.tablas.traslados_items.push(contada(P1, "1"));
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"));
  bd.rpcs.traslados_mover_a_continuacion = async () => ({ data: { despacho: null, movidos: 0 }, error: null });
  bd.tablas[TABLA] = [{ despacho_id: P1, motivo: "viejo", codigo: null, intentos: 2 }];
  simularCompuerta();
  bd.log.length = 0;
  const r = await Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" });
  assert.equal(r.parte.estado, "Pendiente_carga");
  assert.equal(filasFallos().length, 0);
});
