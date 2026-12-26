import { supabase } from "../config/supabase.js";
import { createError } from "../middleware/errorHandler.js";
import { esSesionMasReciente } from "../services/sesionReciente.js";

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
  TRASLADOS_PARTE_REQUERIDA: [400, "Falta la parte.", "PARTE_REQUERIDA"],
  TRASLADOS_USUARIO_VACIO: [400, "Falta identificar al usuario.", "USUARIO_VACIO"],
  TRASLADOS_GRUPO_NO_EXISTE: [404, "El grupo no existe.", "GRUPO_NO_EXISTE"],
  TRASLADOS_GRUPO_CERRADO: [409, "El grupo ya está cerrado.", "GRUPO_CERRADO"],
  TRASLADOS_GRUPO_NO_ABIERTO: [409, "El grupo ya no está abierto.", "GRUPO_NO_ABIERTO"],
  TRASLADOS_SESION_TERMINADA: [
    409,
    "Ya declaraste que terminaste tu lista y aún tienes productos sin registrar en este traslado: no se puede pedir más productos.",
    "SESION_TERMINADA",
  ],
  TRASLADOS_PARTE_NO_EXISTE: [404, "La parte no existe.", "PARTE_NO_EXISTE"],
  TRASLADOS_PARTE_OTRO_GRUPO: [409, "La parte pertenece a otro grupo.", "PARTE_OTRO_GRUPO"],
  TRASLADOS_PARTE_NO_CONTINUABLE: [
    409,
    "La parte ya no admite continuación (no está en Creado ni En_recoleccion).",
    "PARTE_NO_CONTINUABLE",
  ],
  // 049 (+40 atómico): el SQL es la autoridad; los mensajes los reutiliza el front.
  TRASLADOS_CUPO_DISPONIBLE: [
    409,
    "Todavía tenés productos sin registrar en tu lista: terminalos antes de pedir más.",
    "CUPO_DISPONIBLE",
  ],
  TRASLADOS_COLA_VACIA: [409, "No quedan productos en la cola.", "COLA_VACIA"],
  // 067 (traslado pequeño): otra persona ya lo tiene asignado y está activa. El dueño viaja en
  // `duenio` (RAISE ... USING DETAIL) para que el front arme «Este traslado lo está haciendo X».
  TRASLADOS_PEQUENO_ASIGNADO: [
    409,
    "Este traslado ya lo está haciendo otra persona.",
    "TRASLADO_PEQUENO_ASIGNADO",
  ],
  // 050 (compuerta de cierre): dos 409 distintos a propósito. SIN_RESOLVER = la parte todavía tiene
  // cola o dueños bloqueantes; ESTADO_CAMBIADO = otro movió la parte (carrera), no se registra.
  TRASLADOS_PARTE_SIN_RESOLVER: [
    409,
    "La parte cambió mientras se cerraba: todavía tiene productos sin resolver.",
    "PARTE_SIN_RESOLVER",
  ],
  TRASLADOS_ESTADO_CAMBIADO: [
    409,
    "El despacho cambió de estado o de dueño mientras se cerraba",
    "ESTADO_CAMBIADO",
  ],
  // 051 (devolver al Borrador): tras 3 vueltas no hubo un Borrador de la ruta que usar; reintentar cerrar es seguro.
  TRASLADOS_BORRADOR_NO_DISPONIBLE: [
    409,
    "No se pudo obtener el listado en curso de la ruta. Reintentá cerrar el grupo.",
    "BORRADOR_NO_DISPONIBLE",
  ],
  // 056 (Cerrar traslado del despachador): la parte ya no se puede cerrar / reactivar.
  TRASLADOS_PARTE_NO_CERRABLE: [
    409,
    "La parte ya no se puede cerrar: está inactiva o ya no está en recolección. Actualizá la pantalla.",
    "PARTE_NO_CERRABLE",
  ],
  TRASLADOS_NO_REACTIVABLE: [
    409,
    "La parte no se puede reactivar: tiene productos recolectados o no se cerró sin recolectar.",
    "NO_REACTIVABLE",
  ],
  // 059 (Reprogramar parte): sin renglones elegibles (también un segundo clic), la parte no tiene grupo,
  // o la reapertura del grupo origen chocó con otro grupo que se abrió en la misma ruta (carrera).
  TRASLADOS_NADA_QUE_REPROGRAMAR: [
    409,
    "No hay productos sin recolectar pendientes de reprogramar en esta parte.",
    "NADA_QUE_REPROGRAMAR",
  ],
  TRASLADOS_GRUPO_REABRIR_CONFLICTO: [
    409,
    "No se pudo reabrir el grupo: se abrió otro grupo en esta ruta mientras tanto. Reintentá.",
    "GRUPO_REABRIR_CONFLICTO",
  ],
  TRASLADOS_PARTE_SIN_GRUPO: [409, "La parte no pertenece a un grupo de publicación.", "PARTE_SIN_GRUPO"],
  // 065 (segunda parte con pendientes): motivos fuera de la lista cerrada o arreglo vacío.
  TRASLADOS_MOTIVOS_INVALIDOS: [
    400,
    "Los motivos elegidos no son válidos. Seleccione al menos un motivo de la lista.",
    "MOTIVOS_INVALIDOS",
  ],
  // 060 (cerrar / crear traslado con lo no recolectado de un despacho SUELTO).
  TRASLADOS_DESPACHO_REQUERIDO: [400, "Falta el despacho.", "DESPACHO_REQUERIDO"],
  TRASLADOS_DESPACHO_NO_EXISTE: [404, "El despacho no existe.", "DESPACHO_NO_EXISTE"],
  TRASLADOS_PARTE_EN_GRUPO: [
    409,
    "Este traslado pertenece a un grupo de publicación: use el flujo del grupo (cerrar traslado / reprogramar parte).",
    "PARTE_EN_GRUPO",
  ],
  TRASLADOS_ESTADO_NO_CERRABLE: [
    409,
    "El traslado no se puede cerrar: debe estar activo y en recolección. Actualice la pantalla.",
    "ESTADO_NO_CERRABLE",
  ],
  TRASLADOS_NADA_RECOLECTADO: [
    409,
    "No se ha registrado ningún producto en este traslado, por lo que no se puede cerrar. Descártelo o elimínelo en su lugar.",
    "NADA_RECOLECTADO",
  ],
};

