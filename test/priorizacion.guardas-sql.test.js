import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";
import { COLA, COLA_PARTES } from "./fixtures/priorizacionParidad.js";

/* =============================================================================
   Contrato ESTÁTICO de sql/049_priorizacion_guardas_cola.sql (S1a: +40 atómico; S1b: fallos de cierre).
   No ejecuta SQL: ata por texto lo que se rompe en silencio (orden del lock, search_path,
   lock_timeout, grants con firma exacta, regla de '' = libre, paridad con los fixtures).
   El comportamiento real va en sql/tests/049_guardas_cola_checks.sql.
   ============================================================================= */

const completo = readFileSync(new URL("../sql/049_priorizacion_guardas_cola.sql", import.meta.url), "utf8");
const checks = readFileSync(new URL("../sql/tests/049_guardas_cola_checks.sql", import.meta.url), "utf8");
const sinComentarios = sinComentariosSql;
const sql = sinComentarios(completo);

function cuerpo(nombre) {
  const ini = sql.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(ini >= 0, `falta CREATE OR REPLACE FUNCTION ${nombre}`);
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: sql.slice(ini, a), cuerpo: sql.slice(a + 2, b) };
}

const FIRMA_EXTRA = "uuid, text, integer, integer";
const FIRMA_CONTEO = "uuid, text";

test("traslados_reclamar_extra: lock por grupo PRIMERA sentencia y grupo NULL segunda", () => {
  const { cuerpo: c } = cuerpo("traslados_reclamar_extra");
  const primera = c.match(/BEGIN\s+([\s\S]*?;)/)[1].replace(/\s+/g, " ").trim();
  assert.equal(primera, "PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));");
  const segunda = c.match(/BEGIN\s+[\s\S]*?;\s+(IF[\s\S]*?END IF;)/)[1].replace(/\s+/g, " ");
  assert.match(segunda, /IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;/);
});

test("traslados_reclamar_extra: SECURITY DEFINER + search_path fijo + lock_timeout de función 5s", () => {
  const { cabecera } = cuerpo("traslados_reclamar_extra");
  assert.match(cabecera, /SECURITY DEFINER/);
  assert.match(cabecera, /SET search_path = public, pg_temp/);
  assert.match(cabecera, /SET lock_timeout = '5s'/);
  assert.match(cabecera.replace(/\s+/g, " "), /p_cupo_inicial integer DEFAULT 120, p_cupo_extra integer DEFAULT 40\s*\) RETURNS jsonb/);
});

test("traslados_cola_conteo: helper STABLE, SECURITY DEFINER, search_path y lock_timeout fijos, sin lock de grupo (solo lectura)", () => {
  const { cabecera, cuerpo: c } = cuerpo("traslados_cola_conteo");
  assert.match(cabecera, /RETURNS TABLE\(pendientes integer, restantes integer\)/);
  assert.match(cabecera, /\bSTABLE\b/);
  assert.match(cabecera, /SECURITY DEFINER/);
  assert.match(cabecera, /SET search_path = public, pg_temp/);
  assert.match(cabecera, /SET lock_timeout = '5s'/);
  assert.doesNotMatch(c, /pg_advisory_xact_lock|FOR UPDATE|INSERT|UPDATE |DELETE/i, "solo lee");
});

