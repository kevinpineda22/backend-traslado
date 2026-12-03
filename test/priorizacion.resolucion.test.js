import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Resolución de una parte y cierre automático (S4b.3, spec R9.2/R9.5, R4.5).

   Una parte En_recoleccion de un grupo se RESUELVE cuando no le queda ningún renglón sin
   tocar que esté sin dueño o en manos de una sesión `activa`. Lo sin tocar de una sesión
   `terminada` o `liberada` (renglones varados) no bloquea; solo lo de `terminada` se clasifica al cerrar (S4b.4).
   Al resolverse, la parte pasa a Pendiente_carga por `cambiarEstado` (acá se simula con el
   punto de enganche `registrarCierreDePartes`).
   ============================================================================= */

const LLANO = "00401";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const P1 = "p0000000-0000-4000-8000-000000000001"; // En_recoleccion
const P2 = "p0000000-0000-4000-8000-000000000002"; // En_recoleccion
const P3 = "p0000000-0000-4000-8000-000000000003"; // Creado

let bd;
let configPriorizacion;
let configFalla;
let Priorizacion;
let GruposService;
let Resolucion;
let cierres;
let cierreFalla;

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
      if (configFalla) throw new Error("db caída");
      return configPriorizacion;
    },
  });
  Priorizacion = await import("../src/services/priorizacion.service.js");
  GruposService = await import("../src/services/grupos.service.js");
  Resolucion = await import("../src/services/priorizacionResolucion.js");
});

