import { supabase } from "../config/supabase.js";

/* =============================================
   Revisión de buckets de Llano (migración 045).

   `traslados_revision_buckets` guarda, por publicación y bucket, cuánto del bucket
   se publicó y si eso cuenta como "revisado". Solo se toca con la bandera
   `priorizacion.activa` encendida: con la bandera apagada nada de este módulo corre.
   ============================================= */

const TABLE = "traslados_revision_buckets";

// Códigos de PostgREST/Postgres de "la tabla no existe" (la 045 no se corrió).
const TABLA_AUSENTE = new Set(["42P01", "PGRST205"]);

/** Inserta las filas de revisión de una publicación. */
export async function insertar(filas) {
  if (!filas?.length) return;
  const { error } = await supabase.from(TABLE).insert(filas);
  if (error) throw new Error(`Error al registrar la revisión de buckets: ${error.message}`);
}

/**
 * Ítems de un despacho con su bucket (estampado al agregarlos al listado). Se usa al
 * finalizar un borrador, cuando los ítems ya están en la base. Solo se llama con la
 * bandera encendida: con la 045 sin aplicar, `bucket` no existe.
 */
export async function itemsConBucket(despachoId) {
  const { data, error } = await supabase
    .from("traslados_items")
    .select("codigo_item, bucket")
    .eq("despacho_id", despachoId);
  if (error) throw new Error(`Error al leer los buckets del despacho: ${error.message}`);
  return data || [];
}

/**
 * Fecha de la ÚLTIMA revisión (revisado = true) por bucket de un destino.
 * Las publicaciones que no alcanzaron el umbral no cuentan.
 *
 * Si la tabla no existe (045 sin correr) devuelve un mapa vacío: el aviso de rotación
 * es informativo y no debe tumbar la pantalla de generación.
 *
 * @returns {Promise<Map<number, string>>} bucket → ISO de la última revisión
 */
export async function ultimasRevisiones(destino) {
  const { data, error } = await supabase
    .from(TABLE)
    .select("bucket, created_at")
    .eq("destino", destino)
    .eq("revisado", true);
  if (error) {
    if (TABLA_AUSENTE.has(error.code)) {
      console.warn(`[priorizacion] falta la tabla ${TABLE}: correr sql/045`);
      return new Map();
    }
    throw new Error(`Error al leer la revisión de buckets: ${error.message}`);
  }
  const ultimas = new Map();
  for (const r of data || []) {
    const b = Number(r.bucket);
    const previa = ultimas.get(b);
    if (!previa || Date.parse(r.created_at) > Date.parse(previa)) ultimas.set(b, r.created_at);
  }
  return ultimas;
}
