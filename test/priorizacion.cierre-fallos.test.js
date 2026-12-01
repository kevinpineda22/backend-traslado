import { test, mock, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Razones de fallo de cierre persistidas (049 parte S1b, spec G4.1-G4.6).

   Cuando el cierre de una parte ya resuelta falla (p. ej. canastillas abiertas), el motivo se
   guarda en `traslados_cierre_fallos` (por RPC, con `intentos` atómico) para que sobreviva a un
   reinicio y sea el mismo en todas las instancias. El Map en memoria sigue de respaldo.

     · `CierreFallos` (modelo): registrar / limpiar / leerDe, con ausencia de la 049 -> aviso una
       vez y Map.
     · `priorizacion.service`: registra SOLO fallos reales (nunca carreras, PARTE_SIN_RESOLVER ni
       COLA_OCUPADA), limpia al cerrar bien y al reabrir, lee la tabla SOLO si hay cierre pendiente.
     · Un fallo al persistir jamás tapa el error original del cierre.
   ============================================================================= */

const LLANO = "00401";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const P1 = "p0000000-0000-4000-8000-000000000001"; // En_recoleccion
const P2 = "p0000000-0000-4000-8000-000000000002"; // En_recoleccion
const D = "d0000000-0000-4000-8000-000000000001"; // despacho para el reabrir
const TABLA = "traslados_cierre_fallos";
const RPC = "traslados_registrar_fallo_cierre";

let bd;
let configPriorizacion;
let Priorizacion;
let CierreFallos;
let Despacho;
let cierres;
let cierreFalla;
let avisos;
let restaurarWarn;
let errores;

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
    obtenerPriorizacion: async () => configPriorizacion,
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
  mockModulo("../src/services/analitica.service.js", { analitica: async () => ({}) });
  CierreFallos = await import("../src/models/CierreFallos.model.js");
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

const sesion = (usuario, estado) => ({
  id: `s-${usuario}-${estado}`,
  grupo_id: GRUPO,
  usuario,
  estado,
  abierta_at: "2026-11-30T08:00:00Z",
});

const errorDeCierre = (mensaje = "Cerrá la canastilla 3 antes de finalizar.", codigo = "CONTENEDORES_ABIERTOS", statusCode = 409) =>
  Object.assign(new Error(mensaje), { statusCode, codigo });

/** Simula `traslados_registrar_fallo_cierre` (el SQL real se certifica en sql/tests/049). */
function simularRegistrar() {
  bd.rpcs[RPC] = async ({ p_despacho, p_motivo, p_codigo }) => {
    const parte = bd.tablas.traslados_despachos.find((d) => d.id === p_despacho);
    if (!parte || parte.estado !== "En_recoleccion") return { data: false, error: null };
    const tabla = (bd.tablas[TABLA] ||= []);
    const previa = tabla.find((r) => r.despacho_id === p_despacho);
    const ahora = new Date().toISOString();
    if (previa) Object.assign(previa, { motivo: p_motivo, codigo: p_codigo, intentos: previa.intentos + 1, ultima_at: ahora });
    else tabla.push({ despacho_id: p_despacho, motivo: p_motivo, codigo: p_codigo, intentos: 1, primera_at: ahora, ultima_at: ahora });
    return { data: true, error: null };
  };
}

const filasFallos = () => bd.tablas[TABLA] ?? [];
const consultasAFallos = () => bd.log.filter((l) => l.tabla === TABLA);
const llamadasRpc = () => bd.log.filter((l) => l.rpc === RPC);
const errorTabla = (code = "42P01") => ({
  code,
  message:
    code === "PGRST205"
      ? `Could not find the table 'public.${TABLA}' in the schema cache`
      : `relation "public.${TABLA}" does not exist`,
});

beforeEach(async () => {
  n = 0;
  cierres = [];
  cierreFalla = null;
  avisos = [];
  const m = mock.method(console, "warn", (...a) => avisos.push(a.join(" ")));
  errores = [];
  const me = mock.method(console, "error", (...a) => errores.push(a.join(" ")));
  restaurarWarn = () => {
    m.mock.restore();
    me.mock.restore();
  };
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
  const parte = (id, hora) => ({
    id,
    grupo_id: GRUPO,
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    estado: "En_recoleccion",
    inactivo: false,
    despachador_id: null,
    publicado_at: `2026-11-30T${hora}:00:00Z`,
  });
  bd.tablas.traslados_despachos.push(parte(P1, "08"), parte(P2, "09"));
  Priorizacion.registrarCierreDePartes(async (id) => {
    cierres.push(id);
    if (cierreFalla) throw cierreFalla;
    const d = bd.tablas.traslados_despachos.find((x) => x.id === id);
    d.estado = "Pendiente_carga";
    return d;
  });
  CierreFallos.reiniciarAvisosSoloPruebas();
  // El Map del servicio vive en el módulo: se limpia por las partes que usan los tests.
  await Priorizacion.limpiarFallo(P1);
  await Priorizacion.limpiarFallo(P2);
  bd.log.length = 0;
  avisos.length = 0;
  errores.length = 0;
});

afterEach(() => restaurarWarn());

/* ── Modelo ──────────────────────────────────────────────────────────────── */

test("registrar: llama a la RPC con los parámetros del contrato y devuelve true", async () => {
  simularRegistrar();
  const r = await CierreFallos.registrar(P1, { motivo: "Cerrá la canastilla 3", codigo: "CONTENEDORES_ABIERTOS" });
  assert.equal(r, true);
  assert.deepEqual(llamadasRpc()[0].args, {
    p_despacho: P1,
    p_motivo: "Cerrá la canastilla 3",
    p_codigo: "CONTENEDORES_ABIERTOS",
  });
});

test("registrar: sin código viaja p_codigo null y un motivo vacío no rompe el CHECK (motivo <> '')", async () => {
  simularRegistrar();
  await CierreFallos.registrar(P1, { motivo: "   ", codigo: undefined });
  const args = llamadasRpc()[0].args;
  assert.equal(args.p_codigo, null);
  assert.ok(args.p_motivo.trim().length > 0);
});

test("registrar: devuelve false (sin escribir) si la parte ya no está En_recoleccion", async () => {
  simularRegistrar();
  bd.tablas.traslados_despachos.find((d) => d.id === P1).estado = "Pendiente_carga";
  assert.equal(await CierreFallos.registrar(P1, { motivo: "x", codigo: null }), false);
  assert.equal(filasFallos().length, 0);
});

test("registrar: RPC ausente (PGRST202 / 42883) -> null y UN aviso que nombra la función y la 049", async () => {
  // Sin handler el fake responde PGRST202 nombrando la función.
  assert.equal(await CierreFallos.registrar(P1, { motivo: "x", codigo: null }), null);
  assert.equal(await CierreFallos.registrar(P1, { motivo: "x", codigo: null }), null);
  const propios = avisos.filter((a) => a.includes(RPC));
  assert.equal(propios.length, 1, "warn-once");
  assert.match(propios[0], /049/);
  assert.match(propios[0], new RegExp(TABLA));

  CierreFallos.reiniciarAvisosSoloPruebas();
  bd.rpcs[RPC] = async () => ({ data: null, error: { code: "42883", message: `function public.${RPC}(uuid, text, text) does not exist` } });
  assert.equal(await CierreFallos.registrar(P1, { motivo: "x", codigo: null }), null);
});

test("registrar: otro error de la RPC se propaga (no es ausencia)", async () => {
  bd.rpcs[RPC] = async () => ({ data: null, error: { code: "55P03", message: "lock timeout" } });
  await assert.rejects(CierreFallos.registrar(P1, { motivo: "x", codigo: null }), /lock timeout/);
  // El nombre de OTRA función no cuenta como ausencia de ésta.
  bd.rpcs[RPC] = async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function public.otra_funcion" } });
  await assert.rejects(CierreFallos.registrar(P1, { motivo: "x", codigo: null }));
});

test("limpiar: borra solo la fila del despacho (delete eq despacho_id)", async () => {
  bd.tablas[TABLA] = [
    { despacho_id: P1, motivo: "a", intentos: 1 },
    { despacho_id: P2, motivo: "b", intentos: 1 },
  ];
  assert.equal(await CierreFallos.limpiar(P1), true);
  assert.deepEqual(filasFallos().map((r) => r.despacho_id), [P2]);
  assert.equal(consultasAFallos().filter((c) => c.op === "delete").length, 1);
});

for (const code of ["42P01", "PGRST205"]) {
  test(`limpiar: tabla ausente (${code}) -> false y UN aviso que nombra la tabla y la 049`, async () => {
    bd.hooks.antesDe = (tabla) => (tabla === TABLA ? { error: errorTabla(code) } : undefined);
    assert.equal(await CierreFallos.limpiar(P1), false);
    assert.equal(await CierreFallos.limpiar(P1), false);
    const propios = avisos.filter((a) => a.includes(TABLA));
    assert.equal(propios.length, 1);
    assert.match(propios[0], /049/);
  });
}

test("limpiar: un error que no es de ausencia se propaga", async () => {
  bd.hooks.antesDe = (tabla) => (tabla === TABLA ? { error: { code: "XX000", message: "boom" } } : undefined);
  await assert.rejects(CierreFallos.limpiar(P1), /boom/);
});

test("leerDe: UNA consulta .in() -> Map<id, {motivo, codigo, intentos, primera_at, ultima_at}>", async () => {
  bd.tablas[TABLA] = [
    { despacho_id: P1, motivo: "m1", codigo: "C1", intentos: 3, primera_at: "2026-12-01T08:00:00Z", ultima_at: "2026-12-01T09:00:00Z" },
    { despacho_id: "otro", motivo: "no", codigo: null, intentos: 1, primera_at: "x", ultima_at: "y" },
  ];
  const m = await CierreFallos.leerDe([P1, P2]);
  assert.ok(m instanceof Map);
  assert.deepEqual(m.get(P1), {
    motivo: "m1",
    codigo: "C1",
    intentos: 3,
    primera_at: "2026-12-01T08:00:00Z",
    ultima_at: "2026-12-01T09:00:00Z",
  });
  assert.equal(m.has(P2), false);
  assert.equal(consultasAFallos().length, 1);
});

test("leerDe: sin ids no consulta; tabla ausente -> null + aviso; otro error se propaga", async () => {
  assert.equal((await CierreFallos.leerDe([])).size, 0);
  assert.equal(consultasAFallos().length, 0);
  bd.hooks.antesDe = (tabla) => (tabla === TABLA ? { error: errorTabla("PGRST205") } : undefined);
  assert.equal(await CierreFallos.leerDe([P1]), null);
  assert.equal(avisos.filter((a) => a.includes(TABLA)).length, 1);
  bd.hooks.antesDe = (tabla) => (tabla === TABLA ? { error: { code: "XX000", message: "boom" } } : undefined);
  await assert.rejects(CierreFallos.leerDe([P1]), /boom/);
});

/* ── Servicio: registrar ─────────────────────────────────────────────────── */

test("un cierre automático fallido se persiste y el 2.º fallo incrementa los intentos (bloqueo con `at` = alias de ultima_at)", async () => {
  simularRegistrar();
  bd.tablas.traslados_items.push(contada(P1, "1"), fila(P2, "2"));
  cierreFalla = errorDeCierre();
  const r1 = await Priorizacion.resolverGrupo(GRUPO);
  assert.equal(r1.bloqueadas.length, 1);
  await Priorizacion.resolverGrupo(GRUPO);
  assert.equal(filasFallos().length, 1);
  assert.equal(filasFallos()[0].intentos, 2);
  assert.equal(filasFallos()[0].codigo, "CONTENEDORES_ABIERTOS");

  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  const p1 = resoluciones.get(P1);
  assert.equal(p1.cierre_pendiente, true);
  assert.equal(p1.bloqueo.intentos, 2);
  assert.equal(p1.bloqueo.codigo, "CONTENEDORES_ABIERTOS");
  assert.match(p1.bloqueo.motivo, /canastilla 3/);
  assert.ok(p1.bloqueo.ultima_at);
  assert.equal(p1.bloqueo.at, p1.bloqueo.ultima_at);
  assert.deepEqual(Object.keys(p1.bloqueo).sort(), ["at", "codigo", "intentos", "motivo", "ultima_at"]);
  assert.match(p1.mensaje, /canastilla 3/);
});

test("precedencia: la fila de la BASE manda sobre el Map de esta instancia", async () => {
  simularRegistrar();
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = errorDeCierre("motivo local");
  await Priorizacion.resolverGrupo(GRUPO); // Map local: intentos 1
  filasFallos()[0].motivo = "motivo de otra instancia";
  filasFallos()[0].intentos = 7;
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(resoluciones.get(P1).bloqueo.intentos, 7);
  assert.equal(resoluciones.get(P1).bloqueo.motivo, "motivo de otra instancia");
  assert.equal(resoluciones.get(P1).mensaje, "motivo de otra instancia");
});

test("si la lectura de la tabla falla o la tabla no existe, se usa el Map (con aviso, sin tumbar la vista)", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = errorDeCierre();
  await Priorizacion.resolverGrupo(GRUPO); // RPC ausente -> solo Map
  bd.hooks.antesDe = (tabla, op) => (tabla === TABLA && op === "select" ? { error: errorTabla("42P01") } : undefined);
  const a = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(a.resoluciones.get(P1).bloqueo.codigo, "CONTENEDORES_ABIERTOS");
  assert.equal(a.resoluciones.get(P1).bloqueo.intentos, 1);
  bd.hooks.antesDe = (tabla, op) => (tabla === TABLA && op === "select" ? { error: { code: "XX000", message: "boom" } } : undefined);
  const b = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(b.resoluciones.get(P1).bloqueo.codigo, "CONTENEDORES_ABIERTOS");
  assert.ok(avisos.some((x) => x.includes("boom")));
});

