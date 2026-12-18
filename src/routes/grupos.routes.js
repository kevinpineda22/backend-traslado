import { Router } from "express";
import * as GruposController from "../controllers/grupos.controller.js";
import { validators } from "../middleware/validators.js";

const router = Router();

router.get("/", GruposController.listar);
router.get("/:id", validators.idParam, GruposController.obtener);

// Cola por usuario (S4b). Todas devuelven 409 PRIORIZACION_INACTIVA con la bandera apagada.
router.get("/:id/cola/preview", validators.idParam, validators.colaUsuarioQuery, GruposController.previsualizarCola);
router.post("/:id/cola/solicitar", validators.idParam, validators.colaSolicitar, GruposController.solicitar);
router.post("/:id/cola/terminar", validators.idParam, validators.colaUsuario, GruposController.terminar);
router.post("/:id/cola/liberar", validators.idParam, validators.colaUsuario, GruposController.liberar);
router.post(
  "/:id/sesiones/:usuario/forzar-cierre",
  validators.idParam,
  validators.colaForzarCierre,
  GruposController.forzarCierre,
);

// Cierre administrativo (S4b.5 / S4b.6): acciones explícitas del admin.
router.post(
  "/:id/partes/:parteId/cerrar",
  validators.idParam,
  validators.parteParam,
  validators.colaAdmin,
  GruposController.cerrarParte,
);
router.post(
  "/:id/partes/:parteId/continuacion",
  validators.idParam,
  validators.parteParam,
  validators.colaAdmin,
  GruposController.continuarParte,
);
router.post("/:id/cerrar", validators.idParam, validators.colaAdmin, GruposController.cerrarGrupo);

// «Cerrar traslado» del despachador (056): cualquier despachador de una parte de Llano agrupada.
router.get(
  "/:id/partes/:parteId/cerrar-traslado",
  validators.idParam,
  validators.parteParam,
  GruposController.previsualizarCierreTraslado,
);
router.post(
  "/:id/partes/:parteId/cerrar-traslado",
  validators.idParam,
  validators.parteParam,
  validators.colaUsuario,
  GruposController.cerrarTraslado,
);
// Reactivar una parte congelada por «Cerrar traslado» (solo admin; también desde el Monitor).
router.post(
  "/:id/partes/:parteId/reactivar",
  validators.idParam,
  validators.parteParam,
  validators.colaAdmin,
  GruposController.reactivarParteCerrada,
);

// «Reprogramar parte» (059): copia lo cerrado sin recolectar de UNA parte a una parte nueva (solo admin).
router.get(
  "/:id/partes/:parteId/reprogramar",
  validators.idParam,
  validators.parteParam,
  validators.motivosReprogramarQuery,
  GruposController.previsualizarReprogramarParte,
);
router.post(
  "/:id/partes/:parteId/reprogramar",
  validators.idParam,
  validators.parteParam,
  validators.reprogramar,
  GruposController.reprogramarParte,
);

export default router;
