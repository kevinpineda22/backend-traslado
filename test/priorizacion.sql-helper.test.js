import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* El quitado de comentarios de los tests estáticos de SQL debe dar lo mismo con LF y con CRLF
   (un checkout de Windows con autocrlf deja los .sql en CRLF y `$` no cruza el \r). */

test("sinComentariosSql: quita comentarios de línea con LF y con CRLF por igual", () => {
  const lf = "SELECT 1; -- nota\nSELECT 2; -- otra\n-- entera\nSELECT 3;\n";
  const crlf = lf.replace(/\n/g, "\r\n");
  const a = sinComentariosSql(lf);
  const b = sinComentariosSql(crlf);
  assert.equal(b, a);
  assert.doesNotMatch(b, /nota|otra|entera/);
  assert.doesNotMatch(b, /\r/);
});

for (const archivo of [
  "049_priorizacion_guardas_cola.sql",
  "047_priorizacion_cola.sql",
  "048_priorizacion_ubicacion.sql",
]) {
  test(`sinComentariosSql: ${archivo} en versión CRLF queda idéntico a la LF`, () => {
    const lf = readFileSync(new URL(`../sql/${archivo}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
    assert.equal(sinComentariosSql(lf.replace(/\n/g, "\r\n")), sinComentariosSql(lf));
  });
}

test("el .gitattributes fija LF para los .sql", () => {
  const ga = readFileSync(new URL("../.gitattributes", import.meta.url), "utf8");
  assert.match(ga, /^sql\/\*\* text eol=lf$/m);
  assert.match(ga, /^\*\.sql text eol=lf$/m);
});