test("NO se lee la tabla si ninguna parte tiene cierre pendiente", async () => {
  bd.tablas.traslados_items.push(fila(P1, "1"), fila(P2, "2")); // ambas esperando
  bd.log.length = 0;
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(resoluciones.get(P1).cierre_pendiente, false);
  assert.equal(consultasAFallos().length, 0);
});

test("se lee la tabla UNA sola vez con todas las partes con cierre pendiente", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"), contada(P2, "2"));
  bd.log.length = 0;
  await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(consultasAFallos().filter((c) => c.op === "select").length, 1);
});

test("NO se registra una carrera de cierre, PARTE_SIN_RESOLVER ni COLA_OCUPADA", async () => {
  simularRegistrar();
  bd.tablas.traslados_items.push(contada(P1, "1"));
  for (const e of [
    errorDeCierre("El despacho cambió de estado", "ESTADO_CAMBIADO"),
    errorDeCierre("Transición inválida", "TRANSICION_INVALIDA"),
    errorDeCierre("tomada", "PARTE_YA_TOMADA"),
    errorDeCierre("sin resolver", "PARTE_SIN_RESOLVER"),
    errorDeCierre("La cola está ocupada", "COLA_OCUPADA", 503),
  ]) {
    cierreFalla = e;
    await Priorizacion.resolverGrupo(GRUPO);
  }
  assert.equal(llamadasRpc().length, 0);
  assert.equal(filasFallos().length, 0);
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(resoluciones.get(P1).bloqueo, null);
});

