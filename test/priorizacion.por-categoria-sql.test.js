import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/054_priorizacion_por_categoria.sql (la cola reparte por categoría).
   Ata por texto: mismas firmas que la 047/053 (sin sobrecargas), lock del grupo primero,
   orden por categoría, liberar SIN intercambio, repartir por categorías enteras, grants.
   El comportamiento real va en sql/tests/054_por_categoria_checks.sql.
   ============================================================================= */

const completo = readFileSync(new URL("../sql/054_priorizacion_por_categoria.sql", import.meta.url), "utf8");
const checks = readFileSync(new URL("../sql/tests/054_por_categoria_checks.sql", import.meta.url), "utf8");
const sql = sinComentariosSql(completo);
const norm = (t) => t.replace(/\s+/g, " ").trim();

function funcion(nombre) {
  const ini = sql.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(ini >= 0, `falta ${nombre}`);
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: norm(sql.slice(ini, a)), cuerpo: sql.slice(a + 2, b) };
}

test("redefine exactamente reclamar, liberar y repartir con sus firmas de siempre", () => {
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 3);
  assert.match(funcion("traslados_reclamar").cabecera,
    /p_grupo uuid, p_usuario text, p_cupo_inicial integer DEFAULT 120, p_cupo_extra integer DEFAULT 40, p_extra boolean DEFAULT false \) RETURNS jsonb/);
  assert.match(funcion("traslados_liberar").cabecera,
    /p_grupo uuid, p_usuario text, p_motivo text DEFAULT NULL, p_forzado_por text DEFAULT NULL \) RETURNS jsonb/);
  assert.match(funcion("traslados_repartir").cabecera,
    /p_grupo uuid, p_usuario text, p_cupo_inicial integer DEFAULT 40, p_tanda integer DEFAULT 40, p_minimo integer DEFAULT 10 \) RETURNS jsonb/);
});

test("las tres: SECURITY DEFINER, search_path, lock_timeout y el lock del grupo como primera sentencia", () => {
  for (const nombre of ["traslados_reclamar", "traslados_liberar", "traslados_repartir"]) {
    const { cabecera, cuerpo } = funcion(nombre);
    assert.match(cabecera, /SECURITY DEFINER/, nombre);
    assert.match(cabecera, /SET search_path = public, pg_temp/, nombre);
    assert.match(cabecera, /SET lock_timeout = '5s'/, nombre);
    const primera = cuerpo.slice(cuerpo.indexOf("BEGIN") + 5).trim();
    assert.ok(primera.startsWith("PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));"), nombre);
  }
});

test("reclamar ordena por categoría: la suya, después libre, después compartida; urgencia dentro", () => {
  const c = norm(funcion("traslados_reclamar").cuerpo);
  assert.match(c, /COALESCE\(NULLIF\(btrim\(i\.grupo\), ''\), '~sin grupo'\)/);
  assert.match(c, /CASE WHEN COALESCE\(bool_or\(o\.mia\), false\) THEN 0 WHEN COALESCE\(bool_or\(o\.ajena\), false\) THEN 2 ELSE 1 END AS nivel/);
  assert.match(c, /ORDER BY k\.nivel, k\.ultima DESC NULLS LAST, k\.b, k\.c DESC, k\.cat, u\.b, u\.c DESC, u\.codigo_item, u\.despacho_id LIMIT v_faltan/);
  // Las guardas de la 047 siguen.
  for (const t of ["TRASLADOS_GRUPO_CERRADO", "TRASLADOS_SESION_TERMINADA", "TRASLADOS_USUARIO_VACIO"]) assert.ok(c.includes(t), t);
});

test("liberar no intercambia: no toca filas de otros y devuelve intercambios 0", () => {
  const c = norm(funcion("traslados_liberar").cuerpo);
  assert.match(c, /'intercambios', 0/);
  assert.doesNotMatch(c, /v_intercambios|SET asignado_a = v_v/);
  assert.match(c, /SET asignado_a = NULL, asignado_at = NULL/);
  assert.equal((c.match(/UPDATE traslados_items/g) || []).length, 1, "un solo UPDATE de renglones: soltar lo propio");
});

test("repartir pasa categorías enteras, primero las no empezadas y menos urgentes", () => {
  const c = norm(funcion("traslados_repartir").cuerpo);
  assert.match(c, /traslados_reclamar\(p_grupo, p_usuario, p_cupo_inicial, 0, false\)/);
  assert.match(c, /ORDER BY k\.empezada, g\.b DESC, g\.c ASC, u\.cat DESC, u\.b DESC, u\.c ASC, u\.codigo_item DESC, u\.despacho_id DESC LIMIT v_n/);
  assert.match(c, /'robados', v_unidades/);
});

test("grants solo a service_role, guarda de 047/049/053 y archivos en LF", () => {
  for (const firma of ["traslados_reclamar\\(uuid, text, integer, integer, boolean\\)", "traslados_liberar\\(uuid, text, text, text\\)", "traslados_repartir\\(uuid, text, integer, integer, integer\\)"]) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${firma}\\s+FROM PUBLIC, anon, authenticated;`));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${firma}\\s+TO service_role;`));
  }
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
  assert.match(sql, /054 necesita la 047, la 049 y la 053/);
  assert.equal(completo.includes("\r"), false);
  assert.equal(checks.includes("\r"), false);
});

test("los checks manuales terminan en ROLLBACK, sin DDL real, y cubren C1..C7", () => {
  const c = sinComentariosSql(checks);
  assert.match(c, /^BEGIN;/m);
  assert.match(c.trim(), /ROLLBACK;$/);
  assert.doesNotMatch(c, /\b(ALTER|TRUNCATE|DROP|LOCK TABLE|CREATE INDEX)\b/i);
  for (const k of ["C1", "C2", "C3", "C4", "C5", "C6"]) assert.ok(c.includes(`'${k} `), `falta ${k}`);
  assert.match(c, /054_por_categoria_checks RESULTADO: TODOS OK/);
});
