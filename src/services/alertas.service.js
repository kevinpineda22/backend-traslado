import * as DespachoModel from "../models/Despacho.model.js";
import * as ColaModel from "../models/Cola.model.js";
import { obtenerAlertas } from "../models/Config.model.js";
import { tomarLock, liberarLock } from "./lock.service.js";
import { emailConfigurado } from "./email.service.js";
import {
  notificarSinIniciarRecoleccion,
  notificarSinIniciarAuditoria,
} from "./notificacionesTraslado.service.js";

/** Valor de `inactivado_por` (066) cuando inactiva el barrido automático y no una persona. */
export const INACTIVADO_POR_BARRIDO = "sistema (barrido automático)";

/* =============================================
   Barrido de alertas por inactividad

   POR QUÉ UN BARRIDO Y NO UN TEMPORIZADOR
   ───────────────────────────────────────
   La alerta se dispara por el paso del tiempo, no por una acción del usuario: hay
   que avisar justamente porque NADIE hizo nada. En serverless no existe un proceso
   vivo que pueda esperar 5 horas — la función atiende el request y muere. Así que
   alguien de afuera tiene que preguntar "¿hay algo vencido?" cada tanto: el cron
   de Vercel llama a GET /api/alertas/barrer cada 10 minutos.

   LAS TRES REGLAS
   ───────────────
   Todas miden `disponible_at` = desde cuándo el traslado espera que alguien lo
   tome (ver migración 013).

     1. recoleccion → 'Creado' vencido                        → correo (una vez)
     2. auditoria   → esperando auditor y SIN nadie atendiéndolo → correo (una vez)
     3. inactivar   → cualquiera de las dos vencida            → marca inactivo

   CÓMO SE SABE QUE "NADIE LO ESTÁ ATENDIENDO"
   Ni por el estado ni por `auditoria_iniciada_at`. El auditor cuenta TODO en el
   navegador (localStorage) y no toca el backend hasta que aprieta Comparar, así
   que durante todo el conteo el traslado se ve exactamente igual a uno abandonado:
   estado 'Recolectado' y `auditoria_iniciada_at` en NULL. Sin más señal, la regla 3
   congelaba traslados con el auditor contando, y al firmar se comía un 409.

   La señal es `auditoria_abierta_at` (migración 015), que se re-sella cada vez que
   el auditor abre o compara. Y se mide su FRESCURA, no su existencia: marcarlo como
   "ya abierto" para siempre dejaría al que abre y se va inmune a las tres reglas —
   invisible justo para lo que las alertas existen. Con la ventana de gracia, el que
   está contando queda protegido y el que abandonó vuelve a la cola.

   ORDEN: primero los correos, después la inactivación. Al revés, un traslado que
   cruza los dos umbrales en el mismo barrido se inactivaría antes de avisar y
   nadie se enteraría nunca de que existió.

   IDEMPOTENCIA
   ────────────
   Cada correo se marca en `alerta_*_at` y la consulta pide `IS NULL`, así el
   aviso sale UNA vez por traslado y por etapa. Sin eso, el cron de 10 minutos
   mandaría 6 correos por hora del mismo traslado hasta que alguien lo atienda —
   y una alerta que grita todo el tiempo es una alerta que se filtra a la papelera.

   Un lock corto evita que dos barridos superpuestos manden el mismo correo dos
   veces (el marcado no es atómico contra la lectura).
   ============================================= */

const LOCK = "alertas:barrido";
const LOCK_TTL_S = 120;

/** Etapas donde el traslado ESPERA a alguien, por tipo de alerta. */
const ESTADOS_ESPERA_DESPACHADOR = ["Creado"];
// Desde la 036 el primer conteo guardado pasa el traslado a 'En_recepcion'. Sigue
// en esta lista porque un auditor puede contar y abandonar: quien distingue "lo
// están atendiendo" de "está abandonado" es la frescura de `auditoria_abierta_at`
// (que cada conteo re-sella), no el estado.
const ESTADOS_ESPERA_AUDITOR = ["Recolectado", "En_recepcion"];

/**
 * Ventana de gracia del auditor: cuánto tiempo después de abrir un traslado se lo
 * considera "en manos de alguien". Un conteo de varios cientos de ítems puede
 * llevar más de una hora, así que el default es generoso — equivocarse para el
 * lado de no molestar es barato; equivocarse para el otro traba a una persona con
 * el conteo hecho.
 */
const GRACIA_AUDITOR_H = Number(process.env.ALERTAS_GRACIA_AUDITOR_HORAS) || 4;

const horasDesde = (iso) => (Date.now() - new Date(iso).getTime()) / 36e5;

/** ISO del instante a partir del cual un `disponible_at` se considera vencido. */
const corteDe = (horas) => new Date(Date.now() - horas * 36e5).toISOString();

