import { supabase } from "../config/supabase.js";

/* =============================================================================
   Razones de fallo del cierre de una parte (migración 049, parte S1b).

   Cuando el cierre de una parte ya resuelta falla (canastillas abiertas...), el motivo se guarda
   en `traslados_cierre_fallos` para que el admin lo vea aunque el proceso se reinicie o haya
   varias instancias. Todo es BEST-EFFORT: el que llama (priorizacion.service) atrapa los
   errores, porque un fallo al persistir jamás debe tapar el error original del cierre.

   Ausencia de la migración (049 sin aplicar):
     - la TABLA falta -> 42P01 / PGRST205 nombrando `traslados_cierre_fallos`;
     - la FUNCIÓN falta -> PGRST202 / 42883 nombrando `traslados_registrar_fallo_cierre`.
   En ambos casos: aviso UNA vez por ventana de 10 minutos (con el número de migración) y se
   devuelve `null` / `false` para que el servicio siga con su Map en memoria. Cualquier otro
   error se propaga.
   ============================================================================= */

const TABLA = "traslados_cierre_fallos";
const FUNCION = "traslados_registrar_fallo_cierre";
const MIGRACION = "049";
const TTL_AVISO_MS = 10 * 60 * 1000;
/**
 * Motivo cuando la RPC recibe un texto en blanco. DEBE ser igual al COALESCE de
 * `traslados_registrar_fallo_cierre` en sql/049 (que no se edita: puede estar aplicada). El mensaje
 * para la UI del admin (con el consejo «cerrar parte») es OTRO y vive en priorizacion.service.
 */
export const MOTIVO_POR_DEFECTO = "El cierre de la parte falló.";
const avisados = new Map();

/** SOLO PARA PRUEBAS (no lo usa código de producción): olvida los avisos ya emitidos. */
export function reiniciarAvisosSoloPruebas() {
  avisados.clear();
}

function avisarUnaVez(nombre, error) {
  const ahora = Date.now();
  const ultimo = avisados.get(nombre);
  if (ultimo !== undefined && ahora - ultimo < TTL_AVISO_MS) return;
  avisados.set(nombre, ahora);
  console.warn(
    `[cierre-fallos] ${nombre} no existe (¿falta aplicar sql/${MIGRACION}? la tabla es ${TABLA}): ` +
      `el motivo del fallo de cierre queda solo en memoria de esta instancia. PostgREST: ${error.message}`,
  );
}

const nombra = (error, nombre) => new RegExp(`\\b${nombre}\\b`).test(String(error?.message || ""));

/** La TABLA no existe (nombrándola): migración sin aplicar. */
function tablaAusente(error) {
  return (error?.code === "42P01" || error?.code === "PGRST205") && nombra(error, TABLA);
}

/** La FUNCIÓN no existe (nombre exacto): migración sin aplicar. */
function funcionAusente(error) {
  return (error?.code === "PGRST202" || error?.code === "42883") && nombra(error, FUNCION);
}

/**
 * Registra un fallo de cierre (atómico: la primera vez inserta, las siguientes suman `intentos`).
 * @returns {Promise<boolean|null>} true = guardado; false = la parte ya no está En_recoleccion
 *   (no se escribió nada); null = la 049 no está aplicada.
 */
export async function registrar(parteId, { motivo, codigo } = {}) {
  const { data, error } = await supabase.rpc(FUNCION, {
    p_despacho: parteId,
    // La tabla exige motivo <> '': un mensaje vacío no puede romper el registro.
    p_motivo: String(motivo ?? "").trim() || MOTIVO_POR_DEFECTO,
    p_codigo: codigo ?? null,
  });
  if (error) {
    if (funcionAusente(error)) {
      avisarUnaVez(FUNCION, error);
      return null;
    }
    throw new Error(`Error en ${FUNCION}: ${error.message}`);
  }
  return data === true;
}

/** Borra el registro de la parte (cierre exitoso o reapertura). `false` si la 049 no está. */
export async function limpiar(parteId) {
  const { error } = await supabase.from(TABLA).delete().eq("despacho_id", parteId);
  if (error) {
    if (tablaAusente(error)) {
      avisarUnaVez(TABLA, error);
      return false;
    }
    throw new Error(`Error al limpiar el fallo de cierre: ${error.message}`);
  }
  return true;
}

/**
 * Lee los registros de las partes dadas con UNA consulta.
 * @returns {Promise<Map<string, {motivo: string, codigo: string|null, intentos: number,
 *   primera_at: string, ultima_at: string}>|null>} `null` si la 049 no está aplicada.
 */
export async function leerDe(parteIds) {
  const porParte = new Map();
  if (!parteIds?.length) return porParte;
  const { data, error } = await supabase
    .from(TABLA)
    .select("despacho_id, motivo, codigo, intentos, primera_at, ultima_at")
    .in("despacho_id", parteIds);
  if (error) {
    if (tablaAusente(error)) {
      avisarUnaVez(TABLA, error);
      return null;
    }
    throw new Error(`Error al leer los fallos de cierre: ${error.message}`);
  }
  for (const f of data || []) {
    porParte.set(f.despacho_id, {
      motivo: f.motivo,
      codigo: f.codigo ?? null,
      intentos: f.intentos,
      primera_at: f.primera_at,
      ultima_at: f.ultima_at,
    });
  }
  return porParte;
}
