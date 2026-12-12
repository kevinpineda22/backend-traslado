import nodemailer from "nodemailer";
import { sandboxOn, volcarCorreo } from "../config/sandbox.js";

/* =============================================
   Servicio de correo (SMTP Office365)

   Mismo patrón que backend-inventario/controllers/emailService.js: nodemailer
   sobre el SMTP corporativo. Las credenciales salen del .env (EMAIL_*), las
   mismas de inventarios — copialas al .env de este backend:

     EMAIL_HOST=smtp.office365.com
     EMAIL_PORT=587
     EMAIL_SECURE=false
     EMAIL_USER=<cuenta emisora @merkahorrosas.com>
     EMAIL_PASS=<contraseña de la cuenta>

   Destinatarios (overridables por env, con default a los correos pedidos).
   Todas aceptan varios correos separados por coma:

     TRASLADOS_MAIL_COMPRAS      → todos los motivos de faltante
     TRASLADOS_MAIL_INVENTARIOS  → SOLO los avisos de SIESA (error e incierto), en
                                    el momento. Inventario fantasma, recibos y
                                    manifiestos le llegan en el resumen diario de
                                    las 23:00 (ver sinInventarios).
     TRASLADOS_MAIL_DESPACHOS    → cierre de recolección (SIEMPRE, haya o no
                                    faltantes). Default: la lista de compras.
     TRASLADOS_MAIL_MANIFIESTO   → manifiesto de carga con PDF, en el momento.
                                    Inventarios se filtra aunque esté acá.

   Y un MAPA sede → correos (no una lista: el destinatario depende del despacho):

     TRASLADOS_MAIL_COMPARATIVO_POR_SEDE
       → comparativo del recibo para el líder de la bodega ORIGEN, en el momento
         (inventarios lo ve en el resumen diario). Formato "SEDE:correo,correo;SEDE:correo".
   ============================================= */

const transporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST || "smtp.office365.com",
  port: Number(process.env.EMAIL_PORT) || 587,
  secure: process.env.EMAIL_SECURE === "true", // false para 587 (STARTTLS)
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
  tls: { ciphers: "TLSv1.2" },
});

/**
 * Parsea una lista de correos separados por coma.
 *
 * Deduplica sin distinguir mayúsculas (conservando la primera forma escrita):
 * estas listas se componen entre sí —la del manifiesto arranca de la de
 * inventarios— y sin esto un correo que esté en las dos entra dos veces al `to`,
 * y a esa persona le llega el mismo mail duplicado.
 */
const lista = (valor, porDefecto) => {
  const vistos = new Set();
  return String(valor || porDefecto)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((correo) => {
      const clave = correo.toLowerCase();
      if (vistos.has(clave)) return false;
      vistos.add(clave);
      return true;
    });
};

const COMPRAS_DEFAULT = "lidercompras@merkahorrosas.com,compras@merkahorrosas.com";

const INVENTARIOS = lista(
  process.env.TRASLADOS_MAIL_INVENTARIOS,
  "Inventarios@merkahorrosas.com",
);

export const DESTINATARIOS = {
  compras: lista(process.env.TRASLADOS_MAIL_COMPRAS, COMPRAS_DEFAULT),
  inventarios: INVENTARIOS,
  // Cierre de despacho. Sin env propia cae en la lista de compras, que es quien
  // hoy recibe todo lo de traslados.
  despachos: lista(
    process.env.TRASLADOS_MAIL_DESPACHOS,
    process.env.TRASLADOS_MAIL_COMPRAS || COMPRAS_DEFAULT,
  ),

  // MANIFIESTO DE CARGA — lista propia: sumar a alguien a `inventarios` "para que
  // reciba el manifiesto" lo suscribiría también a los avisos de SIESA.
  //
  // Inventarios YA NO va acá: recibe los manifiestos del día en el resumen de las
  // 23:00 (ver sinInventarios). Quedan los que necesitan el PDF en el momento.
  manifiesto: lista(process.env.TRASLADOS_MAIL_MANIFIESTO, "Sgdanilo16@gmail.com"),

  // «CERRAR TRASLADO» del despachador (056): aviso de que una parte se cerró sin completar. Lista
  // propia y NO `inventarios` (esa se filtra por política con `sinInventarios`): este aviso es
  // puntual y accionable, por eso inventarios lo recibe aquí aunque no reciba el resto en el momento.
  cierreSinCompletar: lista(
    process.env.TRASLADOS_MAIL_CIERRE_SIN_COMPLETAR,
    "inventarios@merkahorrosas.com,logistica@merkahorrosas.com",
  ),
};

