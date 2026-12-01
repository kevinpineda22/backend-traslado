import { nombreSede } from "../config/flujos.js";
import { horaLegible, fechaHoraLegible } from "../config/tiempo.js";
import {
  filasTabla,
  filasComparativo,
  itemsDelComparativo,
  diferenciaComparativo,
  ENCABEZADOS_FALTANTES,
  ENCABEZADOS_COMPARATIVO,
  DECISION_LABEL,
} from "./notificacionesTraslado.service.js";

/* =============================================================================
   Resumen del día de Traslados para INVENTARIOS — lógica pura (sin I/O).

   Inventarios dejó de recibir correos sueltos durante el día (inventario
   fantasma, comparativo de cada recibo, manifiesto de cada camión). Todo eso
   llega ahora en UN correo a las 23:00, que arma backend-woocommerce y que
   incluye esta sección. Los avisos de SIESA (error, envío incierto) siguen
   saliendo EN EL MOMENTO: piden que alguien destrabe un traslado hoy, no mañana.

   El resumen se arma desde la BASE, no desde los correos que "habrían salido":
   así no depende de que el SMTP haya funcionado durante el día, y un despacho
   re-finalizado aparece una vez con su estado final, no dos.

   Por qué el recibo muestra SOLO los renglones con diferencia: un día normal son
   varios recibos de cientos de productos. En correos sueltos se aguantaba; todos
   juntos son miles de filas que cuadran tapando las tres que no. Se dice cuántos
   cuadraron para que "no aparece" nunca se lea como "no se contó".
   ============================================================================= */

export const DECISION_POR_ESTADO = {
  Auditado: "aprobado",
  Recibido_con_inconsistencia: "inconsistencia",
  Rechazado: "rechazado",
};

const MOTIVO_INFLADO = "inventario_inflado";
const TOPE_SIESA = 30;
const TOPE_IDS_AVISADOS = 200; // = el .limit() de traerSiesaAbiertos
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Valida el cuerpo de POST /v1/resumen-dia/avisados. Devuelve `{ ids }` sin
 * repetidos, o `{ error }` con el porqué.
 */
export function idsAvisadosDelCuerpo(cuerpo) {
  const ids = cuerpo?.ids;
  if (!Array.isArray(ids) || ids.length === 0) return { error: "ids debe ser una lista no vacía." };
  if (ids.length > TOPE_IDS_AVISADOS) return { error: `Máximo ${TOPE_IDS_AVISADOS} ids por llamada.` };
  const malo = ids.find((id) => typeof id !== "string" || !UUID.test(id));
  if (malo !== undefined) return { error: `id inválido: ${String(malo).slice(0, 60)}` };
  return { ids: [...new Set(ids.map((id) => id.toLowerCase()))] };
}

const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const ruta = (d) => `${nombreSede(d?.origen)} → ${nombreSede(d?.destino)}`;
const corto = (id) => String(id || "").slice(0, 8).toUpperCase();

/**
 * Agrupa lo que pasó en el día.
 *
 * @param {object} p
 * @param {string} p.fecha          AAAA-MM-DD (Colombia)
 * @param {Array}  p.recolecciones  despachos cuya recolección cerró hoy, con `traslados_items`
 * @param {Array}  p.recibos        despachos cuyo recibo se firmó hoy, con `traslados_items` y `canastillas` (texto|null)
 * @param {Array}  p.manifiestos    filas de traslados_manifiestos creadas hoy, con `traslados_despachos` {origen,destino}
 * @param {Array}  p.siesaAbiertos  despachos abiertos en SIESA que NUNCA se le avisaron a inventarios (sql/052)
 */
