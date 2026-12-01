import * as PriorizacionService from "../services/priorizacion.service.js";

/**
 * PUT /api/items/:itemId/ubicacion   body { usuario, ubicacion: "bodega" | "pv" }
 * Marca el renglón como Bodega o Punto de venta SOLO para ese usuario (no cambia la
 * asignación, el cupo ni lo que ven los demás). La lee `GET /api/grupos/:id?usuario=`
 * en cada renglón propio (`ubicacion`, por defecto "bodega").
 * 409 PRIORIZACION_INACTIVA (bandera apagada / no Llano), ITEM_SIN_GRUPO o UBICACION_NO_PROPIA
 * (el renglón no está asignado a ese usuario), 404 ITEM_NO_EXISTE,
 * 503 UBICACION_NO_DISPONIBLE (falta la migración 048) o CONFIG_NO_DISPONIBLE (reintentable).
 */
export async function guardarUbicacion(req, res, next) {
  try {
    const { usuario, ubicacion } = req.body;
    const data = await PriorizacionService.guardarUbicacion(req.params.itemId, { usuario, ubicacion });
    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
}
