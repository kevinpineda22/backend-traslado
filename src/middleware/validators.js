import { z } from "zod";
import { PLACA_MAX, ERROR_PLACA_LARGA } from "../config/placa.js";
import { UNIVERSO_MAX } from "../services/priorizacionBuckets.js";
import { MOTIVOS_REPROGRAMABLES } from "../config/motivos.js";

// Ítem tal como lo manda el admin al crear un despacho o al engordar un borrador.
const itemAdminSchema = z.object({
  codigo_item: z.string().min(1),
  descripcion: z.string().optional(),
  unidad_medida: z.string().optional(),
  factor: z.number().optional(),
  rotacion: z.string().optional(),
  grupo: z.string().nullable().optional(),
  categoria: z.string().nullable().optional(),
  stock_origen: z.number().optional(),
  stock_destino: z.number().optional(),
  consumo_destino: z.number().optional(),
  stock_seguridad: z.number().optional(),
  sugerido: z.number().optional(),
  // Clase A/B/C/ninguno que ve el admin (priorización de Llano). El bucket NO viaja:
  // lo calcula el backend a partir de esto y del snapshot de arriba.
  clase: z.string().nullable().optional(),
  // Peso de una unidad base en gramos, para el total del manifiesto (017). Viaja
  // como `volumen` porque así lo devuelve `/siesa/productos`, pero el dato es
  // peso. `null` = SIESA no lo tiene.
  volumen: z.number().nullable().optional(),
  cantidad: z.number().positive("cantidad debe ser mayor a 0"),
});

// Esquema para crear un despacho
const crearDespachoSchema = z.object({
  flujo: z.string().optional(),
  origen: z.string().optional(),
  destino: z.string().min(1, "destino es requerido"),
  despachador_id: z.string().optional(), // opcional: sin asignar = pool
  admin_id: z.string().optional(),
  criterios: z.array(z.string()).optional(),
  // "Borrador" = lista en construcción (flujo General); ausente o "Creado" = el
  // despacho nace listo para el despachador, como siempre.
  estado: z.enum(["Borrador", "Creado"]).optional(),
  items: z.array(itemAdminSchema).min(1, "Debe incluir al menos un item"),
  // Priorización de Llano: cuántos productos tenía cada bucket en la lista del admin
  // al publicar ({ "3": 40 }). Sirve para medir qué buckets revisó. Opcional.
  // Dato REPORTADO por el cliente (límite de confianza de un panel de admin): se acota
  // a claves de bucket 1..9 y enteros 0..UNIVERSO_MAX; el servicio ignora los 0.
  universo: z
    .record(
      z.string().regex(/^[1-9]$/, "bucket debe ser 1..9"),
      z.number().int().nonnegative().max(UNIVERSO_MAX),
    )
    .optional(),
});


// Publicar por partes (priorización de Llano): ids de los renglones del borrador que se
// publican y, opcional, el universo por bucket (mismo contrato y mismo acotamiento que
// en `crearDespachoSchema`).
const publicarParcialSchema = z.object({
  itemIds: z
    .array(z.string().uuid("itemIds debe ser una lista de uuid"))
    .min(1, "Seleccioná al menos un producto")
    .max(5000),
  universo: z
    .record(
      z.string().regex(/^[1-9]$/, "bucket debe ser 1..9"),
      z.number().int().nonnegative().max(UNIVERSO_MAX),
    )
    .optional(),
});

// Cola por usuario de Llano (S4b). Zod descarta lo que no declara: el cliente NO puede
// mandar su propio cupo (los cupos salen de la config `priorizacion`).
const usuarioColaSchema = z
  .string({ required_error: "usuario es requerido", invalid_type_error: "usuario debe ser texto" })
  .trim()
  .min(1, "usuario es requerido")
  .max(200, "usuario es demasiado largo");

const colaSolicitarSchema = z.object({
  usuario: usuarioColaSchema,
  // true = "+40" (suma el cupo extra de la config). Cualquier otra cosa se rechaza.
  extra: z.boolean().optional(),
});

const colaUsuarioSchema = z.object({ usuario: usuarioColaSchema });

