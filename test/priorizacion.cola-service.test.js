import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Servicios de la cola por usuario (S4b.1): solicitar (+40), terminar, liberar,
   forzar-cierre y la vista del usuario en `GET /grupos/:id?usuario=`.

   Todo detrás de la bandera `priorizacion.activa` y Llano (R1.2, R5.x). Las funciones PG
   se simulan con `bd.rpcs`; sus reglas de asignación se prueban en SQL (047_cola_checks).
   ============================================================================= */

const LLANO = "00401";
const MACHADO = "01201";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const GRUPO_MACHADO = "c0000000-0000-4000-8000-000000000002";
const P1 = "p0000000-0000-4000-8000-000000000001"; // En_recoleccion
const P2 = "p0000000-0000-4000-8000-000000000002"; // Creado
const P3 = "p0000000-0000-4000-8000-000000000003"; // Recolectado (no viva)

let bd;
let configPriorizacion;
let configFalla;
let Priorizacion;
let GruposService;
let DespachoModel;
let Cola;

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
  DespachoModel = await import("../src/models/Despacho.model.js");
  Cola = await import("../src/models/Cola.model.js");
});

const items = () => bd.tablas.traslados_items;
const rpcs = (n) => bd.log.filter((l) => l.rpc === n);
const despacho = (id) => bd.tablas.traslados_despachos.find((d) => d.id === id);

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
    cantidad_despachador: null,
    motivo: null,
    agotado: false,
    asignado_a: null,
    ...over,
  };
}

beforeEach(() => {
  n = 0;
  configFalla = false;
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
  bd.tablas.traslados_grupos.push(
    { id: GRUPO, flujo: "llano", origen: "00301", destino: LLANO, estado: "abierto", created_at: "2026-11-30T08:00:00Z" },
    { id: GRUPO_MACHADO, flujo: "machado", origen: "00301", destino: MACHADO, estado: "abierto", created_at: "2026-11-30T08:00:00Z" },
  );
  const parte = (id, estado, over = {}) => ({
    id,
    grupo_id: GRUPO,
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    estado,
    inactivo: false,
    despachador_id: null,
    publicado_at: `2026-11-30T0${id.endsWith("1") ? 8 : id.endsWith("2") ? 9 : 7}:00:00Z`,
    ...over,
  });
  bd.tablas.traslados_despachos.push(
    parte(P1, "En_recoleccion"),
    parte(P2, "Creado"),
    parte(P3, "Recolectado"),
  );
});

async function rechaza(promesa, status, codigo) {
  await assert.rejects(promesa, (e) => {
    assert.equal(e.statusCode, status, e.message);
    if (codigo) assert.equal(e.codigo, codigo);
    return true;
  });
}

const respuestaReclamar = (over = {}) => ({
  sesion: { id: "s1", usuario: "Ana@x.com", estado: "activa", cupo: 100 },
  cupo: 100,
  en_uso: 2,
  nuevas_unidades: 2,
  nuevos_renglones: 2,
  partes_tocadas: [P1, P2],
  cola_restante: 7,
  ...over,
});

/* ── Compuerta: bandera + Llano ──────────────────────────────────────────── */

test("bandera apagada: solicitar/terminar/liberar/forzar -> 409 PRIORIZACION_INACTIVA y no llaman a la base", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana" }), 409, "PRIORIZACION_INACTIVA");
  await rechaza(Priorizacion.terminarLista(GRUPO, { usuario: "ana" }), 409, "PRIORIZACION_INACTIVA");
  await rechaza(Priorizacion.liberarSesion(GRUPO, { usuario: "ana" }), 409, "PRIORIZACION_INACTIVA");
  await rechaza(
    Priorizacion.forzarCierreSesion(GRUPO, { usuario: "ana", admin: "adm" }),
    409,
    "PRIORIZACION_INACTIVA",
  );
  assert.equal(bd.log.filter((l) => l.rpc).length, 0);
});

test("grupo de Machado (sin la capacidad): 409 PRIORIZACION_INACTIVA aunque la bandera esté encendida", async () => {
  await rechaza(
    Priorizacion.solicitarCola(GRUPO_MACHADO, { usuario: "ana" }),
    409,
    "PRIORIZACION_INACTIVA",
  );
  assert.equal(bd.log.filter((l) => l.rpc).length, 0);
});

test("grupo inexistente -> 404; grupo cerrado -> 409 GRUPO_CERRADO sin llamar a la función", async () => {
  await rechaza(Priorizacion.solicitarCola("c0000000-0000-4000-8000-0000000000ff", { usuario: "ana" }), 404);
  bd.tablas.traslados_grupos.find((g) => g.id === GRUPO).estado = "cerrado";
  await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana" }), 409, "GRUPO_CERRADO");
  assert.equal(rpcs("traslados_reclamar").length, 0);
});

test("usuario vacío o en blanco -> 400 USUARIO_VACIO", async () => {
  for (const usuario of [undefined, "", "   "]) {
    await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario }), 400, "USUARIO_VACIO");
    await rechaza(Priorizacion.terminarLista(GRUPO, { usuario }), 400, "USUARIO_VACIO");
    await rechaza(Priorizacion.liberarSesion(GRUPO, { usuario }), 400, "USUARIO_VACIO");
  }
  assert.equal(bd.log.filter((l) => l.rpc).length, 0);
});

/* ── solicitar ───────────────────────────────────────────────────────────── */

test("solicitar: los cupos salen de la config (no del cliente) y extra solo suma con extra=true", async () => {
  items().push(fila(P1, "Q9")); // algo libre en la cola (si no, +40 daria COLA_VACIA)
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  await Priorizacion.solicitarCola(GRUPO, { usuario: " Ana@x.com " });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "Ana@x.com", extra: true });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "Ana@x.com", extra: "yes" });
  const args = rpcs("traslados_reclamar").map((l) => l.args);
  assert.deepEqual(args[0], {
    p_grupo: GRUPO,
    p_usuario: "Ana@x.com",
    p_cupo_inicial: 100,
    p_cupo_extra: 30,
    p_extra: false,
  });
  assert.equal(args[1].p_extra, true);
  assert.equal(args[2].p_extra, false, "solo el booleano true cuenta");
});

test("solicitar: pasa Creado -> En_recoleccion en cada parte tocada, sin dueño de despacho", async () => {
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "Ana@x.com" });
  assert.equal(despacho(P2).estado, "En_recoleccion");
  assert.ok(despacho(P2).recoleccion_iniciada_at, "estampa el hito de inicio");
  assert.equal(despacho(P2).despachador_id, null, "una parte agrupada no tiene dueño único");
  assert.equal(despacho(P1).estado, "En_recoleccion", "la que ya estaba en recolección no cambia");
  assert.equal(despacho(P1).recoleccion_iniciada_at, undefined, "no se re-estampa el hito");
  assert.deepEqual(r.partes_sin_iniciar, []);
  assert.equal(r.cola_restante, 7);
  assert.equal(r.nuevas_unidades, 2);
  assert.equal(r.sesion.usuario, "Ana@x.com");
});

test("solicitar sin nada nuevo (cola vacía): 200 con lista vacía, no toca partes", async () => {
  bd.rpcs.traslados_reclamar = async () => ({
    data: respuestaReclamar({ nuevas_unidades: 0, nuevos_renglones: 0, partes_tocadas: [], cola_restante: 0 }),
    error: null,
  });
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana" });
  assert.equal(r.nuevos_renglones, 0);
  assert.equal(despacho(P2).estado, "Creado");
});

test("solicitar: si una parte no se puede iniciar (inactiva) se informa en partes_sin_iniciar y no se pierde la asignación", async () => {
  despacho(P2).inactivo = true;
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana" });
  assert.deepEqual(r.partes_sin_iniciar, [P2]);
  assert.equal(despacho(P2).estado, "Creado");
});

test("solicitar: el error de negocio de la función PG se propaga con su código (terminada -> 409)", async () => {
  bd.rpcs.traslados_reclamar = async () => ({
    data: null,
    error: { code: "P0001", message: "TRASLADOS_SESION_TERMINADA" },
  });
  await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana" }), 409, "SESION_TERMINADA");
});

