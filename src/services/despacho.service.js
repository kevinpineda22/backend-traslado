import * as DespachoModel from "../models/Despacho.model.js";
import * as ItemModel from "../models/Item.model.js";
import * as FirmaModel from "../models/Firma.model.js";
import * as ManifiestoModel from "../models/Manifiesto.model.js";
import * as ConteoModel from "../models/RecepcionConteo.model.js";
import * as ContenedoresService from "./contenedores.service.js";
import * as ContenedorModel from "../models/Contenedor.model.js";
import * as RecepcionContenedores from "./recepcionContenedores.service.js";
import { createError } from "../middleware/errorHandler.js";
import { enParalelo as enParaleloAcotado, limiteConcurrencia } from "./enParalelo.js";
import {
  notificarRecoleccionCerrada,
  enviarComparativoAuditoria,
  enviarErrorSiesa,
  enviarInciertoSiesa,
  enviarManifiestoCarga,
} from "./notificacionesTraslado.service.js";
// Namespace: los tests mockean este módulo con una lista fija de exports (ver más abajo el enganche 056).
import * as NotificacionesCierre from "./notificacionesTraslado.service.js";
import { enviarRequisicion } from "./requisicion.service.js";
import { consultaConfigurada } from "./siesaTransito.consulta.js";
import { getStockLote } from "./siesaStock.service.js";
import { fichaDeItem } from "./siesa.service.js";
// Namespace: la foto de priorización y la revisión de buckets (solo Llano, solo con la
// bandera encendida). Con la bandera apagada ninguna función de acá toca la base.
import * as Priorizacion from "./priorizacion.service.js";
import * as ColaModel from "../models/Cola.model.js";
import * as GruposService from "./grupos.service.js";
// Namespace a propósito, no import con nombre: los tests de recepción y
// contenedores mockean siesa.service.js con una lista fija de exports, y un import
// con nombre que el mock no trae hace fallar el import del servicio ENTERO (se
// caían 52 tests por una columna informativa). Con el namespace, un mock sin
// `clasesLlanoDeItems` deja la columna A/B/C vacía — lo mismo que pasa si la
// lectura falla — en vez de romper todo. En producción el módulo real la exporta.
import * as SiesaService from "./siesa.service.js";
import { getFlujoPorDestino, esFlujoAbc } from "../config/flujos.js";
import { fechaHoraLegible } from "../config/tiempo.js";
import { estaCerradoSinRecolectar } from "../config/motivos.js";
import { analitica as calcularAnalitica } from "./analitica.service.js";
import { esPisoPorUnidad, unidadesDePiso } from "./categoriaPiso.js";
import ExcelJS from "exceljs";

/**
 * Escrituras de la auto-clasificación en paralelo ACOTADO. Cada una son 3 viajes a la base
 * (lectura, contenedores, update) y un cierre de lista (o «Terminé mi lista») puede traer cientos de
 * renglones: una por una era el grueso de la espera. Son filas distintas e independientes. Si una
 * falla, los workers dejan de tomar más y se relanza el primer error (igual que el bucle secuencial).
 */
const CONCURRENCIA_CLASIFICACION = limiteConcurrencia(process.env.CLASIFICACION_CONCURRENCIA);

function enParalelo(lista, tarea, limite = CONCURRENCIA_CLASIFICACION) {
  return enParaleloAcotado(lista, tarea, limite);
}

/**
 * Listar despachos con filtros opcionales.
 */
export async function listar(filters) {
  return DespachoModel.findAll(filters);
}

/**
 * Listar despachos con resumen de items (para el monitor).
 * Cada despacho incluye conteo de items completos/incompletos/agotados/pendientes.
 */
export async function listarConResumen(filters = {}) {
  return DespachoModel.findAllWithResumen(filters);
}

/**
 * Obtener detalle completo de un despacho.
 */
/** Estadísticas de motivos de faltante (para el dashboard). */
export function estadisticasMotivos() {
  return ItemModel.estadisticasMotivos();
}

/** Analítica agregada para el Dashboard (ver analitica.service). */
export function analitica(opts) {
  return calcularAnalitica(opts);
}

/** Ítems en despachos activos (para avisar de traslados en curso). */
export function itemsEnDespachosActivos() {
  return DespachoModel.itemsEnDespachosActivos();
}

/**
 * @param {string} id
 * @param {object} [opts]
 * @param {boolean} [opts.conClase] - adjunta la clase A/B/C a los ítems de Llano.
 *   Opt-in: solo la usa el monitor. El panel del recibidor también lee por acá y
 *   arma sus ítems con una lista blanca que la descarta, así que calcularla ahí
 *   eran consultas al snapshot pagadas en el celular para nada.
 */
export async function obtener(id, { conClase = false } = {}) {
  const despacho = await DespachoModel.findById(id);
  if (!despacho) return despacho;
  // La lectura de la config (piso) y la de las clases (monitor) son independientes: en paralelo.
  const [lista] = await Promise.all([listaPisoDe(despacho), conClase ? conClaseLlano(despacho) : null]);
  return marcarPiso(despacho, lista);
}

/**
 * Marca `piso` (true / false) en cada ítem de una parte de un grupo de Llano cuando el bloque de piso
 * (069) está prendido y la lista tiene nombres: es la ÚNICA fuente de `piso` para el panel del
 * despachador (el front no normaliza nada). Sin grupo, sin priorización activa, sin interruptor o sin
 * lista el payload sale IGUAL que antes (sin la clave). Best-effort, como `conClaseLlano`: si la config
 * falla, el detalle sale sin `piso` y sin error.
 */
async function listaPisoDe(despacho) {
  if (!despacho.grupo_id) return [];
  const items = despacho.traslados_items;
  if (!Array.isArray(items) || items.length === 0) return [];
  try {
    const ctx = await Priorizacion.contextoPriorizacion(despacho.destino, { sinCadencias: true });
    // Sin la 069 en la base (ausencia detectada) no se marca: SQL asigna con el orden de la 068.
    return ctx ? Priorizacion.categoriasPisoEfectivas(ctx.config) : [];
  } catch (err) {
    console.error(`[despacho] no se pudo leer la lista de piso de ${despacho.id}:`, err.message);
    return [];
  }
}

/** Marca `piso` POR UNIDAD (como SQL: una presentación de piso marca a todas las de su código). */
function marcarPiso(despacho, lista) {
  if (lista.length === 0) return despacho;
  const unidades = unidadesDePiso(despacho.traslados_items, lista);
  despacho.traslados_items = despacho.traslados_items.map((it) => ({ ...it, piso: esPisoPorUnidad(it, unidades, lista) }));
  return despacho;
}

/**
 * Adjunta la clase A/B/C a cada ítem de un despacho del flujo Llano, para que el
 * monitor pueda mostrarla. En General no hay clases: el despacho vuelve intacto.
 *
 * Best-effort: si la lectura del snapshot falla, el detalle sale igual sin la
 * columna. Un dato informativo no puede tumbar la pantalla que se usa para
 * seguir el traslado. Ver `clasesLlanoDeItems` para por qué se deriva.
 */
async function conClaseLlano(despacho) {
  const flujo = getFlujoPorDestino(despacho.destino);
  // Sin clasificación (Machado) el monitor no tiene columna de clase: se deja `clase`
  // sin definir para que no aparezca una columna vacía.
  if (flujo?.logica !== "abc" || !flujo.clasificacion) return despacho;
  const items = despacho.traslados_items || [];
  if (items.length === 0) return despacho;

  try {
    const clases = await SiesaService.clasesLlanoDeItems(
      despacho.destino,
      items.map((it) => it.codigo_item),
    );
    despacho.traslados_items = items.map((it) => ({
      ...it,
      // null (y no "ninguno") cuando el ítem no está en el snapshot: "no sé" y
      // "no tiene clase" son cosas distintas, y el monitor las pinta distinto.
      clase: clases.get(String(it.codigo_item).trim()) ?? null,
    }));
  } catch (err) {
    console.error(`[despacho] no se pudo leer la clase A/B/C de ${despacho.id}:`, err.message);
  }
  return despacho;
}

/**
 * Eliminar un despacho (cascade borra items y firmas).
 */
export async function eliminar(id) {
  return DespachoModel.eliminar(id);
}

/**
 * Reasignar (o quitar) el despachador de un despacho.
 */
export async function reasignarDespachador(id, despachadorId) {
  return DespachoModel.updateDespachador(id, despachadorId);
}

/**
 * Editar los ítems de un despacho (solo en estado Creado).
 */
export async function editarItems(id, items) {
  return DespachoModel.editarItems(id, items);
}

/**
 * Marca (o desmarca) renglones que NO entraron a SIESA.
 *
 * Pasa derecho al modelo, donde viven las guardas (estado del despacho y
 * pertenencia de los items). Es una ANOTACION: no mueve cantidades ni motivos.
 */
export async function marcarItemsSiesaOmitido(id, itemIds, omitido, correo) {
  return DespachoModel.marcarItemsSiesaOmitido(id, itemIds, omitido, correo);
}

/**
 * Crear un despacho nuevo.
 */
export async function crear(payload) {
  const { universo, ...resto } = payload;
  // Llano con priorización activa: foto de clase/bucket por ítem. En cualquier otro
  // caso `ctx` es null y los ítems pasan intactos.
  const ctx = await Priorizacion.contextoPriorizacion(resto.destino);
  const items = Priorizacion.enriquecerItems(ctx, resto.items);
  const despacho = await DespachoModel.create({ ...resto, items });
  // Un despacho que nace "Creado" se publica acá: es el momento de medir la revisión.
  // Uno que nace "Borrador" todavía no se publicó (ver `finalizarListado`).
  if (resto.estado !== "Borrador") {
    await Priorizacion.registrarRevision(ctx, {
      despachoId: despacho.id,
      destino: resto.destino,
      universo,
      items,
    });
  }
  return despacho;
}

/* =============================================
   BORRADOR — el listado que el admin arma durante la semana (los dos flujos)
   ============================================= */

/**
 * Abre o engorda el listado de una ruta, en UNA sola operación.
 *
 * El panel no tiene que saber si el borrador ya existe: manda los ítems y este
 * método decide. Si el front tuviera que consultar primero y crear después, dos
 * pestañas abiertas podrían crear dos borradores para la misma ruta — y el índice
 * único de la base rechazaría el segundo con un error que el admin no entiende.
 *
 * Semántica de ítem repetido: REEMPLAZAR (decisión del negocio). El panel avisa
 * antes; acá se ejecuta.
 *
 * @param {object} payload - igual que `crear`, con { origen, destino, items[] }
 * @returns {Promise<{despacho:object, agregados:number, actualizados:number, creado:boolean}>}
 */
