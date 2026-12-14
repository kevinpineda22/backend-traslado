import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

/* =============================================================================
   CERTIFICACIÓN: ajuste automático de inventario en la BODEGA DESTINO cuando la
   ENTRADA en tránsito la rechaza SIESA por saldo negativo (registro 470).

   Caso real: despacho bf51e140 — salida aceptada, entrada rechazada con
   "Item:0004460Bodega:00401 ... Faltante Inv.: -2". Todo mockeado: sin SIESA ni BD.
   Mismo andamiaje que requisicion.idempotencia.test.js.
   ============================================================================= */

let enviarRequisicion;
let validarFaltantesEntrada;
let detectarFaltantesReal;
let row;
const impl = {};
const calls = { salida: 0, entrada: 0, ajuste: [] };

function builder() {
  let patch = null;
  const b = {
    update(p) {
      patch = p;
      return b;
    },
    eq: () => b,
    neq: () => b,
    select: () => b,
    maybeSingle() {
      Object.assign(row, patch);
      return Promise.resolve({
        data: row.siesa_estado === "enviado" ? null : { id: row.id },
        error: null,
      });
    },
    then(resolve) {
      // Simula una BD que no confirma la marca previa al POST del ajuste.
      if (impl.fallaMarcaPrevia && patch?.siesa_entrada_ajuste_estado === "incierto") {
        return resolve({ error: { message: "boom" } });
      }
      Object.assign(row, patch);
      resolve({ error: null });
    },
  };
  return b;
}

before(async () => {
  // El módulo REAL, cargado antes del mock, para el test con el cuerpo real de SIESA.
  ({ detectarFaltantes: detectarFaltantesReal } = await import("../src/services/siesaAjuste.service.js"));
  mock.module("../src/config/supabase.js", {
    exports: { supabase: { from: () => builder() } },
  });
  mock.module("../src/models/Despacho.model.js", {
    exports: { findById: async () => ({ ...row, traslados_items: [] }) },
  });
  mock.module("../src/services/lock.service.js", {
    exports: { tomarLock: async () => true, liberarLock: async () => {} },
  });
  mock.module("../src/services/siesaRequisicion.service.js", {
    exports: {
      importarSalida: async (d) => {
        calls.salida += 1;
        return impl.importarSalida(d);
      },
      importarEntrada: async (d, doc) => {
        calls.entrada += 1;
        return impl.importarEntrada(d, doc);
      },
      configFaltante: () => [],
      ConfigSiesaError: class ConfigSiesaError extends Error {},
    },
  });
  mock.module("../src/services/siesaAjuste.service.js", {
    exports: {
      importarAjuste: async (d, f, o) => {
        calls.ajuste.push({ faltantes: f, opciones: o });
        return impl.importarAjuste(d, f, o);
      },
      detectarFaltantes: (d) => (impl.faltantesReales ? detectarFaltantesReal(d) : impl.faltantes),
      ajusteAutoHabilitado: () => impl.ajusteAuto,
    },
  });
  mock.module("../src/models/PortafolioExtra.model.js", {
    exports: { extrasSinOrigen: async () => [] },
  });

  ({ enviarRequisicion, validarFaltantesEntrada } = await import("../src/services/requisicion.service.js"));
});

/** Plano de la entrada tal como lo arma armarEntrada (solo lo que se valida). */
const planoEntrada = (bodega = "00401", item = "4460") => ({
  Documentos: [{ BODEGA_ENTRADA: bodega }],
  Movimientos: [{ BODEGA_MOVIMIENTO: bodega, ITEM: item, CANTIDAD: "1" }],
});

/** Entrada que rechaza con 470 la primera vez y acepta después (si `siempre` es false). */
function entradaRechazada({ siempre = false, payload = planoEntrada() } = {}) {
  let n = 0;
  impl.importarEntrada = async () => {
    n += 1;
    if (siempre || n === 1) {
      const e = new Error("SIESA rechazó la entrada en tránsito [HTTP 400]: sin cantidad disponible");
      e.siesaData = [{ f_tipo_reg: "470" }];
      e.httpStatus = 400;
      e.payload = payload;
      throw e;
    }
    return { ok: true, docto: "E1", respuesta: {}, payload: { e: 1 } };
  };
}

const rechazoHttp = async () => {
  const e = new Error("SIESA rechazó el ajuste [HTTP 400]: x");
  e.httpStatus = 400;
  throw e;
};
const timeoutAjuste = async () => {
  const e = new Error("timeout of 60000ms exceeded");
  e.code = "ECONNABORTED";
  throw e;
};

