import "dotenv/config";
import "./db";
import cron from "node-cron";
import { upsertCustomer, getCustomerByPhone, setTestMode, getNextOrderNumber, getNextOrderNumberForDay, saveMessage, getConversaciones, getConversacion, savePedido, updatePedidoEstado, updatePedido, getPedidoById, getPedidoCancelableByPhone, getUltimoPedidoByPhone, getPedidosActivos, getPedidosArchivados, getPedidosUltimas24h, getPedidosPorFecha, getMesaAbierta, getMesasAbiertas, getDescuento, incrementarDescuento, resetDescuento, getClientesParaRecordarDescuento, marcarRecordatorioDescuento, getConfig, setConfig, getBonoPorCodigo, getBonoPersonalPorTelefono, clienteYaUsoBono, registrarCanjeBono, listBonos, createBono, toggleBono,
getEstacionesProductos, setEstacionProducto, crearComandaCocina, getComandasCocinaPendientes, marcarComandaCocinaLista } from "./db";
import path from "path";
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { RequestListener } from 'node:http';
import express, {
    NextFunction,
    Request,
    RequestHandler,
    Response,
} from 'express';
import 'express-async-errors';
import pino from 'pino';
import helmet from 'helmet';
import compression from 'compression';
import { getClientIp } from 'request-ip';
import * as ev from 'express-validator';
import { Config } from './config';
import { menu } from './menu';
import { parseOrder, parseWithAI, classifyWithAI, normalizeText, isQuestion, extractExtrasFromFragment, extractObservaciones, extractCantidad, consultarCrepesPorIngrediente, parsePagoMixto, findBestProductMatches, GEMINI_MODEL } from './parser';
import {
  setPendingClarification,
  getPendingClarification,
  clearPendingClarification,
  clearOrder,
  createOrUpdateOrder,
  getOrder,
  getAllOrders,
  updateOrderName,
  updateOrderStep,
  updateOrderAddress,
  updateOrderDeliveryType,
  updateOrderPayment,
  updateOrderGeneralNotes, // 👈 ESTA LÍNEA
  updateOrderDireccionNotes,
  calculateTotal,
  buildOrderJSON
} from "./orders";

export type App = {
    requestListener: RequestListener;
    shutdown: () => Promise<void>;
};

declare global {
    namespace Express {
        interface Request {
            abortSignal: AbortSignal;
        }
    }
}
async function sendWhatsAppMessage(phone: string, message: string) {
  console.log("SEND FUNC V2");
  console.log("PHONE ID ENV:", process.env.WHATSAPP_PHONE_NUMBER_ID);
  console.log("TOKEN ENV START:", process.env.WHATSAPP_TOKEN?.slice(0, 20));
  console.log("TOKEN ENV END:", process.env.WHATSAPP_TOKEN?.slice(-20));
  console.log("TOKEN ENV LENGTH:", process.env.WHATSAPP_TOKEN?.length);
  console.log("TOKEN HAS NEWLINE:", process.env.WHATSAPP_TOKEN?.includes("\n"));
  console.log("TOKEN HAS SPACE:", process.env.WHATSAPP_TOKEN?.includes(" "));

  const response = await fetch(
    `https://graph.facebook.com/v18.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${(process.env.WHATSAPP_TOKEN || "").trim()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phone,
        type: "text",
        text: { body: message }
      })
    }
  );

 const data = await response.json();
  console.log("RESPUESTA META:", data);
  saveMessage(phone, "bot", message).catch(() => {});
}

async function sendWhatsAppButtons(phone: string, body: string, buttons: {id: string, title: string}[]) {
  const safeBody = (body || "¿Qué deseas hacer?").trim().slice(0, 1024);
  const response = await fetch(
    `https://graph.facebook.com/v18.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${(process.env.WHATSAPP_TOKEN || "").trim()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phone,
        type: "interactive",
        interactive: {
          type: "button",
          body: { text: body },
          action: {
            buttons: buttons.map(btn => ({
              type: "reply",
              // WhatsApp rechaza títulos > 20 chars → truncar por code points (no parte emojis)
              reply: { id: btn.id, title: [...(btn.title || "")].slice(0, 20).join("") }
            }))
          }
        }
      })
    }
  );
  const data = await response.json();
  console.log("RESPUESTA BOTONES META:", data);
  saveMessage(phone, "bot", safeBody).catch(() => {});
}
// Link de la carta digital. Para clientes recurrentes se le agregan nombre y dirección
// guardados como parámetros, para que la carta pre-llene esos campos.
const CARTA_URL = process.env.CARTA_URL || "https://menu.tecmenu.com";

// ── Cierre temporal Av. Circunvalar (terremoto) — poner en false al reabrir ───
const CIRCUNVALAR_CERRADA = true;
const BLOQUEAR_DOSQUEBRADAS = true;
const MSG_CIERRE_CIRCUNVALAR = "🚨 *Información importante*\n\nDebido a los daños del terremoto, cerramos temporalmente nuestra sede *Av. Circunvalar* por seguridad.\n\nSi estás en Pereira, con gusto gestionamos tu pedido desde *La Villa* 🥞❤️\n\n⚠️ Por el momento no tenemos domicilio hacia *Dosquebradas*.\n\nGracias por tu comprensión 🙏";
const MSG_BLOQUEO_DOSQUEBRADAS = "🙏 Lo lamentamos: debido al cierre temporal de la sede *Av. Circunvalar*, por ahora *no podemos gestionar pedidos a domicilio hacia Dosquebradas*.\n\nSi estás en Pereira te atendemos con gusto, o puedes recoger en *La Villa* 🥞";
function cartaLink(customer: any): string {
  const n = customer?.name?.trim();
  const d = customer?.last_address?.trim();
  if (!n && !d) return CARTA_URL;
  const p = new URLSearchParams();
  if (n) p.set("nombre", n);
  if (d) p.set("direccion", d);
  return `${CARTA_URL}?${p.toString()}`;
}

// Valida que un texto parezca un nombre real (no una frase de pago/pedido ni algo con más de
// 3 palabras). Se usa al capturar el nombre y para descartar nombres mal guardados.
function nombreValido(n?: string): boolean {
  if (!n) return false;
  const t = n.trim();
  if (t.length < 2 || t.length > 40) return false;
  if (t.split(/\s+/).filter(Boolean).length > 3) return false;
  const norm = t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  if (/\b(pago|paga|pagar|transferencia|transfer|efectivo|nequi|daviplata|bancolombia|domicilio|pedido|pedir|favor|gracias|direccion|factura|comprobante|recoger|llevar|whatsapp|celular|telefono|numero)\b/.test(norm)) return false;
  return true;
}

// Si en una dirección quedó pegado el mensaje de confirmación del bot ("Es correcta esta
// dirección? 📍 *Cra…* 2.6km → $5.000 💵 : $5.000"), extraer la dirección real (va entre *...*)
// y quitar el scaffolding. Una dirección normal se devuelve intacta.
function limpiarDireccionGuardada(dir?: string): string {
  if (!dir) return dir || "";
  let s = dir.trim();
  const m = s.match(/\*([^*]+)\*/);
  if (m) s = m[1];
  s = s.replace(/¿?\s*es correcta esta direcci[oó]n\??/gi, " ");
  s = s.replace(/\s*\d+(?:[.,]\d+)?\s*km\s*→.*$/i, " ");   // "2.6km → $5.000 ..."
  s = s.replace(/\s*💵.*$/i, " ");                          // "💵 : $5.000"
  s = s.replace(/[📍*]/g, " ").replace(/\s{2,}/g, " ").replace(/^[\s,;:–-]+|[\s,;:–-]+$/g, "").trim();
  return s || dir.trim();
}

// ── Pausa / alta demanda por sucursal ─────────────────────────────────────────
type SucKey = "la_villa" | "circunvalar";
const pausaSuc:   Record<SucKey, boolean> = { la_villa: false, circunvalar: false };
const demandaSuc: Record<SucKey, boolean> = { la_villa: false, circunvalar: false };
const nombreSucursal = (s: string) => s === "circunvalar" ? "Av. Circunvalar" : "La Villa";

// Cargar estado persistido al arrancar (sobrevive redeploys)
(async () => {
  try {
    for (const s of ["la_villa", "circunvalar"] as SucKey[]) {
      pausaSuc[s]   = (await getConfig(`pausa_${s}`))   === "1";
      demandaSuc[s] = (await getConfig(`demanda_${s}`)) === "1";
    }
    console.log("⏸️ Estado sedes:", { pausaSuc, demandaSuc });
  } catch (e) { console.error("❌ Error cargando estado de pausa:", e); }
})();

// Lista de espera (para avisar al reanudar) guardada en config como JSON por sede
async function agregarEspera(suc: SucKey, phone: string) {
  try {
    const raw = await getConfig(`espera_${suc}`);
    const arr: string[] = raw ? JSON.parse(raw) : [];
    if (!arr.includes(phone)) { arr.push(phone); await setConfig(`espera_${suc}`, JSON.stringify(arr)); }
  } catch (e) { console.error("❌ Error agregarEspera:", e); }
}
async function tomarEspera(suc: SucKey): Promise<string[]> {
  try {
    const raw = await getConfig(`espera_${suc}`);
    const arr: string[] = raw ? JSON.parse(raw) : [];
    await setConfig(`espera_${suc}`, "[]");
    return arr;
  } catch (e) { console.error("❌ Error tomarEspera:", e); return []; }
}

// Timers para auto-reanudar una pausa pasado N minutos (evita que una pausa quede indefinida
// por accidente). "Resto del día" no programa timer — se reanuda solo manualmente, como antes.
const pausaAutoTimers: Record<SucKey, ReturnType<typeof setTimeout> | undefined> = { la_villa: undefined, circunvalar: undefined };

async function reanudarSucursal(suc: SucKey): Promise<number> {
  clearTimeout(pausaAutoTimers[suc]);
  pausaAutoTimers[suc] = undefined;
  pausaSuc[suc] = false;
  await setConfig(`pausa_${suc}`, "0");
  const espera = await tomarEspera(suc);
  let avisados = 0;
  for (const tel of espera) {
    try {
      await sendWhatsAppMessage(tel,
        `🎉 ¡Ya estamos listos para tomar tu pedido en *${nombreSucursal(suc)}*! Si aún estás interesado/a, escríbeme y con gusto continuamos 🥞😊`);
      avisados++;
    } catch (e) { console.error("❌ Aviso reanudación:", e); }
  }
  return avisados;
}

function isWithinBusinessHours(_tipoEntrega: "domicilio" | "recoger"): boolean {
  const bogotaStr = new Date().toLocaleString("en-US", { timeZone: "America/Bogota" });
  const bogotaDate = new Date(bogotaStr);
  const totalMinutes = bogotaDate.getHours() * 60 + bogotaDate.getMinutes();
  const dayOfWeek = bogotaDate.getDay(); // 0=domingo, 6=sábado
  const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
  const open = isWeekend ? 12 * 60 : 15 * 60; // 12m fines de semana, 3pm días de semana
  const close = 22 * 60 + 15; // 10:15 PM todos los días
  return totalMinutes >= open && totalMinutes < close;
}

async function sendWhatsAppImageById(phone: string, mediaId: string) {
  const response = await fetch(
    `https://graph.facebook.com/v18.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${(process.env.WHATSAPP_TOKEN || "").trim()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phone,
        type: "image",
        image: { id: mediaId }
      })
    }
  );
  const data = await response.json();
  console.log("RESPUESTA IMAGEN META:", data);
}

// Descarga una nota de voz de WhatsApp y la transcribe con Gemini. Devuelve el texto o undefined.
async function transcribirAudioWhatsApp(mediaId: string, mimeType?: string): Promise<string | undefined> {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) { console.error("🎤 Sin GEMINI_API_KEY, no se puede transcribir"); return undefined; }
  const token = (process.env.WHATSAPP_TOKEN || "").trim();
  try {
    // 1) Obtener la URL del medio a partir del id
    const metaRes = await fetch(`https://graph.facebook.com/v18.0/${mediaId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!metaRes.ok) { console.error(`🎤 Error meta media HTTP ${metaRes.status}:`, await metaRes.text()); return undefined; }
    const metaData = await metaRes.json() as any;
    const mediaUrl: string | undefined = metaData?.url;
    const mime = (metaData?.mime_type || mimeType || "audio/ogg").split(";")[0].trim();
    if (!mediaUrl) { console.error("🎤 Media sin url"); return undefined; }

    // 2) Descargar los bytes del audio
    const audioRes = await fetch(mediaUrl, { headers: { Authorization: `Bearer ${token}` } });
    if (!audioRes.ok) { console.error(`🎤 Error descargando audio HTTP ${audioRes.status}`); return undefined; }
    const audioBuf = Buffer.from(await audioRes.arrayBuffer());
    const audioB64 = audioBuf.toString("base64");

    // 3) Transcribir con Gemini (2.0 Flash acepta audio inline)
    const gemRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${geminiKey}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [
            { inline_data: { mime_type: mime, data: audioB64 } },
            { text: "Transcribe este audio en español. Devuelve SOLO el texto de lo que dice, sin comillas ni explicaciones." }
          ]}],
          generationConfig: { temperature: 0, maxOutputTokens: 512 }
        })
      }
    );
    if (!gemRes.ok) { console.error(`🎤 Error Gemini transcripción HTTP ${gemRes.status}:`, await gemRes.text()); return undefined; }
    const gemData = await gemRes.json() as any;
    const texto: string = (gemData?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
    console.log(`🎤 TRANSCRIPCIÓN: "${texto.slice(0, 200)}"`);
    return texto || undefined;
  } catch (e) {
    console.error("🎤 Error transcribiendo audio:", e);
    return undefined;
  }
}

// Descarga la foto de un comprobante de pago y le pide a Gemini el monto que muestra.
// Nunca bloquea el flujo: si algo falla (red, cuota, imagen ilegible) devuelve null.
async function validarComprobanteWhatsApp(mediaId: string): Promise<{ monto: number } | null> {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) return null;
  const token = (process.env.WHATSAPP_TOKEN || "").trim();
  try {
    const metaRes = await fetch(`https://graph.facebook.com/v18.0/${mediaId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!metaRes.ok) { console.error(`🧾 Error meta media HTTP ${metaRes.status}`); return null; }
    const metaData = await metaRes.json() as any;
    const mediaUrl: string | undefined = metaData?.url;
    const mime = (metaData?.mime_type || "image/jpeg").split(";")[0].trim();
    if (!mediaUrl) { console.error("🧾 Comprobante sin url"); return null; }

    const imgRes = await fetch(mediaUrl, { headers: { Authorization: `Bearer ${token}` } });
    if (!imgRes.ok) { console.error(`🧾 Error descargando comprobante HTTP ${imgRes.status}`); return null; }
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
    const imgB64 = imgBuf.toString("base64");

    const gemRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${geminiKey}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [
            { inline_data: { mime_type: mime, data: imgB64 } },
            { text: "Esta imagen es un comprobante de pago (transferencia Nequi/Daviplata/Bancolombia). " +
              "Devuelve SOLO un JSON así: {\"monto\": number} con el valor total transferido/pagado, sin puntos ni símbolos. " +
              "Si no es un comprobante o no puedes leer el monto, devuelve {\"monto\": null}." }
          ]}],
          generationConfig: { temperature: 0, maxOutputTokens: 100 }
        })
      }
    );
    if (!gemRes.ok) { console.error(`🧾 Error Gemini comprobante HTTP ${gemRes.status}`); return null; }
    const gemData = await gemRes.json() as any;
    const rawText: string = gemData?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]);
    if (typeof parsed.monto !== "number" || !Number.isFinite(parsed.monto)) return null;
    return { monto: parsed.monto };
  } catch (e) {
    console.error("🧾 Error validando comprobante:", e);
    return null;
  }
}

async function sendWhatsAppLocation(phone: string, latitude: number, longitude: number, name?: string) {
  const response = await fetch(
    `https://graph.facebook.com/v18.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${(process.env.WHATSAPP_TOKEN || "").trim()}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phone,
        type: "location",
        location: { latitude, longitude, name: name || "Ubicación del cliente", address: "" }
      })
    }
  );
  const data = await response.json();
  console.log("RESPUESTA LOCATION META:", data);
}

// Limpia SOLO el texto que se manda a Google para geocodificar (no la dirección guardada/impresa).
// Quita ruido de unidad ("casa 50 lote b", "torre 3 apto 303") y normaliza el separador del número,
// para que Google ubique la vía correcta y no mida de más. El guard evita tocar POIs/nombres sin
// número de vía (ej. "Megacentro pinares", "Manzana 5 casa 12").
function limpiarDireccionParaGeo(dir: string): string {
  let s = dir;
  s = s.replace(/(\d+\s*[a-z]?)\s*-\s*(\d+)/gi, (_m, a, b) => `${a.replace(/\s+/g, "")}-${b}`);
  if (/\d+[a-z]?\s*[-#]\s*\d+/i.test(s) || /#\s*\d/i.test(s)) {
    s = s.replace(/\b(casa|lote|apto|apartamento|torre|bloque|int|interior|piso|mz|manzana|etapa|unidad|local)\s*\.?\s*(?:no\.?|n[°º]?)?\s*[a-z0-9]{1,4}\b/gi, " ");
  }
  return s.replace(/\s{2,}/g, " ").replace(/[\s,;\-]+$/, "").trim();
}

// Barrios/sectores conocidos de Dosquebradas que un cliente puede escribir sin decir
// "Dosquebradas" explícitamente. Frases completas (no palabras sueltas como "aurora") para
// no bloquear por error direcciones legítimas de Pereira (ej. "La Aurora" de Pereira).
const BARRIOS_DOSQUEBRADAS = ["entreguaduas", "la aurora baja"];
function esDireccionDosquebradas(texto: string): boolean {
  const norm = normalizeText(texto || "");
  return /dosquebradas|dos\s*quebradas/i.test(norm) ||
    BARRIOS_DOSQUEBRADAS.some(b => norm.includes(b));
}

async function calcularDomicilio(direccionCliente: string, sucursal: string, subtotalPedido?: number, textoRecargo?: string): Promise<{
  distanciaKm: number;
  valorDomicilio: number;
  descripcion: string;
  fueraDeRango?: boolean;
  noEncontrada?: boolean;
  dosquebradas?: boolean;
}> {
  const sucursales: Record<string, string> = {
    "la_villa": "Calle 83 #16a-22, Pereira, Risaralda, Colombia",
    "circunvalar": "Avenida Circunvalar #8-94, Pereira, Risaralda, Colombia"
  };

  const origenDecodificado = sucursales[sucursal] || sucursales["la_villa"];
  const origen = encodeURIComponent(origenDecodificado);
  const isCoords = /^-?\d+\.?\d*,-?\d+\.?\d*$/.test(direccionCliente.trim());
  const destinoDecodificado = isCoords ? direccionCliente.trim() : limpiarDireccionParaGeo(direccionCliente) + ", Pereira, Colombia";
  if (!isCoords) console.log("📍 DESTINO LIMPIO:", destinoDecodificado);
  const destino = encodeURIComponent(destinoDecodificado);
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;

  const url = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${origen}&destinations=${destino}&mode=driving&key=${apiKey}`;

  const response = await fetch(url);
  const data = await response.json();

  console.log("=== CÁLCULO DOMICILIO ===");
  console.log("SUCURSAL:", sucursal);
  console.log("ORIGEN:", origenDecodificado);
  console.log("DESTINO:", direccionCliente);
  console.log("GOOGLE MAPS KEY:", apiKey ? "PRESENTE" : "AUSENTE");
  console.log("RESPUESTA GOOGLE:", JSON.stringify(data));

  const elemento = data.rows?.[0]?.elements?.[0];

  if (!elemento || elemento.status !== "OK") {
    console.log("📍 DOMICILIO - Sin resultado OK, usando base $4500");
    console.log("========================");
    return { distanciaKm: 0, valorDomicilio: 4500, descripcion: "Domicilio base", noEncontrada: true };
  }

  const distanciaMetros = elemento.distance.value;
  const distanciaKm = distanciaMetros / 1000;

  // Tope de distancia: más lejos = geocoding poco fiable (probable otra ciudad) → no cotizar
  const MAX_KM_DOMICILIO = 40;
  if (distanciaKm > MAX_KM_DOMICILIO) {
    const kmR = Math.round(distanciaKm * 10) / 10;
    console.log(`⚠️ Domicilio fuera de rango (${kmR}km) — geocoding poco fiable`);
    console.log("========================");
    return { distanciaKm: kmR, valorDomicilio: 4500, descripcion: "Domicilio por confirmar", fueraDeRango: true };
  }

  const MINIMO = 4500;
  const VALOR_POR_KM = 500;
  const KM_MINIMO = 2;
  let valorDomicilio = MINIMO;
  if (distanciaKm > KM_MINIMO) {
    valorDomicilio = MINIMO + Math.ceil(distanciaKm - KM_MINIMO) * VALOR_POR_KM;
  }

  valorDomicilio = Math.ceil(valorDomicilio / 500) * 500;

  if (distanciaKm < 1 || valorDomicilio < 4500) {
    valorDomicilio = 4500;
  }

  // Recargo por Dosquebradas (municipio vecino, un poco más lejos)
  const RECARGO_DOSQUEBRADAS = 1000;
  // Solo se revisa lo que el cliente escribió (dirección/textoRecargo), NO el geocodificado de
  // Google (destination_addresses): Google a veces etiqueta direcciones de Pereira cercanas al
  // límite (ej. unidad Hacienda / Av. San Mateo) como Dosquebradas, y eso bloqueaba por error
  // domicilios reales de Pereira muy cerca del restaurante.
  const esDosquebradas = esDireccionDosquebradas(`${direccionCliente} ${textoRecargo || ""}`);

  // Domicilio gratis en pedidos >= $100.000 (la promo gana sobre el recargo)
  if (subtotalPedido && subtotalPedido >= 100000) {
    valorDomicilio = 0;
  } else if (esDosquebradas) {
    valorDomicilio += RECARGO_DOSQUEBRADAS;
  }

  const distKmRedondeado = Math.round(distanciaKm * 10) / 10;
  const descripcion = valorDomicilio === 0
    ? `${distKmRedondeado}km → 🎉 Domicilio gratis`
    : `${distKmRedondeado}km → $${valorDomicilio.toLocaleString("es-CO")}${esDosquebradas ? " (incluye recargo Dosquebradas)" : ""}`;

  console.log("DISTANCIA KM:", distanciaKm);
  console.log("VALOR DOMICILIO:", valorDomicilio);
  console.log("========================");

  return { distanciaKm: distKmRedondeado, valorDomicilio, descripcion, dosquebradas: esDosquebradas };
}

// ¿La dirección es de Dosquebradas? (bloqueada por el cierre de Av. Circunvalar) → avisa + botones.
async function bloquearDosquebradas(phone: string, order: any, calculo: any, res: any): Promise<boolean> {
  if (!BLOQUEAR_DOSQUEBRADAS) return false;
  const esDq = !!(calculo && calculo.dosquebradas) || esDireccionDosquebradas(order?.direccion || "");
  if (!esDq) return false;
  order.valorDomicilio = undefined;
  order.distanciaKm = undefined;
  order.domicilioTexto = undefined;
  updateOrderStep(phone, "esperando_direccion");
  await sendWhatsAppButtons(phone, MSG_BLOQUEO_DOSQUEBRADAS, [
    { id: "recoger_villa_dq", title: "🏪 Recoger La Villa" },
    { id: "otra_direccion_dq", title: "📍 Otra dirección" }
  ]);
  return true;
}

const inactivityTimers = new Map<string, ReturnType<typeof setTimeout>>();
const phoneProcessing  = new Set<string>();
const processedMsgIds  = new Map<string, number>(); // messageId → timestamp ms

const LARGE_JSON_PATH = '/large-json-payload';
const APPLICATION_JSON = 'application/json';

export const initApp = async (
    config: Config,
    logger: pino.Logger
): Promise<App> => {
    const app = express();
    app.set('trust proxy', true);
    app.use(
        express.raw({
            limit: '1kb',
            type: (req) => req.headers['content-type'] !== APPLICATION_JSON,
        })
    );
    app.use(
        express.json({
            limit: '50kb',
            type: (req) => {
                return (
                    req.headers['content-type'] === APPLICATION_JSON &&
                    req.url !== LARGE_JSON_PATH
                );
            },
        })
    );
    app.use((req, res, next) => {
        const start = new Date().getTime();
        const ac = new AbortController();
        req.abortSignal = ac.signal;
        res.on('close', ac.abort.bind(ac));

        const requestId = req.headers['x-request-id']?.[0] || randomUUID();

        const l = logger.child({ requestId });

        let bytesRead = 0;
        req.on('data', (chunk: Buffer) => {
            bytesRead += chunk.length;
        });

        let bytesWritten = 0;
        const oldWrite = res.write;
        const oldEnd = res.end;
        res.write = function (chunk: Buffer | string, ...rest) {
            if (chunk) bytesWritten += chunk.length;

            // @ts-ignore
            return oldWrite.apply(res, [chunk, ...rest]);
        };
        // @ts-ignore
        res.end = function (chunk?: Buffer | string, ...rest) {
            if (chunk) bytesWritten += chunk.length;

            // @ts-ignore
            return oldEnd.apply(res, [chunk, ...rest]);
        };

        res.on('finish', () => {
            l.info(
                {
                    duration: new Date().getTime() - start,
                    method: req.method,
                    path: req.path,
                    status: res.statusCode,
                    ua: req.headers['user-agent'],
                    ip: getClientIp(req),
                    br: bytesRead,
                    bw: bytesWritten,
                },
                'Request handled'
            );
        });

        asl.run({ logger: l, requestId }, () => next());
    });
    app.use(helmet());
    app.use(compression());
    app.use(express.static(path.join(__dirname, '../public')));

    app.get(config.healthCheckEndpoint, (req, res) => {
        res.sendStatus(200);
    });

    app.get('/hi', (req, res) => {
        const s = asl.getStore();
        s?.logger.info('hi');
        res.send('hi');
    });

    app.post(
        '/echo',
        makeValidationMiddleware([ev.body('name').notEmpty()]),
        (req, res) => {
            res.json({ msg: `hi ${req.body.name}` });
        }
    );

    app.post(
        LARGE_JSON_PATH,
        express.json({ limit: '5mb', type: APPLICATION_JSON }),
        (req, res) => {
            // TODO: handle large json payload
            res.end();
        }
    );
app.get('/whatsapp', (req, res) => {
  const VERIFY_TOKEN = process.env.VERIFY_TOKEN || "crepes_token";

  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode && token) {
    if (mode === 'subscribe' && token === VERIFY_TOKEN) {
      console.log("WEBHOOK_VERIFICADO");
      return res.status(200).send(challenge);
    } else {
      return res.sendStatus(403);
    }
  }

  return res.status(400).send("Missing hub params");
});

const CREBOT_SUFFIX = "";

const CUERPO_SOLIDARIDAD =
  "En estos momentos difíciles que estamos viviendo por el terremoto, queremos enviar un abrazo enorme a todas las familias afectadas en Pereira y Risaralda. 🙏\n\n" +
  "Estamos con nuestra comunidad. Esperamos que tú y los tuyos estén bien y a salvo.\n\n" +
  "Cuando estés listo, aquí estamos para atenderte. 🫶";

const MSG_BIENVENIDA_NUEVO =
  "❤️ Hola, bienvenido a Las Crepes.\n\n" + CUERPO_SOLIDARIDAD;

const MSG_BIENVENIDA_RECURRENTE = (nombre?: string) =>
  nombre
    ? `❤️ Hola, ${nombre}, bienvenido a Las Crepes.\n\n` + CUERPO_SOLIDARIDAD
    : "❤️ Hola, bienvenido a Las Crepes.\n\n" + CUERPO_SOLIDARIDAD;

    function formatObservaciones(obs?: string) {
  if (!obs) return "";

  return obs
    .split(",")
    .map(o => o.trim())
    .join(" • ");
}
function formatLineaItem(item: any, withPrice = false): string {
  const extrasTexto = item.extras && item.extras.length > 0
    ? " +" + item.extras.map((e: any) => e.cantidad > 1 ? `${e.cantidad} ${e.nombre}` : e.nombre).join(", +")
    : "";
  const precioLinea = ((item.precio || 0) + (item.extras || []).reduce((s: number, e: any) => s + (e.precio || 0), 0)) * item.cantidad;
  const precioTexto = withPrice ? ` - $${precioLinea.toLocaleString("es-CO")}` : "";
  const linea = `* ${item.producto}${item.variante ? " - " + item.variante : ""}${extrasTexto} ×${item.cantidad}${precioTexto}`;
  const obsLinea = item.observaciones ? `\n  📝 ${formatObservaciones(item.observaciones)}` : "";
  return linea + obsLinea;
}

// Ids de productos de la categoría bebidas (jugos, gaseosas, agua, malteadas, limonadas...).
const BEBIDAS_IDS: Set<string> = new Set(
  (((menu.categorias as any[]).find((c: any) => c.id === "bebidas")?.productos) || []).map((p: any) => p.id)
);
// true si el ítem del carrito es una bebida (los toppings/extras nunca van sobre una bebida).
function esItemBebida(item: any): boolean {
  return !!item && BEBIDAS_IDS.has(item.productoId);
}
// Último ítem del carrito que NO es bebida (crepe/salada/dulce/waffle). undefined si sólo hay bebidas.
function ultimoItemNoBebida(order: any): any | undefined {
  if (!order?.items?.length) return undefined;
  for (let i = order.items.length - 1; i >= 0; i--) {
    if (!esItemBebida(order.items[i])) return order.items[i];
  }
  return undefined;
}

// Aplica una clasificación de Gemini (producto/eliminar/reemplazar/extra/observacion/pregunta)
// mutando el carrito y respondiendo con el resumen actualizado. Devuelve true si manejó el mensaje.
// Se usa como "editor de carrito por IA" para NOTAS DE VOZ (correcciones habladas del cliente).
async function aplicarClasificacionIA(phone: string, ai: any): Promise<boolean> {
  const order = getOrder(phone);
  if (!order || !ai) return false;
  const n = order.items.length;
  let cambio = "";

  if (ai.intent === "pregunta" && ai.respuesta) {
    await sendWhatsAppMessage(phone, ai.respuesta);
    return true;
  }

  if (ai.intent === "eliminar") {
    let idx = typeof ai.index === "number" ? ai.index : -1;
    if ((idx < 0 || idx >= n) && ai.nombre) {
      const nom = ai.nombre.toLowerCase();
      idx = order.items.findIndex((i: any) => (i.producto || "").toLowerCase().includes(nom));
    }
    if (idx < 0 || idx >= n) return false;
    const quitado = order.items[idx];
    order.items.splice(idx, 1);
    cambio = `Quité ${quitado.producto} 👍`;

  } else if (ai.intent === "reemplazar") {
    let idx = typeof ai.index === "number" ? ai.index : -1;
    if ((idx < 0 || idx >= n) && Array.isArray(ai.items) && ai.items.length) {
      // sin índice claro: quitar la última bebida (caso típico "agua no, mejor un jugo")
      for (let i = order.items.length - 1; i >= 0; i--) {
        if (esItemBebida(order.items[i])) { idx = i; break; }
      }
    }
    const saliente = idx >= 0 && idx < order.items.length ? order.items[idx].producto : undefined;
    if (idx >= 0 && idx < order.items.length) order.items.splice(idx, 1);
    if (Array.isArray(ai.items) && ai.items.length) createOrUpdateOrder(phone, ai.items);
    const entra = (ai.items || []).map((i: any) => i.producto).join(", ");
    cambio = saliente ? `Cambié ${saliente} por ${entra} 👍` : `Agregué ${entra} 👍`;

  } else if (ai.intent === "producto") {
    if (!Array.isArray(ai.items) || !ai.items.length) return false;
    createOrUpdateOrder(phone, ai.items);
    cambio = `Agregué ${ai.items.map((i: any) => i.producto).join(", ")} 👍`;

  } else if (ai.intent === "extra") {
    if (!ai.nombre) return false;
    const target = (typeof ai.productoIndex === "number" && ai.productoIndex >= 0 && ai.productoIndex < n && !esItemBebida(order.items[ai.productoIndex]))
      ? order.items[ai.productoIndex]
      : ultimoItemNoBebida(order);
    if (!target) return false;
    target.extras = target.extras || [];
    if (!target.extras.find((e: any) => e.nombre === ai.nombre)) {
      target.extras.push({ nombre: ai.nombre, precio: Number(ai.precio) || 0, cantidad: 1 });
    }
    cambio = `Agregué ${ai.nombre} a tu ${target.producto} 👍`;

  } else if (ai.intent === "observacion") {
    const obs = ai.texto || "";
    if (!obs) return false;
    const idx = typeof ai.productoIndex === "number" ? ai.productoIndex : -1;
    if (idx >= 0 && idx < n) {
      order.items[idx].observaciones = order.items[idx].observaciones ? `${order.items[idx].observaciones}, ${obs}` : obs;
    } else {
      order.items.forEach((i: any) => { i.observaciones = i.observaciones ? `${i.observaciones}, ${obs}` : obs; });
    }
    cambio = `Anoté: ${obs} 📝`;

  } else {
    return false;
  }

  updateOrderStep(phone, "post_agregar_producto");
  const actualizado = getOrder(phone)!;
  const resumen = actualizado.items.map((i: any) => formatLineaItem(i, true)).join("\n") || "(sin productos aún)";
  await sendWhatsAppButtons(phone,
    `${cambio}\n\nTu pedido va así:\n${resumen}\n\n¿Qué deseas hacer?`,
    [{ id: "confirmar", title: "✅ Confirmar" }, { id: "agregar_mas", title: "➕ Agregar" }, { id: "eliminar", title: "🗑️ Quitar" }]
  );
  return true;
}

// Fallback IA de carrito: consulta a Gemini con el contexto del pedido y aplica lo que pida el
// cliente (quitar/cambiar producto, extra al ítem correcto, swap de ingrediente misma categoría,
// pregunta del menú). Se usa como último recurso para TODO texto libre en pasos de carrito.
// Devuelve true si la manejó.
async function editarCarritoPorVoz(phone: string, text: string): Promise<boolean> {
  const order = getOrder(phone);
  if (!order) return false;
  // Guarda anti-costo: no llamar a Gemini para texto trivial ya manejado por handlers deterministas.
  const t = (text || "").trim().toLowerCase();
  const TRIVIAL = new Set(["si", "sí", "no", "ok", "okay", "dale", "listo", "gracias", "hola", "buenas", "confirmar", "agregar", "agregar_mas", "eliminar", "a", "b", "c", "1", "2", "3", "4", "5"]);
  if (t.length < 2 || TRIVIAL.has(t)) return false;
  const currentItems = order.items.map((i: any) => ({
    producto: i.producto, precio: i.precio, variante: i.variante,
    cantidad: i.cantidad, extras: (i.extras || []).map((e: any) => e.nombre)
  }));
  try {
    const ai = await classifyWithAI(text, currentItems, order.step || "");
    if (!ai) return false;
    return await aplicarClasificacionIA(phone, ai);
  } catch (e) {
    console.error("❌ Error editarCarritoPorVoz:", e);
    return false;
  }
}

// Limpia todos los campos del pedido (no solo items) para empezar de cero — se usa cuando el
// carrito queda vacío (por "eliminar todos" o por retirar el último producto) y también cuando el
// cliente pide explícitamente un pedido nuevo/diferente. Evita que datos del pedido anterior
// (observación, dirección, forma de pago...) sobrevivan a un pedido completamente distinto.
function limpiarCamposPedido(order: any) {
  order.items = [];
  order.direccion = undefined;
  order.tipoEntrega = undefined;
  order.valorDomicilio = undefined;
  order.formaPago = undefined;
  order.observacionesGenerales = undefined;
  order.observacionDireccion = undefined;
  order.upsellingFrutasMostrado = false;
  order.upsellingTocinetaMostrado = false;
  order.upsellingToppingsMostrado = false;
}

const DULCES_CON_QUESO_IDS = new Set(["nutella_crepe", "chocolate_crepe", "arequipe_crepe"]);

// Si el texto nombra explícitamente otro producto YA en el carrito (ej. "el de chocolate también
// es con queso", refiriéndose al Chocolate y no al último ítem agregado, que puede ser otro
// distinto), corrige ESE ítem en vez de asumir siempre el último.
function elegirItemObjetivoPorTexto(order: any, textoRaw: string): any {
  if (order.items.length > 1) {
    const t = textoRaw.toLowerCase();
    for (let i = order.items.length - 1; i >= 0; i--) {
      const nombre = (order.items[i].producto || "").toLowerCase().trim();
      if (nombre && new RegExp(`\\b${nombre.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(t)) {
        return order.items[i];
      }
    }
  }
  return order.items[order.items.length - 1];
}

// Aplica adiciones ("adicional de X"/"con X") y observaciones ("sin X"/"poco X") escritas como
// texto libre al ítem del carrito al que se refiera el texto (o al último si no nombra ninguno
// en particular). Reutiliza los extractores del parser (basados en disparadores, que NO toman
// "sin X" como extra). Devuelve el resumen aplicado o null.
function modificarItemPorTexto(order: any, textoRaw: string): { agregados: string[]; obs?: string } | null {
  if (!order?.items?.length) return null;

  // "con queso"/"sin queso" sueltos, cuando ya hay una crepe dulce (Nutella/Chocolate/Arequipe)
  // que ya pasó por la pregunta "¿con queso o sin queso?" (su observación ya dice una de las dos):
  // corregir ESA línea en vez de cobrar "queso" como adición pagada en el último ítem del carrito
  // (que puede ser un producto totalmente distinto, ej. una bebida).
  const textoQuesoSuelto = /^\s*(con|sin)\s+queso\s*$/i.test(textoRaw.trim());
  if (textoQuesoSuelto) {
    const dulceConQueso = order.items.find((it: any) =>
      DULCES_CON_QUESO_IDS.has(it.productoId) && /\b(con|sin)\s+queso\b/i.test(it.observaciones || "")
    );
    if (dulceConQueso) {
      const quiereConQueso = /^\s*con\b/i.test(textoRaw.trim());
      const nuevaObs = quiereConQueso ? "con queso" : "sin queso";
      dulceConQueso.observaciones = (dulceConQueso.observaciones || "").replace(/\b(con|sin)\s+queso\b/i, nuevaObs);
      return { agregados: [], obs: nuevaObs };
    }
  }

  const lastItem = elegirItemObjetivoPorTexto(order, textoRaw);
  const extraProducts = ((menu.categorias as any[]).find((c: any) => c.id === "extras")?.productos) || [];
  const prod = (menu.categorias as any[]).flatMap((c: any) => c.productos).find((p: any) => p.id === lastItem.productoId);

  const extras = extractExtrasFromFragment(textoRaw, extraProducts, prod); // ignora "sin X", respeta extrasDisponibles
  const obs = extractObservaciones(textoRaw.toLowerCase());                // "sin champiñones", "poco queso", etc.

  const agregados: string[] = [];
  lastItem.extras = lastItem.extras || [];
  for (const e of extras) {
    if (!lastItem.extras.find((x: any) => x.nombre === e.nombre)) {
      lastItem.extras.push(e);
      agregados.push(e.nombre);
    }
  }
  if (obs) lastItem.observaciones = lastItem.observaciones ? `${lastItem.observaciones}, ${obs}` : obs;

  return (agregados.length || obs) ? { agregados, obs } : null;
}

// Modificador por-ítem: "solo uno sin champiñones", "una de ellas marcada" → separa 1 unidad de una
// línea con cantidad>1 en su propia línea con esa observación (así la cocina distingue). Devuelve
// {producto, obs, restante} o null. Solo actúa si hay EXACTAMENTE UNA línea con cantidad>1 (sin ambigüedad).
// También cubre "sería solo 1 crepe"/"mejor que sean 1" (reducción pura, sin modificador) — en ese
// caso no separa una línea nueva, solo baja la cantidad (soloReduccion:true).
function separarUnidadPorTexto(order: any, textoRaw: string): { producto: string; obs: string; restante: number; soloReduccion?: boolean } | null {
  if (!order?.items?.length) return null;
  const t = (textoRaw || "").toLowerCase().trim();
  const tienePorUna = /\b(solo\s+)?(uno|una|1)\b/.test(t) || /\buno de ellos\b|\buna de ellas\b/.test(t);
  if (!tienePorUna) return null;
  const multi = order.items.filter((it: any) => (it.cantidad || 1) > 1);
  if (multi.length !== 1) return null;               // ambiguo o nada que separar
  const linea = multi[0];
  // Texto sin el prefijo "(sería) (solo) uno/una/un/1 (de ellos/ellas)"
  const resto = textoRaw.trim()
    .replace(/^\s*(ser(í|i)a\s+)?(mejor\s+)?(que\s+(sea|fuera)\s+)?(solo\s+)?(uno|una|un|1)\b\s*(de\s+ell[oa]s)?\s*/i, "")
    .replace(/^[,:;\s]+/, "")
    .trim();
  const tieneModificador = /\b(sin|con|marca(r|do|da)?|aparte|poco|bien|extra)\b/.test(t);
  if (!tieneModificador) {
    // Sin modificador real → es una reducción pura de cantidad (ej. "Sería solo 1 crepe"), no
    // hay nada que distinguir en una línea aparte. Solo se acepta si lo que sobra del texto es
    // vacío o es una referencia genérica al producto (no otra instrucción distinta).
    const esSoloReferenciaProducto = !resto || new RegExp(`^(crepe|crep|${linea.producto.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})s?$`, "i").test(resto);
    if (!esSoloReferenciaProducto) return null;
    linea.cantidad = (linea.cantidad || 1) - 1;
    return { producto: linea.producto, obs: "", restante: linea.cantidad, soloReduccion: true };
  }
  if (!resto) return null;
  linea.cantidad = (linea.cantidad || 1) - 1;
  order.items.push({
    productoId: linea.productoId,
    producto: linea.producto,
    precio: linea.precio,
    variante: linea.variante,
    cantidad: 1,
    observaciones: resto,
    extras: []
  });
  return { producto: linea.producto, obs: resto, restante: linea.cantidad };
}

// Tras responder jalapeños/queso para UN producto, revisa si quedan otros productos del mismo
// mensaje esperando la misma pregunta (ej. "Chocolate y Nutella" → hay que preguntar por los 2,
// no solo por el último). Si hay, pregunta por el siguiente y devuelve true (el caller debe
// retornar ya); si no, devuelve false para que el caller siga con el resumen normal.
async function avanzarPreguntaPendiente(phone: string, order: any): Promise<boolean> {
  const cola = order.preguntasPendientes as { tipo: "jalapenos" | "queso"; item: any }[] | undefined;
  if (!cola || cola.length === 0) {
    order.itemPreguntaActual = undefined;
    return false;
  }
  const siguiente = cola.shift()!;
  order.itemPreguntaActual = siguiente.item;
  if (siguiente.tipo === "jalapenos") {
    updateOrderStep(phone, "esperando_jalapenos");
    await sendWhatsAppButtons(phone,
      `¿Deseas tu ${siguiente.item.producto} con jalapeños o sin jalapeños?`,
      [{ id: "con_jalapenos", title: "Con jalapeños 🌶️" }, { id: "sin_jalapenos", title: "Sin jalapeños" }]
    );
  } else {
    updateOrderStep(phone, "esperando_queso_dulce");
    await sendWhatsAppButtons(phone,
      `¿Deseas tu ${siguiente.item.producto} con queso o sin queso? 🧀`,
      [{ id: "con_queso_dulce", title: "Con queso 🧀" }, { id: "sin_queso_dulce", title: "Sin queso" }]
    );
  }
  return true;
}

function getObservacionGeneralTexto(order: any) {
  return order.observacionesGenerales?.trim()
    ? "\n📝 Observación: " + order.observacionesGenerales.trim()
    : "";
}

const PALABRAS_DIRECCION = ["timbre", "porteria", "portería", "puerta", "piso", "apto", "apartamento", "casa", "edificio", "llamar", "tocar", "interior", "torre", "bloque", "local"];

function esObservacionDireccion(text: string): boolean {
  const norm = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return PALABRAS_DIRECCION.some(p => norm.includes(p));
}

// Tras confirmar, un producto del men\u00fa ("Breta\u00f1a") es un pedido nuevo, no una nota para el repartidor.
async function ofrecerNuevoPedidoPostConfirmacion(phone: string) {
  await sendWhatsAppButtons(phone,
    "Tu pedido ya est\u00e1 confirmado \ud83d\udd25 y no puedo agregarle productos.\n\n\u00bfQuieres hacer un *nuevo pedido* con eso?",
    [
      { id: "nuevo_pedido_conf", title: "Nuevo pedido \ud83e\udd5e" },
      { id: "hablar_asesor_conf", title: "Hablar con asesor \ud83d\udcac" }
    ]
  );
}

function buildResumenFooter(order: any, totals: { subtotal: number; domicilio: number; total: number }, descripcionDomicilio?: string) {
  const notaDomicilio = "\n⚠️ _El costo del domicilio es calculado por Google Maps y puede estar sujeto a ajustes._";
  const domicilioLinea = order.tipoEntrega === "domicilio"
    ? (totals.domicilio === 0
        ? "\n🎉 Domicilio gratis (pedido ≥ $100.000)"
        : "\n🛵 Domicilio: $" + totals.domicilio.toLocaleString("es-CO") + (descripcionDomicilio ? ` (${descripcionDomicilio})` : "") + notaDomicilio)
    : "";
  const obsLinea = getObservacionGeneralTexto(order);
  const obsDir = order.observacionDireccion?.trim() ? "\n📌 " + order.observacionDireccion.trim() : "";
  const entregaLinea = order.tipoEntrega === "domicilio"
    ? "\n📍 Dirección: " + (order.direccion || "No aplica") + obsDir
    : "\n🏪 Recoger en tienda";
  const descuentoLinea = (totals as any).descuento > 0
    ? "\n🎁 Descuento " + (order.descuentoPct || order.bonoPct) + "%: -$" + (totals as any).descuento.toLocaleString("es-CO")
    : "";
  return "\n\nSubtotal: $" + totals.subtotal.toLocaleString("es-CO") + domicilioLinea + descuentoLinea + "\nTotal: $" + totals.total.toLocaleString("es-CO") + (obsLinea ? "\n" + obsLinea : "") + entregaLinea;
}
// Muestra el resumen del pedido tras confirmar la dirección y pasa a esperando_confirmacion.
async function mostrarResumenTrasDireccion(phone: string, res: any) {
  updateOrderStep(phone, "esperando_confirmacion");
  const order = getOrder(phone)!;
  const totals = calculateTotal(order, order.valorDomicilio ?? 4500);
  const resumen = order.items.map((item: any) => formatLineaItem(item)).join("\n");
  await sendWhatsAppButtons(phone,
    "Perfecto 👌\n\nTu pedido es:\n" + resumen +
    buildResumenFooter(order, totals, order.domicilioTexto) +
    "\n\n📝 Si deseas una observación escríbela, o elige:",
    [
      { id: "confirmar", title: "Confirmar" },
      { id: "agregar_mas", title: "Agregar mas" },
      { id: "eliminar", title: "Eliminar" }
    ]
  );
  return res.sendStatus(200);
}

// Si el cliente eligió la sucursal MÁS LEJANA (la otra le queda ≥2km más cerca), avisa con botones
// Dejar / Cambiar. Devuelve true si interceptó (ya envió el aviso). Solo domicilio y una sola vez.
async function avisarSucursalMasCercana(phone: string): Promise<boolean> {
  const order = getOrder(phone);
  if (!order || order.tipoEntrega !== "domicilio" || order.sucursalChequeada) return false;
  order.sucursalChequeada = true;
  const chosen = order.sucursal === "circunvalar" ? "circunvalar" : "la_villa";
  const otra = chosen === "circunvalar" ? "la_villa" : "circunvalar";
  if (CIRCUNVALAR_CERRADA && otra === "circunvalar") return false;   // no sugerir la sede cerrada
  const chosenDist = order.distanciaKm || 0;
  const chosenVal = order.valorDomicilio ?? 4500;
  if (chosenDist <= 0) return false;
  const dest = order.locationCoords
    ? `${order.locationCoords.latitude},${order.locationCoords.longitude}`
    : (order.direccion || "");
  if (!dest) return false;
  let otraCalc;
  try {
    otraCalc = await calcularDomicilio(dest, otra, calculateTotal(order).subtotal, order.direccion || "");
  } catch (e) { return false; }
  if (!otraCalc || !otraCalc.distanciaKm || otraCalc.distanciaKm <= 0) return false;
  if (otraCalc.distanciaKm > chosenDist - 2) return false; // la elegida ya es la más cercana (o similar)

  order.sucursalAlt = otra;
  order.altValor = otraCalc.valorDomicilio;
  order.altDist = otraCalc.distanciaKm;
  order.altDomicilioTexto = otraCalc.descripcion;
  updateOrderStep(phone, "esperando_confirmacion_sucursal");
  const km = (n: number) => Math.round(n * 10) / 10;
  await sendWhatsAppButtons(phone,
    `📍 Elegiste *${nombreSucursal(chosen as SucKey)}* (~${km(chosenDist)}km, domicilio $${chosenVal.toLocaleString("es-CO")}), ` +
    `pero *${nombreSucursal(otra as SucKey)}* te queda más cerca (~${km(otraCalc.distanciaKm)}km, domicilio $${(otraCalc.valorDomicilio).toLocaleString("es-CO")}) 🛵\n\n` +
    "¿Confirmas tu sucursal o la cambias?",
    [
      { id: "dejar_suc", title: `Dejar ${nombreSucursal(chosen as SucKey)} ✅` },
      { id: "cambiar_suc", title: `Cambiar a ${nombreSucursal(otra as SucKey)} 🔄` }
    ]
  );
  return true;
}

// El descuento se puede canjear cuando el acumulado supera este porcentaje
const UMBRAL_CANJE = 5;

// Ofrece el botón de canje de descuento en el step de pago (solo si ya supera el umbral)
async function ofrecerDescuentoEnPago(phone: string) {
  const order = getOrder(phone);
  if (!order || order.descuentoPct) return;
  const disp = await getDescuento(phone);
  order.descuentoDisponible = disp;
  if (disp > UMBRAL_CANJE) {
    await sendWhatsAppButtons(phone,
      `🎁 Tienes *${disp}%* de descuento acumulado.\n\n` +
      `Sumas *1% por cada pedido* (hasta 30%). Puedes usarlo ahora o seguir acumulando para un descuento mayor 😊\n\n` +
      `¿Lo usas en este pedido?`,
      [{ id: "usar_descuento", title: `🎁 Usar mi ${disp}%` }]
    );
  }
}

// Aplica automáticamente (sin pedir código) un bono personal creado para este teléfono,
// en el step de pago del siguiente pedido que haga el cliente.
async function aplicarBonoPersonalEnPago(phone: string) {
  const order = getOrder(phone);
  if (!order || order.bonoId || order.descuentoPct) return; // ya tiene un descuento aplicado a este pedido
  const bono = await getBonoPersonalPorTelefono(phone);
  if (!bono) return;
  const vigente = (!bono.fecha_expira || new Date(bono.fecha_expira) >= new Date())
    && (bono.max_usos == null || Number(bono.usos_totales) < Number(bono.max_usos))
    && !(bono.una_vez_por_cliente && await clienteYaUsoBono(bono.id, phone));
  if (!vigente) return;
  order.bonoId = bono.id;
  order.bonoCodigo = bono.codigo;
  order.bonoPct = Number(bono.descuento_pct);
  await sendWhatsAppMessage(phone, `🎁 Aplicamos tu descuento especial del *${bono.descuento_pct}%* a este pedido. ¡Gracias por tu paciencia! 🥞❤️`);
}

function parseOlaClickText(text: string) {
  const toNum = (s: string | undefined) =>
    parseInt((s || "0").replace(/\./g, ""), 10) || 0;

  const nombreMatch    = text.match(/^Nombre:\s*(.+)$/m);
  const direccionMatch = text.match(/^Direcci[oó]n:\s*(.+)$/m);
  const entregaMatch   = text.match(/^Entrega:\s*\$\s*([\d.,]+)/m);
  const totalMatch     =
    text.match(/\*?Total\s+a\s+pagar:\s*\$\s*([\d.,]+)\*?/im) ||
    text.match(/^\*?Total:\s*\$\s*([\d.,]+)\*?/im);
  const propinaMatch   = text.match(/propina\s+([\d.,]+)/i);
  const tipoServMatch  = text.match(/Tipo de servicio:\s*(\w+)/i);
  const coordMatch     = text.match(/query=([\d.-]+),([\d.-]+)/);

  // Dirección: quitar URL de Google Maps y limpiar
  let direccion = (direccionMatch?.[1] || "")
    .replace(/\s*\(https?:\/\/[^)]+\)/g, "")
    .replace(/\s*—\s*\d+\s*—\s*/, " — ")
    .trim();

  // Parsear productos línea a línea
  type HCItem = { producto: string; cantidad: number; precio: number; observaciones?: string; extras: { nombre: string; precio: number; cantidad: number }[] };
  const items: HCItem[] = [];
  let cur: HCItem | null = null;

  for (const line of text.split("\n")) {
    // Línea de cabecera: *X2 NOMBRE  $ 51.000* o *1 NOMBRE $ 19.000*
    const prod = line.match(/^\*X?(\d+)\s+(.+?)\s+\$\s*([\d.,]+)\*\s*$/);
    if (prod) {
      if (cur) items.push(cur);
      cur = { producto: prod[2].trim(), cantidad: parseInt(prod[1]), precio: toNum(prod[3]), extras: [] };
      continue;
    }
    if (!cur) continue;
    // Sub-precio base "1 Unidad(es)  $ X" — ignorar, ya capturado en cabecera
    if (/^\s+\d+\s+Unidad/i.test(line)) continue;
    // Extra con precio: +1 NOMBRE $ 7.000
    const exP = line.match(/^\s*\+\d+\s+(.+?)\s+\$\s*([\d.,]+)\s*$/);
    if (exP) { cur.extras.push({ nombre: exP[1].trim(), precio: toNum(exP[2]), cantidad: 1 }); continue; }
    // Extra sin precio: +1 CON JALAPEÑOS
    const exS = line.match(/^\s*\+\d+\s+(.+?)\s*$/);
    if (exS && !line.includes("$")) { cur.extras.push({ nombre: exS[1].trim(), precio: 0, cantidad: 1 }); continue; }
    // Comentario / observación
    const com = line.match(/^\s*Comentario:\s*(.+)$/i);
    if (com) { cur.observaciones = com[1].trim(); }
  }
  if (cur) items.push(cur);

  return {
    nombre:       (nombreMatch?.[1] || "").trim(),
    direccion,
    entrega:      toNum(entregaMatch?.[1]),
    totalAPagar:  toNum(totalMatch?.[1]),
    propina:      toNum(propinaMatch?.[1]),
    tipoServicio: (tipoServMatch?.[1] || "domicilio").toLowerCase(),
    coordLat:     coordMatch?.[1] || null,
    coordLng:     coordMatch?.[2] || null,
    items
  };
}
function parseCartaDigitalText(text: string) {
  // Strip variation selectors and zero-width joiners that WhatsApp adds to emojis
  text = text.replace(/[️︎‍]/g, "");
  const toNum = (s: string) => parseInt(s.replace(/\./g, "").replace(",", ""), 10) || 0;
  // Strip leading emoji/symbol from a line to get plain content
  const stripEmoji = (s: string) => s.replace(/^[\u{1F000}-\u{1FFFF}\u{2000}-\u{2BFF}]\s*/u, "").trim();

  type CDItem = {
    producto: string;
    variante?: string;
    cantidad: number;
    precio: number;
    observaciones?: string;
    extras: { nombre: string; precio: number; cantidad: number }[];
  };

  const items: CDItem[] = [];
  let cur: CDItem | null = null;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Producto: *1. Crepe de Paris (Solo Pollo)* ×2
    const prod = trimmed.match(/^\*\d+\.\s+(.+?)(?:\s+\((.+?)\))?\*\s*[×x](\d+)/u);
    if (prod) {
      if (cur) items.push(cur);
      cur = {
        producto: prod[1].trim(),
        variante: prod[2]?.trim(),
        cantidad: parseInt(prod[3]),
        precio: 0,
        extras: []
      };
      continue;
    }
    if (!cur) continue;
    if (trimmed.startsWith("*TOTAL")) continue;

    // Precio: línea que termina en $XX.XXX (no depende del emoji 💰)
    const precioMatch = trimmed.match(/\$\s*([\d.]+)\s*$/u);
    if (precioMatch) {
      cur.precio = Math.round(toNum(precioMatch[1]) / cur.cantidad);
      continue;
    }

    // Clasificar el contenido restante por el primer carácter del emoji
    const firstCP = [...trimmed][0];  // primer code point Unicode
    const content = stripEmoji(trimmed);
    if (!content) continue;

    // ➕ (U+2795) o + → extras
    if (firstCP === "➕" || firstCP === "+" || firstCP === "➕") {
      for (const ex of content.split(",")) {
        const nombre = ex.trim();
        if (nombre) cur.extras.push({ nombre, precio: 0, cantidad: 1 });
      }
      continue;
    }

    // 📝 (U+1F4DD) → observación
    if (firstCP === "📝" || firstCP === "\u{1F4DD}") {
      cur.observaciones = content;
      continue;
    }

    // Cualquier otra línea con texto bajo el producto = adición/topping (ej. bullet "• Tocineta"
    // que no vino con ➕). Se agrega como extra sin costo extra (el precio ya está en la línea $).
    if (/[a-záéíóúñ]/i.test(content)) {
      for (const t of content.split(",")) {
        const nombre = t.trim();
        if (nombre && /[a-záéíóúñ]/i.test(nombre)) {
          cur.extras.push({ nombre, precio: 0, cantidad: 1 });
        }
      }
    }
  }
  if (cur) items.push(cur);

  const totalMatch = text.match(/\*TOTAL:\s*\$\s*([\d.,]+)\*/);
  const nombreM = text.match(/Nombre:\*?\s*(.+)/i);
  const dirM    = text.match(/Direcci[oó]n:\*?\s*(.+)/i);
  return {
    items,
    total: toNum(totalMatch?.[1] || "0"),
    nombre:    nombreM?.[1]?.replace(/\*+$/, "").trim() || undefined,
    direccion: dirM?.[1]?.replace(/\*+$/, "").trim() || undefined
  };
}

// Liquida el domicilio para la dirección ya guardada (pedido de carta digital) y muestra la
// confirmación de dirección. Reutiliza calcularDomicilio y el step esperando_confirmacion_direccion.
async function liquidarDomicilioCartaYConfirmar(phone: string, res: any) {
  const order = getOrder(phone)!;
  order.valorDomicilio = undefined; order.distanciaKm = undefined; order.domicilioTexto = undefined;
  let valorDomicilio = 4500, descripcionDomicilio = "", fueraDeRango = false, esDq = false;
  try {
    const calculo = await calcularDomicilio(order.direccion || "", order.sucursal || "la_villa", calculateTotal(order).subtotal);
    fueraDeRango = !!calculo.fueraDeRango;
    esDq = !!calculo.dosquebradas;
    valorDomicilio = calculo.valorDomicilio;
    descripcionDomicilio = calculo.descripcion;
    order.valorDomicilio = valorDomicilio;
    order.distanciaKm = calculo.distanciaKm;
    order.domicilioTexto = calculo.descripcion;
  } catch (e) { console.log("Error calculando domicilio carta:", e); }

  // Cierre Circunvalar: bloquear domicilios a Dosquebradas
  if (await bloquearDosquebradas(phone, order, { dosquebradas: esDq }, res)) return;

  if (fueraDeRango) {
    // Dirección de texto poco fiable (probable otra ciudad) → pedir GPS o reescribir
    order.valorDomicilio = undefined; order.distanciaKm = undefined; order.domicilioTexto = undefined;
    updateOrderStep(phone, "esperando_direccion");
    await sendWhatsAppMessage(phone,
      "No pude calcular bien el domicilio para esa dirección 📍 Compárteme tu *ubicación GPS* o escríbela de nuevo con barrio y ciudad 😊"
    );
    return res.sendStatus(200);
  }

  updateOrderStep(phone, "esperando_confirmacion_direccion");
  await sendWhatsAppButtons(phone,
    `¿Es correcta esta dirección? 📍\n\n*${order.direccion}*` +
    (descripcionDomicilio ? `\n\n${descripcionDomicilio}` : "") +
    `\n💵 Domicilio: $${valorDomicilio.toLocaleString("es-CO")}`,
    [
      { id: "a", title: "Confirmar ✅" },
      { id: "b", title: "Corregir ✏️" },
      { id: "c", title: "Complementar 📝" }
    ]
  );
  return res.sendStatus(200);
}
// Datos de pago (Nequi/Daviplata o Bancolombia) del método ya elegido, con los números por sucursal.
function instruccionesPago(order: any): string {
  const total = calculateTotal(order).total;
  if (order.formaPago === "bancolombia") {
    const num = order.sucursal === "circunvalar" ? "27000004514" : "27033825108";
    const llave = order.sucursal === "circunvalar" ? "0040652828" : "@niet661";
    return `El total a pagar es: $${total.toLocaleString("es-CO")}\n\nTransferencia Bancolombia/Llave:\n🏦 Cuenta de ahorros\n💳 ${num}\n🔑 Llave: ${llave}\n\nCuando realices el pago envíame el comprobante 📸`;
  }
  const nequiNum = order.sucursal === "circunvalar" ? "3205839477" : "3207218267";
  return `El total a pagar es: $${total.toLocaleString("es-CO")}\n\nPago por Nequi/Daviplata:\n📱 ${nequiNum}\n\nCuando realices el pago envíame el comprobante 📸`;
}

// PQR de pago: en el paso de comprobante, el cliente reporta un problema/pregunta para pagar
// (ej. "necesito una llave", "no me deja", "el producto no existe"). Aclara la 1ª vez y escala a
// un asesor si insiste. Devuelve true si manejó el mensaje. `stepAsesor`=paso al que volver.
async function manejarProblemaPago(phone: string, text: string): Promise<boolean> {
  const order = getOrder(phone);
  if (!order) return false;
  const l = (text || "").toLowerCase();
  const pideAsesor = /\basesor|persona|humano|agente\b/.test(l);
  const esProblemaPago =
    l.includes("llave") || l.includes("no me deja") || l.includes("no puedo") ||
    l.includes("no funciona") || l.includes("no sale") || l.includes("no me da") ||
    l.includes("no existe") || l.includes("no aparece") || l.includes("error") ||
    l.includes("numero") || l.includes("número") || l.includes("cuenta") ||
    l.includes("como ") || l.includes("cómo ") || l.includes("donde") || l.includes("dónde") ||
    l.includes("no tengo") || l.includes("dice que") || l.includes("ayuda") || pideAsesor;
  if (!esProblemaPago) return false;

  order.comprobanteAyudaAttempts = (order.comprobanteAyudaAttempts || 0) + 1;

  // Escalar si insiste (2ª vez) o pide explícitamente un asesor
  if (order.comprobanteAyudaAttempts >= 2 || pideAsesor) {
    order.comprobanteAyudaAttempts = 0;
    updateOrderStep(phone, "esperando_asesor");
    const nombreA = order.nombre || phone;
    const sedeA = order.sucursal === "circunvalar" ? "Av. Circunvalar" : "La Villa";
    sendWhatsAppMessage("573151913928",
      `💬 CLIENTE CON PROBLEMA DE PAGO\n\n👤 ${nombreA}\n📞 ${phone}\n🏪 ${sedeA}\n💬 "${text}"`).catch(() => {});
    await sendWhatsAppMessage(phone,
      "Te comunico con un asesor 😊 En breve alguien te ayuda con el pago.\n\nO llámanos directamente:\n📞 La Villa: 606 341 3020 | Circunvalar: 606 345 0257");
    return true;
  }

  // 1ª vez: aclarar según el método
  if (order.formaPago === "bancolombia") {
    await sendWhatsAppMessage(phone, instruccionesPago(order));
  } else {
    const nequiNum = order.sucursal === "circunvalar" ? "3205839477" : "3207218267";
    await sendWhatsAppMessage(phone,
      `Para Nequi/Daviplata transfiere al *número de celular* 📱 *${nequiNum}* — ese número es el destino, en Nequi/Daviplata *no* necesitas una llave 😊\n\nCuando realices el pago, envíame la foto del comprobante 📸\n\nSi sigues con problemas escribe *asesor* y te ayudamos.`);
  }
  return true;
}

// Detecta y responde preguntas de ingredientes ("que ingredientes trae", "que contiene la vegetariana",
// "que ingredientes trae" sin nombre → se asume el último producto agregado al pedido). Usa matching
// difuso (findBestProductMatches) para resolver variantes de género/typos (vegetariano ↔ vegetariana).
// Devuelve true si respondió (el caller debe cortar el flujo normal), false si no aplica.
async function responderPreguntaIngredientes(phone: string, text: string): Promise<boolean> {
  const normTextIQ = normalizeText(text);
  const ingredientQueryM =
    normTextIQ.match(/^(?:(?:quiero saber|me (?:puedes?|puede) decir)\s+)?que\s+ingredientes\s+(?:tiene|lleva|trae|contiene|incluye)(?:\s+(?:la\s+|el\s+|una?\s+)?(.+?))?[\?]?\s*$/) ||
    normTextIQ.match(/^(?:(?:quiero saber|me (?:puedes?|puede) decir)\s+)?que\s+(?:tiene|lleva|trae|contiene|incluye)\s+(?:la\s+|el\s+|una?\s+)?(.+?)[\?]?\s*$/) ||
    normTextIQ.match(/^ingredientes?\s+(?:de\s+)?(?:la\s+|el\s+|una?\s+)?(.+?)[\?]?\s*$/);

  if (!ingredientQueryM) return false;

  const queryTerm = (ingredientQueryM[1] || "").trim();
  const allProdsIQ = (menu.categorias as any[]).reduce((acc: any[], c: any) => acc.concat(c.productos), []);

  let bestProd: any = queryTerm ? (findBestProductMatches(queryTerm, allProdsIQ)[0] || null) : null;

  // Sin nombre de producto explícito (ej. "y que ingredientes trae") → asumir el último ítem del pedido.
  const order = getOrder(phone);
  const lastItem = order?.items?.[order.items.length - 1];
  if (!bestProd && lastItem) {
    bestProd =
      allProdsIQ.find((p: any) => normalizeText(p.nombre) === normalizeText(lastItem.producto)) ||
      findBestProductMatches(normalizeText(lastItem.producto), allProdsIQ)[0] ||
      null;
  }
  if (!bestProd) return false;

  const tieneIngredientes = bestProd.ingredientes && bestProd.ingredientes.length > 0;
  const ingredientesTexto = tieneIngredientes
    ? bestProd.ingredientes.map((i: string) => `• ${i}`).join("\n")
    : "No tengo información detallada de ingredientes para este producto.";

  const yaEnCarrito = order?.items?.some((it: any) => normalizeText(it.producto) === normalizeText(bestProd.nombre));
  if (yaEnCarrito) {
    await sendWhatsAppMessage(phone, `*${bestProd.nombre}* lleva:\n\n${ingredientesTexto}`);
  } else {
    if (!order) { createOrUpdateOrder(phone, []); }
    getOrder(phone)!.pendingProductQuery = { id: bestProd.id, nombre: bestProd.nombre, precio: bestProd.precio };
    await sendWhatsAppMessage(phone, `*${bestProd.nombre}* lleva:\n\n${ingredientesTexto}\n\n¿Deseas pedirlo? 😊`);
  }
  return true;
}

// Procesa un pin de ubicación como nueva dirección: geocodifica, cotiza domicilio y pide confirmar.
// Reutilizable desde esperando_direccion / _complemento_direccion / _confirmacion_direccion.
async function procesarUbicacion(phone: string, latitude: number, longitude: number, res: any) {
  let direccionGeocoded = `${latitude},${longitude}`;
  const mapsKey = process.env.GOOGLE_MAPS_API_KEY;
  if (mapsKey) {
    try {
      const geoRes = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${latitude},${longitude}&key=${mapsKey}`);
      const geoData = await geoRes.json() as any;
      if (geoData.results?.[0]?.formatted_address) direccionGeocoded = geoData.results[0].formatted_address;
    } catch (e) { console.error("❌ Error geocoding location:", e); }
  }
  updateOrderAddress(phone, direccionGeocoded);
  const order = getOrder(phone)!;
  order.locationCoords = { latitude, longitude };
  order.valorDomicilio = undefined; order.distanciaKm = undefined; order.domicilioTexto = undefined;
  let valorDomicilio = 4500, descripcionDomicilio = "";
  try {
    const calculo = await calcularDomicilio(`${latitude},${longitude}`, order.sucursal || "la_villa", calculateTotal(order).subtotal, order.direccion || "");
    valorDomicilio = calculo.valorDomicilio; descripcionDomicilio = calculo.descripcion;
    order.valorDomicilio = valorDomicilio; order.distanciaKm = calculo.distanciaKm; order.domicilioTexto = calculo.descripcion;
  } catch (e) { console.log("Error calculando domicilio (ubicacion):", e); }
  order.gpsDistanciaKm = order.distanciaKm || 0;
  order.gpsSnapshot = { direccion: order.direccion || "", coords: { latitude, longitude }, valorDomicilio: order.valorDomicilio || 4500, domicilioTexto: order.domicilioTexto || "", distanciaKm: order.distanciaKm || 0 };
  updateOrderStep(phone, "esperando_confirmacion_direccion");
  await sendWhatsAppButtons(phone,
    `¿Es correcta esta dirección? 📍\n\n*${order.direccion}*` +
    (descripcionDomicilio ? `\n\n${descripcionDomicilio}` : "") +
    `\n💵 Domicilio: $${valorDomicilio.toLocaleString("es-CO")}`,
    [{ id: "a", title: "Confirmar ✅" }, { id: "b", title: "Corregir ✏️" }, { id: "c", title: "Complementar 📝" }]);
  return res.sendStatus(200);
}

async function handleOperationalRouting(order: any, totals: any) {
  const numeroOrden = await getNextOrderNumberForDay();
  order.numeroOrden = numeroOrden;

  const sucursalTexto = order.sucursal === "la_villa" ? "La Villa" : order.sucursal === "circunvalar" ? "Av. Circunvalar" : order.sucursal || "No definida";

  const listaProductos = order.items.map((i: any) => {
    const obsTexto = i.observaciones ? ` (${i.observaciones})` : "";
    const extrasTexto = i.extras && i.extras.length > 0
      ? " +" + i.extras.map((e: any) => e.nombre).join(", +")
      : "";
    const precioLinea = ((i.precio || 0) + (i.extras || []).reduce((s: number, e: any) => s + (e.precio || 0), 0)) * i.cantidad;
    return `* ${i.producto}${i.variante ? " - " + i.variante : ""}${obsTexto}${extrasTexto} ×${i.cantidad} - $${precioLinea.toLocaleString("es-CO")}`;
  }).join("\n");

  const direccionLinea = order.tipoEntrega === "domicilio"
    ? (order.direccion || "Sin dirección") + (order.observacionDireccion?.trim() ? `\n📋 Obs. dirección: ${order.observacionDireccion.trim()}` : "")
    : "Recoger en tienda";

  const resumenDomiciliarios =
    `🔔 Pedido #${numeroOrden} - Listo para recoger en 20 minutos\n\n` +
    `👤 Nombre: ${order.nombre || "Cliente"}\n` +
    `📞 Tel: ${order.telefono}\n\n` +
    `🧾 Productos:\n${listaProductos}\n\n` +
    `💰 Subtotal: $${totals.subtotal.toLocaleString("es-CO")}\n` +
    `🛵 Domicilio: $${totals.domicilio.toLocaleString("es-CO")}\n` +
    `💵 Total: $${totals.total.toLocaleString("es-CO")}\n\n` +
    `📍 Dirección: ${direccionLinea}\n` +
    `💳 Pago: ${order.formaPago || "No definido"}\n` +
    `🏪 Sucursal: ${sucursalTexto}` +
    (order.observacionesGenerales?.trim() ? `\n📝 Observación: ${order.observacionesGenerales.trim()}` : "") +
    (order.factura ? `\n\n📄 Factura: ${order.factura}` + (order.emailFactura ? `\n📧 Email factura: ${order.emailFactura}` : "") : "");

  // Mantener resumenInterno para circunvalar y logs
  const resumenInterno = resumenDomiciliarios;

  console.log("=== ROUTING OPERATIVO ===");
  console.log("SUCURSAL:", order.sucursal);
  console.log("TIPO ENTREGA:", order.tipoEntrega);
  console.log("FORMA PAGO:", order.formaPago);
  console.log("CIRCUNVALAR_PHONE:", process.env.CIRCUNVALAR_PHONE);
  console.log("VILLA_DOMICILIOS_DESTINO:", process.env.VILLA_DOMICILIOS_DESTINO);

  const sucursal = (order.sucursal || "").toString().trim().toLowerCase();

  if (sucursal === "circunvalar") {
    console.log("✅ ENTRÓ A RUTA CIRCUNVALAR");
    try {
      await sendWhatsAppMessage("573217233342", resumenInterno);
      console.log("✅ RESUMEN PEDIDO ENVIADO A CIRCUNVALAR (573217233342)");
    } catch (error) {
      console.error("❌ ERROR ENVIANDO A CIRCUNVALAR:", error);
    }
    return;
  }

  if (sucursal === "la_villa") {
    console.log("✅ ENTRÓ A RUTA LA VILLA");

    if (order.tipoEntrega === "domicilio") {
      const domicilioMsg =
        "🚚 DOMICILIO VILLA\n\n" +
        `👤 ${order.nombre || "Cliente"}\n` +
        `📞 ${order.telefono}\n` +
        `📍 ${order.direccion || "Sin dirección"}\n` +
        `💳 Pago: ${order.formaPago || "No definido"}\n` +
        `💰 Pedido: $${totals.subtotal}\n` +
        `🛵 Domicilio: $${totals.domicilio}\n` +
        (order.formaPago === "efectivo"
          ? `💵 Cobrar: $${totals.total}\n`
          : "");

      if (!process.env.VILLA_DOMICILIOS_DESTINO) {
        console.error("❌ VILLA_DOMICILIOS_DESTINO no está definida");
      } else {
        try {
          await sendWhatsAppMessage(process.env.VILLA_DOMICILIOS_DESTINO, domicilioMsg);
          console.log("✅ MENSAJE ENVIADO A DOMICILIOS VILLA");
        } catch (error) {
          console.error("❌ ERROR ENVIANDO A DOMICILIOS VILLA:", error);
        }
      }
    }

    try {
      await sendWhatsAppMessage("573151913928", resumenDomiciliarios);
      console.log("✅ RESUMEN PEDIDO ENVIADO A LA VILLA (573151913928)");
    } catch (error) {
      console.error("❌ ERROR ENVIANDO A LA VILLA:", error);
    }

    console.log("🖨️ IMPRIMIR COMANDA VILLA:");
    console.log(resumenDomiciliarios);
    return;
  }

  console.warn("⚠️ SUCURSAL NO RECONOCIDA EN ROUTING:", order.sucursal);
}
// 👇 DESPUÉS sigue tu endpoint
app.post("/whatsapp", async (req: Request, res: Response) => {
  console.log("============== PAYLOAD ==============");
  console.log(JSON.stringify(req.body, null, 2));
  console.log("=====================================");

  const _fromPhone: string | undefined = req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.from;

  try {

  const entry = req.body.entry?.[0];
  const changes = entry?.changes;
  const value = changes?.[0]?.value;
  const messages = value?.messages;

  console.log("ENTRY ID:", entry?.id);
  console.log("CHANGES:", JSON.stringify(changes));
  console.log("VALUE:", JSON.stringify(value));
  console.log("MESSAGES:", JSON.stringify(messages));

  if (!messages || messages.length === 0) {
    console.log("SIN MENSAJES");
    return res.sendStatus(200);
  }

  const messageData = messages[0];

  if (!messageData) {
    console.log("No hay mensaje de usuario");
    return res.sendStatus(200);
  }

  const phone = messageData.from;

  // Ignorar mensajes de grupos (tienen @ en el ID)
  if (phone.includes("@g.us")) {
    return res.sendStatus(200);
  }

  // Deduplicación por messageId (retries de WhatsApp Cloud API)
  const msgId: string | undefined = messageData.id;
  if (msgId) {
    const now = Date.now();
    if (processedMsgIds.has(msgId)) {
      return res.sendStatus(200);
    }
    processedMsgIds.set(msgId, now);
    for (const [id, ts] of processedMsgIds) {
      if (now - ts > 60_000) processedMsgIds.delete(id);
    }
  }

  // Lock por teléfono (previene race condition con mensajes en ráfaga)
  if (phoneProcessing.has(phone)) {
    return res.sendStatus(200);
  }
  phoneProcessing.add(phone);

  const customer = await getCustomerByPhone(phone);
  // Nombre mal guardado (frase de pago, >3 palabras, etc.) → descartarlo para saludar genérico
  // y volver a pedir el nombre más adelante.
  if (customer?.name && !nombreValido(customer.name)) customer.name = undefined;
  // Dirección mal guardada (mensaje del bot pegado) → limpiarla para display, link de carta y reuso.
  if (customer?.last_address) customer.last_address = limpiarDireccionGuardada(customer.last_address);
  const tieneUltimoPedido = !!(
    customer?.last_order &&
    Array.isArray(customer.last_order) &&
    customer.last_order.length > 0
  );
  const COORDS_REGEX = /^-?\d+\.\d+,-?\d+\.\d+$/;
  const tieneUltimaDir = !!(
    customer?.last_address &&
    customer.last_address.trim().length > 3 &&
    customer.last_address.trim() !== "null" &&
    !COORDS_REGEX.test(customer.last_address.trim())
  );
  // Nota de voz → transcribir y tratarla como si fuera un mensaje de texto normal
  let vinoDeAudio = false;
  if (messageData.type === "audio" && messageData.audio?.id) {
    const transcripcion = await transcribirAudioWhatsApp(messageData.audio.id, messageData.audio.mime_type);
    if (!transcripcion) {
      await sendWhatsAppMessage(phone, "No pude entender el audio 🙈 ¿Me lo escribes por favor? 😊");
      return res.sendStatus(200);   // el finally libera el lock
    }
    messageData.type = "text";
    messageData.text = { body: transcripcion };
    vinoDeAudio = true;
  }

  const text = messageData.text?.body
  || messageData.interactive?.button_reply?.id
  || messageData.interactive?.list_reply?.id
  || "mensaje";

  saveMessage(phone, "cliente", (vinoDeAudio ? "🎤 " : "") + text).catch(() => {});
  const lower = text.toLowerCase().trim();

  const tipoMensaje = messageData.type || "desconocido";
  // true cuando el mensaje viene de un clic en botón de WhatsApp (no texto escrito a mano)
  const esBoton = tipoMensaje === "interactive";

  // Reenviar SIEMPRE cualquier imagen recibida al WhatsApp de la sucursal (comprobantes,
  // fachadas, fotos de producto), incluso si el asesor intervino o el bot está en silencio.
  const imgReenvioId = messageData.image?.id;
  if (imgReenvioId) {
    const ordImg = getOrder(phone);
    const stepImg = ordImg?.step;
    // Evitar doble envío: el flujo de comprobante ya reenvía (salvo que el asesor haya intervenido)
    const yaLoManejaComprobante =
      (stepImg === "esperando_comprobante" || stepImg === "esperando_comprobante_holaclick") &&
      !ordImg?.asesorIntervenido;
    if (!yaLoManejaComprobante) {
      const numeroSuc = ordImg?.sucursal === "circunvalar" ? "573217233342" : "573151913928";
      const nombreImg = ordImg?.nombre || customer?.name || "";
      sendWhatsAppMessage(numeroSuc, `📸 Imagen recibida${nombreImg ? " de " + nombreImg : ""}\n📞 ${phone}`)
        .then(() => sendWhatsAppImageById(numeroSuc, imgReenvioId))
        .catch(e => console.error("❌ Reenvío imagen a sucursal:", e));
    }
  }

  // Ignorar mensajes que son solo emojis o símbolos sin texto procesable
  const textoReal = text.replace(/[^\w\sáéíóúüñÁÉÍÓÚÜÑ]/g, "").trim();
  if (!textoReal && !esBoton) return res.sendStatus(200);

  // Plantilla automática de OlaClick sobre el AVANCE de un pedido (Nº CO-XXXX) → ignorar.
  // OJO: NO confundir con un PEDIDO real de OlaClick ("Vengo de https://las-crepes.ola.click"),
  // que también trae "CO-XXXX" y "Estado del pago" y SÍ debe procesarse.
  const esPedidoOlaClickEntrante = text.includes("Vengo de https://las-crepes.ola.click");
  const esConsultaAvanceOlaClick =
    !esPedidoOlaClickEntrante &&
    /\bco-?\d{6,}\b/i.test(text) &&
    (lower.includes("avance") || lower.includes("informacion") || lower.includes("información"));
  if (esConsultaAvanceOlaClick) {
    return res.sendStatus(200); // no responder — plantilla automática de OlaClick
  }

  console.log("=== PROCESANDO MENSAJE ===");
  console.log("PHONE:", phone);
  console.log("TEXT:", text);
  console.log("TIPO:", tipoMensaje);
  console.log("==========================");

  if (!phone) {
    console.log("Evento sin telefono");
    return res.sendStatus(200);
  }

  let currentOrder = getOrder(phone);

  // Si el asesor intervino, ignorar el siguiente mensaje del cliente (no responder)
  if (currentOrder?.asesorIntervenido) {
    currentOrder.asesorIntervenido = false;
    currentOrder.inactivityPending = false;
    return res.sendStatus(200);
  }

  // Bot desconectado por el asesor desde el panel: silencio total y SIN cambiar el paso,
  // para que al reconectar el bot retome el flujo justo donde iba. El mensaje del cliente ya
  // quedó guardado (se ve en el panel) y las imágenes ya se reenviaron a la sucursal.
  if (currentOrder?.botPausado) {
    return res.sendStatus(200);
  }

  // Reset de sesión inactiva: +2h sin interactuar → empezar flujo nuevo (cualquier step salvo asesor)
  const esMsgPedidoEntrante =
    text.includes("PEDIDO - LAS CREPES") ||
    text.includes("Vengo de https://las-crepes.ola.click");
  if (currentOrder && currentOrder.step !== "esperando_asesor" && !esMsgPedidoEntrante) {
    const inactivoMs = Date.now() - (currentOrder.lastInteraction || Date.now());
    const DOS_HORAS_MS = 2 * 60 * 60 * 1000;
    if (inactivoMs > DOS_HORAS_MS) {
      clearOrder(phone);
      createOrUpdateOrder(phone, []);
      updateOrderStep(phone, "esperando_menu_principal");
      currentOrder = getOrder(phone)!;
      currentOrder.lastInteraction = Date.now();
      if (tieneUltimoPedido) {
        await sendWhatsAppButtons(phone,
          MSG_BIENVENIDA_RECURRENTE(customer?.name?.trim() || undefined) + CREBOT_SUFFIX,
          [
            { id: "a", title: "Pedido anterior 🔄" },
            { id: "b", title: "Pedir algo nuevo 🥞" },
            { id: "3", title: "Otros 💬" }
          ]
        );
      } else {
        await sendWhatsAppButtons(phone,
          MSG_BIENVENIDA_NUEVO + CREBOT_SUFFIX,
          [
            { id: "1", title: "Hacer un pedido 🥞" },
            { id: "2", title: "Ver menu 📋" },
            { id: "3", title: "Otros 💬" }
          ]
        );
      }
      return res.sendStatus(200);
    }
  }
  // Marcar actividad para la próxima medición de inactividad
  if (currentOrder) currentOrder.lastInteraction = Date.now();

  // Guard global: sesión activa con items en curso (protege contra flujos de bienvenida incorrectos)
  const sesionActiva = currentOrder != null
    && (currentOrder.items?.length ?? 0) > 0
    && currentOrder.step !== "esperando_menu_principal"
    && currentOrder.step !== "confirmado";

  // Limpiar timer de inactividad al recibir cualquier mensaje
  const existingTimer = inactivityTimers.get(phone);
  if (existingTimer) {
    clearTimeout(existingTimer);
    inactivityTimers.delete(phone);
  }

  // Respuesta del cliente tras una oferta "¿Lo agrego?" / "¿Deseas pedirlo?"
  if (currentOrder?.pendingProductQuery) {
    const ppq = currentOrder.pendingProductQuery;
    const declina = lower === "no" || lower.startsWith("no ") || lower.includes("no gracias") ||
                    lower.includes("mejor no") || lower.includes("asi no") || lower.includes("no quiero");
    const parsedGuard = parseOrder(text);
    const pideOtro = parsedGuard.items.length > 0 || !!parsedGuard.ambiguousChoice;   // nombró otro producto → no usar el pendiente
    const afirma = !declina && !pideOtro && (
      lower === "si" || lower === "sí" || lower === "dale" || lower === "ok" || lower === "okay" ||
      lower === "listo" || lower === "eso" || lower === "por favor" || lower === "porfa" ||
      lower.includes("quiero") || lower.includes("pedirlo") || lower.includes("agrega") ||
      lower.includes("añad") || lower.includes("anad") || lower.includes("me da") ||
      lower.includes("dame") || lower.includes("regala") || /^\s*\d{1,2}\s*$/.test(lower)
    );

    if (declina) {
      currentOrder.pendingProductQuery = undefined;
      await sendWhatsAppMessage(phone, "¡Listo! 😊 ¿Deseas algo más o ver el menú?");
      return res.sendStatus(200);
    }

    if (afirma) {
      currentOrder.pendingProductQuery = undefined;
      // Cantidad: número (3) o palabra (un/uno/una/dos…diez), tope 20
      const palabrasNum: Record<string, number> = { un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10 };
      let cant = 1;
      const numMatch = lower.match(/\b(\d{1,2})\b/);
      if (numMatch) cant = parseInt(numMatch[1]);
      else for (const [w, n] of Object.entries(palabrasNum)) { if (new RegExp(`\\b${w}\\b`).test(lower)) { cant = n; break; } }
      cant = Math.max(1, Math.min(20, cant));

      const allProdsPPQ = (menu.categorias as any[]).reduce((acc: any[], c: any) => acc.concat(c.productos), []);
      const prodPPQ = allProdsPPQ.find((p: any) => p.id === ppq.id);
      // Si tiene variantes, flujo normal de variante
      if (prodPPQ?.variantes && prodPPQ.variantes.length > 0) {
        currentOrder.pendingProduct = { id: ppq.id, nombre: ppq.nombre, precio: ppq.precio };
        updateOrderStep(phone, "esperando_variante_producto");
        currentOrder = getOrder(phone)!;
        const botonesVar = prodPPQ.variantes.slice(0, 3).map((v: any) => ({
          id: `variante_${v.id}`,
          title: `${v.nombre} $${v.precio.toLocaleString("es-CO")}`
        }));
        await sendWhatsAppButtons(phone, `¿Cómo lo deseas?\n\n${ppq.nombre}`, botonesVar);
      } else {
        createOrUpdateOrder(phone, [{ producto: ppq.nombre, cantidad: cant, precio: ppq.precio, extras: [] }]);
        updateOrderStep(phone, "post_agregar_producto");
        currentOrder = getOrder(phone)!;
        const resumenPPQ = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
        await sendWhatsAppButtons(phone,
          "Perfecto 👌\n\nEstoy registrando:\n\n" + resumenPPQ + "\n\n📝 Si deseas una observación escríbela, o elige:",
          [
            { id: "confirmar", title: "Confirmar ✅" },
            { id: "agregar_mas", title: "Agregar más ➕" },
            { id: "eliminar", title: "Eliminar ➖" }
          ]
        );
      }
      return res.sendStatus(200);
    }

    // Pidió otro producto → limpiar la oferta y seguir al parser normal (lo agregará abajo)
    if (pideOtro) currentOrder.pendingProductQuery = undefined;
    // Si no fue ni sí, ni no, ni otro producto → cae al flujo normal conservando la oferta
  }

  // Si el cliente responde tras el mensaje de inactividad, re-mostrar estado actual sin procesar el texto
  if (currentOrder?.inactivityPending && lower !== "reset" && !text.includes("PEDIDO - LAS CREPES") && !text.includes("Vengo de https://las-crepes.ola.click")) {
    // Consulta de menú/carta tras inactividad → enviar el menú
    if (lower.includes("carta") || lower.includes("menu") || lower.includes("menú")) {
      currentOrder.inactivityPending = false;
      await sendWhatsAppMessage(phone,
        "🥞 Aquí puedes ver nuestro menú completo:\n\nhttps://menu.tecmenu.com\n\n¿Deseas hacer un pedido? Escríbeme 😊"
      );
      return res.sendStatus(200);
    }
    // Botón = acción deliberada del cliente → procesar normalmente (no descartar)
    if (esBoton) {
      currentOrder.inactivityPending = false;
    } else {
    const stepInact = currentOrder.step;
    const carritoVacioInact = currentOrder.items.length === 0;
    // Si el carrito está vacío y el texto parece un pedido → procesar normalmente
    const stepsConParseo = new Set(["armando_pedido", "post_agregar_producto", "esperando_confirmacion"]);
    const parseInact = (carritoVacioInact && stepsConParseo.has(stepInact))
      ? parseOrder(normalizeText(lower))
      : null;
    if (parseInact && (parseInact.items.length > 0 || parseInact.ambiguousChoice)) {
      currentOrder.inactivityPending = false;
      // Caer al procesamiento normal — el texto se procesará como pedido
    } else {
      currentOrder.inactivityPending = false;
      if (stepInact === "esperando_asesor" || stepInact === "esperando_mensaje_fuera_horario") {
        return res.sendStatus(200);
      }
      const resumenActual = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
      if (stepsConParseo.has(stepInact)) {
        if (carritoVacioInact) {
          await sendWhatsAppMessage(phone,
            "Aquí estoy 😊 Aún no tienes productos en tu pedido.\n\n¿Qué deseas pedir?\n• Hawaiana\n• Ranchera\n• Parisina\n• Pollo y Carne..."
          );
        } else {
          const totals = calculateTotal(currentOrder);
          await sendWhatsAppButtons(phone,
            "Tu pedido sigue aquí 😊\n\n" + resumenActual + (currentOrder.tipoEntrega === "domicilio" ? `\n🚚 Domicilio: $${totals.domicilio.toLocaleString("es-CO")}` : "") + `\n💵 Total: $${totals.total.toLocaleString("es-CO")}\n\n¿Qué deseas hacer?`,
            [
              { id: "confirmar", title: "Confirmar ✅" },
              { id: "agregar_mas", title: "Agregar más ➕" },
              { id: "eliminar", title: "Eliminar ➖" }
            ]
          );
        }
        return res.sendStatus(200);
      } else if (stepInact === "esperando_pago") {
        const totalsInact = calculateTotal(currentOrder);
        await sendWhatsAppButtons(phone,
          `El total de tu pedido es $${totalsInact.total.toLocaleString("es-CO")} 💰\n¿Cómo deseas pagar?`,
          [
            { id: "efectivo", title: "Efectivo 💵" },
            { id: "nequi", title: "Nequi/Daviplata 📱" },
            { id: "bancolombia", title: "Bancolombia/Llave🏦" }
          ]
        );
        return res.sendStatus(200);
      } else if (stepInact === "esperando_comprobante" || stepInact === "esperando_comprobante_holaclick") {
        const totalsInact = calculateTotal(currentOrder);
        await sendWhatsAppMessage(phone,
          `Aquí estoy 😊\n\nEl total a pagar es: *$${totalsInact.total.toLocaleString("es-CO")}*\n\nCuando realices el pago envíame el comprobante 📸`
        );
        return res.sendStatus(200);
      }
      // Otros steps (captura de dato: nombre, dirección, factura, variante, aclaración, etc.):
      // la respuesta ES el dato que se pidió → continuar al flujo normal, sin descartar el mensaje.
    }
    }
  }

  // Cancelar timer si el pedido ya está confirmado
  const STEPS_SIN_TIMER = new Set(["confirmado", "esperando_asesor", "esperando_ayuda", "esperando_mensaje_fuera_horario"]);
  if (STEPS_SIN_TIMER.has(currentOrder?.step || "")) {
    const timerExistente = inactivityTimers.get(phone);
    if (timerExistente) {
      clearTimeout(timerExistente);
      inactivityTimers.delete(phone);
    }
  } else if (currentOrder) {
    // Solo armar timer si el mensaje de inactividad nunca se ha enviado en esta sesión
    if (!currentOrder.inactivityPending) {
      const timer = setTimeout(async () => {
        const order = getOrder(phone);
        if (order && !STEPS_SIN_TIMER.has(order.step) && !order.inactivityPending) {
          order.inactivityPending = true;
          await sendWhatsAppMessage(phone,
            "¿Sigues ahí? 😊 Si ya sabes qué ordenar escríbemelo y yo te guío para que realices tu pedido por acá.\n\n" +
            "Si necesitas ayuda, llámanos 📞 La Villa: 606 341 3020 | Circunvalar: 606 345 0257"
          );
        }
        inactivityTimers.delete(phone);
      }, 10 * 60 * 1000);
      inactivityTimers.set(phone, timer);
    }
  }

  // El complemento de dirección se captura ANTES de cualquier FAQ/interceptor
  // (suele contener "dirección"/"ubicación" y lo secuestraba el FAQ de sucursales)
  if (currentOrder?.step === "esperando_complemento_direccion") {
    // Pin de ubicación → geocodificar como nueva dirección (no anexar)
    if (messageData.type === "location" && messageData.location?.latitude && messageData.location?.longitude) {
      return await procesarUbicacion(phone, messageData.location.latitude, messageData.location.longitude, res);
    }
    const complemento = text.trim();
    // Solo anexar TEXTO real: ignorar no-texto (foto/audio) y el fallback "mensaje" para no corromper la dirección
    if (tipoMensaje !== "text" || complemento.length <= 1 || complemento.toLowerCase() === "mensaje") {
      await sendWhatsAppMessage(phone, "Escríbeme el complemento por *texto* (apto, torre, casa o punto de referencia) 😊\n\nO comparte tu 📍 ubicación.");
      return res.sendStatus(200);
    }
    const orderC = getOrder(phone)!;
    if (orderC.direccion) {
      orderC.direccion = orderC.direccion + " — " + complemento;
    }
    const valorDomC = orderC.valorDomicilio || 4500;
    const descDomC = orderC.domicilioTexto || "";
    updateOrderStep(phone, "esperando_confirmacion");
    currentOrder = getOrder(phone)!;
    const totalsC = calculateTotal(orderC, valorDomC);
    const resumenC = orderC.items.map((item: any) => formatLineaItem(item)).join("\n");
    await sendWhatsAppButtons(phone,
      "Perfecto 👌\n\nTu pedido es:\n" + resumenC +
      buildResumenFooter(orderC, totalsC, descDomC) +
      "\n\n📝 Si deseas una observación escríbela, o elige:",
      [
        { id: "confirmar", title: "Confirmar" },
        { id: "agregar_mas", title: "Agregar mas" },
        { id: "eliminar", title: "Eliminar" }
      ]
    );
    return res.sendStatus(200);
  }

  // Observación de entrega interceptada en cualquier step cuando hay dirección guardada
  const STEPS_NO_INTERCEPTAR = new Set(["esperando_direccion", "esperando_nombre", "esperando_observacion_general", "esperando_datos_factura", "esperando_confirmacion_direccion", "esperando_complemento_direccion"]);
  if (
    currentOrder?.direccion &&
    !STEPS_NO_INTERCEPTAR.has(currentOrder.step || "") &&
    esObservacionDireccion(text)
  ) {
    if (currentOrder.step === "confirmado" && parseOrder(text).items.length > 0) {
      await ofrecerNuevoPedidoPostConfirmacion(phone);
      return res.sendStatus(200);
    }
    updateOrderDireccionNotes(phone, text.trim());
    const msgAnotado = currentOrder.step === "confirmado"
      ? `Anotado ✅ "${text.trim()}" — se lo enviamos al repartidor 🛵`
      : `Anotado ✅ "${text.trim()}"`;
    await sendWhatsAppMessage(phone, msgAnotado);
    return res.sendStatus(200);
  }

  // ── Preguntas frecuentes — responden siempre, incluso fuera de horario ──────
  const _lower = lower.trim();
  const _esMsgLargo = text.length > 200;

  const _esConsultaHorario =
    _lower.includes("a qué hora") || _lower.includes("a que hora") ||
    _lower.includes("qué hora") || _lower.includes("que hora") ||
    _lower.includes("horario") ||
    _lower.includes("abren") || _lower.includes("cierran") ||
    _lower.includes("hasta qué hora") || _lower.includes("hasta que hora") ||
    _lower.includes("desde qué hora") || _lower.includes("desde que hora") ||
    _lower.includes("desde cuando") || _lower.includes("desde cuándo") ||
    _lower.includes("a partir de") ||
    _lower === "cerrado" || _lower === "abierto" ||
    _lower.includes("están cerrado") || _lower.includes("estan cerrado") ||
    _lower.includes("están abierto") || _lower.includes("estan abierto") ||
    _lower.includes("siguen abierto") || _lower.includes("siguen cerrado") ||
    _lower.includes("ya cerraron") || _lower.includes("ya abrieron") ||
    _lower.includes("todavía abierto") || _lower.includes("todavia abierto") ||
    _lower.includes("están abiertos") || _lower.includes("estan abiertos") ||
    _lower.includes("horario de atención") || _lower.includes("horario de atencion") ||
    _lower.includes("ya tienen servicio") || _lower.includes("tienen servicio") ||
    _lower === "horario" || _lower === "horas";

  if (_esConsultaHorario && !_esMsgLargo) {
    // Si además pregunta por la carta/menú, incluir el link del menú
    const tambienPideMenu = _lower.includes("carta") || _lower.includes("menu") || _lower.includes("menú");
    await sendWhatsAppMessage(phone,
      "🕐 Nuestro horario de atención:\n" +
      "• Lunes a viernes: 3:00 PM – 10:15 PM\n" +
      "• Sábados, domingos y festivos: 12:00 M – 10:15 PM\n\n" +
      "📍 La Villa - Calle 83 #16a-22" +
      (CIRCUNVALAR_CERRADA
        ? "\n\n⚠️ *Av. Circunvalar* permanece cerrada temporalmente por el terremoto. Te atendemos con gusto desde *La Villa* 🥞"
        : "\n📍 Av. Circunvalar #8-94 local 1") +
      "\n\n📞 *606 341 3020*" +
      (tambienPideMenu ? "\n\n🥞 Y aquí está nuestro menú completo:\nhttps://menu.tecmenu.com" : "")
    );
    return res.sendStatus(200);
  }

  const _esConsultaUbicacion =
    _lower.includes("donde estan") || _lower.includes("dónde están") ||
    _lower.includes("donde quedan") || _lower.includes("dónde quedan") ||
    _lower.includes("donde queda") || _lower.includes("dónde queda") ||
    _lower.includes("ubicacion") || _lower.includes("ubicación") ||
    _lower.includes("como llegar") || _lower.includes("cómo llegar") ||
    _lower.includes("dónde es") || _lower.includes("donde es") ||
    _lower === "dirección" || _lower === "direccion";

  if (_esConsultaUbicacion && !_esMsgLargo && currentOrder?.step !== "esperando_direccion" && currentOrder?.step !== "esperando_asesor") {
    await sendWhatsAppMessage(phone,
      "📍 Nuestras sucursales:\n\n" +
      "🏪 *La Villa*\nCalle 83 #16a-22, Pereira\nhttps://maps.app.goo.gl/KvWtZ9r2vQKdcmXU6\n\n" +
      "🏪 *Av. Circunvalar*\nCircunvalar #8-94 local 1, Pereira\nhttps://maps.app.goo.gl/xRrJgWBGSNPdTnir9\n\n" +
      "📞 *606 341 3020*"
    );
    return res.sendStatus(200);
  }

  // Pregunta por opciones de bebidas (malteadas, jugos, limonadas) → listar sabores
  const _preguntaBebida = (kw: string) => lower.includes(kw) && (
    lower.includes("que ") || lower.includes("qué ") || lower.includes("cuales") || lower.includes("cuáles") ||
    lower.includes("cual ") || lower.includes("manej") || lower.includes("tienen") || lower.includes("tiene") ||
    lower.includes("hay") || lower.includes("sabor") || lower.includes("opcion") || lower.includes("cuanta")
  );
  const _bebidasCat = (menu.categorias as any[]).find((c: any) => c.id === "bebidas");
  if (_bebidasCat && !_esMsgLargo && (_preguntaBebida("malteada") || _preguntaBebida("jugo") || _preguntaBebida("limonada"))) {
    if (_preguntaBebida("malteada")) {
      const m = _bebidasCat.productos.find((p: any) => p.id === "malteada");
      const sabores = (m?.variantes || []).map((v: any) => v.nombre).join(", ");
      await sendWhatsAppMessage(phone, `🥤 Nuestras malteadas ($${(m?.precio || 17900).toLocaleString("es-CO")}): ${sabores}.\n\n¿Deseas agregar una? 😊`);
    } else if (_preguntaBebida("limonada")) {
      const l = _bebidasCat.productos.find((p: any) => p.id === "limonada");
      const ls = (l?.variantes || []).map((v: any) => `${v.nombre} $${v.precio.toLocaleString("es-CO")}`).join(", ");
      await sendWhatsAppMessage(phone, `🍋 Nuestras limonadas: ${ls}.\n\n¿Deseas agregar una? 😊`);
    } else {
      const jugos = _bebidasCat.productos.filter((p: any) => p.tipo === "jugo").map((p: any) => p.nombre.replace(/^Jugo de /, "")).join(", ");
      await sendWhatsAppMessage(phone, `🧃 Jugos naturales ($9.900 en agua / $11.500 en leche): ${jugos}.\n\n¿Deseas agregar uno? 😊`);
    }
    return res.sendStatus(200);
  }

  // Consulta genérica de bebidas ("qué tienes de beber/tomar", "bebida", "de tomar").
  // Se responde con la lista completa; al interceptar aquí (antes de los handlers de
  // observación) evita que la pregunta se guarde como observación del pedido.
  const _pideBebidasGenerica =
    /\b(de|para)\s+(beber|tomar|toma|tomas)\b/.test(_lower) ||
    /\bbebidas?\b/.test(_lower);
  if (_bebidasCat && !_esMsgLargo && _pideBebidasGenerica) {
    const jugos = _bebidasCat.productos.filter((p: any) => p.tipo === "jugo")
      .map((p: any) => p.nombre.replace(/^Jugo de /, "")).join(", ");
    const lim = _bebidasCat.productos.find((p: any) => p.id === "limonada");
    const limStr = (lim?.variantes || []).map((v: any) => `${v.nombre} $${v.precio.toLocaleString("es-CO")}`).join(" · ");
    const malt = _bebidasCat.productos.find((p: any) => p.id === "malteada");
    const maltStr = (malt?.variantes || []).map((v: any) => v.nombre).join(", ");
    const _idsYaListados = new Set(["batido_frutas", "limonada", "malteada"]);
    const otras = _bebidasCat.productos
      .filter((p: any) => p.tipo !== "jugo" && !_idsYaListados.has(p.id))
      .map((p: any) => `${p.nombre} $${p.precio.toLocaleString("es-CO")}`).join(" · ");
    const _yaConfirmado = currentOrder?.step === "confirmado";
    await sendWhatsAppMessage(phone,
      "🥤 Esto tenemos para beber:\n" +
      (jugos ? `\n🧃 Jugos naturales ($9.900 agua / $11.500 leche): ${jugos}` : "") +
      (limStr ? `\n🍋 Limonadas: ${limStr}` : "") +
      (maltStr ? `\n🥛 Malteadas $${(malt?.precio || 17900).toLocaleString("es-CO")}: ${maltStr}` : "") +
      (otras ? `\n🥤 Otras: ${otras}` : "") +
      (_yaConfirmado
        ? "\n\nTu pedido ya está confirmado 🔥 Si quieres pedir algo más, escribe *nuevo pedido* 😊"
        : "\n\n¿Cuál deseas? 😊"));
    return res.sendStatus(200);
  }

  const _esConsultaMenu =
    _lower === "menu" || _lower === "menú" || _lower === "carta" ||
    _lower.includes("carta") ||
    _lower.includes("ver menu") || _lower.includes("ver menú") ||
    _lower.includes("ver carta") || _lower.includes("ver el menu") ||
    _lower.includes("la carta") || _lower.includes("el menu") || _lower.includes("el menú") ||
    _lower.includes("qué tienen") || _lower.includes("que tienen") ||
    _lower.includes("qué hay") || _lower.includes("que hay") ||
    _lower.includes("envíame el menu") || _lower.includes("enviame el menu") ||
    _lower.includes("manda el menu") || _lower.includes("manda la carta");

  if (_esConsultaMenu && !_esMsgLargo) {
    await sendWhatsAppMessage(phone,
      "🥞 Aquí puedes ver nuestro menú completo:\n\nhttps://menu.tecmenu.com\n\n" +
      "¿Deseas hacer un pedido? Escríbeme 😊"
    );
    return res.sendStatus(200);
  }

  const _esConsultaContacto =
    _lower.includes("teléfono") || _lower.includes("telefono") ||
    _lower.includes("número de contacto") || _lower.includes("numero de contacto") ||
    _lower.includes("cómo los llamo") || _lower.includes("como los llamo") ||
    _lower.includes("cómo los contacto") || _lower.includes("como los contacto") ||
    _lower.includes("número del local") || _lower.includes("numero del local") ||
    _lower.includes("número fijo") || _lower.includes("numero fijo") ||
    _lower.includes("datos de contacto") || _lower.includes("información de contacto") ||
    _lower.includes("informacion de contacto") ||
    _lower === "contacto" || _lower === "número" || _lower === "numero";

  if (_esConsultaContacto && !_esMsgLargo) {
    await sendWhatsAppMessage(phone,
      "📞 Puedes contactarnos al:\n\n" +
      "*606 341 3020* (línea fija)\n" +
      "*315 191 3928* (WhatsApp asesor)\n\n" +
      "📍 La Villa - Calle 83 #16a-22\n" +
      "📍 Av. Circunvalar #8-94 local 1\n\n" +
      "🕐 Horario: 3:00 PM a 10:15 PM todos los días"
    );
    return res.sendStatus(200);
  }
  // ────────────────────────────────────────────────────────────────────────────

  // Verificar horario de atención solo si el cliente no está en medio de un pedido
  if (!currentOrder || currentOrder.step === "esperando_menu_principal") {
    const tipoEntrega = currentOrder?.tipoEntrega === "domicilio" ? "domicilio" : "recoger";
    if (!currentOrder?.testMode && !customer?.test_mode && !isWithinBusinessHours(tipoEntrega)) {
      createOrUpdateOrder(phone, []);
      updateOrderStep(phone, "esperando_mensaje_fuera_horario");
      currentOrder = getOrder(phone)!;
      await sendWhatsAppMessage(phone,
        "Gracias por escribirnos 😊\n\n" +
        "En este momento estamos fuera de horario de atención.\n\n" +
        "Nuestro horario de atención es de 3:00 PM a 10:15 PM todos los días 🕐\n\n" +
        "¡Te esperamos pronto! 🥞\n\n" +
        "Si necesitas atención urgente, déjanos tu mensaje y nos pondremos en contacto contigo 📩"
      );
      return res.sendStatus(200);
    }
  }

  console.log("STEP ACTUAL:", currentOrder?.step);
  console.log("TIPO ENTREGA ACTUAL:", currentOrder?.tipoEntrega);
  console.log("PHONE:", phone);
  console.log("TEXT:", text);

let replyMessage = "";
// Steps donde el parser de reglas NO debe correr (respuestas a botones, datos personales, etc.)
const skipParsing =
  currentOrder?.step === "esperando_observacion_general" ||
  currentOrder?.step === "esperando_nombre" ||
  currentOrder?.step === "esperando_direccion" ||
  currentOrder?.step === "esperando_jalapenos" ||
  currentOrder?.step === "esperando_queso_dulce" ||
  currentOrder?.step === "esperando_sabor_cocacola" ||
  currentOrder?.step === "esperando_sabor_helado" ||
  currentOrder?.step === "esperando_confirmacion_direccion" ||
  currentOrder?.step === "post_agregar_producto" ||
  currentOrder?.step === "esperando_confirmacion" ||
  currentOrder?.step === "esperando_datos_factura" ||
  currentOrder?.step === "esperando_email_factura" ||
  currentOrder?.step === "confirmado" ||
  currentOrder?.step === "esperando_mensaje_fuera_horario";

// Palabras clave simples y mensajes de botones que NO deben llamar a Gemini

// Steps donde se intenta el parser de reglas primero, y la IA solo si no detecta producto
const useRulesThenAI =
  !skipParsing && currentOrder?.step === "armando_pedido";

// Gemini solo se llama si: mensaje tipo "text", más de 3 palabras, y no es keyword simple
const SKIP_AI_KEYWORDS = new Set([
  "si", "sí", "no", "hola", "reset", "confirmar", "agregar", "eliminar",
  "ok", "dale", "listo", "menu", "menú", "ayuda", "ayudarme",
  "recoger", "para recoger", "retirar", "para retirar", "en tienda", "para llevar"
]);
const stepNeedsAI = currentOrder?.step === "armando_pedido";
const shouldCallAI =
  tipoMensaje === "text" &&
  (stepNeedsAI ? text.trim().split(/\s+/).length >= 1 : text.trim().split(/\s+/).length > 3) &&
  !SKIP_AI_KEYWORDS.has(lower);

// "A nombre de X" en el mensaje del pedido → tomar como nombre del cliente
const nombrePedidoMatch = text.match(/a nombre de[:\s]+([^\n,]+)/i);
if (nombrePedidoMatch && currentOrder && !currentOrder.nombre) {
  const nombreCap = nombrePedidoMatch[1].trim();
  if (nombreValido(nombreCap)) {
    updateOrderName(phone, nombreCap);
    currentOrder = getOrder(phone)!;
  }
}

// Consulta determinística de "¿qué crepes/opciones con X tienen?" → listar (sin depender de Gemini).
// Se responde en cualquier paso salvo los de captura de datos sensibles (dirección, pago, factura...).
const stepsBloqueaConsultaCrepes = new Set([
  "esperando_direccion", "esperando_nombre", "esperando_pago", "esperando_comprobante",
  "esperando_comprobante_holaclick", "esperando_datos_factura", "esperando_email_factura",
  "esperando_confirmacion_direccion"
]);
if (!esBoton && !stepsBloqueaConsultaCrepes.has(currentOrder?.step || "")) {
  const respCrepes = consultarCrepesPorIngrediente(text);
  if (respCrepes) {
    await sendWhatsAppMessage(phone, respCrepes);
    if (currentOrder && currentOrder.items.length > 0) {
      const resumenRC = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
      await sendWhatsAppButtons(phone,
        "Tu pedido va así:\n\n" + resumenRC + "\n\n¿Qué deseas hacer?",
        [{ id: "confirmar", title: "✅ Confirmar" }, { id: "agregar_mas", title: "➕ Agregar" }, { id: "eliminar", title: "🗑️ Quitar" }]
      );
    }
    return res.sendStatus(200);
  }
}

// Modificador por-ítem ("solo uno sin champiñones") en pasos de carrito → separar 1 unidad en su
// propia línea. Va ANTES del parseo/IA para tener prioridad (si no, la IA lo anexa como obs general).
const stepsCarritoSplit = new Set(["armando_pedido", "post_agregar_producto", "esperando_confirmacion"]);
if (!esBoton && tipoMensaje === "text" && stepsCarritoSplit.has(currentOrder?.step || "") && (currentOrder?.items?.length || 0) > 0) {
  const split = separarUnidadPorTexto(currentOrder, text);
  if (split) {
    updateOrderStep(phone, "post_agregar_producto");
    currentOrder = getOrder(phone)!;
    const resumenSplit = currentOrder.items.map((i: any) => formatLineaItem(i, true)).join("\n");
    const mensajeSplit = split.soloReduccion
      ? `👌 Dejé *${split.restante} ${split.producto}* (reduje la cantidad)\n\n${resumenSplit}\n\n¿Qué deseas hacer?`
      : `🔖 Dejé *1 ${split.producto}* con: _${split.obs}_ y ${split.restante} más normal(es) 👍\n\n${resumenSplit}\n\n¿Qué deseas hacer?`;
    await sendWhatsAppButtons(phone, mensajeSplit,
      [{ id: "confirmar", title: "✅ Confirmar" }, { id: "agregar_mas", title: "➕ Agregar" }, { id: "eliminar", title: "🗑️ Quitar" }]
    );
    return res.sendStatus(200);
  }
}

let parseResult: { items: any[]; ambiguousChoice?: any; upselling?: string; productoQuery?: string } =
  { items: [], ambiguousChoice: undefined, upselling: undefined };

// Resultado de la IA para uso posterior en los handlers
let aiClassification: import('./parser').AIClassification | null = null;

if (skipParsing) {
  // No parsear nada — el handler sabe qué esperar
} else if (useRulesThenAI) {
  // 1. Parser de reglas primero (siempre para detectar consultas de ingredientes)
  const ruleResult1 = parseOrder(text);
  if (ruleResult1.productoQuery) {
    parseResult = { items: [], productoQuery: ruleResult1.productoQuery };
  } else if (!isQuestion(text) || ruleResult1.items.length >= 2 || ruleResult1.ambiguousChoice) {
    parseResult = ruleResult1;
  }
  // 2. Solo si no detectó productos y el texto califica → llamar a Gemini para clasificar
  if (parseResult.items.length === 0 && !parseResult.ambiguousChoice && !parseResult.productoQuery && shouldCallAI) {
    const currentItems = currentOrder?.items.map((i: any) => ({
      producto: i.producto,
      precio: i.precio,
      variante: i.variante,
      cantidad: i.cantidad,
      extras: (i.extras || []).map((e: any) => e.nombre)
    })) || [];
    aiClassification = await classifyWithAI(text, currentItems, currentOrder?.step || "");
    if (aiClassification?.intent === "producto") {
      parseResult = { items: aiClassification.items, upselling: aiClassification.upselling };
      aiClassification = null; // Manejado como producto, no como otro intent
    } else if (aiClassification &&
      (aiClassification.intent === "eliminar" || aiClassification.intent === "reemplazar" ||
       aiClassification.intent === "extra" || aiClassification.intent === "observacion" ||
       aiClassification.intent === "pregunta")) {
      // Fallback IA en armado: corrección (quitar/cambiar/extra), swap de ingrediente
      // (observacion "cambiar X por Y") o pregunta del menú → aplicar/responder directo.
      if (await aplicarClasificacionIA(phone, aiClassification)) {
        return res.sendStatus(200);
      }
    }
  }
} else {
  // Resto de steps: parser de reglas normal con fallback a IA legacy
  const ruleResult2 = parseOrder(text);
  if (ruleResult2.productoQuery) {
    parseResult = { items: [], productoQuery: ruleResult2.productoQuery };
  } else if (!isQuestion(text) || ruleResult2.items.length >= 2 || ruleResult2.ambiguousChoice) {
    parseResult = ruleResult2;
    if (parseResult.items.length === 0 && !parseResult.ambiguousChoice && shouldCallAI) {
      const aiResult = await parseWithAI(text);
      if (aiResult.items.length > 0) parseResult = aiResult;
    }
  }
}

const parsedItems = parseResult.items;

const HORARIO_MSG =
  "🕐 Nuestro horario de atención es de 3:00 PM a 10:15 PM todos los días\n\n" +
  "📍 La Villa - Calle 83 #16a-22" +
  (CIRCUNVALAR_CERRADA
    ? "\n\n⚠️ *Av. Circunvalar* permanece cerrada temporalmente por el terremoto. Te atendemos con gusto desde *La Villa* 🥞"
    : "\n📍 Av. Circunvalar #8-94 local 1");

const esConsultaHorario =
  lower.includes("a qué hora") ||
  lower.includes("a que hora") ||
  lower.includes("que hora") ||
  lower.includes("horario") ||
  lower.includes("abren") ||
  lower.includes("cierran") ||
  lower.includes("hasta qué hora") ||
  lower.includes("hasta que hora") ||
  lower.includes("desde qué hora") ||
  lower.includes("desde que hora") ||
  lower.includes("abierto") ||
  lower.includes("cerrado");

const esMensajeLargo = text.length > 200 || text.includes("Vengo de https://las-crepes.ola.click");

// ¿Están abiertos/trabajando/operando? (dudas por el terremoto) → tranquilizar. Prioridad sobre horario.
const esConsultaOperando = !esBoton && (
  lower.includes("estan abiertos") || lower.includes("están abiertos") ||
  lower.includes("estan trabajando") || lower.includes("están trabajando") ||
  lower.includes("estan operando") || lower.includes("están operando") ||
  lower.includes("estan operativos") || lower.includes("están operativos") ||
  lower.includes("estan atendiendo") || lower.includes("están atendiendo") ||
  lower.includes("estan laborando") || lower.includes("están laborando") ||
  lower.includes("siguen abiertos") || lower.includes("siguen atendiendo") ||
  lower.includes("siguen trabajando") || lower.includes("siguen operando") ||
  lower.includes("abrieron hoy") || lower === "abrieron"
);
if (esConsultaOperando && !esMensajeLargo) {
  await sendWhatsAppMessage(phone,
    (CIRCUNVALAR_CERRADA
      ? "La sede *La Villa* sigue operando con normalidad 😊"
      : "Sí, seguimos *operando con normalidad* en nuestros horarios habituales 😊") +
    "\n\n" + HORARIO_MSG);
  return res.sendStatus(200);
}

if (esConsultaHorario && !esMensajeLargo) {
  await sendWhatsAppMessage(phone, HORARIO_MSG);
  return res.sendStatus(200);
}

// Consulta de ESTADO del pedido ("¿cómo va?", "¿ya viene?", "¿dónde está mi pedido?") → responder el
// estado real, sin reiniciar el flujo. Solo si el cliente tiene un pedido reciente.
const esConsultaEstadoPedido = !esBoton && !esMensajeLargo && (
  lower.includes("como va") || lower.includes("cómo va") || lower.includes("como sigue") ||
  lower.includes("cuanto falta") || lower.includes("cuánto falta") || lower.includes("ya viene") ||
  lower.includes("ya salio") || lower.includes("ya salió") || lower.includes("donde esta mi pedido") ||
  lower.includes("dónde está mi pedido") || lower.includes("estado de mi pedido") || lower.includes("estado del pedido") ||
  lower.includes("donde esta el pedido") || lower.includes("se demora") || lower.includes("se esta demorando") || lower.includes("se está demorando") ||
  lower.includes("ya llego") || lower.includes("ya llegó") || lower.includes("si llego") || lower.includes("si llegó") ||
  lower.includes("confirmas si llego") || lower.includes("confirmas si llegó") || lower.includes("llego el domicilio") || lower.includes("llegó el domicilio") ||
  lower.includes("llego mi pedido") || lower.includes("llegó mi pedido") ||
  lower.includes("que paso con mi pedido") || lower.includes("qué pasó con mi pedido") ||
  lower.includes("que paso con el pedido") || lower.includes("qué pasó con el pedido") ||
  lower.includes("que paso con mi domicilio") || lower.includes("qué pasó con mi domicilio")
);
if (esConsultaEstadoPedido) {
  const ped = await getUltimoPedidoByPhone(phone);
  if (ped) {
    const est = ped.estado;
    let msgEstado: string;
    if (est === "en_camino") msgEstado = ped.tipo_entrega === "recoger"
      ? "Tu pedido ya está *listo para recoger* 🛍️ ¡Te esperamos!"
      : "Tu pedido va *en camino* 🛵 Suele tardar 40-50 min desde que sale. ¡Ya casi! 🥞";
    else if (est === "entregado" || est === "finalizado") msgEstado = "Tu pedido figura como *entregado* ✅ ¿Todo bien? Si algo pasó, escríbenos 😊";
    else if (est === "cancelado") msgEstado = "Ese pedido figura como *cancelado* ❌. ¿Deseas hacer uno nuevo? 🥞";
    else msgEstado = "Tu pedido está *en preparación* 🍳 En breve sale. Si es domicilio, tarda ~40-50 min en total.";
    msgEstado += "\n\nSi necesitas ayuda: 📞 La Villa 606 341 3020 | Circunvalar 606 345 0257";
    await sendWhatsAppMessage(phone, msgEstado);
    return res.sendStatus(200);
  }
  // Sin pedido reciente → dejar seguir el flujo normal
}

// Pregunta por el estado de un descuento/bono personal ("mi descuento", "tengo descuento") fuera
// de esperando_pago/esperando_comprobante (que ya tienen su propio manejo específico y aplican el
// bono). Sin este chequeo, la pregunta caía al respaldo de IA, que no sabe si existe un bono
// creado para este teléfono y a veces contestaba (falsamente) que no hay descuentos activos.
const esPreguntaDescuentoGeneral = !esBoton && !esMensajeLargo &&
  currentOrder?.step !== "esperando_pago" && currentOrder?.step !== "esperando_comprobante" &&
  /\b(mi descuento|tengo descuento|tengo algun descuento|tengo alg[uú]n descuento|que descuento tengo|qu[eé] descuento tengo|cual es mi descuento|cu[aá]l es mi descuento)\b/i.test(lower);
if (esPreguntaDescuentoGeneral) {
  const bonoPersonalConsulta = await getBonoPersonalPorTelefono(phone);
  const vigenteConsulta = !!bonoPersonalConsulta &&
    (!bonoPersonalConsulta.fecha_expira || new Date(bonoPersonalConsulta.fecha_expira) >= new Date()) &&
    (bonoPersonalConsulta.max_usos == null || Number(bonoPersonalConsulta.usos_totales) < Number(bonoPersonalConsulta.max_usos)) &&
    !(bonoPersonalConsulta.una_vez_por_cliente && await clienteYaUsoBono(bonoPersonalConsulta.id, phone));
  if (vigenteConsulta) {
    await sendWhatsAppMessage(phone, `🎁 ¡Sí! Tienes un descuento especial del *${bonoPersonalConsulta.descuento_pct}%* esperando — se aplica automáticamente cuando confirmes tu pago 😊`);
  } else {
    await sendWhatsAppMessage(phone, "Por el momento no tienes ningún cupón o descuento especial activo 😊");
  }
  return res.sendStatus(200);
}

const esConsultaUbicacion =
  lower.includes("donde estan") ||
  lower.includes("dónde están") ||
  lower.includes("donde quedan") ||
  lower.includes("dónde quedan") ||
  lower.includes("donde queda") ||
  lower.includes("dónde queda") ||
  lower.includes("ubicacion") ||
  lower.includes("ubicación") ||
  lower.includes("como llegar") ||
  lower.includes("cómo llegar") ||
  lower === "donde están" ||
  lower === "donde quedan";

if (esConsultaUbicacion && !esMensajeLargo) {
  await sendWhatsAppMessage(phone,
    "📍 Nuestras sucursales:\n\n" +
    "🏪 La Villa\n" +
    "Calle 83 #16a-22, Pereira\n" +
    "https://maps.app.goo.gl/KvWtZ9r2vQKdcmXU6\n\n" +
    "🏪 Av. Circunvalar\n" +
    "Circunvalar #8-94 local 1, Pereira\n" +
    "https://maps.app.goo.gl/xRrJgWBGSNPdTnir9\n\n" +
    "Elige la sucursal más cercana a tu destino para que tu domicilio sea más económico 🛵"
  );
  // Si hay un pedido activo en progreso, re-mostrar los botones de acción
  if (currentOrder?.step === "post_agregar_producto" && currentOrder.items.length > 0) {
    const resumenUbic = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
    await sendWhatsAppButtons(phone,
      "Tu pedido hasta ahora:\n\n" + resumenUbic + "\n\n¿Qué deseas hacer?",
      [
        { id: "confirmar", title: "Confirmar ✅" },
        { id: "agregar_mas", title: "Agregar más ➕" },
        { id: "eliminar", title: "Eliminar ➖" }
      ]
    );
  }
  return res.sendStatus(200);
}

// Consulta de precio de un producto específico
const esPrecioProducto =
  lower.includes("qué vale") || lower.includes("que vale") ||
  lower.includes("cuánto vale") || lower.includes("cuanto vale") ||
  lower.includes("cuánto cuesta") || lower.includes("cuanto cuesta") ||
  lower.includes("precio de") || lower.includes("cuánto es la") || lower.includes("cuanto es la") ||
  lower.includes("cuánto es el") || lower.includes("cuanto es el") ||
  lower.includes("qué precio") || lower.includes("que precio");
if (esPrecioProducto) {
  // Extraer nombre del producto quitando las palabras de la pregunta
  const textoSinPregunta = normalizeText(lower)
    .replace(/que vale|cuanto vale|cuanto cuesta|precio de|cuanto es (la|el)|que precio tiene|que precio/g, "")
    .replace(/\bla\b|\bel\b|\bun\b|\buna\b|\bde\b/g, "")
    .trim();
  // Buscar en el menú completo usando parseOrder sobre el texto limpio
  const allProdsPrecio = (menu.categorias as any[])
    .filter((c: any) => c.id !== "extras")
    .flatMap((c: any) => c.productos as any[]);
  // Match por alias usando normalizeText
  const prodEncontrado = allProdsPrecio.find((p: any) => {
    const aliases: string[] = [p.nombre, ...(p.aliases || [])].map((a: string) => normalizeText(a));
    return aliases.some(a => a.includes(textoSinPregunta) || textoSinPregunta.includes(a));
  });
  if (prodEncontrado) {
    let precioMsg = `*${prodEncontrado.nombre}* tiene un precio de $${prodEncontrado.precio.toLocaleString("es-CO")} 💰`;
    if (prodEncontrado.variantes && prodEncontrado.variantes.length > 0) {
      precioMsg += "\n\n" + prodEncontrado.variantes.map((v: any) => `• ${v.nombre}: $${v.precio.toLocaleString("es-CO")}`).join("\n");
    }
    precioMsg += "\n\n¿Deseas agregarlo a tu pedido? 😊";
    await sendWhatsAppMessage(phone, precioMsg);
    return res.sendStatus(200);
  }
  // Si no encuentra el producto, deja caer al flujo normal (Gemini lo manejará)
}

// Pregunta sobre costo de domicilio
const esPreguntaTiempoDom =
  lower.includes("tiempo") || lower.includes("demora") || lower.includes("tarda") ||
  lower.includes("llega") || lower.includes("cuando") || lower.includes("cuándo") ||
  lower.includes("minutos") || lower.includes("hora");
const esConsultaCostoDomicilio =
  !esPreguntaTiempoDom &&
  lower.includes("domicilio") && (
    lower.includes("costo") || lower.includes("cuesta") ||
    lower.includes("cuánto") || lower.includes("cuanto") ||
    lower.includes("precio") || lower.includes("valor") ||
    lower.includes("cuál") || lower.includes("cual") ||
    lower.includes("qué costo") || lower.includes("que costo") ||
    lower.includes("cuánto es") || lower.includes("cuanto es")
  );
if (esConsultaCostoDomicilio && !esMensajeLargo) {
  await sendWhatsAppMessage(phone,
    "El valor del domicilio es calculado por Google Maps dependiendo de la distancia. Una vez ingreses tu dirección te arrojará el valor exacto 🛵"
  );
  return res.sendStatus(200);
}

// Pregunta por pago con tarjeta/datáfono → mostrar medios de pago disponibles
// (en cualquier step salvo los de pago, que ya lo manejan con botones)
const _stepTarjeta = currentOrder?.step;
const esPreguntaTarjeta =
  lower.includes("tarjeta") || lower.includes("datafono") || lower.includes("datáfono") ||
  lower.includes("credito") || lower.includes("crédito") ||
  lower.includes("debito") || lower.includes("débito");
if (
  esPreguntaTarjeta && !esMensajeLargo &&
  _stepTarjeta !== "esperando_pago" && _stepTarjeta !== "esperando_pago_holaclick"
) {
  await sendWhatsAppMessage(phone,
    "Por ahora no manejamos pago con tarjeta/datáfono 😊\n\n" +
    "Aceptamos:\n💵 Efectivo\n📱 Nequi/Daviplata\n🏦 Bancolombia/Llave"
  );
  return res.sendStatus(200);
}

// Pregunta sobre formas de pago — respuesta inmediata en cualquier step
const esPreguntaPago =
  lower.includes("formas de pago") || lower.includes("forma de pago") ||
  lower.includes("cómo pago") || lower.includes("como pago") ||
  lower.includes("se puede pagar") || lower.includes("puedo pagar") ||
  lower.includes("pago con nequi") || lower.includes("pago con bancolombia") ||
  lower.includes("pago con efectivo") || lower.includes("aceptan nequi") ||
  lower.includes("aceptan bancolombia") || lower.includes("métodos de pago") ||
  lower.includes("metodos de pago") || lower.includes("medios de pago") ||
  lower.includes("nequi") || lower.includes("bancolombia") || lower.includes("daviplata") ||
  lower.includes("transferencia") || lower.includes("número de cuenta") || lower.includes("numero de cuenta") ||
  lower.includes("datos para transferir") || lower.includes("consignacion") || lower.includes("consignación") ||
  lower.includes("datafono") || lower.includes("datáfono") || lower.includes("tarjeta") ||
  lower.includes("cuenta bancaria") || lower.includes("datos de pago");
const stepActualPago = currentOrder?.step;
const enStepDePago = stepActualPago === "esperando_pago"
  || stepActualPago === "esperando_comprobante"
  || stepActualPago === "esperando_pago_holaclick"
  || stepActualPago === "esperando_comprobante_holaclick"
  || stepActualPago === "esperando_asesor"
  || stepActualPago === "esperando_confirmacion";
// Pasos de captura de datos donde una keyword de pago NO debe secuestrar el mensaje
// (ej: dirección "... para pagar por transferencia" → NO mostrar métodos de pago, guardar la dirección).
const enStepCapturaDatos = stepActualPago === "esperando_direccion"
  || stepActualPago === "esperando_nombre"
  || stepActualPago === "esperando_confirmacion_direccion";

// El cliente indica que YA pagó (en factura/pago/comprobante) → pedir comprobante, no repetir datos de pago
const esYaPago =
  /\bya\s+(pagu|pague|transfer|realic|hice|envie|consign|cancel)/i.test(lower) ||
  lower.includes("acabo de pagar") || lower.includes("acabo de transferir") ||
  lower.includes("hice el pago") || lower.includes("hice la transferencia") ||
  lower.includes("realice el pago") || lower.includes("realice la transferencia") ||
  (lower.includes("listo") && (lower.includes("pag") || lower.includes("transfer")));
const enPasoPagoAmplio =
  stepActualPago === "esperando_factura" || stepActualPago === "esperando_pago" ||
  stepActualPago === "esperando_comprobante";
if (esYaPago && enPasoPagoAmplio) {
  if (lower.includes("nequi") || lower.includes("daviplata")) updateOrderPayment(phone, "nequi/daviplata");
  else if (lower.includes("transfer") || lower.includes("bancolombia")) updateOrderPayment(phone, "bancolombia");
  updateOrderStep(phone, "esperando_comprobante");
  currentOrder = getOrder(phone)!;
  const preguntaTiempo = lower.includes("cuanto") || lower.includes("cuánto") ||
    lower.includes("demora") || lower.includes("tarda") || lower.includes("tiempo");
  const tiempoTxt = currentOrder.tipoEntrega === "domicilio" ? "40-50 minutos 🚚" : "unos 15 minutos 🏪";
  await sendWhatsAppMessage(phone,
    "¡Perfecto! 🙌 Envíame la foto del comprobante 📸 para confirmar tu pedido." +
    (preguntaTiempo ? `\n\nUna vez confirmado, tu pedido tarda aproximadamente ${tiempoTxt}.` : "")
  );
  return res.sendStatus(200);
}

if (esPreguntaPago && !esMensajeLargo && !enStepDePago && !enStepCapturaDatos) {
  // Si el cliente está armando pedido con items → avanzar al flujo de confirmación
  if (
    currentOrder &&
    (currentOrder.step === "armando_pedido" || currentOrder.step === "post_agregar_producto") &&
    currentOrder.items.length > 0 &&
    (lower.includes("transferencia") || lower.includes("nequi") || lower.includes("bancolombia") ||
     lower.includes("daviplata") || lower.includes("efectivo") ||
     lower.includes("pago con") || lower.includes("quiero pagar") || lower.includes("voy a pagar"))
  ) {
    updateOrderStep(phone, "esperando_confirmacion");
    currentOrder = getOrder(phone)!;
    const totals = calculateTotal(currentOrder);
    const resumen = currentOrder.items.map((item: any) => formatLineaItem(item)).join("\n");
    await sendWhatsAppButtons(phone,
      "Perfecto 👌\n\nTu pedido es:\n" + resumen +
      buildResumenFooter(currentOrder, totals, currentOrder.domicilioTexto) +
      "\n\n¿Qué deseas hacer?",
      [
        { id: "confirmar",   title: "✅ Confirmar" },
        { id: "agregar_mas", title: "➕ Agregar" },
        { id: "eliminar",    title: "➖ Quitar" },
        { id: "4",           title: "📝 Observación" }
      ]
    );
    return res.sendStatus(200);
  }
  const sucursal = currentOrder?.sucursal;
  let msgPago = "Aceptamos Efectivo 💵, Nequi/Daviplata 📱 y Bancolombia/Llave 🏦\n\n";
  if (sucursal === "circunvalar") {
    msgPago +=
      "📍 *Av. Circunvalar:*\n" +
      "• llave: *0040652828*\n" +
      "• Bancolombia: *270 0000 4514*\n" +
      "  🔑 Llave: 0040652828";
  } else if (sucursal === "la_villa") {
    msgPago +=
      "📍 *La Villa:*\n" +
      "• Nequi/Daviplata: *320 721 8267*\n" +
      "• Bancolombia: *270 3382 5108*\n" +
      "  🔑 Llave: @niet661";
  } else {
    msgPago +=
      "📍 *Av. Circunvalar:*\n" +
      "• Nequi/Daviplata: *320 583 9477*\n" +
      "• Bancolombia: *270 0000 4514*\n" +
      "  🔑 Llave: 0040652828\n\n" +
      "📍 *La Villa:*\n" +
      "• Nequi/Daviplata: *320 721 8267*\n" +
      "• Bancolombia: *270 3382 5108*\n" +
      "  🔑 Llave: @niet661";
  }
  await sendWhatsAppMessage(phone, msgPago);
  return res.sendStatus(200);
}

// Número de teléfono, precio o cantidad enviada en medio del flujo — ignorar silenciosamente
if (/^\d[\d\s.?,]*$/.test(lower.trim()) && currentOrder?.step === "armando_pedido") {
  if (lower.includes("?") && currentOrder.items.length > 0) {
    const totals = calculateTotal(currentOrder);
    await sendWhatsAppMessage(phone,
      `El total de tu pedido es $${totals.total.toLocaleString("es-CO")} 😊\n\n¿Deseas confirmar?`
    );
  }
  return res.sendStatus(200);
}

// Pregunta de cobertura de domicilio ("¿tienen domicilio a X?", "¿hacen domicilio hasta Y?"),
// incluso con saludo delante ("Hola tienen domicilio via altagracia") que rompe el ancla de abajo.
const _stepDom = currentOrder?.step;
const _enPasoDirEntrega = _stepDom === "esperando_tipo_entrega" || _stepDom === "esperando_direccion" ||
  _stepDom === "esperando_confirmacion_direccion" || _stepDom === "esperando_complemento_direccion" ||
  _stepDom === "esperando_sucursal" || _stepDom === "confirmado";
const esPreguntaCoberturaDomicilio =
  !esMensajeLargo && !_enPasoDirEntrega &&
  parsedItems.length === 0 && !parseResult.ambiguousChoice &&        // no es un pedido
  (lower.includes("domicilio") || lower.includes("delivery") || lower.includes("reparto")) &&
  (lower.includes("tienen") || lower.includes("tiene") || lower.includes("hacen") || lower.includes("hace") ||
   lower.includes("llegan") || lower.includes("llega") || lower.includes("cubren") || lower.includes("manejan") ||
   lower.includes("hasta") || lower.includes(" a ") || lower.includes("via") || lower.includes("vía") ||
   lower.includes("barrio") || lower.includes("sector") || lower.includes("?"));
if (esPreguntaCoberturaDomicilio) {
  // Esta respuesta invita a pedir ("¿Qué te gustaría pedir?"), pero si el step quedaba en uno
  // que no procesa pedidos (ej. esperando_ayuda, fuera de horario) el siguiente mensaje con el
  // pedido caía en esa rama y terminaba escalando a asesor en vez de registrarse. Si el carrito
  // está vacío, pasar a esperando_menu_principal para que el próximo mensaje sí se parsee.
  if (currentOrder && currentOrder.items.length === 0 && _stepDom !== "esperando_menu_principal") {
    updateOrderStep(phone, "esperando_menu_principal");
  }
  await sendWhatsAppMessage(phone,
    "¡Sí! 🛵 Hacemos domicilios en Pereira. El costo se calcula por la distancia (Google Maps) cuando me compartas tu dirección.\n\n" +
    "¿Qué te gustaría pedir? 😊 Escríbeme tu crepe y seguimos con la dirección.");
  return res.sendStatus(200);
}

// Consulta de disponibilidad: "tiene Coca-Cola", "hay jugos", "tienen malteadas"
const esConsultaDisponibilidad =
  !esMensajeLargo && (
    /^(tienen?|hay|tienes)\s+\w/i.test(lower) ||
    lower.startsWith("tienen ") ||
    lower.startsWith("tiene ") ||
    lower.startsWith("hay ")
  );
if (esConsultaDisponibilidad) {
  // Consulta sobre domicilio como servicio
  if (lower.includes("domicilio") || lower.includes("delivery") || lower.includes("domicilios")) {
    await sendWhatsAppMessage(phone,
      "Sí, tenemos domicilio a toda la ciudad 🛵\n\n🕐 Nuestro horario de atención es de *3:00 PM a 10:15 PM* todos los días.\n\n¿Te ayudo con tu pedido? 😊"
    );
    return res.sendStatus(200);
  }
  // Consulta sobre horario / servicio / atención
  if (lower.includes("servicio") || lower.includes("atienden") || lower.includes("abren") ||
      lower.includes("cierran") || lower.includes("abierto") || lower.includes("abiertos")) {
    await sendWhatsAppMessage(phone,
      "🕐 Nuestro horario de atención es de *3:00 PM a 10:15 PM* todos los días 😊\n\n" +
      "📍 La Villa - Calle 83 #16a-22\n" +
      "📍 Av. Circunvalar #8-94 local 1"
    );
    return res.sendStatus(200);
  }
  const allProdsDisp = (menu.categorias as any[]).reduce((acc: any[], c: any) => acc.concat(c.productos), []);
  const normLower = normalizeText(lower);
  let matchedProd: any = null;
  for (const prod of allProdsDisp) {
    const candidates = [prod.nombre, ...(prod.aliases || [])].map((a: string) => normalizeText(a));
    // Match por palabra completa (\b…\b) para no confundir substrings: ej. "res" (Carne) dentro de "colores"
    if (candidates.some((c: string) =>
        c.length >= 3 &&
        new RegExp(`\\b${c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(normLower))) {
      matchedProd = prod;
      break;
    }
  }
  if (matchedProd) {
    if (!currentOrder) { createOrUpdateOrder(phone, []); currentOrder = getOrder(phone)!; }
    currentOrder.pendingProductQuery = { id: matchedProd.id, nombre: matchedProd.nombre, precio: matchedProd.precio };
    await sendWhatsAppMessage(phone,
      `Sí, tenemos *${matchedProd.nombre}* a $${matchedProd.precio.toLocaleString("es-CO")} 😊\n\n¿Lo agrego a tu pedido?`
    );
  } else if (/\b(algo|alguna|alguno|importante|duda|problema|decirte|preguntar)\b/.test(normLower)) {
    await sendWhatsAppMessage(phone, "Claro, dime 😊 ¿qué necesitas?");
  } else {
    await sendWhatsAppMessage(phone,
      `Aquí puedes ver todo nuestro menú:\n\nhttps://menu.tecmenu.com\n\n¿Te ayudo con algo más? 😊`
    );
  }
  return res.sendStatus(200);
}

// Corregir dirección — cualquier step con pedido activo
const esCorreccionDireccion =
  lower.includes("dirección está mal") || lower.includes("direccion esta mal") ||
  lower.includes("dirección es otra") || lower.includes("direccion es otra") ||
  lower.includes("dirección incorrecta") || lower.includes("direccion incorrecta") ||
  lower.includes("cambiar dirección") || lower.includes("cambiar direccion") ||
  lower.includes("otra dirección") || lower.includes("otra direccion") ||
  lower.startsWith("la dirección es") || lower.startsWith("la direccion es") ||
  lower.includes("dirección equivocada") || lower.includes("direccion equivocada");
if (esCorreccionDireccion && currentOrder && currentOrder.step !== "confirmado") {
  updateOrderStep(phone, "esperando_direccion");
  currentOrder = getOrder(phone)!;
  await sendWhatsAppMessage(phone, "Claro, dime tu dirección correcta 📍\n\nEj: Calle 12 #33-10, barrio Los Álamos");
  return res.sendStatus(200);
}

// Cancelar pedido — cualquier step excepto "confirmado"
if (
  currentOrder &&
  currentOrder.step !== "confirmado" &&
  (lower === "cancelar" || lower === "cancela" || lower.includes("cancelar pedido") || lower.includes("para cancelar"))
) {
  clearOrder(phone);
  await sendWhatsAppMessage(phone,
    "Tu pedido ha sido cancelado ✅. Cuando quieras hacer un nuevo pedido escríbenos.\nPara hablar con un asesor: 📱 315 191 3928"
  );
  return res.sendStatus(200);
}

// Consulta general de tiempo de entrega — responde antes que la queja de demora
const esConsultaTiempoEntrega =
  lower.includes("cuánto tarda") || lower.includes("cuanto tarda") ||
  lower.includes("cuánto se tarda") || lower.includes("cuanto se tarda") ||
  lower.includes("cuánto demora") || lower.includes("cuanto demora") ||
  lower.includes("cuánto se demora") || lower.includes("cuanto se demora") ||
  lower.includes("cuánto se puede demorar") || lower.includes("cuanto se puede demorar") ||
  lower.includes("tiempo de entrega") || lower.includes("tiempo del domicilio") ||
  lower.includes("cuánto tiempo") || lower.includes("cuanto tiempo");
if (esConsultaTiempoEntrega && !esMensajeLargo) {
  await sendWhatsAppMessage(phone,
    "🛵 Los domicilios tardan aproximadamente *40-50 minutos*.\n\n" +
    "🏪 Si vas a recoger en tienda, tu pedido estará listo en *15-20 minutos*.\n\n" +
    "Situaciones como el tráfico o el clima pueden hacer que el domicilio demore un poco más."
  );
  return res.sendStatus(200);
}

// Queja de demora — respuesta inmediata en cualquier step
const esQuejaDedemora =
  lower.includes("no ha llegado") ||
  lower.includes("no llega") ||
  lower.includes("hace rato pedi") ||
  lower.includes("hace rato pedí") ||
  lower.includes("lleva mucho") ||
  lower.includes("mucho tiempo") ||
  lower.includes("tarda mucho") ||
  lower.includes("una hora") ||
  lower.includes("cuando llega") ||
  lower.includes("cuándo llega") ||
  lower.includes("cuánto falta") ||
  lower.includes("cuanto falta") ||
  lower.includes("tardando") ||
  lower.includes("demorado") ||
  lower.includes("estado del pedido") ||
  lower.includes("mi pedido no") ||
  lower === "mi pedido";
if (esQuejaDedemora && !esMensajeLargo) {
  await sendWhatsAppMessage(phone,
    "Entendemos tu preocupación 😊 Por favor comunícate directamente al 📱 315 191 3928 para que un asesor te ayude con el estado de tu pedido."
  );
  return res.sendStatus(200);
}

// Cortesías — responder y continuar sin detener el flujo
// Excluir mensajes de carta digital (pueden contener "Mil gracias" en observaciones)
const palabrasCort = lower.trim().split(/\s+/).filter(Boolean).length;
const esCortesia = !esMensajeLargo && !text.includes("🥞") && palabrasCort <= 6 && !/\d/.test(text) && (
  /^(muchas?\s+)?gracia[s]?[!\s]*$|^muy\s+amables?[!\s]*$|^mil\s+gracias[!\s]*$|^(que|qué)\s+amables?[!\s]*$|^de\s+nada[!\s]*$/i.test(lower.trim()) ||
  /\b(muchas?\s+gracias|muy\s+amables?|mil\s+gracias|qu[eé]\s+amables?)\b/i.test(lower)
);
if (esCortesia) {
  await sendWhatsAppMessage(phone, "¡Estamos para servirte! 😊");
  return res.sendStatus(200);
}

// Cambio de tipo de entrega a "recoger" — botón viejo de WhatsApp o texto explícito
const esChangeToRecoger =
  lower === "recoger" ||
  lower === "para recoger" ||
  lower === "quiero recoger" ||
  lower === "voy a recoger" ||
  lower === "retirar" ||
  lower === "para retirar" ||
  lower === "para llevar" ||
  lower === "en tienda" ||
  lower.includes("retirar en") ||
  lower.includes("recoger en");

if (esChangeToRecoger && currentOrder && currentOrder.step !== "confirmado") {
  updateOrderDeliveryType(phone, "recoger");
  currentOrder = getOrder(phone)!;
  currentOrder.valorDomicilio = 0;
  currentOrder.sucursal = undefined;
  updateOrderStep(phone, "esperando_sucursal");
  currentOrder = getOrder(phone)!;
  await sendWhatsAppButtons(phone,
    "Perfecto, cambiado a *Recoger en tienda* 🏪\n\n¿En cuál sucursal recoges?",
    [
      { id: "a", title: "La Villa 📍" },
      { id: "b", title: "Av. Circunvalar 📍" }
    ]
  );
  return res.sendStatus(200);
}

// ─── Cancelación de pedido por el CLIENTE (antes de estar "en camino") ───
// Detecta intención de cancelar un pedido YA confirmado; pide confirmación antes de anular.
// Se exige que el mensaje se refiera al pedido (o que el paso sea "confirmado") para no chocar
// con el "cancelar" de mitad de flujo (que ya maneja esperando_direccion).
const esVerboCancelar =
  /\bcancel(a|ar|arlo|arla|arme|en|o|ame|eme)\b/.test(lower) ||
  /\banul(a|ar|arlo|arla|arme|o|en)\b/.test(lower) ||
  lower.includes("ya no quiero el pedido") || lower.includes("ya no quiero mi pedido");
const esIntentoCancelarPedido = !esBoton && esVerboCancelar && (
  lower.includes("pedido") || lower.includes("orden") || lower.includes("compra") ||
  /\b(este|esta|eso|esto)\b/.test(lower) || // referente implícito: "cancelar este", "cancela eso"
  currentOrder?.step === "confirmado"
);
if (esIntentoCancelarPedido && currentOrder?.step !== "esperando_confirmacion_cancelacion") {
  const pedCancel = await getPedidoCancelableByPhone(phone);
  if (pedCancel) {
    const ord = getOrder(phone) || (createOrUpdateOrder(phone, []), getOrder(phone)!);
    ord.pedidoCancelarId = pedCancel.id;
    updateOrderStep(phone, "esperando_confirmacion_cancelacion");
    const totalCancel = pedCancel.total ? ` por *$${Number(pedCancel.total).toLocaleString("es-CO")}*` : "";
    await sendWhatsAppButtons(phone,
      `¿Seguro que deseas *cancelar* tu pedido${totalCancel}? 😔\n\nSi lo cancelas no se preparará.`,
      [
        { id: "cancelar_si", title: "Sí, cancelar ❌" },
        { id: "cancelar_no", title: "No, mantenerlo ✅" }
      ]
    );
    return res.sendStatus(200);
  }
  // No hay pedido cancelable: ¿el último ya va en camino/entregado? → derivar a la sede.
  const ultimoPed = await getUltimoPedidoByPhone(phone);
  if (ultimoPed && ["en_camino", "entregado"].includes(ultimoPed.estado)) {
    await sendWhatsAppMessage(phone,
      "Tu pedido ya está en camino 🛵 y no puedo cancelarlo desde aquí. Por favor comunícate directamente con la sede:\n📞 La Villa: 606 341 3020 | Circunvalar: 606 345 0257"
    );
    return res.sendStatus(200);
  }
  // Sin pedido confirmado → dejar que el flujo normal maneje (cancelar durante el armado).
}

// Respuesta a la confirmación de cancelación (Sí/No)
if (currentOrder?.step === "esperando_confirmacion_cancelacion") {
  const confirmaCancelar = lower === "cancelar_si" || lower === "si" || lower === "sí" ||
    lower.includes("si cancel") || lower.includes("sí cancel") || lower.includes("si, cancel") ||
    (lower.includes("cancel") && !lower.includes("no cancel"));
  const mantener = lower === "cancelar_no" || lower === "no" ||
    lower.includes("mantener") || lower.includes("no cancel") || lower.includes("dejalo") || lower.includes("déjalo");
  if (confirmaCancelar) {
    const pedId = currentOrder.pedidoCancelarId;
    const ped = pedId ? await getPedidoById(pedId) : await getPedidoCancelableByPhone(phone);
    if (ped && ["en_camino", "entregado"].includes(ped.estado)) {
      await sendWhatsAppMessage(phone,
        "Tu pedido ya está en camino 🛵 y no puedo cancelarlo desde aquí. Comunícate con la sede:\n📞 La Villa: 606 341 3020 | Circunvalar: 606 345 0257");
      clearOrder(phone);
      return res.sendStatus(200);
    }
    if (ped) {
      await updatePedidoEstado(ped.id, "cancelado");
      const nombreC = ped.nombre || currentOrder.nombre || customer?.name || phone;
      const sedeTxt = ped.sucursal === "circunvalar" ? "Av. Circunvalar" : "La Villa";
      const totalTxt = ped.total ? ` — $${Number(ped.total).toLocaleString("es-CO")}` : "";
      sendWhatsAppMessage("573151913928",
        `❌ PEDIDO CANCELADO por el cliente\n\n👤 ${nombreC}\n📞 ${phone}\n🏪 ${sedeTxt}\n🧾 Pedido #${ped.id}${totalTxt}`).catch(() => {});
    }
    await sendWhatsAppMessage(phone,
      "Tu pedido fue *cancelado* ❌\n\nLamentamos que no puedas disfrutarlo esta vez 🥞 ¡Te esperamos pronto!");
    clearOrder(phone);
    return res.sendStatus(200);
  }
  if (mantener) {
    updateOrderStep(phone, "confirmado");
    await sendWhatsAppMessage(phone, "¡Perfecto! Mantenemos tu pedido 🥞 Ya lo estamos preparando.");
    return res.sendStatus(200);
  }
  await sendWhatsAppButtons(phone, "¿Deseas cancelar tu pedido?", [
    { id: "cancelar_si", title: "Sí, cancelar ❌" },
    { id: "cancelar_no", title: "No, mantenerlo ✅" }
  ]);
  return res.sendStatus(200);
}

// Consulta de toppings/extras disponibles (solo cuando PREGUNTAN, no cuando piden un producto)
const esPreguntaExtras =
  lower.includes("?") ||
  /\b(que|qué|cuales|cuáles|cual|cuál|cuanto|cuánto|cuantos|cuántos|hay|tienen|tiene|muestrame|muéstrame|ver|lista|listado)\b/.test(lower);
const esConsultaToppings =
  (lower.includes("topping") || lower.includes("adicional") || lower.includes("adición") || lower.includes("extra")) &&
  esPreguntaExtras;
if (esConsultaToppings && !esMensajeLargo && parsedItems.length === 0) {
  await sendWhatsAppMessage(phone,
    "🍽️ Nuestros toppings y extras disponibles:\n\n" +
    "🥓 Tocineta $5.500\n" +
    "🍄 Champiñones $4.500\n" +
    "🌽 Maíz tierno $3.500\n" +
    "🍍 Piña $2.000\n" +
    "🌶️ Jalapeños $2.000\n" +
    "🍓 Fresa $3.000\n" +
    "🍌 Banano $2.000\n" +
    "🍑 Durazno $3.900\n" +
    "🍎 Manzana $2.500"
  );
  return res.sendStatus(200);
}

// Consulta de ingredientes de un producto ("qué tiene", "qué lleva", "ingredientes de", "que ingredientes trae")
if (!esMensajeLargo && await responderPreguntaIngredientes(phone, text)) {
  return res.sendStatus(200);
}

if (lower === "test") {
  clearOrder(phone);
  createOrUpdateOrder(phone, []);
  const testOrder = getOrder(phone)!;
  testOrder.testMode = true;
  currentOrder = testOrder;
  await setTestMode(phone, true);
  await sendWhatsAppMessage(phone, "Modo test activado ✅ El horario de atención no aplica.");
  if (tieneUltimoPedido) {
    await sendWhatsAppButtons(phone,
      MSG_BIENVENIDA_RECURRENTE(customer!.name?.trim() || undefined) + CREBOT_SUFFIX,
      [
        { id: "a", title: "Pedido anterior 🔄" },
        { id: "b", title: "Pedir algo nuevo 🥞" },
        { id: "3", title: "Otros 💬" }
      ]
    );
  } else {
    await sendWhatsAppButtons(phone,
      MSG_BIENVENIDA_NUEVO + CREBOT_SUFFIX,
      [
        { id: "1", title: "Hacer un pedido 🥞" },
        { id: "2", title: "Ver menu 📋" },
        { id: "3", title: "Otros 💬" }
      ]
    );
  }
  return res.sendStatus(200);
}

if (lower === "reset") {
  clearOrder(phone);
  await setTestMode(phone, false);
  await sendWhatsAppMessage(phone, "Sesión reiniciada ✅");
  if (tieneUltimoPedido) {
    await sendWhatsAppButtons(phone,
      MSG_BIENVENIDA_RECURRENTE(customer!.name?.trim() || undefined) + CREBOT_SUFFIX,
      [
        { id: "a", title: "Pedido anterior 🔄" },
        { id: "b", title: "Pedir algo nuevo 🥞" },
        { id: "3", title: "Otros 💬" }
      ]
    );
  } else {
    await sendWhatsAppButtons(phone,
      MSG_BIENVENIDA_NUEVO + CREBOT_SUFFIX,
      [
        { id: "1", title: "Hacer un pedido 🥞" },
        { id: "2", title: "Ver menu 📋" },
        { id: "3", title: "Otros 💬" }
      ]
    );
  }
  return res.sendStatus(200);
}

if (text.includes("Vengo de https://las-crepes.ola.click")) {
  if (!isWithinBusinessHours("domicilio") && !customer?.test_mode) {
    await sendWhatsAppMessage(phone,
      "Gracias por tu pedido 😊\n\n" +
      "En este momento estamos fuera de horario de atención.\n\n" +
      "🕐 Nuestro horario:\n" +
      "• Lunes a viernes: 3:00 PM – 10:15 PM\n" +
      "• Sábados, domingos y festivos: 12:00 M – 10:15 PM\n\n" +
      "Vuelve a enviarnos el pedido cuando abramos y lo procesamos 😊"
    );
    return res.sendStatus(200);
  }
  const sucursalPrevia = currentOrder?.sucursal;
  const hcParsed = parseOlaClickText(text);

  clearOrder(phone);
  createOrUpdateOrder(phone, []);
  const orderHC = getOrder(phone)!;
  orderHC.holaclick_order = text;
  orderHC.tipoEntrega = hcParsed.tipoServicio === "domicilio" ? "domicilio" : "recoger";

  // Poblar nombre, dirección, ítems y coordenadas desde el parser
  const hcNombre = hcParsed.nombre || customer?.name || "";
  if (hcNombre) updateOrderName(phone, hcNombre);
  if (hcParsed.direccion) orderHC.direccion = hcParsed.direccion;
  if (orderHC.tipoEntrega === "recoger") {
    orderHC.valorDomicilio = 0;
  }
  if (hcParsed.coordLat && hcParsed.coordLng) {
    orderHC.locationCoords = {
      latitude: parseFloat(hcParsed.coordLat),
      longitude: parseFloat(hcParsed.coordLng)
    };
  }
  if (hcParsed.items.length > 0) {
    createOrUpdateOrder(phone, hcParsed.items.map(i => ({
      producto:      i.producto,
      cantidad:      i.cantidad,
      precio:        i.precio,
      observaciones: i.observaciones,
      extras:        i.extras
    })));
  }
  currentOrder = getOrder(phone)!;

  if (sucursalPrevia) {
    currentOrder.sucursal = sucursalPrevia;

    // Calcular domicilio: por coordenadas GPS si vienen, si no geocodificando la dirección de texto
    if (orderHC.tipoEntrega === "domicilio") {
      const addrCalc = orderHC.locationCoords
        ? `${orderHC.locationCoords.latitude},${orderHC.locationCoords.longitude}`
        : (orderHC.direccion || hcParsed.direccion || "").split("—")[0].trim();
      if (addrCalc && addrCalc.length >= 5) {
        try {
          const calculo = await calcularDomicilio(addrCalc, sucursalPrevia, hcParsed.totalAPagar);
          orderHC.valorDomicilio = calculo.valorDomicilio;
          orderHC.distanciaKm = calculo.distanciaKm;
          orderHC.domicilioTexto = calculo.descripcion;
        } catch (e) {
          console.error("❌ Error calculando domicilio HC:", e);
          orderHC.valorDomicilio = 4500;
        }
      } else {
        orderHC.valorDomicilio = 4500; // sin dirección utilizable → tarifa base
      }
    }

    const subtotalHC = hcParsed.totalAPagar - (hcParsed.entrega ?? 0);
    const domicilioHC = orderHC.valorDomicilio ?? 0;
    const totalHC = subtotalHC + domicilioHC;
    const hcItemsList = hcParsed.items.map(i => {
      const extrasTexto = i.extras.filter(e => e.nombre).map(e =>
        `+${e.nombre}${e.precio > 0 ? ` $${e.precio.toLocaleString("es-CO")}` : ""}`
      ).join(", ");
      return `• ${i.producto} ×${i.cantidad} — $${i.precio.toLocaleString("es-CO")}` +
        (extrasTexto ? `\n  ${extrasTexto}` : "") +
        (i.observaciones ? `\n  📝 ${i.observaciones}` : "");
    }).join("\n");

    const hcBodyPago =
      "Gracias por tu pedido en OlaClick ✅\n\n" +
      (hcItemsList ? `🧾 Tu pedido:\n${hcItemsList}\n\n` : "") +
      `💰 Subtotal: $${subtotalHC.toLocaleString("es-CO")}\n` +
      (orderHC.tipoEntrega === "domicilio"
        ? `🛵 Domicilio: $${domicilioHC.toLocaleString("es-CO")}` +
          (orderHC.domicilioTexto ? ` (${orderHC.domicilioTexto})` : "") + "\n"
        : "") +
      `💵 Total: $${totalHC.toLocaleString("es-CO")}\n\n` +
      "¿Cómo deseas pagar?";

    updateOrderStep(phone, "esperando_pago_holaclick");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone, hcBodyPago, [
      { id: "efectivo", title: "Efectivo 💵" },
      { id: "nequi", title: "Nequi/Daviplata 📱" },
      { id: "bancolombia", title: "Bancolombia/Llave🏦" }
    ]);
  } else {
    updateOrderStep(phone, "esperando_sucursal_holaclick");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppMessage(phone, "Gracias por tu orden en OlaClick, vamos a procesarla 🥞");
    const msgSucursalHC = orderHC.tipoEntrega === "recoger"
      ? "¿En qué sucursal vas a recoger?"
      : "¿Desde qué sucursal deseas tu domicilio?";
    await sendWhatsAppButtons(phone,
      msgSucursalHC,
      [
        { id: "la_villa", title: "La Villa 🏪" },
        { id: "circunvalar", title: "Av. Circunvalar 🏪" }
      ]
    );
  }
  return res.sendStatus(200);
}

// El cliente reenvía/pega el propio mensaje de confirmación del bot (ej. para quejarse o preguntar
// por su pedido) — NO tratarlo como un pedido nuevo (parseOrder encontraría los nombres de producto
// del recibo y lo registraría/cobraría otra vez). Escalar a asesor con los datos ya conocidos.
const esMensajeConfirmacionPropio = text.includes("🧾 Tu pedido:") &&
  (text.includes("Pedido confirmado") || text.includes("Gracias por tu pedido en LAS CREPES"));
if (esMensajeConfirmacionPropio) {
  const nombreReenvio = currentOrder?.nombre || customer?.name || phone;
  try {
    await sendWhatsAppMessage("573151913928",
      `💬 CLIENTE REENVIÓ SU PROPIA CONFIRMACIÓN (probable reclamo/consulta)\n👤 ${nombreReenvio}\n📞 ${phone}`
    );
  } catch (e) {}
  await sendWhatsAppMessage(phone,
    "Veo que me compartiste tu confirmación 😊 Ya le aviso a un asesor para que te cuente el estado de tu pedido.\n\nTambién puedes llamarnos:\n📞 La Villa: *606 341 3020*\n📞 Circunvalar: *606 345 0257*"
  );
  return res.sendStatus(200);
}

if (text.includes("PEDIDO - LAS CREPES")) {
  const cdParsed = parseCartaDigitalText(text);

  const prevTipoEntrega = currentOrder?.tipoEntrega;
  const prevSucursal    = currentOrder?.sucursal;

  clearOrder(phone);
  createOrUpdateOrder(phone, []);
  const orderCD = getOrder(phone)!;

  if (prevTipoEntrega) orderCD.tipoEntrega = prevTipoEntrega;
  if (prevSucursal)    orderCD.sucursal    = prevSucursal;

  // Excluir "extras" para evitar colisiones de nombre con crepes (ej. "Nutella" extra vs crepe Nutella)
  const allMenuProdsCD = (menu.categorias as any[])
    .filter((c: any) => c.id !== "extras")
    .reduce((acc: any[], c: any) => acc.concat(c.productos), []);

  // Si un comentario de la carta digital contiene una BEBIDA (ej. "1 coca cola"), agregarla como ítem aparte
  const bebidasCatCD = (menu.categorias as any[]).find((c: any) => c.id === "bebidas");
  const bebidasIdsCD: string[] = bebidasCatCD ? (bebidasCatCD.productos as any[]).map((p: any) => p.id) : [];
  const bebidasDeObs: any[] = [];
  for (const it of cdParsed.items) {
    if (!it.observaciones) continue;
    const obsParse = parseOrder(it.observaciones);
    const bebidas = (obsParse.items || []).filter((p: any) => bebidasIdsCD.includes(p.productoId));
    if (bebidas.length > 0) {
      for (const b of bebidas) {
        bebidasDeObs.push({ producto: b.producto, variante: b.variante, cantidad: b.cantidad, precio: b.precio, observaciones: undefined, extras: b.extras || [] });
      }
      it.observaciones = undefined; // ya es un ítem aparte, quitar de la observación
    }
  }

  if (cdParsed.items.length > 0) {
    createOrUpdateOrder(phone, cdParsed.items.map(i => {
      const normNombre = normalizeText(i.producto);
      const found = allMenuProdsCD.find((p: any) => {
        const candidates = [p.nombre, ...(p.aliases || [])].map((a: string) => normalizeText(a));
        return candidates.some((c: string) => c === normNombre || normNombre.includes(c));
      });
      let precio = i.precio;
      if (found) {
        let menuPrecio = found.precio;
        if (i.variante && found.variantes?.length) {
          const normVariante = normalizeText(i.variante);
          const foundVariant = found.variantes.find((v: any) => {
            const vCandidates = [v.nombre, ...(v.aliases || [])].map((a: string) => normalizeText(a));
            return vCandidates.some((c: string) => c === normVariante || normVariante.includes(c));
          });
          menuPrecio = foundVariant?.precio ?? found.precio;
        }
        // Solo corregir si la carta trae precio $0 (ítem gratuito / manipulación)
        if (precio === 0) {
          precio = menuPrecio;
        }
      }
      const cantidad = Math.max(1, Math.min(20, i.cantidad || 1));
      return {
        producto:      i.producto,
        variante:      i.variante,
        cantidad,
        precio,
        observaciones: i.observaciones,
        extras:        i.extras
      };
    }));
  }

  // Agregar las bebidas detectadas en los comentarios como ítems aparte
  if (bebidasDeObs.length > 0) createOrUpdateOrder(phone, bebidasDeObs);

  currentOrder = getOrder(phone)!;
  currentOrder.vieneDeCarta = true;

  // Si la carta trae nombre + dirección → guardarlos y saltar directo a rectificar dirección + liquidar domicilio
  if (cdParsed.nombre && cdParsed.direccion) {
    updateOrderName(phone, cdParsed.nombre);
    updateOrderDeliveryType(phone, "domicilio");
    updateOrderAddress(phone, cdParsed.direccion);
    currentOrder = getOrder(phone)!;
    if (currentOrder.sucursal) {
      // Caso normal: la sede ya fue elegida antes de mandar el link → salto directo
      return await liquidarDomicilioCartaYConfirmar(phone, res);
    }
    // Caso borde: carta como primer mensaje, sin sede → preguntar (una sola vez)
    updateOrderStep(phone, "esperando_sucursal");
    await sendWhatsAppButtons(phone, "Antes de continuar, ¿en cuál sucursal? 🏪", [
      { id: "a", title: "La Villa 🏪" },
      { id: "b", title: "Av. Circunvalar 🏪" }
    ]);
    return res.sendStatus(200);
  }

  updateOrderStep(phone, "post_agregar_producto");
  currentOrder = getOrder(phone)!;

  const totalesCD = calculateTotal(currentOrder);
  const preciosAjustados = totalesCD.subtotal !== cdParsed.total;
  const resumenCD = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
  await sendWhatsAppButtons(phone,
    `🥞 *Tu pedido de la carta digital:*\n\n${resumenCD}\n\n*Subtotal: $${totalesCD.subtotal.toLocaleString("es-CO")}*` +
    (preciosAjustados ? "\n⚠️ _Precios verificados con nuestro menú._" : "") +
    `\n\n¿Qué deseas hacer?`,
    [
      { id: "confirmar",   title: "Confirmar ✅" },
      { id: "agregar_mas", title: "Agregar más ➕" },
      { id: "eliminar",    title: "Eliminar ➖" }
    ]
  );
  return res.sendStatus(200);
}

    console.log("=== DIAGNÓSTICO ===");
console.log("CUSTOMER:", customer?.name);
console.log("CURRENT ORDER:", currentOrder?.step);
console.log("LOWER:", lower);
console.log("===================");

// Escalar a un asesor real cuando el cliente pide EXPLÍCITAMENTE hablar con una persona/humano/asesor
const pideHumano =
  lower.includes("hablar con una persona") || lower.includes("hablar con alguien") ||
  lower.includes("hablar con un humano") || lower.includes("hablar con humano") ||
  lower.includes("con una persona") || lower.includes("una persona real") ||
  lower.includes("un humano") || lower.includes("un agente") || lower.includes("un operador") ||
  lower.includes("quiero hablar con") || lower.includes("hablar con asesor") ||
  lower.includes("hablar con un asesor") || lower.includes("quiero un asesor") ||
  lower.includes("necesito una persona") || lower.includes("atienda una persona") ||
  lower === "asesor" || lower === "humano" || lower === "persona" || lower === "agente";

if (
  (currentOrder?.step === "armando_pedido" || currentOrder?.step === "post_agregar_producto" ||
   currentOrder?.step === "esperando_confirmacion" || currentOrder?.step === "esperando_direccion" ||
   currentOrder?.step === "esperando_nombre" || currentOrder?.step === "esperando_datos_factura") && pideHumano
) {
  updateOrderStep(phone, "esperando_asesor");
  currentOrder = getOrder(phone)!;
  const nombreH = currentOrder.nombre || customer?.name || phone;
  try { await sendWhatsAppMessage("573151913928", `💬 CLIENTE PIDE ASESOR\n\n👤 ${nombreH}\n📞 ${phone}\n💬 "${text}"`); } catch (e) {}
  await sendWhatsAppMessage(phone,
    "Te comunico con un asesor 😊 En breve alguien te ayudará.\n\nO llámanos directamente:\n📞 La Villa: 606 341 3020 | Circunvalar: 606 345 0257"
  );
  return res.sendStatus(200);
}

// Redirigir a asesor cuando el cliente pide ayuda durante el pedido
if (
  (currentOrder?.step === "armando_pedido" || currentOrder?.step === "post_agregar_producto") &&
  (lower === "ayuda" || lower === "ayudarme" || lower === "necesito ayuda" ||
   lower === "hablar con asesor" || lower === "quiero un asesor" || lower.startsWith("ayudarme"))
) {
  await sendWhatsAppMessage(phone,
    "Con gusto te ayudo 😊\n\nCuéntame en qué puedo ayudarte.\n\nSi necesitas hablar con un asesor puedes escribirnos al 📱 *315 191 3928*\n\no llamar directamente a una de nuestras sedes:\n📞 La Villa: *606 341 3020*\n📞 Circunvalar: *606 345 0257*"
  );
  return res.sendStatus(200);
}

if (
  currentOrder?.step === "armando_pedido" &&
  parsedItems.length === 0 &&
  !parseResult.ambiguousChoice
) {
  // Detectar preguntas de disponibilidad de producto (¿manejan X?, ¿tienen X?, etc.)
  const esPreguntaExistencia =
    text.includes("?") && (
      lower.includes("manejan") ||
      lower.includes("venden") ||
      lower.includes("preparan") ||
      lower.includes("tienen ") ||
      lower.includes("¿tienen") ||
      lower.startsWith("tienen ") ||
      lower.includes("¿hay ") ||
      lower.startsWith("hay ")
    );
  if (esPreguntaExistencia) {
    const matchProd =
      lower.match(/manejan\s+([^?.,!]+)/) ||
      lower.match(/venden\s+([^?.,!]+)/) ||
      lower.match(/tienen\s+([^?.,!]+)/) ||
      lower.match(/preparan\s+([^?.,!]+)/) ||
      lower.match(/hay\s+([^?.,!]+)/);
    const productoConsulta = matchProd?.[1]?.trim() || "ese producto";
    await sendWhatsAppMessage(phone,
      `Lo sentimos, no manejamos ${productoConsulta} 😊\n\n¿Deseas agregar otro producto a tu pedido?`
    );
    return res.sendStatus(200);
  }

  // Manejar intents de IA que no son "producto"
  if (aiClassification) {
    if (aiClassification.intent === "pregunta") {
      await sendWhatsAppMessage(phone, aiClassification.respuesta);
      return res.sendStatus(200);
    }
    if (aiClassification.intent === "observacion" && currentOrder.items.length > 0) {
      const idx = (aiClassification.productoIndex ?? -1) >= 0
        ? aiClassification.productoIndex!
        : currentOrder.items.length - 1;
      const targetItem = currentOrder.items[idx] || currentOrder.items[currentOrder.items.length - 1];
      if (targetItem) {
        targetItem.observaciones = targetItem.observaciones
          ? `${targetItem.observaciones}, ${aiClassification.texto}`
          : aiClassification.texto;
      }
      await sendWhatsAppButtons(phone,
        `Anotado ✅ "${aiClassification.texto}"\n\n¿Algo más?`,
        [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
      );
      return res.sendStatus(200);
    }
    if (aiClassification.intent === "extra" && currentOrder.items.length > 0) {
      const lastItem = currentOrder.items[currentOrder.items.length - 1];
      lastItem.extras = lastItem.extras || [];
      lastItem.extras.push({ nombre: aiClassification.nombre, precio: aiClassification.precio, cantidad: 1 });
      await sendWhatsAppButtons(phone,
        `Agregado ✅ ${aiClassification.nombre} (+$${aiClassification.precio.toLocaleString("es-CO")})\n\n¿Algo más?`,
        [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
      );
      return res.sendStatus(200);
    }
    if (aiClassification.intent === "ambiguo" && aiClassification.opciones.length > 0) {
      const cantOriginalAI = parseInt(lower.match(/^(\d+)\s/)?.[1] || "") || 1;
      setPendingClarification(phone, aiClassification.opciones, cantOriginalAI);
      updateOrderStep(phone, "esperando_aclaracion_producto");
      currentOrder = getOrder(phone)!;
      replyMessage = "¿Te refieres a:\n\n" +
        aiClassification.opciones.map((op: any, i: number) => `${i + 1}. ${op.nombre}`).join("\n")
        "\n\nRespóndeme con el número 😊";
      await sendWhatsAppMessage(phone, replyMessage);
      return res.sendStatus(200);
    }
  }

  // Consulta de precio/domicilio durante el armado del pedido
  if (
    lower.includes("cuánto") || lower.includes("cuanto") ||
    lower.includes("precio") || lower.includes("cuesta") ||
    lower.includes("domicilio") && (lower.includes("cuánto") || lower.includes("cuanto") || lower.includes("costo") || lower.includes("valor"))
  ) {
    const orderActual = getOrder(phone)!;
    if (orderActual.items.length > 0) {
      const totals = calculateTotal(orderActual);
      const domicilioTexto = orderActual.tipoEntrega === "domicilio"
        ? `\n🚚 Domicilio estimado: $${(orderActual.valorDomicilio ?? 4500).toLocaleString("es-CO")} (puede variar según dirección)`
        : "";
      await sendWhatsAppMessage(phone,
        `💰 Tu pedido hasta ahora:\n\n` +
        orderActual.items.map((item: any) => formatLineaItem(item, true)).join("\n") +
        `\n\n💵 Subtotal: $${totals.subtotal.toLocaleString("es-CO")}` +
        domicilioTexto +
        `\n\n¿Deseas agregar algo más o confirmamos? 😊`
      );
    } else {
      await sendWhatsAppMessage(phone, "Aún no tienes productos en tu pedido 😊 ¿Qué deseas pedir?");
    }
    return res.sendStatus(200);
  }

  // Solicitud de ver menú en medio del pedido
  if (lower === "2" || lower.includes("menu") || lower.includes("menú") || lower.includes("carta") || lower === "ver menu") {
    await sendWhatsAppMessage(phone,
      "Aquí tienes el menú completo 📋\n\nhttps://menu.tecmenu.com\n\n 😊"
    );
    return res.sendStatus(200);
  }

  // Modificador de producto sin clasificación IA (sin/poco/bien/con ...) → asociar al último ítem
  if (currentOrder.items.length > 0 && /^(sin|poco|bien|con|extra)\s+\S/i.test(text.trim())) {
    const lastItem = currentOrder.items[currentOrder.items.length - 1];
    lastItem.observaciones = lastItem.observaciones
      ? `${lastItem.observaciones}, ${text.trim()}`
      : text.trim();
    await sendWhatsAppButtons(phone,
      `Anotado ✅ "${text.trim()}"\n\n¿Algo más?`,
      [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
    );
    return res.sendStatus(200);
  }

  // ── Fallback inteligente: múltiples interpretaciones antes de rendirnos ──────

  // 0. Confirmación post-link OlaClick con carrito vacío ("ok", "sí", "por acá", etc.)
  const CONFIRM_POST_LINK = new Set(["ok", "si", "sí", "dale", "listo", "por aca", "por aqui", "por acá", "por aquí", "mejor aqui", "mejor aquí", "aqui", "aquí"]);
  if (CONFIRM_POST_LINK.has(lower) && currentOrder.items.length === 0) {
    await sendWhatsAppMessage(phone,
      "Perfecto 😊 ¿Qué deseas pedir?\n\nEscríbeme el producto, por ejemplo:\n• 1 Hawaiana\n• 1 Ranchera Mixta\n• 2 París"
    );
    return res.sendStatus(200);
  }

  // 1. Botón enviado como texto plano
  const esConfirmar = new Set(["confirmar", "1", "listo", "ok", "dale", "si", "sí", "okay", "perfecto", "confirmo", "vamos", "de una", "adelante", "va"]).has(lower);
  const esNadaMas = lower === "no" || lower === "nada" || lower === "nada más" || lower === "nada mas" || lower === "eso es todo" || lower === "es todo" || lower === "con eso" || lower === "ya está" || lower === "ya esta" || lower === "eso" || lower === "suficiente";
  if (esNadaMas && currentOrder.items.length > 0) {
    // Tratar igual que Confirmar
    updateOrderStep(phone, "post_agregar_producto");
    currentOrder = getOrder(phone)!;
    const resumenNada = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
    await sendWhatsAppButtons(phone,
      "Tu pedido hasta ahora:\n\n" + resumenNada + "\n\n¿Qué deseas hacer?",
      [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
    );
    return res.sendStatus(200);
  }
  const esAgregarMas = lower === "agregar_mas" || lower === "agregar más" || lower === "agregar mas" || lower === "agregar" || lower === "más" || lower === "mas";
  const esEliminar = lower === "eliminar" || lower === "borrar" || lower === "quitar" || lower === "eliminar producto";

  if (esConfirmar && currentOrder.items.length > 0) {
    updateOrderStep(phone, "post_agregar_producto");
    currentOrder = getOrder(phone)!;
    const resumenFallback = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
    await sendWhatsAppButtons(phone,
      "Tu pedido hasta ahora:\n\n" + resumenFallback + "\n\n¿Qué deseas hacer?",
      [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
    );
    return res.sendStatus(200);
  }

  if (esAgregarMas) {
    await sendWhatsAppMessage(phone, "¿Qué más deseas agregar? 😊 Escríbeme el producto.");
    return res.sendStatus(200);
  }

  if (esEliminar && currentOrder.items.length > 0) {
    updateOrderStep(phone, "retirando_productos");
    currentOrder = getOrder(phone)!;
    const listaEliminar = currentOrder.items.map((item: any, idx: number) =>
      `${idx + 1}. ${item.cantidad}x ${item.producto}${item.variante ? " – " + item.variante : ""}`
    ).join("\n");
    await sendWhatsAppMessage(phone, "¿Cuál producto deseas eliminar?\n\n" + listaEliminar + "\n\nEscribe el número del producto.");
    return res.sendStatus(200);
  }

  // 1b. Detección de helado (1 o 2 bolas) → agregar como extra del último ítem
  if (currentOrder.items.length > 0 && (lower.includes("helado") || /\bbolas?\b/.test(lower))) {
    const dosBolas = lower.includes("2 bola") || lower.includes("dos bola") ||
      lower.includes("2 bolas") || lower.includes("dos bolas");
    const heladoNombre = dosBolas ? "Helado 2 bolas" : "Helado 1 bola";
    const heladoPrecio = dosBolas ? 8000 : 5500;
    const lastItemH = currentOrder.items[currentOrder.items.length - 1];
    lastItemH.extras = lastItemH.extras || [];
    if (!lastItemH.extras.find((e: any) => e.nombre === heladoNombre)) {
      lastItemH.extras.push({ nombre: heladoNombre, precio: heladoPrecio, cantidad: 1 });
    }
    updateOrderStep(phone, "esperando_sabor_helado");
    await sendWhatsAppButtons(phone,
      `Agregado ✅ ${heladoNombre} (+$${heladoPrecio.toLocaleString("es-CO")})\n\n¿Qué sabor deseas?`,
      [{ id: "helado_brownie", title: "Brownie" }, { id: "helado_vainilla", title: "Vainilla" }, { id: "helado_fresa", title: "Fresa" }]
    );
    return res.sendStatus(200);
  }

  // 1c. Adiciones ("adicional de X") + observaciones ("sin X") como texto libre → al último ítem
  if (currentOrder.items.length > 0) {
    const mod = modificarItemPorTexto(currentOrder, text);
    if (mod) {
      currentOrder = getOrder(phone)!;
      const partes: string[] = [];
      if (mod.agregados.length) partes.push("➕ " + mod.agregados.join(", "));
      if (mod.obs) partes.push("📝 " + mod.obs);
      const resumenMod = currentOrder.items.map((i: any) => formatLineaItem(i, true)).join("\n");
      await sendWhatsAppButtons(phone,
        `Anotado ✅ ${partes.join(" · ")}\n\n${resumenMod}\n\n¿Qué deseas hacer?`,
        [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
      );
      return res.sendStatus(200);
    }
  }

  // 2. Detección de extra/adición por keyword
  const EXTRAS_MAP: { keywords: string[]; nombre: string; precio: number }[] = [
    { keywords: ["tocineta", "tocino", "bacon"],                       nombre: "Tocineta",     precio: 5500 },
    { keywords: ["champiñon", "champinon", "champiñones", "hongos"],   nombre: "Champiñones",  precio: 4500 },
    { keywords: ["maiz", "maíz", "elote"],                             nombre: "Maíz tierno",  precio: 3500 },
    { keywords: ["piña", "pina", "anana"],                             nombre: "Piña",         precio: 2000 },
    { keywords: ["jalapeño", "jalapeno", "jalapeños"],                 nombre: "Jalapeños",    precio: 2000 },
    { keywords: ["fresa", "fresas", "frutilla"],                       nombre: "Fresa",        precio: 3000 },
    { keywords: ["banano", "banana", "guineo", "cambur"],              nombre: "Banano",       precio: 2000 },
    { keywords: ["durazno", "melocoton"],                              nombre: "Durazno",      precio: 3900 },
    { keywords: ["manzana"],                                            nombre: "Manzana",      precio: 2500 },
  ];
  const esAdicion = lower.includes("con ") || lower.includes("adicion") || lower.includes("adición") ||
    lower.includes("agregar ") || lower.includes("añadir") || lower.includes("añade") || lower.startsWith("extra ");
  if (currentOrder.items.length > 0) {
    const extraMatch = EXTRAS_MAP.find(e => e.keywords.some(k =>
      lower.includes(k) && !new RegExp(`\\b(sin|no)\\s+${k}`, "i").test(lower)));
    if (extraMatch && (esAdicion || lower.split(" ").length <= 3)) {
      // Los toppings van sobre una crepe/waffle, nunca sobre una bebida (jugo/agua/gaseosa).
      const targetItem = ultimoItemNoBebida(currentOrder);
      if (!targetItem) {
        await sendWhatsAppButtons(phone,
          `El ${extraMatch.nombre} va sobre una crepe 😊 Agrega primero una crepe y con gusto le sumo el topping.`,
          [{ id: "confirmar", title: "✅ Confirmar" }, { id: "agregar_mas", title: "➕ Agregar" }, { id: "eliminar", title: "🗑️ Quitar" }]
        );
        return res.sendStatus(200);
      }
      targetItem.extras = targetItem.extras || [];
      const yaExiste = targetItem.extras.find((e: any) => e.nombre === extraMatch.nombre);
      if (!yaExiste) {
        targetItem.extras.push({ nombre: extraMatch.nombre, precio: extraMatch.precio, cantidad: 1 });
      }
      await sendWhatsAppButtons(phone,
        `Agregado ✅ ${extraMatch.nombre} a tu ${targetItem.producto} (+$${extraMatch.precio.toLocaleString("es-CO")})\n\n¿Algo más?`,
        [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
      );
      return res.sendStatus(200);
    }
  }

  // 3. Texto largo (≥4 palabras) → guardar como observación general (nunca una pregunta)
  const palabrasFallback = text.trim().split(/\s+/);
  if (palabrasFallback.length >= 4 && currentOrder.items.length > 0 && !isQuestion(text)) {
    const obsActual = currentOrder.observacionesGenerales;
    currentOrder.observacionesGenerales = obsActual
      ? `${obsActual}. ${text.trim()}`
      : text.trim();
    await sendWhatsAppButtons(phone,
      `Anotado ✅ "${text.trim()}"\n\n¿Algo más?`,
      [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
    );
    return res.sendStatus(200);
  }

  // 4. Cómo pedir
  if (lower.includes("como pedir") || lower.includes("cómo pedir")) {
    replyMessage =
      "Claro 😊\n\n" +
      "Puedes escribir tu pedido así:\n" +
      "• 1 Hawaiana\n" +
      "• 1 París sin queso\n" +
      "• 2 Ranchera\n\n" +
      "Por ahora te recomiendo agregar un producto por mensaje para que salga perfecto.\n\n" +
      "Si necesitas hablar con un asesor puedes escribirnos al 📱 315 191 3928";
    await sendWhatsAppMessage(phone, replyMessage);
    return res.sendStatus(200);
  }

  // 5. Solicitud genérica de crepe ("otra", "una más", "lo mismo", "crepe"/"creps"/typos, etc.)
  const SOLICITUD_GENERICA_PATTERNS = ["otra", "otro", "una mas", "uno mas", "un mas", "una más", "uno más", "un más", "lo mismo", "igual", "quiero otra", "quiero otro", "quiero mas", "quiero más"];
  const esPalabraCrepeGenerica = /^(crepe|creps?|creeps?|chepes?|creppes?)s?$/.test(lower.trim());
  const esGenerico = esPalabraCrepeGenerica || SOLICITUD_GENERICA_PATTERNS.some(p => lower === p || lower.includes(p));
  if (esGenerico) {
    await sendWhatsAppMessage(phone,
      "¿Qué crepe deseas agregar? 😊\n\nEj: Hawaiana, Ranchera, París, Pollo y Champiñones, Especial...\n\n" +
      "O si prefieres, aquí puedes ver toda la carta: " + cartaLink(customer)
    );
    return res.sendStatus(200);
  }

  // 6. Último recurso — probar Gemini como fallback conversacional
  if (tipoMensaje === "text" && !SKIP_AI_KEYWORDS.has(lower) && aiClassification === null) {
    try {
      const currentItemsFB = currentOrder?.items.map((i: any) => ({
        producto: i.producto, precio: i.precio, variante: i.variante,
        cantidad: i.cantidad, extras: (i.extras || []).map((e: any) => e.nombre)
      })) || [];
      const geminiFB = await classifyWithAI(text, currentItemsFB, currentOrder?.step || "");
      if (geminiFB?.intent === "pregunta" && geminiFB.respuesta) {
        await sendWhatsAppMessage(phone, geminiFB.respuesta);
        return res.sendStatus(200);
      }
    } catch (e) { console.error("❌ Error Gemini fallback:", e); }
  }
  if (currentOrder?.step === "armando_pedido") {
    const quierePedirPorAca =
      lower.includes("por aca") || lower.includes("por acá") ||
      lower.includes("por aqui") || lower.includes("por aquí") ||
      lower.includes("puedo hacerlo") || lower.includes("puedo pedirlo") ||
      lower.includes("puedo ordenar") || lower.includes("puedo pedir");
    if (quierePedirPorAca) {
      await sendWhatsAppMessage(phone,
        "¡Claro que sí! 😊 Puedes hacer tu pedido aquí mismo.\n\n" +
        "Escríbeme qué deseas pedir así:\n" +
        "• 1 Hawaiana\n" +
        "• 2 Ranchera\n" +
        "• 1 Especial"
      );
      return res.sendStatus(200);
    }
    currentOrder.armandoFallbacks = (currentOrder.armandoFallbacks || 0) + 1;
    if (currentOrder.armandoFallbacks >= 3) {
      currentOrder.armandoFallbacks = 0;
      updateOrderStep(phone, "esperando_asesor");
      currentOrder = getOrder(phone)!;
      const nombreAsesor = currentOrder.nombre || customer?.name || phone;
      const msgReenvio = `💬 CLIENTE SIN ENTENDER\n\n👤 ${nombreAsesor}\n📞 ${phone}\n💬 "${text}"`;
      try { await sendWhatsAppMessage("573151913928", msgReenvio); } catch(e) {}
      await sendWhatsAppMessage(phone,
        "Te comunico con un asesor 😊 En breve alguien te ayudará.\n\nO llámanos directamente:\n📞 La Villa: 606 341 3020 | Circunvalar: 606 345 0257"
      );
      return res.sendStatus(200);
    }
  }
  replyMessage =
    "No logré entender bien tu pedido 😅\n\n" +
    "Puedes escribirlo así:\n" +
    "• 1 Hawaiana\n" +
    "• 2 Ranchera\n" +
    "• 1 Especial\n\n" +
    "O escribe ayuda 😊";
  await sendWhatsAppMessage(phone, replyMessage);
  return res.sendStatus(200);
}

if (
  !sesionActiva &&
  currentOrder?.step === "confirmado" &&
  (
    lower.includes("hola") ||
    lower.includes("buenas") ||
    lower.includes("buenos dias") ||
    lower.includes("buena tarde") ||
    lower.includes("buen dia") ||
    lower.includes("buenas tardes") ||
    lower.includes("buenas noches") ||
    lower.includes("quiero pedir") ||
    lower.includes("nuevo pedido")
  )
) {
  const confirmedAt = currentOrder.confirmedAt ? new Date(currentOrder.confirmedAt).getTime() : currentOrder.lastInteraction;
  const twoHoursMs = 2 * 60 * 60 * 1000;
  if (Date.now() - confirmedAt < twoHoursMs) {
    const nombreConf = currentOrder.nombre || customer?.name || "";
    await sendWhatsAppButtons(phone,
      `Hola de nuevo${nombreConf ? " " + nombreConf : ""} 😊 Tu pedido está en proceso 🔥\n\n¿Deseas hacer algo más?`,
      [
        { id: "nuevo_pedido_conf", title: "Nuevo pedido 🥞" },
        { id: "hablar_asesor_conf", title: "Hablar con asesor 💬" }
      ]
    );
    return res.sendStatus(200);
  }

  createOrUpdateOrder(phone, []);
  updateOrderStep(phone, "esperando_menu_principal");
  currentOrder = getOrder(phone)!;

  if (tieneUltimoPedido) {
await sendWhatsAppButtons(phone,
   MSG_BIENVENIDA_RECURRENTE(customer?.name?.trim() || undefined) + CREBOT_SUFFIX,
  [
    { id: "a", title: "Pedido anterior 🔄" },
    { id: "b", title: "Pedir algo nuevo 🥞" },
    { id: "3", title: "Otros 💬" }
  ]
);
return res.sendStatus(200);
  } else {
   await sendWhatsAppButtons(phone,
  MSG_BIENVENIDA_NUEVO + CREBOT_SUFFIX,
  [
    { id: "1", title: "Hacer un pedido" },
    { id: "2", title: "Ver menú" },
    { id: "3", title: "Otros" }
  ]
);
return res.sendStatus(200);
      }
  }

  console.log("==== DEBUG PARSER ====");
  console.log("TEXT:", text);
  console.log("LOWER:", lower);
  console.log("STEP:", currentOrder?.step);
  console.log("PARSED ITEMS:", JSON.stringify(parsedItems, null, 2));
  console.log("AMBIGUOUS CHOICE:", JSON.stringify(parseResult.ambiguousChoice, null, 2));
  console.log("======================");
  console.log("PHONE ID:", process.env.WHATSAPP_PHONE_NUMBER_ID);
  console.log("TOKEN:", process.env.WHATSAPP_TOKEN?.slice(0, 10));

  if (parseResult.ambiguousChoice && currentOrder?.step !== "esperando_aclaracion_producto") {
    // Si estaba eligiendo variante de una bebida y ahora pide otro producto, abandonar la pendiente
    // (no dejarla colgada para que reaparezca y trabe el cierre)
    if (currentOrder?.step === "esperando_variante_producto") {
      currentOrder.pendingProduct = undefined;
      currentOrder.itemsPendientes = undefined;
    }
    // Agregar los ítems no-ambiguos al carrito antes de pedir la aclaración
    if (parsedItems.length > 0) {
      createOrUpdateOrder(phone, parsedItems);
    }
    const cantOriginalParser = extractCantidad(text);
    setPendingClarification(phone, parseResult.ambiguousChoice.opciones, cantOriginalParser, text);
    updateOrderStep(phone, "esperando_aclaracion_producto");
    currentOrder = getOrder(phone)!;

    console.log("STEP DESPUÉS DE AMBIGÜEDAD:", currentOrder?.step);
    console.log("ACLARACIÓN GUARDADA:", currentOrder?.aclaracionPendiente);

  replyMessage =
  "¿Te refieres a:\n\n" +
  parseResult.ambiguousChoice.opciones
    .map((op: any, i: number) => `${i + 1}. ${op.nombre}`)
    .join("\n") +
  "\n\nRespóndeme con el número 😊";

    await sendWhatsAppMessage(phone, replyMessage);
    return res.sendStatus(200);
  }

// Safety net: si hay pedido activo con items, nunca mostrar menú de bienvenida
if (currentOrder && currentOrder.items.length > 0 &&
  (currentOrder.step === "esperando_menu_principal" || currentOrder.step === "esperando_menu_nuevo")
) {
  const resumenSN = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
  updateOrderStep(phone, "post_agregar_producto");
  currentOrder = getOrder(phone)!;
  await sendWhatsAppButtons(phone,
    "Tu pedido hasta ahora:\n\n" + resumenSN + "\n\n¿Qué deseas hacer?",
    [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
  );
  return res.sendStatus(200);
}

if (!currentOrder) {
  if (lower === "2" || lower.includes("menu") || lower.includes("menú") || lower.includes("ver menu") || lower.includes("carta")) {
    await sendWhatsAppButtons(phone,
      "Aquí puedes ver nuestro menú completo 📋\n\nhttps://menu.tecmenu.com\n\n¿Deseas hacer un pedido?",
      [
        { id: "1", title: "Sí, hacer un pedido" },
        { id: "3", title: "Otros" }
      ]
    );
    return res.sendStatus(200);
  }
  if (lower === "1" || lower.includes("pedido") || lower.includes("pedir") || lower.includes("hacer un pedido")) {
    createOrUpdateOrder(phone, []);
    updateOrderStep(phone, "esperando_tipo_entrega");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      "¿Cómo deseas recibir tu pedido?",
      [
        { id: "domicilio", title: "Domicilio 🚚" },
        { id: "recoger", title: "Recoger en tienda 🏪" }
      ]
    );
    return res.sendStatus(200);
  }
  // Palabra de comando que solo tiene sentido con un pedido activo (sobra de un flujo ya
  // cerrado/cancelado). No relanzar el saludo completo: respuesta corta con botones.
  const esComandoSuelto =
    /^(eliminar|quitar|retirar|confirmar|agregar|modificar|observaci[oó]n|vaciar|cambiar)( todo(s)?| m[aá]s)?$/
      .test(lower.trim());
  if (esComandoSuelto) {
    await sendWhatsAppButtons(phone,
      "No tienes un pedido en curso ahora mismo 😊 ¿Deseas empezar uno?",
      [
        { id: "1", title: "Hacer un pedido 🥞" },
        { id: "2", title: "Ver menú 📋" }
      ]
    );
    return res.sendStatus(200);
  }
  createOrUpdateOrder(phone, []);
  updateOrderStep(phone, "esperando_menu_principal");
  currentOrder = getOrder(phone)!;
  if (tieneUltimoPedido) {
    const bodyMsg = MSG_BIENVENIDA_RECURRENTE(customer?.name?.trim() || undefined) + CREBOT_SUFFIX;
    await sendWhatsAppButtons(phone,
      bodyMsg,
      [
       { id: "a", title: "Pedido anterior 🔄" },
       { id: "b", title: "Pedir algo nuevo 🥞" },
       { id: "3", title: "Otros 💬" }
      ]
    );
    return res.sendStatus(200);
  } else {
    await sendWhatsAppButtons(phone,
      MSG_BIENVENIDA_NUEVO + CREBOT_SUFFIX,
      [
        { id: "1", title: "Hacer un pedido 🥞" },
        { id: "2", title: "Ver menu 📋" },
        { id: "3", title: "Otros 💬" }
      ]
    );
    return res.sendStatus(200);
  }
}

if (currentOrder?.step === "esperando_aclaracion_producto") {
  const opciones = currentOrder.aclaracionPendiente?.opciones || [];

  let seleccion: { nombre: string; productoId: string } | undefined;
  let cantidadSeleccion = currentOrder.aclaracionPendiente?.cantidad ?? 1;

  // Primero: detectar "2 rancheras mixtas" → cantidad=2 + nombre de producto
  // Evita que "2" se interprete como índice de opción cuando hay nombre después
  const cantNombreMatch = lower.match(/^(\d+)\s+(.+)/);
  if (cantNombreMatch) {
    const posNombre = normalizeText(cantNombreMatch[2]);
    const opByName = opciones.find((op: any) => {
      const opNorm = normalizeText(op.nombre);
      return opNorm.includes(posNombre) || posNombre.includes(opNorm) ||
        posNombre.split(/\s+/).some((w: string) => w.length >= 3 && opNorm.includes(w));
    });
    if (opByName) {
      seleccion = opByName;
      cantidadSeleccion = parseInt(cantNombreMatch[1]);
    }
  }

  // Si no se resolvió por "cantidad + nombre", intentar por número índice o nombre parcial
  if (!seleccion) {
    const numSeleccion = parseInt(lower) - 1;
    if (!isNaN(numSeleccion) && numSeleccion >= 0 && numSeleccion < opciones.length) {
      seleccion = opciones[numSeleccion];
    } else {
      const lowerNorm = normalizeText(lower);
      seleccion = opciones.find((op: any) => {
        const opNorm = normalizeText(op.nombre);
        return opNorm.includes(lowerNorm) ||
          lowerNorm.split(/\s+/).some((w: string) => w.length >= 3 && opNorm.includes(w));
      });
    }
  }

  if (seleccion) {
    const allProducts = menu.categorias.flatMap((c: any) => c.productos);
    const product = allProducts.find((p: any) => p.id === seleccion!.productoId);

    if (product) {
      const textoOriginalAclaracion = currentOrder.aclaracionPendiente?.textoOriginal;
      clearPendingClarification(phone);

      if (product.variantes && product.variantes.length > 0) {
        currentOrder.pendingProduct = { id: product.id, nombre: product.nombre, precio: product.precio };
        updateOrderStep(phone, "esperando_variante_producto");
        currentOrder = getOrder(phone)!;

        const botonesVariantes = product.variantes.slice(0, 3).map((v: any) => ({
          id: `variante_${v.id}`,
          title: `${v.nombre} $${v.precio.toLocaleString("es-CO")}`
        }));

        await sendWhatsAppButtons(phone,
          `¿Cómo lo deseas?\n\n${product.nombre}`,
          botonesVariantes
        );
        return res.sendStatus(200);
      }

      // Recuperar cantidad/extras/observaciones del mensaje original que disparó la ambigüedad
      // (ej. "2 rancheras ambas con adición de queso americano"), que se habían perdido al
      // resolver la aclaración con extras: [] fijo.
      let extrasAclaracion: any[] = [];
      let obsAclaracion: string | undefined;
      if (textoOriginalAclaracion) {
        const extraProductsAcl = ((menu.categorias as any[]).find((c: any) => c.id === "extras")?.productos) || [];
        extrasAclaracion = extractExtrasFromFragment(textoOriginalAclaracion, extraProductsAcl, product);
        obsAclaracion = extractObservaciones(textoOriginalAclaracion.toLowerCase()) || undefined;
      }

      createOrUpdateOrder(phone, [
        {
          producto: product.nombre,
          cantidad: cantidadSeleccion,
          precio: product.precio,
          extras: extrasAclaracion,
          observaciones: obsAclaracion
        }
      ]);

      updateOrderStep(phone, "post_agregar_producto");
      currentOrder = getOrder(phone)!;

      const resumen = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");

      await sendWhatsAppButtons(phone,
        "Perfecto 👌\n\nEstoy registrando:\n\n" + resumen + "\n\n¿Qué deseas hacer?",
        [
          { id: "confirmar",   title: "✅ Confirmar" },
          { id: "eliminar",    title: "🗑️ Quitar" },
          { id: "4",           title: "📝 Observación" }
        ]
      );
      return res.sendStatus(200);
    } else {
      // Producto no encontrado — verificar si es una observación o modificador
      const esObsAclaracion = /^(sin|con|extra|poco|bien|deslechada|picante|sin cebolla|sin queso|sin salsa)\b/i.test(lower) ||
        /\b(sin|con extra|poco|bien cremada|deslechada)\b/i.test(lower);
      if (esObsAclaracion && currentOrder.items.length > 0) {
        // Guardar como observación del último ítem y confirmar
        const lastItem = currentOrder.items[currentOrder.items.length - 1];
        lastItem.observaciones = lastItem.observaciones
          ? `${lastItem.observaciones}, ${text.trim()}`
          : text.trim();
        clearPendingClarification(phone);
        updateOrderStep(phone, "post_agregar_producto");
        currentOrder = getOrder(phone)!;
        const resumenObs = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
        await sendWhatsAppButtons(phone,
          `Anotado ✅ "${text.trim()}"\n\n${resumenObs}\n\n¿Qué deseas hacer?`,
          [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
        );
      } else {
        await sendWhatsAppMessage(phone,
          `No pude encontrar esa opción 😊 Por favor elige:\n\n` +
          opciones.map((op: any, i: number) => `${i + 1}. ${op.nombre}`).join("\n")
        );
      }
      return res.sendStatus(200);
    }
  } else {
    await sendWhatsAppMessage(phone,
      `Por favor respóndeme con el número o el nombre del producto:\n\n` +
      opciones.map((op: any, i: number) => `${i + 1}. ${op.nombre}`).join("\n")
    );
    return res.sendStatus(200);
  }

} else if (currentOrder?.step === "esperando_variante_producto") {
  const pending = currentOrder.pendingProduct;

  if (!pending) {
    updateOrderStep(phone, "armando_pedido");
    replyMessage = "Ocurrió un error. ¿Qué deseas pedir?";
  } else {
    const allProducts = (menu.categorias as any[]).reduce((acc: any[], c: any) => acc.concat(c.productos), []);
    const product = allProducts.find((p: any) => p.id === pending.id);
    const variantes: any[] = product?.variantes || [];

    // Si llega un saludo → cliente quiere empezar de nuevo, borrar pendiente
    const esGreetingVariante =
      lower === "hola" || lower === "hi" || lower === "buenas" ||
      lower.startsWith("hola ") || lower.startsWith("buenas ") ||
      lower.includes("buen dia") || lower.includes("buen día");
    if (esGreetingVariante) {
      currentOrder.pendingProduct = undefined;
      currentOrder.itemsPendientes = undefined;
      updateOrderStep(phone, "armando_pedido");
      currentOrder = getOrder(phone)!;
      const resumenActualGV = currentOrder.items.length > 0
        ? currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n") + "\n\n¿Qué más deseas agregar?"
        : "¿Qué deseas pedir? 😊";
      await sendWhatsAppMessage(phone, resumenActualGV);
      return res.sendStatus(200);
    }

    // Buscar variante por id del botón o por texto
    let varianteElegida = variantes.find((v: any) => lower === `variante_${v.id}`);
    if (!varianteElegida) {
      varianteElegida = variantes.find((v: any) =>
        v.aliases?.some((a: string) => lower.includes(a)) ||
        lower.includes(v.nombre.toLowerCase())
      );
    }

    if (varianteElegida) {
      // Recuperar cantidad de la cola si existe, sino 1
      const cantidadVar = currentOrder.itemsPendientes?.find((i: any) => i.productoId === pending.id)?.cantidad ?? 1;
      createOrUpdateOrder(phone, [
        {
          producto: pending.nombre,
          cantidad: cantidadVar,
          precio: varianteElegida.precio,
          variante: varianteElegida.nombre,
          extras: []
        }
      ]);
      currentOrder.pendingProduct = undefined;
      // Sacar este item de la cola
      if (currentOrder.itemsPendientes) {
        const idx = currentOrder.itemsPendientes.findIndex((i: any) => i.productoId === pending.id);
        if (idx >= 0) currentOrder.itemsPendientes.splice(idx, 1);
      }

      // Preguntas post-variante (mexicana → jalapeños, dulces → queso)
      if (pending.id === "mexicana") {
        updateOrderStep(phone, "esperando_jalapenos");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppButtons(phone,
          `¿Deseas tu ${pending.nombre} con jalapeños o sin jalapeños?`,
          [{ id: "con_jalapenos", title: "Con jalapeños 🌶️" }, { id: "sin_jalapenos", title: "Sin jalapeños" }]
        );
        return res.sendStatus(200);
      }
      if (["nutella_crepe","chocolate_crepe","arequipe_crepe"].includes(pending.id)) {
        updateOrderStep(phone, "esperando_queso_dulce");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppButtons(phone,
          `¿Deseas tu ${pending.nombre} con queso o sin queso? 🧀`,
          [{ id: "con_queso_dulce", title: "Con queso 🧀" }, { id: "sin_queso_dulce", title: "Sin queso" }]
        );
        return res.sendStatus(200);
      }
      if (pending.id === "coca_cola") {
        updateOrderStep(phone, "esperando_sabor_cocacola");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppButtons(phone,
          `¿Qué sabor de ${pending.nombre} deseas?`,
          [{ id: "cocacola_original", title: "Original" }, { id: "cocacola_cero", title: "Cero" }]
        );
        return res.sendStatus(200);
      }

      // Si quedan items en la cola que necesitan variante → preguntar el siguiente
      if (currentOrder.itemsPendientes && currentOrder.itemsPendientes.length > 0) {
        const nextPendingId = currentOrder.itemsPendientes[0].productoId;
        const allProductsQ = (menu.categorias as any[]).reduce((acc: any[], c: any) => acc.concat(c.productos), []);
        const nextProd = allProductsQ.find((p: any) => p.id === nextPendingId);
        if (nextProd && nextProd.variantes?.length > 0) {
          currentOrder.pendingProduct = { id: nextProd.id, nombre: nextProd.nombre, precio: nextProd.precio };
          updateOrderStep(phone, "esperando_variante_producto");
          currentOrder = getOrder(phone)!;
          const nextBotones = nextProd.variantes.slice(0, 3).map((v: any) => ({
            id: `variante_${v.id}`,
            title: `${v.nombre} $${v.precio.toLocaleString("es-CO")}`
          }));
          let nextPregunta = `¿Cómo deseas tu ${nextProd.nombre}?`;
          if (nextProd.id === "malteada") nextPregunta = `¿Qué sabor de malteada deseas?`;
          else if (nextProd.id === "limonada") nextPregunta = `¿Qué limonada deseas?`;
          else if (nextProd.id === "vegetariana") nextPregunta = `¿Qué salsa deseas para tu ${nextProd.nombre}?\n\n⚠️ La salsa bechamel contiene caldo de pollo.`;
          await sendWhatsAppButtons(phone, nextPregunta, nextBotones);
          return res.sendStatus(200);
        }
      }

      // Cola vacía — flujo normal
      currentOrder.itemsPendientes = undefined;
      updateOrderStep(phone, "post_agregar_producto");
      currentOrder = getOrder(phone)!;

      const resumen = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");

      await sendWhatsAppButtons(phone,
        "Perfecto 👌\n\nEstoy registrando:\n\n" + resumen + "\n\n¿Qué deseas hacer?",
        [
          { id: "confirmar",   title: "✅ Confirmar" },
          { id: "eliminar",    title: "🗑️ Quitar" },
          { id: "4",           title: "📝 Observación" }
        ]
      );
      return res.sendStatus(200);
    } else {
      // El cliente cancela/omite este producto, o nombra otro → salir del paso (no quedar atascado)
      const esCancelarVar = ["no","noo","nou","ninguno","ninguna","nada","cancelar"].includes(lower) ||
        lower.includes("no quiero") || lower.includes("asi no") || lower.includes("mejor no") ||
        lower.includes("cancela") || lower.includes("quita");
      const nombraOtroProducto = parseOrder(text).items.length > 0;
      if (esCancelarVar || nombraOtroProducto) {
        currentOrder.pendingProduct = undefined;
        currentOrder.itemsPendientes = undefined;
        updateOrderStep(phone, "post_agregar_producto");
        currentOrder = getOrder(phone)!;
        const resumenC = currentOrder.items.map((i: any) => formatLineaItem(i, true)).join("\n") || "(sin productos aún)";
        await sendWhatsAppButtons(phone,
          `Listo 👍\n\nTu pedido va así:\n${resumenC}\n\n¿Qué deseas hacer?`,
          [{ id: "confirmar", title: "✅ Confirmar" }, { id: "agregar_mas", title: "➕ Agregar" }, { id: "eliminar", title: "🗑️ Quitar" }]
        );
        return res.sendStatus(200);
      }
      // ¿El cliente escribió una dirección? → guardarla y salir del loop (no perderla)
      const pareceDireccion = /\d/.test(text) &&
        /\b(calle|carrera|cra|cll|av|avenida|diagonal|transversal|manzana|mz|barrio|conjunto|torre|apto|apartamento|apartaestudio|casa|bloque|etapa|urbanizacion|urbanización|km|autopista|variante|circular)\b/i.test(text);
      if (pareceDireccion) {
        if (currentOrder.tipoEntrega === "domicilio") updateOrderAddress(phone, text.trim());
        const nombrePend = pending.nombre;
        currentOrder.pendingProduct = undefined;
        currentOrder.itemsPendientes = undefined;
        updateOrderStep(phone, "post_agregar_producto");
        currentOrder = getOrder(phone)!;
        const resumenEsc = currentOrder.items.map((i: any) => formatLineaItem(i, true)).join("\n");
        await sendWhatsAppButtons(phone,
          `📍 Anoté tu dirección. No alcancé a registrar el sabor de tu ${nombrePend}, así que la dejé por fuera 🙏\n\nTu pedido va así:\n${resumenEsc}\n\n¿Qué deseas hacer?`,
          [
            { id: "confirmar",   title: "✅ Confirmar" },
            { id: "agregar_mas", title: "➕ Agregar" },
            { id: "eliminar",    title: "🗑️ Quitar" }
          ]
        );
        return res.sendStatus(200);
      }
      // Si es una observación (texto con letras) → guardarla como nota para no perderla, y re-preguntar
      if (/[a-záéíóúñ]/i.test(text) && text.trim().length > 3) {
        updateOrderGeneralNotes(phone, text.trim());
      }
      const botonesVariantes = variantes.slice(0, 3).map((v: any) => ({
        id: `variante_${v.id}`,
        title: `${v.nombre} $${v.precio.toLocaleString("es-CO")}`
      }));
      await sendWhatsAppButtons(phone,
        `¿Cómo lo deseas?\n\n${pending.nombre}`,
        botonesVariantes
      );
      return res.sendStatus(200);
    }
  }

} else if (currentOrder?.step === "esperando_menu_principal") {

  if (tieneUltimoPedido) {

    if (
      lower === "a" ||
      lower.includes("lo mismo") ||
      lower.includes("igual") ||
      lower.includes("el mismo")
    ) {

      if (customer!.last_order) {
        const order = getOrder(phone)!;
        order.items = customer.last_order;
        order.direccion = customer.last_address;
        order.nombre = customer.name;
        updateOrderName(phone, customer.name || "");
          if (customer.last_sucursal) {
  order.sucursal = customer.last_sucursal;
}
        updateOrderStep(phone, "esperando_tipo_entrega_repetido");
        currentOrder = getOrder(phone)!;

        const resumen = order.items.map((item: any) => formatLineaItem(item)).join("\n");

        const observacionGeneralTexto = getObservacionGeneralTexto(order);

        await sendWhatsAppButtons(phone,
          "🔥 Perfecto, estoy repitiendo tu último pedido\n\nTu pedido es:\n" + resumen + observacionGeneralTexto + "\n\n¿Cómo deseas recibirlo hoy?",
          [
            { id: "a", title: "Recoger en tienda 🏪" },
            { id: "b", title: "Domicilio 🚚" }
          ]
        );
        return res.sendStatus(200);

      } else {
        updateOrderStep(phone, "esperando_tipo_entrega");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppButtons(phone,
          "No encontré un pedido anterior 😊\n\n¿Cómo deseas recibir tu pedido?",
          [
            { id: "domicilio", title: "Domicilio 🚚" },
            { id: "recoger", title: "Recoger en tienda 🏪" }
          ]
        );
        return res.sendStatus(200);
      }

   } else if (
      lower === "b" ||
      lower === "confirmar" ||
      lower.includes("nuevo") ||
      lower.includes("diferente") ||
      lower.includes("otra cosa")
    ) {
      updateOrderStep(phone, "esperando_tipo_entrega");
      currentOrder = getOrder(phone)!;
      // Limpiar carrito anterior para empezar pedido nuevo
      limpiarCamposPedido(currentOrder);

      await sendWhatsAppButtons(phone,
        "¿Como deseas recibir tu pedido?",
        [
          { id: "domicilio", title: "Domicilio" },
          { id: "recoger", title: "Recoger en tienda" }
        ]
      );
      return res.sendStatus(200);
  } else if (lower === "3" || lower.includes("otros") || lower.includes("ayuda") || lower.includes("pqr")) {
      updateOrderStep(phone, "esperando_ayuda");
      currentOrder = getOrder(phone)!;
      replyMessage = "Con gusto te ayudo 😊\n\nCuéntame en qué puedo ayudarte.\n\nSi necesitas hablar con un asesor puedes escribirnos al 📱 *315 191 3928*\n\no llamar directamente a una de nuestras sedes:\n📞 La Villa: *606 341 3020*\n📞 Circunvalar: *606 345 0257*";
  } else {
      // Guard: sesión activa con items → re-mostrar resumen en vez de bienvenida
      if (sesionActiva) {
        const resumenGuard = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
        updateOrderStep(phone, "post_agregar_producto");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppButtons(phone,
          "Tienes un pedido en proceso 😊\n\n" + resumenGuard + "\n\n¿Qué deseas hacer?",
          [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
        );
        return res.sendStatus(200);
      }
      if (tieneUltimoPedido) {
        await sendWhatsAppButtons(phone,
          "¿Qué deseas hacer?",
          [
            { id: "a", title: "Pedido anterior 🔄" },
            { id: "b", title: "Pedir algo nuevo 🥞" },
            { id: "3", title: "Otros 💬" }
          ]
        );
      } else {
        await sendWhatsAppButtons(phone,
          "¿Qué deseas hacer?",
          [
            { id: "1", title: "Hacer un pedido 🥞" },
            { id: "2", title: "Ver menu 📋" },
            { id: "3", title: "Otros 💬" }
          ]
        );
      }
      return res.sendStatus(200);
    }
  } else if (lower === "1" || lower.includes("pedido") || lower.includes("pedir") ||
    lower.includes("domicilio") || lower.includes("recoger") || lower.includes("para llevar")) {
  updateOrderStep(phone, "esperando_tipo_entrega");
  currentOrder = getOrder(phone)!;

  await sendWhatsAppButtons(phone,
    "¿Cómo deseas recibir tu pedido?",
    [
      { id: "domicilio", title: "Domicilio 🚚" },
      { id: "recoger", title: "Recoger en tienda 🏪" }
    ]
  );
  return res.sendStatus(200);

} else if (lower === "2" || lower.includes("menu") || lower.includes("menú") || lower.includes("carta")) {
  await sendWhatsAppButtons(phone,
    "Aquí puedes ver nuestro menú completo 📋\n\nhttps://menu.tecmenu.com\n\n¿Deseas hacer un pedido?",
    [
      { id: "1", title: "Hacer un pedido 🥞" },
      { id: "3", title: "Otros 💬" }
    ]
  );
  return res.sendStatus(200);

} else if (lower === "3" || lower.includes("otros") || lower.includes("ayuda") || lower.includes("pqr")) {
  updateOrderStep(phone, "esperando_ayuda");
  currentOrder = getOrder(phone)!;
  replyMessage =
    "Con gusto te ayudo 😊\n\nCuéntame en qué puedo ayudarte.\n\nSi necesitas hablar con un asesor puedes escribirnos al 📱 *315 191 3928*\n\no llamar directamente a una de nuestras sedes:\n📞 La Villa: *606 341 3020*\n📞 Circunvalar: *606 345 0257*";

} else {
  // Intentar parsear el texto como producto antes de mostrar botones
  const parseMenuPrincipal = parseOrder(lower);
  if (parseMenuPrincipal.items.length > 0 && !parseMenuPrincipal.ambiguousChoice) {
    createOrUpdateOrder(phone, parseMenuPrincipal.items);
    if (customer?.name && !getOrder(phone)?.nombre) updateOrderName(phone, customer.name);
    updateOrderStep(phone, "esperando_tipo_entrega");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone, "Perfecto 😊 ¿Cómo deseas recibir tu pedido?", [
      { id: "domicilio", title: "Domicilio 🛵" },
      { id: "recoger",   title: "Recoger en tienda 🏪" }
    ]);
    return res.sendStatus(200);
  }
  await sendWhatsAppButtons(phone,
    "¿Qué deseas hacer?",
    [
      { id: "1", title: "Hacer un pedido 🥞" },
      { id: "2", title: "Ver menú 📋" },
      { id: "3", title: "Otros 💬" }
    ]
  );
  return res.sendStatus(200);
}

} else if (currentOrder?.step === "esperando_sucursal_holaclick") {
  if (lower === "la_villa" || lower === "a" || lower.includes("villa")) {
    currentOrder.sucursal = "la_villa";
  } else if (lower === "circunvalar" || lower === "b" || lower.includes("circunvalar")) {
    currentOrder.sucursal = "circunvalar";
  } else if (!currentOrder.sucursal) {
    // Solo preguntar de nuevo si no se tiene sucursal guardada
    const msgHCSuc = currentOrder.tipoEntrega === "recoger"
      ? "¿En qué sucursal vas a recoger?"
      : "¿Desde qué sucursal deseas tu domicilio?";
    await sendWhatsAppButtons(phone,
      msgHCSuc,
      [
        { id: "la_villa", title: "La Villa 🏪" },
        { id: "circunvalar", title: "Av. Circunvalar 🏪" }
      ]
    );
    return res.sendStatus(200);
  }
  // Si ya había sucursal guardada, la usamos sin preguntar
  const orderHCSuc = getOrder(phone)!;
  const hcParsedSuc = parseOlaClickText(orderHCSuc.holaclick_order || "");

  // Calcular domicilio: por coordenadas GPS si vienen, si no geocodificando la dirección de texto
  if (orderHCSuc.tipoEntrega === "domicilio") {
    const addrCalcSuc = orderHCSuc.locationCoords
      ? `${orderHCSuc.locationCoords.latitude},${orderHCSuc.locationCoords.longitude}`
      : (orderHCSuc.direccion || hcParsedSuc.direccion || "").split("—")[0].trim();
    if (addrCalcSuc && addrCalcSuc.length >= 5) {
      try {
        const calculo = await calcularDomicilio(addrCalcSuc, orderHCSuc.sucursal || "la_villa", hcParsedSuc.totalAPagar);
        orderHCSuc.valorDomicilio = calculo.valorDomicilio;
        orderHCSuc.distanciaKm = calculo.distanciaKm;
        orderHCSuc.domicilioTexto = calculo.descripcion;
      } catch (e) {
        console.error("❌ Error calculando domicilio HC sucursal:", e);
        orderHCSuc.valorDomicilio = 4500;
      }
    } else {
      orderHCSuc.valorDomicilio = 4500; // sin dirección utilizable → tarifa base
    }
  }

  const subtotalSuc = hcParsedSuc.totalAPagar - (hcParsedSuc.entrega ?? 0);
  const domicilioSuc = orderHCSuc.valorDomicilio ?? 0;
  const totalSuc = subtotalSuc + domicilioSuc;
  const hcItemsListSuc = hcParsedSuc.items.map(i => {
    const extrasTexto = i.extras.filter(e => e.nombre).map(e =>
      `+${e.nombre}${e.precio > 0 ? ` $${e.precio.toLocaleString("es-CO")}` : ""}`
    ).join(", ");
    return `• ${i.producto} ×${i.cantidad} — $${i.precio.toLocaleString("es-CO")}` +
      (extrasTexto ? `\n  ${extrasTexto}` : "") +
      (i.observaciones ? `\n  📝 ${i.observaciones}` : "");
  }).join("\n");

  const bodyPagoSuc =
    "Gracias por tu pedido en OlaClick ✅\n\n" +
    (hcItemsListSuc ? `🧾 Tu pedido:\n${hcItemsListSuc}\n\n` : "") +
    `💰 Subtotal: $${subtotalSuc.toLocaleString("es-CO")}\n` +
    (orderHCSuc.tipoEntrega === "domicilio"
      ? `🛵 Domicilio: $${domicilioSuc.toLocaleString("es-CO")}` +
        (orderHCSuc.domicilioTexto ? ` (${orderHCSuc.domicilioTexto})` : "") + "\n"
      : "") +
    `💵 Total: $${totalSuc.toLocaleString("es-CO")}\n\n` +
    "¿Cómo deseas pagar?";

  updateOrderStep(phone, "esperando_pago_holaclick");
  await sendWhatsAppButtons(phone, bodyPagoSuc, [
    { id: "efectivo", title: "Efectivo 💵" },
    { id: "nequi", title: "Nequi/Daviplata 📱" },
    { id: "bancolombia", title: "Bancolombia/Llave🏦" }
  ]);
  return res.sendStatus(200);
} else if (currentOrder?.step === "esperando_pago_holaclick") {
  let formaPago = "";
  if (lower.includes("efectivo")) {
    formaPago = "efectivo";
  } else if (lower.includes("nequi") || lower.includes("daviplata")) {
    formaPago = "nequi/daviplata";
  } else if (lower.includes("bancolombia") || lower.includes("transferencia")) {
    formaPago = "bancolombia";
  }

  if (!formaPago) {
    const hcTotalHC = parseOlaClickText(currentOrder.holaclick_order || "").totalAPagar + (currentOrder.valorDomicilio ?? 0);
    const bodyPago2 = hcTotalHC > 0
      ? `El total de tu pedido es $${hcTotalHC.toLocaleString("es-CO")} 💰\n¿Cómo deseas pagar?`
      : "¿Cómo deseas pagar?";
    await sendWhatsAppButtons(phone, bodyPago2, [
      { id: "efectivo", title: "Efectivo 💵" },
      { id: "nequi", title: "Nequi/Daviplata 📱" },
      { id: "bancolombia", title: "Bancolombia/Llave🏦" }
    ]);
    return res.sendStatus(200);
  }

  updateOrderPayment(phone, formaPago);
  currentOrder = getOrder(phone)!;

  const hcTotalFinal = parseOlaClickText(currentOrder.holaclick_order || "").totalAPagar + (currentOrder.valorDomicilio ?? 0);
  const holaclickTotalTexto = hcTotalFinal > 0 ? `$${hcTotalFinal.toLocaleString("es-CO")}` : "";
  const sucursalTextoHC = currentOrder.sucursal === "la_villa" ? "La Villa" : "Av. Circunvalar";

  if (formaPago === "nequi/daviplata") {
    const nequiNum = currentOrder.sucursal === "circunvalar" ? "3205839477" : "3207218267";
    updateOrderStep(phone, "esperando_comprobante_holaclick");
    const msgNequi =
      "Perfecto 👌\n\n" +
      (holaclickTotalTexto ? `El total a pagar es: ${holaclickTotalTexto}\n\n` : "") +
      "Pago por Nequi/Daviplata:\n" +
      `📱 ${nequiNum}\n\n` +
      "Cuando realices el pago envíame el comprobante 📸";
    await sendWhatsAppButtons(phone, msgNequi, [{ id: "listo", title: "Listo, ya pagué ✅" }]);
    return res.sendStatus(200);
  } else if (formaPago === "bancolombia") {
    const bancoNum = currentOrder.sucursal === "circunvalar" ? "27000004514" : "27033825108";
    const bancoLlave = currentOrder.sucursal === "circunvalar" ? "0040652828" : "@niet661";
    updateOrderStep(phone, "esperando_comprobante_holaclick");
    replyMessage =
      "Perfecto 👌\n\n" +
      (holaclickTotalTexto ? `El total a pagar es: ${holaclickTotalTexto}\n\n` : "") +
      "Transferencia Bancolombia/Llave:\n" +
      "🏦 Cuenta de ahorros\n" +
      `💳 ${bancoNum}\n` +
      `🔑 Llave: ${bancoLlave}\n\n` +
      "Cuando realices el pago envíame el comprobante 📸";
  } else {
    // Efectivo → confirmar pedido directamente
    updateOrderStep(phone, "confirmado");
    clearTimeout(inactivityTimers.get(phone));
    inactivityTimers.delete(phone);
    currentOrder = getOrder(phone)!;
    currentOrder.confirmedAt = new Date().toISOString();

    const orderEfHC = getOrder(phone)!;
    const holaclickResumenEf = orderEfHC.holaclick_order || "";
    const hcParsedEf = parseOlaClickText(holaclickResumenEf);
    const domicilioEfHC = orderEfHC.valorDomicilio ?? 0;
    savePedido({
      phone, nombre: orderEfHC.nombre || customer?.name,
      direccion: hcParsedEf.direccion || orderEfHC.direccion || undefined,
      items: hcParsedEf.items,
      subtotal: hcParsedEf.totalAPagar,
      domicilio: domicilioEfHC,
      total: hcParsedEf.totalAPagar + domicilioEfHC,
      forma_pago: "efectivo", sucursal: orderEfHC.sucursal,
      tipo_entrega: orderEfHC.tipoEntrega, canal: "holaclick",
      holaclick_order: holaclickResumenEf, confirmed_at: orderEfHC.confirmedAt, estado: 'recibido'
    }).catch(e => console.error("❌ savePedido HC:", e));
    const hcItemsTextoEf = hcParsedEf.items.length > 0
      ? hcParsedEf.items.map(i =>
          `• ${i.producto} ×${i.cantidad} — $${i.precio.toLocaleString("es-CO")}` +
          (i.extras.filter(e => e.nombre).map(e => `\n  +${e.nombre}${e.precio > 0 ? " $" + e.precio.toLocaleString("es-CO") : ""}`).join("")) +
          (i.observaciones ? `\n  📝 ${i.observaciones}` : "")
        ).join("\n")
      : holaclickResumenEf;
    const hcPropinaTextoEf = hcParsedEf.propina > 0
      ? `\n💡 Propina: $${hcParsedEf.propina.toLocaleString("es-CO")}` : "";
    const resumenInternoEfHC =
      "🔥 PEDIDO HOLACLICK\n\n" +
      `👤 ${orderEfHC.nombre || customer?.name || "Cliente"}\n` +
      `📞 ${phone}\n` +
      (hcParsedEf.direccion ? `📍 ${hcParsedEf.direccion}\n` : "") +
      `\n📋 Productos:\n${hcItemsTextoEf}\n\n` +
      `🏬 Sucursal: ${sucursalTextoHC}\n` +
      `💳 Pago: Efectivo${hcPropinaTextoEf}`;

    const destinoEfHC = orderEfHC.sucursal === "circunvalar" ? "573217233342" : "573151913928";
    try { await sendWhatsAppMessage(destinoEfHC, resumenInternoEfHC); }
    catch (e) { console.error(`❌ ERROR enviando pedido holaclick efectivo a ${destinoEfHC}:`, e); }

    replyMessage =
      "¡Tu pedido fue confirmado! 🔥\n\n" +
      `🏬 Sucursal: ${sucursalTextoHC}\n` +
      `💳 Pago: Efectivo\n\n` +
      "Pronto estará listo 🥞";
  }

} else if (currentOrder?.step === "esperando_comprobante_holaclick") {

  const imageId = messageData.image?.id;

  if (imageId) {
    updateOrderStep(phone, "confirmado");
    clearTimeout(inactivityTimers.get(phone));
    inactivityTimers.delete(phone);
    currentOrder = getOrder(phone)!;
    currentOrder.confirmedAt = new Date().toISOString();

    const order = getOrder(phone)!;
    const holaclickResumen = order.holaclick_order || "";
    const sucursalTexto = order.sucursal === "la_villa" ? "La Villa" : "Av. Circunvalar";
    const hcParsedComp = parseOlaClickText(holaclickResumen);
    const domicilioComp = order.valorDomicilio ?? 0;
    savePedido({
      phone, nombre: order.nombre || customer?.name,
      direccion: hcParsedComp.direccion || order.direccion || undefined,
      items: hcParsedComp.items,
      subtotal: hcParsedComp.totalAPagar,
      domicilio: domicilioComp,
      total: hcParsedComp.totalAPagar + domicilioComp,
      forma_pago: order.formaPago, sucursal: order.sucursal,
      tipo_entrega: order.tipoEntrega, canal: "holaclick",
      holaclick_order: holaclickResumen, confirmed_at: order.confirmedAt, estado: 'recibido'
    }).catch(e => console.error("❌ savePedido HC:", e));
    const hcItemsTextoComp = hcParsedComp.items.length > 0
      ? hcParsedComp.items.map(i =>
          `• ${i.producto} ×${i.cantidad} — $${i.precio.toLocaleString("es-CO")}` +
          (i.extras.filter(e => e.nombre).map(e => `\n  +${e.nombre}${e.precio > 0 ? " $" + e.precio.toLocaleString("es-CO") : ""}`).join("")) +
          (i.observaciones ? `\n  📝 ${i.observaciones}` : "")
        ).join("\n")
      : holaclickResumen;
    const hcPropinaTextoComp = hcParsedComp.propina > 0
      ? `\n💡 Propina: $${hcParsedComp.propina.toLocaleString("es-CO")}` : "";
    const resumenHolaclick =
      "🔥 PEDIDO HOLACLICK\n\n" +
      `👤 ${order.nombre || customer?.name || "Cliente"}\n` +
      `📞 ${phone}\n` +
      (hcParsedComp.direccion ? `📍 ${hcParsedComp.direccion}\n` : "") +
      `\n📋 Productos:\n${hcItemsTextoComp}\n\n` +
      `🏬 Sucursal: ${sucursalTexto}\n` +
      `💳 Pago: ${order.formaPago || ""}${hcPropinaTextoComp}`;

    const DESTINOS_HOLACLICK = order.sucursal === "circunvalar"
      ? ["573217233342", "573187105601"]
      : ["573151913928", "573207218267"];

    for (const destino of DESTINOS_HOLACLICK) {
      try {
        await sendWhatsAppMessage(destino, resumenHolaclick);
        await sendWhatsAppImageById(destino, imageId);
      } catch (e) { console.error(`❌ ERROR reenviando comprobante holaclick a ${destino}:`, e); }
    }

    replyMessage = "Gracias, comprobante recibido ✅ Tu pedido está en proceso 🔥";
  } else {
    // Igual que en esperando_comprobante: re-escribir el mismo método no debe resetear el flujo.
    const metodoActualHC = (getOrder(phone)!.formaPago || "");
    const cambioIntentHC =
      lower.includes("cambiar") || lower.includes("cambio de pago") ||
      lower.includes("otro metodo") || lower.includes("otro método") || lower.includes("otra forma");
    const pideNequiHC = lower.includes("nequi") || lower.includes("daviplata");
    const pideBancoHC = lower.includes("bancolombia") || lower.includes("transferencia");
    const pideDistintoHC = lower.includes("efectivo") ||
      (pideNequiHC && !metodoActualHC.includes("nequi")) ||
      (pideBancoHC && metodoActualHC !== "bancolombia");

    if (cambioIntentHC || pideDistintoHC) {
      updateOrderStep(phone, "esperando_pago_holaclick");
      await sendWhatsAppButtons(phone,
        "Claro 😊 ¿Cómo deseas pagar?",
        [
          { id: "efectivo", title: "Efectivo 💵" },
          { id: "nequi", title: "Nequi/Daviplata 📱" },
          { id: "bancolombia", title: "Bancolombia/Llave🏦" }
        ]
      );
      return res.sendStatus(200);
    }
    if (pideNequiHC || pideBancoHC) {
      // Mismo método re-escrito → recordatorio, sin salir del step
      replyMessage = "Ya tienes seleccionado el pago 😊 Cuando realices el pago envíame el comprobante 📸";
    } else if (await manejarProblemaPago(phone, text)) {
      // PQR: problema para pagar → aclarar / escalar
      return res.sendStatus(200);
    } else {
      // Llegó texto en lugar de imagen — pedir foto
      replyMessage = "Por favor envía una foto del comprobante 📸";
    }
  }

} else if (currentOrder?.step === "esperando_mensaje_fuera_horario") {
  // Si ya abrimos, reiniciar sesión y mostrar bienvenida
  if (isWithinBusinessHours("domicilio")) {
    clearOrder(phone);
    createOrUpdateOrder(phone, []);
    updateOrderStep(phone, "esperando_menu_principal");
    currentOrder = getOrder(phone)!;
    if (tieneUltimoPedido) {
      await sendWhatsAppButtons(phone,
        MSG_BIENVENIDA_RECURRENTE(customer!.name?.trim() || undefined) + CREBOT_SUFFIX,
        [
          { id: "a", title: "Pedido anterior 🔄" },
          { id: "b", title: "Pedir algo nuevo 🥞" },
          { id: "3", title: "Otros 💬" }
        ]
      );
    } else {
      await sendWhatsAppButtons(phone,
        MSG_BIENVENIDA_NUEVO + CREBOT_SUFFIX,
        [
          { id: "1", title: "Hacer un pedido 🥞" },
          { id: "2", title: "Ver menu 📋" },
          { id: "3", title: "Otros 💬" }
        ]
      );
    }
    return res.sendStatus(200);
  }
  // FAQ fuera de horario — responder sin escalar
  if (
    lower.includes("menu") || lower.includes("menú") ||
    lower.includes("carta") || lower.includes("qué tienen") || lower.includes("que tienen") ||
    lower === "ver menu" || lower === "ver menú"
  ) {
    await sendWhatsAppMessage(phone,
      "Aquí tienes el menú completo 📋\n\nhttps://menu.tecmenu.com\n\nRecuerda que estamos disponibles de 3:00 PM a 10:15 PM 😊"
    );
    return res.sendStatus(200);
  }

  if (
    lower.includes("horario") || lower.includes("hora") ||
    lower.includes("abren") || lower.includes("cierran") ||
    lower.includes("a qué hora") || lower.includes("cuando abren") || lower.includes("cuándo abren") ||
    lower.includes("atención") || lower.includes("atencion") ||
    lower.includes("atienden") || lower.includes("abiertos") || lower.includes("abierto") ||
    lower === "hola" || lower === "buenas" || lower === "buenas tardes" ||
    lower === "buenas noches" || lower === "buenos días" || lower === "buenos dias"
  ) {
    await sendWhatsAppMessage(phone,
      "Nuestro horario de atención es de *3:00 PM a 10:15 PM* 🕒\n\nEn cuanto abramos podrás hacer tu pedido 😊"
    );
    return res.sendStatus(200);
  }

  if (
    lower.includes("tienen domicilio") || lower.includes("hacen domicilio") ||
    lower.includes("tienen domicilios") || lower.includes("hacen domicilios") ||
    lower.includes("manejan domicilio") || lower.includes("realizan domicilio") ||
    lower.includes("delivery")
  ) {
    await sendWhatsAppMessage(phone,
      "Sí, hacemos domicilios 🛵\n\nNuestro horario de atención es de *3:00 PM a 10:15 PM* todos los días.\n\n¡Te esperamos! 😊"
    );
    return res.sendStatus(200);
  }

  // Cambiar step antes de los awaits para evitar duplicados por webhooks concurrentes
  updateOrderStep(phone, "esperando_asesor");
  try {
    await sendWhatsAppMessage("573151913928",
      `🔔 Mensaje fuera de horario\n👤 Tel: ${phone}\n💬 Mensaje: ${text}\n⚠️ Atiende esta solicitud`
    );
  } catch (e) { console.error("❌ ERROR reenviando mensaje fuera de horario:", e); }
  try {
    const nombreFH = currentOrder.nombre || customer?.name || phone;
    await sendWhatsAppMessage("573208580551",
      `🔔 *Escalada a asesor*\n👤 Nombre: ${nombreFH}\n📞 Tel: ${phone}\n🏬 Sucursal: ${currentOrder.sucursal || "No seleccionada"}\n💬 Último mensaje: ${text}`
    );
  } catch (e) { console.error("❌ ERROR notificando dueño (fuera horario):", e); }
  replyMessage = "Gracias por tu mensaje ✅ Un asesor se pondrá en contacto contigo pronto 😊";

} else if (currentOrder?.step === "esperando_ayuda") {
  // Saludo simple → no escalar, pedir que cuente su consulta
  const esGreetingAyuda =
    lower === "hola" || lower === "buenas" || lower === "buenos dias" ||
    lower === "buenas tardes" || lower === "buenas noches" || lower === "hi" ||
    lower.startsWith("hola ") || lower.startsWith("buenas ");
  if (esGreetingAyuda) {
    await sendWhatsAppMessage(phone,
      "Hola 😊 ¿En qué te puedo ayudar?\n\nCuéntame tu consulta o si prefieres hablar con un asesor escríbenos al 📱 *315 191 3928*"
    );
    return res.sendStatus(200);
  }

  // Si pregunta por el menú, mostrar link en vez de escalar
  if (
    lower.includes("menu") || lower.includes("menú") ||
    lower.includes("carta") || lower.includes("qué tienen") || lower.includes("que tienen") ||
    lower === "ver menu" || lower === "ver menú"
  ) {
    await sendWhatsAppMessage(phone,
      "Aquí tienes el menú completo 📋\n\nhttps://menu.tecmenu.com\n\nCuando estés listo, escríbeme qué deseas pedir 😊"
    );
    return res.sendStatus(200);
  }

  // Si pregunta por el precio de un producto, responder directamente
  const esPreguntaPrecioAyuda =
    lower.includes("precio") || lower.includes("vale") || lower.includes("cuesta") ||
    lower.includes("cuanto") || lower.includes("cuánto") || lower.includes("valor") ||
    lower.includes("cuestan") || lower.includes("valen");
  if (esPreguntaPrecioAyuda) {
    const textLimpio = normalizeText(text)
      .replace(/\b(cuanto|cuantos|cuánto|precio|precios|cuesta|cuestan|vale|valen|valor|tienen|tiene|me|pueden|dar|el|la|los|las|de|del|un|una|por|favor|digame|dime|cual|es|son)\b/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (textLimpio.length > 1) {
      const parseResultAyuda = parseOrder(textLimpio);
      // Filtrar extras (ej. "Pollo desmechado" extra a $7.000) — solo mostrar productos principales
      const mainItemsAyuda = parseResultAyuda.items.filter((i: any) => !i.productoId?.startsWith("extra_"));
      if (mainItemsAyuda.length > 0) {
        const itemAyuda = mainItemsAyuda[0];
        const nombreMostrar = itemAyuda.variante
          ? `${itemAyuda.producto} - ${itemAyuda.variante}`
          : itemAyuda.producto;
        await sendWhatsAppMessage(phone,
          `*${nombreMostrar}* tiene un precio de *$${itemAyuda.precio.toLocaleString("es-CO")}* 😊\n\n¿Deseas ordenar? Escríbeme qué deseas pedir.`
        );
        return res.sendStatus(200);
      }
    }
  }

  updateOrderStep(phone, "esperando_asesor");
  currentOrder = getOrder(phone)!;

  const nombreCliente = currentOrder.nombre || customer?.name || phone;
  const mensajeAsesor =
    "Mensaje de cliente\n" +
    `👤 Nombre: ${nombreCliente}\n` +
    `📞 Tel: ${phone}\n` +
    `💬 Mensaje: ${text}`;
  try {
    await sendWhatsAppMessage("573151913928", mensajeAsesor);
  } catch (e) { console.error("❌ ERROR reenviando mensaje a asesor:", e); }
  try {
    await sendWhatsAppMessage("573208580551",
      `🔔 *Escalada a asesor*\n👤 Nombre: ${nombreCliente}\n📞 Tel: ${phone}\n🏬 Sucursal: ${currentOrder.sucursal || "No seleccionada"}\n💬 Último mensaje: ${text}`
    );
  } catch (e) { console.error("❌ ERROR notificando dueño (ayuda):", e); }

  replyMessage = "Gracias por escribirnos. En breve un asesor te contactará 😊\n\nTambién puedes comunicarte al establecimiento 📞 *606 341 3020*";

} else if (currentOrder?.step === "esperando_asesor") {
  // Bot completamente silencioso — reenviar al asesor sin responder al cliente
  const nombreAsesor = currentOrder.nombre || customer?.name || phone;
  const mensajeReenvio =
    `💬 MENSAJE DE CLIENTE\n\n` +
    `👤 Nombre: ${nombreAsesor}\n` +
    `📞 Tel: ${phone}\n` +
    `💬 Mensaje: ${text}`;
  try {
    await sendWhatsAppMessage("573151913928", mensajeReenvio);
    console.log("✅ MENSAJE REENVIADO A ASESOR desde", phone);
  } catch (e) { console.error("❌ ERROR reenviando a asesor:", e); }
  return res.sendStatus(200);
} else if (currentOrder?.step === "esperando_tipo_entrega_repetido") {
  if (
    lower === "a" ||
    lower.includes("recoger") ||
    lower.includes("tienda")
  ) {
    updateOrderDeliveryType(phone, "recoger");
    const ordRec = getOrder(phone)!;
    ordRec.sucursal = undefined; // que elija activamente la sucursal
    updateOrderStep(phone, "esperando_sucursal");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      "Perfecto 🏪 ¿En cuál sucursal deseas recoger?",
      [
        { id: "a", title: "La Villa 🏪" },
        { id: "b", title: "Av. Circunvalar 🏪" }
      ]
    );
    return res.sendStatus(200);
  } else if (
    lower === "b" ||
    lower.includes("domicilio")
  ) {
    // Sucursal heredada del pedido anterior: re-chequear el cierre de Circunvalar antes de
    // continuar (si no, un pedido repetido a Circunvalar se cuela sin el aviso de cierre).
    if (CIRCUNVALAR_CERRADA && currentOrder.sucursal === "circunvalar") {
      updateOrderStep(phone, "esperando_sucursal");
      currentOrder = getOrder(phone)!;
      await sendWhatsAppButtons(phone, MSG_CIERRE_CIRCUNVALAR, [
        { id: "seguir_villa", title: "Seguir en La Villa ✅" },
        { id: "desistir",     title: "Desistir ❌" }
      ]);
      return res.sendStatus(200);
    }
    updateOrderDeliveryType(phone, "domicilio");

    // Asegurar que el nombre esté en la orden antes de pedir dirección
    if (customer?.name && !getOrder(phone)?.nombre) {
      updateOrderName(phone, customer.name);
    }
    currentOrder = getOrder(phone)!;

    if (tieneUltimaDir) {
      updateOrderStep(phone, "esperando_confirmacion_direccion");
      currentOrder = getOrder(phone)!;

  await sendWhatsAppButtons(phone,
  `Perfecto 👍\n\n¿Deseas usar la misma dirección?\n\n📍 ${customer.last_address}`,
  [
    { id: "a", title: "Sí, esa misma ✅" },
    { id: "b", title: "No, cambiarla 📍" }
  ]
);
return res.sendStatus(200);
    } else if (!currentOrder.nombre) {
      // Cliente sin nombre ni dirección previa — pedir nombre primero
      updateOrderStep(phone, "esperando_nombre");
      currentOrder = getOrder(phone)!;
      replyMessage = "Perfecto 👍\n\nAntes de continuar, ¿cuál es tu nombre?";
    } else {
      updateOrderStep(phone, "esperando_direccion");
      currentOrder = getOrder(phone)!;

      replyMessage =
        "Perfecto 👍\n\n" +
        "Envíame tu ubicación 📍 para mayor exactitud, o escríbeme tu dirección.";
    }

  } else {
    await sendWhatsAppButtons(phone,
  "¿Cómo deseas recibirlo hoy?",
  [
    { id: "a", title: "Recoger en tienda 🏪" },
    { id: "b", title: "Domicilio 🚚" }
  ]
);
return res.sendStatus(200);
  }
} else if (currentOrder?.step === "esperando_sucursal") {
  // Cierre temporal de Av. Circunvalar (terremoto): desistir cancela; elegir Circunvalar avisa.
  if (lower === "desistir") {
    clearOrder(phone);
    await sendWhatsAppMessage(phone, "Entendido 😊 Lamentamos no atenderte esta vez. ¡Te esperamos muy pronto! 🙏");
    return res.sendStatus(200);
  }
  const esCircun = lower === "b" || lower.includes("circunvalar") || lower.includes("av circunvalar") || lower.includes("avenida circunvalar");
  if (CIRCUNVALAR_CERRADA && esCircun) {
    await sendWhatsAppButtons(phone, MSG_CIERRE_CIRCUNVALAR, [
      { id: "seguir_villa", title: "Seguir en La Villa ✅" },
      { id: "desistir",     title: "Desistir ❌" }
    ]);
    return res.sendStatus(200);
  }
  if (
    lower === "a" ||
    lower === "seguir_villa" ||
    lower.includes("villa") ||
    lower.includes("la villa")
  ) {
    currentOrder.sucursal = "la_villa";
    currentOrder = getOrder(phone)!;

    if (pausaSuc["la_villa"]) {
      await sendWhatsAppMessage(phone,
        `🙏 ¡Gracias por escribirnos! En este momento la sede *${nombreSucursal("la_villa")}* no está tomando pedidos por un inconveniente temporal. Apenas se normalice te avisaremos por aquí para tomar tu orden 😊🥞`);
      await agregarEspera("la_villa", phone);
      clearTimeout(inactivityTimers.get(phone)); inactivityTimers.delete(phone); // no molestar con "¿sigues ahí?"
      return res.sendStatus(200);
    }
    if (demandaSuc["la_villa"]) {
      await sendWhatsAppMessage(phone,
        `⚠️ Por *alta demanda* en este momento la sede *${nombreSucursal("la_villa")}* está tardando un poco más de lo habitual. Igual tomamos tu pedido con gusto 🙏🥞 ¡Gracias por tu paciencia!`);
    }

    if (currentOrder.vieneDeCarta) {
      if (!currentOrder.nombre && !customer?.name) {
        updateOrderStep(phone, "esperando_nombre");
        await sendWhatsAppMessage(phone, "Perfecto 👍\n\n¿Cómo es tu nombre?");
      } else {
        if (customer?.name && !currentOrder.nombre) updateOrderName(phone, customer.name);
        if (!currentOrder.tipoEntrega) {
          updateOrderStep(phone, "esperando_tipo_entrega");
          await sendWhatsAppButtons(phone, "¿Cómo deseas recibir tu pedido?", [
            { id: "domicilio", title: "Domicilio 🛵" },
            { id: "recoger",   title: "Recoger en tienda 🏪" }
          ]);
        } else if (currentOrder.tipoEntrega === "domicilio") {
          if (currentOrder.direccion) {
            // La carta ya trajo la dirección → liquidar domicilio y confirmar directamente
            return await liquidarDomicilioCartaYConfirmar(phone, res);
          } else if (tieneUltimaDir) {
            updateOrderStep(phone, "esperando_confirmacion_direccion");
            currentOrder = getOrder(phone)!;
            await sendWhatsAppButtons(phone,
              `Perfecto 👍\n\n¿Deseas usar tu dirección habitual?\n\n📍 ${customer.last_address}`,
              [{ id: "a", title: "Sí, esa misma ✅" }, { id: "b", title: "No, cambiarla 📍" }]
            );
          } else {
            updateOrderStep(phone, "esperando_direccion");
            currentOrder = getOrder(phone)!;
            await sendWhatsAppMessage(phone, "Perfecto 👍\n\nEnvíame tu ubicación 📍 o escríbeme tu dirección de domicilio.");
          }
        } else {
          updateOrderStep(phone, "post_agregar_producto");
          await sendWhatsAppButtons(phone, "Perfecto 👍 ¿Qué deseas hacer?", [
            { id: "confirmar",   title: "Confirmar ✅" },
            { id: "agregar_mas", title: "Agregar más ➕" },
            { id: "eliminar",    title: "Eliminar ➖" }
          ]);
        }
      }
      return res.sendStatus(200);
    }

    if (currentOrder.tipoEntrega === "domicilio" && currentOrder.items.length > 0) {
      if (tieneUltimaDir) {
        updateOrderStep(phone, "esperando_confirmacion_direccion");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppButtons(phone,
          `Perfecto 👍\n\n¿Deseas usar tu dirección habitual?\n\n📍 ${customer.last_address}`,
          [{ id: "a", title: "Sí, esa misma ✅" }, { id: "b", title: "No, cambiarla 📍" }]
        );
      } else {
        updateOrderStep(phone, "esperando_direccion");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppMessage(phone, "Perfecto 👍\n\nEnvíame tu ubicación 📍 o escríbeme tu dirección de domicilio.");
      }
      return res.sendStatus(200);
    }

    if (currentOrder.tipoEntrega === "recoger" && currentOrder.items.length > 0) {
      updateOrderStep(phone, "esperando_confirmacion");
      currentOrder = getOrder(phone)!;
      const orderRec = getOrder(phone)!;
      const totalsRec = calculateTotal(orderRec);
      const resumenRec = orderRec.items.map((item: any) => formatLineaItem(item)).join("\n");
      await sendWhatsAppButtons(phone,
        "Perfecto 👌\n\nTu pedido es:\n" + resumenRec +
        buildResumenFooter(orderRec, totalsRec, orderRec.domicilioTexto) +
        "\n\n📝 Si deseas hacer una observación escríbela ahora, o elige una opción:",
        [
          { id: "confirmar", title: "Confirmar" },
          { id: "agregar_mas", title: "Agregar mas" },
          { id: "eliminar", title: "Eliminar" }
        ]
      );
      return res.sendStatus(200);
    }

    updateOrderStep(phone, "armando_pedido");
    currentOrder = getOrder(phone)!;
    replyMessage =
      `Perfecto 👍\n\nPuedes ver nuestro menú aquí:\n${cartaLink(customer)}\n\n` +
      "🎉 Si tu pedido supera los $100.000 el domicilio es *gratis*.\n\n" +
      "Si ya sabes qué ordenar ¡te puedo tomar el pedido por acá! Escríbeme qué deseas 😊";

  } else if (
    lower === "b" ||
    lower.includes("circunvalar") ||
    lower.includes("avenida circunvalar") ||
    lower.includes("av circunvalar")
  ) {
    currentOrder.sucursal = "circunvalar";
    currentOrder = getOrder(phone)!;

    if (pausaSuc["circunvalar"]) {
      await sendWhatsAppMessage(phone,
        `🙏 ¡Gracias por escribirnos! En este momento la sede *${nombreSucursal("circunvalar")}* no está tomando pedidos por un inconveniente temporal. Apenas se normalice te avisaremos por aquí para tomar tu orden 😊🥞`);
      await agregarEspera("circunvalar", phone);
      clearTimeout(inactivityTimers.get(phone)); inactivityTimers.delete(phone); // no molestar con "¿sigues ahí?"
      return res.sendStatus(200);
    }
    if (demandaSuc["circunvalar"]) {
      await sendWhatsAppMessage(phone,
        `⚠️ Por *alta demanda* en este momento la sede *${nombreSucursal("circunvalar")}* está tardando un poco más de lo habitual. Igual tomamos tu pedido con gusto 🙏🥞 ¡Gracias por tu paciencia!`);
    }

    if (currentOrder.vieneDeCarta) {
      if (!currentOrder.nombre && !customer?.name) {
        updateOrderStep(phone, "esperando_nombre");
        await sendWhatsAppMessage(phone, "Perfecto 👍\n\n¿Cómo es tu nombre?");
      } else {
        if (customer?.name && !currentOrder.nombre) updateOrderName(phone, customer.name);
        if (!currentOrder.tipoEntrega) {
          updateOrderStep(phone, "esperando_tipo_entrega");
          await sendWhatsAppButtons(phone, "¿Cómo deseas recibir tu pedido?", [
            { id: "domicilio", title: "Domicilio 🛵" },
            { id: "recoger",   title: "Recoger en tienda 🏪" }
          ]);
        } else if (currentOrder.tipoEntrega === "domicilio") {
          if (currentOrder.direccion) {
            // La carta ya trajo la dirección → liquidar domicilio y confirmar directamente
            return await liquidarDomicilioCartaYConfirmar(phone, res);
          } else if (tieneUltimaDir) {
            updateOrderStep(phone, "esperando_confirmacion_direccion");
            currentOrder = getOrder(phone)!;
            await sendWhatsAppButtons(phone,
              `Perfecto 👍\n\n¿Deseas usar tu dirección habitual?\n\n📍 ${customer.last_address}`,
              [{ id: "a", title: "Sí, esa misma ✅" }, { id: "b", title: "No, cambiarla 📍" }]
            );
          } else {
            updateOrderStep(phone, "esperando_direccion");
            currentOrder = getOrder(phone)!;
            await sendWhatsAppMessage(phone, "Perfecto 👍\n\nEnvíame tu ubicación 📍 o escríbeme tu dirección de domicilio.");
          }
        } else {
          updateOrderStep(phone, "post_agregar_producto");
          await sendWhatsAppButtons(phone, "Perfecto 👍 ¿Qué deseas hacer?", [
            { id: "confirmar",   title: "Confirmar ✅" },
            { id: "agregar_mas", title: "Agregar más ➕" },
            { id: "eliminar",    title: "Eliminar ➖" }
          ]);
        }
      }
      return res.sendStatus(200);
    }

    if (currentOrder.tipoEntrega === "domicilio" && currentOrder.items.length > 0) {
      if (tieneUltimaDir) {
        updateOrderStep(phone, "esperando_confirmacion_direccion");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppButtons(phone,
          `Perfecto 👍\n\n¿Deseas usar tu dirección habitual?\n\n📍 ${customer.last_address}`,
          [{ id: "a", title: "Sí, esa misma ✅" }, { id: "b", title: "No, cambiarla 📍" }]
        );
      } else {
        updateOrderStep(phone, "esperando_direccion");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppMessage(phone, "Perfecto 👍\n\nEnvíame tu ubicación 📍 o escríbeme tu dirección de domicilio.");
      }
      return res.sendStatus(200);
    }

    if (currentOrder.tipoEntrega === "recoger" && currentOrder.items.length > 0) {
      updateOrderStep(phone, "esperando_confirmacion");
      currentOrder = getOrder(phone)!;
      const orderRec = getOrder(phone)!;
      const totalsRec = calculateTotal(orderRec);
      const resumenRec = orderRec.items.map((item: any) => formatLineaItem(item)).join("\n");
      await sendWhatsAppButtons(phone,
        "Perfecto 👌\n\nTu pedido es:\n" + resumenRec +
        buildResumenFooter(orderRec, totalsRec, orderRec.domicilioTexto) +
        "\n\n📝 Si deseas hacer una observación escríbela ahora, o elige una opción:",
        [
          { id: "confirmar", title: "Confirmar" },
          { id: "agregar_mas", title: "Agregar mas" },
          { id: "eliminar", title: "Eliminar" }
        ]
      );
      return res.sendStatus(200);
    }

    updateOrderStep(phone, "armando_pedido");
    currentOrder = getOrder(phone)!;
    replyMessage =
      `Perfecto 👍\n\nPuedes ver nuestro menú aquí:\n${cartaLink(customer)}\n\n` +
      "🎉 Si tu pedido supera los $100.000 el domicilio es *gratis*.\n\n" +
      "Si ya sabes qué ordenar ¡te puedo tomar el pedido por acá! Escríbeme qué deseas 😊";

  } else {
    // Si ya había elegido sede (p.ej. estaba pausada y se reanudó) y no está pausada,
    // no volver a preguntar la sucursal: avanzar a tomar el pedido.
    if (currentOrder?.sucursal && !pausaSuc[currentOrder.sucursal as SucKey]) {
      const sucElegida = currentOrder.sucursal;
      updateOrderStep(phone, "armando_pedido");
      currentOrder = getOrder(phone)!;
      await sendWhatsAppMessage(phone,
        `¡Listo! Ya puedes hacer tu pedido en *${nombreSucursal(sucElegida)}* 😊\n\nEscríbeme qué deseas 🥞`);
      return res.sendStatus(200);
    }
    await sendWhatsAppButtons(phone,
      "Elige la sucursal más cercana a tu destino. Esto hace tu domicilio más económico 🛵",
      [
        { id: "a", title: "La Villa 🏪" },
        { id: "b", title: "Av. Circunvalar 🏪" }
      ]
    );
    return res.sendStatus(200);
  }
} else if (
  parsedItems.length > 0 &&
  currentOrder?.step === "armando_pedido"
) {
  // Si algún jugo fue detectado sin variante, preguntar agua o leche primero
  const allMenuProducts = (menu.categorias as any[]).reduce((acc: any[], c: any) => acc.concat(c.productos), []);
  const itemNeedingVariant = parsedItems.find(item => {
    if (item.variante) return false;
    const prod = allMenuProducts.find((p: any) => p.id === item.productoId);
    return prod?.tipo === "jugo" || prod?.id === "vegetariana" || prod?.id === "malteada" || prod?.id === "limonada" || prod?.id === "vegetales_mixta" || prod?.id === "ranchera_mixta" || prod?.id === "desgranada_mixta" || prod?.id === "coca_cola";
  });

  if (itemNeedingVariant) {
    // Separar items: los que NO necesitan variante se agregan ya; los que SÍ van a la cola
    const needsVariant = (item: any) => {
      if (item.variante) return false;
      const p = allMenuProducts.find((mp: any) => mp.id === item.productoId);
      return p?.tipo === "jugo" || ["vegetariana","malteada","limonada","vegetales_mixta","ranchera_mixta","desgranada_mixta","coca_cola"].includes(p?.id);
    };
    const itemsDirectos = parsedItems.filter((i: any) => !needsVariant(i));
    const itemsConVariante = parsedItems.filter((i: any) => needsVariant(i));

    if (itemsDirectos.length > 0) {
      createOrUpdateOrder(phone, itemsDirectos);
    }
    // Guardar cola con productoId + cantidad de cada uno
    currentOrder.itemsPendientes = itemsConVariante.map((i: any) => ({ productoId: i.productoId, cantidad: i.cantidad || 1 }));

    const prod = allMenuProducts.find((p: any) => p.id === itemNeedingVariant.productoId)!;
    currentOrder.pendingProduct = { id: prod.id, nombre: prod.nombre, precio: prod.precio };
    updateOrderStep(phone, "esperando_variante_producto");
    currentOrder = getOrder(phone)!;
    const botonesVariantes = prod.variantes.slice(0, 3).map((v: any) => ({
      id: `variante_${v.id}`,
      title: `${v.nombre} $${v.precio.toLocaleString("es-CO")}`
    }));
    let preguntaVariante: string;
    if (prod.id === "vegetariana") {
      preguntaVariante = `¿Qué salsa deseas para tu ${prod.nombre}?\n\n⚠️ La salsa bechamel contiene caldo de pollo.`;
    } else if (prod.id === "malteada") {
      preguntaVariante = `¿Qué sabor de malteada deseas?`;
    } else if (prod.id === "limonada") {
      preguntaVariante = `¿Qué limonada deseas?`;
    } else {
      preguntaVariante = `¿Cómo deseas tu ${prod.nombre}?`;
    }
    await sendWhatsAppButtons(phone, preguntaVariante, botonesVariantes);
    return res.sendStatus(200);
  }

  // Si el último ítem del pedido es "gaseosa" (genérico) y el nuevo es una gaseosa específica → reemplazar
  const specificSodasAP = new Set(["coca_cola", "sprite", "manzana", "agua_tonica"]);
  const lastExistingAP = currentOrder.items[currentOrder.items.length - 1];
  if (
    lastExistingAP?.producto?.toLowerCase() === "gaseosa" &&
    parsedItems.length === 1 &&
    specificSodasAP.has(parsedItems[0].productoId)
  ) {
    currentOrder.items[currentOrder.items.length - 1] = {
      ...parsedItems[0],
      cantidad: lastExistingAP.cantidad
    };
  } else {
    createOrUpdateOrder(phone, parsedItems);
  }
  currentOrder = getOrder(phone)!;

  // Si el mensaje también pide helado/bolas → agregarlo como extra del último ítem
  if (lower.includes("helado") || /\bbolas?\b/.test(lower)) {
    const ultimoHelado = currentOrder.items[currentOrder.items.length - 1];
    if (ultimoHelado) {
      const dosBolasH = lower.includes("dos bola") || lower.includes("2 bola");
      const heladoNom = dosBolasH ? "Helado 2 bolas" : "Helado 1 bola";
      const heladoPre = dosBolasH ? 8000 : 5500;
      ultimoHelado.extras = ultimoHelado.extras || [];
      if (!ultimoHelado.extras.find((e: any) => e.nombre === heladoNom)) {
        ultimoHelado.extras.push({ nombre: heladoNom, precio: heladoPre, cantidad: 1 });
      }
      updateOrderStep(phone, "esperando_sabor_helado");
      await sendWhatsAppButtons(phone,
        `Agregado ✅ ${heladoNom} (+$${heladoPre.toLocaleString("es-CO")})\n\n¿Qué sabor deseas?`,
        [{ id: "helado_brownie", title: "Brownie" }, { id: "helado_vainilla", title: "Vainilla" }, { id: "helado_fresa", title: "Fresa" }]
      );
      return res.sendStatus(200);
    }
  }

  // Preguntas post-producto (jalapeños para mexicana, queso para dulces) — se hace UNA por
  // cada producto que la necesite, no solo para el último del mensaje (ej. "Chocolate y Nutella"
  // debe preguntar por los dos, no solo por el último).
  const DULCES_IDS = new Set(["nutella_crepe", "chocolate_crepe", "arequipe_crepe"]);
  const colaPreguntas: { tipo: "jalapenos" | "queso"; item: any }[] = [];
  for (const it of parsedItems) {
    if (it?.productoId === "mexicana" || it?.producto?.toLowerCase().includes("mexican")) {
      colaPreguntas.push({ tipo: "jalapenos", item: it });
    } else if (DULCES_IDS.has(it?.productoId)) {
      colaPreguntas.push({ tipo: "queso", item: it });
    }
  }
  if (colaPreguntas.length > 0) {
    const primera = colaPreguntas.shift()!;
    currentOrder.preguntasPendientes = colaPreguntas;
    currentOrder.itemPreguntaActual = primera.item;
    if (primera.tipo === "jalapenos") {
      updateOrderStep(phone, "esperando_jalapenos");
      currentOrder = getOrder(phone)!;
      await sendWhatsAppButtons(phone,
        `¿Deseas tu ${primera.item.producto} con jalapeños o sin jalapeños?`,
        [{ id: "con_jalapenos", title: "Con jalapeños 🌶️" }, { id: "sin_jalapenos", title: "Sin jalapeños" }]
      );
    } else {
      updateOrderStep(phone, "esperando_queso_dulce");
      currentOrder = getOrder(phone)!;
      await sendWhatsAppButtons(phone,
        `¿Deseas tu ${primera.item.producto} con queso o sin queso? 🧀`,
        [{ id: "con_queso_dulce", title: "Con queso 🧀" }, { id: "sin_queso_dulce", title: "Sin queso" }]
      );
    }
    return res.sendStatus(200);
  }
  const order = getOrder(phone)!;
  order.armandoFallbacks = 0;
  updateOrderStep(phone, "post_agregar_producto");
  currentOrder = getOrder(phone)!;

  const resumen = order.items.map((item: any) => formatLineaItem(item, true)).join("\n");

 await sendWhatsAppButtons(phone,
  "Perfecto 👌\n\nEstoy registrando:\n\n" +
  resumen +
  "\n\n📝 Si deseas una observación escríbela, o elige:",
  [
    { id: "confirmar", title: "Confirmar ✅" },
    { id: "agregar_mas", title: "Agregar más ➕" },
    { id: "eliminar", title: "Eliminar ➖" }
  ]
);
return res.sendStatus(200);
} else if (currentOrder?.step === "esperando_jalapenos") {
  const sinJalapenos = lower === "sin_jalapenos" || lower.includes("sin");
  const withJalapenos = !sinJalapenos && (lower === "con_jalapenos" || lower.includes("con") || lower.includes("jalap"));
  // Actualizar la observación del item al que realmente se le preguntó (no siempre es el último,
  // ej. si el mensaje traía varios productos que necesitaban su propia pregunta).
  const orderJal = getOrder(phone)!;
  const lastItemJal = orderJal.itemPreguntaActual || orderJal.items[orderJal.items.length - 1];
  if (lastItemJal) {
    const obsActual = lastItemJal.observaciones ? lastItemJal.observaciones + ", " : "";
    lastItemJal.observaciones = withJalapenos ? obsActual + "con jalapeños" : obsActual + "sin jalapeños";
  }
  if (await avanzarPreguntaPendiente(phone, orderJal)) return res.sendStatus(200);
  updateOrderStep(phone, "post_agregar_producto");
  currentOrder = getOrder(phone)!;
  const resumenJal = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
  await sendWhatsAppButtons(phone,
    "Perfecto 👌\n\nEstoy registrando:\n\n" + resumenJal + "\n\n📝 Si deseas una observación escríbela, o elige:",
    [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
  );
  return res.sendStatus(200);

} else if (currentOrder?.step === "esperando_queso_dulce") {
  const mencionaQueso = lower === "con_queso_dulce" || lower === "sin_queso_dulce" || lower.includes("queso") || lower === "con" || lower === "sin";
  if (!mencionaQueso) {
    const lastItemQDRepeat = currentOrder.itemPreguntaActual || currentOrder.items[currentOrder.items.length - 1];
    await sendWhatsAppButtons(phone,
      `Perdón, no te entendí 😊 ¿Deseas tu ${lastItemQDRepeat?.producto || "crepe"} con queso o sin queso? 🧀`,
      [{ id: "con_queso_dulce", title: "Con queso 🧀" }, { id: "sin_queso_dulce", title: "Sin queso" }]
    );
    return res.sendStatus(200);
  }
  const withQueso = lower === "con_queso_dulce" || lower.includes("con queso") || lower === "con";
  const orderQD = getOrder(phone)!;
  const lastItemQD = orderQD.itemPreguntaActual || orderQD.items[orderQD.items.length - 1];
  if (lastItemQD) {
    // Eliminar cualquier extra de queso que el parser haya agregado (no tiene costo en crepes dulces)
    lastItemQD.extras = (lastItemQD.extras || []).filter(
      (e: any) => !e.nombre?.toLowerCase().includes("queso")
    );
    const obsActual = lastItemQD.observaciones ? lastItemQD.observaciones + ", " : "";
    lastItemQD.observaciones = withQueso ? obsActual + "con queso" : obsActual + "sin queso";
  }
  if (await avanzarPreguntaPendiente(phone, orderQD)) return res.sendStatus(200);
  updateOrderStep(phone, "post_agregar_producto");
  currentOrder = getOrder(phone)!;
  const resumenQD = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
  await sendWhatsAppButtons(phone,
    "Perfecto 👌\n\nEstoy registrando:\n\n" + resumenQD + "\n\n📝 Si deseas una observación escríbela, o elige:",
    [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
  );
  return res.sendStatus(200);

} else if (currentOrder?.step === "esperando_sabor_cocacola") {
  const esCero = lower === "cocacola_cero" || lower.includes("cero") || lower.includes("zero") || lower.includes("light") || lower.includes("dieta") || lower.includes("sin azucar") || lower.includes("sin azúcar");
  const saborCC = esCero ? "Cero" : "Original";
  const orderCC = getOrder(phone)!;
  const lastCC = orderCC.items[orderCC.items.length - 1];
  if (lastCC) {
    const obsCC = lastCC.observaciones ? lastCC.observaciones + ", " : "";
    lastCC.observaciones = obsCC + saborCC;
  }
  updateOrderStep(phone, "post_agregar_producto");
  currentOrder = getOrder(phone)!;
  const resumenCC = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
  await sendWhatsAppButtons(phone,
    "Perfecto 👌\n\nEstoy registrando:\n\n" + resumenCC + "\n\n📝 Si deseas una observación escríbela, o elige:",
    [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
  );
  return res.sendStatus(200);

} else if (currentOrder?.step === "esperando_sabor_helado") {
  const esBrownie = lower === "helado_brownie" || lower.includes("brownie") || lower.includes("browny");
  const esVainilla = lower === "helado_vainilla" || lower.includes("vainilla");
  const esFresa = lower === "helado_fresa" || lower.includes("fresa");
  if (!esBrownie && !esVainilla && !esFresa) {
    await sendWhatsAppButtons(phone,
      "No reconocí ese sabor 😊 ¿Cuál de estos deseas?",
      [{ id: "helado_brownie", title: "Brownie" }, { id: "helado_vainilla", title: "Vainilla" }, { id: "helado_fresa", title: "Fresa" }]
    );
    return res.sendStatus(200);
  }
  const saborHelado = esBrownie ? "Brownie" : esVainilla ? "Vainilla" : "Fresa";
  const orderH = getOrder(phone)!;
  const lastH = orderH.items[orderH.items.length - 1];
  if (lastH) {
    const heladoExtra = (lastH.extras || []).find((e: any) => e.nombre?.toLowerCase().includes("helado"));
    if (heladoExtra) heladoExtra.nombre = `${heladoExtra.nombre} - ${saborHelado}`;
  }
  updateOrderStep(phone, "post_agregar_producto");
  currentOrder = getOrder(phone)!;
  const resumenH = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
  await sendWhatsAppButtons(phone,
    "Perfecto 👌\n\nEstoy registrando:\n\n" + resumenH + "\n\n📝 Si deseas una observación escríbela, o elige:",
    [{ id: "confirmar", title: "✅ Confirmar" }, { id: "eliminar", title: "🗑️ Quitar" }, { id: "4", title: "📝 Observación" }]
  );
  return res.sendStatus(200);

} else if (currentOrder?.step === "esperando_nombre") {
  const nombreRecibido = text.trim();
  // Si el texto ya parece un nombre simple y corto, no intentar matchearlo contra productos
  // del menú primero — el matching difuso de parseOrder puede confundir nombres propios con
  // productos fonéticamente parecidos (ej. "Mara"→"Jugo de Mora", "Tatiana"→"Italiana").
  const pareceNombreSimple =
    nombreValido(nombreRecibido) &&
    nombreRecibido.split(/\s+/).filter(Boolean).length <= 3 &&
    !/\d/.test(nombreRecibido);

  if (!pareceNombreSimple) {
    // El cliente está tratando de agregar otro producto en vez de dar su nombre
    // (ej. "y 1 crepe mexicano") → agregarlo al pedido y volver a pedir el nombre.
    const intentoProductoNombre = parseOrder(text).items;
    if (intentoProductoNombre.length > 0) {
      createOrUpdateOrder(phone, intentoProductoNombre);
      const nombresAgregadosN = intentoProductoNombre.map((i: any) => i.producto).join(", ");
      await sendWhatsAppMessage(phone, `➕ Agregué *${nombresAgregadosN}* a tu pedido.\n\nAhora sí, ¿cuál es tu nombre? 😊`);
      return res.sendStatus(200);
    }
  }
  const INVALIDOS_NOMBRE = new Set([
    "confirmar", "agregar_mas", "agregar", "eliminar", "recoger",
    "domicilio", "nequi", "efectivo", "bancolombia", "si", "sí", "no",
    "a", "b", "1", "2", "3", "4", "5", "ok", "dale", "listo",
    "factura_si", "factura_no", "pedir_algo_nuevo", "hablar_asesor",
    "con_queso_dulce", "sin_queso_dulce", "con_jalapenos", "sin_jalapenos"
  ]);
  const nombreNorm = nombreRecibido.trim().toLowerCase()
    .normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[.,!¡¿?]/g, "").trim();
  const esSaludoNombre = /^(hola+|holi(?:s|is)?|buen[oa]s?(?:\s+(?:dias|tardes|noches))?|buen dia|hey+|hi|hello|ola+|que tal|saludos|gracias)$/.test(nombreNorm);
  // No aceptar una DIRECCIÓN como nombre (ej: "Para samaria 1 manzana 8 casa 21 segundo piso")
  const pareceDireccionNombre =
    /\d/.test(nombreRecibido) &&
    /\b(mz|manzana|casa|piso|apto|apartamento|apartaestudio|calle|carrera|cra|cll|kra|avenida|av|diagonal|transversal|barrio|torre|conjunto|bloque|etapa|urbanizacion|urbanización|km|autopista)\b/i.test(nombreNorm);
  // Frase que no es un nombre (más de 3 palabras o contiene términos de pago/pedido),
  // ej: "Pago por transferencia por favor" → volver a pedir el nombre.
  const palabrasNombre = nombreRecibido.split(/\s+/).filter(Boolean).length;
  const pareceFraseNoNombre = palabrasNombre > 3 || (!pareceDireccionNombre && !nombreValido(nombreRecibido));
  if (INVALIDOS_NOMBRE.has(nombreRecibido.toLowerCase()) || nombreRecibido.length < 2 || esSaludoNombre || pareceDireccionNombre || pareceFraseNoNombre) {
    // Si no es nombre ni producto ni dirección/saludo, puede ser una observación real del
    // cliente (ej. "que no estén tostadas, que estén blanditas") — guardarla para que no se
    // pierda, en vez de descartar el texto silenciosamente.
    if (!esSaludoNombre && !pareceDireccionNombre && nombreRecibido.length >= 8) {
      updateOrderGeneralNotes(phone, nombreRecibido);
    }
    const msgNombre = pareceDireccionNombre
      ? "Eso parece una dirección 😊 Primero dime solo tu *nombre* (la dirección te la pido enseguida)."
      : pareceFraseNoNombre
        ? "Por favor dime *solo tu nombre* 😊 (sin más texto)."
        : "Por favor dime tu nombre 😊 ¿Cómo te llamas?";
    await sendWhatsAppMessage(phone, msgNombre);
    return res.sendStatus(200);
  }
  updateOrderName(phone, nombreRecibido);
  currentOrder = getOrder(phone)!;
  await upsertCustomer({ phone, name: nombreRecibido }).catch(err =>
    console.error("❌ Error guardando nombre en Supabase:", err)
  );

  if (!currentOrder.tipoEntrega) {
    updateOrderStep(phone, "esperando_tipo_entrega");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      "¿Cómo deseas recibir tu pedido?",
      [
        { id: "domicilio", title: "Domicilio 🛵" },
        { id: "recoger",   title: "Recoger en tienda 🏪" }
      ]
    );
    return res.sendStatus(200);
  } else if (currentOrder.tipoEntrega === "domicilio" && !currentOrder.direccion) {
    updateOrderStep(phone, "esperando_direccion");
    currentOrder = getOrder(phone)!;
    replyMessage = "Perfecto 👍\n\nEnvíame tu ubicación 📍 para mayor exactitud, o escríbeme tu dirección.";
  } else {
    // recoger, o domicilio con dirección YA cargada → ir directo a confirmación (no re-pedir dirección)
    updateOrderStep(phone, "esperando_confirmacion");
    currentOrder = getOrder(phone)!;
    const order = getOrder(phone)!;
    const totals = calculateTotal(order);
    const resumen = order.items.map((item: any) => formatLineaItem(item)).join("\n");
    await sendWhatsAppButtons(phone,
      "Perfecto 👌\n\nTu pedido es:\n" +
      resumen +
      buildResumenFooter(order, totals, order.domicilioTexto) +
      "\n\n📝 Si deseas una observación escríbela, o elige:",
      [
        { id: "confirmar", title: "Confirmar" },
        { id: "agregar_mas", title: "Agregar mas" },
        { id: "eliminar", title: "Eliminar" }
      ]
    );
    return res.sendStatus(200);
  }

} else if (currentOrder?.step === "esperando_tipo_entrega") {
  if (lower === "domicilio" || lower.includes("domicilio")) {
    updateOrderDeliveryType(phone, "domicilio");
    updateOrderStep(phone, "esperando_sucursal");
    currentOrder = getOrder(phone)!;

    await sendWhatsAppButtons(phone,
      "Elige la sucursal más cercana a tu destino. Esto hace tu domicilio más económico 🛵",
      [
        { id: "a", title: "La Villa 🏪" },
        { id: "b", title: "Av. Circunvalar 🏪" }
      ]
    );
    return res.sendStatus(200);

  } else if (lower === "recoger" || lower.includes("recoger") || lower.includes("tienda")) {
    updateOrderDeliveryType(phone, "recoger");
    updateOrderStep(phone, "esperando_sucursal");
    currentOrder = getOrder(phone)!;

    await sendWhatsAppButtons(phone,
      "Elige la sucursal más cercana a tu destino. Esto hace tu domicilio más económico 🛵",
      [
        { id: "a", title: "La Villa 🏪" },
        { id: "b", title: "Av. Circunvalar 🏪" }
      ]
    );
    return res.sendStatus(200);

  } else {
    await sendWhatsAppButtons(phone,
      "¿Como deseas recibir tu pedido?",
      [
        { id: "domicilio", title: "Domicilio" },
        { id: "recoger", title: "Recoger en tienda" }
      ]
    );
    return res.sendStatus(200);
  }
} else if (currentOrder?.step === "esperando_direccion") {
  // Detectar mensaje de ubicación (location pin de WhatsApp)
  if (messageData.type === "location" && messageData.location?.latitude && messageData.location?.longitude) {
    const { latitude, longitude } = messageData.location;
    let direccionGeocoded = `${latitude},${longitude}`;

    const mapsKey = process.env.GOOGLE_MAPS_API_KEY;
    if (mapsKey) {
      try {
        const geoRes = await fetch(
          `https://maps.googleapis.com/maps/api/geocode/json?latlng=${latitude},${longitude}&key=${mapsKey}`
        );
        const geoData = await geoRes.json() as any;
        if (geoData.results?.[0]?.formatted_address) {
          direccionGeocoded = geoData.results[0].formatted_address;
        }
      } catch (e) {
        console.error("❌ Error geocoding location:", e);
      }
    }

    updateOrderAddress(phone, direccionGeocoded);
    const orderForCoords = getOrder(phone);
    if (orderForCoords) orderForCoords.locationCoords = { latitude, longitude };
  } else {
    // Bloqueo Dosquebradas: opciones tras el aviso
    if (lower === "otra_direccion_dq") {
      updateOrderStep(phone, "esperando_direccion");
      currentOrder = getOrder(phone)!;
      await sendWhatsAppMessage(phone, "Perfecto 👍 Escríbeme una dirección en *Pereira* o compárteme tu ubicación 📍");
      return res.sendStatus(200);
    }
    if (lower === "recoger_villa_dq") {
      updateOrderDeliveryType(phone, "recoger");
      currentOrder = getOrder(phone)!;
      currentOrder.sucursal = "la_villa";
      currentOrder.direccion = undefined;
      currentOrder.valorDomicilio = 0;
      currentOrder.domicilioTexto = undefined;
      updateOrderStep(phone, "esperando_confirmacion");
      currentOrder = getOrder(phone)!;
      const orderRc = getOrder(phone)!;
      const totalsRc = calculateTotal(orderRc);
      const resumenRc = orderRc.items.map((item: any) => formatLineaItem(item)).join("\n");
      await sendWhatsAppButtons(phone,
        "Perfecto 👌 Recoges en *La Villa* 🏪\n\nTu pedido es:\n" + resumenRc +
        buildResumenFooter(orderRc, totalsRc, orderRc.domicilioTexto) +
        "\n\n📝 Si deseas una observación escríbela, o elige:",
        [
          { id: "confirmar", title: "Confirmar" },
          { id: "agregar_mas", title: "Agregar mas" },
          { id: "eliminar", title: "Eliminar" }
        ]
      );
      return res.sendStatus(200);
    }
    // Manejar botones de cancelar domicilio
    if (lower === "recoger_en_vez") {
      updateOrderDeliveryType(phone, "recoger");
      currentOrder = getOrder(phone)!;
      currentOrder.valorDomicilio = 0;
      updateOrderStep(phone, "esperando_sucursal");
      currentOrder = getOrder(phone)!;
      await sendWhatsAppButtons(phone, "¿En cuál sucursal recoges?", [
        { id: "a", title: "La Villa 🏪" },
        { id: "b", title: "Av. Circunvalar 🏪" }
      ]);
      return res.sendStatus(200);
    }
    if (lower === "cancelar_pedido_dir") {
      clearOrder(phone);
      await sendWhatsAppMessage(phone, "Tu pedido ha sido cancelado 😊 ¡Cuando quieras volver a pedir, estamos aquí!");
      return res.sendStatus(200);
    }

    // Detectar intención de cancelar domicilio
    const esCancelarDomicilio =
      lower.includes("cancel") ||
      lower.includes("no quiero") ||
      lower.includes("muy caro") ||
      lower === "caro" ||
      lower.includes("no lo quiero") ||
      (lower.includes("cambiar") && lower.includes("tienda"));

    if (esCancelarDomicilio) {
      await sendWhatsAppButtons(phone,
        "Entendido 😊 ¿Deseas recoger en tienda en su lugar?",
        [
          { id: "recoger_en_vez", title: "🏪 Recoger en tienda" },
          { id: "cancelar_pedido_dir", title: "❌ Cancelar pedido" }
        ]
      );
      return res.sendStatus(200);
    }

    // El cliente está tratando de agregar otro producto en vez de dar la dirección
    // (ej. "y 1 crepe mexicano") → agregarlo al pedido y volver a pedir la dirección.
    // Si el texto ya parece una dirección (trae palabras tipo torre/apto/barrio, o el patrón
    // numérico típico "37-68"), NO tratarlo como producto — evita que una dirección que por
    // casualidad menciona una palabra del menú (ej. "palo de agua") se registre como pedido de Agua.
    const pareceDireccionDir = esObservacionDireccion(text) || /\d+\s*#?\s*\d+\s*-\s*\d+/.test(text);
    const intentoProductoDir = pareceDireccionDir ? [] : parseOrder(text).items;
    if (intentoProductoDir.length > 0) {
      createOrUpdateOrder(phone, intentoProductoDir);
      const nombresAgregadosD = intentoProductoDir.map((i: any) => i.producto).join(", ");
      await sendWhatsAppMessage(phone, `➕ Agregué *${nombresAgregadosD}* a tu pedido.\n\nAhora sí, envíame tu dirección 📍 (o tu ubicación).`);
      return res.sendStatus(200);
    }

    // Validar que el texto parece una dirección real
    const PALABRAS_INVALIDAS_DIR = new Set(["hola", "si", "sí", "ok", "espera", "espérame", "esperame", "bueno", "bien", "ya", "dale", "listo", "claro", "no", "momento", "ahorita", "ahora", "gracias", "ok gracias", "muchas gracias", "perfecto", "entendido"]);
    // Quitar cortesías y la palabra "domicilio" para no confundir el geocoding
    const direccionLimpia = text
      // Si el cliente repitió el pedido junto a la dirección ("...domicilio/pedido de <productos> ... para <dirección>")
      // quitar todo el preámbulo hasta el "para" que introduce la dirección real
      .replace(/^.*\b(?:domicilio|pedido)\s+de\b.*?\bpara\b/i, " ")
      .replace(/\bbuen[oa]s?\s*(noches?|tardes?|d[ií]as?)\b/gi, " ")
      .replace(/\b(buen[oa]s|hola|gracias|por\s*favor|porfa(?:vor)?)\b/gi, " ")
      .replace(/\bun[ao]?\s+domicilio\s+(para|a|en|hacia|hasta)\b/gi, " ")
      .replace(/\bdomicilio\b/gi, " ")
      .replace(/^[\s.,:;¡!¿?\-]+/, "")
      .replace(/\s+/g, " ")
      .trim();
    const direccionFinal = limpiarDireccionGuardada(direccionLimpia.length >= 5 ? direccionLimpia : text.trim());
    const textoDirLimpio = direccionFinal;
    const tieneDigito = /\d/.test(textoDirLimpio);
    const tieneKeywordDir = /\b(calle|carrera|carr|cll|cra|cr|av\b|avenida|diagonal|transversal|circular|autopista|variante|barrio|conjunto|urbanizacion|urbanización|manzana|km|kilómetro|kilómetros|#|nro|no\.)\b/i.test(textoDirLimpio);
    const palabrasDir = textoDirLimpio.split(/\s+/).filter(Boolean);
    const tienePOI = /\b(centro\s+comercial|c\.?\s?c\.?|mall|megacentro|unicentro|arboleda|ciudad\s+victoria|plaza|ciudadela|condominio|edificio|torre|conjunto|urbanizaci[oó]n|local|vereda|sector|parque|km|kil[oó]metro)\b/i.test(textoDirLimpio);
    // Parece dirección: número, keyword de calle, POI, o ≥2 palabras (nombre propio de lugar).
    // Si Google luego no la ubica, se rechaza con guía (ver noEncontrada más abajo).
    const pareceDireccion = tieneDigito || tieneKeywordDir || tienePOI || palabrasDir.length >= 2;
    const esDirInvalida = textoDirLimpio.length < 5 || PALABRAS_INVALIDAS_DIR.has(textoDirLimpio.toLowerCase()) || !pareceDireccion;
    if (esDirInvalida) {
      await sendWhatsAppMessage(phone, "No encontré una dirección válida 📍 Por favor escríbela así:\n\nCalle 12 #33-10, barrio Los Álamos");
      return res.sendStatus(200);
    }
    updateOrderAddress(phone, direccionFinal);
    // La dirección escrita tiene prioridad sobre coords GPS anteriores
    const orderTxt = getOrder(phone);
    if (orderTxt) orderTxt.locationCoords = undefined;
  }

  const order = getOrder(phone)!;

  // Limpiar valores stale antes de recalcular
  order.valorDomicilio = undefined;
  order.distanciaKm = undefined;
  order.domicilioTexto = undefined;

  const isGpsPin = !!order.locationCoords;
  let valorDomicilio = 4500;
  let descripcionDomicilio = "";
  let fueraDeRango = false;
  let noEncontrada = false;
  let esDqDir = false;
  try {
    const addressToCalc = order.locationCoords
      ? `${order.locationCoords.latitude},${order.locationCoords.longitude}`
      : (order.direccion || text);
    // El pin GPS pasa coordenadas a calcularDomicilio; se pasa la dirección geocodificada aparte
    // para poder detectar "Dosquebradas" y aplicar el recargo también con ubicación GPS.
    const calculo = await calcularDomicilio(addressToCalc, order.sucursal || "la_villa", calculateTotal(order).subtotal, order.direccion || "");
    fueraDeRango = !!calculo.fueraDeRango;
    noEncontrada = !!calculo.noEncontrada;
    esDqDir = !!calculo.dosquebradas;
    valorDomicilio = calculo.valorDomicilio;
    descripcionDomicilio = calculo.descripcion;
    order.valorDomicilio = valorDomicilio;
    order.distanciaKm = calculo.distanciaKm;
    order.domicilioTexto = calculo.descripcion;
  } catch (e) {
    console.log("Error calculando domicilio:", e);
  }

  // Cierre Circunvalar: bloquear domicilios a Dosquebradas
  if (await bloquearDosquebradas(phone, order, { dosquebradas: esDqDir }, res)) { currentOrder = getOrder(phone)!; return res.sendStatus(200); }

  // Tope de distancia: geocoding poco fiable en dirección de texto → no cotizar, pedir GPS/reescribir
  if (fueraDeRango && !isGpsPin) {
    order.valorDomicilio = undefined;
    order.distanciaKm = undefined;
    order.domicilioTexto = undefined;
    updateOrderStep(phone, "esperando_direccion");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppMessage(phone,
      "No pude calcular bien el domicilio para esa dirección 📍 (me da una distancia muy lejana, parece de otra ciudad).\n\n" +
      "Por favor compárteme tu *ubicación GPS* 📍 o escríbeme la dirección de nuevo con barrio y ciudad.\n\n" +
      "Si continúa, un asesor te confirma el valor 😊"
    );
    return res.sendStatus(200);
  }

  // Google no ubicó la dirección de texto → pedir más detalle / GPS (no cobrar base a ciegas)
  if (noEncontrada && !isGpsPin) {
    order.valorDomicilio = undefined;
    order.distanciaKm = undefined;
    order.domicilioTexto = undefined;
    updateOrderStep(phone, "esperando_direccion");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppMessage(phone,
      "No encontré esa dirección 📍 Escríbela con más detalle (calle, número y barrio) así:\n\nCalle 12 #33-10, barrio Los Álamos\n\nO compárteme tu *ubicación GPS* 📍");
    return res.sendStatus(200);
  }

  if (isGpsPin) {
    // Guardar snapshot GPS para comparar si el cliente cambia a dirección texto
    order.gpsDistanciaKm = order.distanciaKm || 0;
    order.gpsSnapshot = {
      direccion: order.direccion || "",
      coords: order.locationCoords!,
      valorDomicilio: order.valorDomicilio || 4500,
      domicilioTexto: order.domicilioTexto || "",
      distanciaKm: order.distanciaKm || 0
    };
  } else if (order.gpsDistanciaKm && order.gpsDistanciaKm > 0 && (order.distanciaKm || 0) > order.gpsDistanciaKm * 2) {
    // Dirección texto resulta más del doble de lejos que el pin GPS → advertir
    updateOrderStep(phone, "esperando_confirmacion_direccion");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      `La dirección que ingresaste queda a ${order.distanciaKm}km 📍\n\n` +
      `_Tu ubicación GPS inicial era de ${order.gpsDistanciaKm}km._\n\n` +
      `¿Es correcta esta dirección o prefieres usar tu ubicación GPS?`,
      [
        { id: "confirmar_dir_texto", title: "✏️ La dirección es correcta" },
        { id: "usar_gps_dir",        title: "📍 Usar mi GPS" }
      ]
    );
    return res.sendStatus(200);
  }

  updateOrderStep(phone, "esperando_confirmacion_direccion");
  currentOrder = getOrder(phone)!;

  const distanciaGrande = (order.distanciaKm || 0) > 8;
  const notaGPS = (distanciaGrande && !isGpsPin)
    ? `\n\n⚠️ _La distancia calculada es de ${order.distanciaKm}km. Si tu barrio está más cerca, compártenos tu ubicación GPS 📍 para mayor precisión._`
    : "";

  await sendWhatsAppButtons(phone,
    `¿Es correcta esta dirección? 📍\n\n*${order.direccion}*` +
    (descripcionDomicilio ? `\n\n${descripcionDomicilio}` : "") +
    `\n💵 Domicilio: $${valorDomicilio.toLocaleString("es-CO")}` +
    notaGPS,
    [
      { id: "a", title: "Confirmar ✅" },
      { id: "b", title: "Corregir ✏️" },
      { id: "c", title: "Complementar 📝" }
    ]
  );
  return res.sendStatus(200);
} else if (currentOrder?.step === "esperando_confirmacion") {
  const CONFIRMAR_EC = new Set(["confirmar", "a", "1", "confirmar_dir_texto"]);
  if (esBoton && CONFIRMAR_EC.has(lower)) {
    currentOrder.cartFreeTextAttempts = 0;
    // Guardar nombre del perfil si el pedido no tiene nombre aún
    if (customer?.name && !currentOrder.nombre) {
      updateOrderName(phone, customer.name);
      currentOrder = getOrder(phone)!;
    }

    // Nunca avanzar si no hay nombre
    if (!currentOrder.nombre) {
      updateOrderStep(phone, "esperando_nombre");
      currentOrder = getOrder(phone)!;
      await sendWhatsAppMessage(phone, "Antes de continuar, ¿cuál es tu nombre?");
      return res.sendStatus(200);
    }

    if (currentOrder.tipoEntrega === "domicilio" && !currentOrder.direccion) {
      if (tieneUltimaDir) {
        updateOrderStep(phone, "esperando_confirmacion_direccion");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppButtons(phone,
          `¿Deseas enviar a tu direccion anterior?\n📍 ${customer.last_address}`,
          [
            { id: "a", title: "Si, esa misma" },
            { id: "b", title: "No, cambiarla" }
          ]
        );
        return res.sendStatus(200);
      } else {
        updateOrderStep(phone, "esperando_direccion");
        currentOrder = getOrder(phone)!;
        replyMessage = "Envíame tu ubicación 📍 para mayor exactitud, o escríbeme tu dirección.";
        await sendWhatsAppMessage(phone, replyMessage);
        return res.sendStatus(200);
      }
    }

    updateOrderStep(phone, "esperando_factura");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      "¿Necesitas factura electrónica?",
      [
        { id: "factura_si", title: "Sí, la necesito 🧾" },
        { id: "factura_no", title: "No, gracias" }
      ]
    );
    return res.sendStatus(200);

  } else if (esBoton && (lower === "eliminar" || lower === "b")) {
    currentOrder.cartFreeTextAttempts = 0;
    updateOrderStep(phone, "retirando_productos");
    currentOrder = getOrder(phone)!;

    const resumen = currentOrder.items
      .map((item: any, index: number) =>
        `* ${index + 1}. ${item.producto}${item.variante ? " - " + item.variante : ""}`
      )
      .join("\n");

    replyMessage =
      "Perfecto 👍\n\n" +
      "¿Qué producto deseas retirar?\n\n" +
      resumen +
      "\n\nRespóndeme con el número del producto, o escribe *todos* para vaciar el pedido.";

  } else if (esBoton && lower === "agregar_mas") {
    currentOrder.cartFreeTextAttempts = 0;
    updateOrderStep(phone, "armando_pedido");
    currentOrder = getOrder(phone)!;

    replyMessage =
      "Perfecto 👌\n\n" +
      "¿Qué deseas agregar?\n\n" +
      "Puedes escribir otra crepe, bebida, topping o hacer una observación.";

  } else if (esBoton && (lower === "d" || lower === "4")) {
    currentOrder.cartFreeTextAttempts = 0;
    updateOrderStep(phone, "esperando_observacion_general");
    currentOrder = getOrder(phone)!;

    replyMessage =
      "Perfecto 👌\n\n" +
      "Escríbeme la observación para tu pedido 😊";

  } else {
    // Pregunta por el total del pedido → mostrarlo
    const esPreguntaTotalEC =
      lower.includes("cuanto seria") || lower.includes("cuánto sería") ||
      lower.includes("cuanto es") || lower.includes("cuánto es") ||
      lower.includes("cuanto va") || lower.includes("cuánto va") ||
      lower.includes("cuanto queda") || lower.includes("cuánto queda") ||
      lower.includes("cuanto sale") || lower.includes("cuánto sale") ||
      lower.includes("cuanto cuesta") || lower.includes("cuánto cuesta") ||
      lower.includes("valor total") || lower.includes("total") ||
      lower === "cuanto" || lower === "cuánto";
    if (esPreguntaTotalEC) {
      const totalsEC2 = calculateTotal(currentOrder);
      const resumenEC2 = currentOrder.items.map((item: any) => formatLineaItem(item)).join("\n");
      await sendWhatsAppButtons(phone,
        "Tu pedido es:\n" + resumenEC2 +
        buildResumenFooter(currentOrder, totalsEC2, currentOrder.domicilioTexto) +
        "\n\n¿Qué deseas hacer?",
        [
          { id: "confirmar",   title: "✅ Confirmar" },
          { id: "agregar_mas", title: "➕ Agregar" },
          { id: "eliminar",    title: "🗑️ Quitar" }
        ]
      );
      return res.sendStatus(200);
    }
    // El cliente indica que el pedido está mal → ofrecer corregir
    const esPedidoMalEC =
      lower.includes("esta mal") || lower.includes("está mal") ||
      lower.includes("mal el pedido") || lower.includes("pedido mal") ||
      lower.includes("incorrecto") || lower.includes("equivocado") ||
      lower.includes("no es asi") || lower.includes("no es así") ||
      lower.includes("no es eso") || lower.includes("esta malo");
    if (esPedidoMalEC) {
      await sendWhatsAppButtons(phone,
        "¡Lo corregimos! 😊 ¿Qué deseas hacer con tu pedido?",
        [
          { id: "eliminar",    title: "🗑️ Quitar producto" },
          { id: "agregar_mas", title: "➕ Agregar producto" },
          { id: "4",           title: "📝 Observación" }
        ]
      );
      return res.sendStatus(200);
    }
    // Si es una pregunta → mantener el conteo/escalada actual
    const esPreguntaConf = text.includes("?") ||
      /^(ya|cuándo|cuando|puedo|puedes|me puedes|cual|cuál|donde|dónde|como|cómo|qué |que )/i.test(text.trim());
    if (esPreguntaConf) {
      currentOrder.cartFreeTextAttempts = (currentOrder.cartFreeTextAttempts || 0) + 1;
      if (currentOrder.cartFreeTextAttempts >= 3) {
        currentOrder.cartFreeTextAttempts = 0;
        updateOrderStep(phone, "esperando_asesor");
        currentOrder = getOrder(phone)!;
        await sendWhatsAppMessage(phone, "Voy a conectarte con un asesor que puede ayudarte mejor 😊");
        sendWhatsAppMessage("573151913928", `💬 Cliente necesita ayuda con carrito\n👤 ${currentOrder.nombre || phone}\n📞 ${phone}`).catch(() => {});
      } else {
        await sendWhatsAppButtons(phone, "¿Qué deseas hacer? 😊", [
          { id: "agregar_mas", title: "➕ Agregar" },
          { id: "eliminar",    title: "🗑️ Quitar" },
          { id: "4",           title: "📝 Observación" }
        ]);
      }
      return res.sendStatus(200);
    }
    // Fallback IA: cualquier texto libre no manejado → Gemini resuelve (corrección, swap de
    // ingrediente misma categoría, pregunta del menú). Último recurso antes de "¿Qué deseas hacer?".
    if (await editarCarritoPorVoz(phone, text)) {
      return res.sendStatus(200);
    }
    // Método de pago escrito aquí NO es observación (aunque traiga montos/texto extra, ej:
    // "80,000 Nequi 4,900 efectivo" o "Nequi 3207218267"). Guiar a confirmar primero y no
    // archivarlo como observación. Se recuerda la porción en efectivo para el saldo del comprobante.
    const mencionaPagoConf = /\b(efectivo|nequi|daviplata|bancolombia|transferencia|llave|contra\s*entrega|contraentrega)\b/i.test(lower);
    if (mencionaPagoConf) {
      const mixConf = parsePagoMixto(text);
      if (mixConf?.efectivo) currentOrder.pagoEfectivoParcial = mixConf.efectivo;
      if (mixConf?.transferencia) currentOrder.pagoTransferParcial = mixConf.transferencia;
      const anotado = (mixConf?.efectivo || mixConf?.transferencia) ? "Anoté tu forma de pago 👍 " : "";
      await sendWhatsAppButtons(phone,
        anotado + "Primero *confirma* tu pedido y enseguida seguimos con el pago 😊",
        [
          { id: "confirmar",   title: "✅ Confirmar" },
          { id: "agregar_mas", title: "➕ Agregar" },
          { id: "eliminar",    title: "🗑️ Quitar" }
        ]
      );
      return res.sendStatus(200);
    }
    // Adiciones ("adicional de X") + observaciones ("sin X") como texto libre → al último ítem
    currentOrder.cartFreeTextAttempts = 0;
    const modConf = modificarItemPorTexto(currentOrder, text);
    if (modConf) {
      currentOrder = getOrder(phone)!;
      const partesConf: string[] = [];
      if (modConf.agregados.length) partesConf.push("➕ " + modConf.agregados.join(", "));
      if (modConf.obs) partesConf.push("📝 " + modConf.obs);
      const resumenConf = currentOrder.items.map((i: any) => formatLineaItem(i, true)).join("\n");
      await sendWhatsAppButtons(phone,
        `Anotado ✅ ${partesConf.join(" · ")}\n\n${resumenConf}\n\n¿Qué deseas hacer?`,
        [
          { id: "confirmar",   title: "✅ Confirmar" },
          { id: "agregar_mas", title: "➕ Agregar" },
          { id: "eliminar",    title: "🗑️ Quitar" }
        ]
      );
      return res.sendStatus(200);
    }
    // Texto libre (no pregunta) → guardarlo como observación del pedido. Si parece un complemento
    // de dirección (casa/apto/torre/piso...), anexarlo directo a order.direccion (igual que el paso
    // dedicado esperando_complemento_direccion) para que sí llegue a la confirmación final, al
    // aviso de sucursal y al ticket de cocina — observacionDireccion casi no se lee en esos lugares.
    if (esObservacionDireccion(text)) {
      if (currentOrder.direccion && !currentOrder.direccion.includes(text.trim())) {
        currentOrder.direccion = currentOrder.direccion + " — " + text.trim();
      }
    } else {
      updateOrderGeneralNotes(phone, text);
    }
    await sendWhatsAppButtons(phone,
      `Anotado ✅ "${text}"\n\n¿Qué deseas hacer?`,
      [
        { id: "confirmar",   title: "✅ Confirmar" },
        { id: "agregar_mas", title: "➕ Agregar" },
        { id: "eliminar",    title: "🗑️ Quitar" }
      ]
    );
    return res.sendStatus(200);
  }
} else if (currentOrder?.step === "retirando_productos") {
  const order = getOrder(phone)!;

  // Eliminar TODOS los productos → vaciar el pedido
  const esEliminarTodos = lower === "todos" || lower === "todas" || lower === "todo" ||
    lower.includes("eliminar todo") || lower.includes("quitar todo") || lower.includes("borrar todo") ||
    lower.includes("elimina todo") || lower.includes("quita todo") || lower.includes("vaciar") ||
    lower.includes("todos los productos") || lower.includes("todo el pedido");
  if (esEliminarTodos && order.items.length > 0) {
    limpiarCamposPedido(order);
    updateOrderStep(phone, "armando_pedido");
    currentOrder = getOrder(phone)!;
    if (customer?.name) updateOrderName(phone, customer.name);
    await sendWhatsAppMessage(phone,
      "Listo 👍 Quité *todos* los productos, tu pedido quedó vacío.\n\n¿Qué deseas pedir? 🥞");
    return res.sendStatus(200);
  }

  // El cliente se arrepintió de eliminar → volver a confirmación sin quitar nada
  const esCancelarRetiro =
    lower === "confirmar" || lower.includes("confirmar") ||
    lower === "cancelar" || lower.includes("cancelar") ||
    lower === "volver" || lower === "atras" || lower === "atrás" ||
    lower === "ninguno" || lower === "ninguna" || lower === "no" ||
    lower.includes("no quiero") || lower.includes("dejalo") || lower.includes("dejar asi") ||
    lower.includes("asi esta bien") || lower.includes("asi esta") || lower.includes("esta bien") || lower.includes("está bien") ||
    lower === "agregar_mas" || lower === "agregar";
  if (esCancelarRetiro && order.items.length > 0) {
    const totals = calculateTotal(order);
    const resumen = order.items.map((item: any) => formatLineaItem(item)).join("\n");
    updateOrderStep(phone, "esperando_confirmacion");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      "Perfecto 👌\n\nTu pedido es:\n" + resumen +
      buildResumenFooter(order, totals, order.domicilioTexto) +
      "\n\n¿Qué deseas hacer?",
      [
        { id: "confirmar",   title: "✅ Confirmar" },
        { id: "agregar_mas", title: "➕ Agregar" },
        { id: "eliminar",    title: "🗑️ Quitar" }
      ]
    );
    return res.sendStatus(200);
  }

  // Varios números en un solo mensaje (ej. "3, 4" o "3\n4") → retirar todos de una vez.
  const numerosVarios: number[] = lower.trim().match(/^\d+(?:[\s,;y]+\d+)+$/)
    ? Array.from(new Set<number>(lower.trim().split(/[\s,;y]+/).map((n: string) => Number(n) - 1)))
        .filter((i: number) => i >= 0 && i < order.items.length)
    : [];
  if (numerosVarios.length > 1) {
    numerosVarios.sort((a: number, b: number) => b - a).forEach((i: number) => order.items.splice(i, 1));
    currentOrder = getOrder(phone)!;

    if (!order.items || order.items.length === 0) {
      limpiarCamposPedido(order);
      updateOrderStep(phone, "armando_pedido");
      currentOrder = getOrder(phone)!;
      if (customer?.name) updateOrderName(phone, customer.name);
      await sendWhatsAppMessage(phone,
        "Listo 👍 Ya retiré esos productos.\n\nTu pedido quedó vacío.\n\n¿Qué deseas pedir?");
      return res.sendStatus(200);
    }
    const totalsVarios = calculateTotal(order);
    const resumenVarios = order.items.map((item: any) => formatLineaItem(item)).join("\n");
    updateOrderStep(phone, "esperando_confirmacion");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      "Perfecto 👌\n\nTu pedido actualizado es:\n" + resumenVarios +
      buildResumenFooter(order, totalsVarios, order.domicilioTexto) +
      "\n\n¿Qué deseas hacer?",
      [
        { id: "confirmar",   title: "✅ Confirmar" },
        { id: "agregar_mas", title: "➕ Agregar" },
        { id: "4",           title: "📝 Observación" }
      ]
    );
    return res.sendStatus(200);
  }

  const index = Number(lower) - 1;

  if (!Number.isNaN(index) && index >= 0 && index < order.items.length) {
    order.items.splice(index, 1);
    currentOrder = getOrder(phone)!;

    if (!order.items || order.items.length === 0) {
      limpiarCamposPedido(order);
      updateOrderStep(phone, "armando_pedido");
      currentOrder = getOrder(phone)!;
        if (customer?.name) {
        updateOrderName(phone, customer.name);
      }

      replyMessage =
        "Listo 👍 Ya retiré ese producto.\n\n" +
        "Tu pedido quedó vacío.\n\n" +
        "¿Qué deseas pedir?";
    } else {
      const totals = calculateTotal(order);

      const resumen = order.items.map((item: any) => formatLineaItem(item)).join("\n");
      updateOrderStep(phone, "esperando_confirmacion");
      currentOrder = getOrder(phone)!;

    await sendWhatsAppButtons(phone,
  "Perfecto 👌\n\nTu pedido actualizado es:\n" +
  resumen +
  buildResumenFooter(order, totals, order.domicilioTexto) +
  "\n\n¿Qué deseas hacer?",
 [
    { id: "confirmar",   title: "✅ Confirmar" },
    { id: "agregar_mas", title: "➕ Agregar" },
    { id: "4",           title: "📝 Observación" }
  ]
);
return res.sendStatus(200);
    }
  } else if (!Number.isNaN(Number(lower)) && Number(lower) < 1) {
    const resumen = order.items
      .map((item: any, i: number) => `* ${i + 1}. ${item.producto}${item.variante ? " - " + item.variante : ""}`)
      .join("\n");
    replyMessage =
      "Los números válidos empiezan en 1 😊\n\n" +
      "Respóndeme con el número del producto a retirar:\n\n" +
      resumen;
  } else {
    const lowerInput = lower.trim();

    // ¿Coincide con el nombre de un extra de algún producto?
    const matchExtra = order.items.find((item: any) =>
      (item.extras || []).some((e: any) => e.nombre.toLowerCase().includes(lowerInput))
    );
    if (matchExtra) {
      const resumen = order.items
        .map((item: any, i: number) => `* ${i + 1}. ${item.producto}${item.variante ? " - " + item.variante : ""}`)
        .join("\n");
      replyMessage =
        `Entiendo 😊 Solo puedo retirar productos completos, no extras individuales.\n\n` +
        `Si deseas quitar ese extra, retira el producto y vuélvelo a agregar sin él.\n\n` +
        `¿Cuál producto deseas eliminar?\n\n` + resumen;
    } else {
      // ¿Coincide con el nombre de un producto?
      const matchIdx = order.items.findIndex((item: any) =>
        item.producto.toLowerCase().includes(lowerInput) ||
        (item.variante || "").toLowerCase().includes(lowerInput)
      );
      if (matchIdx !== -1) {
        order.items.splice(matchIdx, 1);
        currentOrder = getOrder(phone)!;

        if (!order.items || order.items.length === 0) {
          limpiarCamposPedido(order);
          updateOrderStep(phone, "armando_pedido");
          currentOrder = getOrder(phone)!;
          if (customer?.name) updateOrderName(phone, customer.name);
          replyMessage =
            "Listo 👍 Ya retiré ese producto.\n\n" +
            "Tu pedido quedó vacío.\n\n" +
            "¿Qué deseas pedir?";
        } else {
          const totals = calculateTotal(order);
          const resumen = order.items.map((item: any) => formatLineaItem(item)).join("\n");
          updateOrderStep(phone, "esperando_confirmacion");
          currentOrder = getOrder(phone)!;
          await sendWhatsAppButtons(phone,
            "Perfecto 👌\n\nTu pedido actualizado es:\n" +
            resumen +
            buildResumenFooter(order, totals, order.domicilioTexto) +
            "\n\n¿Qué deseas hacer?",
            [
              { id: "confirmar",   title: "✅ Confirmar" },
              { id: "agregar_mas", title: "➕ Agregar" },
              { id: "4",           title: "📝 Observación" }
            ]
          );
          return res.sendStatus(200);
        }
      } else {
        const resumen = order.items
          .map((item: any, i: number) => `* ${i + 1}. ${item.producto}${item.variante ? " - " + item.variante : ""}`)
          .join("\n");
        replyMessage =
          "Por favor respóndeme con el número del producto que deseas retirar:\n\n" +
          resumen;
      }
    }
  }

} else if (currentOrder?.step === "esperando_observacion_general") {

  // Si el cliente envió un ID de botón en vez de texto, volver al menú de carrito
  const esBotoneId = /^[1-5d]$/.test(lower) || ["confirmar","agregar_mas","eliminar","agregar"].includes(lower);
  if (esBotoneId) {
    updateOrderStep(phone, "post_agregar_producto");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone, "¿Qué deseas hacer con tu pedido? 😊", [
      { id: "agregar_mas", title: "Agregar más ➕" },
      { id: "eliminar",    title: "Quitar ➖" },
      { id: "4",           title: "Observación 📝" }
    ]);
    return res.sendStatus(200);
  }

  const texto = text.toLowerCase();

  // 👇 AQUÍ VA LA LÓGICA DE MISMA DIRECCIÓN
  if (
    texto.includes("misma direccion") ||
    texto.includes("misma dirección") ||
    texto === "la misma" ||
    texto === "igual"
  ) {
    
   if (tieneUltimaDir) {
  updateOrderAddress(phone, customer.last_address);
}
  }

  const esPreguntaObs = text.includes("?") ||
    /^(ya|cuándo|cuando|está|esta|es que|me puedes|puedes)\b/i.test(text.trim());
  if (esPreguntaObs) {
    await sendWhatsAppMessage(phone, "Tu pedido está en proceso ✅ ¿Necesitas algo más?");
    return res.sendStatus(200);
  }

  // Si la "observación" en realidad es un pedido de adición real (ej. "con fresas") → cobrarla
  // como extra del último ítem, igual que ya hace el paso de confirmación con texto libre, en vez
  // de guardarla solo como nota sin cobrar. Mismo criterio que esperando_confirmacion: si
  // modificarItemPorTexto detectó algo (extra y/o observación de ítem), ya quedó aplicado ahí —
  // no volver a guardarlo también como observación general para no duplicarlo.
  const modObs = modificarItemPorTexto(currentOrder, text);
  if (modObs) {
    currentOrder = getOrder(phone)!;
    const partesObs: string[] = [];
    if (modObs.agregados.length) partesObs.push("➕ " + modObs.agregados.join(", "));
    if (modObs.obs) partesObs.push("📝 " + modObs.obs);
    const resumenObs = currentOrder.items.map((i: any) => formatLineaItem(i, true)).join("\n");
    updateOrderStep(phone, "esperando_confirmacion");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      `Anotado ✅ ${partesObs.join(" · ")}\n\n${resumenObs}\n\n¿Qué deseas hacer?`,
      [
        { id: "confirmar",   title: "✅ Confirmar" },
        { id: "agregar_mas", title: "➕ Agregar" },
        { id: "eliminar",    title: "🗑️ Quitar" }
      ]
    );
    return res.sendStatus(200);
  }

  if (esObservacionDireccion(text)) {
    // Complemento de dirección (casa/apto/torre/piso...) → anexarlo directo a currentOrder.direccion,
    // igual que el paso dedicado esperando_complemento_direccion, para que sí llegue a la
    // confirmación final, al aviso de sucursal y al ticket de cocina.
    if (currentOrder.direccion && !currentOrder.direccion.includes(text.trim())) {
      currentOrder.direccion = currentOrder.direccion + " — " + text.trim();
    }
  } else {
    updateOrderGeneralNotes(phone, text);
  }
  updateOrderStep(phone, "esperando_confirmacion");
  currentOrder = getOrder(phone)!;

await sendWhatsAppButtons(phone,
  `Anotado ✅ "${text}"\n\n¿Qué deseas hacer?`,
  [
    { id: "confirmar",   title: "✅ Confirmar" },
    { id: "agregar_mas", title: "➕ Agregar" },
    { id: "eliminar",    title: "🗑️ Quitar" }
  ]
);
return res.sendStatus(200);
    } else if (currentOrder?.step === "post_agregar_producto") {

  // Ver menú en medio del pedido
  if (lower === "2" || lower.includes("menu") || lower.includes("menú") || lower.includes("carta") || lower === "ver menu") {
    await sendWhatsAppMessage(phone,
      "Aquí tienes el menú completo 📋\n\nhttps://menu.tecmenu.com\n\nCuando estés listo, elige una opción 😊"
    );
    return res.sendStatus(200);
  }

  const CONFIRMAR_KEYWORDS = new Set(["confirmar", "a", "1"]);
  if (esBoton && CONFIRMAR_KEYWORDS.has(lower)) {
    currentOrder.cartFreeTextAttempts = 0;
    // Upselling al confirmar — una sola vez, solo si aplica. Omitir pedidos de carta digital.
    if (!currentOrder.vieneDeCarta && !currentOrder.upsellingToppingsMostrado) {
      currentOrder.upsellingToppingsMostrado = true;
      const bebidasCatUps = (menu.categorias as any[]).find((c: any) => c.id === "bebidas");
      const bebidasIdsUps: string[] = bebidasCatUps ? (bebidasCatUps.productos as any[]).map((p: any) => p.id) : [];
      const hasBebida = currentOrder.items.some((i: any) => bebidasIdsUps.includes(i.productoId));
      if (!hasBebida) {
        await sendWhatsAppButtons(phone,
          "¿Te gustaría agregar una bebida? 🥤 Tenemos jugos, limonadas y malteadas.",
          [
            { id: "agregar_mas", title: "Sí, agregar ➕" },
            { id: "confirmar", title: "No, confirmar así ✅" }
          ]
        );
        return res.sendStatus(200);
      }
      const allProdsConfUps = (menu.categorias as any[]).reduce((acc: any[], c: any) => acc.concat(c.productos), []);
      const tieneSaladaSinTocineta = currentOrder.items.some((item: any) => {
        const prod = allProdsConfUps.find((p: any) => p.id === item.productoId);
        const ings: string[] = prod?.ingredientes || [];
        const esSalada = prod && !["bebidas", "dulces", "extras"].includes(
          (menu.categorias as any[]).find((c: any) => (c.productos as any[]).some((p: any) => p.id === item.productoId))?.id || ""
        );
        return esSalada && !ings.some((i: string) => i.toLowerCase().includes("tocineta")) &&
          !(item.extras || []).some((e: any) => e.id === "tocineta" || e.id === "extra_tocineta");
      });
      if (tieneSaladaSinTocineta) {
        await sendWhatsAppButtons(phone,
          "¿Le agregas tocineta a tu crepe por solo $5.500? 🥓",
          [
            { id: "agregar_mas", title: "Sí, agregar ➕" },
            { id: "confirmar", title: "No, confirmar así ✅" }
          ]
        );
        return res.sendStatus(200);
      }
    }

    if (!currentOrder.nombre && !customer?.name) {
      updateOrderStep(phone, "esperando_nombre");
      replyMessage =
        "Perfecto 👍\n\nAntes de continuar, ¿cómo es tu nombre?";
      await sendWhatsAppMessage(phone, replyMessage);
      return res.sendStatus(200);
    }

    if (customer?.name && !currentOrder.nombre) {
      updateOrderName(phone, customer.name);
    }

    if (!currentOrder.tipoEntrega) {
      updateOrderStep(phone, "esperando_tipo_entrega");
      await sendWhatsAppButtons(phone,
        "¿Cómo deseas recibir tu pedido?",
        [
          { id: "domicilio", title: "Domicilio 🛵" },
          { id: "recoger",   title: "Recoger en tienda 🏪" }
        ]
      );
      return res.sendStatus(200);
    }

   if (currentOrder.tipoEntrega === "domicilio" && !currentOrder.direccion) {
  if (tieneUltimaDir) {
    updateOrderStep(phone, "esperando_confirmacion_direccion");
    currentOrder = getOrder(phone)!;

  await sendWhatsAppButtons(phone,
  `Perfecto 👍\n\nTu dirección anterior es:\n📍 ${customer.last_address}\n\n¿Deseas enviar a esa dirección?`,
  [
    { id: "a", title: "Sí, esa misma ✅" },
    { id: "b", title: "No, cambiarla 📍" }
  ]
);
return res.sendStatus(200);
  }

  updateOrderStep(phone, "esperando_direccion");
  replyMessage =
    "Perfecto 👍\n\nEnvíame tu ubicación 📍 para mayor exactitud, o escríbeme tu dirección.";
  await sendWhatsAppMessage(phone, replyMessage);
  return res.sendStatus(200);
}

    // Recoger con pedido completo: el resumen ya se mostró → ir directo a factura (evitar doble confirmación)
    if (currentOrder.tipoEntrega === "recoger") {
      updateOrderStep(phone, "esperando_factura");
      currentOrder = getOrder(phone)!;
      await sendWhatsAppButtons(phone,
        "¿Necesitas factura electrónica?",
        [
          { id: "factura_si", title: "Sí, la necesito 🧾" },
          { id: "factura_no", title: "No, gracias" }
        ]
      );
      return res.sendStatus(200);
    }

    updateOrderStep(phone, "esperando_confirmacion");
    currentOrder = getOrder(phone)!;

    const order = getOrder(phone)!;
    const totals = calculateTotal(order);

    const resumen = order.items.map((item: any) => formatLineaItem(item)).join("\n");

   await sendWhatsAppButtons(phone,
  "Perfecto 👌\n\nTu pedido es:\n" +
  resumen +
  buildResumenFooter(order, totals, order.domicilioTexto) +
  "\n\n¿Qué deseas hacer?",
 [
    { id: "confirmar",   title: "✅ Confirmar" },
    { id: "agregar_mas", title: "➕ Agregar" },
    { id: "eliminar",    title: "🗑️ Quitar" }
  ]
);
return res.sendStatus(200);
  } else if (esBoton && lower === "agregar_mas") {
    currentOrder.cartFreeTextAttempts = 0;
    updateOrderStep(phone, "armando_pedido");
    currentOrder = getOrder(phone)!;

    replyMessage =
      "Perfecto 👌\n\n" +
      "¿Qué deseas agregar?\n\n" +
      "Recuerda: un producto por mensaje 😊";

  } else if (esBoton && lower === "eliminar") {
    currentOrder.cartFreeTextAttempts = 0;
    updateOrderStep(phone, "retirando_productos");
    currentOrder = getOrder(phone)!;

    const resumen = currentOrder.items
      .map((item: any, index: number) =>
        `* ${index + 1}. ${item.producto}${item.variante ? " - " + item.variante : ""}`
      )
      .join("\n");

    replyMessage =
      "Perfecto 👍\n\n" +
      "¿Qué producto deseas retirar?\n\n" +
      resumen +
      "\n\nRespóndeme con el número del producto, o escribe *todos* para vaciar el pedido.";

  } else if (esBoton && lower === "4") {
    currentOrder.cartFreeTextAttempts = 0;
    updateOrderStep(phone, "esperando_observacion_general");
    currentOrder = getOrder(phone)!;

    replyMessage =
      "Perfecto 👌\n\n" +
      "Escríbeme la observación para tu pedido 😊";

  } else {
  // Pregunta por el total del pedido → mostrarlo
  const esPreguntaTotalPAP =
    lower.includes("cuanto seria") || lower.includes("cuánto sería") ||
    lower.includes("cuanto es") || lower.includes("cuánto es") ||
    lower.includes("cuanto va") || lower.includes("cuánto va") ||
    lower.includes("cuanto queda") || lower.includes("cuánto queda") ||
    lower.includes("cuanto sale") || lower.includes("cuánto sale") ||
    lower.includes("cuanto cuesta") || lower.includes("cuánto cuesta") ||
    lower.includes("valor total") || lower.includes("total") ||
    lower.includes("la cuenta") || lower.includes("cuenta por favor") ||
    lower.includes("me cobras") || lower.includes("cuanto le debo") || lower.includes("cuánto le debo") ||
    lower === "cuanto" || lower === "cuánto" || lower === "cuenta";
  if (esPreguntaTotalPAP) {
    const totalsPAP = calculateTotal(currentOrder);
    const resumenPAP = currentOrder.items.map((item: any) => formatLineaItem(item, true)).join("\n");
    await sendWhatsAppButtons(phone,
      "Tu pedido va así 😊\n\n" + resumenPAP +
      `\n\n💵 Subtotal: $${totalsPAP.subtotal.toLocaleString("es-CO")}` +
      "\n\n¿Qué deseas hacer?",
      [
        { id: "confirmar",   title: "✅ Confirmar" },
        { id: "agregar_mas", title: "➕ Agregar" },
        { id: "eliminar",    title: "🗑️ Quitar" }
      ]
    );
    return res.sendStatus(200);
  }
  // El cliente indica que el pedido está mal → ofrecer corregir
  const esPedidoMalPAP =
    lower.includes("esta mal") || lower.includes("está mal") ||
    lower.includes("mal el pedido") || lower.includes("pedido mal") ||
    lower.includes("incorrecto") || lower.includes("equivocado") ||
    lower.includes("no es asi") || lower.includes("no es así") ||
    lower.includes("no es eso") || lower.includes("esta malo");
  if (esPedidoMalPAP) {
    await sendWhatsAppButtons(phone,
      "¡Lo corregimos! 😊 ¿Qué deseas hacer con tu pedido?",
      [
        { id: "eliminar",    title: "🗑️ Quitar producto" },
        { id: "agregar_mas", title: "➕ Agregar producto" },
        { id: "4",           title: "📝 Observación" }
      ]
    );
    return res.sendStatus(200);
  }
  // Fallback IA: cualquier texto libre no manejado → Gemini resuelve (corrección, swap de
  // ingrediente misma categoría, pregunta del menú). Último recurso antes de "¿Qué deseas hacer?".
  if (await editarCarritoPorVoz(phone, text)) {
    return res.sendStatus(200);
  }
  currentOrder.cartFreeTextAttempts = (currentOrder.cartFreeTextAttempts || 0) + 1;
  if (currentOrder.cartFreeTextAttempts >= 3) {
    currentOrder.cartFreeTextAttempts = 0;
    updateOrderStep(phone, "esperando_asesor");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppMessage(phone, "Voy a conectarte con un asesor que puede ayudarte mejor 😊");
    sendWhatsAppMessage("573151913928", `💬 Cliente necesita ayuda con carrito\n👤 ${currentOrder.nombre || phone}\n📞 ${phone}`).catch(() => {});
  } else {
    await sendWhatsAppButtons(phone, "¿Qué deseas hacer? 😊", [
      { id: "agregar_mas", title: "➕ Agregar" },
      { id: "eliminar",    title: "🗑️ Quitar" },
      { id: "4",           title: "📝 Observación" }
    ]);
  }
  return res.sendStatus(200);
}

} else if (currentOrder?.step === "esperando_codigo_bono") {

  const codigoIngresado = (text || "").trim();
  const pasoVolver = currentOrder.pasoAntesDeBono || "esperando_pago";
  const bono = await getBonoPorCodigo(codigoIngresado);

  if (!bono || (bono.telefono && bono.telefono !== phone.replace(/\D/g, ""))) {
    updateOrderStep(phone, pasoVolver);
    await sendWhatsAppMessage(phone, "❌ Ese código no es válido o ya venció. Si quieres, sigue con tu pago 😊");
    return res.sendStatus(200);
  }
  if (bono.fecha_expira && new Date(bono.fecha_expira) < new Date()) {
    updateOrderStep(phone, pasoVolver);
    await sendWhatsAppMessage(phone, "❌ Ese código ya venció 😔");
    return res.sendStatus(200);
  }
  if (bono.max_usos != null && Number(bono.usos_totales) >= Number(bono.max_usos)) {
    updateOrderStep(phone, pasoVolver);
    await sendWhatsAppMessage(phone, "❌ Ese código ya alcanzó su límite de usos 😔");
    return res.sendStatus(200);
  }
  if (bono.una_vez_por_cliente && await clienteYaUsoBono(bono.id, phone)) {
    updateOrderStep(phone, pasoVolver);
    await sendWhatsAppMessage(phone, "❌ Ya usaste este bono antes 😊");
    return res.sendStatus(200);
  }

  const orderB = getOrder(phone)!;
  orderB.bonoId = bono.id;
  orderB.bonoCodigo = bono.codigo;
  orderB.bonoPct = Number(bono.descuento_pct);
  updateOrderStep(phone, pasoVolver);
  const tB = calculateTotal(getOrder(phone)!);
  await sendWhatsAppButtons(phone,
    `🎉 ¡Bono *${bono.codigo}* aplicado! −*${bono.descuento_pct}%* (−$${tB.descuento.toLocaleString("es-CO")}).\n\nNuevo total: *$${tB.total.toLocaleString("es-CO")}* 💰\n¿Cómo deseas pagar?`,
    [
      { id: "efectivo", title: "Efectivo 💵" },
      { id: "nequi", title: "Nequi/Daviplata 📱" },
      { id: "bancolombia", title: "Bancolombia/Llave🏦" }
    ]
  );
  return res.sendStatus(200);

} else if (currentOrder?.step === "esperando_pago") {

  // Pago mixto: parte por transferencia + parte en efectivo (ej: "80,000 Nequi 4,900 efectivo").
  // Debe evaluarse ANTES de las ramas efectivo/nequi (que lo tomarían como pago simple).
  const mixPago = parsePagoMixto(text);
  if (mixPago && mixPago.efectivo && mixPago.transferencia) {
    const o = getOrder(phone)!;
    o.pagoEfectivoParcial = mixPago.efectivo;
    o.pagoTransferParcial = mixPago.transferencia;
    updateOrderPayment(phone, (mixPago.metodo === "bancolombia" ? "bancolombia" : "nequi/daviplata") + " + efectivo");
    updateOrderStep(phone, "esperando_comprobante");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      `Perfecto 👍 Pago mixto anotado:\n` +
      `• $${mixPago.transferencia.toLocaleString("es-CO")} por ${mixPago.metodo === "bancolombia" ? "Bancolombia" : "Nequi/Daviplata"}\n` +
      `• $${mixPago.efectivo.toLocaleString("es-CO")} en efectivo contra entrega\n\n` +
      instruccionesPago(getOrder(phone)!),
      [{ id: "listo", title: "Listo, ya pagué ✅" }]
    );
    return res.sendStatus(200);
  }

  // Canje de descuento acumulado (botón o palabra clave)
  if (lower === "usar_descuento" || /(usar|aplicar|canjear)\s*(mi\s*)?(descuento|puntos)|mi descuento/i.test(lower)) {
    const orderD = getOrder(phone)!;
    const yaAplicado = !!orderD.descuentoPct;
    const real = await getDescuento(phone);
    if (!yaAplicado && real > UMBRAL_CANJE) {
      orderD.descuentoPct = real;
      const t = calculateTotal(getOrder(phone)!);
      await sendWhatsAppButtons(phone,
        `🎁 ¡Listo! Apliqué tu *${real}%* de descuento (−$${t.descuento.toLocaleString("es-CO")}).\n\nNuevo total: *$${t.total.toLocaleString("es-CO")}* 💰\n¿Cómo deseas pagar?`,
        [
          { id: "efectivo", title: "Efectivo 💵" },
          { id: "nequi", title: "Nequi/Daviplata 📱" },
          { id: "bancolombia", title: "Bancolombia/Llave🏦" }
        ]
      );
    } else {
      await sendWhatsAppMessage(phone,
        yaAplicado ? "Ya aplicaste tu descuento en este pedido 😊"
        : real > 0
          ? `Tu descuento se activa al superar el *5%* y ahora tienes *${real}%* acumulado. ¡Sigue pidiendo, sumas *1% por cada pedido*! 🥞`
          : "Aún no tienes descuento acumulado 😊 Ganas *1% por cada pedido* entregado.");
    }
    return res.sendStatus(200);
  }

  // Cliente dice que tiene un bono/cupón/código de descuento
  if (/\b(bono|cup[oó]n|c[oó]digo)\b/i.test(lower)) {
    const orderB0 = getOrder(phone)!;
    if (orderB0.descuentoPct || orderB0.bonoPct) {
      await sendWhatsAppMessage(phone, "Ya tienes un descuento aplicado a este pedido 😊");
    } else {
      orderB0.pasoAntesDeBono = "esperando_pago";
      updateOrderStep(phone, "esperando_codigo_bono");
      await sendWhatsAppMessage(phone, "🎟️ Escribe tu código de bono:");
    }
    return res.sendStatus(200);
  }

  if (
    lower.includes("cuanto es") ||
    lower.includes("cuánto es") ||
    lower.includes("cuanto debo") ||
    lower.includes("cuánto debo") ||
    lower.includes("total") ||
    lower.includes("precio")
  ) {
    const order = getOrder(phone)!;
    const totals = calculateTotal(order);

   await sendWhatsAppButtons(phone,
  `El total de tu pedido es: $${totals.total} 😊\n\n¿Cómo deseas pagar?`,
  [
    { id: "efectivo", title: "Efectivo 💵" },
    { id: "nequi", title: "Nequi/Daviplata 📱" },
    { id: "bancolombia", title: "Bancolombia/Llave🏦" }
  ]
);
return res.sendStatus(200);
   } else if (
    lower.includes("datafono") ||
    lower.includes("datáfono") ||
    lower.includes("tarjeta") ||
    lower.includes("credito") ||
    lower.includes("crédito") ||
    lower.includes("debito") ||
    lower.includes("débito")
  ) {
 await sendWhatsAppButtons(phone,
  "Por ahora no tenemos pago con datáfono 😊\n\nPuedes pagar con:",
  [
    { id: "efectivo", title: "Efectivo 💵" },
    { id: "nequi", title: "Nequi/Daviplata 📱" },
    { id: "bancolombia", title: "Bancolombia/Llave🏦" }
  ]
);
return res.sendStatus(200);

  } else if (lower.includes("efectivo")) {
    updateOrderPayment(phone, "efectivo");
    updateOrderStep(phone, "confirmado");
    clearTimeout(inactivityTimers.get(phone));
    inactivityTimers.delete(phone);
    currentOrder = getOrder(phone)!;
    currentOrder.confirmedAt = new Date().toISOString();

    const orderEf = getOrder(phone)!;
    const totalsEf = calculateTotal(orderEf);

    // Consumir el descuento acumulado si se aplicó en este pedido
    if (orderEf.descuentoPct) {
      orderEf.observacionesGenerales = ((orderEf.observacionesGenerales || "") + ` [Descuento ${orderEf.descuentoPct}% aplicado]`).trim();
      resetDescuento(phone).catch(() => {});
    }
    // Consumir el bono aplicado en este pedido
    if (orderEf.bonoId) {
      orderEf.observacionesGenerales = ((orderEf.observacionesGenerales || "") + ` [Bono ${orderEf.bonoCodigo} -${orderEf.bonoPct}%]`).trim();
      registrarCanjeBono(orderEf.bonoId, phone).catch(() => {});
    }

    await upsertCustomer({ phone, name: orderEf.nombre, last_address: orderEf.direccion, last_order: orderEf.items, last_order_at: new Date().toISOString(), last_sucursal: orderEf.sucursal });
    savePedido({ numero_orden: orderEf.numeroOrden, phone, nombre: orderEf.nombre, direccion: orderEf.direccion, items: orderEf.items, subtotal: totalsEf.subtotal, domicilio: totalsEf.domicilio, total: totalsEf.total, forma_pago: "efectivo", sucursal: orderEf.sucursal, tipo_entrega: orderEf.tipoEntrega, canal: orderEf.canal, confirmed_at: orderEf.confirmedAt, estado: 'recibido', factura: orderEf.factura, email_factura: orderEf.emailFactura, viene_de_carta: orderEf.vieneDeCarta, observaciones_generales: orderEf.observacionesGenerales, asesor_intervenido: orderEf.asesorIntervenido }).catch(e => console.error("❌ savePedido:", e));
    if (orderEf.tipoEntrega === "domicilio") {
      const dirEf = (orderEf.direccion || "").trim();
      const INVALIDAS_DIR = new Set(["hola", "si", "sí", "ok", "espera", "bueno", "bien", "ya", "dale", "listo", "claro", "no"]);
      if (dirEf.length < 5 || INVALIDAS_DIR.has(dirEf.toLowerCase())) {
        sendWhatsAppMessage("573151913928", `⚠️ PEDIDO SIN DIRECCIÓN VÁLIDA\n👤 ${orderEf.nombre || "Sin nombre"}\n📞 ${phone}\nPor favor contactar al cliente.`).catch(e => console.error("❌ Alerta dirección:", e));
      }
    }
    try { await handleOperationalRouting(orderEf, totalsEf); } catch (e) { console.error(e); }

    if (orderEf.sucursal === "la_villa" && orderEf.locationCoords) {
      try {
        await sendWhatsAppLocation("573151913928", orderEf.locationCoords.latitude, orderEf.locationCoords.longitude, orderEf.nombre || "Cliente");
      } catch (e) { console.error("❌ Error enviando ubicación a domiciliarios:", e); }
    }

    console.log(`🖨️ PRINTER CHECK (efectivo): sucursal="${orderEf.sucursal}"`);
    if (orderEf.sucursal === "la_villa") {
      despacharComanda({
        nombre: orderEf.nombre || customer?.name || "Cliente",
        telefono: orderEf.telefono,
        subtotal: totalsEf.subtotal,
        domicilio: totalsEf.domicilio,
        total: totalsEf.total,
        direccion: orderEf.direccion || "Recoger en tienda",
        pago: orderEf.formaPago || "No definido",
        tiempoEstimado: orderEf.tipoEntrega === "domicilio" ? "50 min" : "15 min",
        observacion: orderEf.observacionesGenerales || "",
        sucursal: "La Villa",
        numeroOrden: orderEf.numeroOrden
      }, orderEf.items).catch(err => console.error("❌ despacharComanda (efectivo):", err));
    }

    const resumenEf = orderEf.items.map((item: any) => formatLineaItem(item)).join("\n");

    const tiempoEf = orderEf.tipoEntrega === "domicilio" ? "50 min 🚚" : "15 min 🏪";
    if (!orderEf.nombre && customer?.name) updateOrderName(phone, customer.name);

    replyMessage =
      "🔥 Pedido confirmado\n\n" +
      "👤 Nombre: " + (orderEf.nombre || customer?.name || "Cliente") + "\n" +
      "📞 Tel: " + orderEf.telefono + "\n\n" +
      "🧾 Tu pedido:\n" + resumenEf + "\n\n" +
      "💰 Subtotal: $" + totalsEf.subtotal + "\n" +
      (orderEf.tipoEntrega === "domicilio" ? "🚚 Domicilio: $" + totalsEf.domicilio + "\n⚠️ _El costo del domicilio es calculado por Google Maps y puede estar sujeto a ajustes._\n" : "") +
      "💵 Total: $" + totalsEf.total + "\n" +
      (orderEf.observacionesGenerales?.trim() ? "📝 Observación: " + orderEf.observacionesGenerales.trim() + "\n" : "") +
      (orderEf.tipoEntrega === "domicilio" ? "📍 Dirección:\n" + (orderEf.direccion || "No aplica") : "🏪 Recoger en tienda") + "\n\n" +
      "💳 Pago: Efectivo\n" +
      (orderEf.factura ? "📄 Factura: " + orderEf.factura + (orderEf.emailFactura ? " | " + orderEf.emailFactura : "") + "\n" : "") +
      "⏱ Tiempo estimado: " + tiempoEf + "\n" +
      "🕐 Hora: " + new Date().toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: "America/Bogota" }) + "\n\n" +
      "🏪 Sucursal: " + (orderEf.sucursal === "la_villa" ? "La Villa" : orderEf.sucursal === "circunvalar" ? "Av. Circunvalar" : "Por definir") + "\n" +
      "🙏 Gracias por tu pedido en LAS CREPES 🥞";

  } else if (
    lower.includes("datafono") ||
    lower.includes("datáfono") ||
    lower.includes("tarjeta")
  ) {
   await sendWhatsAppButtons(phone,
  "Por ahora no tenemos pago con datáfono 😊\n\nPuedes pagar con:",
  [
    { id: "efectivo", title: "Efectivo 💵" },
    { id: "nequi", title: "Nequi/Daviplata 📱" },
    { id: "bancolombia", title: "Bancolombia/Llave🏦" }
  ]
);
return res.sendStatus(200);
  } else if (lower.includes("nequi")) {
    updateOrderPayment(phone, "nequi/daviplata");
    updateOrderStep(phone, "esperando_comprobante");
    currentOrder = getOrder(phone)!;

    const orderNequi = getOrder(phone)!;
    const totalsNequi = calculateTotal(orderNequi);
    try { await handleOperationalRouting(orderNequi, totalsNequi); } catch (e) { console.error(e); }

    await sendWhatsAppButtons(phone,
      `Perfecto 👌\n\n${instruccionesPago(orderNequi)}`,
      [{ id: "listo", title: "Listo, ya pagué ✅" }]
    );
    return res.sendStatus(200);

  } else if (lower.includes("bancolombia") || lower.includes("transferencia")) {
    updateOrderPayment(phone, "bancolombia");
    updateOrderStep(phone, "esperando_comprobante");
    currentOrder = getOrder(phone)!;

    const orderBanco = getOrder(phone)!;
    const totalsBanco = calculateTotal(orderBanco);
    try { await handleOperationalRouting(orderBanco, totalsBanco); } catch (e) { console.error(e); }

    replyMessage = `Perfecto 👌\n\n${instruccionesPago(orderBanco)}`;

  } else if (
    lower === "eliminar" || lower.includes("modificar") ||
    lower.includes("cambiar pedido") || lower.includes("cambiar el pedido") ||
    lower.includes("hacer un cambio") || lower.includes("hacer cambio") || lower.includes("un cambio") ||
    lower.includes("agregar") || lower.includes("añadir") || lower.includes("anadir") ||
    lower.includes("otra ") || lower.includes("otro ") || lower.includes("una mas") || lower.includes("una más") ||
    lower.includes("cancelar") || lower.includes("volver al menu") || lower.includes("volver al menú") ||
    lower.includes("borrar") || lower.includes("desistir") || lower.includes("no quiero seguir")
  ) {
    const orderVolver = getOrder(phone)!;
    const totalsVolver = calculateTotal(orderVolver);
    const resumenVolver = orderVolver.items.map((item: any) => formatLineaItem(item)).join("\n");
    updateOrderStep(phone, "esperando_confirmacion");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      "Perfecto 👌\n\nTu pedido es:\n" + resumenVolver +
      buildResumenFooter(orderVolver, totalsVolver, orderVolver.domicilioTexto) +
      "\n\n¿Qué deseas hacer?",
      [
        { id: "confirmar",   title: "✅ Confirmar" },
        { id: "agregar_mas", title: "➕ Agregar" },
        { id: "eliminar",    title: "➖ Quitar" },
        { id: "4",           title: "📝 Observación" }
      ]
    );
    return res.sendStatus(200);
  } else if (parseOrder(text).items.length > 0) {
    // El cliente nombró un producto directamente (ej. "1 crepe hawaiana") en vez de usar una
    // palabra clave reconocida — agregarlo y volver a mostrar el carrito, en vez de insistir con
    // el mismo "¿Cómo deseas pagar?" sin reaccionar a lo que escribió.
    const itemsPago = parseOrder(text).items;
    createOrUpdateOrder(phone, itemsPago);
    const orderConProd = getOrder(phone)!;
    const totalsConProd = calculateTotal(orderConProd);
    const resumenConProd = orderConProd.items.map((item: any) => formatLineaItem(item)).join("\n");
    updateOrderStep(phone, "esperando_confirmacion");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      "Perfecto 👌\n\nTu pedido es:\n" + resumenConProd +
      buildResumenFooter(orderConProd, totalsConProd, orderConProd.domicilioTexto) +
      "\n\n¿Qué deseas hacer?",
      [
        { id: "confirmar",   title: "✅ Confirmar" },
        { id: "agregar_mas", title: "➕ Agregar" },
        { id: "eliminar",    title: "➖ Quitar" },
        { id: "4",           title: "📝 Observación" }
      ]
    );
    return res.sendStatus(200);
  } else {
    const quiereAsesorPago =
      lower.includes("asesor") || lower.includes("comunicarme") ||
      lower.includes("hablar") || lower.includes("humano") || lower.includes("persona");
    if (quiereAsesorPago) {
      updateOrderStep(phone, "esperando_asesor");
      currentOrder = getOrder(phone)!;
      const nombreAsesorPago = currentOrder.nombre || customer?.name || phone;
      try {
        await sendWhatsAppMessage("573151913928",
          `💬 CLIENTE NECESITA ASESOR EN PAGO\n👤 ${nombreAsesorPago}\n📞 ${phone}\n💬 "${text}"`
        );
      } catch(e) {}
      await sendWhatsAppMessage(phone,
        "Con gusto te comunico con un asesor 😊\n\nEn breve te contactamos.\n\nO llámanos directamente:\n📞 La Villa: *606 341 3020*\n📞 Circunvalar: *606 345 0257*"
      );
      return res.sendStatus(200);
    }
    const totalsElse = calculateTotal(getOrder(phone)!);
    await sendWhatsAppButtons(phone,
      `El total de tu pedido es $${totalsElse.total.toLocaleString("es-CO")} 💰\n¿Cómo deseas pagar?`,
      [
        { id: "efectivo", title: "Efectivo 💵" },
        { id: "nequi", title: "Nequi/Daviplata 📱" },
        { id: "bancolombia", title: "Bancolombia/Llave🏦" }
      ]
    );
    return res.sendStatus(200);
  }
} else if (currentOrder?.step === "esperando_factura") {
  const esAgregarMasFact = lower === "agregar_mas" || lower === "agregar más" || lower === "agregar mas" || lower === "agregar";
  if (esAgregarMasFact) {
    updateOrderStep(phone, "armando_pedido");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppMessage(phone, "Perfecto 😊 ¿Qué más deseas agregar?\n\nEscríbeme el producto:");
    return res.sendStatus(200);
  }

  const quiereFact = lower === "factura_si" || lower.includes("factura_si") ||
    lower.includes("sí, la necesito") || lower.includes("si, la necesito") ||
    lower.includes("necesito factura") || lower.includes("sí necesito");
  const noQuiereFact = lower === "factura_no" || lower.includes("factura_no") ||
    lower.includes("no, gracias") || lower.includes("no gracias") || lower === "no";

  if (quiereFact) {
    updateOrderStep(phone, "esperando_datos_factura");
    currentOrder = getOrder(phone)!;
    replyMessage = "Por favor envíame tu NIT o cédula y razón social para la factura.";
  } else {
    // factura_no o texto libre → guardar como observación y continuar al pago, salvo que el
    // texto sea sobre descuento/bono (ej. "Aplicar descuento"): eso no es una nota de cocina,
    // así que no se imprime en el ticket — se deja que el flujo de pago lo resuelva normalmente.
    const mencionaDescuentoFact = /descuento|bono|cupon|cupón/i.test(lower);
    if (!noQuiereFact && !esBoton && !mencionaDescuentoFact && text.trim().length > 1) {
      updateOrderGeneralNotes(phone, text.trim());
    }
    updateOrderStep(phone, "esperando_pago");
    currentOrder = getOrder(phone)!;
    const totalsParaPago = calculateTotal(getOrder(phone)!);
    await sendWhatsAppButtons(phone,
      `El total de tu pedido es $${totalsParaPago.total.toLocaleString("es-CO")} 💰\n¿Cómo deseas pagar?`,
      [
        { id: "efectivo", title: "Efectivo 💵" },
        { id: "nequi", title: "Nequi/Daviplata 📱" },
        { id: "bancolombia", title: "Bancolombia/Llave🏦" }
      ]
    );
    await ofrecerDescuentoEnPago(phone);
    await aplicarBonoPersonalEnPago(phone);
    return res.sendStatus(200);
  }

} else if (currentOrder?.step === "esperando_datos_factura") {
  // El cliente está tratando de agregar otro producto en vez de dar el NIT/cédula
  // (ej. "es 1 crepe mexicano") → agregarlo al pedido y volver a pedir el dato de factura.
  const intentoProductoFact = parseOrder(text).items;
  if (intentoProductoFact.length > 0) {
    createOrUpdateOrder(phone, intentoProductoFact);
    const nombresAgregadosF = intentoProductoFact.map((i: any) => i.producto).join(", ");
    await sendWhatsAppMessage(phone, `➕ Agregué *${nombresAgregadosF}* a tu pedido.\n\nAhora sí, envíame tu NIT o cédula y razón social para la factura.`);
    return res.sendStatus(200);
  }
  const orderDf = getOrder(phone)!;
  orderDf.factura = text;
  updateOrderStep(phone, "esperando_email_factura");
  replyMessage = "Gracias 🧾 Ahora envíame tu correo electrónico para la factura.";

} else if (currentOrder?.step === "esperando_email_factura") {
  const orderEm = getOrder(phone)!;
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(text.trim())) {
    replyMessage = "No reconocí ese correo 📧 Por favor escríbelo así:\n\nejemplo@correo.com";
  } else {
    orderEm.emailFactura = text.trim().toLowerCase();
    updateOrderStep(phone, "esperando_pago");
    currentOrder = getOrder(phone)!;
    const totalsEm = calculateTotal(orderEm);
    await sendWhatsAppButtons(phone,
      `El total de tu pedido es $${totalsEm.total.toLocaleString("es-CO")} 💰\n¿Cómo deseas pagar?`,
      [
        { id: "efectivo", title: "Efectivo 💵" },
        { id: "nequi", title: "Nequi/Daviplata 📱" },
        { id: "bancolombia", title: "Bancolombia/Llave🏦" }
      ]
    );
    await ofrecerDescuentoEnPago(phone);
    await aplicarBonoPersonalEnPago(phone);
    return res.sendStatus(200);
  }

} else if (currentOrder?.step === "esperando_comprobante") {

  console.log("🔍 DEBUG COMPROBANTE:", JSON.stringify({
    step: currentOrder?.step,
    type: messageData?.type,
    hasImage: !!messageData?.image,
    imageId: messageData?.image?.id,
    hasDocument: !!messageData?.document,
    sucursal: currentOrder?.sucursal,
    phone: phone
  }));

  const imageId = messageData.image?.id;

  if (imageId) {
    // Si un bono personal se creó DESPUÉS de que el cliente ya había elegido método de pago
    // (quedó fuera de aplicarBonoPersonalEnPago en esperando_pago), aplicarlo ahora, antes de
    // calcular el total final — así no se pierde si llegó mientras esperaba el comprobante.
    await aplicarBonoPersonalEnPago(phone);

    // Llegó imagen — confirmar y reenviar comprobante a la sucursal
    updateOrderStep(phone, "confirmado");
    clearTimeout(inactivityTimers.get(phone));
    inactivityTimers.delete(phone);
    currentOrder = getOrder(phone)!;
    currentOrder.confirmedAt = new Date().toISOString();

    const order = getOrder(phone)!;
    const totals = calculateTotal(order);

    // Porción en efectivo declarada (pago mixto) para el recordatorio "efectivo contra entrega".
    const efectivoParcial = order.pagoEfectivoParcial || 0;

    // Validar con Gemini Vision el monto del comprobante contra lo esperado (no bloquea al
    // cliente en ningún caso; si Gemini falla o no lee nada, simplemente no hay alerta).
    const montoEsperadoComprobante = totals.total - efectivoParcial;
    let alertaMontoComprobante = "";
    try {
      const lecturaComprobante = await validarComprobanteWhatsApp(imageId);
      if (lecturaComprobante && Math.abs(lecturaComprobante.monto - montoEsperadoComprobante) > 500) {
        alertaMontoComprobante =
          `⚠️ *El comprobante parece decir $${lecturaComprobante.monto.toLocaleString("es-CO")}, pero el pedido es $${montoEsperadoComprobante.toLocaleString("es-CO")} — revisar.*\n\n`;
      }
    } catch (e) { console.error("🧾 Error validando comprobante:", e); }

    // Consumir el descuento acumulado si se aplicó en este pedido
    if (order.descuentoPct) {
      order.observacionesGenerales = ((order.observacionesGenerales || "") + ` [Descuento ${order.descuentoPct}% aplicado]`).trim();
      resetDescuento(phone).catch(() => {});
    }
    // Consumir el bono aplicado en este pedido
    if (order.bonoId) {
      order.observacionesGenerales = ((order.observacionesGenerales || "") + ` [Bono ${order.bonoCodigo} -${order.bonoPct}%]`).trim();
      registrarCanjeBono(order.bonoId, phone).catch(() => {});
    }

    await upsertCustomer({
      phone: phone,
      name: order.nombre,
      last_address: order.direccion,
      last_order: order.items,
      last_order_at: new Date().toISOString(),
      last_sucursal: order.sucursal
    });
    savePedido({ numero_orden: order.numeroOrden, phone, nombre: order.nombre, direccion: order.direccion, items: order.items, subtotal: totals.subtotal, domicilio: totals.domicilio, total: totals.total, forma_pago: order.formaPago, sucursal: order.sucursal, tipo_entrega: order.tipoEntrega, canal: order.canal, confirmed_at: order.confirmedAt, estado: 'recibido', factura: order.factura, email_factura: order.emailFactura, viene_de_carta: order.vieneDeCarta, observaciones_generales: order.observacionesGenerales, asesor_intervenido: order.asesorIntervenido }).catch(e => console.error("❌ savePedido:", e));
    if (order.tipoEntrega === "domicilio") {
      const dirComp = (order.direccion || "").trim();
      const INVALIDAS_DIR_C = new Set(["hola", "si", "sí", "ok", "espera", "bueno", "bien", "ya", "dale", "listo", "claro", "no"]);
      if (dirComp.length < 5 || INVALIDAS_DIR_C.has(dirComp.toLowerCase())) {
        sendWhatsAppMessage("573151913928", `⚠️ PEDIDO SIN DIRECCIÓN VÁLIDA\n👤 ${order.nombre || "Sin nombre"}\n📞 ${phone}\nPor favor contactar al cliente.`).catch(e => console.error("❌ Alerta dirección:", e));
      }
    }

    const resumenParaSucursal =
      alertaMontoComprobante +
      "📸 COMPROBANTE DE PAGO\n\n" +
      `👤 ${order.nombre || customer?.name || "Cliente"}\n` +
      `📞 ${phone}\n\n` +
      "🧾 Productos:\n" +
      order.items.map((item: any) => {
        const obsTexto = item.observaciones ? ` (${item.observaciones})` : "";
        const extrasTexto = item.extras && item.extras.length > 0
          ? " +" + item.extras.map((e: any) => e.nombre).join(", +")
          : "";
        return `* ${item.producto}${item.variante ? " - " + item.variante : ""}${obsTexto}${extrasTexto} ×${item.cantidad}`;
      }).join("\n") +
      `\n\n💰 Subtotal: $${totals.subtotal}` +
      (order.tipoEntrega === "domicilio" ? `\n🚚 Domicilio: $${totals.domicilio}` : "") +
      `\n💵 Total: $${totals.total}\n` +
      `💳 Pago: ${order.formaPago}\n` +
      (efectivoParcial > 0 ? `💵 Efectivo contra entrega: $${efectivoParcial.toLocaleString("es-CO")}\n` : "") +
      `🏬 Sucursal: ${order.sucursal === "la_villa" ? "La Villa" : "Av. Circunvalar"}\n` +
      (order.tipoEntrega === "domicilio" && order.direccion ? `📍 Dirección: ${order.direccion}` : "🏪 Recoger en tienda") +
      (order.observacionesGenerales?.trim() ? `\n📝 Observación: ${order.observacionesGenerales.trim()}` : "");

    const DESTINOS_COMPROBANTE = order.sucursal === "circunvalar"
      ? ["573217233342", "573187105601"]
      : ["573151913928", "573207218267"];

    for (const destino of DESTINOS_COMPROBANTE) {
      try {
        await sendWhatsAppMessage(destino, resumenParaSucursal);
        await sendWhatsAppImageById(destino, imageId);
      } catch (e) { console.error(`❌ ERROR reenviando comprobante a ${destino}:`, e); }
    }

    console.log(`🖨️ PRINTER CHECK (comprobante): sucursal="${order.sucursal}"`);
    if (order.sucursal === "la_villa") {
      despacharComanda({
        nombre: order.nombre || customer?.name || "Cliente",
        telefono: order.telefono,
        subtotal: totals.subtotal,
        domicilio: totals.domicilio,
        total: totals.total,
        direccion: order.direccion || "Recoger en tienda",
        pago: order.formaPago || "No definido",
        tiempoEstimado: order.tipoEntrega === "domicilio" ? "50 min" : "15 min",
        observacion: order.observacionesGenerales || "",
        sucursal: "La Villa",
        numeroOrden: order.numeroOrden
      }, order.items).catch(err => console.error("❌ despacharComanda (comprobante):", err));
    }

    const resumenComprobante =
      "🔥 *Tu pedido fue confirmado*\n\n" +
      "🧾 Tu pedido:\n" +
      order.items.map((item: any) => formatLineaItem(item)).join("\n") +
      `\n\n💰 Subtotal: $${totals.subtotal.toLocaleString("es-CO")}` +
      (order.tipoEntrega === "domicilio" ? (totals.domicilio === 0 ? "\n🎉 Domicilio gratis (pedido ≥ $100.000)" : `\n🚚 Domicilio: $${totals.domicilio.toLocaleString("es-CO")}\n⚠️ _El costo del domicilio es calculado por Google Maps y puede estar sujeto a ajustes._`) : "") +
      `\n💵 Total: $${totals.total.toLocaleString("es-CO")}` +
      (order.observacionesGenerales?.trim() ? `\n📝 Observación: ${order.observacionesGenerales.trim()}` : "") +
      (order.direccion ? `\n📍 Dirección: ${order.direccion}` : "") +
      `\n💳 Pago: ${order.formaPago}` +
      (efectivoParcial > 0
        ? `\n\n💵 Recuerda: quedan *$${efectivoParcial.toLocaleString("es-CO")}* en efectivo contra entrega.`
        : "");

    await sendWhatsAppMessage(phone, resumenComprobante);
    replyMessage = "Gracias, comprobante recibido ✅ Tu pedido está en proceso 🔥";

  } else {
    // Mención de descuento/bono mientras se espera el comprobante (ej. un bono nuevo le llegó a
    // mitad del pago y el cliente cree que aplica a ESTE pedido): aclarar en vez de repetir el
    // mensaje genérico de "envía el comprobante" sin responder a lo que preguntó.
    const mencionaDescuento = lower.includes("descuento") || lower.includes("bono") || lower.includes("cupon") || lower.includes("cupón");
    if (mencionaDescuento) {
      // Descuento acumulado (%) pedido DESPUÉS de elegir método de pago: el handler de
      // "usar_descuento" en esperando_pago (más arriba) ya no corre porque el step cambió.
      // Aplicarlo aquí también con el mismo mecanismo (getDescuento/descuentoPct), si no,
      // el cliente recibe "se aplica a tu próxima compra" sin que nada se haya descontado.
      const orderDesc = getOrder(phone)!;
      const yaAplicadoDesc = !!orderDesc.descuentoPct;
      const realDesc = await getDescuento(phone);
      const pideUsarDescuento = lower === "usar_descuento" || /(usar|aplicar|canjear)\s*(mi\s*)?(descuento|puntos)|mi descuento/i.test(lower);
      if (!yaAplicadoDesc && realDesc > UMBRAL_CANJE && pideUsarDescuento) {
        orderDesc.descuentoPct = realDesc;
        const tDesc = calculateTotal(getOrder(phone)!);
        await sendWhatsAppMessage(phone,
          `🎁 ¡Listo! Apliqué tu *${realDesc}%* de descuento (−$${tDesc.descuento.toLocaleString("es-CO")}).\n\nNuevo total: *$${tDesc.total.toLocaleString("es-CO")}* 💰\n\nEnvíame la foto del comprobante del pago 📸`
        );
        return res.sendStatus(200);
      }
      // Si el bono se creó DESPUÉS de elegir el método de pago, aplicarBonoPersonalEnPago (que solo
      // corre al mostrar "¿Cómo deseas pagar?") nunca lo agarró — intentarlo aquí también, así la
      // respuesta ya refleja el total correcto en vez de insistir con el precio sin descuento.
      const teniaBonoAntes = !!getOrder(phone)!.bonoId;
      await aplicarBonoPersonalEnPago(phone);
      const totalsDesc = calculateTotal(getOrder(phone)!);
      const bonoReciénAplicado = !teniaBonoAntes && !!getOrder(phone)!.bonoId;
      await sendWhatsAppMessage(phone, bonoReciénAplicado
        ? `Para completar el pedido con tu descuento ya aplicado, necesito la foto del comprobante del pago de *$${totalsDesc.total.toLocaleString("es-CO")}* 📸`
        : `Ese descuento se aplica automáticamente a tu *próxima* compra 😊\n\nPara completar este pedido necesito la foto del comprobante del pago de *$${totalsDesc.total.toLocaleString("es-CO")}* 📸`
      );
      return res.sendStatus(200);
    }
    // Distinguir "cambiar de método" (o pedir uno distinto) de "re-escribir el mismo método ya elegido".
    // Re-escribir el mismo método NO debe resetear el flujo (si no, el cliente sale de este step y su
    // comprobante deja de reconocerse).
    const metodoActual = (getOrder(phone)!.formaPago || "");
    const cambioIntent =
      lower.includes("cambiar") || lower.includes("cambio de pago") ||
      lower.includes("otro metodo") || lower.includes("otro método") || lower.includes("otra forma");
    const pideNequi = lower.includes("nequi") || lower.includes("daviplata");
    const pideBanco = lower.includes("bancolombia") || lower.includes("transferencia");
    const pideEfectivo = lower.includes("efectivo");
    const pideDistinto = pideEfectivo ||
      (pideNequi && !metodoActual.includes("nequi")) ||
      (pideBanco && metodoActual !== "bancolombia");

    if (cambioIntent || pideDistinto) {
      updateOrderStep(phone, "esperando_pago");
      await sendWhatsAppButtons(phone,
        "Claro 😊 ¿Cómo deseas pagar?",
        [
          { id: "efectivo", title: "Efectivo 💵" },
          { id: "nequi", title: "Nequi/Daviplata 📱" },
          { id: "bancolombia", title: "Bancolombia/Llave🏦" }
        ]
      );
      return res.sendStatus(200);
    }
    if (pideNequi || pideBanco) {
      // Mismo método re-escrito → re-mostrar sus datos, sin salir de esperando_comprobante
      await sendWhatsAppButtons(phone,
        instruccionesPago(getOrder(phone)!),
        [{ id: "listo", title: "Listo, ya pagué ✅" }]
      );
      return res.sendStatus(200);
    }
    // El cliente quiere AGREGAR más productos antes de pagar → volver a armar el pedido.
    const quiereAgregarComp =
      lower === "agregar_mas" || lower === "agregar" ||
      lower.includes("agregar") || lower.includes("añadir") || lower.includes("anadir") ||
      lower.includes("pedir otro") || lower.includes("pedir otra") ||
      lower.includes("pedir mas") || lower.includes("pedir más") ||
      lower.includes("quiero pedir") || lower.includes("quiero agregar") || lower.includes("puedo agregar") ||
      ((lower.includes("otro") || lower.includes("otra")) && (lower.includes("mas") || lower.includes("más") || lower.includes("pedir") || lower.includes("quiero") || lower.includes("agregar")));
    if (quiereAgregarComp) {
      updateOrderStep(phone, "armando_pedido");
      currentOrder = getOrder(phone)!;
      await sendWhatsAppMessage(phone,
        "Claro 😊 ¿Qué deseas agregar? Escríbeme el producto (uno por mensaje) y actualizamos el total antes de pagar.");
      return res.sendStatus(200);
    }
    // PQR: ¿el cliente reporta un problema para pagar? → aclarar / escalar (no repetir robóticamente)
    if (await manejarProblemaPago(phone, text)) {
      return res.sendStatus(200);
    }
    replyMessage = "Por favor envía una foto del comprobante 📸";
  }

} else if (currentOrder?.step === "confirmado") {
  // Verificar si han pasado más de 2 horas desde la confirmación
  const confirmedAtMs = currentOrder.confirmedAt ? new Date(currentOrder.confirmedAt).getTime() : currentOrder.lastInteraction;
  const dosHorasMs = 2 * 60 * 60 * 1000;
  const pedidoVencido = (Date.now() - confirmedAtMs) > dosHorasMs;

  if (pedidoVencido) {
    // Más de 2 horas → limpiar y mostrar menú de bienvenida como cliente recurrente
    clearOrder(phone);
    if (tieneUltimoPedido) {
      await sendWhatsAppButtons(phone,
        MSG_BIENVENIDA_RECURRENTE(customer!.name?.trim() || undefined) + CREBOT_SUFFIX,
        [
          { id: "a", title: "Pedido anterior 🔄" },
          { id: "b", title: "Pedir algo nuevo 🥞" },
          { id: "3", title: "Otros 💬" }
        ]
      );
    } else {
      await sendWhatsAppButtons(phone,
        MSG_BIENVENIDA_NUEVO + CREBOT_SUFFIX,
        [
          { id: "1", title: "Hacer un pedido 🥞" },
          { id: "2", title: "Ver menu 📋" },
          { id: "3", title: "Otros 💬" }
        ]
      );
    }
    return res.sendStatus(200);
  }

  // Menos de 2 horas → pedido todavía en proceso

  // Reclamo sobre el pedido (faltó/llegó incompleto/equivocado/producto errado) → escalar a asesor humano
  const esReclamoPedido =
    lower.includes("reclamo") || lower.includes("reclamar") || lower.includes("queja") || lower.includes("quejar") ||
    lower.includes("en vez de") || lower.includes("en lugar de") ||
    lower.includes("no era lo que") || lower.includes("no era eso") || lower.includes("no era el") || lower.includes("no era la") ||
    lower.includes("se equivocaron") || lower.includes("equivocaron") || lower.includes("equivocado") || lower.includes("equivoco") || lower.includes("equivocó") ||
    lower.includes("cometieron un error") || lower.includes("cometio un error") || lower.includes("cometió un error") ||
    ((lower.includes("me enviaron") || lower.includes("me mandaron") || lower.includes("me trajeron") || lower.includes("enviaron")) &&
      (lower.includes("otro") || lower.includes("otra") || lower.includes("mal") || lower.includes("en vez") || lower.includes("cambiado") || lower.includes("distinto") || lower.includes("diferente"))) ||
    (lower.includes("solo") && (lower.includes("lleg") || lower.includes("vino") || lower.includes("trajo") || lower.includes("vinieron") || lower.includes("trajeron"))) ||
    lower.includes("falto") || lower.includes("faltó") || lower.includes("faltaron") || lower.includes("hace falta") || lower.includes("hizo falta") ||
    lower.includes("incompleto") || lower.includes("incompleta") ||
    lower.includes("no me llego") || lower.includes("no me llegó") || lower.includes("no llego completo") ||
    lower.includes("esta mal") || lower.includes("está mal") || lower.includes("mal el pedido") || lower.includes("pedido malo") ||
    lower.includes("no es lo que ped") || lower.includes("me dieron mal") ||
    (lower.includes("eran") && /\d/.test(lower));
  if (esReclamoPedido) {
    updateOrderStep(phone, "esperando_asesor");
    currentOrder = getOrder(phone)!;
    const nombreRec = currentOrder.nombre || customer?.name || phone;
    try {
      await sendWhatsAppMessage("573151913928",
        `⚠️ RECLAMO DE PEDIDO\n👤 ${nombreRec}\n📞 ${phone}\n💬 "${text}"`
      );
    } catch (e) {}
    await sendWhatsAppMessage(phone,
      "Lamentamos mucho el inconveniente 😔 Ya estoy comunicándote con un asesor para resolverlo de inmediato.\n\nTambién puedes llamarnos:\n📞 La Villa: *606 341 3020*\n📞 Circunvalar: *606 345 0257*"
    );
    return res.sendStatus(200);
  }

  // Quiere cancelar pedido ya confirmado
  if (
    lower === "cancelar" || lower === "cancela" ||
    lower.includes("cancelar pedido") ||
    lower.includes("ya no quiero") || lower.includes("ya no lo quiero") ||
    lower.includes("ya no necesito") || lower.includes("ya no lo necesito") ||
    lower.includes("quiero cancelar")
  ) {
    replyMessage = "Entendemos 😊 Para cancelar tu pedido por favor comunícate directamente al 📱 315 191 3928 ya que tu pedido está en preparación.";
    await sendWhatsAppMessage(phone, replyMessage);
    return res.sendStatus(200);
  }

  // Retomar flujo de pago si el cliente quiere pagar desde step confirmado
  const quierePagarConf = lower.includes("pagar") || lower.includes("quiero pagar") ||
    lower.includes("transferencia") || lower.includes("nequi") ||
    lower.includes("bancolombia") || lower.includes("efectivo");
  if (quierePagarConf && currentOrder.items.length > 0 && !currentOrder.formaPago) {
    updateOrderStep(phone, "esperando_pago");
    currentOrder = getOrder(phone)!;
    const totalsConf = calculateTotal(currentOrder);
    await sendWhatsAppButtons(phone,
      `El total de tu pedido es $${totalsConf.total.toLocaleString("es-CO")} 💰\n¿Cómo deseas pagar?`,
      [
        { id: "efectivo", title: "Efectivo 💵" },
        { id: "nequi", title: "Nequi/Daviplata 📱" },
        { id: "bancolombia", title: "Bancolombia/Llave🏦" }
      ]
    );
    return res.sendStatus(200);
  }
  if (
    lower.includes("como va") ||
    lower.includes("cómo va") ||
    lower.includes("cuanto falta") ||
    lower.includes("cuánto falta") ||
    lower.includes("demora") ||
    lower.includes("ya salio") ||
    lower.includes("ya salió") ||
    lower.includes("estado") ||
    lower.includes("tiempo de entrega") ||
    lower.includes("tiempo") ||
    lower.includes("cuánto tarda") ||
    lower.includes("cuanto tarda") ||
    lower.includes("cuándo llega") ||
    lower.includes("cuando llega")
  ) {
    if (currentOrder.tipoEntrega === "recoger") {
      replyMessage = "Tu pedido estará listo en aproximadamente 15-20 minutos 👨‍🍳 Te avisaremos cualquier novedad.";
    } else {
      replyMessage = "Nuestros domicilios tardan aproximadamente de 40 a 50 minutos 🚚\n\nSituaciones adversas como el tráfico o el clima podrían hacer que demore algo más. Te avisaremos si hay alguna novedad.";
    }
  } else if (
    lower.includes("gracias") ||
    lower.includes("ok") ||
    lower.includes("vale") ||
    lower.includes("bueno")
  ) {
    replyMessage =
      "Con gusto 😊 Tu pedido ya está en proceso. Te avisaremos cualquier novedad.";
  } else if (
    lower.includes("me avisas") || lower.includes("avísame") || lower.includes("avisame") ||
    lower.includes("avisa") || lower.includes("me notificas") ||
    lower.includes("listo") || lower.includes("de acuerdo") ||
    lower.includes("entendido") || lower.includes("perfecto") ||
    lower.includes("está bien") || lower.includes("esta bien")
  ) {
    replyMessage = "Claro 😊 Te avisaremos cuando tu pedido esté listo.";
  } else if (
    lower.includes("ya estoy llegando") || lower.includes("voy llegando") ||
    lower.includes("ya llegué") || lower.includes("ya llegue") ||
    lower.includes("estoy afuera") || lower.includes("estoy en la puerta") ||
    lower.includes("ya estoy ahí") || lower.includes("ya estoy ahi") ||
    lower.includes("voy para allá") || lower.includes("voy para alla")
  ) {
    if (currentOrder.tipoEntrega === "recoger") {
      replyMessage = "¡Te esperamos! 😊 Tu pedido estará listo en breve.";
    } else {
      return res.sendStatus(200);
    }
  } else if (lower === "nuevo_pedido_conf" || lower.includes("nuevo pedido") || lower.includes("otro pedido")) {
    clearOrder(phone);
    createOrUpdateOrder(phone, []);
    updateOrderStep(phone, "armando_pedido");
    currentOrder = getOrder(phone)!;
    if (customer?.name && !currentOrder.nombre) updateOrderName(phone, customer.name);
    replyMessage = "Perfecto 👌 ¿Qué deseas pedir?\n\nEscríbeme el producto:\n• 1 Hawaiana\n• 1 Ranchera\n• 1 París...";
  } else if (lower === "hablar_asesor_conf") {
    updateOrderStep(phone, "esperando_asesor");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppMessage(phone,
      "Con gusto te comunico con un asesor 😊\n\nEscríbeme tu consulta y se la hacemos llegar.\n\nO contáctanos directamente al 📱 *315 191 3928*"
    );
    return res.sendStatus(200);
  } else {
    // Consulta de tiempo de entrega — responder antes que la nota de dirección
    const esConsultaTiempoConf =
      lower.includes("demora") || lower.includes("demorar") ||
      lower.includes("cuanto") || lower.includes("cuánto") ||
      lower.includes("tarda") || lower.includes("tiempo") ||
      lower.includes("llega") || lower.includes("falta");
    if (esConsultaTiempoConf) {
      if (currentOrder.tipoEntrega === "recoger") {
        await sendWhatsAppMessage(phone, "Tu pedido estará listo en aproximadamente *15-20 minutos* 👨‍🍳 Te avisaremos cualquier novedad.");
      } else {
        await sendWhatsAppMessage(phone, "Nuestros domicilios tardan aproximadamente *40-50 minutos* 🚚\n\nTe avisaremos si hay alguna novedad.");
      }
      return res.sendStatus(200);
    }
    // Una pregunta o intención de cambio/asesor NO es una nota para el repartidor
    // (ej: "¿Puedo hacer un cambio en el pedido?") → dejar pasar a la atención de abajo.
    const esPreguntaOComentarioConf = text.includes("?") || isQuestion(text) ||
      /\b(cambio|cambiar|modificar|comunicar|asesor|hablar|persona|humano|pregunta|puedo|podr[ií]a|quisiera)\b/i.test(lower);
    if (!esPreguntaOComentarioConf && parseOrder(text).items.length > 0) {
      await ofrecerNuevoPedidoPostConfirmacion(phone);
      return res.sendStatus(200);
    }
    // Probable detalle de dirección no detectado por PALABRAS_DIRECCION (ej. sector, urbanización)
    if (!esPreguntaOComentarioConf && currentOrder.direccion && text.trim().length > 2 && text.trim().length < 120 && !lower.includes("nuevo") && !lower.includes("asesor")) {
      updateOrderDireccionNotes(phone, text.trim());
      await sendWhatsAppMessage(phone, `Anotado ✅ "${text.trim()}" — se lo enviamos al repartidor 🛵`);
      return res.sendStatus(200);
    }
    currentOrder.cartFreeTextAttempts = (currentOrder.cartFreeTextAttempts || 0) + 1;
    if (currentOrder.cartFreeTextAttempts >= 3) {
      currentOrder.cartFreeTextAttempts = 0;
      updateOrderStep(phone, "esperando_asesor");
      currentOrder = getOrder(phone)!;
      const nombreConf = currentOrder.nombre || customer?.name || phone;
      try {
        await sendWhatsAppMessage("573151913928",
          `💬 CLIENTE EN PEDIDO CONFIRMADO NECESITA ATENCIÓN\n👤 ${nombreConf}\n📞 ${phone}\n💬 "${text}"`
        );
      } catch(e) {}
      await sendWhatsAppMessage(phone,
        "Voy a conectarte con un asesor que puede ayudarte mejor 😊\n\nO llámanos directamente:\n📞 *606 341 3020*"
      );
    } else {
      const nombreHola = currentOrder.nombre || customer?.name || "";
      await sendWhatsAppButtons(phone,
        `Hola de nuevo${nombreHola ? " " + nombreHola : ""} 😊 Tu pedido está en proceso 🔥\n\n¿Deseas hacer algo más?`,
        [
          { id: "nuevo_pedido_conf", title: "Nuevo pedido 🥞" },
          { id: "hablar_asesor_conf", title: "Hablar con asesor 💬" }
        ]
      );
    }
    return res.sendStatus(200);
  }
} else if (currentOrder?.step === "armando_pedido") {
  if (
    lower.includes("si") ||
    lower.includes("sí") ||
    lower.includes("ya") ||
    lower.includes("ok") ||
    lower.includes("vale") ||
    lower.includes("dale") ||
    lower.includes("de una")
  ) {
    replyMessage =
      "Perfecto 👌 ¿Qué más deseas agregar?\n\n" +
      "Puedes escribir otra crepe, bebida, topping o una observación."
  } else if (
    lower.includes("no") ||
    lower.includes("nada") ||
    lower.includes("listo") ||
    lower.includes("no mas") ||
    lower.includes("no más") ||
    lower.includes("eso es todo")
  ) {
    if (!currentOrder.items || currentOrder.items.length === 0) {
      replyMessage =
        "Aún no veo productos en tu pedido 😊\n\n" +
        "Escríbeme qué deseas pedir, por ejemplo:\n" +
        "• 1 Camarones\n" +
        "• 1 Hawaiana\n" +
        "• 1 Mediterránea de camarones";
    } else if (customer?.name) {
      updateOrderName(phone, customer.name);
      currentOrder = getOrder(phone)!;

      if (currentOrder.tipoEntrega === "domicilio") {
        if (tieneUltimaDir) {
          updateOrderStep(phone, "esperando_confirmacion_direccion");
          currentOrder = getOrder(phone)!;

         await sendWhatsAppButtons(phone,
  `Perfecto 👍\n\n¿Deseas usar la misma dirección de siempre?\n\n📍 ${customer.last_address}`,
  [
    { id: "a", title: "Sí, esa misma ✅" },
    { id: "b", title: "No, cambiarla 📍" }
  ]
);
return res.sendStatus(200);
        } else {
          updateOrderStep(phone, "esperando_direccion");
          currentOrder = getOrder(phone)!;
          replyMessage = "Perfecto 👍\n\nEnvíame tu ubicación 📍 para mayor exactitud, o escríbeme tu dirección.";
        }
      } else {
        updateOrderStep(phone, "esperando_confirmacion");
        currentOrder = getOrder(phone)!;

        const order = getOrder(phone)!;
        const totals = calculateTotal(order);
    

        const resumen = order.items.map((item: any) => formatLineaItem(item)).join("\n");
      await sendWhatsAppButtons(phone,
  "Perfecto 👌\n\nTu pedido es:\n" +
  resumen +
  buildResumenFooter(order, totals, order.domicilioTexto) +
  "\n\n¿Qué deseas hacer?",
 [
    { id: "confirmar",   title: "✅ Confirmar" },
    { id: "agregar_mas", title: "➕ Agregar" },
    { id: "eliminar",    title: "🗑️ Quitar" }
  ]
);
return res.sendStatus(200);
      }
    } else {
      updateOrderStep(phone, "esperando_nombre");
      currentOrder = getOrder(phone)!;
      replyMessage =
        "Perfecto 👍\n\n" +
        "Antes de continuar, ¿cómo es tu nombre?";
    }
  } else {
    replyMessage =
      "¿Deseas agregar algo más? 😊\n\n" +
      "Puedes escribir otra crepe, bebida, topping, hacer observacion, o responder SI o NO.";
  }

} else if (currentOrder?.step === "esperando_confirmacion_sucursal") {
  const order = getOrder(phone)!;
  if (lower === "cambiar_suc" || lower === "b" || lower.includes("cambiar")) {
    if (order.sucursalAlt) {
      order.sucursal = order.sucursalAlt;
      if (order.altValor != null) order.valorDomicilio = order.altValor;
      if (order.altDist != null) order.distanciaKm = order.altDist;
      order.domicilioTexto = order.altDomicilioTexto || order.domicilioTexto;
      await sendWhatsAppMessage(phone, `Listo, cambié a *${nombreSucursal(order.sucursal as SucKey)}* 🛵`);
    }
    return await mostrarResumenTrasDireccion(phone, res);
  }
  // dejar_suc / a / cualquier otra → mantener la sucursal elegida
  return await mostrarResumenTrasDireccion(phone, res);

} else if (currentOrder?.step === "esperando_confirmacion_direccion") {
  if (lower === "usar_gps_dir") {
    // Restaurar datos del pin GPS original
    const order = getOrder(phone)!;
    const snap = order.gpsSnapshot;
    if (snap) {
      updateOrderAddress(phone, snap.direccion);
      order.locationCoords = snap.coords;
      order.valorDomicilio = snap.valorDomicilio;
      order.distanciaKm = snap.distanciaKm;
      order.domicilioTexto = snap.domicilioTexto;
    }
    currentOrder = getOrder(phone)!;
    const snapOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      `¿Es correcta esta dirección? 📍\n\n*${snapOrder.direccion}*` +
      (snapOrder.domicilioTexto ? `\n\n${snapOrder.domicilioTexto}` : "") +
      `\n💵 Domicilio: $${(snapOrder.valorDomicilio || 4500).toLocaleString("es-CO")}`,
      [{ id: "a", title: "Confirmar ✅" }, { id: "b", title: "Corregir ✏️" }, { id: "c", title: "Complementar 📝" }]
    );
    return res.sendStatus(200);
  }

  if (lower === "a" || lower === "confirmar" || lower === "confirmar_dir_texto" || /\bsi\b/i.test(lower) || /\bsí\b/i.test(lower) || lower.includes("esa misma")) {
  const order = getOrder(phone)!;
  // Si la dirección ya está guardada (nueva dirección capturada), mantenerla.
  // Si no, usar la última dirección del cliente.
  if (!order.direccion && tieneUltimaDir) {
    updateOrderAddress(phone, customer!.last_address!);
  }
  let valorDomicilio = order.valorDomicilio || 4500;
  let descripcionDomicilio = order.domicilioTexto || "";
  let esDqConf = false;
  if (!order.valorDomicilio) {
    try {
      const calculo = await calcularDomicilio(
        order.direccion || customer?.last_address || "",
        order.sucursal || "la_villa",
        calculateTotal(order).subtotal
      );
      esDqConf = !!calculo.dosquebradas;
      valorDomicilio = calculo.valorDomicilio;
      descripcionDomicilio = calculo.descripcion;
      order.valorDomicilio = valorDomicilio;
      order.distanciaKm = calculo.distanciaKm;
      order.domicilioTexto = calculo.descripcion;
    } catch (e) {
      console.log("Error calculando domicilio:", e);
    }
  }

  // Cierre Circunvalar: bloquear domicilios a Dosquebradas
  if (await bloquearDosquebradas(phone, order, { dosquebradas: esDqConf }, res)) return res.sendStatus(200);

  // Si eligió la sucursal más lejana, avisar antes de continuar (una sola vez)
  if (await avisarSucursalMasCercana(phone)) return res.sendStatus(200);
  return await mostrarResumenTrasDireccion(phone, res);

} else if (lower === "c" || lower === "complementar" || lower.includes("complement")) {
    updateOrderStep(phone, "esperando_complemento_direccion");
    currentOrder = getOrder(phone)!;
    replyMessage =
      "Perfecto 👍 Escríbeme el complemento de tu dirección\n(apto, torre, casa, punto de referencia o indicaciones para el domiciliario) 😊";
  } else if (
    lower === "b" ||
    lower.includes("cambiar")
  ) {
    updateOrderStep(phone, "esperando_direccion");
    currentOrder = getOrder(phone)!;
    replyMessage =
      "Perfecto 👍\n\nEnvíame tu ubicación 📍 para mayor exactitud, o escríbeme tu dirección.";
  } else if (
    lower.includes("retirar") || lower.includes("paso a recoger") ||
    lower.includes("voy a recoger") || lower.includes("mejor recojo") ||
    lower.includes("mejor retiro") || lower.includes("prefiero recoger") ||
    lower.includes("prefiero retirar") || lower.includes("pasare a retirar") ||
    lower.includes("pasaré a retirar") || lower.includes("mejor paso")
  ) {
    updateOrderDeliveryType(phone, "recoger");
    currentOrder = getOrder(phone)!;
    currentOrder.direccion = undefined;
    currentOrder.valorDomicilio = 0;
    currentOrder.domicilioTexto = undefined;
    currentOrder.sucursal = undefined;
    updateOrderStep(phone, "esperando_sucursal");
    currentOrder = getOrder(phone)!;
    await sendWhatsAppButtons(phone,
      "Perfecto 👍 ¿En cuál sucursal recoges?",
      [
        { id: "a", title: "La Villa 🏪" },
        { id: "b", title: "Av. Circunvalar 🏪" }
      ]
    );
    return res.sendStatus(200);
  } else {
    // Pin de ubicación → geocodificar como nueva dirección (no anexar "mensaje")
    if (messageData.type === "location" && messageData.location?.latitude && messageData.location?.longitude) {
      return await procesarUbicacion(phone, messageData.location.latitude, messageData.location.longitude, res);
    }
    const orderFB = getOrder(phone)!;
    // Texto libre con dirección ya cargada → tratarlo como COMPLEMENTO (apto/casa/torre/referencia)
    // y agregarlo a la dirección, en vez de ignorarlo. (Fix: complemento perdido para el domiciliario.)
    const textoComp = text.trim();
    // Pregunta o queja (duda, precio, tiempo) → NO es complemento de dirección; no anexar.
    const esPreguntaOComentario =
      textoComp.includes("?") || isQuestion(textoComp) ||
      /\b(no\s+entiendo|no\s+comprendo|me\s+da|cuanto|cuánto|cuesta|precio|vale|tarda|demora|por\s*que|por\s*qué|porque|equivocad|no\s+es\s+as[ií])\b/i.test(textoComp);
    // Solo texto real: excluir no-texto y el fallback "mensaje" (no corromper la dirección con "— mensaje")
    const esComplementoDir = !!orderFB.direccion && tipoMensaje === "text" &&
      /[a-záéíóúñ]/i.test(textoComp) && textoComp.length >= 4 &&
      textoComp.toLowerCase() !== "mensaje" &&
      !["a", "b", "c"].includes(lower) &&
      !esPreguntaOComentario &&
      !orderFB.direccion.toLowerCase().includes(textoComp.toLowerCase());
    if (esComplementoDir) {
      updateOrderAddress(phone, `${orderFB.direccion} — ${textoComp}`);
      const o2 = getOrder(phone)!;
      await sendWhatsAppButtons(phone,
        `📝 Anoté: ${textoComp}\n\n¿Es correcta esta dirección? 📍\n\n*${o2.direccion}*` +
        (o2.valorDomicilio ? `\n💵 Domicilio: $${o2.valorDomicilio.toLocaleString("es-CO")}` : ""),
        [{ id: "a", title: "Confirmar ✅" }, { id: "b", title: "Corregir ✏️" }, { id: "c", title: "Complementar 📝" }]
      );
      return res.sendStatus(200);
    }
    if (orderFB.direccion) {
      await sendWhatsAppButtons(phone,
        `¿Es correcta esta dirección? 📍\n\n*${orderFB.direccion}*` +
        (orderFB.domicilioTexto ? `\n\n${orderFB.domicilioTexto}` : "") +
        (orderFB.valorDomicilio ? `\n💵 Domicilio: $${orderFB.valorDomicilio.toLocaleString("es-CO")}` : ""),
        [{ id: "a", title: "Confirmar ✅" }, { id: "b", title: "Corregir ✏️" }, { id: "c", title: "Complementar 📝" }]
      );
    } else if (tieneUltimaDir) {
      await sendWhatsAppButtons(phone,
        `Perfecto 👍\n\n¿Deseas usar tu dirección habitual?\n\n📍 ${customer!.last_address}`,
        [{ id: "a", title: "Sí, esa misma ✅" }, { id: "b", title: "No, cambiarla 📍" }]
      );
    } else {
      updateOrderStep(phone, "esperando_direccion");
      currentOrder = getOrder(phone)!;
      replyMessage = "Envíame tu ubicación 📍 o escríbeme tu dirección de domicilio.";
    }
    return res.sendStatus(200);
  }
} else if (
  lower.includes("hola") ||
  lower.includes("buenas") ||
  lower.includes("buenos dias") ||
  lower.includes("buen día") ||
  lower.includes("buen dia") ||
  lower.includes("buenas tardes") ||
  lower.includes("buenas noches")
) {
  await sendWhatsAppButtons(phone,
    MSG_BIENVENIDA_NUEVO,
    [
      { id: "1", title: "Hacer un pedido 🥞" },
      { id: "2", title: "Ver menú 📋" },
      { id: "3", title: "Otros 💬" }
    ]
  );
  return res.sendStatus(200);
} else {
  replyMessage =
    "Con gusto te ayudo 😊\n\n" +
    "Puedes pedirme una crepe así:\n" +
    "• 1 París\n" +
    "• 2 Hawaianas\n" +
    "• 1 Nutella y 1 Tropical\n\n" +
    "También puedo ayudarte con domicilio o recoger.";
}

if (replyMessage) {
  console.log("ENVIANDO MENSAJE A:", phone);
  await sendWhatsAppMessage(phone, replyMessage);
}
return res.sendStatus(200);

  } catch (err) {
    console.error("❌ Error fatal en webhook:", err);
    if (_fromPhone && typeof _fromPhone === "string" && !_fromPhone.includes("@g.us") && _fromPhone !== "573151913928") {
      try {
        await sendWhatsAppMessage(_fromPhone, "Voy a conectarte con un asesor 😊");
        const errMsg = err instanceof Error ? err.message : String(err);
        await sendWhatsAppMessage("573151913928", `⚠️ Error en bot\n📞 ${_fromPhone}\n❌ ${errMsg}`);
      } catch (e2) { console.error("❌ Error enviando escalación:", e2); }
    }
    return res.sendStatus(200);
  } finally {
    if (_fromPhone && !_fromPhone.includes("@g.us")) phoneProcessing.delete(_fromPhone);
  }
});
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  asl.getStore()?.logger.error(err);

  if (res.headersSent) return;

  res.status(500);
  res.json({ msg: 'Something went wrong' });
});

// 🕓 Job diario: aviso de bot activo a las 4:00 PM hora Colombia
cron.schedule("0 16 * * *", async () => {
  console.log("🕓 Ejecutando mensaje 4pm a sucursales...");
  const msg = "Envíame un mensaje para activar tus comprobantes";
  const destinatarios = ["573207218267", "573151913928", "573217233342"];
  for (const numero of destinatarios) {
    try {
      await sendWhatsAppMessage(numero, msg);
      console.log(`✅ Mensaje 4pm enviado a ${numero}`);
    } catch (e) {
      console.error(`❌ Error enviando mensaje 4pm a ${numero}:`, e);
    }
  }
}, { timezone: "America/Bogota" });
console.log("🕓 Cron registrado – job 4pm America/Bogota activo");

// Recordatorio de descuento acumulado (cada cliente ~cada 15 días)
cron.schedule("0 10 * * *", async () => {
  const clientes = await getClientesParaRecordarDescuento();
  console.log(`🎁 Recordatorio descuento: ${clientes.length} cliente(s)`);
  for (const c of clientes) {
    // Solo recordar a quienes ya pueden canjear (acumulado > 5%)
    if (!(Number(c.descuento_acumulado) > UMBRAL_CANJE)) continue;
    try {
      await sendWhatsAppMessage(c.phone,
        `🎁 ¡Hola ${c.name || ""}! En LAS CREPES tienes *${c.descuento_acumulado}%* de descuento acumulado 🥞\nGanas *1% por cada pedido* y ya puedes canjearlo: escríbenos *usar descuento* en tu próximo pedido. ¡Te esperamos! 😋`);
      await marcarRecordatorioDescuento(c.phone);
    } catch (e) { console.error("❌ Recordatorio descuento:", e); }
  }
}, { timezone: "America/Bogota" });
console.log("🎁 Cron registrado – recordatorio de descuento (10am America/Bogota)");

// ── Panel web de conversaciones ──────────────────────────────────────────────
app.get('/panel', (req, res) => {
  const key = req.query.key;
  if (key !== process.env.PANEL_KEY) {
    return res.status(401).send('Acceso denegado');
  }
  res.setHeader('Content-Security-Policy', "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;");
  res.sendFile(path.join(__dirname, '../public/panel.html'));
});

app.get('/carta', (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;");
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, '../public/carta.html'));
});

app.get('/pedidos', (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;");
  res.sendFile(path.join(__dirname, '../public/pedidos.html'));
});

app.get('/dashboard', (req, res) => {
  const key = req.query.key;
  if (key !== process.env.PANEL_KEY) {
    return res.status(401).send('Acceso denegado');
  }
  res.setHeader('Content-Security-Policy', "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;");
  res.sendFile(path.join(__dirname, '../public/dashboard-crebot.html'));
});

app.get('/api/conversaciones', async (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ error: "Acceso no autorizado" });
  }
  const rows = await getConversaciones();
  res.json(rows);
});

app.get('/api/conversacion/:phone', async (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ error: "Acceso no autorizado" });
  }
  const rows = await getConversacion(req.params.phone);
  res.json(rows);
});

app.post('/api/enviar-mensaje', async (req, res) => {
  const { phone, mensaje, key } = req.body || {};
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  }
  if (!phone || !mensaje) {
    return res.status(400).json({ ok: false, error: "Faltan parámetros" });
  }
  try {
    await sendWhatsAppMessage(phone, mensaje);
    await saveMessage(phone, "asesor", mensaje);
    const sessionOrder = getOrder(phone);
    if (sessionOrder) {
      // Auto-pausa: al escribir desde el panel, el bot se desconecta (silencio) pero conserva
      // su paso, para que al reconectar retome el flujo. Se cancela el timer de inactividad.
      sessionOrder.botPausado = true;
      clearTimeout(inactivityTimers.get(phone));
      inactivityTimers.delete(phone);
    }
    return res.json({ ok: true });
  } catch (err: any) {
    console.error("❌ Error enviando mensaje desde panel:", err);
    return res.status(500).json({ ok: false, error: err?.message || "Error interno" });
  }
});

// Conectar / desconectar el bot para una conversación (intervención manual del asesor)
// Estado de pausa / alta demanda por sucursal
app.get('/api/pausa', (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ error: "Acceso no autorizado" });
  }
  res.json({ pausa: { ...pausaSuc }, demanda: { ...demandaSuc } });
});

// Activar/desactivar pausa o alta demanda de una sede
app.post('/api/pausa', async (req, res) => {
  const { tipo, sucursal, activar, minutos, nombre, key } = req.body || {};
  const panelKey = (req.headers['x-panel-key'] as string | undefined) || key;
  if (!panelKey || panelKey !== process.env.PANEL_KEY) {
    return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  }
  if ((tipo !== "pausa" && tipo !== "demanda") || (sucursal !== "la_villa" && sucursal !== "circunvalar")) {
    return res.status(400).json({ ok: false, error: "Parámetros inválidos" });
  }
  const suc = sucursal as SucKey;
  const on = !!activar;

  if (tipo === "pausa" && on && !String(nombre || "").trim()) {
    return res.status(400).json({ ok: false, error: "Falta el nombre de quien pausa" });
  }

  let avisados = 0;
  let hasta: string | null = null;

  if (tipo === "pausa" && on) {
    pausaSuc[suc] = true;
    await setConfig(`pausa_${suc}`, "1");
    clearTimeout(pausaAutoTimers[suc]);
    pausaAutoTimers[suc] = undefined;
    const minutosValidos = [5, 10, 30].includes(Number(minutos)) ? Number(minutos) : null;
    if (minutosValidos) {
      pausaAutoTimers[suc] = setTimeout(() => { reanudarSucursal(suc).catch(e => console.error("❌ Auto-reanudar:", e)); }, minutosValidos * 60000);
      hasta = new Date(Date.now() + minutosValidos * 60000).toISOString();
    }
    console.log(`⏸️ ${nombreSucursal(suc)} pausada por: ${String(nombre).trim()}${minutosValidos ? ` (${minutosValidos} min)` : " (resto del día)"}`);
  } else if (tipo === "pausa" && !on) {
    avisados = await reanudarSucursal(suc);
  } else {
    demandaSuc[suc] = on;
    await setConfig(`demanda_${suc}`, on ? "1" : "0");
  }

  return res.json({ ok: true, pausa: { ...pausaSuc }, demanda: { ...demandaSuc }, avisados, hasta, pausadoPor: tipo === "pausa" && on ? String(nombre).trim() : null });
});

app.post('/api/bot-toggle', async (req, res) => {
  const { phone, pausar, key } = req.body || {};
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  }
  if (!phone) {
    return res.status(400).json({ ok: false, error: "Falta phone" });
  }
  const order = getOrder(phone);
  if (!order) {
    return res.status(404).json({ ok: false, error: "No hay sesión activa para ese número" });
  }
  if (pausar) {
    order.botPausado = true;
    clearTimeout(inactivityTimers.get(phone));
    inactivityTimers.delete(phone);
  } else {
    // Reconectar: el bot retoma el flujo en el paso donde quedó (silencio hasta el próximo mensaje)
    order.botPausado = false;
    order.asesorIntervenido = false;
  }
  return res.json({ ok: true, pausado: !!order.botPausado });
});

// ── Pedido MANUAL / LOCAL (el local llama, se registra desde la carta en modo local) ──
app.post('/api/pedidos/manual', async (req, res) => {
  const body = req.body || {};
  const key = (req.headers['x-panel-key'] as string) || body.key;
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  }
  // Normalizar a formato WhatsApp (Colombia): celular de 10 dígitos → anteponer 57.
  let phone = (body.phone || "").toString().replace(/\D/g, "");
  if (phone.length === 10 && phone.startsWith("3")) phone = "57" + phone;
  const items = Array.isArray(body.items) ? body.items : [];
  if (!phone) return res.status(400).json({ ok: false, error: "Teléfono obligatorio" });
  if (items.length === 0) return res.status(400).json({ ok: false, error: "El pedido no tiene productos" });
  try {
    const numeroOrden = await getNextOrderNumberForDay();
    const id = await savePedido({
      numero_orden: numeroOrden,
      phone,
      nombre: body.nombre || undefined,
      direccion: body.direccion || undefined,
      items,
      subtotal: Number(body.subtotal) || 0,
      domicilio: Number(body.domicilio) || 0,
      total: Number(body.total) || 0,
      forma_pago: body.forma_pago || undefined,
      sucursal: body.sucursal || undefined,
      tipo_entrega: body.tipo_entrega || undefined,
      canal: 'telefono',
      confirmed_at: new Date().toISOString(),
      estado: 'recibido',
      observaciones_generales: body.observaciones || undefined,
    });
    if (!id) return res.status(500).json({ ok: false, error: "No se pudo guardar el pedido" });
    console.log(`✅ Pedido MANUAL #${numeroOrden} (id ${id}) registrado desde panel`);
    return res.json({ ok: true, id, numero_orden: numeroOrden });
  } catch (err: any) {
    console.error("❌ Error pedido manual:", err);
    return res.status(500).json({ ok: false, error: err?.message || "Error interno" });
  }
});

// ── Ticket de impresora térmica (58mm) — evita que se corte texto largo ────────
const ANCHO_TICKET = 30; // caracteres por línea, conservador para impresora térmica de 58mm

// Parte un texto largo en varias líneas de máx. ANCHO_TICKET caracteres, sin cortar palabras.
function envolverLinea(texto: string, ancho = ANCHO_TICKET): string[] {
  const palabras = texto.split(/\s+/).filter(Boolean);
  const lineas: string[] = [];
  let actual = "";
  for (const palabra of palabras) {
    const candidata = actual ? `${actual} ${palabra}` : palabra;
    if (candidata.length > ancho && actual) {
      lineas.push(actual);
      actual = palabra;
    } else {
      actual = candidata;
    }
  }
  if (actual) lineas.push(actual);
  return lineas.length ? lineas : [texto];
}

// Construye las líneas de "pedidoTexto" para la impresora térmica: en vez de una sola línea
// larga por producto (nombre+variante+extras+obs+cantidad concatenados, que se corta en 58mm),
// cada producto/extra/observación va en su propia línea, ya envuelta a ANCHO_TICKET caracteres.
function construirLineasTicket(items: any[]): string[] {
  const lineas: string[] = [];
  for (const i of items || []) {
    lineas.push(...envolverLinea(`${i.cantidad || 1}x ${i.producto}${i.variante ? " - " + i.variante : ""}`));
    if (i.extras?.length > 0) {
      lineas.push(...envolverLinea(`  +${i.extras.map((e: any) => e.nombre).join(", +")}`));
    }
    if (i.observaciones) {
      lineas.push(...envolverLinea(`  (${i.observaciones})`));
    }
  }
  return lineas;
}

// ── Estaciones de preparación (módulo/cocina) ───────────────────────────────
let _menuFlatCache: any[] | null = null;
function menuProductosFlat(): any[] {
  if (!_menuFlatCache) {
    _menuFlatCache = (menu.categorias as any[]).flatMap((c: any) => ((c.productos as any[]) || []).map((p: any) => ({ ...p, categoria: c.id })));
  }
  return _menuFlatCache;
}

// Resuelve el producto_id de menu.ts a partir del nombre guardado en el ítem del pedido
// (los ítems no guardan el id, solo `producto`, el nombre visible). Match exacto normalizado,
// luego por alias (ej. "Jugo Mora En Agua" de la carta digital → alias "jugo mora" → jugo_mora),
// luego substring del nombre — igual de tolerante que el resto del parser.
function resolverProductoId(item: any): string | null {
  const nombreItem = normalizeText(item?.producto || "");
  if (!nombreItem) return null;
  const prods = menuProductosFlat();
  const exacto = prods.find((p: any) => normalizeText(p.nombre) === nombreItem);
  if (exacto) return exacto.id;
  const porAlias = prods.find((p: any) =>
    (p.aliases || []).some((al: string) => {
      const a = normalizeText(al);
      return a.length >= 4 && (nombreItem.includes(a) || a.includes(nombreItem));
    })
  );
  if (porAlias) return porAlias.id;
  const parcial = prods.find((p: any) => nombreItem.includes(normalizeText(p.nombre)) || normalizeText(p.nombre).includes(nombreItem));
  return parcial ? parcial.id : null;
}

// Resuelve el id de una adición (extras category) a partir del ítem de extra guardado en el
// pedido. Los extras armados por el parser del bot ya traen `id` (usarlo directo); los que vienen
// de la carta digital (mesas/QR, registrarMesa) solo traen `nombre`, sin id — match por nombre/alias.
function resolverExtraId(extra: any): string | null {
  if (extra?.id) return extra.id;
  const nombreExtra = normalizeText(extra?.nombre || "");
  if (!nombreExtra) return null;
  const extrasCat = menuProductosFlat().filter((p: any) => p.categoria === "extras");
  const exacto = extrasCat.find((p: any) => normalizeText(p.nombre) === nombreExtra);
  if (exacto) return exacto.id;
  const porAlias = extrasCat.find((p: any) => (p.aliases || []).some((al: string) => normalizeText(al) === nombreExtra));
  return porAlias ? porAlias.id : null;
}

// Divide los ítems de un pedido entre módulo y cocina según producto_estaciones.
// Un producto sin fila configurada va SOLO a módulo (comportamiento por defecto, no rompe nada
// mientras no se configure nada desde el panel). Un producto puede ir a las dos a la vez.
//
// Las adiciones (extras) pueden tener SU PROPIA estación, independiente del producto al que van
// pegadas: si el producto principal no va a cocina pero una de sus adiciones sí está marcada para
// cocina, se agrega una línea aparte solo con esa adición (sin duplicar el producto completo) —
// así cocina prepara la adición y se la entrega a quien arma el pedido en el módulo. Si el
// producto principal ya va completo a cocina, la adición ya se ve ahí (no se duplica).
async function clasificarItemsPorEstacion(items: any[]): Promise<{ modulo: any[]; cocina: any[] }> {
  const asignaciones = await getEstacionesProductos();
  const mapa = new Map<string, { modulo: boolean; cocina: boolean }>();
  for (const a of asignaciones) mapa.set(a.producto_id, { modulo: !!a.modulo, cocina: !!a.cocina });

  const modulo: any[] = [];
  const cocina: any[] = [];
  for (const item of items || []) {
    const id = resolverProductoId(item);
    const asign = id ? mapa.get(id) : null;
    const vaAModulo = asign ? asign.modulo : true;   // default: módulo
    const vaACocina = asign ? asign.cocina : false;  // default: no cocina
    if (vaAModulo) modulo.push(item);
    if (vaACocina) {
      cocina.push(item);
    } else {
      // El producto principal no va a cocina, pero puede que alguna de sus adiciones sí.
      for (const extra of item.extras || []) {
        const extraId = resolverExtraId(extra);
        const asignExtra = extraId ? mapa.get(extraId) : null;
        if (asignExtra?.cocina) {
          cocina.push({
            producto: `➕ ${extra.nombre} (${item.producto})`,
            cantidad: extra.cantidad || 1,
            extras: []
          });
        }
      }
    }
  }
  return { modulo, cocina };
}

// Manda la comanda completa a la impresora de caja (igual que siempre), y además reparte los
// ítems entre el módulo (impresora nueva, opcional vía IMPRESORA_MODULO_URL) y la cocina (tableta
// KDS, vía comandas_cocina). Si un ítem no está configurado, se comporta como "solo módulo" y la
// caja sigue recibiendo el pedido completo sin cambios — así el negocio no pierde nada si aún no
// ha configurado las estaciones.
type DatosComanda = {
  nombre: string; telefono: string; subtotal: number; domicilio: number; total: number;
  direccion: string; pago: string; tiempoEstimado: string; observacion: string; sucursal: string;
  pedidoId?: number | null; numeroOrden?: number | null;
};

// Manda el pedido COMPLETO a la impresora de caja — sin cambios respecto a como funcionaba antes
// de dividir por estaciones. Devuelve la Response del fetch para que el caller (ej. el endpoint de
// reimpresión manual) pueda reportarle éxito/error al panel.
async function imprimirCaja(datosBase: DatosComanda, items: any[], horaPedido?: string) {
  const urlImpresoraVilla = process.env.IMPRESORA_LA_VILLA_URL || "https://print.tecmenu.com/imprimir";
  return fetch(urlImpresoraVilla, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      nombre: datosBase.nombre,
      telefono: datosBase.telefono,
      pedidoTexto: construirLineasTicket(items),
      subtotal: datosBase.subtotal,
      domicilio: datosBase.domicilio,
      total: datosBase.total,
      direccion: datosBase.direccion,
      pago: datosBase.pago,
      tiempoEstimado: datosBase.tiempoEstimado,
      observacion: datosBase.observacion,
      horaPedido: horaPedido || new Date().toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: "America/Bogota" }),
      sucursal: datosBase.sucursal
    })
  });
}

// Reparte los ítems entre módulo (impresora nueva, opcional vía IMPRESORA_MODULO_URL) y cocina
// (tableta KDS, vía comandas_cocina), según la configuración del panel. No toca la caja.
async function despacharModuloCocina(datosBase: DatosComanda, items: any[]) {
  const horaPedido = new Date().toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: "America/Bogota" });
  let clasificado: { modulo: any[]; cocina: any[] };
  try {
    clasificado = await clasificarItemsPorEstacion(items);
  } catch (e) {
    console.error("❌ Error clasificando ítems por estación:", e);
    return;
  }

  // Módulo: solo si hay ítems asignados y la impresora está configurada.
  const urlModulo = process.env.IMPRESORA_MODULO_URL;
  if (clasificado.modulo.length > 0 && urlModulo) {
    try {
      const r = await fetch(urlModulo, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          nombre: `🥞 MÓDULO — ${datosBase.nombre}`,
          telefono: datosBase.telefono,
          pedidoTexto: construirLineasTicket(clasificado.modulo),
          subtotal: datosBase.subtotal,
          domicilio: 0,
          total: datosBase.total,
          direccion: datosBase.direccion,
          pago: datosBase.pago,
          tiempoEstimado: datosBase.tiempoEstimado,
          observacion: datosBase.observacion,
          horaPedido,
          sucursal: datosBase.sucursal
        })
      });
      if (!r.ok) console.error(`❌ Impresora módulo: HTTP ${r.status} → ${await r.text().catch(() => "")}`);
      else console.log("🖨️ Impresora módulo: OK");
    } catch (e) { console.error("❌ Impresora módulo (red):", e); }
  }

  // Cocina: se guarda como comanda para que la tableta (KDS) la muestre; no se imprime.
  if (clasificado.cocina.length > 0) {
    try {
      await crearComandaCocina({
        pedido_id: datosBase.pedidoId ?? null,
        numero_orden: datosBase.numeroOrden ?? null,
        referencia: datosBase.nombre,
        items: clasificado.cocina,
        observaciones: datosBase.observacion
      });
    } catch (e) { console.error("❌ Error creando comanda de cocina:", e); }
  }
}

// Despacho completo: caja (pedido completo, como siempre) + módulo/cocina (repartido por estación).
async function despacharComanda(datosBase: DatosComanda, items: any[]) {
  try {
    const r = await imprimirCaja(datosBase, items);
    if (!r.ok) console.error(`❌ Impresora caja: HTTP ${r.status} → ${await r.text().catch(() => "")}`);
    else console.log("🖨️ Impresora caja: OK");
  } catch (e) { console.error("❌ Impresora caja (red):", e); }

  await despacharModuloCocina(datosBase, items);
}

// ── Venta Local (pedidos por mesa, cuenta abierta) — solo La Villa ─────────────
const SUC_LOCAL = "la_villa";

// Suma subtotal desde los items (precio + extras) × cantidad. Domicilio 0, total = subtotal.
function subtotalDesdeItems(items: any[]): number {
  return (items || []).reduce((acc: number, it: any) => {
    const extras = (it.extras || []).reduce((s: number, e: any) => s + (Number(e?.precio) || 0), 0);
    return acc + ((Number(it.precio) || 0) + extras) * (Number(it.cantidad) || 1);
  }, 0);
}

// Imprime una ronda de venta local en la impresora de La Villa (comanda de cocina), repartida
// también entre módulo/cocina según la configuración del panel.
async function imprimirComandaLocal(encabezado: string, itemsRonda: any[], mesa: string) {
  await despacharComanda({
    nombre: encabezado,
    telefono: "",
    subtotal: subtotalDesdeItems(itemsRonda),
    domicilio: 0,
    total: subtotalDesdeItems(itemsRonda),
    direccion: mesa,
    pago: "Pendiente (mesa)",
    tiempoEstimado: "En mesa",
    observacion: "",
    sucursal: "La Villa"
  }, itemsRonda).catch(e => console.error("❌ despacharComanda (venta local):", e));
}

// Mesas con cuenta abierta hoy en La Villa (para armar el grid del panel).
app.get('/api/mesas', async (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ error: "Acceso no autorizado" });
  const rows = await getMesasAbiertas();
  const mesas = rows.map((p: any) => {
    let items = p.items;
    if (typeof items === "string") { try { items = JSON.parse(items); } catch { items = []; } }
    return { id: p.id, mesa: p.mesa, items: items || [], subtotal: p.subtotal, total: p.total, created_at: p.created_at };
  });
  res.json(mesas);
});

// Agrega una ronda a la cuenta abierta de una mesa (la crea si no existe) e imprime la comanda.
// Compartida por el endpoint del mesero (panel, con PANEL_KEY) y el endpoint público del cliente (QR de la mesa).
async function registrarRondaMesa(mesa: string, ronda: any[]) {
  const abierta = await getMesaAbierta(mesa);
  let id: number | null;
  let itemsTotales: any[];
  if (abierta) {
    let prev = abierta.items;
    if (typeof prev === "string") { try { prev = JSON.parse(prev); } catch { prev = []; } }
    itemsTotales = [...(prev || []), ...ronda];
    const sub = subtotalDesdeItems(itemsTotales);
    const ok = await updatePedido(abierta.id, { items: itemsTotales, subtotal: sub, domicilio: 0, total: sub });
    id = ok ? abierta.id : null;
  } else {
    itemsTotales = ronda;
    const sub = subtotalDesdeItems(itemsTotales);
    id = await savePedido({
      numero_orden: await getNextOrderNumberForDay(),
      phone: "", nombre: mesa, mesa,
      items: itemsTotales, subtotal: sub, domicilio: 0, total: sub,
      sucursal: SUC_LOCAL, tipo_entrega: "local", canal: "local",
      estado: "abierta", confirmed_at: new Date().toISOString(),
    });
  }
  if (!id) return { ok: false as const, error: "No se pudo guardar la mesa" };
  const nRonda = abierta ? "" : "1";
  await imprimirComandaLocal(`🍽️ ${mesa}${nRonda ? " — Ronda " + nRonda : " — Ronda"}`, ronda, mesa);
  const total = subtotalDesdeItems(itemsTotales);
  return { ok: true as const, id, mesa, items: itemsTotales, total };
}

// Agregar una ronda a una mesa (crea la cuenta si no existe) e imprime la comanda. Uso del mesero (panel).
app.post('/api/pedidos/local/agregar', async (req, res) => {
  const body = req.body || {};
  const key = (req.headers['x-panel-key'] as string) || body.key;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  const mesa = (body.mesa || "").toString().trim();
  const ronda = Array.isArray(body.items) ? body.items : [];
  if (!mesa) return res.status(400).json({ ok: false, error: "Falta la mesa" });
  if (ronda.length === 0) return res.status(400).json({ ok: false, error: "La ronda no tiene productos" });
  try {
    const r = await registrarRondaMesa(mesa, ronda);
    if (!r.ok) return res.status(500).json(r);
    return res.json(r);
  } catch (err: any) {
    console.error("❌ Error venta local agregar:", err);
    return res.status(500).json({ ok: false, error: err?.message || "Error interno" });
  }
});

// ── Autoservicio por QR de mesa (cliente, sin PANEL_KEY) ────────────────────
// Solo las 15 mesas físicas de La Villa (Piso 1: Mesa 1-9, Piso 2: Mesa 1-6).
const MESAS_FISICAS_WHITELIST = new Set([
  ...Array.from({ length: 9 }, (_, i) => `Piso 1 · Mesa ${i + 1}`),
  ...Array.from({ length: 6 }, (_, i) => `Piso 2 · Mesa ${i + 1}`),
]);
const cooldownMesaCliente = new Map<string, number>(); // mesa -> timestamp del último envío aceptado
const COOLDOWN_MESA_CLIENTE_MS = 3000;

app.post('/api/mesas/pedido-cliente', async (req, res) => {
  const body = req.body || {};
  const mesa = (body.mesa || "").toString().trim();
  if (!MESAS_FISICAS_WHITELIST.has(mesa)) {
    return res.status(400).json({ ok: false, error: "Mesa no válida" });
  }
  const ahora = Date.now();
  const ultimo = cooldownMesaCliente.get(mesa) || 0;
  if (ahora - ultimo < COOLDOWN_MESA_CLIENTE_MS) {
    return res.status(429).json({ ok: false, error: "Espera un momento antes de enviar de nuevo" });
  }
  const rondaCruda = Array.isArray(body.items) ? body.items : [];
  if (rondaCruda.length === 0) return res.status(400).json({ ok: false, error: "El pedido no tiene productos" });
  // Límites básicos anti-abuso (no se recalcula el menú completo: es una mesa física supervisada,
  // el mismo nivel de confianza que ya existe hoy cuando el mesero usa la carta).
  const MAX_CANTIDAD = 30;
  const MAX_PRECIO = 200000;
  const ronda = rondaCruda.slice(0, 40).map((it: any) => ({
    producto: String(it?.producto || "").slice(0, 120),
    variante: it?.variante ? String(it.variante).slice(0, 80) : undefined,
    cantidad: Math.max(1, Math.min(MAX_CANTIDAD, Number(it?.cantidad) || 1)),
    precio: Math.max(0, Math.min(MAX_PRECIO, Number(it?.precio) || 0)),
    observaciones: it?.observaciones ? String(it.observaciones).slice(0, 300) : undefined,
    extras: Array.isArray(it?.extras) ? it.extras.slice(0, 20).map((e: any) => ({
      nombre: String(e?.nombre || "").slice(0, 80),
      cantidad: Math.max(1, Math.min(MAX_CANTIDAD, Number(e?.cantidad) || 1)),
      precio: Math.max(0, Math.min(MAX_PRECIO, Number(e?.precio) || 0)),
    })) : [],
  }));
  try {
    cooldownMesaCliente.set(mesa, ahora);
    const r = await registrarRondaMesa(mesa, ronda);
    if (!r.ok) return res.status(500).json(r);
    return res.json(r);
  } catch (err: any) {
    console.error("❌ Error pedido cliente en mesa:", err);
    return res.status(500).json({ ok: false, error: "Error interno" });
  }
});

// Cerrar (cobrar) la cuenta de una mesa. forma_pago opcional (vacío = pendiente).
app.post('/api/mesas/:id/cerrar', async (req, res) => {
  const body = req.body || {};
  const key = (req.headers['x-panel-key'] as string) || body.key;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ ok: false, error: "id inválido" });
  const p = await getPedidoById(id);
  if (!p) return res.status(404).json({ ok: false, error: "Mesa no encontrada" });
  if (body.forma_pago) await updatePedido(id, { forma_pago: body.forma_pago });
  await updatePedidoEstado(id, "entregado");
  return res.json({ ok: true });
});

// Resumen del pedido en texto (para enviar al cliente por WhatsApp)
function construirResumenPedido(p: any): string {
  let items = p.items;
  if (typeof items === "string") { try { items = JSON.parse(items); } catch { items = []; } }
  items = Array.isArray(items) ? items : [];
  const fmt = (n: any) => `$${Number(n || 0).toLocaleString("es-CO")}`;
  const lineas = items.map((it: any) => {
    const ex = (it.extras || []).filter((e: any) => e && e.nombre).map((e: any) => "+" + e.nombre).join(", ");
    const varTxt = it.variante ? " - " + it.variante : "";
    const exTxt = ex ? " " + ex : "";
    const obs = it.observaciones ? `\n  📝 ${it.observaciones}` : "";
    return `• ${it.producto}${varTxt}${exTxt} ×${it.cantidad || 1}${obs}`;
  }).join("\n");
  const esDom = p.tipo_entrega === "domicilio";
  let t = `🧾 *Resumen de tu pedido — LAS CREPES*\n\n${lineas}\n\n`;
  if (p.subtotal != null) t += `💰 Subtotal: ${fmt(p.subtotal)}\n`;
  if (esDom && p.domicilio != null) t += `🚚 Domicilio: ${fmt(p.domicilio)}\n`;
  t += `💵 Total: ${fmt(p.total)}\n`;
  t += esDom ? `📍 Dirección: ${p.direccion || "—"}\n` : `🏪 Recoger en tienda\n`;
  if (p.forma_pago) t += `💳 Pago: ${p.forma_pago}\n`;
  t += `\n¡Gracias por tu pedido! 🥞`;
  return t;
}

// Enviar el resumen del pedido al cliente por WhatsApp
app.post('/api/pedidos/:id/enviar-resumen', async (req, res) => {
  const key = (req.headers['x-panel-key'] as string) || (req.body || {}).key;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  const id = parseInt(req.params.id);
  const p = await getPedidoById(id);
  if (!p) return res.status(404).json({ ok: false, error: "Pedido no encontrado" });
  if (!p.phone) return res.status(400).json({ ok: false, error: "El pedido no tiene teléfono" });
  try {
    await sendWhatsAppMessage(p.phone, construirResumenPedido(p));
    return res.json({ ok: true });
  } catch (e: any) {
    return res.status(500).json({ ok: false, error: e?.message || "No se pudo enviar" });
  }
});

// Editar un pedido (ítems/montos/entrega/pago/dirección) y opcionalmente reenviar el resumen
app.post('/api/pedidos/:id/editar', async (req, res) => {
  const body = req.body || {};
  const key = (req.headers['x-panel-key'] as string) || body.key;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  const id = parseInt(req.params.id);
  const p0 = await getPedidoById(id);
  if (!p0) return res.status(404).json({ ok: false, error: "Pedido no encontrado" });
  const ok = await updatePedido(id, {
    items: Array.isArray(body.items) ? body.items : undefined,
    subtotal: body.subtotal != null ? Number(body.subtotal) : undefined,
    domicilio: body.domicilio != null ? Number(body.domicilio) : undefined,
    total: body.total != null ? Number(body.total) : undefined,
    direccion: body.direccion,
    forma_pago: body.forma_pago,
    tipo_entrega: body.tipo_entrega,
    observaciones_generales: body.observaciones,
  });
  if (!ok) return res.status(500).json({ ok: false, error: "No se pudo actualizar" });
  let reenviado = false;
  if (body.reenviar) {
    const p = await getPedidoById(id);
    if (p?.phone) { try { await sendWhatsAppMessage(p.phone, construirResumenPedido(p)); reenviado = true; } catch (e) {} }
  }
  return res.json({ ok: true, reenviado });
});

// Menú (productos con precio) para el editor de pedidos del panel
app.get('/api/menu', (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ error: "Acceso no autorizado" });
  const prods = (menu.categorias as any[])
    .flatMap((c: any) => ((c.productos as any[]) || []).map((pr: any) => ({
      nombre: pr.nombre, precio: pr.precio, categoria: c.id, esAdicion: c.id === "extras"
    })));
  res.json(prods);
});

// ── Estaciones de preparación (módulo/cocina) ───────────────────────────────
app.get('/api/estaciones', async (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ error: "Acceso no autorizado" });
  const asignaciones = await getEstacionesProductos();
  const mapa = new Map<string, { modulo: boolean; cocina: boolean }>();
  for (const a of asignaciones) mapa.set(a.producto_id, { modulo: !!a.modulo, cocina: !!a.cocina });
  const productos = (menu.categorias as any[])
    .flatMap((c: any) => ((c.productos as any[]) || []).map((pr: any) => {
      const asign = mapa.get(pr.id);
      return {
        id: pr.id,
        nombre: pr.nombre,
        categoria: c.id === "extras" ? "➕ Adiciones" : c.nombre,
        esAdicion: c.id === "extras",
        modulo: asign ? asign.modulo : true,
        cocina: asign ? asign.cocina : false
      };
    }));
  res.json(productos);
});

app.post('/api/estaciones', async (req, res) => {
  const body = req.body || {};
  const key = (req.headers['x-panel-key'] as string) || body.key;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  const productoId = (body.producto_id || "").trim();
  if (!productoId) return res.status(400).json({ ok: false, error: "Falta producto_id" });
  const ok = await setEstacionProducto(productoId, { modulo: !!body.modulo, cocina: !!body.cocina });
  if (!ok) return res.status(500).json({ ok: false, error: "No se pudo guardar" });
  res.json({ ok: true });
});

// ── Bonos (cupones de descuento) ───────────────────────────────────────────
app.get('/api/bonos', async (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ error: "Acceso no autorizado" });
  res.json(await listBonos());
});

app.post('/api/bonos', async (req, res) => {
  const body = req.body || {};
  const key = (req.headers['x-panel-key'] as string) || body.key;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  const codigo = (body.codigo || "").trim();
  const descuentoPct = Number(body.descuento_pct);
  if (!codigo || !descuentoPct || descuentoPct < 1 || descuentoPct > 100) {
    return res.status(400).json({ ok: false, error: "Código y % de descuento (1-100) son obligatorios" });
  }
  try {
    const telefono = (body.telefono || "").trim() || null;
    const bono = await createBono({
      codigo,
      descuento_pct: descuentoPct,
      descripcion: body.descripcion,
      max_usos: body.max_usos != null && body.max_usos !== "" ? Number(body.max_usos) : null,
      una_vez_por_cliente: body.una_vez_por_cliente !== false,
      fecha_expira: body.fecha_expira || null,
      telefono,
    });
    if (bono.telefono) {
      sendWhatsAppMessage(bono.telefono,
        `🎉 ¡Felicitaciones! Tienes un descuento especial del *${bono.descuento_pct}%* para tu próxima compra en Las Crepes de París 🥞❤️\n\nSe aplicará automáticamente en tu próximo pedido.`
      ).catch(e => console.error("❌ Error avisando bono personal:", e));
    }
    res.json({ ok: true, bono });
  } catch (e: any) {
    const dup = /duplicate key|unique/i.test(String(e?.message || ""));
    res.status(dup ? 409 : 500).json({ ok: false, error: dup ? "Ese código ya existe" : "No se pudo crear el bono" });
  }
});

app.post('/api/bonos/:id/toggle', async (req, res) => {
  const body = req.body || {};
  const key = (req.headers['x-panel-key'] as string) || body.key;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ ok: false, error: "id inválido" });
  const ok = await toggleBono(id, !!body.activo);
  if (!ok) return res.status(500).json({ ok: false, error: "No se pudo actualizar" });
  res.json({ ok: true });
});

// ── Panel de operaciones ──────────────────────────────────────────────────────
app.get('/operaciones', (req, res) => {
  const key = req.query.key;
  if (key !== process.env.PANEL_KEY) {
    return res.status(401).send('Acceso denegado');
  }
  res.setHeader('Content-Security-Policy', "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;");
  res.sendFile(path.join(__dirname, '../public/operaciones.html'));
});

app.get('/panel/mesas-qr', (req, res) => {
  const key = req.query.key;
  if (key !== process.env.PANEL_KEY) {
    return res.status(401).send('Acceso denegado');
  }
  res.setHeader('Content-Security-Policy', "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;");
  res.sendFile(path.join(__dirname, '../public/mesas-qr.html'));
});

// ── Tableta de cocina (KDS) ──────────────────────────────────────────────────
app.get('/cocina', (req, res) => {
  const key = req.query.key;
  if (key !== process.env.PANEL_KEY) {
    return res.status(401).send('Acceso denegado');
  }
  res.setHeader('Content-Security-Policy', "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;");
  res.sendFile(path.join(__dirname, '../public/cocina.html'));
});

app.get('/api/cocina/comandas', async (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ error: "Acceso no autorizado" });
  res.json(await getComandasCocinaPendientes());
});

app.post('/api/cocina/comandas/:id/listo', async (req, res) => {
  const body = req.body || {};
  const key = (req.headers['x-panel-key'] as string) || body.key;
  if (!key || key !== process.env.PANEL_KEY) return res.status(401).json({ ok: false, error: "Acceso no autorizado" });
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ ok: false, error: "id inválido" });
  const ok = await marcarComandaCocinaLista(id);
  if (!ok) return res.status(500).json({ ok: false, error: "No se pudo actualizar" });
  res.json({ ok: true });
});

app.get('/api/pedidos', async (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ error: "Acceso no autorizado" });
  }
  const fecha = req.query.fecha as string | undefined;
  if (fecha && /^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
    return res.json(await getPedidosPorFecha(fecha));
  }
  const rows = await getPedidosUltimas24h();
  res.json(rows);
});

app.get('/api/sesiones', async (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ error: "Acceso no autorizado" });
  }
  const sesiones = getAllOrders().map((o: any) => {
    const t = calculateTotal(o);
    return {
      phone: o.phone,
      nombre: o.nombre || null,
      step: o.step,
      tipo_entrega: o.tipoEntrega || null,
      sucursal: o.sucursal || null,
      asesor_intervenido: !!o.asesorIntervenido,
      bot_pausado: !!o.botPausado,
      last_interaction: o.lastInteraction || null,
      confirmed_at: o.confirmedAt || null,
      items: o.items || [],
      subtotal: t.subtotal,
      domicilio: t.domicilio,
      total: t.total,
      direccion: o.direccion || null,
      forma_pago: o.formaPago || null
    };
  });
  res.json(sesiones);
});

app.get('/api/pedidos/archivados', async (req, res) => {
  const key = req.query.key as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ error: "Acceso no autorizado" });
  }
  const rows = await getPedidosArchivados();
  res.json(rows);
});

app.post('/api/pedidos/:id/estado', async (req, res) => {
  const key = req.headers['x-panel-key'] as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ error: "Acceso no autorizado" });
  }
  const id = parseInt(req.params.id);
  const { estado } = req.body || {};
  const ESTADOS_VALIDOS = ['en_preparacion', 'en_camino', 'entregado', 'cancelado'];
  if (!estado || isNaN(id) || !ESTADOS_VALIDOS.includes(estado)) {
    return res.status(400).json({ error: "Parámetros inválidos" });
  }
  const pedidoAntes = await getPedidoById(id);
  const yaEntregado = pedidoAntes?.estado === "entregado";
  await updatePedidoEstado(id, estado);
  const pedido = await getPedidoById(id);
  if (pedido?.phone) {
    const nombre = pedido.nombre || "Cliente";
    let msgEntregado = `✅ ¡Hola ${nombre}! Tu pedido fue entregado.\nGracias por tu orden 🥞`;
    if (estado === "entregado" && !yaEntregado) {
      const nuevoDesc = await incrementarDescuento(pedido.phone);
      if (nuevoDesc > 0) {
        msgEntregado += `\n\n🎁 ¡Sumaste *+1%*! Ya tienes *${nuevoDesc}%* de descuento acumulado (ganas *1% por cada pedido*).`;
        msgEntregado += nuevoDesc > 5
          ? `\nYa puedes canjearlo: escríbenos *usar descuento* en tu próximo pedido 😊`
          : `\nPodrás canjearlo cuando superes el *5%*. ¡Sigue pidiendo! 🥞`;
      }
    }
    const esRecoger = pedido.tipo_entrega === "recoger";
    const msgs: Record<string, string> = {
      en_preparacion: `🍳 ¡Hola ${nombre}! Tu pedido está en preparación. ¡Ya casi! 🥞`,
      en_camino:      esRecoger
        ? `🛍️ ¡Hola ${nombre}! Tu orden está lista para recoger 🥞\n¡Te esperamos!`
        : `🛵 ¡Hola ${nombre}! Tu pedido está en camino 🛵\nPronto podrás disfrutar de tus deliciosas crepes 🥞`,
      entregado:      msgEntregado,
      cancelado:      `❌ ¡Hola ${nombre}! Tu pedido fue cancelado.\n\nSi fue un error o deseas volver a pedir, escríbenos por aquí 🥞`
    };
    sendWhatsAppMessage(pedido.phone, msgs[estado])
      .catch(e => console.error("❌ Notif estado:", e));
  }
  res.json({ ok: true, id, estado });
});

app.post('/api/pedidos/:id/imprimir', async (req, res) => {
  const key = req.headers['x-panel-key'] as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ error: "Acceso no autorizado" });
  }
  const id = parseInt(req.params.id);
  if (isNaN(id)) return res.status(400).json({ ok: false, error: "id inválido" });
  const pedido = await getPedidoById(id);
  if (!pedido) return res.status(404).json({ ok: false, error: "Pedido no encontrado" });
  if (pedido.sucursal !== "la_villa") {
    return res.status(400).json({ ok: false, error: "Esta sucursal no tiene impresora configurada" });
  }
  let items = pedido.items;
  if (typeof items === "string") { try { items = JSON.parse(items); } catch { items = []; } }
  items = items || [];
  const datosReimpresion = {
    nombre: pedido.nombre || "Cliente",
    telefono: pedido.phone,
    subtotal: pedido.subtotal,
    domicilio: pedido.domicilio,
    total: pedido.total,
    direccion: pedido.direccion || "Recoger en tienda",
    pago: pedido.forma_pago || "No definido",
    tiempoEstimado: pedido.tipo_entrega === "domicilio" ? "50 min" : "15 min",
    observacion: pedido.observaciones_generales || "",
    sucursal: "La Villa",
    pedidoId: id,
    numeroOrden: pedido.numero_orden
  };
  try {
    const r = await imprimirCaja(datosReimpresion, items);
    if (!r.ok) {
      const b = await r.text().catch(() => "");
      console.error(`❌ Reimpresión pedido ${id}: HTTP ${r.status} → ${b}`);
      return res.status(502).json({ ok: false, error: `Impresora HTTP ${r.status}` });
    }
    console.log(`🖨️ Reimpresión OK pedido ${id}`);
    // Módulo/cocina también se re-despachan (sin reintentar caja, ya confirmada arriba).
    despacharModuloCocina(datosReimpresion, items).catch(e => console.error("❌ Reimpresión módulo/cocina:", e));
    return res.json({ ok: true });
  } catch (e: any) {
    console.error(`❌ Reimpresión pedido ${id} (red):`, e);
    return res.status(500).json({ ok: false, error: e?.message || "Error de red con la impresora" });
  }
});

app.put('/api/pedidos/:id/estado', async (req, res) => {
  const key = (req.query.key || req.body?.key) as string | undefined;
  if (!key || key !== process.env.PANEL_KEY) {
    return res.status(401).json({ error: "Acceso no autorizado" });
  }
  const id = parseInt(req.params.id);
  const { estado } = req.body || {};
  if (!estado || isNaN(id)) {
    return res.status(400).json({ error: "Faltan parámetros" });
  }
  await updatePedidoEstado(id, estado);

  const pedido = await getPedidoById(id);
  if (pedido?.phone) {
    const nombre2 = pedido.nombre || "Cliente";
    if (estado === "en_camino") {
      const msgEnCamino = pedido.tipo_entrega === "recoger"
        ? `🛍️ ¡Hola ${nombre2}! Tu orden está lista para recoger 🥞\n¡Te esperamos!`
        : `🛵 ¡Hola ${nombre2}! Tu pedido está en camino 🛵\nPronto podrás disfrutar de tus deliciosas crepes 🥞`;
      sendWhatsAppMessage(pedido.phone, msgEnCamino).catch(e => console.error("❌ Notif en_camino:", e));
    } else if (estado === "entregado") {
      sendWhatsAppMessage(pedido.phone, `✅ ¡Hola ${nombre2}! Tu pedido fue entregado.\nGracias por tu orden 🥞 ¡Hasta pronto!`).catch(e => console.error("❌ Notif entregado:", e));
    }
  }

  res.json({ ok: true });
});
// ─────────────────────────────────────────────────────────────────────────────

return {
  requestListener: app,
  shutdown: async () => {
    // add any cleanup code here including database/redis disconnecting and background job shutdown
  },
};
};
type Store = {
    logger: pino.Logger;
    requestId: string;
};

const asl = new AsyncLocalStorage<Store>();

export function makeValidationMiddleware(
    runners: ev.ContextRunner[]
): RequestHandler {
    return async function (req: Request, res: Response, next: NextFunction) {
        await Promise.all(runners.map((runner) => runner.run(req)));

        const errors = ev.validationResult(req);
        if (!errors.isEmpty()) {
            res.status(400).json({
                errors: errors.array(),
            });
            return;
        }

        next();
    };
}