/* ── terminar / liberar / forzar ─────────────────────────────────────────── */

test("terminar: devuelve el resumen de la función", async () => {
  bd.rpcs.traslados_terminar = async () => ({
    data: { sesion: { estado: "terminada" }, sin_tocar: 4, asignados: 9 },
    error: null,
  });
  const r = await Priorizacion.terminarLista(GRUPO, { usuario: "Ana@x.com" });
  assert.equal(r.sin_tocar, 4);
  assert.deepEqual(rpcs("traslados_terminar")[0].args, { p_grupo: GRUPO, p_usuario: "Ana@x.com" });
});

test("liberar (jornada): motivo 'jornada' y sin forzado_por", async () => {
  bd.rpcs.traslados_liberar = async () => ({
    data: { sesion: { estado: "liberada" }, a_cola: 3, intercambios: 1, conservados: 2 },
    error: null,
  });
  const r = await Priorizacion.liberarSesion(GRUPO, { usuario: "Ana@x.com" });
  assert.equal(r.a_cola, 3);
  assert.deepEqual(rpcs("traslados_liberar")[0].args, {
    p_grupo: GRUPO,
    p_usuario: "Ana@x.com",
    p_motivo: "jornada",
    p_forzado_por: null,
  });
});

test("forzar cierre: motivo 'forzado' con el admin; sin admin -> 400 ADMIN_REQUERIDO", async () => {
  bd.rpcs.traslados_liberar = async () => ({ data: { sesion: null, a_cola: 0 }, error: null });
  await Priorizacion.forzarCierreSesion(GRUPO, { usuario: "ana@x.com", admin: "adm@x.com" });
  assert.deepEqual(rpcs("traslados_liberar")[0].args, {
    p_grupo: GRUPO,
    p_usuario: "ana@x.com",
    p_motivo: "forzado",
    p_forzado_por: "adm@x.com",
  });
  await rechaza(Priorizacion.forzarCierreSesion(GRUPO, { usuario: "ana" }), 400, "ADMIN_REQUERIDO");
  await rechaza(Priorizacion.forzarCierreSesion(GRUPO, { usuario: "ana", admin: "  " }), 400, "ADMIN_REQUERIDO");
  assert.equal(rpcs("traslados_liberar").length, 1);
});

/* ── Vista del usuario ───────────────────────────────────────────────────── */

function sembrarVista() {
  const t = items();
  // Ana (grafías distintas) tiene 3 productos vivos: A1 (2 filas, una contada), A2, A3 (en P2).
  t.push(
    fila(P1, "A1", { asignado_a: "Ana@x.com", bucket: 2, consumo_destino: 9, cantidad_despachador: 3 }),
    fila(P1, "A1", { asignado_a: "Ana@x.com", bucket: 2, consumo_destino: 9 }),
    fila(P1, "A2", { asignado_a: "ana@X.com", bucket: 1, consumo_destino: 5 }),
    fila(P2, "A3", { asignado_a: "Ana@x.com", bucket: 1, consumo_destino: 8 }),
    // De otra persona.
    fila(P1, "B1", { asignado_a: "beto@x.com" }),
    // Cola libre: 2 productos (Q1 con dos presentaciones) y 1 unidad con una fila tocada (no libre).
    fila(P1, "Q1"),
    fila(P1, "Q1"),
    fila(P2, "Q2"),
    fila(P1, "Z1", { cantidad_despachador: 2 }),
    fila(P1, "Z1"),
    // Parte que ya no está viva: no cuenta ni se muestra.
    fila(P3, "V1", { asignado_a: "Ana@x.com" }),
    fila(P3, "V2"),
  );
  bd.tablas.traslados_grupo_sesiones.push({
    id: "s1",
    grupo_id: GRUPO,
    usuario: "Ana@x.com",
    estado: "activa",
    cupo: 100,
    abierta_at: "2026-11-30T09:00:00Z",
  });
}

test("vista del usuario: solo sus renglones (sin distinguir mayúsculas), ordenados por prioridad, de partes vivas", async () => {
  sembrarVista();
  const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "ANA@x.com" });
  assert.deepEqual(
    v.items.map((i) => `${i.codigo_item}:${i.despacho_id === P1 ? "p1" : "p2"}`),
    ["A3:p2", "A2:p1", "A1:p1", "A1:p1"],
  );
  assert.ok(v.items.every((i) => i.asignado_a.toLowerCase() === "ana@x.com"));
  assert.ok(v.items.every((i) => i.descripcion), "filas completas (no solo ids)");
  assert.deepEqual(v.sesion, { estado: "activa", cupo: 100, asignados: 3, pendientes: 3 });
  // Q1 y Q2 son libres; Z1 tiene una fila tocada: la unidad no se reclama.
  assert.deepEqual(v.cola, { restantes: 2, compartibles: 0 });
  assert.ok(v.grupo && v.partes && v.resumen, "conserva el contrato de S3");
});

test("vista: 'mi lista' sigue el orden estricto (bucket, consumo DESC, código natural), sin importar la categoría", async () => {
  const t = items();
  const mia = (codigo, extra) => fila(P1, codigo, { asignado_a: "ana@x.com", ...extra });
  t.push(
    mia("M10", { bucket: 3, consumo_destino: 4, grupo: "CAT-Y" }),
    mia("M2", { bucket: 3, consumo_destino: 4, grupo: "CAT-X" }),
    mia("N1", { bucket: null, consumo_destino: 1000, grupo: "CAT-X" }),
    mia("H1", { bucket: 6, consumo_destino: 500, grupo: "CAT-X" }),
    mia("U1", { bucket: 1, consumo_destino: 1, grupo: "CAT-Z" }),
    mia("C9", { bucket: 3, consumo_destino: 40, grupo: "CAT-Z" }),
  );
  bd.tablas.traslados_grupo_sesiones.push({
    id: "s9", grupo_id: GRUPO, usuario: "ana@x.com", estado: "activa", cupo: 100, abierta_at: "2026-11-30T09:00:00Z",
  });
  const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(v.items.map((i) => i.codigo_item), ["U1", "C9", "M2", "M10", "H1", "N1"]);
});

test("vista: 'pendientes' cuenta unidades con algo sin tocar; una unidad toda contada no es pendiente", async () => {
  sembrarVista();
  // A2 queda contado completo.
  items().find((i) => i.codigo_item === "A2").cantidad_despachador = 4;
  const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.equal(v.sesion.asignados, 3);
  assert.equal(v.sesion.pendientes, 2);
});

test("vista: usuario sin sesión -> estado null, cupo inicial de la config, nada asignado", async () => {
  sembrarVista();
  const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "nuevo@x.com" });
  assert.deepEqual(v.items, []);
  assert.deepEqual(v.sesion, { estado: null, cupo: 100, asignados: 0, pendientes: 0 });
  assert.deepEqual(v.cola, { restantes: 2, compartibles: 0 });
});

test("vista: sesión terminada/liberada se refleja en el estado", async () => {
  sembrarVista();
  bd.tablas.traslados_grupo_sesiones[0].estado = "terminada";
  const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.equal(v.sesion.estado, "terminada");
});

test("vista SIN usuario: contrato de S3 intacto (sin items/sesion/cola ni lecturas de la cola)", async () => {
  sembrarVista();
  bd.log.length = 0;
  const v = await GruposService.obtenerGrupo(GRUPO);
  assert.deepEqual(Object.keys(v).sort(), ["grupo", "partes", "resumen"]);
  assert.equal(
    bd.log.some((l) => l.tabla === "traslados_grupo_sesiones"),
    false,
  );
});

