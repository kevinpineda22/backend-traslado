import { test, mock, before, beforeEach } from "node:test";
import assert from "node:assert/strict";

/* =============================================================================
   Exclusión AUTOMÁTICA de un ítem que SIESA rechaza (no por stock).

   Se mockean los colaboradores de requisicion.service (como en
   requisicion.idempotencia.test.js) pero `importarSalida` / `importarEntrada`
   arman el plano con el `armarSalida` / `armarEntrada` REALES: así la traducción
   línea → ítem se prueba contra el plano de verdad, no contra uno inventado.
   La "BD" es `row`: las marcas de ítems se aplican a `row.traslados_items` y
   `findById` las devuelve en el siguiente intento.
   ============================================================================= */

process.env.SIESA_IMPORTAR_CO_POR_SEDE = JSON.stringify({ PV001: "001", PV002: "002" });

let enviarRequisicion;
let armarSalida;
let armarEntrada;
let detectarFaltantesReal;

let row;
const impl = {};
const calls = { salida: 0, entrada: 0, ajuste: 0, enviados: [], entradas: [], itemUpdates: [] };

function builder(tabla) {
  let patch = null;
  let ids = [];
  const b = {
    update(p) {
      patch = p;
      return b;
    },
    eq: () => b,
    in(_col, vals) {
      ids = vals;
      return b;
    },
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
      if (tabla === "traslados_items") {
        if (impl.falloItems) return resolve({ error: { message: "column siesa_omitido_auto does not exist" } });
        calls.itemUpdates.push({ patch, ids });
        const tocadas = impl.cero ? [] : row.traslados_items.filter((it) => ids.includes(it.id));
        tocadas.forEach((it) => Object.assign(it, patch));
        return resolve({ data: tocadas.map((it) => ({ id: it.id })), error: null });
      } else {
        Object.assign(row, patch);
      }
      return resolve({ error: null });
    },
  };
  return b;
}

before(async () => {
  // Reales, cargados ANTES de mockear: el plano y la lectura de faltantes son los de producción.
  ({ armarSalida, armarEntrada } = await import("../src/services/siesaRequisicion.service.js"));
  ({ detectarFaltantes: detectarFaltantesReal } = await import("../src/services/siesaAjuste.service.js"));

  mock.module("../src/config/supabase.js", {
    exports: { supabase: { from: (t) => builder(t) } },
  });
  mock.module("../src/models/Despacho.model.js", {
    exports: {
      findById: async () => ({
        ...row,
        traslados_items: row.traslados_items.map((it) => ({ ...it })),
      }),
    },
  });
  mock.module("../src/services/lock.service.js", {
    exports: { tomarLock: async () => true, liberarLock: async () => {} },
  });
  mock.module("../src/services/siesaRequisicion.service.js", {
    exports: {
      importarSalida: async (d) => {
        calls.salida += 1;
        const payload = armarSalida(d);
        calls.enviados.push(payload.Movimientos.map((m) => m.ITEM));
        if (impl.timeoutEn === calls.salida) {
          const e = new Error("timeout of 60000ms exceeded");
          e.code = "ECONNABORTED";
          throw e;
        }
        const rechazo = impl.rechazar?.(payload, calls.salida);
        if (rechazo) {
          const e = new Error("SIESA rechazó la salida en tránsito [HTTP 400]");
          e.siesaData = rechazo;
          e.httpStatus = 400;
          e.payload = payload;
          throw e;
        }
        return { ok: true, docto: "S1", respuesta: { codigo: 0 }, payload };
      },
      importarEntrada: async (d, doc) => {
        calls.entrada += 1;
        const payload = armarEntrada(d, doc);
        calls.entradas.push(payload.Movimientos.map((m) => m.ITEM));
        if (impl.falloEntrada) throw new Error("entrada caída");
        return { ok: true, docto: "E1", respuesta: {}, payload };
      },
      configFaltante: () => [],
      ConfigSiesaError: class ConfigSiesaError extends Error {},
    },
  });
  mock.module("../src/services/siesaAjuste.service.js", {
    exports: {
      importarAjuste: async () => {
        calls.ajuste += 1;
        return { ok: true, docto: "AJ1", payload: {} };
      },
      detectarFaltantes: (data) => detectarFaltantesReal(data),
      ajusteAutoHabilitado: () => impl.ajusteAuto,
    },
  });
  mock.module("../src/models/PortafolioExtra.model.js", {
    exports: { extrasSinOrigen: async (...a) => impl.extrasSinOrigen(...a) },
  });

  ({ enviarRequisicion } = await import("../src/services/requisicion.service.js"));
});

