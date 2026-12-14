import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/058_reprogramar_no_recolectado.sql («Crear parte con lo no recolectado»).
   No ejecuta SQL: ata por texto lo que se rompe en silencio (lock primero, elegibilidad compartida,
   copia y no movimiento, marca sin FK, permisos). El comportamiento real va en
   sql/tests/058_reprogramar_no_recolectado_checks.sql.
   ============================================================================= */

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");
const completo = leer("../sql/058_reprogramar_no_recolectado.sql");
const checks = leer("../sql/tests/058_reprogramar_no_recolectado_checks.sql");
const sql = sinComentariosSql(completo);
const norm = (t) => t.replace(/\s+/g, " ").trim();

const CREAR = "traslados_reprogramar_no_recolectado";
const CONTEO = "traslados_reprogramar_no_recolectado_conteo";
const FIRMAS = { [CREAR]: "uuid, text", [CONTEO]: "uuid" };

function funcion(nombre) {
  const ini = sql.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(ini >= 0, `falta CREATE OR REPLACE FUNCTION ${nombre}`);
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: sql.slice(ini, a), cuerpo: sql.slice(a + 2, b) };
}

// El predicado de elegibilidad, igual en la vista previa y en la creacion.
const ELEGIBLE = [
  /d\.grupo_id = p_grupo/,
  /i\.motivo = 'cerrado_sin_recolectar'/,
  /i\.reprogramado_en IS NULL/,
  /d\.estado IN \('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia'\)/,
  /d\.inactivo IS NOT TRUE/,
];