test("REVOKE/GRANT con la firma exacta de cada función nueva", () => {
  for (const [nombre, firma] of [
    ["traslados_reclamar_extra", FIRMA_EXTRA],
    ["traslados_cola_conteo", FIRMA_CONTEO],
  ]) {
    assert.match(
      sql,
      new RegExp(`REVOKE ALL ON FUNCTION ${nombre}\\(${firma}\\)\\s+FROM PUBLIC, anon, authenticated;`),
      `REVOKE ${nombre}`,
    );
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${nombre}\\(${firma}\\)\\s+TO service_role;`), `GRANT ${nombre}`);
  }
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
});

test("X0: '' es libre (NULLIF(i.asignado_a,'')) en el helper y nunca `asignado_a IS NULL` a secas", () => {
  const { cuerpo: c } = cuerpo("traslados_cola_conteo");
  assert.match(c, /NULLIF\(i\.asignado_a, ''\)/);
  assert.doesNotMatch(c, /asignado_a IS (NOT )?NULL/);
  assert.doesNotMatch(cuerpo("traslados_reclamar_extra").cuerpo, /asignado_a IS (NOT )?NULL/);
});

test("el helper cuenta como analizarCola: partes vivas sin inactivos y usuario normalizado como trim() de JS", () => {
  const { cuerpo: c } = cuerpo("traslados_cola_conteo");
  assert.match(c, /d\.estado IN \('Creado', 'En_recoleccion'\)/);
  assert.match(c, /d\.inactivo IS NOT TRUE/);
  assert.match(c, /\[\[:space:\]\]/, "recorta tab/saltos como JS trim(), no solo espacios (btrim)");
  assert.doesNotMatch(c, /btrim/, "btrim solo quita espacios y diverge de trim()");
  assert.match(c, /traslados_item_sin_tocar\(/);
});

test("traslados_reclamar_extra usa el helper y valida usuario/grupo en el orden de la 047", () => {
  const { cuerpo: c } = cuerpo("traslados_reclamar_extra");
  assert.match(c, /traslados_cola_conteo\(p_grupo, p_usuario\)/);
  assert.ok(c.indexOf("TRASLADOS_CUPO_DISPONIBLE") < c.indexOf("TRASLADOS_COLA_VACIA"), "CUPO_DISPONIBLE primero");
  for (const t of ["TRASLADOS_USUARIO_VACIO", "TRASLADOS_GRUPO_NO_EXISTE", "TRASLADOS_GRUPO_CERRADO"]) {
    assert.match(c, new RegExp(t));
  }
});

test("G1.5: sin sesión ACTIVA no hay guardas: delega directo (047: sesión nueva o SESION_TERMINADA)", () => {
  const { cuerpo: c } = cuerpo("traslados_reclamar_extra");
  const n = c.replace(/\s+/g, " ");
  assert.match(n, /estado = 'activa'/);
  assert.match(n, /IF v_activa THEN SELECT c\.pendientes, c\.restantes INTO v_pendientes, v_restantes FROM traslados_cola_conteo\(p_grupo, p_usuario\) c;/);
  const guardas = n.slice(n.indexOf("IF v_activa THEN"), n.indexOf("END IF; v_resultado"));
  assert.match(guardas, /TRASLADOS_CUPO_DISPONIBLE/);
  assert.match(guardas, /TRASLADOS_COLA_VACIA/);
  assert.match(n, /v_resultado := traslados_reclamar\(p_grupo, p_usuario, p_cupo_inicial, p_cupo_extra, true\);/);
});

test("F1: si el +40 no asigna nada (nuevas_unidades = 0) lanza COLA_VACIA y el cupo se deshace con la transacción", () => {
  const n = cuerpo("traslados_reclamar_extra").cuerpo.replace(/\s+/g, " ");
  assert.match(
    n,
    /IF v_activa AND COALESCE\(\(v_resultado->>'nuevas_unidades'\)::integer, 0\) = 0 THEN RAISE EXCEPTION 'TRASLADOS_COLA_VACIA'; END IF; RETURN v_resultado;/,
  );
  assert.ok(n.indexOf("v_resultado := traslados_reclamar(") < n.indexOf("(v_resultado->>'nuevas_unidades')"));
});

test("no modifica ni sobrecarga traslados_reclamar; sin SKIP LOCKED; aditivo", () => {
  assert.doesNotMatch(sql, /CREATE OR REPLACE FUNCTION traslados_reclamar\(/);
  assert.doesNotMatch(sql, /SKIP\s+LOCKED/i);
  // Ningún DROP / TRUNCATE / DELETE (los únicos "DELETE" legítimos: la FK `ON DELETE CASCADE` y el GRANT de la tabla).
  assert.doesNotMatch(sql.replace(/ON DELETE CASCADE/g, "").replace(/GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE/g, ""), /\bDROP\b|\bTRUNCATE\b|\bDELETE\b/i);
});

test("F6: DDL en una transacción con SET LOCAL lock_timeout (sin SET/RESET de sesión) y NOTIFY al final del DDL", () => {
  assert.match(sql, /^\s*BEGIN;\s*SET LOCAL lock_timeout = '3s';/m);
  assert.doesNotMatch(sql, /RESET lock_timeout/);
  assert.doesNotMatch(sql, /^SET lock_timeout = '3s'/m);
  const iBegin = sql.indexOf("BEGIN;");
  const iUltimoGrant = Math.max(sql.lastIndexOf("GRANT EXECUTE ON FUNCTION"), sql.lastIndexOf("GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE"));
  const iNotify = sql.indexOf("NOTIFY pgrst, 'reload schema';");
  const iCommit = sql.lastIndexOf("COMMIT;");
  assert.ok(iBegin >= 0 && iBegin < sql.indexOf("CREATE OR REPLACE FUNCTION"));
  assert.ok(iUltimoGrant < iNotify && iNotify < iCommit, "NOTIFY después de todos los GRANT y antes del COMMIT");
  assert.equal(sql.match(/NOTIFY pgrst/g).length, 1);
  // Entre el NOTIFY y el COMMIT no hay nada más.
  assert.equal(sql.slice(iNotify + "NOTIFY pgrst, 'reload schema';".length, iCommit).trim(), "");
});

test("la verificación va DESPUÉS del COMMIT (el SQL Editor muestra el resultado de la ÚLTIMA sentencia)", () => {
  const iCommit = sql.lastIndexOf("COMMIT;");
  const iVerif = sql.lastIndexOf("SELECT\n");
  assert.ok(iVerif > iCommit, "el SELECT de verificación sigue al COMMIT");
  const verif = sql.slice(iVerif);
  assert.match(verif, /traslados_cierre_fallos/);
  assert.match(verif, /traslados_registrar_fallo_cierre/);
  assert.equal(sql.slice(0, iCommit).includes("SELECT\n  (SELECT COUNT(*)"), false, "no hay verificación antes del COMMIT");
});

test("el marcador de la S1b ya no está: el archivo está completo", () => {
  assert.doesNotMatch(completo, /S1b INSERTA AQU/);
  assert.ok(completo.indexOf("CREATE TABLE IF NOT EXISTS traslados_cierre_fallos") < completo.indexOf("NOTIFY pgrst"));
  assert.ok(completo.indexOf("CREATE OR REPLACE FUNCTION traslados_registrar_fallo_cierre(") < completo.indexOf("NOTIFY pgrst"));
});

test("encabezado final: archivo completo (S1a + S1b), se aplica UNA vez y luego se corren los checks", () => {
  assert.doesNotMatch(completo, /NO APLICAR/);
  assert.match(completo, /COMPLETO/);
  assert.match(completo, /UNA (sola )?vez/i);
  assert.match(completo, /sql\/tests\/049_guardas_cola_checks\.sql/);
  assert.match(completo, /S1a/);
  assert.match(completo, /S1b/);
});

/* ── S1b: traslados_cierre_fallos y traslados_registrar_fallo_cierre ─────── */

test("S1b: tabla traslados_cierre_fallos (PK + FK en cascada, CHECKs, defaults) y RLS sin policies", () => {
  const i = sql.indexOf("CREATE TABLE IF NOT EXISTS traslados_cierre_fallos");
  assert.ok(i >= 0, "falta la tabla");
  const ddl = sql.slice(i, sql.indexOf(");", i)).replace(/\s+/g, " ");
  assert.match(ddl, /despacho_id uuid PRIMARY KEY REFERENCES traslados_despachos\(id\) ON DELETE CASCADE/);
  assert.match(ddl, /motivo text NOT NULL CHECK \(motivo <> ''\)/);
  assert.match(ddl, /codigo text,/);
  assert.match(ddl, /intentos integer NOT NULL DEFAULT 1 CHECK \(intentos >= 1\)/);
  assert.match(ddl, /primera_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(ddl, /ultima_at timestamptz NOT NULL DEFAULT now\(\)/);
  assert.match(sql, /ALTER TABLE traslados_cierre_fallos ENABLE ROW LEVEL SECURITY;/);
  assert.doesNotMatch(sql, /CREATE POLICY/i, "RLS activa y SIN policies: solo service_role (bypass)");
  assert.match(sql, /REVOKE ALL ON TABLE traslados_cierre_fallos\s+FROM PUBLIC, anon, authenticated;/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE traslados_cierre_fallos\s+TO service_role;/);
  assert.doesNotMatch(sql, /GRANT ALL/i, "privilegios mínimos: sin TRUNCATE / REFERENCES / TRIGGER");
});

test("S1b: traslados_registrar_fallo_cierre — FOR SHARE sobre la fila de la parte En_recoleccion, sin lock de grupo", () => {
  const { cabecera, cuerpo: c } = cuerpo("traslados_registrar_fallo_cierre");
  const h = cabecera.replace(/\s+/g, " ");
  assert.match(h, /\(\s*p_despacho uuid, p_motivo text, p_codigo text\s*\) RETURNS boolean/);
  assert.match(cabecera, /SECURITY DEFINER/);
  assert.match(cabecera, /SET search_path = public, pg_temp/);
  assert.match(cabecera, /SET lock_timeout = '5s'/);
  const n = c.replace(/\s+/g, " ");
  assert.match(n, /PERFORM 1 FROM traslados_despachos WHERE id = p_despacho AND estado = 'En_recoleccion' FOR SHARE;/);
  assert.match(n, /IF NOT FOUND THEN RETURN false; END IF;/);
  assert.doesNotMatch(c, /pg_advisory_xact_lock/, "una sola fila: sin lock de grupo (exenta de GX.4)");
  assert.doesNotMatch(c, /FOR UPDATE/);
  assert.ok(n.indexOf("FOR SHARE") < n.indexOf("INSERT INTO traslados_cierre_fallos"), "primero el lock de la parte");
});

test("S1b: el UPSERT suma `intentos` en la base (atómico) y refresca motivo/codigo/ultima_at; primera_at no cambia", () => {
  const n = cuerpo("traslados_registrar_fallo_cierre").cuerpo.replace(/\s+/g, " ");
  assert.match(n, /ON CONFLICT \(despacho_id\) DO UPDATE SET/);
  assert.match(n, /intentos = traslados_cierre_fallos\.intentos \+ 1/);
  assert.match(n, /motivo = EXCLUDED\.motivo/);
  assert.match(n, /codigo = EXCLUDED\.codigo/);
  assert.match(n, /ultima_at = clock_timestamp\(\)/);
  assert.doesNotMatch(n, /primera_at = /, "primera_at queda como estaba");
  // Insert y update usan el mismo reloj (clock_timestamp), no el now() de la transacción.
  assert.match(
    n,
    /INSERT INTO traslados_cierre_fallos \(despacho_id, motivo, codigo, primera_at, ultima_at\) VALUES \(p_despacho, .*?, p_codigo, clock_timestamp\(\), clock_timestamp\(\)\)/,
  );
  assert.match(n, /RETURN true;/);
  assert.match(n, /NULLIF\(btrim\(p_motivo\), ''\)/, "un motivo vacío no rompe el CHECK");
});

test("S1b: REVOKE/GRANT con la firma exacta de la función de fallos", () => {
  assert.match(
    sql,
    /REVOKE ALL ON FUNCTION traslados_registrar_fallo_cierre\(uuid, text, text\)\s+FROM PUBLIC, anon, authenticated;/,
  );
  assert.match(sql, /GRANT EXECUTE ON FUNCTION traslados_registrar_fallo_cierre\(uuid, text, text\)\s+TO service_role;/);
});

test("S1b: la 049 completa solo agrega objetos nuevos (no altera ni borra nada existente)", () => {
  assert.doesNotMatch(sql, /ALTER TABLE (?!traslados_cierre_fallos ENABLE ROW LEVEL SECURITY)/);
  assert.doesNotMatch(sql, /CREATE (UNIQUE )?INDEX/i);
});

test("F7: el encabezado documenta trim() vs btrim(), collation de lower() y la regla de ''", () => {
  assert.match(completo, /trim\(\)/);
  assert.match(completo, /btrim/);
  assert.match(completo, /collation|UTF-8/i);
  assert.match(completo, /NBSP/);
});

/** Sentencias `PERFORM pg_temp.chk('Cnn ...', ...)` de un fixture (sin comentarios). */
function chequeos(id) {
  return sinComentarios(checks)
    .split("PERFORM pg_temp.chk(")
    .slice(1)
    .map((c) => c.split(/\);\s*\n/)[0])
    .filter((c) => new RegExp(`^'${id}\\s`).test(c));
}

// C10 (motivo '' vs ' ') no puede existir como fila real: el CHECK de `motivo` lo impide y los
// checks NO pueden alterar tablas de producción. Se verifica el predicado directamente.
const SIN_FILA_REAL = new Set(["C10"]);

test("cada fixture de paridad tiene un chk('Cnn ...') que compara los CONTEOS pendientes/restantes literales", () => {
  for (const caso of [...COLA, ...COLA_PARTES]) {
    const lineas = chequeos(caso.id);
    assert.ok(lineas.length > 0, `falta chk('${caso.id} ...') en los checks`);
    if (SIN_FILA_REAL.has(caso.id)) continue;
    const literal = `'${caso.esperado.pendientes}/${caso.esperado.restantes}'`;
    assert.ok(
      lineas.some((l) => l.includes("pg_temp.conteo(") && l.includes(literal)),
      `${caso.id} debe comparar pg_temp.conteo(...) con ${literal}`,
    );
  }
});

test("C10: se prueba el predicado traslados_item_sin_tocar con '' y ' ' (no hay fila real posible)", () => {
  const c = chequeos("C10").join(" ");
  assert.match(c, /traslados_item_sin_tocar\(NULL, '', false\)/);
  assert.match(c, /NOT traslados_item_sin_tocar\(NULL, ' ', false\)/);
});

test("los checks NO ejecutan DDL ni locks sobre tablas existentes (se corren en producción)", () => {
  const sinCom = sinComentarios(checks);
  assert.doesNotMatch(sinCom, /\bALTER\s+TABLE\b/i);
  assert.doesNotMatch(sinCom, /\bLOCK\s+TABLE\b/i);
  assert.doesNotMatch(sinCom, /\bTRUNCATE\b/i);
  assert.doesNotMatch(sinCom, /\bDROP\b/i);
  assert.doesNotMatch(sinCom, /\bCREATE\s+(UNIQUE\s+)?INDEX\b/i);
  // Lo único que se crea son objetos temporales (se van con el ROLLBACK).
  for (const m of sinCom.matchAll(/CREATE\s+(?:TEMP\s+)?(TABLE|FUNCTION)\s+(\S+)/gi)) {
    assert.match(m[0], /TEMP\s+TABLE|pg_temp\./i, m[0]);
  }
});

test("C04b (X0 sin pendientes) afirma = 'OK', no <> 'COLA_VACIA'", () => {
  const c = chequeos("C04b").join("\n");
  assert.match(c, /= 'OK'/);
  assert.doesNotMatch(c, /<>/);
});

test("checks F1/F2: sin sesión igual a la 047, terminada -> SESION_TERMINADA, +40 sin asignación se deshace", () => {
  for (const nombre of [
    "F1a",
    "F1b",
    "F2 sin sesión y cola vacía",
    "F2 usuario terminado",
  ]) {
    assert.match(checks, new RegExp(`pg_temp\\.chk\\('${nombre}`), nombre);
  }
});

test("los checks terminan con resumen y ROLLBACK, y arrancan con BEGIN", () => {
  assert.match(checks, /^BEGIN;/m);
  assert.match(checks, /049_guardas_cola_checks RESULTADO: TODOS OK/);
  assert.match(checks.trimEnd(), /ROLLBACK;$/);
});

test("checks S1b: registrar inserta/incrementa, no escribe fuera de En_recoleccion, cascada, RLS y permisos", () => {
  for (const nombre of [
    "S1b tabla existe con RLS activa y sin policies",
    "S1b anon/authenticated sin privilegios sobre la tabla",
    "S1b service_role SELECT",
    "S1b service_role INSERT",
    "S1b service_role UPDATE",
    "S1b service_role DELETE",
    "S1b registrar inserta intentos=1",
    "S1b registrar repetido suma intentos",
    "S1b primera_at no cambia",
    "S1b registrar devuelve false y no escribe",
    "S1b motivo vacío",
    "S1b CHECK motivo",
    "S1b CHECK intentos",
    "S1b cascada",
    "S1b permisos",
    "S1b definición",
  ]) {
    assert.match(checks, new RegExp(`pg_temp\\.chk\\('${nombre}`), nombre);
  }
});

test("checks: no hay ningún marcador pendiente de la S1b", () => {
  assert.doesNotMatch(checks, /PARTE S1b[^\n]*\n--\s*Se agrega en la S1b/);
  assert.doesNotMatch(checks, /NO APLICAR/);
});
