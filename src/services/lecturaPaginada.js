/**
 * Lectura paginada de Supabase en paralelo y por bloques de ids.
 *
 * Supabase corta cada consulta en 1000 filas, así que listas grandes (los ítems de
 * cientos de traslados) se leen por páginas. Hacerlo en serie era el grueso de la
 * espera del monitor: ~40 viajes uno detrás de otro. Acá las páginas de un mismo
 * bloque se piden en tandas concurrentes, y los `.in("despacho_id", ids)` se
 * parten en bloques para que la URL no crezca sin límite.
 *
 * El orden estable (`order("id")`) sigue siendo responsabilidad de quien arma la
 * consulta: paginar sin él pisa filas. Este módulo solo decide CUÁNDO se pide cada
 * página, nunca qué trae.
 */

export const TAM_PAGINA = 1000;
export const TAM_BLOQUE_IDS = 100;
export const CONCURRENCIA_LECTURA = 6;

/** Parte una lista en bloques de a `n`. */
export function enBloques(lista, n = TAM_BLOQUE_IDS) {
  const tam = Math.max(1, Math.floor(n));
  const bloques = [];
  for (let i = 0; i < lista.length; i += tam) bloques.push(lista.slice(i, i + tam));
  return bloques;
}

/** Semáforo: como mucho `max` tareas en vuelo a la vez; el resto espera en cola (FIFO). */
export function crearLimitador(max = CONCURRENCIA_LECTURA) {
  const tope = Math.max(1, Math.floor(max));
  let activos = 0;
  const cola = [];
  const siguiente = () => {
    if (activos >= tope || !cola.length) return;
    activos++;
    const { tarea, ok, falla } = cola.shift();
    Promise.resolve()
      .then(tarea)
      .then(ok, falla)
      .finally(() => {
        activos--;
        siguiente();
      });
  };
  return (tarea) =>
    new Promise((ok, falla) => {
      cola.push({ tarea, ok, falla });
      siguiente();
    });
}

/**
 * Lee todas las páginas de una consulta.
 *
 * La primera va sola: la mayoría de las listas (traslados activos) caben en una y
 * no vale la pena disparar páginas que van a volver vacías. Si viene llena, las
 * siguientes salen en tandas de `paralelas`. El resultado conserva el orden de
 * páginas, igual que el bucle serial que reemplaza.
 *
 * @param {(desde:number, hasta:number) => Promise<any[]>} leerPagina  lanza si hay error
 */
export async function leerPaginado(leerPagina, { pagina = TAM_PAGINA, paralelas = CONCURRENCIA_LECTURA } = {}) {
  const filas = [];
  const primera = (await leerPagina(0, pagina - 1)) || [];
  filas.push(...primera);
  if (primera.length < pagina) return filas;

  for (let n = 1; ; n += paralelas) {
    const tanda = await Promise.all(
      Array.from({ length: paralelas }, (_, i) => {
        const desde = (n + i) * pagina;
        return leerPagina(desde, desde + pagina - 1);
      }),
    );
    for (const data of tanda) {
      const pag = data || [];
      filas.push(...pag);
      // Una página incompleta es la última: lo que venga después está vacío.
      if (pag.length < pagina) return filas;
    }
  }
}

/**
 * Lee, para una lista de ids, todas las filas de cada bloque (paginadas), con un
 * tope GLOBAL de consultas simultáneas.
 *
 * @param {any[]} ids
 * @param {(bloque:any[], desde:number, hasta:number) => Promise<any[]>} leerPagina
 */
export async function leerPorIds(ids, leerPagina, opts = {}) {
  if (!ids?.length) return [];
  const limitar = crearLimitador(opts.concurrencia ?? CONCURRENCIA_LECTURA);
  const bloques = enBloques(ids, opts.bloque ?? TAM_BLOQUE_IDS);
  const partes = await Promise.all(
    bloques.map((b) =>
      leerPaginado((d, h) => limitar(() => leerPagina(b, d, h)), {
        pagina: opts.pagina ?? TAM_PAGINA,
        paralelas: opts.concurrencia ?? CONCURRENCIA_LECTURA,
      }),
    ),
  );
  return partes.flat();
}