// 55P03 = lock_not_available: una función con `lock_timeout` esperó de más el lock del grupo
// o de una fila. No se reintenta (seguiría ocupada) ni es un fallo de negocio.
const CODIGO_LOCK_TIMEOUT = "55P03";
const TTL_AVISO_MS = 10 * 60 * 1000;
const avisados = new Map();

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * ¿El error de PostgREST/PG dice que la función `nombre` no existe (migración sin aplicar)?
 * Nombre EXACTO (``, y `_` es carácter de palabra): `traslados_reclamar` no coincide con
 * `traslados_reclamar_extra` ni al revés. Un error de TABLA (42P01 / PGRST205) NO es ausencia.
 */
function funcionAusente(error, nombre) {
  const codigo = error.code === "PGRST202" || error.code === "42883";
  return codigo && new RegExp(`\\b${nombre}\\b`).test(String(error.message || ""));
}

// Firmas de la 067 que se detectaron ausentes (PGRST202): se recuerda TTL_AVISO_MS para no pagar un
// intento fallido más en cada pedido mientras la base no tenga la migración.
const ausentes067 = new Map();

// La ausencia de la 069 caduca rápido: un PGRST202 transitorio justo después de aplicarla (esquema de
// PostgREST aún sin recargar) no debe dejar apagado el bloque de piso durante 10 minutos.
const TTL_AUSENTE_069_MS = 60 * 1000;

function ausente067Vigente(nombre) {
  const t = ausentes067.get(nombre);
  if (t === undefined) return false;
  const ttl = nombre === CLAVE_AUSENTE_069 ? TTL_AUSENTE_069_MS : TTL_AVISO_MS;
  if (Date.now() - t < ttl) return true;
  ausentes067.delete(nombre);
  return false;
}

/** ¿Se detectó hace poco que la base NO tiene la 069? Quien pinta `piso` no debe marcarlo en ese caso:
 *  SQL asigna con el orden de la 068 y la UI agruparía un bloque que no existe. */
export function ausente069Vigente() {
  return ausente067Vigente(CLAVE_AUSENTE_069);
}

