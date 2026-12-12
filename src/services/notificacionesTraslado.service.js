import {
  sendEmail,
  DESTINATARIOS,
  emailConfigurado,
  destinatariosComparativoDeSede,
  sinInventarios,
} from "./email.service.js";
import { nombreSede } from "../config/flujos.js";
import { fechaHoraLegible } from "../config/tiempo.js";
import { estaCerradoSinRecolectar } from "../config/motivos.js";
import {
  MARCA,
  encabezadoMarca,
  pieMarca,
  envolverMarca,
  filaDato,
} from "./emailMarca.js";

/* =============================================
   Notificaciones de traslado (correo)

   Al cerrar la recolección (estado → Recolectado) salen hasta 2 correos:

   1. CIERRE       → despachos. SIEMPRE, haya o no faltantes. Es el acuse de que
                     el despacho se cerró; su ausencia es la señal de que algo
                     falló, no de que "todo salió bien".
   2. FALTANTES    → compras. Solo si hay ítems con motivo.

   El inventario fantasma ('inventario_inflado') ya no sale suelto: inventarios
   lo ve en el resumen diario de las 23:00 (resumenDia.js).

   Best-effort: una caída de SMTP no revierte el despacho.
   ============================================= */

// Solo el TEXTO visible cambió (pedido de negocio): los valores internos
// (sin_stock, inventario_inflado) se mantienen. Espejo del MOTIVO_LABEL del front.
const MOTIVO_LABEL = {
  sin_stock: "Agotado",
  surtido_parcial: "Surtido parcial en PV",
  inventario_inflado: "Inventario Fantasma",
  corta_fecha_vencido: "Corta fecha/Vencido",
  en_custodia: "En custodia",
  // 056: lo escribe el sistema al cerrar el traslado; NO es un faltante (ver esFaltante).
  cerrado_sin_recolectar: "Cerrado sin recolectar",
};

/**
 * ¿El renglón es un faltante reportable? Tiene motivo y no es «Cerrado sin recolectar»: ese lo puso
 * el sistema al cerrar el traslado y no es un faltante de inventario (no va a compras ni inventarios).
 */
const esFaltante = (it) => Boolean(it?.motivo) && !estaCerradoSinRecolectar(it);

/** Motivo legible + la nota de quien lo marcó, si la hay ("En custodia: <nota>"). */
const motivoConNota = (it) => {
  const label = MOTIVO_LABEL[it.motivo] || it.motivo;
  return it.motivo_nota ? `${label}: ${it.motivo_nota}` : label;
};

const MOTIVO_INFLADO = "inventario_inflado";

const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const num = (v) => (v == null ? "—" : Number(v));

/* El CÓDIGO DE ÍTEM sí va en el correo, a diferencia de los paneles del
   despachador y del auditor, donde se oculta a propósito (anti-fraude: se
   identifica el producto por nombre e imagen, no por el código). Acá el lector
   es compras/inventarios, que necesitan el código para buscarlo en SIESA. Otro
   público, otra regla. */
const celdaCodigo = (it) =>
  `<td style="padding:6px 10px;border:1px solid #e2e8f0;font-family:monospace;">${esc(it.codigo_item || "—")}</td>`;

export function filasTabla(items) {
  return items
    .map(
      (it) => `
      <tr>
        ${celdaCodigo(it)}
        <td style="padding:6px 10px;border:1px solid #e2e8f0;">${esc(it.descripcion || "—")}</td>
        <td style="padding:6px 10px;border:1px solid #e2e8f0;text-align:center;">${num(it.cantidad_admin)}</td>
        <td style="padding:6px 10px;border:1px solid #e2e8f0;text-align:center;">${num(it.cantidad_despachador)}</td>
        <td style="padding:6px 10px;border:1px solid #e2e8f0;">${esc(motivoConNota(it))}</td>
      </tr>`,
    )
    .join("");
}

export const ENCABEZADOS_FALTANTES = ["Ítem", "Producto", "Pedido", "Recolectado", "Motivo"];

/**
 * Arma el HTML del correo. `filas` y `encabezados` se pasan desde afuera porque
 * el correo de cierre y el de faltantes muestran columnas distintas.
 */
function armarHtml({
  despacho,
  titulo,
  intro,
  filas,
  encabezados = ENCABEZADOS_FALTANTES,
  acento = MARCA.verde,
}) {
  const ruta = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
  // Hora de Colombia, NO la del servidor (Vercel corre en UTC). Ver config/tiempo.js.
  const fecha = fechaHoraLegible(despacho.updated_at || Date.now());
  const ths = encabezados
    .map(
      (h, i) =>
        `<th style="padding:9px 10px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;text-align:${
          i === 0 || i === encabezados.length - 1 ? "left" : "center"
        };">${esc(h)}</th>`,
    )
    .join("");

  return envolverMarca(`
    ${encabezadoMarca({ titulo, acento })}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        <td style="padding:20px 26px 8px;">
          <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:${MARCA.texto};">${esc(intro)}</p>
          <table role="presentation" cellpadding="0" cellspacing="0" border="0"
                 style="margin:0 0 18px;background:${MARCA.fondo};border-radius:10px;padding:4px 14px;width:100%;">
            <tr><td style="padding:8px 14px 2px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                ${filaDato("Ruta", esc(ruta), true)}
                ${filaDato("Fecha", esc(fecha))}
                ${filaDato("Despacho", `<span style="font-family:monospace;font-size:11px;">${esc(String(despacho.id))}</span>`)}
              </table>
            </td></tr>
          </table>
          <table role="presentation" cellpadding="0" cellspacing="0" border="0"
                 style="border-collapse:collapse;width:100%;font-size:13px;">
            <thead><tr style="background:${MARCA.medio};color:${MARCA.blanco};">${ths}</tr></thead>
            <tbody>${filas}</tbody>
          </table>
        </td>
      </tr>
    </table>
    ${pieMarca()}
  `);
}