/** Vista previa de la cola (GET): `?usuario=` obligatorio. Deja el valor limpio en `req.colaUsuario`. */
function colaUsuarioQuery(req, res, next) {
  const crudo = req.query?.usuario;
  const r = usuarioColaSchema.safeParse(Array.isArray(crudo) ? undefined : crudo);
  if (!r.success) {
    return res.status(400).json({
      ok: false,
      error: "Error de validación",
      detalles: r.error.issues.map((i) => ({ campo: "usuario", mensaje: i.message })),
    });
  }
  req.colaUsuario = r.data;
  // `solo_estado` opcional: solo "1" o "true" lo activan; cualquier otro valor es 400.
  const se = req.query?.solo_estado;
  if (se === undefined) req.colaSoloEstado = false;
  else if (se === "1" || se === "true") req.colaSoloEstado = true;
  else if (se === "0" || se === "false") req.colaSoloEstado = false;
  else {
    return res.status(400).json({
      ok: false,
      error: "Error de validación",
      detalles: [{ campo: "solo_estado", mensaje: "solo_estado debe ser 1, 0, true o false" }],
    });
  }
  next();
}

// Etiqueta personal de ubicación (S5, 048). Zod descarta lo que no declara.
const ubicacionItemSchema = z.object({
  usuario: usuarioColaSchema,
  ubicacion: z.enum(["bodega", "pv"], {
    errorMap: () => ({ message: "ubicacion debe ser 'bodega' o 'pv'" }),
  }),
});

const colaForzarCierreSchema = z.object({
  admin: z
    .string({ required_error: "admin es requerido", invalid_type_error: "admin debe ser texto" })
    .trim()
    .min(1, "admin es requerido")
    .max(200, "admin es demasiado largo"),
});

// «Crear segunda parte con pendientes» (065): el admin + los motivos elegidos (opcional: sin `motivos`
// la base usa los de por defecto). Lista cerrada; un arreglo vacío no se acepta (no habría qué copiar).
const motivosReprogramarSchema = z
  .array(z.enum(MOTIVOS_REPROGRAMABLES, { errorMap: () => ({ message: "motivo no válido" }) }))
  .min(1, "motivos debe tener al menos un motivo")
  .max(MOTIVOS_REPROGRAMABLES.length, "motivos tiene demasiados elementos");

const reprogramarSchema = colaForzarCierreSchema.extend({
  motivos: motivosReprogramarSchema.optional(),
});

// Esquema para cambio de estado
const cambiarEstadoSchema = z.object({
  estado: z.enum([
    "En_recoleccion",
    // Contado, esperando el camión. Todavía NO se subió nada a SIESA (017).
    "Pendiente_carga",
    "Recolectado",
    "En_recepcion",
    "Auditado",
    "Rechazado",
    "Recibido_con_inconsistencia",
  ]),
  firma_data: z.string().optional(),
  despachador_id: z.string().optional(), // se reclama al iniciar (pool)
});

// Ítems que cuenta el auditor (reutilizado por comparar y confirmar)
const itemsAuditorSchema = z
  .array(
    z.object({
      id: z.string().uuid(),
      cantidad_auditor: z.number().min(0, "cantidad_auditor no puede ser negativa"),
    }),
  )
  .min(1);

// Auditoría — Paso 1: comparar (solo cuentas, sin firma)
const compararSchema = z.object({
  items: itemsAuditorSchema,
});

// Ítem existente que cuenta el auditor.
//
// `no_recibido` TIENE que estar declarado: Zod descarta las claves que el esquema
// no nombra (ver el aviso de `despachadorSchema`). Faltaba, y la marca "No
// recibido" del auditor (#5) se borraba acá antes de llegar al servicio: el
// renglón se guardaba como "contado 0" y la novedad nunca existió en la base.
const itemAuditorExistenteSchema = z.object({
  id: z.string().uuid(),
  cantidad_auditor: z.number().min(0, "cantidad_auditor no puede ser negativa"),
  no_recibido: z.boolean().optional(),
});

// Ítem NUEVO agregado por el auditor (no venía en la lista original). Sin `id`.
const itemAuditorNuevoSchema = z.object({
  nuevo: z.literal(true),
  codigo_item: z.string().min(1, "codigo_item es requerido"),
  descripcion: z.string().optional(),
  unidad_medida: z.string().optional(),
  cantidad_auditor: z.number().min(0, "cantidad_auditor no puede ser negativa"),
});