/** Clave COMPARTIDA de la ausencia de la 069 (bloque de piso): reclamar, extra, repartir y la vista previa
 *  caen juntas a la 068 en cuanto una detecta que falta. Misma TTL que las de la 067. */
const CLAVE_AUSENTE_069 = "migracion:069";

/** SOLO PARA PRUEBAS (no lo usa código de producción): olvida los avisos ya emitidos. */
export function reiniciarAvisosSoloPruebas() {
  avisados.clear();
  ausentes067.clear();
}

/** Un aviso por función y por ventana de 10 minutos (no inunda el log en cada pedido). */
function avisarAusenteUnaVez(nombre, error, migracion) {
  const ahora = Date.now();
  const ultimo = avisados.get(nombre);
  if (ultimo !== undefined && ahora - ultimo < TTL_AVISO_MS) return;
  avisados.set(nombre, ahora);
  console.warn(
    `[cola] ${nombre} no existe (¿falta aplicar sql/${migracion}?): se usa el camino anterior y la ventana de carrera sigue abierta. PostgREST: ${error.message}`,
  );
}

function traducirError(nombre, error, migracion = "047") {
  const mensaje = String(error.message || "");
  // Clave EXACTA: el token TRASLADOS_XXX completo, no una subcadena (un mensaje futuro como
  // TRASLADOS_GRUPO_CERRADO_X no debe leerse como TRASLADOS_GRUPO_CERRADO).
  const clave = mensaje.match(/TRASLADOS_[A-Z_]+/)?.[0];
  const conocido = clave ? ERRORES_COLA[clave] : null;
  if (conocido) {
    const [status, texto, codigo] = conocido;
    const e = createError(status, texto);
    e.codigo = codigo;
    // PostgREST entrega el DETAIL del RAISE en `details`.
    const duenio = clave === "TRASLADOS_PEQUENO_ASIGNADO" ? String(error.details ?? "").trim() : "";
    if (duenio) e.duenio = duenio;
    return e;
  }
  if (error.code === CODIGO_LOCK_TIMEOUT) {
    const e = createError(503, "La cola está ocupada en este momento. Reintentá en unos segundos.");
    e.codigo = "COLA_OCUPADA";
    return e;
  }
  if (funcionAusente(error, nombre)) {
    const e = createError(
      503,
      `La cola de despacho no está disponible todavía (falta aplicar la migración ${migracion}).`,
    );
    e.codigo = "COLA_NO_DISPONIBLE";
    return e;
  }
  // Desconocido: Error plano (500). El detalle va al log del errorHandler, no al cliente.
  return new Error(`Error en ${nombre}: ${mensaje}`);
}

/**
 * Argumento opcional `p_motivos` (065). Sin motivos explícitos NO se manda: la base usa los de por
 * defecto y el backend sigue siendo compatible con una base que solo tenga la 059 / 060.
 */
function argMotivos(motivos) {
  return Array.isArray(motivos) ? { p_motivos: motivos } : {};
}

/**
 * Llama a la función PG `nombre`.
 * `opcional`: si la función no existe (migración sin aplicar) avisa UNA vez (TTL 10 min) y
 * devuelve `null` para que el llamador use su camino anterior. Cualquier otro error propaga.
 * `migracion`: número de la migración que crea la función (para el aviso, ej. "049").
 * `validar`: si se pasa, un resultado que no la cumple LANZA (nunca se confunde con ausencia).
 */
async function llamarRpc(nombre, args, { opcional = false, validar = null, migracion = null, recordarAusencia = false } = {}) {
  if (recordarAusencia && ausente067Vigente(nombre)) return null;
  for (let intento = 0; ; intento += 1) {
    const { data, error } = await supabase.rpc(nombre, args);
    if (!error) {
      if (validar && !validar(data)) {
        throw new Error(`Error en ${nombre}: respuesta con formato inesperado`);
      }
      return data;
    }
    if (opcional && funcionAusente(error, nombre)) {
      if (recordarAusencia) ausentes067.set(nombre, Date.now());
      avisarAusenteUnaVez(nombre, error, migracion);
      return null;
    }
    if (intento === 0 && CODIGOS_REINTENTABLES.has(error.code)) {
      console.warn(`[cola] ${nombre}: ${error.code}, se reintenta una vez`);
      await esperar(ESPERA_REINTENTO_MS);
      continue;
    }
    throw traducirError(nombre, error, migracion ?? undefined);
  }
}

