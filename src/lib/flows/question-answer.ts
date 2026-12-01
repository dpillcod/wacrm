/**
 * Answering a customer's question in the middle of the bot's flow, so a
 * question is never written down as if it were a product ("¿Dispone de
 * Grilon?" used to become order line 1). The answer is grounded in the
 * business's own customer information (Settings → My business) and in
 * the catalog — by name only: prices are never given.
 *
 * When the question is about a product, the reply offers to add it, and
 * the product is returned so the next "sí, 10 metros" can be written
 * down as "10 metros Grilon".
 *
 * Best-effort: any failure returns null and the caller carries on as before.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { loadAiConfig } from "../ai/config";
import { retrieveCatalogProducts } from "../ai/catalog";
import { aiRequestTimeoutMs } from "../ai/defaults";
import { generateAnthropic } from "../ai/providers/anthropic";
import { generateOpenAi } from "../ai/providers/openai";
import { logAiUsage } from "../ai/usage";
import { loadBusinessSettings } from "../business/settings";
import { campaignsForAi } from "../business/menu-promos";
import { localDate } from "../business/seasonal-replies";
import { businessIntro } from "./order-clarify";
import { hoursInWords, isBlockedProduct } from "./store-policy";
import { productKey } from "./model-options";
import { withoutFiller } from "./person-promise";

const ANSWER_TIMEOUT_MS = 12_000;

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9ñ?¿\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Greetings and courtesy words customers put before a question. */
const LEAD_IN =
  /^((hola|buenas|buenos|buen|dias|dia|tardes|noches|como esta|como estan|que tal|disculpe|disculpa|perdon|por favor|porfa|una pregunta|una consulta|consulta|pregunta|estimado|estimada|amigo|amiga|señorita|senorita|joven|oiga|oye|veci|vecino|vecina|vecinito|vecinita|talvez|tal vez|de pronto)[\s,]*)+/;

// "Perfecto, ¿saben venir en paquetes?": an acknowledgement before the
// question. Whole words only ("y" must not eat the start of "yogur").
const ACK_LEAD_IN = /^((perfecto|ok|okey|listo|bueno|claro|gracias|muchas gracias|dale|ya|y)([\s,.!]+|$))+/;

const QUESTION_START =
  /^(tiene|tienen|tendra|tendran|tendras|hay|habra|dispone|disponen|venden|vende|manejan|maneja|hacen|hace|realizan|aceptan|acepta|reciben|puedo|puede|pueden|se puede|como|donde|cuando|a que hora|hasta que hora|desde que hora|que|cual|cuales|cuanto|cuantos|cuanta|envian|entregan|llevan|trabajan|atienden|abren|cierran|facturan|me pueden|me puede|quisiera saber|queria saber|sabe si|saben si|sabe|saben|suelen|viene|vienen|existe|consiguen|traen|tenian|tenia|habia|habian|vendian|vendia|dispongan|disponga|tengan|tenga|vendan|me pueda|me puedan|me podria|me podrian|podria|podrian|me confirma|me confirman|confirmeme|en que|de que|con que|que colores?|cuales colores|que tamanos?|que medidas?|que modelos?|que marcas?|esta funcionando|funciona|necesito saber|quiero saber|deseo saber|necesito consultar|quisiera consultar)\b/;

/**
 * Whether a message is a question rather than an order line: it has a
 * question mark, or (after any greeting) starts like one — "tiene…",
 * "hay…", "¿hacen envíos?". A line starting with a quantity is an order
 * line ("2 coca cola ?" included).
 */
