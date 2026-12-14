import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* Contrato ESTATICO de sql/057_siesa_entrada_ajuste.sql. No ejecuta SQL. */

const sql = sinComentariosSql(
  readFileSync(new URL("../sql/057_siesa_entrada_ajuste.sql", import.meta.url), "utf8"),
);
const norm = sql.replace(/\s+/g, " ");

test("agrega las 5 columnas de forma idempotente sobre traslados_despachos", () => {
  assert.match(norm, /ALTER TABLE traslados_despachos/);
  for (const col of [
    "siesa_entrada_ajuste_estado",
    "siesa_entrada_ajuste_docto",
    "siesa_entrada_ajuste_at",
    "siesa_entrada_ajuste_payload",
    "siesa_entrada_ajuste_error",
  ]) {
    assert.match(norm, new RegExp(`ADD COLUMN IF NOT EXISTS ${col}\\b`), `falta ${col}`);
  }
  assert.match(norm, /siesa_entrada_ajuste_at TIMESTAMPTZ/);
  assert.match(norm, /siesa_entrada_ajuste_payload JSONB/);
});

test("el estado solo admite 'hecho' | 'fallido' | 'incierto' | NULL, con guarda de existencia", () => {
  assert.match(norm, /chk_despachos_siesa_entrada_ajuste_estado/);
  assert.match(norm, /IS NULL OR siesa_entrada_ajuste_estado IN \('hecho', 'fallido', 'incierto'\)/);
  assert.match(norm, /IF NOT EXISTS \( SELECT 1 FROM pg_constraint/);
});

test("recarga el schema de PostgREST y cierra con un SELECT de verificación", () => {
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  assert.ok(sql.indexOf("NOTIFY pgrst") < sql.lastIndexOf("SELECT column_name"));
  assert.match(norm, /FROM information_schema\.columns/);
});

test("no toca las columnas de la salida (siesa_ajuste_*)", () => {
  assert.doesNotMatch(norm, /ADD COLUMN IF NOT EXISTS siesa_ajuste_/);
});