/** Lista de piso lista para mandar: strings no vacíos, o `[]` (= no se manda `p_categorias_piso`). */
function listaPisoParaRpc(categoriasPiso) {
  return Array.isArray(categoriasPiso) ? categoriasPiso.filter((c) => typeof c === "string" && c.trim() !== "") : [];
}

/**
 * Llama a una función que puede recibir argumentos OPCIONALES de migraciones posteriores. `opcionales` va del
 * más NUEVO al más viejo: `{ arg, valor, activo, clave, migracion }`. Solo se mandan los `activo` que no estén
 * marcados ausentes. Si la base todavía no tiene la firma con ese argumento, PostgREST responde PGRST202
 * (COLA_NO_DISPONIBLE): se quita el opcional más nuevo que siga presente, se marca ausente (TTL), se avisa UNA
 * vez y se reintenta. Sin opcionales activos es exactamente `llamarRpc(nombre, args, opciones)`.
 *   - 067: `p_umbral_pequeno` (traslado pequeño); con umbral 0 NO se manda.
 *   - 069: `p_categorias_piso` (bloque de piso); sin lista NO se manda. Su ausencia usa una clave compartida.
 */
async function rpcConOpcionales(nombre, args, opcionales, opciones = {}) {
  const presentes = opcionales.filter((o) => o.activo && !ausente067Vigente(o.clave));
  while (presentes.length > 0) {
    const extra = Object.fromEntries(presentes.map((o) => [o.arg, o.valor]));
    try {
      // Intento NO opcional: si la firma con el argumento no existe hay que reintentar sin él, no
      // confundirlo con "la función no existe" (que devolvería null).
      return await llamarRpc(nombre, { ...args, ...extra }, { ...opciones, opcional: false });
    } catch (err) {
      if (err?.codigo !== "COLA_NO_DISPONIBLE") throw err;
      const quitado = presentes.shift();
      ausentes067.set(quitado.clave, Date.now());
      avisarAusenteUnaVez(quitado.clave, { message: err.message }, quitado.migracion);
    }
  }
  return llamarRpc(nombre, args, opciones);
}

/** Opcional `p_umbral_pequeno` (067). */
function opcionalUmbral(nombre, umbral) {
  const u = Math.trunc(Number(umbral));
  return { arg: "p_umbral_pequeno", valor: u, activo: u > 0, clave: `${nombre}(p_umbral_pequeno)`, migracion: "067" };
}

/** Opcional `p_categorias_piso` (069). */
function opcionalPiso(categoriasPiso) {
  const lista = listaPisoParaRpc(categoriasPiso);
  return { arg: "p_categorias_piso", valor: lista, activo: lista.length > 0, clave: CLAVE_AUSENTE_069, migracion: "069" };
}

/**
 * Asigna al usuario los próximos productos de la cola (abre su sesión si no la tiene).
 * `umbralPequeno` (067): con > 0 y un grupo de hasta ese número de renglones se asigna TODO lo libre
 * al dueño y nadie más lo toma (409 TRASLADO_PEQUENO_ASIGNADO con `duenio`). 0 = regla apagada.
 * `categoriasPiso` (069): nombres de categoría de piso (ya normalizados); con lista los productos de piso se
 * asignan como bloque (la respuesta suma `piso: true`). Vacía = no se manda (comportamiento de la 068).
 * Con la 067 la respuesta suma `unidades_asignadas` (claves de lo reclamado ahora) y `pequeno`.
 * @returns {Promise<{sesion: object, cupo: number, en_uso: number, nuevas_unidades: number,
 *   nuevos_renglones: number, partes_tocadas: string[], cola_restante: number,
 *   unidades_asignadas?: {despacho_id: string, codigo_item: string}[], pequeno?: boolean}>}
 */
export function reclamar({
  grupoId,
  usuario,
  cupoInicial = 120,
  cupoExtra = 40,
  extra = false,
  umbralPequeno = 0,
  categoriasPiso = [],
}) {
  return rpcConOpcionales(
    "traslados_reclamar",
    {
      p_grupo: grupoId,
      p_usuario: usuario,
      p_cupo_inicial: cupoInicial,
      p_cupo_extra: cupoExtra,
      p_extra: extra === true,
    },
    [opcionalPiso(categoriasPiso), opcionalUmbral("traslados_reclamar", umbralPequeno)],
  );
}