export async function agregarAlListado(payload) {
  // `universo` solo sirve al publicar; en el borrador no se usa.
  const { universo: _universo, ...resto } = payload;
  const { origen, destino } = resto;
  // Foto de clase/bucket al entrar al listado (Llano con priorización activa).
  const ctx = await Priorizacion.contextoPriorizacion(destino);
  const items = Priorizacion.enriquecerItems(ctx, resto.items);

  const existente = await DespachoModel.findBorrador(origen, destino);
  if (!existente) {
    const despacho = await DespachoModel.create({ ...resto, items, estado: "Borrador" });
    return { despacho, agregados: items.length, actualizados: 0, creado: true };
  }

  const { agregados, actualizados } = await DespachoModel.agregarItemsBorrador(
    existente.id,
    items,
  );
  return {
    despacho: await DespachoModel.findBorrador(origen, destino),
    agregados,
    actualizados,
    creado: false,
  };
}

/** El listado abierto de una ruta (con sus ítems), o null. */
export async function obtenerListado(origen, destino) {
  return DespachoModel.findBorrador(origen, destino);
}

/** Todos los listados abiertos, para mostrarlos en el panel del admin. */
export async function listarListados() {
  return DespachoModel.findBorradores();
}

/**
 * Finalizar el listado: pasa a "Creado" y recién ahí lo ve el despachador.
 * Es el punto sin retorno del flujo semanal — después de esto no se agregan ítems.
 */
export async function finalizarListado(id, despachadorId = null, { universo } = {}) {
  // El contexto se resuelve una sola vez: el modelo lo pide (si hay despachador elegido)
  // para decidir si escribe el dueño, y acá se reutiliza para agrupar.
  let ctx;
  let ctxListo = false;
  const despacho = await DespachoModel.finalizarBorrador(id, {
    despachadorId,
    omitirDespachadorSi: despachadorId
      ? async (destino) => {
          ctx = await Priorizacion.contextoPriorizacion(destino);
          ctxListo = true;
          return !!ctx;
        }
      : undefined,
  });
  // Publicado: se mide qué buckets revisó el admin (Llano con priorización activa).
  // Los ítems ya traen su bucket, estampado cuando entraron al listado.
  if (!ctxListo) ctx = await Priorizacion.contextoPriorizacion(despacho.destino);
  // Llano con priorización: lo que quedaba en el borrador es la última parte del grupo
  // abierto. Se une SIN cerrarlo: otras partes (o un nuevo borrador) pueden seguir llegando.
  const grupoId = ctx ? await GruposService.unirAlGrupoAbierto(despacho) : null;
  if (grupoId) despacho.grupo_id = grupoId;
  await Priorizacion.registrarRevision(ctx, {
    despachoId: id,
    destino: despacho.destino,
    universo,
    grupoId,
  });
  return despacho;
}

/**
 * Reabrir el listado: "Creado" → "Borrador". Deshace el envío a despacho para que
 * se le puedan seguir agregando productos. Solo vale mientras nadie empezó a
 * recolectar — el modelo es el que lo verifica.
 */
export async function reabrirListado(id) {
  return DespachoModel.reabrirBorrador(id);
}

/** Descartar un listado completo sin despacharlo. */
export async function descartarListado(id) {
  return DespachoModel.descartarBorrador(id);
}

/**
 * Si el correo de SIESA le llegó a inventarios, lo anota (sql/052) para que el
 * resumen de las 23:00 no se lo repita. Solo con `success`: un correo que no
 * salió no cuenta como aviso, y ese traslado tiene que ir en el resumen.
 * Nunca lanza.
 */
async function marcarAvisadoSiFueEnviado(id, aviso) {
  if (!aviso?.success) return;
  try {
    await DespachoModel.marcarSiesaAvisado([id]);
  } catch (e) {
    console.error(`[despacho] no se pudo anotar el aviso SIESA de ${id}:`, e.message);
  }
}

/**
 * Cambiar estado de un despacho.
 *
 * El cierre son DOS pasos desde la 017, porque contar y cargar el camión ocurren
 * en momentos distintos:
 *
 *   → Pendiente_carga : terminó el conteo. Se sella `recoleccion_finalizada_at`,
 *                       se auto-clasifican los pendientes del flujo llano y SALEN
 *                       los correos de cierre (cierre + faltantes). El camión sigue
 *                       sin cargarse, pero compras/inventarios ya se enteran de los
 *                       faltantes sin esperar al transporte.
 *   → Recolectado     : el camión se fue (con manifiesto). Recién acá:
 *                       1. Se marca el estado — lo único que falla hacia el usuario.
 *                       2. Se importa la requisición a SIESA.
 *                       3. Sale el correo del manifiesto (PDF) — ver cargarCamion.
 *
 * 2 y 3 son efectos POSTERIORES y ninguno revierte el cierre: cuando el
 * despachador firma, la mercancía ya salió del camión. El despacho es un hecho
 * consumado, no una intención — si el ERP no contesta, la requisición queda
 * pendiente y el cron la reintenta (ver requisicion.service), pero la bodega no
 * se queda trabada esperando a SIESA.
 */
/**
 * Qué hacer cuando el cierre manual de una parte agrupada se rechaza por estar sin resolver.
 * Depende de quien toca «Finalizar»: quien ya terminó su lista no puede pedir más, así que no
 * se le sugiere «+40»; lo útil es recorrer lo suyo antes de que la parte cierre.
 */
export function consejoCierre({ soloCola, estadoUsuario, pendientesUsuario = 0 }) {
  if (estadoUsuario === "terminada") {
    return (
      "Ya terminaste tu lista: no hace falta volver a tocar «Finalizar». Lo que contaste quedó guardado " +
      "y la parte se cierra sola cuando se reparta lo que falta (o cuando el administrador la cierre)." +
      (pendientesUsuario > 0
        ? ` Recorré tus ${pendientesUsuario} producto(s) pendiente(s) de esta parte antes de que cierre: si no, quedan como no encontrados.`
        : "")
    );
  }
  if (soloCola) {
    return "Pedí más renglones («+40» o «Pedir mi lista») para seguir con esta parte, o pedile al administrador que pase lo que falta a una parte nueva.";
  }
  return "Usá «Terminé mi lista» o «Finalizó jornada» para soltar lo que te falta, o pedile al administrador que cierre la parte.";
}

/**
 * Efectos posteriores al paso de una parte a Pendiente_carga: auto-clasificación del flujo ABC
 * (surtido parcial, agotado, inventario fantasma) y correo de cierre de recolección. Se usa tanto
 * en `cambiarEstado` como en «Cerrar traslado» del despachador (que escribe el estado por RPC).
 * Best-effort: nunca revierte el cierre. Una fila con `motivo` (p. ej. cerrado_sin_recolectar) o
 * `agotado` no se re-clasifica jamás.
 *
 * @param {string} id - id de la parte ya en Pendiente_carga
 * @param {{alcance?: ((item: object) => boolean)|null}} [opts] - alcance de la cola (R8.1)
 */
