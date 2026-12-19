import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/068_priorizacion_orden_estricto.sql (orden estricto por bucket).
   El comportamiento real va en sql/tests/068_orden_estricto_checks.sql (manual).
   ============================================================================= */

const leer = (f) => readFileSync(new URL(`../sql/${f}`, import.meta.url), "utf8");
const completo = leer("068_priorizacion_orden_estricto.sql");
const checks = leer("tests/068_orden_estricto_checks.sql");
const sql = sinComentariosSql(completo);

const funcion = (nombre) => {
  const i = sql.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(i >= 0, `falta ${nombre}`);
  const ini = sql.indexOf("$$", i);
  return sql.slice(ini, sql.indexOf("$$", ini + 2));
};

test("068: transacción, precondición 067, NOTIFY y balance de $$", () => {
  assert.match(sql, /^\s*BEGIN;/m);
  assert.match(sql, /COMMIT;/);
  assert.match(sql, /068 necesita la 067 aplicada antes/);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  assert.equal((sql.match(/\$\$/g) || []).length % 2, 0);
});

test("068: traslados_cola_orden ordena SOLO por bucket, consumo DESC, código natural y despacho_id", () => {
  const f = funcion("traslados_cola_orden");
  const orden = f.match(/ORDER BY([\s\S]*?)\) AS orden/)[1].replace(/\s+/g, " ").trim();
  assert.equal(
    orden,
    'u.b ASC, u.c DESC, traslados_clave_codigo(u.codigo_item) COLLATE "C" ASC, u.codigo_item COLLATE "C" ASC, u.despacho_id ASC',
  );
  assert.doesNotMatch(f, /urg|nivel|ultima|duenios|categorias|\bcat\b/);
  // Mismo conjunto de candidatos y misma unidad que la 067.
  assert.match(f, /COALESCE\(i\.bucket, 99\)/);
  assert.match(f, /MIN\(c0\.b\) AS b, MAX\(c0\.c\) AS c/);
  assert.match(f, /GROUP BY c0\.despacho_id, c0\.codigo_item/);
  assert.match(f, /d\.estado IN \('Creado', 'En_recoleccion'\)/);
});

test("068: repartir roba por el mismo orden estricto, sin categorías ni corte urgente", () => {
  const f = funcion("traslados_repartir");
  assert.match(f, /ORDER BY u\.b ASC, u\.c DESC,\s+traslados_clave_codigo\(u\.codigo_item\) COLLATE "C" ASC,\s+u\.codigo_item COLLATE "C" ASC,\s+u\.despacho_id ASC\s+LIMIT v_n/);
  assert.doesNotMatch(f, /empezada|urgencia|v_bucket_urgente|categorias/);
  assert.match(f, /pg_advisory_xact_lock/);
  assert.match(f, /traslados_grupo_es_pequeno/);
});

test("068: firmas conservadas, SECURITY DEFINER, permisos solo service_role", () => {
  assert.match(sql, /traslados_cola_orden\(\s*p_grupo\s+uuid,\s*p_usuario\s+text\s*\) RETURNS TABLE \(despacho_id uuid, codigo_item text, orden bigint\)/);
  assert.equal((sql.match(/SECURITY DEFINER/g) || []).length, 2);
  assert.equal((sql.match(/SET search_path = public, pg_temp/g) || []).length, 3);
  for (const firma of ["traslados_clave_codigo\\(text\\)", "traslados_cola_orden\\(uuid, text\\)", "traslados_repartir\\(uuid, text, integer, integer, integer, integer\\)"]) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${firma}\\s+FROM PUBLIC, anon, authenticated;`));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${firma}\\s+TO service_role;`));
  }
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
  assert.doesNotMatch(sql, /DROP FUNCTION/i);
});

test("068: cabecera documenta rollback (067) y que las pruebas viejas son pre-068", () => {
  assert.match(completo, /ROLLBACK/);
  assert.match(completo, /sql\/067_priorizacion_preview_y_traslado_pequeno\.sql/);
  assert.match(completo, /058.061 y 067[\s\S]*ANTERIOR a la 068/);
});

test("068 checks: harness con ROLLBACK y resultado controlado", () => {
  assert.match(checks, /^BEGIN;/m);
  assert.match(checks, /ROLLBACK;\s*$/);
  assert.match(checks, /068_orden_estricto_checks RESULTADO: TODOS OK/);
  assert.match(checks, /bucket 1 de una categoría va antes que bucket 3|orden estricto por bucket entre categorías/);
  assert.match(checks, /O8 /);
});
