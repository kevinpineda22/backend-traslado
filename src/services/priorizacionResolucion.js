import * as DespachoModel from "../models/Despacho.model.js";
import { esSesionMasReciente } from "./sesionReciente.js";

/* =============================================================================
   Reglas puras de la resolución de una parte (spec R9.2, R9.5 y R8.1). Sin base de datos:
   reciben los renglones de UNA parte y el estado de la sesión de cada usuario.

   Un renglón "sin tocar" es el de `esMovibleAParte2` (el mismo predicado de la 047 y de
   dividir). Una parte está RESUELTA cuando no le queda ningún sin tocar que esté sin dueño
   (cola) o en manos de una sesión `activa`. Lo sin tocar de una sesión `terminada` o
   `liberada` (renglones varados en una unidad ya tocada) NO bloquea. Solo lo de una sesión
   `terminada` se clasifica al cerrar; lo de una `liberada` NUNCA se clasifica (R8.1 / R5.5a):
   clasificarlo fabricaría novedades que nadie declaró.
   ============================================================================= */

const normalizar = (s) => String(s ?? "").trim().toLowerCase();

/** Estados de sesión cuyos renglones sin tocar se clasifican al cerrar la parte (R8.1): solo `terminada`. */
const ESTADOS_CLASIFICABLES = new Set(["terminada"]);

/** Estados de sesión cuyos renglones sin tocar NO bloquean la resolución de la parte (R9.2). */
// Exportado: el SQL de la compuerta (050) repite este literal y un test estatico los compara.
export const ESTADOS_NO_BLOQUEANTES = new Set(["terminada", "liberada"]);

/**
 * `usuario (minúsculas) → estado` con la sesión MÁS RECIENTE de cada uno (un usuario puede
 * tener varias en el grupo: una `liberada` antigua y una `activa` nueva).
 * @param {{usuario: string, estado: string, abierta_at?: string}[]} sesiones
 * @returns {Map<string, string>}
 */
export function estadoPorUsuario(sesiones) {
  const ultima = new Map();
  for (const s of sesiones || []) {
    const clave = normalizar(s.usuario);
    if (!clave) continue;
    const previa = ultima.get(clave);
    if (!previa || esSesionMasReciente(s, previa)) ultima.set(clave, s);
  }
  return new Map([...ultima].map(([usuario, s]) => [usuario, s.estado]));
}

/**
 * Resolución de una parte.
 *
 * Un dueño SIN sesión conocida (dato inconsistente) se trata como bloqueante: nunca se
 * asume que está resuelto lo que no se puede explicar.
 *
 * @param {object[]} filas - renglones de la parte (`asignado_a`, `cantidad_despachador`, `motivo`, `agotado`)
 * @param {Map<string,string>} estados - de `estadoPorUsuario`
 * @returns {{resuelta: boolean, estado: "resuelta"|"esperando"|"bloqueada_por_usuario",
 *   en_cola: number, bloqueada_por: string[], total: number}}
 */
export function calcularResolucion(filas, estados) {
  let enCola = 0;
  const bloqueadores = new Map();
  for (const f of filas) {
    if (!DespachoModel.esMovibleAParte2(f)) continue;
    if (!f.asignado_a) {
      enCola += 1;
      continue;
    }
    const clave = normalizar(f.asignado_a);
    const estado = estados.get(clave);
    if (!ESTADOS_NO_BLOQUEANTES.has(estado) && !bloqueadores.has(clave)) {
      bloqueadores.set(clave, String(f.asignado_a).trim());
    }
  }
  const bloqueada_por = [...bloqueadores.values()];
  const resuelta = enCola === 0 && bloqueada_por.length === 0;
  return {
    resuelta,
    estado: resuelta ? "resuelta" : bloqueada_por.length > 0 ? "bloqueada_por_usuario" : "esperando",
    en_cola: enCola,
    bloqueada_por,
    total: filas.length,
  };
}

/** Texto para el admin (R9.5): quién bloquea o cuánto hay en cola. */
export function mensajeResolucion(r) {
  if (r.resuelta) return "Resuelta.";
  if (r.bloqueada_por.length > 0) {
    return `Parte bloqueada por usuario ${r.bloqueada_por.join(", ")}.`;
  }
  return `Esperando: ${r.en_cola} renglón(es) sin asignar en la cola.`;
}

/**
 * Usuarios (minúsculas) cuyos renglones sin tocar se clasifican al cerrar la parte (R8.1):
 * sesión `terminada`. Una `liberada` NO entra: sus renglones varados no se clasifican jamás
 * (R8.1 / R5.5a), aunque tampoco bloquean la resolución.
 * @param {Map<string,string>} estados
 * @returns {Set<string>}
 */
export function usuariosClasificables(estados) {
  return new Set([...estados].filter(([, e]) => ESTADOS_CLASIFICABLES.has(e)).map(([u]) => u));
}

/** Usuarios (minúsculas) con la sesión más reciente `activa`: lo que retienen sigue en sus manos (R8.1). */
export function usuariosActivos(estados) {
  return new Set([...estados].filter(([, e]) => e === "activa").map(([u]) => u));
}

/** ¿El renglón lo retiene alguien de `activos`? Sin dueño (legado) o con otro dueño: no. */
export function esDeActiva(item, activos) {
  return Boolean(item.asignado_a) && activos.has(normalizar(item.asignado_a));
}

/** ¿El renglón pertenece a alguien de `clasificables`? Sin dueño o con otro dueño: no. */
export function esDeClasificable(item, clasificables) {
  return Boolean(item.asignado_a) && clasificables.has(normalizar(item.asignado_a));
}

/**
 * ¿Alguien atendió esta parte? Hay un renglón TOCADO (contado, con motivo o agotado) o retenido
 * por una sesión `terminada` (lo suyo se clasifica al cerrar). Lo que solo retiene una sesión
 * `activa` sin tocar vuelve a la cola al soltarla, y lo varado de una `liberada` no se clasifica:
 * ninguno de los dos cuenta como atención.
 * Es de SOLO LECTURA: el admin lo consulta antes de soltar a nadie.
 */
export function tieneAtencion(filas, estados) {
  const clasificables = usuariosClasificables(estados);
  return filas.some((f) => !DespachoModel.esMovibleAParte2(f) || esDeClasificable(f, clasificables));
}