export async function efectosPostCierreRecoleccion(id, { alcance = null } = {}) {
  // #4 — Flujo Llano (00301→00401): el despachador NO elige motivos (el front le
  // oculta el selector), así que los pone el sistema. Los tres del maestro:
  //   · no se recolectó y no hay stock  → Agotado (sin_stock)
  //   · no se recolectó pero HAY stock  → Inventario Fantasma (inventario_inflado)
  //   · se recolectó menos de lo pedido → Surtido parcial (surtido_parcial)
  //
  // Corre acá y no en `Recolectado` porque es una consecuencia de HABER
  // TERMINADO DE CONTAR, no de que el camión se haya ido: lo que quedó pendiente
  // ya no se va a recolectar. Además se consulta el stock en vivo, y cuanto más
  // cerca del conteo, más fiel es. Igual queda resuelto antes del cierre, así que
  // los correos y SIESA lo siguen viendo hecho.
  //
  // Best-effort: si falla, los pendientes quedan como están y el despacho igual
  // avanza.
  try {
    const despacho = await DespachoModel.findById(id);
    // Por LÓGICA y no por nombre: Machado se comporta igual que Llano.
    if (esFlujoAbc(despacho.flujo)) {
      // QUÉ CUENTA COMO PENDIENTE — no alcanza con `cantidad_despachador == null`.
      //
      // El front, un paso antes de este cambio de estado, llama a /recolectar con
      // TODOS los renglones del despacho, incluidos los que nadie tocó, y esos
      // viajan en 0. O sea: para cuando corre esta clasificación ya no queda un
      // solo `null` y el filtro viejo encontraba SIEMPRE cero pendientes. Por eso
      // no aparecía ni un motivo automático — ni Agotado ni Inventario Fantasma.
      //
      // Un 0 SIN motivo y sin `agotado` es exactamente lo mismo que un null: nadie
      // recolectó ese ítem. Un 0 CON motivo ya lo clasificó una persona y no se
      // toca — la decisión del despachador manda sobre la automática.
      //
      // ALCANCE DE LA COLA (spec R8.1): `alcance` se calculó ANTES de avanzar el estado (ver
      // arriba). En una parte AGRUPADA con la priorización encendida solo se clasifican los sin
      // tocar de quien declaró terminar (o varados de una sesión liberada); nunca los de la cola
      // ni los de una sesión activa. `null` = como siempre (Machado, despachos sueltos y bandera
      // apagada).
      let pendientes = [];
      // El tercer motivo del maestro: se recolectó ALGO, pero menos de lo pedido.
      // No depende del stock en vivo (por definición había algo en la góndola), así
      // que se resuelve sin consultar SIESA. Sin esta rama, el flujo llano solo
      // sabía marcar los faltantes totales y los renglones a medias quedaban sin
      // motivo — que es la mitad de los faltantes que ve compras.
      //
      // Va en SU PROPIO try y ANTES de los pendientes: un fallo al decidir o clasificar los
      // pendientes (alcance, stock) nunca debe dejar los parciales sin su motivo.
      //
      // Con el ALCANCE de la cola (R8.1) lo único que se protege es lo contado a medias que sostiene
      // una sesión ACTIVA (su dueño sigue trabajando). Todo otro conteo parcial (terminada, liberada,
      // legado sin asignado_a) es un hecho y se marca. `alcance` null = como siempre.
      const parciales = (despacho.traslados_items || []).filter((it) => {
        if (it.motivo || it.agotado) return false;
        if (alcance?.sostenidoPorActiva?.(it)) return false;
        const recogido = Number(it.cantidad_despachador);
        const pedido = Number(it.cantidad_admin) || 0;
        return recogido > 0 && pedido > 0 && recogido < pedido;
      });
      try {
        // Escrituras del SISTEMA (sin dueño), acotadas a este despacho igual que
        // las de una persona.
        await enParalelo(parciales, (item) =>
          ItemModel.updateCantidadDespachador(
            item.id,
            Number(item.cantidad_despachador),
            false,
            "surtido_parcial",
            null,
            null,
            null,
            null,
            id,
          ),
        );
      } catch (err) {
        console.error(`[despacho] llano ${id}: el surtido parcial no se pudo marcar:`, err.message);
      }

      pendientes = (despacho.traslados_items || []).filter(
        (it) =>
          !it.motivo &&
          !it.agotado &&
          (it.cantidad_despachador == null || Number(it.cantidad_despachador) === 0) &&
          (!alcance || alcance(it)),
      );

      if (pendientes.length > 0) {
        const stock = await getStockLote({
          sede: despacho.origen,
          items: pendientes.map((it) => it.codigo_item),
        });
        // UN FALLO DE LA CONSULTA NO ES UN CERO.
        //
        // `getStockLote` devuelve `{ disponible: 0, error: true }` cuando SIESA no
        // contesta —un 401 de permisos sobre la consulta estándar, por ejemplo—, y
        // leer ese 0 como "no hay stock" marcaba TODOS los pendientes como Agotado.
        // Eso no es un motivo mal puesto: es inventar la novedad que compras y la
        // API de integraciones leen como verdad, y borra por completo el caso
        // Inventario Fantasma — que es justo el que hay que perseguir.
        //
        // Sin dato no se clasifica. El renglón queda sin motivo y lo resuelve una
        // persona, como antes de que existiera esta automatización.
        let sinDato = 0;
        const porClasificar = [];
        for (const item of pendientes) {
          const s = stock[item.codigo_item];
          if (!s || s.error) {
            sinDato++;
            continue;
          }
          porClasificar.push({ item, agotado: Number(s.disponible ?? 0) <= 0 });
        }
        // Sin stock → Agotado; hay stock pero no se recolectó → Fantasma.
        await enParalelo(porClasificar, ({ item, agotado }) =>
          agotado
            ? ItemModel.updateCantidadDespachador(item.id, 0, true, "sin_stock", null, null, null, null, id)
            : ItemModel.updateCantidadDespachador(item.id, 0, false, "inventario_inflado", null, null, null, null, id),
        );
        if (sinDato > 0) {
          console.error(
            `[despacho] llano ${id}: ${sinDato} faltante(s) SIN clasificar — la consulta ` +
              `de stock a SIESA falló. Revisar permisos de la consulta estándar.`,
          );
        }
      }

      console.log(
        `[despacho] llano ${id}: auto-clasificados ${pendientes.length} faltante(s) total(es) ` +
          `y ${parciales.length} parcial(es)`,
      );
    }
  } catch (err) {
    console.error("[despacho] auto-marcado #4 falló (no bloquea):", err.message);
  }

  // Correo de cierre de recolección (cierre + faltantes + inflado): sale ACÁ, al
  // TERMINAR DE CONTAR, no al cargar el camión. Antes esperaba a `Recolectado` y
  // compras/inventarios se enteraban de los faltantes recién cuando el transporte
  // llegaba —horas después—; moverlo acá los avisa apenas cierra la recolección.
  //
  // Va DESPUÉS de la auto-clasificación del flujo llano (arriba) para que los
  // motivos automáticos ya estén puestos y el correo los muestre. Se relee el
  // despacho para tomar esos motivos recién escritos.
  //
  // SIESA y el correo del manifiesto (PDF) NO se movieron: siguen colgando de
  // `Recolectado` (subir camión), porque reflejan que la mercancía salió DE
  // VERDAD en el camión. Best-effort: nunca revierte el cierre del conteo.
  //
  // Se REENVÍA si el despachador vuelve a recolección y re-finaliza: el correo
  // lleva siempre el estado más reciente del conteo (decisión de negocio).
  try {
    const despacho = await DespachoModel.findById(id);
    await notificarRecoleccionCerrada(despacho);
  } catch (err) {
    console.error("[despacho] notificación de cierre falló:", err.message);
  }
}

export async function cambiarEstado(id, estado, firmaData, despachadorId = null, { interno = false } = {}) {
  // SIN candado de propiedad, ni siquiera al cerrar (→ Recolectado).
  //
  // Antes el cierre exigía ser el dueño, y eso CONTRADECÍA a `assertPuedeCargar`,
  // que desde la recolección multiusuario (023) deja cargar el camión a cualquiera
  // ("le toca a la que esté cuando llega el camión, no a la que apretó Iniciar").
  // Las dos validaciones corren en el mismo cierre: la primera dejaba pasar y la
  // segunda tiraba 403 — pero recién DESPUÉS de que la persona llenó el manifiesto
  // y firmó dos veces. El panel lo tapaba porque tampoco le mostraba el despacho a
  // quien no era el dueño; en cuanto se muestra (que es lo que se pide), el 403
  // aparece. Política confirmada: cargar el camión es de cualquier despachador.
  //
  // Lo que impide un cierre doble NO es la propiedad sino el estado: `updateStatus`
  // ata el UPDATE al estado leído, así que de dos cierres simultáneos el segundo se
  // lleva un 409.
  //
  // `despachadorId` queda en la firma de la función para no tocar a los llamadores,
  // pero acá ya no se usa. La trazabilidad de QUIÉN cargó no se pierde: vive en el
  // manifiesto, que `cargarCamion` arma aparte con su propio `despachador_id`.
  //
  // La transición se valida ANTES de guardar la firma, para no dejar una firma
  // huérfana si el cierre es rechazado (409).
  //
  // Terminar de contar con contenedores (037) exige que estén todos cerrados y
  // recalcula el total de lo que hay en ellos — ver validarParaFinalizar. Va
  // antes del cambio de estado: si algo no cuadra, el despacho sigue en
  // recolección y la persona lo corrige ahí.
  if (estado === "Pendiente_carga") await ContenedoresService.validarParaFinalizar(id);

  // GUARDIAS DE LA COLA (spec R4.5, R8.1) — corren con la fila que `updateStatus` YA leyó
  // (`grupo_id`, `destino`) y ANTES de escribir: si lanzan, la parte no avanza y nada se pierde.
  // Un despacho suelto (Machado, legado) no cuesta ninguna consulta extra.
  //
  //   · `interno` (5.º argumento; NUNCA sale del cuerpo HTTP, el controlador no lo reenvía) es el
  //     cierre de la propia cola: el cierre automático (R9.2) y «cerrar parte» del admin. Solo ese
  //     camino puede cerrar una parte sin resolver.
  //   · Pendiente_carga MANUAL de una parte agrupada sin resolver -> 409 PARTE_SIN_RESOLVER: el
  //     despachador debe usar «Terminé mi lista» / «Finalizó jornada» (o pedirle al admin que la
  //     cierre). Si no, se cerraría con lo de la cola (o de una sesión activa) sin contar.
  //   · Recolectado de una parte sin resolver -> el mismo 409 (antes quedaba sin requisición y sin
  //     marca de pendiente: se perdía).
  //   · Pendiente_carga: el ALCANCE de la auto-clasificación (R8.1) se calcula acá. Si la config
  //     no se puede leer lanza 503 y la parte NO avanza (fail-closed): clasificar de más pone un
  //     Fantasma a un renglón ajeno.
  //   · COMPUERTA ATÓMICA (050, spec G2.1): una parte AGRUPADA de Llano con la bandera encendida pasa
  //     a Pendiente_carga —manual E interno— por `traslados_cerrar_parte_resuelta`, que re-verifica
  //     bajo el lock del grupo que la parte sigue En_recoleccion y está resuelta, y escribe el estado
  //     en la misma transacción. Solo cambia el PASO DE ESCRITURA (`escribir` de `updateStatus`): la
  //     validación de canastillas, la firma, la clasificación y el correo siguen igual y en su orden.
  //     Si la función no está aplicada devuelve null y se escribe como siempre.
  let alcance = null;
  let limpiaFalloDeCierre = false;
  let compuerta = false;
  let porCompuerta = false;
  // La config de priorización se lee UNA vez por invocación (la guardia, el alcance y la compuerta la comparten).
  const memo = {};
  const actualizado = await DespachoModel.updateStatus(id, estado, {
    antes: async (actual) => {
      // Reapertura de una parte agrupada (Pendiente_carga -> En_recoleccion): el motivo de un
      // cierre fallido anterior ya no vale. Se decide con la fila ya leída (sin consulta extra).
      // El cierre MANUAL de una parte agrupada (-> Pendiente_carga, no `interno`) también lo
      // olvida: el cierre de la cola ya lo limpia por su cuenta (`intentarCerrarParte`).
      limpiaFalloDeCierre =
        Boolean(actual.grupo_id) &&
        ((estado === "En_recoleccion" && actual.estado === "Pendiente_carga") ||
          (estado === "Pendiente_carga" && !interno));
      if (!interno && (estado === "Pendiente_carga" || estado === "Recolectado") && actual.grupo_id) {
        const r = await Priorizacion.estadoResolucionParte(actual, { memo, usuario: despachadorId });
        if (!r.resuelta) {
          const e = createError(
            409,
            `${r.motivo || "Esta parte todavía tiene productos de la cola sin resolver."} ` +
              (estado !== "Pendiente_carga" ? "No se puede cargar el camión hasta que se resuelva." : consejoCierre(r)),
          );
          e.codigo = "PARTE_SIN_RESOLVER";
          throw e;
        }
      }
      if (estado === "Pendiente_carga") {
        alcance = (await Priorizacion.alcanceDeClasificacion(actual, { memo })) ?? null;
        // Después del alcance: comparte la config (memo) y una parte suelta / Machado no cuesta nada.
        compuerta = await Priorizacion.requiereCompuertaDeCierre(actual, { memo });
      }
    },
    escribir: async (actual) => {
      if (!compuerta) return null;
      const fila = await Priorizacion.cerrarParteConCompuerta(actual);
      porCompuerta = Boolean(fila);
      return fila;
    },
  });

  // La compuerta ya escribió. Quien presionó «Terminé mi lista» ENTRE el alcance de arriba y la
  // compuerta tiene sus renglones sin tocar en una sesión `terminada`: se recalcula el alcance (una
  // sola lectura de sesiones, la config sale del memo) para que se clasifiquen (spec G2.9). Si la
  // lectura falla se conserva el alcance previo: tras escribir el estado NUNCA se lanza.
  if (porCompuerta) {
    try {
      alcance = (await Priorizacion.alcanceDeClasificacion(actualizado, { memo })) ?? alcance;
    } catch (err) {
      console.warn(
        `[despacho] ${id}: no se pudo recalcular el alcance de la clasificación tras la compuerta; se usa el previo: ${err.message}`,
      );
    }
  }

  // Best-effort y después de la escritura: `limpiarFallo` nunca lanza. Machado / despachos sueltos
  // (sin grupo) no entran: cero consultas extra.
  if (limpiaFalloDeCierre) await Priorizacion.limpiarFallo(id);

  // Recién con el estado ya avanzado, persistimos la firma.
  if (firmaData) {
    const rol = estado === "Recolectado" ? "despachador" : "auditor";
    await FirmaModel.create({ despacho_id: id, rol, firma_data: firmaData });
  }

  if (estado === "Pendiente_carga") await efectosPostCierreRecoleccion(id, { alcance });

  if (estado === "Recolectado") {
    // El correo de cierre YA salió al finalizar la recolección (Pendiente_carga).
    // Acá queda subir a SIESA con las cantidades del DESPACHADOR. La palabra la tiene el
    //    despachador: SIESA refleja lo que salió del camión. El auditor ya NO sube
    //    a SIESA — solo verifica y manda el correo comparativo (ver
    //    confirmarAuditoria). Patrón resiliente: marcar 'pendiente' ANTES de
    //    intentar, para que el cron lo levante si esta instancia muere en el envío.
    try {
      // R4.5: una parte sin resolver NO llega acá: `cambiarEstado` la rechaza antes de avanzar
      // (409 PARTE_SIN_RESOLVER), así que la requisición nunca queda perdida a medias.
      await marcarRequisicionPendiente(id);
      const despacho = await DespachoModel.findById(id);
      // Nunca lanza; { estado, motivo, siesaData?, httpStatus? }
      const r = await enviarRequisicion(despacho);
      // Si la subida NO salió, avisar al líder de inventarios. Los 'omitido' son
      // benignos (ya enviado / carrera).
      //
      // 'incierto' va por otro correo, y esa separación es el arreglo de un
      // incidente concreto (09/09/2026, despacho 5f4ed946). Hasta hoy este `if`
      // no lo incluía: el ÚNICO estado que exige una persona era el único que no
      // le avisaba a ninguna. Y no alcanza con agregarlo acá, porque el mensaje
      // que hace falta es el opuesto — un "error al subir" empuja a ir al ERP y
      // hacer el documento a mano, que es exactamente lo que pasó y lo que
      // duplica movimientos. El correo de incierto pide lo contrario: esperar,
      // porque el barrido lo verifica contra SIESA en los próximos minutos.
      if (r && r.estado === "incierto") {
        // Sin la consulta de tránsito no hay barrido que lo resuelva, así que no
        // se le promete a nadie una verificación que no va a ocurrir.
        const situacion = consultaConfigurada() ? "detectado" : "trabado";
        const aviso = await enviarInciertoSiesa(despacho, { situacion, detalle: r.motivo }).catch((e) =>
          console.error("[despacho] correo de incierto SIESA falló:", e.message),
        );
        await marcarAvisadoSiFueEnviado(id, aviso);
      } else if (r?.esperandoEntrada) {
        // NO es un error: la salida entró y la entrada sale sola en unos minutos
        // (SIESA necesita ese rato para dejar la salida lista). Sin esta rama,
        // el cierre normal de CADA despacho mandaría un correo de error, y una
        // alarma que suena siempre es una alarma que nadie mira.
        console.log(`[despacho] ${id}: salida en SIESA, la entrada queda en cola.`);
      } else if (r && (r.estado === "fallido" || r.estado === "pendiente")) {
        const aviso = await enviarErrorSiesa(despacho, r).catch((e) =>
          console.error("[despacho] correo de error SIESA falló:", e.message),
        );
        await marcarAvisadoSiFueEnviado(id, aviso);
      }
    } catch (err) {
      console.error("[despacho] envío a SIESA falló (queda pendiente):", err.message);
    }
  }

  return actualizado;
}