test("vista: PARIDAD con esMovibleAParte2 — lo 'sin tocar' de la cola es exactamente ese predicado", async () => {
  // Matriz de estados de un renglón. Cada uno es su propio producto libre; la cola
  // debe contar exactamente los que `esMovibleAParte2` llama movibles.
  const casos = [
    { cantidad_despachador: null, motivo: null, agotado: false },
    { cantidad_despachador: 0, motivo: null, agotado: false },
    { cantidad_despachador: 0, motivo: "sin_stock", agotado: false },
    { cantidad_despachador: 0, motivo: null, agotado: true },
    { cantidad_despachador: 3, motivo: null, agotado: false },
    { cantidad_despachador: null, motivo: "inventario_inflado", agotado: false },
    { cantidad_despachador: null, motivo: null, agotado: true },
    { cantidad_despachador: "0", motivo: null, agotado: false },
    { cantidad_despachador: 0.5, motivo: null, agotado: false },
  ];
  casos.forEach((c, i) => items().push(fila(P1, `M${i}`, c)));
  const esperado = casos.filter((c) => DespachoModel.esMovibleAParte2(c)).length;
  const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "nadie@x.com" });
  assert.equal(v.cola.restantes, esperado);
  assert.ok(esperado > 0 && esperado < casos.length);
});

test("vista: bandera apagada sigue dando 404 (el grupo no se expone)", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(GruposService.obtenerGrupo(GRUPO, { usuario: "ana" }), 404);
});

/* ── exigeAsignacion: cuándo rige el candado por asignación ──────────────── */

test("exigeAsignacion: solo con capacidad 047 + bandera + Llano + parte agrupada (grupo_id viene del despacho)", async () => {
  const previo = DespachoModel.capacidades.asignacion;
  try {
    const agrupada = { id: P1, destino: LLANO, grupo_id: GRUPO };
    const sinGrupo = { id: P1, destino: LLANO, grupo_id: null };

    DespachoModel.capacidades.asignacion = true;
    assert.equal(await Priorizacion.exigeAsignacion(agrupada), true);
    assert.equal(await Priorizacion.exigeAsignacion(sinGrupo), false, "no agrupada: legado");
    assert.equal(await Priorizacion.exigeAsignacion({ ...agrupada, destino: MACHADO }), false, "Machado");

    configPriorizacion = { ...configPriorizacion, activa: false };
    assert.equal(await Priorizacion.exigeAsignacion(agrupada), false, "bandera apagada");

    configPriorizacion = { ...configPriorizacion, activa: true };
    DespachoModel.capacidades.asignacion = false;
    assert.equal(await Priorizacion.exigeAsignacion(agrupada), false, "047 sin aplicar");
  } finally {
    DespachoModel.capacidades.asignacion = previo;
  }
});

test("exigeAsignacion: sin consultas extra — Machado y despacho suelto no leen nada (ni config)", async () => {
  configFalla = true; // si leyera la config, fallaría
  bd.log.length = 0;
  assert.equal(await Priorizacion.exigeAsignacion({ id: P1, destino: MACHADO, grupo_id: GRUPO }), false);
  assert.equal(await Priorizacion.exigeAsignacion({ id: P1, destino: LLANO, grupo_id: null }), false);
  assert.equal(bd.log.length, 0);
});

test("exigeAsignacion FAIL-CLOSED: parte agrupada + error leyendo la config -> 503 CONFIG_NO_DISPONIBLE (nunca false)", async () => {
  configFalla = true;
  await rechaza(
    Priorizacion.exigeAsignacion({ id: P1, destino: LLANO, grupo_id: GRUPO }),
    503,
    "CONFIG_NO_DISPONIBLE",
  );
});

test("endpoints de la cola: error de config -> 503 CONFIG_NO_DISPONIBLE (no 409 de bandera apagada)", async () => {
  configFalla = true;
  await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana" }), 503, "CONFIG_NO_DISPONIBLE");
  await rechaza(Priorizacion.terminarLista(GRUPO, { usuario: "ana" }), 503, "CONFIG_NO_DISPONIBLE");
  await rechaza(Priorizacion.liberarSesion(GRUPO, { usuario: "ana" }), 503, "CONFIG_NO_DISPONIBLE");
  await rechaza(
    Priorizacion.forzarCierreSesion(GRUPO, { usuario: "ana", admin: "adm" }),
    503,
    "CONFIG_NO_DISPONIBLE",
  );
  assert.equal(bd.log.filter((l) => l.rpc).length, 0);
});

test("publicar sigue FAIL-SAFE: contextoPriorizacion (no estricto) trata el error de config como bandera apagada", async () => {
  configFalla = true;
  assert.equal(await Priorizacion.contextoPriorizacion(LLANO), null);
});

/* ── Fix round: parte atascada en Creado ─────────────────────────────────── */

test("solicitar cura una parte atascada: si el inicio falló, el siguiente solicitar (0 nuevos) la inicia", async () => {
  items().push(fila(P2, "A3", { asignado_a: "Ana@x.com" }));
  despacho(P2).inactivo = true; // el primer inicio falla
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar({ partes_tocadas: [P2] }), error: null });
  const r1 = await Priorizacion.solicitarCola(GRUPO, { usuario: "Ana@x.com" });
  assert.deepEqual(r1.partes_sin_iniciar, [P2]);
  assert.equal(despacho(P2).estado, "Creado");

  despacho(P2).inactivo = false;
  bd.rpcs.traslados_reclamar = async () => ({
    data: respuestaReclamar({ nuevas_unidades: 0, nuevos_renglones: 0, partes_tocadas: [], cola_restante: 0 }),
    error: null,
  });
  const r2 = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@X.com" });
  assert.deepEqual(r2.partes_sin_iniciar, []);
  assert.equal(despacho(P2).estado, "En_recoleccion");
});

test("solicitar NO inicia una parte Creado donde el usuario no tiene renglones", async () => {
  items().push(fila(P2, "A3", { asignado_a: "beto@x.com" }));
  bd.rpcs.traslados_reclamar = async () => ({
    data: respuestaReclamar({ partes_tocadas: [], nuevas_unidades: 0, nuevos_renglones: 0 }),
    error: null,
  });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(despacho(P2).estado, "Creado");
});

/* ── Fix round: +40 acotado ──────────────────────────────────────────────── */

test("+40 con unidades pendientes -> 409 CUPO_DISPONIBLE y NO se llama a la función (doble toque seguro)", async () => {
  sembrarVista(); // Ana tiene 3 unidades, las 3 con algo sin tocar
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  await rechaza(
    Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true }),
    409,
    "CUPO_DISPONIBLE",
  );
  assert.equal(rpcs("traslados_reclamar").length, 0);
  // Sin extra (pedir lo que le falta del cupo inicial) sigue permitido.
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(rpcs("traslados_reclamar").length, 1);
});

test("+40 con todo contado (0 pendientes) pasa extra a la función", async () => {
  sembrarVista();
  for (const it of items()) if (String(it.asignado_a).toLowerCase() === "ana@x.com") it.cantidad_despachador = 3;
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true });
  assert.equal(rpcs("traslados_reclamar")[0].args.p_extra, true);
});

/* ── Ultima ronda (re-revision de S4b-1) ─────────────────────────────────── */

test("S1: +40 con la cola vacia -> 409 COLA_VACIA y sin llamar a la funcion", async () => {
  // Ana lo tiene todo contado y no queda nada libre.
  items().push(fila(P1, "A1", { asignado_a: "ana@x.com", cantidad_despachador: 2 }));
  bd.tablas.traslados_grupo_sesiones.push({
    id: "s1", grupo_id: GRUPO, usuario: "ana@x.com", estado: "activa", abierta_at: "2026-11-30T08:00:00Z",
  });
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true }), 409, "COLA_VACIA");
  assert.equal(rpcs("traslados_reclamar").length, 0);
});

test("S3: si la lectura de curacion falla DESPUES del RPC, no es 500: 200 y se intenta iniciar las tocadas", async () => {
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar({ partes_tocadas: [P2] }), error: null });
  let rpcHecho = false;
  const original = bd.rpcs.traslados_reclamar;
  bd.rpcs.traslados_reclamar = async (a) => ((rpcHecho = true), original(a));
  bd.hooks.antesDe = (tabla, op) => {
    if (rpcHecho && tabla === "traslados_despachos" && op === "select") return { error: { message: "boom" } };
  };
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(despacho(P2).estado, "En_recoleccion");
  assert.deepEqual(r.partes_sin_iniciar, []);
});