/**
 * Saca a inventarios de una lista de destinatarios.
 *
 * Inventarios recibe UN correo al día (23:00, lo arma backend-woocommerce con
 * GET /api/integraciones/v1/resumen-dia) en vez de un correo por evento. Solo los
 * avisos de SIESA le siguen llegando en el momento, porque piden actuar hoy.
 *
 * Se filtra al enviar, y no solo en los defaults, porque las listas vienen de
 * variables de entorno que edita una persona: si alguien vuelve a poner a
 * inventarios en TRASLADOS_MAIL_MANIFIESTO, recibiría el manifiesto dos veces.
 */
export function sinInventarios(destinatarios) {
  const fuera = new Set(INVENTARIOS.map((c) => c.toLowerCase()));
  return (destinatarios || []).filter((c) => !fuera.has(String(c).trim().toLowerCase()));
}

/* ─── Comparativo del recibo, por SEDE ORIGEN ──────────────────────────────
   El líder de cada bodega responde por lo que SALE de su bodega, así que pidió
   ver el comparativo de esos recibos — no el de todas las sedes. `inventarios`
   no sirve para eso: esa lista recibe TODO, y sumarlo ahí lo suscribiría también
   a los traslados de las otras sedes y a las alertas técnicas de SIESA.

   Es un MAPA sede → correos, no una lista, porque el destinatario depende del
   despacho que se está cerrando. Se resuelve por `despacho.origen`.

   Formato: `SEDE:correo,correo;SEDE:correo`
     - `;` separa sedes — la coma ya separa correos dentro de una sede.
     - La sede es el código de bodega de `SEDES` (PV001, 00301, …), NO el C.O.

   Hoy solo Plaza (PV001 = Principal Copacabana). Sumar al líder de otra sede es
   cargar la variable de entorno; no hace falta tocar código ni desplegar. */
const COMPARATIVO_POR_SEDE_DEFAULT = "PV001:Liderbodegaplaza@merkahorrosas.com";

/**
 * Parsea el mapa sede → correos. Una entrada mal escrita (sin `:`, sin sede o
 * sin correos) se ignora con un warning en vez de tumbar el arranque: es una
 * variable de entorno que edita una persona, y un typo no puede dejar el backend
 * sin levantar. Pero se AVISA — un destinatario que se cae en silencio es el
 * mismo tipo de falla silenciosa que el modo prueba.
 */
const mapaPorSede = (valor, porDefecto) => {
  const mapa = new Map();
  for (const entrada of String(valor || porDefecto).split(";")) {
    const crudo = entrada.trim();
    if (!crudo) continue;
    const corte = crudo.indexOf(":");
    const sede = corte === -1 ? "" : crudo.slice(0, corte).trim();
    const correos = corte === -1 ? [] : lista(crudo.slice(corte + 1), "");
    if (!sede || correos.length === 0) {
      console.warn(
        `[email] ⚠️ TRASLADOS_MAIL_COMPARATIVO_POR_SEDE: entrada ignorada "${crudo}" ` +
          '(se espera "SEDE:correo,correo", sedes separadas por ";").',
      );
      continue;
    }
    // Misma sede repetida: se acumulan los correos en vez de pisarse. Perder
    // destinatarios por un duplicado en la variable no se notaría nunca.
    mapa.set(sede, unirDestinatarios(mapa.get(sede) || [], correos));
  }
  return mapa;
};

/**
 * Une listas de destinatarios deduplicando sin distinguir mayúsculas.
 *
 * `lista` ya deduplica DENTRO de una lista, pero acá se combinan dos que se
 * arman por separado (la de inventarios y la de la sede). Si el líder de la sede
 * también está en inventarios, sin esto le llega el mismo correo dos veces.
 */
export function unirDestinatarios(...listas) {
  const vistos = new Set();
  const salida = [];
  for (const correo of listas.flat()) {
    const limpio = String(correo || "").trim();
    if (!limpio) continue;
    const clave = limpio.toLowerCase();
    if (vistos.has(clave)) continue;
    vistos.add(clave);
    salida.push(limpio);
  }
  return salida;
}