const cod = (k) => String(k).padStart(6, "0");
const items = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: `i${i + 1}`,
    codigo_item: cod(i + 1),
    descripcion: `Ítem ${i + 1}`,
    cantidad_despachador: 2,
    factor: 1,
  }));

const MOTIVO_UM = "Movto Inventario: La unidad de medida en el registro no existe.";
const e470 = (linea, detalle = MOTIVO_UM) => ({
  f_nro_linea: String(linea),
  f_tipo_reg: "470",
  f_subtipo_reg: "0",
  f_version: "5",
  f_nivel: "0",
  f_valor: "UND",
  f_detalle: detalle,
});
/** Línea del plano de un movimiento (base 1) con 1 documento. */
const lineaDe = (mov) => mov + 2;

/** Rechaza mientras el plano incluya algún ítem "malo"; `todosJuntos` reporta todos en una pasada. */
function itemsMalos(malos, { todosJuntos = false } = {}) {
  return (payload) => {
    const presentes = payload.Movimientos.map((m, i) => ({ codigo: m.ITEM, mov: i + 1 })).filter((x) =>
      malos.includes(x.codigo),
    );
    if (!presentes.length) return null;
    return (todosJuntos ? presentes : presentes.slice(0, 1)).map((x) => e470(lineaDe(x.mov)));
  };
}

beforeEach(() => {
  Object.assign(calls, { salida: 0, entrada: 0, ajuste: 0, enviados: [], entradas: [], itemUpdates: [] });
  row = {
    id: "D1",
    origen: "PV001",
    destino: "PV002",
    updated_at: "2026-09-04T12:00:00.000Z",
    siesa_estado: null,
    siesa_intentos: 0,
    siesa_intentos_log: [],
    siesa_salida_at: null,
    siesa_salida_docto: null,
    siesa_ajuste_estado: null,
    traslados_items: items(5),
  };
  delete process.env.SIESA_SOLO_SALIDA;
  process.env.SIESA_ENTRADA_VERIFICAR = "0";
  process.env.SIESA_ENTRADA_ESPERA_MS = "0";
  delete process.env.SIESA_OMISION_MAX_MS;
  delete process.env.SIESA_CONSULTA_TRANSITO;
  for (const k of Object.keys(impl)) delete impl[k];
  impl.ajusteAuto = false;
  impl.extrasSinOrigen = async () => [];
});

const itemDe = (codigo) => row.traslados_items.find((it) => it.codigo_item === codigo);
const ultimoLog = () => row.siesa_intentos_log.at(-1);

