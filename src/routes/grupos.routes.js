import { Router } from "express";
import * as GruposController from "../controllers/grupos.controller.js";
import { validators } from "../middleware/validators.js";

const router = Router();

router.get("/", GruposController.listar);
router.get("/:id", validators.idParam, GruposController.obtener);

// Cola por usuario (S4b). Todas devuelven 409 PRIORIZACION_INACTIVA con la bandera apagada.
router.post("/:id/cola/solicitar", validators.idParam, validators.colaSolicitar, GruposController.solicitar);
router.post("/:id/cola/terminar", validators.idParam, validators.colaUsuario, GruposController.terminar);
router.post("/:id/cola/liberar", validators.idParam, validators.colaUsuario, GruposController.liberar);
router.post(
  "/:id/sesiones/:usuario/forzar-cierre",
  validators.idParam,
  validators.colaForzarCierre,
  GruposController.forzarCierre,
);

export default router;
