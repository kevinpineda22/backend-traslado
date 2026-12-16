import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";
import { MOTIVOS_REPROGRAMABLES, MOTIVOS_REPROGRAMAR_POR_DEFECTO } from "../src/config/motivos.js";
import { MOTIVOS_FALTANTE } from "../src/models/Item.model.js";
import { normalizarUmFactor, FACTOR_UNIDAD } from "../src/config/unidadesForzadas.js";

/* =============================================================================
   Contrato ESTATICO de sql/065_reprogramar_pendientes.sql («Crear segunda parte con pendientes»).
   No ejecuta SQL: ata por texto lo que se rompe en silencio (lista de motivos espejo del backend,
   elegibilidad unica, formula de cantidad, normalizacion de UM/factor, firmas, permisos). El
   comportamiento real va en sql/tests/065_reprogramar_pendientes_checks.sql (manual).
   ============================================================================= */

const leer = (ruta) => readFileSync(new URL(ruta, import.meta.url), "utf8");
const completo = leer("../sql/065_reprogramar_pendientes.sql");
const checks = leer("../sql/tests/065_reprogramar_pendientes_checks.sql");
const sql = sinComentariosSql(completo);
const norm = (t) => t.replace(/\s+/g, " ").trim();

function funcion(nombre) {
  const ini = sql.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(ini >= 0, `falta CREATE OR REPLACE FUNCTION ${nombre}`);
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: sql.slice(ini, a), cuerpo: sql.slice(a + 2, b) };
}

const arreglo = (cuerpo) => [...norm(cuerpo).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);

test("los motivos reprogramables del SQL son los del backend (y estan todos en el CHECK de motivos)", () => {
  const validos = arreglo(funcion("traslados_reprogramar_motivos_validos").cuerpo);
  assert.deepEqual(validos, MOTIVOS_REPROGRAMABLES);
  // Todo motivo de faltante conocido + el del sistema; ninguno inventado.
  assert.deepEqual([...validos].sort(), [...MOTIVOS_FALTANTE, "cerrado_sin_recolectar"].sort());
  const defecto = arreglo(funcion("traslados_reprogramar_motivos_default").cuerpo);
  assert.deepEqual(defecto, MOTIVOS_REPROGRAMAR_POR_DEFECTO);
  assert.deepEqual([...defecto].sort(), ["cerrado_sin_recolectar", "surtido_parcial"]);
  // Fantasma, custodia, corta fecha y agotado NO van marcados por defecto.
  for (const m of ["inventario_inflado", "en_custodia", "corta_fecha_vencido", "sin_stock"]) {
    assert.ok(!defecto.includes(m), `${m} no debe ir por defecto`);
    assert.ok(validos.includes(m), `${m} debe ser elegible`);
  }
});

