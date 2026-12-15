import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/061_priorizacion_urgente_primero.sql (urgente primero, por categoría).
   La 061 redefine `traslados_reclamar` (cuerpo de la 055) y `traslados_repartir` (cuerpo de la 054
   de categoría) añadiendo SOLO el nivel de urgencia (bucket 1..5; NULL = no urgente).
   `traslados_liberar` no se toca. El comportamiento real va en sql/tests/061_urgente_primero_checks.sql.
   ============================================================================= */

const leer = (f) => readFileSync(new URL(`../sql/${f}`, import.meta.url), "utf8");
const completo = leer("061_priorizacion_urgente_primero.sql");
const checks = leer("tests/061_urgente_primero_checks.sql");
const sql = sinComentariosSql(completo);
const norm = (t) => t.replace(/\s+/g, " ").trim();

function funcionDe(texto, nombre) {
  const limpio = sinComentariosSql(texto);
  const ini = limpio.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(ini >= 0, `falta ${nombre}`);
  const a = limpio.indexOf("AS $$", ini);
  assert.ok(a > ini, `${nombre}: falta AS $$`);
  const b = limpio.indexOf("\n$$;", a + 5);
  assert.ok(b > a, `${nombre}: falta el cierre $$; en su propia linea`);
  const siguiente = limpio.indexOf("CREATE OR REPLACE FUNCTION", ini + 10);
  assert.ok(siguiente < 0 || b < siguiente, `${nombre}: el cierre cae en otra funcion`);
  return { cabecera: norm(limpio.slice(ini, a)), cuerpo: limpio.slice(a + 5, b) };
}

test("los delimitadores $$ van en pares y cada funcion tiene el suyo", () => {
  assert.equal((sql.match(/\$\$/g) || []).length % 2, 0);
  assert.equal((sql.match(/\$\$/g) || []).length, 6, "DO + reclamar + repartir, abrir y cerrar");
  assert.doesNotMatch(sql, /^\$;/m);
  assert.equal((sql.match(/^AS \$\$$/gm) || []).length, 2);
  assert.equal((sql.match(/^\$\$;$/gm) || []).length, 2);
});

test("redefine solo reclamar y repartir, con las mismas cabeceras (sin sobrecargas)", () => {
  assert.equal((sql.match(/CREATE OR REPLACE FUNCTION/g) || []).length, 2);
  assert.equal(funcionDe(completo, "traslados_reclamar").cabecera,
    funcionDe(leer("055_priorizacion_reclamar_categoria_reabrir.sql"), "traslados_reclamar").cabecera);
  assert.equal(funcionDe(completo, "traslados_repartir").cabecera,
    funcionDe(leer("054_priorizacion_por_categoria.sql"), "traslados_repartir").cabecera);
  assert.doesNotMatch(sql, /FUNCTION traslados_liberar/);
});

test("el umbral de urgencia es una constante única (5) por función", () => {
  for (const nombre of ["traslados_reclamar", "traslados_repartir"]) {
    const c = norm(funcionDe(completo, nombre).cuerpo);
    assert.equal((c.match(/v_bucket_urgente CONSTANT integer := 5;/g) || []).length, 1, nombre);
    assert.match(c, /\(MIN\((COALESCE\(f\.bucket, 99\)|b)\) <= v_bucket_urgente\) AS urg/, nombre);
  }
});

test("reclamar: urgente primero y, dentro de cada nivel, el orden de la 055", () => {
  const c = norm(funcionDe(completo, "traslados_reclamar").cuerpo);
  assert.match(c, /JOIN categorias k ON k\.cat = u\.cat AND k\.urg = u\.urg/);
  assert.match(c, /GROUP BY u\.cat, u\.urg/);
  assert.match(c, /ORDER BY u\.urg DESC, k\.nivel, k\.ultima DESC NULLS LAST, k\.b, k\.c DESC, k\.cat, u\.b, u\.c DESC, u\.codigo_item, u\.despacho_id LIMIT v_faltan/);
  assert.match(c, /COALESCE\(i\.bucket, 99\)\s+AS b/);
  for (const t of ["TRASLADOS_GRUPO_CERRADO", "TRASLADOS_SESION_TERMINADA", "TRASLADOS_USUARIO_VACIO", "v_sin_tocar"]) assert.ok(c.includes(t), t);
});

