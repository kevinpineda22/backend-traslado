/* =============================================================================
   Fixtures de PARIDAD JS <-> SQL (spec GX.6, G1.8).

   Cada caso se corre en JS (`analizarCola`, test/priorizacion.paridad.test.js) y se replica
   por id en sql/tests/049_guardas_cola_checks.sql contra `traslados_reclamar_extra`.
   El test estático (priorizacion.guardas-sql.test.js) exige que cada id aparezca en el
   archivo de checks: si agregás un caso acá, replicalo allá.

   Cada renglón: { despacho_id, codigo_item, asignado_a, cantidad_despachador, motivo, agotado }.
   `esperado`: { pendientes, restantes } para `usuario`.
   ============================================================================= */

const P = "p1";
const fila = (codigo, over = {}) => ({
  despacho_id: P,
  codigo_item: codigo,
  asignado_a: null,
  cantidad_despachador: null,
  motivo: null,
  agotado: false,
  ...over,
});

export const COLA = [
  {
    id: "C01",
    descripcion: "dueño con distinta capitalización (Ana/ana): mismo usuario",
    usuario: "ana",
    filas: [fila("A", { asignado_a: "Ana" }), fila("B", { asignado_a: "ana" }), fila("C")],
    esperado: { pendientes: 2, restantes: 1 },
  },
  {
    id: "C02",
    descripcion: "dueño con espacios alrededor: se recorta",
    usuario: "ana",
    filas: [fila("A", { asignado_a: " ana " }), fila("B")],
    esperado: { pendientes: 1, restantes: 1 },
  },
  {
    id: "C03",
    descripcion: "no ASCII: Ñandú y ñandú son el mismo usuario",
    usuario: "ñandú",
    filas: [fila("A", { asignado_a: "Ñandú" }), fila("B", { asignado_a: "ñandú" }), fila("C")],
    esperado: { pendientes: 2, restantes: 1 },
  },
  {
    id: "C04",
    descripcion: "X0: asignado_a '' cuenta como cola (libre), no como asignado a nadie",
    usuario: "ana",
    filas: [fila("A", { asignado_a: "" }), fila("B", { asignado_a: "" }), fila("C", { asignado_a: "ana" })],
    esperado: { pendientes: 1, restantes: 2 },
  },
  {
    id: "C05",
    descripcion: "unidad multi-UM con una presentación tocada: ni libre ni pendiente de otro",
    usuario: "ana",
    filas: [fila("A"), fila("A", { cantidad_despachador: 3 }), fila("B")],
    esperado: { pendientes: 0, restantes: 1 },
  },
  {
    id: "C06",
    descripcion: "unidad mía con una presentación tocada y otra sin tocar: sigue pendiente",
    usuario: "ana",
    filas: [fila("A", { asignado_a: "ana" }), fila("A", { asignado_a: "ana", cantidad_despachador: 2 })],
    esperado: { pendientes: 1, restantes: 0 },
  },
  {
    id: "C07",
    descripcion: "unidad mía tocada por completo: no pendiente",
    usuario: "ana",
    filas: [fila("A", { asignado_a: "ana", cantidad_despachador: 2 }), fila("B", { asignado_a: "ana", agotado: true })],
    esperado: { pendientes: 0, restantes: 0 },
  },
  {
    id: "C08",
    descripcion: "unidad con una fila de otro usuario en mi unidad: mía y no libre",
    usuario: "ana",
    filas: [fila("A", { asignado_a: "ana" }), fila("A", { asignado_a: "bob" })],
    esperado: { pendientes: 1, restantes: 0 },
  },
  {
    id: "C09",
    descripcion: "renglones de otro usuario no cuentan para mí",
    usuario: "ana",
    filas: [fila("A", { asignado_a: "bob" }), fila("B")],
    esperado: { pendientes: 0, restantes: 1 },
  },
  {
    id: "C10",
    descripcion: "motivo '' es sin motivo; motivo ' ' es motivo (tocado)",
    usuario: "ana",
    filas: [fila("A", { motivo: "" }), fila("B", { motivo: " " })],
    esperado: { pendientes: 0, restantes: 1 },
  },
  {
    id: "C11",
    descripcion: "cantidad 0 es sin tocar",
    usuario: "ana",
    filas: [fila("A", { cantidad_despachador: 0, asignado_a: "ana" })],
    esperado: { pendientes: 1, restantes: 0 },
  },
  {
    id: "C12",
    descripcion: "cola vacía",
    usuario: "ana",
    filas: [],
    esperado: { pendientes: 0, restantes: 0 },
  },
  {
    id: "C14",
    descripcion:
      "dueño con tab final ('Ana\t'): JS trim() lo recorta; el SQL normaliza igual con regexp [[:space:]] (btrim solo quita espacios)",
    usuario: "ana",
    filas: [fila("A", { asignado_a: "Ana\t" }), fila("B")],
    esperado: { pendientes: 1, restantes: 1 },
  },
];