export function looksLikeQuestion(text: string): boolean {
  const n = normalize(text);
  if (!n) return false;
  const body = n.replace(/[¿?]/g, " ").replace(/\s+/g, " ").replace(LEAD_IN, "").replace(ACK_LEAD_IN, "").trim();
  if (!body || /^\d/.test(body)) return false;
  if (/^que tal\b/.test(n) && body.split(" ").length <= 1) return false;
  // "formas de pago", "horarios de atención": a topic asked about without
  // a question mark (short, so "2 libras de arroz" never counts).
  if (
    body.split(" ").length <= 6 &&
    /^(sus |los |las |el |la )?(formas? de pago|metodos? de pago|horarios?|horario de atencion|ubicacion|direccion|donde (estan|quedan)|delivery|envios?|costo de envio|precio del envio|telefono|numero de contacto)\b/.test(body)
  ) return true;
  // "…en paquetes, ¿verdad?" written without the question mark.
  if (/\b(verdad|verdsd|cierto)$/.test(body) && body.split(" ").length >= 3) return true;
  return n.includes("?") || n.includes("¿") || QUESTION_START.test(body);
}

const SEARCH_STOPWORDS = new Set([
  "tiene", "tienen", "tendra", "tendran", "tendras", "hay", "habra", "dispone", "disponen", "venden", "vende",
  "manejan", "maneja", "consiguen", "traen", "existe", "el", "la", "los", "las", "de", "del", "dia", "hoy",
  "un", "una", "unos", "unas", "algun", "alguna", "algunos", "que", "si", "me", "por", "para", "con", "usted",
  "ustedes", "favor", "talvez", "tal", "vez", "quisiera", "saber", "quiero", "necesito", "busco", "estoy",
  "buscando", "venta", "en", "stock", "disponible", "disponibles", "ahora", "todavia", "aun", "y", "o", "a",
]);

/**
 * The product words of a question, for the catalog search: "Buenas
 * tardes, disculpe ¿tendrá garbanzo el día de hoy?" → "garbanzo". The
 * whole sentence found sanding discs; the product word finds garbanzos.
 */
export function productSearchText(text: string): string {
  const body = normalize(text).replace(/[¿?]/g, " ").replace(LEAD_IN, "").trim();
  return body
    .split(" ")
    .filter((w) => w.length > 1 && !SEARCH_STOPWORDS.has(w))
    .join(" ")
    .trim();
}

// "Sí, por favor", "me confirma" after the offer: one or more of these.
const AFFIRMATIVE = /^((si|ok|okey|dale|claro|bueno|ya|por favor|porfavor|porfa|anotelo|agreguelo|apuntelo|de una|perfecto|me confirma|me confirman|confirmeme|me lo anota|me anota)(?=$|[\s,.!])[\s,.!]*)+/i;

// "1 funda grande", "una caja de 12 unidades": how the offered product
// comes (its package and size), not another product.
const PACKAGED_QUANTITY = new RegExp(
  "^(\\d+(?:[.,]\\d+)?|un|una)\\s+" +
    "(?:funda|paquete|caja|saco|bolsa|sobre|frasco|botella|lata|galon|tarro|cubeta|rollo|docena|unidad|tubo|pote|bidon|quintal)(?:s|es)?" +
    "(?:\\s+(?:grandes?|medianas?|medianos?|pequenas?|pequenos?|chicas?|chicos?|familiar|personal|economica|economico))?" +
    "(?:\\s+de\\s+\\d+(?:[.,]\\d+)?\\s*[a-z]+)?\\s*(?:de\\s*)?$",
  "i",
);

/**
 * After the bot offered to add `product`: "sí" → "1 product", "sí, 10
 * metros" / "10 metros" → "10 metros product". Null when the reply isn't
 * an acceptance (the customer moved on).
 */