const COMPARATIVO_POR_SEDE = mapaPorSede(
  process.env.TRASLADOS_MAIL_COMPARATIVO_POR_SEDE,
  COMPARATIVO_POR_SEDE_DEFAULT,
);

/**
 * Correos que deben recibir el comparativo de un recibo cuyo ORIGEN es `sede`.
 * Devuelve [] si esa sede no tiene nadie configurado (el caso de casi todas).
 *
 * @param {string} sede - código de bodega origen (ej: "PV001")
 * @returns {string[]}
 */
export function destinatariosComparativoDeSede(sede) {
  return COMPARATIVO_POR_SEDE.get(String(sede || "").trim()) || [];
}

/** Mapa completo sede → correos. Solo para el diagnóstico de /health/email. */
export function comparativoPorSede() {
  return Object.fromEntries(COMPARATIVO_POR_SEDE);
}

/**
 * ¿Está el correo configurado? Si no, todo envío se omite silenciosamente y el
 * sistema parece "no mandar correos" sin ninguna pista. Lo exponemos para poder
 * avisarlo fuerte y temprano en vez de descubrirlo semanas después.
 */
export function emailConfigurado() {
  return Boolean(process.env.EMAIL_USER && process.env.EMAIL_PASS);
}

/**
 * MODO PRUEBA — `TRASLADOS_MAIL_MODO_PRUEBA=true`.
 *
 * Redirige TODO el correo a la lista de inventarios: compras no recibe nada.
 * Sirve para probar el flujo sin llenarle la bandeja a nadie.
 *
 * Es un interruptor peligroso: si queda prendido, compras deja de enterarse de
 * los faltantes y NADIE lo nota — el sistema sigue diciendo "correo enviado".
 * Es exactamente la clase de falla silenciosa que nos costó semanas encontrar en
 * este proyecto. Por eso grita en tres lados: prefijo [PRUEBA] en el asunto, un
 * warning en cada envío, y el campo `modo_prueba` en GET /api/health/email.
 */
export function modoPrueba() {
  return String(process.env.TRASLADOS_MAIL_MODO_PRUEBA || "").toLowerCase() === "true";
}

/**
 * Diagnóstico: se conecta al SMTP y AUTENTICA, sin enviar nada.
 *
 * "Las variables están cargadas" y "el correo funciona" son cosas distintas, y
 * confundirlas cuesta semanas: la cuenta puede tener la contraseña vencida, o
 * el tenant puede tener SMTP AUTH deshabilitado (Office365 lo apaga por default
 * hace años). Sin esto, la única forma de enterarse es cerrar un despacho real
 * y ver si llega el correo — o sea, enterarse tarde.
 *
 * @returns {Promise<{ok:boolean, configurado:boolean, error?:string, remitente?:string, destinatarios?:object}>}
 */
export async function verificarEmail() {
  const prueba = modoPrueba();
  const base = {
    configurado: emailConfigurado(),
    remitente: process.env.EMAIL_USER || null,
    host: process.env.EMAIL_HOST || "smtp.office365.com",
    puerto: Number(process.env.EMAIL_PORT) || 587,
    destinatarios: DESTINATARIOS,
    // Mapa sede → correos del comparativo. Va aparte de `destinatarios` porque
    // no es una lista fija: se resuelve por el origen de cada despacho, y sin
    // verlo acá no hay forma de comprobar que la variable quedó bien escrita.
    comparativo_por_sede: comparativoPorSede(),
    modo_prueba: prueba,
    // Cuando el desvío está activo lo decimos con todas las letras. Un modo de
    // prueba que no se ve es un modo de prueba que se queda prendido.
    ...(prueba && {
      aviso:
        "⚠️ MODO PRUEBA ACTIVO — TODO el correo se desvía a inventarios; compras NO recibe nada. " +
        "Apagá TRASLADOS_MAIL_MODO_PRUEBA para volver a producción.",
      desvio_a: DESTINATARIOS.inventarios,
    }),
  };

  if (!base.configurado) {
    return {
      ...base,
      ok: false,
      error: "Faltan EMAIL_USER y/o EMAIL_PASS en el entorno",
    };
  }

  try {
    await transporter.verify();
    return { ...base, ok: true };
  } catch (error) {
    return { ...base, ok: false, error: error.message };
  }
}