/**
 * "+40" atómico (049): re-verifica DENTRO del lock del grupo que no queden pendientes y que
 * haya cola, y recién ahí concede el cupo extra. Misma forma de respuesta que `reclamar`.
 * Devuelve `null` si la 049 no está aplicada (el llamador cae a `reclamar({extra: true})`).
 * Errores: 409 CUPO_DISPONIBLE, 409 COLA_VACIA, 409 TRASLADO_PEQUENO_ASIGNADO, 503 COLA_OCUPADA.
 */
export function reclamarExtra({
  grupoId,
  usuario,
  cupoInicial = 120,
  cupoExtra = 40,
  umbralPequeno = 0,
  categoriasPiso = [],
}) {
  return rpcConOpcionales(
    "traslados_reclamar_extra",
    { p_grupo: grupoId, p_usuario: usuario, p_cupo_inicial: cupoInicial, p_cupo_extra: cupoExtra },
    [opcionalPiso(categoriasPiso), opcionalUmbral("traslados_reclamar_extra", umbralPequeno)],
    {
      opcional: true,
      migracion: "049",
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && d.sesion != null,
    },
  );
}

/**
 * Repartir con un compañero (053): igual que `reclamar` sin extra, pero si la cola está vacía
 * toma la MITAD (tope `tanda`) de lo sin tocar del compañero activo más cargado, si tiene al
 * menos `minimo`. Con `umbralPequeno` (067) y un traslado pequeño no roba nada. Devuelve la forma de
 * `reclamar` + { robados, donante }.
 * Devuelve `null` si la 053 no está aplicada (el llamador sigue con el camino anterior).
 * Errores: 409 CUPO_DISPONIBLE, 409 SESION_TERMINADA, 409 GRUPO_CERRADO, 409 TRASLADO_PEQUENO_ASIGNADO,
 * 503 COLA_OCUPADA.
 * @returns {Promise<object|null>}
 */
export function repartir({
  grupoId,
  usuario,
  cupoInicial = 120,
  tanda = 40,
  minimo = 10,
  umbralPequeno = 0,
  categoriasPiso = [],
}) {
  return rpcConOpcionales(
    "traslados_repartir",
    { p_grupo: grupoId, p_usuario: usuario, p_cupo_inicial: cupoInicial, p_tanda: tanda, p_minimo: minimo },
    [opcionalPiso(categoriasPiso), opcionalUmbral("traslados_repartir", umbralPequeno)],
    {
      opcional: true,
      migracion: "053",
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && d.sesion != null,
    },
  );
}

/**
 * Vista previa de la lista que `reclamar` asignaría ahora (067), SIN escribir nada: ni sesión ni
 * renglones. Devuelve `null` si la 067 no está aplicada (el llamador responde `no_disponible`).
 * Con `categoriasPiso` (069) se manda `p_categorias_piso` y cada unidad trae además `piso` y `tramo`; sin
 * lista (o sin la 069) la llamada es la de la 067, sin esas claves.
 * @returns {Promise<{cupo: number, en_uso: number, faltan: number, pequeno: boolean, cola_restante: number,
 *   bloqueo: string|null, duenio: string|null, unidades: {despacho_id: string, codigo_item: string,
 *   orden: number, piso?: boolean, tramo?: number}[], item_ids: string[]}|null>}
 */
export function previsualizar({ grupoId, usuario, cupoInicial = 120, umbralPequeno = 0, categoriasPiso = [] }) {
  return rpcConOpcionales(
    "traslados_previsualizar_cola",
    {
      p_grupo: grupoId,
      p_usuario: usuario,
      p_cupo_inicial: cupoInicial,
      p_umbral_pequeno: Math.max(0, Math.trunc(Number(umbralPequeno)) || 0),
    },
    [opcionalPiso(categoriasPiso)],
    {
      opcional: true,
      recordarAusencia: true,
      migracion: "067",
      validar: (d) =>
        d !== null && typeof d === "object" && !Array.isArray(d) && Array.isArray(d.unidades) && Array.isArray(d.item_ids),
    },
  );
}