export function armarResumenDia({
  fecha,
  recolecciones = [],
  recibos = [],
  manifiestos = [],
  siesaAbiertos = [],
}) {
  const inflados = recolecciones
    .map((d) => ({
      despacho: d,
      items: (d.traslados_items || []).filter((it) => it.motivo === MOTIVO_INFLADO),
    }))
    .filter((g) => g.items.length > 0);

  const recibosResumen = recibos.map((d) => {
    const renglones = itemsDelComparativo(d.traslados_items);
    const conDiferencia = renglones.filter((it) => {
      const { noRecibido, dif } = diferenciaComparativo(it);
      return noRecibido || dif !== 0 || it.agregado_por_auditor;
    });
    return {
      despacho: d,
      decision: DECISION_POR_ESTADO[d.estado] || d.estado,
      canastillas: d.canastillas || null,
      total: renglones.length,
      conDiferencia,
    };
  });

  const porDecision = { aprobado: 0, inconsistencia: 0, rechazado: 0 };
  for (const r of recibosResumen) {
    if (r.decision in porDecision) porDecision[r.decision] += 1;
  }

  const totales = {
    recolecciones_con_inflado: inflados.length,
    productos_inflados: inflados.reduce((s, g) => s + g.items.length, 0),
    recibos: recibosResumen.length,
    recibos_por_decision: porDecision,
    recibos_con_diferencias: recibosResumen.filter((r) => r.conDiferencia.length > 0).length,
    manifiestos: manifiestos.length,
    siesa_abiertos: siesaAbiertos.length,
  };

  return {
    fecha,
    inflados,
    recibos: recibosResumen,
    manifiestos,
    siesaAbiertos,
    totales,
    sin_novedades:
      inflados.length === 0 &&
      recibosResumen.length === 0 &&
      manifiestos.length === 0 &&
      siesaAbiertos.length === 0,
  };
}

// =============================================================================
// HTML — fragmento con estilos en línea (Outlook ignora <style>). Lo envuelve
// backend-woocommerce junto con la sección de Ecommerce.
// =============================================================================

const TH = 'style="text-align:left;padding:6px 8px;background:#f3f4f6;border:1px solid #e5e7eb;font-size:12px"';
const TD = 'style="padding:6px 8px;border:1px solid #e5e7eb;font-size:13px;vertical-align:top"';
const TD_MONO = 'style="padding:6px 8px;border:1px solid #e5e7eb;font-size:12px;vertical-align:top;font-family:monospace"';
const H4 = 'style="font-size:14px;margin:18px 0 6px;color:#111827"';
const SUB = 'style="font-size:13px;margin:10px 0 4px;color:#374151"';
const NADA = 'style="font-size:13px;color:#6b7280;margin:4px 0 12px"';

const tabla = (encabezados, filas) =>
  `<table style="border-collapse:collapse;width:100%;margin-bottom:12px">
<tr>${encabezados.map((h) => `<th ${TH}>${esc(h)}</th>`).join("")}</tr>
${filas}</table>`;

function seccionInflados(inflados) {
  const titulo = `<h4 ${H4}>Inventario fantasma detectado en la recolección</h4>`;
  if (!inflados.length) return `${titulo}<p ${NADA}>Ningún despachador marcó inventario fantasma hoy.</p>`;
  const bloques = inflados
    .map(
      ({ despacho, items }) => `<p ${SUB}><strong>${esc(ruta(despacho))}</strong> · cerró ${esc(
        horaLegible(despacho.recoleccion_finalizada_at),
      )} · despacho ${esc(corto(despacho.id))}</p>
${tabla(ENCABEZADOS_FALTANTES, filasTabla(items))}`,
    )
    .join("");
  return `${titulo}<p style="font-size:13px;margin:0 0 6px">El sistema decía que había y en la bodega no estaba: revise la existencia física.</p>${bloques}`;
}

function seccionRecibos(recibos) {
  const titulo = `<h4 ${H4}>Recibos finalizados</h4>`;
  if (!recibos.length) return `${titulo}<p ${NADA}>Hoy no se finalizó ningún recibo.</p>`;
  const bloques = recibos
    .map((r) => {
      const d = r.despacho;
      const decision = DECISION_LABEL[r.decision] || r.decision;
      const color = r.decision === "aprobado" ? "#374151" : "#b91c1c";
      const cuadraron = r.total - r.conDiferencia.length;
      const encabezado = `<p ${SUB}><strong>${esc(ruta(d))}</strong> · ${esc(
        horaLegible(d.auditoria_finalizada_at),
      )} · <span style="color:${color};font-weight:bold">${esc(decision)}</span> · despacho ${esc(corto(d.id))}</p>`;
      const canastillas = r.canastillas
        ? `<p style="font-size:12px;margin:0 0 4px;color:#4b5563">${esc(r.canastillas)}</p>`
        : "";
      if (!r.conDiferencia.length) {
        return `${encabezado}${canastillas}<p ${NADA}>Los ${r.total} producto(s) cuadraron: lo contado es igual a lo enviado.</p>`;
      }
      return `${encabezado}${canastillas}
<p style="font-size:12px;margin:0 0 4px;color:#4b5563">${r.conDiferencia.length} con diferencia · ${cuadraron} cuadraron (no se listan).</p>
${tabla(ENCABEZADOS_COMPARATIVO, filasComparativo(r.conDiferencia))}`;
    })
    .join("");
  return `${titulo}${bloques}`;
}