test("CASO REAL: línea 3 rechazada → se omite el primer ítem, se reenvía el resto y entra", async () => {
  impl.rechazar = itemsMalos([cod(1)]);

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.salida, 2, "1 rechazo + 1 envío exitoso");
  assert.deepEqual(calls.enviados[0], [1, 2, 3, 4, 5].map(cod));
  assert.deepEqual(calls.enviados[1], [2, 3, 4, 5].map(cod), "el reenvío no lleva el ítem malo");

  const it = itemDe(cod(1));
  assert.equal(it.siesa_omitido, true);
  assert.equal(it.siesa_omitido_por, "sistema");
  assert.equal(it.siesa_omitido_auto, true);
  assert.ok(it.siesa_omitido_at);
  assert.match(it.siesa_omitido_motivo, /000001/);
  assert.match(it.siesa_omitido_motivo, /unidad de medida en el registro no existe/);
  assert.equal(row.traslados_items.length, 5, "el ítem sigue en el despacho");
  assert.ok(row.traslados_items.slice(1).every((x) => !x.siesa_omitido));

  // La constancia queda en el historial del intento.
  assert.equal(ultimoLog().estado, "enviado");
  assert.equal(ultimoLog().omitidos.length, 1);
  assert.equal(ultimoLog().omitidos[0].codigo_item, cod(1));
  assert.equal(ultimoLog().omitidos[0].descripcion, "Ítem 1");
  assert.match(ultimoLog().omitidos[0].motivo, /unidad de medida/);
});

test("la ENTRADA del mismo intento excluye el ítem omitido automáticamente", async () => {
  impl.rechazar = itemsMalos([cod(1)]);

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.entrada, 1);
  assert.deepEqual(calls.entradas[0], [2, 3, 4, 5].map(cod), "salió N, entró N: plano alineado");
});

test("varias rondas: cada rechazo omite SU ítem y se reenvía hasta que entra", async () => {
  row.traslados_items = items(15); // tope 3
  impl.rechazar = itemsMalos([cod(1), cod(4)]); // de a uno por pasada

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.salida, 3, "2 rechazos + 1 envío");
  assert.equal(calls.enviados[2].length, 13);
  assert.ok(itemDe(cod(1)).siesa_omitido_auto && itemDe(cod(4)).siesa_omitido_auto);
  assert.deepEqual(
    ultimoLog().omitidos.map((o) => o.codigo_item),
    [cod(1), cod(4)],
  );
});

test("varios ítems en un mismo rechazo se omiten en UNA ronda", async () => {
  row.traslados_items = items(15);
  impl.rechazar = itemsMalos([cod(2), cod(3)], { todosJuntos: true });

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.salida, 2);
  assert.equal(calls.enviados[1].length, 13);
});

test("línea que no se puede mapear → falla como siempre, sin omitir nada", async () => {
  impl.rechazar = () => [e470(99)];

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 1, "no se reenvía");
  assert.equal(calls.itemUpdates.length, 0);
  assert.ok(row.traslados_items.every((x) => !x.siesa_omitido));
  assert.equal(ultimoLog().omitidos, undefined);
});

test("error de CABECERA (450) → falla como siempre", async () => {
  impl.rechazar = () => [{ ...e470(2), f_tipo_reg: "450", f_detalle: "Documento: C.O. inválido" }];

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 1);
  assert.equal(calls.itemUpdates.length, 0);
});

test("faltante de stock 470 sigue yendo al AJUSTE, no a la omisión", async () => {
  impl.ajusteAuto = true;
  impl.rechazar = (_p, n) =>
    n === 1
      ? [
          {
            ...e470(3),
            f_valor: "Item:000001Bodega:PV001",
            f_detalle: "Movto Inventario: Item sin cantidad disponible Faltante Inv.: -9.000000",
          },
        ]
      : null;

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.ajuste, 1);
  assert.equal(calls.salida, 2);
  assert.equal(calls.itemUpdates.length, 0, "nada se omitió");
  assert.equal(ultimoLog().ajuste, "hecho");
});

test("faltante + ítem malo en el mismo rechazo: primero ajuste, después omisión", async () => {
  impl.ajusteAuto = true;
  const faltante = {
    ...e470(3),
    f_valor: "Item:000001Bodega:PV001",
    f_detalle: "Movto Inventario: Item sin cantidad disponible Faltante Inv.: -9.000000",
  };
  impl.rechazar = (payload, n) => {
    if (n === 1) return [faltante, e470(4)];
    // Tras el ajuste el faltante desaparece y queda solo el ítem malo (movimiento 2).
    return payload.Movimientos.some((m) => m.ITEM === cod(2)) ? [e470(4)] : null;
  };

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.ajuste, 1);
  assert.equal(calls.salida, 3);
  assert.equal(itemDe(cod(2)).siesa_omitido_auto, true);
  assert.equal(itemDe(cod(1)).siesa_omitido, undefined, "el del faltante NO se omite");
});