/**
 * C13: partes que NO cuentan (inactiva / Pendiente_carga). El SQL las excluye por el JOIN a
 * traslados_despachos y la JS por `vivasDe`: el test de paridad arma las filas con ese mismo
 * filtro (`partes` + `filas` con `despacho_id`). Solo la parte viva aporta (1 unidad libre).
 */
export const COLA_PARTES = [
  {
    id: "C13",
    descripcion: "partes inactivas o Pendiente_carga no aportan a la cola ni a lo pendiente",
    usuario: "ana",
    partes: [
      { id: "viva", estado: "En_recoleccion", inactivo: false },
      { id: "inactiva", estado: "En_recoleccion", inactivo: true },
      { id: "pendiente", estado: "Pendiente_carga", inactivo: false },
    ],
    filas: [
      fila("V", { despacho_id: "viva" }),
      fila("I1", { despacho_id: "inactiva", asignado_a: "ana" }),
      fila("I2", { despacho_id: "inactiva" }),
      fila("P1", { despacho_id: "pendiente", asignado_a: "ana" }),
      fila("P2", { despacho_id: "pendiente" }),
    ],
    esperado: { pendientes: 0, restantes: 1 },
  },
];

/* =============================================================================
   RESOLUCION R01..: paridad de `estadoPorUsuario` + `calcularResolucion` (JS) con
   `traslados_resolucion_parte` (SQL, 050). Cada caso: filas de UNA parte, sesiones del grupo y el
   veredicto esperado `{ en_cola, bloqueantes, resuelta }` (`bloqueantes` = hay algun renglon sin
   tocar con dueno que bloquea). sql/tests/050_compuerta_cierre_checks.sql los replica por id
   (el test estatico exige que cada id aparezca alli).

   `sinFilaReal`: la columna `motivo` tiene un CHECK que impide '' / ' ', asi que esas filas no
   pueden existir en la tabla y el SQL se verifica con el predicado `traslados_item_sin_tocar`.
   ============================================================================= */

const T1 = "2026-11-30T08:00:00+00:00";
const T2 = "2026-11-30T09:00:00+00:00";
const T3 = "2026-11-30T10:00:00+00:00";
const sesion = (usuario, estado, abierta_at, cerrada_at = null) => ({ usuario, estado, abierta_at, cerrada_at });

