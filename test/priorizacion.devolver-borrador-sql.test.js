import { test, mock, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/051_priorizacion_devolver_borrador.sql (devolver al Borrador, atomico).
   No ejecuta SQL: ata por texto lo que se rompe en silencio (orden de locks, regla de '' = libre,
   Borrador solo por conflicto-no-hace-nada con reintento acotado, un unico UPDATE con las MISMAS
   columnas que el camino JS, un unico DELETE del Borrador creado, grants con firma exacta, no-op
   para partes inactivas). El comportamiento real va en sql/tests/051_devolver_borrador_checks.sql.
   ============================================================================= */

const completo = readFileSync(new URL("../sql/051_priorizacion_devolver_borrador.sql", import.meta.url), "utf8");
const checks = readFileSync(new URL("../sql/tests/051_devolver_borrador_checks.sql", import.meta.url), "utf8");
const sql = sinComentariosSql(completo);
const sinChecksComentarios = sinComentariosSql(checks);

let CAMBIOS_DEVOLVER;
before(async () => {
  const mayor = Number(process.versions.node.split(".")[0]);
  const exportaciones = { supabase: { from: () => ({}), rpc: async () => ({}) } };
  mock.module("../src/config/supabase.js", mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones });
  ({ CAMBIOS_DEVOLVER } = await import("../src/models/Despacho.model.js"));
});

const NOMBRE = "traslados_devolver_a_borrador";
const norm = (t) => t.replace(/\s+/g, " ").trim();

function cuerpo() {
  const ini = sql.indexOf(`CREATE OR REPLACE FUNCTION ${NOMBRE}(`);
  assert.ok(ini >= 0, `falta CREATE OR REPLACE FUNCTION ${NOMBRE}`);
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: sql.slice(ini, a), cuerpo: sql.slice(a + 2, b) };
}

/* ── Cabecera y seguridad ────────────────────────────────────────────────── */

test("una sola funcion nueva con firma (uuid, uuid) RETURNS jsonb, SECURITY DEFINER, search_path fijo y lock_timeout 5s", () => {
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 1);
  const { cabecera } = cuerpo();
  assert.match(norm(cabecera), /\(\s*p_grupo uuid, p_parte uuid\s*\) RETURNS jsonb/);
  assert.match(cabecera, /LANGUAGE plpgsql/);
  assert.match(cabecera, /SECURITY DEFINER/);
  assert.match(cabecera, /SET search_path = public, pg_temp/);
  assert.match(cabecera, /SET lock_timeout = '5s'/);
});

test("REVOKE/GRANT con la firma exacta y a nadie mas que service_role", () => {
  assert.match(sql, /REVOKE ALL ON FUNCTION traslados_devolver_a_borrador\(uuid, uuid\)\s+FROM PUBLIC, anon, authenticated;/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION traslados_devolver_a_borrador\(uuid, uuid\)\s+TO service_role;/);
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
});