function seccionManifiestos(manifiestos) {
  const titulo = `<h4 ${H4}>Camiones cargados (manifiestos)</h4>`;
  if (!manifiestos.length) return `${titulo}<p ${NADA}>Hoy no se cargó ningún camión.</p>`;
  const filas = manifiestos
    .map(
      (m) => `<tr>
<td ${TD}>${esc(horaLegible(m.created_at))}</td>
<td ${TD}>${esc(ruta(m.traslados_despachos))}</td>
<td ${TD}>${esc(m.placa || "—")}</td>
<td ${TD}>${esc(m.conductor_nombre || "—")}</td>
<td ${TD}>${esc(m.despachador_nombre || "—")}</td>
<td ${TD}>${m.peso_kg == null ? "—" : esc(Number(m.peso_kg))}</td>
<td ${TD_MONO}>${esc(corto(m.despacho_id))}</td>
</tr>`,
    )
    .join("");
  return `${titulo}${tabla(["Hora", "Ruta", "Placa", "Conductor", "Despachador", "Peso (kg)", "Despacho"], filas)}
<p style="font-size:12px;color:#6b7280;margin:0 0 12px">El PDF de cada manifiesto se descarga desde el módulo de Traslados.</p>`;
}

function seccionSiesa(abiertos) {
  const titulo = `<h4 ${H4}>Traslados sin cerrar en SIESA que no se le avisaron</h4>`;
  if (!abiertos.length) {
    return `${titulo}<p ${NADA}>Ninguno. Los problemas de SIESA de hoy ya le llegaron por correo en el momento y no se repiten acá.</p>`;
  }
  const visibles = abiertos.slice(0, TOPE_SIESA);
  const filas = visibles
    .map((d) => {
      const error = String(d.siesa_error || "").slice(0, 160);
      return `<tr>
<td ${TD}>${esc(ruta(d))}</td>
<td ${TD}><strong>${esc(d.siesa_estado)}</strong></td>
<td ${TD}>${esc(d.siesa_intentos ?? 0)}</td>
<td ${TD}>${esc(fechaHoraLegible(d.updated_at))}</td>
<td ${TD}>${esc(error || "—")}</td>
<td ${TD_MONO}>${esc(corto(d.id))}</td>
</tr>`;
    })
    .join("");
  const resto =
    abiertos.length > visibles.length
      ? `<p style="font-size:12px;color:#6b7280">… y ${abiertos.length - visibles.length} más. Véalos en el panel de Traslados.</p>`
      : "";
  return `${titulo}<p style="font-size:13px;margin:0 0 6px">Estos quedaron abiertos <b>sin que le llegara un correo</b> (por ejemplo, el sistema agotó los reintentos). Se listan una sola vez: no vuelven a aparecer en el resumen de mañana.</p>
${tabla(["Ruta", "Estado", "Intentos", "Última novedad", "Detalle", "Despacho"], filas)}${resto}`;
}

/** Fragmento HTML de la sección Traslados. */
export function renderResumenHtml(resumen) {
  if (resumen.sin_novedades) {
    return `<p style="font-size:14px">Hoy no hubo recolecciones con inventario fantasma, recibos finalizados ni camiones cargados, y no hay traslados de SIESA sin avisar.</p>`;
  }
  return [
    seccionInflados(resumen.inflados),
    seccionRecibos(resumen.recibos),
    seccionManifiestos(resumen.manifiestos),
    seccionSiesa(resumen.siesaAbiertos),
  ].join("\n");
}