beforeEach(() => {
  calls.salida = 0;
  calls.entrada = 0;
  calls.ajuste = [];
  row = {
    id: "D1",
    origen: "00301",
    destino: "00401",
    siesa_estado: null,
    siesa_intentos: 0,
    siesa_intentos_log: [],
    // La salida ya está aceptada y persistida: solo se manda la entrada.
    siesa_salida_at: new Date(Date.now() - 3_600_000).toISOString(),
    siesa_salida_docto: "1902",
    siesa_ajuste_estado: null,
    siesa_entrada_ajuste_estado: null,
  };
  delete process.env.SIESA_SOLO_SALIDA;
  delete process.env.SIESA_PRESUPUESTO_ENVIO_MS;
  delete process.env.SIESA_CONECTOR_TIMEOUT_MS;
  // Sin esto el guard anti-duplicado frena antes de llegar a la entrada.
  process.env.SIESA_ENTRADA_VERIFICAR = "0";
  process.env.SIESA_ENTRADA_ESPERA_MS = "0";
  delete process.env.SIESA_CONSULTA_TRANSITO;
  impl.importarSalida = async () => ({ ok: true, docto: "S1", respuesta: {}, payload: { s: 1 } });
  impl.importarAjuste = async () => ({ ok: true, docto: "AJ1", payload: { aj: 1 } });
  impl.ajusteAuto = true;
  impl.fallaMarcaPrevia = false;
  impl.faltantesReales = false;
  impl.faltantes = [{ item: "0004460", bodega: "00401", cantidad: 2 }];
  entradaRechazada();
});

test("ENTRADA 470 en destino: ajusta en la bodega destino, marca hecho y reintenta la entrada UNA vez", async () => {
  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.salida, 0, "la salida ya estaba persistida: no se re-manda");
  assert.equal(calls.ajuste.length, 1);
  assert.deepEqual(calls.ajuste[0].opciones, { bodega: "00401" }, "se ajusta en el DESTINO");
  assert.deepEqual(calls.ajuste[0].faltantes, [{ item: "0004460", bodega: "00401", cantidad: 2 }]);
  assert.equal(calls.entrada, 2, "1 rechazo + 1 reintento");
  assert.equal(row.siesa_entrada_ajuste_estado, "hecho");
  assert.equal(row.siesa_entrada_ajuste_docto, "AJ1");
  assert.ok(row.siesa_entrada_ajuste_at);
  assert.deepEqual(row.siesa_entrada_ajuste_payload, { aj: 1 });
  assert.equal(row.siesa_ajuste_estado, null, "el estado de la SALIDA no se toca");
});

test("ENTRADA 470 con ajuste ya 'hecho': no re-ajusta y pide revisión manual", async () => {
  row.siesa_entrada_ajuste_estado = "hecho";

  const r = await enviarRequisicion("D1");

  assert.notEqual(r.estado, "enviado");
  assert.equal(calls.ajuste.length, 0);
  assert.equal(calls.entrada, 1);
  assert.match(String(row.siesa_error), /revisar manualmente/);
});

test("faltante en una bodega distinta al destino: no se ajusta nada", async () => {
  impl.faltantes = [{ item: "0004460", bodega: "00301", cantidad: 2 }];

  const r = await enviarRequisicion("D1");

  assert.notEqual(r.estado, "enviado");
  assert.equal(calls.ajuste.length, 0);
  assert.equal(row.siesa_entrada_ajuste_estado, null);
});

test("un faltante válido junto a uno fuera del destino: no se ajusta ninguno", async () => {
  impl.faltantes = [
    { item: "0004460", bodega: "00401", cantidad: 2 },
    { item: "0004460", bodega: "00301", cantidad: 1 },
  ];
  await enviarRequisicion("D1");
  assert.equal(calls.ajuste.length, 0);
});

test("ítem que no iba en la entrada: no se ajusta", async () => {
  impl.faltantes = [{ item: "0009999", bodega: "00401", cantidad: 2 }];

  await enviarRequisicion("D1");

  assert.equal(calls.ajuste.length, 0);
  assert.equal(calls.entrada, 1);
});

test("rechazo sin plano de la entrada: falla cerrado", async () => {
  entradaRechazada({ payload: null });
  await enviarRequisicion("D1");
  assert.equal(calls.ajuste.length, 0);
});