/** Fila de la tabla del correo de cierre (todos los ítems, no solo faltantes). */
function filasCierre(items) {
  return items
    .map((it) => {
      const pedido = Number(it.cantidad_admin) || 0;
      const recogido = Number(it.cantidad_despachador) || 0;
      const completo = recogido >= pedido;
      return `
      <tr>
        ${celdaCodigo(it)}
        <td style="padding:6px 10px;border:1px solid #e2e8f0;">${esc(it.descripcion || "—")}</td>
        <td style="padding:6px 10px;border:1px solid #e2e8f0;text-align:center;">${pedido}</td>
        <td style="padding:6px 10px;border:1px solid #e2e8f0;text-align:center;">${recogido}</td>
        <td style="padding:6px 10px;border:1px solid #e2e8f0;color:${completo ? "#16a34a" : "#dc2626"};">
          ${completo ? "Completo" : esc(it.motivo ? motivoConNota(it) : "Incompleto")}
        </td>
      </tr>`;
    })
    .join("");
}

/**
 * Correo de CIERRE de recolección. Sale SIEMPRE, con faltantes o sin ellos.
 *
 * Antes solo existía el correo de faltantes, así que un despacho perfecto no
 * generaba ningún correo: el sistema quedaba mudo y era imposible distinguir
 * "salió todo bien" de "el correo está roto". El acuse tiene que ser
 * incondicional para que su ausencia signifique algo.
 *
 * @param {object} despacho - cabecera + `traslados_items`
 */
export async function notificarCierreRecoleccion(despacho) {
  const items = despacho?.traslados_items || [];
  const conFaltante = items.filter(esFaltante);
  const ruta = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
  const resumen = conFaltante.length
    ? `${conFaltante.length} de ${items.length} producto(s) van con faltante.`
    : `Los ${items.length} producto(s) se recolectaron completos.`;

  return sendEmail({
    to: DESTINATARIOS.despachos,
    subject: `Despacho cerrado ${ruta}${conFaltante.length ? ` — ${conFaltante.length} con faltante` : ""}`,
    html: armarHtml({
      despacho,
      titulo: "Recolección finalizada",
      intro: `El despachador cerró la recolección. ${resumen}`,
      filas: filasCierre(items),
      encabezados: ["Ítem", "Producto", "Pedido", "Recolectado", "Estado"],
      // El color de la banda dice el estado antes de leer: verde salió completo,
      // ámbar algo quedó faltando.
      acento: conFaltante.length ? MARCA.ambar : MARCA.verde,
    }),
  });
}

/**
 * Notifica los faltantes de una recolección recién cerrada.
 * Best-effort: no lanza; devuelve un resumen de lo enviado.
 * @param {object} despacho - cabecera + `traslados_items` (con `motivo`)
 */
export async function notificarFaltantesRecoleccion(despacho) {
  const items = (despacho?.traslados_items || []).filter(esFaltante);
  if (items.length === 0) return { enviados: 0, inflados: 0, resultados: {} };

  const rutaResumen = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
  const resultados = {};

  // 1. Compras — TODOS los motivos.
  resultados.compras = await sendEmail({
    to: DESTINATARIOS.compras,
    subject: `Faltantes en despacho ${rutaResumen} (${items.length})`,
    html: armarHtml({
      despacho,
      titulo: "Faltantes reportados en recolección",
      intro: `El despachador cerró la recolección con ${items.length} producto(s) marcados con faltante. Detalle:`,
      filas: filasTabla(items),
      acento: MARCA.ambar,
    }),
  });

  // Inventario fantasma ('inventario_inflado'): ya NO sale un correo suelto a
  // inventarios. Va en el resumen diario de las 23:00 (ver resumenDia.js). Se
  // sigue contando para el log.
  const inflados = items.filter((it) => it.motivo === MOTIVO_INFLADO);

  return {
    enviados: Object.values(resultados).filter((r) => r?.success).length,
    inflados: inflados.length,
    resultados,
  };
}

/* =============================================
   #2 — Correos del cierre de AUDITORÍA y de ERROR de subida a SIESA.
   El error de SIESA va a inventarios EN EL MOMENTO (pide actuar hoy). El
   comparativo va solo al líder de la bodega origen; inventarios lo ve en el
   resumen diario. Best-effort: nunca tumban el flujo.
   ============================================= */

export const ENCABEZADOS_COMPARATIVO = ["Ítem", "Producto", "Enviado (UND)", "Contado (UND)", "Diferencia"];

export const DECISION_LABEL = {
  aprobado: "Aprobado",
  inconsistencia: "Recibido con inconsistencia",
  rechazado: "Rechazado",
};

/** ¿El ítem salió de origen? Misma regla que despacho.service.noSalioDeOrigen. */
function salioDeOrigen(it) {
  if (it.agotado === true) return false;
  if (estaCerradoSinRecolectar(it)) return false;
  if (it.cantidad_despachador != null && Number(it.cantidad_despachador) === 0) return false;
  return true;
}

/**
 * Filas del comparativo Enviado vs Contado (en UND). Enviado = cantidad_despachador
 * × factor (canonicalización estándar); Contado = cantidad_auditor (ya en UND).
 * Solo ítems que salieron de origen + extras agregados por el auditor. Los
 * EXCLUIDOS a mano (siesa_omitido) quedan fuera: el auditor nunca los contó
 * (obtenerDetalle los omite), así que aparecerían como diferencia fantasma
 * "despachó X, contó 0". Misma regla que ocultoParaAuditor en despacho.service.
 */
