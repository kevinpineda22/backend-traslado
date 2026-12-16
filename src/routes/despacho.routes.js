import { Router } from "express";
import * as DespachoController from "../controllers/despacho.controller.js";
import * as ContenedoresController from "../controllers/contenedores.controller.js";
import { validators } from "../middleware/validators.js";

const router = Router();

router.get("/", DespachoController.listar);
router.get("/estadisticas/motivos", DespachoController.estadisticasMotivos);
router.get("/analitica", DespachoController.analiticaCtrl);
router.get("/activos/items", DespachoController.itemsActivos);
// Manifiestos de una persona. VA ANTES de "/:id": Express matchea por orden y
// "manifiestos" entraria por "/:id" tomandolo como un uuid.
router.get("/manifiestos", DespachoController.listarManifiestosCtrl);

// Listado semanal (borrador). Sirve para General y para Llano.
// OJO: van ANTES de "/:id" — Express matchea por orden y "/listado" entraría por
// "/:id" (tomando "listado" como un uuid) si se declararan después.
router.get("/listado", DespachoController.obtenerListado);
router.post("/listado", validators.crearDespacho, DespachoController.agregarAlListado);
router.post("/listado/:id/finalizar", DespachoController.finalizarListado);
// Priorización de Llano: publica ítems seleccionados como una parte nueva del grupo
// abierto, sin cerrar el borrador (requiere priorizacion.activa).
router.post(
  "/listado/:id/publicar-parcial",
  validators.idParam,
  validators.publicarParcial,
  DespachoController.publicarParcial,
);
// Inverso de finalizar: devuelve un "Creado" a "Borrador" para seguir sumándole
// productos. Solo mientras nadie empezó a recolectar.
router.post("/listado/:id/reabrir", DespachoController.reabrirListado);
router.delete("/listado/:id", DespachoController.descartarListado);
// Editar cantidades / quitar ítems del listado usa el mismo PUT /:id/items que un
// despacho en Creado: `editarItems` ya acepta ambos estados.

router.get("/:id", DespachoController.obtener);
router.post("/", validators.crearDespacho, DespachoController.crear);
router.delete("/:id", DespachoController.eliminar);
router.patch("/:id/despachador", DespachoController.reasignarDespachador);
router.put("/:id/items", DespachoController.editarItems);
// Marca "no entro a SIESA" por renglon. PATCH y no PUT: no reemplaza los items,
// anota unos pocos. La forma la exige el controller y el modelo acota los ids
// al despacho, asi que no pasa por Zod.
router.patch("/:id/items/siesa-omitido", DespachoController.marcarSiesaOmitido);
router.patch("/:id/estado", validators.cambiarEstado, DespachoController.cambiarEstado);
router.post("/:id/iniciar", DespachoController.iniciarRecoleccion);
router.post("/:id/abandonar", DespachoController.abandonar);
// Enviar la primera parte: lo pendiente pasa a un traslado nuevo (flujo Llano).
router.post("/:id/dividir", DespachoController.dividir);
router.post("/:id/recolectar", validators.recolectar, DespachoController.recolectar);
// Camión cargado: cierra la recolección CON el manifiesto y dispara SIESA.
router.post("/:id/cargar", validators.cargarCamion, DespachoController.cargarCamion);
router.get("/:id/manifiesto", DespachoController.obtenerManifiesto);
// «Cerrar traslado» y «Crear traslado con lo no recolectado» de un despacho SUELTO (060, solo admin).
// Dos segmentos: no chocan con "/:id". Los de un grupo siguen en /api/grupos/:id/partes/:parteId/....
router.get("/:id/cerrar-traslado", validators.idParam, DespachoController.previsualizarCierreDespacho);
router.post(
  "/:id/cerrar-traslado",
  validators.idParam,
  validators.colaAdmin,
  DespachoController.cerrarTrasladoSuelto,
);
router.get(
  "/:id/reprogramar",
  validators.idParam,
  validators.motivosReprogramarQuery,
  DespachoController.previsualizarReprogramarDespacho,
);
router.post(
  "/:id/reprogramar",
  validators.idParam,
  validators.reprogramar,
  DespachoController.reprogramarDespachoSuelto,
);

// Contenedores (migración 037). "/asignar" va ANTES de "/:cid/...": son rutas de
// distinto largo así que no chocan, pero queda explícito.
router.get("/:id/contenedores", ContenedoresController.listar);
router.post("/:id/contenedores", validators.crearContenedor, ContenedoresController.crear);
router.post(
  "/:id/contenedores/asignar",
  validators.asignarContenedor,
  ContenedoresController.asignar,
);
router.post("/:id/contenedores/:cid/cerrar", validators.accionContenedor, ContenedoresController.cerrar);
// Paca incompleta (044): el renglón pasa a UND con lo que ya tenía en canastillas.
router.post(
  "/:id/items/:itemId/pasar-a-und",
  validators.accionContenedor,
  ContenedoresController.pasarRenglonAUnd,
);
router.post("/:id/contenedores/:cid/reabrir", validators.accionContenedor, ContenedoresController.reabrir);
router.patch("/:id/contenedores/:cid", validators.crearContenedor, ContenedoresController.renombrar);
router.delete("/:id/contenedores/:cid", ContenedoresController.borrar);
// Recepción por canastilla, vista del admin (038).
router.get("/:id/recepcion-canastillas", ContenedoresController.detalleRecepcion);
router.get("/:id/planilla", DespachoController.planilla);

export default router;