test("un fallo al persistir se traga con aviso y el error ORIGINAL del cierre sale intacto (resolverGrupo)", async () => {
  bd.rpcs[RPC] = async () => ({ data: null, error: { code: "55P03", message: "lock timeout al persistir" } });
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = errorDeCierre();
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.equal(r.bloqueadas[0].codigo, "CONTENEDORES_ABIERTOS");
  assert.match(r.bloqueadas[0].motivo, /canastilla 3/);
  assert.ok(avisos.some((a) => a.includes("lock timeout al persistir")));
  // Y el Map sigue sirviendo cuando la tabla no se puede leer: la vista muestra el motivo.
  bd.hooks.antesDe = (tabla, op) => (tabla === TABLA && op === "select" ? { error: errorTabla("42P01") } : undefined);
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(resoluciones.get(P1).bloqueo.codigo, "CONTENEDORES_ABIERTOS");
});

/* ── cerrarParte (admin) ─────────────────────────────────────────────────── */

function prepararCerrarParte() {
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "activa"));
  bd.tablas.traslados_items.push(contada(P1, "1"));
  bd.rpcs.traslados_mover_a_continuacion = async () => ({ data: { despacho: null, movidos: 0 }, error: null });
}

test("cerrarParte: un fallo real se persiste y se relanza el error ORIGINAL (aunque persistir también falle)", async () => {
  prepararCerrarParte();
  simularRegistrar();
  const original = errorDeCierre();
  cierreFalla = original;
  await assert.rejects(Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" }), (e) => e === original);
  assert.equal(filasFallos().length, 1);
  assert.equal(filasFallos()[0].intentos, 1);

  bd.rpcs[RPC] = async () => ({ data: null, error: { code: "55P03", message: "lock timeout al persistir" } });
  await assert.rejects(Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" }), (e) => e === original);
});

test("cerrarParte: una carrera o COLA_OCUPADA se relanza sin registrar", async () => {
  prepararCerrarParte();
  simularRegistrar();
  for (const e of [errorDeCierre("cambió", "ESTADO_CAMBIADO"), errorDeCierre("ocupada", "COLA_OCUPADA", 503)]) {
    cierreFalla = e;
    await assert.rejects(Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" }), (x) => x === e);
  }
  assert.equal(llamadasRpc().length, 0);
});

/* ── Servicio: limpiar ───────────────────────────────────────────────────── */

test("un cierre exitoso (resolverGrupo) borra el registro de la base", async () => {
  bd.tablas[TABLA] = [{ despacho_id: P1, motivo: "viejo", codigo: null, intentos: 4 }];
  bd.tablas.traslados_items.push(contada(P1, "1"));
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r.cerradas, [P1]);
  assert.equal(filasFallos().length, 0);
});

test("un cierre exitoso (cerrarParte) borra el registro de la base", async () => {
  prepararCerrarParte();
  bd.tablas[TABLA] = [{ despacho_id: P1, motivo: "viejo", codigo: null, intentos: 4 }];
  await Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" });
  assert.equal(filasFallos().length, 0);
});

test("limpiar es best-effort: si la base falla el cierre exitoso NO se rompe", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  bd.hooks.antesDe = (tabla, op) => (tabla === TABLA && op === "delete" ? { error: { code: "XX000", message: "boom" } } : undefined);
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r.cerradas, [P1]);
  assert.ok(avisos.some((a) => a.includes("boom")));
});