export function itemsDelComparativo(items) {
  return (items || []).filter(
    (it) =>
      (salioDeOrigen(it) || it.agregado_por_auditor || it.no_recibido) &&
      it.siesa_omitido !== true,
  );
}

/** Enviado vs Contado de un renglón, en UND. Una sola regla para el correo y el resumen diario. */
export function diferenciaComparativo(it) {
  const noRecibido = it.no_recibido === true;
  const enviado = (Number(it.cantidad_despachador) || 0) * (Number(it.factor) || 1);
  const contado = noRecibido ? 0 : (Number(it.cantidad_auditor) || 0);
  return { noRecibido, enviado, contado, dif: contado - enviado };
}

export function filasComparativo(items) {
  return itemsDelComparativo(items)
    .map((it) => {
      const { noRecibido, enviado, contado, dif } = diferenciaComparativo(it);
      const color = noRecibido ? "#b91c1c" : dif === 0 ? "#16a34a" : "#dc2626";
      const extra = [];
      if (it.agregado_por_auditor) extra.push('agregado en el recibo');
      if (noRecibido) extra.push('NO RECIBIDO');
      const extraHtml = extra.length
        ? ` <span style="color:#b91c1c;font-size:11px;font-weight:bold;">(${extra.join(', ')})</span>`
        : "";
      return `
      <tr>
        ${celdaCodigo(it)}
        <td style="padding:6px 10px;border:1px solid #e2e8f0;">${esc(it.descripcion || "—")}${extraHtml}</td>
        <td style="padding:6px 10px;border:1px solid #e2e8f0;text-align:center;">${enviado}</td>
        <td style="padding:6px 10px;border:1px solid #e2e8f0;text-align:center;">${contado}</td>
        <td style="padding:6px 10px;border:1px solid #e2e8f0;text-align:center;color:${color};font-weight:bold;">${dif > 0 ? "+" : ""}${dif}</td>
      </tr>`;
    })
    .join("");
}

/**
 * Correo con la TABLA COMPARATIVA al líder de inventarios, al finalizar la
 * auditoría. El auditor es control documental — este correo es su salida (ya no
 * sube a SIESA, eso lo hizo el despachador). Best-effort.
 * @param {object} despacho - cabecera + traslados_items (con cantidad_auditor ya persistida)
 * @param {"aprobado"|"inconsistencia"|"rechazado"} decision
 * @param {{canastillas?: string|null}} [extra] - resumen de canastillas (038)
 */
export async function enviarComparativoAuditoria(despacho, decision, { canastillas = null } = {}) {
  if (!emailConfigurado()) {
    console.error(
      `[traslados] ⚠️ comparativo NO enviado (despacho ${despacho?.id}): falta EMAIL_USER/PASS`,
    );
    return { success: false };
  }
  const ruta = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
  const decisionTxt = DECISION_LABEL[decision] || decision || "—";

  // Solo el líder de la bodega de donde SALIÓ la mercancía: es quien puede
  // corregir una diferencia del conteo. Inventarios ve TODOS los recibos en el
  // resumen diario de las 23:00, no un correo por recibo. Sede sin líder
  // configurado → no sale correo suelto.
  const to = sinInventarios(destinatariosComparativoDeSede(despacho?.origen));
  if (to.length === 0) return { success: true, omitido: "resumen_diario" };

  return sendEmail({
    to,
    subject: `Recibo finalizado — ${ruta} (${decisionTxt})`,
    html: armarHtml({
      despacho,
      titulo: "Comparativo de recibo",
      // `canastillas` (038): una línea con lo que pasó en las canastillas — las
      // que no cuadraron, no llegaron o llegaron sin estar en la lista.
      intro: `Quien recibe finalizó la revisión (decisión: ${decisionTxt}).${
        canastillas ? ` ${canastillas}` : ""
      } Comparativo Enviado vs Contado (UND):`,
      filas: filasComparativo(despacho?.traslados_items || []),
      encabezados: ENCABEZADOS_COMPARATIVO,
    }),
  });
}

/**
 * Correo de ERROR cuando la subida a SIESA falla al cerrar la recolección
 * (despachador). Incluye el mensaje legible Y el JSON crudo de la respuesta de
 * SIESA. Best-effort.
 * @param {object} despacho
 * @param {{estado?:string, motivo?:string, siesaData?:any, httpStatus?:number}} resultado
 *   - lo que devolvió enviarRequisicion
 */