export const RESOLUCION = [
  {
    id: "R01",
    descripcion: "dueno Ana con sesion ana activa (otra capitalizacion): bloquea",
    filas: [fila("A", { asignado_a: "Ana" })],
    sesiones: [sesion("ana", "activa", T1)],
    esperado: { en_cola: 0, bloqueantes: true, resuelta: false },
  },
  {
    id: "R02",
    descripcion: "dueno ' ana ' (espacios) con sesion ANA terminada: no bloquea",
    filas: [fila("A", { asignado_a: " ana " })],
    sesiones: [sesion("ANA", "terminada", T1, T2)],
    esperado: { en_cola: 0, bloqueantes: false, resuelta: true },
  },
  {
    id: "R03",
    descripcion: "no ASCII: dueno Ñandú con sesion ñandú activa bloquea",
    filas: [fila("A", { asignado_a: "Ñandú" })],
    sesiones: [sesion("ñandú", "activa", T1)],
    esperado: { en_cola: 0, bloqueantes: true, resuelta: false },
  },
  {
    id: "R04",
    descripcion: "no ASCII: dueno ñandú con sesion Ñandú terminada no bloquea",
    filas: [fila("A", { asignado_a: "ñandú" })],
    sesiones: [sesion("Ñandú", "terminada", T1, T2)],
    esperado: { en_cola: 0, bloqueantes: false, resuelta: true },
  },
  {
    id: "R05",
    descripcion: "X0: asignado_a '' cuenta como cola (no como dueno)",
    filas: [fila("A", { asignado_a: "" })],
    sesiones: [],
    esperado: { en_cola: 1, bloqueantes: false, resuelta: false },
  },
  {
    id: "R06",
    descripcion: "sin dueno (NULL y ''): las dos son cola",
    filas: [fila("A"), fila("B", { asignado_a: "" })],
    sesiones: [],
    esperado: { en_cola: 2, bloqueantes: false, resuelta: false },
  },
  {
    id: "R07",
    descripcion: "sesion liberada antigua y activa nueva del mismo usuario: manda la activa",
    filas: [fila("A", { asignado_a: "ana" })],
    sesiones: [sesion("ana", "liberada", T1, T2), sesion("ana", "activa", T3)],
    esperado: { en_cola: 0, bloqueantes: true, resuelta: false },
  },
  {
    id: "R08",
    descripcion: "empate: liberada y activa con IDENTICO abierta_at: gana la activa (bloquea)",
    filas: [fila("A", { asignado_a: "ana" })],
    sesiones: [sesion("ana", "liberada", T1, T2), sesion("ana", "activa", T1)],
    esperado: { en_cola: 0, bloqueantes: true, resuelta: false },
  },
  {
    id: "R09",
    descripcion: "dueno con sesion terminada: lo sin tocar suyo no bloquea",
    filas: [fila("A", { asignado_a: "ana" })],
    sesiones: [sesion("ana", "terminada", T1, T2)],
    esperado: { en_cola: 0, bloqueantes: false, resuelta: true },
  },
  {
    id: "R10",
    descripcion: "dueno con sesion liberada: no bloquea",
    filas: [fila("A", { asignado_a: "ana" })],
    sesiones: [sesion("ana", "liberada", T1, T2)],
    esperado: { en_cola: 0, bloqueantes: false, resuelta: true },
  },
  {
    id: "R11",
    descripcion: "dueno SIN sesion conocida (dato inconsistente): bloquea",
    filas: [fila("A", { asignado_a: "ana" })],
    sesiones: [sesion("bob", "terminada", T1, T2)],
    esperado: { en_cola: 0, bloqueantes: true, resuelta: false },
  },
  {
    id: "R12",
    descripcion: "parte vacia: resuelta",
    filas: [],
    sesiones: [],
    esperado: { en_cola: 0, bloqueantes: false, resuelta: true },
  },
  {
    id: "R13",
    descripcion: "renglones tocados no cuentan aunque el dueno siga activo",
    filas: [fila("A", { asignado_a: "ana", cantidad_despachador: 2 }), fila("B", { asignado_a: "ana", agotado: true })],
    sesiones: [sesion("ana", "activa", T1)],
    esperado: { en_cola: 0, bloqueantes: false, resuelta: true },
  },
  {
    id: "R14",
    descripcion: "motivo '' es sin tocar: el dueno activo bloquea",
    filas: [fila("A", { asignado_a: "ana", motivo: "" })],
    sesiones: [sesion("ana", "activa", T1)],
    esperado: { en_cola: 0, bloqueantes: true, resuelta: false },
    sinFilaReal: true,
  },
  {
    id: "R15",
    descripcion: "motivo ' ' es motivo (tocado): no bloquea",
    filas: [fila("A", { asignado_a: "ana", motivo: " " })],
    sesiones: [sesion("ana", "activa", T1)],
    esperado: { en_cola: 0, bloqueantes: false, resuelta: true },
    sinFilaReal: true,
  },
  {
    id: "R16",
    descripcion: "dueno con tab final ('Ana\\t'): JS trim() lo recorta y empareja con la sesion",
    filas: [fila("A", { asignado_a: "Ana\t" })],
    sesiones: [sesion("ana", "activa", T1)],
    esperado: { en_cola: 0, bloqueantes: true, resuelta: false },
  },
  {
    id: "R17",
    descripcion: "dueno terminado (no bloquea) pero queda un renglon en la cola: no resuelta",
    filas: [fila("A", { asignado_a: "ana" }), fila("B")],
    sesiones: [sesion("ana", "terminada", T1, T2)],
    esperado: { en_cola: 1, bloqueantes: false, resuelta: false },
  },
  {
    id: "R18",
    descripcion: "cantidad_despachador 0 sin motivo es sin tocar: el dueno activo bloquea",
    filas: [fila("A", { asignado_a: "ana", cantidad_despachador: 0 })],
    sesiones: [sesion("ana", "activa", T1)],
    esperado: { en_cola: 0, bloqueantes: true, resuelta: false },
  },
  {
    id: "R19",
    descripcion: "cantidad_despachador 0 sin motivo con dueno terminado: no bloquea",
    filas: [fila("A", { asignado_a: "ana", cantidad_despachador: 0 })],
    sesiones: [sesion("ana", "terminada", T1, T2)],
    esperado: { en_cola: 0, bloqueantes: false, resuelta: true },
  },
];
