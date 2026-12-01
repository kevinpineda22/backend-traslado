import { Router } from "express";
import * as ItemsController from "../controllers/items.controller.js";
import { validators } from "../middleware/validators.js";

const router = Router();

// Etiqueta personal Bodega / PV de un renglón de la cola de Llano (requiere priorizacion.activa).
router.put("/:itemId/ubicacion", validators.itemParam, validators.ubicacionItem, ItemsController.guardarUbicacion);

export default router;