export async function enviarErrorSiesa(despacho, resultado) {
  if (!emailConfigurado()) {
    console.error(
      `[traslados] ⚠️ error SIESA NO notificado (despacho ${despacho?.id}): falta EMAIL_USER/PASS`,
    );
    return { success: false };
  }
  const ruta = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
  const estado = resultado?.estado || "pendiente";
  const detalle = resultado?.motivo || despacho?.siesa_error || "Sin detalle.";
  const fecha = fechaHoraLegible(despacho.updated_at || Date.now());

  // JSON crudo de la respuesta de SIESA. Solo existe cuando el rechazo vino del
  // ERP: un timeout o un fallo de red no tiene cuerpo que mostrar, y en ese caso
  // se omite el bloque en vez de imprimir "undefined".
  let jsonCrudo = "";
  if (resultado?.siesaData !== undefined) {
    let texto;
    try {
      texto = JSON.stringify(resultado.siesaData, null, 2);
    } catch {
      // Referencias circulares: mejor algo legible que perder el bloque entero.
      texto = String(resultado.siesaData);
    }
    // Tope defensivo: un correo con una respuesta gigante puede ser rechazado por
    // el servidor SMTP. El detalle útil de SIESA viene al principio.
    const TOPE = 20000;
    if (texto.length > TOPE) {
      texto = `${texto.slice(0, TOPE)}\n\n… (truncado, ${texto.length} caracteres en total)`;
    }
    const http = resultado?.httpStatus != null ? ` (HTTP ${esc(String(resultado.httpStatus))})` : "";
    jsonCrudo = `
    <p style="margin:12px 0 6px;font-weight:bold;">JSON crudo de SIESA${http}:</p>
    <pre style="background:#0f172a;color:#e2e8f0;padding:12px;border-radius:6px;font-size:12px;white-space:pre-wrap;word-break:break-word;">${esc(texto)}</pre>`;
  }

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;color:#1e293b;max-width:640px;">
    <h2 style="color:#b91c1c;margin-bottom:4px;">Error al subir el traslado a SIESA</h2>
    <p style="margin:0 0 12px;">La requisición del despacho <b>${esc(String(despacho.id))}</b> (${esc(ruta)}) no se pudo subir a SIESA al cerrar la recolección. Quedó <b>${esc(estado)}</b>; el cron la reintenta, pero puede necesitar revisión manual.</p>
    <table style="margin:8px 0 12px;font-size:14px;">
      <tr><td style="padding:2px 8px;color:#64748b;">Despacho</td><td style="padding:2px 8px;"><b>${esc(String(despacho.id))}</b></td></tr>
      <tr><td style="padding:2px 8px;color:#64748b;">Ruta</td><td style="padding:2px 8px;">${esc(ruta)}</td></tr>
      <tr><td style="padding:2px 8px;color:#64748b;">Fecha</td><td style="padding:2px 8px;">${esc(fecha)}</td></tr>
    </table>
    <p style="margin:0 0 6px;font-weight:bold;">Respuesta de SIESA:</p>
    <pre style="background:#0f172a;color:#e2e8f0;padding:12px;border-radius:6px;font-size:12px;white-space:pre-wrap;word-break:break-word;">${esc(detalle)}</pre>${jsonCrudo}
    <p style="margin-top:16px;font-size:12px;color:#94a3b8;">Correo automático del sistema de Traslados — Merkahorro. No responder.</p>
  </div>`;

  return sendEmail({
    to: DESTINATARIOS.inventarios,
    subject: `⚠️ Error al subir a SIESA — ${ruta} (despacho ${String(despacho.id).slice(0, 8)})`,
    html,
  });
}

/* =============================================
   Alertas por inactividad (las dispara el barrido — ver alertas.service.js)
   ============================================= */

/**
 * Correo de traslado estancado. Plantilla propia y sin tabla de ítems, a
 * propósito: el lector no tiene que revisar productos, tiene que ir a destrabar
 * un traslado. Lo único que necesita es CUÁL, CUÁNTO lleva y QUÉ falta hacer.
 *
 * @param {object} p
 * @param {object} p.despacho    - cabecera (id, origen, destino, disponible_at)
 * @param {string} p.titulo
 * @param {string} p.queFalta    - la acción concreta que nadie hizo
 * @param {number} p.horas       - umbral configurado que se superó
 * @param {number} p.horasReales - cuánto lleva realmente esperando
 */
function armarHtmlAlerta({ despacho, titulo, queFalta, horas, horasReales }) {
  const ruta = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
  const desde = fechaHoraLegible(despacho.disponible_at || despacho.created_at);

  return envolverMarca(`
    ${encabezadoMarca({ titulo: `⏱ ${titulo}`, acento: MARCA.ambar })}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        <td style="padding:20px 26px 6px;">
          <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:${MARCA.texto};">${esc(queFalta)}</p>

          <!-- El dato que importa, grande: cuánto lleva parado. Es lo que decide
               si esto se atiende ahora o después. -->
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                 style="background:#fff8ec;border:1px solid ${MARCA.ambar};border-radius:10px;margin-bottom:18px;">
            <tr>
              <td style="padding:14px 18px;">
                <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#9a5b00;">
                  Tiempo sin atender
                </div>
                <div style="margin-top:2px;font-size:26px;font-weight:800;line-height:1.1;color:#9a5b00;">
                  ${esc(horasReales)} h
                </div>
                <div style="margin-top:3px;font-size:12px;color:${MARCA.textoSuave};">
                  El aviso está configurado en ${esc(horas)} h
                </div>
              </td>
            </tr>
          </table>

          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                 style="background:${MARCA.fondo};border-radius:10px;">
            <tr><td style="padding:12px 18px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                ${filaDato("Ruta", esc(ruta), true)}
                ${filaDato("Esperando desde", esc(desde))}
                ${filaDato("Traslado", `<span style="font-family:monospace;font-size:11px;">${esc(String(despacho.id))}</span>`)}
              </table>
            </td></tr>
          </table>
        </td>
      </tr>
    </table>
    ${pieMarca("Las horas de este aviso se configuran en el panel de administración, sección Alertas.")}
  `);
}

/**
 * Destinatarios de una alerta: los que cargó el encargado en el panel, o los de
 * despachos si la lista está vacía. El fallback importa — una alerta configurada
 * sin correos que no le llega a nadie es peor que no tener la alerta, porque el
 * panel dice que está activa.
 */
const destinatariosAlerta = (correos) =>
  correos?.length ? correos : DESTINATARIOS.despachos;

/**
 * Nadie inició la recolección. Best-effort: devuelve { success }, no lanza.
 * @param {object} despacho
 * @param {{horas:number, horasReales:number, correos:string[]}} cfg
 */
export async function notificarSinIniciarRecoleccion(despacho, { horas, horasReales, correos }) {
  const ruta = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
  return sendEmail({
    to: destinatariosAlerta(correos),
    subject: `⏱ Traslado sin recolectar hace ${horasReales} h — ${ruta}`,
    html: armarHtmlAlerta({
      despacho,
      titulo: "Nadie inició la recolección",
      queFalta:
        "El traslado está disponible en el panel del despachador y todavía ningún " +
        "despachador lo tomó. Hay que asignarlo o averiguar por qué quedó parado.",
      horas,
      horasReales,
    }),
  });
}

/**
 * El despachador cerró y nadie empezó a auditar. Best-effort.
 * @param {object} despacho
 * @param {{horas:number, horasReales:number, correos:string[]}} cfg
 */
export async function notificarSinIniciarAuditoria(despacho, { horas, horasReales, correos }) {
  const ruta = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
  return sendEmail({
    to: destinatariosAlerta(correos),
    subject: `⏱ Traslado sin recibir hace ${horasReales} h — ${ruta}`,
    html: armarHtmlAlerta({
      despacho,
      titulo: "Nadie inició el recibo",
      queFalta:
        "La recolección ya cerró y la mercancía está esperando que en la sede de " +
        "destino la reciban y la cuenten. Nadie abrió todavía este traslado en el panel de recibo.",
      horas,
      horasReales,
    }),
  });
}

/**
 * Dispara TODOS los correos del cierre de recolección y deja en el log qué pasó
 * con cada uno. Nunca lanza: el correo no puede tumbar el flujo de negocio.
 * @param {object} despacho
 */
export async function notificarRecoleccionCerrada(despacho) {
  if (!emailConfigurado()) {
    console.error(
      `[traslados] ⚠️ despacho ${despacho?.id} cerrado SIN notificar: falta configurar EMAIL_USER/EMAIL_PASS`,
    );
    return { cierre: false, faltantes: 0 };
  }

  const [cierre, faltantes] = await Promise.all([
    notificarCierreRecoleccion(despacho).catch((e) => ({ success: false, error: e.message })),
    notificarFaltantesRecoleccion(despacho).catch((e) => {
      console.error("[traslados] correo de faltantes falló:", e.message);
      return { enviados: 0 };
    }),
  ]);

  console.log(
    `[traslados] despacho ${despacho?.id}: cierre=${cierre?.success ? "enviado" : "FALLÓ"}, ` +
      `correos de faltantes=${faltantes?.enviados ?? 0}`,
  );

  return { cierre: Boolean(cierre?.success), faltantes: faltantes?.enviados ?? 0 };
}

/* =============================================
   «Cerrar traslado» del despachador (056)

   Aviso de que una parte de Llano se cerró SIN completar: lo recolectado sigue su camino y lo que
   nadie tocó quedó «Cerrado sin recolectar». Va a inventarios y logística (DESTINATARIOS.cierreSinCompletar).
   Best-effort: nunca lanza ni revierte el cierre.
   ============================================= */

const TD = "padding:6px 10px;border:1px solid #e2e8f0;";

/** Cantidad con su unidad de medida ("12 UND", "3 P25"); sin unidad, solo el número. */
const cantidadConUm = (cantidad, it) =>
  `${num(cantidad)}${it?.unidad_medida ? ` ${esc(it.unidad_medida)}` : ""}`;

function tablaProductos({ titulo, color, filas, vacio }) {
  const cuerpo = filas.length
    ? filas.join("")
    : `<tr><td colspan="3" style="${TD}color:${MARCA.textoSuave};">${esc(vacio)}</td></tr>`;
  return `
    <p style="margin:18px 0 6px;font-size:13px;font-weight:700;color:${color};">${esc(titulo)}</p>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0"
           style="border-collapse:collapse;width:100%;font-size:13px;">
      <thead><tr style="background:${MARCA.medio};color:${MARCA.blanco};">
        <th style="padding:9px 10px;font-size:11px;text-align:left;">ÍTEM</th>
        <th style="padding:9px 10px;font-size:11px;text-align:left;">PRODUCTO</th>
        <th style="padding:9px 10px;font-size:11px;text-align:center;">CANTIDAD</th>
      </tr></thead>
      <tbody>${cuerpo}</tbody>
    </table>`;
}

/**
 * Separa los renglones de una parte cerrada: lo que SALIÓ (cantidad recolectada > 0) y lo que quedó
 * «Cerrado sin recolectar». El resto (agotados, en cero con motivo, etc.) no se lista.
 */
export function partirRenglonesCierre(items) {
  const lista = items || [];
  return {
    enviados: lista.filter((it) => !estaCerradoSinRecolectar(it) && Number(it.cantidad_despachador) > 0),
    faltantes: lista.filter(estaCerradoSinRecolectar),
  };
}

/**
 * HTML del correo «Traslado cerrado sin completar». Se exporta aparte para poder verlo sin enviarlo.
 *
 * @param {object} despacho - cabecera + `traslados_items` (parte_num, origen, destino, id)
 * @param {{usuario: string, cerradoAt?: string|Date, inactivo?: boolean}} cierre - `inactivo`: la parte
 *   quedó congelada porque no se recolectó nada (se puede reactivar desde el Monitor)
 */
export function htmlTrasladoCerradoSinCompletar(despacho, { usuario, cerradoAt, inactivo = false } = {}) {
  const { enviados, faltantes } = partirRenglonesCierre(despacho?.traslados_items);
  const ruta = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
  const parte = despacho.parte_num ?? 1;
  const cuando = fechaHoraLegible(cerradoAt || Date.now());
  const intro = inactivo
    ? "El despachador cerró esta parte sin recolectar nada: no se envió ningún producto. La parte quedó inactiva y se puede reactivar desde el Monitor."
    : `El despachador cerró esta parte sin completarla: ${enviados.length} producto(s) se enviaron y ${faltantes.length} quedaron «Cerrado sin recolectar».`;

  const filasEnviados = enviados.map(
    (it) => `
      <tr>
        ${celdaCodigo(it)}
        <td style="${TD}">${esc(it.descripcion || "—")}</td>
        <td style="${TD}text-align:center;">${cantidadConUm(it.cantidad_despachador, it)}</td>
      </tr>`,
  );
  const filasFaltantes = faltantes.map(
    (it) => `
      <tr>
        ${celdaCodigo(it)}
        <td style="${TD}">${esc(it.descripcion || "—")}</td>
        <td style="${TD}text-align:center;">${cantidadConUm(it.cantidad_admin, it)}</td>
      </tr>`,
  );

  return envolverMarca(`
    ${encabezadoMarca({ titulo: "Traslado cerrado sin completar", acento: MARCA.ambar })}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        <td style="padding:20px 26px 8px;">
          <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:${MARCA.texto};">${esc(intro)}</p>
          <table role="presentation" cellpadding="0" cellspacing="0" border="0"
                 style="margin:0 0 6px;background:${MARCA.fondo};border-radius:10px;padding:4px 14px;width:100%;">
            <tr><td style="padding:8px 14px 2px;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                ${filaDato("Ruta", esc(ruta), true)}
                ${filaDato("Parte", esc(String(parte)))}
                ${filaDato("Cerrado por", esc(usuario || "—"))}
                ${filaDato("Fecha", esc(cuando))}
                ${filaDato("Despacho", `<span style="font-family:monospace;font-size:11px;">${esc(String(despacho.id))}</span>`)}
              </table>
            </td></tr>
          </table>
          ${tablaProductos({
            titulo: `Productos enviados (${enviados.length})`,
            color: "#16a34a",
            filas: filasEnviados,
            vacio: "No se envió ningún producto.",
          })}
          ${tablaProductos({
            titulo: `Productos «Cerrado sin recolectar» (${faltantes.length})`,
            color: "#dc2626",
            filas: filasFaltantes,
            vacio: "Ninguno.",
          })}
        </td>
      </tr>
    </table>
    ${pieMarca("Lo marcado «Cerrado sin recolectar» no cuenta como faltante de inventario.")}
  `);
}

/**
 * Avisa que una parte se cerró sin completar. Best-effort: nunca lanza.
 * @param {object} despacho - cabecera + `traslados_items` (leída DESPUÉS del cierre)
 * @param {{usuario: string, cerradoAt?: string|Date, inactivo?: boolean}} cierre
 * @returns {Promise<{enviado: boolean}>}
 */
export async function notificarTrasladoCerradoSinCompletar(despacho, cierre = {}) {
  try {
    if (!emailConfigurado()) {
      console.error(
        `[traslados] ⚠️ despacho ${despacho?.id} cerrado sin completar SIN notificar: falta configurar EMAIL_USER/EMAIL_PASS`,
      );
      return { enviado: false };
    }
    const ruta = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
    const r = await sendEmail({
      to: DESTINATARIOS.cierreSinCompletar,
      subject: `Traslado cerrado sin completar — Parte ${despacho.parte_num ?? 1} ${ruta}`,
      html: htmlTrasladoCerradoSinCompletar(despacho, cierre),
    });
    return { enviado: Boolean(r?.success) };
  } catch (err) {
    console.error("[traslados] correo de cierre sin completar falló:", err.message);
    return { enviado: false };
  }
}

/**
 * HTML del correo del manifiesto. Se exporta aparte de `enviarManifiestoCarga`
 * para poder verlo sin mandar un correo de verdad: revisar el maquetado no puede
 * depender de dispararlo.
 *
 * El correo lleva TODOS los campos del manifiesto, no un resumen.
 *
 * El PDF lo genera el navegador del despachador y puede no llegar (una versión
 * vieja del front, un error de jsPDF, un cierre desde un equipo raro). Cuando eso
 * pasa, este correo es el ÚNICO registro que le queda a inventarios de quién se
 * llevó la carga — y con placa y nombre de pila no se rastrea un camión. Así que
 * el cuerpo se sostiene solo: el adjunto es la comodidad, no el contenido.
 *
 * @param {object} despacho    - cabecera + traslados_items
 * @param {object} manifiesto  - fila de traslados_manifiestos
 * @param {boolean} conAdjunto - si el PDF viaja adjunto (cambia el primer párrafo)
 */
export function htmlManifiestoCarga(despacho, manifiesto, conAdjunto) {
  const ruta = `${nombreSede(despacho?.origen)} → ${nombreSede(despacho?.destino)}`;
  const numero = String(manifiesto?.despacho_id || despacho?.id || "").slice(0, 8).toUpperCase();
  const pesoKg = Number(manifiesto?.peso_kg || 0).toLocaleString("es-CO");
  // Los EXCLUIDOS a mano (siesa_omitido) no viajan en el camión: no cuentan como
  // cargados ni en el total. El manifiesto debe reflejar lo que sube, no lo que
  // el admin sacó del envío.
  const items = (despacho?.traslados_items || []).filter((it) => !it.siesa_omitido);
  const renglonesCargados = items.filter((it) => Number(it.cantidad_despachador) > 0).length;

  const bloque = (titulo, filas) => `
    <p style="margin:18px 0 6px;font-size:11px;font-weight:700;letter-spacing:0.06em;
              text-transform:uppercase;color:${MARCA.medio};">${esc(titulo)}</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
           style="background:${MARCA.fondo};border-radius:10px;">
      <tr><td style="padding:8px 14px;">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
          ${filas.join("")}
        </table>
      </td></tr>
    </table>`;

  const dato = (etiqueta, valor, destacado = false) =>
    filaDato(etiqueta, esc(valor || "—"), destacado);

  // `ruta` va sin escapar acá a propósito: `encabezadoMarca` escapa el título por
  // su cuenta, y pasárselo ya escapado lo escapaba dos veces.
  return envolverMarca(`
    ${encabezadoMarca({ titulo: `Manifiesto de carga — ${ruta}` })}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr><td style="padding:20px 26px 8px;">
        <p style="margin:0 0 4px;font-size:14px;color:${MARCA.texto};line-height:1.5;">
          El camión se cargó y el traslado se subió a SIESA.
          ${
            conAdjunto
              ? "El manifiesto va adjunto en PDF; abajo están los mismos datos."
              : `<b style="color:${MARCA.rojo};">El PDF no se pudo adjuntar</b>, así que el detalle completo va en este cuerpo.`
          }
        </p>

        ${bloque("Despacho", [
          dato("Nº de despacho", numero, true),
          dato("Ruta", ruta),
          dato("Fecha de carga", fechaHoraLegible(manifiesto?.created_at || Date.now())),
          dato("Renglones cargados", `${renglonesCargados} de ${items.length}`),
        ])}

        ${bloque("Viaje", [
          dato("Origen", manifiesto?.origen_viaje || nombreSede(despacho.origen)),
          dato("Destino", manifiesto?.destino_viaje || nombreSede(despacho.destino)),
          dato("Ciudad", manifiesto?.ciudad),
          dato("Municipio", manifiesto?.municipio),
          dato("Peso total declarado", `${pesoKg} kg`, true),
          ...(manifiesto?.observaciones ? [dato("Observaciones", manifiesto.observaciones)] : []),
        ])}

        ${bloque("Vehículo", [
          dato("Placa", manifiesto?.placa, true),
          dato("Marca", manifiesto?.marca),
          dato("Clase", manifiesto?.clase),
          dato("Tipo", manifiesto?.tipo),
          dato("Color", manifiesto?.color),
          dato("Carrocería", manifiesto?.carroceria),
        ])}

        ${bloque("Conductor", [
          dato("Nombre", manifiesto?.conductor_nombre, true),
          dato("Cédula", manifiesto?.conductor_documento),
          dato("Licencia", manifiesto?.conductor_licencia),
          dato("Teléfono", manifiesto?.conductor_telefono),
          dato("Ciudad", manifiesto?.conductor_ciudad),
          dato("Dirección", manifiesto?.conductor_direccion),
        ])}

        ${bloque("Despachador (quien entrega)", [
          dato("Nombre", manifiesto?.despachador_nombre, true),
          dato("Cédula", manifiesto?.despachador_documento),
          dato("Teléfono", manifiesto?.despachador_telefono),
        ])}
      </td></tr>
    </table>
    ${pieMarca("Documento interno — no reemplaza al manifiesto electrónico del RNDC.")}
  `);
}

/**
 * Correo con el PDF del MANIFIESTO DE CARGA a inventarios, al cargar el camión.
 *
 * El PDF lo genera el frontend (una sola fuente del layout) y lo manda en base64
 * dentro del request de cierre; acá se adjunta. Best-effort: el despacho YA se
 * cerró y se subió a SIESA cuando esto corre — si el correo o el adjunto fallan,
 * se loguea y no se revierte nada.
 *
 * @param {object} despacho    - cabecera + traslados_items (ruta y conteo de renglones)
 * @param {object} manifiesto  - fila de traslados_manifiestos (camión / conductor / viaje)
 * @param {string} [pdfBase64] - el PDF ya generado, en base64 (sin prefijo data:)
 */
export async function enviarManifiestoCarga(despacho, manifiesto, pdfBase64) {
  if (!emailConfigurado()) {
    console.error(
      `[traslados] ⚠️ manifiesto NO enviado (despacho ${despacho?.id}): falta EMAIL_USER/PASS`,
    );
    return { success: false };
  }

  const ruta = `${nombreSede(despacho?.origen)} → ${nombreSede(despacho?.destino)}`;
  const numero = String(manifiesto?.despacho_id || despacho?.id || "").slice(0, 8).toUpperCase();

  const attachments = pdfBase64
    ? [{ filename: `manifiesto-${numero}.pdf`, content: pdfBase64, encoding: "base64" }]
    : undefined;

  if (!attachments) {
    console.error(
      `[traslados] ⚠️ manifiesto ${despacho?.id}: se manda SIN PDF adjunto (no llegó del cliente)`,
    );
  }

  // Inventarios ve los camiones del día en el resumen de las 23:00; acá solo van
  // los que necesitan el PDF en el momento. Ver DESTINATARIOS.manifiesto.
  const to = sinInventarios(DESTINATARIOS.manifiesto);
  if (to.length === 0) return { success: true, omitido: "resumen_diario" };

  return sendEmail({
    to,
    subject: `Manifiesto de carga — ${ruta} (despacho ${numero})`,
    html: htmlManifiestoCarga(despacho, manifiesto, Boolean(attachments)),
    attachments,
  });
}

/* =============================================
   Envío INCIERTO: SIESA no respondió

   Un timeout no es un fallo, es una incógnita: SIESA pudo haber procesado la
   salida y haberse cortado solo la respuesta. El despacho queda en 'incierto' y
   el cron no lo levanta (ver sql/033).

   POR QUÉ ESTE CORREO EXISTE, con nombre y fecha. El 09/09/2026 el despacho
   5f4ed946 (Copacabana → Girardota Parque) dio timeout a las 07:24. La salida
   SÍ había entrado (CTS 4808) y nuestra base no se enteró. Nadie recibió nada:
   `enviarErrorSiesa` solo se dispara con 'fallido' o 'pendiente', así que el
   único estado que EXIGE una persona era el único que no llamaba a ninguna. El
   traslado estuvo parado 1 h 40 hasta que alguien en Parque lo notó solo, entró
   al ERP y creó la entrada (CTE 1474) a mano.

   Son CUATRO momentos distintos y cada uno pide algo distinto de quien lee. Un
   correo único que dijera "hubo un problema" reproduciría el incidente: la
   persona va al ERP y hace a mano lo que el sistema estaba por hacer solo.
   ============================================= */

const INCIERTO_COPY = {
  // Recién ocurrió el timeout. Lo IMPORTANTE es pedir que NO toque el ERP
  // todavía: el barrido verifica contra SIESA en los próximos minutos.
  detectado: {
    titulo: "SIESA no respondió — verificando",
    acento: MARCA.ambar,
    encabezado:
      "El envío a SIESA no recibió respuesta, así que <b>no se sabe</b> si la salida entró. " +
      "No se reintenta a ciegas: mandarla de nuevo dejaría el movimiento duplicado en el ERP.",
    accion:
      "<b>No cree la entrada a mano todavía.</b> El sistema le pregunta a SIESA qué documentos " +
      "existen y lo resuelve solo en los próximos minutos. Le llega un segundo correo con el " +
      "resultado, sea cual sea.",
  },
  // El par ya estaba cerrado en el ERP. No hay nada que hacer.
  resuelto: {
    titulo: "Resuelto solo — el traslado ya está en SIESA",
    acento: MARCA.verde,
    encabezado:
      "Se verificó contra el ERP: los dos documentos del tránsito existen. El despacho quedó " +
      "cerrado como subido.",
    accion: "<b>No hay que hacer nada.</b> Este correo cierra el aviso anterior.",
  },
  // La salida estaba; falta la entrada y el sistema la va a crear.
  continua: {
    titulo: "Salida confirmada — el sistema completa la entrada",
    acento: MARCA.verde,
    encabezado:
      "Se verificó contra el ERP: la <b>salida sí entró</b> a SIESA. La entrada todavía no existe, " +
      "así que el traslado volvió a la cola para que el sistema la cree.",
    accion:
      "<b>No cree la entrada a mano.</b> La salida ya quedó anclada, así que no se va a subir dos " +
      "veces. Si en una hora el panel sigue sin cerrar, ahí sí revise.",
  },
  // El sistema no puede seguir solo. Acá SÍ hace falta una persona.
  trabado: {
    titulo: "SIESA no respondió — hace falta revisarlo",
    acento: MARCA.rojo,
    encabezado:
      "El envío no recibió respuesta y la verificación contra el ERP <b>no alcanzó</b> para " +
      "destrabarlo solo.",
    accion:
      "Busque este traslado en SIESA y resuélvalo desde el panel del despacho, en " +
      "<b>Envío a SIESA</b>. Lo que responda se contrasta contra el ERP antes de aplicarse.",
  },
};

/**
 * Correo del envío INCIERTO, en sus cuatro momentos.
 *
 * Best-effort como todos: una caída de SMTP no cambia el estado del despacho.
 *
 * @param {object} despacho - cabecera (id, origen, destino, siesa_error, updated_at)
 * @param {object} p
 * @param {"detectado"|"resuelto"|"continua"|"trabado"} p.situacion
 * @param {string} [p.detalle]      - el porqué concreto (mensaje de error o del barrido)
 * @param {string} [p.salidaDocto]  - consecutivo de la CTS, si se conoce
 * @param {string} [p.entradaDocto] - consecutivo de la CTE, si se conoce
 */
export async function enviarInciertoSiesa(despacho, { situacion, detalle, salidaDocto, entradaDocto } = {}) {
  const copy = INCIERTO_COPY[situacion];
  if (!copy) {
    console.error(`[traslados] situación de incierto desconocida: ${situacion}`);
    return { success: false };
  }
  if (!emailConfigurado()) {
    console.error(
      `[traslados] ⚠️ incierto (${situacion}) NO notificado (despacho ${despacho?.id}): falta EMAIL_USER/PASS`,
    );
    return { success: false };
  }

  const ruta = `${nombreSede(despacho.origen)} → ${nombreSede(despacho.destino)}`;
  const texto = detalle || despacho?.siesa_error || "Sin detalle.";

  // El uuid COMPLETO, no los primeros 8. Es lo que se busca en las notas del
  // documento dentro del ERP, y medio uuid no sirve para buscar.
  const filas = [
    filaDato("Despacho", `<span style="font-family:monospace;">${esc(String(despacho.id))}</span>`, true),
    filaDato("Ruta", esc(ruta)),
    filaDato("Fecha", esc(fechaHoraLegible(despacho.updated_at || Date.now()))),
    salidaDocto ? filaDato("Salida (CTS)", `<b>${esc(salidaDocto)}</b>`) : "",
    entradaDocto ? filaDato("Entrada (CTE)", `<b>${esc(entradaDocto)}</b>`) : "",
  ].join("");

  const html = envolverMarca(`
    ${encabezadoMarca({ titulo: copy.titulo, acento: copy.acento })}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
      <tr>
        <td style="padding:20px 26px 6px;">
          <p style="margin:0 0 16px;font-size:14px;line-height:1.6;color:${MARCA.texto};">${copy.encabezado}</p>

          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px;">
            ${filas}
          </table>

          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
                 style="background:#f8fafc;border:1px solid ${MARCA.borde};border-radius:10px;margin-bottom:18px;">
            <tr>
              <td style="padding:14px 18px;font-size:13px;line-height:1.6;color:${MARCA.texto};">
                ${copy.accion}
              </td>
            </tr>
          </table>

          <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:${MARCA.textoSuave};">Detalle técnico</p>
          <pre style="background:#0f172a;color:#e2e8f0;padding:12px;border-radius:8px;font-size:12px;white-space:pre-wrap;word-break:break-word;margin:0;">${esc(texto)}</pre>
        </td>
      </tr>
    </table>
    ${pieMarca()}`);

  return sendEmail({
    to: DESTINATARIOS.inventarios,
    subject: `${copy.acento === MARCA.verde ? "✅" : "⚠️"} ${copy.titulo} — ${ruta} (despacho ${String(despacho.id).slice(0, 8)})`,
    html,
  });
}