// Auditoría — Paso 2: confirmar (decisión + firma). Acepta existentes y nuevos.
const confirmarSchema = z.object({
  decision: z.enum(["aprobado", "inconsistencia", "rechazado"]),
  auditor_id: z.string().optional(),
  firma_data: z.string().min(1, "firma_data es requerida"),
  items: z
    .array(z.union([itemAuditorExistenteSchema, itemAuditorNuevoSchema]))
    .min(1),
});

// Recepción escaneo por escaneo (036). Cada conteo es el TOTAL que lleva ESE
// auditor del producto. Un producto de la lista viaja con `item_id`; uno que
// llegó fuera de lista, con `codigo_item` (y su ficha, si el panel la tiene).
const conteoRecepcionSchema = z
  .object({
    item_id: z.string().uuid().nullable().optional(),
    codigo_item: z.string().optional(),
    descripcion: z.string().nullable().optional(),
    unidad_medida: z.string().nullable().optional(),
    cantidad: z.number().min(0, "cantidad no puede ser negativa"),
    no_recibido: z.boolean().optional(),
    // Canastilla en la que se contó (038). Ausente/null = sin canastilla.
    contenedor_id: z.string().uuid().nullable().optional(),
    // "Deshacer no recibido" sobre una marca que puso otra persona.
    quitar_no_recibido: z.boolean().optional(),
  })
  .refine((c) => c.item_id || String(c.codigo_item || "").trim(), {
    message: "Cada conteo necesita item_id o codigo_item",
  });

// Id del navegador (las cuentas de sede se comparten entre celulares). DEBE
// estar declarado: Zod descarta lo que no nombra, y sin él dos celulares de la
// misma cuenta volverían a pisarse en silencio.
const dispositivoRecepcion = z.string().trim().max(64).optional().default("");

const conteosRecepcionSchema = z.object({
  auditor_id: z.string().trim().min(1, "auditor_id es requerido"),
  dispositivo: dispositivoRecepcion,
  conteos: z.array(conteoRecepcionSchema).min(1),
});

const recontarRecepcionSchema = z.object({
  auditor_id: z.string().trim().min(1, "auditor_id es requerido"),
  dispositivo: dispositivoRecepcion,
  item_ids: z.array(z.string().uuid()).min(1),
  // 038: recontar DENTRO de una canastilla, o el producto en TODAS (comparación final).
  contenedor_id: z.string().uuid().nullable().optional(),
  todas: z.boolean().optional(),
});

// Recepción por canastilla (038).
const accionCanastillaSchema = z.object({
  auditor_id: z.string().trim().min(1, "auditor_id es requerido"),
  tomar: z.boolean().optional(),
  forzar: z.boolean().optional(),
});

const canastillaNoListadaSchema = z.object({
  auditor_id: z.string().trim().min(1, "auditor_id es requerido"),
  numero: z.string().trim().min(1, "El número de la canastilla es requerido").max(20),
});

// Esquema para recolección
// El tope superior (cantidad <= cantidad_admin) se valida en el modelo, contra
// el valor guardado en la base — Zod no lo conoce en tiempo de request.
const recolectarSchema = z.object({
  // Dueño que escribe la recolección — el controller lo valida contra el despacho
  // (candado de propiedad). Opcional para no romper clientes viejos; el front lo manda.
  despachador_id: z.string().optional(),
  items: z
    .array(
      z.object({
        id: z.string().uuid(),
        cantidad: z.number().min(0, "cantidad no puede ser negativa"),
        agotado: z.boolean().optional(),
        // «cerrado_sin_recolectar» (056) NO se acepta: lo escribe solo el sistema al cerrar el traslado.
        motivo: z
          .enum(["sin_stock", "surtido_parcial", "inventario_inflado", "corta_fecha_vencido", "en_custodia"])
          .nullable()
          .optional(),
        // Nota de quien marca el motivo (040). Obligatoria con "en_custodia" (ver
        // el refine de abajo). DEBE estar declarada: Zod descarta lo que no nombra.
        motivo_nota: z.string().trim().max(500, "La nota no puede pasar de 500 caracteres").nullable().optional(),
        nueva_unidad_medida: z.string().optional(),
        nueva_cantidad_admin: z.number().optional(),
        nuevo_factor: z.number().optional(),
        // Parte SIN contenedor (037). El panel nuevo la manda siempre; sin ella,
        // `cantidad` es el total de siempre. DEBE estar declarada: Zod descarta lo
        // que no nombra, y sin ella el backend volvería a deducir lo suelto desde
        // un total armado en el celular — justo lo que pisa a un compañero.
        cantidad_suelta: z.number().min(0, "cantidad_suelta no puede ser negativa").optional(),
        // Unidad en la que el celular contó `cantidad` / `cantidad_suelta` (044).
        // Si el renglón pasó a UND mientras esto esperaba en la cola, el backend
        // lo multiplica en vez de guardar "1" donde había una paca de 25.
        unidad_conteo: z.string().trim().min(1).max(20).optional(),
        factor_conteo: z.number().positive().optional(),
      }).refine((it) => it.motivo !== "en_custodia" || Boolean(it.motivo_nota), {
        message: "El motivo En custodia necesita una nota",
        path: ["motivo_nota"],
      }),
    )
    .min(1),
});

