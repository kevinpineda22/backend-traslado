import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";
import { MAPA_DESTINO, MAPA_ORIGEN } from "../src/services/categoriaPiso.js";

/* =============================================================================
   Contrato ESTATICO de sql/069_priorizacion_bloque_piso.sql (bloque de piso en la cola de Llano).
   El comportamiento real va en sql/tests/069_bloque_piso_checks.sql (manual).
   ============================================================================= */

const leer = (f) => readFileSync(new URL(`../sql/${f}`, import.meta.url), "utf8").replace(/\r/g, "");
const completo = leer("069_priorizacion_bloque_piso.sql");
const s067 = leer("067_priorizacion_preview_y_traslado_pequeno.sql");
const s068 = leer("068_priorizacion_orden_estricto.sql");
const checks = leer("tests/069_bloque_piso_checks.sql");
const sql = sinComentariosSql(completo);

const sinEsp = (t) => t.replace(/\s+/g, "");

/** Texto completo de `CREATE OR REPLACE FUNCTION nombre(` hasta su `$$;`. */
function bloque(src, nombre) {
  const i = src.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(i >= 0, `falta ${nombre}`);
  const ini = src.indexOf("AS $$", i);
  return src.slice(i, src.indexOf("$$;", ini + 5) + 3);
}

/** Cuerpo (entre `$$`) de una función, sin el `END` final. */
function cuerpo(src, nombre) {
  const b = bloque(src, nombre);
  const ini = b.indexOf("AS $$") + 5;
  const texto = b.slice(ini, b.lastIndexOf("$$;")).trimEnd();
  return texto.replace(/END;?$/, "").trimEnd();
}

const f069 = (nombre) => cuerpo(completo, nombre);
const f069sql = (nombre) => cuerpo(sql, nombre);

test("069: transacción, precondiciones 068 y 067, DROP de las 4 firmas viejas, NOTIFY y $$ balanceados", () => {
  assert.match(sql, /^\s*BEGIN;/m);
  assert.match(sql, /COMMIT;/);
  assert.match(sql, /069 necesita la 068 aplicada antes/);
  assert.match(sql, /069 necesita la 067 \(firmas con p_umbral_pequeno\) aplicada antes/);
  assert.match(sql, /069 va DESPUÉS de 068_priorizacion_orden_estricto\.sql/);
  for (const firma of [
    "traslados_previsualizar_cola\\(uuid, text, integer, integer\\)",
    "traslados_reclamar_extra\\(uuid, text, integer, integer, integer\\)",
    "traslados_repartir\\(uuid, text, integer, integer, integer, integer\\)",
    "traslados_reclamar\\(uuid, text, integer, integer, boolean, integer\\)",
  ]) {
    assert.match(sql, new RegExp(`DROP FUNCTION IF EXISTS ${firma};`));
  }
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  assert.equal((sql.match(/\$\$/g) || []).length % 2, 0);
  // Los DROP van ANTES de los CREATE.
  assert.ok(sql.indexOf("DROP FUNCTION IF EXISTS traslados_reclamar(") < sql.indexOf("CREATE OR REPLACE FUNCTION traslados_cola_tramos("));
});

test("069: traslados_cola_orden y traslados_clave_codigo NO se redefinen (ruta literal con el interruptor apagado)", () => {
  assert.doesNotMatch(sql, /CREATE (OR REPLACE )?FUNCTION traslados_cola_orden/);
  assert.doesNotMatch(sql, /CREATE (OR REPLACE )?FUNCTION traslados_clave_codigo/);
});

test("069: el ORDER BY del universo de traslados_cola_tramos es el de la 068 (adaptado a MIN(f.b) / MAX(f.c))", () => {
  const orden068 = bloque(s068, "traslados_cola_orden").match(/ORDER BY([\s\S]*?)\) AS orden/)[1];
  const esperado = sinEsp(orden068.replace(/\bu\.b\b/g, "MIN(f.b)").replace(/\bu\.c\b/g, "MAX(f.c)").replace(/\bu\./g, "f."));
  const universo = f069sql("traslados_cola_tramos").match(/ROW_NUMBER\(\) OVER \(\s*ORDER BY([\s\S]*?)\) AS r\b/)[1];
  assert.equal(sinEsp(universo), esperado);
});

