import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTÁTICO de sql/048_priorizacion_ubicacion.sql (S5.1).

   No ejecuta SQL (la corre el usuario a mano). Ata por texto lo que se rompe en silencio:
   aditivo (solo una tabla nueva, nada que afecte al backend de producción que no la conoce),
   idempotente, RLS + permisos, y que su archivo de pruebas manuales exista y cierre en error
   controlado. El comportamiento real se prueba con sql/tests/048_ubicacion_checks.sql.
   ============================================================================= */

const sqlCompleto = readFileSync(new URL("../sql/048_priorizacion_ubicacion.sql", import.meta.url), "utf8");
const sql = sinComentariosSql(sqlCompleto);
const checks = readFileSync(new URL("../sql/tests/048_ubicacion_checks.sql", import.meta.url), "utf8");

test("048: define la tabla con PK (item_id, usuario), FK con cascade y los dos valores válidos", () => {
  assert.match(sql, /CREATE TABLE IF NOT EXISTS traslados_item_ubicacion/);
  assert.match(sql, /item_id\s+uuid\s+NOT NULL\s+REFERENCES traslados_items\(id\) ON DELETE CASCADE/);
  assert.match(sql, /PRIMARY KEY \(item_id, usuario\)/);
  assert.match(sql, /CHECK \(ubicacion IN \('bodega', 'pv'\)\)/);
  assert.match(sql, /usuario = lower\(btrim\(usuario\)\)/);
});

test("048: aditivo e idempotente (no altera ni borra nada existente)", () => {
  assert.doesNotMatch(sql, /\bDROP\b/i);
  assert.doesNotMatch(sql, /\bALTER TABLE (?!traslados_item_ubicacion)/i);
  assert.doesNotMatch(sql, /\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b|\bTRUNCATE\b/i);
  assert.doesNotMatch(sql, /CREATE TABLE (?!IF NOT EXISTS)/i);
  // Lo único que cambia es la tabla nueva.
  assert.equal((sql.match(/CREATE TABLE/gi) || []).length, 1);
  assert.equal((sql.match(/CREATE (OR REPLACE )?FUNCTION/gi) || []).length, 0);
});

test("048: RLS sin políticas, permisos cerrados a PUBLIC/anon/authenticated y NOTIFY pgrst", () => {
  assert.match(sql, /ALTER TABLE traslados_item_ubicacion ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(sql, /CREATE POLICY/i);
  assert.match(sql, /REVOKE ALL ON TABLE traslados_item_ubicacion FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /GRANT ALL ON TABLE traslados_item_ubicacion TO service_role/);
  assert.match(sql, /NOTIFY pgrst, 'reload schema'/);
});

test("048: el rollback está documentado y COMENTADO (no se corre solo)", () => {
  assert.match(sqlCompleto, /^-- DROP TABLE IF EXISTS traslados_item_ubicacion;/m);
});

test("048 checks: BEGIN … ROLLBACK, resultado por error controlado y cubre cascade/permisos/swap", () => {
  assert.match(checks, /^BEGIN;/m);
  assert.match(checks, /^ROLLBACK;\s*$/m);
  assert.match(checks, /TODOS OK \(% checks\)/);
  assert.match(checks, /cascade: borrar el renglón borra sus marcas/);
  assert.match(checks, /swap: la marca vieja de ana sigue guardada/);
  // El swap lo ejecuta la función real de la 047, no un UPDATE a mano.
  assert.match(checks, /traslados_liberar\(g, 'ana'/);
  assert.match(checks, /una asignación nueva|arranca en Bodega/);
  assert.match(checks, /permisos: anon NO lee/);
});

test("048: lock_timeout antes del DDL y nota de reintento en la cabecera", () => {
  const i = sql.indexOf("SET lock_timeout = '3s';");
  assert.ok(i >= 0, "falta SET lock_timeout");
  assert.ok(i < sql.indexOf("CREATE TABLE"), "lock_timeout debe ir antes del CREATE TABLE");
  assert.ok(i < sql.indexOf("ALTER TABLE"), "lock_timeout debe ir antes del ALTER TABLE");
  assert.match(sqlCompleto, /vuelva a correrla/);
  assert.match(sqlCompleto, /traslados_items existe desde la 001/);
});

test("048: columna asignacion_at (snapshot) y sin comparación de relojes en la cabecera ni en los checks", () => {
  assert.match(sql, /asignacion_at timestamptz/);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS asignacion_at/);
  assert.match(sqlCompleto, /IS NOT DISTINCT FROM/);
  assert.doesNotMatch(sqlCompleto, /desfase de segundos|reloj de la base/);
  assert.match(checks, /asignacion_at IS DISTINCT FROM i.asignado_at/);
  assert.doesNotMatch(checks, /t_marca/);
});
