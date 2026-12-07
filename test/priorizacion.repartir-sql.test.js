import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/053_priorizacion_repartir.sql (repartir con un compañero).
   No ejecuta SQL: ata por texto lo que se rompe en silencio (lock del grupo primero, delegar en
   la 047 sin extra, solo sesiones ACTIVAS donan, solo unidades ENTERAS sin tocar, peor prioridad
   primero, grants). El comportamiento real va en sql/tests/053_repartir_checks.sql.
   ============================================================================= */

const completo = readFileSync(new URL("../sql/053_priorizacion_repartir.sql", import.meta.url), "utf8");
const checks = readFileSync(new URL("../sql/tests/053_repartir_checks.sql", import.meta.url), "utf8");
const sql = sinComentariosSql(completo);
const norm = (t) => t.replace(/\s+/g, " ").trim();

function partes() {
  const ini = sql.indexOf("CREATE OR REPLACE FUNCTION traslados_repartir(");
  assert.ok(ini >= 0, "falta CREATE OR REPLACE FUNCTION traslados_repartir");
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: sql.slice(ini, a), cuerpo: sql.slice(a + 2, b) };
}

test("una sola funcion nueva, SECURITY DEFINER, search_path fijo y lock_timeout 5s", () => {
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 1);
  const { cabecera } = partes();
  assert.match(norm(cabecera), /p_grupo uuid, p_usuario text, p_cupo_inicial integer DEFAULT 40, p_tanda integer DEFAULT 40, p_minimo integer DEFAULT 10 \) RETURNS jsonb/);
  assert.match(cabecera, /SECURITY DEFINER/);
  assert.match(cabecera, /SET search_path = public, pg_temp/);
  assert.match(cabecera, /SET lock_timeout = '5s'/);
});

test("REVOKE/GRANT con la firma exacta y solo a service_role", () => {
  assert.match(sql, /REVOKE ALL ON FUNCTION traslados_repartir\(uuid, text, integer, integer, integer\)\s+FROM PUBLIC, anon, authenticated;/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION traslados_repartir\(uuid, text, integer, integer, integer\)\s+TO service_role;/);
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
});

test("el lock del grupo es la PRIMERA sentencia y despues se delega en la 047 sin extra", () => {
  const { cuerpo } = partes();
  const primera = cuerpo.slice(cuerpo.indexOf("BEGIN") + 5).trim();
  assert.ok(primera.startsWith("PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));"));
  assert.match(cuerpo, /traslados_reclamar\(p_grupo, p_usuario, p_cupo_inicial, 0, false\)/);
  // Si la cola asignó algo o todavía queda cola, no se reparte.
  assert.match(norm(cuerpo), /IF COALESCE\(\(v_base->>'nuevas_unidades'\)::integer, 0\) > 0 OR COALESCE\(\(v_base->>'cola_restante'\)::integer, 0\) > 0 THEN RETURN/);
});

test("con pendientes propios rechaza con CUPO_DISPONIBLE (mismo codigo que la 049)", () => {
  assert.match(partes().cuerpo, /traslados_cola_conteo\(p_grupo, v_yo\)[\s\S]*RAISE EXCEPTION 'TRASLADOS_CUPO_DISPONIBLE'/);
});

test("solo donan sesiones ACTIVAS y solo unidades enteras sin tocar", () => {
  const c = norm(partes().cuerpo);
  assert.match(c, /s\.estado = 'activa'/);
  assert.doesNotMatch(c, /'terminada'|'liberada'/);
  // Unidad entera de un único dueño y toda sin tocar, en el conteo y en la elección.
  assert.equal((c.match(/bool_and\(traslados_item_sin_tocar\(i\.cantidad_despachador, i\.motivo, i\.agotado\)\)/g) || []).length, 2);
  assert.match(c, /COUNT\(DISTINCT lower\(i\.asignado_a\)\) = 1/);
  // El UPDATE re-chequea dueño y sin tocar (nada que el donante haya tocado se mueve).
  assert.match(c, /AND lower\(i\.asignado_a\) = v_donante AND traslados_item_sin_tocar\(i\.cantidad_despachador, i\.motivo, i\.agotado\) RETURNING/);
});

test("pasa la mitad con tope de tanda, PEOR prioridad primero, filas bloqueadas antes", () => {
  const c = norm(partes().cuerpo);
  assert.match(c, /v_n := LEAST\(v_sin_tocar \/ 2, GREATEST\(COALESCE\(p_tanda, 40\), 1\)\)/);
  assert.match(c, /ORDER BY b DESC, c ASC, codigo_item DESC, despacho_id DESC LIMIT v_n/);
  assert.ok(c.indexOf("FOR UPDATE OF i") < c.indexOf("UPDATE traslados_items i"), "bloquear antes de mover");
  assert.match(c, /SET cupo = GREATEST\(cupo, v_en_uso\)/);
});

test("devuelve robados y donante; guarda de 047/049; archivos en LF", () => {
  const c = partes().cuerpo;
  assert.match(c, /'robados', v_unidades/);
  assert.match(c, /'donante', v_donante/);
  assert.match(sql, /to_regprocedure\('traslados_reclamar\(uuid, text, integer, integer, boolean\)'\)/);
  assert.match(sql, /to_regprocedure\('traslados_cola_conteo\(uuid, text\)'\)/);
  assert.equal(completo.includes("\r"), false, "sql/053 debe ser LF");
  assert.equal(checks.includes("\r"), false, "los checks deben ser LF");
});

test("los checks manuales terminan en ROLLBACK, no hacen DDL sobre tablas reales y cubren los escenarios", () => {
  const c = sinComentariosSql(checks);
  assert.match(c, /^BEGIN;/m);
  assert.match(c.trim(), /ROLLBACK;$/);
  assert.doesNotMatch(c, /\b(ALTER|TRUNCATE|DROP|LOCK TABLE|CREATE INDEX)\b/i);
  for (const r of ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"]) assert.ok(c.includes(`'${r} `), `falta ${r}`);
  assert.match(c, /053_repartir_checks RESULTADO: TODOS OK/);
});