test("la guardia de extras SIGUE mandando: faltante de extra sin origen no ajusta ni omite", async () => {
  impl.ajusteAuto = true;
  impl.extrasSinOrigen = async () => ["000001"];
  impl.rechazar = () => [
    {
      ...e470(3),
      f_valor: "Item:000001Bodega:PV001",
      f_detalle: "Movto Inventario: Item sin cantidad disponible Faltante Inv.: -9.000000",
    },
  ];

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.ajuste, 0);
  assert.equal(calls.salida, 1);
  assert.equal(calls.itemUpdates.length, 0);
});

test("TOPE: si se pasa, falla sin omitir más y sin mandar un documento recortado", async () => {
  // 5 ítems → tope 1. Dos ítems malos en el mismo rechazo superan el tope.
  impl.rechazar = itemsMalos([cod(1), cod(2)], { todosJuntos: true });

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 1, "no se reenvió");
  assert.equal(calls.itemUpdates.length, 0, "no se marcó ninguno");
});

test("TOPE entre rondas: el intento falla y las marcas de ESTE intento se REVIERTEN", async () => {
  // 5 ítems → tope 1. Ronda 1 omite el 1 (ok); ronda 2 rechaza el 2 → excede.
  impl.rechazar = itemsMalos([cod(1), cod(2)]);

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 2);
  assert.equal(calls.itemUpdates.length, 2, "una marca y su reversión");
  assert.ok(row.traslados_items.every((x) => !x.siesa_omitido && !x.siesa_omitido_auto), "cero marcas");
  assert.equal(itemDe(cod(1)).siesa_omitido_motivo, null);
  assert.equal(ultimoLog().omitidos, undefined);
  assert.equal(ultimoLog().omitidos_revertidos.length, 1, "la reversión queda en el historial");
  assert.equal(ultimoLog().estado, "pendiente");
});

test("TODOS los ítems fallando → no se manda un documento vacío ni se marca nada", async () => {
  row.traslados_items = items(2);
  impl.rechazar = itemsMalos([cod(1), cod(2)], { todosJuntos: true });

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 1);
  assert.equal(calls.itemUpdates.length, 0);
  assert.ok(calls.enviados.every((c) => c.length > 0), "nunca se armó un plano vacío");
});

test("un despacho de UN solo ítem rechazado tampoco se vacía", async () => {
  row.traslados_items = items(1);
  impl.rechazar = itemsMalos([cod(1)]);

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 1);
  assert.equal(calls.itemUpdates.length, 0);
});

test("si no se puede escribir la marca (p. ej. falta la mig. 044) falla como siempre", async () => {
  impl.falloItems = true;
  impl.rechazar = itemsMalos([cod(1)]);

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 1, "no reenvía sin haber dejado constancia");
  assert.match(r.motivo, /SIESA rechazó la salida/);
});

test("IDEMPOTENCIA: una salida ya aceptada NO se reenvía ni se reevalúa", async () => {
  row.siesa_salida_at = "2026-09-04T12:00:00.000Z";
  row.siesa_salida_docto = "S9";
  impl.rechazar = itemsMalos([cod(1)]);

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.salida, 0, "la salida no se toca");
  assert.equal(calls.itemUpdates.length, 0);
  assert.equal(calls.entrada, 1);
});