test("guarda de instalacion dentro de la transaccion y re-aplicable (acepta firma vieja o nueva)", () => {
  const inicio = sql.indexOf("BEGIN;");
  const guarda = sql.indexOf("DO $$");
  const drop = sql.indexOf("DROP FUNCTION");
  assert.ok(inicio >= 0 && guarda > inicio && guarda < drop);
  assert.match(sql, /SET LOCAL lock_timeout = '3s';/);
  const g = norm(sql.slice(guarda, sql.indexOf("END $$;", guarda)));
  for (const n of ["059", "046", "060"]) assert.match(g, new RegExp(`RAISE EXCEPTION '065 requiere la ${n}`));
  assert.match(g, /traslados_reprogramar_parte\(uuid, text\)'\) IS NULL AND to_regprocedure\('traslados_reprogramar_parte\(uuid, text, text\[\]\)'/);
});

test("se retiran las firmas anteriores (sin sobrecargas ambiguas) antes de crear las nuevas", () => {
  for (const f of [
    "traslados_reprogramar_despacho_conteo\\(uuid\\)",
    "traslados_reprogramar_despacho\\(uuid, text\\)",
    "traslados_reprogramar_parte_conteo\\(uuid\\)",
    "traslados_reprogramar_parte\\(uuid, text\\)",
  ]) {
    assert.match(sql, new RegExp(`DROP FUNCTION IF EXISTS ${f};`));
  }
  assert.ok(sql.lastIndexOf("DROP FUNCTION") < sql.indexOf("CREATE OR REPLACE FUNCTION"));
  assert.doesNotMatch(sql, /DROP COLUMN|ALTER TABLE/i);
});

test("las 4 funciones publicas: p_motivos opcional al final, SECURITY DEFINER, search_path y lock_timeout", () => {
  const firmas = {
    traslados_reprogramar_despacho_conteo: /p_despacho\s+uuid,\s+p_motivos\s+text\[\] DEFAULT NULL/,
    traslados_reprogramar_despacho: /p_despacho\s+uuid,\s+p_admin\s+text,\s+p_motivos\s+text\[\] DEFAULT NULL/,
    traslados_reprogramar_parte_conteo: /p_parte\s+uuid,\s+p_motivos\s+text\[\] DEFAULT NULL/,
    traslados_reprogramar_parte: /p_parte\s+uuid,\s+p_admin\s+text,\s+p_motivos\s+text\[\] DEFAULT NULL/,
  };
  for (const [nombre, firma] of Object.entries(firmas)) {
    const { cabecera, cuerpo } = funcion(nombre);
    assert.match(cabecera, firma, `${nombre}: firma`);
    assert.match(cabecera, /SECURITY DEFINER/);
    assert.match(cabecera, /SET search_path = public, pg_temp/);
    assert.match(cabecera, /SET lock_timeout = '5s'/);
    assert.match(norm(cuerpo), /v_motivos := traslados_reprogramar_resolver_motivos\(p_motivos\);/);
  }
});

test("la elegibilidad vive en UNA funcion: lista positiva de estados, no reprogramado, activo, cantidad > 0", () => {
  const { cabecera, cuerpo } = funcion("traslados_reprogramar_elegibles");
  assert.match(cabecera, /\bSTABLE\b/);
  const n = norm(cuerpo);
  for (const parte of [
    /d\.id = p_despacho/,
    /i\.reprogramado_en IS NULL/,
    /d\.inactivo IS NOT TRUE/,
    /i\.motivo IS NOT NULL/,
    /\(p_motivos IS NULL OR i\.motivo::text = ANY \(p_motivos\)\)/,
    /traslados_reprogramar_cantidad\(i\.motivo::text, i\.cantidad_admin, i\.cantidad_despachador\) > 0/,
  ]) {
    assert.match(n, parte, `falta ${parte}`);
  }
  assert.doesNotMatch(n, /Rechazado|Borrador|'Creado'|En_recoleccion/);
  // Estados segun el motivo: cerrado conserva Pendiente_carga; cualquier otro motivo NO (Pendiente_carga
  // puede volver a En_recoleccion: Despacho.model.js TRANSICIONES).
  assert.match(n, /\(i\.motivo = 'cerrado_sin_recolectar' AND d\.estado IN \('Pendiente_carga', 'Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia'\)\)/);
  assert.match(n, /\(i\.motivo <> 'cerrado_sin_recolectar' AND d\.estado IN \('Recolectado', 'En_recepcion', 'Auditado', 'Recibido_con_inconsistencia'\)\)/);
  assert.equal((sql.match(/d\.estado IN \(/g) || []).length, 2, "las listas de estados se escriben una sola vez (en elegibles)");
  const transiciones = leer("../src/models/Despacho.model.js").match(/Pendiente_carga: \[([^\]]*)\]/)[1];
  assert.match(transiciones, /En_recoleccion/, "si Pendiente_carga deja de reabrirse, revisar la lista de estados de la 065");
  for (const e of ["Recolectado", "En_recepcion", "Auditado", "Recibido_con_inconsistencia"]) {
    const sal = leer("../src/models/Despacho.model.js").match(new RegExp(`\\b${e}: \\[([^\\]]*)\\]`));
    assert.ok(sal && !/En_recoleccion|Pendiente_carga/.test(sal[1]), `${e} no debe poder volver a recoleccion`);
  }
  for (const nombre of ["traslados_reprogramar_despacho", "traslados_reprogramar_parte"]) {
    assert.match(norm(funcion(nombre).cuerpo), /traslados_reprogramar_elegibles\(p_(despacho|parte), v_motivos\)/);
  }
});

test("formula de cantidad: cerrado = cantidad_admin; el resto = pedido - despachado (nunca < 0)", () => {
  const n = norm(funcion("traslados_reprogramar_cantidad").cuerpo);
  assert.match(n, /WHEN p_motivo = 'cerrado_sin_recolectar' THEN GREATEST\(COALESCE\(p_admin, 0\), 0\)/);
  assert.match(
    n,
    /WHEN p_motivo = ANY \(traslados_reprogramar_motivos_validos\(\)\) THEN GREATEST\(COALESCE\(p_admin, 0\) - COALESCE\(p_despachador, 0\), 0\)/,
  );
  assert.match(n, /ELSE 0 END/);
  // Jamas se usa cantidad_auditor / diferencia (estan en UND, otra unidad).
  assert.doesNotMatch(sql, /cantidad_auditor|\bdiferencia\b/);
});

test("el resolver de motivos: NULL = por defecto; vacio o desconocido = MOTIVOS_INVALIDOS", () => {
  const n = norm(funcion("traslados_reprogramar_resolver_motivos").cuerpo);
  assert.match(n, /IF p_motivos IS NULL THEN RETURN traslados_reprogramar_motivos_default\(\); END IF;/);
  assert.match(n, /cardinality\(v_limpio\), 0\) = 0/);
  assert.match(n, /NOT \(x = ANY \(traslados_reprogramar_motivos_validos\(\)\)\)/);
  assert.match(n, /RAISE EXCEPTION 'TRASLADOS_MOTIVOS_INVALIDOS'/);
});

