import { Router } from "express";
import * as ConfigController from "../controllers/config.controller.js";
import { validators } from "../middleware/validators.js";

const router = Router();

router.get("/", ConfigController.obtener);
router.put("/", validators.config, ConfigController.guardar);

// Priorización segmentada de Llano: clave propia, no se mezcla con la reposición.
router.get("/priorizacion", ConfigController.obtenerPriorizacion);
router.put("/priorizacion", validators.configPriorizacion, ConfigController.guardarPriorizacion);

export default router;