// Contenedores (037).
const crearContenedorSchema = z.object({
  despachador_id: z.string().optional(),
  numero: z.string().trim().min(1, "El número de la canastilla es requerido").max(20),
});

const asignarContenedorSchema = z.object({
  despachador_id: z.string().optional(),
  asignaciones: z
    .array(
      z.object({
        contenedor_id: z.string().uuid(),
        item_id: z.string().uuid(),
        cantidad: z.number().min(0, "cantidad no puede ser negativa"),
        // Unidad en la que viene `cantidad` (044). Opcional: el panel viejo no la
        // manda y se asume la del renglón. DEBE estar declarada: Zod descarta lo
        // que no nombra, y sin ella una fila vieja en P25 se guardaría como UND.
        unidad_medida: z.string().trim().min(1).max(20).optional(),
        factor: z.number().positive().optional(),
      }),
    )
    .min(1),
});

const accionContenedorSchema = z.object({
  despachador_id: z.string().optional(),
});

// Descripción opcional: "" o ausente → undefined (el modelo no toca la existente)
const descripcionOpcional = z.preprocess(
  (v) => (v == null || String(v).trim() === "" ? undefined : String(v).trim()),
  z.string().optional(),
);

// Destino (bodega) dueño de la capacidad. Opcional: ausente → el controlador asume
// Llano (00401). Debe declararse en el esquema porque `validate` reemplaza el body
// por los datos parseados y descartaría un campo no declarado.
const destinoOpcional = z.preprocess(
  (v) => (v == null || String(v).trim() === "" ? undefined : String(v).trim()),
  z.string().optional(),
);

// Capacidad por destino — carga masiva desde Excel (item + capacidad + descripción opcional)
const capacidadBulkSchema = z.object({
  destino: destinoOpcional,
  items: z
    .array(
      z.object({
        item: z.preprocess((v) => String(v ?? "").trim(), z.string().min(1)),
        capacidad: z.preprocess((v) => Number(v) || 0, z.number().nonnegative()),
        descripcion: descripcionOpcional,
        // UM y factor opcionales (mismas columnas que exporta la pantalla): sin UM la
        // fila es la base. Se declaran porque `validate` descarta lo no declarado.
        um: z.preprocess(
          (v) => (v == null || String(v).trim() === "" ? undefined : String(v).trim()),
          z.string().optional(),
        ),
        factor: z.preprocess(
          (v) => (v === undefined || v === null || v === "" ? undefined : Number(v)),
          z.number().positive().optional(),
        ),
      }),
    )
    .min(1, "El Excel no tiene ítems válidos"),
});

// Capacidad por destino — edición o alta manual de un ítem
const capacidadUnoSchema = z.object({
  destino: destinoOpcional,
  capacidad: z.preprocess((v) => Number(v) || 0, z.number().nonnegative()),
  descripcion: descripcionOpcional,
  // UM opcional del ítem: "" limpia, valor asigna. undefined → no se toca.
  unidad: z.preprocess(
    (v) => (v === undefined ? undefined : String(v ?? "").trim()),
    z.string().optional(),
  ),
  factor: z.preprocess(
    (v) => (v === undefined || v === null || v === "" ? undefined : Number(v)),
    z.number().positive().optional(),
  ),
});