test("copia limpia: UM/factor normalizados, agrupa por la normalizada, cantidad_admin = suma de lo a copiar", () => {
  for (const nombre of ["traslados_reprogramar_despacho", "traslados_reprogramar_parte"]) {
    const n = norm(funcion(nombre).cuerpo);
    assert.match(n, /traslados_reprogramar_um\(i\.unidad_medida\) AS um_n, traslados_reprogramar_factor\(i\.unidad_medida, i\.factor\) AS factor_n/);
    assert.match(n, /SUM\(e\.cantidad_copia\) OVER w AS total_admin, SUM\(e\.sugerido\) OVER w AS total_sugerido/);
    assert.match(n, /WINDOW w AS \(PARTITION BY e\.codigo_item, e\.um_n, e\.factor_n\)/);
    const ins = n.slice(n.indexOf("INSERT INTO traslados_items ("), n.indexOf(") SELECT v_"));
    for (const col of ["codigo_item", "unidad_medida", "factor", "cantidad_admin", "sugerido", "categoria", "bucket"]) {
      assert.match(ins, new RegExp(`\\b${col}\\b`), `falta copiar ${col}`);
    }
    for (const col of ["motivo", "asignado_a", "cantidad_despachador", "recolectado_por", "agotado", "siesa_", "cantidad_auditor", "reprogramado_en"]) {
      assert.doesNotMatch(ins, new RegExp(`\\b${col}`), `no debe copiar ${col}`);
    }
    assert.match(n, /SELECT v_(nuevo|nueva)\.id, a\.codigo_item, a\.descripcion, a\.um_n, a\.factor_n,/);
    assert.match(n, /total_admin FROM agrupados a WHERE a\.rn = 1|a\.bucket, a\.total_admin FROM agrupados a WHERE a\.rn = 1/);
    // Marca los origenes con la misma funcion de elegibilidad y verifica el conteo.
    assert.match(n, /UPDATE traslados_items i SET reprogramado_en = v_(nuevo|nueva)\.id, reprogramado_at = v_ahora FROM traslados_reprogramar_elegibles\(p_(despacho|parte), v_motivos\) e WHERE e\.item_id = i\.id;/);
    assert.match(n, /IF v_creados = 0 OR v_marcados <> v_origen THEN RAISE EXCEPTION 'TRASLADOS_ESTADO_CAMBIADO'; END IF;/);
    assert.match(n, /IF v_origen = 0 THEN RAISE EXCEPTION 'TRASLADOS_NADA_QUE_REPROGRAMAR'; END IF;/);
    assert.doesNotMatch(n, /DELETE FROM|siesa_/);
    assert.doesNotMatch(n, /UPDATE traslados_despachos/);
  }
});

test("la normalizacion SQL de UM/factor equivale a normalizarUmFactor (JS)", () => {
  const um = norm(funcion("traslados_reprogramar_um").cuerpo);
  assert.match(um, /p_um IS NULL OR btrim\(p_um\) = '' OR upper\(btrim\(p_um\)\) = 'UND' THEN 'UND'/);
  const f = norm(funcion("traslados_reprogramar_factor").cuerpo);
  assert.match(f, /THEN 1::numeric/);
  assert.match(f, /p_factor IS NOT NULL AND p_factor > 0 THEN p_factor/);
  for (const [clave, valor] of Object.entries(FACTOR_UNIDAD)) {
    if (clave === "UND") continue;
    assert.match(f, new RegExp(`upper\\(btrim\\(p_um\\)\\) = '${clave}'\\s+THEN ${valor}::numeric`));
  }
  // El caso del bug de la 062: UND con factor 25 nunca se hereda.
  assert.deepEqual(normalizarUmFactor("UND", 25), { unidad_medida: "UND", factor: 1 });
  assert.deepEqual(normalizarUmFactor("P25", null), { unidad_medida: "P25", factor: 25 });
});