/**
 * Deja la requisición en 'pendiente' si todavía no se envió.
 * Es la red de seguridad: si el proceso muere durante el envío, el cron la ve.
 */
async function marcarRequisicionPendiente(id) {
  await DespachoModel.marcarSiesaPendiente(id);
}

/**
 * Iniciar recolección reclamando el despacho (modelo pool).
 * Atómico: solo funciona si sigue en "Creado", dos despachadores no lo toman a la vez.
 * Si el despacho se creó sin despachador asignado, se asigna en este paso.
 */
export async function iniciarRecoleccion(id, despachadorId) {
  return conGuardiaDeCola((opts) => DespachoModel.iniciarRecoleccion(id, despachadorId, opts));
}

/**
 * Una parte AGRUPADA con la cola activa se arranca y se suelta por la cola (solicitar / liberar
 * / terminar), no con el iniciar/abandonar legado: abandonar resetearía conteos de otros y
 * iniciar le pondría un dueño único a un despacho compartido. 409 USAR_COLA.
 *
 * CERO consultas extra para lo de siempre: la operación legada se intenta con `sinGrupo` (una
 * condición más en su mismo UPDATE). Solo si cae sobre una parte agrupada el modelo avisa
 * (PARTE_AGRUPADA) y recién ahí se mira la bandera (estricto: un error de config no abre el
 * candado). Bandera apagada: se repite la operación sin la condición, como antes de la cola.
 */
async function conGuardiaDeCola(operacion) {
  try {
    return await operacion({ sinGrupo: true });
  } catch (err) {
    if (err?.codigo !== "PARTE_AGRUPADA") throw err;
    const ctx = await Priorizacion.contextoPriorizacion(err.destino, { estricto: true });
    if (!ctx) return operacion({ sinGrupo: false });
    const e = createError(
      409,
      "Esta parte pertenece a un grupo con cola por usuario: pedí tus productos desde la lista del grupo.",
    );
    e.codigo = "USAR_COLA";
    throw e;
  }
}

/**
 * Abandonar la recolección: el dueño suelta el despacho, que vuelve al pool
 * LIMPIO (reset de cantidades). Dos pasos, en orden:
 *   1. Flip atómico con candado de propiedad (valida dueño + estado). Si falla
 *      (403/409/404), NO se resetea nada.
 *   2. Reset de las cantidades de los ítems: el próximo cuenta y firma desde cero.
 */
export async function abandonarRecoleccion(id, despachadorId) {
  if (!despachadorId) {
    const e = new Error("Falta identificar al despachador que abandona");
    e.statusCode = 400;
    e.expose = true;
    throw e;
  }
  const despacho = await conGuardiaDeCola((opts) =>
    DespachoModel.abandonarRecoleccion(id, despachadorId, opts),
  );
  await ItemModel.resetRecoleccionByDespacho(id);
  // Los contenedores son parte del conteo: si quedaran, el próximo encontraría
  // canastillas "llenas" con productos que el reset acaba de poner sin contar.
  await ContenedoresService.borrarTodos(id);
  return despacho;
}

/**
 * Verificar que un despachador puede escribir sobre la recolección de un despacho
 * (existe, está En_recoleccion y es suyo). Candado de propiedad — ver el modelo.
 */
export async function assertPuedeRecolectar(despachoId, despachadorId) {
  return DespachoModel.assertPuedeRecolectar(despachoId, despachadorId);
}

/**
 * Envía lo que ya está listo y pasa lo pendiente a un traslado nuevo.
 *
 * Solo el flujo LLANO. En General finalizar EXIGE que cada renglón esté
 * resuelto, así que no existe el escenario de "lo dejo a medias": la persona
 * tiene que decidir producto por producto antes de cerrar. El llano es el que
 * auto-clasifica lo que quedó sin tocar, y por eso es el que necesita esta
 * salida (ver el encabezado de sql/032).
 */
export async function dividirEnPartes(id) {
  const despacho = await DespachoModel.findById(id);
  if (!despacho) throw createError(404, "Despacho no encontrado");
  if (!esFlujoAbc(despacho.flujo || "general")) {
    throw createError(
      409,
      "Enviar por partes es de los flujos Llano y Machado (A/B/C). En General hay que resolver cada producto antes de cerrar.",
    );
  }
  // LAS CANASTILLAS ABIERTAS NO BLOQUEAN — y antes sí.
  //
  // El bloqueo tenía sentido cuando el botón lo apretaba el DESPACHADOR: "cerrá
  // la canastilla 3 antes de enviar" era una instrucción que podía cumplir ahí
  // mismo. Desde que partir es una acción del ADMIN desde el monitor, ese mismo
  // mensaje le pide algo que no puede hacer —la canastilla la cierra quien la
  // está llenando— y lo deja llamando por teléfono justo cuando necesita
  // resolver rápido. Un portón que solo puede abrir alguien que no lo está
  // mirando no es un portón: es un bloqueo.
  //
  // Y no se pierde nada: una canastilla solo contiene renglones YA contados, y
  // los contados por definición no se mudan (ver `esMovibleAParte2`). La parte 2
  // sale igual de limpia, y la canastilla se queda abierta en la parte 1, donde
  // estaba.
  //
  // LA RED SIGUE PUESTA, EN EL LUGAR CORRECTO
  // `ContenedoresService.validarParaFinalizar` corre al pasar a
  // `Pendiente_carga` y ahí sí exige que no quede ninguna abierta ni vacía (y
  // recalcula los topes). O sea: el despachador no puede cerrar la recolección
  // con una canastilla a medio declarar — que es donde la integridad importaba.
  // Lo único que cambió es que ya no bloquea una operación que no la ensucia.
  //
  // PARTES AGRUPADAS (priorización de Llano, 046): una parte de un grupo de publicación
  // no se divide con este camino. Con la bandera encendida la forma de cerrar una parte
  // es "cerrar parte" (S4), que sabe de la cola y de las sesiones; partirla acá dejaría
  // ítems asignados a alguien dentro de un despacho que ya no es el suyo. Con la bandera
  // apagada (rollback) sí se permite: la parte 2 hereda el grupo y se limpia la
  // asignación, para no dejar fantasmas si se vuelve a encender.
  // Sin grupo no se consulta nada extra: el camino de siempre es idéntico.
  const grupoId = despacho.grupo_id ?? null;
  if (grupoId) {
    const ctx = await Priorizacion.contextoPriorizacion(despacho.destino, { estricto: true });
    if (ctx) {
      const e = createError(
        409,
        "Esta parte pertenece a un grupo de publicación: cerrala con \"Cerrar parte\" en vez de enviarla por partes.",
      );
      e.codigo = "USAR_CERRAR_PARTE";
      throw e;
    }
  }
  return DespachoModel.dividirEnPartes(id, { grupoId, limpiarAsignacion: Boolean(grupoId) });
}