test("limpiarFallo: Map y base; nunca lanza", async () => {
  bd.tablas[TABLA] = [{ despacho_id: P1, motivo: "x", intentos: 1 }];
  await Priorizacion.limpiarFallo(P1);
  assert.equal(filasFallos().length, 0);
  bd.hooks.antesDe = () => ({ error: { code: "XX000", message: "boom" } });
  await Priorizacion.limpiarFallo(P1);
});

/* ── Reabrir (Pendiente_carga -> En_recoleccion) ─────────────────────────── */

function sembrarDespacho(extra = {}) {
  bd.tablas.traslados_despachos.push({
    id: D,
    estado: "Pendiente_carga",
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    inactivo: false,
    despachador_id: null,
    criterios: [],
    admin_id: null,
    parte_num: null,
    grupo_id: GRUPO,
    ...extra,
  });
}

test("reabrir una parte agrupada (Pendiente_carga -> En_recoleccion) limpia su registro de fallo", async () => {
  sembrarDespacho();
  bd.tablas[TABLA] = [{ despacho_id: D, motivo: "viejo", codigo: null, intentos: 2 }];
  await Despacho.cambiarEstado(D, "En_recoleccion", null, null);
  assert.equal(bd.tablas.traslados_despachos.find((d) => d.id === D).estado, "En_recoleccion");
  assert.equal(filasFallos().length, 0);
});