let n = 0;
function fila(despachoId, codigo, over = {}) {
  n += 1;
  return {
    id: `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    despacho_id: despachoId,
    codigo_item: codigo,
    bucket: 5,
    consumo_destino: 1,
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

beforeEach(() => {
  n = 0;
  configFalla = false;
  cierres = [];
  cierreFalla = null;
  bd = crearBD({
    traslados_despachos: [],
    traslados_items: [],
    traslados_grupos: [],
    traslados_grupo_sesiones: [],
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
  const parte = (id, estado, hora) => ({
    id,
    grupo_id: GRUPO,
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    estado,
    inactivo: false,
    despachador_id: null,
    publicado_at: `2026-11-30T${hora}:00:00Z`,
  });
  bd.tablas.traslados_despachos.push(
    parte(P1, "En_recoleccion", "08"),
    parte(P2, "En_recoleccion", "09"),
    parte(P3, "Creado", "10"),
  );
  Priorizacion.registrarCierreDePartes(async (id) => {
    cierres.push(id);
    if (cierreFalla) throw cierreFalla;
    const d = bd.tablas.traslados_despachos.find((x) => x.id === id);
    d.estado = "Pendiente_carga";
    return d;
  });
});

/* ── Regla pura ──────────────────────────────────────────────────────────── */

test("calcularResolucion: todo contado o clasificado -> resuelta", () => {
  const r = Resolucion.calcularResolucion(
    [contada(P1, "1"), fila(P1, "2", { cantidad_despachador: 0, motivo: "sin_stock", asignado_a: "ana@x.com" })],
    new Map([["ana@x.com", "activa"]]),
  );
  assert.equal(r.resuelta, true);
  assert.equal(r.estado, "resuelta");
  assert.deepEqual(r.bloqueada_por, []);
});

test("calcularResolucion: un renglón sin tocar y sin dueño (cola) -> esperando", () => {
  const r = Resolucion.calcularResolucion([contada(P1, "1"), fila(P1, "2")], new Map());
  assert.equal(r.resuelta, false);
  assert.equal(r.estado, "esperando");
  assert.equal(r.en_cola, 1);
});

test("calcularResolucion: sin tocar en manos de una sesión ACTIVA -> bloqueada por ese usuario (sin distinguir mayúsculas)", () => {
  const r = Resolucion.calcularResolucion(
    [fila(P1, "2", { asignado_a: "Ana@X.com" })],
    new Map([["ana@x.com", "activa"]]),
  );
  assert.equal(r.resuelta, false);
  assert.equal(r.estado, "bloqueada_por_usuario");
  assert.deepEqual(r.bloqueada_por, ["Ana@X.com"]);
});

test("calcularResolucion: sin tocar de una sesión terminada o liberada NO bloquea (solo lo de terminada se clasifica al cerrar)", () => {
  const r = Resolucion.calcularResolucion(
    [fila(P1, "1", { asignado_a: "ana@x.com" }), fila(P1, "2", { asignado_a: "luis@x.com" })],
    new Map([
      ["ana@x.com", "terminada"],
      ["luis@x.com", "liberada"],
    ]),
  );
  assert.equal(r.resuelta, true);
});

test("calcularResolucion: dueño SIN sesión conocida bloquea (nunca se asume resuelto)", () => {
  const r = Resolucion.calcularResolucion([fila(P1, "1", { asignado_a: "fantasma@x.com" })], new Map());
  assert.equal(r.resuelta, false);
  assert.deepEqual(r.bloqueada_por, ["fantasma@x.com"]);
});

/* ── Hook de diferido SIESA / manifiesto (R4.5) ──────────────────────────── */

test("estadoResolucionParte: despacho suelto (sin grupo) -> resuelta SIN consultas (Machado y legado)", async () => {
  bd.log.length = 0;
  const r = await Priorizacion.estadoResolucionParte({ id: "x", grupo_id: null, destino: "01201" });
  assert.deepEqual(r, { resuelta: true });
  assert.equal(bd.log.length, 0);
});

test("estadoResolucionParte: parte agrupada con renglones en la cola -> no resuelta, con motivo", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"), fila(P1, "2"));
  const r = await Priorizacion.estadoResolucionParte({ id: P1, grupo_id: GRUPO, destino: LLANO });
  assert.equal(r.resuelta, false);
  assert.match(r.motivo, /sin resolver/i);
});

test("estadoResolucionParte: parte agrupada resuelta -> resuelta", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  assert.deepEqual(await Priorizacion.estadoResolucionParte({ id: P1, grupo_id: GRUPO, destino: LLANO }), {
    resuelta: true,
  });
});

test("estadoResolucionParte: bandera apagada -> resuelta (no hay cola que esperar)", async () => {
  bd.tablas.traslados_items.push(fila(P1, "2"));
  configPriorizacion = { ...configPriorizacion, activa: false };
  assert.deepEqual(await Priorizacion.estadoResolucionParte({ id: P1, grupo_id: GRUPO, destino: LLANO }), {
    resuelta: true,
  });
});

test("F3: estadoResolucionParte con la config ilegible en una parte AGRUPADA -> 503 (no falla abierto)", async () => {
  bd.tablas.traslados_items.push(fila(P1, "2"));
  configFalla = true;
  await assert.rejects(Priorizacion.estadoResolucionParte({ id: P1, grupo_id: GRUPO, destino: LLANO }), (e) => {
    assert.equal(e.statusCode, 503);
    assert.equal(e.codigo, "CONFIG_NO_DISPONIBLE");
    return true;
  });
});

test("F3: estadoResolucionParte con la lectura de renglones/sesiones caída en una parte AGRUPADA -> 503", async () => {
  bd.tablas.traslados_items.push(fila(P1, "2"));
  bd.hooks.antesDe = async (tabla) =>
    tabla === "traslados_grupo_sesiones" ? { error: { message: "red caída" } } : undefined;
  await assert.rejects(Priorizacion.estadoResolucionParte({ id: P1, grupo_id: GRUPO, destino: LLANO }), (e) => {
    assert.equal(e.statusCode, 503);
    assert.equal(e.codigo, "RESOLUCION_NO_DISPONIBLE");
    return true;
  });
});

test("F3: con la config ilegible un despacho SIN grupo sigue resuelto y sin consultas", async () => {
  configFalla = true;
  bd.log.length = 0;
  assert.deepEqual(await Priorizacion.estadoResolucionParte({ id: "x", grupo_id: null, destino: LLANO }), {
    resuelta: true,
  });
  assert.equal(bd.log.length, 0);
});

test("estadoResolucionParte: con un id (string) lee la cabecera; id inexistente -> resuelta", async () => {
  bd.tablas.traslados_items.push(fila(P1, "2"));
  assert.equal((await Priorizacion.estadoResolucionParte(P1)).resuelta, false);
  assert.equal((await Priorizacion.estadoResolucionParte("no-existe")).resuelta, true);
});

/* ── Cierre automático ───────────────────────────────────────────────────── */

test("resolverGrupo: cierra SOLO las partes En_recoleccion resueltas, por el punto de cierre", async () => {
  bd.tablas.traslados_items.push(
    contada(P1, "1"), // P1 resuelta
    fila(P2, "2"), // P2 con cola
    fila(P3, "3"), // P3 Creado
  );
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(cierres, [P1]);
  assert.deepEqual(r.cerradas, [P1]);
  assert.deepEqual(r.bloqueadas, []);
});

test("resolverGrupo: parte con activa reteniendo sin tocar NO se cierra", async () => {
  bd.tablas.traslados_items.push(fila(P1, "1", { asignado_a: "ana@x.com" }));
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "activa"));
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(cierres, []);
  assert.deepEqual(r.cerradas, []);
});

test("resolverGrupo: sin tocar de terminada/liberada no impide el cierre", async () => {
  bd.tablas.traslados_items.push(
    fila(P1, "1", { asignado_a: "ana@x.com" }),
    fila(P1, "2", { asignado_a: "luis@x.com" }),
    contada(P1, "3", "luis@x.com"),
  );
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"), sesion("luis@x.com", "liberada"));
  await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(cierres, [P1]);
});

test("resolverGrupo: si el cierre falla (canastillas) la parte queda y se informa BLOQUEADA con el motivo", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = Object.assign(new Error("Cerrá la canastilla 3 antes de finalizar."), {
    statusCode: 409,
    codigo: "CONTENEDORES_ABIERTOS",
  });
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r.cerradas, []);
  assert.deepEqual(r.bloqueadas, [
    { parte_id: P1, motivo: "Cerrá la canastilla 3 antes de finalizar.", codigo: "CONTENEDORES_ABIERTOS" },
  ]);
  assert.equal(bd.tablas.traslados_despachos.find((d) => d.id === P1).estado, "En_recoleccion");
});

test("resolverGrupo: una carrera (otro ya cerró la parte) no se informa como bloqueo", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = Object.assign(new Error("El despacho cambió de estado o de dueño mientras se cerraba"), {
    statusCode: 409,
  });
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r.bloqueadas, []);
});

test("F8: una carrera se reconoce por su CÓDIGO estable, aunque el texto cambie", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  for (const codigo of ["TRANSICION_INVALIDA", "ESTADO_CAMBIADO", "PARTE_YA_TOMADA"]) {
    cierreFalla = Object.assign(new Error("texto cualquiera"), { statusCode: 409, codigo });
    const r = await Priorizacion.resolverGrupo(GRUPO);
    assert.deepEqual(r.bloqueadas, [], codigo);
  }
});

test("F7: resolverGrupo informa `sin_resolver` con el mensaje de las partes con renglones sin dueño conocido", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"), fila(P1, "2", { asignado_a: "fantasma@x.com" }), fila(P2, "3"));
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r.sin_resolver.map((x) => x.parte_id).sort(), [P1, P2]);
  assert.match(r.sin_resolver.find((x) => x.parte_id === P1).mensaje, /fantasma@x\.com/);
});

test("resolverGrupo: sin punto de cierre registrado no lanza y deja las partes como están", async () => {
  Priorizacion.registrarCierreDePartes(null);
  bd.tablas.traslados_items.push(contada(P1, "1"));
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(r.cerradas, []);
});

test("resolverGrupo: una parte sin renglones no se cierra sola", async () => {
  const r = await Priorizacion.resolverGrupo(GRUPO);
  assert.deepEqual(cierres, []);
  assert.deepEqual(r.cerradas, []);
});

/* ── Disparadores: terminar / liberar / forzar / reclamar ────────────────── */

const rpcOk = (nombre, data) => {
  bd.rpcs[nombre] = async () => ({ data, error: null });
};

test("terminarLista evalúa la resolución después y devuelve `resolucion`", async () => {
  rpcOk("traslados_terminar", { sesion: { estado: "terminada" }, sin_tocar: 0, asignados: 1 });
  bd.tablas.traslados_items.push(contada(P1, "1"));
  const r = await Priorizacion.terminarLista(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(cierres, [P1]);
  assert.deepEqual(r.resolucion.cerradas, [P1]);
  assert.equal(r.sin_tocar, 0);
});

test("liberarSesion y forzarCierreSesion evalúan la resolución", async () => {
  rpcOk("traslados_liberar", { sesion: { estado: "liberada" }, a_cola: 0, intercambios: 0, conservados: 1 });
  bd.tablas.traslados_items.push(contada(P1, "1"));
  const a = await Priorizacion.liberarSesion(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(a.resolucion.cerradas, [P1]);

  bd.tablas.traslados_despachos.find((d) => d.id === P1).estado = "En_recoleccion";
  cierres.length = 0;
  const b = await Priorizacion.forzarCierreSesion(GRUPO, { usuario: "ana@x.com", admin: "adm@x.com" });
  assert.deepEqual(b.resolucion.cerradas, [P1]);
});

test("solicitarCola evalúa la resolución después de asignar", async () => {
  rpcOk("traslados_reclamar", {
    sesion: { estado: "activa" },
    cupo: 100,
    en_uso: 0,
    nuevas_unidades: 0,
    nuevos_renglones: 0,
    partes_tocadas: [],
    cola_restante: 0,
  });
  bd.tablas.traslados_items.push(contada(P1, "1"));
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(r.resolucion.cerradas, [P1]);
});

test("un fallo al evaluar la resolución NO tumba la respuesta de terminar (la base ya cambió)", async () => {
  rpcOk("traslados_terminar", { sesion: { estado: "terminada" }, sin_tocar: 1, asignados: 1 });
  bd.hooks.antesDe = async (tabla) =>
    tabla === "traslados_grupo_sesiones" ? { error: { message: "caído" } } : undefined;
  const r = await Priorizacion.terminarLista(GRUPO, { usuario: "ana@x.com" });
  assert.equal(r.sin_tocar, 1);
  assert.deepEqual(r.resolucion, { cerradas: [], bloqueadas: [], error: true });
});

/* ── Vista del admin: resolución por parte ───────────────────────────────── */

test("obtenerGrupo: cada parte viva trae su resolución (esperando / bloqueada por usuario / resuelta con cierre pendiente)", async () => {
  bd.tablas.traslados_items.push(
    fila(P1, "1"), // P1 esperando (cola)
    fila(P2, "2", { asignado_a: "Ana@x.com" }), // P2 bloqueada por Ana
    fila(P3, "3"), // Creado: todo en cola
  );
  bd.tablas.traslados_grupo_sesiones.push(sesion("Ana@x.com", "activa"));
  const v = await GruposService.obtenerGrupo(GRUPO, { resolucion: true });
  const porId = Object.fromEntries(v.partes.map((p) => [p.id, p.resolucion]));
  assert.equal(porId[P1].estado, "esperando");
  assert.equal(porId[P1].en_cola, 1);
  assert.equal(porId[P2].estado, "bloqueada_por_usuario");
  assert.deepEqual(porId[P2].bloqueada_por, ["Ana@x.com"]);
  assert.match(porId[P2].mensaje, /bloqueada por usuario Ana@x\.com/);
  assert.equal(porId[P3].estado, "esperando");
  assert.equal(porId[P1].cierre_pendiente, false);
});

test("obtenerGrupo: parte En_recoleccion ya resuelta = cierre pendiente; si el cierre falló trae el motivo", async () => {
  // La 049 aplicada: el fallo se persiste en la tabla (que manda al leer la vista).
  bd.rpcs.traslados_registrar_fallo_cierre = async ({ p_despacho, p_motivo, p_codigo }) => {
    const t = (bd.tablas.traslados_cierre_fallos ||= []);
    const f = t.find((r) => r.despacho_id === p_despacho);
    if (f) Object.assign(f, { motivo: p_motivo, codigo: p_codigo, intentos: f.intentos + 1, ultima_at: new Date().toISOString() });
    else t.push({ despacho_id: p_despacho, motivo: p_motivo, codigo: p_codigo, intentos: 1, primera_at: new Date().toISOString(), ultima_at: new Date().toISOString() });
    return { data: true, error: null };
  };
  bd.tablas.traslados_items.push(contada(P1, "1"), fila(P2, "2"));
  cierreFalla = Object.assign(new Error("Cerrá la canastilla 3 antes de finalizar."), {
    statusCode: 409,
    codigo: "CONTENEDORES_ABIERTOS",
  });
  await Priorizacion.resolverGrupo(GRUPO);
  const v = await GruposService.obtenerGrupo(GRUPO, { resolucion: true });
  const p1 = v.partes.find((p) => p.id === P1).resolucion;
  assert.equal(p1.estado, "resuelta");
  assert.equal(p1.cierre_pendiente, true);
  assert.equal(p1.bloqueo.codigo, "CONTENEDORES_ABIERTOS");
  assert.match(p1.bloqueo.motivo, /canastilla 3/);
});

test("obtenerGrupo: una parte que ya salió de recolección no trae resolución", async () => {
  bd.tablas.traslados_despachos.find((d) => d.id === P1).estado = "Recolectado";
  bd.tablas.traslados_items.push(contada(P1, "1"));
  const v = await GruposService.obtenerGrupo(GRUPO, { resolucion: true });
  assert.equal(v.partes.find((p) => p.id === P1).resolucion, null);
});

test("obtenerGrupo con usuario no relee los renglones dos veces", async () => {
  bd.tablas.traslados_items.push(fila(P1, "1"));
  bd.log.length = 0;
  await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com", resolucion: true });
  const lecturasItems = bd.log.filter((l) => l.tabla === "traslados_items" && l.op === "select");
  // leerFilasVivas (una vez) + itemsAsignadosA solo si el usuario tiene renglones: acá ninguno.
  assert.equal(lecturasItems.length, 1);
});

test("obtenerGrupo SIN resolucion: las partes no traen la clave y no se leen sesiones (contrato de S3)", async () => {
  bd.tablas.traslados_items.push(fila(P1, "1"));
  bd.log.length = 0;
  const v = await GruposService.obtenerGrupo(GRUPO);
  assert.equal(v.partes.every((p) => !("resolucion" in p)), true);
  assert.equal(bd.log.some((l) => l.tabla === "traslados_grupo_sesiones"), false);
});

/* ── Resumen por despachador (`sesiones`, vista del admin) ───────────────── */

test("resumenSesiones: asignados / contados / pendientes por usuario y por parte, con el estado de su sesión", () => {
  const filas = [
    contada(P1, "1", "Ana@x.com"),
    fila(P1, "2", { asignado_a: "ana@x.com" }),
    fila(P1, "3", { asignado_a: "ana@x.com", cantidad_despachador: 0, motivo: "sin_stock" }),
    fila(P2, "4", { asignado_a: "ana@x.com" }),
    fila(P1, "5", { asignado_a: "luis@x.com", agotado: true }),
    fila(P1, "6"), // en cola: de nadie
  ];
  const sesiones = [
    { usuario: "ana@x.com", estado: "liberada", abierta_at: "2026-11-30T07:00:00Z", cerrada_at: "2026-11-30T07:30:00Z" },
    { usuario: "Ana@x.com", estado: "activa", abierta_at: "2026-11-30T08:00:00Z", cerrada_at: null },
    { usuario: "luis@x.com", estado: "terminada", abierta_at: "2026-11-30T08:00:00Z", cerrada_at: "2026-11-30T09:00:00Z" },
    { usuario: "zoe@x.com", estado: "activa", abierta_at: "2026-11-30T08:30:00Z", cerrada_at: null },
  ];
  const r = Resolucion.resumenSesiones(sesiones, filas);
  assert.deepEqual(r.grupo, [
    { usuario: "Ana@x.com", estado: "activa", asignados: 4, contados: 2, pendientes: 2, actualizado_at: "2026-11-30T08:00:00Z" },
    { usuario: "zoe@x.com", estado: "activa", asignados: 0, contados: 0, pendientes: 0, actualizado_at: "2026-11-30T08:30:00Z" },
    { usuario: "luis@x.com", estado: "terminada", asignados: 1, contados: 1, pendientes: 0, actualizado_at: "2026-11-30T09:00:00Z" },
  ]);
  assert.deepEqual(r.porParte.get(P1).map((u) => [u.usuario, u.asignados, u.contados, u.pendientes]), [
    ["Ana@x.com", 3, 2, 1],
    ["luis@x.com", 1, 1, 0],
  ]);
  assert.deepEqual(r.porParte.get(P2).map((u) => [u.usuario, u.asignados, u.pendientes]), [["Ana@x.com", 1, 1]]);
});

test("resumenSesiones: un dueño sin sesión conocida aparece con estado null", () => {
  const r = Resolucion.resumenSesiones([], [fila(P1, "1", { asignado_a: "fantasma@x.com" })]);
  assert.deepEqual(r.grupo, [
    { usuario: "fantasma@x.com", estado: null, asignados: 1, contados: 0, pendientes: 1, actualizado_at: null },
  ]);
});

test("obtenerGrupo con `sesiones`: trae sesiones del grupo y de cada parte con UNA lectura de renglones y UNA de sesiones", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1", "ana@x.com"), fila(P1, "2", { asignado_a: "ana@x.com" }), fila(P2, "3", { asignado_a: "luis@x.com" }));
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "activa"), sesion("luis@x.com", "terminada"));
  const lecturas = [];
  const desde = bd.supabase.from.bind(bd.supabase);
  const antes = bd.supabase.from;
  bd.supabase.from = (t) => {
    lecturas.push(t);
    return desde(t);
  };
  let v;
  try {
    v = await GruposService.obtenerGrupo(GRUPO, { sesiones: true });
  } finally {
    bd.supabase.from = antes;
  }
  assert.equal(lecturas.filter((t) => t === "traslados_items").length, 1);
  assert.equal(lecturas.filter((t) => t === "traslados_grupo_sesiones").length, 1);
  assert.deepEqual(v.sesiones.map((s) => [s.usuario, s.estado, s.asignados, s.contados, s.pendientes]), [
    ["ana@x.com", "activa", 2, 1, 1],
    ["luis@x.com", "terminada", 1, 0, 1],
  ]);
  const p1 = v.partes.find((p) => p.id === P1);
  assert.deepEqual(p1.sesiones.map((s) => s.usuario), ["ana@x.com"]);
  assert.equal(p1.resolucion, undefined, "sin `resolucion` no se agrega la resolución");
  assert.deepEqual(v.partes.find((p) => p.id === P3).sesiones, []);
});

test("obtenerGrupo sin `sesiones` (callers actuales): la respuesta no cambia y no lee de más", async () => {
  bd.tablas.traslados_items.push(fila(P1, "1", { asignado_a: "ana@x.com" }));
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "activa"));
  const base = await GruposService.obtenerGrupo(GRUPO, {});
  assert.equal("sesiones" in base, false);
  assert.equal(base.partes.every((p) => !("sesiones" in p)), true);
  const conRes = await GruposService.obtenerGrupo(GRUPO, { resolucion: true });
  assert.equal("sesiones" in conRes, false);
  assert.equal(conRes.partes.every((p) => !("sesiones" in p)), true);
});
