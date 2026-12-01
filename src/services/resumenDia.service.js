import { supabase } from "../config/supabase.js";
import * as DespachoModel from "../models/Despacho.model.js";
import { rangoDiaColombia } from "../config/tiempo.js";
import * as RecepcionContenedores from "./recepcionContenedores.service.js";
import { armarResumenDia, renderResumenHtml, DECISION_POR_ESTADO } from "./resumenDia.js";

/* =============================================================================
   Resumen del día de Traslados — lectura de la base. La lógica y el HTML viven
   en resumenDia.js (puro, testeable sin Supabase).

   Cada sección filtra por el HITO de su etapa, no por `created_at`: un despacho
   creado el lunes y recibido el martes es un recibo del martes.
   ============================================================================= */

const ESTADOS_RECIBO = Object.keys(DECISION_POR_ESTADO);
const ESTADOS_SIESA_ABIERTOS = ["pendiente", "fallido", "incierto"];

/** Recolecciones cerradas en el día con al menos un renglón de inventario fantasma. */
async function traerRecoleccionesConInflado({ desde, hasta }) {
  const { data, error } = await supabase
    .from("traslados_despachos")
    .select("id, origen, destino, recoleccion_finalizada_at, traslados_items!inner(*)")
    .eq("traslados_items.motivo", "inventario_inflado")
    .gte("recoleccion_finalizada_at", desde)
    .lt("recoleccion_finalizada_at", hasta)
    .order("recoleccion_finalizada_at", { ascending: true });
  if (error) throw new Error(`Resumen: recolecciones — ${error.message}`);
  return data || [];
}

/** Recibos firmados en el día, con sus renglones y la línea de canastillas. */
async function traerRecibos({ desde, hasta }) {
  const { data, error } = await supabase
    .from("traslados_despachos")
    .select("id, origen, destino, estado, auditoria_finalizada_at, traslados_items(*)")
    .in("estado", ESTADOS_RECIBO)
    .gte("auditoria_finalizada_at", desde)
    .lt("auditoria_finalizada_at", hasta)
    .order("auditoria_finalizada_at", { ascending: true });
  if (error) throw new Error(`Resumen: recibos — ${error.message}`);

  // La línea de canastillas es un extra: si falla, el recibo sale igual sin ella
  // (mismo criterio que el correo suelto que reemplaza).
  return Promise.all(
    (data || []).map(async (d) => ({
      ...d,
      canastillas: await RecepcionContenedores.detalleAdmin(d.id)
        .then(RecepcionContenedores.textoResumenCorreo)
        .catch(() => null),
    })),
  );
}

async function traerManifiestos({ desde, hasta }) {
  const { data, error } = await supabase
    .from("traslados_manifiestos")
    .select(
      "despacho_id, placa, conductor_nombre, despachador_nombre, peso_kg, created_at, traslados_despachos(origen, destino)",
    )
    .gte("created_at", desde)
    .lt("created_at", hasta)
    .order("created_at", { ascending: true });
  if (error) throw new Error(`Resumen: manifiestos — ${error.message}`);
  return data || [];
}

/**
 * Traslados sin cerrar en SIESA de los que a inventarios NUNCA se le avisó
 * (sql/052). Tomás pidió no recibir de noche nada que ya le llegó en el día: los
 * que dispararon correo en el momento no van. Quedan los silenciosos — sobre
 * todo los 'fallido' que el cron deja al agotar reintentos sin mandar nada.
 *
 * Sin filtro de fecha a propósito: un silencioso de ayer que nadie vio sigue
 * siendo noticia. No se repite porque, al mandarse el resumen, backend-woocommerce
 * confirma los ids (POST /v1/resumen-dia/avisados) y quedan marcados.
 */
async function traerSiesaAbiertos() {
  const { data, error } = await supabase
    .from("traslados_despachos")
    .select("id, origen, destino, siesa_estado, siesa_intentos, siesa_error, updated_at")
    .in("siesa_estado", ESTADOS_SIESA_ABIERTOS)
    .is("siesa_avisado_at", null)
    .order("updated_at", { ascending: false })
    .limit(200);
  if (error) throw new Error(`Resumen: SIESA — ${error.message}`);
  return data || [];
}

/**
 * Resumen del día en Colombia. Si una consulta falla, falla todo: un resumen al
 * que le falta una sección sin decirlo se lee como "ese día no pasó nada".
 * @param {string} fecha AAAA-MM-DD
 */
export async function obtenerResumenDia(fecha) {
  const rango = rangoDiaColombia(fecha);
  const [recolecciones, recibos, manifiestos, siesaAbiertos] = await Promise.all([
    traerRecoleccionesConInflado(rango),
    traerRecibos(rango),
    traerManifiestos(rango),
    traerSiesaAbiertos(),
  ]);
  const resumen = armarResumenDia({ fecha, recolecciones, recibos, manifiestos, siesaAbiertos });
  return {
    fecha,
    totales: resumen.totales,
    sin_novedades: resumen.sin_novedades,
    html: renderResumenHtml(resumen),
    // Los que este resumen le avisa por primera vez. El que manda el correo los
    // confirma DESPUÉS de enviarlo; una vista previa no confirma nada.
    siesa_ids: resumen.siesaAbiertos.map((d) => d.id),
  };
}

/**
 * Acuse del resumen ya enviado: marca como avisados los traslados de SIESA que
 * fueron en él. Lanza si la base falla — el que llama (woocommerce) lo loguea,
 * y el costo es solo que mañana vuelvan a aparecer.
 * @param {string[]} ids
 */
export async function confirmarAvisados(ids) {
  const marcados = await DespachoModel.marcarSiesaAvisado(ids);
  if (marcados == null) throw new Error("No se pudo anotar el aviso en la base.");
  return marcados;
}