test("S3: si ademas el inicio falla, las partes tocadas salen en partes_sin_iniciar (200)", async () => {
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar({ partes_tocadas: [P2] }), error: null });
  despacho(P2).inactivo = true;
  bd.hooks.antesDe = (tabla, op) => {
    if (tabla === "traslados_despachos" && op === "select") return { error: { message: "boom" } };
  };
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(r.partes_sin_iniciar, [P2]);
});

test("S4: GET del grupo con ?usuario= y config ilegible -> 503 CONFIG_NO_DISPONIBLE; sin usuario sigue 404", async () => {
  configFalla = true;
  await rechaza(GruposService.obtenerGrupo(GRUPO, { usuario: "ana" }), 503, "CONFIG_NO_DISPONIBLE");
  await rechaza(GruposService.obtenerGrupo(GRUPO), 404);
});

/* ── 049 (S1a): +40 atómico por traslados_reclamar_extra ─────────────────── */

function sembrarTodoContadoConCola() {
  sembrarVista();
  for (const it of items()) if (String(it.asignado_a).toLowerCase() === "ana@x.com") it.cantidad_despachador = 3;
}

test("+40 usa traslados_reclamar_extra (sin p_extra) y NO llama a traslados_reclamar", async () => {
  sembrarTodoContadoConCola();
  bd.rpcs.traslados_reclamar_extra = async () => ({ data: respuestaReclamar(), error: null });
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: " ana@x.com ", extra: true });
  assert.equal(rpcs("traslados_reclamar_extra").length, 1);
  assert.equal(rpcs("traslados_reclamar").length, 0);
  assert.deepEqual(rpcs("traslados_reclamar_extra")[0].args, {
    p_grupo: GRUPO,
    p_usuario: "ana@x.com",
    p_cupo_inicial: 100,
    p_cupo_extra: 30,
  });
  assert.equal(r.cola_restante, 7);
  assert.deepEqual(r.partes_sin_iniciar, []);
});

test("+40 con pendientes: el pre-check de JS corta ANTES de la función (sin RPC)", async () => {
  sembrarVista();
  bd.rpcs.traslados_reclamar_extra = async () => ({ data: respuestaReclamar(), error: null });
  await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true }), 409, "CUPO_DISPONIBLE");
  assert.equal(rpcs("traslados_reclamar_extra").length, 0);
});

test("+40 con la función ausente (049 sin aplicar): cae a reclamar({extra:true}) y avisa que la ventana sigue abierta", async () => {
  sembrarTodoContadoConCola();
  Cola.reiniciarAvisosSoloPruebas();
  const avisos = [];
  mock.method(console, "warn", (...a) => avisos.push(a.join(" ")));
  try {
    bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
    const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true });
    assert.equal(rpcs("traslados_reclamar_extra").length, 1);
    assert.equal(rpcs("traslados_reclamar").length, 1);
    assert.equal(rpcs("traslados_reclamar")[0].args.p_extra, true);
    assert.equal(r.nuevas_unidades, 2);
    const aviso = avisos.find((a) => a.includes("traslados_reclamar_extra"));
    assert.ok(aviso, "avisa nombrando la función");
    assert.match(aviso, /ventana de carrera/i);
  } finally {
    mock.restoreAll();
  }
});

test("+40: los 409 de negocio de la función propagan tal cual (sin fallback)", async () => {
  sembrarTodoContadoConCola();
  for (const [token, codigo] of [
    ["TRASLADOS_CUPO_DISPONIBLE", "CUPO_DISPONIBLE"],
    ["TRASLADOS_COLA_VACIA", "COLA_VACIA"],
  ]) {
    bd.rpcs.traslados_reclamar_extra = async () => ({ data: null, error: { code: "P0001", message: token } });
    bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
    await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true }), 409, codigo);
  }
  assert.equal(rpcs("traslados_reclamar").length, 0);
});

test("+40: la cola se vacía entre el pre-check y la concesión -> 409 COLA_VACIA (el front muestra su propio texto por el código)", async () => {
  sembrarTodoContadoConCola();
  bd.rpcs.traslados_reclamar_extra = async () => ({ data: null, error: { code: "P0001", message: "TRASLADOS_COLA_VACIA" } });
  await assert.rejects(Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true }), (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.codigo, "COLA_VACIA");
    // El texto del backend es el mismo que el pre-check de JS; el front traduce por `codigo`
    // a "No quedan renglones en la cola por ahora." (colaPriorizacion.js, G1.7).
    assert.equal(e.message, "No quedan productos en la cola.");
    return true;
  });
});


test("sin extra: usa traslados_reclamar como siempre (cero llamadas a la función nueva)", async () => {
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(rpcs("traslados_reclamar_extra").length, 0);
  assert.equal(rpcs("traslados_reclamar").length, 1);
});

test("bandera apagada y Machado con extra: ninguna llamada ni lectura de la cola (GX.2)", async () => {
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana", extra: true }), 409, "PRIORIZACION_INACTIVA");
  configPriorizacion = { ...configPriorizacion, activa: true };
  await rechaza(Priorizacion.solicitarCola(GRUPO_MACHADO, { usuario: "ana", extra: true }), 409, "PRIORIZACION_INACTIVA");
  assert.equal(bd.log.filter((l) => l.rpc).length, 0);
  assert.equal(bd.log.filter((l) => l.tabla === "traslados_items").length, 0);
});

/* ── F2 (G1.5): sin sesión activa el +40 no pasa por las guardas de JS ────── */

test("F2: +40 SIN sesión activa salta el pre-check (aunque haya pendientes) y manda la función SQL", async () => {
  sembrarVista(); // Ana tiene pendientes...
  bd.tablas.traslados_grupo_sesiones.length = 0; // ...pero no hay sesión activa suya
  bd.rpcs.traslados_reclamar_extra = async () => ({ data: respuestaReclamar(), error: null });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true });
  assert.equal(rpcs("traslados_reclamar_extra").length, 1);
});

test("F2: +40 de quien ya terminó su lista llega a SQL y recibe SESION_TERMINADA (no CUPO_DISPONIBLE)", async () => {
  sembrarVista();
  bd.tablas.traslados_grupo_sesiones.length = 0;
  bd.tablas.traslados_grupo_sesiones.push({
    id: "s-term", grupo_id: GRUPO, usuario: "Ana@x.com", estado: "terminada", abierta_at: "2026-11-30T08:00:00Z",
  });
  bd.rpcs.traslados_reclamar_extra = async () => ({
    data: null,
    error: { code: "P0001", message: "TRASLADOS_SESION_TERMINADA" },
  });
  await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true }), 409, "SESION_TERMINADA");
  assert.equal(rpcs("traslados_reclamar_extra").length, 1);
});

test("F2: +40 sin sesión y sin función (049 ausente) cae a reclamar y también deja decidir a la 047", async () => {
  sembrarVista();
  bd.tablas.traslados_grupo_sesiones.length = 0;
  bd.rpcs.traslados_reclamar = async () => ({
    data: null,
    error: { code: "P0001", message: "TRASLADOS_SESION_TERMINADA" },
  });
  await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true }), 409, "SESION_TERMINADA");
  assert.equal(rpcs("traslados_reclamar")[0].args.p_extra, true);
});

/* ── Repartir con un compañero (053) ─────────────────────────────────────── */

const SES = (usuario, estado = "activa") => ({
  id: `s-${usuario}`, grupo_id: GRUPO, usuario, estado, cupo: 40, abierta_at: "2026-11-30T08:00:00Z",
});
const loteDe = (usuario, k, prefijo = "B") => {
  for (let i = 1; i <= k; i += 1) items().push(fila(P1, `${prefijo}${i}`, { asignado_a: usuario }));
};
const repartido = (over = {}) =>
  respuestaReclamar({ nuevas_unidades: 12, nuevos_renglones: 12, partes_tocadas: [P1], cola_restante: 0, robados: 12, donante: "beto@x.com", ...over });

