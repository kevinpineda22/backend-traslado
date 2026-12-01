import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { crearBD } from "./helpers/fakeSupabase.js";

/* =============================================================================
   Continuación y cierre administrativo (S4b.5 y S4b.6, spec D9 R9.1, R9.3-R9.5).

     · `Despacho.moverAContinuacion(parteId)`: envoltorio de `traslados_mover_a_continuacion`.
     · `cerrarParte`: el admin fuerza el cierre (suelta a quien retiene, pasa la cola a una
       continuación y hace la transición por `cambiarEstado`).
     · `cerrarGrupo`: acción EXPLÍCITA (no hay cierre diario): suelta a todos, devuelve la cola
       al Borrador de la ruta con su foto, borra las partes vacías y cierra el grupo.

   Las funciones PG se simulan acá con reglas mínimas (su lógica real se certifica en
   sql/tests/047_cola_checks.sql).
   ============================================================================= */

const LLANO = "00401";
const GRUPO = "c0000000-0000-4000-8000-000000000001";
const OTRO_GRUPO = "c0000000-0000-4000-8000-000000000002";
const P1 = "p0000000-0000-4000-8000-000000000001"; // En_recoleccion
const P2 = "p0000000-0000-4000-8000-000000000002"; // En_recoleccion
const P3 = "p0000000-0000-4000-8000-000000000003"; // Creado
const P4 = "p0000000-0000-4000-8000-000000000004"; // Pendiente_carga

let bd;
let configPriorizacion;
let Priorizacion;
let Despacho;
let GruposService;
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
    obtenerPriorizacion: async () => configPriorizacion,
  });
  Priorizacion = await import("../src/services/priorizacion.service.js");
  Despacho = await import("../src/models/Despacho.model.js");
  GruposService = await import("../src/services/grupos.service.js");
});