test("IDEMPOTENCIA: omitido en el intento 1 y entrada caída → el intento 2 no reenvía la salida y la entrada excluye el ítem", async () => {
  impl.rechazar = itemsMalos([cod(1)]);
  impl.falloEntrada = true;

  const r1 = await enviarRequisicion("D1");
  assert.equal(r1.estado, "pendiente", "la entrada falló");
  assert.equal(calls.salida, 2);
  assert.ok(row.siesa_salida_at, "la salida quedó anclada");
  assert.equal(ultimoLog().omitidos.length, 1, "el intento deja constancia de lo omitido");

  impl.falloEntrada = false;
  const r2 = await enviarRequisicion("D1");
  assert.equal(r2.estado, "enviado");
  assert.equal(calls.salida, 2, "la salida NO se reenvió");
  assert.deepEqual(calls.entradas.at(-1), [2, 3, 4, 5].map(cod), "la entrada lee la marca persistida");
});

/* ─── Reversión de marcas cuando el intento no termina bien ─── */

test("ERROR SISTÉMICO sobre el movimiento 1: ningún ítem queda marcado al fallar", async () => {
  row.traslados_items = items(15); // tope 3
  // Siempre señala el primer movimiento, sea cual sea: bodega/motivo/C.O. mal.
  impl.rechazar = () => [e470(3, "Movto Inventario: Motivo no existe.")];

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 4, "3 rondas omitiendo + el rechazo que excede el tope");
  assert.ok(row.traslados_items.every((x) => !x.siesa_omitido && !x.siesa_omitido_auto));
  assert.equal(ultimoLog().omitidos_revertidos.length, 3);
  assert.equal(ultimoLog().omitidos, undefined);
});

test("al REINTENTAR tras el error sistémico el despacho sale completo", async () => {
  row.traslados_items = items(15);
  impl.rechazar = () => [e470(3, "Movto Inventario: Motivo no existe.")];
  await enviarRequisicion("D1");

  impl.rechazar = null; // ya se arregló la causa
  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.enviados.at(-1).length, 15, "sin ítems perdidos en silencio");
});

test("ÉXITO: las marcas se conservan", async () => {
  impl.rechazar = itemsMalos([cod(1)]);
  await enviarRequisicion("D1");
  assert.equal(itemDe(cod(1)).siesa_omitido_auto, true);
  assert.equal(ultimoLog().omitidos.length, 1);
  assert.equal(ultimoLog().omitidos_revertidos, undefined);
});

test("salida aceptada y entrada caída: las marcas se conservan (SIESA tiene la salida sin ese ítem)", async () => {
  impl.rechazar = itemsMalos([cod(1)]);
  impl.falloEntrada = true;
  const r = await enviarRequisicion("D1");
  assert.equal(r.estado, "pendiente");
  assert.equal(itemDe(cod(1)).siesa_omitido_auto, true);
  assert.equal(ultimoLog().omitidos_revertidos, undefined);
});

test("INCIERTO (sin respuesta tras omitir): las marcas se conservan", async () => {
  impl.rechazar = itemsMalos([cod(1)]);
  impl.timeoutEn = 2; // el reenvío no contesta: puede haber entrado

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "incierto");
  assert.equal(itemDe(cod(1)).siesa_omitido_auto, true, "SIESA puede tener el documento sin ese ítem");
  assert.equal(ultimoLog().omitidos.length, 1);
});

test("las marcas manuales y las de intentos anteriores no se tocan al revertir", async () => {
  row.traslados_items = items(15);
  Object.assign(row.traslados_items[10], { siesa_omitido: true, siesa_omitido_por: "ana@x.co" });
  Object.assign(row.traslados_items[11], {
    siesa_omitido: true,
    siesa_omitido_auto: true,
    siesa_omitido_por: "sistema",
    siesa_omitido_motivo: "previo",
  });
  // Tope 3 y ya hay 1 automático previo: caben 2 nuevos; el error sistémico revienta el tope.
  impl.rechazar = () => [e470(3)];

  await enviarRequisicion("D1");

  assert.equal(row.traslados_items[10].siesa_omitido_por, "ana@x.co");
  assert.equal(row.traslados_items[10].siesa_omitido, true);
  assert.equal(row.traslados_items[11].siesa_omitido_auto, true);
  assert.equal(row.traslados_items[11].siesa_omitido_motivo, "previo");
  assert.ok(row.traslados_items.slice(0, 10).every((x) => !x.siesa_omitido), "las de este intento, revertidas");
});