// Portafolio extra — alta de un ítem al portafolio de una sede. Solo valida la FORMA;
// que el destino sea una sede y que el ítem exista y esté activo en el catálogo lo
// decide el controlador (necesita config y base). `codigo_item` acepta número o
// texto: el front a veces lo manda como número y se guarda siempre como texto.
const textoObligatorio = (mensaje) =>
  z.preprocess((v) => String(v ?? "").trim(), z.string().min(1, mensaje));

const portafolioExtraSchema = z.object({
  destino: textoObligatorio("destino es requerido"),
  codigo_item: textoObligatorio("codigo_item es requerido"),
  agregado_por: textoObligatorio("agregado_por es requerido"),
});

// Config de reposición — días editables (cadencias Llano y Machado + cubrimiento General)
const diaPos = z.preprocess((v) => Number(v), z.number().positive("debe ser mayor a 0"));
const cadenciasSchema = z.object({
  A: diaPos,
  B: diaPos,
  C: diaPos,
});
const configSchema = z.object({
  llano: cadenciasSchema,
  // Opcional: un front anterior a Machado no la manda y el modelo completa el default.
  machado: cadenciasSchema.optional(),
  general: z.object({
    // null / "" → usar el PeriodoCubrimiento de SIESA por ítem
    periodoCubrimiento: z.preprocess(
      (v) => (v == null || v === "" ? null : Number(v)),
      z.number().positive().nullable(),
    ),
  }),
});

// Config de priorización segmentada (Llano). Todo opcional: un guardado parcial
// conserva lo vigente. `activadaAt` NO se acepta: lo sella el modelo.
const priorizacionConfigSchema = z.object({
  activa: z.boolean().optional(),
  diasRotacion: z.number().positive("diasRotacion debe ser mayor a 0").optional(),
  umbralRevision: z
    .number()
    .gt(0, "umbralRevision debe ser mayor a 0")
    .lte(1, "umbralRevision no puede superar 1 (100%)")
    .optional(),
  cupoInicial: z.number().positive("cupoInicial debe ser mayor a 0").optional(),
  cupoExtra: z.number().positive("cupoExtra debe ser mayor a 0").optional(),
  // 0 = sin regla de traslado pequeño.
  umbralTrasladoPequeno: z
    .number()
    .int("umbralTrasladoPequeno debe ser un entero")
    .min(0, "umbralTrasladoPequeno no puede ser negativo")
    .optional(),
  // Bloque de piso (069): interruptor + nombres de subgrupo (lista vacía = función apagada).
  bloquePisoActivo: z.boolean().optional(),
  categoriasPisoLlano: z
    .array(z.string().trim().min(1, "categoriasPisoLlano no admite nombres vacíos").max(80))
    .max(50, "categoriasPisoLlano admite hasta 50 categorías")
    .optional(),
  riesgo: z
    .object({
      veces: z.number().positive().optional(),
      ventana: z.number().positive().optional(),
    })
    .optional(),
});

// Config de alertas por inactividad.
// Las horas se exigen > 0: un umbral de 0 dispararía la alerta en el mismo barrido
// en que el traslado se creó, o inactivaría todo el pool de una pasada.
const horasAlerta = z.preprocess(
  (v) => Number(v),
  z.number().positive("las horas deben ser mayores a 0"),
);

// Los correos se validan acá Y se sanean en el modelo. La doble puerta es a
// propósito: acá el admin recibe un mensaje que dice qué corregir; el modelo
// protege al barrido de cualquier basura que ya esté guardada en la BD.
const correosAlerta = z
  .array(z.string().email("correo inválido"))
  .optional()
  .default([]);

const alertaCorreoSchema = z.object({
  activa: z.boolean(),
  horas: horasAlerta,
  correos: correosAlerta,
});

const alertasConfigSchema = z.object({
  recoleccion: alertaCorreoSchema,
  auditoria: alertaCorreoSchema,
  inactivar: z.object({
    activa: z.boolean(),
    horas: horasAlerta,
  }),
});

/**
 * Middleware factory: valida req.body contra un esquema Zod.
 */
function validate(schema) {
  return (req, res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({
        ok: false,
        error: "Error de validación",
        detalles: result.error.issues.map((i) => ({
          campo: i.path.join("."),
          mensaje: i.message,
        })),
      });
    }
    req.body = result.data; // datos limpios y tipados
    next();
  };
}