let n = 0;
function fila(despachoId, codigo, over = {}) {
  n += 1;
  return {
    id: `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    despacho_id: despachoId,
    codigo_item: codigo,
    descripcion: `Producto ${codigo}`,
    bucket: 4,
    clase: "B",
    stock_destino: 7,
    stock_seguridad: 3,
    consumo_destino: 2,
    cantidad_admin: 10,
    cantidad_despachador: null,
    cantidad_suelta: null,
    motivo: null,
    agotado: false,
    recolectado_por: null,
    asignado_a: null,
    asignado_at: null,
    ...over,
  };
}
const contada = (despachoId, codigo, quien = "ana@x.com") =>
  fila(despachoId, codigo, { cantidad_despachador: 3, asignado_a: quien, recolectado_por: quien });

const sesion = (usuario, estado) => ({
  id: `s-${usuario}`,
  grupo_id: GRUPO,
  usuario,
  estado,
  abierta_at: "2026-11-30T08:00:00Z",
});

const rpcs = (nombre) => bd.log.filter((l) => l.rpc === nombre);
const parte = (id) => bd.tablas.traslados_despachos.find((d) => d.id === id);
const items = () => bd.tablas.traslados_items;
const sinTocar = (f) => f.cantidad_despachador == null || (Number(f.cantidad_despachador) === 0 && !f.motivo && !f.agotado);

/** Simula traslados_liberar: sesión -> liberada y sus sin tocar vuelven a la cola. */
function simularLiberar() {
  bd.rpcs.traslados_liberar = async ({ p_usuario }) => {
    const s = bd.tablas.traslados_grupo_sesiones.find(
      (x) => x.usuario.toLowerCase() === p_usuario.toLowerCase() && x.estado === "activa",
    );
    if (!s) return { data: { sesion: null, a_cola: 0, intercambios: 0, conservados: 0 }, error: null };
    s.estado = "liberada";
    let aCola = 0;
    for (const f of items()) {
      if (String(f.asignado_a ?? "").toLowerCase() === p_usuario.toLowerCase() && sinTocar(f)) {
        f.asignado_a = null;
        aCola += 1;
      }
    }
    return { data: { sesion: { estado: "liberada" }, a_cola: aCola, intercambios: 0, conservados: 0 }, error: null };
  };
}

/** Simula traslados_mover_a_continuacion: crea la parte y muda lo libre y sin tocar. */
function simularContinuacion() {
  bd.rpcs.traslados_mover_a_continuacion = async ({ p_grupo, p_parte }) => {
    const origen = parte(p_parte);
    if (!origen) return { data: null, error: { message: "TRASLADOS_PARTE_NO_EXISTE" } };
    if (origen.grupo_id !== p_grupo) return { data: null, error: { message: "TRASLADOS_PARTE_OTRO_GRUPO" } };
    if (!["Creado", "En_recoleccion"].includes(origen.estado)) {
      return { data: null, error: { message: "TRASLADOS_PARTE_NO_CONTINUABLE" } };
    }
    const suyas = items().filter((f) => f.despacho_id === p_parte);
    const libres = suyas.filter((f) => !f.asignado_a && sinTocar(f));
    if (libres.length === 0) return { data: { despacho: null, movidos: 0 }, error: null };
    if (!suyas.some((f) => f.asignado_a || !sinTocar(f))) {
      return { data: { despacho: null, movidos: 0, origen_sin_atender: true }, error: null };
    }
    const nueva = { ...origen, id: `p0000000-0000-4000-8000-0000000000${90 + bd.tablas.traslados_despachos.length}`, estado: "Creado", parte_de: p_parte };
    bd.tablas.traslados_despachos.push(nueva);
    for (const f of libres) f.despacho_id = nueva.id;
    return { data: { despacho: nueva, movidos: libres.length }, error: null };
  };
}

beforeEach(() => {
  n = 0;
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
  bd.tablas.traslados_grupos.push(
    { id: GRUPO, flujo: "llano", origen: "00301", destino: LLANO, estado: "abierto", created_at: "2026-11-30T08:00:00Z" },
    { id: OTRO_GRUPO, flujo: "llano", origen: "00301", destino: LLANO, estado: "cerrado", created_at: "2026-11-29T08:00:00Z" },
  );
  const p = (id, estado, hora) => ({
    id,
    grupo_id: GRUPO,
    flujo: "llano",
    origen: "00301",
    destino: LLANO,
    criterios: [{ k: "v" }],
    admin_id: "adm@x.com",
    estado,
    inactivo: false,
    despachador_id: null,
    publicado_at: `2026-11-30T${hora}:00:00Z`,
  });
  bd.tablas.traslados_despachos.push(
    p(P1, "En_recoleccion", "08"),
    p(P2, "En_recoleccion", "09"),
    p(P3, "Creado", "10"),
    p(P4, "Pendiente_carga", "07"),
  );
  simularLiberar();
  simularContinuacion();
  Priorizacion.registrarCierreDePartes(async (id) => {
    cierres.push(id);
    if (cierreFalla) throw cierreFalla;
    parte(id).estado = "Pendiente_carga";
    return parte(id);
  });
});

async function rechaza(promesa, status, codigo) {
  await assert.rejects(promesa, (e) => {
    assert.equal(e.statusCode, status, e.message);
    if (codigo) assert.equal(e.codigo, codigo);
    return true;
  });
}

/* ── Despacho.moverAContinuacion (S4b.5) ─────────────────────────────────── */

test("moverAContinuacion: lee el grupo de la parte y llama a la función PG", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"), fila(P1, "2"));
  const r = await Despacho.moverAContinuacion(P1);
  assert.equal(rpcs("traslados_mover_a_continuacion").length, 1);
  assert.deepEqual(rpcs("traslados_mover_a_continuacion")[0].args, { p_grupo: GRUPO, p_parte: P1 });
  assert.equal(r.movidos, 1);
  assert.equal(r.despacho.estado, "Creado");
  assert.equal(r.despacho.parte_de, P1);
});

test("moverAContinuacion: con grupoId no lee la parte (cero consultas extra)", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"), fila(P1, "2"));
  bd.log.length = 0;
  await Despacho.moverAContinuacion(P1, { grupoId: GRUPO });
  assert.deepEqual(
    bd.log.map((l) => l.rpc ?? l.tabla),
    ["traslados_mover_a_continuacion"],
  );
});

test("moverAContinuacion: parte sin grupo -> 409 PARTE_SIN_GRUPO sin llamar a la base; inexistente -> 404", async () => {
  bd.tablas.traslados_despachos.push({ id: "suelto", estado: "En_recoleccion", grupo_id: null, destino: LLANO });
  await rechaza(Despacho.moverAContinuacion("suelto"), 409, "PARTE_SIN_GRUPO");
  await rechaza(Despacho.moverAContinuacion("no-existe"), 404, "PARTE_NO_EXISTE");
  assert.equal(rpcs("traslados_mover_a_continuacion").length, 0);
});

test("moverAContinuacion: errores de la función PG -> HTTP con código; función ausente -> 503", async () => {
  await rechaza(Despacho.moverAContinuacion(P4), 409, "PARTE_NO_CONTINUABLE");
  bd.rpcs.traslados_mover_a_continuacion = async () => ({ data: null, error: { message: "TRASLADOS_GRUPO_NO_ABIERTO" } });
  await rechaza(Despacho.moverAContinuacion(P1), 409, "GRUPO_NO_ABIERTO");
  delete bd.rpcs.traslados_mover_a_continuacion;
  await rechaza(Despacho.moverAContinuacion(P1), 503, "COLA_NO_DISPONIBLE");
});

test("moverAContinuacion: sin nada que mudar o sin atender devuelve la respuesta tal cual (sin parte nueva)", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  assert.deepEqual(await Despacho.moverAContinuacion(P1), { despacho: null, movidos: 0 });
  bd.tablas.traslados_items.push(fila(P2, "9"));
  assert.deepEqual(await Despacho.moverAContinuacion(P2), { despacho: null, movidos: 0, origen_sin_atender: true });
});

test("continuarParte (endpoint): exige bandera y admin; delega con el grupo", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"), fila(P1, "2"));
  await rechaza(Priorizacion.continuarParte(GRUPO, P1, {}), 400, "ADMIN_REQUERIDO");
  const r = await Priorizacion.continuarParte(GRUPO, P1, { admin: "adm@x.com" });
  assert.equal(r.movidos, 1);
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.continuarParte(GRUPO, P1, { admin: "adm@x.com" }), 409, "PRIORIZACION_INACTIVA");
});

/* ── Devolver la cola al Borrador (insumo de cerrarGrupo) ────────────────── */

const cab = (id = P1) => ({
  id,
  flujo: "llano",
  origen: "00301",
  destino: LLANO,
  criterios: [{ k: "v" }],
  admin_id: "adm@x.com",
});

test("devolverSinAsignarABorrador: muda lo libre y sin tocar, ENTERO por producto, conservando la foto", async () => {
  bd.tablas.traslados_items.push(
    fila(P1, "A", { cantidad_despachador: 0 }), // libre, 0 sin motivo: se muda y se limpia
    fila(P1, "B"), // libre
    fila(P1, "C", { asignado_a: "ana@x.com" }), // asignada: se queda
    fila(P1, "D"), // producto con dos presentaciones: una tocada...
    contada(P1, "D"), // ...la unidad entera se queda
    fila(P1, "E", { motivo: "sin_stock", cantidad_despachador: 0 }), // clasificada: se queda
  );
  const r = await Despacho.devolverSinAsignarABorrador(cab());
  assert.equal(r.movidos, 2);
  const borrador = bd.tablas.traslados_despachos.find((d) => d.estado === "Borrador");
  assert.ok(borrador);
  assert.equal(r.borrador_id, borrador.id);
  assert.deepEqual(
    { flujo: borrador.flujo, origen: borrador.origen, destino: borrador.destino, admin_id: borrador.admin_id },
    { flujo: "llano", origen: "00301", destino: LLANO, admin_id: "adm@x.com" },
  );
  const enBorrador = items().filter((f) => f.despacho_id === borrador.id);
  assert.deepEqual(enBorrador.map((f) => f.codigo_item).sort(), ["A", "B"]);
  for (const f of enBorrador) {
    assert.equal(f.cantidad_despachador, null);
    assert.equal(f.asignado_a, null);
    assert.equal(f.bucket, 4);
    assert.equal(f.clase, "B");
    assert.equal(f.stock_destino, 7);
    assert.equal(f.stock_seguridad, 3);
  }
  assert.deepEqual(
    items().filter((f) => f.despacho_id === P1).map((f) => f.codigo_item).sort(),
    ["C", "D", "D", "E"],
  );
});

test("devolverSinAsignarABorrador: reutiliza el Borrador existente de la ruta; sin nada que mudar no crea ninguno", async () => {
  bd.tablas.traslados_despachos.push({ id: "borr", estado: "Borrador", origen: "00301", destino: LLANO, flujo: "llano", inactivo: false });
  bd.tablas.traslados_items.push(fila(P1, "A"));
  const r = await Despacho.devolverSinAsignarABorrador(cab());
  assert.equal(r.borrador_id, "borr");
  assert.equal(bd.tablas.traslados_despachos.filter((d) => d.estado === "Borrador").length, 1);

  bd.tablas.traslados_despachos = bd.tablas.traslados_despachos.filter((d) => d.estado !== "Borrador");
  const vacio = await Despacho.devolverSinAsignarABorrador(cab(P2));
  assert.deepEqual(vacio, { movidos: 0, borrador_id: null, desajustes: [] });
  assert.equal(bd.tablas.traslados_despachos.some((d) => d.estado === "Borrador"), false);
});

test("devolverSinAsignarABorrador: si otro admin crea el Borrador en el medio (23505) se usa el ganador", async () => {
  bd.tablas.traslados_items.push(fila(P1, "A"));
  let disparado = false;
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_despachos" && op === "insert" && !disparado) {
      disparado = true;
      bd.tablas.traslados_despachos.push({ id: "ganador", estado: "Borrador", origen: "00301", destino: LLANO, flujo: "llano", inactivo: false });
      return { error: { code: "23505", message: "duplicate" } };
    }
    return undefined;
  };
  const r = await Despacho.devolverSinAsignarABorrador(cab());
  assert.equal(r.borrador_id, "ganador");
  assert.equal(items().find((f) => f.codigo_item === "A").despacho_id, "ganador");
});

test("devolverSinAsignarABorrador: si creó el Borrador y el primer lote falla, borra el Borrador vacío y relanza el error", async () => {
  bd.tablas.traslados_items.push(fila(P1, "A"));
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update") return { error: { message: "caída" } };
    return undefined;
  };
  await assert.rejects(Despacho.devolverSinAsignarABorrador(cab()), /Error al devolver los productos al listado/);
  assert.equal(bd.tablas.traslados_despachos.some((d) => d.estado === "Borrador"), false);
  assert.equal(items().find((f) => f.codigo_item === "A").despacho_id, P1);
});

test("devolverSinAsignarABorrador: si el Borrador ya existía y un lote falla, NO se borra", async () => {
  bd.tablas.traslados_despachos.push({ id: "borr", estado: "Borrador", origen: "00301", destino: LLANO, flujo: "llano", inactivo: false });
  bd.tablas.traslados_items.push(fila(P1, "A"));
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update") return { error: { message: "caída" } };
    return undefined;
  };
  await assert.rejects(Despacho.devolverSinAsignarABorrador(cab()), /Error al devolver/);
  assert.equal(bd.tablas.traslados_despachos.some((d) => d.id === "borr"), true);
});

test("F6a: los lotes se arman por UNIDAD (despacho, producto): una presentación nunca se parte entre dos lotes", async () => {
  // 49 productos de una fila y uno de 3 presentaciones: el corte de 50 caería en medio de la unidad.
  for (let i = 0; i < 49; i++) bd.tablas.traslados_items.push(fila(P1, `S${i}`));
  bd.tablas.traslados_items.push(fila(P1, "TRIPLE"), fila(P1, "TRIPLE"), fila(P1, "TRIPLE"));
  const lotes = [];
  let previos = 0;
  const movidosAhora = () => items().filter((f) => f.despacho_id !== P1).map((f) => f.id);
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update") {
      const m = movidosAhora();
      if (m.length > previos) lotes.push(m.slice(previos));
      previos = m.length;
    }
    return undefined;
  };
  const r = await Despacho.devolverSinAsignarABorrador(cab());
  const m = movidosAhora();
  if (m.length > previos) lotes.push(m.slice(previos));
  assert.equal(r.movidos, 52);
  const codigoDe = (id) => items().find((f) => f.id === id).codigo_item;
  const lotesDeTriple = lotes.filter((l) => l.some((id) => codigoDe(id) === "TRIPLE"));
  assert.equal(lotesDeTriple.length, 1);
  assert.equal(lotesDeTriple[0].filter((id) => codigoDe(id) === "TRIPLE").length, 3);
});

test("F6b: un motivo '' cuenta como sin motivo (igual que NULL) y la fila se muda", async () => {
  bd.tablas.traslados_items.push(fila(P1, "A", { motivo: "", cantidad_despachador: 0 }));
  const r = await Despacho.devolverSinAsignarABorrador(cab());
  assert.equal(r.movidos, 1);
  assert.equal(items()[0].despacho_id, r.borrador_id);
  assert.equal(items()[0].motivo, null);
});

test("F6c: si una fila del producto se tocó entre la lectura y la escritura se informa el desajuste (esperadas vs movidas)", async () => {
  bd.tablas.traslados_items.push(fila(P1, "A"), fila(P1, "A"), fila(P1, "B"));
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update") {
      const una = items().find((f) => f.codigo_item === "A");
      una.cantidad_despachador = 2; // alguien contó una presentación en el medio
      una.recolectado_por = "ana@x.com";
    }
    return undefined;
  };
  const r = await Despacho.devolverSinAsignarABorrador(cab());
  assert.equal(r.movidos, 2); // B y la otra presentación de A
  assert.deepEqual(r.desajustes, [{ codigo_item: "A", esperadas: 2, movidas: 1 }]);
});

test("F6d: si todo se reclamó en el medio y no se movió nada, no queda un Borrador vacío", async () => {
  bd.tablas.traslados_items.push(fila(P1, "A"));
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update") items()[0].asignado_a = "ana@x.com";
    return undefined;
  };
  const r = await Despacho.devolverSinAsignarABorrador(cab());
  assert.equal(r.movidos, 0);
  assert.equal(r.borrador_id, null);
  assert.deepEqual(r.desajustes, [{ codigo_item: "A", esperadas: 1, movidas: 0 }]);
  assert.equal(bd.tablas.traslados_despachos.some((d) => d.estado === "Borrador"), false);
});

test("eliminarParteVacia: borra solo si no tiene renglones y está en Creado/En_recoleccion", async () => {
  bd.tablas.traslados_items.push(fila(P1, "A"));
  assert.equal(await Despacho.eliminarParteVacia(P1), false);
  assert.ok(parte(P1));
  assert.equal(await Despacho.eliminarParteVacia(P3), true);
  assert.equal(parte(P3), undefined);
  assert.equal(await Despacho.eliminarParteVacia(P4), false);
  assert.ok(parte(P4));
});

/* ── cerrarParte (S4b.6, R9.3) ───────────────────────────────────────────── */

test("cerrarParte S5: suelta a quien retiene, pasa la cola a una continuación y cierra por el punto de cierre", async () => {
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "activa"), sesion("ana@x.com", "activa"));
  bd.tablas.traslados_items.push(
    contada(P1, "1", "ana@x.com"),
    fila(P1, "2", { asignado_a: "bea@x.com" }), // retenida por Bea (activa, ociosa)
    fila(P1, "3"), // cola
  );
  const r = await Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" });
  const liberar = rpcs("traslados_liberar");
  assert.equal(liberar.length >= 1, true);
  assert.deepEqual(liberar[0].args, {
    p_grupo: GRUPO,
    p_usuario: "bea@x.com",
    p_motivo: "forzado",
    p_forzado_por: "adm@x.com",
  });
  assert.deepEqual(r.liberados, ["bea@x.com"]);
  assert.equal(r.continuacion.movidos, 2); // la de Bea volvió a la cola y se mudó con la otra
  assert.equal(r.continuacion.despacho.estado, "Creado");
  assert.deepEqual(cierres, [P1]);
  assert.equal(r.parte.estado, "Pendiente_carga");
  // Ana (activa, solo con renglones contados) no se toca.
  assert.equal(rpcs("traslados_liberar").some((l) => l.args.p_usuario === "ana@x.com"), false);
});

test("cerrarParte: lo sin tocar de una sesión terminada se queda (se clasifica al cerrar), no se libera", async () => {
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"));
  bd.tablas.traslados_items.push(contada(P1, "1", "bea@x.com"), fila(P1, "2", { asignado_a: "ana@x.com" }));
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "liberada"));
  const r = await Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" });
  assert.equal(rpcs("traslados_liberar").length, 0);
  assert.deepEqual(cierres, [P1]);
  assert.deepEqual(r.liberados, []);
  assert.equal(r.continuacion, null);
});

test("cerrarParte: si nadie atendió la parte -> 409 PARTE_SIN_ATENDER y no se cierra", async () => {
  bd.tablas.traslados_items.push(fila(P2, "1"), fila(P2, "2"));
  await rechaza(Priorizacion.cerrarParte(GRUPO, P2, { admin: "adm@x.com" }), 409, "PARTE_SIN_ATENDER");
  assert.deepEqual(cierres, []);
});

test("F5: sin NADA atendido no se suelta a nadie: 409 PARTE_SIN_ATENDER sin efectos secundarios", async () => {
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "activa"));
  bd.tablas.traslados_items.push(fila(P1, "1", { asignado_a: "bea@x.com" }), fila(P1, "2"));
  await rechaza(Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" }), 409, "PARTE_SIN_ATENDER");
  assert.equal(rpcs("traslados_liberar").length, 0);
  assert.equal(rpcs("traslados_mover_a_continuacion").length, 0);
  assert.equal(bd.tablas.traslados_grupo_sesiones[0].estado, "activa");
  assert.deepEqual(cierres, []);
});

test("F5: una parte VACÍA (0 renglones) no se cierra: 409 PARTE_VACIA", async () => {
  await rechaza(Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" }), 409, "PARTE_VACIA");
  assert.deepEqual(cierres, []);
});

test("F5: lo retenido por una sesión terminada cuenta como atendido", async () => {
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "terminada"));
  bd.tablas.traslados_items.push(fila(P1, "1", { asignado_a: "ana@x.com" }));
  const r = await Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" });
  assert.deepEqual(cierres, [P1]);
  assert.equal(r.parte.estado, "Pendiente_carga");
});

test("R8.1: lo varado de una sesión liberada NO cuenta como atendido: 409 PARTE_SIN_ATENDER (no se clasifica)", async () => {
  bd.tablas.traslados_grupo_sesiones.push(sesion("cris@x.com", "liberada"));
  bd.tablas.traslados_items.push(fila(P1, "1", { asignado_a: "cris@x.com" }));
  await rechaza(Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" }), 409, "PARTE_SIN_ATENDER");
  assert.deepEqual(cierres, []);
});

test("F5: la respuesta informa por usuario soltado lo que volvió a la cola (la liberación es de TODO el grupo)", async () => {
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "activa"), sesion("ana@x.com", "terminada"));
  bd.tablas.traslados_items.push(
    contada(P1, "1", "ana@x.com"),
    fila(P1, "2", { asignado_a: "bea@x.com" }),
    fila(P2, "9", { asignado_a: "bea@x.com" }), // OTRA parte del grupo: también vuelve a la cola
  );
  const r = await Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" });
  assert.deepEqual(r.liberados, ["bea@x.com"]);
  assert.deepEqual(r.liberados_detalle, [{ usuario: "bea@x.com", a_cola: 2, intercambios: 0, conservados: 0 }]);
});

test("F8: cerrarParte sobre una parte Creado tolera la carrera «ya tomada» de iniciarRecoleccion", async () => {
  bd.tablas.traslados_items.push(contada(P3, "1"));
  let una = false;
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_despachos" && op === "update" && !una) {
      una = true;
      parte(P3).estado = "Pendiente_carga"; // otro cierre ganó antes del UPDATE
    }
    return undefined;
  };
  const r = await Priorizacion.cerrarParte(GRUPO, P3, { admin: "adm@x.com" });
  assert.deepEqual(cierres, [P3]);
  assert.equal(r.parte.estado, "Pendiente_carga");
});

test("F8: las carreras de estado llevan un `codigo` estable", async () => {
  await assert.rejects(Despacho.updateStatus(P4, "Creado"), (e) => e.statusCode === 409 && e.codigo === "TRANSICION_INVALIDA");
  await assert.rejects(Despacho.iniciarRecoleccion(P4, null), (e) => e.statusCode === 409 && e.codigo === "PARTE_YA_TOMADA");
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_despachos" && op === "update") parte(P1).estado = "Pendiente_carga";
    return undefined;
  };
  await assert.rejects(Despacho.updateStatus(P1, "Pendiente_carga"), (e) => e.statusCode === 409 && e.codigo === "ESTADO_CAMBIADO");
});

test("cerrarParte: si el cierre falla (canastillas) el error llega al admin, la parte queda y consta el motivo", async () => {
  // La 049 aplicada: el fallo se persiste en la tabla (que manda al leer la vista).
  bd.rpcs.traslados_registrar_fallo_cierre = async ({ p_despacho, p_motivo, p_codigo }) => {
    const t = (bd.tablas.traslados_cierre_fallos ||= []);
    const f = t.find((r) => r.despacho_id === p_despacho);
    if (f) Object.assign(f, { motivo: p_motivo, codigo: p_codigo, intentos: f.intentos + 1, ultima_at: new Date().toISOString() });
    else t.push({ despacho_id: p_despacho, motivo: p_motivo, codigo: p_codigo, intentos: 1, primera_at: new Date().toISOString(), ultima_at: new Date().toISOString() });
    return { data: true, error: null };
  };
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = Object.assign(new Error("Cerrá la canastilla 3 antes de finalizar."), {
    statusCode: 409,
    codigo: "CONTENEDORES_ABIERTOS",
    expose: true,
  });
  await rechaza(Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" }), 409, "CONTENEDORES_ABIERTOS");
  assert.equal(parte(P1).estado, "En_recoleccion");
  const v = await GruposService.obtenerGrupo(GRUPO, { resolucion: true });
  const res = v.partes.find((p) => p.id === P1).resolucion;
  assert.equal(res.cierre_pendiente, true);
  assert.equal(res.bloqueo.codigo, "CONTENEDORES_ABIERTOS");
});

test("cerrarParte: un dueño sin sesión conocida sigue bloqueando -> 409 PARTE_SIN_RESOLVER (y el bucle termina)", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"), fila(P1, "2", { asignado_a: "fantasma@x.com" }));
  await rechaza(Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" }), 409, "PARTE_SIN_RESOLVER");
  assert.deepEqual(cierres, []);
});

test("cerrarParte: validaciones — admin, parte de otro grupo, parte que ya salió, bandera apagada", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  await rechaza(Priorizacion.cerrarParte(GRUPO, P1, {}), 400, "ADMIN_REQUERIDO");
  await rechaza(Priorizacion.cerrarParte(GRUPO, "otra", { admin: "adm@x.com" }), 404, "PARTE_NO_EXISTE");
  await rechaza(Priorizacion.cerrarParte(GRUPO, P4, { admin: "adm@x.com" }), 409, "PARTE_NO_CERRABLE");
  await rechaza(Priorizacion.cerrarParte("no-existe", P1, { admin: "adm@x.com" }), 404);
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" }), 409, "PRIORIZACION_INACTIVA");
});

test("cerrarParte en un grupo YA cerrado: solo reintenta la transición (no suelta ni muda nada)", async () => {
  bd.tablas.traslados_grupos.find((g) => g.id === GRUPO).estado = "cerrado";
  bd.tablas.traslados_items.push(contada(P1, "1"));
  const r = await Priorizacion.cerrarParte(GRUPO, P1, { admin: "adm@x.com" });
  assert.equal(rpcs("traslados_liberar").length + rpcs("traslados_mover_a_continuacion").length, 0);
  assert.deepEqual(cierres, [P1]);
  assert.equal(r.parte.estado, "Pendiente_carga");
});

/* ── cerrarGrupo (S4b.6, R9.1, R9.4) ─────────────────────────────────────── */

test("cerrarGrupo S6/S7: suelta a todos, devuelve la cola al Borrador, borra las Creado vacías y cierra el grupo", async () => {
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "activa"), sesion("ana@x.com", "terminada"));
  bd.tablas.traslados_items.push(
    contada(P1, "1", "ana@x.com"), // P1: trabajo hecho
    fila(P1, "2", { asignado_a: "bea@x.com" }), // retenida por Bea: se libera y vuelve al Borrador
    fila(P1, "3"), // cola
    fila(P3, "9"), // P3 Creado: todo cola -> al Borrador, parte borrada
    fila(P3, "10"),
  );
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });

  assert.equal(r.grupo.estado, "cerrado");
  assert.equal(r.ya_cerrado, false);
  assert.deepEqual(r.liberados, ["bea@x.com"]);
  const borrador = bd.tablas.traslados_despachos.find((d) => d.estado === "Borrador");
  assert.ok(borrador);
  assert.equal(r.borrador_id, borrador.id);
  assert.equal(r.devueltos_a_borrador, 4);
  assert.deepEqual(items().filter((f) => f.despacho_id === borrador.id).map((f) => f.codigo_item).sort(), ["10", "2", "3", "9"]);
  // La foto viaja con el renglón (R9.4: snapshot preservado).
  assert.ok(items().filter((f) => f.despacho_id === borrador.id).every((f) => f.bucket === 4 && f.stock_destino === 7));
  // P3 (Creado) quedó vacía; P2 (En_recoleccion) ya estaba sin renglones: ninguna requisición en blanco.
  assert.deepEqual([...r.partes_eliminadas].sort(), [P2, P3]);
  assert.equal(parte(P3), undefined);
  // P1 conserva solo lo contado, queda resuelta y se cierra por el punto de cierre.
  assert.deepEqual(r.partes_cerradas, [P1]);
  assert.deepEqual(cierres, [P1]);
  assert.deepEqual(r.partes_bloqueadas, []);
  assert.equal(bd.tablas.traslados_grupos.find((g) => g.id === GRUPO).estado, "cerrado");
});

test("cerrarGrupo: una parte En_recoleccion cuyo cierre falla queda y se informa bloqueada con el motivo; el grupo igual se cierra", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"));
  cierreFalla = Object.assign(new Error("Cerrá la canastilla 3 antes de finalizar."), { statusCode: 409, codigo: "CONTENEDORES_ABIERTOS" });
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.equal(r.grupo.estado, "cerrado");
  assert.deepEqual(r.partes_cerradas, []);
  assert.equal(r.partes_bloqueadas[0].parte_id, P1);
  assert.equal(r.partes_bloqueadas[0].codigo, "CONTENEDORES_ABIERTOS");
});

test("cerrarGrupo: una parte En_recoleccion que queda sin renglones también se borra (no se deja una parte en blanco)", async () => {
  bd.tablas.traslados_items.push(fila(P2, "1"));
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.ok(r.partes_eliminadas.includes(P2));
  assert.equal(parte(P2), undefined);
});

test("cerrarGrupo: no toca partes que ya salieron de recolección", async () => {
  bd.tablas.traslados_items.push(contada(P4, "1"), fila(P4, "2"));
  await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.equal(items().filter((f) => f.despacho_id === P4).length, 2);
  assert.equal(parte(P4).estado, "Pendiente_carga");
});

test("F7: un error en una parte NO aborta el cierre: se informa en partes_con_error y las demás siguen", async () => {
  bd.tablas.traslados_items.push(fila(P1, "1"), contada(P1, "2"), fila(P3, "9"));
  let fallo = false;
  bd.hooks.antesDe = async (tabla, op) => {
    if (tabla === "traslados_items" && op === "update" && !fallo) {
      fallo = true;
      return { error: { message: "red caída" } };
    }
    return undefined;
  };
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.equal(r.grupo.estado, "cerrado");
  assert.equal(r.partes_con_error.length, 1);
  assert.equal(typeof r.partes_con_error[0].parte_id, "string");
  assert.match(r.partes_con_error[0].error, /./);
  assert.ok("codigo" in r.partes_con_error[0]);
  // la otra parte con renglones (P3) sí se devolvió al Borrador
  assert.equal(items().some((f) => f.codigo_item === "9" && f.despacho_id !== P3), true);
});

test("F7: el grupo se cierra ANTES de soltar a las sesiones activas", async () => {
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "activa"));
  bd.tablas.traslados_items.push(contada(P1, "1"));
  await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  const iCierre = bd.log.findIndex((l) => l.tabla === "traslados_grupos" && l.op === "update");
  const iLiberar = bd.log.findIndex((l) => l.rpc === "traslados_liberar");
  assert.ok(iCierre >= 0 && iLiberar >= 0);
  assert.ok(iCierre < iLiberar);
});

test("F7: `liberados` no repite a nadie", async () => {
  bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "activa"), {
    ...sesion("Bea@x.com", "activa"),
    id: "s-otra",
  });
  bd.rpcs.traslados_liberar = async () => ({ data: { sesion: { estado: "liberada" }, a_cola: 0 }, error: null });
  bd.tablas.traslados_items.push(contada(P1, "1"));
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.equal(r.liberados.length, 1);
});

test("F7: una parte Creado que conserva renglones tras volver la cola al Borrador se INICIA y se resuelve", async () => {
  bd.tablas.traslados_items.push(contada(P3, "1"), fila(P3, "2"));
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.deepEqual(r.partes_cerradas, [P3]);
  assert.deepEqual(cierres, [P3]);
  assert.equal(parte(P3).estado, "Pendiente_carga");
  assert.equal(items().some((f) => f.codigo_item === "2" && f.despacho_id === r.borrador_id), true);
});

test("F7: las partes que quedan sin resolver se informan en partes_sin_resolver", async () => {
  bd.tablas.traslados_items.push(contada(P1, "1"), fila(P1, "2", { asignado_a: "fantasma@x.com" }));
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.deepEqual(r.partes_cerradas, []);
  assert.equal(r.partes_sin_resolver.length, 1);
  assert.equal(r.partes_sin_resolver[0].parte_id, P1);
  assert.match(r.partes_sin_resolver[0].mensaje, /fantasma@x\.com/);
});

test("cerrarGrupo es idempotente: sobre un grupo ya cerrado repite el barrido y responde ya_cerrado", async () => {
  bd.tablas.traslados_items.push(fila(P3, "9"));
  await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  const otra = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.equal(otra.ya_cerrado, true);
  assert.equal(otra.grupo.estado, "cerrado");
  assert.equal(otra.devueltos_a_borrador, 0);
});

test("cerrarGrupo: segunda pasada por si alguien reclamó entre soltar y cerrar", async () => {
  let reclamado = false;
  const liberarOriginal = bd.rpcs.traslados_liberar;
  bd.tablas.traslados_grupo_sesiones.push(sesion("ana@x.com", "activa"));
  bd.tablas.traslados_items.push(fila(P1, "1", { asignado_a: "ana@x.com" }), contada(P1, "2", "ana@x.com"));
  bd.hooks.antesDe = async (tabla, op) => {
    // Justo antes de cerrar el grupo, "Bea" abre sesión (un reclamo en el medio).
    if (tabla === "traslados_grupos" && op === "update" && !reclamado) {
      reclamado = true;
      bd.tablas.traslados_grupo_sesiones.push(sesion("bea@x.com", "activa"));
      bd.tablas.traslados_items.push(fila(P1, "3", { asignado_a: "bea@x.com" }));
    }
    return undefined;
  };
  const r = await Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" });
  assert.equal(typeof liberarOriginal, "function");
  assert.deepEqual([...r.liberados].sort(), ["ana@x.com", "bea@x.com"]);
  assert.equal(bd.tablas.traslados_grupo_sesiones.some((s) => s.estado === "activa"), false);
});

test("cerrarGrupo: exige admin y bandera encendida; grupo inexistente -> 404", async () => {
  await rechaza(Priorizacion.cerrarGrupo(GRUPO, {}), 400, "ADMIN_REQUERIDO");
  await rechaza(Priorizacion.cerrarGrupo("no-existe", { admin: "adm@x.com" }), 404);
  configPriorizacion = { ...configPriorizacion, activa: false };
  await rechaza(Priorizacion.cerrarGrupo(GRUPO, { admin: "adm@x.com" }), 409, "PRIORIZACION_INACTIVA");
});

test("R9.1: no existe cierre automático por día — un grupo abierto con partes vivas sigue abierto al listarlo", async () => {
  bd.tablas.traslados_items.push(fila(P1, "1"), fila(P3, "2"));
  const lista = await GruposService.listarGrupos(LLANO);
  assert.equal(lista.find((g) => g.id === GRUPO).estado, "abierto");
});