/* ─── Tiempo y verificación de la escritura ─── */

test("LOCK: si otra ronda no cabe en el presupuesto del envío no se abre", async () => {
  // El rechazo "tarda" 160 s (reloj simulado): 160 s + POST de 120 s > presupuesto de 270 s.
  // (Antes se forzaba con SIESA_OMISION_MAX_MS=-1; un valor <= 0 ahora se ignora.)
  mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const malos = itemsMalos([cod(1)]);
  impl.rechazar = (payload, n) => {
    mock.timers.tick(160_000);
    return malos(payload, n);
  };

  try {
    const r = await enviarRequisicion("D1");

    assert.equal(r.estado, "pendiente");
    assert.equal(calls.salida, 1, "no se reenvía con el lock por vencer");
    assert.equal(calls.itemUpdates.length, 0);
  } finally {
    mock.timers.reset();
  }
});

test("UPDATE que no toca ninguna fila → falla como siempre y no queda nada marcado", async () => {
  impl.cero = true;
  impl.rechazar = itemsMalos([cod(1)]);

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.equal(calls.salida, 1, "no reenvía algo que sería idéntico al rechazado");
  assert.ok(row.traslados_items.every((x) => !x.siesa_omitido));
});

test("la marca va por id de fila (todas las filas del ítem), no por código", async () => {
  row.traslados_items = [...items(5), { ...items(1)[0], id: "i1b" }];
  impl.rechazar = itemsMalos([cod(1)]);

  await enviarRequisicion("D1");

  const marca = calls.itemUpdates.find((u) => u.patch.siesa_omitido === true);
  assert.deepEqual([...marca.ids].sort(), ["i1", "i1b"]);
});

/* ─── Rechazo por (ítem, unidad): solo se excluyen las filas de ESA unidad ─── */

/** Rechaza el movimiento del plano que sea de (codigo, unidad), reportando su unidad en f_valor. */
function unidadMala(codigo, unidad) {
  return (payload) => {
    const i = payload.Movimientos.findIndex((m) => m.ITEM === codigo && m.UNIDAD_MEDIDA === unidad);
    return i < 0 ? null : [{ ...e470(lineaDe(i + 1)), f_valor: unidad }];
  };
}

/** Cinco ítems en UND y el 000001 también en KL (dos renglones, dos movimientos). */
const conDosUnidades = () => [...items(5), { ...items(1)[0], id: "i1k", unidad_medida: "KL" }];

test("UNIDAD: SIESA rechaza una sola unidad de dos -> solo se excluyen las filas de esa unidad", async () => {
  row.traslados_items = conDosUnidades();
  impl.rechazar = unidadMala(cod(1), "KL");

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.equal(calls.salida, 2);
  const marca = calls.itemUpdates.find((u) => u.patch.siesa_omitido === true);
  assert.deepEqual(marca.ids, ["i1k"], "solo la fila en KL");
  assert.equal(row.traslados_items.find((x) => x.id === "i1").siesa_omitido, undefined, "la fila en UND sigue yendo");
  assert.equal(row.traslados_items.find((x) => x.id === "i1k").siesa_omitido_auto, true);
  // La unidad rechazada queda en el motivo de la fila y en la constancia del historial.
  assert.match(row.traslados_items.find((x) => x.id === "i1k").siesa_omitido_motivo, /\(unidad KL\)$/);
  assert.equal(ultimoLog().omitidos.length, 1);
  assert.deepEqual(ultimoLog().omitidos[0].unidades, ["KL"]);
  assert.match(ultimoLog().omitidos[0].motivo, /\(unidad KL\)$/);
  // El reenvío conserva el movimiento 000001 en UND y quita solo el de KL; la entrada queda alineada.
  assert.deepEqual(calls.enviados[1], [1, 2, 3, 4, 5].map(cod));
  assert.deepEqual(calls.entradas[0], calls.enviados[1]);
});