/**
 * CAMIÓN CARGADO — cierra la recolección con el manifiesto de carga.
 *
 * Es el reemplazo del cierre directo: antes el despachador firmaba y el despacho
 * pasaba a `Recolectado` de una. Ahora primero llena el manifiesto (quién se lleva
 * la carga, en qué camión, cuánto pesa) y este endpoint hace las dos cosas.
 *
 * POR QUÉ ACÁ Y NO EN `cambiarEstado`
 * El disparo de SIESA NO se movió: sigue colgando de `Recolectado`. Lo que se
 * movió es CUÁNDO el despacho llega a ese estado — ahora es cuando el camión sale
 * de verdad, no cuando el despachador terminó de contar. Todo lo que colgaba de
 * `Recolectado` (correos, auto-clasificación del flujo llano, subida a SIESA, y el
 * `disponible_at` que arranca el reloj del auditor) sigue igual y ahora ocurre en
 * el momento correcto.
 *
 * ORDEN DE LAS OPERACIONES — importa:
 *   1. Guard: existe, no inactivo, en `Pendiente_carga` y del despachador que
 *      llama. Va PRIMERO para no dejar un manifiesto huérfano si el cierre iba a
 *      ser rechazado igual (403/409).
 *   2. Manifiesto.
 *   3. Cierre `Pendiente_carga` → `Recolectado`, y con él SIESA y los correos.
 *
 * Si el paso 3 falla (por ejemplo, otro despachador cerró en el medio), el
 * manifiesto ya quedó escrito. Por eso el paso 2 REUSA el existente en vez de
 * fallar con "ya tiene manifiesto": un reintento tiene que poder completar el
 * cierre, no quedar trabado por su propio intento anterior.
 *
 * @param {string} despachoId
 * @param {object} manifiesto - datos del formulario (vehículo, conductor, ruta, peso)
 * @param {object} opts
 * @param {string} opts.despachadorId
 * @param {string} [opts.firmaData] - firma del despachador (base64)
 * @returns {Promise<{manifiesto:object, despacho:object}>}
 */
export async function cargarCamion(
  despachoId,
  manifiesto = {},
  { despachadorId, firmaData, firmaConductor, pdfBase64 } = {},
) {
  // 1. ¿Puede cargar? (existe, no inactivo, está Pendiente_carga y es suyo)
  const guardia = await DespachoModel.assertPuedeCargar(despachoId, despachadorId);

  // 1b. R4.5: una parte con renglones de la cola sin resolver no genera su manifiesto
  //     todavía. En S3 el hook siempre dice "resuelta" (no hay cola).
  const { resuelta, motivo } = await Priorizacion.estadoResolucionParte({
    ...(guardia || {}),
    id: despachoId,
  });
  if (!resuelta) {
    const e = createError(
      409,
      motivo || "Esta parte todavía tiene productos de la cola sin resolver: no se puede cargar el camión.",
    );
    e.codigo = "PARTE_SIN_RESOLVER";
    throw e;
  }

  // 2. Manifiesto — idempotente ante un reintento del cierre.
  let doc = await ManifiestoModel.porDespacho(despachoId);
  if (!doc) {
    doc = await ManifiestoModel.crear(despachoId, {
      ...manifiesto,
      despachador_id: despachadorId,
    });
  }

  // 3. Cierre. Acá se dispara todo lo que cuelga de `Recolectado`.
  //    `cambiarEstado` persiste la firma del DESPACHADOR (rol 'despachador').
  // La resolución de la parte ya se verificó arriba (1b): `interno` evita repetir la consulta.
  const despacho = await cambiarEstado(despachoId, "Recolectado", firmaData, despachadorId, { interno: true });

  // 3b. Firma del CONDUCTOR — se guarda junto a la del despachador para que la
  //     reimpresión del manifiesto pueda re-estampar ambas. Va DESPUÉS del cierre
  //     (que ya validó propiedad y transición) y es best-effort: el camión ya
  //     salió, un fallo al guardar la firma no puede tumbar el cierre.
  if (firmaConductor) {
    try {
      await FirmaModel.create({
        despacho_id: despachoId,
        rol: "conductor",
        firma_data: firmaConductor,
      });
    } catch (e) {
      console.error("[despacho] no se pudo guardar la firma del conductor:", e.message);
    }
  }

  // 4. Correo a inventarios con el PDF del manifiesto. VA DESPUÉS del cierre y es
  //    best-effort: la carga ya es un hecho y se subió a SIESA; un fallo de correo
  //    no puede tumbar el flujo. Por eso no se await-ea dentro de un try que
  //    propague — se atrapa acá mismo.
  //    Se relee el despacho COMPLETO en vez de reusar el que devuelve el cierre:
  //    `updateStatus` devuelve la cabecera sola, sin `traslados_items`, y el correo
  //    informa cuántos renglones salieron. Con la cabecera pelada ese conteo decía
  //    siempre "0 de 0".
  DespachoModel.findById(despachoId)
    .then((completo) => enviarManifiestoCarga(completo || despacho, doc, pdfBase64))
    .catch((e) => console.error("[despacho] correo del manifiesto falló:", e.message));

  return { manifiesto: doc, despacho };
}

/** El manifiesto de un despacho (para el panel del admin y el del auditor). */
/**
 * Todos los manifiestos, con filtro de fecha. Ver el modelo para el porqué de
 * mostrarlos todos y no solo los propios.
 */
export async function listarManifiestos(opts) {
  return ManifiestoModel.listarTodos(opts);
}

export async function obtenerManifiesto(despachoId) {
  const doc = await ManifiestoModel.porDespacho(despachoId);
  if (!doc) return null;

  // Adjuntamos las firmas del DESPACHADOR y el CONDUCTOR para que la reimpresión
  // del manifiesto (front) las re-estampe en el PDF. La del AUDITOR queda afuera a
  // propósito: no pertenece al manifiesto, vive solo en la zona de auditoría.
  // Best-effort: si la lectura falla, el manifiesto igual se devuelve (la
  // reimpresión saldrá sin firmas, como antes de esto).
  const firmas = {};
  try {
    const registros = await FirmaModel.findByDespacho(despachoId);
    for (const f of registros || []) {
      // `findByDespacho` viene ordenada asc por fecha: la última de cada rol gana.
      if (f.rol === "despachador" || f.rol === "conductor") firmas[f.rol] = f.firma_data;
    }
  } catch (e) {
    console.error("[despacho] no se pudieron leer las firmas del manifiesto:", e.message);
  }

  // Canastillas que viajaron (037), para que la reimpresión las liste igual que
  // el PDF que se generó al cargar. Best-effort: sin esto sale como antes.
  let contenedores = null;
  try {
    const [despacho, lista] = await Promise.all([
      DespachoModel.findById(despachoId),
      ContenedorModel.listarPorDespacho(despachoId),
    ]);
    contenedores = ContenedoresService.resumenParaManifiesto(despacho?.traslados_items || [], lista);
  } catch (e) {
    console.error("[despacho] no se pudieron leer los contenedores del manifiesto:", e.message);
  }

  return { ...doc, firmas, contenedores };
}

/**
 * Registrar cantidad recolectada por el despachador para un item.
 * `motivo` (opcional): motivo del faltante — ver ItemModel.MOTIVOS_FALTANTE.
 * `despachoId`: el renglón TIENE que ser de ese despacho (ver el modelo).
 * `opts.exigirAsignacion`: cola por usuario (047), ver `ItemModel.updateCantidadDespachador`.
 * `opts.conteo`: `{unidad, factor}` en que contó el celular (044), ver `ItemModel.factorDeCuadre`.
 */
export async function registrarRecoleccion(itemId, cantidad, agotado, motivo = null, nueva_um = null, nueva_cant_admin = null, nuevo_factor = null, recolectadoPor = null, despachoId = null, cantidadSuelta = null, motivoNota = null, opts = {}) {
  return ItemModel.updateCantidadDespachador(itemId, cantidad, agotado, motivo, nueva_um, nueva_cant_admin, nuevo_factor, recolectadoPor, despachoId, cantidadSuelta, motivoNota, opts);
}

/** Renglones por tanda en `registrarLoteRecoleccion`. */
export const TANDA_RECOLECCION = 8;

/**
 * Escribe un lote de conteos del despachador (`POST /:id/recolectar`).
 *
 * TRES RESPUESTAS POR RENGLÓN, y solo una es un error de verdad:
 *   · escrito                     → va en `resultados`.
 *   · RENGLON_TOMADO              → lo cuenta otra persona: va en `conflictos`
 *                                   para que el front lo marque como ajeno.
 *   · RENGLON_CERRADO             → (056) el renglón quedó «cerrado sin recolectar»: va en
 *                                   `conflictos` con `codigo: "RENGLON_CERRADO"` (rechazo permanente).
 *   · ASIGNADO_A_OTRO             → (cola por usuario, 047) el renglón está asignado a otra
 *                                   persona o sigue en la cola: también va en `conflictos`
 *                                   y el resto del lote se procesa. Cada conflicto trae su
 *                                   `codigo` (RENGLON_TOMADO | ASIGNADO_A_OTRO).
 *   · RENGLON_FUERA_DEL_DESPACHO  → ya no es de este traslado (se mudó a la parte
 *                                   2 o se quitó): va en `fuera_de_despacho`. No
 *                                   se escribe en ningún lado, y el front deja de
 *                                   reintentarlo porque la respuesta es 200.
 * Cualquier otro error (red, 422 de tope) se propaga: no es un choque esperable y
 * esconderlo sería perder el conteo en silencio.
 *
 * POR QUÉ DE A TANDAS, CON UNA CERCA ENTRE TANDA Y TANDA
 * El cierre del front manda TODOS los renglones en un solo POST, y escribirlos
 * lleva segundos. Antes el estado del despacho se miraba una sola vez al entrar:
 * si en ese rato otro celular cerraba, abandonaba o partía el traslado, el POST
 * seguía escribiendo como si nada — así fue como un cierre le escribió ceros a la
 * parte 2 de otro traslado. Ahora, antes de cada tanda se vuelve a verificar que
 * el despacho siga En_recoleccion; si cambió, se corta con 409 y lo que no se
 * escribió queda pendiente en el celular (el front no lo borra ante un error).
 *
 * Dentro de la tanda se escribe en paralelo: son renglones distintos (el lote se
 * deduplica antes, gana la última aparición de cada id) y así un cierre de 300
 * renglones no se acerca al tiempo máximo de la función en Vercel.
 *
 * @param {string} despachoId
 * @param {Array<object>} items - [{ id, cantidad, agotado?, motivo?, nueva_unidad_medida?, ... }]
 * @param {string|null} despachadorId - correo de quien cuenta
 * @returns {Promise<{resultados: object[], conflictos: object[], fuera_de_despacho: object[]}>}
 */
