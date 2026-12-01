/**
 * Pool de concurrencia acotado para escrituras independientes (una fila por tarea).
 *
 * Ante el primer error los workers dejan de tomar elementos nuevos; las tareas que ya
 * estaban en vuelo terminan, y se relanza el primer error en el tiempo.
 */

const LIMITE_DEFECTO = 6;
const LIMITE_MAXIMO = 12;

/**
 * Convierte el valor de la variable de entorno en un límite válido. Un valor inválido,
 * cero o negativo cae al defecto: un negativo dejaría 0 workers y no se escribiría nada
 * en silencio. Se acota arriba para no saturar PostgREST.
 */
export function limiteConcurrencia(valor) {
  const n = Math.floor(Number(valor));
  if (!Number.isFinite(n)) return valor === "Infinity" ? LIMITE_MAXIMO : LIMITE_DEFECTO;
  if (n < 1) return LIMITE_DEFECTO;
  return Math.min(n, LIMITE_MAXIMO);
}

export async function enParalelo(lista, tarea, limite = LIMITE_DEFECTO) {
  let cursor = 0;
  let primerError = null;
  async function worker() {
    while (!primerError && cursor < lista.length) {
      const item = lista[cursor++];
      try {
        await tarea(item);
      } catch (err) {
        primerError ??= err;
      }
    }
  }
  const workers = Math.max(1, Math.min(limite, lista.length));
  if (lista.length > 0) await Promise.all(Array.from({ length: workers }, worker));
  if (primerError) throw primerError;
}
