import { Router } from "express";
import * as PriorizacionController from "../controllers/priorizacion.controller.js";

const router = Router();

router.get("/revision", PriorizacionController.obtenerRevision);
router.get("/riesgo-capacidad", PriorizacionController.obtenerRiesgoCapacidad);

export default router;