test("053 pedir con la cola vacía: reparte con el compañero y devuelve robados", async () => {
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar({ nuevas_unidades: 0, nuevos_renglones: 0, partes_tocadas: [], cola_restante: 0 }), error: null });
  bd.rpcs.traslados_repartir = async () => ({ data: repartido(), error: null });
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(r.robados, 12);
  assert.equal(r.donante, "beto@x.com");
  assert.deepEqual(rpcs("traslados_repartir")[0].args, {
    p_grupo: GRUPO, p_usuario: "ana@x.com", p_cupo_inicial: 100, p_tanda: 30, p_minimo: Priorizacion.MINIMO_REPARTO,
  });
});

test("053 con cola libre NO se llama a repartir (la cola manda)", async () => {
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  bd.rpcs.traslados_repartir = async () => ({ data: repartido(), error: null });
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(rpcs("traslados_repartir").length, 0);
  assert.equal(r.robados, undefined);
});

test("053 +40 con la cola vacía reparte en vez de rechazar; sin nada que repartir sigue siendo COLA_VACIA", async () => {
  items().push(fila(P1, "A1", { asignado_a: "ana@x.com", cantidad_despachador: 2 }));
  bd.tablas.traslados_grupo_sesiones.push(SES("ana@x.com"));
  bd.rpcs.traslados_repartir = async () => ({ data: repartido(), error: null });
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true });
  assert.equal(r.robados, 12);
  assert.equal(rpcs("traslados_reclamar_extra").length, 0, "con la cola vacía no se suma cupo");

  bd.rpcs.traslados_repartir = async () => ({ data: repartido({ robados: 0, nuevas_unidades: 0, donante: null }), error: null });
  await rechaza(Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true }), 409, "COLA_VACIA");
});

test("053 la cola se vacía entre el pre-check y el lock: COLA_VACIA de la 049 pasa a repartir", async () => {
  sembrarTodoContadoConCola();
  bd.rpcs.traslados_reclamar_extra = async () => ({ data: null, error: { code: "P0001", message: "TRASLADOS_COLA_VACIA" } });
  bd.rpcs.traslados_repartir = async () => ({ data: repartido(), error: null });
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true });
  assert.equal(r.robados, 12);
});

test("053 CUPO_DISPONIBLE de repartir no es error para quien pidió: devuelve lo de la cola", async () => {
  const vacio = respuestaReclamar({ nuevas_unidades: 0, nuevos_renglones: 0, partes_tocadas: [], cola_restante: 0 });
  bd.rpcs.traslados_reclamar = async () => ({ data: vacio, error: null });
  bd.rpcs.traslados_repartir = async () => ({ data: null, error: { code: "P0001", message: "TRASLADOS_CUPO_DISPONIBLE" } });
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(r.nuevas_unidades, 0);
  assert.equal(r.robados, undefined);
});

test("053 sin la migración (función ausente) todo sigue como antes", async () => {
  const vacio = respuestaReclamar({ nuevas_unidades: 0, nuevos_renglones: 0, partes_tocadas: [], cola_restante: 0 });
  bd.rpcs.traslados_reclamar = async () => ({ data: vacio, error: null });
  const avisos = [];
  mock.method(console, "warn", (...a) => avisos.push(a.join(" ")));
  try {
    const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
    assert.equal(r.nuevas_unidades, 0);
    assert.equal(rpcs("traslados_repartir").length, 1);
  } finally {
    mock.restoreAll();
  }
});

test("053 compartiblesPara: mitad del activo más cargado, unidades enteras sin tocar, mínimo 10", () => {
  const f = (codigo, asignado_a, over = {}) => ({ despacho_id: P1, codigo_item: codigo, asignado_a, cantidad_despachador: null, motivo: null, agotado: false, ...over });
  const filas = [];
  for (let i = 1; i <= 20; i += 1) filas.push(f(`B${i}`, "Beto@x.com"));
  for (let i = 1; i <= 30; i += 1) filas.push(f(`T${i}`, "term@x.com"));
  filas.push(f("B1", "beto@x.com", { cantidad_despachador: 3 })); // B1 tocada en otra presentación: no cuenta
  filas.push(f("M1", "beto@x.com"), f("M1", "caro@x.com"));        // dos dueños: no cuenta
  const ses = [SES("beto@x.com"), SES("term@x.com", "terminada"), SES("ana@x.com")];
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", ses), 9); // 19 enteras -> 9
  assert.equal(Priorizacion.compartiblesPara(filas, "BETO@x.com", ses), 0, "a sí mismo no");
  assert.equal(Priorizacion.compartiblesPara(filas.slice(0, 9), "ana@x.com", ses), 0, "menos de 10: nada");
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", []), 0);
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", ses, 5), 5, "topa en la tanda");
});

test("053 vista: con la cola vacía informa compartibles; con cola no lee sesiones de más", async () => {
  bd.tablas.traslados_grupo_sesiones.push(SES("beto@x.com"));
  loteDe("beto@x.com", 24);
  const v = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(v.cola, { restantes: 0, compartibles: 12 });

  items().push(fila(P1, "LIBRE"));
  const v2 = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(v2.cola, { restantes: 1, compartibles: 0 });
});


/* ── 067: traslado pequeño y vista previa ────────────────────────────────── */

const claveDe = (despachoId, codigo) => ({ despacho_id: despachoId, codigo_item: codigo });
const sinAvisos = (fn) => async () => {
  const original = console.warn;
  console.warn = () => {};
  try {
    await fn();
  } finally {
    console.warn = original;
  }
};

test("067 solicitar: el umbral de la config viaja a reclamar, reclamar_extra y repartir (0 = no viaja)", async () => {
  configPriorizacion.umbralTrasladoPequeno = 60;
  items().push(fila(P1, "Q9"));
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(rpcs("traslados_reclamar")[0].args.p_umbral_pequeno, 60);

  // +40 (sesión activa, todo contado): reclamar_extra con el umbral.
  bd.tablas.traslados_grupo_sesiones.push({ id: "s1", grupo_id: GRUPO, usuario: "ana@x.com", estado: "activa", cupo: 100, abierta_at: "2026-11-30T09:00:00Z" });
  bd.rpcs.traslados_reclamar_extra = async () => ({ data: respuestaReclamar(), error: null });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com", extra: true });
  assert.equal(rpcs("traslados_reclamar_extra")[0].args.p_umbral_pequeno, 60);

  // Cola vacía: repartir con el umbral.
  items().length = 0;
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar({ nuevas_unidades: 0, nuevos_renglones: 0, partes_tocadas: [], cola_restante: 0 }), error: null });
  bd.rpcs.traslados_repartir = async () => ({ data: repartido({ robados: 0, nuevas_unidades: 0 }), error: null });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "beto@x.com" });
  assert.equal(rpcs("traslados_repartir")[0].args.p_umbral_pequeno, 60);

  configPriorizacion.umbralTrasladoPequeno = 0;
  bd.log.length = 0;
  await Priorizacion.solicitarCola(GRUPO, { usuario: "beto@x.com" });
  assert.equal("p_umbral_pequeno" in rpcs("traslados_repartir")[0].args, false);
  assert.equal("p_umbral_pequeno" in rpcs("traslados_reclamar")[0].args, false);
});

test("067 solicitar: la respuesta trae las claves de lo asignado (unidades_asignadas); null si la base no las informa", async () => {
  const claves = [claveDe(P1, "Q1"), claveDe(P2, "Q2")];
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar({ unidades_asignadas: claves, pequeno: false }), error: null });
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(r.unidades_asignadas, claves);
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar(), error: null });
  assert.equal((await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" })).unidades_asignadas, null);
  // Con repartir, las claves son las robadas.
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar({ nuevas_unidades: 0, nuevos_renglones: 0, partes_tocadas: [], cola_restante: 0 }), error: null });
  bd.rpcs.traslados_repartir = async () => ({ data: repartido({ unidades_asignadas: [claveDe(P1, "B1")] }), error: null });
  assert.deepEqual((await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" })).unidades_asignadas, [claveDe(P1, "B1")]);
});

