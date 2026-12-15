import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/060_cerrar_reprogramar_despacho.sql («Cerrar traslado» y «Crear traslado con
   lo no recolectado» de un despacho SUELTO). No ejecuta SQL: ata por texto lo que se rompe en silencio
   (guardas, locks, elegibilidad compartida con la 059, copia y no movimiento, transicion como la 056,
   permisos). El comportamiento real va en sql/tests/060_cerrar_reprogramar_despacho_checks.sql.
   ============================================================================= */

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");
const completo = leer("../sql/060_cerrar_reprogramar_despacho.sql");
const checks = leer("../sql/tests/060_cerrar_reprogramar_despacho_checks.sql");
const sql = sinComentariosSql(completo);
const norm = (t) => t.replace(/\s+/g, " ").trim();

const CERRAR = "traslados_cerrar_despacho";
const CERRAR_CONTEO = "traslados_cerrar_despacho_conteo";
const CREAR = "traslados_reprogramar_despacho";
const CREAR_CONTEO = "traslados_reprogramar_despacho_conteo";
const FIRMAS = { [CERRAR]: "uuid, text", [CERRAR_CONTEO]: "uuid", [CREAR]: "uuid, text", [CREAR_CONTEO]: "uuid" };

function funcion(nombre) {
  const ini = sql.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(ini >= 0, `falta CREATE OR REPLACE FUNCTION ${nombre}`);
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: sql.slice(ini, a), cuerpo: sql.slice(a + 2, b) };
}

const ELEGIBLE = [
  /d\.id = p_despacho/,
  /i\.motivo = 'cerrado_sin_recolectar'/,
  /i\.reprogramado_en IS NULL/,
  /d\.estado IN \('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia'\)/,
  /d\.inactivo IS NOT TRUE/,
];

test("guarda de instalacion dentro de la transaccion: exige 059, 047 y 056 y no redefine columnas", () => {
  const inicio = sql.indexOf("BEGIN;");
  const guarda = sql.indexOf("DO $$");
  const primeraFuncion = sql.indexOf("CREATE OR REPLACE FUNCTION");
  assert.ok(inicio >= 0 && guarda > inicio && guarda < primeraFuncion, "BEGIN -> guarda -> funciones");
  assert.match(sql, /SET LOCAL lock_timeout = '3s';/);
  const g = norm(sql.slice(guarda, sql.indexOf("END $$;", guarda)));
  for (const n of ["059", "047", "056"]) assert.match(g, new RegExp(`RAISE EXCEPTION '060 requiere la ${n}`));
  assert.doesNotMatch(sql, /ALTER TABLE|ADD COLUMN|DROP COLUMN|DROP FUNCTION IF EXISTS traslados_(cerrar|reprogramar)_(traslado|parte)/i);
});

test("las cuatro funciones: SECURITY DEFINER, search_path fijo y lock_timeout de 5 s", () => {
  for (const nombre of [CERRAR, CERRAR_CONTEO, CREAR, CREAR_CONTEO]) {
    const { cabecera } = funcion(nombre);
    assert.match(cabecera, /SECURITY DEFINER/);
    assert.match(cabecera, /SET search_path = public, pg_temp/);
    assert.match(cabecera, /SET lock_timeout = '5s'/);
  }
});

test("solo despachos SUELTOS: cada funcion rechaza grupo_id con PARTE_EN_GRUPO", () => {
  for (const nombre of [CERRAR, CERRAR_CONTEO, CREAR, CREAR_CONTEO]) {
    const n = norm(funcion(nombre).cuerpo);
    assert.match(n, /IF v_(cab|src)\.grupo_id IS NOT NULL THEN RAISE EXCEPTION 'TRASLADOS_PARTE_EN_GRUPO'; END IF;/, nombre);
    assert.match(n, /TRASLADOS_DESPACHO_NO_EXISTE/);
    assert.match(n, /TRASLADOS_DESPACHO_REQUERIDO/);
  }
});