test("reabrir: si limpiar falla, la transición igual se completa (best-effort)", async () => {
  sembrarDespacho();
  bd.hooks.antesDe = (tabla) => (tabla === TABLA ? { error: { code: "XX000", message: "boom" } } : undefined);
  await Despacho.cambiarEstado(D, "En_recoleccion", null, null);
  assert.equal(bd.tablas.traslados_despachos.find((d) => d.id === D).estado, "En_recoleccion");
});

test("reabrir un despacho SIN grupo (Machado) no consulta la tabla de fallos", async () => {
  sembrarDespacho({ grupo_id: null, destino: "01201", flujo: "machado" });
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "En_recoleccion", null, null);
  assert.equal(consultasAFallos().length, 0);
  assert.equal(llamadasRpc().length, 0);
});

test("un cierre INTERNO de una parte agrupada no toca la tabla desde cambiarEstado (lo limpia el servicio de la cola)", async () => {
  sembrarDespacho({ estado: "En_recoleccion" });
  bd.tablas.traslados_items.push(contada(D, "1"));
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null, { interno: true });
  assert.equal(consultasAFallos().length, 0);
});

test("F5: un cierre MANUAL de una parte agrupada (-> Pendiente_carga) limpia su registro de fallo, best-effort", async () => {
  sembrarDespacho({ estado: "En_recoleccion" });
  bd.tablas.traslados_items.push(contada(D, "1"));
  bd.tablas[TABLA] = [{ despacho_id: D, motivo: "viejo", codigo: null, intentos: 2 }];
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null);
  assert.equal(bd.tablas.traslados_despachos.find((d) => d.id === D).estado, "Pendiente_carga");
  assert.equal(filasFallos().length, 0);
});