test("069: traslados_cola_tramos normaliza la lista una vez (CTE lista), promedia rangos y expone tramo_hasta", () => {
  const f = f069sql("traslados_cola_tramos");
  assert.match(f, /WITH lista AS/);
  assert.match(f, /unnest\(COALESCE\(p_categorias_piso, ARRAY\[\]::text\[\]\)\)/);
  assert.match(f, /AVG\(t\.r\) OVER w/);
  assert.match(f, /MAX\(n\.orden\) OVER \(PARTITION BY n\.tramo\) AS tramo_hasta/);
  // Universo estable: todas las filas vivas del grupo, asignadas o no; las libres se filtran DESPUÉS.
  assert.match(f, /libres AS \(SELECT u\.\* FROM universo u WHERE u\.libre\)/);
  assert.match(f, /bool_and\(f\.fila_libre\)/);
  assert.match(f, /d\.estado IN \('Creado', 'En_recoleccion'\)/);
  assert.match(f, /d\.inactivo IS NOT TRUE/);
  assert.match(f, /i\.asignado_a IS NULL/);
  assert.match(f, /traslados_item_sin_tocar\(i\.cantidad_despachador, i\.motivo, i\.agotado\)/);
});

test("069: sin LIKE / ILIKE / position / strpos sobre categorías (igualdad exacta normalizada)", () => {
  assert.doesNotMatch(sql, /\bI?LIKE\b|\bposition\(|\bstrpos\(|\bSIMILAR TO\b/i);
});

test("069: las dos cadenas del translate de SQL son las del mapa JS", () => {
  const m = f069sql("traslados_norm_categoria").match(/translate\(COALESCE\(p, ''\),\s*'([^']+)',\s*'([^']+)'\)/);
  assert.ok(m, "no se encontró el translate");
  assert.equal(m[1], MAPA_ORIGEN);
  assert.equal(m[2], MAPA_DESTINO);
  assert.equal([...m[1]].length, 42);
  assert.equal([...m[2]].length, 42);
});

test("069: las ramas IF NOT v_piso coinciden (sin contar espacios) con el cuerpo de la 067/068", () => {
  // reclamar: de `IF v_faltan > 0 THEN` hasta el final del cuerpo de la 067.
  const r067 = cuerpo(s067, "traslados_reclamar");
  const bloqueReclamar = r067.slice(r067.indexOf("IF v_faltan > 0 THEN"));
  assert.ok(bloqueReclamar.includes("traslados_cola_orden(p_grupo, v_sesion.usuario) o"));
  assert.ok(sinEsp(f069("traslados_reclamar")).includes(sinEsp(`IF NOT v_piso THEN ${bloqueReclamar}`)));

  // vista previa: de `IF v_bloqueo IS NULL THEN` (el de los conteos) hasta el final.
  const p067 = cuerpo(s067, "traslados_previsualizar_cola");
  const marca = p067.indexOf("SELECT COUNT(DISTINCT i.despacho_id::text || '|' || i.codigo_item) INTO v_en_uso");
  const bloquePrev = p067.slice(p067.lastIndexOf("IF v_bloqueo IS NULL THEN", marca));
  assert.ok(sinEsp(f069("traslados_previsualizar_cola")).includes(sinEsp(`IF NOT v_piso THEN ${bloquePrev}`)));

  // repartir: de la llamada a reclamar (con su comentario) hasta el final, de la 068.
  const g068 = cuerpo(s068, "traslados_repartir");
  const bloqueRepartir = g068.slice(g068.indexOf("-- Con traslado pequeño, reclamar puede lanzar"));
  assert.ok(sinEsp(f069("traslados_repartir")).includes(sinEsp(`IF NOT v_piso THEN ${bloqueRepartir}`)));
});

test("069: la rama apagada no agrega claves nuevas (piso / tramo) a ninguna respuesta", () => {
  const r = f069("traslados_reclamar");
  const apagada = r.slice(r.indexOf("IF NOT v_piso THEN"), r.indexOf("-- 069: piso activo"));
  assert.doesNotMatch(apagada, /'piso'|'tramo'|p_categorias_piso|cola_tramos/);
  const p = f069("traslados_previsualizar_cola");
  const apagadaPrev = p.slice(p.indexOf("IF NOT v_piso THEN"), p.indexOf("-- 069: piso activo"));
  assert.doesNotMatch(apagadaPrev, /'piso'|'tramo'|p_categorias_piso|cola_tramos/);
  // La respuesta activa sí suma `piso`.
  assert.match(r, /'piso', true/);
  assert.match(p, /'piso', e\.p, 'tramo', e\.t/);
});

test("069 reclamar (piso activo): FOR UPDATE antes de leer los tramos; el cupo de la excepción se fija DESPUÉS de mover", () => {
  const r = f069("traslados_reclamar");
  const activa = r.slice(r.indexOf("-- 069: piso activo"));
  const iLock = activa.indexOf("FOR UPDATE OF i");
  const iTramos = activa.indexOf("FROM traslados_cola_tramos(p_grupo, v_sesion.usuario, p_categorias_piso, v_tam_bloque)");
  const iExcepcion = activa.indexOf("v_excepcion := true");
  const iMovidos = activa.indexOf("movidos AS");
  const iCupo = activa.indexOf("SET cupo = GREATEST(cupo, v_en_uso + v_unidades)");
  assert.ok(iLock >= 0 && iTramos > iLock, "el FOR UPDATE va antes de leer los tramos");
  assert.ok(iExcepcion > iTramos && iMovidos > iExcepcion, "la excepción se decide con los tramos y antes de mover");
  assert.ok(iCupo > iMovidos, "el cupo sube DESPUÉS de mover");
  assert.match(activa, /WHERE e\.h <= v_faltan/);
  assert.match(activa, /v_t_piso\[1\] AND v_t_hasta\[1\] > v_faltan/);
  assert.match(activa, /traslados_cola_conteo\(p_grupo, v_sesion\.usuario\)/);
  assert.match(activa, /NOT v_pequeno AND v_t_piso\[1\]/);
  assert.match(r, /pg_advisory_xact_lock/);
  assert.match(r, /v_bucket_urgente CONSTANT integer := 5;/);
});

test("069 reclamar_extra: solo propaga la lista a reclamar y conserva el rollback del +40 vacío", () => {
  const f = f069("traslados_reclamar_extra");
  assert.match(f, /traslados_reclamar\(p_grupo, p_usuario, p_cupo_inicial, p_cupo_extra, true, p_umbral_pequeno, p_categorias_piso\)/);
  assert.match(f, /RAISE EXCEPTION 'TRASLADOS_COLA_VACIA'/);
  assert.match(f, /traslados_cola_conteo\(p_grupo, p_usuario\)/);
});

test("069 repartir (piso activo): bloque robable entero, <= tanda, salto de los que no caben", () => {
  const f = f069("traslados_repartir");
  const activa = f.slice(f.indexOf("-- 069: piso activo"));
  assert.match(activa, /traslados_reclamar\(p_grupo, p_usuario, p_cupo_inicial, 0, false, p_umbral_pequeno, p_categorias_piso\)/);
  assert.match(activa, /bl\.todo_entero AND bl\.tam <= v_tanda/);
  assert.match(activa, /IF v_tomadas \+ v_t\.tam <= v_n THEN/);
  assert.match(activa, /EXIT WHEN v_tomadas >= v_n;/);
  assert.match(activa, /FROM unnest\(v_desp, v_cod\) AS e\(despacho_id, codigo_item\)/);
  assert.match(activa, /v_n := LEAST\(v_sin_tocar \/ 2, v_tanda\)/);
  // Mismo orden que el universo de tramos.
  assert.match(activa, /ORDER BY MIN\(COALESCE\(i\.bucket, 99\)\) ASC, MAX\(COALESCE\(i\.consumo_destino, 0\)\) DESC,\s+traslados_clave_codigo\(i\.codigo_item::text\) COLLATE "C" ASC,\s+i\.codigo_item::text COLLATE "C" ASC,\s+i\.despacho_id ASC/);
});

test("069 vista previa: STABLE, sin advisory lock ni escrituras, misma excepción que reclamar", () => {
  const b = bloque(sql, "traslados_previsualizar_cola");
  assert.match(b, /\bSTABLE\b/);
  const f = cuerpo(sql, "traslados_previsualizar_cola");
  assert.doesNotMatch(f, /pg_advisory_xact_lock|\bINSERT\b|\bUPDATE\b|\bDELETE\b|FOR UPDATE/);
  assert.match(f, /v_cupo := GREATEST\(v_cupo, v_en_uso \+ v_n\)/);
  assert.match(f, /'cola_restante', GREATEST\(v_libres - v_n, 0\)/);
  assert.match(f, /v_t_piso\[1\] AND v_t_hasta\[1\] > v_faltan/);
});

test("069: STABLE en tramos, IMMUTABLE en norm, SECURITY DEFINER y search_path", () => {
  assert.match(bloque(sql, "traslados_cola_tramos"), /\bSTABLE\b/);
  assert.match(bloque(sql, "traslados_norm_categoria"), /\bIMMUTABLE\b/);
  assert.doesNotMatch(bloque(sql, "traslados_norm_categoria"), /SECURITY DEFINER/);
  for (const n of ["traslados_cola_tramos", "traslados_reclamar", "traslados_reclamar_extra", "traslados_repartir", "traslados_previsualizar_cola"]) {
    assert.match(bloque(sql, n), /SECURITY DEFINER/, n);
  }
  assert.equal((sql.match(/SET search_path = public, pg_temp/g) || []).length, 6);
});

test("069: firmas nuevas con p_categorias_piso AL FINAL y DEFAULT NULL", () => {
  for (const n of ["traslados_reclamar", "traslados_reclamar_extra", "traslados_repartir", "traslados_previsualizar_cola"]) {
    assert.match(bloque(sql, n), /p_categorias_piso\s+text\[\]\s+DEFAULT NULL\s*\) RETURNS jsonb/, n);
  }
  assert.match(bloque(sql, "traslados_cola_tramos"), /p_categorias_piso\s+text\[\]\s+DEFAULT NULL,\s*p_tam_bloque\s+integer DEFAULT 120/);
});

test("069: REVOKE / GRANT de las 6 firmas, solo service_role", () => {
  for (const firma of [
    "traslados_norm_categoria\\(text\\)",
    "traslados_cola_tramos\\(uuid, text, text\\[\\], integer\\)",
    "traslados_reclamar\\(uuid, text, integer, integer, boolean, integer, text\\[\\]\\)",
    "traslados_reclamar_extra\\(uuid, text, integer, integer, integer, text\\[\\]\\)",
    "traslados_repartir\\(uuid, text, integer, integer, integer, integer, text\\[\\]\\)",
    "traslados_previsualizar_cola\\(uuid, text, integer, integer, text\\[\\]\\)",
  ]) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${firma} FROM PUBLIC, anon, authenticated;`), firma);
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${firma} TO service_role;`), firma);
  }
  assert.doesNotMatch(sql, /COMMENT ON FUNCTION/);
});