test("cerrar: validaciones -> lock advisory del despacho -> fila FOR UPDATE -> guardas -> marcado -> transicion", () => {
  const n = norm(funcion(CERRAR).cuerpo);
  const marcas = [
    "TRASLADOS_DESPACHO_REQUERIDO",
    "TRASLADOS_USUARIO_VACIO",
    "PERFORM pg_advisory_xact_lock(hashtext('traslados_despacho:' || p_despacho));",
    "SELECT * INTO v_cab FROM traslados_despachos WHERE id = p_despacho FOR UPDATE;",
    "TRASLADOS_DESPACHO_NO_EXISTE",
    "TRASLADOS_PARTE_EN_GRUPO",
    "TRASLADOS_ESTADO_NO_CERRABLE",
    "TRASLADOS_NADA_RECOLECTADO",
    "UPDATE traslados_items",
    "UPDATE traslados_despachos",
    "TRASLADOS_ESTADO_CAMBIADO",
  ];
  let previo = -1;
  for (const m of marcas) {
    const i = n.indexOf(m, previo + 1);
    assert.ok(i > previo, `${m} debe aparecer, y despues de lo anterior`);
    previo = i;
  }
  assert.match(n, /IF v_cab\.inactivo IS TRUE OR v_cab\.estado <> 'En_recoleccion' THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_NO_CERRABLE'; END IF;/);
});

test("cerrar: marca lo sin tocar con el predicado de la 047 y cantidad 0 sin pisar lo registrado", () => {
  const n = norm(funcion(CERRAR).cuerpo);
  assert.match(
    n,
    /UPDATE traslados_items SET motivo = 'cerrado_sin_recolectar', cantidad_despachador = COALESCE\(cantidad_despachador, 0\) WHERE despacho_id = p_despacho AND traslados_item_sin_tocar\(cantidad_despachador, motivo, agotado\);/,
  );
  // Recolectado = algo fisico que cargar: cantidad_despachador > 0. Un motivo / agotado manual NO cuenta.
  assert.match(n, /SELECT COUNT\(\*\) INTO v_recolectados FROM traslados_items i WHERE i\.despacho_id = p_despacho AND COALESCE\(i\.cantidad_despachador, 0\) > 0;/);
  assert.equal((n.match(/COALESCE\(i\.cantidad_despachador, 0\) > 0/g) || []).length, 2, "antes y despues de marcar");
  assert.match(norm(funcion(CERRAR_CONTEO).cuerpo), /COUNT\(\*\) FILTER \(WHERE COALESCE\(i\.cantidad_despachador, 0\) > 0\)/);
});

test("cerrar: la transicion a Pendiente_carga es el UPDATE de la 056 (mismo clock_timestamp, quien y cuando)", () => {
  const n = norm(funcion(CERRAR).cuerpo);
  assert.match(n, /v_ahora := clock_timestamp\(\);/);
  assert.match(
    n,
    /UPDATE traslados_despachos SET estado = 'Pendiente_carga', updated_at = v_ahora, recoleccion_finalizada_at = v_ahora, cerrado_sin_recolectar_por = btrim\(p_admin\), cerrado_sin_recolectar_at = v_ahora WHERE id = p_despacho AND grupo_id IS NULL AND estado = 'En_recoleccion' AND inactivo IS NOT TRUE RETURNING \* INTO v_cab;/,
  );
});

test("cerrar: sin nada recolectado NO congela ni marca (desvio documentado de la 056)", () => {
  const n = norm(funcion(CERRAR).cuerpo);
  assert.doesNotMatch(n, /inactivo = true|inactivo_at|inactivo_motivo/);
  // El rechazo por falta de registrados va ANTES del primer UPDATE.
  assert.ok(n.indexOf("TRASLADOS_NADA_RECOLECTADO") < n.indexOf("UPDATE traslados_items"));
  assert.match(completo, /DESVÍO INTENCIONAL RESPECTO DE LA 056/);
});

test("conteo de cerrar: STABLE, solo lectura, con elegible / razon / cierra", () => {
  const { cabecera, cuerpo } = funcion(CERRAR_CONTEO);
  assert.match(cabecera, /\bSTABLE\b/);
  assert.doesNotMatch(cuerpo, /\b(UPDATE|INSERT|DELETE)\b/);
  assert.doesNotMatch(cuerpo, /pg_advisory_xact_lock|FOR UPDATE/);
  const c = norm(cuerpo);
  for (const k of ["despacho_id", "estado", "flujo", "inactivo", "total", "recolectados", "marcados", "elegible", "razon", "cierra"]) {
    assert.match(c, new RegExp(`'${k}'`), `conteo: falta ${k}`);
  }
  assert.match(c, /v_cab\.inactivo IS TRUE OR v_cab\.estado <> 'En_recoleccion' THEN v_razon := 'ESTADO_NO_CERRABLE'; ELSIF v_recolectados = 0 THEN v_razon := 'NADA_RECOLECTADO';/);
});

test("reprogramar: lock advisory del mismo despacho que cerrar -> fila -> renglones por id -> NADA_QUE_REPROGRAMAR -> insert -> marca", () => {
  const n = norm(funcion(CREAR).cuerpo);
  const marcas = [
    "TRASLADOS_DESPACHO_REQUERIDO",
    "TRASLADOS_USUARIO_VACIO",
    "PERFORM pg_advisory_xact_lock(hashtext('traslados_despacho:' || p_despacho));",
    "SELECT * INTO v_src FROM traslados_despachos WHERE id = p_despacho FOR UPDATE;",
    "TRASLADOS_PARTE_EN_GRUPO",
    "FOR UPDATE OF i",
    "TRASLADOS_NADA_QUE_REPROGRAMAR",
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
  assert.equal((n.match(/pg_advisory_xact_lock/g) || []).length, 1, "un solo lock advisory");
});

test("la elegibilidad es la misma en el conteo y en la creacion", () => {
  for (const nombre of [CREAR, CREAR_CONTEO]) {
    const n = norm(funcion(nombre).cuerpo);
    for (const parte of ELEGIBLE) assert.match(n, parte, `${nombre}: falta ${parte}`);
  }
});

test("la lista POSITIVA de estados de origen es identica en TODAS las copias, excluye Rechazado y coincide con la 059", () => {
  const copias = [...sql.matchAll(/d\.estado (?:NOT )?IN \(([^)]*)\)/g)].map((m) => norm(m[0]));
  assert.ok(copias.length >= 6, `se esperaban al menos 6 copias, hay ${copias.length}`);
  assert.equal(new Set(copias).size, 1, `las copias difieren: ${[...new Set(copias)].join(" | ")}`);
  assert.doesNotMatch(copias[0], /NOT IN/);
  assert.doesNotMatch(copias[0], /Rechazado|Borrador|'Creado'|En_recoleccion/);
  const de059 = sinComentariosSql(leer("../sql/059_reprogramar_parte.sql")).match(/d\.estado IN \(([^)]*)\)/)[0];
  assert.equal(copias[0], norm(de059), "misma lista que la 059");
});