export async function registrarLoteRecoleccion(despachoId, items, despachadorId = null) {
  const despacho = await DespachoModel.assertPuedeRecolectar(despachoId, despachadorId);

  // Cola por usuario: con la bandera encendida y una parte agrupada de Llano, cada renglón
  // tiene que estar asignado a quien escribe. Se decide UNA vez por lote; en cualquier otro
  // caso (bandera apagada, Machado, despacho suelto) no hay ninguna consulta extra.
  const exigirAsignacion = await Priorizacion.exigeAsignacion({
    id: despachoId,
    destino: despacho?.destino,
    grupo_id: despacho?.grupo_id ?? null,
  });

  const unicos = [...new Map((items || []).map((it) => [it.id, it])).values()];

  // Motivos atados a una sede ("En custodia" es solo de Plaza). Se rechaza el lote
  // ENTERO antes de escribir nada: un rechazo a mitad de camino dejaría la mitad
  // de los renglones escritos.
  const motivoAjeno = unicos.find(
    (it) => it.motivo && !ItemModel.motivoPermitidoEnOrigen(it.motivo, despacho?.origen),
  );
  if (motivoAjeno) {
    const e = new Error(
      `El motivo "${motivoAjeno.motivo}" no está disponible para traslados que salen de ${despacho?.origen}.`,
    );
    e.statusCode = 422;
    e.expose = true;
    throw e;
  }

  const resultados = [];
  const conflictos = [];
  const fuera = [];

  for (let desde = 0; desde < unicos.length; desde += TANDA_RECOLECCION) {
    if (desde > 0) await DespachoModel.assertPuedeRecolectar(despachoId, despachadorId);

    const tanda = unicos.slice(desde, desde + TANDA_RECOLECCION);
    const salidas = await Promise.allSettled(
      tanda.map((item) =>
        registrarRecoleccion(
          item.id,
          item.cantidad,
          item.agotado,
          item.motivo,
          item.nueva_unidad_medida,
          item.nueva_cantidad_admin,
          item.nuevo_factor,
          despachadorId,
          despachoId,
          item.cantidad_suelta ?? null,
          item.motivo_nota ?? null,
          {
            exigirAsignacion,
            // Unidad en la que contó el celular (044). Ver Item.model → factorDeCuadre.
            conteo: item.unidad_conteo ? { unidad: item.unidad_conteo, factor: item.factor_conteo ?? null } : null,
          },
        ),
      ),
    );

    let errorGrave = null;
    salidas.forEach((s, i) => {
      if (s.status === "fulfilled") {
        resultados.push(s.value);
        return;
      }
      const err = s.reason;
      if (
        err?.codigo === "RENGLON_TOMADO" ||
        err?.codigo === "ASIGNADO_A_OTRO" ||
        err?.codigo === "RENGLON_CERRADO"
      ) {
        conflictos.push({
          item_id: tanda[i].id,
          dueno: err.dueno,
          error: err.message,
          codigo: err.codigo,
        });
      } else if (err?.codigo === "RENGLON_FUERA_DEL_DESPACHO") {
        fuera.push({ item_id: tanda[i].id, error: err.message });
        console.warn(
          `[recolectar] ${despachoId}: el renglón ${tanda[i].id} ya no es de este despacho — no se escribió`,
        );
      } else if (!errorGrave) {
        errorGrave = err;
      }
    });
    // Se espera a que termine la tanda entera antes de propagar: lo que ya se
    // escribió queda escrito, y el reintento del front es idempotente.
    if (errorGrave) throw errorGrave;
  }

  return { resultados, conflictos, fuera_de_despacho: fuera };
}

/**
 * ¿Este ítem NO salió de la bodega origen?
 * Marcado agotado, o recolectado en 0 ⇒ nunca subió al camión.
 *
 * Esta es la MISMA regla con la que el auditor recibe su lista (ver
 * auditor.controller). Tiene que ser una sola: si el auditor no ve un ítem pero
 * la comparación sí lo cuenta, aparece una diferencia que él no puede resolver
 * ni entender. Lo que se oculta y lo que se compara deben coincidir siempre.
 *
 * `cantidad_despachador == null` es "nunca se registró", no "no se envió": ese
 * ítem sigue visible y sigue comparándose.
 */
export function noSalioDeOrigen(item) {
  return (
    item.agotado === true ||
    // 056: un renglón cerrado sin recolectar nunca viajó, aunque su cantidad siga en null.
    estaCerradoSinRecolectar(item) ||
    (item.cantidad_despachador != null && Number(item.cantidad_despachador) === 0)
  );
}

/**
 * ¿El ítem NO debe llegar al auditor? Une dos motivos distintos:
 *   1. No salió de origen (agotado / recolectado en 0) — no hay nada físico.
 *   2. El admin lo EXCLUYÓ (`siesa_omitido`) — se maneja aparte, fuera del
 *      flujo automático, así que tampoco entra a la recepción.
 *
 * OJO: un excluido SÍ salió de origen (su cantidad no se toca), por eso NO va
 * dentro de noSalioDeOrigen — ese nombre mentiría, y el correo de faltantes que
 * lo usa cuenta lo que físicamente no viajó, cosa que un excluido sí hizo.
 *
 * Tiene que ser la MISMA regla en la lista del auditor y en la comparación: si
 * el auditor no ve un ítem pero la comparación lo cuenta, le aparece una
 * diferencia fantasma que no puede resolver.
 */
export function ocultoParaAuditor(item) {
  return noSalioDeOrigen(item) || item.siesa_omitido === true;
}

/**
 * Auditoría — Paso 1: COMPARAR (solo lectura, no firma, no cambia estado).
 * Revela la comparación entre lo que recolectó el despachador y lo que contó el
 * auditor. `match` es true si ninguna diferencia es distinta de 0.
 *
 * Solo compara los ítems que el auditor pudo ver (los que salieron de origen).
 *
 * @param {string} despachoId
 * @param {Array<{id, cantidad_auditor}>} itemsAuditor
 * @returns {{ match: boolean, differences: Array }}
 */
export async function compararAuditoria(despachoId, itemsAuditor) {
  const despacho = await DespachoModel.findById(despachoId);
  if (!despacho) throw createError(404, "Despacho no encontrado");

  // Con canastillas (038), todas cerradas o declaradas no recibidas.
  await RecepcionContenedores.validarParaComparar(despachoId);

  // Trazabilidad (#1): el primer comparar marca el inicio de la auditoría.
  // Best-effort e idempotente — nunca frena la comparación.
  await DespachoModel.marcarAuditoriaIniciada(despachoId).catch((e) =>
    console.error("[auditoría] no se pudo marcar inicio:", e.message),
  );

  // Y refresca la señal de actividad para el barrido de alertas: comparar es
  // trabajo del auditor igual que abrir. Sin esto, un recuento largo entre el
  // Comparar y el Confirmar podría quedar fuera de la ventana de gracia y el
  // traslado se inactivaría con la persona todavía contando. Ver migración 015.
  await DespachoModel.marcarAuditoriaAbierta(despachoId).catch(() => {});

  // El conteo que se compara es el del SERVIDOR (todos los auditores sumados)
  // cuando existe. El del cuerpo queda solo para un panel viejo que todavía no
  // guarda escaneo por escaneo — ver `conteoDeRecepcion`.
  const { porItem, hayConteos } = await conteoDeRecepcion(despachoId);
  const conteoAuditor = hayConteos
    ? new Map([...porItem].map(([id, c]) => [id, c.cantidad]))
    : new Map((itemsAuditor || []).map((i) => [i.id, Number(i.cantidad_auditor) || 0]));

  let match = true;
  // Devolvemos TODOS los items comparados (no solo los que difieren) para que el
  // panel muestre la tabla completa; `match` indica si hubo alguna discrepancia.
  const visibles = (despacho.traslados_items || []).filter((it) => !ocultoParaAuditor(it));
  const differences = visibles.map((item) => {
    const cantidadAuditor = conteoAuditor.has(item.id)
      ? conteoAuditor.get(item.id)
      : 0;
    // Canonicalización a UND: el auditor cuenta y envía en UND. El despachador
    // guardó en la unidad del ítem, pero `cantidad_despachador × factor` da SIEMPRE
    // el total real en UND (el factor queda sincronizado con la unidad guardada).
    // Así la comparación es en la misma unidad y no compara peras con manzanas.
    const cantidadDespachador =
      (Number(item.cantidad_despachador) || 0) * (Number(item.factor) || 1);
    const diferencia = cantidadAuditor - cantidadDespachador;
    if (diferencia !== 0) match = false;

    return {
      id: item.id,
      codigo_item: item.codigo_item,
      descripcion: item.descripcion,
      cantidad_despachador: cantidadDespachador,
      cantidad_auditor: cantidadAuditor,
      diferencia,
      no_recibido: item.no_recibido || false,
    };
  });

  return { match, differences };
}

/**
 * Completa código, descripción y UM de un ítem que el auditor agregó fuera de
 * lista, consultando SIESA por lo que se escaneó.
 *
 * Best-effort a propósito: si la consulta falla, se inserta lo que mandó el front.
 * Un renglón sin descripción es un problema de lectura; perder el conteo del
 * auditor por un timeout de SIESA es un problema de inventario.
 */
async function completarFichaItem(item) {
  // Se consulta SIEMPRE, aunque el front ya haya mandado descripción. Antes se
  // salía temprano en ese caso, y con eso se perdían dos cosas que el front NO
  // tiene: el `grupo` (para que el ítem caiga en su pasillo y no en "Sin grupo")
  // y la traducción del código de barras al código SIESA — que es lo que hace que
  // la FOTO cargue, porque el catálogo de imágenes se busca por código SIESA.
  try {
    const ficha = await fichaDeItem(item?.codigo_item);
    return {
      ...item,
      // El código resuelto manda sobre el escaneado: si el lector devolvió un EAN,
      // guardarlo crudo deja el renglón sin imagen para siempre.
      codigo_item: ficha.codigo_item || item?.codigo_item,
      // La descripción del front gana: puede ser la que el auditor escribió a mano
      // para algo que ningún catálogo conoce.
      descripcion: item?.descripcion || ficha.descripcion || null,
      unidad_medida: item?.unidad_medida || ficha.unidad_medida || "UND",
      grupo: item?.grupo || ficha.grupo || null,
      categoria: item?.categoria || ficha.subgrupo || null,
    };
  } catch (err) {
    console.error("[auditoria] no se pudo completar la ficha del ítem:", err.message);
    return item;
  }
}