test("069: la consulta final verifica 2 funciones nuevas, 4 con p_categorias_piso y 0 ejecutables por anon", () => {
  for (const alias of [
    "funciones_nuevas_esperadas_2",
    "una_firma_por_funcion_esperadas_4",
    "version_069_esperadas_4",
    "ejecutables_por_anon_esperadas_0",
  ]) {
    assert.ok(completo.includes(alias), alias);
  }
  assert.match(completo, /pg_get_functiondef\(p\.oid\) ~ 'p_categorias_piso'/);
});

test("069: el archivo de checks contiene B1..B19 y termina en TODOS OK con error controlado", () => {
  for (let n = 1; n <= 19; n += 1) {
    assert.match(checks, new RegExp(`'B${n} `), `falta el check B${n}`);
  }
  assert.match(checks, /^BEGIN;/m);
  assert.match(checks, /ROLLBACK;\s*$/);
  assert.match(checks, /RAISE EXCEPTION '069_bloque_piso_checks RESULTADO: TODOS OK \(% checks\)/);
  assert.match(checks, /069_bloque_piso_checks RESULTADO: HAY FALLAS/);
  // B9 compara contra copias de la 067 (cuerpos al pie de la letra).
  assert.match(checks, /pg_temp\.reclamar_067/);
  assert.match(checks, /pg_temp\.prev_067/);
  const r067 = cuerpo(s067, "traslados_reclamar");
  const copia = checks.slice(checks.indexOf("CREATE FUNCTION pg_temp.reclamar_067("));
  assert.ok(sinEsp(copia).includes(sinEsp(r067)), "el cuerpo copiado de reclamar debe ser el de la 067");
  const p067 = cuerpo(s067, "traslados_previsualizar_cola");
  assert.ok(sinEsp(checks).includes(sinEsp(p067)), "el cuerpo copiado de la vista previa debe ser el de la 067");
});
