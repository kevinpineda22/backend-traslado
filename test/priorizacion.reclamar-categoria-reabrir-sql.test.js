import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/055_priorizacion_reclamar_categoria_reabrir.sql.
   La 055 es el `traslados_reclamar` de 054_priorizacion_por_categoria.sql con el bloque de
   "terminada" de 054_priorizacion_reabrir_terminada.sql. Fuera de ese bloque, idéntica.
   ============================================================================= */

const leer = (f) => readFileSync(new URL(`../sql/${f}`, import.meta.url), "utf8");
const completo = leer("055_priorizacion_reclamar_categoria_reabrir.sql");
const categoria = leer("054_priorizacion_por_categoria.sql");
const sql = sinComentariosSql(completo);
const norm = (t) => t.replace(/\s+/g, " ").trim();

function reclamarDe(texto) {
  const limpio = sinComentariosSql(texto);
  const ini = limpio.indexOf("CREATE OR REPLACE FUNCTION traslados_reclamar(");
  assert.ok(ini >= 0, "falta traslados_reclamar");
  const a = limpio.indexOf("$$", ini);
  const b = limpio.indexOf("$$", a + 2);
  return { cabecera: limpio.slice(ini, a), cuerpo: limpio.slice(a + 2, b) };
}

const BLOQUE_VIEJO = /IF v_ultimo = 'terminada' THEN\s+RAISE EXCEPTION 'TRASLADOS_SESION_TERMINADA';\s+END IF;/;
const BLOQUE_NUEVO =
  /IF v_ultimo = 'terminada' THEN\s+SELECT COUNT\(\*\) INTO v_sin_tocar[\s\S]+?IF v_sin_tocar > 0 THEN\s+RAISE EXCEPTION 'TRASLADOS_SESION_TERMINADA';\s+END IF;\s+END IF;/;

test("solo redefine traslados_reclamar, con la misma cabecera que la 054 de categoría", () => {
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 1);
  assert.equal(norm(reclamarDe(completo).cabecera), norm(reclamarDe(categoria).cabecera));
});

test("el cuerpo es el de la 054 de categoría salvo el bloque de terminada y su variable", () => {
  const nuevo = reclamarDe(completo).cuerpo;
  assert.doesNotMatch(nuevo, BLOQUE_VIEJO);
  assert.match(nuevo, BLOQUE_NUEVO);
  const base = reclamarDe(categoria).cuerpo;
  assert.match(base, BLOQUE_VIEJO);
  const esperado = base
    .replace(BLOQUE_VIEJO, "<<TERMINADA>>")
    .replace(/(v_cola\s+integer;)/, "$1 v_sin_tocar integer := 0;");
  assert.equal(norm(nuevo.replace(BLOQUE_NUEVO, "<<TERMINADA>>")), norm(esperado));
});

test("el chequeo de terminada mira solo partes vivas, activas y renglones sin tocar del usuario", () => {
  const bloque = reclamarDe(completo).cuerpo.match(BLOQUE_NUEVO)[0];
  assert.match(bloque, /d\.grupo_id = p_grupo/);
  assert.match(bloque, /d\.estado IN \('Creado', 'En_recoleccion'\)/);
  assert.match(bloque, /d\.inactivo IS NOT TRUE/);
  assert.match(bloque, /lower\(i\.asignado_a\) = lower\(btrim\(p_usuario\)\)/);
  assert.match(bloque, /traslados_item_sin_tocar\(i\.cantidad_despachador, i\.motivo, i\.agotado\)/);
});

test("el lock del grupo sigue siendo la primera sentencia", () => {
  assert.match(reclamarDe(completo).cuerpo, /^\s*DECLARE[\s\S]+?BEGIN\s+PERFORM pg_advisory_xact_lock\(/);
});

test("REVOKE/GRANT con la firma exacta, solo a service_role, y recarga de PostgREST", () => {
  assert.match(sql, /REVOKE ALL ON FUNCTION traslados_reclamar\(uuid, text, integer, integer, boolean\)\s+FROM PUBLIC, anon, authenticated;/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION traslados_reclamar\(uuid, text, integer, integer, boolean\) TO service_role;/);
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
});