test("no modifica funciones de la 047/049/050 y los archivos de sql/ quedan en LF", () => {
  assert.doesNotMatch(sql, /CREATE OR REPLACE FUNCTION traslados_(reclamar|liberar|terminar|mover_a_continuacion|reclamar_extra|registrar_fallo_cierre|cerrar_parte_resuelta|resolucion_parte|item_sin_tocar)\(/);
  assert.equal(completo.includes("\r"), false, "sql/051 debe ser LF");
  assert.equal(checks.includes("\r"), false, "los checks deben ser LF");
});

test("el encabezado documenta: independiente de 049/050, desajustes siempre [], regla de '' y como se aplica", () => {
  assert.match(completo, /049/);
  assert.match(completo, /050/);
  assert.match(completo, /desajustes/);
  assert.match(completo, /sql\/tests\/051_devolver_borrador_checks\.sql/);
  assert.match(completo, /DROP FUNCTION IF EXISTS traslados_devolver_a_borrador\(uuid, uuid\);/);
});

/* ── Orden de locks y de efectos ─────────────────────────────────────────── */

test("lock por grupo PRIMERA sentencia y grupo NULL segunda (GX.4)", () => {
  const { cuerpo: c } = cuerpo();
  const primera = c.match(/BEGIN\s+([\s\S]*?;)/)[1].replace(/\s+/g, " ").trim();
  assert.equal(primera, "PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));");
  const segunda = c.match(/BEGIN\s+[\s\S]*?;\s+(IF[\s\S]*?END IF;)/)[1].replace(/\s+/g, " ");
  assert.match(segunda, /IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;/);
});

test("la PRIMERA fila bloqueada es la parte (FOR UPDATE) y los renglones se bloquean ORDER BY i.id ANTES del unico UPDATE", () => {
  const n = norm(cuerpo().cuerpo);
  assert.match(n, /SELECT \* INTO v_cab FROM traslados_despachos WHERE id = p_parte FOR UPDATE;/);
  const iParte = n.indexOf("FROM traslados_despachos WHERE id = p_parte FOR UPDATE");
  const iBorrador = n.indexOf("estado = 'Borrador'");
  const iItems = n.indexOf("ORDER BY i.id FOR UPDATE OF i");
  const iUpdate = n.indexOf("UPDATE traslados_items");
  assert.ok(iParte >= 0 && iParte < iBorrador, "parte antes que el Borrador");
  assert.ok(iBorrador < iItems, "Borrador antes que los renglones (advisory -> despachos -> renglones)");
  assert.ok(iItems >= 0 && iItems < iUpdate, "renglones bloqueados antes del UPDATE");
  assert.match(n, /PERFORM i\.id FROM traslados_items i WHERE i\.despacho_id = p_parte ORDER BY i\.id FOR UPDATE OF i;/);
  assert.doesNotMatch(sql, /SKIP\s+LOCKED/i);
  assert.doesNotMatch(sql, /FOR (SHARE|NO KEY UPDATE|KEY SHARE)\b/i);
});

test("errores de la parte: NO_EXISTE, OTRO_GRUPO; parte no viva o inactiva = no-op {0, null, []} (G3.7)", () => {
  const n = norm(cuerpo().cuerpo);
  assert.match(n, /IF NOT FOUND THEN RAISE EXCEPTION 'TRASLADOS_PARTE_NO_EXISTE'; END IF;/);
  assert.match(n, /IF v_cab\.grupo_id IS DISTINCT FROM p_grupo THEN RAISE EXCEPTION 'TRASLADOS_PARTE_OTRO_GRUPO'; END IF;/);
  assert.match(
    n,
    /IF COALESCE\(v_cab\.estado, ''\) NOT IN \('Creado', 'En_recoleccion'\) OR v_cab\.inactivo IS TRUE THEN RETURN v_vacio; END IF;/,
  );
  assert.match(n, /v_vacio\s+CONSTANT jsonb := '\{"movidos":0,"borrador_id":null,"desajustes":\[\]\}'::jsonb;/);
});

test("pre-conteo SIN lock de lo movible: si es 0 devuelve vacio SIN tocar ningun Borrador (G3.2, S4)", () => {
  const n = norm(cuerpo().cuerpo);
  assert.match(n, /SELECT COUNT\(\*\) INTO v_movibles FROM traslados_items i WHERE i\.despacho_id = p_parte/);
  assert.match(n, /IF v_movibles = 0 THEN RETURN v_vacio; END IF;/);
  const iConteo = n.indexOf("INTO v_movibles");
  assert.ok(iConteo < n.indexOf("estado = 'Borrador'"), "el conteo va antes de buscar o crear el Borrador");
  assert.ok(iConteo < n.indexOf("INSERT INTO traslados_despachos"));
});

test("Borrador: FOR v IN 1..3, SELECT ... FOR UPDATE, INSERT ... ON CONFLICT (origen, destino) WHERE estado = 'Borrador' DO NOTHING; agotado -> BORRADOR_NO_DISPONIBLE", () => {
  const n = norm(cuerpo().cuerpo);
  assert.match(n, /FOR v_intento IN 1\.\.3 LOOP/);
  assert.match(
    n,
    /SELECT \* INTO v_bor FROM traslados_despachos WHERE estado = 'Borrador' AND origen = v_cab\.origen AND destino = v_cab\.destino FOR UPDATE; EXIT WHEN FOUND;/,
  );
  assert.match(
    n,
    /INSERT INTO traslados_despachos \(flujo, origen, destino, criterios, admin_id, despachador_id, estado\) VALUES \(COALESCE\(v_cab\.flujo, 'llano'\), v_cab\.origen, v_cab\.destino, v_cab\.criterios, v_cab\.admin_id, NULL, 'Borrador'\) ON CONFLICT \(origen, destino\) WHERE estado = 'Borrador' DO NOTHING RETURNING \* INTO v_bor; IF FOUND THEN v_creado := true; EXIT; END IF; END LOOP;/,
  );
  assert.match(n, /IF v_bor\.id IS NULL THEN RAISE EXCEPTION 'TRASLADOS_BORRADOR_NO_DISPONIBLE'; END IF;/);
  assert.equal((n.match(/INSERT INTO traslados_despachos/g) || []).length, 1, "un solo INSERT (el Borrador)");
});

test("jamas escribe en un despacho publicado: el destino siempre es v_bor (estado Borrador) y el UPDATE de renglones no toca traslados_despachos", () => {
  const n = norm(cuerpo().cuerpo);
  assert.doesNotMatch(n, /UPDATE traslados_despachos/);
  assert.match(n, /SET despacho_id = v_bor\.id,/);
  assert.doesNotMatch(n, /estado = 'Creado'|estado = 'Pendiente_carga'|estado = 'En_recoleccion'/);
});

test("el UPDATE de renglones es UNO: SET == CAMBIOS_DEVOLVER (+ despacho_id), mismos valores, y sin cambiar nada mas (G3.4)", () => {
  const n = norm(cuerpo().cuerpo);
  assert.equal((n.match(/UPDATE traslados_items/g) || []).length, 1);
  const set = n.match(/UPDATE traslados_items i SET (.*?) WHERE i\.despacho_id = p_parte/)[1];
  const pares = set.split(",").map((x) => x.split("=").map((s) => s.trim()));
  assert.deepEqual(
    pares.map((p) => p[0]),
    ["despacho_id", ...Object.keys(CAMBIOS_DEVOLVER)],
    "mismo orden y mismas columnas que CAMBIOS_DEVOLVER",
  );
  for (const [col, valor] of pares) {
    if (col === "despacho_id") continue;
    const esperado = CAMBIOS_DEVOLVER[col] === null ? "NULL" : String(CAMBIOS_DEVOLVER[col]);
    assert.equal(valor, esperado, col);
  }
  assert.match(n, /GET DIAGNOSTICS v_movidos = ROW_COUNT;/);
});

test("X0: libre = NULLIF(asignado_a, '') IS NULL en el pre-conteo y en el UPDATE; nunca `asignado_a IS NULL` a secas", () => {
  const { cuerpo: c } = cuerpo();
  assert.match(c, /NULLIF\(i\.asignado_a, ''\) IS NULL/);
  assert.match(c, /NULLIF\(h\.asignado_a, ''\) IS NULL/);
  assert.doesNotMatch(c, /asignado_a IS (NOT )?NULL/);
  assert.ok((c.match(/NULLIF\(i\.asignado_a, ''\) IS NULL/g) || []).length >= 2, "pre-conteo y UPDATE");
});

test("unidad entera: solo se mueve una fila si TODA su unidad (despacho, codigo_item) esta libre y sin tocar (traslados_item_sin_tocar)", () => {
  const n = norm(cuerpo().cuerpo);
  const unidad =
    "AND NOT EXISTS (SELECT 1 FROM traslados_items h WHERE h.despacho_id = i.despacho_id AND h.codigo_item = i.codigo_item AND NOT (NULLIF(h.asignado_a, '') IS NULL AND traslados_item_sin_tocar(h.cantidad_despachador, h.motivo, h.agotado)))";
  const compacto = n.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
  assert.equal(compacto.split(unidad).length - 1, 2, "mismo predicado en pre-conteo y UPDATE");
});

test("si no se movio nada: borra SOLO el Borrador que esta llamada creo y devuelve vacio; si no, devuelve {movidos, borrador_id, desajustes: []}", () => {
  const n = norm(cuerpo().cuerpo);
  assert.match(n, /IF v_movidos = 0 THEN IF v_creado THEN DELETE FROM traslados_despachos WHERE id = v_bor\.id AND estado = 'Borrador'; END IF; RETURN v_vacio; END IF;/);
  assert.match(n, /RETURN jsonb_build_object\('movidos', v_movidos, 'borrador_id', v_bor\.id, 'desajustes', '\[\]'::jsonb\);/);
  const sinCascada = sql.replace(/ON DELETE CASCADE/g, "");
  assert.equal((sinCascada.match(/\bDELETE\b/g) || []).length, 1);
  assert.doesNotMatch(sql, /\bTRUNCATE\b|\bDROP\b|\bALTER\b|CREATE (UNIQUE )?INDEX|CREATE TABLE/i);
});

test("el orden completo: lock -> grupo NULL -> parte -> no-op -> pre-conteo -> Borrador -> renglones -> UPDATE -> DELETE -> RETURN", () => {
  const { cuerpo: c } = cuerpo();
  const marcas = [
    "pg_advisory_xact_lock",
    "TRASLADOS_GRUPO_REQUERIDO",
    "FOR UPDATE;",
    "TRASLADOS_PARTE_NO_EXISTE",
    "TRASLADOS_PARTE_OTRO_GRUPO",
    "RETURN v_vacio",
    "INTO v_movibles",
    "FOR v_intento IN 1..3",
    "ON CONFLICT (origen, destino)",
    "TRASLADOS_BORRADOR_NO_DISPONIBLE",
    "FOR UPDATE OF i",
    "UPDATE traslados_items",
    "GET DIAGNOSTICS",
    "DELETE FROM traslados_despachos",
    "RETURN jsonb_build_object('movidos'",
  ];
  let previo = -1;
  for (const m of marcas) {
    const i = c.indexOf(m, previo + 1);
    assert.ok(i > previo, `${m} debe aparecer, y despues de lo anterior`);
    previo = i;
  }
});

/* ── DDL: transaccion, NOTIFY, verificacion ──────────────────────────────── */

test("DDL en una transaccion con SET LOCAL lock_timeout 3s, NOTIFY al final y verificacion DESPUES del COMMIT", () => {
  assert.match(sql, /^\s*BEGIN;\s*SET LOCAL lock_timeout = '3s';/m);
  const iUltimoGrant = sql.lastIndexOf("GRANT EXECUTE ON FUNCTION");
  const iNotify = sql.indexOf("NOTIFY pgrst, 'reload schema';");
  const iCommit = sql.lastIndexOf("COMMIT;");
  assert.ok(iUltimoGrant < iNotify && iNotify < iCommit, "NOTIFY despues de los GRANT y antes del COMMIT");
  assert.equal(sql.match(/NOTIFY pgrst/g).length, 1);
  const iVerif = sql.lastIndexOf("SELECT\n");
  assert.ok(iVerif > iCommit, "el SELECT de verificacion es la ULTIMA sentencia");
  const verif = sql.slice(iVerif);
  assert.match(verif, /traslados_devolver_a_borrador/);
  assert.match(verif, /has_function_privilege\('anon'/);
});

test("guarda de instalacion: aborta con un error claro si falta traslados_item_sin_tocar (047), antes del BEGIN", () => {
  const inicio = sql.trimStart();
  assert.ok(inicio.startsWith("DO $$"), "el archivo empieza con la guarda");
  const guarda = norm(inicio.slice(0, inicio.indexOf("END $$;") + "END $$;".length));
  assert.match(guarda, /IF to_regprocedure\('public\.traslados_item_sin_tocar\(numeric, text, boolean\)'\) IS NULL THEN RAISE EXCEPTION '051 requiere la 047 \(traslados_item_sin_tocar no existe\)'; END IF;/);
  assert.ok(sql.indexOf("BEGIN;") > sql.indexOf("END $$;"));
});

test("guarda de instalacion REAL: exige tambien el indice unico parcial de Borrador (013) para no fallar en runtime con 42P10", () => {
  const inicio = sql.trimStart();
  const guarda = norm(inicio.slice(0, inicio.indexOf("END $$;") + "END $$;".length));
  assert.match(guarda, /to_regprocedure\('public\.traslados_item_sin_tocar\(numeric, text, boolean\)'\) IS NULL/);
  assert.match(guarda, /IF to_regclass\('public\.idx_despachos_borrador_unico'\) IS NULL THEN RAISE EXCEPTION '051 requiere la 013 \(idx_despachos_borrador_unico no existe\)'; END IF;/);
});

test("estado NULL de la parte es no-op (COALESCE), y el encabezado documenta el residual de finalizarBorrador", () => {
  assert.match(norm(cuerpo().cuerpo), /IF COALESCE\(v_cab\.estado, ''\) NOT IN \('Creado', 'En_recoleccion'\) OR/);
  assert.match(completo, /RESIDUAL aceptado: finalizarBorrador/);
  assert.doesNotMatch(completo, /NUNCA en un despacho publicado/);
  assert.doesNotMatch(completo, /mismo orden que la 047/);
});

test("el rollback documentado va comentado y es un solo DROP FUNCTION", () => {
  const rollback = completo.slice(completo.lastIndexOf(String.fromCharCode(10), completo.lastIndexOf("ROLLBACK")));
  assert.ok(rollback.includes("DROP FUNCTION IF EXISTS traslados_devolver_a_borrador(uuid, uuid);"));
  assert.doesNotMatch(rollback.replace(/--.*$/gm, ""), /\S/, "todo el rollback va comentado (no se corre solo)");
});

/* ── Checks (sql/tests/051) ──────────────────────────────────────────────── */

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
  assert.match(checks, /051_devolver_borrador_checks RESULTADO: TODOS OK/);
  assert.match(checks.trimEnd(), /ROLLBACK;$/);
});