/**
 * ISO del corte de actividad del auditor: si `auditoria_abierta_at` es POSTERIOR a
 * este instante, hay alguien trabajando y el traslado no se toca.
 */
const corteAuditor = () => corteDe(GRACIA_AUDITOR_H);

/**
 * Corre una regla de alerta por correo: busca los vencidos, manda y marca.
 *
 * El marcado va DESPUÉS del envío y solo si el correo salió. Si SMTP falla, el
 * traslado queda sin marca y el próximo barrido reintenta — una caída de correo no
 * puede consumir el único aviso que ese traslado iba a generar. El riesgo inverso
 * (marcar antes y perder el aviso) es el que no se puede recuperar.
 */
async function correrReglaCorreo({
  regla,
  cfg,
  estados,
  campoAlerta,
  notificar,
  respetaAuditor = false,
}) {
  if (!cfg.activa) return { regla, activa: false, vencidos: 0, enviados: 0 };

  const vencidos = await DespachoModel.findEstancados({
    estados,
    corte: corteDe(cfg.horas),
    campoAlerta,
    auditorInactivoDesde: respetaAuditor ? corteAuditor() : null,
  });

  let enviados = 0;
  for (const despacho of vencidos) {
    const horasReales = Math.floor(horasDesde(despacho.disponible_at));
    const r = await notificar(despacho, {
      horas: cfg.horas,
      horasReales,
      correos: cfg.correos,
    }).catch((e) => ({ success: false, error: e.message }));

    if (r?.success) {
      await DespachoModel.marcarAlertaEnviada(despacho.id, campoAlerta);
      enviados += 1;
    } else {
      console.error(
        `[alertas] ${regla}: no se pudo avisar del traslado ${despacho.id}: ${r?.error || "error desconocido"}`,
      );
    }
  }

  return { regla, activa: true, vencidos: vencidos.length, enviados };
}

/**
 * Inactiva los traslados estancados más allá del umbral.
 *
 * No lleva marca de deduplicación porque la bandera `inactivo` ES la marca: la
 * consulta ya filtra `inactivo = false`, así que un traslado inactivado no vuelve
 * a aparecer. Y si alguien lo reactiva a mano, `setActivo` re-sella el reloj —
 * por eso el barrido no lo vuelve a agarrar en la pasada siguiente.
 */
async function correrReglaInactivar(cfg) {
  if (!cfg.activa) return { regla: "inactivar", activa: false, vencidos: 0, inactivados: 0 };

  const vencidos = await DespachoModel.findEstancados({
    estados: [...ESTADOS_ESPERA_DESPACHADOR, ...ESTADOS_ESPERA_AUDITOR],
    corte: corteDe(cfg.horas),
    // Nunca se congela un traslado que un auditor tiene abierto AHORA: le borraría
    // el trabajo de la pantalla a mitad de conteo y lo dejaría con un 409 al firmar.
    // Eso lo decide una persona, no un cron. Pero "abierto hace tres días y nunca
    // confirmado" sí es abandono, y ese vuelve a la cola — por eso es frescura y no
    // un "ya lo abrieron" permanente. (Para los 'Creado' la condición no cambia
    // nada: nunca tienen apertura de auditoría.)
    auditorInactivoDesde: corteAuditor(),
  });

  let inactivados = 0;
  for (const despacho of vencidos) {
    const horasReales = Math.floor(horasDesde(despacho.disponible_at));
    const etapa = ESTADOS_ESPERA_AUDITOR.includes(despacho.estado)
      ? "sin auditar"
      : "sin iniciar la recolección";
    try {
      const hecho = await DespachoModel.setActivo(
        despacho.id,
        false,
        `Inactivado automáticamente: ${horasReales} h ${etapa} (umbral ${cfg.horas} h)`,
        // Solo si SIGUE donde lo vio la consulta. Entre leer y escribir alguien
        // pudo tomarlo; congelarlo ahí deja a esa persona contando sin poder
        // guardar nada.
        { soloSiEstado: despacho.estado, por: INACTIVADO_POR_BARRIDO },
      );
      if (!hecho) {
        console.log(`[alertas] ${despacho.id} se movió antes de inactivarlo: se deja como está`);
        continue;
      }
      inactivados += 1;
      console.log(
        `[alertas] 🔒 traslado ${despacho.id} inactivado — ${horasReales} h ${etapa}`,
      );
    } catch (e) {
      console.error(`[alertas] no se pudo inactivar ${despacho.id}: ${e.message}`);
    }
  }

  return { regla: "inactivar", activa: true, vencidos: vencidos.length, inactivados };
}

/**
 * Una pasada completa del barrido. Nunca lanza por un traslado suelto: un correo
 * que falla no puede abortar el resto de la cola.
 *
 * @returns {Promise<object>} resumen de lo que hizo cada regla
 */
