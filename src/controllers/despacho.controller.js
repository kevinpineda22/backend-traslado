import * as DespachoService from "../services/despacho.service.js";
import * as GruposService from "../services/grupos.service.js";
import * as DespachadorModel from "../models/Despachador.model.js";
import { SEDES } from "../config/flujos.js";

/**
 * GET /api/despachos
 * Listar despachos. Query params opcionales:
 *   estado, despachador_id, sin_asignar, resumen=true (incluye agregación de items)
 */
/**
 * GET /api/despachos/estadisticas/motivos
 * Agregación de motivos de faltante para el dashboard.
 */
export async function estadisticasMotivos(_req, res, next) {
  try {
    const data = await DespachoService.estadisticasMotivos();
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/despachos/analitica?dias=30
 * Agregación completa para el Dashboard. Todo se calcula en el servidor: lo que
 * vale para decidir vive a nivel de renglón, y traer esas filas al navegador para
 * sumarlas ahí deja de funcionar apenas el módulo entre en régimen.
 */
export async function analiticaCtrl(req, res, next) {
  try {
    const dias = Number(req.query.dias);
    const { desde, hasta, sede } = req.query;

    // Las fechas se validan con forma, no se pasan crudas: van a una consulta y
    // un valor raro devolvería un error de Postgres en vez de un mensaje útil.
    const fecha = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? v : undefined);
    // La sede se acota al maestro de bodegas: llega a un `.or()` construido por
    // interpolación, y aceptar cualquier texto sería dejar que el cliente escriba
    // parte del filtro.
    const sedeValida = SEDES[String(sede || "").trim()] ? String(sede).trim() : undefined;

    const data = await DespachoService.analitica({
      dias: Number.isFinite(dias) && dias > 0 ? dias : undefined,
      desde: fecha(desde),
      hasta: fecha(hasta),
      sede: sedeValida,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/despachos/activos/items
 * Ítems que están en despachos activos (no finalizados), para avisar de
 * traslados en curso del mismo ítem+origen.
 */
export async function itemsActivos(_req, res, next) {
  try {
    const data = await DespachoService.itemsEnDespachosActivos();
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * `estado` admite uno (`estado=Creado`), varios repetidos (`estado=a&estado=b`,
 * `estado[]=a`) o una lista con comas (`estado=a,b`). Uno solo sale como string
 * (igual que antes); varios, como arreglo para `.in()`.
 */
export function parsearEstados(raw) {
  if (raw == null) return undefined;
  const lista = (Array.isArray(raw) ? raw : [raw])
    .flatMap((v) => String(v).split(","))
    .map((v) => v.trim())
    .filter(Boolean);
  if (!lista.length) return undefined;
  return lista.length === 1 ? lista[0] : lista;
}

const CAMPOS_FECHA = ["created_at", "updated_at"];

/**
 * Ventana y paginación opcionales de la lista. Devuelve `{ error }` si algo viene
 * mal formado: un `desde` ignorado en silencio devolvería TODO el historial (el
 * caso caro que el parámetro existe para evitar).
 */
export function parsearVentana({ desde, hasta, fecha_campo, limit, offset }) {
  const out = {};
  for (const [nombre, v] of [["desde", desde], ["hasta", hasta]]) {
    if (v == null || v === "") continue;
    const t = Date.parse(String(v));
    if (Number.isNaN(t)) return { error: `${nombre} no es una fecha válida (ISO 8601)` };
    out[nombre] = new Date(t).toISOString();
  }
  if (fecha_campo != null && fecha_campo !== "") {
    if (!CAMPOS_FECHA.includes(fecha_campo)) {
      return { error: `fecha_campo debe ser uno de: ${CAMPOS_FECHA.join(", ")}` };
    }
    out.fecha_campo = fecha_campo;
  }
  if (limit != null && limit !== "") {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > 1000) return { error: "limit debe ser un entero entre 1 y 1000" };
    out.limit = n;
  }
  if (offset != null && offset !== "") {
    const n = Number(offset);
    if (!Number.isInteger(n) || n < 0) return { error: "offset debe ser un entero >= 0" };
    out.offset = n;
  }
  return out;
}

export async function listar(req, res, next) {
  try {
    const { despachador_id, sin_asignar, resumen, incluir_inactivos, solo_inactivos, sede_de } = req.query;

    const ventana = parsearVentana(req.query);
    if (ventana.error) return res.status(400).json({ ok: false, error: ventana.error });

    // `sede_de` es un CORREO, no una sede: el panel dice quién pregunta y el
    // servidor resuelve qué bodega le corresponde. Aceptar la sede directamente
    // dejaría que cambiarla fuera editar la URL. Sin sede cargada no se filtra
    // nada, que es como funcionaba antes de la 025.
    const sedeOrigen = sede_de ? await DespachadorModel.sedeDe(sede_de) : null;

    const filters = {
      estado: parsearEstados(req.query.estado),
      despachador_id,
      sin_asignar,
      sede_origen: sedeOrigen,
      // Los inactivos se ocultan por defecto (ver Despacho.model). El monitor del
      // admin puede pedirlos explícitamente para ver el panorama completo.
      incluir_inactivos: incluir_inactivos === "true",
      // Solo los inactivos (pestaña "Inactivos" del monitor): evita traer también
      // todo el historial activo para filtrarlo en el navegador.
      ...(solo_inactivos === "true" && { inactivo: true }),
      ...ventana,
    };

    if (resumen === "true") {
      const data = await DespachoService.listarConResumen(filters);
      return res.json({ ok: true, data });
    }

    const data = await DespachoService.listar(filters);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/despachos/:id
 * Obtener detalle completo de un despacho.
 */
export async function obtener(req, res, next) {
  try {
    // `conClase`: la columna A/B/C del monitor (Llano). Ver DespachoService.obtener.
    const data = await DespachoService.obtener(req.params.id, { conClase: true });
    if (!data) return res.status(404).json({ error: "Despacho no encontrado" });

    // Auditoría ciega: si viene ?auditor=true, ocultar cantidad_despachador
    if (req.query.auditor === "true" && data.traslados_items) {
      data.traslados_items = data.traslados_items.map((item) => {
        const { cantidad_despachador, ...rest } = item;
        return rest;
      });
    }

    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/despachos/:id
 * Eliminar un despacho (borra items y firmas por cascade).
 */
export async function eliminar(req, res, next) {
  try {
    const data = await DespachoService.eliminar(req.params.id);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /api/despachos/:id/despachador
 * Reasignar (o quitar) el despachador. Body: { despachador_id }
 */
export async function reasignarDespachador(req, res, next) {
  try {
    const data = await DespachoService.reasignarDespachador(
      req.params.id,
      req.body?.despachador_id ?? null,
    );
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/despachos/:id/items
 * Editar los ítems de un despacho (solo Creado). Body: { items: [{ id, cantidad }] }
 */
export async function editarItems(req, res, next) {
  try {
    const items = req.body?.items;
    if (!Array.isArray(items)) {
      return res.status(400).json({ error: "Se esperaba un arreglo de items" });
    }
    const data = await DespachoService.editarItems(req.params.id, items);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos
 * Crear un nuevo despacho.
 * Body: { destino, despachador_id, admin_id, criterios, items[] }
 */
/**
 * PATCH /api/despachos/:id/items/siesa-omitido
 * Marca renglones que no entraron a SIESA (subida manual incompleta).
 * Body: { item_ids: string[], omitido: boolean, correo?: string }
 */
export async function marcarSiesaOmitido(req, res, next) {
  try {
    const { item_ids, omitido, correo } = req.body || {};
    if (!Array.isArray(item_ids) || item_ids.length === 0) {
      return res.status(400).json({ error: "Se esperaba item_ids con al menos un item" });
    }
    const data = await DespachoService.marcarItemsSiesaOmitido(
      req.params.id,
      item_ids,
      omitido !== false,
      typeof correo === "string" ? correo.trim().toLowerCase() : null,
    );
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/despachos/manifiestos?desde=2026-08-01&hasta=2026-08-22
 * Todos los manifiestos, del más nuevo al más viejo. Sin fechas devuelve los
 * más recientes hasta el tope.
 */
export async function listarManifiestosCtrl(req, res, next) {
  try {
    // Las fechas se validan con FORMA, no se pasan crudas: van a una consulta y
    // un valor raro devolvería un error de Postgres en vez de un mensaje útil.
    const fecha = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? v : undefined);
    const data = await DespachoService.listarManifiestos({
      desde: fecha(req.query.desde),
      hasta: fecha(req.query.hasta),
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos/:id/dividir — GENERAR LA SEGUNDA PARTE.
 *
 * Es una acción del ADMIN, desde el monitor, sobre un Llano que está en
 * recolección: lo que ya se contó se queda para salir hoy y lo que nadie tocó
 * pasa a un traslado nuevo que entra al pool.
 *
 * ANTES ESTABA EN EL PANEL DEL DESPACHADOR Y DETRÁS DE UNA VARIABLE DE ENTORNO
 * Se había apagado con `TRASLADOS_ENVIO_POR_PARTES` (02/10/2026) cortando acá
 * mismo, en la puerta HTTP, justamente para poder volver a prenderla sin tocar
 * la lógica. Eso es lo que pasó: la decisión ahora es que partir la toma el
 * admin, no el despachador, así que el interruptor global se fue — tenerlo
 * apagado por defecto y pedirle a alguien que lo prenda en Vercel para usar una
 * función del panel es un pie que nadie se acuerda de levantar.
 *
 * YA NO HAY GUARDA EXTRA ACÁ, Y ES A PROPÓSITO
 * Las condiciones no se aflojaron: viven donde se pueden verificar contra el
 * estado real. `DespachoService.dividirEnPartes` exige flujo Llano, y
 * `DespachoModel.dividirEnPartes` exige `En_recoleccion`, no inactivo, al menos
 * un renglón atendido y al menos uno sin tocar, con una cerca condicional contra
 * el cierre concurrente. Duplicarlas acá sería tener dos fuentes de verdad para
 * la misma regla.
 *
 * El monitor decide si muestra el botón con `resumen.movibles`, que se calcula
 * con el MISMO predicado que la mudanza (ver `esMovibleAParte2`). Pero esconder
 * el botón no es la cerca: el que manda es el backend.
 */
export async function dividir(req, res, next) {
  try {
    const data = await DespachoService.dividirEnPartes(req.params.id);
    res.status(201).json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

export async function crear(req, res, next) {
  try {
    const data = await DespachoService.crear(req.body);
    res.status(201).json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/* =============================================
   BORRADOR — listado semanal (General y Llano)
   ============================================= */

/**
 * POST /api/despachos/listado
 * Abre el listado de la ruta o le agrega ítems si ya existe.
 * Body: igual que crear un despacho — { origen, destino, flujo, items[] }
 * Resp: { ok, data: { despacho, agregados, actualizados, creado } }
 */
export async function agregarAlListado(req, res, next) {
  try {
    const data = await DespachoService.agregarAlListado(req.body);
    res.status(data.creado ? 201 : 200).json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/despachos/listado?origen=PV001&destino=00201
 * El listado abierto de esa ruta (con ítems), o null si no hay ninguno.
 * Sin `destino` devuelve TODOS los listados abiertos.
 */
export async function obtenerListado(req, res, next) {
  try {
    const { origen, destino } = req.query;
    if (!destino) {
      return res.json({ ok: true, data: await DespachoService.listarListados() });
    }
    if (!origen) {
      return res.status(400).json({ ok: false, error: "origen es requerido junto con destino" });
    }
    res.json({ ok: true, data: await DespachoService.obtenerListado(origen, destino) });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos/listado/:id/finalizar
 * Cierra el listado: pasa a "Creado" y aparece en el panel del despachador.
 * Body: { despachador_id? }
 */
export async function finalizarListado(req, res, next) {
  try {
    const data = await DespachoService.finalizarListado(
      req.params.id,
      req.body?.despachador_id ?? null,
      // Productos por bucket en la lista del admin (priorización de Llano). Opcional.
      { universo: req.body?.universo },
    );
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos/listado/:id/publicar-parcial
 * Body: { itemIds: uuid[], universo?: { [bucket]: n } }
 * Publica los renglones elegidos como un despacho nuevo del grupo abierto de la ruta;
 * el borrador queda abierto. 201 → { despacho, grupo, movidos, revision }.
 * 409 PRIORIZACION_INACTIVA con la bandera apagada o fuera de Llano.
 */
export async function publicarParcial(req, res, next) {
  try {
    const data = await GruposService.publicarParcial(req.params.id, {
      itemIds: req.body.itemIds,
      universo: req.body.universo,
    });
    res.status(201).json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos/listado/:id/reabrir
 * Devuelve un despacho "Creado" a "Borrador" para seguir agregándole productos.
 * Inverso de `finalizarListado`. Responde 409 si alguien ya empezó a recolectar o
 * si esa ruta ya tiene otro listado sin enviar.
 */
export async function reabrirListado(req, res, next) {
  try {
    const data = await DespachoService.reabrirListado(req.params.id);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/despachos/listado/:id
 * Descarta el listado entero sin despacharlo.
 */
export async function descartarListado(req, res, next) {
  try {
    const data = await DespachoService.descartarListado(req.params.id);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /api/despachos/:id/estado
 * Avanzar el estado de un despacho.
 * Body: { estado, firma_data? }
 */
export async function cambiarEstado(req, res, next) {
  try {
    const { estado, firma_data, despachador_id } = req.body;
    const data = await DespachoService.cambiarEstado(
      req.params.id,
      estado,
      firma_data,
      despachador_id ?? null,
    );
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos/:id/cargar — CAMIÓN CARGADO
 *
 * Cierra la recolección con el manifiesto. Reemplaza al `PATCH /:id/estado` con
 * "Recolectado" para el despachador: ahora el cierre exige saber quién se lleva la
 * carga. Al pasar a `Recolectado` se disparan los correos, la auto-clasificación
 * del flujo llano y la subida a SIESA — o sea, cuando el camión sale de verdad.
 */
export async function cargarCamion(req, res, next) {
  try {
    // `manifiesto_pdf_base64` se saca del resto: NO es un campo del manifiesto (no
    // va a la tabla), es el PDF que el front generó para adjuntar al correo de
    // inventarios. Si quedara en `...manifiesto` se intentaría guardar como columna.
    const { firma_data, firma_conductor, despachador_id, manifiesto_pdf_base64, ...manifiesto } =
      req.body;
    const data = await DespachoService.cargarCamion(req.params.id, manifiesto, {
      despachadorId: despachador_id ?? null,
      firmaData: firma_data,
      firmaConductor: firma_conductor,
      pdfBase64: manifiesto_pdf_base64,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/** GET /api/despachos/:id/manifiesto — para el panel del admin y el del auditor. */
export async function obtenerManifiesto(req, res, next) {
  try {
    const data = await DespachoService.obtenerManifiesto(req.params.id);
    if (!data) return res.status(404).json({ ok: false, error: "Sin manifiesto" });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos/:id/iniciar
 * Iniciar recolección reclamando el despacho (modelo pool).
 * Si el despacho se creó sin despachador asignado, se asigna acá atómicamente.
 * Body: { despachador_id } (opcional si ya estaba pre-asignado)
 * 409 si otro despachador ya lo tomó.
 */
export async function iniciarRecoleccion(req, res, next) {
  try {
    const { despachador_id } = req.body;
    const data = await DespachoService.iniciarRecoleccion(
      req.params.id,
      despachador_id,
    );
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos/:id/abandonar
 * El despachador dueño suelta la recolección: el despacho vuelve al pool (Creado,
 * sin dueño) y se resetean las cantidades. Body: { despachador_id }
 * 403 si no es el dueño, 409 si no está En_recoleccion.
 */
export async function abandonar(req, res, next) {
  try {
    const { despachador_id } = req.body;
    const data = await DespachoService.abandonarRecoleccion(
      req.params.id,
      despachador_id ?? null,
    );
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos/:id/recolectar
 * Registrar la recolección de un item por el despachador.
 * Body: { items: [{ id, cantidad, agotado? }], despachador_id? }
 * Resp: { ok, data: [renglones escritos], conflictos: [...], fuera_de_despacho: [...] }
 * Cada conflicto: { item_id, dueno, error, codigo } con codigo RENGLON_TOMADO (ya lo contó otra
 * persona), ASIGNADO_A_OTRO (cola por usuario: asignado a otro o sin asignar) o RENGLON_CERRADO
 * (056: el renglón quedó «cerrado sin recolectar»; rechazo permanente, no se reintenta).
 *
 * UN RENGLÓN AJENO NO PUEDE TUMBAR EL LOTE: el front sincroniza de a tandas (ver
 * useRecoleccionOffline) y reintenta el mismo lote si falla. Si un choque de
 * candado o un renglón que se mudó a otro traslado tirara el POST entero, la
 * tanda quedaría trabada para siempre y la persona seguiría contando sin que se
 * guarde nada. Los choques esperables vuelven aparte; el detalle, en
 * `DespachoService.registrarLoteRecoleccion`.
 */
export async function recolectar(req, res, next) {
  try {
    const { items, despachador_id } = req.body;
    const { resultados, conflictos, fuera_de_despacho } =
      await DespachoService.registrarLoteRecoleccion(
        req.params.id,
        items,
        despachador_id ?? null,
      );
    res.json({ ok: true, data: resultados, conflictos, fuera_de_despacho });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/despachos/:id/planilla
 * Generar planilla Excel del despacho.
 * Query param: tipo = "recoleccion" | "final"
 */
export async function planilla(req, res, next) {
  try {
    const tipo = req.query.tipo || "recoleccion";
    const buffer = await DespachoService.generarPlanilla(req.params.id, tipo);

    const filename = `despacho-${req.params.id.slice(0, 8)}-${tipo}.xlsx`;

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/despachos/:id/cerrar-traslado
 * Vista previa de «Cerrar traslado» de un despacho SUELTO (solo lectura): cuántos renglones se
 * marcarían, cuántos ya están registrados y si es elegible (`elegible`, `razon`, `cierra`).
 * 404 DESPACHO_NO_EXISTE, 409 PARTE_EN_GRUPO, 503 COLA_NO_DISPONIBLE (falta la 060).
 */
export async function previsualizarCierreDespacho(req, res, next) {
  try {
    const data = await DespachoService.previsualizarCierreDespacho(req.params.id);
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos/:id/cerrar-traslado   body { admin }
 * Cierra un despacho SUELTO En_recoleccion: lo sin registrar queda «Cerrado sin recolectar» y pasa a
 * Pendiente_carga. { despacho_id, estado, inactivo, recolectados, marcados }.
 * 409 PARTE_EN_GRUPO | ESTADO_NO_CERRABLE | NADA_RECOLECTADO | CONTENEDORES_ABIERTOS | ESTADO_CAMBIADO,
 * 503 COLA_OCUPADA | COLA_NO_DISPONIBLE.
 */
export async function cerrarTrasladoSuelto(req, res, next) {
  try {
    const data = await DespachoService.cerrarDespachoSuelto(req.params.id, { admin: req.body?.admin });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/despachos/:id/reprogramar[?motivos=a,b]
 * Vista previa de «Crear segunda parte con pendientes» de un despacho SUELTO: renglones elegibles, desglose
 * por motivo (`por_motivo`) y muestra (20). Sin `motivos` se calcula con los de por defecto (065). 404 DESPACHO_NO_EXISTE, 409 PARTE_EN_GRUPO, 503 COLA_NO_DISPONIBLE.
 */
export async function previsualizarReprogramarDespacho(req, res, next) {
  try {
    const data = await DespachoService.previsualizarReprogramarDespacho(req.params.id, {
      motivos: req.motivosReprogramar,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/despachos/:id/reprogramar   body { admin, motivos? }
 * Crea un despacho suelto NUEVO (Creado) con lo pendiente de los motivos elegidos (por defecto: surtido
 * parcial y cerrado sin recolectar; 065). Cero despachado = todo lo pedido; parcial = el remanente.
 * { despacho_id, despacho_origen_id, parte_num_bd, renglones, renglones_origen }.
 * 409 NADA_QUE_REPROGRAMAR (también un segundo clic) | PARTE_EN_GRUPO | ESTADO_CAMBIADO.
 */
export async function reprogramarDespachoSuelto(req, res, next) {
  try {
    const data = await DespachoService.reprogramarDespachoSuelto(req.params.id, {
      admin: req.body?.admin,
      motivos: req.body?.motivos,
    });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}
