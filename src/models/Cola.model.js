import { supabase } from "../config/supabase.js";
import { createError } from "../middleware/errorHandler.js";

/* =============================================================================
   Cola por usuario de Llano (migración 047): wrappers de las funciones PG.

   La asignación, la liberación (con intercambio) y el cierre de lista corren DENTRO de
   Postgres, serializadas por grupo (`pg_advisory_xact_lock`). Este módulo solo:
     - llama a la función y devuelve su jsonb tal cual;
     - reintenta UNA vez ante deadlock (40P01) o fallo de serialización (40001): la
       transacción entera se deshizo, así que repetirla es seguro. Un error de red o de
       negocio NO se reintenta (el estado en la base sería incierto / el resultado sería
       el mismo);
     - traduce cada `RAISE EXCEPTION 'TRASLADOS_*'` a un error HTTP con `codigo`.
   ============================================================================= */

const ESPERA_REINTENTO_MS = 25;
const CODIGOS_REINTENTABLES = new Set(["40P01", "40001"]);
const PAGINA = 1000;
const LOTE_IN = 50;

/** Excepción de la función PG → [HTTP, mensaje, código estable para el front]. */
export const ERRORES_COLA = {
  TRASLADOS_GRUPO_REQUERIDO: [400, "Falta el grupo.", "GRUPO_REQUERIDO"],
  TRASLADOS_USUARIO_VACIO: [400, "Falta identificar al usuario.", "USUARIO_VACIO"],
  TRASLADOS_GRUPO_NO_EXISTE: [404, "El grupo no existe.", "GRUPO_NO_EXISTE"],
  TRASLADOS_GRUPO_CERRADO: [409, "El grupo ya está cerrado.", "GRUPO_CERRADO"],
  TRASLADOS_GRUPO_NO_ABIERTO: [409, "El grupo ya no está abierto.", "GRUPO_NO_ABIERTO"],
  TRASLADOS_SESION_TERMINADA: [
    409,
    "Ya declaraste que terminaste tu lista en este traslado: no se puede pedir más productos.",
    "SESION_TERMINADA",
  ],
  TRASLADOS_PARTE_NO_EXISTE: [404, "La parte no existe.", "PARTE_NO_EXISTE"],
  TRASLADOS_PARTE_OTRO_GRUPO: [409, "La parte pertenece a otro grupo.", "PARTE_OTRO_GRUPO"],
  TRASLADOS_PARTE_NO_CONTINUABLE: [
    409,
    "La parte ya no admite continuación (no está en Creado ni En_recoleccion).",
    "PARTE_NO_CONTINUABLE",
  ],
};

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

/** ¿El error de PostgREST/PG dice que la función `nombre` no existe (047 sin aplicar)? */
function funcionAusente(error, nombre) {
  const codigo = error.code === "PGRST202" || error.code === "42883";
  return codigo && String(error.message || "").includes(nombre);
}

function traducirError(nombre, error) {
  const mensaje = String(error.message || "");
  // Clave EXACTA: el token TRASLADOS_XXX completo, no una subcadena (un mensaje futuro como
  // TRASLADOS_GRUPO_CERRADO_X no debe leerse como TRASLADOS_GRUPO_CERRADO).
  const clave = mensaje.match(/TRASLADOS_[A-Z_]+/)?.[0];
  const conocido = clave ? ERRORES_COLA[clave] : null;
  if (conocido) {
    const [status, texto, codigo] = conocido;
    const e = createError(status, texto);
    e.codigo = codigo;
    return e;
  }
  if (funcionAusente(error, nombre)) {
    const e = createError(
      503,
      "La cola de despacho no está disponible todavía (falta aplicar la migración 047).",
    );
    e.codigo = "COLA_NO_DISPONIBLE";
    return e;
  }
  // Desconocido: Error plano (500). El detalle va al log del errorHandler, no al cliente.
  return new Error(`Error en ${nombre}: ${mensaje}`);
}

async function llamarRpc(nombre, args) {
  for (let intento = 0; ; intento += 1) {
    const { data, error } = await supabase.rpc(nombre, args);
    if (!error) return data;
    if (intento === 0 && CODIGOS_REINTENTABLES.has(error.code)) {
      console.warn(`[cola] ${nombre}: ${error.code}, se reintenta una vez`);
      await esperar(ESPERA_REINTENTO_MS);
      continue;
    }
    throw traducirError(nombre, error);
  }
}

/**
 * Asigna al usuario los próximos productos de la cola (abre su sesión si no la tiene).
 * @returns {Promise<{sesion: object, cupo: number, en_uso: number, nuevas_unidades: number,
 *   nuevos_renglones: number, partes_tocadas: string[], cola_restante: number}>}
 */
export function reclamar({ grupoId, usuario, cupoInicial = 120, cupoExtra = 40, extra = false }) {
  return llamarRpc("traslados_reclamar", {
    p_grupo: grupoId,
    p_usuario: usuario,
    p_cupo_inicial: cupoInicial,
    p_cupo_extra: cupoExtra,
    p_extra: extra === true,
  });
}