test("067 solicitar: TRASLADO_PEQUENO_ASIGNADO propaga 409 con duenio y no inicia ninguna parte", async () => {
  configPriorizacion.umbralTrasladoPequeno = 60;
  bd.rpcs.traslados_reclamar = async () => ({ data: null, error: { code: "P0001", message: "TRASLADOS_PEQUENO_ASIGNADO", details: "ana@x.com" } });
  await assert.rejects(Priorizacion.solicitarCola(GRUPO, { usuario: "beto@x.com" }), (e) => {
    assert.equal(e.statusCode, 409);
    assert.equal(e.codigo, "TRASLADO_PEQUENO_ASIGNADO");
    assert.equal(e.duenio, "ana@x.com");
    return true;
  });
  assert.equal(despacho(P2).estado, "Creado");
});

test("067 solicitar sin la migración (PGRST202 con el argumento): cae a la firma de antes y la asignación sigue", sinAvisos(async () => {
  Cola.reiniciarAvisosSoloPruebas();
  configPriorizacion.umbralTrasladoPequeno = 60;
  bd.rpcs.traslados_reclamar = async (args) =>
    "p_umbral_pequeno" in args
      ? { data: null, error: { code: "PGRST202", message: "Could not find the function public.traslados_reclamar(...)" } }
      : { data: respuestaReclamar(), error: null };
  const r = await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(r.nuevas_unidades, 2);
  assert.equal(rpcs("traslados_reclamar").length, 2);
}));

test("067 compartiblesPara: un traslado pequeño nunca se reparte (0)", () => {
  const filas = [];
  for (let i = 1; i <= 20; i += 1) filas.push({ despacho_id: P1, codigo_item: `B${i}`, asignado_a: "beto@x.com", cantidad_despachador: null, motivo: null, agotado: false });
  const ses = [{ usuario: "ana@x.com", estado: "activa" }, { usuario: "beto@x.com", estado: "activa" }];
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", ses), 10);
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", ses, Infinity, { pequeno: true }), 0);
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", ses, Infinity, { pequeno: false }), 10);
});

test("067 vista: con la cola vacía, un grupo pequeño informa compartibles 0 (y sin leer sesiones); sin umbral sigue igual", async () => {
  bd.tablas.traslados_grupo_sesiones.push(SES("beto@x.com"));
  loteDe("beto@x.com", 24); // 24 renglones <= 60
  configPriorizacion.umbralTrasladoPequeno = 0;
  assert.equal((await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" })).cola.compartibles, 12);
  configPriorizacion.umbralTrasladoPequeno = 60;
  assert.deepEqual((await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" })).cola, { restantes: 0, compartibles: 0 });
  configPriorizacion.umbralTrasladoPequeno = 20; // 24 > 20: grande
  assert.equal((await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" })).cola.compartibles, 12);
});

test("067 vista: la medida cuenta partes en cualquier estado (Recolectado) pero no las inactivas", async () => {
  bd.tablas.traslados_grupo_sesiones.push(SES("beto@x.com"));
  loteDe("beto@x.com", 24);
  for (let i = 0; i < 40; i += 1) items().push(fila(P3, `R${i}`)); // parte Recolectado: 64 renglones > 60
  configPriorizacion.umbralTrasladoPequeno = 60;
  assert.equal((await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" })).cola.compartibles, 12, "64 > 60: grande");
  despacho(P3).inactivo = true; // inactiva: no cuenta -> 24 renglones: pequeño
  assert.equal((await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" })).cola.compartibles, 0);
});

/* ── previsualizarCola ───────────────────────────────────────────────────── */

const prev = (over = {}) => ({
  cupo: 100, en_uso: 0, faltan: 100, pequeno: false, cola_restante: 0, bloqueo: null, duenio: null,
  unidades: [], item_ids: [], ...over,
});
const soloLecturas = () => bd.log.filter((l) => l.op && l.op !== "select");
const rpcsEscritura = () => bd.log.filter((l) => l.rpc && l.rpc !== "traslados_previsualizar_cola");

test("067 preview modo 'cola': renglones completos en el orden de asignación, con parte_num y orden; no escribe nada", async () => {
  const q1a = fila(P1, "Q1", { unidad_medida: "UND" });
  const q1b = fila(P1, "Q1", { unidad_medida: "CJ" });
  const q2 = fila(P2, "Q2");
  items().push(q2, q1a, q1b, fila(P1, "OTRO"));
  bd.rpcs.traslados_previsualizar_cola = async () => ({
    data: prev({
      unidades: [{ ...claveDe(P2, "Q2"), orden: 1 }, { ...claveDe(P1, "Q1"), orden: 2 }],
      item_ids: [q1a.id, q1b.id, q2.id], faltan: 100, cola_restante: 1,
    }),
    error: null,
  });
  const r = await Priorizacion.previsualizarCola(GRUPO, { usuario: " ana@x.com " });
  assert.equal(r.modo, "cola");
  assert.deepEqual(r.items.map((i) => `${i.codigo_item}:${i.orden}:${i.parte_num}`), ["Q2:1:3", "Q1:2:2", "Q1:2:2"]);
  assert.ok(r.items.every((i) => i.descripcion), "filas completas");
  assert.equal(r.cupo, 100);
  assert.equal(r.faltan, 100);
  assert.equal(r.pequeno, false);
  assert.equal(r.cola_restante, 1);
  assert.equal(r.bloqueo, null);
  assert.equal(r.unidades.length, 2);
  assert.deepEqual(rpcs("traslados_previsualizar_cola")[0].args, {
    p_grupo: GRUPO, p_usuario: "ana@x.com", p_cupo_inicial: 100, p_umbral_pequeno: 0,
  });
  assert.deepEqual(soloLecturas(), [], "ninguna escritura en tablas");
  assert.deepEqual(rpcsEscritura(), [], "ni reclamar, ni repartir, ni iniciar partes");
  assert.equal(despacho(P2).estado, "Creado", "no inicia la parte Creado");
});

test("068 preview: items salen en el orden estricto de la RPC (orden), no en el de la tabla ni el de item_ids", async () => {
  const c = fila(P1, "C3");
  const a = fila(P2, "A1");
  const b = fila(P1, "B2");
  items().push(c, a, b);
  bd.rpcs.traslados_previsualizar_cola = async () => ({
    data: prev({
      unidades: [
        { ...claveDe(P2, "A1"), orden: 1 },
        { ...claveDe(P1, "B2"), orden: 2 },
        { ...claveDe(P1, "C3"), orden: 3 },
      ],
      item_ids: [c.id, b.id, a.id],
    }),
    error: null,
  });
  const r = await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(r.items.map((i) => `${i.codigo_item}:${i.orden}`), ["A1:1", "B2:2", "C3:3"]);
});

test("067 preview solo_estado: mismos campos con items [] y solo_estado:true, sin leer renglones", async () => {
  const q = fila(P1, "Q1");
  items().push(q);
  bd.rpcs.traslados_previsualizar_cola = async () => ({
    data: prev({ unidades: [{ ...claveDe(P1, "Q1"), orden: 1 }], item_ids: [q.id], faltan: 90, cola_restante: 4, pequeno: true }),
    error: null,
  });
  bd.log.length = 0;
  const r = await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com", soloEstado: true });
  assert.deepEqual(r, {
    modo: "cola", solo_estado: true, items: [], cupo: 100, faltan: 90, pequeno: true, cola_restante: 4, bloqueo: null,
  });
  // Con solo_estado no se lee `traslados_items` aparte (los renglones por id); sin el flag sí.
  const lecturasItems = () => bd.log.filter((l) => l.tabla === "traslados_items" && l.op === "select").length;
  const conFlag = lecturasItems();
  bd.log.length = 0;
  await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(lecturasItems() - conFlag, 1, "sin el flag hay una lectura más (itemsPorIds)");
});

test("067 preview solo_estado: bloqueo y reparto conservan su forma; cola vacía lleva el flag", async () => {
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: prev({ bloqueo: "TRASLADO_PEQUENO_ASIGNADO", duenio: "beto@x.com", pequeno: true }), error: null });
  assert.deepEqual(await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com", soloEstado: true }), {
    modo: "bloqueo", bloqueo: "TRASLADO_PEQUENO_ASIGNADO", duenio: "beto@x.com", pequeno: true,
  });
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: prev(), error: null });
  const vacia = await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com", soloEstado: true });
  assert.equal(vacia.solo_estado, true);
  assert.deepEqual(vacia.items, []);
});

test("067 vista: una parte Borrador con renglones no cuenta en la medida del traslado pequeño", async () => {
  bd.tablas.traslados_grupo_sesiones.push(SES("beto@x.com"));
  loteDe("beto@x.com", 24);
  bd.tablas.traslados_despachos.push({
    id: "a0000000-0000-4000-8000-0000000000b0", grupo_id: GRUPO, flujo: "llano", origen: "00301", destino: LLANO,
    estado: "Borrador", inactivo: false, despachador_id: null, publicado_at: null,
  });
  for (let i = 0; i < 100; i += 1) items().push(fila("a0000000-0000-4000-8000-0000000000b0", `D${i}`));
  configPriorizacion.umbralTrasladoPequeno = 60;
  assert.equal((await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" })).cola.compartibles, 0, "24 <= 60: pequeño pese al Borrador");
});

test("067 preview: pasa el umbral de la config y marca pequeno", async () => {
  configPriorizacion.umbralTrasladoPequeno = 60;
  const q = fila(P1, "Q1");
  items().push(q);
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: prev({ pequeno: true, unidades: [{ ...claveDe(P1, "Q1"), orden: 1 }], item_ids: [q.id] }), error: null });
  const r = await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(r.pequeno, true);
  assert.equal(rpcs("traslados_previsualizar_cola")[0].args.p_umbral_pequeno, 60);
});

test("067 preview modo 'asignada': con sesión activa y productos no consulta la base de la cola", async () => {
  sembrarVista();
  const r = await Priorizacion.previsualizarCola(GRUPO, { usuario: "ANA@x.com" });
  assert.deepEqual(r, { modo: "asignada", sesion: { estado: "activa", cupo: 100, asignados: 3, pendientes: 3 } });
  assert.equal(rpcs("traslados_previsualizar_cola").length, 0);
});

test("067 preview: sesión activa SIN productos asignados sí se previsualiza", async () => {
  bd.tablas.traslados_grupo_sesiones.push(SES("ana@x.com"));
  const q = fila(P1, "Q1");
  items().push(q);
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: prev({ unidades: [{ ...claveDe(P1, "Q1"), orden: 1 }], item_ids: [q.id] }), error: null });
  assert.equal((await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" })).modo, "cola");
});

test("067 preview modo 'reparto': cola vacía y un compañero con lo suficiente", async () => {
  bd.tablas.traslados_grupo_sesiones.push(SES("beto@x.com"));
  loteDe("beto@x.com", 24);
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: prev({ faltan: 100, cola_restante: 0 }), error: null });
  assert.deepEqual(await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" }), {
    modo: "reparto", compartibles: 12, pequeno: false, cola_restante: 0,
  });
});

test("067 preview: cola vacía y nadie con qué repartir (o traslado pequeño) -> modo 'cola' con items []", async () => {
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: prev(), error: null });
  const vacia = await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(vacia.modo, "cola");
  assert.deepEqual(vacia.items, []);
  assert.deepEqual(vacia.unidades, []);

  bd.tablas.traslados_grupo_sesiones.push(SES("beto@x.com"));
  loteDe("beto@x.com", 24);
  configPriorizacion.umbralTrasladoPequeno = 60;
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: prev({ pequeno: true }), error: null });
  const pequeno = await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal(pequeno.modo, "cola", "un traslado pequeño no se reparte");
  assert.equal(pequeno.pequeno, true);
  assert.deepEqual(pequeno.items, []);
});