test("la vista previa conserva los campos viejos y agrega desglose, y es de solo lectura", () => {
  for (const nombre of ["traslados_reprogramar_despacho_conteo", "traslados_reprogramar_parte_conteo"]) {
    const { cabecera, cuerpo } = funcion(nombre);
    assert.match(cabecera, /\bSTABLE\b/);
    assert.doesNotMatch(cuerpo, /\b(UPDATE|INSERT|DELETE)\b/);
    assert.doesNotMatch(cuerpo, /pg_advisory_xact_lock|FOR UPDATE/);
    const c = norm(cuerpo);
    for (const k of ["renglones_origen", "renglones", "muestra", "motivos_seleccionados", "motivos_por_defecto", "elegibles_total", "por_motivo", "por_defecto", "seleccionado", "cantidad", "cantidad_despachador", "cantidad_admin"]) {
      assert.match(c, new RegExp(`'${k}'`), `${nombre}: falta ${k}`);
    }
    assert.match(c, /unnest\(traslados_reprogramar_motivos_validos\(\)\) WITH ORDINALITY/);
    assert.match(c, /ORDER BY m\.codigo_item, m\.id\), '\[\]'::jsonb\)/);
  }
  const d = norm(funcion("traslados_reprogramar_despacho_conteo").cuerpo);
  for (const k of ["despacho_id", "despacho_origen_id", "estado", "flujo", "origen", "destino"]) assert.match(d, new RegExp(`'${k}'`));
  const p = norm(funcion("traslados_reprogramar_parte_conteo").cuerpo);
  for (const k of ["parte_id", "parte_num_bd", "parte_origen_id", "grupo_origen_id", "grupo_destino_id", "mismo_grupo", "reabre_grupo", "duplicados_en_destino", "ya_en_destino"]) {
    assert.match(p, new RegExp(`'${k}'`));
  }
});

test("el orden de locks de 059 / 060 no cambia", () => {
  const parte = norm(funcion("traslados_reprogramar_parte").cuerpo);
  let previo = -1;
  for (const m of [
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
  ]) {
    const i = parte.indexOf(m, previo + 1);
    assert.ok(i > previo, `${m} debe aparecer, y despues de lo anterior`);
    previo = i;
  }
  const suelto = norm(funcion("traslados_reprogramar_despacho").cuerpo);
  assert.match(suelto, /PERFORM pg_advisory_xact_lock\(hashtext\('traslados_despacho:' \|\| p_despacho\)\); SELECT \* INTO v_src FROM traslados_despachos WHERE id = p_despacho FOR UPDATE;/);
  assert.match(suelto, /TRASLADOS_PARTE_EN_GRUPO/);
  assert.match(suelto, /'Creado', now\(\), now\(\), p_despacho, v_parte_num, NULL,/);
  assert.match(suelto, /v_src\.criterios, v_src\.admin_id, NULL,/);
});

test("REVOKE/GRANT con la firma exacta, solo a service_role, y recarga de PostgREST", () => {
  const publicas = [
    "traslados_reprogramar_despacho_conteo\\(uuid, text\\[\\]\\)",
    "traslados_reprogramar_despacho\\(uuid, text, text\\[\\]\\)",
    "traslados_reprogramar_parte_conteo\\(uuid, text\\[\\]\\)",
    "traslados_reprogramar_parte\\(uuid, text, text\\[\\]\\)",
  ];
  for (const f of publicas) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${f}\\s+FROM PUBLIC, anon, authenticated;`));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${f}\\s+TO service_role;`));
  }
  assert.equal((sql.match(/REVOKE ALL ON FUNCTION/g) || []).length, 11, "las 11 funciones se revocan");
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  assert.ok(sql.indexOf("NOTIFY pgrst") < sql.indexOf("COMMIT;"));
});

test("verificacion despues del COMMIT y encabezado con regla, formula, unidades, orden de despliegue y rollback", () => {
  assert.ok(sql.lastIndexOf("SELECT") > sql.indexOf("COMMIT;"));
  assert.match(completo, /sql\/tests\/065_reprogramar_pendientes_checks\.sql/);
  for (const t of ["REGLA DE ELEGIBILIDAD", "CANTIDAD A COPIAR", "UNIDADES", "COPIA, NUNCA MOVER", "VISTA PREVIA", "ORDEN DE DESPLIEGUE", "ROLLBACK \\(manual"]) {
    assert.match(completo, new RegExp(t));
  }
});

test("el SQL de pruebas manuales no ejecuta DDL ni locks y siempre termina en ROLLBACK", () => {
  const limpio = sinComentariosSql(checks);
  assert.doesNotMatch(limpio, /\b(ALTER|TRUNCATE|DROP|LOCK TABLE|CREATE INDEX)\b/i);
  assert.match(limpio, /ROLLBACK;\s*$/);
  assert.match(limpio, /RAISE EXCEPTION '065_reprogramar_pendientes_checks RESULTADO: TODOS OK/);
});