test("el despacho nuevo nace suelto, Creado, sin dueño, con parte_de = origen y parte_num = MAX de la cadena + 1", () => {
  const n = norm(funcion(CREAR).cuerpo);
  assert.match(n, /COALESCE\(v_src\.flujo, 'general'\), v_src\.origen, v_src\.destino, v_src\.criterios, v_src\.admin_id, NULL, 'Creado', now\(\), now\(\), p_despacho, v_parte_num, NULL, btrim\(p_admin\), v_ahora/);
  assert.match(n, /SELECT COALESCE\(MAX\(COALESCE\(x\.parte_num, 1\)\), 1\) \+ 1 INTO v_parte_num FROM traslados_despachos x WHERE x\.id = p_despacho OR x\.parte_de = p_despacho OR \(v_src\.parte_de IS NOT NULL AND \(x\.id = v_src\.parte_de OR x\.parte_de = v_src\.parte_de\)\);/);
  // El MAX se calcula despues del lock del despacho origen.
  assert.ok(n.indexOf("pg_advisory_xact_lock") < n.indexOf("INTO v_parte_num"));
  assert.doesNotMatch(n, /v_src\.parte_num, 1\) \+ 1/);
});

test("copia, no movimiento: INSERT limpio; los origenes solo reciben la marca", () => {
  const n = norm(funcion(CREAR).cuerpo);
  const upd = n.slice(n.indexOf("UPDATE traslados_items i SET"));
  assert.match(upd, /^UPDATE traslados_items i SET reprogramado_en = v_nuevo\.id, reprogramado_at = v_ahora FROM traslados_despachos d/);
  assert.doesNotMatch(upd.slice(0, upd.indexOf("FROM traslados_despachos d")), /despacho_id|motivo|asignado_a|cantidad/);
  const ins = n.slice(n.indexOf("INSERT INTO traslados_items ("), n.indexOf(") SELECT v_nuevo.id"));
  for (const col of ["codigo_item", "descripcion", "unidad_medida", "factor", "categoria", "bucket", "clase", "cantidad_admin", "peso_unitario", "stock_destino", "sugerido"]) {
    assert.match(ins, new RegExp(`\\b${col}\\b`), `falta copiar ${col}`);
  }
  for (const col of ["motivo", "asignado_a", "asignado_at", "cantidad_despachador", "cantidad_suelta", "recolectado_por", "agotado", "siesa_omitido", "cantidad_auditor", "reprogramado_en"]) {
    assert.doesNotMatch(ins, new RegExp(`\\b${col}\\b`), `no debe copiar ${col}`);
  }
  assert.doesNotMatch(n, /UPDATE traslados_items i SET despacho_id/);
  assert.doesNotMatch(n, /DELETE FROM/);
  assert.match(n, /WINDOW w AS \(PARTITION BY e\.codigo_item, e\.unidad_medida, e\.factor\)/);
  assert.match(n, /IF v_creados = 0 OR v_marcados <> v_origen THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;/);
});