test("checks: cubren S1-S8, G3.3-G3.7, errores de entrada, idempotencia, permisos y definicion", () => {
  for (const nombre of [
    "guarda 051: traslados_item_sin_tocar (047) existe",
    "guarda 051: el indice unico parcial de Borrador (013) existe",
    "S1 mueve la unidad entera al Borrador existente",
    "S1 devuelve movidos, borrador_id y desajustes []",
    "S1 campos reseteados",
    "S1 la foto del renglon se conserva",
    "S1 no crea un segundo Borrador",
    "S1 la parte conserva lo que no se movio",
    "S2 sin Borrador crea exactamente uno",
    "S2 el Borrador creado copia la ruta",
    "S3 nunca escribe en un despacho publicado",
    "S3 un Borrador finalizado ya no cuenta",
    "S4 nada que mover",
    "S4 no crea Borrador",
    "S5 renglon de un usuario activo",
    "S5 renglon tocado",
    "S5 unidad con una fila retenida",
    "S5 multi-presentacion",
    "S7 parte inactiva",
    "S7 parte Pendiente_carga",
    "S8 asignado_a vacio",
    "G3.4 los renglones movidos",
    "idempotencia",
    "PARTE_NO_EXISTE",
    "PARTE_OTRO_GRUPO",
    "GRUPO_REQUERIDO",
    "permisos",
    "definición",
  ]) {
    const literal = nombre.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(checks, new RegExp(`pg_temp\\.chk\\('${literal}`), nombre);
  }
});