test("F5: si limpiar falla, el cierre manual igual se completa; sin grupo (Machado) no hay consulta", async () => {
  sembrarDespacho({ estado: "En_recoleccion" });
  bd.tablas.traslados_items.push(contada(D, "1"));
  bd.hooks.antesDe = (tabla) => (tabla === TABLA ? { error: { code: "XX000", message: "boom" } } : undefined);
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null);
  assert.equal(bd.tablas.traslados_despachos.find((d) => d.id === D).estado, "Pendiente_carga");

  bd.hooks.antesDe = null;
  bd.tablas.traslados_despachos.length = 0;
  sembrarDespacho({ estado: "En_recoleccion", grupo_id: null, destino: "01201", flujo: "machado" });
  bd.log.length = 0;
  await Despacho.cambiarEstado(D, "Pendiente_carga", null, null);
  assert.equal(consultasAFallos().length, 0);
});

test("F1: con la tabla LEÍDA sin fila para la parte, un Map viejo NO inventa un bloqueo", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = errorDeCierre("motivo viejo de esta instancia");
  await Priorizacion.resolverGrupo(GRUPO); // RPC ausente: solo queda en el Map
  // La tabla existe y se lee bien, pero no tiene fila (otra instancia cerró / se limpió).
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(resoluciones.get(P1).cierre_pendiente, true);
  assert.equal(resoluciones.get(P1).bloqueo, null);
  assert.equal(resoluciones.get(P1).mensaje, "Resuelta: lista para cerrar.");
});

test("F3: PARTE_SIN_RESOLVER del cierre es una carrera benigna (G2.7): warn con el id de la parte, no error, y no se registra", async () => {
  simularRegistrar();
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = errorDeCierre("sin resolver", "PARTE_SIN_RESOLVER");
  await Priorizacion.resolverGrupo(GRUPO);
  assert.ok(avisos.some((a) => a.includes(P1) && a.includes("PARTE_SIN_RESOLVER")), avisos.join("|"));
  assert.equal(errores.length, 0, errores.join("|"));
  assert.equal(llamadasRpc().length, 0);
  // PARTE_NO_EXISTE (la parte se borró a mitad del cierre) tampoco se registra: solo aviso.
  avisos.length = 0;
  cierreFalla = errorDeCierre("La parte no existe.", "PARTE_NO_EXISTE", 404);
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r.bloqueadas, []);
  assert.equal(errores.length, 0);
  assert.equal(llamadasRpc().length, 0);
  assert.ok(avisos.some((a) => a.includes(P1) && a.includes("PARTE_NO_EXISTE")), avisos.join("|"));
  // COLA_OCUPADA y las carreras siguen siendo aviso (warn), no error.
  errores.length = 0;
  cierreFalla = errorDeCierre("ocupada", "COLA_OCUPADA", 503);
  await Priorizacion.resolverGrupo(GRUPO);
  assert.equal(errores.length, 0);
  assert.ok(avisos.some((a) => a.includes(P1) && a.includes("COLA_OCUPADA")));
});