test("contratos de respuesta: crear y conteo de reprogramar", () => {
  const n = norm(funcion(CREAR).cuerpo);
  for (const k of ["despacho_id", "despacho_origen_id", "parte_num_bd", "renglones", "renglones_origen"]) {
    assert.match(n, new RegExp(`'${k}'`), `crear: falta ${k}`);
  }
  const { cabecera, cuerpo } = funcion(CREAR_CONTEO);
  assert.match(cabecera, /\bSTABLE\b/);
  assert.doesNotMatch(cuerpo, /\b(UPDATE|INSERT|DELETE)\b/);
  assert.doesNotMatch(cuerpo, /pg_advisory_xact_lock|FOR UPDATE/);
  const c = norm(cuerpo);
  for (const k of ["despacho_id", "despacho_origen_id", "estado", "flujo", "origen", "destino", "renglones_origen", "renglones", "muestra"]) {
    assert.match(c, new RegExp(`'${k}'`), `conteo: falta ${k}`);
  }
  assert.match(c, /ORDER BY i\.codigo_item, i\.id LIMIT 20/);
});

test("REVOKE/GRANT con la firma exacta, solo a service_role, y recarga de PostgREST", () => {
  for (const [nombre, firma] of Object.entries(FIRMAS)) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${nombre}\\(${firma}\\)\\s+FROM PUBLIC, anon, authenticated;`));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${nombre}\\(${firma}\\)\\s+TO service_role;`));
  }
  assert.equal((sql.match(/GRANT EXECUTE/g) || []).length, 4);
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  assert.ok(sql.indexOf("NOTIFY pgrst") < sql.indexOf("COMMIT;"));
});

test("la verificacion va DESPUES del COMMIT y el encabezado documenta las decisiones", () => {
  assert.ok(sql.lastIndexOf("SELECT") > sql.indexOf("COMMIT;"));
  assert.match(completo, /sql\/tests\/060_cerrar_reprogramar_despacho_checks\.sql/);
  for (const t of ["CERRAR TRASLADO \\(suelto\\)", "CREAR TRASLADO CON LO NO RECOLECTADO", "DÓNDE OCURRE LA TRANSICIÓN", "DESPACHO SIN NADA RECOLECTADO", "SERIALIZACIÓN", "ROLLBACK \\(manual"]) {
    assert.match(completo, new RegExp(t));
  }
});

test("el SQL de pruebas manuales no ejecuta DDL ni locks y siempre termina en ROLLBACK con el mensaje TODOS OK", () => {
  const limpio = sinComentariosSql(checks);
  assert.doesNotMatch(limpio, /\b(ALTER|TRUNCATE|DROP|LOCK TABLE|CREATE INDEX)\b/i);
  assert.match(limpio, /ROLLBACK;\s*$/);
  assert.match(limpio, /RAISE EXCEPTION '060_cerrar_reprogramar_despacho_checks RESULTADO: TODOS OK/);
});
