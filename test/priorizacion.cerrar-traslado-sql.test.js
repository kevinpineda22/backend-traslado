import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/056_cerrar_traslado_sin_recolectar.sql (Cerrar traslado del despachador).
   No ejecuta SQL: ata por texto lo que se rompe en silencio (lock primero, permisos, CHECK de
   motivos, predicado de sin tocar, ramas de cierre / congelamiento, guarda de reactivacion).
   El comportamiento real va en sql/tests/056_cerrar_traslado_checks.sql.
   ============================================================================= */

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");
const completo = leer("../sql/056_cerrar_traslado_sin_recolectar.sql");
const checks = leer("../sql/tests/056_cerrar_traslado_checks.sql");
const sql = sinComentariosSql(completo);
const norm = (t) => t.replace(/\s+/g, " ").trim();

const CERRAR = "traslados_cerrar_traslado";
const CONTEO = "traslados_cerrar_traslado_conteo";
const REACTIVAR = "traslados_reactivar_parte_cerrada";
const FIRMAS = {
  [CERRAR]: "uuid, uuid, text",
  [CONTEO]: "uuid, uuid",
  [REACTIVAR]: "uuid, uuid, text",
};

function funcion(nombre) {
  const ini = sql.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(ini >= 0, `falta CREATE OR REPLACE FUNCTION ${nombre}`);
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: sql.slice(ini, a), cuerpo: sql.slice(a + 2, b) };
}

/** Los motivos que ya existian antes de la 056 (004/031/040). */
const MOTIVOS_PREVIOS = ["sin_stock", "surtido_parcial", "inventario_inflado", "corta_fecha_vencido", "en_custodia"];