test("UNIDAD: la unidad en UND rechazada excluye la fila UND y deja la de KL", async () => {
  row.traslados_items = conDosUnidades();
  impl.rechazar = unidadMala(cod(1), "UND");

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  const marca = calls.itemUpdates.find((u) => u.patch.siesa_omitido === true);
  assert.deepEqual(marca.ids, ["i1"]);
  assert.equal(row.traslados_items.find((x) => x.id === "i1k").siesa_omitido, undefined);
});

test("UNIDAD: si no se puede determinar la unidad se excluye el código ENTERO (conservador, como hoy)", async () => {
  row.traslados_items = conDosUnidades();
  impl.rechazar = (payload) => {
    const i = payload.Movimientos.findIndex((m) => m.ITEM === cod(1) && m.UNIDAD_MEDIDA === "KL");
    if (i < 0) return null;
    payload.Movimientos[i].UNIDAD_MEDIDA = ""; // el plano no dice la unidad del movimiento señalado
    return [{ ...e470(lineaDe(i + 1)), f_valor: "" }];
  };

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  const marca = calls.itemUpdates.find((u) => u.patch.siesa_omitido === true);
  assert.deepEqual([...marca.ids].sort(), ["i1", "i1k"]);
});

test("UNIDAD: ítem de una sola unidad = igual que siempre (todas las filas del código)", async () => {
  row.traslados_items = [...items(5), { ...items(1)[0], id: "i1b" }]; // mismo código, misma unidad (UND)
  impl.rechazar = unidadMala(cod(1), "UND");

  await enviarRequisicion("D1");

  const marca = calls.itemUpdates.find((u) => u.patch.siesa_omitido === true);
  assert.deepEqual([...marca.ids].sort(), ["i1", "i1b"]);
});

test("UNIDAD: un ítem con las dos unidades rechazadas en pasadas distintas se excluye entero", async () => {
  row.traslados_items = [...conDosUnidades(), ...items(15).slice(5)]; // 15 códigos: tope 3
  impl.rechazar = (payload, n) =>
    n === 1 ? unidadMala(cod(1), "KL")(payload) : unidadMala(cod(1), "UND")(payload);

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "enviado");
  assert.ok(["i1", "i1k"].every((id) => row.traslados_items.find((x) => x.id === id).siesa_omitido_auto));
  // Dos pasadas del mismo código = UNA sola entrada en la constancia, con las unidades juntadas.
  const entradas = ultimoLog().omitidos.filter((o) => o.codigo_item === cod(1));
  assert.equal(entradas.length, 1);
  assert.deepEqual(entradas[0].unidades, ["KL", "UND"]);
});

test("UNIDAD: la reversión deshace solo las filas que ESTE intento marcó (la unidad excluida)", async () => {
  row.traslados_items = conDosUnidades();
  // 1.ª ronda: rechaza la unidad KL; 2.ª: otro código (movimiento 2).
  impl.rechazar = (payload, n) =>
    n === 1 ? unidadMala(cod(1), "KL")(payload) : [e470(4, "Movto Inventario: Motivo no existe.")];
  // Con 5 códigos el tope es 1: la 2.ª ronda lo excede y el intento falla.

  const r = await enviarRequisicion("D1");

  assert.equal(r.estado, "pendiente");
  assert.ok(row.traslados_items.every((x) => !x.siesa_omitido && !x.siesa_omitido_auto), "todo revertido");
  const rev = calls.itemUpdates.find((u) => u.patch.siesa_omitido === false);
  assert.deepEqual(rev.ids, ["i1k"], "la reversión toca exactamente la fila excluida");
});