test("plano con bodega distinta al destino del despacho: falla cerrado", async () => {
  entradaRechazada({ payload: planoEntrada("00501") });
  impl.faltantes = [{ item: "0004460", bodega: "00501", cantidad: 2 }];
  await enviarRequisicion("D1");
  assert.equal(calls.ajuste.length, 0);
});

test("ajuste automático apagado: no se ajusta", async () => {
  impl.ajusteAuto = false;
  const r = await enviarRequisicion("D1");
  assert.notEqual(r.estado, "enviado");
  assert.equal(calls.ajuste.length, 0);
  assert.equal(calls.entrada, 1);
});

test("migración 057 sin aplicar (la fila no trae la columna): no se ajusta", async () => {
  delete row.siesa_entrada_ajuste_estado;

  const r = await enviarRequisicion("D1");

  assert.notEqual(r.estado, "enviado");
  assert.equal(calls.ajuste.length, 0);
  assert.equal(calls.entrada, 1);
  assert.ok(!("siesa_entrada_ajuste_estado" in row), "no se escribió estado alguno");
});

test("el ajuste falla: se marca 'fallido' con el error y no se reintenta la entrada", async () => {
  impl.importarAjuste = rechazoHttp;

  const r = await enviarRequisicion("D1");

  assert.notEqual(r.estado, "enviado");
  assert.equal(row.siesa_entrada_ajuste_estado, "fallido");
  assert.match(String(row.siesa_entrada_ajuste_error), /rechazó el ajuste/);
  assert.equal(calls.entrada, 1);
});

test("si la entrada vuelve a fallar tras el ajuste: un solo reintento y el error propaga", async () => {
  entradaRechazada({ siempre: true });

  const r = await enviarRequisicion("D1");

  assert.notEqual(r.estado, "enviado");
  assert.equal(calls.ajuste.length, 1);
  assert.equal(calls.entrada, 2, "no hay un tercer intento");
  assert.equal(row.siesa_entrada_ajuste_estado, "hecho");
});

test("sin presupuesto de tiempo para ajuste + reintento: no se ajusta", async () => {
  process.env.SIESA_CONECTOR_TIMEOUT_MS = "30000";
  process.env.SIESA_PRESUPUESTO_ENVIO_MS = "30000";

  const r = await enviarRequisicion("D1");

  assert.notEqual(r.estado, "enviado");
  assert.equal(calls.ajuste.length, 0);
  assert.match(String(row.siesa_error), /no alcanz/);
});

test("un rechazo que NO es faltante (sin faltantes detectados) sube tal cual", async () => {
  impl.faltantes = [];
  const r = await enviarRequisicion("D1");
  assert.notEqual(r.estado, "enviado");
  assert.equal(calls.ajuste.length, 0);
});

/* ─── Ajuste a prueba de duplicados: marca previa, 'incierto' y C.O. explícito ─── */

test("la marca previa no se pudo escribir: NO hay POST del ajuste y sube el rechazo original", async () => {
  impl.fallaMarcaPrevia = true;

  const r = await enviarRequisicion("D1");

  assert.notEqual(r.estado, "enviado");
  assert.equal(calls.ajuste.length, 0, "sin marca previa no se manda nada al ERP");
  assert.equal(calls.entrada, 1);
  assert.equal(row.siesa_entrada_ajuste_estado, null);
  assert.match(String(row.siesa_error), /sin cantidad disponible/);
});

test("timeout del ajuste: queda 'incierto', el despacho incierto y el siguiente intento NO re-ajusta", async () => {
  impl.importarAjuste = timeoutAjuste;

  const r1 = await enviarRequisicion("D1");

  assert.equal(r1.estado, "incierto", "sin respuesta de SIESA al ajuste: se frena como incierto");
  assert.equal(row.siesa_entrada_ajuste_estado, "incierto");
  assert.match(String(row.siesa_entrada_ajuste_error), /timeout/);
  assert.equal(calls.ajuste.length, 1);
  assert.equal(calls.entrada, 1, "no se reintentó la entrada");
  assert.equal(row.siesa_intentos_log.at(-1).ajuste_entrada.estado, "incierto", "el log del intento lo registra");

  // La persona (o el barrido) devuelve el despacho a la cola: el ajuste sigue sin repetirse.
  row.siesa_estado = "pendiente";
  entradaRechazada({ siempre: true });
  const r2 = await enviarRequisicion("D1", { forzar: true });

  assert.notEqual(r2.estado, "enviado");
  assert.equal(calls.ajuste.length, 1, "NO se re-ajustó");
  assert.match(String(row.siesa_error), /revisar manualmente en SIESA/);
});