export function acceptOfferedProduct(text: string, product: string): string | null {
  // Accents off ("sí" → "si"): the words are matched, the quantity kept.
  const t = text.trim().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const affirmative = AFFIRMATIVE.test(t);
  const rest = t.replace(AFFIRMATIVE, "").replace(/^[\s,.!-]+/, "").trim();
  const packed = PACKAGED_QUANTITY.exec(rest);
  if (packed) return `${/^\d/.test(packed[1]) ? packed[1] : "1"} ${rest.slice(packed[1].length).trim().replace(/\s+de\s*$/i, "")} ${product}`;
  const quantity = /^\d+([.,]\d+)?\s*[a-záéíóúñ]*\.?\s*(de\s*)?$/i.test(rest) ? rest.replace(/\s*de\s*$/i, "") : "";
  // "Para chova", "es para la cocina": what it's for, the same product.
  if (/^(es |son |seria |sería )?para (?!llevar|hoy|ma[nñ]ana|ver|saber|cu[aá]ndo)\p{L}/iu.test(rest) && rest.split(/\s+/).length <= 6 && !/[?¿\d]/.test(text)) {
    return `1 ${product} ${rest.replace(/^(es|son|seria)\s+/i, "").replace(/^P/, "p").replace(/[.!,]+$/, "").trim()}`;
  }
  if (affirmative && !rest) return `1 ${product}`;
  if (quantity && (affirmative || /^\d/.test(rest))) return `${quantity} ${product}`;
  return null;
}

export interface FlowAnswer {
  reply: string;
  /** The product asked about, when the reply offered to add it. */
  product: string | null;
  /** The catalog reference the reply relies on to say "sí, lo tenemos". */
  match?: string | null;
}

const GREETING_START =
  /^\s*¡?\s*(hola|buen[oa]s?(\s+(d[ií]as|tardes|noches))?|saludos)(\s+[\p{L}]+){0,2}\s*([!,.]+\s*(👋|😊|🙂|😃)?|👋|😊|🙂|😃)\s*/iu;

/** "¡Hola Eduardo! 👋 Sí, manejamos…" → "Sí, manejamos…": the menu already greeted them. */
export function withoutGreeting(reply: string): string {
  const rest = reply.replace(GREETING_START, "");
  if (!rest.trim() || rest === reply) return reply;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

const STOCK_CLAIM =
  /^(¡?\s*s[ií]\s*[!,.]*\s*)?(lo |la |los |las )?(manejamos|tenemos|contamos con|disponemos de)\b[^.!?¿\n]*[.!]*\s*(👍|😊|🙂)?\s*/iu;

/** A catalog reference names the product: "arroz" in "ARROZ FLOR 5 LB", "chapa" in "CERRADURA NOVA…". */
export function catalogHasProduct(product: string, names: string[]): boolean {
  const plain = (t: string) => t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const head = productKey(plain(product));
  const stem = head.length > 4 ? head.replace(/(es|s)$/, "") : head;
  if (stem.length < 3) return false;
  return names.some((n) => plain(n).split(/[^a-z0-9]+/).some((w) => w.startsWith(stem)));
}

/**
 * "¡Sí! Manejamos dulces de guayaba…" said with nothing in the catalog
 * behind it (Nov 9: "sí, manejamos adhesivos", "sí, manejamos chapas"):
 * the claim goes, an advisor confirms.
 */
export function withoutStockClaim(reply: string): string {
  const rest = reply.replace(STOCK_CLAIM, "");
  if (rest === reply) return reply;
  const tail = rest.trim();
  if (/asesor[a]? le confirma/i.test(tail)) return tail.charAt(0).toUpperCase() + tail.slice(1);
  return `Un compañero le confirma si lo tenemos 🙂${tail && !/^¿cu[aá]nt[oa]s?\b/i.test(tail) ? ` ${tail}` : ""}`;
}

/** "No tenemos esencias… Un compañero le confirma": the list isn't complete, so only a person can say no. */
export function withoutStockDenial(reply: string): string {
  const parts = reply.split(/(?<=[.!?;])\s+/);
  const kept = parts.filter((p) => !STOCK_DENIAL.test(p) || /https?:\/\//.test(p));
  if (kept.length === parts.length) return reply;
  const joined = kept.join(" ").trim();
  const rest = joined.charAt(0).toUpperCase() + joined.slice(1);
  return /compañer|asesor/i.test(rest) ? rest : `Un compañero le confirma si lo tenemos 🙂${rest ? ` ${rest}` : ""}`;
}

const STOCK_DENIAL = /\bno\s+(lo |la |los |las )?(tenemos|manejamos|contamos con|disponemos|veo|encuentro|tengo)\b/i;

/**
 * A bot question that says what we have ("tenemos de 140 y 200 g…") or
 * don't, or runs on: not asked — the line stays as the customer wrote
 * it and a person sees the rest.
 */
export function tiresCustomer(question: string): boolean {
  return /\b(tenemos|manejamos|contamos con|disponemos)\b/i.test(question) || question.length > 220;
}

export function parseFlowAnswer(raw: string): FlowAnswer | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const j = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    const reply = typeof j.reply === "string" ? j.reply.trim() : "";
    if (!reply) return null;
    const product = typeof j.product === "string" && j.product.trim() ? j.product.trim() : null;
    const match = typeof j.match === "string" && j.match.trim() ? j.match.trim() : null;
    return { reply, product, match };
  } catch {
    return null;
  }
}

