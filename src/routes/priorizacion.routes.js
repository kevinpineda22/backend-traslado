import { Router } from "express";
import * as PriorizacionController from "../controllers/priorizacion.controller.js";

const router = Router();

router.get("/revision", PriorizacionController.obtenerRevision);

export default router;
