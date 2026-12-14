import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/059_reprogramar_parte.sql («Reprogramar parte», por PARTE).
   No ejecuta SQL: ata por texto lo que se rompe en silencio (orden de locks, destino, elegibilidad
   compartida, copia y no movimiento, DROP de la 058, permisos). El comportamiento real va en
   sql/tests/059_reprogramar_parte_checks.sql.
   ============================================================================= */

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");
const completo = leer("../sql/059_reprogramar_parte.sql");
const checks = leer("../sql/tests/059_reprogramar_parte_checks.sql");
const sql = sinComentariosSql(completo);
const norm = (t) => t.replace(/\s+/g, " ").trim();

const CREAR = "traslados_reprogramar_parte";
const CONTEO = "traslados_reprogramar_parte_conteo";
const FIRMAS = { [CREAR]: "uuid, text", [CONTEO]: "uuid" };

function funcion(nombre) {
  const ini = sql.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(ini >= 0, `falta CREATE OR REPLACE FUNCTION ${nombre}`);
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: sql.slice(ini, a), cuerpo: sql.slice(a + 2, b) };
}

const ELEGIBLE = [
  /d\.id = p_parte/,
  /i\.motivo = 'cerrado_sin_recolectar'/,
  /i\.reprogramado_en IS NULL/,
  /d\.estado IN \('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia'\)/,
  /d\.inactivo IS NOT TRUE/,
];

test("guarda de instalacion dentro de la transaccion: exige 058, 046, 047 y 056", () => {
  const inicio = sql.indexOf("BEGIN;");
  const guarda = sql.indexOf("DO $$");
  const primeraFuncion = sql.indexOf("CREATE OR REPLACE FUNCTION");
  assert.ok(inicio >= 0 && guarda > inicio && guarda < primeraFuncion, "BEGIN -> guarda -> funciones");
  assert.match(sql, /SET LOCAL lock_timeout = '3s';/);
  const g = norm(sql.slice(guarda, sql.indexOf("END $$;", guarda)));
  for (const n of ["058", "046", "047", "056"]) assert.match(g, new RegExp(`RAISE EXCEPTION '059 requiere la ${n}`));
});

test("retira las dos funciones por grupo de la 058 y conserva sus columnas", () => {
  assert.match(sql, /DROP FUNCTION IF EXISTS traslados_reprogramar_no_recolectado\(uuid, text\);/);
  assert.match(sql, /DROP FUNCTION IF EXISTS traslados_reprogramar_no_recolectado_conteo\(uuid\);/);
  assert.ok(sql.indexOf("DROP FUNCTION") < sql.indexOf("CREATE OR REPLACE FUNCTION"));
  assert.doesNotMatch(sql, /DROP COLUMN|ALTER TABLE/i);
});

test("las dos funciones: SECURITY DEFINER, search_path fijo y lock_timeout de 5 s", () => {
  for (const nombre of [CREAR, CONTEO]) {
    const { cabecera } = funcion(nombre);
    assert.match(cabecera, /SECURITY DEFINER/);
    assert.match(cabecera, /SET search_path = public, pg_temp/);
    assert.match(cabecera, /SET lock_timeout = '5s'/);
  }
});

test("orden de locks: grupo origen (advisory) -> fila del grupo -> parte -> destino -> renglones", () => {
  const n = norm(funcion(CREAR).cuerpo);
  const marcas = [
    "TRASLADOS_PARTE_REQUERIDA",
    "TRASLADOS_USUARIO_VACIO",
    "TRASLADOS_PARTE_NO_EXISTE",
    "TRASLADOS_PARTE_SIN_GRUPO",
    "PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || v_grupo_id));",
    "SELECT * INTO v_gsrc FROM traslados_grupos WHERE id = v_grupo_id FOR UPDATE;",
    "SELECT * INTO v_src FROM traslados_despachos WHERE id = p_parte FOR UPDATE;",
    "PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || v_gdst.id));",
    "FOR UPDATE OF i",
    "TRASLADOS_NADA_QUE_REPROGRAMAR",
    "UPDATE traslados_grupos",
    "INSERT INTO traslados_despachos",
    "INSERT INTO traslados_items",
    "UPDATE traslados_items i",
    "TRASLADOS_ESTADO_CAMBIADO",
  ];
  let previo = -1;
  for (const m of marcas) {
    const i = n.indexOf(m, previo + 1);
    assert.ok(i > previo, `${m} debe aparecer, y despues de lo anterior`);
    previo = i;
  }
  assert.equal((n.match(/pg_advisory_xact_lock/g) || []).length, 2, "solo dos locks advisory: origen y destino");
  assert.match(n, /IF v_gdst\.estado <> 'abierto' THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;/);
});

