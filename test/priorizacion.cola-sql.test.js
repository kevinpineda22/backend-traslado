import { test, mock, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTÁTICO de sql/047_priorizacion_cola.sql (S4a.1 / S4a.2).

   No ejecuta SQL (la migración la corre el usuario a mano). Ata por texto lo que se
   rompe en silencio si alguien lo toca:
     · el lock por grupo es la PRIMERA sentencia de cada función de escritura, con la MISMA
       clave en todas;
     · nada de SKIP LOCKED;
     · SECURITY DEFINER + search_path fijo + REVOKE/GRANT con la firma exacta;
     · aditivo e idempotente (nada que rompa al backend de producción que no las conoce);
     · el criterio "sin tocar" coincide con `esMovibleAParte2` (Despacho.model.js).
   El comportamiento real (orden, cupo, swap...) se prueba con sql/tests/047_cola_checks.sql.
   ============================================================================= */

const RUTA = new URL("../sql/047_priorizacion_cola.sql", import.meta.url);
const sqlCompleto = readFileSync(RUTA, "utf8");
// Sin comentarios de línea: los encabezados mencionan SKIP LOCKED, DROP, etc. a propósito.
const sql = sinComentariosSql(sqlCompleto);

const ESCRITURA = [
  "traslados_reclamar",
  "traslados_liberar",
  "traslados_terminar",
  "traslados_publicar_parcial",
  "traslados_mover_a_continuacion",
];
const FIRMAS = {
  traslados_item_sin_tocar: "numeric, text, boolean",
  traslados_reclamar: "uuid, text, integer, integer, boolean",
  traslados_liberar: "uuid, text, text, text",
  traslados_terminar: "uuid, text",
  traslados_publicar_parcial: "uuid, uuid[], uuid",
  traslados_mover_a_continuacion: "uuid, uuid",
};

/** Cuerpo `$$ ... $$` de la función `nombre`. */
function cuerpo(nombre) {
  const ini = sql.indexOf(`CREATE OR REPLACE FUNCTION ${nombre}(`);
  assert.ok(ini >= 0, `falta CREATE OR REPLACE FUNCTION ${nombre}`);
  const a = sql.indexOf("$$", ini);
  const b = sql.indexOf("$$", a + 2);
  return { cabecera: sql.slice(ini, a), cuerpo: sql.slice(a + 2, b) };
}

let esMovibleAParte2;
before(async () => {
  const mayor = Number(process.versions.node.split(".")[0]);
  const exportaciones = { supabase: { from: () => ({}), rpc: async () => ({}) } };
  mock.module(
    "../src/config/supabase.js",
    mayor >= 24 ? { exports: exportaciones } : { namedExports: exportaciones },
  );
  ({ esMovibleAParte2 } = await import("../src/models/Despacho.model.js"));
});

for (const nombre of ESCRITURA) {
  test(`${nombre}: lock por grupo como PRIMERA sentencia, clave común`, () => {
    const { cabecera, cuerpo: c } = cuerpo(nombre);
    assert.match(cabecera, /SECURITY DEFINER/);
    assert.match(cabecera, /SET search_path = public, pg_temp/);
    const primera = c.match(/BEGIN\s+([\s\S]*?;)/)[1].replace(/\s+/g, " ").trim();
    assert.equal(
      primera,
      "PERFORM pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo));",
      "la primera sentencia es el lock",
    );
    const segunda = c.match(/BEGIN\s+[\s\S]*?;\s+(IF[\s\S]*?END IF;)/)[1].replace(/\s+/g, " ");
    assert.match(segunda, /IF p_grupo IS NULL THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REQUERIDO'; END IF;/, nombre);
  });
}

test("ninguna función usa SKIP LOCKED (con ORDER BY + LIMIT entregaría filas que no son las primeras)", () => {
  assert.doesNotMatch(sql, /SKIP\s+LOCKED/i);
});

test("las filas se toman con FOR UPDATE plano en orden de prioridad (bucket ASC, consumo DESC)", () => {
  for (const nombre of ["traslados_reclamar", "traslados_liberar", "traslados_mover_a_continuacion"]) {
    const { cuerpo: c } = cuerpo(nombre);
    assert.match(c, /FOR UPDATE OF i/, nombre);
    assert.match(
      c.replace(/\s+/g, " "),
      /ORDER BY COALESCE\(i\.bucket, 99\), COALESCE\(i\.consumo_destino, 0\) DESC/,
      nombre,
    );
  }
});

test("REVOKE a PUBLIC/anon/authenticated y GRANT a service_role con la firma exacta de cada función", () => {
  for (const [nombre, firma] of Object.entries(FIRMAS)) {
    const revoke = new RegExp(
      `REVOKE ALL ON FUNCTION ${nombre}\\(${firma.replace(/[[\]]/g, "\\$&")}\\)\\s+FROM PUBLIC, anon, authenticated;`,
    );
    const grant = new RegExp(
      `GRANT EXECUTE ON FUNCTION ${nombre}\\(${firma.replace(/[[\]]/g, "\\$&")}\\)\\s+TO service_role;`,
    );
    assert.match(sql, revoke, `REVOKE ${nombre}`);
    assert.match(sql, grant, `GRANT ${nombre}`);
  }
  assert.doesNotMatch(sql, /TO\s+(anon|authenticated|PUBLIC)\b/i);
});

test("aditivo e idempotente: IF NOT EXISTS / OR REPLACE y nada destructivo fuera de los comentarios", () => {
  assert.doesNotMatch(sql, /\bDROP\b|\bTRUNCATE\b|(?<!ON )\bDELETE\b/i);
  for (const m of sql.matchAll(/CREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX)\s+(?!IF NOT EXISTS)/gi)) {
    assert.fail(`CREATE ${m[1]} sin IF NOT EXISTS`);
  }
  for (const m of sql.matchAll(/CREATE\s+FUNCTION/gi)) assert.fail(`CREATE FUNCTION sin OR REPLACE: ${m[0]}`);
  // Columnas nuevas de tablas existentes: NULLables y sin default (inofensivas para prod).
  const alter = sql.match(/ALTER TABLE traslados_items[\s\S]*?;/)[0];
  assert.match(alter, /ADD COLUMN IF NOT EXISTS asignado_a\s+text,/);
  assert.match(alter, /ADD COLUMN IF NOT EXISTS asignado_at timestamptz;/);
  assert.doesNotMatch(alter, /NOT NULL|DEFAULT/i);
  const alters = [...sql.matchAll(/ALTER TABLE (\w+)([^;]*);/gi)].map((m) => [m[1], m[2].trim()]);
  assert.deepEqual(
    alters.map((a) => a[0]),
    ["traslados_items", "traslados_grupo_sesiones"],
    "solo toca traslados_items y habilita RLS en la tabla nueva",
  );
  assert.equal(alters[1][1], "ENABLE ROW LEVEL SECURITY");
});

test("tabla de sesiones: FK con CASCADE, estados válidos y única parcial (grupo, lower(usuario)) WHERE activa", () => {
  const t = sql.match(/CREATE TABLE IF NOT EXISTS traslados_grupo_sesiones \([\s\S]*?\n\);/)[0];
  assert.match(t, /grupo_id\s+uuid NOT NULL REFERENCES traslados_grupos\(id\) ON DELETE CASCADE/);
  assert.match(t, /CHECK \(estado IN \('activa', 'terminada', 'liberada'\)\)/);
  assert.match(
    sql.replace(/\s+/g, " "),
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_grupo_sesiones_activa_unica ON traslados_grupo_sesiones \(grupo_id, lower\(usuario\)\) WHERE estado = 'activa';/,
  );
  assert.match(
    sql.replace(/\s+/g, " "),
    /CREATE INDEX IF NOT EXISTS idx_items_despacho_asignado ON traslados_items \(despacho_id, asignado_a\);/,
  );
});

test("liberar nunca clasifica y terminar no desasigna", () => {
  const { cuerpo: lib } = cuerpo("traslados_liberar");
  // Las únicas columnas de items que escribe son asignado_a / asignado_at.
  for (const m of lib.matchAll(/UPDATE traslados_items\s+SET([\s\S]*?)WHERE/g)) {
    const columnas = [...m[1].matchAll(/(\w+)\s*=/g)].map((x) => x[1]).sort();
    assert.deepEqual(columnas, ["asignado_a", "asignado_at"]);
  }
  const { cuerpo: ter } = cuerpo("traslados_terminar");
  assert.doesNotMatch(ter, /UPDATE traslados_items/, "terminar deja los renglones asignados");
});

test("publicar_parcial fija publicado_at = now() de la parte nueva", () => {
  const { cuerpo: c } = cuerpo("traslados_publicar_parcial");
  assert.match(c.replace(/\s+/g, " "), /'Creado', now\(\), now\(\), p_grupo/);
});

/* ── Paridad del criterio "sin tocar" con esMovibleAParte2 ─────────────────── */

test("traslados_item_sin_tocar replica el texto del criterio de esMovibleAParte2 (En_recoleccion)", () => {
  const { cuerpo: c } = cuerpo("traslados_item_sin_tocar");
  assert.equal(
    c.replace(/\s+/g, " ").trim(),
    "SELECT (p_cantidad IS NULL OR p_cantidad = 0) AND NULLIF(p_motivo, '') IS NULL AND p_agotado IS NOT TRUE",
  );
  const { cabecera } = cuerpo("traslados_item_sin_tocar");
  assert.match(cabecera, /IMMUTABLE/);
  assert.doesNotMatch(cabecera, /search_path/, "pura: sin search_path para poder inlinarse");
});

/** Evalúa la expresión SQL de arriba sobre una fila, con la semántica de SQL (NULL, 0). */
function sinTocarSql({ cantidad_despachador, motivo, agotado }) {
  const cantidadNula = cantidad_despachador == null;
  // `NULLIF(p_motivo, '') IS NULL`: '' cuenta como sin motivo (igual que `!item.motivo`); '  ' NO.
  return (cantidadNula || Number(cantidad_despachador) === 0) && (motivo == null || motivo === "") && agotado !== true;
}

test("paridad: misma respuesta que esMovibleAParte2 en las combinaciones que escribe la base", () => {
  const cantidades = [null, 0, "0", 0.0, 1, 12.5];
  const motivos = [null, "", "  ", "sin_stock", "surtido_parcial", "inventario_inflado"];
  const agotados = [false, true, null];
  let casos = 0;
  for (const cantidad_despachador of cantidades)
    for (const motivo of motivos)
      for (const agotado of agotados) {
        const fila = { cantidad_despachador, motivo, agotado };
        assert.equal(
          sinTocarSql(fila),
          esMovibleAParte2(fila, "En_recoleccion"),
          `divergen en ${JSON.stringify(fila)}`,
        );
        casos++;
      }
  assert.equal(casos, 108);
});

test("la 047 declara explícitamente de dónde sale el criterio", () => {
  assert.match(sqlCompleto, /esMovibleAParte2/);
  assert.match(sqlCompleto, /src\/models\/Despacho\.model\.js/);
});

test("toda consulta que une despachos en las funciones de cola excluye los inactivos", () => {
  for (const nombre of ["traslados_reclamar", "traslados_liberar", "traslados_terminar"]) {
    const { cuerpo: c } = cuerpo(nombre);
    const joins = [...c.matchAll(/JOIN traslados_despachos d/g)].length;
    const filtros = [...c.matchAll(/d\.inactivo IS NOT TRUE/g)].length;
    assert.ok(joins > 0, nombre);
    assert.equal(filtros, joins, `${nombre}: ${joins} JOIN vs ${filtros} filtros de inactivo`);
  }
});

test("al final recarga el esquema de PostgREST (NOTIFY pgrst) para que el rpc vea las funciones", () => {
  assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
});

test("el encabezado habla de cinco funciones de escritura", () => {
  assert.match(sqlCompleto, /Las cinco funciones de escritura/);
  assert.doesNotMatch(sqlCompleto, /seis funciones/);
});

test("reclamar rechaza a quien terminó su lista y mudar a continuación no mueve una parte sin atender", () => {
  assert.match(cuerpo("traslados_reclamar").cuerpo, /TRASLADOS_SESION_TERMINADA/);
  assert.match(cuerpo("traslados_mover_a_continuacion").cuerpo, /origen_sin_atender/);
});

test("reclamar usa la MISMA regla de unidad que mover: excluye unidades con hermanos asignados o tocados", () => {
  const { cuerpo: c } = cuerpo("traslados_reclamar");
  const regla = /h\.asignado_a IS NOT NULL\s+OR NOT traslados_item_sin_tocar\(h\.cantidad_despachador, h\.motivo, h\.agotado\)/g;
  assert.equal([...c.matchAll(regla)].length, 3, "candidatas, FOR UPDATE y cola_restante");
});

test("el swap estampa al dueño con la grafía de su sesión ACTIVA, no con MIN(asignado_a)", () => {
  const { cuerpo: c } = cuerpo("traslados_liberar");
  assert.match(c, /s\.usuario\s+AS dueno/);
  assert.doesNotMatch(c, /MIN\(i\.asignado_a\)/);
});

test("mover_a_continuacion exige grupo abierto, igual que publicar", () => {
  const { cuerpo: c } = cuerpo("traslados_mover_a_continuacion");
  assert.match(c, /TRASLADOS_GRUPO_NO_ABIERTO/);
});