test("5xx del ajuste (¿procesó?): queda 'incierto', no 'fallido'", async () => {
  impl.importarAjuste = async () => {
    const e = new Error("SIESA rechazó el ajuste [HTTP 504]: gateway");
    e.httpStatus = 504;
    throw e;
  };
  await enviarRequisicion("D1");
  assert.equal(row.siesa_entrada_ajuste_estado, "incierto");
});

test("rechazo HTTP del ajuste: 'fallido' y el siguiente intento SÍ puede ajustar", async () => {
  impl.importarAjuste = rechazoHttp;
  await enviarRequisicion("D1");
  assert.equal(row.siesa_entrada_ajuste_estado, "fallido");
  assert.equal(calls.ajuste.length, 1);

  impl.importarAjuste = async () => ({ ok: true, docto: "AJ2", payload: {} });
  entradaRechazada(); // rechaza una vez más y luego acepta
  row.siesa_estado = "pendiente";
  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.ajuste.length, 2);
  assert.equal(row.siesa_entrada_ajuste_estado, "hecho");
  assert.equal(row.siesa_entrada_ajuste_docto, "AJ2");
});

test("estado 'hecho': el estado queda intacto y no hay POST de ajuste", async () => {
  row.siesa_entrada_ajuste_estado = "hecho";
  row.siesa_entrada_ajuste_docto = "AJ0";

  await enviarRequisicion("D1");

  assert.equal(calls.ajuste.length, 0);
  assert.equal(row.siesa_entrada_ajuste_estado, "hecho");
  assert.equal(row.siesa_entrada_ajuste_docto, "AJ0");
  assert.equal(row.siesa_intentos_log.at(-1).ajuste_entrada.docto, "AJ0");
});

test("destino sin C.O. explícito en CENTROS_OPERACION: no se ajusta (sin respaldo a SIESA_IMPORTAR_CO)", async () => {
  process.env.SIESA_IMPORTAR_CO = "999";
  try {
    row.destino = "09999";
    entradaRechazada({ siempre: true, payload: planoEntrada("09999") });
    impl.faltantes = [{ item: "0004460", bodega: "09999", cantidad: 2 }];

    await enviarRequisicion("D1");

    assert.equal(calls.ajuste.length, 0);
    assert.equal(row.siesa_entrada_ajuste_estado, null);
  } finally {
    delete process.env.SIESA_IMPORTAR_CO;
  }
});

test("cuerpo REAL de SIESA (bf51e140): detectarFaltantes + validarFaltantesEntrada dan ítem 4460, cant. 2, bodega 00401", () => {
  const cuerpo = [
    {
      f_nro_linea: "0",
      f_tipo_reg: "470",
      f_subtipo_reg: "1",
      f_version: "1",
      f_nivel: "0",
      f_valor: "Item:0004460Bodega:00401",
      f_detalle:
        "Movto Inventario: Item sin cantidad disponible Faltante Inv.: -2.000000 Faltante Adic.: 0.0000",
    },
  ];
  const faltantes = detectarFaltantesReal(cuerpo);
  assert.equal(faltantes.length, 1);
  assert.equal(normItem(faltantes[0].item), "4460");
  assert.equal(faltantes[0].cantidad, 2);
  assert.equal(faltantes[0].bodega, "00401");

  const v = validarFaltantesEntrada({ destino: "00401" }, faltantes, planoEntrada("00401", "4460"));
  assert.deepEqual(v, { ok: true, bodega: "00401" });
});

const normItem = (v) => String(v).replace(/^0+/, "");

test("end-to-end con el cuerpo real: ajusta 2 unidades del 4460 en 00401", async () => {
  impl.faltantesReales = true;
  let n = 0;
  impl.importarEntrada = async () => {
    n += 1;
    if (n === 1) {
      const e = new Error("SIESA rechazó la entrada en tránsito [HTTP 400]");
      e.httpStatus = 400;
      e.payload = planoEntrada("00401", "4460");
      e.siesaData = [
        {
          f_tipo_reg: "470",
          f_valor: "Item:0004460Bodega:00401",
          f_detalle: "Movto Inventario: Item sin cantidad disponible Faltante Inv.: -2.000000 Faltante Adic.: 0.0000",
        },
      ];
      throw e;
    }
    return { ok: true, docto: "E1", respuesta: {}, payload: {} };
  };

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.deepEqual(calls.ajuste[0].faltantes, [{ item: "0004460", bodega: "00401", cantidad: 2 }]);
});