test("067 preview modo 'bloqueo': SESION_TERMINADA y TRASLADO_PEQUENO_ASIGNADO con duenio", async () => {
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: prev({ bloqueo: "SESION_TERMINADA", faltan: 0 }), error: null });
  assert.deepEqual(await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" }), {
    modo: "bloqueo", bloqueo: "SESION_TERMINADA", duenio: null, pequeno: false,
  });
  bd.rpcs.traslados_previsualizar_cola = async () => ({ data: prev({ bloqueo: "TRASLADO_PEQUENO_ASIGNADO", duenio: "beto@x.com", pequeno: true }), error: null });
  assert.deepEqual(await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" }), {
    modo: "bloqueo", bloqueo: "TRASLADO_PEQUENO_ASIGNADO", duenio: "beto@x.com", pequeno: true,
  });
});

test("067 preview modo 'no_disponible': sin la 067 (PGRST202) no es un error", sinAvisos(async () => {
  Cola.reiniciarAvisosSoloPruebas();
  assert.deepEqual(await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" }), { modo: "no_disponible" });
}));

test("067 preview: bandera apagada 409 PRIORIZACION_INACTIVA, Machado igual, usuario vacío 400, grupo inexistente 404", async () => {
  configPriorizacion.activa = false;
  await rechaza(Priorizacion.previsualizarCola(GRUPO, { usuario: "ana" }), 409, "PRIORIZACION_INACTIVA");
  configPriorizacion.activa = true;
  await rechaza(Priorizacion.previsualizarCola(GRUPO_MACHADO, { usuario: "ana" }), 409, "PRIORIZACION_INACTIVA");
  await rechaza(Priorizacion.previsualizarCola(GRUPO, { usuario: "  " }), 400, "USUARIO_VACIO");
  await rechaza(Priorizacion.previsualizarCola("c0000000-0000-4000-8000-0000000000ff", { usuario: "ana" }), 404);
  assert.equal(rpcs("traslados_previsualizar_cola").length, 0);
});

/* ── 069: bloque de piso ─────────────────────────────────────────────────── */

const PISO_CFG = { bloquePisoActivo: true, categoriasPisoLlano: ["CARBON", "Pañitos"] };
const okReclamar = () =>
  respuestaReclamar({ nuevas_unidades: 1, nuevos_renglones: 1, partes_tocadas: [], cola_restante: 5 });

test("069 pedido: la lista de piso viaja SOLO con bloquePisoActivo (normalizada); apagado = sin argumento", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_reclamar = async () => ({ data: okReclamar(), error: null });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal("p_categorias_piso" in rpcs("traslados_reclamar")[0].args, false);

  Object.assign(configPriorizacion, { ...PISO_CFG, bloquePisoActivo: false });
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal("p_categorias_piso" in rpcs("traslados_reclamar")[1].args, false, "interruptor apagado");

  Object.assign(configPriorizacion, PISO_CFG);
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(rpcs("traslados_reclamar")[2].args.p_categorias_piso, ["CARBON", "PANITOS"]);
});

test("069 la vista previa lleva la lista solo con el interruptor, y los ítems traen piso/tramo de SQL", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  const k1 = fila(P1, "K1", { unidad_medida: "UND" });
  const s1 = fila(P1, "S1");
  items().push(k1, s1);
  bd.rpcs.traslados_previsualizar_cola = async () => ({
    data: prev({
      unidades: [
        { ...claveDe(P1, "S1"), orden: 1, piso: false, tramo: 1 },
        { ...claveDe(P1, "K1"), orden: 2, piso: true, tramo: 2 },
      ],
      item_ids: [k1.id, s1.id],
    }),
    error: null,
  });
  const sin = await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" });
  assert.equal("p_categorias_piso" in rpcs("traslados_previsualizar_cola")[0].args, false);
  // Con la base sin piso (la de hoy) no se agregan claves; esta respuesta de prueba ya las trae.
  assert.deepEqual(sin.items.map((i) => [i.codigo_item, i.piso, i.tramo]), [["S1", false, 1], ["K1", true, 2]]);

  Object.assign(configPriorizacion, PISO_CFG);
  await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(rpcs("traslados_previsualizar_cola")[1].args.p_categorias_piso, ["CARBON", "PANITOS"]);
});

