import { Router } from "express";
import * as GruposController from "../controllers/grupos.controller.js";
import { validators } from "../middleware/validators.js";

const router = Router();

router.get("/", GruposController.listar);
router.get("/:id", validators.idParam, GruposController.obtener);

export default router;