const SITUATION: Record<"menu" | "order" | "other", string> = {
  menu: "El cliente recién escribe. Contesta solo lo que preguntó; no menciones menús ni opciones.",
  order: "El cliente está armando su lista de compras. Contesta solo lo que preguntó y deja que siga.",
  other: "El cliente está en medio de otro paso; responde y deja que continúe.",
};

/**
 * What the customer wrote in a row just before this message ("¿qué arroz
 * es mejor para restaurante?" · "precio quintal" · "que salga en
 * pepas"): one idea sent in pieces, answered together.
 */
async function messageBurst(db: SupabaseClient, conversationId: string, current: string): Promise<string> {
  const { data } = await db
    .from("messages")
    .select("sender_type, content_text, content_type")
    .eq("conversation_id", conversationId)
    .gte("created_at", new Date(Date.now() - 3 * 60_000).toISOString())
    .order("created_at", { ascending: false })
    .limit(6);
  const before: string[] = [];
  for (const m of (data ?? []) as { sender_type: string; content_text: string | null; content_type: string }[]) {
    if (m.sender_type !== "customer") break;
    if (m.content_type === "interactive" || !m.content_text?.trim()) continue;
    before.unshift(m.content_text.trim().slice(0, 300));
  }
  if (before.at(-1) === current.trim().slice(0, 300)) before.pop();
  return [...before, current.trim()].join("\n");
}

/** The conversation's last few messages before this one, oldest first. */
export async function recentMessages(
  db: SupabaseClient,
  conversationId: string,
  current: string,
): Promise<{ who: "Cliente" | "Tienda"; text: string }[]> {
  const { data } = await db
    .from("messages")
    .select("sender_type, content_text")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .limit(9);
  const rows = ((data ?? []) as { sender_type: string; content_text: string | null }[])
    .filter((m) => m.content_text?.trim())
    .map((m) => ({
      who: (m.sender_type === "customer" ? "Cliente" : "Tienda") as "Cliente" | "Tienda",
      text: m.content_text!.replace(/\s+/g, " ").trim().slice(0, 200),
    }))
    .reverse();
  // The question itself is usually already stored: leave it out.
  if (rows.at(-1)?.who === "Cliente" && rows.at(-1)?.text === current.replace(/\s+/g, " ").trim().slice(0, 200)) rows.pop();
  return rows.slice(-8);
}

/** Someone (the customer or the store) wrote in this chat in the last 10 minutes, besides this question. */
async function talkedLately(db: SupabaseClient, conversationId: string, current: string): Promise<boolean> {
  const { data } = await db
    .from("messages")
    .select("sender_type, content_text")
    .eq("conversation_id", conversationId)
    .gte("created_at", new Date(Date.now() - 10 * 60_000).toISOString())
    .limit(5);
  return ((data ?? []) as { sender_type: string; content_text: string | null }[]).some(
    (m) => !(m.sender_type === "customer" && (m.content_text ?? "").trim() === current.trim()),
  );
}

