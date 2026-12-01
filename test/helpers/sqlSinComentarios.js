/**
 * SQL sin comentarios de línea (`-- ...`), igual con LF que con CRLF: se parte por /\r?\n/ (un
 * `\r` final haría fallar `$` y el comentario sobreviviría). Devuelve el texto con `\n`.
 */
export function sinComentariosSql(texto) {
  return String(texto)
    .split(/\r?\n/)
    .map((l) => l.replace(/--.*$/, ""))
    .join("\n");
}