/**
 * CAMIÓN CARGADO — cierre de la recolección con el manifiesto.
 *
 * El vehículo y el conductor se aceptan de DOS formas: por `*_id` (elegidos del
 * maestro) o a mano (camión de refuerzo, conductor de paso). Zod no puede decidir
 * cuál corresponde sin conocer el maestro, así que acá todo va opcional y la regla
 * "elegí uno o escribilo" la valida `Manifiesto.model` — que sí puede consultar.
 *
 * Lo único que se exige acá es `peso_kg`: es el dato que no sale de ninguna tabla
 * y sin el cual el manifiesto no sirve.
 */
const cargarCamionSchema = z.object({
  despachador_id: z.string().optional(),
  firma_data: z.string().optional(),
  // Firma del conductor (base64 PNG). Se guarda junto a la del despachador en
  // traslados_firmas (rol 'conductor') para que la reimpresión del manifiesto
  // pueda re-estamparla. DEBE declararse acá: el schema descarta lo no declarado.
  firma_conductor: z.string().optional(),
  // PDF del manifiesto (base64) que el front genera para adjuntar al correo de
  // inventarios. Opcional: si no llega, el correo sale sin adjunto.
  manifiesto_pdf_base64: z.string().optional(),

  vehiculo_id: z.string().uuid().nullable().optional(),
  // El límite NO es decorativo: `placa` es varchar(20) en la base (migración 027).
  // Sin este `.max()` el exceso viajaba hasta Postgres y volvía como 500 con
  // "value too long for type character varying" — un error de tipeo disfrazado de
  // falla del servidor. Si la base tiene un límite, la validación lo conoce.
  placa: z.string().trim().max(PLACA_MAX, ERROR_PLACA_LARGA).optional(),
  marca: z.string().optional(),
  clase: z.string().optional(),
  tipo: z.string().optional(),
  color: z.string().optional(),
  carroceria: z.string().optional(),

  despachador_ref_id: z.string().uuid().nullable().optional(),
  despachador_nombre: z.string().optional(),
  despachador_documento: z.string().optional(),
  despachador_telefono: z.string().optional(),

  conductor_id: z.string().uuid().nullable().optional(),
  conductor_nombre: z.string().optional(),
  conductor_documento: z.string().optional(),
  conductor_direccion: z.string().optional(),
  conductor_telefono: z.string().optional(),
  conductor_licencia: z.string().optional(),
  conductor_ciudad: z.string().optional(),

  origen_viaje: z.string().optional(),
  destino_viaje: z.string().optional(),
  ciudad: z.string().optional(),
  municipio: z.string().optional(),

  peso_kg: z.coerce.number().positive("El peso total debe ser mayor a 0"),
  observaciones: z.string().optional(),
});

/** Alta/edición de los tres maestros del manifiesto. */
const vehiculoSchema = z.object({
  // Mismo límite que en el manifiesto: si el maestro aceptara placas más largas,
  // el alta del vehículo fallaría con el mismo 500 en la pantalla de al lado.
  placa: z.string().trim().min(1, "La placa es obligatoria").max(PLACA_MAX, ERROR_PLACA_LARGA),
  marca: z.string().optional(),
  clase: z.string().optional(),
  tipo: z.string().optional(),
  color: z.string().optional(),
  carroceria: z.string().optional(),
});

/**
 * Despachador. OJO con lo que NO está acá: Zod descarta las claves que el esquema
 * no declara (`req.body = result.data`), así que un campo omitido no "pasa igual"
 * — se borra antes de llegar al modelo. Eso fue exactamente el bug del `correo`:
 * el panel lo mandaba, el esquema no lo nombraba, y el modelo respondía "el correo
 * es obligatorio" sobre un formulario que lo tenía escrito.
 *
 * `documento` es OPCIONAL desde la migración 021 (el modelo lo guarda `null`);
 * `correo` es lo único que el maestro exige además del nombre, porque es con lo
 * que la persona inicia sesión y con lo que se le asignan los despachos.
 *
 * Y volvió a pasar con `sede` (migración 025): el selector la mandaba, el esquema
 * no la nombraba, Zod la descartaba y guardar parecía no hacer nada — sin error,
 * sin pista. El aviso de arriba estaba escrito justamente para esto.
 */
const despachadorSchema = z.object({
  documento: z.string().optional(),
  nombre: z.string().min(1, "El nombre es obligatorio"),
  telefono: z.string().optional(),
  correo: z.string().min(1, "El correo es obligatorio"),
  // Bodega de la persona. Cadena vacía = "todas las sedes", que es lo que manda
  // el selector cuando no se elige ninguna; el modelo la convierte a NULL.
  sede: z.string().nullable().optional(),
});

