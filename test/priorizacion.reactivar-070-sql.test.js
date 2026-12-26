import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sinComentariosSql } from "./helpers/sqlSinComentarios.js";

/* =============================================================================
   Contrato ESTATICO de sql/070 (reactivar una parte congelada con el grupo ya cerrado) y de su
   rollback, que restaura el cuerpo de la 056.
   ============================================================================= */

const leer = (f) => readFileSync(new URL(`../sql/${f}`, import.meta.url), "utf8").replace(/\r/g, "");
const s056 = leer("056_cerrar_traslado_sin_recolectar.sql");
const s070 = leer("070_reactivar_parte_reabre_grupo.sql");
const rollback = leer("070_rollback.sql");
const norm = (t) => sinComentariosSql(t).replace(/\s+/g, " ");
const FIRMA = "traslados_reactivar_parte_cerrada\\(uuid, uuid, text\\)";

function funcion(src) {
  const i = src.indexOf("CREATE OR REPLACE FUNCTION traslados_reactivar_parte_cerrada(");
  assert.ok(i >= 0, "falta la función");
  return src.slice(i, src.indexOf("$$;", src.indexOf("AS $$", i) + 5) + 3);
}

test("070 y rollback: una transacción, guarda de instalación, permisos y NOTIFY", () => {
  for (const src of [s070, rollback]) {
    const sql = sinComentariosSql(src);
    assert.equal((sql.match(/^BEGIN;/gm) || []).length, 1);
    assert.equal((sql.match(/^COMMIT;/gm) || []).length, 1);
    assert.match(sql, /requiere la 056/);
    assert.match(sql, /idx_grupos_abierto_unico/);
    assert.match(norm(src), new RegExp(`REVOKE ALL ON FUNCTION ${FIRMA} FROM PUBLIC, anon, authenticated;`));
    assert.match(norm(src), new RegExp(`GRANT EXECUTE ON FUNCTION ${FIRMA} TO service_role;`));
    assert.match(sql, /NOTIFY pgrst, 'reload schema';/);
    assert.match(norm(funcion(src)), /SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '5s'/);
    assert.doesNotMatch(sql, /\b(DELETE FROM|TRUNCATE|DROP TABLE|ALTER TABLE)\b/i);
  }
});

test("rollback 070: el cuerpo es literalmente el de la 056", () => {
  assert.equal(funcion(rollback), funcion(s056));
});

test("070: ya no rechaza el grupo cerrado; mueve al abierto de la ruta o reabre el propio", () => {
  const n = norm(funcion(s070));
  assert.doesNotMatch(n, /TRASLADOS_GRUPO_CERRADO/);
  assert.match(n, /WHERE g\.id <> v_grupo\.id AND g\.estado = 'abierto' AND g\.origen = v_grupo\.origen AND g\.destino = v_grupo\.destino;/);
  assert.match(n, /UPDATE traslados_grupos SET estado = 'abierto', cerrado_at = NULL WHERE id = v_grupo\.id;/);
  assert.match(n, /WHEN unique_violation THEN RAISE EXCEPTION 'TRASLADOS_GRUPO_REABRIR_CONFLICTO'/);
  assert.match(n, /grupo_id = v_gdst\.id, publicado_at = CASE WHEN v_movido THEN clock_timestamp\(\) ELSE publicado_at END, parte_num = CASE WHEN v_movido/);
  for (const campo of ["grupo_id", "grupo_reabierto", "movido_a_grupo"]) assert.ok(n.includes(`'${campo}'`), campo);
});

test("070: locks en el orden de la 059 (origen, parte, destino) y nada se reabre antes de validar", () => {
  const n = norm(funcion(s070));
  const orden = [
    "pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo))",
    "FROM traslados_grupos WHERE id = p_grupo FOR UPDATE",
    "FROM traslados_despachos WHERE id = p_parte FOR UPDATE",
    "TRASLADOS_NO_REACTIVABLE",
    "pg_advisory_xact_lock(hashtext('traslados_grupo:' || v_gdst.id))",
    "WHERE g.id = v_gdst.id FOR UPDATE",
    "UPDATE traslados_items",
  ].map((t) => n.indexOf(t));
  assert.ok(orden.every((p) => p >= 0), String(orden));
  assert.deepEqual(orden, [...orden].sort((a, b) => a - b));
});

test("070: el cierre automático bloquea, exige abierto, reevalúa la regla y recién ahí cierra", () => {
  const n = norm(s070);
  const ini = n.indexOf("CREATE OR REPLACE FUNCTION traslados_cerrar_grupo_si_terminado(");
  const f = n.slice(ini, n.indexOf("$$;", ini));
  assert.match(f, /SECURITY DEFINER SET search_path = public, pg_temp SET lock_timeout = '5s'/);
  const orden = [
    "pg_advisory_xact_lock(hashtext('traslados_grupo:' || p_grupo))",
    "WHERE id = p_grupo FOR UPDATE",
    "v_grupo.estado <> 'abierto'",
    "d.estado NOT IN ('Recolectado', 'En_recepcion', 'Auditado', 'Rechazado', 'Recibido_con_inconsistencia')",
    "NOT (d.inactivo IS TRUE AND d.cerrado_sin_recolectar_at IS NOT NULL)",
    "UPDATE traslados_grupos SET estado = 'cerrado', cerrado_at = now() WHERE id = p_grupo;",
  ].map((t) => f.indexOf(t));
  assert.ok(orden.every((p) => p >= 0), String(orden));
  assert.deepEqual(orden, [...orden].sort((a, b) => a - b));
  assert.match(n, /REVOKE ALL ON FUNCTION traslados_cerrar_grupo_si_terminado\(uuid\) FROM PUBLIC, anon, authenticated;/);
  assert.match(n, /GRANT EXECUTE ON FUNCTION traslados_cerrar_grupo_si_terminado\(uuid\) TO service_role;/);
  assert.match(norm(rollback), /DROP FUNCTION IF EXISTS traslados_cerrar_grupo_si_terminado\(uuid\);/);
});