/**
 * Compuerta de cierre (050): pasa la parte a Pendiente_carga DENTRO del lock del grupo, solo si
 * sigue En_recoleccion y está resuelta (sin cola ni dueños bloqueantes), y borra su fallo de
 * cierre en la misma transacción. Devuelve la cabecera de la parte tal como la devuelve el
 * UPDATE de `updateStatus` (`data.despacho`); una respuesta sin `despacho.id` LANZA.
 * Devuelve `null` si la 050 no está aplicada (el llamador cae al camino anterior).
 * Errores: 409 PARTE_SIN_RESOLVER, 409 ESTADO_CAMBIADO, 404 PARTE_NO_EXISTE, 503 COLA_OCUPADA.
 * Un 42P01 sobre `traslados_cierre_fallos` NO es ausencia de la función: se propaga.
 * @returns {Promise<object|null>}
 */
export async function cerrarParteResuelta({ grupoId, parteId }) {
  const data = await llamarRpc(
    "traslados_cerrar_parte_resuelta",
    { p_grupo: grupoId, p_parte: parteId },
    {
      opcional: true,
      migracion: "050",
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && Boolean(d.despacho?.id),
    },
  );
  return data ? data.despacho : null;
}

/**
 * Cerrar traslado del despachador (056): marca con `cerrado_sin_recolectar` todo lo sin tocar de la
 * parte y la cierra a Pendiente_carga si hay algo recolectado; si no, la deja inactiva (reactivable).
 * Todo en una transacción bajo el lock del grupo. Requiere la 056 (sin ella: 503 COLA_NO_DISPONIBLE).
 * Errores: 400 USUARIO_VACIO, 404 GRUPO_NO_EXISTE / PARTE_NO_EXISTE, 409 GRUPO_CERRADO,
 * PARTE_OTRO_GRUPO, PARTE_NO_CERRABLE, ESTADO_CAMBIADO, 503 COLA_OCUPADA.
 * @returns {Promise<{parte_id: string, estado: string, inactivo: boolean, recolectados: number,
 *   marcados: number, activos_afectados: number, usuarios_activos: string[], despacho: object}>}
 */
export function cerrarTraslado({ grupoId, parteId, usuario }) {
  return llamarRpc(
    "traslados_cerrar_traslado",
    { p_grupo: grupoId, p_parte: parteId, p_usuario: usuario },
    {
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && Boolean(d.parte_id),
    },
  );
}

/**
 * Conteos del cierre sin escribir, para el diálogo de confirmación (056).
 * @returns {Promise<{parte_id: string, estado: string, inactivo: boolean, recolectados: number,
 *   marcados: number, activos_afectados: number, usuarios_activos: string[], cierra: boolean}>}
 */
export function conteoCerrarTraslado({ grupoId, parteId }) {
  return llamarRpc(
    "traslados_cerrar_traslado_conteo",
    { p_grupo: grupoId, p_parte: parteId },
    {
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && Boolean(d.parte_id),
    },
  );
}

/**
 * Reactiva una parte congelada por `cerrarTraslado` (056): vuelve a la cola lo marcado.
 * Con la 070, si el grupo está cerrado la parte pasa al abierto de la ruta o se reabre el propio;
 * sin ella responde 409 GRUPO_CERRADO.
 * Errores: 409 NO_REACTIVABLE, PARTE_OTRO_GRUPO, GRUPO_REABRIR_CONFLICTO, ESTADO_CAMBIADO,
 * 404 PARTE_NO_EXISTE.
 * @returns {Promise<{parte_id: string, estado: string, inactivo: boolean, devueltos_a_cola: number, despacho: object,
 *   grupo_id?: string, grupo_reabierto?: boolean, movido_a_grupo?: boolean}>}
 */
export function reactivarParteCerrada({ grupoId, parteId, admin }) {
  return llamarRpc(
    "traslados_reactivar_parte_cerrada",
    { p_grupo: grupoId, p_parte: parteId, p_admin: admin },
    {
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && Boolean(d.parte_id),
    },
  );
}