/**
 * Envía un correo. Devuelve { success } y NUNCA lanza hacia arriba: el correo es
 * un efecto secundario best-effort; una falla de SMTP no debe tumbar el flujo de
 * negocio (recolección / auditoría). Se loguea para diagnóstico.
 *
 * @param {object} mail
 * @param {string|string[]} mail.to
 * @param {string} mail.subject
 * @param {string} mail.html
 * @param {Array<object>} [mail.attachments] - adjuntos nodemailer (ej: el PDF del
 *   manifiesto como { filename, content, encoding: "base64" })
 */
export async function sendEmail({ to, subject, html, attachments }) {
  let destinatarios = (Array.isArray(to) ? to : [to]).filter(Boolean);

  // El desvío va acá, en el ÚNICO punto por el que sale todo correo. Si viviera
  // en cada notificación, la próxima que alguien agregue se escaparía a compras.
  if (modoPrueba()) {
    const reales = destinatarios.join(", ");
    destinatarios = DESTINATARIOS.inventarios;
    subject = `[PRUEBA] ${subject}`;
    console.warn(
      `[email] 🧪 MODO PRUEBA — "${subject}" se desvía a ${destinatarios.join(", ")} ` +
        `(destinatarios reales: ${reales}). Apagá TRASLADOS_MAIL_MODO_PRUEBA para producción.`,
    );
  }

  // SANDBOX — se corta acá, en el mismo punto único por el que sale todo correo,
  // y ANTES de mirar credenciales: en una máquina de pruebas puede no haberlas, y
  // el resultado tiene que ser "no salió porque estoy probando", no un error de
  // configuración que hace dudar de si el correo funciona.
  if (sandboxOn()) {
    const archivo = volcarCorreo({ to: destinatarios, subject, html, attachments });
    console.warn(
      `[email] 🧪 SANDBOX — "${subject}" NO se envió (iba a ${destinatarios.join(", ")}).` +
        (archivo ? ` Guardado en ${archivo}` : ""),
    );
    return { success: true, sandbox: true, archivo };
  }

  if (!emailConfigurado()) {
    console.error(
      `[email] ❌ EMAIL_USER/EMAIL_PASS no configurados — NO se envió "${subject}". ` +
        "Cargá las variables EMAIL_* en el entorno (Vercel → Settings → Environment Variables).",
    );
    return { success: false, error: "Configuración de correo incompleta" };
  }
  if (destinatarios.length === 0) {
    console.error(`[email] ❌ sin destinatarios — NO se envió "${subject}"`);
    return { success: false, error: "Sin destinatarios" };
  }

  try {
    const info = await transporter.sendMail({
      from: `"Traslados Merkahorro" <${process.env.EMAIL_USER}>`,
      to: destinatarios.join(", "),
      subject,
      html,
      // Solo se incluye la clave si hay adjuntos: nodemailer trata `undefined` y
      // `[]` distinto en algunos transportes, y un correo sin adjuntos no debe
      // arrastrar el campo.
      ...(attachments?.length ? { attachments } : {}),
    });

    // Se loguea QUÉ aceptó el servidor, no solo "se envió".
    //
    // `sendMail` no lanza cuando el servidor acepta unos destinatarios y rechaza
    // otros: devuelve las dos listas. Con un log de "✅ enviado" a secas, un
    // correo rechazado para media oficina se veía idéntico a uno entregado, y la
    // única forma de enterarse era que alguien avisara que nunca le llegó.
    //
    // El `messageId` es lo que permite rastrear el mensaje en el panel de
    // Office365 cuando el servidor lo aceptó (250 OK) pero el correo terminó en
    // spam o en cuarentena — el caso típico al enviar entre dominios distintos.
    const rechazados = info?.rejected || [];
    if (rechazados.length > 0) {
      console.error(
        `[email] ⚠️ "${subject}" — el servidor RECHAZÓ ${rechazados.join(", ")} ` +
          `(aceptó ${(info.accepted || []).join(", ") || "a nadie"})`,
      );
    }
    console.log(
      `[email] ✅ aceptado para ${(info?.accepted || destinatarios).join(", ")} — ` +
        `${subject} [id ${info?.messageId || "s/id"}]`,
    );

    return {
      success: (info?.accepted || []).length > 0,
      messageId: info?.messageId,
      accepted: info?.accepted || [],
      rejected: rechazados,
    };
  } catch (error) {
    console.error(`[email] ❌ error enviando "${subject}":`, error.message);
    return { success: false, error: error.message };
  }
}