test("F4: un error sin mensaje no deja un motivo en blanco en el Map, y el texto por defecto es neutro", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = Object.assign(new Error(""), { statusCode: 409, codigo: "RARO" });
  await Priorizacion.resolverGrupo(GRUPO);
  cierreFalla = Object.assign(new Error("boom"), { statusCode: 500 });
  await Priorizacion.resolverGrupo(GRUPO);
  bd.hooks.antesDe = (tabla, op) => (tabla === TABLA && op === "select" ? { error: errorTabla("42P01") } : undefined);
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  const m = resoluciones.get(P1).bloqueo.motivo;
  assert.ok(m.trim().length > 0);
  assert.doesNotMatch(m, /autom/i, "no dice 'automático': puede venir de un cerrarParte manual");
  assert.match(m, /cerrar parte/);
  // El mismo texto neutro cuando falta el mensaje en un error de negocio.
  cierreFalla = Object.assign(new Error(""), { statusCode: 409, codigo: "RARO" });
  await Priorizacion.resolverGrupo(GRUPO);
  const m2 = (await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos)).resoluciones.get(P1).bloqueo.motivo;
  assert.ok(m2.trim().length > 0);
  assert.doesNotMatch(m2, /autom/i);
});

test("F6: cerrarGrupo que borra una parte vacía limpia su Map y NO consulta la tabla de fallos", async () => {
  // P2 falla al cerrar (queda en el Map; RPC ausente) y luego se queda sin renglones.
  bd.tablas.traslados_items.push(contada(P2, "9"));
  cierreFalla = errorDeCierre("motivo viejo de P2");
  await Priorizacion.resolverGrupo(GRUPO);
  bd.tablas.traslados_items.length = 0;
  bd.tablas.traslados_despachos.find((d) => d.id === P1).estado = "Pendiente_carga"; // P1 fuera de juego
  bd.log.length = 0;
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.deepEqual(r.partes_eliminadas, [P2]);
  assert.equal(consultasAFallos().length, 0, "el cascade de la FK limpia la base: ni un delete");
  // Si la parte reapareciera con el mismo id y la tabla no se pudiera leer, el Map NO debe tener el motivo viejo.
  bd.tablas.traslados_despachos.push({
    id: P2, grupo_id: GRUPO, flujo: "llano", origen: "00301", destino: LLANO, estado: "En_recoleccion",
    inactivo: false, despachador_id: null, publicado_at: "2026-11-30T09:00:00Z",
  });
  bd.tablas.traslados_items.push(contada(P2, "9"));
  bd.hooks.antesDe = (tabla, op) => (tabla === TABLA && op === "select" ? { error: errorTabla("42P01") } : undefined);
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(resoluciones.get(P2).bloqueo, null);
});

/* ── S2: arrastres de la revisión de la S1b ──────────────────────────────── */

test("S2: si el INSERT falla de forma transitoria y la tabla se lee SIN fila, el motivo local se sigue mostrando", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  bd.rpcs[RPC] = async () => ({ data: null, error: { code: "55P03", message: "lock timeout al persistir" } });
  cierreFalla = errorDeCierre("Cerrá la canastilla 3 antes de finalizar.");
  await Priorizacion.resolverGrupo(GRUPO);
  assert.equal(filasFallos().length, 0, "nada quedó en la tabla");
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(resoluciones.get(P1).bloqueo.motivo, "Cerrá la canastilla 3 antes de finalizar.");
  assert.equal(resoluciones.get(P1).bloqueo.intentos, 1);
  // Y sigue mostrándose en lecturas siguientes mientras la tabla no tenga la fila.
  const otra = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(otra.resoluciones.get(P1).bloqueo.motivo, "Cerrá la canastilla 3 antes de finalizar.");
});

test("S2: cuando la tabla SÍ tiene la fila, manda la de la base sobre el motivo local transitorio", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  bd.rpcs[RPC] = async () => ({ data: null, error: { code: "55P03", message: "lock" } });
  cierreFalla = errorDeCierre("motivo local");
  await Priorizacion.resolverGrupo(GRUPO);
  bd.tablas[TABLA] = [{ despacho_id: P1, motivo: "motivo de la base", codigo: "X", intentos: 4, ultima_at: "2026-11-30T10:00:00Z" }];
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(resoluciones.get(P1).bloqueo.motivo, "motivo de la base");
  assert.equal(resoluciones.get(P1).bloqueo.intentos, 4);
});