test("guarda de instalacion dentro de la transaccion: exige 047, 050 y 055", () => {
  const inicio = sql.indexOf("BEGIN;");
  const guarda = sql.indexOf("DO $$");
  const primeraFuncion = sql.indexOf("CREATE OR REPLACE FUNCTION");
  assert.ok(inicio >= 0 && guarda > inicio && guarda < primeraFuncion, "BEGIN -> guarda -> funciones");
  assert.match(sql, /SET LOCAL lock_timeout = '3s';/);
  const g = norm(sql.slice(guarda, sql.indexOf("END $$;", guarda)));
  assert.match(g, /traslados_item_sin_tocar\(numeric, text, boolean\)/);
  assert.match(g, /RAISE EXCEPTION '056 requiere la 047/);
  assert.match(g, /traslados_cerrar_parte_resuelta\(uuid, uuid\)/);
  assert.match(g, /RAISE EXCEPTION '056 requiere la 050/);
  assert.match(g, /traslados_reclamar\(uuid, text, integer, integer, boolean\)/);
  assert.match(g, /v_sin_tocar/);
  assert.match(g, /RAISE EXCEPTION '056 requiere la 055/);
});

test("el CHECK de motivos conserva TODOS los anteriores y agrega cerrado_sin_recolectar", () => {
  const m = norm(sql).match(/ADD CONSTRAINT chk_items_motivo CHECK \( motivo IS NULL OR motivo IN \(([^)]*)\) \);/);
  assert.ok(m, "falta la definicion del CHECK chk_items_motivo");
  const valores = [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  for (const previo of MOTIVOS_PREVIOS) assert.ok(valores.includes(previo), `se perdio ${previo}`);
  assert.ok(valores.includes("cerrado_sin_recolectar"));
  assert.equal(valores.length, MOTIVOS_PREVIOS.length + 1);
  assert.match(sql, /DROP CONSTRAINT IF EXISTS chk_items_motivo;/);
});

test("el CHECK previo de la 040 sigue siendo la base: sus valores estan incluidos", () => {
  const previo = norm(leer("../sql/040_motivo_en_custodia.sql")).match(/chk_items_motivo CHECK \( motivo IS NULL OR motivo IN \(([^)]*)\)/);
  assert.ok(previo);
  const valores040 = [...previo[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
  assert.deepEqual(valores040, MOTIVOS_PREVIOS);
});

test("columnas marcadoras nullable e idempotentes", () => {
  const n = norm(sql);
  assert.match(n, /ALTER TABLE traslados_despachos ADD COLUMN IF NOT EXISTS cerrado_sin_recolectar_por text, ADD COLUMN IF NOT EXISTS cerrado_sin_recolectar_at timestamptz;/);
  assert.doesNotMatch(sql, /cerrado_sin_recolectar_(por|at)\s+\w+\s+NOT NULL/i);
});

for (const nombre of [CERRAR, REACTIVAR]) {
  test(`${nombre}: el lock por grupo es la PRIMERA sentencia (el mismo de la 047)`, () => {
    const { cuerpo } = funcion(nombre);
    const primera = cuerpo.match(/BEGIN\s+([\s\S]*?;)/)[1].replace(/\s+/g, " ").trim();
    assert.equal(primera, "PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));");
  });
}

test("la parte se bloquea FOR UPDATE despues del lock del grupo y no se bloquean renglones", () => {
  for (const nombre of [CERRAR, REACTIVAR]) {
    const n = norm(funcion(nombre).cuerpo);
    assert.match(n, /SELECT \* INTO v_cab FROM traslados_despachos WHERE id = p_parte FOR UPDATE;/);
    assert.ok(n.indexOf("pg_advisory_xact_lock") < n.indexOf("FOR UPDATE"));
    assert.equal((n.match(/FOR UPDATE/g) || []).length, 1);
    assert.doesNotMatch(n, /FOR UPDATE OF/i);
  }
  assert.doesNotMatch(sql, /SKIP\s+LOCKED/i);
});

test("las tres funciones: SECURITY DEFINER, search_path fijo y lock_timeout de 5 s", () => {
  for (const nombre of [CERRAR, CONTEO, REACTIVAR]) {
    const { cabecera } = funcion(nombre);
    assert.match(cabecera, /SECURITY DEFINER/);
    assert.match(cabecera, /SET search_path = public, pg_temp/);
    assert.match(cabecera, /SET lock_timeout = '5s'/);
  }
});

test("el conteo es STABLE y de solo lectura (sin lock ni escrituras)", () => {
  const { cabecera, cuerpo } = funcion(CONTEO);
  assert.match(cabecera, /\bSTABLE\b/);
  assert.doesNotMatch(cuerpo, /\b(UPDATE|INSERT|DELETE)\b/);
  assert.doesNotMatch(cuerpo, /pg_advisory_xact_lock/);
  assert.doesNotMatch(cuerpo, /FOR UPDATE/);
});

test("cerrar: valida usuario, grupo abierto, pertenencia y estado antes de escribir", () => {
  const n = norm(funcion(CERRAR).cuerpo);
  const marcas = [
    "pg_advisory_xact_lock",
    "TRASLADOS_GRUPO_REQUERIDO",
    "TRASLADOS_USUARIO_VACIO",
    "TRASLADOS_GRUPO_NO_EXISTE",
    "TRASLADOS_GRUPO_CERRADO",
    "FOR UPDATE",
    "TRASLADOS_PARTE_NO_EXISTE",
    "TRASLADOS_PARTE_OTRO_GRUPO",
    "TRASLADOS_PARTE_NO_CERRABLE",
    "UPDATE traslados_items",
  ];
  let previo = -1;
  for (const m of marcas) {
    const i = n.indexOf(m);
    assert.ok(i > previo, `${m} debe aparecer, y despues de lo anterior`);
    previo = i;
  }
  assert.match(n, /v_cab\.inactivo IS TRUE OR v_cab\.estado NOT IN \('Creado', 'En_recoleccion'\)/);
  assert.match(n, /IF v_grupo\.estado <> 'abierto' THEN/);
});

test("cerrar: el marcado usa traslados_item_sin_tocar y el motivo nuevo (no toca lo contado)", () => {
  const n = norm(funcion(CERRAR).cuerpo);
  assert.match(
    n,
    /UPDATE traslados_items SET motivo = 'cerrado_sin_recolectar' WHERE despacho_id = p_parte AND traslados_item_sin_tocar\(cantidad_despachador, motivo, agotado\);/,
  );
  // Los recolectados se cuentan DESPUES de marcar y sin contar los recien marcados.
  assert.ok(n.indexOf("UPDATE traslados_items") < n.indexOf("SELECT COUNT(*) INTO v_recolectados"));
  assert.match(n, /NOT traslados_item_sin_tocar\(i\.cantidad_despachador, i\.motivo, i\.agotado\) AND i\.motivo IS DISTINCT FROM 'cerrado_sin_recolectar'/);
});

test("cerrar: activos_afectados usa la ultima sesion (abierta_at DESC, cerrada_at DESC NULLS FIRST) 'activa'", () => {
  const n = norm(funcion(CERRAR).cuerpo);
  assert.match(n, /ORDER BY s\.abierta_at DESC, s\.cerrada_at DESC NULLS FIRST LIMIT 1\) = 'activa'/);
  assert.match(n, /traslados_item_sin_tocar\(i\.cantidad_despachador, i\.motivo, i\.agotado\)/);
  assert.ok(n.indexOf("'activa'") < n.indexOf("UPDATE traslados_items"), "los activos se calculan antes de marcar");
});

test("cerrar: con recolectados cierra como la 050 (mismo reloj) y borra el fallo de cierre", () => {
  const n = norm(funcion(CERRAR).cuerpo);
  assert.match(n, /IF v_recolectados > 0 THEN/);
  assert.match(n, /v_ahora := clock_timestamp\(\);/);
  assert.match(n, /SET estado = 'Pendiente_carga', updated_at = v_ahora, recoleccion_finalizada_at = v_ahora, cerrado_sin_recolectar_por = btrim\(p_usuario\), cerrado_sin_recolectar_at = v_ahora WHERE id = p_parte AND estado IN \('Creado', 'En_recoleccion'\)/);
  assert.match(n, /DELETE FROM traslados_cierre_fallos WHERE despacho_id = p_parte;/);
});

test("cerrar: sin recolectados congela (inactivo) y NUNCA pasa a Pendiente_carga", () => {
  const n = norm(funcion(CERRAR).cuerpo);
  const rama = n.slice(n.indexOf("ELSE", n.indexOf("IF v_recolectados > 0 THEN")));
  assert.match(rama, /SET inactivo = true, inactivo_at = v_ahora, inactivo_motivo = 'Cerrado sin recolectar por ' \|\| btrim\(p_usuario\)/);
  assert.match(rama, /cerrado_sin_recolectar_por = btrim\(p_usuario\)/);
  assert.doesNotMatch(rama, /Pendiente_carga/);
  assert.doesNotMatch(rama, /\bestado\s*=/, "la rama de congelamiento no cambia el estado");
  assert.doesNotMatch(rama, /recoleccion_finalizada_at/);
});

test("cerrar devuelve las llaves del contrato", () => {
  const n = norm(funcion(CERRAR).cuerpo);
  for (const k of ["parte_id", "estado", "inactivo", "recolectados", "marcados", "activos_afectados"]) {
    assert.match(n, new RegExp(`'${k}'`), `falta la llave ${k}`);
  }
});

test("reactivar: solo lo que esta funcion congelo (inactiva + marcador + sin recolectados)", () => {
  const n = norm(funcion(REACTIVAR).cuerpo);
  assert.match(n, /v_cab\.inactivo IS NOT TRUE OR v_cab\.cerrado_sin_recolectar_por IS NULL OR v_cab\.estado NOT IN \('Creado', 'En_recoleccion'\) THEN RAISE EXCEPTION 'TRASLADOS_NO_REACTIVABLE'/);
  assert.match(n, /IF EXISTS \(SELECT 1 FROM traslados_items i WHERE i\.despacho_id = p_parte AND NOT traslados_item_sin_tocar\(i\.cantidad_despachador, i\.motivo, i\.agotado\) AND i\.motivo IS DISTINCT FROM 'cerrado_sin_recolectar'\) THEN RAISE EXCEPTION 'TRASLADOS_NO_REACTIVABLE';/);
  // La guarda va antes de cualquier escritura.
  assert.ok(n.indexOf("TRASLADOS_NO_REACTIVABLE") < n.indexOf("UPDATE traslados_items"));
});

test("reactivar: devuelve los renglones a la cola y limpia los marcadores de la parte", () => {
  const n = norm(funcion(REACTIVAR).cuerpo);
  assert.match(
    n,
    /UPDATE traslados_items SET motivo = NULL, motivo_nota = NULL, cantidad_despachador = NULL, agotado = false, asignado_a = NULL, asignado_at = NULL, recolectado_por = NULL WHERE despacho_id = p_parte AND motivo = 'cerrado_sin_recolectar';/,
  );
  assert.match(
    n,
    /SET inactivo = false, inactivo_at = NULL, inactivo_motivo = NULL, cerrado_sin_recolectar_por = NULL, cerrado_sin_recolectar_at = NULL, disponible_at = now\(\)/,
  );
});

test("REVOKE/GRANT con la firma exacta, solo a service_role, y recarga de PostgREST", () => {
  for (const [nombre, firma] of Object.entries(FIRMAS)) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${nombre}\\(${firma}\\)\\s+FROM PUBLIC, anon, authenticated;`));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${nombre}\\(${firma}\\)\\s+TO service_role;`));
  }
  assert.equal((sql.match(/GRANT EXECUTE/g) || []).length, 3);
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  assert.ok(sql.indexOf("NOTIFY pgrst") < sql.indexOf("COMMIT;"));
});

test("la verificacion va DESPUES del COMMIT y el encabezado documenta aplicacion y rollback", () => {
  assert.ok(sql.lastIndexOf("SELECT") > sql.indexOf("COMMIT;"));
  assert.match(completo, /sql\/tests\/056_cerrar_traslado_checks\.sql/);
  assert.match(completo, /ROLLBACK \(manual/);
  assert.match(completo, /047.*050.*055/s);
});

test("el SQL de pruebas manuales no ejecuta DDL ni locks y siempre termina en ROLLBACK", () => {
  const limpio = sinComentariosSql(checks);
  assert.doesNotMatch(limpio, /\b(ALTER|TRUNCATE|DROP|LOCK TABLE|CREATE INDEX)\b/i);
  assert.match(limpio, /ROLLBACK;\s*$/);
  assert.match(limpio, /RAISE EXCEPTION '056_cerrar_traslado_checks RESULTADO: TODOS OK/);
});
