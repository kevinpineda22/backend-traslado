/* Unidad de SIESA de un renglón. Vive en su propio módulo (puro, sin dependencias) para que la parte
   pura de los rechazos por ítem (`siesaItemRechazo.service.js`) y `requisicion.service.js` la usen
   sin importar `siesaRequisicion.service.js` (axios, config). Se re-exporta desde allá. */

const trim = (v) => String(v ?? "").trim();

/**
 * Unidad en la que el ítem existe en SIESA — la que va en `UNIDAD_MEDIDA`.
 *
 * POR QUÉ EXISTE (2026-11-13). Todo viajaba con `UNIDAD_MEDIDA: "UND"` fijo, y
 * los pesables NO tienen UND en SIESA: existen solo en KL. El primer pesable que
 * alguien despachó con peso (70751 PECHUGA BUCANERO, PV001 → Machado) trabó el
 * documento ENTERO, seis intentos:
 *
 *   [HTTP 400] f_tipo_reg 470 — "Movto Inventario: La unidad de medida en el
 *   registro no existe." (f_valor "UND")
 *
 * La unidad sale del propio renglón, que ya la trae bien: medido contra el
 * snapshot de SIESA, los renglones en KL son siempre de ítems KL y los empaques
 * (P6, P25…) siempre de ítems con base UND. Entonces:
 *
 *   - UND o empaque `P<n>` → UND (el empaque se convierte con su factor).
 *   - Cualquier otra (KL)  → esa misma unidad, tal cual.
 *   - Sin unidad           → UND (renglones viejos).
 */
export function unidadSiesa(it) {
  const um = trim(it?.unidad_medida).toUpperCase();
  if (!um || um === "UND" || /^P\d+$/.test(um)) return "UND";
  return um;
}