/**
 * Auditoría — Paso 2: CONFIRMAR (decisión + firma, finaliza el despacho).
 * Persiste cantidad_auditor y diferencia por item, la firma del auditor y el
 * auditor_id, y avanza el estado según la decisión.
 *
 * @param {string} despachoId
 * @param {object} payload
 * @param {"aprobado"|"inconsistencia"|"rechazado"} payload.decision
 * @param {string} [payload.auditorId]
 * @param {string} payload.firmaData
 * @param {Array<{id, cantidad_auditor}>} payload.items
 * @returns {{ estado: string }}
 */
/** Estados en los que se puede confirmar la recepción. */
const ESTADOS_AUDITABLES = ["Recolectado", "En_recepcion"];

/**
 * El conteo de la recepción según el SERVIDOR (migración 036): lo que guardaron
 * todos los auditores, escaneo por escaneo, consolidado por producto.
 *
 * POR QUÉ MANDA SOBRE LO QUE TRAE EL CUERPO
 * Con varios auditores, el celular que firma no es dueño de todo el conteo: lo
 * de su compañero está acá, no en su pantalla. Y aunque cuente uno solo, lo que
 * está en la base es lo que sobrevivió — el borrador del celular puede ser una
 * foto vieja de otra pestaña.
 *
 * `hayConteos = false` es un panel VIEJO (todavía en caché del navegador al
 * desplegar) que no guarda por escaneo: ahí el cuerpo es la única fuente y se
 * usa como antes. Sin este respaldo, ese auditor firmaría todo en cero.
 */
async function conteoDeRecepcion(despachoId) {
  try {
    return ConteoModel.consolidar(await ConteoModel.listarPorDespacho(despachoId));
  } catch (err) {
    // Sin la tabla (migración sin correr) o con la base caída a medias, se
    // comporta como antes. Firmar con el conteo del cuerpo es lo que se hacía
    // hasta hoy; firmar en cero no se hizo nunca.
    console.error("[auditoría] no se pudo leer el conteo del servidor:", err.message);
    return { porItem: new Map(), extras: [], hayConteos: false };
  }
}

/**
 * Arma los ítems a confirmar desde el conteo del servidor, con la MISMA forma
 * que mandaba el panel (`construirPayloadAuditoria` + `construirPayloadExtras`):
 *
 *   · No recibido → cantidad 0 + no_recibido.
 *   · Contado     → lo contado; si quedó en 0 tras un "Recontar" que nadie
 *                   volvió a escanear, lo último que alguien contó de verdad
 *                   (el previo). El 0 del reset no es una medición.
 *   · Sin filas   → 0, igual que un renglón que el panel mandaba sin contar.
 *   · Fuera de lista → `nuevo: true`, solo si se contó algo.
 */
function itemsDesdeConteo(visibles, { porItem, extras }) {
  const existentes = visibles.map((it) => {
    const c = porItem.get(it.id);
    if (!c) return { id: it.id, cantidad_auditor: 0 };
    if (c.noRecibido) return { id: it.id, cantidad_auditor: 0, no_recibido: true };
    const cantidad = c.cantidad > 0 ? c.cantidad : Number(c.previo) || 0;
    return { id: it.id, cantidad_auditor: cantidad };
  });
  const nuevos = extras
    .filter((e) => e.cantidad > 0)
    .map((e) => ({
      nuevo: true,
      codigo_item: e.codigo_item,
      descripcion: e.descripcion || undefined,
      unidad_medida: e.unidad_medida || undefined,
      cantidad_auditor: e.cantidad,
    }));
  return [...existentes, ...nuevos];
}

/** Código sin el relleno de ceros de SIESA ("0189202" → "189202"). */
const codigoSinCeros = (c) => {
  const t = String(c ?? "").trim();
  return t.replace(/^0+/, "") || t;
};

export async function confirmarAuditoria(despachoId, { decision, auditorId, firmaData, items: itemsCuerpo }) {
  const ESTADO_POR_DECISION = {
    aprobado: "Auditado",
    inconsistencia: "Recibido_con_inconsistencia",
    rechazado: "Rechazado",
  };
  const estadoFinal = ESTADO_POR_DECISION[decision];
  if (!estadoFinal) throw createError(400, `Decisión inválida: ${decision}`);

  // GUARDA ANTES DE ESCRIBIR. Antes el estado se validaba recién al final
  // (`updateStatus`), DESPUÉS de haber pisado los conteos: un segundo confirmar
  // —el reintento de una red lenta, dos pestañas— reescribía la recepción de un
  // traslado ya cerrado y recién ahí rebotaba con 409. Los datos ya estaban
  // cambiados.
  const despacho = await DespachoModel.findById(despachoId);
  if (!despacho) throw createError(404, "Despacho no encontrado");
  if (despacho.inactivo) {
    throw createError(
      409,
      "Este traslado está inactivo. Reactivalo desde el panel de alertas para continuar.",
    );
  }
  if (!ESTADOS_AUDITABLES.includes(despacho.estado)) {
    throw createError(
      409,
      `Este traslado ya está en ${despacho.estado}: la recepción se confirmó antes. No se modificó nada.`,
    );
  }

  // Con canastillas (038), todas resueltas antes de firmar — también acá y no
  // solo en comparar: confirmar es la puerta que escribe.
  await RecepcionContenedores.validarParaComparar(despachoId);

  const renglones = despacho.traslados_items || [];
  const renglonPorId = new Map(renglones.map((r) => [r.id, r]));

  // Lo que se firma es el conteo del servidor si existe (ver conteoDeRecepcion).
  const conteo = await conteoDeRecepcion(despachoId);
  const items = conteo.hayConteos
    ? itemsDesdeConteo(
        renglones.filter((r) => !ocultoParaAuditor(r)),
        conteo,
      )
    : itemsCuerpo;

  // Pertenencia, también ANTES de escribir: un id que no es de este traslado no
  // puede terminar con el conteo de otro. Se rechaza entero y no se ignora: el
  // conteo sigue en el dispositivo del auditor y una recarga lo resuelve.
  const existentes = items.filter((it) => !(it?.nuevo || it?.id == null));
  const ajenos = existentes.filter((it) => !renglonPorId.has(it.id));
  if (ajenos.length > 0) {
    throw createError(
      422,
      `${ajenos.length} producto(s) del conteo no pertenecen a este traslado. Recargá la recepción antes de firmar: no se guardó nada.`,
    );
  }

  // PLAN DEL VALOR FINAL DE CADA RENGLÓN, calculado solo con lo que trae ESTE
  // confirmar — nunca sumando sobre lo que ya hay en la base. Así un reintento
  // escribe exactamente lo mismo que el primer intento.
  //
  // Antes el sobrante que coincidía con un renglón existente se SUMABA a su
  // `cantidad_auditor` guardado: si el primer intento escribía y fallaba después
  // (red, firma), el reintento volvía a sumar y la recepción quedaba con el doble.
  //
  //  - Existentes (traen `id`) → cantidad_auditor + diferencia.
  //  - No recibidos (`no_recibido:true`) → el auditor reporta que no llegó
  //    físicamente; cantidad_auditor=0 + no_recibido=true (#5).
  //  - Nuevos (`nuevo:true`, sin `id`) → mercancía que NO venía en la lista. Si
  //    su código ya es un renglón del traslado, se suma a lo que ESTE conteo dice
  //    de ese renglón; si no, se inserta marcado como agregado_por_auditor.
  const plan = new Map(); // renglonId → { cantidad, noRecibido }
  for (const it of existentes) {
    plan.set(
      it.id,
      it.no_recibido
        ? { cantidad: 0, noRecibido: true }
        : { cantidad: Number(it.cantidad_auditor) || 0, noRecibido: false },
    );
  }

  // Se completa la ficha ANTES de decidir. El auditor agrega escaneando, y lo que
  // devuelve el lector suele ser un EAN sin descripción: resolverlo a código SIESA
  // es lo que permite reconocer que ese "extra" es un renglón que ya estaba, y lo
  // que evita un renglón sin nombre ni imagen en la comparativa y en el correo.
  // De a uno, no en paralelo: cada ficha es una consulta a Connekta, que tiene
  // límite de peticiones, y los sobrantes de una recepción son pocos.
  const nuevos = [];
  for (const it of items.filter((x) => x?.nuevo || x?.id == null)) {
    nuevos.push(await completarFichaItem(it));
  }

  const aInsertar = new Map(); // código normalizado → ítem nuevo (con cantidades sumadas)
  for (const extra of nuevos) {
    const clave = codigoSinCeros(extra.codigo_item);
    const cantidad = Number(extra.cantidad_auditor) || 0;
    const renglon = renglones.find((r) => codigoSinCeros(r.codigo_item) === clave);
    if (renglon) {
      const previo = plan.get(renglon.id);
      // Si se contó algo, llegó: el conteo anula un "no recibido" del mismo renglón.
      plan.set(renglon.id, {
        cantidad: (previo && !previo.noRecibido ? previo.cantidad : 0) + cantidad,
        noRecibido: false,
      });
      console.warn(
        `[auditoría] ${extra.codigo_item} ya es un renglón del despacho ${despachoId}: se suma a ese renglón en vez de duplicarlo.`,
      );
    } else if (aInsertar.has(clave)) {
      const acumulado = aInsertar.get(clave);
      acumulado.cantidad_auditor = (Number(acumulado.cantidad_auditor) || 0) + cantidad;
    } else {
      aInsertar.set(clave, { ...extra, cantidad_auditor: cantidad });
    }
  }

  // Escritura del plan.
  for (const [renglonId, { cantidad, noRecibido }] of plan) {
    if (noRecibido) await ItemModel.marcarNoRecibido(renglonId, despachoId);
    else await ItemModel.updateCantidadAuditor(renglonId, cantidad, despachoId);
  }
  for (const extra of aInsertar.values()) {
    await ItemModel.insertItemAuditor(despachoId, extra);
  }

  // Firma del auditor
  if (firmaData) {
    await FirmaModel.create({
      despacho_id: despachoId,
      rol: "auditor",
      firma_data: firmaData,
    });
  }

  // Quién auditó
  if (auditorId) {
    await DespachoModel.updateAuditor(despachoId, auditorId);
  }

  // Avanzar estado (valida la transición)
  await DespachoModel.updateStatus(despachoId, estadoFinal);

  // La subida a SIESA ya NO ocurre acá: la dispara el DESPACHADOR al cerrar la
  // recolección (ver cambiarEstado), con SUS cantidades. El auditor es control
  // documental — su salida es el correo con la tabla comparativa al líder de
  // inventarios. Best-effort: el cierre de la auditoría ya está persistido.
  try {
    const despacho = await DespachoModel.findById(despachoId);
    // Lo de las canastillas (038) va como una línea más; sin canastillas, null.
    const canastillas = await RecepcionContenedores.detalleAdmin(despachoId)
      .then(RecepcionContenedores.textoResumenCorreo)
      .catch(() => null);
    await enviarComparativoAuditoria(despacho, decision, { canastillas });
  } catch (err) {
    console.error("[auditoría] correo comparativo falló:", err.message);
  }

  return { estado: estadoFinal };
}

