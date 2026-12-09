import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/054_priorizacion_reabrir_terminada.sql.
   La 054 redefine `traslados_reclamar` igual que la 047, salvo el chequeo de la sesión
   `terminada`: solo bloquea si quedan renglones sin tocar asignados en partes VIVAS.
   No ejecuta SQL: ata por texto lo que se rompe en silencio.
   ============================================================================= */

const completo = readFileSync(new URL("../sql/054_priorizacion_reabrir_terminada.sql", import.meta.url), "utf8");
const original = readFileSync(new URL("../sql/047_priorizacion_cola.sql", import.meta.url), "utf8");
const sql = sinComentariosSql(completo);
const norm = (t) => t.replace(/\s+/g, " ").trim();

function cuerpoDe(texto) {
  const limpio = sinComentariosSql(texto);
  const ini = limpio.indexOf("CREATE OR REPLACE FUNCTION traslados_reclamar(");
  assert.ok(ini >= 0, "falta CREATE OR REPLACE FUNCTION traslados_reclamar");
  const a = limpio.indexOf("$$", ini);
  const b = limpio.indexOf("$$", a + 2);
  return { cabecera: limpio.slice(ini, a), cuerpo: limpio.slice(a + 2, b) };
}

test("misma firma y mismos atributos de seguridad que la 047", () => {
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 1);
  const nueva = cuerpoDe(completo).cabecera;
  assert.equal(norm(nueva), norm(cuerpoDe(original).cabecera));
  assert.match(nueva, /SECURITY DEFINER/);
  assert.match(nueva, /SET search_path = public, pg_temp/);
});

test("REVOKE/GRANT con la firma exacta y solo a service_role", () => {
  assert.match(sql, /REVOKE ALL ON FUNCTION traslados_reclamar\(uuid, text, integer, integer, boolean\)\s+FROM PUBLIC, anon, authenticated;/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION traslados_reclamar\(uuid, text, integer, integer, boolean\)\s+TO service_role;/);
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
});

test("el lock del grupo sigue siendo la PRIMERA sentencia", () => {
  const { cuerpo } = cuerpoDe(completo);
  const primera = cuerpo.slice(cuerpo.indexOf("BEGIN") + 5).trim();
  assert.ok(primera.startsWith("PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));"));
});

test("terminada solo bloquea con renglones sin tocar del usuario en partes vivas", () => {
  const c = norm(cuerpoDe(completo).cuerpo);
  assert.match(c, /IF v_ultimo = 'terminada' THEN SELECT COUNT\(\*\) INTO v_sin_tocar FROM traslados_items i JOIN traslados_despachos d ON d\.id = i\.despacho_id WHERE d\.grupo_id = p_grupo AND d\.estado IN \('Creado', 'En_recoleccion'\) AND d\.inactivo IS NOT TRUE AND lower\(i\.asignado_a\) = lower\(btrim\(p_usuario\)\) AND traslados_item_sin_tocar\(i\.cantidad_despachador, i\.motivo, i\.agotado\); IF v_sin_tocar > 0 THEN RAISE EXCEPTION 'TRASLADOS_SESION_TERMINADA'; END IF; END IF;/);
});

test("el resto del cuerpo es identico al de la 047 (solo cambia el chequeo de terminada)", () => {
  const quitar = (t) =>
    norm(t)
      .replace(/ v_sin_tocar integer;/, "")
      .replace(/IF v_ultimo = 'terminada' THEN .*? END IF; END IF; (?=INSERT INTO traslados_grupo_sesiones)/, "IF v_ultimo = 'terminada' THEN RAISE EXCEPTION 'TRASLADOS_SESION_TERMINADA'; END IF; ")
      .replace(/IF v_ultimo = 'terminada' THEN RAISE EXCEPTION 'TRASLADOS_SESION_TERMINADA'; END IF; /, "");
  assert.equal(quitar(cuerpoDe(completo).cuerpo), quitar(cuerpoDe(original).cuerpo));
});

test("la 054 no toca la liberada ni agrega otra sobrecarga", () => {
  assert.doesNotMatch(sql, /'liberada'/);
  assert.doesNotMatch(sql, /DROP\s+FUNCTION/i);
});