/** One short, grounded answer to a question asked mid-flow (see the module note). */
export async function answerInFlow(
  db: SupabaseClient,
  accountId: string,
  conversationId: string | null,
  question: string,
  situation: "menu" | "order" | "other",
): Promise<FlowAnswer | null> {
  let config;
  try {
    config = await loadAiConfig(db, accountId);
  } catch {
    return null;
  }
  if (!config?.apiKey) return null;
  const biz = await loadBusinessSettings(db, accountId);
  // The last messages, so "¿tiene plateadas?" is read as "cucharas
  // plateadas" (not "gafas"), and the bot doesn't greet again mid-chat.
  const recent = conversationId ? await recentMessages(db, conversationId, question) : [];
  const previousAsk = [...recent].reverse().find((m) => m.who === "Cliente")?.text ?? "";
  const asked = conversationId ? await messageBurst(db, conversationId, question).catch(() => question) : question;
  const searches = [productSearchText(asked) || asked];
  if (previousAsk && (productSearchText(question) || question).split(" ").length <= 4) {
    searches.unshift(`${productSearchText(previousAsk)} ${productSearchText(question)}`.trim());
  }
  const found = await Promise.all(searches.map((q) => retrieveCatalogProducts(db, accountId, q, 8).catch(() => [])));
  const hints = [...new Map(found.flat().map((h) => [h.name, h])).values()].slice(0, 10);
  // Greeting and question sent together ("Buenas noches" + "¿tiene
  // afix?"): the menu already said hello.
  const greeted = conversationId ? await talkedLately(db, conversationId, question) : false;
  const system = [
    businessIntro(biz),
    `Respondes por WhatsApp una pregunta de un cliente. Trata al cliente de "usted" (sin decir "usted" suelto como saludo: nada de "Buenas tardes, usted"); habla como una persona que atiende en una tienda de barrio${biz.city ? ` de ${biz.city}` : ""}: natural, sencilla y amable, sin sonar a robot ni a vendedor. Ve directo a lo que preguntó, en 1 frase corta (2 como máximo), sin rodeos: nada de "Perfecto", "Entiendo", "Con mucho gusto" ni repetir lo que el cliente dijo. Como mucho UNA pregunta, y solo si hace falta para atenderlo; nunca preguntes "¿necesita algo más?" ni "¿qué más necesita?". No ofrezcas productos que no pidió ni repitas algo que la Tienda ya dijo en la conversación reciente. Si no entiendes una palabra, no preguntes qué significa: di que un compañero le ayuda. Si el cliente escribe en inglés u otro idioma, responde en ese idioma.`,
    `Reglas:
- NUNCA des precios, rangos ni costos de envío: los confirma un asesor.
- Usa solo la información del negocio y las referencias del catálogo de abajo; no inventes datos. Si no sabes, dilo y ofrece que un asesor lo confirme.
- No ofrezcas servicios que no estén en la información del negocio (impresiones, copias, envíos especiales…): si preguntan por uno, di que un asesor le confirma. El "técnico a domicilio" es SOLO para trabajos en la casa del cliente (gasfitería, electricidad, pintura, reparaciones): nunca lo sugieras para otra cosa. "Ayudarme con unas cosas a domicilio", "unos artículos a domicilio", "me traen/mandan…" es pedir PRODUCTOS con entrega a domicilio: invita a escribir lo que necesita, sin mencionar al técnico.
- Si el mensaje solo da presentación, tamaño o cantidad ("¿tendrá de 5,5 kilos en polvo?", "¿y la de 3 litros?"), se refiere al producto del que se venía hablando en la conversación reciente (ahí: detergente en polvo de 5,5 kilos). Nunca ofrezcas opciones de otra categoría (polvo de tiza, canela).
- Si pregunta si tenemos un producto: di que sí lo manejamos SOLO si una referencia del catálogo es claramente ese producto (no algo con nombre parecido: "grillete" no es "grilón"); no prometas stock exacto. Si lo tenemos, dilo y pregunta solo "¿Cuántos necesita?" (sin mencionar al asesor). Si no está claro en las referencias, di solo que un compañero le confirma si lo tenemos, sin preguntar nada. NUNCA digas que NO lo tenemos ni que no está en el catálogo (la lista no es completa); tampoco de un tamaño o presentación. Si solo quiere saber si hay (para ir a la tienda, "solo consultar", "aún no deseo comprar"), contesta sin preguntar la cantidad. Nunca digas que anotas algo: eso lo hace el sistema.
- PROHIBIDO opinar o recomendar ("es de buena calidad", "es ideal para…", "el mejor es…"): si preguntan cuál es mejor, di solo que un compañero le recomienda.
- Si el cliente mandó varios mensajes seguidos, son una sola idea: respóndelos juntos.
- Si el cliente ya dijo para qué es el producto ("para chova", "para la cocina"), no se lo preguntes otra vez.
- Si el producto tiene muchos modelos (una chapa, una llave, un foco, una pintura) y el cliente no dijo para qué es, haz UNA sola pregunta general con 2 o 3 opciones de uso o tipo (ej. "¿La chapa es para dormitorio, baño o puerta principal?"). Nunca preguntes color, marca, modelo ni medidas: eso lo ve el asesor.
- "product": el producto por el que pregunta, nombre corto y claro (ej. "garbanzo", "timer digital"), SIEMPRE que pregunte por un producto, lo tengamos o no (si pregunta por varios, el primero). Si no pregunta por un producto, null.
- "match": si dices que sí lo tenemos, el nombre EXACTO (copiado) de la referencia del catálogo que es ese producto; si no, null.${greeted ? "\n- No saludes: ya se saludó al cliente hace un momento." : ""}
- ${SITUATION[situation]}
Responde SOLO con JSON: {"reply": "...", "product": "..." o null, "match": "..." o null}`,
    `Información del negocio:
- Horario: ${hoursInWords(biz) || "consultar"}.
${biz.websiteUrl ? `- Página web: ${biz.websiteUrl}\n` : ""}${biz.customerInfo.trim() ? biz.customerInfo.trim() : ""}`,
    campaignsForAi(biz.menuPromos, biz.seasonalReplies, localDate(biz.utcOffsetHours)),
    recent.length
      ? `Conversación reciente (para entender a qué se refiere; NO saludes de nuevo):\n${recent.map((m) => `${m.who}: ${m.text}`).join("\n")}`
      : "",
    `Referencias del catálogo (nombres abreviados del sistema, solo para saber si existe algo parecido): ${
      hints.map((h) => h.name).join(" | ") || "(ninguna)"
    }`,
  ].filter(Boolean).join("\n\n");
  try {
    const args = {
      apiKey: config.apiKey,
      model: config.model,
      systemPrompt: system,
      messages: [{ role: "user" as const, content: asked.slice(0, 1200) }],
      timeoutMs: Math.min(aiRequestTimeoutMs(), ANSWER_TIMEOUT_MS),
    };
    const result = config.provider === "openai" ? await generateOpenAi(args) : await generateAnthropic(args);
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: "auto_reply",
      provider: config.provider,
      model: config.model,
      usage: result.usage,
    });
    const answer = parseFlowAnswer(result.text);
    if (!answer) return null;
    let reply = withoutFiller(greeted ? withoutGreeting(answer.reply) : answer.reply);
    const names = hints.map((h) => h.name);
    const backed =
      (!!answer.match && names.some((n) => n.trim().toLowerCase() === answer.match!.toLowerCase())) ||
      (!!answer.product && catalogHasProduct(answer.product, names));
    if (answer.product && !backed) reply = withoutStockClaim(reply);
    // (Liquor and gas are the business's own "no", not a stock one.)
    if (answer.product && !isBlockedProduct(biz, `${asked} ${answer.product}`) && !/\bgas\b/i.test(asked)) reply = withoutStockDenial(reply);
    return { ...answer, reply };
  } catch (err) {
    console.error("[question-answer] failed:", err);
    return null;
  }
}