/**
 * Generar planilla Excel de un despacho.
 * @param {string} despachoId
 * @param {string} tipo - "recoleccion" | "final"
 */
export async function generarPlanilla(despachoId, tipo) {
  const despacho = await DespachoModel.findById(despachoId);
  if (!despacho) throw new Error("Despacho no encontrado");

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Backend Traslados — Merkahorro";
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(
    tipo === "recoleccion" ? "Plano Recolección" : "Plano Final",
  );

  // Columnas. En el plano FINAL todo va canonicalizado a UND para que la fila sea
  // coherente: el despachador guarda en la UM del renglón y el auditor en UND, así
  // que mezclarlos daba filas sin sentido ("despachó 2, contó 96, diferencia 0").
  // En el plano de RECOLECCIÓN se deja la UM del ítem: el despachador recoge packs,
  // no unidades, y ahí la UM nativa es la información útil.
  const esFinal = tipo === "final";
  const sufijoUnd = esFinal ? " (UND)" : "";
  sheet.columns = [
    { header: "Item", key: "codigo", width: 15 },
    { header: "Descripción", key: "descripcion", width: 40 },
    { header: "UM", key: "um", width: 8 },
    { header: `Cant. Admin${sufijoUnd}`, key: "cantAdmin", width: 14 },
    { header: `Cant. Despachador${sufijoUnd}`, key: "cantDespachador", width: 18 },
    { header: `Cant. Auditor${sufijoUnd}`, key: "cantAuditor", width: 14 },
    { header: `Diferencia${sufijoUnd}`, key: "diferencia", width: 14 },
    { header: "Estado", key: "estado", width: 14 },
  ];

  // Estilo header
  sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  sheet.getRow(1).fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF2D1578" },
  };

  // Datos
  despacho.traslados_items?.forEach((item) => {
    const factor = Number(item.factor) || 1;
    // `?? "-"` se conserva: null es "nunca se registró", distinto de un 0 real.
    sheet.addRow({
      codigo: item.codigo_item,
      descripcion: item.descripcion,
      um: item.unidad_medida,
      cantAdmin:
        item.cantidad_admin == null
          ? "-"
          : esFinal
            ? Number(item.cantidad_admin) * factor
            : item.cantidad_admin,
      cantDespachador:
        esFinal && item.cantidad_despachador != null
          ? ItemModel.despachadoEnUnd(item)
          : "-",
      // cantidad_auditor ya está en UND: el auditor cuenta y guarda en UND.
      cantAuditor: esFinal ? (item.cantidad_auditor ?? "-") : "-",
      diferencia: esFinal ? (item.diferencia ?? "-") : "-",
      estado: item.aceptado === true ? "OK" : item.aceptado === false ? "Rechazado" : "Pendiente",
    });
  });

  // Meta-info del despacho
  sheet.addRow([]);
  sheet.addRow([`Despacho: ${despacho.id}`]);
  sheet.addRow([`Origen: ${despacho.origen} → Destino: ${despacho.destino}`]);
  sheet.addRow([`Estado: ${despacho.estado}`]);
  sheet.addRow([`Fecha: ${fechaHoraLegible(despacho.created_at)}`]);

  const buffer = await workbook.xlsx.writeBuffer();
  return buffer;
}

/* =============================================================================
   «Cerrar traslado» y «Crear traslado con lo no recolectado» de un despacho SUELTO (060)

   Equivalen a la 056 / 059 pero para traslados_despachos.grupo_id IS NULL (típicamente flujo general),
   que no tienen cola ni grupo. Solo administrador. La escritura (marcado + transición a Pendiente_carga,
   o la copia al despacho nuevo) es atómica en la base; acá van las guardas, la validación de canastillas
   y los efectos del cierre normal (auto-clasificación ABC, correo de cierre, correo «sin completar»).
   ============================================================================= */

function nombreAdminDespacho(admin) {
  const nombre = typeof admin === "string" ? admin.trim() : "";
  if (!nombre) {
    const e = createError(400, "Falta identificar al administrador.");
    e.codigo = "ADMIN_REQUERIDO";
    throw e;
  }
  return nombre;
}

/** Vista previa de «Cerrar traslado» de un despacho suelto. Solo lectura. */
export async function previsualizarCierreDespacho(id) {
  return ColaModel.conteoCerrarDespacho({ despachoId: id });
}

/**
 * Admin: cierra un despacho SUELTO que está En_recoleccion aunque queden renglones sin registrar.
 *
 *   1. Guardas con la vista previa de la base (404 DESPACHO_NO_EXISTE, 409 PARTE_EN_GRUPO |
 *      ESTADO_NO_CERRABLE | NADA_RECOLECTADO): nada se escribe si falla.
 *   2. Canastillas (`validarParaFinalizar`), igual que `cambiarEstado` -> Pendiente_carga. Si hay
 *      abiertas o vacías lanza su error normal (409 CONTENEDORES_ABIERTOS | CONTENEDORES_VACIOS) y
 *      NO se fuerza nada.
 *   3. RPC atómica (060): marca lo sin tocar como `cerrado_sin_recolectar` y pasa a Pendiente_carga
 *      (con recoleccion_finalizada_at y quién cerró).
 *   4. Efectos del cierre normal y correo «cerrado sin completar»: best-effort, nunca tumban la
 *      respuesta (el cierre ya está escrito).
 *
 * @returns {Promise<{despacho_id: string, estado: string, inactivo: boolean, recolectados: number, marcados: number}>}
 */
export async function cerrarDespachoSuelto(id, { admin } = {}) {
  const nombre = nombreAdminDespacho(admin);

  const previo = await ColaModel.conteoCerrarDespacho({ despachoId: id });
  if (!previo.elegible) {
    const e =
      previo.razon === "NADA_RECOLECTADO"
        ? createError(
            409,
            "No se ha registrado ningún producto en este traslado, por lo que no se puede cerrar. Descártelo o elimínelo en su lugar.",
          )
        : createError(409, "El traslado no se puede cerrar: debe estar activo y en recolección. Actualice la pantalla.");
    e.codigo = previo.razon === "NADA_RECOLECTADO" ? "NADA_RECOLECTADO" : "ESTADO_NO_CERRABLE";
    throw e;
  }

  await ContenedoresService.validarParaFinalizar(id);

  const r = await ColaModel.cerrarDespacho({ despachoId: id, admin: nombre });

  try {
    await efectosPostCierreRecoleccion(id, { alcance: null });
  } catch (err) {
    console.error(`[despacho] cerrar traslado: los efectos del cierre de ${id} fallaron: ${err?.message}`);
  }
  try {
    const despacho = await DespachoModel.findById(id);
    if (despacho) {
      await NotificacionesCierre.notificarTrasladoCerradoSinCompletar?.(despacho, {
        usuario: nombre,
        cerradoAt: r.despacho?.cerrado_sin_recolectar_at ?? null,
        inactivo: false,
      });
    }
  } catch (err) {
    console.error(`[despacho] cerrar traslado: el correo de ${id} falló: ${err?.message}`);
  }

  return {
    despacho_id: id,
    estado: r.estado,
    inactivo: r.inactivo === true,
    recolectados: Number(r.recolectados) || 0,
    marcados: Number(r.marcados) || 0,
  };
}

/**
 * Vista previa de «Crear segunda parte con pendientes» de un despacho suelto. Solo lectura.
 * `motivos` (opcional) = los motivos a calcular; sin él, los de por defecto (surtido parcial y cerrado sin
 * recolectar). Con la 065 la respuesta trae además `por_motivo`, `elegibles_total`, `motivos_seleccionados`
 * y `motivos_por_defecto`; con una base sin la 065 solo los campos de la 060.
 */
export async function previsualizarReprogramarDespacho(id, { motivos } = {}) {
  return ColaModel.conteoReprogramarDespacho({ despachoId: id, motivos });
}

/**
 * Admin: crea UN despacho suelto nuevo (Creado, sin dueño) con una copia de lo pendiente de este: renglones
 * con motivo elegido (por defecto surtido parcial y cerrado sin recolectar; 065), con la cantidad pedida
 * (despachado 0) o el remanente (despachado parcial). Idempotente: sin elegibles (p. ej. un segundo clic) responde
 * 409 NADA_QUE_REPROGRAMAR sin escribir.
 *
 * @returns {Promise<{despacho_id: string, despacho_origen_id: string, parte_num_bd: number|null,
 *   renglones: number, renglones_origen: number}>}
 */
export async function reprogramarDespachoSuelto(id, { admin, motivos } = {}) {
  const nombre = nombreAdminDespacho(admin);
  const r = await ColaModel.reprogramarDespacho({ despachoId: id, admin: nombre, motivos });
  return {
    despacho_id: r.despacho_id,
    despacho_origen_id: r.despacho_origen_id,
    parte_num_bd: Number(r.parte_num_bd) || null,
    renglones: Number(r.renglones) || 0,
    renglones_origen: Number(r.renglones_origen) || 0,
  };
}

// Cierre automático de partes de la cola (R9.2): cuando una parte queda resuelta, el servicio de
// priorización la pasa a Pendiente_carga por ESTE mismo `cambiarEstado` (canastillas, auto-
// clasificación y correo de cierre incluidos). Se registra acá y no se importa al revés para no
// cerrar un ciclo de imports. `?.` porque algunos tests mockean el servicio con una lista fija.
// `interno`: es el cierre de la propia cola, el único que puede cerrar una parte sin resolver.
Priorizacion.registrarCierreDePartes?.((parteId) =>
  cambiarEstado(parteId, "Pendiente_carga", null, null, { interno: true }),
);

// «Cerrar traslado» del despachador (056): la escritura la hace una RPC atómica y estos son los
// efectos que un cierre normal tiene en `cambiarEstado` (canastillas, auto-clasificación, correos).
Priorizacion.registrarEnganchesCierreTraslado?.({
  validarParaFinalizar: (parteId) => ContenedoresService.validarParaFinalizar(parteId),
  efectosPostCierre: (parteId) => efectosPostCierreRecoleccion(parteId, { alcance: null }),
  avisarSinCompletar: async (parteId, cierre) => {
    const despacho = await DespachoModel.findById(parteId);
    if (despacho) await NotificacionesCierre.notificarTrasladoCerradoSinCompletar?.(despacho, cierre);
  },
});
