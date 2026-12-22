import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/069_rollback.sql: los cuerpos que restaura son IGUALES (sin contar espacios)
   a los de la 067 (reclamar, reclamar_extra, previsualizar) y la 068 (repartir).
   ============================================================================= */

const leer = (f) => readFileSync(new URL(`../sql/${f}`, import.meta.url), "utf8").replace(/\r/g, "");
const rollback = leer("069_rollback.sql");
const s067 = leer("067_priorizacion_preview_y_traslado_pequeno.sql");
const s068 = leer("068_priorizacion_orden_estricto.sql");
const sql = sinComentariosSql(rollback);
const sinEsp = (t) => t.replace(/\s+/g, "");

function bloque(src, nombre) {
  const i = src.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(i >= 0, `falta ${nombre}`);
  const ini = src.indexOf("AS $$", i);
  return src.slice(i, src.indexOf("$$;", ini + 5) + 3);
}

for (const [nombre, origen, etiqueta] of [
  ["traslados_reclamar", s067, "067"],
  ["traslados_reclamar_extra", s067, "067"],
  ["traslados_previsualizar_cola", s067, "067"],
  ["traslados_repartir", s068, "068"],
]) {
  test(`rollback 069: ${nombre} es igual (sin contar espacios) a la de la ${etiqueta}`, () => {
    assert.equal(sinEsp(bloque(rollback, nombre)), sinEsp(bloque(origen, nombre)));
  });
}

test("rollback 069: repartir restaurada es la de la 068, no la de la 067", () => {
  const r = bloque(rollback, "traslados_repartir");
  assert.match(r, /traslados_clave_codigo/);
  assert.notEqual(sinEsp(r), sinEsp(bloque(s067, "traslados_repartir")));
});

test("rollback 069: transacción, exige la 069 aplicada y elimina las 6 firmas de la 069", () => {
  assert.match(sql, /^\s*BEGIN;/m);
  assert.match(sql, /COMMIT;/);
  assert.match(sql, /to_regprocedure\('traslados_reclamar\(uuid, text, integer, integer, boolean, integer, text\[\]\)'\) IS NULL/);
  assert.match(sql, /ROLLBACK 069: la 069 no está aplicada/);
  for (const firma of [
    "traslados_previsualizar_cola\\(uuid, text, integer, integer, text\\[\\]\\)",
    "traslados_reclamar_extra\\(uuid, text, integer, integer, integer, text\\[\\]\\)",
    "traslados_repartir\\(uuid, text, integer, integer, integer, integer, text\\[\\]\\)",
    "traslados_reclamar\\(uuid, text, integer, integer, boolean, integer, text\\[\\]\\)",
    "traslados_cola_tramos\\(uuid, text, text\\[\\], integer\\)",
    "traslados_norm_categoria\\(text\\)",
  ]) {
    assert.match(sql, new RegExp(`DROP FUNCTION IF EXISTS ${firma};`), firma);
  }
  // Los DROP van antes de recrear las firmas viejas; el rollback no toca datos.
  assert.ok(sql.indexOf("DROP FUNCTION IF EXISTS traslados_norm_categoria") < sql.indexOf("CREATE OR REPLACE FUNCTION traslados_reclamar("));
  assert.doesNotMatch(sql, /\b(DELETE FROM|TRUNCATE|DROP TABLE|ALTER TABLE)\b/i);
  assert.equal((sql.match(/\$\$/g) || []).length % 2, 0);
});

test("rollback 069: REVOKE / GRANT de las 4 firmas viejas, sin COMMENT, NOTIFY y verificación final", () => {
  for (const firma of [
    "traslados_previsualizar_cola\\(uuid, text, integer, integer\\)",
    "traslados_reclamar\\(uuid, text, integer, integer, boolean, integer\\)",
    "traslados_reclamar_extra\\(uuid, text, integer, integer, integer\\)",
    "traslados_repartir\\(uuid, text, integer, integer, integer, integer\\)",
  ]) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${firma} FROM PUBLIC, anon, authenticated;`), firma);
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${firma} TO service_role;`), firma);
  }
  assert.doesNotMatch(sql, /COMMENT ON FUNCTION/);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  for (const alias of [
    "firmas_067_068_esperadas_4",
    "firmas_069_esperadas_0",
    "repartir_068_esperada_1",
    "reclamar_sin_piso_esperada_1",
    "ejecutables_por_anon_esperadas_0",
  ]) {
    assert.ok(rollback.includes(alias), alias);
  }
  assert.match(rollback, /pg_get_functiondef\(p\.oid\) ~ 'traslados_clave_codigo'/);
  assert.match(rollback, /pg_get_functiondef\(p\.oid\) !~ 'p_categorias_piso'/);
});