test("S2: una entrada PERSISTIDA cuya fila ya no está en la tabla se purga del Map (no reaparece si la tabla deja de leerse)", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  simularRegistrar();
  cierreFalla = errorDeCierre("motivo persistido");
  await Priorizacion.resolverGrupo(GRUPO);
  assert.equal(filasFallos().length, 1);
  // Otra instancia / la compuerta la limpió: la lectura ve la tabla SIN fila.
  bd.tablas[TABLA] = [];
  const lectura = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(lectura.resoluciones.get(P1).bloqueo, null);
  // Con la tabla ilegible el Map ya no tiene el motivo viejo.
  bd.hooks.antesDe = (tabla, op) => (tabla === TABLA && op === "select" ? { error: errorTabla("42P01") } : undefined);
  const sinTabla = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(sinTabla.resoluciones.get(P1).bloqueo, null);
});

test("S2: si registrar devuelve false (la parte ya no está En_recoleccion) no queda un motivo local huérfano", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  bd.rpcs[RPC] = async () => ({ data: false, error: null });
  cierreFalla = errorDeCierre("motivo");
  await Priorizacion.resolverGrupo(GRUPO);
  bd.hooks.antesDe = (tabla, op) => (tabla === TABLA && op === "select" ? { error: errorTabla("42P01") } : undefined);
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(resoluciones.get(P1).bloqueo, null);
});

test("F5: el default de la RPC es el de la 049 (SQL) y el mensaje de UI del servicio es otro, con el consejo", async () => {
  // Debe coincidir con el COALESCE de traslados_registrar_fallo_cierre en sql/049 (que no se edita).
  assert.equal(CierreFallos.MOTIVO_POR_DEFECTO, "El cierre de la parte falló.");
  // Servicio: un error de negocio sin mensaje -> texto de UI (no el de la RPC).
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = Object.assign(new Error(""), { statusCode: 409, codigo: "RARO" });
  bd.hooks.antesDe = (tabla, op) => (tabla === TABLA && op === "select" ? { error: errorTabla("42P01") } : undefined);
  await Priorizacion.resolverGrupo(GRUPO);
  const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(resoluciones.get(P1).bloqueo.motivo, "El cierre de la parte falló. Reintentá con «cerrar parte».");
  assert.notEqual(resoluciones.get(P1).bloqueo.motivo, CierreFallos.MOTIVO_POR_DEFECTO);
  // Modelo: motivo en blanco hacia la RPC.
  let enviado = null;
  bd.rpcs[RPC] = async (args) => {
    enviado = args;
    return { data: true, error: null };
  };
  await CierreFallos.registrar(P1, { motivo: "   ", codigo: null });
  assert.equal(enviado.p_motivo, CierreFallos.MOTIVO_POR_DEFECTO);
});

test("F1: el motivo local nace persistido:false: una lectura que ocurre ANTES de que aterrice el INSERT no lo purga", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  let lecturaDuranteInsert = null;
  bd.rpcs[RPC] = async ({ p_despacho, p_motivo, p_codigo }) => {
    // Otra petición del admin lee mientras el INSERT todavía no está en la tabla.
    const { resoluciones } = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
    lecturaDuranteInsert = resoluciones.get(P1).bloqueo;
    (bd.tablas[TABLA] ||= []).push({ despacho_id: p_despacho, motivo: p_motivo, codigo: p_codigo, intentos: 1, ultima_at: "2026-11-30T10:00:00Z" });
    return { data: true, error: null };
  };
  cierreFalla = errorDeCierre("motivo en vuelo");
  await Priorizacion.resolverGrupo(GRUPO);
  assert.equal(lecturaDuranteInsert?.motivo, "motivo en vuelo", "la lectura concurrente todavía ve el motivo local");
  // Con la fila ya en la tabla manda la base; tras limpiarla, el Map (persistido:true) se purga.
  bd.tablas[TABLA] = [];
  const despues = await Priorizacion.resolucionDePartes(GRUPO, bd.tablas.traslados_despachos);
  assert.equal(despues.resoluciones.get(P1).bloqueo, null);
});