test("destino: propio si esta abierto; si no, el abierto de la ruta; si no, se reabre el propio", () => {
  const n = norm(funcion(CREAR).cuerpo);
  assert.match(n, /IF v_gsrc\.estado = 'abierto' THEN v_gdst := v_gsrc; ELSE SELECT \* INTO v_gdst FROM traslados_grupos g WHERE g\.id <> v_gsrc\.id AND g\.estado = 'abierto' AND g\.origen = v_gsrc\.origen AND g\.destino = v_gsrc\.destino; IF FOUND THEN/);
  assert.match(n, /ELSE v_gdst := v_gsrc; END IF; END IF;/);
  assert.match(n, /IF v_gdst\.estado <> 'abierto' THEN BEGIN UPDATE traslados_grupos SET estado = 'abierto', cerrado_at = NULL WHERE id = v_gdst\.id; EXCEPTION WHEN unique_violation THEN .*RAISE EXCEPTION 'TRASLADOS_GRUPO_REABRIR_CONFLICTO'; END; v_reabierto := true;/);
  // El conteo resuelve el mismo destino sin escribir.
  const c = norm(funcion(CONTEO).cuerpo);
  assert.match(c, /IF v_gsrc\.estado = 'abierto' THEN v_dest := v_gsrc\.id; ELSE SELECT g\.id INTO v_dest FROM traslados_grupos g WHERE g\.id <> v_gsrc\.id AND g\.estado = 'abierto' AND g\.origen = v_gsrc\.origen AND g\.destino = v_gsrc\.destino;/);
});

test("la elegibilidad es la misma en el conteo y en la creacion", () => {
  for (const nombre of [CREAR, CONTEO]) {
    const n = norm(funcion(nombre).cuerpo);
    for (const parte of ELEGIBLE) assert.match(n, parte, `${nombre}: falta ${parte}`);
  }
});

test("la lista POSITIVA de estados de origen es identica en TODAS las copias y excluye Rechazado", () => {
  const copias = [...sql.matchAll(/d\.estado (?:NOT )?IN \(([^)]*)\)/g)].map((m) => norm(m[0]));
  assert.ok(copias.length >= 8, `se esperaban al menos 8 copias, hay ${copias.length}`);
  assert.equal(new Set(copias).size, 1, `las copias difieren: ${[...new Set(copias)].join(" | ")}`);
  assert.doesNotMatch(copias[0], /NOT IN/);
  assert.doesNotMatch(copias[0], /Rechazado|Borrador|'Creado'|En_recoleccion/);
});

test("la parte nueva nace Creado, sin dueño, en el grupo destino, con parte_num = mayor del destino + 1 y parte_de = origen", () => {
  const n = norm(funcion(CREAR).cuerpo);
  assert.match(n, /'Creado', now\(\), now\(\), p_parte,/);
  assert.match(n, /SELECT COALESCE\(MAX\(COALESCE\(x\.parte_num, 1\)\), 1\) \+ 1 FROM traslados_despachos x WHERE x\.grupo_id = v_gdst\.id\), v_gdst\.id, btrim\(p_admin\), v_ahora \)/);
  assert.match(n, /v_src\.criterios, v_src\.admin_id, NULL,/);
});

