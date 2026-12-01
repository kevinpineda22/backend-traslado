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