export async function barrerAlertas() {
  if (!(await tomarLock(LOCK, LOCK_TTL_S, "barrido-alertas"))) {
    return { ok: true, saltado: true, motivo: "otro barrido en curso" };
  }

  try {
    const cfg = await obtenerAlertas();

    // Si el correo no está configurado, las reglas de aviso no pueden cumplirse.
    // Lo decimos fuerte en vez de reportar "0 enviados", que se lee como "no había
    // nada vencido" — la confusión que ya nos costó semanas en este proyecto.
    const puedeAvisar = emailConfigurado();
    if (!puedeAvisar && (cfg.recoleccion.activa || cfg.auditoria.activa)) {
      console.error(
        "[alertas] ⚠️ hay alertas activas pero falta EMAIL_USER/EMAIL_PASS: no se puede avisar a nadie",
      );
    }

    const reglas = [];

    if (puedeAvisar) {
      reglas.push(
        await correrReglaCorreo({
          regla: "recoleccion",
          cfg: cfg.recoleccion,
          estados: ESTADOS_ESPERA_DESPACHADOR,
          campoAlerta: "alerta_recoleccion_at",
          notificar: notificarSinIniciarRecoleccion,
        }),
      );
      reglas.push(
        await correrReglaCorreo({
          regla: "auditoria",
          cfg: cfg.auditoria,
          estados: ESTADOS_ESPERA_AUDITOR,
          campoAlerta: "alerta_auditoria_at",
          notificar: notificarSinIniciarAuditoria,
          respetaAuditor: true,
        }),
      );
    }

    // La inactivación va al final: primero se avisa, después se congela.
    reglas.push(await correrReglaInactivar(cfg.inactivar));

    const resumen = { ok: true, email_configurado: puedeAvisar, reglas };
    console.log(
      `[alertas] barrido: ${reglas
        .map((r) =>
          r.activa
            ? `${r.regla}=${r.enviados ?? r.inactivados}/${r.vencidos}`
            : `${r.regla}=apagada`,
        )
        .join(", ")}`,
    );
    return resumen;
  } finally {
    await liberarLock(LOCK);
  }
}

/**
 * Traslados inactivos, para la sección Alertas del panel (donde se reactivan).
 * Trae el resumen de ítems para que el encargado sepa qué está congelando.
 */
export async function listarInactivos() {
  return DespachoModel.findAllWithResumen({ inactivo: true });
}

/** Estados en los que una parte congelada por «Cerrar traslado» (056, sin nada recolectado) sigue viva. */
const ESTADOS_PARTE_CONGELABLE = new Set(["Creado", "En_recoleccion"]);

/**
 * Reactiva un traslado inactivo: vuelve a los paneles con el reloj en cero.
 *
 * Una parte congelada por «Cerrar traslado» (056: inactiva, con `cerrado_sin_recolectar_at`) NO se
 * reactiva solo limpiando `inactivo`: sus renglones siguen «Cerrado sin recolectar» y quedarían
 * muertos. Para esas se delega en la reactivación atómica, que devuelve esos renglones a la cola
 * (409 NO_REACTIVABLE si tiene algo recolectado). Cualquier otro traslado: como siempre.
 *
 * @param {string} id
 * @param {{admin?: string}} [opts] - quién reactiva (queda en la base); por defecto «monitor»
 */
export async function reactivar(id, { admin } = {}) {
  const marca = await DespachoModel.findMarcaCierreSinRecolectar?.(id);
  if (
    marca?.inactivo &&
    marca.cerrado_sin_recolectar_at &&
    marca.grupo_id &&
    ESTADOS_PARTE_CONGELABLE.has(marca.estado)
  ) {
    const r = await ColaModel.reactivarParteCerrada({
      grupoId: marca.grupo_id,
      parteId: id,
      admin: String(admin ?? "").trim() || "monitor",
    });
    // Misma forma que `setActivo` (la fila del traslado) + cuántos renglones volvieron a la cola y,
    // con la 070, a qué grupo quedó (`grupo_id` final, `grupo_reabierto`, `movido_a_grupo`).
    const { grupo_id, grupo_reabierto, movido_a_grupo } = r;
    return {
      ...(r.despacho ?? {}),
      devueltos_a_cola: r.devueltos_a_cola,
      ...(grupo_id ? { grupo_id, grupo_reabierto, movido_a_grupo } : {}),
    };
  }
  return DespachoModel.setActivo(id, true, null, { por: String(admin ?? "").trim() || "monitor" });
}

/**
 * Inactiva un traslado a mano desde el panel. `admin` queda en `inactivado_por` (066); el
 * controlador ya exige motivo y admin, acá solo se normalizan.
 */
export async function inactivar(id, motivo = "Inactivado manualmente desde el panel", { admin } = {}) {
  return DespachoModel.setActivo(id, false, motivo, { por: String(admin ?? "").trim() || null });
}
