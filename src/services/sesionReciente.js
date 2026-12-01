/**
 * ¿`s` es una sesión más reciente que `previa` (las dos del mismo usuario en el grupo)?
 * Por `abierta_at`; ante un EMPATE exacto gana la que sigue abierta (`cerrada_at` nulo: la
 * `activa`) y, entre dos cerradas, la que cerró después. Es el mismo orden que
 * `traslados_resolucion_parte` (050): `ORDER BY abierta_at DESC, cerrada_at DESC NULLS FIRST`.
 * UNA sola definición para `estadoPorUsuario` (resolución) y `Cola.sesionDe`: si divergen, el
 * backend y la compuerta de cierre ven "la sesión del usuario" distinta.
 * En empate total devuelve `true` (gana la última del recorrido, como siempre).
 */
export function esSesionMasReciente(s, previa) {
  const a = String(s.abierta_at ?? "");
  const b = String(previa.abierta_at ?? "");
  if (a !== b) return a > b;
  const ca = s.cerrada_at ?? null;
  const cb = previa.cerrada_at ?? null;
  if (ca === cb) return true;
  if (ca === null) return true;
  if (cb === null) return false;
  return String(ca) > String(cb);
}