test("copia, no movimiento: INSERT limpio; los origenes solo reciben la marca", () => {
  const n = norm(funcion(CREAR).cuerpo);
  const upd = n.slice(n.indexOf("UPDATE traslados_items i SET"));
  assert.match(upd, /^UPDATE traslados_items i SET reprogramado_en = v_nueva\.id, reprogramado_at = v_ahora FROM traslados_despachos d/);
  assert.doesNotMatch(upd.slice(0, upd.indexOf("FROM traslados_despachos d")), /despacho_id|motivo|asignado_a|cantidad/);
  const ins = n.slice(n.indexOf("INSERT INTO traslados_items ("), n.indexOf(") SELECT v_nueva.id"));
  for (const col of ["codigo_item", "descripcion", "unidad_medida", "factor", "categoria", "bucket", "clase", "cantidad_admin", "peso_unitario", "stock_destino", "sugerido"]) {
    assert.match(ins, new RegExp(`\\b${col}\\b`), `falta copiar ${col}`);
  }
  for (const col of ["motivo", "asignado_a", "asignado_at", "cantidad_despachador", "cantidad_suelta", "recolectado_por", "agotado", "siesa_omitido", "cantidad_auditor", "reprogramado_en"]) {
    assert.doesNotMatch(ins, new RegExp(`\\b${col}\\b`), `no debe copiar ${col}`);
  }
  assert.doesNotMatch(n, /UPDATE traslados_items i SET despacho_id/);
  assert.doesNotMatch(n, /DELETE FROM/);
  assert.match(n, /SUM\(e\.cantidad_admin\) OVER w AS total_admin, SUM\(e\.sugerido\) OVER w AS total_sugerido/);
  assert.match(n, /WINDOW w AS \(PARTITION BY e\.codigo_item, e\.unidad_medida, e\.factor\)/);
  assert.match(n, /IF v_creados = 0 OR v_marcados <> v_origen THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;/);
});

test("contratos de respuesta: crear y conteo", () => {
  const n = norm(funcion(CREAR).cuerpo);
  for (const k of ["despacho_id", "parte_num_bd", "grupo_destino_id", "grupo_origen_id", "mismo_grupo", "grupo_reabierto", "parte_origen_id", "parte_origen_num_bd", "renglones", "renglones_origen"]) {
    assert.match(n, new RegExp(`'${k}'`), `crear: falta ${k}`);
  }
  const { cabecera, cuerpo } = funcion(CONTEO);
  assert.match(cabecera, /\bSTABLE\b/);
  assert.doesNotMatch(cuerpo, /\b(UPDATE|INSERT|DELETE)\b/);
  assert.doesNotMatch(cuerpo, /pg_advisory_xact_lock|FOR UPDATE/);
  const c = norm(cuerpo);
  for (const k of ["parte_id", "parte_num_bd", "parte_origen_id", "grupo_origen_id", "grupo_destino_id", "mismo_grupo", "reabre_grupo", "renglones_origen", "renglones", "duplicados_en_destino", "muestra", "ya_en_destino"]) {
    assert.match(c, new RegExp(`'${k}'`), `conteo: falta ${k}`);
  }
  assert.match(c, /ORDER BY m\.codigo_item, m\.id\), '\[\]'::jsonb\)/);
  // ya_en_destino: solo partes VIVAS y activas del grupo destino.
  assert.match(c, /dx\.grupo_id = v_dest AND dx\.estado IN \('Creado', 'En_recoleccion'\) AND dx\.inactivo IS NOT TRUE AND x\.codigo_item = i\.codigo_item/);
});

test("REVOKE/GRANT con la firma exacta, solo a service_role, y recarga de PostgREST", () => {
  for (const [nombre, firma] of Object.entries(FIRMAS)) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${nombre}\\(${firma}\\)\\s+FROM PUBLIC, anon, authenticated;`));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${nombre}\\(${firma}\\)\\s+TO service_role;`));
  }
  assert.equal((sql.match(/GRANT EXECUTE/g) || []).length, 2);
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  assert.ok(sql.indexOf("NOTIFY pgrst") < sql.indexOf("COMMIT;"));
});

test("la verificacion va DESPUES del COMMIT y el encabezado documenta regla, destino, locks y parte_de", () => {
  assert.ok(sql.lastIndexOf("SELECT") > sql.indexOf("COMMIT;"));
  assert.match(completo, /sql\/tests\/059_reprogramar_parte_checks\.sql/);
  for (const t of ["REGLA DE ELEGIBILIDAD", "CERRAR GRUPO DESPUÉS", "IDS Y NÚMEROS", "GRUPO DESTINO", "ORDEN DE LOCKS", "parte_de ENTRE GRUPOS", "RE-REPROGRAMAR", "ROLLBACK \\(manual"]) {
    assert.match(completo, new RegExp(t));
  }
});

test("el SQL de pruebas manuales no ejecuta DDL ni locks y siempre termina en ROLLBACK", () => {
  const limpio = sinComentariosSql(checks);
  assert.doesNotMatch(limpio, /\b(ALTER|TRUNCATE|DROP|LOCK TABLE|CREATE INDEX)\b/i);
  assert.match(limpio, /ROLLBACK;\s*$/);
  assert.match(limpio, /RAISE EXCEPTION '059_reprogramar_parte_checks RESULTADO: TODOS OK/);
});