/**
 * Vista previa de «Reprogramar parte» (059), solo lectura: renglones elegibles de UNA parte, muestra
 * (cada renglón con `ya_en_destino`) y datos del grupo destino. Sin la 059: 503 COLA_NO_DISPONIBLE
 * (falla cerrado). Errores: 404 PARTE_NO_EXISTE, 409 PARTE_SIN_GRUPO.
 * @returns {Promise<{parte_id: string, parte_origen_id: string, parte_num_bd: number|null, parte_estado: string,
 *   grupo_origen_id: string,
 *   grupo_destino_id: string, mismo_grupo: boolean, reabre_grupo: boolean, renglones_origen: number,
 *   renglones: number, duplicados_en_destino: number, muestra: object[]}>}
 */
export function conteoReprogramarParte({ parteId, motivos } = {}) {
  return llamarRpc(
    "traslados_reprogramar_parte_conteo",
    // `p_motivos` solo viaja si el admin eligió motivos: sin él se usa la firma de siempre (la 059 sola
    // sigue funcionando) y la base aplica los motivos por defecto (065).
    { p_parte: parteId, ...argMotivos(motivos) },
    {
      migracion: "059",
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && Boolean(d.parte_id),
    },
  );
}

/**
 * «Reprogramar parte» (059): copia a UNA parte nueva los renglones 'cerrado_sin_recolectar' aún no
 * reprogramados de la parte dada. La parte nueva entra al grupo abierto de la ruta (o reabre el grupo
 * origen si no hay). Atómico, bajo el lock de los grupos. Sin la 059: 503 COLA_NO_DISPONIBLE.
 * Errores: 400 USUARIO_VACIO | PARTE_REQUERIDA, 404 PARTE_NO_EXISTE, 409 PARTE_SIN_GRUPO, NADA_QUE_REPROGRAMAR,
 * GRUPO_REABRIR_CONFLICTO, ESTADO_CAMBIADO, 503 COLA_OCUPADA.
 * @returns {Promise<{despacho_id: string, parte_num_bd: number, grupo_destino_id: string, grupo_origen_id: string,
 *   mismo_grupo: boolean, grupo_reabierto: boolean, parte_origen_id: string, parte_origen_num_bd: number|null,
 *   renglones: number, renglones_origen: number}>}
 */
export function reprogramarParte({ parteId, admin, motivos } = {}) {
  return llamarRpc(
    "traslados_reprogramar_parte",
    { p_parte: parteId, p_admin: admin, ...argMotivos(motivos) },
    {
      migracion: "059",
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && Boolean(d.despacho_id),
    },
  );
}

/**
 * Vista previa de «Cerrar traslado» de un despacho SUELTO (060), solo lectura. Sin la 060: 503
 * COLA_NO_DISPONIBLE (falla cerrado). Errores: 404 DESPACHO_NO_EXISTE, 409 PARTE_EN_GRUPO.
 * @returns {Promise<{despacho_id: string, estado: string, flujo: string, inactivo: boolean, total: number,
 *   recolectados: number, marcados: number, elegible: boolean, razon: string|null, cierra: boolean}>}
 */
export function conteoCerrarDespacho({ despachoId }) {
  return llamarRpc(
    "traslados_cerrar_despacho_conteo",
    { p_despacho: despachoId },
    {
      migracion: "060",
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && Boolean(d.despacho_id),
    },
  );
}

/**
 * «Cerrar traslado» de un despacho SUELTO (060): marca lo sin tocar como cerrado_sin_recolectar y lo pasa
 * a Pendiente_carga, atómico bajo el lock del despacho. Sin la 060: 503 COLA_NO_DISPONIBLE.
 * Errores: 400 USUARIO_VACIO | DESPACHO_REQUERIDO, 404 DESPACHO_NO_EXISTE, 409 PARTE_EN_GRUPO,
 * ESTADO_NO_CERRABLE, NADA_RECOLECTADO, ESTADO_CAMBIADO, 503 COLA_OCUPADA.
 * @returns {Promise<{despacho_id: string, estado: string, inactivo: boolean, recolectados: number,
 *   marcados: number, despacho: object}>}
 */
export function cerrarDespacho({ despachoId, admin }) {
  return llamarRpc(
    "traslados_cerrar_despacho",
    { p_despacho: despachoId, p_admin: admin },
    {
      migracion: "060",
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && Boolean(d.despacho_id),
    },
  );
}