test("reclamar: fuera del nivel de urgencia el cuerpo es el de la 055", () => {
  const nuevo = funcionDe(completo, "traslados_reclamar").cuerpo;
  const base = funcionDe(leer("055_priorizacion_reclamar_categoria_reabrir.sql"), "traslados_reclamar").cuerpo;
  const cambios = [
    ["DECLARE v_sesion", "DECLARE v_bucket_urgente CONSTANT integer := 5; v_sesion"],
    ["MIN(cat) AS cat FROM cand", "MIN(cat) AS cat, (MIN(b) <= v_bucket_urgente) AS urg FROM cand"],
    ["SELECT u.cat, MIN(u.b) AS b,", "SELECT u.cat, u.urg, MIN(u.b) AS b,"],
    ["ON o.cat = u.cat GROUP BY u.cat", "ON o.cat = u.cat GROUP BY u.cat, u.urg"],
    ["JOIN categorias k ON k.cat = u.cat ORDER BY k.nivel,", "JOIN categorias k ON k.cat = u.cat AND k.urg = u.urg ORDER BY u.urg DESC, k.nivel,"],
  ];
  let esperado = norm(base);
  for (const [a, b] of cambios) {
    assert.equal(esperado.split(a).length, 2, `la 055 debe tener exactamente una vez: ${a}`);
    esperado = esperado.replace(a, () => b);
  }
  assert.equal(norm(nuevo), esperado);
});

test("repartir: las unidades urgentes del donante pasan primero, categorías enteras dentro", () => {
  const c = norm(funcionDe(completo, "traslados_repartir").cuerpo);
  assert.match(c, /SELECT cat, urg, MIN\(b\) AS b, MAX\(c\) AS c FROM unidades GROUP BY cat, urg/);
  assert.match(c, /JOIN urgencia g ON g\.cat = u\.cat AND g\.urg = u\.urg ORDER BY u\.urg DESC, CASE WHEN u\.urg THEN false ELSE k\.empezada END, CASE WHEN u\.urg THEN g\.b END ASC, CASE WHEN u\.urg THEN g\.c END DESC, /);
  assert.match(c, /CASE WHEN NOT u\.urg THEN g\.b END DESC, CASE WHEN NOT u\.urg THEN g\.c END ASC, CASE WHEN NOT u\.urg THEN u\.cat END DESC, u\.b DESC, u\.c ASC, u\.codigo_item DESC, u\.despacho_id DESC LIMIT v_n/);
  assert.match(c, /traslados_reclamar\(p_grupo, p_usuario, p_cupo_inicial, 0, false\)/);
  assert.match(c, /'robados', v_unidades/);
});

test("ambas: SECURITY DEFINER, search_path, lock_timeout y el lock del grupo como primera sentencia", () => {
  for (const nombre of ["traslados_reclamar", "traslados_repartir"]) {
    const { cabecera, cuerpo } = funcionDe(completo, nombre);
    assert.match(cabecera, /SECURITY DEFINER/, nombre);
    assert.match(cabecera, /SET search_path = public, pg_temp/, nombre);
    assert.match(cabecera, /SET lock_timeout = '5s'/, nombre);
    const primera = cuerpo.slice(cuerpo.indexOf("BEGIN") + 5).trim();
    assert.ok(primera.startsWith("PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));"), nombre);
  }
});

test("guarda de instalación (054 + 055), grants solo a service_role y archivos en LF", () => {
  assert.match(sql, /061 necesita la 047, la 053, la 054 y la 055 aplicadas antes/);
  assert.match(sql, /061 va DESPUÉS de 054_priorizacion_por_categoria\.sql/);
  assert.match(sql, /061 va DESPUÉS de 055_priorizacion_reclamar_categoria_reabrir\.sql/);
  for (const firma of ["traslados_reclamar\\(uuid, text, integer, integer, boolean\\)", "traslados_repartir\\(uuid, text, integer, integer, integer\\)"]) {
    assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${firma}\\s+FROM PUBLIC, anon, authenticated;`));
    assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${firma}\\s+TO service_role;`));
  }
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
  assert.equal(completo.includes("\r"), false);
  assert.equal(checks.includes("\r"), false);
});

test("los checks manuales terminan en ROLLBACK, sin DDL real, y cubren U1..U8", () => {
  const c = sinComentariosSql(checks);
  assert.match(c, /^BEGIN;/m);
  assert.match(c.trim(), /ROLLBACK;$/);
  assert.doesNotMatch(c, /\b(ALTER|TRUNCATE|DROP|LOCK TABLE|CREATE INDEX)\b/i);
  for (const k of ["U1", "U2", "U3", "U4", "U5", "U6", "U7", "U8", "U9", "U10"]) assert.ok(c.includes(`'${k} `), `falta ${k}`);
  assert.match(c, /061_urgente_primero_checks RESULTADO: TODOS OK/);
});
