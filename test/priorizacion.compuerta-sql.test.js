import { test, mock, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";
import { RESOLUCION } from "./fixtures/priorizacionParidad.js";

/* =============================================================================
   Contrato ESTATICO de sql/050_priorizacion_compuerta_cierre.sql (compuerta atomica de cierre).
   No ejecuta SQL: ata por texto lo que se rompe en silencio (guarda de instalacion, orden de los
   locks, ausencia de locks de renglones, search_path, lock_timeout, grants con firma exacta,
   regla de '' = sin dueno, estados no bloqueantes iguales a los de JS, paridad con los fixtures).
   El comportamiento real va en sql/tests/050_compuerta_cierre_checks.sql.
   ============================================================================= */

const completo = readFileSync(new URL("../sql/050_priorizacion_compuerta_cierre.sql", import.meta.url), "utf8");
const checks = readFileSync(new URL("../sql/tests/050_compuerta_cierre_checks.sql", import.meta.url), "utf8");
const sql = sinComentariosSql(completo);
const sinChecksComentarios = sinComentariosSql(checks);

let ESTADOS_NO_BLOQUEANTES;
before(async () => {
  const mayor = Number(process.versions.node.split(".")[0]);
  const exportaciones = { supabase: { from: () => ({}), rpc: async () => ({}) } };
  mock.module("../src/config/supabase.js", mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
  ({ ESTADOS_NO_BLOQUEANTES } = await import("../src/services/priorizacionResolucion.js"));
});

function cuerpo(nombre) {
  const ini = sql.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(ini >= 0, `falta CREATE OR REPLACE FUNCTION ${nombre}`);
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: sql.slice(ini, a), cuerpo: sql.slice(a + 2, b) };
}
const norm = (t) => t.replace(/\s+/g, " ").trim();

const GATE = "traslados_cerrar_parte_resuelta";
const HELPER = "traslados_resolucion_parte";
const FIRMA = "uuid, uuid";

/* ── Guarda de instalacion (M8) ──────────────────────────────────────────── */

test("M8: lo PRIMERO que ejecuta es un bloque DO que aborta si no existe traslados_cierre_fallos (la 049)", () => {
  const inicio = sql.trimStart();
  assert.ok(inicio.startsWith("DO $$"), "el archivo empieza con la guarda, antes de BEGIN y de cualquier objeto");
  const fin = inicio.indexOf("END $$;");
  const guarda = norm(inicio.slice(0, fin + "END $$;".length));
  assert.match(guarda, /IF to_regclass\('public\.traslados_cierre_fallos'\) IS NULL THEN RAISE EXCEPTION '050 requiere la 049 \(traslados_cierre_fallos no existe\)'; END IF;/);
  assert.ok(sql.indexOf("BEGIN;") > sql.indexOf("END $$;"), "la guarda va antes del BEGIN del DDL");
  assert.ok(sql.indexOf("CREATE OR REPLACE FUNCTION") > sql.indexOf("END $$;"));
});

test("el encabezado documenta que la 049 va primero, el residual G2.5 y se aplica ENTERA", () => {
  assert.match(completo, /049/);
  assert.match(completo, /residual|RESIDUAL/);
  assert.match(completo, /traslados_cierre_fallos/);
  assert.match(completo, /sql\/tests\/050_compuerta_cierre_checks\.sql/);
});

/* ── Compuerta: orden de locks y de efectos ──────────────────────────────── */

test("compuerta: lock por grupo PRIMERA sentencia y grupo NULL segunda", () => {
  const { cuerpo: c } = cuerpo(GATE);
  const primera = c.match(/BEGIN\s+([\s\S]*?;)/)[1].replace(/\s+/g, " ").trim();
  assert.equal(primera, "PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));");
  const segunda = c.match(/BEGIN\s+[\s\S]*?;\s+(IF[\s\S]*?END IF;)/)[1].replace(/\s+/g, " ");
  assert.match(segunda, /IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;/);
});

test("compuerta: la PRIMERA fila bloqueada es la de traslados_despachos (FOR UPDATE) y NO hay locks de renglones", () => {
  const { cuerpo: c } = cuerpo(GATE);
  const n = norm(c);
  assert.match(n, /SELECT \* INTO v_cab FROM traslados_despachos WHERE id = p_parte FOR UPDATE;/);
  const iUpdate = n.indexOf("FOR UPDATE");
  assert.ok(iUpdate > 0 && n.slice(0, iUpdate).includes("FROM traslados_despachos"), "el primer FOR UPDATE es sobre traslados_despachos");
  assert.equal((n.match(/FOR UPDATE/g) || []).length, 1, "un solo FOR UPDATE");
  assert.doesNotMatch(c, /FOR UPDATE OF i/i);
  assert.doesNotMatch(c, /FROM traslados_items/i, "la compuerta no toca renglones (los lee el helper, sin locks)");
  assert.doesNotMatch(sql, /FOR (SHARE|NO KEY UPDATE|KEY SHARE)\b/i);
  assert.doesNotMatch(sql, /SKIP\s+LOCKED/i);
});

test("compuerta: orden lock -> grupo NULL -> parte FOR UPDATE -> estado -> resolucion -> UPDATE -> DELETE del fallo -> RETURN", () => {
  const { cuerpo: c } = cuerpo(GATE);
  const marcas = [
    "pg_advisory_xact_lock",
    "TRASLADOS_GRUPO_REQUERIDO",
    "FOR UPDATE",
    "TRASLADOS_PARTE_NO_EXISTE",
    "TRASLADOS_ESTADO_CAMBIADO",
    "traslados_resolucion_parte(p_grupo, p_parte)",
    "TRASLADOS_PARTE_SIN_RESOLVER",
    "clock_timestamp()",
    "UPDATE traslados_despachos",
    "DELETE FROM traslados_cierre_fallos",
    "RETURN jsonb_build_object('despacho', to_jsonb(v_cab))",
  ];
  let previo = -1;
  for (const m of marcas) {
    const i = c.indexOf(m);
    assert.ok(i > previo, `${m} debe aparecer, y despues de lo anterior`);
    previo = i;
  }
});

test("compuerta: ESTADO_CAMBIADO cubre otro grupo, inactivo y estado distinto de En_recoleccion (una sola carrera)", () => {
  const n = norm(cuerpo(GATE).cuerpo);
  assert.match(
    n,
    /IF v_cab\.grupo_id IS DISTINCT FROM p_grupo OR v_cab\.inactivo IS TRUE OR v_cab\.estado <> 'En_recoleccion' THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;/,
  );
  assert.match(n, /IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;/);
  assert.match(n, /IF v_en_cola > 0 OR v_bloqueantes > 0 THEN RAISE EXCEPTION 'TRASLADOS_PARTE_SIN_RESOLVER'; END IF;/);
});

test("compuerta: el UPDATE escribe lo mismo que updateStatus (estado, updated_at, recoleccion_finalizada_at) condicionado a En_recoleccion", () => {
  const n = norm(cuerpo(GATE).cuerpo);
  assert.match(n, /v_ahora := clock_timestamp\(\);/);
  assert.match(
    n,
    /UPDATE traslados_despachos SET estado = 'Pendiente_carga', updated_at = v_ahora, recoleccion_finalizada_at = v_ahora WHERE id = p_parte AND estado = 'En_recoleccion' RETURNING \* INTO v_cab;/,
  );
  assert.match(n, /IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF; DELETE FROM traslados_cierre_fallos/);
  // No marca nada mas de la fila: el UPDATE de JS solo escribe esas tres columnas para este destino.
  const set = n.match(/UPDATE traslados_despachos SET (.*?) WHERE/)[1];
  assert.deepEqual(
    set.split(",").map((x) => x.split("=")[0].trim()),
    ["estado", "updated_at", "recoleccion_finalizada_at"],
  );
});

test("compuerta: devuelve la fila completa de la parte (to_jsonb) bajo la clave `despacho`", () => {
  assert.match(norm(cuerpo(GATE).cuerpo), /RETURN jsonb_build_object\('despacho', to_jsonb\(v_cab\)\);/);
  assert.match(cuerpo(GATE).cabecera, /RETURNS jsonb/);
});

test("DELETE solo sobre traslados_cierre_fallos; el unico UPDATE es el de traslados_despachos; ningun INSERT / DROP / TRUNCATE", () => {
  const sinCascada = sql.replace(/ON DELETE CASCADE/g, "");
  assert.equal((sinCascada.match(/\bDELETE\b/g) || []).length, 1);
  assert.match(sinCascada, /DELETE FROM traslados_cierre_fallos WHERE despacho_id = p_parte;/);
  assert.equal((sql.match(/\bUPDATE\s+\w+/gi) || []).length, 1);
  assert.doesNotMatch(sql, /\bINSERT\b|\bDROP\b|\bTRUNCATE\b|\bALTER\b|CREATE (UNIQUE )?INDEX|CREATE TABLE/i);
});

/* ── Atributos de seguridad y lock_timeout ───────────────────────────────── */

test("las DOS funciones: SECURITY DEFINER, search_path fijo y lock_timeout de funcion 5s", () => {
  for (const nombre of [GATE, HELPER]) {
    const { cabecera } = cuerpo(nombre);
    assert.match(cabecera, /SECURITY DEFINER/, nombre);
    assert.match(cabecera, /SET search_path = public, pg_temp/, nombre);
    assert.match(cabecera, /SET lock_timeout = '5s'/, nombre);
  }
});

test("helper: STABLE, RETURNS TABLE(en_cola, bloqueantes, total), solo lectura y sin lock de grupo (exento de GX.4)", () => {
  const { cabecera, cuerpo: c } = cuerpo(HELPER);
  assert.match(norm(cabecera), /\(\s*p_grupo uuid, p_parte uuid\s*\) RETURNS TABLE\(en_cola integer, bloqueantes integer, total integer\)/);
  assert.match(cabecera, /\bSTABLE\b/);
  assert.doesNotMatch(c, /pg_advisory_xact_lock|FOR UPDATE|FOR SHARE|INSERT|UPDATE |DELETE/i, "solo lee");
});

test("REVOKE/GRANT con la firma exacta de las dos funciones y a nadie mas", () => {
  for (const nombre of [GATE, HELPER]) {
    assert.match(
      sql,
      new RegExp(`REVOKE ALL ON FUNCTION ${nombre}\\(${FIRMA}\\)\\s+FROM PUBLIC, anon, authenticated;`),
      `REVOKE ${nombre}`,
    );
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${nombre}\\(${FIRMA}\\)\\s+TO service_role;`), `GRANT ${nombre}`);
  }
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
});

/* ── Resolucion: paridad con calcularResolucion ──────────────────────────── */

test("helper: '' es sin dueno (NULLIF(i.asignado_a, '')) y nunca `asignado_a IS NULL` a secas (X0)", () => {
  const { cuerpo: c } = cuerpo(HELPER);
  assert.match(c, /NULLIF\(i\.asignado_a, ''\)/);
  assert.doesNotMatch(c, /asignado_a IS (NOT )?NULL/);
});

test("helper: el literal de estados no bloqueantes es EXACTAMENTE ESTADOS_NO_BLOQUEANTES de JS", () => {
  const { cuerpo: c } = cuerpo(HELPER);
  const m = norm(c).match(/NOT IN \(([^)]*)\)/);
  assert.ok(m, "falta NOT IN (...)");
  const estados = m[1].split(",").map((x) => x.trim().replace(/^'|'$/g, ""));
  assert.deepEqual(estados.sort(), [...ESTADOS_NO_BLOQUEANTES].sort());
  assert.match(norm(c), /NOT IN \('terminada', 'liberada'\)/);
});

test("helper: ultima sesion por usuario normalizado con el mismo desempate que JS (abierta_at DESC, cerrada_at DESC NULLS FIRST)", () => {
  const n = norm(cuerpo(HELPER).cuerpo);
  assert.match(n, /DISTINCT ON \(clave\)/);
  assert.match(n, /ORDER BY clave, abierta_at DESC, cerrada_at DESC NULLS FIRST/);
  assert.match(n, /s\.grupo_id = p_grupo/);
});

test("helper: el usuario se normaliza como trim().toLowerCase() de JS ([[:space:]], no btrim) y un dueno sin sesion bloquea", () => {
  const { cuerpo: c } = cuerpo(HELPER);
  assert.match(c, /\[\[:space:\]\]/);
  assert.doesNotMatch(c, /btrim/);
  assert.match(norm(c), /COALESCE\(u\.estado, ''\) NOT IN/, "sin sesion conocida = bloquea");
  assert.match(c, /traslados_item_sin_tocar\(/);
  assert.doesNotMatch(c, /d\.estado|inactivo/, "el helper evalua UNA parte, el estado lo valida la compuerta");
});

/* ── DDL: transaccion, NOTIFY, verificacion ──────────────────────────────── */

test("DDL en una transaccion con SET LOCAL lock_timeout 3s, NOTIFY al final y verificacion DESPUES del COMMIT", () => {
  assert.match(sql, /^\s*BEGIN;\s*SET LOCAL lock_timeout = '3s';/m);
  assert.doesNotMatch(sql, /RESET lock_timeout/);
  const iUltimoGrant = sql.lastIndexOf("GRANT EXECUTE ON FUNCTION");
  const iNotify = sql.indexOf("NOTIFY pgrst, 'reload schema';");
  const iCommit = sql.lastIndexOf("COMMIT;");
  assert.ok(iUltimoGrant < iNotify && iNotify < iCommit, "NOTIFY despues de los GRANT y antes del COMMIT");
  assert.equal(sql.match(/NOTIFY pgrst/g).length, 1);
  assert.equal(sql.slice(iNotify + "NOTIFY pgrst, 'reload schema';".length, iCommit).trim(), "");
  const iVerif = sql.lastIndexOf("SELECT\n");
  assert.ok(iVerif > iCommit, "el SELECT de verificacion es la ULTIMA sentencia");
  const verif = sql.slice(iVerif);
  assert.match(verif, /traslados_cerrar_parte_resuelta/);
  assert.match(verif, /traslados_resolucion_parte/);
  assert.match(verif, /has_function_privilege\('anon'/);
});

test("el rollback documentado borra la compuerta ANTES que el helper y no toca la tabla de la 049", () => {
  const rollback = completo.slice(completo.lastIndexOf(String.fromCharCode(10), completo.lastIndexOf("ROLLBACK")));
  const iGate = rollback.indexOf("DROP FUNCTION IF EXISTS traslados_cerrar_parte_resuelta(uuid, uuid);");
  const iHelper = rollback.indexOf("DROP FUNCTION IF EXISTS traslados_resolucion_parte(uuid, uuid);");
  assert.ok(iGate >= 0 && iHelper > iGate);
  assert.doesNotMatch(rollback.replace(/--.*$/gm, ""), /\S/, "todo el rollback va comentado (no se corre solo)");
});

test("no modifica funciones de la 047/049 y los archivos de sql/ quedan en LF", () => {
  assert.doesNotMatch(sql, /CREATE OR REPLACE FUNCTION traslados_(reclamar|liberar|terminar|mover_a_continuacion|reclamar_extra|registrar_fallo_cierre)\(/);
  assert.equal(completo.includes("\r"), false, "sql/050 debe ser LF");
  assert.equal(checks.includes("\r"), false, "los checks deben ser LF");
});

/* ── Checks (sql/tests/050) ──────────────────────────────────────────────── */

/** Sentencias `PERFORM pg_temp.chk('Rnn ...', ...)` de un fixture (sin comentarios). */
function chequeos(id) {
  return sinChecksComentarios
    .split("PERFORM pg_temp.chk(")
    .slice(1)
    .map((c) => c.split(/\);\s*\n/)[0])
    .filter((c) => new RegExp(`^'${id}\\s`).test(c));
}

const SIN_FILA_REAL = new Set(RESOLUCION.filter((c) => c.sinFilaReal).map((c) => c.id));

test("cada fixture R* tiene un chk('Rnn ...') con el veredicto literal 'en_cola/bloqueantes' del fixture", () => {
  for (const caso of RESOLUCION) {
    const lineas = chequeos(caso.id);
    assert.ok(lineas.length > 0, `falta chk('${caso.id} ...') en los checks`);
    if (SIN_FILA_REAL.has(caso.id)) continue;
    const literal = `'${caso.esperado.en_cola}/${caso.esperado.bloqueantes}'`;
    assert.ok(
      lineas.some((l) => l.includes("pg_temp.resol(") && l.includes(literal)),
      `${caso.id} debe comparar pg_temp.resol(...) con ${literal}`,
    );
  }
});

test("cada fixture R* con fila real tambien verifica el VEREDICTO DE LA COMPUERTA (OK / PARTE_SIN_RESOLVER)", () => {
  for (const caso of RESOLUCION) {
    if (SIN_FILA_REAL.has(caso.id)) continue;
    const esperado = caso.esperado.resuelta ? "OK" : "PARTE_SIN_RESOLVER";
    const todas = chequeos(`${caso.id}`).join("\n");
    assert.match(todas, new RegExp(`pg_temp\\.cierre\\([^)]*\\) = '${esperado}'`), `${caso.id}: compuerta = ${esperado}`);
  }
});

test("R14/R15 (sin fila real posible): se prueba el predicado traslados_item_sin_tocar con '' y ' '", () => {
  const c = chequeos("R14").join(" ") + " " + chequeos("R15").join(" ");
  assert.match(c, /traslados_item_sin_tocar\(NULL, '', false\)/);
  assert.match(c, /NOT traslados_item_sin_tocar\(NULL, ' ', false\)/);
});

test("los checks NO ejecutan DDL ni locks sobre tablas existentes (se corren en produccion)", () => {
  assert.doesNotMatch(sinChecksComentarios, /\bALTER\s+TABLE\b/i);
  assert.doesNotMatch(sinChecksComentarios, /\bLOCK\s+TABLE\b/i);
  assert.doesNotMatch(sinChecksComentarios, /\bTRUNCATE\b/i);
  assert.doesNotMatch(sinChecksComentarios, /\bDROP\b/i);
  assert.doesNotMatch(sinChecksComentarios, /\bCREATE\s+(UNIQUE\s+)?INDEX\b/i);
  for (const m of sinChecksComentarios.matchAll(/CREATE\s+(?:TEMP\s+)?(TABLE|FUNCTION)\s+(\S+)/gi)) {
    assert.match(m[0], /TEMP\s+TABLE|pg_temp\./i, m[0]);
  }
});

test("los checks terminan con resumen y ROLLBACK, y arrancan con BEGIN", () => {
  assert.match(checks, /^BEGIN;/m);
  assert.match(checks, /050_compuerta_cierre_checks RESULTADO: TODOS OK/);
  assert.match(checks.trimEnd(), /ROLLBACK;$/);
});

test("checks: guarda de la 049, cierre feliz, fallo borrado, llaves de la fila, bloqueantes, ESTADO_CAMBIADO, PARTE_NO_EXISTE y permisos", () => {
  for (const nombre of [
    "guarda 050",
    "S1 compuerta cierra la parte resuelta",
    "S1 recoleccion_finalizada_at",
    "S1 la compuerta borra el registro de fallo",
    "S1 la fila devuelta tiene las mismas llaves",
    "S2 dueno activo bloquea",
    "S2 el estado no cambia",
    "S3 la cola con filas",
    "S4 parte no En_recoleccion",
    "S4 parte inactiva",
    "S5 parte de otro grupo",
    "S6 dueno liberada",
    "S7 sin dueno",
    "PARTE_NO_EXISTE",
    "GRUPO_REQUERIDO",
    "S12 terminar entre evaluaciones",
    "permisos",
    "definición",
  ]) {
    assert.match(checks, new RegExp(`pg_temp\\.chk\\('${nombre}`), nombre);
  }
});