/**
 * Vista previa de «Crear traslado con lo no recolectado» de un despacho SUELTO (060), solo lectura.
 * Sin la 060: 503 COLA_NO_DISPONIBLE. Errores: 404 DESPACHO_NO_EXISTE, 409 PARTE_EN_GRUPO.
 * @returns {Promise<{despacho_id: string, despacho_origen_id: string, estado: string, flujo: string,
 *   origen: string, destino: string, renglones_origen: number, renglones: number, muestra: object[]}>}
 */
export function conteoReprogramarDespacho({ despachoId, motivos } = {}) {
  return llamarRpc(
    "traslados_reprogramar_despacho_conteo",
    { p_despacho: despachoId, ...argMotivos(motivos) },
    {
      migracion: "060",
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && Boolean(d.despacho_id),
    },
  );
}

/**
 * «Crear traslado con lo no recolectado» de un despacho SUELTO (060): copia a UN despacho suelto nuevo los
 * renglones 'cerrado_sin_recolectar' aún no reprogramados. Atómico, bajo el lock del despacho origen.
 * Errores: 400 USUARIO_VACIO | DESPACHO_REQUERIDO, 404 DESPACHO_NO_EXISTE, 409 PARTE_EN_GRUPO,
 * NADA_QUE_REPROGRAMAR, ESTADO_CAMBIADO, 503 COLA_OCUPADA | COLA_NO_DISPONIBLE.
 * @returns {Promise<{despacho_id: string, despacho_origen_id: string, parte_num_bd: number, renglones: number,
 *   renglones_origen: number}>}
 */
export function reprogramarDespacho({ despachoId, admin, motivos } = {}) {
  return llamarRpc(
    "traslados_reprogramar_despacho",
    { p_despacho: despachoId, p_admin: admin, ...argMotivos(motivos) },
    {
      migracion: "060",
      validar: (d) => d !== null && typeof d === "object" && !Array.isArray(d) && Boolean(d.despacho_id),
    },
  );
}

/**
 * Devolver al Borrador de la ruta (051): muda lo libre y sin tocar de una parte viva a UN Borrador,
 * en una transacción bajo el lock del grupo (nunca a un despacho publicado, nunca un Borrador
 * duplicado). `desajustes` es SIEMPRE []. Devuelve `null` si la 051 no está aplicada (el llamador
 * cae al camino JS). Errores: 404 PARTE_NO_EXISTE, 409 PARTE_OTRO_GRUPO, 409 BORRADOR_NO_DISPONIBLE,
 * 503 COLA_OCUPADA.
 * @returns {Promise<{movidos: number, borrador_id: string|null, desajustes: []}|null>}
 */
export function devolverABorrador({ grupoId, parteId }) {
  return llamarRpc(
    "traslados_devolver_a_borrador",
    { p_grupo: grupoId, p_parte: parteId },
    {
      opcional: true,
      migracion: "051",
      validar: (d) =>
        d !== null &&
        typeof d === "object" &&
        !Array.isArray(d) &&
        Number.isInteger(d.movidos) &&
        d.movidos >= 0 &&
        (d.borrador_id === null || typeof d.borrador_id === "string") &&
        Array.isArray(d.desajustes),
    },
  );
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
  // El MISMO orden que `estadoPorUsuario` y la compuerta de cierre (abierta_at; en empate gana la abierta).
  let ultima = null;
  for (const s of suyas) if (!ultima || esSesionMasReciente(s, ultima)) ultima = s;
  return ultima;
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
          .select("id, despacho_id, codigo_item, categoria, bucket, consumo_destino, asignado_a, cantidad_despachador, motivo, agotado")
          .in("despacho_id", lote)
          .order("id", { ascending: true }),
      )),
    );
  }
  return todas;
}

/** Filas COMPLETAS de los renglones con esos ids (la vista previa de la cola, 067). */
export async function itemsPorIds(ids) {
  if (!ids?.length) return [];
  const todas = [];
  for (let i = 0; i < ids.length; i += LOTE_IN) {
    const lote = ids.slice(i, i + LOTE_IN);
    todas.push(
      ...(await leerPaginado(() =>
        supabase.from("traslados_items").select("*").in("id", lote).order("id", { ascending: true }),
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