test("069 la vista previa sin claves piso/tramo en SQL no inventa esas claves en los ítems", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  const q = fila(P1, "Q1");
  items().push(q);
  bd.rpcs.traslados_previsualizar_cola = async () => ({
    data: prev({ unidades: [{ ...claveDe(P1, "Q1"), orden: 1 }], item_ids: [q.id] }),
    error: null,
  });
  const r = await Priorizacion.previsualizarCola(GRUPO, { usuario: "ana@x.com" });
  assert.ok(r.items.every((i) => !("piso" in i) && !("tramo" in i)));
});

test("069 vistaUsuario marca piso en los ítems del usuario solo con lista vigente", async () => {
  items().push(
    fila(P1, "K1", { asignado_a: "ana@x.com", categoria: "carbón " }),
    fila(P1, "B1", { asignado_a: "ana@x.com", categoria: "BICARBONATO" }),
  );
  const sinLista = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.ok(sinLista.items.every((i) => !("piso" in i)), "sin interruptor: payload igual que antes");
  Object.assign(configPriorizacion, PISO_CFG);
  const conLista = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(conLista.items.map((i) => [i.codigo_item, i.piso]).sort(), [["B1", false], ["K1", true]]);
});

test("069 vistaUsuario marca piso por UNIDAD: otra presentación del mismo codigo_item también es piso", async () => {
  items().push(
    fila(P1, "K1", { asignado_a: "ana@x.com", categoria: "ARROZ" }),
    fila(P1, "K1", { asignado_a: "beto@x.com", categoria: "carbón " }),
  );
  Object.assign(configPriorizacion, PISO_CFG);
  const r = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(r.items.map((i) => [i.codigo_item, i.piso]), [["K1", true]]);
});

test("069 vistaUsuario no marca piso con la 069 ausente en la base (SQL asigna con el orden de la 068)", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  items().push(fila(P1, "K1", { asignado_a: "ana@x.com", categoria: "carbón " }));
  Object.assign(configPriorizacion, PISO_CFG);
  bd.rpcs.traslados_reclamar = async (args) =>
    "p_categorias_piso" in args
      ? { data: null, error: { code: "PGRST202", message: "Could not find the function public.traslados_reclamar(p_categorias_piso)" } }
      : { data: respuestaReclamar({ nuevas_unidades: 0, cola_restante: 0 }), error: null };
  const silencio = console.warn;
  console.warn = () => {};
  try {
    await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  } finally {
    console.warn = silencio;
  }
  assert.equal(Cola.ausente069Vigente(), true);
  const r = await GruposService.obtenerGrupo(GRUPO, { usuario: "ana@x.com" });
  assert.ok(r.items.every((i) => !("piso" in i)));
  Cola.reiniciarAvisosSoloPruebas();
});

test("069 repartir recibe la lista de piso; sin interruptor no", async () => {
  Cola.reiniciarAvisosSoloPruebas();
  bd.rpcs.traslados_reclamar = async () => ({ data: respuestaReclamar({ nuevas_unidades: 0, cola_restante: 0 }), error: null });
  bd.rpcs.traslados_repartir = async () => ({ data: repartido(), error: null });
  Object.assign(configPriorizacion, PISO_CFG);
  await Priorizacion.solicitarCola(GRUPO, { usuario: "ana@x.com" });
  assert.deepEqual(rpcs("traslados_repartir")[0].args.p_categorias_piso, ["CARBON", "PANITOS"]);
});

const filasCompartir = (duenio, bloque) => {
  const f = (despacho, codigo, categoria, over = {}) => ({
    despacho_id: despacho, codigo_item: codigo, categoria, asignado_a: duenio,
    cantidad_despachador: null, motivo: null, agotado: false, ...over,
  });
  const filas = [];
  for (let i = 1; i <= bloque; i += 1) filas.push(f(P1, `K${i}`, "CARBON"));
  return { f, filas };
};
const SESIONES = [SES("beto@x.com"), SES("ana@x.com")];

test("069 compartiblesPara: donante cuyo único trabajo es un bloque de 60 con tanda 40 devuelve 0 (R8)", () => {
  const { filas } = filasCompartir("beto@x.com", 60);
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", SESIONES, 40, { categoriasPiso: ["CARBON"] }), 0);
  // Sin lista (switch apagado) cuenta como unidades sueltas: lo de antes.
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", SESIONES, 40), 30);
});

test("069 compartiblesPara: bloque de 30 + 20 sueltas: el bloque no cabe en v_n=25, se salta y se mueven las 20 sueltas", () => {
  const { f, filas } = filasCompartir("beto@x.com", 30);
  for (let i = 1; i <= 20; i += 1) filas.push(f(P1, `S${i}`, "ARROZ"));
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", SESIONES, 40, { categoriasPiso: ["CARBON"] }), 20);
});

test("069 compartiblesPara: donante con solo un bloque de 30 (<= tanda 40) ofrece 0: SQL no lo robaría (30 > mitad)", () => {
  const { filas } = filasCompartir("beto@x.com", 30);
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", SESIONES, 40, { categoriasPiso: ["CARBON"] }), 0);
});

test("069 compartiblesPara: un bloque que sí cabe en la mitad se cuenta entero", () => {
  const { f, filas } = filasCompartir("beto@x.com", 8);
  for (let i = 1; i <= 20; i += 1) filas.push(f(P1, `S${i}`, "ARROZ"));
  // 28 robables -> v_n 14; bloque (8) primero y cabe, luego 6 sueltas.
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", SESIONES, 40, { categoriasPiso: ["CARBON"] }), 14);
});

test("069 compartiblesPara: un bloque empezado (una unidad tocada) no cuenta, ni sus unidades sin tocar", () => {
  const { f, filas } = filasCompartir("beto@x.com", 4);
  filas.push(f(P1, "K1", "CARBON", { cantidad_despachador: 2 })); // K1 tocada en otra presentación
  for (let i = 1; i <= 14; i += 1) filas.push(f(P1, `S${i}`, "ARROZ"));
  // 14 sueltas -> mitad 7 (las 3 unidades de piso restantes NO suman); sin lista serían 17 -> 8.
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", SESIONES, 40, { categoriasPiso: ["CARBON"] }), 7);
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", SESIONES, 40), 8);
});

test("069 compartiblesPara: la categoría se compara normalizada y por igualdad (no subcadena)", () => {
  const { f, filas } = filasCompartir("beto@x.com", 0);
  for (let i = 1; i <= 12; i += 1) filas.push(f(P1, `B${i}`, "BICARBONATO"));
  // BICARBONATO no es piso aunque contenga CARBON: son 12 sueltas -> 6.
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", SESIONES, 40, { categoriasPiso: ["CARBON"] }), 6);
  const bloque = [];
  for (let i = 1; i <= 12; i += 1) bloque.push(f(P1, `P${i}`, "pañitos "));
  assert.equal(Priorizacion.compartiblesPara(bloque, "ana@x.com", SESIONES, 40, { categoriasPiso: ["PANITOS"] }), 0, "bloque de 12 > mitad 6: no se roba");
  assert.equal(Priorizacion.compartiblesPara(bloque, "ana@x.com", SESIONES, 10, { categoriasPiso: ["PANITOS"] }), 0, "bloque de 12 > tanda 10");
});

test("069 compartiblesPara: bloques de partes distintas se evalúan por separado", () => {
  const { f } = filasCompartir("beto@x.com", 0);
  const filas = [];
  for (let i = 1; i <= 8; i += 1) filas.push(f(P1, `K${i}`, "CARBON"));      // bloque de 8 en P1 (cabe)
  for (let i = 1; i <= 50; i += 1) filas.push(f(P2, `Z${i}`, "CARBON"));      // bloque de 50 en P2 (> tanda 40)
  for (let i = 1; i <= 4; i += 1) filas.push(f(P1, `S${i}`, "ARROZ"));
  // Robables: 8 + 4 = 12 -> v_n 6; el bloque de 8 no cabe y se salta: solo las 4 sueltas.
  assert.equal(Priorizacion.compartiblesPara(filas, "ana@x.com", SESIONES, 40, { categoriasPiso: ["CARBON"] }), 4);
});