const conductorSchema = z.object({
  documento: z.string().min(1, "El documento es obligatorio"),
  nombre: z.string().min(1, "El nombre es obligatorio"),
  direccion: z.string().optional(),
  telefono: z.string().optional(),
  licencia: z.string().optional(),
  ciudad: z.string().optional(),
});

/** Middleware: `:id` de la ruta debe ser un uuid (400 si no, en vez de un 500 de Postgres). */
function idParam(req, res, next) {
  const r = z.string().uuid().safeParse(req.params?.id);
  if (!r.success) {
    return res.status(400).json({ ok: false, error: "El id no es válido" });
  }
  next();
}

/** Middleware: `:parteId` de la ruta debe ser un uuid (400 si no). */
function parteParam(req, res, next) {
  const r = z.string().uuid().safeParse(req.params?.parteId);
  if (!r.success) {
    return res.status(400).json({ ok: false, error: "El id de la parte no es válido" });
  }
  next();
}

/** Middleware: `:itemId` de la ruta debe ser un uuid (400 si no). */
function itemParam(req, res, next) {
  const r = z.string().uuid().safeParse(req.params?.itemId);
  if (!r.success) {
    return res.status(400).json({ ok: false, error: "El id del renglón no es válido" });
  }
  next();
}

/**
 * Middleware del GET de la vista previa de «segunda parte con pendientes»: `?motivos=a,b` (opcional).
 * Deja la lista validada en `req.motivosReprogramar` (undefined = los de por defecto). 400 si algún
 * motivo no está en la lista cerrada.
 */
function motivosReprogramarQuery(req, res, next) {
  const crudo = req.query?.motivos;
  if (crudo === undefined) return next();
  const lista = (Array.isArray(crudo) ? crudo : String(crudo).split(","))
    .map((m) => String(m).trim())
    .filter(Boolean);
  const r = motivosReprogramarSchema.safeParse(lista);
  if (!r.success) {
    return res.status(400).json({
      ok: false,
      error: "Error de validación",
      detalles: r.error.issues.map((i) => ({ campo: "motivos", mensaje: i.message })),
    });
  }
  req.motivosReprogramar = [...new Set(r.data)];
  next();
}

export const validators = {
  idParam,
  motivosReprogramarQuery,
  parteParam,
  itemParam,
  ubicacionItem: validate(ubicacionItemSchema),
  crearDespacho: validate(crearDespachoSchema),
  publicarParcial: validate(publicarParcialSchema),
  colaSolicitar: validate(colaSolicitarSchema),
  colaUsuario: validate(colaUsuarioSchema),
  colaUsuarioQuery,
  colaForzarCierre: validate(colaForzarCierreSchema),
  // Cerrar parte / cerrar grupo / continuación: solo identifican al admin.
  colaAdmin: validate(colaForzarCierreSchema),
  // «Reprogramar» / segunda parte con pendientes (065): admin + motivos opcionales.
  reprogramar: validate(reprogramarSchema),
  cargarCamion: validate(cargarCamionSchema),
  vehiculo: validate(vehiculoSchema),
  conductor: validate(conductorSchema),
  despachador: validate(despachadorSchema),
  alertasConfig: validate(alertasConfigSchema),
  cambiarEstado: validate(cambiarEstadoSchema),
  comparar: validate(compararSchema),
  confirmar: validate(confirmarSchema),
  conteosRecepcion: validate(conteosRecepcionSchema),
  recontarRecepcion: validate(recontarRecepcionSchema),
  accionCanastilla: validate(accionCanastillaSchema),
  canastillaNoListada: validate(canastillaNoListadaSchema),
  recolectar: validate(recolectarSchema),
  crearContenedor: validate(crearContenedorSchema),
  asignarContenedor: validate(asignarContenedorSchema),
  accionContenedor: validate(accionContenedorSchema),
  capacidadBulk: validate(capacidadBulkSchema),
  capacidadUno: validate(capacidadUnoSchema),
  portafolioExtra: validate(portafolioExtraSchema),
  config: validate(configSchema),
  configPriorizacion: validate(priorizacionConfigSchema),
};