/**
 * Cierra la sesión activa devolviendo a la cola lo que no se tocó (con intercambio).
 * `motivo`: 'jornada' (el usuario) o 'forzado' (admin, con `forzadoPor`).
 * @returns {Promise<{sesion: object|null, a_cola: number, intercambios: number, conservados: number}>}
 */
export function liberar({ grupoId, usuario, motivo = null, forzadoPor = null }) {
  return llamarRpc("traslados_liberar", {
    p_grupo: grupoId,
    p_usuario: usuario,
    p_motivo: motivo,
    p_forzado_por: forzadoPor,
  });
}

/**
 * "Terminé mi lista": la sesión queda `terminada` y lo sin tocar se queda asignado.
 * @returns {Promise<{sesion: object|null, sin_tocar: number, asignados: number}>}
 */
export function terminar({ grupoId, usuario }) {
  return llamarRpc("traslados_terminar", { p_grupo: grupoId, p_usuario: usuario });
}

/**
 * Pasa a una parte NUEVA (Creado, mismo grupo) lo libre y sin tocar de una parte en
 * Creado / En_recoleccion (lo asignado a alguien se queda donde está).
 * @returns {Promise<{despacho: object|null, movidos: number, origen_sin_atender?: boolean}>}
 */
export function moverAContinuacion({ grupoId, parteId }) {
  return llamarRpc("traslados_mover_a_continuacion", { p_grupo: grupoId, p_parte: parteId });
}

/* ── Lecturas ─────────────────────────────────────────────────────────────── */

/** Todas las sesiones del grupo (cualquier estado). Pocas: una por persona. */
export async function sesionesDelGrupo(grupoId) {
  const { data, error } = await supabase
    .from("traslados_grupo_sesiones")
    .select("*")
    .eq("grupo_id", grupoId);
  if (error) throw new Error(`Error al leer las sesiones del grupo: ${error.message}`);
  return data || [];
}

/**
 * La sesión más reciente del usuario en el grupo (cualquier estado), o null.
 * El usuario se compara sin distinguir mayúsculas, igual que el índice único de la 047.
 * Se lee el grupo entero (pocas sesiones: una por persona) y se filtra acá.
 */
export async function sesionDe(grupoId, usuario) {
  const buscado = String(usuario ?? "").trim().toLowerCase();
  if (!buscado) return null;
  // ilike con los comodines del correo ESCAPADOS (`_` y `%` son legales en un correo): el
  // filtro viaja en la consulta y solo vuelve la gente de ESTE usuario.
  const patron = buscado.replace(/[\\%_]/g, (c) => `\\${c}`);
  const { data, error } = await supabase
    .from("traslados_grupo_sesiones")
    .select("*")
    .eq("grupo_id", grupoId)
    .ilike("usuario", patron);
  if (error) throw new Error(`Error al leer las sesiones del grupo: ${error.message}`);
  const suyas = (data || []).filter((s) => String(s.usuario ?? "").trim().toLowerCase() === buscado);
  suyas.sort((a, b) => String(b.abierta_at ?? "").localeCompare(String(a.abierta_at ?? "")));
  return suyas[0] ?? null;
}

/** Lectura paginada: PostgREST corta en 1000 filas por consulta. */
async function leerPaginado(armar) {
  const filas = [];
  for (let desde = 0; ; desde += PAGINA) {
    const { data, error } = await armar().range(desde, desde + PAGINA - 1);
    if (error) throw new Error(`Error al leer los renglones de la cola: ${error.message}`);
    filas.push(...(data || []));
    if (!data || data.length < PAGINA) break;
  }
  return filas;
}

/**
 * Columnas mínimas de TODOS los renglones de las partes dadas: alcanza para contar la cola,
 * las unidades asignadas y lo pendiente de cada usuario sin traer las filas completas.
 */
export async function leerFilasVivas(parteIds) {
  if (!parteIds?.length) return [];
  const todas = [];
  // En lotes de partes: una lista larga en el `.in()` revienta el largo de la URL.
  for (let i = 0; i < parteIds.length; i += LOTE_IN) {
    const lote = parteIds.slice(i, i + LOTE_IN);
    todas.push(
      ...(await leerPaginado(() =>
        supabase
          .from("traslados_items")
          .select("id, despacho_id, codigo_item, asignado_a, cantidad_despachador, motivo, agotado")
          .in("despacho_id", lote)
          .order("id", { ascending: true }),
      )),
    );
  }
  return todas;
}

/**
 * Filas COMPLETAS asignadas a un usuario en las partes dadas. `grafias` son las
 * escrituras exactas de su nombre que aparecen en `asignado_a` (la sesión y un cambio de
 * mayúsculas pueden dejar más de una).
 */
export async function itemsAsignadosA(parteIds, grafias) {
  if (!parteIds?.length || !grafias?.length) return [];
  const todas = [];
  for (let i = 0; i < parteIds.length; i += LOTE_IN) {
    const lote = parteIds.slice(i, i + LOTE_IN);
    todas.push(
      ...(await leerPaginado(() =>
        supabase
          .from("traslados_items")
          .select("*")
          .in("despacho_id", lote)
          .in("asignado_a", grafias)
          .order("id", { ascending: true }),
      )),
    );
  }
  return todas;
}