test("guarda de instalacion dentro de la transaccion: exige 046, 047 y 056", () => {
  const inicio = sql.indexOf("BEGIN;");
  const guarda = sql.indexOf("DO $$");
  const primeraFuncion = sql.indexOf("CREATE OR REPLACE FUNCTION");
  assert.ok(inicio >= 0 && guarda > inicio && guarda < primeraFuncion, "BEGIN -> guarda -> funciones");
  assert.match(sql, /SET LOCAL lock_timeout = '3s';/);
  const g = norm(sql.slice(guarda, sql.indexOf("END $$;", guarda)));
  assert.match(g, /RAISE EXCEPTION '058 requiere la 046/);
  assert.match(g, /RAISE EXCEPTION '058 requiere la 047/);
  assert.match(g, /RAISE EXCEPTION '058 requiere la 056/);
});

test("columnas nuevas nullable e idempotentes; la marca del renglon NO es una FK (persiste si la parte se borra)", () => {
  const n = norm(sql);
  assert.match(n, /ALTER TABLE traslados_items ADD COLUMN IF NOT EXISTS reprogramado_en uuid, ADD COLUMN IF NOT EXISTS reprogramado_at timestamptz;/);
  assert.match(n, /ALTER TABLE traslados_despachos ADD COLUMN IF NOT EXISTS reprogramado_por text, ADD COLUMN IF NOT EXISTS reprogramado_at timestamptz;/);
  assert.doesNotMatch(sql, /REFERENCES/i);
  assert.doesNotMatch(sql, /reprogramado_\w+\s+\w+\s+NOT NULL/i);
});

test("las dos funciones: SECURITY DEFINER, search_path fijo y lock_timeout de 5 s", () => {
  for (const nombre of [CREAR, CONTEO]) {
    const { cabecera } = funcion(nombre);
    assert.match(cabecera, /SECURITY DEFINER/);
    assert.match(cabecera, /SET search_path = public, pg_temp/);
    assert.match(cabecera, /SET lock_timeout = '5s'/);
  }
});

test("crear: el lock por grupo es la PRIMERA sentencia (el mismo de la 047)", () => {
  const { cuerpo } = funcion(CREAR);
  const primera = cuerpo.match(/BEGIN\s+([\s\S]*?;)/)[1].replace(/\s+/g, " ").trim();
  assert.equal(primera, "PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));");
});

test("crear: valida antes de escribir y NADA_QUE_REPROGRAMAR va antes de reabrir o insertar", () => {
  const n = norm(funcion(CREAR).cuerpo);
  const marcas = [
    "pg_advisory_xact_lock",
    "TRASLADOS_GRUPO_REQUERIDO",
    "TRASLADOS_USUARIO_VACIO",
    "TRASLADOS_GRUPO_NO_EXISTE",
    "FOR UPDATE OF i",
    "TRASLADOS_NADA_QUE_REPROGRAMAR",
    "TRASLADOS_GRUPO_REABRIR_CONFLICTO",
    "UPDATE traslados_grupos",
    "INSERT INTO traslados_despachos",
    "INSERT INTO traslados_items",
    "UPDATE traslados_items",
    "TRASLADOS_ESTADO_CAMBIADO",
  ];
  let previo = -1;
  for (const m of marcas) {
    const i = n.indexOf(m, previo + 1);
    assert.ok(i > previo, `${m} debe aparecer, y despues de lo anterior`);
    previo = i;
  }
  assert.match(n, /FROM traslados_grupos WHERE id = p_grupo FOR UPDATE;/);
});

test("la elegibilidad es la misma en el conteo y en la creacion", () => {
  for (const nombre of [CREAR, CONTEO]) {
    const n = norm(funcion(nombre).cuerpo);
    for (const parte of ELEGIBLE) assert.match(n, parte, `${nombre}: falta ${parte}`);
  }
});

test("la lista POSITIVA de estados de origen es identica en TODAS las copias y excluye Rechazado", () => {
  const copias = [...sql.matchAll(/d\.estado (?:NOT )?IN \(([^)]*)\)/g)].map((m) => norm(m[0]));
  assert.ok(copias.length >= 6, `se esperaban al menos 6 copias, hay ${copias.length}`);
  assert.equal(new Set(copias).size, 1, `las copias difieren: ${[...new Set(copias)].join(" | ")}`);
  assert.doesNotMatch(copias[0], /NOT IN/);
  assert.doesNotMatch(copias[0], /Rechazado|Borrador|'Creado'|En_recoleccion/);
});

test("la reapertura captura unique_violation y la re-lanza como GRUPO_REABRIR_CONFLICTO", () => {
  const n = norm(funcion(CREAR).cuerpo);
  assert.match(n, /BEGIN UPDATE traslados_grupos SET estado = 'abierto', cerrado_at = NULL WHERE id = p_grupo; EXCEPTION WHEN unique_violation THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REABRIR_CONFLICTO'; END;/);
});

test("la fusion suma sugerido ademas de cantidad_admin, y la muestra del conteo es ordenada", () => {
  assert.match(norm(funcion(CREAR).cuerpo), /SUM\(e\.sugerido\) OVER w AS total_sugerido/);
  assert.match(norm(funcion(CREAR).cuerpo), /a\.stock_seguridad, a\.total_sugerido, a\.peso_unitario/);
  assert.match(norm(funcion(CONTEO).cuerpo), /ORDER BY COALESCE\(m\.parte_num, 1\), m\.codigo_item, m\.id\), '\[\]'::jsonb\)/);
});

test("el encabezado documenta la re-reprogramacion intencional", () => {
  assert.match(completo, /RE-REPROGRAMAR \(intencional\)/);
});

test("crear reabre el grupo solo si estaba cerrado y sin chocar con otro abierto de la ruta", () => {
  const n = norm(funcion(CREAR).cuerpo);
  assert.match(n, /IF v_grupo\.estado <> 'abierto' THEN IF EXISTS \(SELECT 1 FROM traslados_grupos g WHERE g\.id <> p_grupo AND g\.estado = 'abierto' AND g\.origen = v_grupo\.origen AND g\.destino = v_grupo\.destino\) THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REABRIR_CONFLICTO'; END IF; BEGIN UPDATE traslados_grupos SET estado = 'abierto', cerrado_at = NULL WHERE id = p_grupo;/);
});

test("la parte nueva nace Creado, sin dueño, en el grupo, con parte_num = mayor + 1 y el admin registrado", () => {
  const n = norm(funcion(CREAR).cuerpo);
  assert.match(n, /'Creado', now\(\), now\(\), NULL,/);
  assert.match(n, /SELECT COALESCE\(MAX\(COALESCE\(x\.parte_num, 1\)\), 1\) \+ 1 FROM traslados_despachos x WHERE x\.grupo_id = p_grupo/);
  assert.match(n, /p_grupo, btrim\(p_admin\), v_ahora \)/);
  assert.match(n, /despachador_id,/);
});

test("copia, no movimiento: los renglones se INSERTAN limpios y los origenes solo reciben la marca", () => {
  const n = norm(funcion(CREAR).cuerpo);
  // Los origenes: UPDATE con SOLO las dos marcas (nunca despacho_id ni motivo).
  const upd = n.slice(n.indexOf("UPDATE traslados_items i SET"));
  assert.match(upd, /^UPDATE traslados_items i SET reprogramado_en = v_nueva\.id, reprogramado_at = v_ahora FROM traslados_despachos d/);
  assert.doesNotMatch(upd.slice(0, upd.indexOf("FROM traslados_despachos d")), /despacho_id|motivo|asignado_a|cantidad/);
  // La copia: lista explicita (lista blanca) sin estado de recoleccion.
  const ins = n.slice(n.indexOf("INSERT INTO traslados_items ("), n.indexOf(") SELECT v_nueva.id"));
  for (const col of ["codigo_item", "descripcion", "unidad_medida", "factor", "categoria", "bucket", "clase", "cantidad_admin", "peso_unitario", "stock_destino"]) {
    assert.match(ins, new RegExp(`\\b${col}\\b`), `falta copiar ${col}`);
  }
  for (const col of ["motivo", "asignado_a", "asignado_at", "cantidad_despachador", "cantidad_suelta", "recolectado_por", "agotado", "siesa_omitido", "cantidad_auditor", "reprogramado_en"]) {
    assert.doesNotMatch(ins, new RegExp(`\\b${col}\\b`), `no debe copiar ${col}`);
  }
  assert.doesNotMatch(n, /UPDATE traslados_items i SET despacho_id/);
  assert.doesNotMatch(n, /DELETE FROM/);
});

test("fusion de iguales por (codigo_item, unidad_medida, factor) sumando cantidad_admin", () => {
  const n = norm(funcion(CREAR).cuerpo);
  assert.match(n, /SUM\(e\.cantidad_admin\) OVER w AS total_admin/);
  assert.match(n, /WINDOW w AS \(PARTITION BY e\.codigo_item, e\.unidad_medida, e\.factor\)/);
  assert.match(n, /WHERE a\.rn = 1/);
  assert.match(n, /a\.total_admin FROM agrupados a/);
});

test("el marcado debe coincidir con lo contado, o se deshace todo (ESTADO_CAMBIADO)", () => {
  const n = norm(funcion(CREAR).cuerpo);
  assert.match(n, /IF v_creados = 0 OR v_marcados <> v_origen THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;/);
});

test("crear devuelve las llaves del contrato", () => {
  const n = norm(funcion(CREAR).cuerpo);
  for (const k of ["despacho_id", "parte_num", "renglones", "renglones_origen", "partes_origen", "grupo_reabierto"]) {
    assert.match(n, new RegExp(`'${k}'`), `falta la llave ${k}`);
  }
});

test("el conteo es STABLE y de solo lectura (sin lock ni escrituras)", () => {
  const { cabecera, cuerpo } = funcion(CONTEO);
  assert.match(cabecera, /\bSTABLE\b/);
  assert.doesNotMatch(cuerpo, /\b(UPDATE|INSERT|DELETE)\b/);
  assert.doesNotMatch(cuerpo, /pg_advisory_xact_lock/);
  assert.doesNotMatch(cuerpo, /FOR UPDATE/);
  const n = norm(cuerpo);
  for (const k of ["grupo_estado", "renglones_origen", "renglones", "partes_origen", "muestra", "reabre_grupo", "bloqueado_por_grupo_abierto"]) {
    assert.match(n, new RegExp(`'${k}'`), `falta la llave ${k}`);
  }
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

test("la verificacion va DESPUES del COMMIT y el encabezado documenta aplicacion, regla y rollback", () => {
  assert.ok(sql.lastIndexOf("SELECT") > sql.indexOf("COMMIT;"));
  assert.match(completo, /sql\/tests\/058_reprogramar_no_recolectado_checks\.sql/);
  assert.match(completo, /ROLLBACK \(manual/);
  assert.match(completo, /REGLA DE ELEGIBILIDAD/);
  assert.match(completo, /046.*047.*056/s);
});

test("el SQL de pruebas manuales no ejecuta DDL ni locks y siempre termina en ROLLBACK", () => {
  const limpio = sinComentariosSql(checks);
  assert.doesNotMatch(limpio, /\b(ALTER|TRUNCATE|DROP|LOCK TABLE|CREATE INDEX)\b/i);
  assert.match(limpio, /ROLLBACK;\s*$/);
  assert.match(limpio, /RAISE EXCEPTION '058_reprogramar_no_recolectado_checks RESULTADO: TODOS OK/);
});
