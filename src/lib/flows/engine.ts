/**
 * Flow runner.
 *
 * The single entry point `dispatchInboundToFlows` is called by the
 * WhatsApp webhook on every inbound message *for an account that has
 * opted into the Flows beta*. It decides whether the message belongs
 * to an active conversation flow (advance it) or matches the entry
 * trigger of an active flow (start a new run) — and reports back to
 * the webhook so the webhook knows whether to also fire automations.
 *
 * Architecture in a sentence: the runner walks the customer through
 * a DB-stored node graph, suspending only at nodes that need
 * customer input. Each tap or text reply wakes it back up.
 *
 * What lives here vs elsewhere:
 *   - Pure decision logic (which button matched, where to advance to,
 *     when to fallback) — here.
 *   - DB shape (table reads/writes) — here.
 *   - Meta API calls — `meta-send.ts` (engineSendInteractive*).
 *   - Policy resolution (reprompt vs handoff vs end) — `fallback.ts`.
 *   - Type definitions — `types.ts`.
 *
 * Concurrency model:
 *   - Idempotency on `meta_message_id`: the runner refuses to advance
 *     an active run twice for the same Meta message — protects against
 *     Meta's retries.
 *   - Optimistic UPDATE with `current_node_key` precondition: two
 *     simultaneous taps for the same run collide at the DB layer; the
 *     second is a no-op.
 *   - Partial unique index `idx_one_active_run_per_contact`: two
 *     simultaneous starts for the same contact collide; the second
 *     INSERT raises 23505 and the runner catches & exits.
 */

import { supabaseAdmin } from "./admin-client";
import {
  botSaidRecently,
  engineSendInteractiveButtons,
  engineSendInteractiveList,
  engineSendCtaUrl,
  engineSendFlowForm,
  engineSendTemplate,
  engineSendMedia,
  engineSendText,
} from "./meta-send";
import { decideFallback, resolveFallbackPolicy } from "./fallback";
import { pickCrossSellSuggestion } from "../ai/cross-sell";
import { installableLine, listAsksInstallation } from "./install-offer";
import { modelOptionsNote } from "./model-options";
import { isAckText } from "./ack-words";
import { needsAnswer } from "./unanswered-alerts";
import {
  alertPromisedPerson,
  isRefundOrComplaint,
  keepWaitingText,
  loadOpenPromise,
  markAnnounced,
  PRICE_ASKED_TEXT,
  promisesPerson,
  sameProduct,
  STILL_WAITING_TEXT,
  webProductInquiry,
  whenAnswered,
  withoutPromise,
} from "./person-promise";
import { humanIsAttending, loadHumanState, watchCustomerWaiting } from "./human-pause";
import {
  retrieveCatalogProducts,
  type CatalogProductCandidate,
} from "../ai/catalog";
import {
  activeClaim,
  claimBody,
  claimedText,
  claimTitle,
  getStaffList,
  getStaffPhones,
  localClock,
  notifyStaffOfHandoff,
  notifyStaffPlain,
  parseStaffAckId,
  sanitizeForTemplateParam,
  type NotifyStaffResult,
} from "../whatsapp/staff-notify";
import { localPhone, toInternational } from "../whatsapp/phone-utils";
import { handleQuoteReply } from "../pipelines/quote-reply";
import { customerWindowOpen, findOrderPipeline, notifyAccountInApp, upsertOrderCard } from "../pipelines/order-cards";
import {
  csatThanks,
  isOrderStatusQuestion,
  orderRefFromTitle,
  orderStageKind,
  parseCsatReplyId,
  statusReply,
} from "../pipelines/order-stages";
import { updateWooOrder } from "../woocommerce/client";
import { classifyFirstMessage, readImage, transcribeAudio, type ImageReading } from "../ai/media-understanding";
import { isPurchaseOnly, nextGuideStep, purchaseItemFrom, type GuideAnswer } from "./service-guide";
import { localToUtc, remindAppointmentOnInbound, syncDealCalendar } from "../calendar/appointments";
import { acceptOfferedProduct, answerInFlow, looksLikeQuestion, recentMessages, tiresCustomer } from "./question-answer";
import { nextOpeningPhrase } from "./store-policy";
import { createOrderLinkToken, orderLinkUrl } from "../catalog/order-link";
import { keepCatalogLines, money, totalLine } from "../catalog/order-lines";
import {
  cartOrderLines,
  cartsDueForReminder,
  clearCart,
  loadCart,
  markCartReminded,
  type StoredCart,
} from "../catalog/carts";
import {
  billingLine,
  FINAL_CONSUMER,
  friendlyFirstName,
  greetingName,
  isFinalConsumer,
  isRefusal,
  loadCustomerProfile,
  looksLikePersonName,
  parseCustomerProfile,
  pickName,
  validIdNumber,
  withoutCoordinates,
  profileProblemText,
  saveCustomerProfile,
  type CustomerProfile,
} from "./customer-profile";
import { formatFormReply } from "../whatsapp/flow-form";
import { INTERACTIVE_LIMITS } from "../whatsapp/meta-api";
import { isPriceQuestion } from "./price-question";
import { isGeneralQuestion } from "./general-question";
import {
  applyClarificationAnswer,
  editOrderList,
  findDuplicateQuestion,
  replaceTrailingLines,
  reviewOrderLines,
} from "./order-clarify";
import {
  isBlockedProduct,
  isWithinBusinessHours,
  normalizeForMatch,
  outOfHoursNotice,
} from "./store-policy";
import { loadBusinessSettings, renderText, type BusinessSettings } from "../business/settings";
import { findSeasonalReply, localDate } from "../business/seasonal-replies";
import { activeMenuPromo } from "../business/menu-promos";
import { activeHostFor, hostGuestLine } from "../marketing/hosts";
import { adLineOf, lineTag, parseWebServiceRequest } from "./ad-lines";
import { tagContact } from "../contacts/origin";
import { listLibrary } from "../media/library";
import {
  type CollectInputNodeConfig,
  type ConditionNodeConfig,
  type DispatchInboundInput,
  type DispatchInboundResult,
  type FlowNodeRow,
  type FlowRow,
  type FlowRunRow,
  type HandoffFollowUpConfig,
  type HandoffNodeConfig,
  type NodeSideEffectsConfig,
  type OrderNumberConfig,
  type ParsedInbound,
  type SendButtonsNodeConfig,
  type SendListNodeConfig,
  type SendMediaNodeConfig,
  type SendCtaUrlNodeConfig,
  type SendTemplateNodeConfig,
  type SendMessageNodeConfig,
  type SetTagNodeConfig,
  type StartNodeConfig,
  type KeywordTriggerConfig,
  type TextFallbackConfig,
} from "./types";

// ============================================================
// Engine-authored customer texts (everything else a customer sees
// comes from the flow's own node config) live in the account's
// business settings (settings.texts) — see lib/business/settings.ts.
// Only these two structural prompts stay here.
// ============================================================

/** The account's business settings (cached per account for a minute). */
function bizOf(db: AdminClient, accountId: string): Promise<BusinessSettings> {
  return loadBusinessSettings(db, accountId);
}

const editLinePrompt = (n: number, line: string) =>
  `Escriba cómo debe quedar el *${n}* (_${line}_), o escriba *borrar* para quitarlo.`;
const editOutOfRangeText = (max: number) =>
  `Ese número no está en su lista 🙂 Escriba un número del 1 al ${max}.`;

// ============================================================
// Pure helpers — extracted so engine.test.ts can exercise them
// without a Supabase / Meta mock.
// ============================================================

/**
 * Given a node + the customer's reply_id, return the next_node_key
 * to advance to, or `null` if no option matches.
 */
export function matchReplyId(
  node: { node_type: string; config: Record<string, unknown> },
  reply_id: string,
): string | null {
  if (node.node_type === "send_buttons") {
    const cfg = node.config as unknown as SendButtonsNodeConfig;
    const hit = cfg.buttons?.find((b) => b.reply_id === reply_id);
    return hit?.next_node_key ?? null;
  }
  if (node.node_type === "send_list") {
    const cfg = node.config as unknown as SendListNodeConfig;
    for (const section of cfg.sections ?? []) {
      const hit = section.rows?.find((r) => r.reply_id === reply_id);
      if (hit) return hit.next_node_key;
    }
    return null;
  }
  return null;
}

/** The node's free-text capture, if it has one (see TextFallbackConfig). */
export function textFallbackOf(node: {
  node_type: string;
  config: Record<string, unknown>;
}): TextFallbackConfig | undefined {
  if (node.node_type === "send_buttons" || node.node_type === "send_list") {
    return (node.config as { text_fallback?: TextFallbackConfig }).text_fallback;
  }
  return undefined;
}

/** "1", "2.", "3)" or "4️⃣" → zero-based index; null for any other text. */
export function parseOptionNumber(text: string): number | null {
  // Keycap emoji ("1️⃣") count too — some customers copy them from the menu.
  const plain = text.replace(/\uFE0F?\u20E3/g, "");
  const m = plain.trim().match(/^(\d{1,2})\s*[.)-]?$/);
  return m ? Number(m[1]) - 1 : null;
}

/**
 * "1", "2." or "3)" typed at a buttons/list node picks that option, in
 * display order — customers used to numbered WhatsApp menus reply that
 * way instead of tapping, and without this a bare "1" was captured as
 * if it were an order line. Returns null for anything else.
 */
export function optionByNumber(
  node: { node_type: string; config: Record<string, unknown> },
  text: string,
): { reply_id: string; title: string } | null {
  const index = parseOptionNumber(text);
  if (index === null) return null;
  let options: Array<{ reply_id: string; title: string }> = [];
  if (node.node_type === "send_buttons") {
    options = (node.config as unknown as SendButtonsNodeConfig).buttons ?? [];
  } else if (node.node_type === "send_list") {
    const cfg = node.config as unknown as SendListNodeConfig;
    // A text menu only answers to the numbers it shows: a greeting that
    // lists no options must not turn "2" into the second (hidden) row.
    if (cfg.send_as_text && !textListsNumber(cfg.text ?? "", index + 1)) return null;
    options = (cfg.sections ?? []).flatMap((section) => section.rows ?? []);
  }
  const hit = options[index];
  return hit ? { reply_id: hit.reply_id, title: hit.title } : null;
}

/** "1️⃣ …", "1. …", "*1)* …" at the start of a line of a text menu. */
export function textListsNumber(text: string, n: number): boolean {
  return new RegExp(`(^|\\n)\\s*[*_]?${n}(\\uFE0F?\\u20E3|[.)-]|\\s)`).test(text);
}

function optionsOf(node: {
  node_type: string;
  config: Record<string, unknown>;
}): Array<{ reply_id: string; title: string; aliases?: string[] }> {
  if (node.node_type === "send_buttons") {
    return (node.config as unknown as SendButtonsNodeConfig).buttons ?? [];
  }
  if (node.node_type === "send_list") {
    return ((node.config as unknown as SendListNodeConfig).sections ?? []).flatMap(
      (section) => section.rows ?? [],
    );
  }
  return [];
}

/**
 * Typed text that IS an option: its title ("Ya terminé", "Consumidor
 * final") or one of its aliases ("listo", "sí"), ignoring case, accents
 * and emoji. Without this, "ya terminé" typed at the "¿algo más?" step
 * was captured as if it were a product.
 */
export function optionByText(
  node: { node_type: string; config: Record<string, unknown> },
  text: string,
): { reply_id: string; title: string } | null {
  const said = normalizeForMatch(text);
  if (!said) return null;
  // "quiero cotizar", "necesito hablar con un asesor": the option's words
  // after a polite lead-in count too.
  const bare = said.replace(OPTION_LEAD_IN, "").trim();
  for (const candidate of bare && bare !== said ? [said, bare] : [said]) {
    for (const o of optionsOf(node)) {
      const names = [o.title, ...(o.aliases ?? [])].map(normalizeForMatch).filter(Boolean);
      if (names.includes(candidate)) return { reply_id: o.reply_id, title: o.title };
    }
  }
  return null;
}

const OPTION_LEAD_IN =
  /^((por favor|porfa|disculpe|buenas|buenos dias|buenas tardes|buenas noches|hola)\s+)*((yo\s+)?(quiero|quisiera|deseo|desearia|necesito|me gustaria|quiero ver|ver|para|solo|solamente)\s+)+((un|una|el|la|los|las|mi|mis)\s+)?/;

/** The number of options when `text` is an option number that doesn't exist ("9" of 7), else null. */
export function outOfRangeOption(
  node: { node_type: string; config: Record<string, unknown> },
  text: string,
): number | null {
  const index = parseOptionNumber(text);
  const count = optionsOf(node).length;
  return index !== null && count > 0 && (index < 0 || index >= count) ? count : null;
}

const GREETING_WORDS = new Set([
  "hola", "ola", "holi", "buenas", "buenos", "buena", "buen", "dia", "dias", "tardes", "noches",
  "saludos", "hello", "hi", "que", "tal", "como", "esta", "estas", "señorita", "senorita", "amigo",
  "amiga", "tarde", "tarded", "noche", "feliz", "estan", "veci", "vecino", "vecina", "joven",
]);

/** "hola", "buenas tardes", "hola que tal" — a greeting and nothing else. */
export function isPlainGreeting(text: string): boolean {
  // "Vecinooo", "veciii": a call-out, stretched.
  const words = normalizeForMatch(text)
    .split(" ")
    .filter(Boolean)
    .map((w) => (/^(vecin[oa]+|veci+|vecinit[oa]s?|holaa+)$/.test(w) ? (w.startsWith("h") ? "hola" : "veci") : w));
  return words.length > 0 && words.length <= 4 && words.every((w) => GREETING_WORDS.has(w)) &&
    !words.every((w) => w === "que" || w === "tal" || w === "como" || w === "esta" || w === "estas");
}

/**
 * "Hola, le envío mi comprobante de pago", "adjunto la transferencia":
 * the customer is about to send a receipt photo (counter QR). Short
 * messages only — a long one with a receipt mention is something else.
 */
export function announcesReceipt(text: string): boolean {
  const t = normalizeForMatch(text);
  if (t.split(" ").filter(Boolean).length > 14) return false;
  return /\b(comprobante|voucher|deposito)\b/.test(t) ||
    /\b(envio|envie|mando|adjunto|paso|hice|realice)\b.*\b(transferencia|pago)\b/.test(t);
}

/** "Siii", "sí por favor", "así está bien", "todo bien", "ok gracias": a yes to the list shown. */
export function isListApproval(text: string): boolean {
  const t = normalizeForMatch(text).replace(/\b(si+|sip)\b/g, "si").trim();
  if (!t || t.split(" ").length > 6) return false;
  return /^(si|ok|okey|okay|oki|vale|dale|listo|perfecto|correcto|exacto|eso|claro|de acuerdo)( (si|por ?favor|porfa|porfis|gracias|veci|esta bien|todo bien|asi esta bien|eso es|enviel[oa]|mandel[oa]|confirmo))*$/.test(t) ||
    /^(asi|todo|ya|esta) (esta )?(bien|correcto|perfecto)( (gracias|veci|por ?favor))*$/.test(t) ||
    /^(confirmo|confirmado|enviel[oa]|mandel[oa]|envie nomas|mande nomas)( (por ?favor|porfa|gracias|veci))*$/.test(t);
}

/** "Cualquiera", "el que tenga", "el más barato": the note for the last line, or null. */
export function anyModelNote(text: string): string | null {
  const t = normalizeForMatch(text);
  if (t.split(" ").length > 6) return null;
  if (/\b(el|la|lo) (mas )?(barat[oa]|economic[oa])\b/.test(t)) return "el más económico";
  return /^(cualquiera|cualquier (modelo|uno|una|marca|tipo)|cualquiera esta bien|cualquiera nomas|(el|la|lo) que (sea|tenga|tengan|haya)|da igual|me da igual|el que usted (vea|recomiende)|el que me recomiende)( (esta bien|nomas|no mas|por favor|porfa|gracias))*$/.test(t)
    ? "cualquier modelo"
    : null;
}

/** A bare acknowledgement ("sí", "ok", "gracias") — never an order line. */
export function isAckOnly(text: string): boolean {
  return isAckText(text);
}

/** "Quiero hablar con un asesor / una persona / alguien". */
export function isHumanRequest(text: string): boolean {
  const said = normalizeForMatch(text);
  return said.length <= 80 && (
    /\b(hablar|comunicar(me)?|atender?me|contactar|pasar(me)?)\b.*\b(asesor|asesora|persona|alguien|humano|agente|vendedor|vendedora|encargad[oa]|operador[a]?)\b/.test(said) ||
    /\b(un|una) (asesor|asesora|persona|humano|agente)\b/.test(said) && said.split(" ").length <= 6 ||
    /^(asesor|asesora|persona|humano|agente)$/.test(said) ||
    // "¿Hay alguna persona que me atienda?", "que me atienda alguien"
    /\b(alguna persona|alguien|una persona|un asesor|una asesora|un humano)\b.*\b(atienda|atiende|ayude|responda|conteste)\b/.test(said) ||
    /\b(me atiende|me atienda|atiendame|me ayude|me responda)\b.*\b(persona|alguien|asesor|asesora|humano)\b/.test(said)
  );
}

/** "Indíqueme qué nomás está", "¿qué llevo?", "muéstreme mi lista" — not a product. */
export function isListRequest(text: string): boolean {
  const said = normalizeForMatch(text);
  return said.length <= 80 && (
    /\b((que|qie|qe|ke|q) (mas|nomas|no mas|tengo|llevo|lleva|esta|estan|hay|anoto|anotaron|pedi)|mi lista|la lista|mi pedido)\b/.test(said) &&
      /\b(indiqueme|indique|indiquenme|digame|diga|muestreme|muestre|mandeme|mande|envieme|ver|leame|repitame|repita|que|qie)\b/.test(said)
  ) && !/\b(esta mal|no esta|corregir|cambiar|quitar)\b/.test(said);
}

/**
 * "Solo 5 paquetes, perdón", "mejor 3", "no, eran 4 libras": the
 * customer fixes the quantity of what they just said. Returns the new
 * quantity ("5 paquetes", "3") or null.
 */
export function quantityCorrection(text: string): string | null {
  const t = normalizeForMatch(text).replace(/[.,!]/g, " ").replace(/\s+/g, " ").trim();
  const m = t.match(
    /^(?:(?:solo|solamente|mejor|no|perdon|disculpe|eran|son|corrijo|corrigiendo|perdone)\s+)+(\d+(?:[.,]\d+)?)(?:\s+([a-zñ]+))?(?:\s+(?:perdon|disculpe|por favor|nomas|no mas|mejor))*$/,
  ) ?? t.match(/^(\d+(?:[.,]\d+)?)(?:\s+([a-zñ]+))?\s+(?:perdon|disculpe|mejor|nomas|no mas)$/);
  if (!m) return null;
  const unit = m[2] && !/^(perdon|disculpe|mejor|nomas)$/.test(m[2]) ? ` ${m[2]}` : "";
  return `${m[1]}${unit}`;
}

/** "6 paquetes tortillas" + "5 paquetes" → "5 paquetes tortillas"; a line without quantity gets it in front. */
export function withQuantity(line: string, quantity: string): string {
  const [qty, unit] = quantity.split(" ");
  const m = line.match(/^(\d+(?:[.,]\d+)?)\s+(\S+)?/);
  if (!m) return `${quantity} ${line}`;
  // Same unit (or none given): only the number changes.
  if (!unit || (m[2] && normalizeForMatch(m[2]) === normalizeForMatch(unit))) return line.replace(/^\d+(?:[.,]\d+)?/, qty);
  return line.replace(/^\d+(?:[.,]\d+)?\s+\S+/, quantity);
}

/** "Una consulta", "tengo una pregunta": the question comes next — not a product. */
export function isQuestionOpener(text: string): boolean {
  return /^((hola|buenas|buenos dias|buenas tardes|buenas noches|disculpe)\s+)*((tengo|le hago|le tengo|hago)\s+)?(una|1)?\s*(consulta|pregunta|duda|inquietud)(\s+(por favor|porfa|rapida|rapidita))?$/.test(
    normalizeForMatch(text),
  );
}

/** "Una cotización formal", "una proforma": a person prepares it. */
export function isFormalQuoteRequest(text: string): boolean {
  return /\b(cotizacion formal|cotizacion por escrito|cotizacion en pdf|cotizacion membretada|proforma|pro forma|cotizar (un|el|mi|este|unos|los) (pedido|material|materiales|lista|listado)|cotizacion (de|del|para) (un|el|mi|una) (pedido|obra|material|materiales|lista)|cotizar [a-z0-9ñ ]{0,40}para (mi|nuestra|la|una) (empresa|institucion|oficina|compania|negocio))\b/.test(
    normalizeForMatch(text),
  );
}

/** "Solo necesito una cotización", "solo quiero saber el precio" (Nov 12): prices first, not a change to the list. */
export function isQuoteOnly(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.split(" ").length <= 14 && (
    /\b(solo|solamente|unicamente|nada mas|no mas|nomas)\b.{0,30}\b(cotizacion|cotizar|presupuesto|proforma|precio|precios|valor|costo)\b/.test(t) ||
    /\b(necesito|quiero|quisiera|deseo|era|es|seria) (una |la |un |el )?(cotizacion|presupuesto)\b/.test(t) ||
    /^(es |era )?(una |para )?(cotizacion|presupuesto)( nomas| nada mas| no mas| por favor)?$/.test(t)
  );
}

/** The AI says it wrote the product down ("le anoto…", "anotamos…") — not just offering to ("¿se lo anoto?"). */
export function claimsWrittenDown(reply: string): boolean {
  // "Le anoto… ¿Cuántos necesita?": it's still waiting for the quantity —
  // an offer, so the answer ("100 unidades") writes the line.
  if (/¿\s*cu[aá]nt[oa]s?\b/i.test(reply)) return false;
  const statements = reply.replace(/¿[^?]*\?/g, " ");
  return /\b(le |lo |se lo )?(anoto|anotamos|anote|anotado|anotando)\b/.test(normalizeForMatch(statements));
}

/**
 * The order line for a product the AI said it wrote down, with the
 * customer's quantity when they gave one: "cotizando 200 sacos de cemento
 * holcim" + "cemento Holcim" → "200 sacos de cemento Holcim".
 */
export function offeredLine(text: string, product: string): string {
  const clean = product.trim();
  if (/^\d/.test(clean)) return clean;
  const m = normalizeForMatch(text).match(
    /\b(\d+(?:[.,]\d+)?)\s*(sacos?|unidades?|uds?|und|metros?|libras?|kilos?|fundas?|cajas?|galones?|litros?|paquetes?|rollos?|docenas?|piezas?|planchas?|tubos?|quintales?|baldes?|cartones?|botellas?|pares?)\b/,
  );
  if (!m || normalizeForMatch(clean).includes(m[1])) return clean;
  const unit = m[2];
  return normalizeForMatch(clean).startsWith(unit.replace(/s$/, ""))
    ? `${m[1]} ${clean}`
    : `${m[1]} ${unit} de ${clean}`;
}

/** A line of 50 or more units ("200 sacos de cemento", "100 baldes"): a big sale — a person right away. */
export function bigQuantityLine(text: string): string | null {
  for (const line of text.split("\n")) {
    const m = normalizeForMatch(line).match(/^(\d+(?:[.,]\d+)?)\s*([a-z]+)?/);
    // "200 o 220": sizes, not units.
    if (!m || /^\d+( (o|u|a|y))? \d+( [a-z]{1,3})?$/.test(normalizeForMatch(line))) continue;
    const qty = Number(m[1].replace(",", "."));
    // Weights and small measures run high without being a big order.
    if (qty >= 50 && !/^(g|gr|grs|gramos?|ml|cc|cm|mm|centimetros?|milimetros?|onzas?|oz|mililitros?)$/.test(m[2] ?? "")) {
      return line.trim();
    }
  }
  return null;
}

const DELIVERY_CITIES = [
  "guayaquil", "quito", "loja", "machala", "azogues", "gualaceo", "paute", "canar", "biblian", "giron",
  "santa isabel", "sigsig", "chordeleg", "macas", "ambato", "riobamba", "manta", "portoviejo",
  "santo domingo", "ibarra", "esmeraldas", "babahoyo", "milagro", "la troncal", "limon", "mendez",
  "zamora", "yantzaza", "pasaje", "el guabo", "huaquillas", "santa rosa", "pucara", "nabon", "ona",
  "sevilla de oro", "el pan", "guachapala", "deleg", "suscal", "el tambo", "latacunga", "salinas",
];

/**
 * Where to deliver, when that's all the message says (Nov 12: "a
 * domicilio, pero fuera de cuenca" got "escríbame qué productos
 * necesita"). Null for anything else.
 */
export function deliveryDestination(text: string): { note: string; outside: boolean } | null {
  const t = normalizeForMatch(text);
  if (!t || t.split(" ").length > 16 || /\d/.test(t)) return null;
  const city = DELIVERY_CITIES.find((c) => new RegExp(`\\b${c}\\b`).test(t));
  const cityName = city ? city.replace(/\b\p{L}/gu, (l) => l.toUpperCase()) : "";
  if (/\bfuera de cuenca\b/.test(t)) {
    return { note: `fuera de Cuenca${cityName ? ` (${cityName})` : ""}`, outside: true };
  }
  if (city && (/\b(envio|envios|enviar|envien|envian|entrega|entregar|entreguen|despacho|despachar|domicilio|llevar|lleven|mandar|manden)\b/.test(t) || t.split(" ").length <= 3)) {
    return { note: `fuera de Cuenca (${cityName})`, outside: true };
  }
  if (/^(a|para|con) (domicilio|entrega a domicilio)( por favor| porfa)?$/.test(t) || /^(es |seria |lo quiero |la quiero )?(a|para) domicilio\b/.test(t) && t.split(" ").length <= 6) {
    return { note: "a domicilio", outside: false };
  }
  return null;
}

/** "Te mando los datos", "ya le envío", "un momento" while registering: they're about to send them. */
export function isAboutToSendData(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.split(" ").length <= 10 &&
    /\b((te|le|les) (mando|envio|paso|escribo)|ya (te|le|les) (mando|envio|paso)|ahi (te|le|les) (mando|envio|va|van)|un momento|un momentito|espere|espereme|ya va|ya mismo)\b/.test(t);
}

/** "Gracias, ya no necesito", "olvídelo": the customer drops the order. */
export function isOrderCancel(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.length <= 80 &&
    /\b(ya no (necesito|quiero|deseo|hace falta|es necesario|gracias)|ya no lo (necesito|quiero)|ya no nada|olvidelo|olvidalo|cancel(ar|e|o)( (el|mi))? pedido|ya (lo )?compre|ya (lo )?consegui|ya me fui a comprar)\b/.test(t);
}

/** The website chat button's default text, about the site itself (no real question in it). */
export function isWebsiteChatGreeting(text: string): boolean {
  const m = normalizeForMatch(text).match(/necesito mas informacion sobre (.*)$/);
  if (!m) return false;
  // What's left is only web addresses: "ferrotiendaec com https ferrotiendaec com".
  const words = m[1].split(" ").filter(Boolean);
  const tld = /^(com|ec|net|org|es)$/;
  return words.length > 0 && words.some((w) => tld.test(w)) &&
    words.every((w, i) => /^(https?|www)$/.test(w) || tld.test(w) || (!!words[i + 1] && tld.test(words[i + 1])));
}

/** "¿Me puede ayudar?", "¿hola?", "¿alguien?": still waiting for someone. */
export function isHelpNudge(text: string): boolean {
  return /^(hola |veci |disculpe )?(me (puede|pueden|podria|podrian) (ayudar|atender)|alguien (me )?(atiende|ayuda|responde)|alguien|ayuda|ayudeme|hola|me atienden|me ayudan)( por favor| porfa)?$/.test(
    normalizeForMatch(text),
  ) && /\?|ayud|alguien|atien/.test(text.toLowerCase());
}

/** A location shared from WhatsApp (the webhook writes it as a Google Maps link). */
export function isSharedLocation(text: string): boolean {
  return /https:\/\/maps\.google\.com\/\?q=-?\d/.test(text) && text.length <= 300;
}

/** A supplier, a salesperson or a sponsorship request — not a customer ordering. */
export function isVendorPitch(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.split(" ").length >= 6 &&
    /\b(les compartimos|les ofrecemos|ofrecemos nuestros|ofrecerles|nuestros (equipos|productos|servicios) en venta|equipos en venta|propuesta (comercial|de auspicio|de patrocinio)|auspicio|patrocinio|nuestros servicios de|somos (una )?(empresa|distribuidora|importadora|agencia)|soy (asesor|ejecutivo|ejecutiva|representante) (comercial|de ventas)|quisiera ofrecerles|quiero ofrecerles|(queria|quisiera|quiero|queremos) (contarles|presentarles|comentarles)|les (presento|presentamos|escribo de parte)|estamos (probando|ofreciendo|lanzando)|asistente (virtual|de ia|con ia)|chatbot|agendar una (demo|reunion|llamada)|una demo|somos (fabricantes|exportadores|productores|proveedores|mayoristas)|fabricantes y exportadores|puedo suministrar|podemos suministrar)\b/.test(t);
}

/** "Muéstreme los que tiene", "¿qué modelos hay?" without a question mark: show the catalog. */
export function isShowMeRequest(text: string): boolean {
  const t = normalizeForMatch(text);
  if (t.length > 160) return false;
  // "¿Tienes fotos?", "envíeme fotitos con los precios", "le pido unas fotos".
  if (/\b(tiene|tienes|tienen|enviar|enviarme|envie|envieme|mande|mandar|mandarme|pasar|pasarme|pase|ver|pido|regala|regaleme|hay)\b.{0,25}\b(fotos|fotitos|imagenes|fotografias)\b/.test(t)) return true;
  return t.length <= 80 &&
    /\b(muestreme|muestrame|muestre|muestreme|me muestra|me muesta|muetreme|mandeme fotos|envieme fotos|mande fotos|fotos de los|los que tiene|los q tiene|que opciones tiene|que modelos tiene|ver el catalogo|ver catalogo|ver los productos)\b/.test(t);
}

/** A product asked about from the web: one line, and the order opens with it on offer. Null when this chat can't take it. */
async function answerWebProduct(
  db: AdminClient,
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
  product: string,
): Promise<DispatchInboundResult | null> {
  const biz = await bizOf(db, input.accountId);
  const flow = await findDefaultEntryFlow(db, input.accountId);
  if (!flow?.entry_node_id) return null;
  const run = await loadActiveRunForContact(db, input.accountId, input.contactId);
  if (run ? run.flow_id !== flow.id : !(await botOwnsConversation(db, input.conversationId))) return null;
  const chat = {
    accountId: input.accountId,
    userId: input.userId,
    conversationId: input.conversationId,
    contactId: input.contactId,
  };
  if (isBlockedProduct(biz, product)) {
    await engineSendText({ ...chat, text: biz.blockedProducts.reply });
    return { consumed: true, flow_run_id: run?.id, outcome: "no_match" };
  }
  // "ARROZ MIL UNO DE 5LB" → "Arroz mil uno de 5lb": not shouted.
  const name = product === product.toUpperCase() ? product[0] + product.slice(1).toLowerCase() : product;
  await engineSendText({ ...chat, text: `¡Hola! 😊 Con gusto le ayudo con *${name}*. ¿Cuántos necesita?` });
  if (run) {
    await saveVars(db, run, { ...run.vars, __offered_product: name });
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  return startNewRun(db, flow, input, await loadAllNodes(db, flow.id), {
    silent: true,
    vars: { __offered_product: name },
  });
}

/**
 * "Rapidito" / "el rapidito": the catalog's own name (Mi negocio → shopName
 * or shopButton) typed on its own — the customer wants that button.
 */
export function isShopKeyword(biz: Pick<BusinessSettings, "shopName" | "shopButton">, text: string): boolean {
  return shopKeywordOf(biz, text) !== null;
}

// Greeting and "I want to order" words around the catalog's name.
const SHOP_FILLER = new Set(
  "hola holi buenas buenos buen dia dias tarde tardes noche noches quiero quisiera queria deseo deseaba hacer realizar un una mi pedido pedir por favor porfa el la al ver abrir me da de en con compra comprar usar".split(" "),
);

/**
 * The catalog's name (normalized) when the message is just that name,
 * maybe with a greeting and "quiero hacer un pedido" around it — the
 * web's and the ads' RAPIDITO button send "Hola, quiero hacer un pedido
 * RAPIDITO ⚡". Null for anything else ("rapidito, necesito arroz").
 */
export function shopKeywordOf(biz: Pick<BusinessSettings, "shopName" | "shopButton">, text: string): string | null {
  const t = normalizeForMatch(text);
  if (t.length > 80) return null;
  const rest = t.split(" ").filter((w) => w && !SHOP_FILLER.has(w)).join(" ");
  if (!rest) return null;
  const names = [biz.shopName, biz.shopButton].map((n) => normalizeForMatch(n).trim()).filter((n) => n.length >= 4);
  return names.includes(rest) ? rest : null;
}

/** "¿Me puede enviar una foto del modelo?", "mándeme fotito de esa": a picture of what they're asking about. */
export function isPhotoOfProductRequest(text: string): boolean {
  const t = normalizeForMatch(text);
  // "Pistola de calor fotos" (Nov 30): the product, then what they want of it.
  if (/^[a-z][a-z ]{2,40} (foto|fotos|fotito|fotitos)( por favor| porfa)?$/.test(t) && !/\b(para|de|imprim\w*|revelar|tamano|marco|album|papel|mi|mis|la|las|le|les|adjunto) (foto|fotos)\b|\bimprim/.test(t)) return true;
  return t.split(" ").length <= 20 &&
    /\b(enviar|enviarme|envie|envieme|mande|mandar|mandarme|mandeme|pasar|pasarme|pase|paseme|ver|tiene|tienen|regala|regaleme|puede|podria)\b.{0,25}\b(foto|fotos|fotito|fotitos|imagen|imagenes|fotografia)\b/.test(t) &&
    !/\b(catalogo|todos los productos|toda la tienda)\b/.test(t);
}

/** "¿Dispone en este momento? Lo necesito hoy": whether it's there today — a person's call. */
export function isUrgentAvailability(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.split(" ").length <= 25 &&
    (/\b(dispone|disponen|tiene|tienen|tendra|tendran|hay)\b.{0,30}\b(ahora|hoy|en este momento|ahorita|ya mismo)\b/.test(t) ||
      /\blo (necesito|ocupo|requiero) (para )?(hoy|ya|urgente|ahorita|ahora)\b/.test(t));
}

/** "Mañana la estoy visitando", "ahorita paso por ahí": they'll come to the store. */
export function isComingToStore(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.split(" ").length <= 25 && !/[?¿]/.test(text) &&
    /\b(manana|hoy|ahora|ahorita|luego|despues|mas tarde|en la tarde|el (lunes|martes|miercoles|jueves|viernes|sabado|domingo))\b.{0,25}\b(visitando|visito|visitare|paso (por|a ver|viendo|personalmente)|pasare|pasando|me acerco|me acercare|voy (a ver|personalmente|para alla|por alla|a la tienda))\b/.test(t);
}

/** "Corregir", "✏️ Corregir" typed (or a stale button) while writing the list. */
export function isCorrectionRequest(text: string): boolean {
  return /^(quiero |deseo )?(corregir|corregir la lista|corregir lista|cambiar algo|editar|editar la lista)$/.test(normalizeForMatch(text));
}

/** "Quiero 2 sacos de cemento" → "2 sacos de cemento" (the words before the product). */
export function stripOrderLeadIn(line: string): string {
  const stripped = line
    .replace(
      /^((hola|buenas|buenos d[ií]as|por favor|porfa|disculpe|quiero|quisiera|quer[ií]a|deseo|deseaba|desear[ií]a|busco|buscaba|necesito|necesitaba|ocupo|me ayuda con|me ayudan con|me puede ayudar con|d[eé]me|me da|me das|me puede dar|me pueden dar|me regala|me vende|me manda|me env[ií]a|env[ií]eme|m[aá]ndeme|adem[aá]s|tambi[eé]n|y tambi[eé]n)[\s,:]+)+/i,
      "",
    )
    .trim();
  return stripped || line;
}

/** Whether the run is holding an order list the customer is still building. */
function runHoldsList(run: FlowRunRow): boolean {
  return Object.entries(run.vars).some(
    ([k, v]) => k.endsWith("_numbered") && typeof v === "string" && v.trim() !== "",
  );
}

/**
 * Case-insensitive contains/exact match against a list of keywords.
 * Used by the trigger evaluator. Stable enough that the v3 builder
 * UI can preview matches by passing canned strings.
 *
 * "contains" matches whole words/phrases only (accent-insensitive
 * unless case_sensitive): a plain substring test made "2 cholas" match
 * "hola" and "menudencia" match "menu", which restarted a customer's
 * flow and wiped their order mid-conversation.
 */
export function matchesKeywordTrigger(
  text: string,
  cfg: KeywordTriggerConfig,
): boolean {
  if (!text || !cfg.keywords?.length) return false;
  const matchType = cfg.match_type ?? "contains";
  if (cfg.case_sensitive) {
    for (const needle of cfg.keywords) {
      if (!needle) continue;
      if (matchType === "exact" ? text === needle : text.includes(needle)) {
        return true;
      }
    }
    return false;
  }
  const haystack = normalizeForMatch(text);
  const paddedHaystack = ` ${haystack} `;
  for (const raw of cfg.keywords) {
    if (!raw) continue;
    const needle = normalizeForMatch(raw);
    if (!needle) continue;
    if (
      matchType === "exact"
        ? haystack === needle
        : paddedHaystack.includes(` ${needle} `)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Stricter than `matchesKeywordTrigger`, used only while the contact
 * already has an ACTIVE run: restarting throws away that run's state
 * (the order captured so far), so only a short message that is
 * essentially the command itself ("hola", "menú", "buenas tardes")
 * counts. "Hola, también quiero 2 panes" mid-order is an order line,
 * not a request to start over.
 */
export const RESTART_MAX_WORDS = 3;

export function isRestartCommand(
  text: string,
  cfg: KeywordTriggerConfig,
): boolean {
  if (!matchesKeywordTrigger(text, cfg)) return false;
  const words = normalizeForMatch(text).split(" ").filter(Boolean);
  return words.length <= RESTART_MAX_WORDS;
}

/** Nodes that advance to a next_node_key without waiting for input. */
export function isAutoAdvancing(node_type: string): boolean {
  return (
    node_type === "start" ||
    node_type === "send_message" ||
    node_type === "send_media" ||
    node_type === "send_cta_url" ||
    node_type === "send_template" ||
    node_type === "condition" ||
    node_type === "set_tag"
  );
}

/** Nodes that send a prompt and suspend awaiting a customer reply. */
export function isSuspending(node_type: string): boolean {
  return (
    node_type === "send_buttons" ||
    node_type === "send_list" ||
    node_type === "collect_input"
  );
}

/** Nodes that end the run. */
export function isTerminal(node_type: string): boolean {
  return node_type === "handoff" || node_type === "end";
}

/**
 * Evaluate a `condition` node's predicate against the current run
 * state. Exported pure for unit testing — the engine wraps it with a
 * DB lookup for `tag` / `contact_field` subjects.
 */
export function evaluateConditionPredicate(args: {
  operator: ConditionNodeConfig["operator"];
  /**
   * Resolved value of the subject. `undefined` means the subject is
   * absent (no var with that key / no such tag / contact field is
   * null). Pure function: caller does the DB lookup.
   */
  subjectValue: string | undefined;
  /** The configured comparison value, when applicable. */
  configValue: string | undefined;
}): boolean {
  switch (args.operator) {
    case "present":
      return args.subjectValue !== undefined && args.subjectValue !== "";
    case "absent":
      return args.subjectValue === undefined || args.subjectValue === "";
    case "equals":
      if (args.subjectValue === undefined) return false;
      return args.subjectValue === (args.configValue ?? "");
    case "contains":
      if (args.subjectValue === undefined) return false;
      return args.subjectValue.includes(args.configValue ?? "");
  }
}

// ============================================================
// DB I/O — wrapped in tiny helpers so the dispatch flow stays
// readable. Errors surface as thrown — the entry point catches.
// ============================================================

type AdminClient = ReturnType<typeof supabaseAdmin>;

async function loadActiveRunForContact(
  db: AdminClient,
  accountId: string,
  contactId: string,
): Promise<FlowRunRow | null> {
  // The partial unique index `idx_one_active_run_per_contact` was
  // rebuilt in migration 017 over `(account_id, contact_id)` — so
  // "two active runs for one contact in one account" is impossible
  // by design. But a future migration glitch or manual SQL could
  // create one, and .maybeSingle() throws on >1 row — which would
  // kill dispatch for that contact's webhook entirely. .limit(1) is
  // forgiving: pick the newest, let the cron sweep clean up the
  // stale one.
  const { data, error } = await db
    .from("flow_runs")
    .select("*")
    .eq("account_id", accountId)
    .eq("contact_id", contactId)
    .eq("status", "active")
    .order("started_at", { ascending: false })
    .limit(1);
  if (error) {
    console.error("[flows] loadActiveRunForContact error:", error.message);
    return null;
  }
  const rows = (data as FlowRunRow[] | null) ?? [];
  return rows[0] ?? null;
}

async function loadFlow(
  db: AdminClient,
  flowId: string,
): Promise<FlowRow | null> {
  const { data, error } = await db
    .from("flows")
    .select("*")
    .eq("id", flowId)
    .maybeSingle();
  if (error) {
    console.error("[flows] loadFlow error:", error.message);
    return null;
  }
  return (data as FlowRow | null) ?? null;
}

/**
 * Load every node of a flow in one round trip and key them by
 * `node_key`. The advance loop is then in-memory — a 5-node
 * auto-advancing chain costs one SELECT, not five.
 *
 * Returns an empty map on error so the caller can still dispatch
 * cleanly (every subsequent .get() returns undefined → the run
 * fails with node_not_found, same as the old per-node lookup).
 */
async function loadAllNodes(
  db: AdminClient,
  flowId: string,
): Promise<Map<string, FlowNodeRow>> {
  const { data, error } = await db
    .from("flow_nodes")
    .select("*")
    .eq("flow_id", flowId);
  if (error) {
    console.error("[flows] loadAllNodes error:", error.message);
    return new Map();
  }
  const map = new Map<string, FlowNodeRow>();
  for (const row of (data ?? []) as FlowNodeRow[]) {
    map.set(row.node_key, row);
  }
  return map;
}

async function logEvent(
  db: AdminClient,
  flowRunId: string,
  event_type:
    | "started"
    | "node_entered"
    | "message_sent"
    | "reply_received"
    | "fallback_fired"
    | "handoff"
    | "timeout"
    | "error"
    | "completed",
  node_key: string | null,
  payload: Record<string, unknown> = {},
): Promise<void> {
  const { error } = await db.from("flow_run_events").insert({
    flow_run_id: flowRunId,
    event_type,
    node_key,
    payload,
  });
  if (error) {
    // Logging failure is non-fatal — surface but don't throw.
    console.error("[flows] logEvent error:", error.message);
  }
}

/**
 * Idempotency check — has a `reply_received` event with this Meta
 * message_id already been recorded for any of the contact's flow
 * runs? If yes, the inbound is a duplicate (Meta retry) and we
 * exit without re-advancing.
 *
 * Implementation note: scoped to runs belonging to this user/contact
 * so the lookup is cheap (the index on flow_run_events(flow_run_id,
 * event_type) plus the small set of runs per contact).
 */
async function isDuplicateInbound(
  db: AdminClient,
  accountId: string,
  contactId: string,
  metaMessageId: string,
): Promise<boolean> {
  // Fetch ALL run ids for this contact in this account (active +
  // historical). Bounded by how many flows the customer has been
  // through — small.
  const { data: runs } = await db
    .from("flow_runs")
    .select("id")
    .eq("account_id", accountId)
    .eq("contact_id", contactId);
  if (!runs?.length) return false;
  const runIds = runs.map((r) => (r as { id: string }).id);

  const { count } = await db
    .from("flow_run_events")
    .select("id", { count: "exact", head: true })
    .in("flow_run_id", runIds)
    .eq("event_type", "reply_received")
    .filter("payload->>meta_message_id", "eq", metaMessageId);
  return (count ?? 0) > 0;
}

async function findEntryFlow(
  db: AdminClient,
  accountId: string,
  message: ParsedInbound,
  isFirstInbound: boolean,
  /** True when checking whether to abandon an active run — see
   *  `isRestartCommand` for why that needs a stricter match. */
  restartOnly = false,
): Promise<FlowRow | null> {
  // Only text messages can match an entry trigger. Interactive replies
  // are responses to existing prompts; they never start a new flow.
  if (message.kind !== "text") return null;
  const matchKeyword = restartOnly ? isRestartCommand : matchesKeywordTrigger;

  // Pull all active flows for this account. Active set is bounded
  // (the builder discourages double-trigger overlap; partial index
  // makes the lookup index-supported).
  const { data: flows, error } = await db
    .from("flows")
    .select("*")
    .eq("account_id", accountId)
    .eq("status", "active")
    .order("created_at", { ascending: true });
  if (error || !flows) return null;

  const typed = flows as FlowRow[];
  for (const flow of typed) {
    if (flow.trigger_type === "keyword") {
      if (matchKeyword(
        message.text,
        flow.trigger_config as KeywordTriggerConfig,
      )) {
        return flow;
      }
    } else if (flow.trigger_type === "first_inbound_message" && isFirstInbound) {
      return flow;
    }
    // 'manual' triggers do not auto-start from inbound messages.
  }
  return null;
}

/**
 * Non-text inbounds worth answering even with no active run: a catalog
 * cart, or a voice note / video (which otherwise gets no reply at all —
 * the AI auto-reply only handles text).
 */
export function isBotAddressableNonText(message: ParsedInbound): boolean {
  return (
    message.kind === "order" ||
    (message.kind === "other" &&
      (message.message_type === "audio" ||
        message.message_type === "video" ||
        message.message_type === "document"))
  );
}

/**
 * The account's "main menu" flow for inbounds that can't match a
 * keyword (see isBotAddressableNonText): the oldest active flow with an
 * inbound-driven trigger, same ordering findEntryFlow uses.
 */
async function findDefaultEntryFlow(
  db: AdminClient,
  accountId: string,
): Promise<FlowRow | null> {
  const { data, error } = await db
    .from("flows")
    .select("*")
    .eq("account_id", accountId)
    .eq("status", "active")
    .in("trigger_type", ["keyword", "first_inbound_message"])
    .order("created_at", { ascending: true })
    .limit(1);
  if (error) return null;
  return ((data as FlowRow[] | null) ?? [])[0] ?? null;
}

// ============================================================
// Node executors — each handles ONE node type. send_buttons and
// send_list also persist `last_prompt_message_id` so the inbox
// thread can quote the prompt the customer is replying to.
// ============================================================

async function sendButtonsAndSuspend(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<{ outcome: "advanced"; node_key: string }> {
  const cfg = node.config as unknown as SendButtonsNodeConfig;
  const { whatsapp_message_id } = await engineSendInteractiveButtons({
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    // interpolateVars: send_message/collect_input already ran captured
    // vars (and now vars.contact_name) through this — send_buttons never
    // did, so "{{vars.contact_name}}" rendered literally instead of
    // resolving, the one node type in the "suspend and wait" family that
    // skipped it.
    bodyText: interpolateVars(cfg.text, run.vars),
    headerText: cfg.header_text ? interpolateVars(cfg.header_text, run.vars) : cfg.header_text,
    footerText: cfg.footer_text ? interpolateVars(cfg.footer_text, run.vars) : cfg.footer_text,
    buttons: cfg.buttons.map((b) => ({ id: b.reply_id, title: b.title })),
  });
  await logEvent(db, run.id, "message_sent", node.node_key, {
    node_type: "send_buttons",
    whatsapp_message_id,
  });
  // Look up our internal message id so we can stash it on the run.
  // Cheap — indexed on `messages.message_id`.
  const { data: msg } = await db
    .from("messages")
    .select("id")
    .eq("message_id", whatsapp_message_id)
    .maybeSingle();
  await db
    .from("flow_runs")
    .update({
      last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
    })
    .eq("id", run.id);
  return { outcome: "advanced", node_key: node.node_key };
}

/**
 * The same introduction button reached this customer lately and they only
 * said hello: the greeting is enough. Asking for it ("menú", "catálogo")
 * always shows it.
 */
async function introSeenLately(db: AdminClient, conversationId: string, hours: number, text: string): Promise<boolean> {
  const { data: last } = await db
    .from("messages")
    .select("content_text")
    .eq("conversation_id", conversationId)
    .eq("sender_type", "customer")
    .order("created_at", { ascending: false })
    .limit(1);
  const said = ((last as { content_text: string | null }[] | null) ?? [])[0]?.content_text ?? "";
  if (!isPlainGreeting(said)) return false;
  const { data } = await db
    .from("messages")
    .select("content_text")
    .eq("conversation_id", conversationId)
    .eq("sender_type", "bot")
    .eq("content_type", "interactive")
    .neq("status", "failed")
    .gte("created_at", new Date(Date.now() - hours * 3_600_000).toISOString())
    .limit(100);
  return ((data as { content_text: string | null }[] | null) ?? []).some((m) => (m.content_text ?? "").trim() === text.trim());
}

/** A list's intro_cta: the link button first, or just its text when the link isn't usable or the send fails. */
async function sendIntroCta(
  db: AdminClient,
  run: FlowRunRow,
  nodeKey: string,
  cta: NonNullable<SendListNodeConfig["intro_cta"]>,
): Promise<void> {
  const text = interpolateVars(cta.text, run.vars);
  if (!text.trim()) return;
  if (cta.every_hours && run.conversation_id && (await introSeenLately(db, run.conversation_id, cta.every_hours, text))) return;
  const url = interpolateVarsForUrl(cta.url, run.vars);
  if (/^https:\/\/[^\s/]+/.test(url)) {
    try {
      const { whatsapp_message_id } = await engineSendCtaUrl({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id!,
        contactId: run.contact_id!,
        bodyText: text,
        buttonText: cta.button_text,
        url,
        headerImageUrl: cta.header_image_url || undefined,
      });
      await logEvent(db, run.id, "message_sent", nodeKey, { node_type: "intro_cta", whatsapp_message_id });
      return;
    } catch (err) {
      await logEvent(db, run.id, "error", nodeKey, {
        reason: "intro_cta_failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  await sendEngineText(db, run, nodeKey, text, "intro_cta_without_link");
}

async function sendListAndSuspend(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<{ outcome: "advanced"; node_key: string }> {
  const cfg = node.config as unknown as SendListNodeConfig;
  if (cfg.intro_cta && !cfg.intro_cta.after) await sendIntroCta(db, run, node.node_key, cfg.intro_cta);
  const { whatsapp_message_id } = cfg.send_as_text
    ? // A plain numbered menu (the customer replies with a number — see
      // optionByNumber). `text` must already list the options in row
      // order; a plain text also keeps any link in it tappable.
      await engineSendText({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id!,
        contactId: run.contact_id!,
        text: interpolateVars(cfg.text, run.vars),
      })
    : await engineSendInteractiveList({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id!,
        contactId: run.contact_id!,
        // Same gap as send_buttons (see comment there) — never interpolated.
        bodyText: interpolateVars(cfg.text, run.vars),
        buttonLabel: cfg.button_label,
        headerText: cfg.header_text ? interpolateVars(cfg.header_text, run.vars) : cfg.header_text,
        footerText: cfg.footer_text ? interpolateVars(cfg.footer_text, run.vars) : cfg.footer_text,
        sections: cfg.sections.map((s) => ({
          title: s.title,
          rows: s.rows.map((r) => ({
            id: r.reply_id,
            title: r.title,
            description: r.description,
          })),
        })),
      });
  await logEvent(db, run.id, "message_sent", node.node_key, {
    node_type: "send_list",
    whatsapp_message_id,
  });
  // A separate, eye-catching link message after the greeting.
  if (cfg.intro_cta?.after) await sendIntroCta(db, run, node.node_key, cfg.intro_cta);
  const { data: msg } = await db
    .from("messages")
    .select("id")
    .eq("message_id", whatsapp_message_id)
    .maybeSingle();
  await db
    .from("flow_runs")
    .update({
      last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
    })
    .eq("id", run.id);
  return { outcome: "advanced", node_key: node.node_key };
}

async function executeHandoff(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<void> {
  const cfg = node.config as unknown as HandoffNodeConfig;
  // "servicio-{{vars.svc_tipo_choice}}" → tag "servicio-gasfiteria".
  if (cfg.tag && run.contact_id) {
    const used = [...cfg.tag.matchAll(/\{\{vars\.([a-zA-Z0-9_]+)\}\}/g)].map((m) => run.vars[m[1]]);
    const tagName = normalizeForMatch(interpolateVars(cfg.tag, run.vars)).replace(/ /g, "-").slice(0, 40);
    if (tagName && used.every((v) => typeof v === "string" && v.trim())) {
      await tagContact(db, {
        accountId: run.account_id,
        userId: run.user_id,
        contactId: run.contact_id,
        tagName,
        color: "#0ea5e9",
      }).catch((err) => console.error("[flows] handoff tag failed:", err));
    }
  }
  const convUpdate: Record<string, unknown> = {
    status: "pending",
    updated_at: new Date().toISOString(),
  };
  if (cfg.assign_to) convUpdate.assigned_agent_id = cfg.assign_to;
  if (run.conversation_id) {
    await db
      .from("conversations")
      .update(convUpdate)
      .eq("id", run.conversation_id);
  }
  let resolvedNote = cfg.note ? interpolateVars(cfg.note, run.vars) : null;
  // A partner's guest (an Airbnb host's QR): the card and the staff alert
  // say which discount to apply when charging.
  if (cfg.create_order_card && cfg.card_board !== "services" && run.contact_id) {
    const biz = await bizOf(db, run.account_id);
    const host = await activeHostFor(db, biz, { accountId: run.account_id, contactId: run.contact_id });
    if (host) resolvedNote = `${resolvedNote ?? ""}\n${hostGuestLine(biz, host)}`.trim();
  }
  // What the customer said about the order along the way: only a quote,
  // where to deliver (Nov 12: "fuera de Cuenca" was lost).
  if (cfg.create_order_card && cfg.card_board !== "services") {
    const extra = [
      run.vars.__quote_only ? "💲 SOLO COTIZACIÓN: el cliente quiere precios antes de decidir" : "",
      typeof run.vars.delivery_note === "string" ? `🚚 Entrega: ${run.vars.delivery_note}` : "",
      typeof run.vars.delivery_location === "string" ? `📍 Ubicación: ${run.vars.delivery_location}` : "",
    ].filter(Boolean);
    if (extra.length) resolvedNote = `${resolvedNote ?? ""}\n${extra.join("\n")}`.trim();
  }
  await logEvent(db, run.id, "handoff", node.node_key, {
    // Same gap as send_buttons/send_list (see comments there) — a note
    // like "Pedido: {{vars.order_text}}" needs the captured var resolved
    // here, or the agent sees the literal template instead of the order.
    note: resolvedNote,
    assigned_to: cfg.assign_to ?? null,
  });
  await endRun(db, run.id, "handed_off", "handoff_node");
  await notifyHandoff(db, run, node.node_key, {
    summary: resolvedNote ?? "Un cliente necesita atención.",
    assignTo: cfg.assign_to,
    notifyUserIds: cfg.notify_user_ids,
  });

  if (cfg.create_order_card) {
    const total = Number(String(run.vars.order_total ?? "").replace(",", "."));
    const cardId = await upsertOrderCard(db, {
      accountId: run.account_id,
      userId: run.user_id,
      contactId: run.contact_id!,
      conversationId: run.conversation_id,
      dealId: typeof run.vars.__deal_id === "string" ? run.vars.__deal_id : null,
      title: orderCardTitle(run),
      notes: resolvedNote ?? "",
      value: Number.isFinite(total) ? total : undefined,
      pipelineName:
        cfg.card_board === "services" ? (await bizOf(db, run.account_id)).serviceBoard.pipelineName : undefined,
    });
    if (cardId && cardId !== run.vars.__deal_id) {
      await saveVars(db, run, { ...run.vars, __deal_id: cardId });
    }
    if (cfg.card_board !== "services") scheduleClosingPromo(db, run.id);
    // The date the bakery advisor understood becomes the card's
    // appointment (and a Google Calendar event) — staff confirm it.
    if (cardId && typeof run.vars.__appointment_local === "string") {
      const at = localToUtc(run.vars.__appointment_local, (await bizOf(db, run.account_id)).utcOffsetHours);
      if (at) {
        await db.from("deals").update({ appointment_at: at.toISOString() }).eq("id", cardId).is("appointment_at", null);
        await syncDealCalendar(db, cardId).catch(() => undefined);
      }
    }
  }

  // Keep the customer company after the handoff (see HandoffNodeConfig).
  // State lives on the ended run's vars: it's the record of this order.
  if (cfg.follow_up || cfg.after_handoff_reply) {
    const followUp: FollowUpState | undefined = cfg.follow_up
      ? { ...cfg.follow_up, asked: 0, reminded: 0, done: false, summary: resolvedNote ?? "" }
      : undefined;
    const vars = {
      ...run.vars,
      ...(followUp ? { __follow_up: followUp } : {}),
      ...(cfg.after_handoff_reply ? { __after_handoff_reply: cfg.after_handoff_reply } : {}),
    };
    await saveVars(db, run, vars);
    if (followUp && isWithinBusinessHours(await bizOf(db, run.account_id))) {
      scheduleFollowUp(db, run.id, followUp.every_minutes);
    }
  }
}

/**
 * Everything that should happen around ANY handoff, whether a
 * `handoff` node reached it or the fallback policy gave up: tell the
 * customer when nobody can answer until the next opening, alert staff
 * by WhatsApp template, and add in-app notifications for extra
 * teammates. All best-effort — a failure here never undoes the
 * handoff itself.
 */
async function notifyHandoff(
  db: AdminClient,
  run: FlowRunRow,
  nodeKey: string | null,
  args: {
    summary: string;
    assignTo?: string | null;
    notifyUserIds?: string[];
  },
): Promise<void> {
  const biz = await bizOf(db, run.account_id);
  if (!isWithinBusinessHours(biz)) {
    await sendEngineText(db, run, nodeKey, outOfHoursNotice(biz), "out_of_hours_notice");
  }

  // Best-effort — nobody watching the inbox otherwise finds out a
  // conversation needs a human until they happen to open WACRM.
  // Never let a notification failure affect the handoff itself. The
  // result is logged to flow_run_events (not just console.error) —
  // a newline-in-parameter bug here once silently failed every real
  // handoff across several live tests before anyone noticed.
  let staffResult: NotifyStaffResult | null = null;
  try {
    staffResult = await alertStaff(db, run, nodeKey, args.summary);
  } catch (err) {
    await logEvent(db, run.id, "error", nodeKey, {
      reason: "staff_notify_threw",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  // In-app notifications for the whole team (free — and the one channel
  // that works while WhatsApp alerts depend on staff being "on shift").
  // Includes the shared shop-floor account and any notify_user_ids.
  const noOneOnShift =
    staffResult !== null &&
    getStaffPhones(biz).length > 0 &&
    staffResult.sent.length === 0;
  await notifyTeamInApp(db, run, nodeKey, {
    title: orderTitle(
      run,
      run.vars.svc_problema ? "🔧 Servicio para atender" : run.vars.order_text ? "🧾 Pedido para atender" : "💬 Cliente para atender",
    ),
    body:
      args.summary +
      (noOneOnShift
        ? "\n\n⚠️ Ningún número del personal recibió el aviso por WhatsApp: nadie escribió *turno* al bot en las últimas 24 horas."
        : ""),
    extraUserIds: args.notifyUserIds,
  });
}

/**
 * Resolve a condition node's subject value from DB / run state, then
 * call the pure `evaluateConditionPredicate`. Splits out so the
 * predicate itself stays unit-testable without a Supabase mock.
 *
 * Subject sources:
 *   - `var` → `flow_runs.vars[subject_key]` (captured by collect_input
 *     or http_fetch in v2).
 *   - `tag` → present iff `contact_tags(contact_id, tag_id)` exists.
 *     `subject_key` IS the tag UUID; the SELECT returns 1 row or 0.
 *   - `contact_field` → one of name/email/phone/company on `contacts`.
 */
async function evaluateConditionNode(
  db: AdminClient,
  run: FlowRunRow,
  cfg: ConditionNodeConfig,
): Promise<boolean> {
  let subjectValue: string | undefined;
  if (cfg.subject === "var") {
    const v = run.vars[cfg.subject_key];
    subjectValue = typeof v === "string" ? v : v === undefined ? undefined : String(v);
  } else if (cfg.subject === "tag") {
    const { count } = await db
      .from("contact_tags")
      .select("contact_id", { count: "exact", head: true })
      .eq("contact_id", run.contact_id!)
      .eq("tag_id", cfg.subject_key);
    // For tags, "present" really is the only meaningful test — the
    // `present`/`absent` operators are the natural fit. equals/contains
    // against a tag UUID would still work mechanically (compare its
    // existence to the value).
    subjectValue = (count ?? 0) > 0 ? cfg.subject_key : undefined;
  } else {
    const ALLOWED = ["name", "email", "phone", "company"] as const;
    type AllowedField = (typeof ALLOWED)[number];
    if (!ALLOWED.includes(cfg.subject_key as AllowedField)) {
      throw new Error(`unsupported contact_field: ${cfg.subject_key}`);
    }
    const { data } = await db
      .from("contacts")
      .select(cfg.subject_key)
      .eq("id", run.contact_id!)
      .maybeSingle();
    const raw = (data as Record<string, unknown> | null)?.[cfg.subject_key];
    subjectValue = typeof raw === "string" && raw.length > 0 ? raw : undefined;
  }
  return evaluateConditionPredicate({
    operator: cfg.operator,
    subjectValue,
    configValue: cfg.value,
  });
}

/**
 * Tiny `{{vars.foo}}` interpolation. Used by send_message + collect_input
 * prompt text so a captured `name` can show up in the next prompt
 * ("Thanks {{vars.name}}, what's your email?"). Missing vars render as
 * empty string — the same behavior as the automations engine.
 */
function interpolateVars(template: string, vars: Record<string, unknown>): string {
  if (!template) return "";
  return template.replace(/\{\{vars\.([a-zA-Z0-9_]+)\}\}/g, (_, key) => {
    const v = vars[key];
    return v === undefined || v === null ? "" : String(v);
  });
}

/** Send an engine-authored text (not a node's own) and log it; a send
 *  failure is logged, never thrown — these are courtesy replies. */
/**
 * Apologies and notices said once per half hour. Never menus, buttons,
 * questions or answers: asking again must always get a reply.
 */
const ONCE_REASONS = new Set([
  "list_edit_escalated", "waiting_complaint", "list_handed_over", "list_ack_hint", "human_request_alerted",
  // After the order is sent the customer hears each of these once, not after every message.
  "after_handoff_note", "total_pending", "after_handoff_reply", "greeting_after_order", "keep_waiting",
]);

async function sendEngineText(
  db: AdminClient,
  run: FlowRunRow,
  nodeKey: string | null,
  text: string,
  reason: string,
): Promise<void> {
  try {
    if (ONCE_REASONS.has(reason) && (await botSaidRecently(db, run.conversation_id!, text))) return;
    const { whatsapp_message_id } = await engineSendText({
      accountId: run.account_id,
      userId: run.user_id,
      conversationId: run.conversation_id!,
      contactId: run.contact_id!,
      text,
    });
    await logEvent(db, run.id, "message_sent", nodeKey, {
      reason,
      whatsapp_message_id,
    });
  } catch (err) {
    await logEvent(db, run.id, "error", nodeKey, {
      reason: `${reason}_failed`,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * `{{vars.foo}}` interpolation for a URL: each value is URL-encoded, so
 * a cta_url can carry captured data — e.g. a wa.me link whose `?text=`
 * pre-fills the customer's whole order list into a chat with the call
 * center. Values are capped so a very long order can't push the link
 * past what WhatsApp will open.
 */
const URL_VAR_MAX_CHARS = 900;

function interpolateVarsForUrl(template: string, vars: Record<string, unknown>): string {
  if (!template) return "";
  // The whole URL is one variable (e.g. {{vars.catalog_link}}, a link the
  // engine built): use it as is — the caller checks it's https.
  const whole = /^\s*\{\{vars\.([a-zA-Z0-9_]+)\}\}\s*$/.exec(template);
  if (whole) {
    const v = vars[whole[1]];
    return typeof v === "string" ? v.trim() : "";
  }
  return template.replace(/\{\{vars\.([a-zA-Z0-9_]+)\}\}/g, (_, key) => {
    const v = vars[key];
    if (v === undefined || v === null) return "";
    const text = String(v);
    const capped =
      text.length > URL_VAR_MAX_CHARS ? `${text.slice(0, URL_VAR_MAX_CHARS)}…` : text;
    return encodeURIComponent(capped);
  });
}

/**
 * Apply a collect_input's `validation` to a text reply. Returns the
 * value to capture — for email / phone / regex, just the matching part
 * ("mi cédula es 0105280069" → "0105280069") — or null when nothing in
 * the reply is valid. `any` (the default) passes the text through.
 */
export function extractValidInput(
  cfg: Pick<CollectInputNodeConfig, "validation" | "regex">,
  text: string,
): string | null {
  let pattern: RegExp | null = null;
  switch (cfg.validation) {
    case "email":
      pattern = /[^\s@]+@[^\s@]+\.[^\s@]+/;
      break;
    case "phone":
      pattern = /\+?\d[\d\s-]{6,}\d/;
      break;
    case "regex":
      if (cfg.regex) {
        try {
          pattern = new RegExp(cfg.regex, "i");
        } catch {
          pattern = null; // invalid pattern: don't block the customer
        }
      }
      break;
  }
  if (!pattern) return text;
  const m = text.match(pattern);
  return m ? m[0].trim() : null;
}

/** "a\nb" → "1. a\n2. b" — for echoing an accumulated list back. */
export function numberLines(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, i) => `${i + 1}. ${line}`)
    .join("\n");
}

async function endRun(
  db: AdminClient,
  runId: string,
  status: "completed" | "handed_off" | "timed_out" | "failed",
  reason: string,
): Promise<void> {
  await db
    .from("flow_runs")
    .update({
      status,
      ended_at: new Date().toISOString(),
      end_reason: reason,
    })
    .eq("id", runId);
  // The staleness guards on both timers' flush functions would catch
  // this anyway (status is no longer 'active'), but clearing here too
  // stops the Map from holding onto entries for runs that are already
  // done.
  clearPendingDebounce(runId);
  clearPendingIdleNudge(runId);
}

// ============================================================
// The synchronous advance loop. Walks through auto-advance nodes
// until it hits one that suspends (send_buttons/send_list) or
// terminates (handoff/end). Each suspending node persists the
// new current_node_key before returning.
// ============================================================

async function advanceFromNodeKey(
  db: AdminClient,
  run: FlowRunRow,
  startNodeKey: string,
  nodes: Map<string, FlowNodeRow>,
): Promise<{ outcome: "advanced" | "completed" | "handed_off" }> {
  // Loaded once per advance call (not per node — the loop below can
  // pass through several auto-advance nodes before actually
  // suspending) so every suspend point below can schedule its idle
  // nudge without a redundant extra fetch each.
  const idleNudgeMinutes = resolveFallbackPolicy(
    (await loadFlow(db, run.flow_id))?.fallback_policy,
  ).idle_nudge_minutes;
  // This advance is the reply that closes any open capture batch (see
  // captureTextIntoVar). Clear the marker up front — the `_last` value
  // it accumulated stays in vars for this advance's interpolation —
  // so the customer's next message starts a fresh batch.
  if (run.vars.__capture_batch_var !== undefined) {
    const closedVars: Record<string, unknown> = { ...run.vars };
    delete closedVars.__capture_batch_var;
    delete closedVars.__capture_batch_lines;
    const { error } = await db
      .from("flow_runs")
      .update({ vars: closedVars })
      .eq("id", run.id);
    if (!error) run.vars = closedVars;
  }
  let currentKey: string | null = startNodeKey;
  // Defensive cap — if a flow has a cycle (which the validator
  // SHOULD catch but doesn't yet in v1), we bail rather than loop.
  for (let safety = 0; safety < 64; safety += 1) {
    if (!currentKey) {
      await logEvent(db, run.id, "error", null, {
        reason: "next_node_key was null mid-advance",
      });
      await endRun(db, run.id, "failed", "missing_next_node");
      return { outcome: "completed" };
    }
    const node: FlowNodeRow | null = nodes.get(currentKey) ?? null;
    if (!node) {
      await logEvent(db, run.id, "error", currentKey, {
        reason: "node_not_found",
      });
      await endRun(db, run.id, "failed", "node_not_found");
      return { outcome: "completed" };
    }
    await logEvent(db, run.id, "node_entered", node.node_key, {
      node_type: node.node_type,
    });
    if ((node.config as OrderNumberConfig).assign_order_number) {
      await assignOrderNumber(db, run);
    }
    if ((node.config as OrderNumberConfig).assign_service_number) {
      await assignServiceNumber(db, run);
    }
    await runNodeSideEffects(db, run, node);

    if (node.node_type === "start") {
      currentKey = (node.config as unknown as StartNodeConfig).next_node_key;
      continue;
    }
    if (node.node_type === "send_message") {
      const cfg = node.config as unknown as SendMessageNodeConfig;
      // A message made only of a variable that's empty this time (e.g.
      // "{{vars.profile_problem}}" with nothing new to say): skip it.
      if (!interpolateVars(cfg.text, run.vars).trim()) {
        currentKey = cfg.next_node_key;
        continue;
      }
      try {
        const { whatsapp_message_id } = await engineSendText({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: interpolateVars(cfg.text, run.vars),
        });
        await logEvent(db, run.id, "message_sent", node.node_key, {
          node_type: "send_message",
          whatsapp_message_id,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_text_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_text_failed");
        return { outcome: "completed" };
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "send_media") {
      const cfg = node.config as unknown as SendMediaNodeConfig;
      try {
        const { whatsapp_message_id } = await engineSendMedia({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          kind: cfg.media_type,
          link: cfg.media_url,
          caption: cfg.caption
            ? interpolateVars(cfg.caption, run.vars)
            : undefined,
          filename: cfg.filename,
        });
        await logEvent(db, run.id, "message_sent", node.node_key, {
          node_type: "send_media",
          media_type: cfg.media_type,
          whatsapp_message_id,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_media_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_media_failed");
        return { outcome: "completed" };
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "send_cta_url") {
      const cfg = node.config as unknown as SendCtaUrlNodeConfig;
      const ctaUrl = interpolateVarsForUrl(cfg.url, run.vars);
      // No usable link (e.g. the CRM's public address isn't set yet):
      // the text alone, and the conversation carries on.
      if (!/^https:\/\/[^\s/]+/.test(ctaUrl)) {
        await sendEngineText(db, run, node.node_key, interpolateVars(cfg.text, run.vars), "cta_without_link");
        currentKey = cfg.next_node_key;
        continue;
      }
      try {
        const { whatsapp_message_id } = await engineSendCtaUrl({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          bodyText: interpolateVars(cfg.text, run.vars),
          headerText: cfg.header_text
            ? interpolateVars(cfg.header_text, run.vars)
            : cfg.header_text,
          footerText: cfg.footer_text
            ? interpolateVars(cfg.footer_text, run.vars)
            : cfg.footer_text,
          headerImageUrl: cfg.header_image_url,
          buttonText: cfg.button_text,
          url: ctaUrl,
        });
        await logEvent(db, run.id, "message_sent", node.node_key, {
          node_type: "send_cta_url",
          whatsapp_message_id,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_cta_url_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_cta_url_failed");
        return { outcome: "completed" };
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "send_template") {
      const cfg = node.config as unknown as SendTemplateNodeConfig;
      try {
        const { whatsapp_message_id } = await engineSendTemplate({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          templateName: cfg.template_name,
          language: cfg.template_language,
          // Order data (item lists, notes) can be multi-line; Meta
          // rejects a template parameter containing newlines.
          params: cfg.params?.map((p) => sanitizeForTemplateParam(interpolateVars(p, run.vars)) || "-"),
        });
        await logEvent(db, run.id, "message_sent", node.node_key, {
          node_type: "send_template",
          whatsapp_message_id,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "send_template_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "send_template_failed");
        return { outcome: "completed" };
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "collect_input") {
      // Send the prompt and suspend. Customer's next TEXT reply will
      // wake us up via handleReplyForActiveRun's collect_input branch.
      const cfg = node.config as unknown as CollectInputNodeConfig;
      // Already answered elsewhere (a web form's summary): don't ask again.
      if (prefilledVar(run, cfg.var_key) && cfg.next_node_key) {
        currentKey = cfg.next_node_key;
        continue;
      }
      const known = run.vars[cfg.var_key];
      if (cfg.ai_guide && typeof known === "string" && known.trim()) {
        // The job is already described: go straight to the advisor's
        // questions instead of asking for it again.
        if (await advanceCurrentNodeKey(db, run.id, run.current_node_key, node.node_key)) {
          run.current_node_key = node.node_key;
        }
        return runServiceGuide(db, run, node, nodes, []);
      }
      if (cfg.silent) {
        // The question already went out (e.g. in a template) — just
        // wait. No idle nudge: outside the 24h window it couldn't be
        // delivered anyway.
        const advancedSilently = await advanceCurrentNodeKey(
          db,
          run.id,
          run.current_node_key,
          node.node_key,
        );
        if (!advancedSilently) {
          await logEvent(db, run.id, "error", node.node_key, {
            reason: "lost_race_during_advance",
          });
        }
        return { outcome: "advanced" };
      }
      // An empty prompt: the message before (e.g. a link button) already
      // asked — just wait for the answer.
      const askNothing = !cfg.form && !interpolateVars(cfg.prompt_text ?? "", run.vars).trim();
      if (!askNothing) try {
        const { whatsapp_message_id } = cfg.form
          ? // Ask with an in-chat form (see CollectInputNodeConfig.form).
            await engineSendFlowForm({
              accountId: run.account_id,
              userId: run.user_id,
              conversationId: run.conversation_id!,
              contactId: run.contact_id!,
              bodyText: interpolateVars(cfg.prompt_text, run.vars),
              flowId: cfg.form.flow_id,
              flowCta: cfg.form.cta,
              screen: cfg.form.screen,
              flowToken: run.id,
            })
          : await engineSendText({
              accountId: run.account_id,
              userId: run.user_id,
              conversationId: run.conversation_id!,
              contactId: run.contact_id!,
              text: interpolateVars(cfg.prompt_text, run.vars),
            });
        await logEvent(db, run.id, "message_sent", node.node_key, {
          node_type: "collect_input",
          whatsapp_message_id,
        });
        const { data: msg } = await db
          .from("messages")
          .select("id")
          .eq("message_id", whatsapp_message_id)
          .maybeSingle();
        await db
          .from("flow_runs")
          .update({
            last_prompt_message_id: (msg as { id: string } | null)?.id ?? null,
          })
          .eq("id", run.id);
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "collect_input_prompt_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "collect_input_prompt_failed");
        return { outcome: "completed" };
      }
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      }
      scheduleIdleNudge(db, run.id, node.node_key, idleNudgeMinutes);
      return { outcome: "advanced" };
    }
    if (node.node_type === "condition") {
      const cfg = node.config as unknown as ConditionNodeConfig;
      let branch: "true" | "false";
      try {
        branch = (await evaluateConditionNode(db, run, cfg))
          ? "true"
          : "false";
      } catch (err) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "condition_evaluation_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
        await endRun(db, run.id, "failed", "condition_evaluation_failed");
        return { outcome: "completed" };
      }
      currentKey =
        branch === "true" ? cfg.true_next : cfg.false_next;
      await logEvent(db, run.id, "node_entered", node.node_key, {
        condition_result: branch,
        advancing_to: currentKey,
      });
      continue;
    }
    if (node.node_type === "set_tag") {
      const cfg = node.config as unknown as SetTagNodeConfig;
      try {
        if (cfg.mode === "add") {
          await db
            .from("contact_tags")
            .upsert(
              { contact_id: run.contact_id!, tag_id: cfg.tag_id },
              { onConflict: "contact_id,tag_id" },
            );
        } else {
          await db
            .from("contact_tags")
            .delete()
            .eq("contact_id", run.contact_id!)
            .eq("tag_id", cfg.tag_id);
        }
      } catch (err) {
        // Non-fatal — log + advance. A tag-write failure shouldn't
        // strand the customer mid-flow.
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "set_tag_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      currentKey = cfg.next_node_key;
      continue;
    }
    if (node.node_type === "send_buttons") {
      const buttonFallback: { var_key?: string; next_node_key?: string } | undefined = (node.config as { text_fallback?: { var_key?: string; next_node_key?: string } }).text_fallback;
      if (buttonFallback?.next_node_key && prefilledVar(run, buttonFallback.var_key)) {
        currentKey = buttonFallback.next_node_key;
        continue;
      }
      await sendButtonsAndSuspend(db, run, node);
      // Persist the new current_node_key via optimistic UPDATE.
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      }
      scheduleIdleNudge(db, run.id, node.node_key, idleNudgeMinutes);
      return { outcome: "advanced" };
    }
    if (node.node_type === "send_list") {
      await sendListAndSuspend(db, run, node);
      const advanced = await advanceCurrentNodeKey(
        db,
        run.id,
        run.current_node_key,
        node.node_key,
      );
      if (!advanced) {
        await logEvent(db, run.id, "error", node.node_key, {
          reason: "lost_race_during_advance",
        });
      }
      scheduleIdleNudge(db, run.id, node.node_key, idleNudgeMinutes);
      return { outcome: "advanced" };
    }
    if (node.node_type === "handoff") {
      await executeHandoff(db, run, node);
      return { outcome: "handed_off" };
    }
    if (node.node_type === "end") {
      await logEvent(db, run.id, "completed", node.node_key);
      await endRun(db, run.id, "completed", "end_node");
      return { outcome: "completed" };
    }
    // Unknown node type — shouldn't happen given the CHECK constraint.
    await logEvent(db, run.id, "error", node.node_key, {
      reason: `unknown_node_type:${node.node_type}`,
    });
    await endRun(db, run.id, "failed", "unknown_node_type");
    return { outcome: "completed" };
  }
  // Safety break — log + fail.
  await logEvent(db, run.id, "error", currentKey, {
    reason: "advance_loop_safety_break",
  });
  await endRun(db, run.id, "failed", "advance_loop_overflow");
  return { outcome: "completed" };
}

/**
 * Optimistic UPDATE — only advance current_node_key when it matches
 * the value we read at the top of dispatch. If another webhook beat
 * us, the row's pointer has already moved and our UPDATE returns
 * zero rows; we treat that as a no-op and let the other run continue.
 */
async function advanceCurrentNodeKey(
  db: AdminClient,
  runId: string,
  expectedOldKey: string | null,
  newKey: string,
): Promise<boolean> {
  // PostgREST: when expectedOldKey is null we can't `.eq` (would match
  // any row); use `.is('current_node_key', null)` instead.
  let q = db
    .from("flow_runs")
    .update({
      current_node_key: newKey,
      last_advanced_at: new Date().toISOString(),
    })
    .eq("id", runId)
    .eq("status", "active");
  if (expectedOldKey === null) {
    q = q.is("current_node_key", null);
  } else {
    q = q.eq("current_node_key", expectedOldKey);
  }
  const { data, error } = await q.select("id");
  if (error) {
    console.error("[flows] advanceCurrentNodeKey error:", error.message);
    return false;
  }
  return Array.isArray(data) && data.length > 0;
}

// ============================================================
// Public entry point — the webhook calls this on every inbound.
// ============================================================

export async function dispatchInboundToFlows(
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
): Promise<DispatchInboundResult> {
  // A voice note is transcribed first and then handled exactly as if
  // the customer had typed it (keywords, the order list, questions…).
  // The inbox shows the text next to the audio.
  let transcript: string | undefined;
  const m = input.message;
  if (m.kind === "other" && m.message_type === "audio" && m.media_url) {
    try {
      const db = supabaseAdmin();
      const biz = await bizOf(db, input.accountId);
      if (biz.aiFeatures.transcribeAudio && (await audiosTranscribedToday(db, input.accountId, biz)) < biz.aiFeatures.audioDailyLimit) {
        const result = await transcribeAudio(db, input.accountId, m.media_url);
        if (result && "tooLong" in result) {
          await engineSendText({
            accountId: input.accountId,
            userId: input.userId,
            conversationId: input.conversationId,
            contactId: input.contactId,
            text: biz.texts.audioTooLong,
          });
          return { consumed: true, outcome: "no_match" };
        }
        const text = result?.text;
        if (text) {
          transcript = text;
          await db
            .from("messages")
            .update({ content_text: `🎤 ${text}` })
            .eq("conversation_id", input.conversationId)
            .eq("message_id", m.meta_message_id);
          input = { ...input, message: { kind: "text", text, meta_message_id: m.meta_message_id, voice: true } };
        }
      }
    } catch (err) {
      console.error("[flows] voice note transcription threw:", err);
    }
  }
  const result = await dispatchInboundToFlowsInner(input);
  return transcript ? { ...result, transcript } : result;
}

/** Voice notes transcribed today (local time) for this account — for the daily cap. */
async function audiosTranscribedToday(db: AdminClient, accountId: string, biz: BusinessSettings): Promise<number> {
  const offsetMs = biz.utcOffsetHours * 3_600_000;
  const localMidnight = new Date(Math.floor((Date.now() + offsetMs) / 86_400_000) * 86_400_000 - offsetMs);
  const { count } = await db
    .from("messages")
    .select("id, conversations!inner(account_id)", { count: "exact", head: true })
    .eq("conversations.account_id", accountId)
    .eq("content_type", "audio")
    .like("content_text", "🎤%")
    .gte("created_at", localMidnight.toISOString());
  return count ?? 0;
}

/** A bot-made "cart": order lines read from a photo or a typed first message. */
function linesAsOrder(lines: string[], metaMessageId: string): ParsedInbound {
  return { kind: "order", items: [], text: lines.join("\n"), meta_message_id: metaMessageId };
}

/**
 * Free text with no bot conversation running that the AI reads as an
 * order: start the main flow with those lines (as a catalog cart would).
 * Null when it isn't an order, the feature is off, or a person has the chat.
 */
async function startOrderFromFirstMessage(
  db: AdminClient,
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
  /** "Buenas, ¿tienen cemento?" matched the greeting: leave a question to the chat AI. */
  questionsToAi = false,
): Promise<DispatchInboundResult | null> {
  if (input.message.kind !== "text") return null;
  if (!(await bizOf(db, input.accountId)).aiFeatures.entryRouter) return null;
  if (!(await botOwnsConversation(db, input.conversationId))) return null;
  const defaultFlow = await findDefaultEntryFlow(db, input.accountId);
  if (!defaultFlow?.entry_node_id) return null;
  let route = await classifyFirstMessage(db, input.accountId, input.conversationId, input.message.text);
  // The AI didn't answer (Nov 30: a clear question got only the
  // greeting): a question is still a question.
  if (!route) route = await classifyFirstMessage(db, input.accountId, input.conversationId, input.message.text);
  if (!route && looksLikeQuestion(input.message.text)) route = { intent: "question", lines: [] };
  // "Buenas tardes, ¿tendrá garbanzo?": a direct answer (catalog +
  // the business's own information), no menu. A product question opens
  // the order quietly, so "sí, 2 libras" writes it down.
  if (route?.intent === "question" && (await bizOf(db, input.accountId)).aiFeatures.answerQuestions) {
    const answer = await answerInFlow(db, input.accountId, input.conversationId, input.message.text, "menu");
    // Two messages a second apart ("Aditec SF-106" + "¿dispone?"): only the newer one is answered.
    // "¿Disponen de este tipo de malla?" + the photo: the photo answers it.
    if (
      answer &&
      ((await newerCustomerMessageAfterPause(db, input.conversationId, input.message.meta_message_id)) ||
        (await waitForPointedPhoto(db, input.conversationId, input.message.meta_message_id, input.message.text)))
    ) {
      return { consumed: true, outcome: "no_match" };
    }
    // No answer (AI down): a person takes it, never the menu.
    if (!answer && !route.lines.length && looksLikeQuestion(input.message.text)) {
      await passToPerson(db, input, input.message.text);
      return { consumed: true, outcome: "no_match" };
    }
    if (answer) {
      // A person is already on the way: only what's new is said.
      const promisedAt = promisesPerson(answer.reply) && !answer.product
        ? await loadOpenPromise(db, input.conversationId)
        : null;
      if (promisedAt !== null) {
        const rest = withoutPromise(answer.reply);
        if (!rest) {
          await keepWaitingChat(db, input, input.message.text, promisedAt);
          return { consumed: true, outcome: "no_match" };
        }
        answer.reply = rest;
      }
      await engineSendText({
        accountId: input.accountId,
        userId: input.userId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        text: answer.reply,
      });
      if (promisesPerson(answer.reply)) {
        await alertPromisedPerson(db, { ...input, said: input.message.text });
      }
      if (answer.product) {
        const nodes = await loadAllNodes(db, defaultFlow.id);
        // "Perfecto, anotamos comida para perro…" (Nov 12, Majo): the
        // answer said it was written down, so it is — the list starts
        // with it. Otherwise "sí, 2 fundas" writes it down.
        if (claimsWrittenDown(answer.reply)) {
          return startNewRun(
            db,
            defaultFlow,
            { ...input, message: linesAsOrder([offeredLine(input.message.text, answer.product)], input.message.meta_message_id) },
            nodes,
          );
        }
        await startNewRun(db, defaultFlow, input, nodes, {
          silent: true,
          vars: { __offered_product: answer.product },
        });
      }
      return { consumed: true, outcome: "no_match" };
    }
  }
  if (questionsToAi && (route?.intent === "question" || route?.intent === "human")) {
    return { consumed: false, outcome: "no_match" };
  }
  // "Se me dañó la llave del baño, necesito un plomero": straight to the
  // home-service request, with what they said as its description.
  if (route?.intent === "service" || route?.intent === "bakery") {
    const biz = await bizOf(db, input.accountId);
    const entryNode = route.intent === "service" ? biz.serviceBoard.entryNode : biz.bakery.entryNode;
    const nodes = await loadAllNodes(db, defaultFlow.id);
    if (!entryNode || !nodes.has(entryNode)) {
      return questionsToAi ? { consumed: false, outcome: "no_match" } : null;
    }
    // What they said becomes the description the advisor starts from.
    const startNode = nodes.get(entryNode)!;
    const fallback = (startNode.config as { text_fallback?: { var_key?: string; next_node_key?: string } })
      .text_fallback;
    const describedVar = fallback?.var_key ?? (route.intent === "service" ? "svc_problema" : "pst_detalle");
    // Already described: skip the "¿qué tipo de trabajo?" menu and go
    // straight to the advisor's questions (which also catch a purchase).
    const describedNode = fallback?.next_node_key ? nodes.get(fallback.next_node_key) : undefined;
    const skipMenu =
      describedNode?.node_type === "collect_input" &&
      (describedNode.config as unknown as CollectInputNodeConfig).var_key === describedVar &&
      !!(describedNode.config as unknown as CollectInputNodeConfig).ai_guide;
    return startNewRun(db, defaultFlow, input, nodes, {
      startAt: skipMenu ? describedNode!.node_key : entryNode,
      vars: { [describedVar]: input.message.text },
    });
  }
  if (route?.intent !== "order") return null;
  const nodes = await loadAllNodes(db, defaultFlow.id);
  const started = await startNewRun(
    db,
    defaultFlow,
    { ...input, message: linesAsOrder(route.lines, input.message.meta_message_id) },
    nodes,
  );
  // "…el tubo y codo de 2 pulgadas. Mi nombre es Gustavo Larriva, CI …":
  // the products started the order; the name and ID number are kept too.
  if (started.flow_run_id && hasProfileData(input.message.text, (await bizOf(db, input.accountId)).phoneCountryCode)) {
    const run = await loadRun(db, started.flow_run_id);
    const early = run ? await takeEarlyProfile(db, run, nodes, undefined, input.message) : null;
    if (run && early) await sendEngineText(db, run, run.current_node_key, early.reply, "profile_outside_registration");
  }
  return started;
}

interface ChatRef {
  accountId: string;
  userId: string;
  conversationId: string;
  contactId: string;
}

/** One line to the customer and an alert to the team: a person answers this. */
async function passToPerson(db: AdminClient, chat: ChatRef, said: string): Promise<void> {
  const biz = await bizOf(db, chat.accountId);
  await alertPromisedPerson(db, { accountId: chat.accountId, conversationId: chat.conversationId, contactId: chat.contactId, said });
  await engineSendText({
    accountId: chat.accountId,
    userId: chat.userId,
    conversationId: chat.conversationId,
    contactId: chat.contactId,
    text: `Ya le pregunto a un compañero; le escribe ${whenAnswered(biz)} 🙂`,
  }).catch((err) => console.error("[flows] pass to person failed:", err));
}

/** keepWaiting with no bot run open. */
async function keepWaitingChat(db: AdminClient, chat: ChatRef, said: string, promisedAt: number): Promise<void> {
  await alertPromisedPerson(db, { accountId: chat.accountId, conversationId: chat.conversationId, contactId: chat.contactId, said });
  // The first time they ask the price always gets its own answer.
  let text = PRICE_ASKED_TEXT;
  if (!isPriceQuestion(said) || (await botSaidRecently(db, chat.conversationId, text))) text = keepWaitingText(promisedAt);
  if (await botSaidRecently(db, chat.conversationId, text)) return;
  await engineSendText({
    accountId: chat.accountId,
    userId: chat.userId,
    conversationId: chat.conversationId,
    contactId: chat.contactId,
    text,
  }).catch((err) => console.error("[flows] keep waiting failed:", err));
}

/**
 * The customer writes again while a person is on the way: the team is
 * alerted again (at most every 10 min) and the customer gets one short
 * line per half hour — never the same promise over and over. False when
 * nothing is open (the caller answers normally).
 */
async function keepWaiting(db: AdminClient, run: FlowRunRow, nodeKey: string | null, said: string): Promise<boolean> {
  if (!run.conversation_id || !run.contact_id) return false;
  const promisedAt = await loadOpenPromise(db, run.conversation_id);
  if (promisedAt === null) return false;
  await alertPromisedPerson(db, {
    accountId: run.account_id,
    conversationId: run.conversation_id,
    contactId: run.contact_id,
    said,
  });
  await sendEngineText(db, run, nodeKey, keepWaitingText(promisedAt), "keep_waiting");
  return true;
}

/**
 * Worth asking the AI to split into products: a voice note, or a long
 * sentence that lists things ("…leche y un paquete de arroz", commas).
 */
export function looksLikeSeveralItems(text: string, voice: boolean): boolean {
  const words = normalizeForMatch(text).split(" ").filter(Boolean);
  if (voice) return words.length >= 3;
  return words.length >= 7 && /,|;| y | e | tambien | ademas /.test(` ${normalizeForMatch(text)} `.replace(/,/g, " , "));
}

/**
 * A payment receipt photo: tell the team; thank the customer only when
 * texts.receiptReceived has a text (empty = silent — most receipts arrive
 * as a bare picture shared from the bank app, nothing to answer).
 */
const receiptAcked = new Map<string, number>();
const RECEIPT_ACK_EVERY_MS = 10 * 60_000;

async function acknowledgeReceipt(
  db: AdminClient,
  input: DispatchInboundInput,
  reading: Extract<ImageReading, { kind: "receipt" }>,
  run: FlowRunRow | null,
): Promise<void> {
  const biz = await bizOf(db, input.accountId);
  // Several receipts in a row (two transfers, a blurry one again): one thank-you.
  const last = receiptAcked.get(input.conversationId) ?? 0;
  if (biz.texts.receiptReceived.trim() && Date.now() - last > RECEIPT_ACK_EVERY_MS) {
    receiptAcked.set(input.conversationId, Date.now());
    const send = {
      accountId: input.accountId,
      userId: input.userId,
      conversationId: input.conversationId,
      contactId: input.contactId,
    };
    try {
      // The thank-you closes with the catalog button ("next time, quicker")
      // when the text invites it ({catalogo}) and the shop link is usable.
      const text = renderText(biz.texts.receiptReceived, { catalogo: biz.shopName }).trim();
      const url = biz.texts.receiptReceived.includes("{catalogo}")
        ? await catalogLink(db, input.accountId, input.contactId, input.conversationId)
        : "";
      if (/^https:\/\/[^\s/]+/.test(url)) {
        await engineSendCtaUrl({ ...send, bodyText: text, buttonText: biz.shopButton, url });
      } else {
        await engineSendText({ ...send, text });
      }
    } catch (err) {
      console.error("[flows] receipt acknowledgement failed:", err);
    }
  }
  const imageUrl = input.message.kind === "image" ? input.message.media_url : "";
  const body = `El cliente envió un comprobante de pago${reading.summary ? `: ${reading.summary}` : ""}.\n${imageUrl}`;
  if (run) {
    await saveVars(db, run, { ...run.vars, payment_receipt_url: imageUrl });
    await notifyTeamInApp(db, run, run.current_node_key, { title: orderTitle(run, "🧾 Comprobante de pago"), body });
  } else {
    await notifyAccountInApp(db, {
      accountId: input.accountId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      title: "🧾 Comprobante de pago",
      body,
    });
  }
}

/** The file name the webhook appends to a document's media URL (?name=…). */
export function documentName(mediaUrl: string | null | undefined): string {
  if (!mediaUrl) return "";
  try {
    return new URL(mediaUrl, "http://x").searchParams.get("name") ?? "";
  } catch {
    return "";
  }
}

/** Seasonal replies already sent, by conversation and rule — once a day each. */
const seasonalSent = new Map<string, number>();

/**
 * The seasonal reply for this message, if one applies and wasn't sent to
 * this conversation in the last day. `continues`: the message is also an
 * order line ("2 canastas") and should still be written down.
 */
async function seasonalReplyFor(
  db: AdminClient,
  accountId: string,
  conversationId: string,
  text: string,
): Promise<{ reply: string; continues: boolean } | null> {
  const biz = await bizOf(db, accountId);
  if (biz.seasonalReplies.length === 0) return null;
  const hit = findSeasonalReply(biz.seasonalReplies, text, localDate(biz.utcOffsetHours));
  if (!hit) return null;
  const key = `${conversationId}:${hit.index}`;
  if (Date.now() - (seasonalSent.get(key) ?? 0) < 24 * 3_600_000) return null;
  seasonalSent.set(key, Date.now());
  // "Quiero reservar la Canasta Reyes Magos" (the campaign page's button)
  // is an order too: answered AND written down.
  const ordering = /^\s*\d/.test(text) ||
    /\b(quiero|quisiera|deseo|necesito|reservar|reservo|reserveme|separar|separeme|apartar|pedir|encargar)\b/.test(normalizeForMatch(text));
  return { reply: hit.rule.reply, continues: ordering };
}

/** A shared location: on the run (for the order), the contact's notes and the order's card. */
async function saveDeliveryLocation(db: AdminClient, run: FlowRunRow, text: string): Promise<void> {
  const link = text.match(/https:\/\/maps\.google\.com\/\?q=\S+/)?.[0] ?? text.trim();
  await saveVars(db, run, { ...run.vars, delivery_location: link });
  if (run.contact_id) {
    const { error } = await db.from("contact_notes").insert({
      account_id: run.account_id,
      user_id: run.user_id,
      contact_id: run.contact_id,
      note_text: `📍 Ubicación para el envío: ${text.trim()}`,
    });
    if (error) console.error("[flows] location note failed:", error.message);
  }
  if (typeof run.vars.__deal_id === "string") {
    const { data: deal } = await db.from("deals").select("notes").eq("id", run.vars.__deal_id).maybeSingle();
    const notes = ((deal as { notes?: string | null } | null)?.notes ?? "").trim();
    await db.from("deals").update({ notes: `${notes}\n📍 Ubicación: ${link}`.trim() }).eq("id", run.vars.__deal_id);
  }
}

/**
 * Files sent together (three PDFs and a photo to print) get ONE
 * acknowledgement and one alert, a few seconds after the last one.
 * In memory, like the reply debounce (one long-lived container).
 */
const DOCUMENT_BATCH_MS = 4_000;
/** A photo this soon after a file is part of the same batch (to print), not a list to read. */
const DOCUMENT_COMPANION_MS = 3 * 60_000;
const pendingDocuments = new Map<string, {
  names: string[];
  urls: string[];
  timer: ReturnType<typeof setTimeout>;
  input: Pick<DispatchInboundInput, "accountId" | "userId" | "conversationId" | "contactId">;
  run: FlowRunRow | null;
}>();
const lastDocumentAt = new Map<string, number>();

/** Whether a file arrived in this conversation in the last few minutes. */
function documentJustReceived(conversationId: string | null): boolean {
  if (!conversationId) return false;
  return pendingDocuments.has(conversationId) ||
    Date.now() - (lastDocumentAt.get(conversationId) ?? 0) < DOCUMENT_COMPANION_MS;
}

/** One more file (or a photo that goes with them) for this conversation's batch. */
function queueDocument(
  db: AdminClient,
  input: Pick<DispatchInboundInput, "accountId" | "userId" | "conversationId" | "contactId">,
  run: FlowRunRow | null,
  name: string,
  url: string | null,
): void {
  const key = input.conversationId;
  lastDocumentAt.set(key, Date.now());
  const batch = pendingDocuments.get(key);
  if (batch) clearTimeout(batch.timer);
  const next = {
    names: [...(batch?.names ?? []), name],
    urls: [...(batch?.urls ?? []), ...(url ? [url] : [])],
    input,
    run: run ?? batch?.run ?? null,
    timer: setTimeout(() => {
      pendingDocuments.delete(key);
      flushDocuments(db, next).catch((err) => console.error("[flows] document acknowledgement failed:", err));
    }, DOCUMENT_BATCH_MS),
  };
  pendingDocuments.set(key, next);
}

async function flushDocuments(
  db: AdminClient,
  batch: { names: string[]; urls: string[]; input: Pick<DispatchInboundInput, "accountId" | "userId" | "conversationId" | "contactId">; run: FlowRunRow | null },
): Promise<void> {
  const { input, run, names, urls } = batch;
  const biz = await bizOf(db, input.accountId);
  const first = names.find(Boolean) ?? "";
  const archivo = names.length > 1
    ? `${first ? ` *${first}*` : ""} y ${names.length - 1} más`
    : first ? ` *${first}*` : "";
  try {
    await engineSendText({ ...input, text: renderText(biz.texts.documentReceived, { archivo }) });
  } catch (err) {
    console.error("[flows] document acknowledgement failed:", err);
  }
  const listed = names.map((n) => n || "foto").join(", ");
  const body = `El cliente envió ${names.length > 1 ? `${names.length} archivos` : "un archivo"}${listed ? `: ${listed}` : ""}. Revíselo en la conversación.${urls.length ? `\n${urls.join("\n")}` : ""}`;
  if (run) {
    // Kept as "📄 Archivo…" even inside an order: the unanswered-alert
    // sweep looks for it.
    const ref = orderTitle(run, "");
    await notifyTeamInApp(db, run, run.current_node_key, {
      title: `📄 Archivo del cliente${ref.startsWith(" — ") || !ref ? ref : ` · ${ref}`}`,
      body,
    });
  } else {
    await notifyAccountInApp(db, {
      accountId: input.accountId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      title: "📄 Archivo del cliente",
      body,
    });
  }
}

/** A file from the customer (a PDF to print, a list): say so, tell the team. */
async function acknowledgeDocument(
  db: AdminClient,
  input: Pick<DispatchInboundInput, "accountId" | "userId" | "conversationId" | "contactId" | "message">,
  run: FlowRunRow | null,
): Promise<void> {
  const url = input.message.kind === "other" || input.message.kind === "image" ? input.message.media_url : null;
  const name = input.message.kind === "image" ? "" : documentName(url);
  queueDocument(
    db,
    { accountId: input.accountId, userId: input.userId, conversationId: input.conversationId, contactId: input.contactId },
    run,
    name,
    url,
  );
}

/** The service advisor's open question (see CollectInputNodeConfig.ai_guide). */
interface PendingGuide {
  node_key: string;
  question: string;
  answers: GuideAnswer[];
}

/**
 * One turn of the service advisor: ask the next question (and stay on
 * this node), or — when there's enough, the AI is unavailable, or the
 * question budget is spent — save the summary and move on.
 */
async function runServiceGuide(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  nodes: Map<string, FlowNodeRow>,
  answers: GuideAnswer[],
): Promise<{ outcome: "advanced" | "completed" | "handed_off" }> {
  const cfg = node.config as unknown as CollectInputNodeConfig;
  const max = Math.max(0, Math.min(cfg.ai_guide?.max_questions ?? 3, 5));
  const initial = String(run.vars[cfg.var_key] ?? "").trim();
  const redirect = (node.config as NodeSideEffectsConfig).purchase_redirect;
  // "Solo comprar la herramienta" as an answer: no need to ask the AI.
  const lastAnswer = answers.at(-1)?.a ?? "";
  if (redirect && lastAnswer && isPurchaseOnly(lastAnswer)) {
    const r = await switchToPurchase(db, run, nodes, node.node_key, redirect, purchaseItemFrom(lastAnswer) || initial);
    return { outcome: r.outcome === "handed_off" || r.outcome === "completed" ? r.outcome : "advanced" };
  }
  const step = await nextGuideStep(db, run.account_id, run.conversation_id, {
    context: interpolateVars(cfg.ai_guide?.context ?? "", run.vars),
    initial,
    answers,
    remaining: max - answers.length,
    kind: cfg.ai_guide?.kind,
  });
  // The advisor says the customer only wants to buy something.
  if (redirect && step?.purchase) {
    const r = await switchToPurchase(db, run, nodes, node.node_key, redirect, step.purchase);
    return { outcome: r.outcome === "handed_off" || r.outcome === "completed" ? r.outcome : "advanced" };
  }
  const vars: Record<string, unknown> = { ...run.vars };
  delete vars.__pending_guide;
  vars[`${cfg.var_key}_qa`] = answers.map((x) => `• ${x.q} → ${x.a}`).join("\n");
  // A bakery order's date and time: the order card gets it as its appointment.
  if (step?.when) vars.__appointment_local = step.when;
  const tip = step?.tip && !run.vars.__guide_tip_sent ? step.tip : null;
  if (tip) vars.__guide_tip_sent = true;

  if (step?.question && answers.length < max) {
    vars.__pending_guide = { node_key: node.node_key, question: step.question, answers } satisfies PendingGuide;
    await saveVars(db, run, vars);
    const body = tip ? `${tip}\n\n${step.question}` : step.question;
    if (step.buyOrInstall && redirect) {
      // "¿Solo comprarlo o que se lo instalen?" — two taps beat typing.
      await engineSendInteractiveButtons({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id!,
        contactId: run.contact_id!,
        bodyText: body,
        buttons: [
          { id: `${GUIDE_BUY_PREFIX}${run.id}`, title: "🛒 Solo comprarlo" },
          { id: `${GUIDE_INSTALL_PREFIX}${run.id}`, title: "🔧 Que lo instalen" },
        ],
      });
      await logEvent(db, run.id, "message_sent", node.node_key, { reason: "service_guide_buy_or_install" });
    } else {
      await sendEngineText(db, run, node.node_key, body, "service_guide_question");
    }
    return { outcome: "advanced" };
  }

  vars[`${cfg.var_key}_resumen`] = step?.summary || [initial, ...answers.map((x) => x.a)].filter(Boolean).join(". ");
  await saveVars(db, run, vars);
  if (tip) await sendEngineText(db, run, node.node_key, tip, "service_guide_tip");
  return advanceFromNodeKey(db, run, cfg.next_node_key, nodes);
}

// ============================================================
// Gentle reminders with buttons (see sendIdleNudge) and the two-hour
// recovery of a list left half-way. In-memory timers, like follow-ups.
// ============================================================

const NUDGE_GO_PREFIX = "nudge_go:";
const NUDGE_MENU_PREFIX = "nudge_menu:";
const RECOVER_GO_PREFIX = "recover_go:";
const RECOVER_LATER_PREFIX = "recover_later:";
// Two hours; FLOW_RECOVERY_DELAY_MS shortens it for tests.
const RECOVERY_DELAY_MS = Number(process.env.FLOW_RECOVERY_DELAY_MS) || 2 * 3_600_000;
const pendingRecoveries = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleRecovery(db: AdminClient, runId: string, nodeKey: string): void {
  const existing = pendingRecoveries.get(runId);
  if (existing) clearTimeout(existing);
  pendingRecoveries.set(
    runId,
    setTimeout(() => {
      pendingRecoveries.delete(runId);
      sendRecovery(db, runId, nodeKey).catch((err) => console.error("[flows] recovery failed:", err));
    }, RECOVERY_DELAY_MS),
  );
}

/** "Su lista quedó guardada… ¿Seguimos?" — once, in opening hours, if they still haven't moved. */
async function sendRecovery(db: AdminClient, runId: string, nodeKey: string): Promise<void> {
  const run = await loadRun(db, runId);
  if (!run || run.status !== "active" || run.current_node_key !== nodeKey || run.vars.__recovered) return;
  // The team already has the list (see handOverUnregisteredList).
  if (run.vars.__list_handed_over) return;
  const biz = await bizOf(db, run.account_id);
  if (!biz.texts.recoveryReminder.trim()) return;
  if (!isWithinBusinessHours(biz) || !runHoldsList(run)) return;
  if (await personIsOnIt(db, run)) return;
  const list = Object.entries(run.vars).find(([k, v]) => k.endsWith("_numbered") && typeof v === "string" && v.trim());
  const lines = String(list?.[1] ?? "").split("\n").filter(Boolean);
  const preview = lines.slice(0, 5).join("\n") + (lines.length > 5 ? `\n… (+${lines.length - 5})` : "");
  await saveVars(db, run, { ...run.vars, __recovered: true });
  await engineSendInteractiveButtons({
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    bodyText: renderText(biz.texts.recoveryReminder, { lista: preview }),
    buttons: [
      { id: `${RECOVER_GO_PREFIX}${run.id}`, title: "✅ Continuar pedido" },
      { id: `${RECOVER_LATER_PREFIX}${run.id}`, title: "⏰ Más tarde" },
    ],
  });
  await logEvent(db, run.id, "message_sent", nodeKey, { reason: "list_recovery" });
}

/** What a foreign customer's invoice shows when they have no ID number to give. */
const FOREIGN_NO_ID = "SIN CÉDULA (EXTRANJERO)";
const FOREIGN_PROFILE_PROBLEM =
  "Escríbame su *nombre completo* (nombres y apellidos) 🙂 La cédula solo si tiene una ecuatoriana; si no, su pasaporte o nada.";

/** The contact's number is from another country (no Ecuadorian cédula to ask for). */
async function isForeignContact(db: AdminClient, contactId: string, biz: BusinessSettings): Promise<boolean> {
  if (!biz.phoneCountryCode) return false;
  const { data } = await db.from("contacts").select("phone").eq("id", contactId).maybeSingle();
  const phone = String((data as { phone?: string | null } | null)?.phone ?? "").replace(/\D/g, "");
  return phone.length > 0 && !phone.startsWith(biz.phoneCountryCode);
}

/** The step asking for name and ID number: the one leading to the save_customer_profile node. */
function isRegistrationAsk(nodes: Map<string, FlowNodeRow>, nodeKey: string): boolean {
  const next = (nodes.get(nodeKey)?.config as { next_node_key?: string } | undefined)?.next_node_key;
  return !!next && !!(nodes.get(next)?.config as NodeSideEffectsConfig | undefined)?.save_customer_profile;
}

/** The order's lines as the customer sees them ("1. 4 Aditec…"), '' when there's none. */
function runListText(run: FlowRunRow): string {
  const list = Object.entries(run.vars).find(([k, v]) => k.endsWith("_numbered") && typeof v === "string" && v.trim());
  return String(list?.[1] ?? "").trim();
}

/**
 * A finished list whose customer didn't send name and ID number (went
 * quiet, or kept talking about something else): the order isn't lost —
 * the team gets it as "⏳ Pedido sin datos" (card on the order board +
 * alert) and the customer is told so, with the data asked for as a
 * favor, not a gate. Once per run; if the data comes later the order
 * goes on as usual and the same card becomes "Pedido N° …".
 */
async function handOverUnregisteredList(
  db: AdminClient,
  run: FlowRunRow,
  nodeKey: string,
  /** attended: a person is already in the chat — keep the list on a card, no WhatsApp alert. */
  opts: { tellCustomer: boolean; attended?: boolean },
): Promise<void> {
  if (!run.contact_id || run.vars.__list_handed_over) return;
  const list = runListText(run);
  if (!list) return;
  const biz = await bizOf(db, run.account_id);
  const { data: contact } = await db.from("contacts").select("name, phone").eq("id", run.contact_id).maybeSingle();
  const c = contact as { name?: string | null; phone?: string | null } | null;
  const phone = c?.phone ? localPhone(c.phone.replace(/^\+/, ""), biz.phoneCountryCode) : "";
  const name = c?.name?.trim() || "Cliente";
  const total = typeof run.vars.order_total === "string" && run.vars.order_total ? `\n💰 Total estimado: $${run.vars.order_total}` : "";
  const notes = opts.attended
    ? `${list}${total}\n\n🙋 Lista sin confirmar: una persona del equipo entró al chat. Revise ahí los últimos cambios.`
    : `${list}${total}\n\n⏳ Sin datos de factura todavía (nombre y cédula). Escríbale para confirmar el pedido.`;
  const amount = Number(String(run.vars.order_total ?? "").replace(",", "."));
  const cardId = await upsertOrderCard(db, {
    accountId: run.account_id,
    userId: run.user_id,
    contactId: run.contact_id,
    conversationId: run.conversation_id,
    dealId: typeof run.vars.__deal_id === "string" ? run.vars.__deal_id : null,
    title: opts.attended ? `🙋 Lista en atención — ${name}` : `⏳ Pedido sin datos — ${name}`,
    notes,
    value: Number.isFinite(amount) && amount > 0 ? amount : undefined,
  });
  await saveVars(db, run, { ...run.vars, __list_handed_over: true, ...(cardId ? { __deal_id: cardId } : {}) });
  if (opts.attended) {
    await logEvent(db, run.id, "node_entered", nodeKey, { reason: "list_kept_for_person", card: cardId });
    return;
  }
  await notifyAccountInApp(db, {
    accountId: run.account_id,
    conversationId: run.conversation_id,
    contactId: run.contact_id,
    title: `⏳ Pedido sin datos: ${name}${phone ? ` (${phone})` : ""}`,
    body: `Armó su lista pero no envió nombre y cédula. Escríbale para confirmar:\n${list}`,
  }).catch(() => null);
  await notifyStaffOfHandoff(db, {
    accountId: run.account_id,
    contactName: name,
    summary: `⏳ PEDIDO SIN DATOS DE FACTURA${phone ? ` · ${phone}` : ""}\n${list}${total}\nEscríbale para confirmar.`,
    conversationId: run.conversation_id ?? undefined,
  }).catch(() => null);
  await logEvent(db, run.id, "node_entered", nodeKey, { reason: "list_handed_over_without_profile", card: cardId });
  if (opts.tellCustomer) {
    const foreign = await isForeignContact(db, run.contact_id, biz);
    await sendEngineText(db, run, nodeKey, listHandedOverText(biz, foreign), "list_handed_over");
  }
}

function listHandedOverText(biz: BusinessSettings, foreign: boolean): string {
  return renderText(biz.texts.listHandedOver, {
    cuando: isWithinBusinessHours(biz) ? "en breve" : nextOpeningPhrase(biz),
    // Only a foreign number hears that the name alone is fine.
    sin_cedula: foreign ? " (si no tiene cédula ecuatoriana, solo su nombre)" : "",
  });
}

// ------------------------------------------------------------
// Closing promotion (texts.closingPromo, '' = off): one short line about
// the campaign / the web shop, only at a natural end — the order went
// to the team and the customer has nothing pending — and only when the
// conversation went well. Inside the 24 h window it's a free message,
// but a promotion that interrupts gets the number blocked or reported
// (Meta lowers the quality rating), so: once a week per customer, never
// to staff, never after trouble, never if the customer is writing.
// ------------------------------------------------------------

const CLOSING_PROMO_DELAY_MS = Number(process.env.FLOW_CLOSING_PROMO_DELAY_MS) || 2 * 60_000;
const CLOSING_PROMO_EVERY_DAYS = 7;

function scheduleClosingPromo(db: AdminClient, runId: string): void {
  setTimeout(() => {
    sendClosingPromo(db, runId).catch((err) => console.error("[flows] closing promo failed:", err));
  }, CLOSING_PROMO_DELAY_MS);
}

type ClosingMessage =
  /** The order carries something usually installed: offer a technician (two buttons). */
  | { kind: "install"; text: string; line: string }
  /** The promotion, plus the catalog tip and button when the order was typed. */
  | { kind: "promo"; text: string; catalogUrl: string };

const CLOSING_INSTALL_YES_PREFIX = "close_install:";
const CLOSING_INSTALL_NO_PREFIX = "close_noinstall:";

/** The closing message for this customer now, or null when it isn't the moment. */
async function closingMessageFor(db: AdminClient, run: FlowRunRow): Promise<ClosingMessage | null> {
  if (!run.contact_id || !run.conversation_id || run.vars.__closing_promo_at) return null;
  const biz = await bizOf(db, run.account_id);
  if (!isWithinBusinessHours(biz)) return null;
  // Went well: no alert to the team, no list handed over without data.
  if (Array.isArray(run.vars.__trouble_alerts) && run.vars.__trouble_alerts.length > 0) return null;
  if (run.vars.__list_handed_over) return null;
  const { data: contact } = await db.from("contacts").select("phone").eq("id", run.contact_id).maybeSingle();
  const phone = String((contact as { phone?: string | null } | null)?.phone ?? "").replace(/\D/g, "");
  if (phone && getStaffPhones(biz).includes(phone)) return null;

  // A lock, a faucet, a socket: "¿se lo instalamos?" is worth more than
  // any promotion — and it's about this order, so no weekly limit.
  const list = runListText(run);
  const line = biz.texts.closingInstall.trim() && !listAsksInstallation(list) ? installableLine(list) : null;
  if (line) return { kind: "install", text: renderText(biz.texts.closingInstall, { producto: line }), line };

  const template = biz.texts.closingPromo.trim();
  if (!template) return null;
  const since = new Date(Date.now() - CLOSING_PROMO_EVERY_DAYS * 86_400_000).toISOString();
  const { data: recent } = await db
    .from("flow_runs")
    .select("id")
    .eq("account_id", run.account_id)
    .eq("contact_id", run.contact_id)
    .gte("vars->>__closing_promo_at", since)
    .limit(1);
  if ((recent ?? []).length > 0) return null;
  // The campaign line only for whoever didn't see it on the menu today
  // (when the menu carries it at all — a short greeting leaves it here).
  const flow = await loadFlow(db, run.flow_id);
  const { data: entryNode } = flow?.entry_node_id
    ? await db.from("flow_nodes").select("config").eq("flow_id", run.flow_id).eq("node_key", flow.entry_node_id).maybeSingle()
    : { data: null };
  const menuShowsPromo = JSON.stringify((entryNode as { config?: unknown } | null)?.config ?? {}).includes("vars.promo");
  const { data: menuSent } = flow?.entry_node_id && menuShowsPromo
    ? await db
        .from("flow_run_events")
        .select("id")
        .eq("flow_run_id", run.id)
        .eq("event_type", "message_sent")
        .eq("node_key", flow.entry_node_id)
        .limit(1)
    : { data: [] };
  const promo = (menuSent ?? []).length > 0 ? "" : activeMenuPromo(biz.menuPromos, localDate(biz.utcOffsetHours));
  let text = renderText(template, { promo })
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // Typed the whole order: next time the catalog is quicker — said with
  // its button.
  let catalogUrl = "";
  const tip = renderText(biz.texts.closingCatalogTip, { catalogo: biz.shopName }).trim();
  if (tip && !run.vars.__from_catalog) {
    const url = await catalogLink(db, run.account_id, run.contact_id, run.conversation_id);
    if (/^https:\/\/[^\s/]+/.test(url)) {
      catalogUrl = url;
      text = `${text}\n\n${tip}`;
    }
  }
  return { kind: "promo", text, catalogUrl };
}

async function markClosingPromo(db: AdminClient, run: FlowRunRow, extra: Record<string, unknown> = {}): Promise<void> {
  const fresh = (await loadRun(db, run.id)) ?? run;
  await saveVars(db, run, { ...fresh.vars, ...extra, __closing_promo_at: new Date().toISOString() });
}

/** Sends the closing message, after `lead` (the "con gusto" reply) when there is one. */
async function sendClosingMessage(db: AdminClient, run: FlowRunRow, msg: ClosingMessage, lead: string): Promise<void> {
  await markClosingPromo(db, run, msg.kind === "install" ? { __install_offer_line: msg.line } : {});
  if (msg.kind === "install") {
    if (lead) await sendEngineText(db, run, null, lead, "thanks_reply");
    try {
      await engineSendInteractiveButtons({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id!,
        contactId: run.contact_id!,
        bodyText: msg.text,
        buttons: [
          { id: `${CLOSING_INSTALL_YES_PREFIX}${run.id}`, title: "🔧 Sí, instálenlo" },
          { id: `${CLOSING_INSTALL_NO_PREFIX}${run.id}`, title: "No, gracias" },
        ],
      });
      await logEvent(db, run.id, "message_sent", null, { reason: "closing_install_offer" });
    } catch (err) {
      await logEvent(db, run.id, "error", null, {
        reason: "closing_install_offer_failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }
  const text = lead ? `${lead}\n\n${msg.text}` : msg.text;
  const reason = lead ? "thanks_reply_promo" : "closing_promo";
  if (msg.catalogUrl) {
    try {
      const { whatsapp_message_id } = await engineSendCtaUrl({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id!,
        contactId: run.contact_id!,
        bodyText: text,
        buttonText: (await bizOf(db, run.account_id)).shopButton,
        url: msg.catalogUrl,
      });
      await logEvent(db, run.id, "message_sent", null, { reason, whatsapp_message_id });
      return;
    } catch (err) {
      await logEvent(db, run.id, "error", null, {
        reason: "closing_catalog_button_failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
  await sendEngineText(db, run, null, text, reason);
}

/** A couple of minutes after the order went to the team, if the chat stayed quiet. */
async function sendClosingPromo(db: AdminClient, runId: string): Promise<void> {
  const run = await loadRun(db, runId);
  if (!run || run.status !== "handed_off" || !run.conversation_id) return;
  // Whoever wrote since (the customer, or staff from the Inbox) owns the moment.
  const { data: since } = await db
    .from("messages")
    .select("id")
    .eq("conversation_id", run.conversation_id)
    .in("sender_type", ["customer", "agent"])
    .gte("created_at", run.ended_at ?? new Date(Date.now() - CLOSING_PROMO_DELAY_MS).toISOString())
    .limit(1);
  if ((since ?? []).length > 0) return;
  const msg = await closingMessageFor(db, run);
  if (msg) await sendClosingMessage(db, run, msg, "");
}

/** Taps on "🔧 Sí, instálenlo" / "No, gracias" of the closing message. Null when it isn't one. */
async function handleClosingReply(
  db: AdminClient,
  input: DispatchInboundInput,
  replyId: string,
): Promise<DispatchInboundResult | null> {
  const yes = replyId.startsWith(CLOSING_INSTALL_YES_PREFIX);
  if (!yes && !replyId.startsWith(CLOSING_INSTALL_NO_PREFIX)) return null;
  const run = await loadRun(db, replyId.slice((yes ? CLOSING_INSTALL_YES_PREFIX : CLOSING_INSTALL_NO_PREFIX).length));
  if (!run || run.account_id !== input.accountId || run.contact_id !== input.contactId) {
    return { consumed: true, outcome: "no_match" };
  }
  // A second tap: already answered.
  if (run.vars.__install_answer) return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  await saveVars(db, run, { ...run.vars, __install_answer: yes ? "yes" : "no" });
  if (!yes) {
    await sendEngineText(db, run, null, "¡Perfecto! Gracias por su compra 🙂", "closing_install_no");
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  const biz = await bizOf(db, run.account_id);
  const line = typeof run.vars.__install_offer_line === "string" ? run.vars.__install_offer_line : "";
  const ref = run.vars.order_number ? `N° ${run.vars.order_number}` : "";
  const { data: contact } = await db.from("contacts").select("name, phone").eq("id", input.contactId).maybeSingle();
  const c = contact as { name?: string | null; phone?: string | null } | null;
  const name = (typeof run.vars.contact_name === "string" && run.vars.contact_name.trim()) || c?.name?.trim() || "Cliente";
  const phone = c?.phone ? localPhone(c.phone.replace(/^\+/, ""), biz.phoneCountryCode) : "";
  // On the order's card (whoever prepares it knows) and as a request on
  // the services board (where the technicians look).
  if (typeof run.vars.__deal_id === "string") {
    const { data: deal } = await db.from("deals").select("notes").eq("id", run.vars.__deal_id).maybeSingle();
    const notes = ((deal as { notes?: string | null } | null)?.notes ?? "").trim();
    await db.from("deals").update({ notes: `${notes}\n🔧 Quiere INSTALACIÓN: ${line}`.trim() }).eq("id", run.vars.__deal_id);
  }
  const serviceCard = await upsertOrderCard(db, {
    accountId: run.account_id,
    userId: run.user_id,
    contactId: input.contactId,
    conversationId: input.conversationId,
    title: `🔧 Instalación — ${name}`,
    notes: `Instalar: ${line}${ref ? `\nDel pedido ${ref}` : ""}\nConfirmar con el cliente el día y el costo.`,
    pipelineName: biz.serviceBoard.pipelineName,
  });
  if (serviceCard) await saveVars(db, run, { ...run.vars, __install_deal_id: serviceCard });
  await notifyTeamInApp(db, run, null, {
    title: `🔧 ${orderTitle(run, "Cliente")} quiere INSTALACIÓN`,
    body: `${line}${phone ? ` · ${phone}` : ""}. Confírmele el día y el costo.`,
  });
  await notifyStaffOfHandoff(db, {
    accountId: run.account_id,
    contactName: name,
    summary: `🔧 PIDE INSTALACIÓN${phone ? ` · ${phone}` : ""}${ref ? ` · Pedido ${ref}` : ""}\n${line}`,
    conversationId: input.conversationId,
  }).catch(() => null);
  await sendEngineText(db, run, null, biz.texts.closingInstallYes, "closing_install_yes");
  return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
}

/** Taps on the reminder buttons. Null when it isn't one. */
async function handleNudgeReply(
  db: AdminClient,
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
  replyId: string,
): Promise<DispatchInboundResult | null> {
  const prefix = [NUDGE_GO_PREFIX, NUDGE_MENU_PREFIX, RECOVER_GO_PREFIX, RECOVER_LATER_PREFIX].find((p) =>
    replyId.startsWith(p),
  );
  if (!prefix) return null;
  const run = await loadRun(db, replyId.slice(prefix.length));
  if (!run || run.account_id !== input.accountId || run.contact_id !== input.contactId) {
    return { consumed: true, outcome: "no_match" };
  }
  const recovery = pendingRecoveries.get(run.id);
  if (recovery) clearTimeout(recovery);
  pendingRecoveries.delete(run.id);

  if (prefix === RECOVER_LATER_PREFIX) {
    await sendEngineText(db, run, null, (await bizOf(db, run.account_id)).texts.recoveryLater, "recovery_later");
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  if (prefix === NUDGE_MENU_PREFIX || run.status !== "active" || !run.current_node_key) {
    if (run.status === "active") await endRun(db, run.id, "timed_out", "menu_from_reminder");
    const flow = await findDefaultEntryFlow(db, input.accountId);
    if (!flow?.entry_node_id) return { consumed: true, outcome: "no_match" };
    return startNewRun(db, flow, input, await loadAllNodes(db, flow.id));
  }
  // Continue: show the step they were on again — or, from the two-hour
  // reminder, go straight to their list to send it.
  const nodes = await loadAllNodes(db, run.flow_id);
  let target = run.current_node_key;
  if (prefix === RECOVER_GO_PREFIX) {
    const listStep = [...nodes.values()].find((n) => !!textFallbackOf(n)?.edit_list_var);
    if (listStep) target = listStep.node_key;
  }
  const outcome = await advanceFromNodeKey(db, run, target, nodes);
  return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
}

/**
 * Products picked in the product picker (/pedir/<token>) arrive here:
 * they're added to the customer's list in the main flow (a new quiet
 * run if there's none) and the bot shows the list step ("Su lista … ¿Cómo
 * desea su factura?") with the estimated total. Lines carry price and
 * code (see catalog/order-lines.ts); the customer's note is added as
 * typed lines.
 */
/** Hands a started web order to the team through its flow's own handoff. False when there's nothing to hand over. */
async function passWebOrderToTeam(db: AdminClient, run: FlowRunRow): Promise<boolean> {
  if (!run.vars.order_id || !run.current_node_key) return false;
  const nodes = await loadAllNodes(db, run.flow_id);
  const current = nodes.get(run.current_node_key);
  const cfg = current?.config as { silent?: boolean; var_key?: string } | undefined;
  // Still waiting for the buyer's first message: nothing done yet.
  if (!current || (current.node_type === "collect_input" && cfg?.silent)) return false;
  const seen = new Set<string>();
  const queue = [current.node_key];
  while (queue.length) {
    const node = nodes.get(queue.shift()!);
    if (!node || seen.has(node.node_key)) continue;
    seen.add(node.node_key);
    if (node.node_type === "handoff") {
      if (cfg?.var_key && !run.vars[cfg.var_key]) {
        await saveVars(db, run, { ...run.vars, [cfg.var_key]: "(pendiente: el cliente aún no lo envía)" });
      }
      await executeHandoff(db, run, node);
      return true;
    }
    const c = node.config as { next_node_key?: string; true_next?: string; false_next?: string; buttons?: { next_node_key?: string }[] };
    for (const next of [c.next_node_key, c.true_next, c.false_next, ...(c.buttons ?? []).map((b) => b.next_node_key)]) {
      if (next) queue.push(next);
    }
  }
  return false;
}

export async function receiveCatalogOrder(args: {
  accountId: string;
  contactId: string;
  conversationId: string;
  lines: string[];
  note?: string;
}): Promise<{ ok: true; flow_run_id: string } | { ok: false; error: string }> {
  const db = supabaseAdmin();
  const flow = await findDefaultEntryFlow(db, args.accountId);
  if (!flow?.entry_node_id) return { ok: false, error: "no_flow" };
  const nodes = await loadAllNodes(db, flow.id);
  const listNode = [...nodes.values()].find((n) => !!textFallbackOf(n)?.edit_list_var);
  const listVar = listNode ? textFallbackOf(listNode)!.edit_list_var! : null;
  if (!listNode || !listVar) return { ok: false, error: "no_list_step" };

  const { data: config } = await db
    .from("whatsapp_config")
    .select("user_id")
    .eq("account_id", args.accountId)
    .maybeSingle();
  const userId = (config as { user_id?: string } | null)?.user_id;
  if (!userId) return { ok: false, error: "no_whatsapp_config" };

  let run = await loadActiveRunForContact(db, args.accountId, args.contactId);
  if (run && run.flow_id !== flow.id) {
    // A web order half-way (Nov 30: waiting for its receipt) goes to the
    // team as it is, instead of being dropped for the new list.
    if (!(await passWebOrderToTeam(db, run))) await endRun(db, run.id, "timed_out", "catalog_order");
    run = null;
  }
  if (!run) {
    const started = await startNewRun(
      db,
      flow,
      {
        accountId: args.accountId,
        userId,
        contactId: args.contactId,
        conversationId: args.conversationId,
        message: { kind: "text", text: "", meta_message_id: `catalog-${Date.now()}` },
      },
      nodes,
      { silent: true },
    );
    run = started.flow_run_id ? await loadRun(db, started.flow_run_id) : null;
    if (!run) return { ok: false, error: "run_not_started" };
  }

  const noteLines = (args.note ?? "")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, 20);
  const existing = typeof run.vars[listVar] === "string" ? (run.vars[listVar] as string).trim() : "";
  const list = [existing, ...args.lines, ...noteLines].filter(Boolean).join("\n");
  const vars: Record<string, unknown> = {
    ...run.vars,
    [listVar]: list,
    [`${listVar}_numbered`]: numberLines(list),
    [`${listVar}_last`]: args.lines.length ? `${args.lines.length} producto(s) del catálogo` : noteLines.join(", "),
    __from_catalog: true,
  };
  for (const k of ["__pending_clarification", "__pending_line_edit", "__pending_list_answer", "__pending_disambiguation", "__pending_guide", "__offered_product"]) {
    delete vars[k];
  }
  await saveVars(db, run, vars);
  clearPendingDebounce(run.id);
  clearPendingIdleNudge(run.id);
  await logEvent(db, run.id, "node_entered", listNode.node_key, { reason: "catalog_order", lines: args.lines.length });
  await advanceFromNodeKey(db, run, listNode.node_key, nodes);
  return { ok: true, flow_run_id: run.id };
}

const PROFILE_REQUIRED_TEXT =
  "Para atender sus pedidos necesitamos registrarle *una sola vez* 🙂 Escríbame su nombre completo, cédula y correo, o toque *Registrar mis datos*.";

const PROFILE_REQUIRED_TEXT_NO_EMAIL =
  "Para atender sus pedidos necesitamos registrarle *una sola vez* 🙂 Escríbame su nombre completo y su cédula (o RUC).";

/** Run vars from a saved profile: greeting name and invoice data. */
function profileVars(p: CustomerProfile, current: Record<string, unknown>): Record<string, unknown> {
  return {
    contact_name: p.name ? ` ${greetingName(p.name)}` : current.contact_name ?? "",
    customer_registered: "si",
    billing_info: billingLine(p),
    billing_line: billingLine(p),
  };
}

/**
 * A new run's first vars: `contact_name` (" Juan", or "" — so
 * "¡Hola{{vars.contact_name}}!" reads right either way) and, for a
 * registered customer, the name they gave and their invoice data (see
 * customer-profile.ts). Best-effort: a lookup failure only means an
 * unpersonalized greeting.
 */
async function customerStartVars(
  db: AdminClient,
  accountId: string,
  contactId: string,
): Promise<Record<string, unknown>> {
  let contactName = "";
  try {
    const { data: contactRow } = await db.from("contacts").select("name").eq("id", contactId).maybeSingle();
    const rawName = (contactRow as { name?: string | null } | null)?.name;
    // A WhatsApp name like ".", "AB1234", "Ya Pues Gracias" or the shop's own
    // name isn't a name to greet with: "¡Hola!" instead.
    const first = friendlyFirstName(rawName, (await bizOf(db, accountId)).name);
    if (first) contactName = ` ${first}`;
  } catch (err) {
    console.error("[flows] contact name lookup failed:", err);
  }
  // "{{vars.promo}}" at the top of the menu: today's campaign line and a
  // blank line after it, or nothing at all once the campaign is over.
  let promo = "";
  // "{{vars.saludo}}": "Buenos días" / "Buenas tardes" / "Buenas noches" at the shop's local time.
  let saludo = timeOfDayGreeting(new Date().getUTCHours() - 5);
  try {
    const biz = await bizOf(db, accountId);
    saludo = timeOfDayGreeting(new Date().getUTCHours() + biz.utcOffsetHours);
    const line = activeMenuPromo(biz.menuPromos, localDate(biz.utcOffsetHours));
    promo = line ? `${line}

` : "";
    const profile = await loadCustomerProfile(db, accountId, contactId, biz.idNumberFieldName);
    if (profile) return { contact_name: contactName, promo, saludo, ...profileVars(profile, { contact_name: contactName }) };
  } catch (err) {
    console.error("[flows] customer profile lookup failed:", err);
  }
  // Not registered (yet): a list reached some other way (repeat an
  // order, a catalog cart) shows "Consumidor final" — "Otros datos"
  // changes it — never an empty invoice line.
  return { contact_name: contactName, promo, saludo, billing_info: "Consumidor final", billing_line: "Consumidor final" };
}

/** The greeting a shop clerk would use at this local hour (any integer, wrapped to 0-23). */
export function timeOfDayGreeting(localHour: number): string {
  const h = ((Math.floor(localHour) % 24) + 24) % 24;
  if (h >= 5 && h < 12) return "Buenos días";
  if (h >= 12 && h < 19) return "Buenas tardes";
  return "Buenas noches";
}

/** The customer's personal product-picker link (24 h), or "" when the CRM has no public address. */
export async function customerCatalogLink(accountId: string, contactId: string, conversationId: string): Promise<string> {
  return catalogLink(supabaseAdmin(), accountId, contactId, conversationId);
}

async function catalogLink(db: AdminClient, accountId: string, contactId: string, conversationId: string): Promise<string> {
  try {
    const biz = await bizOf(db, accountId);
    const token = createOrderLinkToken({
      accountId,
      contactId,
      conversationId,
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    });
    return orderLinkUrl(biz.publicAppUrl || process.env.NEXT_PUBLIC_SITE_URL || "", token) ?? "";
  } catch (err) {
    console.error("[flows] catalog link failed:", err);
    return "";
  }
}

// ============================================================
// A cart left in the product picker: one reminder with buttons
// ("Enviar mi pedido" / "Ver carrito") after CART_REMINDER_MS without
// changes, in opening hours and inside the free 24 h window. An
// in-memory timer per cart, plus sweepCartReminders from the cron for
// carts whose timer was lost (restart) or fell outside opening hours.
// ============================================================

const CART_SEND_PREFIX = "cart_send:";
const CART_VIEW_PREFIX = "cart_view:";
// 30 minutes; CART_REMINDER_DELAY_MS shortens it for tests.
export const CART_REMINDER_MS = Number(process.env.CART_REMINDER_DELAY_MS) || 30 * 60_000;
const pendingCartReminders = new Map<string, ReturnType<typeof setTimeout>>();

/** (Re)start the reminder timer for a contact's cart — call after every save. */
export function scheduleCartReminder(accountId: string, contactId: string): void {
  const key = `${accountId}:${contactId}`;
  const existing = pendingCartReminders.get(key);
  if (existing) clearTimeout(existing);
  pendingCartReminders.set(
    key,
    setTimeout(() => {
      pendingCartReminders.delete(key);
      const db = supabaseAdmin();
      loadCart(db, accountId, contactId)
        .then((cart) =>
          cart && !cart.remindedAt && Date.now() - Date.parse(cart.updatedAt) >= CART_REMINDER_MS - 1000
            ? sendCartReminder(db, cart)
            : false,
        )
        .catch((err) => console.error("[flows] cart reminder failed:", err));
    }, CART_REMINDER_MS + 2000),
  );
}

/** Carts due for their reminder (from the cron). Returns how many were reminded. */
export async function sweepCartReminders(db: AdminClient = supabaseAdmin()): Promise<number> {
  let sent = 0;
  for (const cart of await cartsDueForReminder(db, CART_REMINDER_MS)) {
    if (await sendCartReminder(db, cart).catch(() => false)) sent += 1;
  }
  return sent;
}

async function configOwner(db: AdminClient, accountId: string): Promise<string | null> {
  const { data } = await db.from("whatsapp_config").select("user_id").eq("account_id", accountId).maybeSingle();
  return (data as { user_id?: string } | null)?.user_id ?? null;
}

async function sendCartReminder(db: AdminClient, cart: StoredCart): Promise<boolean> {
  if (!cart.conversationId || !cart.items.length) return false;
  const biz = await bizOf(db, cart.accountId);
  // Closed now: the cron tries again once the store opens.
  if (!isWithinBusinessHours(biz)) return false;
  const userId = await configOwner(db, cart.accountId);
  if (!userId) return false;
  const windowOpen = await customerWindowOpen(db, cart.conversationId);
  const { total, units } = await cartOrderLines(db, cart.accountId, cart.items);
  // Claim it first, so the timer and the cron never both send it.
  if (!(await markCartReminded(db, cart))) return false;
  if (!windowOpen || units === 0) return false;
  // A person has this chat (Nov 30: reminded 30 min after "un asesor le
  // escribirá", with nobody answering): no reminders on top of that.
  if (!(await botOwnsConversation(db, cart.conversationId))) return false;
  if (await humanIsAttending(db, cart.accountId, cart.conversationId)) return false;
  if ((await loadOpenPromise(db, cart.conversationId)) !== null) return false;
  await engineSendInteractiveButtons({
    accountId: cart.accountId,
    userId,
    conversationId: cart.conversationId,
    contactId: cart.contactId,
    bodyText: renderText(biz.texts.cartReminder, {
      productos: `${units} producto${units === 1 ? "" : "s"}`,
      total: money(total),
    }),
    buttons: [
      { id: `${CART_SEND_PREFIX}${cart.contactId}`, title: "✅ Enviar mi pedido" },
      { id: `${CART_VIEW_PREFIX}${cart.contactId}`, title: "🛒 Ver carrito" },
    ],
  });
  return true;
}

/** Taps on the cart reminder's buttons. Null when it isn't one. */
async function handleCartReply(
  db: AdminClient,
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
  replyId: string,
): Promise<DispatchInboundResult | null> {
  const send = replyId.startsWith(CART_SEND_PREFIX);
  if (!send && !replyId.startsWith(CART_VIEW_PREFIX)) return null;
  const contactId = replyId.slice((send ? CART_SEND_PREFIX : CART_VIEW_PREFIX).length);
  if (contactId !== input.contactId) return { consumed: true, outcome: "no_match" };
  const biz = await bizOf(db, input.accountId);
  const cart = await loadCart(db, input.accountId, input.contactId);
  const reply = (text: string) =>
    engineSendText({
      accountId: input.accountId,
      userId: input.userId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      text,
    });
  if (!cart || (!cart.items.length && !cart.note.trim())) {
    await reply(biz.texts.cartEmpty);
    return { consumed: true, outcome: "no_match" };
  }
  if (send) {
    const { lines } = await cartOrderLines(db, input.accountId, cart.items);
    const result = await receiveCatalogOrder({
      accountId: input.accountId,
      contactId: input.contactId,
      conversationId: input.conversationId,
      lines,
      note: cart.note,
    });
    if (!result.ok) {
      console.error("[flows] cart send failed:", result.error);
      return { consumed: false, outcome: "no_match" };
    }
    await clearCart(db, input.accountId, input.contactId);
    return { consumed: true, flow_run_id: result.flow_run_id, outcome: "advanced" };
  }
  const link = await catalogLink(db, input.accountId, input.contactId, input.conversationId);
  if (!link) {
    await reply(biz.texts.cartEmpty);
    return { consumed: true, outcome: "no_match" };
  }
  await engineSendCtaUrl({
    accountId: input.accountId,
    userId: input.userId,
    conversationId: input.conversationId,
    contactId: input.contactId,
    bodyText: biz.texts.cartView,
    buttonText: "🛒 Ver mi carrito",
    url: link,
  });
  return { consumed: true, outcome: "advanced" };
}

const GUIDE_BUY_PREFIX = "guide_buy:";
const GUIDE_INSTALL_PREFIX = "guide_install:";

/**
 * A service request turned purchase (see NodeSideEffectsConfig
 * .purchase_redirect): put the product on the order list and continue
 * at the order branch, which asks "¿Algo más?" (registering the customer
 * first if needed). `item` is what to order; "" uses what the customer
 * first described (`item_var`).
 */
async function switchToPurchase(
  db: AdminClient,
  run: FlowRunRow,
  nodes: Map<string, FlowNodeRow>,
  fromNodeKey: string,
  redirect: { next: string; item_var?: string; list_var?: string },
  item: string,
): Promise<DispatchInboundResult> {
  if (!nodes.has(redirect.next)) {
    console.error("[flows] purchase_redirect points to a missing node:", redirect.next);
    return { consumed: false, flow_run_id: run.id, outcome: "no_match" };
  }
  const listVar = redirect.list_var || "order_text";
  const described = redirect.item_var && typeof run.vars[redirect.item_var] === "string" ? (run.vars[redirect.item_var] as string) : "";
  const line = stripOrderLeadIn((item || described).replace(/\s+/g, " ").trim()).replace(/[.!]+$/, "").trim();
  const vars: Record<string, unknown> = { ...run.vars };
  for (const k of ["__pending_guide", "__pending_clarification", "__offered_product"]) delete vars[k];
  if (line) {
    const existing = typeof vars[listVar] === "string" ? (vars[listVar] as string).trim() : "";
    const list = [existing, line].filter(Boolean).join("\n");
    vars[listVar] = list;
    vars[`${listVar}_numbered`] = numberLines(list);
    vars[`${listVar}_last`] = line;
  }
  await saveVars(db, run, vars);
  clearPendingDebounce(run.id);
  await logEvent(db, run.id, "node_entered", fromNodeKey, { reason: "service_to_purchase", item: line });
  await sendEngineText(
    db,
    run,
    fromNodeKey,
    "🛒 ¡Entendido! Eso lo tenemos en la tienda: se lo anoto como *pedido* (no hace falta técnico).",
    "service_to_purchase",
  );
  const outcome = await advanceFromNodeKey(db, run, redirect.next, nodes);
  return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
}

/** "Llámenme", "¿me pueden llamar?", "necesito que me llamen". */
export function isCallRequest(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.length <= 120 && (
    /\b(llamenme|llameme|llamame|llamarme|me (pueden|puede|podrian|podria) llamar|que me llamen|me llaman|me llama|necesito una llamada|quiero una llamada|hablar por telefono|llamada telefonica|me devuelven la llamada|devuelvan la llamada)\b/.test(t) ||
    // "Deme un número para llamar", "¿a qué número llamo?"
    /\b(numero|telefono|celular)\b.*\b(llamar|llamo|llamarles|llamarlos|comunicarme|contactar(me|los)?)\b/.test(t) ||
    /\b(deme|me da|me das|me puede dar|me pasa|paseme|digame|cual es) (un|el|su) (numero|telefono|celular)\b/.test(t)
  );
}

/** "menú", "inicio": the customer asks for the bot's menu explicitly. */
export function isMenuCommand(text: string): boolean {
  return /^(menu|el menu|ver menu|ver el menu|volver al menu|inicio|empezar|comenzar|📋 menu)$/.test(normalizeForMatch(text));
}

/** The customer asked "¿tiene este producto?" (about a photo) in the last few minutes. */
async function askedAboutThisJustBefore(db: AdminClient, conversationId: string): Promise<boolean> {
  const { data } = await db
    .from("messages")
    .select("content_text")
    .eq("conversation_id", conversationId)
    .eq("sender_type", "customer")
    .eq("content_type", "text")
    .gte("created_at", new Date(Date.now() - 5 * 60_000).toISOString())
    .order("created_at", { ascending: false })
    .limit(3);
  return ((data ?? []) as { content_text: string | null }[]).some((m) => {
    const t = normalizeForMatch(m.content_text ?? "");
    return /\b(este|esta|esto|estos|estas|ese|esa|eso|asi|igual|parecido|similar)\b/.test(t) && looksLikeQuestion(m.content_text ?? "");
  });
}

/** A team member is attending this customer (answered within Mi negocio → humanPause.minutes). */
async function teamRecentlyActive(db: AdminClient, accountId: string, conversationId: string): Promise<boolean> {
  return humanIsAttending(db, accountId, conversationId);
}

/**
 * The team was called in for this conversation (a trouble alert, a file,
 * a photo, a list without details…) and nobody from it has written since.
 */
async function waitingOnTeam(db: AdminClient, run: FlowRunRow): Promise<boolean> {
  if (!run.conversation_id) return false;
  let alerted = Array.isArray(run.vars.__trouble_alerts) && run.vars.__trouble_alerts.length > 0;
  if (!alerted) {
    const { data } = await db
      .from("notifications")
      .select("title")
      .eq("conversation_id", run.conversation_id)
      .gte("created_at", new Date(Date.now() - 3 * 3_600_000).toISOString())
      .limit(50);
    alerted = ((data ?? []) as { title: string }[]).some((n) => needsAnswer(n.title));
  }
  return alerted && !(await teamRecentlyActive(db, run.account_id, run.conversation_id));
}

/** The team was alerted about this run, or someone from it wrote in the chat lately. */
async function personIsOnIt(db: AdminClient, run: FlowRunRow): Promise<boolean> {
  if (Array.isArray(run.vars.__trouble_alerts) && run.vars.__trouble_alerts.length > 0) return true;
  return !!run.conversation_id && (await teamRecentlyActive(db, run.account_id, run.conversation_id));
}

/** The customer's latest order or request passed to the team in the last day. */
async function recentHandedOffOrder(db: AdminClient, accountId: string, contactId: string): Promise<FlowRunRow | null> {
  const { data } = await db
    .from("flow_runs")
    .select("*")
    .eq("account_id", accountId)
    .eq("contact_id", contactId)
    .eq("status", "handed_off")
    .gte("ended_at", new Date(Date.now() - 24 * 3_600_000).toISOString())
    .order("ended_at", { ascending: false })
    .limit(1);
  return ((data as FlowRunRow[] | null) ?? [])[0] ?? null;
}

/** "Buenas tardes" right after placing an order: its status instead of the menu. */
async function greetAfterRecentOrder(db: AdminClient, input: DispatchInboundInput): Promise<DispatchInboundResult | null> {
  const { data } = await db
    .from("flow_runs")
    .select("*")
    .eq("account_id", input.accountId)
    .eq("contact_id", input.contactId)
    .eq("status", "handed_off")
    .gte("ended_at", new Date(Date.now() - 3 * 3_600_000).toISOString())
    .order("ended_at", { ascending: false })
    .limit(1);
  const run = ((data as FlowRunRow[] | null) ?? [])[0];
  const ref = run?.vars.order_number ?? run?.vars.service_number;
  if (!run || !ref) return null;
  const name = typeof run.vars.contact_name === "string" ? run.vars.contact_name : "";
  await sendEngineText(
    db,
    run,
    null,
    `¡Hola${name}! 👋 Su pedido N° ${ref} ya lo tiene mi compañero; le escribe ${whenAnswered(await bizOf(db, input.accountId))} 🙂`,
    "greeting_after_order",
  );
  return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
}

/** "Ni aún no me responde", "sigo esperando", "¿hasta cuándo?" — waiting on the team. */
export function isWaitingComplaint(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.length <= 160 &&
    /\b(no (me )?(responde|responden|contesta|contestan|atiende|atienden|escribe|escriben)|nadie (me )?(responde|contesta|atiende)|sigo esperando|estoy esperando|todavia espero|aun espero|hasta cuando|cuanto (mas|tiempo) (tengo que )?esperar|ya (paso|pasaron) (mucho|una hora|media hora)|me (dejaron|dejan) esperando|no hay respuesta|lo (mas|antes) (pronto|posible|rapido)( posible)?|mas rapido|mejor voy|para ir mejor)\b/.test(t);
}

/** "Está mal", "no está correcto", "la lista está mal" — a complaint, not an edit. */
export function isListComplaint(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.length <= 60 &&
    /\b(esta mal|estan mal|no esta (bien|correct[oa])|no es (asi|eso)|todo mal|mal la lista|esta manana la lista|no era eso|incorrect[oa])\b/.test(t);
}

/** The customer is getting frustrated with the bot. */
export function isFrustrated(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.length <= 160 &&
    /\b(no (me )?entiende(s|n)?|no me entendio|ya (le|te) dije|no sirve|pesimo|que mal servicio|que complicado|muy complicado|robot|bot tonto|no funciona|me estoy cansando|otra vez lo mismo)\b/.test(t);
}

const recentCallAlerts = new Map<string, number>();

/** Urgent "call this customer" alert to the whole team, and the customer told when. */
async function requestCallBack(
  db: AdminClient,
  input: DispatchInboundInput,
  run: FlowRunRow | null,
): Promise<void> {
  const biz = await bizOf(db, input.accountId);
  const open = isWithinBusinessHours(biz);
  const reply = open
    ? biz.texts.callRequestOpen
    : renderText(biz.texts.callRequestClosed, { cuando: nextOpeningPhrase(biz) });
  try {
    await engineSendText({
      accountId: input.accountId,
      userId: input.userId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      text: reply,
    });
  } catch (err) {
    console.error("[flows] call request reply failed:", err);
  }
  const last = recentCallAlerts.get(input.contactId) ?? 0;
  if (Date.now() - last < 10 * 60_000) return;
  recentCallAlerts.set(input.contactId, Date.now());
  const { data: contact } = await db.from("contacts").select("name, phone").eq("id", input.contactId).maybeSingle();
  const c = contact as { name?: string | null; phone?: string | null } | null;
  const phone = c?.phone ? localPhone(c.phone.replace(/^\+/, ""), biz.phoneCountryCode) : "";
  const who = `${c?.name?.trim() || "Cliente"}${phone ? ` (${phone})` : ""}`;
  const order = run?.vars.order_number ? ` · pedido N° ${run.vars.order_number}` : "";
  await notifyAccountInApp(db, {
    accountId: input.accountId,
    conversationId: input.conversationId,
    contactId: input.contactId,
    title: `📞 LLAMAR AHORA: ${who}`,
    body: `El cliente pidió que lo llamen${order}.${open ? "" : " (Fuera de horario: llamar al abrir.)"}`,
  });
  await notifyStaffOfHandoff(db, {
    accountId: input.accountId,
    contactName: c?.name?.trim() || "Cliente",
    summary: `📞 PIDE QUE LO LLAMEN — ${phone}${order}`,
    conversationId: input.conversationId,
  }).catch(() => null);
}

export type TroubleReason =
  | "edit_failed"
  | "list_complaint"
  | "registration_stuck"
  | "frustrated"
  | "invalid_options"
  | "human_request"
  | "photo_question"
  | "formal_quote"
  | "price_request"
  | "availability_today"
  | "big_order"
  | "photo_request";

const TROUBLE_TEXT: Record<TroubleReason, string> = {
  edit_failed: "el bot no logra corregir la lista del cliente",
  list_complaint: "el cliente dice que su lista está mal",
  registration_stuck: "el cliente no logra completar el registro",
  frustrated: "el cliente parece molesto con el bot",
  invalid_options: "el cliente no logra elegir una opción del menú",
  human_request: "el cliente pide hablar con una persona",
  photo_question: "el cliente mandó una foto que el bot no puede responder",
  formal_quote: "el cliente pide una cotización formal",
  price_request: "el cliente pide el precio",
  availability_today: "el cliente pregunta si lo tenemos para hoy",
  big_order: "pedido o cotización GRANDE: responda primero",
  photo_request: "el cliente pide fotos de los modelos que tenemos",
};

/** Alerts after which the bot stops talking and waits for a person. */
const HANDOFF_TROUBLE: TroubleReason[] = ["edit_failed", "frustrated"];
/** …for this long: a customer nobody came for isn't left talking to nobody. */
const HANDOFF_QUIET_MS = 30 * 60_000;

/**
 * The bot gave this run to a person a moment ago (see HANDOFF_TROUBLE).
 * Not after "quiero un asesor" or a registration that got stuck: there the
 * customer can still finish the list or send the missing data.
 */
export function handedToPerson(run: Pick<FlowRunRow, "vars">, now: number = Date.now()): boolean {
  const at = typeof run.vars.__handed_at === "string" ? new Date(run.vars.__handed_at).getTime() : NaN;
  return Number.isFinite(at) && now - at < HANDOFF_QUIET_MS;
}

/** A tap on the current step's "✅ Confirmar pedido". */
async function isConfirmTap(db: AdminClient, run: FlowRunRow, message: ParsedInbound): Promise<boolean> {
  if (message.kind !== "interactive_reply" || !run.current_node_key) return false;
  const node = await loadNode(db, run.flow_id, run.current_node_key);
  const buttons = (node?.config as { buttons?: { reply_id: string; check_duplicates_var?: string }[] } | undefined)?.buttons ?? [];
  return message.reply_id === "ok" && buttons.some((b) => !!b.check_duplicates_var && b.reply_id === "ok");
}

/**
 * A conversation going wrong: tell the team right away (CRM + WhatsApp
 * to staff on shift) so a person steps in before the sale is lost. Once
 * per reason per run.
 */
async function alertTeamOfTrouble(
  db: AdminClient,
  run: FlowRunRow,
  reason: TroubleReason,
  lastMessage: string,
): Promise<void> {
  const sent = Array.isArray(run.vars.__trouble_alerts) ? (run.vars.__trouble_alerts as string[]) : [];
  if (sent.includes(reason) || !run.contact_id) return;
  // One WhatsApp alert per conversation every 10 minutes (staff phones
  // shouldn't get five in a row); the CRM notification always goes.
  const lastWhatsapp = typeof run.vars.__trouble_wa_at === "string" ? new Date(run.vars.__trouble_wa_at).getTime() : 0;
  const whatsapp = Date.now() - lastWhatsapp > 10 * 60_000;
  await saveVars(db, run, {
    ...run.vars,
    __trouble_alerts: [...sent, reason],
    ...(HANDOFF_TROUBLE.includes(reason) ? { __handed_at: new Date().toISOString() } : {}),
    ...(whatsapp ? { __trouble_wa_at: new Date().toISOString() } : {}),
  });
  const biz = await bizOf(db, run.account_id);
  const { data: contact } = await db.from("contacts").select("name, phone").eq("id", run.contact_id).maybeSingle();
  const c = contact as { name?: string | null; phone?: string | null } | null;
  const phone = c?.phone ? localPhone(c.phone.replace(/^\+/, ""), biz.phoneCountryCode) : "";
  const name = c?.name?.trim() || "Cliente";
  const said = lastMessage.trim() ? `\nÚltimo mensaje: "${lastMessage.trim().slice(0, 140)}"` : "";
  await notifyAccountInApp(db, {
    accountId: run.account_id,
    conversationId: run.conversation_id,
    contactId: run.contact_id,
    title: `${reason === "big_order" ? "💰 Pedido grande" : "⚠️ Ayuda al cliente"}: ${name}${phone ? ` (${phone})` : ""}`,
    body: `${TROUBLE_TEXT[reason][0].toUpperCase()}${TROUBLE_TEXT[reason].slice(1)}. Revise la conversación y escríbale.${said}`,
  }).catch(() => null);
  if (whatsapp) await notifyStaffOfHandoff(db, {
    accountId: run.account_id,
    contactName: name,
    summary: `${reason === "big_order" ? "💰 PEDIDO GRANDE" : "⚠️ CONVERSACIÓN COMPLICADA"} — ${TROUBLE_TEXT[reason]}${phone ? ` · ${phone}` : ""}${said}`,
    conversationId: run.conversation_id ?? undefined,
  }).catch(() => null);
  await logEvent(db, run.id, "node_entered", run.current_node_key, { reason: "trouble_alert", trouble: reason });
}

/** Silence after which a customer's message counts as a new conversation. */
const NEW_CONVERSATION_GAP_MS = 3 * 3_600_000;
const recentNewConversationAlerts = new Map<string, number>();

/** What the customer sent, in a few words, for an alert. */
function messagePreview(message: ParsedInbound): string {
  if (message.kind === "text") return message.text.replace(/\s+/g, " ").trim().slice(0, 140);
  if (message.kind === "image") return "📷 Foto";
  if (message.kind === "order") return "🛒 Carrito del catálogo";
  if (message.kind === "interactive_reply") return message.reply_title ?? "";
  if (message.kind === "other") return message.message_type === "audio" ? "🎤 Audio" : `📎 ${message.message_type}`;
  return "";
}

/** Business setting `newConversationAlert`: the first message after 3 h of silence. */
async function alertNewConversation(db: AdminClient, input: DispatchInboundInput): Promise<void> {
  const biz = await bizOf(db, input.accountId);
  if (biz.newConversationAlert === "off") return;
  const last = recentNewConversationAlerts.get(input.contactId) ?? 0;
  if (Date.now() - last < NEW_CONVERSATION_GAP_MS) return;
  const { data: recent } = await db
    .from("messages")
    .select("id")
    .eq("conversation_id", input.conversationId)
    .eq("sender_type", "customer")
    .gte("created_at", new Date(Date.now() - NEW_CONVERSATION_GAP_MS).toISOString())
    .limit(2);
  if ((recent ?? []).length > 1) return;
  const { data: contact } = await db.from("contacts").select("name, phone").eq("id", input.contactId).maybeSingle();
  const c = contact as { name?: string | null; phone?: string | null } | null;
  const digits = (c?.phone ?? "").replace(/\D/g, "");
  // Staff writing to the bot (e.g. "turno") aren't customers.
  if (digits && getStaffPhones(biz).some((p) => p.endsWith(digits.slice(-9)))) return;
  recentNewConversationAlerts.set(input.contactId, Date.now());
  const phone = digits ? localPhone(digits, biz.phoneCountryCode) : "";
  const name = c?.name?.trim() || "Cliente";
  const preview = messagePreview(input.message);
  await notifyAccountInApp(db, {
    accountId: input.accountId,
    conversationId: input.conversationId,
    contactId: input.contactId,
    title: `💬 Cliente escribiendo: ${name}${phone ? ` (${phone})` : ""}`,
    body: preview ? `"${preview}"` : "Empezó una conversación.",
  });
  if (biz.newConversationAlert === "whatsapp") {
    markAnnounced(input.conversationId);
    await notifyStaffOfHandoff(db, {
      accountId: input.accountId,
      contactName: name,
      summary: `💬 NUEVA CONVERSACIÓN${phone ? ` — ${phone}` : ""}${preview ? `\n"${preview}"` : ""}`,
      conversationId: input.conversationId,
    });
  }
}

/** A valid ID number (cédula / RUC) or an email in the text. */
export function hasProfileData(text: string, countryCode: string): boolean {
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)) return true;
  return (withoutCoordinates(text).match(/\d[\d .-]{8,20}\d/g) ?? []).some((m) =>
    validIdNumber(m.replace(/[\s.-]/g, ""), countryCode),
  );
}

const PROFILE_MARKER = /(mi nombre es|me llamo|nombre\s*:|c\.?\s?i\.?\s*:?\s*\d|c[eé]dula|\bruc\b|correo\s*:?)/i;

/**
 * Split the registration data out of a message: "el tubo y codo de 2
 * pulgadas Mi nombre es Gustavo Larriva Ci 1703750537" → products "el tubo
 * y codo de 2 pulgadas", profile "Mi nombre es Gustavo Larriva Ci …". A
 * name written on its own line next to the ID number goes with it.
 */
export function splitProfileText(text: string, countryCode: string): { profile: string; rest: string } {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const isProfile = lines.map((l) => hasProfileData(l, countryCode));
  const profile: string[] = [];
  const rest: string[] = [];
  lines.forEach((line, i) => {
    if (isProfile[i]) {
      const m = line.match(PROFILE_MARKER);
      if (m?.index && m.index > 0 && hasProfileData(line.slice(m.index), countryCode)) {
        rest.push(line.slice(0, m.index).trim());
        profile.push(line.slice(m.index));
      } else {
        profile.push(line);
      }
    } else if (looksLikePersonName(line) && (isProfile[i - 1] || isProfile[i + 1])) {
      profile.push(line);
    } else {
      rest.push(line);
    }
  });
  return { profile: profile.join("\n"), rest: rest.filter(Boolean).join("\n") };
}

/**
 * Registration data sent outside the registration step (while writing the
 * list, with the products, at the confirmation, or with the form): added
 * to the registration answer (the flow's save_customer_profile var) — a
 * name written in the message before, which went to the list, is taken
 * back — and the profile is saved once complete. Returns the reply and
 * what's left of the message (the products), or null when the message
 * carries no registration data.
 */
async function takeEarlyProfile(
  db: AdminClient,
  run: FlowRunRow,
  nodes: Map<string, FlowNodeRow>,
  currentVar: string | undefined,
  message: ParsedInbound,
): Promise<{ reply: string; rest: string } | null> {
  const profileNode = [...nodes.values()].find((n) => (n.config as NodeSideEffectsConfig).save_customer_profile);
  const cfg = profileNode?.config as NodeSideEffectsConfig | undefined;
  const key = cfg?.save_customer_profile;
  if (!key || key === currentVar || !run.contact_id) return null;
  const biz = await bizOf(db, run.account_id);
  const emailRequired = !cfg?.profile_email_optional;
  const listVar = PROFILE_ORDER_VAR;
  const vars: Record<string, unknown> = { ...run.vars };

  let parsed: ReturnType<typeof parseCustomerProfile>;
  let rest = "";
  let draft = "";
  if (message.kind === "form_reply") {
    // The registration form, answered at any point.
    if (!["nombre", "cedula", "correo"].some((k) => k in message.data)) return null;
    parsed = parseCustomerProfile({ fields: message.data }, biz.phoneCountryCode, emailRequired);
  } else if (message.kind === "text") {
    // Already registered and sends only an email: it goes on their record.
    const email = message.text.trim().match(/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/)?.[0];
    if (run.vars.customer_registered) {
      if (!email) return null;
      await db.from("contacts").update({ email: email.toLowerCase(), updated_at: new Date().toISOString() }).eq("id", run.contact_id);
      return { reply: "✅ Guardé su correo para la factura 🙂", rest: "" };
    }
    if (!hasProfileData(message.text, biz.phoneCountryCode)) return null;
    const split = splitProfileText(message.text, biz.phoneCountryCode);
    rest = split.rest;
    let typed = split.profile;
    // "Pamela Gárate" ⏎ "0106507981" in two messages: the name went to the list.
    const list = typeof vars[listVar] === "string" ? (vars[listVar] as string).split("\n").filter((l) => l.trim()) : [];
    if (!pickName(typed.split("\n")) && list.length && looksLikePersonName(list[list.length - 1])) {
      typed = `${list.pop()}\n${typed}`;
      const joined = list.join("\n");
      vars[listVar] = joined;
      vars[`${listVar}_numbered`] = numberLines(joined);
    }
    draft = [typeof vars[key] === "string" ? (vars[key] as string) : "", typed].filter(Boolean).join("\n");
    parsed = parseCustomerProfile({ text: draft }, biz.phoneCountryCode, emailRequired);
  } else {
    return null;
  }

  let reply: string;
  if (parsed.ok && parsed.profile.idNumber !== FINAL_CONSUMER) {
    try {
      await saveCustomerProfile(db, {
        accountId: run.account_id,
        userId: run.user_id,
        contactId: run.contact_id,
        idFieldName: biz.idNumberFieldName,
        profile: parsed.profile,
      });
    } catch (err) {
      console.error("[flows] saving the customer profile failed:", err);
    }
    Object.assign(vars, profileVars(parsed.profile, vars));
    delete vars[key];
    reply = `✅ Gracias ${greetingName(parsed.profile.name)}, guardé sus datos para la factura 🙂`;
  } else {
    vars[key] = draft;
    reply = !parsed.ok && parsed.problem === "id"
      ? profileProblemText(parsed, emailRequired)
      : "Gracias 🙂 Guardé ese dato para su factura; al final le pido lo que falte.";
  }
  await saveVars(db, run, vars);
  await logEvent(db, run.id, "node_entered", run.current_node_key, { reason: "profile_outside_registration", saved: parsed.ok });
  return { reply, rest };
}

/** Where products typed during registration are written down (the order flow's list). */
const PROFILE_ORDER_VAR = "order_text";

/** Part of the registration answer: an email, an ID number, a name, a label or "consumidor final". */
function isProfileLine(line: string): boolean {
  return (
    /@/.test(line) ||
    /\d[\d .-]{8,20}\d/.test(withoutCoordinates(line)) ||
    isFinalConsumer(line) ||
    isRefusal(line) ||
    /\b(c[eé]dula|ruc|correo|nombres?|apellidos?)\b/i.test(line)
  );
}

/** "Mis pedidos → Historial": the contact's last 3 orders, newest first. */
async function orderHistoryText(db: AdminClient, run: FlowRunRow): Promise<string> {
  const { data } = await db
    .from("flow_runs")
    .select("started_at, vars")
    .eq("account_id", run.account_id)
    .eq("contact_id", run.contact_id!)
    .eq("status", "handed_off")
    .not("vars->>order_number", "is", null)
    .order("started_at", { ascending: false })
    .limit(3);
  const rows = (data ?? []) as { started_at: string; vars: Record<string, unknown> }[];
  if (rows.length === 0) return renderText((await bizOf(db, run.account_id)).orderBoard.statusReplies.none, {});
  const biz = await bizOf(db, run.account_id);
  const day = (iso: string) =>
    new Date(new Date(iso).getTime() + biz.utcOffsetHours * 3_600_000).toISOString().slice(0, 10).split("-").reverse().join("/");
  const items = rows.map((r) => {
    const lines = String(r.vars.order_text ?? r.vars.pst_detalle_resumen ?? "").split("\n").filter(Boolean);
    const shown = lines.slice(0, 3).join(", ") + (lines.length > 3 ? ` y ${lines.length - 3} más` : "");
    return `• *N° ${r.vars.order_number}* (${day(r.started_at)}): ${shown || "—"}`;
  });
  return `🗂️ *Sus últimos pedidos:*\n\n${items.join("\n")}\n\nPara repetir el último, escriba *repetir* 🙂`;
}

/** Open and unassigned: nobody on the team has taken this conversation. */
async function botOwnsConversation(db: AdminClient, conversationId: string): Promise<boolean> {
  const { data: conv } = await db
    .from("conversations")
    .select("status, assigned_agent_id")
    .eq("id", conversationId)
    .maybeSingle();
  const c = conv as { status: string; assigned_agent_id: string | null } | null;
  return !!c && c.status === "open" && !c.assigned_agent_id;
}

async function dispatchInboundToFlowsInner(
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
): Promise<DispatchInboundResult> {
  const db = supabaseAdmin();
  try {
    // A staff member clocking in ("turno") — not a customer.
    const checkIn = await handleStaffCheckIn(db, input);
    if (checkIn) return checkIn;

    // A customer with an appointment in the next day or so wrote (e.g.
    // the "OK" we ask for the day before): remind them now, while it's
    // free. Doesn't consume the message.
    void remindAppointmentOnInbound(db, {
      accountId: input.accountId,
      contactId: input.contactId,
      conversationId: input.conversationId,
    }).catch((err) => console.error("[flows] appointment reminder failed:", err));

    // A customer starting to write: tell the team (if the business wants
    // it) so someone can follow the conversation from the start.
    void alertNewConversation(db, input).catch((err) => console.error("[flows] new conversation alert failed:", err));

    // A tap on a post-handoff follow-up question belongs to that ended
    // run, whatever the contact is doing now.
    if (input.message.kind === "interactive_reply") {
      const followUpResult = await handleFollowUpReply(db, input, input.message.reply_id);
      if (followUpResult) return followUpResult;
      const csatResult = await handleCsatReply(db, input, input.message.reply_id);
      if (csatResult) return csatResult;
      if (await handleQuoteReply(db, input, input.message.reply_id)) return { consumed: true, outcome: "no_match" };
      const closingResult = await handleClosingReply(db, input, input.message.reply_id);
      if (closingResult) return closingResult;
      const nudgeResult = await handleNudgeReply(db, input, input.message.reply_id);
      if (nudgeResult) return nudgeResult;
      const cartResult = await handleCartReply(db, input, input.message.reply_id);
      if (cartResult) return cartResult;
    }

    // A message naming a run that's waiting for its customer (web order
    // reference) claims it, even from a different phone.
    if (input.message.kind === "text") {
      const claimed = await claimWaitingRun(db, input);
      if (claimed) return claimed;
    }

    // The order summary the web store has the buyer send ("🛒 Nuevo
    // Pedido … N°: 54376") before the store's own webhook started its
    // run: the web order's run picks it up when it starts (see
    // catchUpWaitingRun). Never written down as a WhatsApp list.
    if (input.message.kind === "text") {
      const ref = await webOrderReference(db, input.accountId, input.message.text);
      if (ref) {
        const own = await loadActiveRunForContact(db, input.accountId, input.contactId);
        // Their own web order is already waiting for exactly this message
        // (same phone as the purchase): it continues below. It used to be
        // ended here as if it were an old chat.
        if (!own || String(own.vars.order_id ?? "") !== ref) {
          if (own) await endRun(db, own.id, "timed_out", "superseded_by_web_order");
          scheduleWebOrderCheck(db, input, ref);
          return { consumed: true, outcome: "no_match" };
        }
      }
    }

    // "Hola, pedí un técnico en la web (SW-0007)" + the form's summary:
    // confirm, ask only for the photo, and pass it to the team.
    if (input.message.kind === "text" && parseWebServiceRequest(input.message.text)) {
      const web = await startWebServiceRequest(db, input);
      if (web) return web;
    }

    // A person from the team is in this chat (wrote within humanPause):
    // the bot steps aside COMPLETELY — no order steps, no questions, no
    // AI (Nov 29: "Disculpe la confusión" 15 times over the staff, "ya
    // apague esa IA"). An open run ends, and its nudges with it; its
    // list goes on a card for the person. If the customer then waits
    // unanswered, the TEAM is alerted (watchCustomerWaiting). "menú"
    // still brings the bot back.
    if (!(input.message.kind === "text" && isMenuCommand(input.message.text))) {
      const human = await loadHumanState(db, input.accountId, input.conversationId);
      const open = human.attending ? await loadActiveRunForContact(db, input.accountId, input.contactId) : null;
      // Not for a web order's own run (the store's "Recibimos tu pedido"
      // notice comes before the buyer writes), nor for a tap on "Confirmar
      // pedido": the customer asked for exactly that.
      const keepsGoing = !!open && (!!open.vars.order_id || (await isConfirmTap(db, open, input.message)));
      if (human.attending && !keepsGoing) {
        if (open) {
          const node = open.current_node_key ? await loadNode(db, open.flow_id, open.current_node_key) : null;
          const silentWait =
            node?.node_type === "collect_input" && (node.config as unknown as CollectInputNodeConfig).silent === true;
          if (!silentWait) {
            // What they had written down isn't lost: it goes on a card.
            await handOverUnregisteredList(db, open, open.current_node_key ?? "", { tellCustomer: false, attended: true }).catch((err) =>
              console.error("[flows] keeping the list failed:", err),
            );
            await endRun(db, open.id, "timed_out", "person_attending");
          }
        }
        const said =
          input.message.kind === "text" ? input.message.text : input.message.kind === "image" ? "📷 (foto)" : "(mensaje)";
        // "Gracias", "ok", "👍": the conversation is winding down — nobody to chase.
        if (input.message.kind === "text" && isAckOnly(input.message.text)) return { consumed: false, outcome: "no_match" };
        await watchCustomerWaiting(db, {
          accountId: input.accountId,
          userId: input.userId,
          conversationId: input.conversationId,
          contactId: input.contactId,
          said,
        }).catch((err) => console.error("[flows] waiting watch failed:", err));
        return { consumed: false, outcome: "no_match" };
      }
    }

    // "Necesito la devolución de mi dinero", "¿dónde pongo mi queja?"
    // (Nov 30: filed as an indication for the order, four times): urgent,
    // unless the bot is already asking for it (the complaint step).
    if (input.message.kind === "text" && isRefundOrComplaint(input.message.text)) {
      const running = await loadActiveRunForContact(db, input.accountId, input.contactId);
      const node = running?.current_node_key ? await loadNode(db, running.flow_id, running.current_node_key) : null;
      const collect = node?.node_type === "collect_input" ? (node.config as { edit_list_var?: string; append?: boolean; silent?: boolean; accept?: string }) : null;
      if (!collect || collect.edit_list_var || collect.append || collect.accept) {
        const biz = await bizOf(db, input.accountId);
        await alertPromisedPerson(db, { ...input, said: input.message.text }, "complaint");
        const call = biz.callCenterPhone ? ` Si prefiere, llámenos al *${biz.callCenterPhone}*.` : "";
        const reply = `Lamento lo ocurrido 🙏 Ya le avisé con urgencia a mi compañero para que revise su caso; le escribe ${whenAnswered(biz)}.${call}`;
        if (!(await botSaidRecently(db, input.conversationId, reply))) {
          await engineSendText({
            accountId: input.accountId,
            userId: input.userId,
            conversationId: input.conversationId,
            contactId: input.contactId,
            text: reply,
          }).catch((err) => console.error("[flows] complaint reply failed:", err));
        }
        return { consumed: true, flow_run_id: running?.id, outcome: "no_match" };
      }
    }

    // The web's product chat button ("Necesito más información sobre
    // TROMPO … /product/…"): name it and ask how many — directly.
    if (input.message.kind === "text") {
      const product = webProductInquiry(input.message.text);
      const asked = product ? await answerWebProduct(db, input, product) : null;
      if (asked) return asked;
    }

    // "Llámenme" / "¿me pueden llamar?": urgent alert to the team — unless
    // the bot is waiting for typed input (a complaint can say "llámenme").
    if (input.message.kind === "text" && isCallRequest(input.message.text)) {
      const running = await loadActiveRunForContact(db, input.accountId, input.contactId);
      const node = running?.current_node_key ? await loadNode(db, running.flow_id, running.current_node_key) : null;
      // Where the customer types list corrections or registration data,
      // asking for a phone call is never part of the answer.
      const collect = node?.node_type === "collect_input" ? (node.config as { edit_list_var?: string; append?: boolean }) : null;
      if (!collect || collect.edit_list_var || collect.append) {
        await requestCallBack(db, input, running);
        return { consumed: true, flow_run_id: running?.id, outcome: "no_match" };
      }
    }

    // "¿Dónde está mi pedido?" — answered from the order board.
    if (input.message.kind === "text" && isOrderStatusQuestion(input.message.text)) {
      const answered = await answerOrderStatusQuestion(db, input);
      if (answered) return answered;
    }

    const activeRun = await loadActiveRunForContact(
      db,
      input.accountId,
      input.contactId,
    );

    // Idempotency — only matters if there's already a run for this
    // contact. For new runs, the partial unique index catches duplicate
    // starts at INSERT time.
    if (activeRun) {
      const dupe = await isDuplicateInbound(
        db,
        input.accountId,
        input.contactId,
        input.message.meta_message_id,
      );
      if (dupe) {
        return {
          consumed: true,
          flow_run_id: activeRun.id,
          outcome: "duplicate_inbound_ignored",
        };
      }

      // The bot already passed this customer to a person (it couldn't
      // fix the list, they asked for someone, they're annoyed) and the
      // team hasn't written yet: the bot keeps quiet — the alert went,
      // and the cron chases the team (⏰ / 🔴). "Veci", "¿hola?" still
      // re-alert below; buttons and "menú" still work.
      if (
        input.message.kind === "text" &&
        !isMenuCommand(input.message.text) &&
        !isPlainGreeting(input.message.text) &&
        !isHelpNudge(input.message.text) &&
        handedToPerson(activeRun)
      ) {
        return { consumed: true, flow_run_id: activeRun.id, outcome: "no_match" };
      }

      // "Hola, quiero hacer un pedido RAPIDITO" while an old run waits
      // with nothing written down (Nov 19: the run left open by an
      // earlier "rapidito" took it as a product): start over with the
      // catalog welcome. At the menu, the bare word is the menu's option.
      if (input.message.kind === "text" && !runHoldsList(activeRun)) {
        const word = shopKeywordOf(await bizOf(db, input.accountId), input.message.text);
        const atEntry = word ? (await loadFlow(db, activeRun.flow_id))?.entry_node_id === activeRun.current_node_key : false;
        if (word && !(atEntry && normalizeForMatch(input.message.text).trim() === word)) {
          await endRun(db, activeRun.id, "timed_out", "restarted_by_keyword");
          const fresh = await startAtShopKeyword(db, input);
          if (fresh) return fresh;
        }
      }

      // A customer stuck on an abandoned or confusing step can restart
      // on demand by sending a fresh trigger word ("hola", "menu"...)
      // instead of waiting on the 24h cron sweep to free them up —
      // checked BEFORE handing the message to the stuck run, so it
      // takes priority over whatever that run's current node expects.
      const restartFlow = await findEntryFlow(
        db,
        input.accountId,
        input.message,
        input.isFirstInboundMessage,
        true,
      );
      // A run waiting for its customer to write first (silent node, e.g.
      // a web order) must not be thrown away by a "hola": that "hola" IS
      // the customer showing up, and continues the run below.
      const waitingNode = activeRun.current_node_key
        ? await loadNode(db, activeRun.flow_id, activeRun.current_node_key)
        : null;
      const isWaitingForCustomer =
        waitingNode?.node_type === "collect_input" &&
        (waitingNode.config as unknown as CollectInputNodeConfig).silent === true;
      // "Veci", "¿hola?" after the team was called in and nobody wrote
      // (Nov 9: files to print, 44 min unanswered): the customer is
      // waiting on a person — escalate instead of greeting again.
      if (
        input.message.kind === "text" &&
        (isPlainGreeting(input.message.text) || isHelpNudge(input.message.text)) &&
        (await waitingOnTeam(db, activeRun))
      ) {
        await alertCustomerWaiting(db, activeRun, input, input.message.text);
        return { consumed: true, flow_run_id: activeRun.id, outcome: "no_match" };
      }
      // A plain "hola" in the middle of an order would throw the list
      // away; say we're still on it instead ("menú" still starts over).
      if (
        restartFlow?.entry_node_id &&
        !isWaitingForCustomer &&
        input.message.kind === "text" &&
        isPlainGreeting(input.message.text) &&
        runHoldsList(activeRun)
      ) {
        await sendEngineText(
          db,
          activeRun,
          activeRun.current_node_key,
          (await bizOf(db, input.accountId)).texts.resumeOrder,
          "resume_order",
        );
        return { consumed: true, flow_run_id: activeRun.id, outcome: "no_match" };
      }
      // "Hola" and "Buenos días" sent one after the other: the menu was
      // just shown — once is enough.
      if (
        restartFlow?.entry_node_id &&
        input.message.kind === "text" &&
        isPlainGreeting(input.message.text) &&
        activeRun.flow_id === restartFlow.id &&
        activeRun.current_node_key === restartFlow.entry_node_id &&
        Date.now() - new Date(activeRun.started_at).getTime() < 5 * 60_000
      ) {
        return { consumed: true, flow_run_id: activeRun.id, outcome: "no_match" };
      }
      if (restartFlow?.entry_node_id && !isWaitingForCustomer) {
        await endRun(db, activeRun.id, "timed_out", "restarted_by_keyword");
        const restartNodes = await loadAllNodes(db, restartFlow.id);
        return startNewRun(db, restartFlow, input, restartNodes);
      }

      // One SELECT for the whole flow's nodes — advance loop is now
      // in-memory. See loadAllNodes.
      const nodes = await loadAllNodes(db, activeRun.flow_id);
      return handleReplyForActiveRun(db, activeRun, input.message, nodes);
    }

    // No active run and a photo: a written list or a product starts an
    // order, as a catalog cart would — only while the bot owns the chat.
    if (input.message.kind === "image") {
      const biz = await bizOf(db, input.accountId);
      const caption = input.message.caption;
      // A payment receipt for an order already with the team (Nov 30: a
      // transfer nobody noticed): read it and tell them.
      if (biz.aiFeatures.readImages && !(await botOwnsConversation(db, input.conversationId))) {
        const order = await recentHandedOffOrder(db, input.accountId, input.contactId);
        const reading = order
          ? await readImage(db, input.accountId, input.conversationId, input.message.media_url, caption)
          : null;
        if (order && reading?.kind === "receipt") {
          await acknowledgeReceipt(db, input, reading, order);
          return { consumed: true, flow_run_id: order.id, outcome: "no_match" };
        }
        if (order && !(await humanHasTakenOver(db, order))) {
          await notifyTeamInApp(db, order, null, {
            title: orderTitle(order, "📷 Foto de un cliente"),
            body: "El cliente envió una foto después de su pedido. Revísela en la conversación.",
          });
        }
        return { consumed: false, outcome: "no_match" };
      }
      if (documentJustReceived(input.conversationId) && (await botOwnsConversation(db, input.conversationId))) {
        await acknowledgeDocument(db, input, null);
        return { consumed: true, outcome: "no_match" };
      }
      // A supplier's offer sent as a picture with text, as the first message.
      if (caption && isVendorPitch(caption) && (await botOwnsConversation(db, input.conversationId))) {
        await engineSendText({ accountId: input.accountId, userId: input.userId, conversationId: input.conversationId, contactId: input.contactId, text: biz.texts.vendorReply });
        return { consumed: true, outcome: "no_match" };
      }
      if (biz.aiFeatures.readImages && (await botOwnsConversation(db, input.conversationId))) {
        const defaultFlow = await findDefaultEntryFlow(db, input.accountId);
        if (defaultFlow?.entry_node_id) {
          const reading = await readImage(
            db,
            input.accountId,
            input.conversationId,
            input.message.media_url,
            input.message.caption,
          );
          if (reading?.kind === "receipt") {
            await acknowledgeReceipt(db, input, reading, null);
            return { consumed: true, outcome: "no_match" };
          }
          if (reading && reading.kind !== "other" && !(caption && looksLikeQuestion(caption))) {
            const nodes = await loadAllNodes(db, defaultFlow.id);
            return startNewRun(
              db,
              defaultFlow,
              { ...input, message: linesAsOrder(reading.lines, input.message.meta_message_id) },
              nodes,
            );
          }
          // A photo the bot can't answer ("¿tienen este tipo de papel?", or
          // no products in it): a person looks at it — not silence.
          await engineSendText({
            accountId: input.accountId,
            userId: input.userId,
            conversationId: input.conversationId,
            contactId: input.contactId,
            text: `📷 Se la paso a mi compañero; le escribe ${whenAnswered(biz)} 🙂`,
          });
          await notifyAccountInApp(db, {
            accountId: input.accountId,
            conversationId: input.conversationId,
            contactId: input.contactId,
            title: "📷 Foto de un cliente para revisar",
            body: caption ? `"${caption.slice(0, 200)}"` : "El cliente envió una foto sin texto.",
          });
          return { consumed: true, outcome: "no_match" };
        }
      }
      return { consumed: false, outcome: "no_match" };
    }

    // No active run. Non-text messages never match a keyword trigger,
    // but two of them still deserve the bot's attention — only while
    // the bot owns the conversation (open and unassigned): once a human
    // has it, they can listen to the audio / read the cart themselves.
    if (isBotAddressableNonText(input.message)) {
      const { data: conv } = await db
        .from("conversations")
        .select("status, assigned_agent_id")
        .eq("id", input.conversationId)
        .maybeSingle();
      const c = conv as { status: string; assigned_agent_id: string | null } | null;
      const botOwnsConversation = !!c && c.status === "open" && !c.assigned_agent_id;
      if (botOwnsConversation) {
        const defaultFlow = await findDefaultEntryFlow(db, input.accountId);
        if (defaultFlow?.entry_node_id) {
          if (input.message.kind === "order") {
            // A cart sent straight from the catalog: start the bot as
            // if the customer had typed their order at the greeting.
            const nodes = await loadAllNodes(db, defaultFlow.id);
            return startNewRun(db, defaultFlow, input, nodes);
          }
          // A file (a PDF to print, a list in Word): a person looks at it.
          if (input.message.kind === "other" && input.message.message_type === "document") {
            await acknowledgeDocument(db, input, null);
            return { consumed: true, outcome: "no_match" };
          }
          // A supplier's ad as a video with text (Nov 11: a chatbot
          // agency): the suppliers' number, not "please write it".
          const pitch = input.message.kind === "other" && !!input.message.caption && isVendorPitch(input.message.caption);
          // A voice note / video as the first message: ask for text.
          try {
            await engineSendText({
              accountId: input.accountId,
              userId: input.userId,
              conversationId: input.conversationId,
              contactId: input.contactId,
              text: (await bizOf(db, input.accountId)).texts[pitch ? "vendorReply" : "nonTextReply"],
            });
            return { consumed: true, outcome: "no_match" };
          } catch (err) {
            console.error("[flows] non-text reply failed:", err);
          }
        }
      }
      return { consumed: false, outcome: "no_match" };
    }

    // A person from the team is attending this customer (answered them
    // lately — see human-pause.ts): "Buenas tardes, ¿qué precio tiene?" is
    // for them, never the menu on top of their conversation; if nobody
    // answers, the team is alerted. "menú" still restarts the bot.
    if (input.message.kind === "text" && !isMenuCommand(input.message.text)) {
      const human = await loadHumanState(db, input.accountId, input.conversationId);
      if (human.attending) {
        await watchCustomerWaiting(db, {
          accountId: input.accountId,
          userId: input.userId,
          conversationId: input.conversationId,
          contactId: input.contactId,
          said: input.message.text,
        }).catch((err) => console.error("[flows] waiting watch failed:", err));
        return { consumed: false, outcome: "no_match" };
      }
      // The person finished a while ago and the customer greets again:
      // a short "¿algo más?", not the whole menu.
      const welcomeBack = (await bizOf(db, input.accountId)).texts.welcomeBack.trim();
      if (human.welcomeBack && welcomeBack && isPlainGreeting(input.message.text)) {
        await engineSendText({
          accountId: input.accountId,
          userId: input.userId,
          conversationId: input.conversationId,
          contactId: input.contactId,
          text: welcomeBack,
        });
        return { consumed: true, outcome: "no_match" };
      }
    }
    // "Hola, le envío mi comprobante de pago" (the counter QR): ask for the
    // photo — not the order greeting. The photo then gets the receipt thanks.
    if (
      input.message.kind === "text" &&
      announcesReceipt(input.message.text) &&
      (await botOwnsConversation(db, input.conversationId))
    ) {
      const prompt = (await bizOf(db, input.accountId)).texts.receiptPrompt.trim();
      if (prompt) {
        await engineSendText({
          accountId: input.accountId,
          userId: input.userId,
          conversationId: input.conversationId,
          contactId: input.contactId,
          text: prompt,
        });
        return { consumed: true, outcome: "no_match" };
      }
    }
    // A shared location with no bot conversation open: kept for the
    // order just sent, or for the one they're about to place.
    if (
      input.message.kind === "text" &&
      isSharedLocation(input.message.text) &&
      (await botOwnsConversation(db, input.conversationId))
    ) {
      const { data } = await db
        .from("flow_runs")
        .select("*")
        .eq("account_id", input.accountId)
        .eq("contact_id", input.contactId)
        .eq("status", "handed_off")
        .gte("ended_at", new Date(Date.now() - 24 * 3_600_000).toISOString())
        .order("ended_at", { ascending: false })
        .limit(1);
      const order = ((data as FlowRunRow[] | null) ?? [])[0];
      if (order) {
        await saveDeliveryLocation(db, order, input.message.text);
        const ref = order.vars.order_number ?? order.vars.order_id;
        await notifyTeamInApp(db, order, null, {
          title: orderTitle(order, "📍 Ubicación del cliente"),
          body: `${ref ? `Pedido N° ${ref}: ` : ""}${input.message.text.trim()}`,
        });
      } else {
        const { error } = await db.from("contact_notes").insert({
          account_id: input.accountId,
          user_id: input.userId,
          contact_id: input.contactId,
          note_text: `📍 Ubicación para el envío: ${input.message.text.trim()}`,
        });
        if (error) console.error("[flows] location note failed:", error.message);
      }
      const ref = order?.vars.order_number ?? order?.vars.order_id;
      await engineSendText({
        accountId: input.accountId,
        userId: input.userId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        text: order
          ? "📍 ¡Gracias! Se la paso a mi compañero para el envío 🙂"
          : "📍 ¡Gracias! Guardé su ubicación para el envío. ¿Qué productos necesita? Escríbamelos 🙂",
      });
      return { consumed: true, outcome: "no_match" };
    }
    // A salesperson's pitch as the first message: where to write, not the menu.
    if (
      input.message.kind === "text" &&
      isVendorPitch(input.message.text) &&
      (await botOwnsConversation(db, input.conversationId))
    ) {
      await engineSendText({
        accountId: input.accountId,
        userId: input.userId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        text: (await bizOf(db, input.accountId)).texts.vendorReply,
      });
      return { consumed: true, outcome: "no_match" };
    }
    // "Quiero cotizar canastas para mi empresa", "una proforma" as the
    // first message: a person prepares it.
    if (
      input.message.kind === "text" &&
      isFormalQuoteRequest(input.message.text) &&
      (await botOwnsConversation(db, input.conversationId))
    ) {
      const seasonal = await seasonalReplyFor(db, input.accountId, input.conversationId, input.message.text);
      await engineSendText({
        accountId: input.accountId,
        userId: input.userId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        text: `${seasonal ? `${seasonal.reply}\n\n` : ""}Con gusto 🙂 Mi compañero le prepara la cotización; le escribe ${whenAnswered(await bizOf(db, input.accountId))}. Si tiene la lista o las cantidades, envíemelas por aquí.`,
      });
      const { data: contact } = await db.from("contacts").select("name, phone").eq("id", input.contactId).maybeSingle();
      const c = contact as { name?: string | null; phone?: string | null } | null;
      const biz = await bizOf(db, input.accountId);
      const phone = c?.phone ? localPhone(c.phone.replace(/^\+/, ""), biz.phoneCountryCode) : "";
      const said = input.message.text.trim().slice(0, 160);
      await notifyAccountInApp(db, {
        accountId: input.accountId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        title: `📄 Pide cotización: ${c?.name?.trim() || "Cliente"}${phone ? ` (${phone})` : ""}`,
        body: `"${said}". Prepárele la cotización y escríbale.`,
      }).catch(() => null);
      await notifyStaffOfHandoff(db, {
        accountId: input.accountId,
        contactName: c?.name?.trim() || "Cliente",
        summary: `📄 PIDE COTIZACIÓN${phone ? ` · ${phone}` : ""}\n"${said}"`,
        conversationId: input.conversationId,
      }).catch(() => null);
      return { consumed: true, outcome: "no_match" };
    }
    // "Ayúdeme con el precio", "lo más pronto, si no voy" (Nov 30, a book
    // to print: asked three times, the AI kept explaining): a person's
    // call — the bot has no prices.
    if (
      input.message.kind === "text" &&
      (isPriceQuestion(input.message.text) || isWaitingComplaint(input.message.text)) &&
      (await botOwnsConversation(db, input.conversationId))
    ) {
      const promisedAt = await loadOpenPromise(db, input.conversationId);
      if (promisedAt !== null) {
        await keepWaitingChat(db, input, input.message.text, promisedAt);
        return { consumed: true, outcome: "no_match" };
      }
      const flow = isPriceQuestion(input.message.text) ? await findDefaultEntryFlow(db, input.accountId) : null;
      if (flow?.entry_node_id) {
        const nodes = await loadAllNodes(db, flow.id);
        const started = await startNewRun(db, flow, input, nodes, { silent: true });
        const run = started.flow_run_id ? await loadRun(db, started.flow_run_id) : null;
        if (run) return handleReplyForActiveRun(db, run, input.message, nodes);
      }
    }
    // A campaign word ("canasta") as the first message: the campaign's answer.
    if (input.message.kind === "text" && (await botOwnsConversation(db, input.conversationId))) {
      const seasonal = await seasonalReplyFor(db, input.accountId, input.conversationId, input.message.text);
      if (seasonal) {
        await engineSendText({
          accountId: input.accountId,
          userId: input.userId,
          conversationId: input.conversationId,
          contactId: input.contactId,
          text: seasonal.reply,
        });
        if (!seasonal.continues) return { consumed: true, outcome: "no_match" };
      }
    }
    // An order just placed and not attended yet: "buenas tardes" gets its
    // status, not the whole menu again.
    if (input.message.kind === "text" && isPlainGreeting(input.message.text)) {
      const status = await greetAfterRecentOrder(db, input);
      if (status) return status;
    }

    // "Rapidito" as the first message (or after a person took the chat):
    // straight to the catalog button, as if it was picked on the menu.
    if (input.message.kind === "text") {
      // "Plomero", "necesito un electricista": the home-service request.
      const service = await startAtServiceWord(db, input);
      if (service) return service;
      // A "click to WhatsApp" ad or "quiero ver juguetes": that line's answer.
      const line = await answerAdLine(db, input);
      if (line) return line;
      const shop = await startAtShopKeyword(db, input);
      if (shop) return shop;
    }

    // No active run → look for a flow whose entry trigger matches.
    const flow = await findEntryFlow(
      db,
      input.accountId,
      input.message,
      input.isFirstInboundMessage,
    );
    if (!flow || !flow.entry_node_id) {
      const afterHandoff = await replyAfterHandoff(db, input);
      if (afterHandoff) return afterHandoff;
      // "Quiero 2 panes y una leche" with no conversation open: start the
      // order with those lines instead of leaving it to the chat AI.
      const routed = await startOrderFromFirstMessage(db, input);
      if (routed) return routed;
      return { consumed: false, outcome: "no_match" };
    }
    // "Buenas, quisiera 2 panes y una leche" also matches the greeting
    // keyword — but it's an order, not a request for the menu.
    if (
      input.message.kind === "text" &&
      normalizeForMatch(input.message.text).split(" ").length > RESTART_MAX_WORDS + 1
    ) {
      const routed = await startOrderFromFirstMessage(db, input, true);
      if (routed) return routed;
    }
    const nodes = await loadAllNodes(db, flow.id);
    return startNewRun(db, flow, input, nodes);
  } catch (err) {
    console.error(
      "[flows] dispatchInboundToFlows threw:",
      err instanceof Error ? err.message : err,
    );
    return { consumed: false, outcome: "no_match" };
  }
}

// ============================================================
// Reply debouncing — see CollectInputNodeConfig.debounce_ms. A
// customer listing several items back-to-back ("1 leche", "1 queso",
// "10 panes" as separate messages) would otherwise get a stacked
// "Anotado ✅ ¿algo más?" bubble after each one; this coalesces them
// into a single reply once they pause.
//
// In-memory only — correct for this single-persistent-container
// deployment (EasyPanel, not serverless: a setTimeout scheduled during
// one request keeps running after the response is sent, for as long
// as the process itself stays up), but NOT durable across a restart.
// Worst case on a restart mid-debounce: the customer's already-
// captured item sits un-acknowledged until their next message
// re-triggers a reply — never lost, just delayed. Keyed by run.id, so
// unrelated conversations never contend.
// ============================================================
const pendingDebounces = new Map<string, ReturnType<typeof setTimeout>>();

function clearPendingDebounce(runId: string): void {
  const existing = pendingDebounces.get(runId);
  if (existing) {
    clearTimeout(existing);
    pendingDebounces.delete(runId);
  }
}

async function flushDebouncedAdvance(
  db: AdminClient,
  runId: string,
  expectedNodeKey: string,
  nextNodeKey: string,
  nodes: Map<string, FlowNodeRow>,
): Promise<void> {
  pendingDebounces.delete(runId);
  const { data, error } = await db
    .from("flow_runs")
    .select("*")
    .eq("id", runId)
    .maybeSingle();
  if (error || !data) return;
  const freshRun = data as FlowRunRow;
  // Something else already moved this run on while we were waiting —
  // a button tap raced ahead of the debounce window, the cron swept
  // it, etc. The delayed advance is stale; skip it rather than
  // re-entering a node the run has already left (or reviving an ended
  // run).
  if (freshRun.status !== "active" || freshRun.current_node_key !== expectedNodeKey) {
    return;
  }
  if (freshRun.reprompt_count !== 0) {
    await db.from("flow_runs").update({ reprompt_count: 0 }).eq("id", runId);
    freshRun.reprompt_count = 0;
  }
  const node = nodes.get(expectedNodeKey);
  if (node && (await clarifyCapturedBatch(db, freshRun, node))) return;
  await advanceFromNodeKey(db, freshRun, nextNodeKey, nodes);
}

function scheduleDebouncedAdvance(
  db: AdminClient,
  runId: string,
  expectedNodeKey: string,
  nextNodeKey: string,
  nodes: Map<string, FlowNodeRow>,
  delayMs: number,
): void {
  clearPendingDebounce(runId);
  const timer = setTimeout(() => {
    flushDebouncedAdvance(db, runId, expectedNodeKey, nextNodeKey, nodes).catch((err) => {
      console.error("[flows] debounced advance failed:", err);
    });
  }, delayMs);
  pendingDebounces.set(runId, timer);
}

// ============================================================
// AI clarification of captured order lines — see
// CollectInputNodeConfig.ai_clarify and flows/order-clarify.ts.
// ============================================================

/** Stashed in `vars.__pending_clarification` while the customer is
 *  answering the one question asked about their last batch of lines. */
interface PendingClarification {
  var_key: string;
  next_node_key: string;
  /** The batch as reviewed — the trailing lines of the order var. */
  lines: string[];
  question: string;
}

/** The node's text-capture config: collect_input's own, or a text_fallback. */
function captureConfigOf(
  node: FlowNodeRow,
): (DisambiguationConfig & { ai_clarify?: boolean }) | undefined {
  if (node.node_type === "collect_input") {
    return node.config as unknown as CollectInputNodeConfig;
  }
  return textFallbackOf(node);
}

/** Rewrite the order var's trailing `count` lines and its derived vars. */
function withReplacedLines(
  vars: Record<string, unknown>,
  varKey: string,
  count: number,
  lines: string[],
): Record<string, unknown> {
  const current = typeof vars[varKey] === "string" ? (vars[varKey] as string) : "";
  const updated = replaceTrailingLines(current, count, lines);
  return {
    ...vars,
    [varKey]: updated,
    [`${varKey}_numbered`]: numberLines(updated),
    [`${varKey}_last`]: lines.join(", "),
  };
}

/** AI questions about a vague product per order, at most (see clarifyCapturedBatch). */
const MAX_CLARIFY_QUESTIONS = 2;

/** The kinds of product whose models this run already showed ("cerradura"). */
function modelsShown(vars: Record<string, unknown>): string[] {
  return Array.isArray(vars.__models_shown) ? (vars.__models_shown as unknown[]).filter((x): x is string => typeof x === "string") : [];
}

/**
 * Run the just-captured batch past the AI before it's confirmed. Tidies
 * the lines in place; if one is too vague, sends ONE question and
 * returns true — the caller must then stay on this node instead of
 * advancing (the answer is handled in handleReplyForActiveRun). Returns
 * false (advance as usual) when clarification is off, there's nothing
 * to review, or the AI is unavailable.
 */
async function clarifyCapturedBatch(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<boolean> {
  const cfg = captureConfigOf(node);
  const lines = run.vars.__capture_batch_lines;
  if (
    !cfg?.ai_clarify ||
    !cfg.append ||
    run.vars.__capture_batch_var !== cfg.var_key ||
    !Array.isArray(lines) ||
    lines.length === 0
  ) {
    return false;
  }
  // The last messages, so "1 funda grande" right after "¿tiene Royal
  // Canin Kitten?" is read as that food's bag, not as a bag to buy.
  const recent = run.conversation_id
    ? (await recentMessages(db, run.conversation_id, (lines as string[]).join(" ")).catch(() => [])).map((m) => `${m.who}: ${m.text}`)
    : [];
  // The line written just before this batch: "para dormitorio" or "y con
  // instalación" completes it instead of becoming a product of its own.
  const listLines = String(run.vars[cfg.var_key] ?? "").split("\n").filter((l) => l.trim());
  const previousLine = listLines.length > lines.length ? listLines[listLines.length - lines.length - 1] : "";
  const review = await reviewOrderLines(db, run.account_id, run.conversation_id, lines as string[], recent, previousLine);
  if (!review) return false;
  // Alcohol by its brand ("50 Old Time", Nov 30): left out, and said once.
  if (review.liquor) {
    await sendEngineText(db, run, node.node_key, (await bizOf(db, run.account_id)).blockedProducts.reply, "alcohol_declined");
  }
  // Questions tire customers: two per order at most, the advisor sees the rest.
  const asked = typeof run.vars.__clarify_asked === "number" ? run.vars.__clarify_asked : 0;
  if (asked >= MAX_CLARIFY_QUESTIONS || (review.question && tiresCustomer(review.question))) review.question = null;
  // A question about a line the model also blanked out: keep the line
  // ("1 chapa" + "¿para dormitorio, baño…?" must not lose the chapa).
  if (review.question && review.lines.length === 0) {
    review.lines = lines as string[];
    review.search = (lines as string[]).map(() => "");
  }
  const previous = previousLine && review.previous && review.previous !== previousLine ? review.previous : null;
  if (previous) {
    // The model sometimes also repeats the completed line as a new one.
    const same = (l: string) => normalizeForMatch(l) === normalizeForMatch(previous);
    review.search = review.search.filter((_, i) => !same(review.lines[i]));
    review.lines = review.lines.filter((l) => !same(l));
  }
  // Nothing in the batch was a product ("voy a pasar viendo", "no gafas"):
  // take it out of the list and keep listening, without an "Anotado".
  if (review.lines.length === 0 && !previous) {
    const cleared = withReplacedLines(run.vars, cfg.var_key, lines.length, []);
    delete cleared.__capture_batch_var;
    delete cleared.__capture_batch_lines;
    const { error } = await db.from("flow_runs").update({ vars: cleared }).eq("id", run.id);
    if (error) return false;
    run.vars = cleared;
    // Nothing on the list yet: a fragment ("Quiero", the rest is on its
    // way) gets no reply, anything else is asked for the products —
    // never "Escríbame el *siguiente* producto" with none written down.
    const listEmpty = !String(cleared[cfg.var_key] ?? "").trim();
    if (review.liquor || (listEmpty && (lines as string[]).join(" ").trim().split(/\s+/).length <= 2)) return true;
    await sendEngineText(
      db,
      run,
      node.node_key,
      listEmpty
        ? "¿Qué producto necesita? 🙂"
        : (await bizOf(db, run.account_id)).texts.orderAck,
      "not_an_order_line",
    );
    return true;
  }

  let vars = previous
    ? withReplacedLines(run.vars, cfg.var_key, lines.length + 1, [previous, ...review.lines])
    : withReplacedLines(run.vars, cfg.var_key, lines.length, review.lines);
  if (!review.question && (await bizOf(db, run.account_id)).aiFeatures.modelOptions) {
    // Settled: a few real models of what has a choice to make.
    const { note, shown } = await modelOptionsNote(
      db,
      run.account_id,
      previous ? [previous, ...review.lines] : review.lines,
      previous ? [review.previousSearch, ...review.search] : review.search,
      modelsShown(run.vars),
    );
    if (note) {
      vars = {
        ...vars,
        [`${cfg.var_key}_cross_sell`]: `${note}${String(vars[`${cfg.var_key}_cross_sell`] ?? "")}`,
        __models_shown: [...modelsShown(run.vars), ...shown],
      };
    }
  }
  if (review.question) {
    vars = { ...vars, __clarify_asked: asked + 1 };
    const pending: PendingClarification = {
      var_key: cfg.var_key,
      next_node_key: cfg.next_node_key,
      lines: review.lines,
      question: review.question,
    };
    vars = { ...vars, __pending_clarification: pending };
    // The batch is now owned by the pending question.
    delete vars.__capture_batch_var;
    delete vars.__capture_batch_lines;
  }
  const { error } = await db.from("flow_runs").update({ vars }).eq("id", run.id);
  if (error) return false;
  run.vars = vars;

  if (!review.question) return false;
  await sendEngineText(db, run, node.node_key, review.question, "ai_clarify_question");
  return true;
}

// ============================================================
// List corrections (edit_list_var) and the duplicate check
// (check_duplicates_var) — both edit a newline-joined list var.
// ============================================================

/** Waiting for the new text of one line ("¿cómo debe quedar el 3?"). */
interface PendingLineEdit {
  list_var: string;
  index: number;
  next_node_key: string;
}

/** Waiting for the answer to a duplicate-product question. */
interface PendingListAnswer {
  list_var: string;
  lines: string[];
  question: string;
  /** Where to go once answered — the node that shows the list again. */
  return_node_key: string;
}

function listLines(vars: Record<string, unknown>, listVar: string): string[] {
  const raw = vars[listVar];
  return typeof raw === "string" ? raw.split("\n").map((l) => l.trim()).filter(Boolean) : [];
}

/** Persist a rewritten list (and its derived vars), then move on. */
async function saveListAndAdvance(
  db: AdminClient,
  run: FlowRunRow,
  nodes: Map<string, FlowNodeRow>,
  vars: Record<string, unknown>,
  listVar: string,
  lines: string[],
  nextNodeKey: string,
  extra: Record<string, unknown> = {},
): Promise<DispatchInboundResult> {
  const list = lines.join("\n");
  const updated = {
    ...vars,
    ...extra,
    [listVar]: list,
    [`${listVar}_numbered`]: numberLines(list),
  };
  await db.from("flow_runs").update({ vars: updated, reprompt_count: 0 }).eq("id", run.id);
  run.vars = updated;
  run.reprompt_count = 0;
  const outcome = await advanceFromNodeKey(db, run, nextNodeKey, nodes);
  return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
}

async function saveVars(
  db: AdminClient,
  run: FlowRunRow,
  vars: Record<string, unknown>,
): Promise<void> {
  await db.from("flow_runs").update({ vars }).eq("id", run.id);
  run.vars = vars;
}

/**
 * Handles a reply that belongs to list editing: a pending by-number
 * edit, a pending duplicate question, or a correction typed at a node
 * with `edit_list_var`. Returns null when the message isn't about list
 * editing (the caller continues as usual). A non-text reply simply
 * drops any pending edit state.
 */
async function handleListEditing(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  message: ParsedInbound,
  nodes: Map<string, FlowNodeRow>,
): Promise<DispatchInboundResult | null> {
  const stay: DispatchInboundResult = { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  const lineEdit = run.vars.__pending_line_edit as PendingLineEdit | undefined;
  const listAnswer = run.vars.__pending_list_answer as PendingListAnswer | undefined;
  const rest: Record<string, unknown> = { ...run.vars };
  delete rest.__pending_line_edit;
  delete rest.__pending_list_answer;

  if (message.kind !== "text" || !message.text.trim()) {
    if (lineEdit || listAnswer) await saveVars(db, run, rest);
    return null;
  }
  const text = message.text.trim();

  if (lineEdit) {
    const lines = listLines(rest, lineEdit.list_var);
    if (lineEdit.index < lines.length) {
      if (/^(borrar|quitar|eliminar|sacar)\b/i.test(text)) {
        lines.splice(lineEdit.index, 1);
      } else {
        lines[lineEdit.index] = text;
      }
    }
    return saveListAndAdvance(db, run, nodes, rest, lineEdit.list_var, lines, lineEdit.next_node_key);
  }

  if (listAnswer) {
    const edited = await editOrderList(db, run.account_id, run.conversation_id, {
      lines: listAnswer.lines,
      instruction: `Se le preguntó: "${listAnswer.question}". El cliente respondió: "${text}".`,
    });
    const lines = edited ?? listAnswer.lines;
    // Mark this version of the list as checked so confirming it again
    // moves on instead of asking about duplicates a second time.
    return saveListAndAdvance(db, run, nodes, rest, listAnswer.list_var, lines, listAnswer.return_node_key, {
      __dups_checked_for: lines.join("\n"),
    });
  }

  const cfg = captureConfigOf(node) as { edit_list_var?: string; next_node_key: string } | undefined;
  if (!cfg?.edit_list_var) return null;
  const lines = listLines(run.vars, cfg.edit_list_var);

  // A bare number → edit that line in a second step.
  const index = parseOptionNumber(text);
  if (index !== null) {
    if (index < 0 || index >= lines.length) {
      await sendEngineText(db, run, node.node_key, editOutOfRangeText(lines.length), "list_edit_out_of_range");
      return stay;
    }
    const pending: PendingLineEdit = {
      list_var: cfg.edit_list_var,
      index,
      next_node_key: cfg.next_node_key,
    };
    await saveVars(db, run, { ...run.vars, __pending_line_edit: pending });
    await sendEngineText(db, run, node.node_key, editLinePrompt(index + 1, lines[index]), "list_edit_line");
    return stay;
  }

  // "Está mal" says something is wrong, not what: show the numbered
  // list so they can point at the line — and let the team know.
  if (isListComplaint(text)) {
    await sendEngineText(
      db,
      run,
      node.node_key,
      `Disculpe 🙏 Esta es su lista:\n\n${numberLines(lines.join("\n"))}\n\nEscríbame el *número* del producto que está mal, o dígame qué cambio hago (ej. _quitar el 1_).`,
      "list_complaint",
    );
    await alertTeamOfTrouble(db, run, "list_complaint", text);
    return stay;
  }

  const edited = await editOrderList(db, run.account_id, run.conversation_id, {
    lines,
    instruction: text,
  });
  if (!edited) {
    // Not understood: a person takes it from here at once — the team is
    // alerted, the customer hears it ONCE, and the bot then keeps quiet
    // (Nov 29: "Disculpe la confusión" 15 times; "ya apague esa IA").
    const failures = (Number(run.vars.__edit_failures) || 0) + 1;
    await saveVars(db, run, { ...run.vars, __edit_failures: failures });
    await alertTeamOfTrouble(db, run, "edit_failed", text);
    if (failures === 1) {
      await sendEngineText(
        db,
        run,
        node.node_key,
        "Listo 🙂 Le paso esto a mi compañero para que lo revise con usted.",
        "list_edit_escalated",
      );
    }
    return stay;
  }
  if (run.vars.__edit_failures) {
    const reset = { ...run.vars };
    delete reset.__edit_failures;
    run.vars = reset;
  }
  return saveListAndAdvance(db, run, nodes, run.vars, cfg.edit_list_var, keepCatalogLines(lines, edited), cfg.next_node_key);
}

/**
 * The duplicate check behind a button's `check_duplicates_var`. Returns
 * true when a question was sent (the caller stays on this node). Each
 * version of the list is checked once, so a customer who confirms the
 * same list again moves on.
 */
async function askAboutDuplicates(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  listVar: string,
): Promise<boolean> {
  const lines = listLines(run.vars, listVar);
  const list = lines.join("\n");
  if (run.vars.__dups_checked_for === list) return false;
  const question = await findDuplicateQuestion(db, run.account_id, run.conversation_id, lines);
  const vars: Record<string, unknown> = { ...run.vars, __dups_checked_for: list };
  if (question) {
    const pending: PendingListAnswer = {
      list_var: listVar,
      lines,
      question,
      return_node_key: node.node_key,
    };
    vars.__pending_list_answer = pending;
  }
  await saveVars(db, run, vars);
  if (!question) return false;
  await sendEngineText(db, run, node.node_key, question, "duplicate_question");
  return true;
}

// ============================================================
// Order numbers, post-handoff follow-ups and replies — see
// OrderNumberConfig and HandoffNodeConfig.follow_up /
// after_handoff_reply.
// ============================================================

/** See NodeSideEffectsConfig. Best-effort; outcomes are logged on the run. */
async function runNodeSideEffects(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
): Promise<void> {
  const cfg = node.config as NodeSideEffectsConfig;

  if (cfg.woo && run.vars.order_id) {
    const result = await updateWooOrder(String(run.vars.order_id), {
      status: cfg.woo.status,
      note: cfg.woo.note ? interpolateVars(cfg.woo.note, run.vars) : undefined,
    }, (await bizOf(db, run.account_id)).woocommerceUrl);
    await logEvent(db, run.id, result.ok ? "node_entered" : "error", node.node_key, {
      reason: result.ok ? "woo_updated" : "woo_update_failed",
      woo: cfg.woo,
      detail: result.error ?? null,
    });
  }

  if (cfg.order_card_stage && typeof run.vars.__deal_id === "string") {
    const { data: deal } = await db
      .from("deals")
      .select("pipeline_id")
      .eq("id", run.vars.__deal_id)
      .maybeSingle();
    const pipelineId = (deal as { pipeline_id?: string } | null)?.pipeline_id;
    if (pipelineId) {
      const { data: stages } = await db
        .from("pipeline_stages")
        .select("id, name")
        .eq("pipeline_id", pipelineId);
      const target = ((stages ?? []) as { id: string; name: string }[]).find(
        (s) => orderStageKind(s.name) === cfg.order_card_stage,
      );
      if (target) {
        await db
          .from("deals")
          .update({ stage_id: target.id, updated_at: new Date().toISOString() })
          .eq("id", run.vars.__deal_id);
      }
    }
  }

  if (cfg.notify_team) {
    await notifyTeamInApp(db, run, node.node_key, {
      title: orderTitle(run, "Pedido"),
      body: interpolateVars(cfg.notify_team, run.vars),
    });
  }

  if (cfg.prefill_last_order) {
    await prefillLastOrder(db, run, node.node_key, cfg.prefill_last_order);
  }

  if (cfg.save_customer_profile && run.contact_id) {
    const key = cfg.save_customer_profile;
    const biz = await bizOf(db, run.account_id);
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(run.vars)) {
      if (k.startsWith(`${key}_`)) fields[k.slice(key.length + 1)] = v;
    }
    let typed = typeof run.vars[key] === "string" ? (run.vars[key] as string) : "";
    const typedAtStart = typed;
    const fromForm = ["nombre", "cedula", "correo"].some((k) => k in fields);
    // Customers keep ordering while they register ("necesito 6 paquetes",
    // "cucharas pequeñas"): what isn't name / ID / email goes to the
    // order list instead of being lost in the registration answer.
    const noted: string[] = [];
    const corrected: string[] = [];
    if (!fromForm && typed) {
      const all = typed.split("\n").map((l) => l.trim()).filter(Boolean);
      // Of the lines that look like a name, only the one taken as the
      // name stays ("Cucharas pequeñas" looks like one too).
      const chosenName = pickName(all);
      const keep = (l: string) =>
        isProfileLine(l) || (looksLikePersonName(l) && pickName([l]) === chosenName);
      let extras = all.filter((l) => !keep(l));
      if (extras.length) {
        typed = all.filter(keep).join("\n");
        run.vars = { ...run.vars, [key]: typed };
        // "Necesito 6 paquetes" right after "¿Tiene tortillas Mamá Fany?"
        // → "6 paquetes tortillas Mamá Fany".
        // "Solo 5 paquetes, perdón" fixes the line just written down.
        const offered = typeof run.vars.__offered_product === "string" ? run.vars.__offered_product : null;
        const pending: string[] = [];
        for (const l of extras) {
          const fix = quantityCorrection(l);
          const accepted = offered ? acceptOfferedProduct(stripOrderLeadIn(l), offered) : null;
          if (fix && noted.length) noted[noted.length - 1] = withQuantity(noted[noted.length - 1], fix);
          else if (fix && typeof run.vars[PROFILE_ORDER_VAR] === "string" && (run.vars[PROFILE_ORDER_VAR] as string).trim()) {
            const lines = (run.vars[PROFILE_ORDER_VAR] as string).split("\n");
            lines[lines.length - 1] = withQuantity(lines[lines.length - 1], fix);
            const list = lines.join("\n");
            run.vars = { ...run.vars, [PROFILE_ORDER_VAR]: list, [`${PROFILE_ORDER_VAR}_numbered`]: numberLines(list) };
            corrected.push(lines[lines.length - 1]);
          } else if (accepted) noted.push(accepted);
          else pending.push(l);
        }
        extras = pending;
        if (offered && noted.length) {
          const rest = { ...run.vars };
          delete rest.__offered_product;
          run.vars = rest;
        }
        if (extras.length && biz.aiFeatures.entryRouter) {
          const route = await classifyFirstMessage(db, run.account_id, run.conversation_id, extras.join("\n"));
          if (route?.intent === "order") noted.push(...route.lines.map((l) => l.trim()).filter(Boolean));
          // The customer kept typing while the AI read the products (often
          // the name and ID number): take those messages into this round
          // instead of overwriting them when saving.
          const { data: fresh } = await db.from("flow_runs").select("vars").eq("id", run.id).maybeSingle();
          const freshTyped = (fresh as { vars?: Record<string, unknown> } | null)?.vars?.[key];
          if (typeof freshTyped === "string" && freshTyped.startsWith(typedAtStart) && freshTyped.length > typedAtStart.length) {
            const arrived = freshTyped.slice(typedAtStart.length).split("\n").map((l) => l.trim()).filter(Boolean);
            typed = [typed, ...arrived].filter(Boolean).join("\n");
            run.vars = { ...run.vars, [key]: typed };
          }
        }
        if (noted.length) {
          const listVar = PROFILE_ORDER_VAR;
          const existing = typeof run.vars[listVar] === "string" ? (run.vars[listVar] as string).trim() : "";
          const list = [existing, ...noted].filter(Boolean).join("\n");
          run.vars = { ...run.vars, [listVar]: list, [`${listVar}_numbered`]: numberLines(list), [`${listVar}_last`]: noted.at(-1) };
        }
      }
    }
    const refused = !fromForm && isRefusal(typed);
    // Only that ("te mando los fatos" + "Datos"), no name or number yet.
    const typedLines = typedAtStart.split("\n").map((l) => l.trim()).filter(Boolean);
    const aboutToSend = !fromForm && typedLines.some(isAboutToSendData) &&
      typedLines.filter((l) => !isAboutToSendData(l)).every((l) => !/\d/.test(l) && l.split(/\s+/).length === 1);
    const emailRequired = !cfg.profile_email_optional;
    let parsed = parseCustomerProfile(fromForm ? { fields } : { text: typed }, biz.phoneCountryCode, emailRequired);
    // A foreign number (a tourist; Wilson wrote from the US) has no
    // Ecuadorian cédula: the full name is enough, and a passport number
    // is kept if they give one.
    const foreign = !fromForm && !refused && (await isForeignContact(db, run.contact_id, biz));
    if (foreign && !parsed.ok) {
      const name = pickName(typed.split("\n"));
      if (name.split(" ").filter((w) => w.length > 1).length >= 2) {
        const email = typed.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0]?.toLowerCase() ?? "";
        const passport = parsed.problem === "id" ? parsed.bad : (typed.match(/\b[A-Za-z]{0,3}\d{5,12}\b/)?.[0] ?? "");
        parsed = { ok: true, profile: { name, idNumber: passport ? passport.toUpperCase() : FOREIGN_NO_ID, email } };
      }
    }
    let vars: Record<string, unknown>;
    // "Consumidor final" isn't a profile when the node asks for real data.
    const finalNotAllowed = !!cfg.profile_required && parsed.ok && parsed.profile.idNumber === FINAL_CONSUMER;
    if (refused) {
      vars = { ...run.vars, profile_ok: "", profile_refused: "si", profile_problem: "" };
    } else if (finalNotAllowed) {
      vars = { ...run.vars, profile_ok: "", profile_problem: emailRequired ? PROFILE_REQUIRED_TEXT : PROFILE_REQUIRED_TEXT_NO_EMAIL };
    } else if (parsed.ok) {
      try {
        await saveCustomerProfile(db, {
          accountId: run.account_id,
          userId: run.user_id,
          contactId: run.contact_id,
          idFieldName: biz.idNumberFieldName,
          profile: parsed.profile,
        });
      } catch (err) {
        // Not kept for next time, but this order still carries the data.
        console.error("[flows] saving the customer profile failed:", err);
      }
      vars = { ...run.vars, ...profileVars(parsed.profile, run.vars), profile_ok: "si", profile_problem: "" };
    } else {
      // "Te mando los datos" (Nov 12): they're coming — wait, don't scold.
      const problem = aboutToSend
        ? "Claro 🙂 Aquí lo espero."
        : foreign ? FOREIGN_PROFILE_PROBLEM : profileProblemText(parsed, emailRequired);
      // Nothing new for the registration and nothing written down ("voy a
      // pasar viendo", "no gafas"): don't repeat the same reminder.
      const repeated = !noted.length && !corrected.length && problem === run.vars.__profile_last_problem;
      vars = {
        ...run.vars,
        profile_ok: "",
        __profile_last_problem: problem,
        profile_problem: noted.length || corrected.length
          ? `${noted.length ? `Anotado ✅ ${noted.join(", ")}` : `Corregido ✅ ${corrected.join(", ")}`}\n\nPara continuar con su pedido, ${problem
              .replace(/^Gracias 🙂 Me falta/, "me falta")
              .replace(/^No recibí sus datos 🤔 Escríbame/, "escríbame")}`
          : repeated
            ? ""
            : problem,
      };
    }
    // Someone should help: three tries with data that still isn't
    // complete, or six rounds in all.
    const triedData = typed !== String(run.vars.__profile_kept ?? "") && !aboutToSend;
    const attempts = parsed.ok || refused ? 0 : (Number(run.vars.__profile_attempts) || 0) + (triedData ? 1 : 0);
    const rounds = parsed.ok || refused ? 0 : (Number(run.vars.__profile_rounds) || 0) + (aboutToSend ? 0 : 1);
    vars.__profile_attempts = attempts;
    vars.__profile_rounds = rounds;
    vars.__profile_kept = typed;
    // Two answers that still aren't the data, with a list ready: asking a
    // third time is the bot being rigid. The list goes to the team and the
    // data stays a favor ("cuando pueda").
    // Half the data (the name first, then the ID number) or a mistyped ID
    // number is someone answering: they get one more turn.
    const partial = !parsed.ok && (parsed.problem === "id" || parsed.missing.length < (emailRequired ? 3 : 2));
    const handOver = !parsed.ok && !refused && rounds >= (partial ? 2 : 1) && !run.vars.__list_handed_over && runHoldsList(run);
    if (handOver) vars.profile_problem = listHandedOverText(biz, foreign);
    // Typed data that isn't complete stays, so the next message adds to
    // it (minus a wrong ID number, to be typed again); otherwise the raw
    // answers go — kept on the contact when valid, and never mistaken
    // for an order list (the "su lista quedó guardada" reminder reads
    // *_numbered).
    if (parsed.ok && !fromForm) {
      // Registered: anything else that came in this round (written while
      // the AI was busy) is part of the order, not lost.
      const chosen = parsed.profile.name;
      const leftovers = typed
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !isProfileLine(l) && !(looksLikePersonName(l) && pickName([l]) === chosen));
      const route = leftovers.length && biz.aiFeatures.entryRouter
        ? await classifyFirstMessage(db, run.account_id, run.conversation_id, leftovers.join("\n"))
        : null;
      const items = route?.intent === "order" ? route.lines.map((l) => l.trim()).filter(Boolean) : [];
      if (items.length) {
        const existing = typeof vars[PROFILE_ORDER_VAR] === "string" ? (vars[PROFILE_ORDER_VAR] as string).trim() : "";
        const list = [existing, ...items].filter(Boolean).join("\n");
        vars[PROFILE_ORDER_VAR] = list;
        vars[`${PROFILE_ORDER_VAR}_numbered`] = numberLines(list);
      }
    }
    if (!parsed.ok && !fromForm && !refused) {
      vars[key] = parsed.problem === "id" ? typed.replace(/\d[\d .-]{8,20}\d/g, " ").trim() : typed;
    } else {
      delete vars[key];
    }
    for (const k of Object.keys(fields)) delete vars[`${key}_${k}`];
    await saveVars(db, run, vars);
    await logEvent(db, run.id, "node_entered", node.node_key, {
      reason: refused ? "customer_profile_refused" : parsed.ok ? "customer_profile_saved" : "customer_profile_invalid",
      problem: refused || parsed.ok ? null : parsed.problem,
      ...(noted.length ? { noted_order_lines: noted } : {}),
    });
    if (handOver) await handOverUnregisteredList(db, run, node.node_key, { tellCustomer: false });
    else if (attempts >= 3 || rounds >= 6) await alertTeamOfTrouble(db, run, "registration_stuck", typed.split("\n").at(-1) ?? "");
  }

  if (cfg.catalog_link && run.contact_id && run.conversation_id) {
    const link = await catalogLink(db, run.account_id, run.contact_id, run.conversation_id);
    await saveVars(db, run, { ...run.vars, catalog_link: link });
  }

  if (cfg.list_total) {
    const list = typeof run.vars[cfg.list_total] === "string" ? (run.vars[cfg.list_total] as string) : "";
    await saveVars(db, run, { ...run.vars, order_total_line: totalLine(list) });
  }

  if (cfg.order_history_reply && run.contact_id) {
    await sendEngineText(db, run, node.node_key, await orderHistoryText(db, run), "order_history_reply");
  }

  if (cfg.call_request && run.contact_id && run.conversation_id) {
    await requestCallBack(
      db,
      { accountId: run.account_id, userId: run.user_id, contactId: run.contact_id, conversationId: run.conversation_id, message: { kind: "text", text: "", meta_message_id: "" } },
      run,
    );
  }

  if (cfg.order_status_reply && run.contact_id) {
    const status = await orderStatusText(db, run.account_id, run.contact_id);
    await sendEngineText(db, run, node.node_key, status.text, "order_status_reply");
  }
}

/** See NodeSideEffectsConfig.prefill_last_order. */
async function prefillLastOrder(
  db: AdminClient,
  run: FlowRunRow,
  nodeKey: string,
  listVar: string,
): Promise<void> {
  // The var name goes into a PostgREST JSON filter — keep it a plain key.
  if (!run.contact_id || !/^\w+$/.test(listVar)) return;
  const { data } = await db
    .from("flow_runs")
    .select("id, vars")
    .eq("account_id", run.account_id)
    .eq("contact_id", run.contact_id)
    .eq("flow_id", run.flow_id)
    .eq("status", "handed_off")
    .neq("id", run.id)
    .not(`vars->>${listVar}`, "is", null)
    .order("started_at", { ascending: false })
    .limit(1);
  const previous = ((data ?? []) as { id: string; vars: Record<string, unknown> }[])[0];
  const list = typeof previous?.vars[listVar] === "string"
    ? (previous.vars[listVar] as string).trim()
    : "";
  if (!list) {
    await logEvent(db, run.id, "node_entered", nodeKey, { reason: "no_previous_order" });
    return;
  }
  await saveVars(db, run, {
    ...run.vars,
    [listVar]: list,
    [`${listVar}_numbered`]: numberLines(list),
    __repeated_from_run: previous.id,
  });
  await logEvent(db, run.id, "node_entered", nodeKey, {
    reason: "prefilled_last_order",
    from_run: previous.id,
  });
}

const ORDER_STATUS_LOOKBACK_MS = 30 * 86_400_000;

/**
 * What to tell a customer asking where their order is: the status reply
 * for their latest card on the order board (last 30 days), or the "no
 * recent order" text. `found` says whether there was a card.
 */
async function orderStatusText(
  db: AdminClient,
  accountId: string,
  contactId: string,
): Promise<{ found: boolean; text: string }> {
  const biz = await bizOf(db, accountId);
  const board = await findOrderPipeline(db, accountId);
  if (board) {
    const { data } = await db
      .from("deals")
      .select("title, stage_id")
      .eq("account_id", accountId)
      .eq("pipeline_id", board.pipelineId)
      .eq("contact_id", contactId)
      .gte("created_at", new Date(Date.now() - ORDER_STATUS_LOOKBACK_MS).toISOString())
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    const deal = data as { title: string; stage_id: string } | null;
    if (deal) {
      const { data: stage } = await db
        .from("pipeline_stages")
        .select("name")
        .eq("id", deal.stage_id)
        .maybeSingle();
      const kind = orderStageKind((stage as { name?: string } | null)?.name ?? "");
      return { found: true, text: statusReply(kind, orderRefFromTitle(deal.title), biz) };
    }
  }
  return { found: false, text: renderText(biz.orderBoard.statusReplies.none, {}) };
}

/**
 * A customer asking in their own words where their order is. Answered
 * from the board when they have a recent order. With no order: answered
 * with the "no recent order" text only when no bot conversation is in
 * progress — a run mid-way (e.g. a web order waiting for this very
 * message) handles the message itself.
 */
async function answerOrderStatusQuestion(
  db: AdminClient,
  input: DispatchInboundInput,
): Promise<DispatchInboundResult | null> {
  if (await isDuplicateInbound(db, input.accountId, input.contactId, input.message.meta_message_id)) {
    return null;
  }
  const status = await orderStatusText(db, input.accountId, input.contactId);
  const activeRun = await loadActiveRunForContact(db, input.accountId, input.contactId);
  if (activeRun) {
    const node = activeRun.current_node_key
      ? await loadNode(db, activeRun.flow_id, activeRun.current_node_key)
      : null;
    // A run asking for typed input (a complaint, billing data, a web
    // order waiting for this message…) owns the reply: "el pedido llegó
    // incompleto" there is a complaint, not a status question.
    if (!status.found || node?.node_type === "collect_input") return null;
  }
  // Asking again and nobody from the team wrote since the last answer:
  // the same automatic reply would only make them wait more.
  if (status.found && input.message.kind === "text") {
    const { data } = await db
      .from("flow_runs")
      .select("*")
      .eq("account_id", input.accountId)
      .eq("contact_id", input.contactId)
      .eq("status", "handed_off")
      .order("ended_at", { ascending: false })
      .limit(1);
    const order = ((data as FlowRunRow[] | null) ?? [])[0];
    if (order) {
      const askedAt = typeof order.vars.__status_asked_at === "string" ? order.vars.__status_asked_at : null;
      if (askedAt && Date.now() - Date.parse(askedAt) < 2 * 3_600_000) {
        const { data: replies } = await db
          .from("messages")
          .select("id")
          .eq("conversation_id", input.conversationId)
          .eq("sender_type", "agent")
          .gt("created_at", askedAt)
          .limit(1);
        if ((replies ?? []).length === 0) {
          await alertCustomerWaiting(db, order, input, input.message.text);
          return { consumed: true, flow_run_id: order.id, outcome: "no_match" };
        }
      }
      await saveVars(db, order, { ...order.vars, __status_asked_at: new Date().toISOString() });
    }
  }
  try {
    await engineSendText({
      accountId: input.accountId,
      userId: input.userId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      text: status.text,
    });
  } catch (err) {
    console.error("[flows] order status reply failed:", err);
    return null;
  }
  return { consumed: true, flow_run_id: activeRun?.id, outcome: "no_match" };
}

async function assignServiceNumber(db: AdminClient, run: FlowRunRow): Promise<void> {
  if (run.vars.service_number) return;
  await saveVars(db, run, {
    ...run.vars,
    service_number: await nextRunNumber(db, run.account_id, "service_number", "S-"),
  });
}

/**
 * The next free order / service number ("0012", "S-0003"): after the
 * highest one in use, so deleting some (test orders, say) never makes a
 * number come round twice. Not a DB sequence: two orders confirmed in
 * the same instant could share one — rare at this volume, and it's a
 * human reference, never a key.
 */
async function nextRunNumber(db: AdminClient, accountId: string, varKey: string, prefix = ""): Promise<string> {
  // Only numbers with this prefix: a web form's "SW-0007" kept as the
  // service number doesn't move the bot's own "S-" count.
  const own = `${prefix}%`;
  const used = db.from("flow_runs").select("id", { count: "exact", head: true }).eq("account_id", accountId);
  const [{ count }, { data: top }] = await Promise.all([
    used.not(`vars->>${varKey}`, "is", null).like(`vars->>${varKey}`, own),
    db
      .from("flow_runs")
      .select(`n:vars->>${varKey}`)
      .eq("account_id", accountId)
      .not(`vars->>${varKey}`, "is", null)
      .like(`vars->>${varKey}`, own)
      .order(`vars->>${varKey}`, { ascending: false })
      .limit(20),
  ]);
  const highest = Math.max(
    0,
    ...((top ?? []) as unknown as { n: string | null }[]).map((r) => Number(String(r.n ?? "").replace(/\D/g, "")) || 0),
  );
  let next = Math.max((count ?? 0) + 1, highest + 1);
  // Past 9999 the text order above isn't numeric: make sure it's free.
  for (let i = 0; i < 50; i++) {
    const candidate = `${prefix}${String(next).padStart(4, "0")}`;
    const { count: taken } = await db
      .from("flow_runs")
      .select("id", { count: "exact", head: true })
      .eq("account_id", accountId)
      .eq(`vars->>${varKey}`, candidate);
    if (!taken) return candidate;
    next += 1;
  }
  return `${prefix}${String(next).padStart(4, "0")}`;
}

async function assignOrderNumber(db: AdminClient, run: FlowRunRow): Promise<void> {
  if (run.vars.order_number) return;
  await saveVars(db, run, {
    ...run.vars,
    order_number: await nextRunNumber(db, run.account_id, "order_number"),
  });
}

/** WhatsApp-template alert to staff numbers, with the customer's phone
 *  (staff act from their own phones, often before the customer reaches
 *  them, so a name alone isn't enough to get back to them). Each send
 *  is logged with its message id, so a failure Meta reports later (see
 *  recordDeliveryFailure) lands on this run instead of only in logs. */
async function alertStaff(
  db: AdminClient,
  run: FlowRunRow,
  nodeKey: string | null,
  summary: string,
): Promise<NotifyStaffResult> {
  const contactNameVar = run.vars.contact_name;
  const { data: contactRow } = await db
    .from("contacts")
    .select("phone")
    .eq("id", run.contact_id!)
    .maybeSingle();
  const cc = (await bizOf(db, run.account_id)).phoneCountryCode;
  const phone = localPhone((contactRow as { phone?: string } | null)?.phone ?? "", cc);
  const result = await notifyStaffOfHandoff(db, {
    accountId: run.account_id,
    contactName: typeof contactNameVar === "string" ? contactNameVar.trim() : "",
    summary: phone ? `📞 ${phone}\n${summary}` : summary,
    conversationId: run.conversation_id,
  });
  for (const s of result.sent) {
    await logEvent(db, run.id, "message_sent", nodeKey, {
      reason: "staff_alert",
      to: localPhone(s.phone, cc),
      whatsapp_message_id: s.messageId,
    });
  }
  if (result.failed.length > 0 || result.skipped.length > 0) {
    await logEvent(db, run.id, "error", nodeKey, {
      reason: result.failed.length > 0 ? "staff_notify_failed" : "staff_not_on_shift",
      failed: result.failed,
      not_on_shift: result.skipped.map((p) => localPhone(p, cc)),
    });
  }
  return result;
}

/** "Pedido N° 0015 — Juan" / "Pedido web N° 45637 — Diego" for the board. */
function orderCardTitle(run: FlowRunRow): string {
  const name =
    typeof run.vars.contact_name === "string" && run.vars.contact_name.trim()
      ? ` — ${run.vars.contact_name.trim()}`
      : "";
  if (run.vars.service_number) return `Servicio N° ${run.vars.service_number}${name}`;
  // A bakery order (cake, party snacks): "Encargo" tells it apart on the board.
  if (run.vars.order_number && run.vars.pst_detalle) return `Encargo N° ${run.vars.order_number}${name}`;
  if (run.vars.order_number) return `Pedido N° ${run.vars.order_number}${name}`;
  if (run.vars.order_id) return `Pedido web N° ${run.vars.order_id}${name}`;
  return `Pedido${name}`;
}

function orderTitle(run: FlowRunRow, fallback: string): string {
  const name =
    typeof run.vars.contact_name === "string" && run.vars.contact_name.trim()
      ? ` — ${run.vars.contact_name.trim()}`
      : "";
  if (run.vars.service_number) return `🔧 Servicio N° ${run.vars.service_number}${name}`;
  if (run.vars.order_number) return `🧾 Pedido N° ${run.vars.order_number}${name}`;
  if (run.vars.order_id) return `🛒 Pedido web N° ${run.vars.order_id}${name}`;
  return `${fallback}${name}`;
}

/** One in-app notification per account member (plus extra user ids). */
async function notifyTeamInApp(
  db: AdminClient,
  run: FlowRunRow,
  nodeKey: string | null,
  args: { title: string; body: string; extraUserIds?: string[] },
): Promise<void> {
  try {
    const error = await notifyAccountInApp(db, {
      accountId: run.account_id,
      conversationId: run.conversation_id,
      contactId: run.contact_id,
      title: args.title,
      body: args.body,
      extraUserIds: args.extraUserIds,
    });
    if (error) {
      await logEvent(db, run.id, "error", nodeKey, {
        reason: "in_app_notify_failed",
        detail: error,
      });
    }
  } catch (err) {
    await logEvent(db, run.id, "error", nodeKey, {
      reason: "in_app_notify_threw",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

interface FollowUpState extends HandoffFollowUpConfig {
  asked: number;
  reminded: number;
  done: boolean;
  /** The handoff note, repeated in staff reminders. */
  summary: string;
}

const FOLLOW_UP_YES_PREFIX = "followup_yes:";
const FOLLOW_UP_NO_PREFIX = "followup_no:";
const pendingFollowUps = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleFollowUp(db: AdminClient, runId: string, minutes: number): void {
  const existing = pendingFollowUps.get(runId);
  if (existing) clearTimeout(existing);
  if (!minutes || minutes <= 0) return;
  const timer = setTimeout(() => {
    pendingFollowUps.delete(runId);
    runFollowUp(db, runId).catch((err) => console.error("[flows] follow-up failed:", err));
  }, minutes * 60_000);
  pendingFollowUps.set(runId, timer);
}

async function loadRun(db: AdminClient, runId: string): Promise<FlowRunRow | null> {
  const { data } = await db.from("flow_runs").select("*").eq("id", runId).maybeSingle();
  return (data as FlowRunRow | null) ?? null;
}

/**
 * True once someone is evidently handling it: the conversation was
 * closed, or staff replied from the inbox after the handoff.
 */
async function humanHasTakenOver(db: AdminClient, run: FlowRunRow): Promise<boolean> {
  if (!run.conversation_id) return true;
  const { data: conv } = await db
    .from("conversations")
    .select("status")
    .eq("id", run.conversation_id)
    .maybeSingle();
  if ((conv as { status?: string } | null)?.status === "closed") return true;
  const { count } = await db
    .from("messages")
    .select("id", { count: "exact", head: true })
    .eq("conversation_id", run.conversation_id)
    .eq("sender_type", "agent")
    .neq("status", "failed")
    .gt("created_at", run.ended_at ?? run.started_at);
  return (count ?? 0) > 0;
}

async function remindStaff(db: AdminClient, run: FlowRunRow, state: FollowUpState): Promise<void> {
  state.reminded += 1;
  const order = run.vars.order_number ? `Pedido N° ${run.vars.order_number} · ` : "";
  const text = `⚠️ RECORDATORIO ${state.reminded}/${state.max}: sigue sin atender · ${order}${state.summary}`;
  await alertStaff(db, run, null, text).catch((err) =>
    console.error("[flows] staff reminder failed:", err),
  );
  await notifyTeamInApp(db, run, null, {
    title: `⚠️ ${orderTitle(run, "Pedido")} sigue sin atender`,
    body: text,
  });
}

async function runFollowUp(db: AdminClient, runId: string): Promise<void> {
  const run = await loadRun(db, runId);
  const state = run?.vars.__follow_up as FollowUpState | undefined;
  if (!run || !state || state.done) return;
  // Opening hours only; out of hours the customer already has the
  // "we'll attend you when we open" note.
  if (!isWithinBusinessHours(await bizOf(db, run.account_id)) || (await humanHasTakenOver(db, run))) return;

  // An empty question: staff reminders only — asking the customer "¿ya le
  // respondieron?" feels like an answering machine.
  const askCustomer = Boolean(state.question?.trim());
  if (askCustomer && state.asked < state.max) {
    state.asked += 1;
    try {
      await engineSendInteractiveButtons({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id!,
        contactId: run.contact_id!,
        bodyText: interpolateVars(state.question, run.vars),
        buttons: [
          { id: `${FOLLOW_UP_YES_PREFIX}${run.id}`, title: "✅ Sí" },
          { id: `${FOLLOW_UP_NO_PREFIX}${run.id}`, title: "⏳ Aún no" },
        ],
      });
    } catch (err) {
      console.error("[flows] follow-up question failed:", err);
    }
  }
  if (state.reminded < state.max) await remindStaff(db, run, state);
  await saveVars(db, run, { ...run.vars, __follow_up: state });
  if (askCustomer ? state.asked < state.max : state.reminded < state.max) scheduleFollowUp(db, run.id, state.every_minutes);
}

/** Handles a tap on a follow-up question; null if it isn't one. */
async function handleFollowUpReply(
  db: AdminClient,
  input: DispatchInboundInput,
  replyId: string,
): Promise<DispatchInboundResult | null> {
  const yes = replyId.startsWith(FOLLOW_UP_YES_PREFIX);
  if (!yes && !replyId.startsWith(FOLLOW_UP_NO_PREFIX)) return null;
  const runId = replyId.slice((yes ? FOLLOW_UP_YES_PREFIX : FOLLOW_UP_NO_PREFIX).length);
  const run = await loadRun(db, runId);
  if (!run || run.account_id !== input.accountId || run.contact_id !== input.contactId) {
    return { consumed: true, outcome: "no_match" };
  }
  const state = run.vars.__follow_up as FollowUpState | undefined;
  if (!state) return { consumed: true, outcome: "no_match" };

  if (yes) {
    state.done = true;
    const timer = pendingFollowUps.get(run.id);
    if (timer) clearTimeout(timer);
    pendingFollowUps.delete(run.id);
    await saveVars(db, run, { ...run.vars, __follow_up: state });
    await sendEngineText(db, run, null, (await bizOf(db, run.account_id)).texts.followUpYes, "follow_up_yes");
  } else {
    if (state.reminded < state.max) await remindStaff(db, run, state);
    await saveVars(db, run, { ...run.vars, __follow_up: state });
    await sendEngineText(db, run, null, (await bizOf(db, run.account_id)).texts.followUpNo, "follow_up_no");
  }
  return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
}

/**
 * A tap on the satisfaction survey sent when an order card reaches
 * "Entregado" (see lib/pipelines/order-stages.ts): the rating is added
 * to the card's notes, the customer is thanked, and a bad rating
 * alerts the whole team in the CRM. Null if it isn't a survey tap.
 */
async function handleCsatReply(
  db: AdminClient,
  input: DispatchInboundInput,
  replyId: string,
): Promise<DispatchInboundResult | null> {
  const parsed = parseCsatReplyId(replyId);
  if (!parsed) return null;
  const { data } = await db
    .from("deals")
    .select("id, title, notes, account_id")
    .eq("id", parsed.dealId)
    .maybeSingle();
  const deal = data as { id: string; title: string; notes: string | null; account_id: string } | null;
  if (!deal || deal.account_id !== input.accountId) return { consumed: true, outcome: "no_match" };

  const label = parsed.key === "excelente" ? "⭐ Excelente" : parsed.key === "bien" ? "👍 Bien" : "👎 Mal";
  await db
    .from("deals")
    .update({ notes: `${deal.notes ?? ""}\n\nCalificación del cliente: ${label}`.trim() })
    .eq("id", deal.id);
  try {
    await engineSendText({
      accountId: input.accountId,
      userId: input.userId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      text: csatThanks(parsed.key, await bizOf(db, input.accountId)),
    });
  } catch (err) {
    console.error("[flows] csat thanks failed:", err);
  }
  if (parsed.key === "mal") {
    await notifyAccountInApp(db, {
      accountId: input.accountId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      title: `👎 Cliente insatisfecho — ${deal.title}`,
      body: "Calificó la atención como mala. Escríbale para saber qué pasó.",
    });
  }
  return { consumed: true, outcome: "no_match" };
}

const AFTER_HANDOFF_WINDOW_MS = 12 * 3_600_000;
const AFTER_HANDOFF_MIN_GAP_MS = 30 * 60_000;

/**
 * A customer writing again after their order was handed off used to
 * get silence (the conversation is a human's now, so the AI stays
 * quiet). Until staff actually reply, answer with the handoff node's
 * `after_handoff_reply` — at most every 30 minutes, for 12 hours.
 */
/**
 * The customer is waiting on the team after their order: urgent alert
 * (WhatsApp to staff on shift + CRM), at most once every 10 minutes per
 * order, and the customer told it was escalated.
 */
async function alertCustomerWaiting(
  db: AdminClient,
  run: FlowRunRow,
  input: DispatchInboundInput,
  said: string,
): Promise<void> {
  const now = Date.now();
  const ref = run.vars.order_number ? `N° ${run.vars.order_number}` : run.vars.order_id ? `N° ${run.vars.order_id}` : "";
  const lastAlert = typeof run.vars.__waiting_alert_at === "string" ? new Date(run.vars.__waiting_alert_at).getTime() : 0;
  if (now - lastAlert > 10 * 60_000) {
    await saveVars(db, run, { ...run.vars, __waiting_alert_at: new Date(now).toISOString() });
    const { data: contact } = await db.from("contacts").select("name, phone").eq("id", input.contactId).maybeSingle();
    const c = contact as { name?: string | null; phone?: string | null } | null;
    const biz = await bizOf(db, input.accountId);
    const phone = c?.phone ? localPhone(c.phone.replace(/^\+/, ""), biz.phoneCountryCode) : "";
    const quote = said.trim().slice(0, 160);
    await notifyTeamInApp(db, run, null, {
      title: `🚨 ${orderTitle(run, "Cliente")} SIGUE ESPERANDO`,
      body: `El cliente dice: "${quote}". Escríbale ya${ref ? ` (pedido ${ref})` : ""}.`,
    });
    await notifyStaffOfHandoff(db, {
      accountId: input.accountId,
      contactName: c?.name?.trim() || "Cliente",
      summary: `🚨 CLIENTE ESPERANDO RESPUESTA${ref ? ` · pedido ${ref}` : ""}${phone ? ` · ${phone}` : ""}\n"${quote}"`,
      conversationId: input.conversationId,
    }).catch(() => null);
  }
  // "Veci" and "Vecinooo" a second apart: one apology, not two.
  const lastReply = typeof run.vars.__waiting_reply_at === "string" ? new Date(run.vars.__waiting_reply_at).getTime() : 0;
  if (now - lastReply < 2 * 60_000) return;
  const latest = (await loadRun(db, run.id)) ?? run;
  await saveVars(db, latest, { ...latest.vars, __waiting_reply_at: new Date(now).toISOString() });
  await sendEngineText(db, run, null, STILL_WAITING_TEXT, "waiting_complaint");
}

/** "En efectivo", "por transferencia", "con tarjeta" (a short message): how the customer will pay, or null. */
export function paymentChoiceOf(text: string): string | null {
  const said = normalizeForMatch(text);
  if (!said || said.split(" ").length > 6 || looksLikeQuestion(text)) return null;
  if (/\befectivo\b/.test(said)) return "en efectivo";
  if (/\btransfer/.test(said)) return "por transferencia";
  if (/\b(deuna|de una app)\b/.test(said)) return "con DeUna";
  if (/\btarjeta\b/.test(said)) return "con tarjeta";
  return null;
}

/**
 * The catalog button with `withLink` as its text, or `lead` as plain
 * text when the CRM has no public address (or the send fails).
 */
async function sendCatalogButton(
  db: AdminClient,
  run: FlowRunRow,
  nodeKey: string,
  lead: string,
  withLink: string,
  reason: string,
): Promise<void> {
  // The picker's name and button come from Mi negocio ("{catalogo}" in the texts).
  const biz = await bizOf(db, run.account_id);
  lead = lead.replaceAll("{catalogo}", `*${biz.shopName}*`);
  withLink = withLink.replaceAll("{catalogo}", `*${biz.shopName}*`);
  // The customer already has that button: just the answer, no second advert.
  if (await catalogButtonShownLately(db, run, biz)) {
    await sendEngineText(db, run, nodeKey, lead, reason);
    return;
  }
  const link = run.contact_id && run.conversation_id
    ? await catalogLink(db, run.account_id, run.contact_id, run.conversation_id)
    : "";
  if (link) {
    await saveVars(db, run, { ...run.vars, __catalog_button_at: new Date().toISOString() });
    try {
      const headerImageUrl = await catalogHeaderImage(db, run.flow_id);
      const { whatsapp_message_id } = await engineSendCtaUrl({
        accountId: run.account_id,
        userId: run.user_id,
        conversationId: run.conversation_id!,
        contactId: run.contact_id!,
        bodyText: withLink,
        buttonText: biz.shopButton,
        url: link,
        headerImageUrl,
      });
      await logEvent(db, run.id, "message_sent", nodeKey, { reason, whatsapp_message_id });
      return;
    } catch (err) {
      await logEvent(db, run.id, "error", nodeKey, { reason: `${reason}_cta_failed`, detail: err instanceof Error ? err.message : String(err) });
    }
  }
  await sendEngineText(db, run, nodeKey, lead, reason);
}

/** The catalog button reached this chat in the last day. */
async function catalogButtonShownLately(db: AdminClient, run: FlowRunRow, biz: BusinessSettings): Promise<boolean> {
  const word = normalizeForMatch(biz.shopName);
  if (!run.conversation_id || !word) return false;
  const { data } = await db
    .from("messages")
    .select("content_text")
    .eq("conversation_id", run.conversation_id)
    .eq("sender_type", "bot")
    .eq("content_type", "interactive")
    .neq("status", "failed")
    .gte("created_at", new Date(Date.now() - 24 * 3_600_000).toISOString())
    .limit(100);
  return ((data as { content_text: string | null }[] | null) ?? []).some((m) => normalizeForMatch(m.content_text ?? "").includes(word));
}

/** The picture the flow's own catalog button carries (a send_cta_url node with catalog_link), if any. */
async function catalogHeaderImage(db: AdminClient, flowId: string): Promise<string | undefined> {
  const { data } = await db.from("flow_nodes").select("config").eq("flow_id", flowId).eq("node_type", "send_cta_url");
  for (const row of (data as { config: { catalog_link?: boolean; header_image_url?: string } }[] | null) ?? []) {
    if (row.config?.catalog_link && row.config.header_image_url) return row.config.header_image_url;
  }
  return undefined;
}

/** Whether the customer wrote again after this message (it's answered there, with this one in context). */
async function newerCustomerMessage(db: AdminClient, conversationId: string, metaMessageId: string): Promise<boolean> {
  if (!metaMessageId) return false;
  const { data } = await db
    .from("messages")
    .select("message_id")
    .eq("conversation_id", conversationId)
    .eq("sender_type", "customer")
    .order("created_at", { ascending: false })
    .limit(1);
  const last = ((data as { message_id: string | null }[] | null) ?? [])[0]?.message_id;
  return !!last && last !== metaMessageId;
}

/**
 * The same, after a short pause: a message reaches the inbox a second or
 * two after WhatsApp sends it, so one written while the AI was thinking
 * (Nov 12: "¿cuántos necesita?" + "Anotado 100 baldes") is still on its way.
 */
async function newerCustomerMessageAfterPause(db: AdminClient, conversationId: string, metaMessageId: string): Promise<boolean> {
  if (await newerCustomerMessage(db, conversationId, metaMessageId)) return true;
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  return newerCustomerMessage(db, conversationId, metaMessageId);
}

/** "¿Tienen de estas bases?", "este tipo de malla": the photo usually comes next (Nov 11). */
export function pointsAtPhoto(text: string): boolean {
  const t = normalizeForMatch(text);
  return t.split(" ").length <= 25 &&
    /\b(este|estos|estas|esto)\b|\b(de|como|tienen|tiene|disponen|dispone|venden|vende|hay) esta\b|\b(algo|uno|una) asi\b|\b(la|esta|de la) (foto|imagen)\b/.test(t);
}

/** A question pointing at a photo: wait a few seconds for it. True when a newer message arrived. */
async function waitForPointedPhoto(db: AdminClient, conversationId: string, metaMessageId: string, text: string): Promise<boolean> {
  if (!pointsAtPhoto(text)) return false;
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    if (await newerCustomerMessage(db, conversationId, metaMessageId)) return true;
  }
  return false;
}

async function replyAfterHandoff(
  db: AdminClient,
  input: DispatchInboundInput,
): Promise<DispatchInboundResult | null> {
  if (input.message.kind !== "text") return null;
  const { data } = await db
    .from("flow_runs")
    .select("*")
    .eq("account_id", input.accountId)
    .eq("contact_id", input.contactId)
    .eq("status", "handed_off")
    .order("ended_at", { ascending: false })
    .limit(1);
  const run = ((data as FlowRunRow[] | null) ?? [])[0];
  const template = run?.vars.__after_handoff_reply;
  if (!run || typeof template !== "string" || !run.ended_at) return null;
  const now = Date.now();
  if (now - new Date(run.ended_at).getTime() > AFTER_HANDOFF_WINDOW_MS) return null;
  const texts = (await bizOf(db, input.accountId)).texts;
  const ref = run.vars.order_number ? `N° ${run.vars.order_number}` : run.vars.order_id ? `N° ${run.vars.order_id}` : "";
  // "¿Cuánto es el total?": keep them engaged and tell staff right away
  // (a customer asking the total is ready to pay).
  if (isPriceQuestion(input.message.text) && !(await humanHasTakenOver(db, run))) {
    await sendEngineText(db, run, null, renderText(texts.totalPending, { pedido: ref }), "total_pending");
    const lastAlert = typeof run.vars.__total_alert_at === "string" ? new Date(run.vars.__total_alert_at).getTime() : 0;
    if (now - lastAlert > 10 * 60_000) {
      await saveVars(db, run, { ...run.vars, __total_alert_at: new Date(now).toISOString() });
      await notifyTeamInApp(db, run, null, {
        title: `💰 ${orderTitle(run, "Cliente")} pide el TOTAL`,
        body: `El cliente pregunta cuánto debe pagar por su pedido ${ref}. Envíele el total por el chat.`,
      });
    }
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  // A plain "gracias" gets a short "con gusto", not the whole reminder.
  if (isAckOnly(input.message.text)) {
    // The team is already talking with them: no automatic "con gusto".
    if (await humanHasTakenOver(db, run)) return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    const lastThanks = typeof run.vars.__thanks_at === "string" ? new Date(run.vars.__thanks_at).getTime() : 0;
    if (now - lastThanks < AFTER_HANDOFF_MIN_GAP_MS) return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    await saveVars(db, run, { ...run.vars, __thanks_at: new Date(now).toISOString() });
    // "Gracias" closes the conversation: the natural moment for the
    // closing promotion, in the same message (see closingPromoFor).
    const closing = await closingMessageFor(db, run);
    if (closing) await sendClosingMessage(db, run, closing, texts.thanksReply);
    else await sendEngineText(db, run, null, texts.thanksReply, "thanks_reply");
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  // "Ni aún no me responde", "sigo esperando": the order is waiting on
  // the team — urgent alert (WhatsApp to staff on shift + CRM), at most
  // once every 10 minutes per order.
  if (isWaitingComplaint(input.message.text) || isFrustrated(input.message.text)) {
    await alertCustomerWaiting(db, run, input, input.message.text);
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  // "El pollo tiene que ser descongelado": an indication for the order
  // just sent. The advisor gets it (CRM + the order card's notes) and the
  // customer knows it was passed on — instead of "your order is with us".
  // "En efectivo", "por transferencia": how they'll pay — same path, so
  // it reaches the card instead of "your order is with our advisor".
  const said = input.message.text.trim();
  const payment = paymentChoiceOf(said);
  if ((payment || (!looksLikeQuestion(said) && normalizeForMatch(said).split(" ").length >= 3)) && !(await humanHasTakenOver(db, run))) {
    await notifyTeamInApp(db, run, null, {
      title: orderTitle(run, payment ? "💳 Forma de pago" : "📝 Indicación del cliente"),
      body: `${ref ? `Pedido ${ref}: ` : ""}"${said.slice(0, 300)}"`,
    });
    if (typeof run.vars.__deal_id === "string") {
      const { data: deal } = await db.from("deals").select("notes").eq("id", run.vars.__deal_id).maybeSingle();
      const notes = ((deal as { notes?: string | null } | null)?.notes ?? "").trim();
      await db.from("deals").update({ notes: `${notes}\n📝 Cliente: ${said.slice(0, 300)}`.trim() }).eq("id", run.vars.__deal_id);
    }
    await sendEngineText(
      db,
      run,
      null,
      payment
        ? `✅ Anotado: pagará ${payment} 🙂`
        : ref
          ? "✅ Anotado, se lo paso a mi compañero 🙂"
          : `Se lo paso a mi compañero; le responde ${whenAnswered(await bizOf(db, input.accountId))} 🙂`,
      payment ? "after_handoff_payment" : "after_handoff_note",
    );
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  // "¿Me puede tener listo el pedido para retirar?" (Nov 30): the team
  // must see it, whatever the customer is told.
  if (looksLikeQuestion(said) && !isPlainGreeting(said) && !(await humanHasTakenOver(db, run))) {
    await notifyTeamInApp(db, run, null, {
      title: orderTitle(run, "💬 Pregunta del cliente"),
      body: `${ref ? `Pedido ${ref}: ` : ""}"${said.slice(0, 300)}"`,
    });
    const answer = isGeneralQuestion(said)
      ? await answerInFlow(db, input.accountId, input.conversationId, said, "other")
      : null;
    if (answer && !answer.product && !promisesPerson(answer.reply)) {
      await sendEngineText(db, run, null, answer.reply, "question_answered");
    } else if (!(await keepWaiting(db, run, null, said))) {
      await sendEngineText(db, run, null, `Se lo paso a mi compañero; le responde ${whenAnswered(await bizOf(db, input.accountId))} 🙂`, "after_handoff_note");
    }
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  const lastAck = typeof run.vars.__after_handoff_ack_at === "string"
    ? new Date(run.vars.__after_handoff_ack_at).getTime()
    : 0;
  if (now - lastAck < AFTER_HANDOFF_MIN_GAP_MS) return null;
  if (await humanHasTakenOver(db, run)) return null;
  // Staff moving the order's card means someone is on it — "your order
  // is with our advisor, send them your list" would be stale by then.
  if (typeof run.vars.__deal_id === "string") {
    const { data: deal } = await db
      .from("deals")
      .select("stage_id")
      .eq("id", run.vars.__deal_id)
      .maybeSingle();
    const stageId = (deal as { stage_id?: string } | null)?.stage_id;
    if (stageId) {
      const { data: stage } = await db.from("pipeline_stages").select("name").eq("id", stageId).maybeSingle();
      const kind = orderStageKind((stage as { name?: string } | null)?.name ?? "");
      if (kind && kind !== "new") return null;
    }
  }

  await saveVars(db, run, { ...run.vars, __after_handoff_ack_at: new Date(now).toISOString() });
  await sendEngineText(db, run, null, interpolateVars(template, run.vars), "after_handoff_reply");
  return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
}

// ============================================================
// Staff check-in — see whatsapp/staff-notify.ts. A WhatsApp alert to a
// staff number is only free (and, without a Meta payment method, only
// delivered at all) within 24h of that number writing to the bot. So
// staff write "turno" when their shift starts; the bot confirms until
// when their alerts are on, instead of showing them the customer menu.
// ============================================================

export function isStaffCheckInText(biz: BusinessSettings, text: string): boolean {
  const said = normalizeForMatch(text);
  return biz.checkInWords.some((w) => normalizeForMatch(w) === said);
}

/**
 * "Tierno", "truno", "turmo": a one-word slip on a check-in word. Only
 * for numbers already on the staff list — otherwise it went to the chat
 * AI, which imitated an old check-in reply with a made-up time.
 */
export function isStaffCheckInTypo(biz: BusinessSettings, text: string): boolean {
  const said = normalizeForMatch(text);
  if (said.length < 4 || said.includes(" ")) return false;
  return biz.checkInWords.some((w) => {
    const word = normalizeForMatch(w);
    return !word.includes(" ") && word[0] === said[0] && editDistance(word, said) <= 2;
  });
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Last check-in reply per contact: "Tierno" + "Turno" two seconds apart get one reply. */
const lastCheckInReply = new Map<string, number>();

export function checkInReply(biz: BusinessSettings, now: Date = new Date()): string {
  const until = new Date(now.getTime() + 24 * 3_600_000 + biz.utcOffsetHours * 3_600_000);
  const hh = String(until.getUTCHours()).padStart(2, "0");
  const mm = String(until.getUTCMinutes()).padStart(2, "0");
  return renderText(biz.texts.checkIn, { hasta: `${hh}:${mm}` });
}

async function handleStaffCheckIn(
  db: AdminClient,
  input: DispatchInboundInput,
): Promise<DispatchInboundResult | null> {
  const biz = await bizOf(db, input.accountId);
  // "turno" typed, or "✅ Recibido" tapped on a staff alert — either one
  // (re)opens the free 24h window for that staff member's alerts.
  // "Recibido" typed instead of tapped counts too, but only from staff.
  const typedAck = input.message.kind === "text" && /^(ok )?recibido$/.test(normalizeForMatch(input.message.text));
  const ack = input.message.kind === "interactive_reply" ? parseStaffAckId(input.message.reply_id) : null;
  const isCheckIn =
    (input.message.kind === "text" && isStaffCheckInText(biz, input.message.text)) ||
    !!ack ||
    typedAck;
  const typo = !isCheckIn && input.message.kind === "text" && isStaffCheckInTypo(biz, input.message.text);
  if (!isCheckIn && !typo) return null;
  const staff = getStaffPhones(biz);
  if (staff.length === 0) return null;
  const { data: contact } = await db
    .from("contacts")
    .select("phone")
    .eq("id", input.contactId)
    .maybeSingle();
  const phone = toInternational((contact as { phone?: string } | null)?.phone ?? "", biz.phoneCountryCode);
  if (!phone) return null;
  if (!staff.includes(phone)) {
    if (typedAck || typo) return null;
    // "Turno" from a number not on the staff list (a new employee): tell
    // them and the admins, instead of "¿busca turrón?".
    if (input.message.kind !== "text") return null;
    try {
      await engineSendText({
        accountId: input.accountId,
        userId: input.userId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        text: "Este número todavía no está en la lista del personal 🙏 Ya le avisé al administrador; cuando lo agregue, escriba *turno* otra vez.",
      });
      await notifyAccountInApp(db, {
        accountId: input.accountId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        title: "👷 Escribió \"turno\" y no está en el personal",
        body: `${localPhone(phone, biz.phoneCountryCode)} quiere recibir los avisos de pedidos. Si es del equipo, agréguelo en Mi negocio → Avisos al personal.`,
      });
    } catch (err) {
      console.error("[flows] unknown staff check-in failed:", err);
    }
    return { consumed: true, outcome: "no_match" };
  }
  // "🙋 Yo lo atiendo" on an alert about a customer: take that customer.
  if (ack?.conversationId) return handleStaffClaim(db, input, biz, phone, ack.conversationId);
  const last = lastCheckInReply.get(input.contactId) ?? 0;
  if (Date.now() - last < 60_000) return { consumed: true, outcome: "no_match" };
  lastCheckInReply.set(input.contactId, Date.now());
  try {
    await engineSendText({
      accountId: input.accountId,
      userId: input.userId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      text: checkInReply(biz),
    });
  } catch (err) {
    console.error("[flows] staff check-in reply failed:", err);
  }
  return { consumed: true, outcome: "no_match" };
}

/**
 * A staff member tapped "🙋 Yo lo atiendo": the first one takes the
 * customer, the rest of the team is told who has it ("ayúdenle a que no
 * se le olvide"), and later taps hear who already took it. The reminders
 * about that customer then go only to that person; the escalation still
 * goes to everyone (see staff-notify / unanswered-alerts).
 */
async function handleStaffClaim(
  db: AdminClient,
  input: DispatchInboundInput,
  biz: BusinessSettings,
  staffPhone: string,
  conversationId: string,
): Promise<DispatchInboundResult> {
  const reply = (text: string) =>
    engineSendText({
      accountId: input.accountId,
      userId: input.userId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      text,
    });
  try {
    const { data: conv } = await db
      .from("conversations")
      .select("account_id, contact_id")
      .eq("id", conversationId)
      .maybeSingle();
    const c0 = conv as { account_id?: string; contact_id?: string | null } | null;
    if (!c0 || c0.account_id !== input.accountId) {
      await reply(checkInReply(biz));
      return { consumed: true, outcome: "no_match" };
    }
    const { data: contact } = c0.contact_id
      ? await db.from("contacts").select("name, phone").eq("id", c0.contact_id).maybeSingle()
      : { data: null };
    const c = contact as { name?: string | null; phone?: string | null } | null;
    const customer = c?.name?.trim() || "el cliente";
    const customerPhone = c?.phone ? localPhone(c.phone.replace(/^\+/, ""), biz.phoneCountryCode) : "";
    const me = getStaffList(biz).find((s) => s.phone === staffPhone);
    const who = me?.name || localPhone(staffPhone, biz.phoneCountryCode);
    const link = biz.publicAppUrl ? `${biz.publicAppUrl}/inbox?c=${conversationId}` : "";

    const existing = await activeClaim(db, conversationId);
    if (existing && existing.phone !== staffPhone) {
      await reply(`👍 A *${customer}* ya lo atiende *${existing.who}* (desde las ${localClock(existing.at, biz.utcOffsetHours)}). ¡Gracias igual!`);
      return { consumed: true, outcome: "no_match" };
    }
    if (existing) {
      await reply(`✅ *${customer}* ya está a su cargo.${link ? `\n👉 ${link}` : ""}`);
      return { consumed: true, outcome: "no_match" };
    }
    await notifyAccountInApp(db, {
      accountId: input.accountId,
      conversationId,
      contactId: c0.contact_id ?? null,
      title: claimTitle(who, customer),
      body: claimBody(who, staffPhone),
    });
    await reply(
      `✅ *${customer} queda a su cargo.*\nEscríbale desde el CRM${link ? `:\n👉 ${link}` : "."}\n\n` +
        "Ya les avisé a sus compañeros. Si el cliente sigue sin respuesta, aviso a todo el equipo.",
    );
    await notifyStaffPlain(db, input.accountId, claimedText(who, customer, customerPhone), [staffPhone]);
  } catch (err) {
    console.error("[flows] staff claim failed:", err);
  }
  return { consumed: true, outcome: "no_match" };
}

// ============================================================
// Runs waiting for their customer to write first — see
// CollectInputNodeConfig.silent / claim_pattern.
// ============================================================

async function loadNode(
  db: AdminClient,
  flowId: string,
  nodeKey: string,
): Promise<FlowNodeRow | null> {
  const { data } = await db
    .from("flow_nodes")
    .select("*")
    .eq("flow_id", flowId)
    .eq("node_key", nodeKey)
    .maybeSingle();
  return (data as FlowNodeRow | null) ?? null;
}

/**
 * If this text names a run that's waiting for its customer at a node
 * with `claim_pattern` (e.g. "Pedido N°: 45635" for a web order placed
 * with another phone), move that run to the sender and continue it with
 * this message. Null when nothing is claimed — including when the run
 * already belongs to this sender (the normal path handles that).
 */
async function claimWaitingRun(
  db: AdminClient,
  input: DispatchInboundInput,
): Promise<DispatchInboundResult | null> {
  if (input.message.kind !== "text") return null;
  const text = input.message.text;
  const { data } = await db
    .from("flow_runs")
    .select("*")
    .eq("account_id", input.accountId)
    .eq("status", "active")
    .neq("contact_id", input.contactId)
    .limit(200);
  for (const run of (data as FlowRunRow[] | null) ?? []) {
    if (!run.current_node_key) continue;
    const node = await loadNode(db, run.flow_id, run.current_node_key);
    const cfg = node?.config as unknown as CollectInputNodeConfig | undefined;
    if (!node || node.node_type !== "collect_input" || !cfg?.silent) continue;
    if (!cfg.claim_pattern || !cfg.claim_var) continue;
    let match: RegExpMatchArray | null = null;
    try {
      match = text.match(new RegExp(cfg.claim_pattern, "i"));
    } catch {
      continue;
    }
    if (!match?.[1] || String(run.vars[cfg.claim_var] ?? "") !== match[1]) continue;

    // The sender can only have one active run: theirs gives way.
    const theirs = await loadActiveRunForContact(db, input.accountId, input.contactId);
    if (theirs) await endRun(db, theirs.id, "timed_out", "superseded_by_claimed_run");
    const { error } = await db
      .from("flow_runs")
      .update({ contact_id: input.contactId, conversation_id: input.conversationId })
      .eq("id", run.id)
      .eq("status", "active");
    if (error) {
      console.error("[flows] claim run failed:", error.message);
      return null;
    }
    run.contact_id = input.contactId;
    run.conversation_id = input.conversationId;
    // The order's card follows: column messages, "¿dónde está mi
    // pedido?" and the survey must reach the phone that actually wrote.
    if (typeof run.vars.__deal_id === "string") {
      await db
        .from("deals")
        .update({ contact_id: input.contactId, conversation_id: input.conversationId })
        .eq("id", run.vars.__deal_id);
    }
    await logEvent(db, run.id, "node_entered", node.node_key, {
      claimed_by_contact: input.contactId,
      claimed_ref: match[1],
    });
    const nodes = await loadAllNodes(db, run.flow_id);
    return handleReplyForActiveRun(db, run, input.message, nodes);
  }
  return null;
}

const claimPatternCache = new Map<string, { at: number; patterns: RegExp[] }>();

/**
 * The web order number in a pasted order summary, by the claim patterns
 * of the account's waiting steps — only for a summary (several lines),
 * so "¿y mi pedido N° 25?" stays a question.
 */
async function webOrderReference(db: AdminClient, accountId: string, text: string): Promise<string | null> {
  if (text.split("\n").filter((l) => l.trim()).length < 3) return null;
  let cached = claimPatternCache.get(accountId);
  if (!cached || Date.now() - cached.at > 60_000) {
    const { data: flows } = await db.from("flows").select("id").eq("account_id", accountId);
    const ids = ((flows ?? []) as { id: string }[]).map((f) => f.id);
    const { data: rows } = ids.length
      ? await db.from("flow_nodes").select("config").in("flow_id", ids).not("config->>claim_pattern", "is", null)
      : { data: [] };
    const patterns: RegExp[] = [];
    for (const r of (rows ?? []) as { config: { claim_pattern?: string; silent?: boolean } }[]) {
      if (!r.config.silent || !r.config.claim_pattern) continue;
      try {
        patterns.push(new RegExp(r.config.claim_pattern, "i"));
      } catch {
        // an invalid pattern never matches
      }
    }
    cached = { at: Date.now(), patterns };
    claimPatternCache.set(accountId, cached);
  }
  for (const p of cached.patterns) {
    const ref = text.match(p)?.[1];
    if (ref) return ref;
  }
  return null;
}

/** How long a web order's run has to show up before the team is told by hand. */
const WEB_ORDER_GRACE_MS = 2 * 60_000;

/** If no run took the web order summary in a couple of minutes: acknowledge it and tell the team. */
function scheduleWebOrderCheck(db: AdminClient, input: DispatchInboundInput, ref: string): void {
  const since = new Date().toISOString();
  setTimeout(() => {
    void (async () => {
      const { data } = await db
        .from("flow_runs")
        .select("vars")
        .eq("account_id", input.accountId)
        .eq("contact_id", input.contactId)
        .gte("started_at", new Date(Date.parse(since) - CATCH_UP_WINDOW_MS).toISOString())
        .limit(20);
      const taken = ((data ?? []) as { vars: Record<string, unknown> }[]).some((r) =>
        Object.values(r.vars ?? {}).some((v) => String(v) === ref),
      );
      if (taken) return;
      await engineSendText({
        accountId: input.accountId,
        userId: input.userId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        text: `🛒 Recibimos su pedido web N° ${ref}, ¡gracias! Nuestro equipo lo revisa y le confirma por aquí en breve 🙂`,
      });
      await notifyAccountInApp(db, {
        accountId: input.accountId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        title: `🛒 Pedido web N° ${ref}`,
        body: "El cliente envió el resumen de su pedido web por WhatsApp. Revíselo en la conversación.",
      });
    })().catch((err) => console.error("[flows] web order check failed:", err));
  }, WEB_ORDER_GRACE_MS);
}

const CATCH_UP_WINDOW_MS = 30 * 60_000;

/**
 * WooCommerce can deliver its order webhook after the buyer already
 * wrote ("🛒 Nuevo Pedido … N°: 45635"). A run that starts waiting for
 * that message would then wait forever — so right after starting, look
 * back 30 minutes for a customer message naming this run's reference
 * (per the waiting node's claim_pattern), from any phone, and continue
 * with it. Returns null when there's nothing to catch up on.
 */
export async function catchUpWaitingRun(
  db: AdminClient,
  runId: string,
): Promise<DispatchInboundResult | null> {
  const run = await loadRun(db, runId);
  if (!run || run.status !== "active" || !run.current_node_key) return null;
  const node = await loadNode(db, run.flow_id, run.current_node_key);
  const cfg = node?.config as unknown as CollectInputNodeConfig | undefined;
  if (!node || !cfg?.silent || !cfg.claim_pattern || !cfg.claim_var) return null;
  const ref = String(run.vars[cfg.claim_var] ?? "");
  if (!ref) return null;

  const { data } = await db
    .from("messages")
    .select("message_id, content_text, conversation_id, conversations!inner(account_id, contact_id)")
    .eq("sender_type", "customer")
    .eq("conversations.account_id", run.account_id)
    .ilike("content_text", `%${ref}%`)
    .gte("created_at", new Date(Date.now() - CATCH_UP_WINDOW_MS).toISOString())
    .order("created_at", { ascending: false })
    .limit(20);
  let pattern: RegExp;
  try {
    pattern = new RegExp(cfg.claim_pattern, "i");
  } catch {
    return null;
  }
  const hit = ((data ?? []) as unknown as Array<{
    message_id: string;
    content_text: string | null;
    conversation_id: string;
    conversations: { account_id: string; contact_id: string };
  }>).find((m) => m.content_text?.match(pattern)?.[1] === ref);
  if (!hit) return null;

  if (hit.conversations.contact_id !== run.contact_id) {
    const theirs = await loadActiveRunForContact(db, run.account_id, hit.conversations.contact_id);
    if (theirs) await endRun(db, theirs.id, "timed_out", "superseded_by_claimed_run");
    await db
      .from("flow_runs")
      .update({ contact_id: hit.conversations.contact_id, conversation_id: hit.conversation_id })
      .eq("id", run.id);
    run.contact_id = hit.conversations.contact_id;
    run.conversation_id = hit.conversation_id;
  }
  await logEvent(db, run.id, "node_entered", node.node_key, { caught_up_ref: ref });
  const nodes = await loadAllNodes(db, run.flow_id);
  return handleReplyForActiveRun(
    db,
    run,
    { kind: "text", text: hit.content_text ?? "", meta_message_id: hit.message_id },
    nodes,
  );
}

/**
 * Meta reports a failed delivery asynchronously (a status webhook), long
 * after the send call succeeded. Record why on the flow run that sent
 * it, so a silent "the customer never got it" is visible and explained.
 */
export async function recordDeliveryFailure(
  whatsappMessageId: string,
  errors: Array<{ code?: number; title?: string; message?: string; error_data?: { details?: string } }>,
): Promise<void> {
  const db = supabaseAdmin();
  const first = errors[0] ?? {};
  const detail = {
    reason: "delivery_failed",
    whatsapp_message_id: whatsappMessageId,
    code: first.code ?? null,
    title: first.title ?? first.message ?? null,
    details: first.error_data?.details ?? null,
  };
  console.error("[flows] WhatsApp delivery failed:", detail);
  const { data } = await db
    .from("flow_run_events")
    .select("flow_run_id, node_key")
    .eq("event_type", "message_sent")
    .filter("payload->>whatsapp_message_id", "eq", whatsappMessageId)
    .limit(1)
    .maybeSingle();
  const sent = data as { flow_run_id: string; node_key: string | null } | null;
  if (sent) await logEvent(db, sent.flow_run_id, "error", sent.node_key, detail);
}

// ============================================================
// Idle nudge — see FlowFallbackPolicy.idle_nudge_minutes. A customer
// who goes quiet mid-order otherwise hears nothing again until the
// on_timeout_hours sweep, hours later. Same in-memory-timer model and
// caveats as the debounce above (correct for this single-persistent-
// container deployment; a restart mid-wait just means the nudge
// doesn't fire that once, nothing is lost).
// ============================================================
const pendingIdleNudges = new Map<string, ReturnType<typeof setTimeout>>();

function clearPendingIdleNudge(runId: string): void {
  const existing = pendingIdleNudges.get(runId);
  if (existing) {
    clearTimeout(existing);
    pendingIdleNudges.delete(runId);
  }
}

async function sendIdleNudge(
  db: AdminClient,
  runId: string,
  expectedNodeKey: string,
): Promise<void> {
  pendingIdleNudges.delete(runId);
  const { data, error } = await db
    .from("flow_runs")
    .select("*")
    .eq("id", runId)
    .maybeSingle();
  if (error || !data) return;
  const freshRun = data as FlowRunRow;
  // They already replied (or the run moved/ended some other way) —
  // stale, skip. Mirrors the same staleness guard the debounce flush
  // uses, and for the same reason: this timer was scheduled minutes
  // ago against whatever node was current back then.
  if (freshRun.status !== "active" || freshRun.current_node_key !== expectedNodeKey) {
    return;
  }
  // Someone looking at the menu isn't "in the middle" of anything: no
  // "¿sigue ahí?" there. Elsewhere, only mention the order when there is one.
  const holdsList = runHoldsList(freshRun);
  const flow = await loadFlow(db, freshRun.flow_id);
  // entry_node_id holds the entry node's key (see startNewRun).
  if (!holdsList && flow?.entry_node_id === expectedNodeKey) return;
  // Quiet at "nombre y cédula" with a finished list: the team gets the
  // order anyway instead of a "¿seguimos?" (customers who drop here are
  // often the ones in a hurry — Ronny needed four sacks that same day).
  if (holdsList && !freshRun.vars.__list_handed_over && isRegistrationAsk(await loadAllNodes(db, freshRun.flow_id), expectedNodeKey)) {
    await handOverUnregisteredList(db, freshRun, expectedNodeKey, { tellCustomer: true });
    return;
  }
  // Once per conversation is a reminder; twice is nagging. And once the
  // team has the list, the next message comes from a person.
  if (freshRun.vars.__idle_nudged || freshRun.vars.__list_handed_over) return;
  // A person was already called in (or is talking with them): the bot
  // asking "¿seguimos?" on top of that only confuses.
  if (await personIsOnIt(db, freshRun)) return;
  // Picking products in the catalog (a cart in progress): not idle — the
  // cart has its own reminder.
  if (freshRun.contact_id && (await loadCart(db, freshRun.account_id, freshRun.contact_id).catch(() => null))) return;
  const texts = (await bizOf(db, freshRun.account_id)).texts;
  // Reminders off (texts empty — Nov 29: "¿Seguimos con su pedido?" felt
  // pushy): the customer hears nothing; a list they left goes to the team
  // so a person can follow up the way a shopkeeper would.
  if (!(holdsList ? texts.idleNudge : texts.idleNudgeGeneral).trim()) {
    if (holdsList) await handOverUnregisteredList(db, freshRun, expectedNodeKey, { tellCustomer: false });
    return;
  }
  await saveVars(db, freshRun, { ...freshRun.vars, __idle_nudged: true });
  // A list left half-way gets one more chance two hours later.
  if (holdsList) scheduleRecovery(db, runId, expectedNodeKey);
  try {
    const { whatsapp_message_id } = await engineSendInteractiveButtons({
      accountId: freshRun.account_id,
      userId: freshRun.user_id,
      conversationId: freshRun.conversation_id!,
      contactId: freshRun.contact_id!,
      bodyText: holdsList ? texts.idleNudge : texts.idleNudgeGeneral,
      buttons: [
        { id: `${NUDGE_GO_PREFIX}${runId}`, title: "▶️ Continuar" },
        { id: `${NUDGE_MENU_PREFIX}${runId}`, title: "📋 Menú" },
      ],
    });
    await logEvent(db, runId, "message_sent", expectedNodeKey, {
      reason: "idle_nudge",
      whatsapp_message_id,
    });
  } catch (err) {
    console.error("[flows] idle nudge send failed:", err);
  }
}

function scheduleIdleNudge(
  db: AdminClient,
  runId: string,
  nodeKey: string,
  minutes: number,
): void {
  clearPendingIdleNudge(runId);
  if (!minutes || minutes <= 0) return;
  const timer = setTimeout(() => {
    sendIdleNudge(db, runId, nodeKey).catch((err) => {
      console.error("[flows] idle nudge failed:", err);
    });
    // FLOW_IDLE_NUDGE_MS shortens it for tests.
  }, Number(process.env.FLOW_IDLE_NUDGE_MS) || minutes * 60_000);
  pendingIdleNudges.set(runId, timer);
}

/**
 * Stashed in `flow_runs.vars.__pending_disambiguation` while a
 * `collect_input` node with `disambiguate_products: true` is waiting
 * on the customer to pick one of several catalog matches from an
 * interactive list. `candidates` maps each row's `reply_id`
 * (the product's `retailerId`) back to its display name so the tap
 * can be turned into the text that would otherwise have been typed.
 */
interface PendingDisambiguation {
  var_key: string;
  next_node_key: string;
  append: boolean | undefined;
  lowercase: boolean | undefined;
  cross_sell: boolean | undefined;
  quantity: string | null;
  candidates: Record<string, string>;
  /** What the customer typed — captured as-is on "No es ninguno". */
  original_text?: string;
}

/** Row id for "none of these" in a product pick list. */
const NONE_OF_THESE_ID = "__none__";

/** The subset of a capture config product disambiguation needs —
 *  satisfied by both collect_input and a text_fallback. */
interface DisambiguationConfig {
  var_key: string;
  next_node_key: string;
  append?: boolean;
  lowercase?: boolean;
  cross_sell?: boolean;
  disambiguate_products?: boolean;
  disambiguation_show_price?: boolean;
}

/**
 * Splits a leading item count off free text ("2 cocas" -> "2" +
 * "cocas"), so a resolved catalog pick can be re-combined as
 * "2 Coca-Cola 2L" instead of losing the quantity the customer typed.
 * No leading number -> quantity is null and the whole trimmed text is
 * searched as-is.
 */
export function parseLeadingQuantity(text: string): {
  quantity: string | null;
  rest: string;
} {
  const trimmed = text.trim();
  const match = trimmed.match(/^(\d+)\s+(.+)$/);
  if (match) return { quantity: match[1], rest: match[2].trim() };
  return { quantity: null, rest: trimmed };
}

function formatCandidatePrice(candidate: CatalogProductCandidate): string {
  if (candidate.price == null) return "";
  return `${candidate.currency ?? ""} ${candidate.price}`.trim();
}

/**
 * Checked before a `collect_input` node (with `disambiguate_products:
 * true`) captures a text reply. Returns null when there's nothing to
 * disambiguate (no catalog configured, or the text matches 0-1
 * products) — the caller falls through to the normal capture. When
 * 2+ products match, sends an interactive list of the candidates and
 * suspends the run on the SAME node (no capture, no advance) — the
 * customer's tap is resolved back into a capture by the
 * `__pending_disambiguation` branch in `handleReplyForActiveRun`.
 */
async function tryStartProductDisambiguation(
  db: AdminClient,
  run: FlowRunRow,
  node: FlowNodeRow,
  cfg: DisambiguationConfig,
  text: string,
): Promise<DispatchInboundResult | null> {
  if (!cfg.disambiguate_products) return null;

  const { data: waConfig } = await db
    .from("whatsapp_config")
    .select("catalog_id")
    .eq("account_id", run.account_id)
    .maybeSingle();
  const catalogId = (waConfig as { catalog_id: string | null } | null)
    ?.catalog_id;
  if (!catalogId) return null;

  const { quantity, rest } = parseLeadingQuantity(text);
  const candidates = await retrieveCatalogProducts(db, run.account_id, rest, 8);
  if (candidates.length < 2) return null;

  const { whatsapp_message_id } = await engineSendInteractiveList({
    accountId: run.account_id,
    userId: run.user_id,
    conversationId: run.conversation_id!,
    contactId: run.contact_id!,
    bodyText: (await bizOf(db, run.account_id)).texts.disambiguationPrompt,
    buttonLabel: "Ver opciones",
    sections: [
      {
        rows: [
          ...candidates.map((c) => ({
            id: c.retailerId,
            title: c.name.slice(0, INTERACTIVE_LIMITS.listRowTitleMaxLength),
            // Without prices, the description carries the full name — row
            // titles cap at 24 chars, which cuts most catalog names.
            description: (cfg.disambiguation_show_price === false
              ? c.name.length > INTERACTIVE_LIMITS.listRowTitleMaxLength
                ? c.name
                : ""
              : formatCandidatePrice(c)
            ).slice(0, INTERACTIVE_LIMITS.listRowDescriptionMaxLength),
          })),
          {
            id: NONE_OF_THESE_ID,
            title: "No es ninguno",
            description: "Lo anoto tal como lo escribió",
          },
        ],
      },
    ],
  });

  const candidateMap: Record<string, string> = {};
  for (const c of candidates) candidateMap[c.retailerId] = c.name;
  const pending: PendingDisambiguation = {
    var_key: cfg.var_key,
    next_node_key: cfg.next_node_key,
    append: cfg.append,
    lowercase: cfg.lowercase,
    cross_sell: cfg.cross_sell,
    quantity,
    candidates: candidateMap,
    original_text: text.trim(),
  };
  const newVars = { ...run.vars, __pending_disambiguation: pending };
  await db.from("flow_runs").update({ vars: newVars }).eq("id", run.id);
  run.vars = newVars;

  await logEvent(db, run.id, "message_sent", node.node_key, {
    node_type: "collect_input_disambiguation",
    whatsapp_message_id,
    candidate_count: candidates.length,
  });

  return {
    consumed: true,
    flow_run_id: run.id,
    outcome: "awaiting_disambiguation",
  };
}

/**
 * Shared by collect_input's own capture and send_buttons' text_fallback
 * (see SendButtonsNodeConfig.text_fallback) — both need the identical
 * "trim, append-or-overwrite, persist, mirror in-memory, log" sequence,
 * just triggered from a different node type. Returns the next node_key
 * on success, or null if the text was empty/blank (caller falls
 * through to the fallback policy in that case) or the write failed.
 */
async function captureTextIntoVar(
  db: AdminClient,
  run: FlowRunRow,
  fromNodeKey: string,
  args: {
    var_key: string;
    append: boolean | undefined;
    lowercase: boolean | undefined;
    cross_sell: boolean | undefined;
    next_node_key: string;
    text: string;
  },
): Promise<string | null> {
  // An order line reads "2 sacos de cemento", not "quiero 2 sacos de cemento".
  const trimmed = args.append
    ? args.text
        .split("\n")
        .map((l) => stripOrderLeadIn(l.trim()))
        .filter(Boolean)
        .join("\n")
    : args.text.trim();
  if (trimmed.length === 0 || !args.var_key) return null;
  // Applied before append, so a multi-line accumulated value stays
  // consistently-cased across every turn rather than only new ones.
  const captured = args.lowercase ? trimmed.toLowerCase() : trimmed;

  const existing = run.vars[args.var_key];
  const newValue =
    args.append && typeof existing === "string" && existing.length > 0
      ? `${existing}\n${captured}`
      : captured;

  // At most one cross-sell aside per run, regardless of how many
  // capturing nodes have it enabled — a customer who mentions pan,
  // then leche, then queso should get ONE nudge, not three.
  // A debounced batch ("1 leche", "1 queso", "10 panes" sent back to
  // back) gets ONE confirmation, so `_last` must cover every capture
  // since the previous reply — not just the final one, which made the
  // first items look dropped. `__capture_batch_var` stays set until
  // the advance loop sends that reply (see advanceFromNodeKey).
  const batchOpen = run.vars.__capture_batch_var === args.var_key;
  const prevLast = run.vars[`${args.var_key}_last`];
  const prevAside = run.vars[`${args.var_key}_cross_sell`];
  const lastValue =
    batchOpen && typeof prevLast === "string" && prevLast.length > 0
      ? `${prevLast}, ${captured}`
      : captured;
  // The same batch as individual lines, for AI clarification (see
  // clarifyCapturedBatch) — a multi-line message counts line by line.
  const prevBatchLines = batchOpen && Array.isArray(run.vars.__capture_batch_lines)
    ? (run.vars.__capture_batch_lines as string[])
    : [];
  const batchLines = [
    ...prevBatchLines,
    ...captured.split("\n").map((l) => l.trim()).filter(Boolean),
  ];

  let crossSellAside = "";
  if (args.cross_sell && !run.vars.__cross_sell_shown) {
    const suggestion = pickCrossSellSuggestion(trimmed, [], (await bizOf(db, run.account_id)).crossSell);
    if (suggestion) crossSellAside = `\n\n${suggestion}`;
  }
  if (!crossSellAside && batchOpen && typeof prevAside === "string") {
    // Keep an aside an earlier item in this same batch earned.
    crossSellAside = prevAside;
  }

  const newVars = {
    ...run.vars,
    [args.var_key]: newValue,
    // Lets the node's own confirmation text echo back just what was
    // captured since the last reply (e.g. "Anotado: 1 libra de queso ✅")
    // instead of a generic ack that gives no way to notice a dropped item.
    [`${args.var_key}_last`]: lastValue,
    // Reset every turn (not just when cross_sell is on) so a stale
    // aside from an earlier capture on a different var_key can't leak
    // into this node's confirmation text.
    [`${args.var_key}_cross_sell`]: crossSellAside,
    // The whole accumulated list, numbered — for a "confirm your list"
    // step (e.g. "{{vars.order_text_numbered}}").
    ...(args.append ? { [`${args.var_key}_numbered`]: numberLines(newValue) } : {}),
    __capture_batch_var: args.var_key,
    __capture_batch_lines: batchLines,
    ...(crossSellAside ? { __cross_sell_shown: true } : {}),
  };
  let capErr = (
    await db
      .from("flow_runs")
      .update({ vars: newVars, reprompt_count: 0 })
      .eq("id", run.id)
  ).error;
  if (capErr) {
    // One immediate retry — a transient write failure here must not
    // silently drop whatever the customer just said. If it fails
    // twice, surface the real reason instead of a bare null so this
    // is diagnosable from logs rather than another mystery drop.
    capErr = (
      await db
        .from("flow_runs")
        .update({ vars: newVars, reprompt_count: 0 })
        .eq("id", run.id)
    ).error;
  }
  if (capErr) {
    console.error("[flows] captureTextIntoVar update failed twice:", {
      run_id: run.id,
      var_key: args.var_key,
      error: capErr,
    });
    return null;
  }

  // Mirror the UPDATE in-memory so downstream interpolation in the
  // advance loop sees the captured var without re-SELECTing the row.
  run.vars = newVars;
  run.reprompt_count = 0;
  await logEvent(db, run.id, "node_entered", fromNodeKey, {
    captured_key: args.var_key,
    captured_length: captured.length,
  });
  // "200 sacos de cemento" (Nov 12: answered 6 hours later): a big sale
  // tells the team now, not after the customer registers and confirms.
  // (An ID or phone number typed on its own isn't a quantity.)
  const big = args.append && !/^[\d\s.-]{8,}$/.test(captured.trim()) ? bigQuantityLine(captured) : null;
  if (big) await alertTeamOfTrouble(db, run, "big_order", big);
  return args.next_node_key;
}

async function handleReplyForActiveRun(
  db: AdminClient,
  run: FlowRunRow,
  message: ParsedInbound,
  nodes: Map<string, FlowNodeRow>,
): Promise<DispatchInboundResult> {
  // Any new inbound message supersedes whatever an earlier debounced
  // capture was waiting on — if this message itself schedules a fresh
  // debounce below, that's exactly the "extend the wait" behavior we
  // want; if it's a button tap instead, this prevents the stale timer
  // from re-entering a node the tap has already moved the run past.
  clearPendingDebounce(run.id);
  // They clearly ARE still there — cancel any pending "¿sigues ahí?".
  clearPendingIdleNudge(run.id);

  // Note: we intentionally do NOT persist the raw customer text. A
  // `collect_input` prompt that asks "what's your card number?" would
  // otherwise leave the PAN sitting in flow_run_events.payload forever,
  // visible to anyone with access to the runs viewer or the events
  // table. Length is enough for "did they actually reply?" debugging;
  // for the captured value itself, the `node_entered` event already
  // records `captured_key` + `captured_length` after the var is stored.
  await logEvent(db, run.id, "reply_received", run.current_node_key, {
    meta_message_id: message.meta_message_id,
    reply_kind: message.kind,
    reply_id: message.kind === "interactive_reply" ? message.reply_id : null,
    text_length: message.kind === "text" ? message.text.length : null,
  });

  if (!run.current_node_key) {
    // Defensive — a run with status='active' but no current node is
    // malformed. Fail the run rather than spin.
    await endRun(db, run.id, "failed", "active_run_missing_current_node");
    return {
      consumed: true,
      flow_run_id: run.id,
      outcome: "no_match",
    };
  }

  const currentNode = nodes.get(run.current_node_key) ?? null;
  if (!currentNode) {
    await endRun(db, run.id, "failed", "current_node_not_found");
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }

  const currentCollectCfg =
    currentNode.node_type === "collect_input"
      ? (currentNode.config as unknown as CollectInputNodeConfig)
      : undefined;
  const currentTextFallback = textFallbackOf(currentNode);

  // A service request that is really a purchase ("solo quiero comprar la
  // herramienta"): the product goes on the order and the run continues
  // there — instead of asking for a photo, an address and a time.
  // A button from an older message tapped while writing the list
  // ("✅ Confirmar pedido", "✏️ Corregir"): read it by its title —
  // "confirmar" means "ya terminé" here.
  const listStep = currentCollectCfg?.append === true || currentTextFallback?.append === true;
  const tappedId = message.kind === "interactive_reply" ? message.reply_id : null;
  if (
    message.kind === "interactive_reply" &&
    tappedId &&
    listStep &&
    !tappedId.includes(":") &&
    !optionsOf(currentNode).some((o) => o.reply_id === tappedId)
  ) {
    const title = normalizeForMatch(message.reply_title ?? "");
    const done = optionsOf(currentNode).find((o) => o.reply_id === "done" || normalizeForMatch(o.title) === "ya termine");
    if (done && /^(confirmar|confirmar pedido|enviar pedido|enviar mi pedido|ya termine)$/.test(title)) {
      message = { kind: "interactive_reply", reply_id: done.reply_id, reply_title: done.title, meta_message_id: message.meta_message_id };
    } else if (message.reply_title) {
      message = { kind: "text", text: message.reply_title, meta_message_id: message.meta_message_id };
    }
  }

  // A button from the message before tapped at the step it led to
  // ("✅ Confirmar pedido" after "✏️ Corregir" or "🧾 Otros datos"): do
  // what that button does.
  const backTap = currentCollectCfg as { edit_list_var?: string; form?: unknown } | undefined;
  if (message.kind === "interactive_reply" && (backTap?.edit_list_var || backTap?.form)) {
    const tapped = message.reply_id;
    for (const n of nodes.values()) {
      if (n.node_type !== "send_buttons") continue;
      const buttons = (n.config as unknown as SendButtonsNodeConfig).buttons ?? [];
      const leadsHere = buttons.some((b) => b.next_node_key === currentNode.node_key);
      const button = buttons.find((b) => b.reply_id === tapped);
      if (leadsHere && button?.next_node_key && button.next_node_key !== currentNode.node_key) {
        const rest = { ...run.vars };
        delete rest.__pending_line_edit;
        delete rest.__pending_list_answer;
        delete rest.__edit_failures;
        await saveVars(db, run, rest);
        const outcome = await advanceFromNodeKey(db, run, button.next_node_key, nodes);
        return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
      }
    }
  }

  // Registration data sent outside the registration step — with the
  // products, while writing the list, at the confirmation, or with the
  // form: kept for the invoice, never written down as a product; the
  // rest of the message (the products) carries on.
  // Not at a step that asks for the invoice data itself ("🧾 Otros
  // datos" with its form): there the answer is that step's capture.
  if ((message.kind === "text" || message.kind === "form_reply") && !run.vars.__pending_line_edit && !currentCollectCfg?.form) {
    const currentVar = (currentCollectCfg ?? currentTextFallback)?.var_key;
    const early = await takeEarlyProfile(db, run, nodes, currentVar, message);
    if (early) {
      const listStage = currentCollectCfg?.append === true || currentTextFallback?.append === true;
      const suffix = !early.rest && listStage ? "\n\n¿Algo más para su lista? Escríbalo, o toque *Ya terminé*." : "";
      await sendEngineText(db, run, currentNode.node_key, early.reply + suffix, "profile_outside_registration");
      if (!early.rest) return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
      message = { kind: "text", text: early.rest, meta_message_id: message.meta_message_id };
    }
  }

  // "No me entiende", "ya le dije": a person should look now.
  if (message.kind === "text" && isFrustrated(message.text)) {
    await alertTeamOfTrouble(db, run, "frustrated", message.text);
  }

  const purchaseRedirect = (currentNode.config as NodeSideEffectsConfig).purchase_redirect;
  if (purchaseRedirect && message.kind === "text" && isPurchaseOnly(message.text)) {
    return switchToPurchase(db, run, nodes, currentNode.node_key, purchaseRedirect, purchaseItemFrom(message.text));
  }

  // A typed option number counts as tapping that option — unless a
  // product pick list is open, where the number means one of ITS rows
  // (handled in the pending-disambiguation branch below).
  // Likewise when a list edit is in progress or this node takes list
  // corrections — there "3" means line 3 of the customer's list.
  // The option's title or an alias typed out ("ya terminé", "listo",
  // "consumidor final") counts too — even where numbers mean list lines.
  if (
    message.kind === "text" &&
    !run.vars.__pending_disambiguation &&
    !run.vars.__pending_clarification &&
    !run.vars.__pending_line_edit &&
    !run.vars.__pending_list_answer
  ) {
    const byNumber = currentTextFallback?.edit_list_var
      ? null
      : optionByNumber(currentNode, message.text);
    const picked = byNumber ?? optionByText(currentNode, message.text);
    if (picked) {
      message = {
        kind: "interactive_reply",
        reply_id: picked.reply_id,
        reply_title: picked.title,
        meta_message_id: message.meta_message_id,
      };
    } else if (!currentTextFallback?.edit_list_var) {
      // "9" on a 7-option menu: say which numbers exist instead of
      // treating "9" as the start of an order.
      const max = outOfRangeOption(currentNode, message.text);
      if (max) {
        const biz = await bizOf(db, run.account_id);
        await sendEngineText(db, run, currentNode.node_key, renderText(biz.texts.invalidOption, { max: String(max) }), "invalid_option");
        const misses = (Number(run.vars.__invalid_options) || 0) + 1;
        await saveVars(db, run, { ...run.vars, __invalid_options: misses });
        if (misses >= 2) await alertTeamOfTrouble(db, run, "invalid_options", message.text);
        return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
      }
    }
  }

  // Voice notes, videos, stickers and documents used to arrive as an
  // empty text, fail the capture, burn a reprompt and — after two —
  // hand off silently. Say plainly what we can't read instead, without
  // counting it against the customer. A document IS accepted where an
  // image is (a transfer receipt often comes as a PDF); a sticker is
  // usually just an "ok" and gets no reply.
  if (message.kind === "other") {
    const acceptsDocument =
      message.message_type === "document" &&
      message.media_url &&
      currentCollectCfg?.accept === "image";
    if (acceptsDocument) {
      const next = await captureTextIntoVar(db, run, currentNode.node_key, {
        var_key: currentCollectCfg.var_key,
        append: currentCollectCfg.append,
        lowercase: false,
        cross_sell: false,
        next_node_key: currentCollectCfg.next_node_key,
        text: message.media_url!,
      });
      if (next) {
        const outcome = await advanceFromNodeKey(db, run, next, nodes);
        return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
      }
    }
    if (message.message_type === "document") {
      await acknowledgeDocument(
        db,
        {
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          message,
        },
        run,
      );
    } else if (message.caption && isVendorPitch(message.caption)) {
      await sendEngineText(db, run, currentNode.node_key, (await bizOf(db, run.account_id)).texts.vendorReply, "vendor_reply");
    } else if (message.message_type !== "sticker") {
      await sendEngineText(db, run, currentNode.node_key, (await bizOf(db, run.account_id)).texts.nonTextReply, "non_text_reply");
    }
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }

  // A photo right after files (pages to print): one more file for the
  // person who prints them, not a shopping list to read.
  if (message.kind === "image" && currentCollectCfg?.accept !== "image" && documentJustReceived(run.conversation_id)) {
    await acknowledgeDocument(
      db,
      { accountId: run.account_id, userId: run.user_id, conversationId: run.conversation_id!, contactId: run.contact_id!, message },
      run,
    );
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }

  // Liquor can't be sold over WhatsApp (Meta Commerce Policy) — decline
  // it on any node that accumulates an order list, before it's captured.
  const capturesOrderList =
    currentCollectCfg?.append === true || currentTextFallback?.append === true;
  const bizForRules = await bizOf(db, run.account_id);
  // A photo while the order is being written: a written list or a
  // product becomes order lines (liquor left out); anything else gets a
  // friendly "write it to me". A receipt-capture node keeps its photo.
  if (message.kind === "image" && capturesOrderList && currentCollectCfg?.accept !== "image") {
    const reading = bizForRules.aiFeatures.readImages
      ? await readImage(db, run.account_id, run.conversation_id, message.media_url, message.caption)
      : null;
    if (reading?.kind === "receipt") {
      await acknowledgeReceipt(
        db,
        { accountId: run.account_id, userId: run.user_id, contactId: run.contact_id!, conversationId: run.conversation_id!, message },
        reading,
        run,
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "¿Tienen este tipo de papel?" with a photo, or a photo the bot
    // can't make out: a person looks at it (the bot can't tell products
    // apart by their picture).
    // A supplier's offer sent as a picture with text.
    if (message.caption && isVendorPitch(message.caption)) {
      await sendEngineText(db, run, currentNode.node_key, bizForRules.texts.vendorReply, "vendor_pitch");
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "¿Tiene este producto?" written just before the photo counts too.
    const asks = (!!message.caption && looksLikeQuestion(message.caption)) ||
      (!!run.conversation_id && (await askedAboutThisJustBefore(db, run.conversation_id)));
    if (!reading || reading.kind === "other" || asks) {
      const guess = reading && reading.kind !== "other" && reading.lines[0] ? reading.lines[0] : "";
      await sendEngineText(
        db,
        run,
        currentNode.node_key,
        asks
          ? `📷 ${guess ? `¿Es *${guess}*? ` : ""}Le pregunto a mi compañero si lo tenemos; le escribe ${whenAnswered(bizForRules)} 🙂`
          : bizForRules.texts.photoNotUnderstood,
        asks ? "photo_question" : "photo_not_understood",
      );
      await alertTeamOfTrouble(db, run, "photo_question", `📷 ${message.caption ?? "(foto sin texto)"}`);
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    const lines = reading.lines;
    const photoVar = `${(currentCollectCfg?.append ? currentCollectCfg : currentTextFallback)!.var_key}_photos`;
    const photos = typeof run.vars[photoVar] === "string" ? `${run.vars[photoVar]}\n` : "";
    await saveVars(db, run, { ...run.vars, [photoVar]: `${photos}${message.media_url}` });
    message = linesAsOrder(lines, message.meta_message_id);
  }
  // A photo in front of the list to confirm: a receipt is a receipt;
  // anything else is for a person — never the same list again.
  if (message.kind === "image" && !capturesOrderList && currentTextFallback?.edit_list_var) {
    const chat = { accountId: run.account_id, userId: run.user_id, contactId: run.contact_id!, conversationId: run.conversation_id! };
    const reading = bizForRules.aiFeatures.readImages
      ? await readImage(db, run.account_id, run.conversation_id, message.media_url, message.caption)
      : null;
    if (reading?.kind === "receipt") {
      await acknowledgeReceipt(db, { ...chat, message }, reading, run);
    } else {
      await alertTeamOfTrouble(db, run, "photo_question", `📷 ${message.caption ?? "(foto sin texto)"}`);
      await sendEngineText(db, run, currentNode.node_key, `📷 Se la paso a mi compañero; le escribe ${whenAnswered(bizForRules)} 🙂`, "photo_question");
    }
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  // A voice note, or a long sentence naming several things ("deme dos
  // litros de leche y un paquete de arroz"), becomes one line per product
  // — before the liquor check, so a beer in the sentence drops alone.
  if (
    message.kind === "text" &&
    capturesOrderList &&
    !run.vars.__pending_clarification &&
    bizForRules.aiFeatures.entryRouter &&
    looksLikeSeveralItems(message.text, message.voice === true)
  ) {
    const route = await classifyFirstMessage(db, run.account_id, run.conversation_id, message.text);
    if (route?.intent === "order" && route.lines.length > 0) {
      message = linesAsOrder(route.lines, message.meta_message_id);
    }
  }
  if (message.kind === "text" && capturesOrderList && isBlockedProduct(bizForRules, message.text)) {
    await sendEngineText(db, run, currentNode.node_key, bizForRules.blockedProducts.reply, "alcohol_declined");
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  // The bot just offered a product it was asked about ("¿Tiene grilón?"
  // → "Sí, lo manejamos, ¿se lo anoto?"): "sí, 10 metros" writes it down.
  const offered = typeof run.vars.__offered_product === "string" ? run.vars.__offered_product : null;
  if (offered && message.kind === "text") {
    const vars: Record<string, unknown> = { ...run.vars, __last_offered: offered };
    delete vars.__offered_product;
    await saveVars(db, run, vars);
    // "Necesito 6 paquetes" counts like "6 paquetes".
    const line = capturesOrderList
      ? acceptOfferedProduct(message.text, offered) ?? acceptOfferedProduct(stripOrderLeadIn(message.text), offered)
      : null;
    if (line) message = { ...message, text: line };
  }

  // "." or "?" alone (often sent to get attention): not a product, not a
  // question — no reply, nothing written down.
  if (message.kind === "text" && !/[\p{L}\p{N}]/u.test(message.text) && !/\p{Extended_Pictographic}/u.test(message.text)) {
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }

  // A shared location: kept for the delivery, never a product.
  if (message.kind === "text" && isSharedLocation(message.text)) {
    await saveDeliveryLocation(db, run, message.text);
    const listed = capturesOrderList && runHoldsList(run);
    await sendEngineText(
      db,
      run,
      currentNode.node_key,
      capturesOrderList
        ? `📍 ¡Gracias! Guardé su ubicación para el envío.\n\n${listed ? "¿Algo más?" : "¿Qué productos necesita? Escríbamelos 🙂"}`
        : "📍 ¡Gracias! Guardé su ubicación para el envío 🙂",
      "location_saved",
    );
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }

  // "A domicilio, pero fuera de Cuenca" (Nov 12): where to deliver goes
  // on the order (the team quotes the freight), never on the list.
  const destination = message.kind === "text" && capturesOrderList && !run.vars.__pending_clarification &&
      !looksLikeQuestion(message.text)
    ? deliveryDestination(message.text)
    : null;
  if (destination) {
    await saveVars(db, run, { ...run.vars, delivery_note: destination.note });
    const listed = runHoldsList(run);
    await sendEngineText(
      db,
      run,
      currentNode.node_key,
      `🚚 Anotado: entrega ${destination.note}.${destination.outside ? " El costo del envío se lo confirma un asesor 🙂" : ""}\n\n${listed ? "¿Algo más?" : "¿Qué productos necesita? Escríbamelos 🙂"}`,
      "delivery_noted",
    );
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }

  // "¿Tienen canastas navideñas?": the campaign's own answer (Settings →
  // My business → Seasonal replies). "2 canastas" still goes on the list.
  if (message.kind === "text" && !run.vars.__pending_line_edit && run.conversation_id) {
    const seasonal = await seasonalReplyFor(db, run.account_id, run.conversation_id, message.text);
    if (seasonal) {
      await sendEngineText(db, run, currentNode.node_key, seasonal.reply, "seasonal_reply");
      if (!seasonal.continues) return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
  }

  // "Gracias, ya no necesito": close the order politely instead of
  // asking for the next product.
  if (message.kind === "text" && capturesOrderList && isOrderCancel(message.text)) {
    await sendEngineText(
      db,
      run,
      currentNode.node_key,
      "Entendido 🙂 Su lista quedó sin enviar. Cuando necesite algo, escríbanos; aquí estamos.",
      "order_cancelled_by_customer",
    );
    await endRun(db, run.id, "completed", "customer_cancelled");
    return { consumed: true, flow_run_id: run.id, outcome: "completed" };
  }

  // Asked something else instead of answering the bot's question ("Pistola
  // de calor fotos", "¿qué precio tiene?"): that comes first; the line
  // stays as written.
  if (
    message.kind === "text" &&
    run.vars.__pending_clarification &&
    (isPriceQuestion(message.text) || isPhotoOfProductRequest(message.text) || isHumanRequest(message.text))
  ) {
    const vars = { ...run.vars };
    delete vars.__pending_clarification;
    await saveVars(db, run, vars);
  }

  // Before the question answerer: "¿hay alguna persona que me atienda?"
  // and "¿cuál es el precio?" while ordering go to a person — the bot
  // can't do either (no prices by design), the team can.
  const serviceStep =
    !!(currentCollectCfg as { ai_guide?: unknown } | undefined)?.ai_guide ||
    !!(currentNode.config as NodeSideEffectsConfig).purchase_redirect;
  if (
    message.kind === "text" &&
    !serviceStep &&
    !run.vars.__pending_clarification &&
    !run.vars.__pending_line_edit &&
    !run.vars.__pending_guide
  ) {
    if (isHumanRequest(message.text)) {
      await alertTeamOfTrouble(db, run, "human_request", message.text);
      await sendEngineText(
        db,
        run,
        currentNode.node_key,
        `Claro 🙂 Ya le aviso a un compañero; le escribe ${whenAnswered(bizForRules)}.`,
        "human_request_alerted",
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // A person was already called in ("cuánto sería") and the customer
    // asks again for help: that person hasn't written yet — escalate.
    if (
      run.conversation_id &&
      run.contact_id &&
      (isHelpNudge(message.text) || isWaitingComplaint(message.text)) &&
      (await waitingOnTeam(db, run))
    ) {
      await alertCustomerWaiting(
        db,
        run,
        { accountId: run.account_id, userId: run.user_id, contactId: run.contact_id, conversationId: run.conversation_id, message },
        message.text,
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "¿Disponen y cuál es el precio?" with the list ready to confirm
    // (Nov 11: the order never left): the price comes with the order —
    // send it, as if "Confirmar pedido" were tapped.
    const confirmButton = currentNode.node_type === "send_buttons" && currentTextFallback?.edit_list_var
      ? ((currentNode.config as { buttons?: { reply_id: string; title: string; check_duplicates_var?: string }[] }).buttons ?? [])
          .find((b) => !!b.check_duplicates_var && b.reply_id === "ok")
      : undefined;
    // "Solo necesito una cotización" (Nov 12) is the same — it used to
    // reach the list editor, which turned 200 sacks into 1.
    const quoteOnly = isQuoteOnly(message.text);
    if ((isPriceQuestion(message.text) || quoteOnly) && confirmButton) {
      if (quoteOnly) await saveVars(db, run, { ...run.vars, __quote_only: true });
      await sendEngineText(
        db,
        run,
        currentNode.node_key,
        quoteOnly
          ? "Ya le paso su lista a mi compañero para que le prepare la cotización 🙂"
          : "Ya le paso su lista a mi compañero para que le dé el precio 🙂",
        quoteOnly ? "quote_sends_order" : "price_sends_order",
      );
      return handleReplyForActiveRun(
        db,
        run,
        { kind: "interactive_reply", reply_id: confirmButton.reply_id, reply_title: confirmButton.title, meta_message_id: `${message.meta_message_id}#confirm` },
        nodes,
      );
    }
    // "Siii", "sí por favor", "así está bien" in front of the list (Nov 29:
    // "Disculpe, no logré aplicar ese cambio"): that's a yes — send it,
    // like a person would, instead of asking to tap a button.
    if (
      confirmButton &&
      // A "sí" to another question (duplicates, a line, a product offered) isn't this one.
      !run.vars.__pending_list_answer &&
      !run.vars.__pending_line_edit &&
      !run.vars.__pending_clarification &&
      !run.vars.__offered_product &&
      !run.vars.__edit_failures &&
      isListApproval(message.text)
    ) {
      return handleReplyForActiveRun(
        db,
        run,
        { kind: "interactive_reply", reply_id: confirmButton.reply_id, reply_title: confirmButton.title, meta_message_id: `${message.meta_message_id}#confirm` },
        nodes,
      );
    }
    // "No, gracias, mañana la visito para saber los precios" (Nov 30).
    if (isComingToStore(message.text)) {
      await sendEngineText(db, run, currentNode.node_key, "¡Claro, le esperamos! 🙂", "coming_to_store");
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    if (isPriceQuestion(message.text)) {
      // "Las 100 unidades, ¿qué valor tendrían?" (Nov 12): the quantity
      // goes on the line just written, then a person quotes.
      const qty = normalizeForMatch(message.text).match(/^(?:las |los |son |para |de )?(\d+)\s*(?:unidades|uds|und|u)?\b/)?.[1];
      const listKey = (currentCollectCfg?.append ? currentCollectCfg : currentTextFallback)?.var_key;
      const listNow = listKey && typeof run.vars[listKey] === "string" ? (run.vars[listKey] as string).trim() : "";
      // Or the product just offered ("¿Cuántos baldes necesita?" → "las 100, ¿qué valor tendrían?").
      if (qty && listKey && !listNow && offered && capturesOrderList) {
        const line = `${qty} ${offered}`;
        await saveVars(db, run, { ...run.vars, [listKey]: line, [`${listKey}_numbered`]: numberLines(line), [`${listKey}_last`]: line });
        await sendEngineText(db, run, currentNode.node_key, `Anotado ✅ ${line}`, "offered_with_price_question");
        if (bigQuantityLine(line)) await alertTeamOfTrouble(db, run, "big_order", line);
      }
      if (qty && listKey && listNow) {
        const lines = listNow.split("\n");
        lines[lines.length - 1] = withQuantity(lines[lines.length - 1], qty);
        const list = lines.join("\n");
        await saveVars(db, run, { ...run.vars, [listKey]: list, [`${listKey}_numbered`]: numberLines(list), [`${listKey}_last`]: lines.at(-1) });
        if (bigQuantityLine(lines[lines.length - 1])) await alertTeamOfTrouble(db, run, "big_order", lines[lines.length - 1]);
      }
      // "El costo de 200 trompos" (Nov 30): a big sale asking its price.
      const many = message.text.match(/\b(\d{2,4})\s+\p{L}{4,}/u);
      if (many && bigQuantityLine(many[0])) await alertTeamOfTrouble(db, run, "big_order", message.text);
      // Asked again while nobody has written: the team hears it again,
      // the customer doesn't get the same answer again.
      const asked = Array.isArray(run.vars.__trouble_alerts) && run.vars.__trouble_alerts.includes("price_request");
      if (asked && (await keepWaiting(db, run, currentNode.node_key, message.text))) {
        return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
      }
      await alertTeamOfTrouble(db, run, "price_request", message.text);
      const delivery = /\b(envio|delivery|domicilio|flete|carrera)\b/.test(normalizeForMatch(message.text));
      const lead = delivery
        ? `Ya le pido a un compañero el valor del envío; le escribe ${whenAnswered(bizForRules)} 🙂${run.vars.delivery_location ? "" : "\nSi me manda su *ubicación* 📍, se lo calcula más rápido."}`
        : `${/^(hola|buen[oa]s?)\b/i.test(message.text.trim()) && Date.now() - new Date(run.started_at).getTime() < 10_000 ? `¡${String(run.vars.saludo ?? "Hola")}! ` : ""}Ya le pido el precio a un compañero; le escribe ${whenAnswered(bizForRules)} 🙂`;
      if (delivery || many || run.vars.order_id) {
        await sendEngineText(db, run, currentNode.node_key, lead, "price_request_alerted");
      } else {
        await sendCatalogButton(db, run, currentNode.node_key, lead, `${lead}\n\nEn {catalogo} también hay fotos y precios 👇`, "price_request_alerted");
      }
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "¿Dispone en este momento? Lo necesito hoy": only a person can say.
    if (isUrgentAvailability(message.text)) {
      await alertTeamOfTrouble(db, run, "availability_today", message.text);
      const atRegistration = !!(currentNode.config as NodeSideEffectsConfig).save_customer_profile;
      await sendEngineText(
        db,
        run,
        currentNode.node_key,
        `Ya le pregunto a un compañero si lo tenemos para hoy; le escribe ${whenAnswered(bizForRules)} 🙂${atRegistration ? "\nMientras tanto, envíeme su nombre completo y su cédula para dejar listo su pedido." : ""}`,
        "availability_alerted",
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
  }

  // "Necesito de estas" + a photo (Nov 11): the photo is the product —
  // wait for it instead of writing the sentence down.
  if (
    message.kind === "text" &&
    capturesOrderList &&
    !run.vars.__pending_clarification &&
    run.conversation_id &&
    !/^\s*\d/.test(message.text) &&
    !looksLikeQuestion(message.text) &&
    (await waitForPointedPhoto(db, run.conversation_id, message.meta_message_id, message.text))
  ) {
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }

  // A question is answered, never written down as a product ("¿Dispone
  // de Grilon?" used to become order line 1).
  const takesListText = capturesOrderList || !!currentTextFallback?.edit_list_var;
  if (
    message.kind === "text" &&
    takesListText &&
    bizForRules.aiFeatures.answerQuestions &&
    !run.vars.__pending_clarification &&
    !run.vars.__pending_line_edit &&
    !run.vars.__pending_list_answer &&
    !run.vars.__pending_disambiguation &&
    !isShowMeRequest(message.text) &&
    !(isPhotoOfProductRequest(message.text) && (runHoldsList(run) || !!offered)) &&
    looksLikeQuestion(message.text)
  ) {
    const flow = await loadFlow(db, run.flow_id);
    const situation = flow?.entry_node_id === currentNode.node_key ? "menu" : "order";
    const answer = await answerInFlow(db, run.account_id, run.conversation_id, message.text, situation);
    // Two messages a second apart: the newer one is answered (with this one in context), not both.
    if (
      answer &&
      run.conversation_id &&
      ((await newerCustomerMessageAfterPause(db, run.conversation_id, message.meta_message_id)) ||
        (await waitForPointedPhoto(db, run.conversation_id, message.meta_message_id, message.text)))
    ) {
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    if (answer) {
      // Nothing new to say but "a colleague will tell you", again: one short line instead.
      const about = typeof run.vars.__promised_about === "string" ? run.vars.__promised_about : "";
      if (
        promisesPerson(answer.reply) &&
        !(answer.product && claimsWrittenDown(answer.reply)) &&
        (!answer.product || sameProduct(answer.product, about) || sameProduct(answer.product, String(run.vars.__last_offered ?? ""))) &&
        (await loadOpenPromise(db, run.conversation_id!)) !== null
      ) {
        const rest = withoutPromise(answer.reply);
        if (rest) await sendEngineText(db, run, currentNode.node_key, rest, "question_answered");
        else await keepWaiting(db, run, currentNode.node_key, message.text);
        return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
      }
      await sendEngineText(db, run, currentNode.node_key, answer.reply, "question_answered");
      if (promisesPerson(answer.reply) && run.conversation_id && run.contact_id) {
        await saveVars(db, run, { ...run.vars, __promised_about: answer.product ?? "" });
        await alertPromisedPerson(db, {
          accountId: run.account_id,
          conversationId: run.conversation_id,
          contactId: run.contact_id,
          said: message.text,
        });
      }
      // "Le anoto el pedido: 200 sacos de cemento Holcim" (Nov 12, Sharon):
      // said, so done — the line goes on the list now.
      if (answer.product && capturesOrderList && claimsWrittenDown(answer.reply)) {
        message = linesAsOrder([offeredLine(message.text, answer.product)], message.meta_message_id);
      } else {
        if (answer.product) await saveVars(db, run, { ...run.vars, __offered_product: answer.product });
        return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
      }
    }
  }

  // Anywhere in the order flow (also at the menu): an opener for a
  // question, a formal quote, a supplier's pitch, "muéstreme lo que tiene".
  // (Not at a service / bakery step: there a quote is what's being asked.)
  if (
    message.kind === "text" &&
    !run.vars.__pending_clarification &&
    !run.vars.__pending_line_edit &&
    !run.vars.__pending_guide &&
    !(currentCollectCfg as { ai_guide?: unknown } | undefined)?.ai_guide
  ) {
    // "Una consulta": the question comes next.
    if (isQuestionOpener(message.text)) {
      await sendEngineText(db, run, currentNode.node_key, "¡Claro! 🙂 Dígame su consulta.", "question_opener");
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "Una cotización formal / proforma": a person prepares it.
    if (isFormalQuoteRequest(message.text)) {
      await alertTeamOfTrouble(db, run, "formal_quote", message.text);
      await sendEngineText(
        db,
        run,
        currentNode.node_key,
        `Con gusto 🙂 Mi compañero le prepara la cotización; le escribe ${whenAnswered(bizForRules)}.`,
        "formal_quote",
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // A supplier or a sponsorship request: point them to the right contact.
    if (isVendorPitch(message.text)) {
      await sendEngineText(db, run, currentNode.node_key, bizForRules.texts.vendorReply, "vendor_pitch");
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "¿Me puede enviar una foto del modelo que dispone?" about a product
    // already in the conversation (Nov 12, borlas): a person sends it —
    // the bot can't, and the web may not have it.
    // Also when the catalog button is already in the chat: they'd
    // rather get the photos here.
    const photoTail = /\b(foto|fotos|fotito|fotitos)( por favor| porfa)?$/.test(normalizeForMatch(message.text));
    if (
      ((isPhotoOfProductRequest(message.text) && (runHoldsList(run) || !!offered || photoTail)) ||
        (isShowMeRequest(message.text) && (await catalogButtonShownLately(db, run, bizForRules)))) &&
      run.contact_id &&
      run.conversation_id
    ) {
      if (
        Array.isArray(run.vars.__trouble_alerts) &&
        run.vars.__trouble_alerts.includes("photo_request") &&
        (await keepWaiting(db, run, currentNode.node_key, message.text))
      ) {
        return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
      }
      await alertTeamOfTrouble(db, run, "photo_request", message.text);
      await sendEngineText(
        db,
        run,
        currentNode.node_key,
        `📷 Ya le pido las fotos a un compañero; le escribe ${whenAnswered(bizForRules)} 🙂`,
        "photo_request_alerted",
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "Muéstreme los que tiene": the catalog with photos, and a person if they prefer.
    // "Rapidito" in the middle of an order too (at the menu it's the menu's option).
    const shopWord = capturesOrderList && isShopKeyword(bizForRules, message.text);
    if ((isShowMeRequest(message.text) || shopWord) && run.contact_id && run.conversation_id) {
      await sendCatalogButton(
        db,
        run,
        currentNode.node_key,
        "Con gusto 🙂 Escriba *asesor* y una persona de nuestro equipo le envía opciones por aquí.",
        "En {catalogo} están las fotos y los precios 👇 Si prefiere que se las mande un compañero, escriba *asesor* 🙂",
        "show_catalog",
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
  }

  // "sí" / "ok" / "gracias" and "quiero hablar con un asesor" are not
  // products — answer them instead of adding them to the list.
  if (message.kind === "text" && capturesOrderList && !run.vars.__pending_clarification) {
    // "Indíqueme qué nomás está": read the list back instead of writing
    // the request down as one more product.
    const listVar = (currentCollectCfg?.append ? currentCollectCfg : currentTextFallback)!.var_key;
    const numbered = run.vars[`${listVar}_numbered`] ?? run.vars.order_text_numbered;
    if (isListRequest(message.text) && typeof numbered === "string" && numbered.trim()) {
      await sendEngineText(
        db,
        run,
        currentNode.node_key,
        `📝 *Su lista hasta ahora:*\n\n${numbered}\n\n¿Algo más? Si ya está, escriba *listo* 🙂`,
        "list_read_back",
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "Solo 5, perdón": fix the quantity of the last line instead of
    // writing "5" as a product.
    const fix = quantityCorrection(message.text);
    const current = typeof run.vars[listVar] === "string" ? (run.vars[listVar] as string).trim() : "";
    if (fix && current) {
      const lines = current.split("\n");
      lines[lines.length - 1] = withQuantity(lines[lines.length - 1], fix);
      const list = lines.join("\n");
      await saveVars(db, run, { ...run.vars, [listVar]: list, [`${listVar}_numbered`]: numberLines(list), [`${listVar}_last`]: lines.at(-1) });
      await sendEngineText(db, run, currentNode.node_key, `Corregido ✅ ${lines.at(-1)}\n¿Algo más?`, "quantity_corrected");
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "Cualquiera" after the models or a "¿qué tipo?" (Nov 11): any will
    // do — said on the last line, for the advisor who picks one.
    const anyNote = anyModelNote(message.text);
    if (anyNote && current) {
      const lines = current.split("\n");
      if (!lines[lines.length - 1].includes(`(${anyNote})`)) lines[lines.length - 1] = `${lines[lines.length - 1]} (${anyNote})`;
      const list = lines.join("\n");
      await saveVars(db, run, { ...run.vars, [listVar]: list, [`${listVar}_numbered`]: numberLines(list), [`${listVar}_last`]: lines.at(-1) });
      await sendEngineText(
        db,
        run,
        currentNode.node_key,
        `Anotado ✅ ${lines.at(-1)} ¿Algo más?`,
        "any_model",
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "Corregir" typed (or an old button): to the correction step.
    if (isCorrectionRequest(message.text)) {
      const editNode = [...nodes.values()].find((n) => n.node_type === "collect_input" && !!(n.config as { edit_list_var?: string }).edit_list_var);
      const hasList = typeof run.vars[listVar] === "string" && (run.vars[listVar] as string).trim();
      if (editNode && hasList) {
        const outcome = await advanceFromNodeKey(db, run, editNode.node_key, nodes);
        return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
      }
      await sendEngineText(db, run, currentNode.node_key, "Aún no tiene productos anotados 🙂 Escríbame lo que necesita.", "nothing_to_correct");
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "Quiero hablar con alguien" while ordering or registering: a person
    // is told right away; the list stays.
    if (isHumanRequest(message.text)) {
      await alertTeamOfTrouble(db, run, "human_request", message.text);
      await sendEngineText(
        db,
        run,
        currentNode.node_key,
        `Claro 🙂 Ya le aviso a un compañero; le escribe ${whenAnswered(bizForRules)}.`,
        "human_request_alerted",
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "Ok gracias" after asking for a person: they're waiting for that
    // person, not about to type the next product.
    if (isAckOnly(message.text) && Array.isArray(run.vars.__trouble_alerts) && run.vars.__trouble_alerts.length > 0) {
      const lastAt = typeof run.vars.__ack_after_alert_at === "string" ? new Date(run.vars.__ack_after_alert_at).getTime() : 0;
      if (/gracias/.test(normalizeForMatch(message.text)) && Date.now() - lastAt > 10 * 60_000) {
        await saveVars(db, run, { ...run.vars, __ack_after_alert_at: new Date().toISOString() });
        await sendEngineText(db, run, currentNode.node_key, "¡Con gusto! 🙂", "ack_after_alert");
      }
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "Es solo una cotización" while writing the list: said on the order
    // (the card shows it), not a product.
    if (current && !/\d/.test(message.text) && isQuoteOnly(message.text)) {
      await saveVars(db, run, { ...run.vars, __quote_only: true });
      await sendEngineText(
        db,
        run,
        currentNode.node_key,
        "Listo, se la paso como *cotización* 🙂 ¿Algo más?",
        "quote_only_noted",
      );
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    // "Gracias" with nothing on the list is a goodbye, not "next product".
    const nothingYet = !(typeof run.vars[listVar] === "string" && (run.vars[listVar] as string).trim());
    const reply = isAckOnly(message.text) && isRegistrationAsk(nodes, currentNode.node_key)
        ? "Solo me falta saber a nombre de quién hago la factura. Si no la necesita, escriba *consumidor final* 🙂"
        : isAckOnly(message.text)
        ? nothingYet && /gracias/.test(normalizeForMatch(message.text)) ? bizForRules.texts.thanksReply : bizForRules.texts.orderAck
        : null;
    if (reply) {
      await sendEngineText(db, run, currentNode.node_key, reply, "not_an_order_line");
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
  }

  // A price/total question ("cuánto es", "cuánto le debo"...) is
  // handled before anything else can claim the message — otherwise it
  // either lands in the running order as if it were another item
  // (collect_input/ask_more) or, worse, "¿cuánto es para transferir?"
  // gets misread as choosing Transferencia at the payment step, since
  // it contains "transf". Answer it and stay put; don't advance.
  if (message.kind === "text") {
    const priceReply =
      currentNode.node_type === "collect_input"
        ? (currentNode.config as unknown as CollectInputNodeConfig).price_question_reply
        : currentTextFallback?.price_question_reply;
    if (priceReply && isPriceQuestion(message.text)) {
      try {
        await engineSendText({
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: interpolateVars(priceReply, run.vars),
        });
        await logEvent(db, run.id, "message_sent", currentNode.node_key, {
          reason: "price_question_reply",
        });
      } catch (err) {
        await logEvent(db, run.id, "error", currentNode.node_key, {
          reason: "price_question_reply_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
  }

  // A general "about the business" question (schedule, location,
  // general range of products — "cual son sus horarios de atencion")
  // gets the same treatment as a price question above: answer it and
  // stay put, instead of it landing in the running order as if it
  // were another item. Checked after the price-question intercept so
  // a price question phrased ambiguously still hits that one first.
  if (message.kind === "text") {
    const generalReply =
      currentNode.node_type === "collect_input"
        ? (currentNode.config as unknown as CollectInputNodeConfig).general_info_reply
        : currentTextFallback?.general_info_reply;
    if (generalReply && isGeneralQuestion(message.text)) {
      try {
        await engineSendText({
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: interpolateVars(generalReply, run.vars),
        });
        await logEvent(db, run.id, "message_sent", currentNode.node_key, {
          reason: "general_info_reply",
        });
      } catch (err) {
        await logEvent(db, run.id, "error", currentNode.node_key, {
          reason: "general_info_reply_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
  }

  // Two ways a reply can advance:
  //   1. Interactive button/list tap on a send_buttons/send_list node.
  //   2. Text reply on a collect_input node — capture into vars.
  //
  // Everything else falls through to the fallback policy below.
  let matched: string | null = null;
  let debounceMs: number | undefined;

  // A collect_input node with disambiguate_products may have paused
  // this exact node waiting on a product pick (see
  // tryStartProductDisambiguation). Whatever comes in next resolves
  // or discards that pending pick, so it's cleared up front — a tap
  // resolves it into the capture that would otherwise have happened;
  // anything else (a stale tap, or the customer typing instead of
  // tapping) just drops it and falls through to the branches below,
  // where a text reply re-enters the disambiguation check fresh.
  // List corrections — see CollectInputNodeConfig.edit_list_var and
  // SendButtonsNodeConfig buttons' check_duplicates_var.
  // The customer is answering the service advisor's question.
  const pendingGuide = run.vars.__pending_guide as PendingGuide | undefined;
  if (pendingGuide && pendingGuide.node_key === currentNode.node_key) {
    // A tap on "🛒 Solo comprarlo" / "🔧 Que lo instalen".
    if (message.kind === "interactive_reply" && message.reply_id === `${GUIDE_BUY_PREFIX}${run.id}`) {
      const redirect = (currentNode.config as NodeSideEffectsConfig).purchase_redirect;
      if (redirect) return switchToPurchase(db, run, nodes, currentNode.node_key, redirect, "");
    }
    if (message.kind === "interactive_reply" && message.reply_id === `${GUIDE_INSTALL_PREFIX}${run.id}`) {
      const answers = [...pendingGuide.answers, { q: pendingGuide.question, a: "Quiere que un técnico se lo instale" }];
      const guided = await runServiceGuide(db, run, currentNode, nodes, answers);
      return { consumed: true, flow_run_id: run.id, outcome: guided.outcome };
    }
    if (message.kind === "text" && message.text.trim()) {
      const answers = [...pendingGuide.answers, { q: pendingGuide.question, a: message.text.trim() }];
      const guided = await runServiceGuide(db, run, currentNode, nodes, answers);
      return { consumed: true, flow_run_id: run.id, outcome: guided.outcome };
    }
    if (message.kind === "image") {
      // A photo of the problem in the middle of the questions: keep it.
      const photoVar = `${(currentNode.config as unknown as CollectInputNodeConfig).var_key}_fotos`;
      const prev = typeof run.vars[photoVar] === "string" ? `${run.vars[photoVar]}\n` : "";
      await saveVars(db, run, { ...run.vars, [photoVar]: `${prev}${message.media_url}` });
      await sendEngineText(db, run, currentNode.node_key, `📸 ¡Gracias por la foto! ${pendingGuide.question}`, "service_guide_photo");
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
  }

  // "Gracias" / "ok" in front of the list to confirm isn't a correction.
  if (
    message.kind === "text" &&
    currentTextFallback?.edit_list_var &&
    !run.vars.__pending_line_edit &&
    !run.vars.__pending_list_answer &&
    isAckOnly(message.text)
  ) {
    await sendEngineText(db, run, currentNode.node_key, "🙂 ¿Le envío su pedido así? Toque *✅ Confirmar pedido*.", "list_ack_hint");
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }
  // The website's chat button sends "Necesito más información sobre
  // ferrotiendaec.com": a greeting, not a product.
  if (message.kind === "text" && isWebsiteChatGreeting(message.text)) {
    await sendEngineText(db, run, currentNode.node_key, "¡Hola! 👋 Con gusto le ayudo. ¿Qué producto busca o qué información necesita?", "website_greeting");
    return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
  }

  const listResult = await handleListEditing(db, run, currentNode, message, nodes);
  if (listResult) return listResult;

  // The customer is answering the question clarifyCapturedBatch asked.
  // A text answer is folded into those lines and the run moves on (no
  // second question, ever); anything else just drops the question —
  // the lines already stand as reviewed.
  const pendingClarification = run.vars.__pending_clarification as
    | PendingClarification
    | undefined;
  if (pendingClarification) {
    const restVars: Record<string, unknown> = { ...run.vars };
    delete restVars.__pending_clarification;
    // "Listo", "nada más" instead of an answer: they're done — the line
    // stays as written and the order moves on.
    const nextNode = nodes.get(pendingClarification.next_node_key);
    // ("No" answers the question.)
    const done =
      message.kind === "text" && nextNode?.node_type === "send_buttons" && normalizeForMatch(message.text) !== "no"
        ? optionByText(nextNode, message.text)
        : null;
    if (done && nextNode && message.kind === "text") {
      await saveVars(db, run, restVars);
      await advanceCurrentNodeKey(db, run.id, currentNode.node_key, nextNode.node_key);
      const moved = { ...run, vars: restVars, current_node_key: nextNode.node_key };
      return handleReplyForActiveRun(
        db,
        moved,
        { kind: "interactive_reply", reply_id: done.reply_id, reply_title: message.text, meta_message_id: `${message.meta_message_id}#done` },
        nodes,
      );
    }
    if (message.kind === "text" && message.text.trim()) {
      const answer = message.text.trim();
      const answered = await applyClarificationAnswer(
        db,
        run.account_id,
        run.conversation_id,
        { lines: pendingClarification.lines, question: pendingClarification.question, answer },
      );
      // AI unavailable: keep the answer next to the last line rather
      // than lose it — the clerk reads the list, not a model.
      const newLines = answered?.lines ?? [
        ...pendingClarification.lines.slice(0, -1),
        `${pendingClarification.lines.at(-1)} (${answer})`,
      ];
      let vars = withReplacedLines(
        restVars,
        pendingClarification.var_key,
        pendingClarification.lines.length,
        newLines,
      );
      // Answered: a few real models, and the advisor takes it from there.
      const models = answered && (await bizOf(db, run.account_id)).aiFeatures.modelOptions
        ? await modelOptionsNote(db, run.account_id, answered.lines, answered.search, modelsShown(run.vars))
        : null;
      if (models?.note) {
        vars = {
          ...vars,
          [`${pendingClarification.var_key}_cross_sell`]: models.note,
          __models_shown: [...modelsShown(run.vars), ...models.shown],
        };
      }
      await db.from("flow_runs").update({ vars, reprompt_count: 0 }).eq("id", run.id);
      run.vars = vars;
      run.reprompt_count = 0;
      await logEvent(db, run.id, "node_entered", currentNode.node_key, {
        clarification_applied: answered !== null,
      });
      const outcome = await advanceFromNodeKey(db, run, pendingClarification.next_node_key, nodes);
      return { consumed: true, flow_run_id: run.id, outcome: outcome.outcome };
    }
    await db.from("flow_runs").update({ vars: restVars }).eq("id", run.id);
    run.vars = restVars;
  }

  const pendingDisambiguation = run.vars.__pending_disambiguation as
    | PendingDisambiguation
    | undefined;
  if (pendingDisambiguation) {
    const restVars: Record<string, unknown> = { ...run.vars };
    delete restVars.__pending_disambiguation;
    run.vars = restVars;
    const candidateIds = Object.keys(pendingDisambiguation.candidates);
    // A tap, or the row's number typed ("2"); one past the candidates is
    // the trailing "No es ninguno" row.
    let pickedId: string | undefined;
    if (message.kind === "interactive_reply") {
      pickedId = message.reply_id;
    } else if (message.kind === "text") {
      const index = parseOptionNumber(message.text);
      if (index !== null) {
        pickedId =
          index === candidateIds.length ? NONE_OF_THESE_ID : candidateIds[index];
      }
    }
    const pickedName = pickedId ? pendingDisambiguation.candidates[pickedId] : undefined;
    const pickedText =
      pickedId === NONE_OF_THESE_ID
        ? pendingDisambiguation.original_text
        : pickedName
          ? pendingDisambiguation.quantity
            ? `${pendingDisambiguation.quantity} ${pickedName}`
            : pickedName
          : undefined;
    if (pickedText) {
      matched = await captureTextIntoVar(db, run, currentNode.node_key, {
        var_key: pendingDisambiguation.var_key,
        append: pendingDisambiguation.append,
        lowercase: pendingDisambiguation.lowercase,
        cross_sell: pendingDisambiguation.cross_sell,
        next_node_key: pendingDisambiguation.next_node_key,
        text: pickedText,
      });
      // Resolving an ambiguity IS the "reply now" signal — no debounce.
    } else if (message.kind === "text" && pendingDisambiguation.original_text) {
      // They moved on and typed the next item instead of picking one
      // (common when listing items quickly). Keep the unresolved item as
      // written rather than dropping it, then handle this new text
      // normally below — the advance is left to that new text.
      await captureTextIntoVar(db, run, currentNode.node_key, {
        var_key: pendingDisambiguation.var_key,
        append: pendingDisambiguation.append,
        lowercase: pendingDisambiguation.lowercase,
        cross_sell: false,
        next_node_key: pendingDisambiguation.next_node_key,
        text: pendingDisambiguation.original_text,
      });
    }
  }

  if (matched !== null) {
    // Resolved via a disambiguation pick above — skip the rest of the
    // matching chain entirely.
  } else if (
    message.kind === "interactive_reply" &&
    (currentNode.node_type === "send_buttons" ||
      currentNode.node_type === "send_list")
  ) {
    matched = matchReplyId(currentNode, message.reply_id);
    if (matched && currentNode.node_type === "send_buttons") {
      const tapped = (currentNode.config as unknown as SendButtonsNodeConfig).buttons.find(
        (b) => b.reply_id === message.reply_id,
      );
      if (
        tapped?.check_duplicates_var &&
        (await askAboutDuplicates(db, run, currentNode, tapped.check_duplicates_var))
      ) {
        return { consumed: true, flow_run_id: run.id, outcome: "awaiting_clarification" };
      }
    }
    if (matched) {
      // Remember which option was tapped as `{{vars.<node_key>_choice}}`
      // (e.g. "Efectivo" on ask_payment), so later text — above all the
      // handoff note staff receive — can say what the customer chose.
      // Without this a button path left no trace in vars at all.
      const choiceVars = {
        ...run.vars,
        [`${currentNode.node_key}_choice`]: message.reply_title,
      };
      const { error } = await db
        .from("flow_runs")
        .update({ vars: choiceVars })
        .eq("id", run.id);
      if (!error) run.vars = choiceVars;
    }
  } else if (
    message.kind === "text" &&
    currentNode.node_type === "collect_input" &&
    ((currentNode.config as unknown as CollectInputNodeConfig).accept !== "image" ||
      (currentNode.config as unknown as CollectInputNodeConfig).optional)
  ) {
    // `accept: "image", optional: true` also lands here for a text
    // reply — live-testing showed a hard block on the transfer receipt
    // stalls the conversation (the customer often hasn't gone and made
    // the bank transfer yet). Whatever they typed is captured as-is
    // instead of silently discarded, and the run advances rather than
    // reprompting for the photo.
    const cfg = currentNode.config as unknown as CollectInputNodeConfig;
    // A reply that doesn't pass the node's validation (e.g. a pasted
    // order summary where a cédula was asked) leaves `matched` null, so
    // the fallback policy re-asks with prompt_text.
    let validated = extractValidInput(cfg, message.text);
    // "listo" / "no tengo" where an optional photo was asked: no photo.
    if (
      validated !== null && cfg.accept === "image" && cfg.optional &&
      (isAckOnly(validated) || /^(no|no tengo|sin foto|ninguna|nada)b/.test(normalizeForMatch(validated)))
    ) {
      validated = "(sin foto)";
    }
    if (validated !== null) {
      const disambiguation = await tryStartProductDisambiguation(
        db,
        run,
        currentNode,
        cfg,
        validated,
      );
      if (disambiguation) return disambiguation;
      matched = await captureTextIntoVar(db, run, currentNode.node_key, {
        var_key: cfg.var_key,
        append: cfg.append,
        lowercase: cfg.lowercase,
        cross_sell: cfg.cross_sell,
        next_node_key: cfg.next_node_key,
        text: validated,
      });
      debounceMs = cfg.debounce_ms;
      if (matched && cfg.ai_guide) {
        const guided = await runServiceGuide(db, run, currentNode, nodes, []);
        return { consumed: true, flow_run_id: run.id, outcome: guided.outcome };
      }
    }
  } else if (message.kind === "form_reply" && currentCollectCfg) {
    // A submitted in-chat form: all its answers as one capture, plus one
    // var per field.
    const cfg = currentCollectCfg;
    matched = await captureTextIntoVar(db, run, currentNode.node_key, {
      var_key: cfg.var_key,
      append: cfg.append,
      lowercase: false,
      cross_sell: false,
      next_node_key: cfg.next_node_key,
      text: formatFormReply(message.data, cfg.form?.labels),
    });
    if (matched) {
      const fieldVars: Record<string, unknown> = { ...run.vars };
      for (const [field, value] of Object.entries(message.data)) {
        fieldVars[`${cfg.var_key}_${field}`] = value;
      }
      await saveVars(db, run, fieldVars);
    }
  } else if (
    message.kind === "order" &&
    (currentCollectCfg?.append === true || currentTextFallback?.append === true)
  ) {
    // A catalog cart lands wherever typed order lines would (an
    // order-list collect_input, or a send_buttons text_fallback like
    // "¿algo más?"). No disambiguation — the items are exact catalog
    // picks — and no debounce: a cart is one complete message.
    const target = (currentCollectCfg?.append ? currentCollectCfg : currentTextFallback)!;
    // Lines read from a photo or a sentence can include liquor too.
    const allLines = message.text.split("\n").map((l) => l.trim()).filter(Boolean);
    const allowed = allLines.filter((l) => !isBlockedProduct(bizForRules, l));
    if (allowed.length < allLines.length) {
      await sendEngineText(db, run, currentNode.node_key, bizForRules.blockedProducts.reply, "alcohol_declined");
    }
    if (allowed.length === 0) {
      return { consumed: true, flow_run_id: run.id, outcome: "no_match" };
    }
    matched = await captureTextIntoVar(db, run, currentNode.node_key, {
      var_key: target.var_key,
      append: true,
      lowercase: false,
      cross_sell: false,
      next_node_key: target.next_node_key,
      text: allowed.join("\n"),
    });
  } else if (
    message.kind === "image" &&
    currentNode.node_type === "collect_input" &&
    (currentNode.config as unknown as CollectInputNodeConfig).accept === "image"
  ) {
    const cfg = currentNode.config as unknown as CollectInputNodeConfig;
    matched = await captureTextIntoVar(db, run, currentNode.node_key, {
      var_key: cfg.var_key,
      append: cfg.append,
      lowercase: false,
      cross_sell: false,
      next_node_key: cfg.next_node_key,
      text: message.media_url,
    });
  } else if (message.kind === "text" && currentTextFallback) {
    // Customers reliably keep typing instead of tapping a button —
    // most commonly to list another item after "¿algo más?". Route
    // that text into the configured var/next node (see
    // SendButtonsNodeConfig.text_fallback) instead of letting it fall
    // to the fallback policy's reprompt, which would silently discard
    // whatever they just said. Same for a list-style menu.
    const fallbackCfg = currentTextFallback;
    const disambiguation = await tryStartProductDisambiguation(
      db,
      run,
      currentNode,
      fallbackCfg,
      message.text,
    );
    if (disambiguation) return disambiguation;
    matched = await captureTextIntoVar(db, run, currentNode.node_key, {
      var_key: fallbackCfg.var_key,
      append: fallbackCfg.append,
      lowercase: fallbackCfg.lowercase,
      cross_sell: fallbackCfg.cross_sell,
      next_node_key: fallbackCfg.next_node_key,
      text: message.text,
    });
    debounceMs = fallbackCfg.debounce_ms;
  }

  if (matched) {
    // Reset reprompt count on a successful match. Skip the write when
    // already 0 — the collect_input capture branch above already
    // zeroed it, and interactive-reply matches against a fresh run
    // (post-prior-reset) are also already 0. The previous re-read of
    // the whole row was needed only because we weren't mirroring the
    // capture UPDATE into the in-memory `run`; now that we do, the
    // local copy is the source of truth.
    if (run.reprompt_count !== 0) {
      const { error } = await db
        .from("flow_runs")
        .update({ reprompt_count: 0 })
        .eq("id", run.id);
      if (!error) run.reprompt_count = 0;
    }

    if (debounceMs && debounceMs > 0) {
      // Capture already landed above — only the reply + advance is
      // deferred, so nothing the customer said is at risk of being
      // lost even if the process restarts before the timer fires.
      scheduleDebouncedAdvance(db, run.id, currentNode.node_key, matched, nodes, debounceMs);
      return { consumed: true, flow_run_id: run.id, outcome: "debounced" };
    }

    // Typed lines, and lines the AI read from a sentence, an audio or a
    // photo (an "order" without catalog items) — not a catalog cart.
    const reviewable = message.kind === "text" || (message.kind === "order" && message.items.length === 0);
    if (reviewable && (await clarifyCapturedBatch(db, run, currentNode))) {
      return { consumed: true, flow_run_id: run.id, outcome: "awaiting_clarification" };
    }
    const outcome = await advanceFromNodeKey(db, run, matched, nodes);
    return {
      consumed: true,
      flow_run_id: run.id,
      outcome: outcome.outcome,
    };
  }

  // No match → fallback. Apply the policy.
  const policy = resolveFallbackPolicy(
    (await loadFlow(db, run.flow_id))?.fallback_policy,
  );
  const newReprompts = run.reprompt_count + 1;
  await db
    .from("flow_runs")
    .update({ reprompt_count: newReprompts })
    .eq("id", run.id);

  const action = decideFallback({ policy, reprompt_count: newReprompts });
  await logEvent(db, run.id, "fallback_fired", run.current_node_key, {
    action: action.type,
    reprompt_count: newReprompts,
  });
  if (action.type === "ignore") {
    // Don't consume — let automations have a shot at it.
    return { consumed: false, flow_run_id: run.id, outcome: "no_match" };
  }
  if (action.type === "reprompt") {
    // Re-send the same prompt. Same node, no current_node_key change.
    if (message.kind === "text" && currentTextFallback) {
      // A text_fallback node accepts ANY non-empty text, so landing
      // here means the capture write itself failed (see
      // captureTextIntoVar) — not that the customer said something
      // unparseable. Re-sending the node's own prompt would look
      // identical to the "got it" message on a successful loop and
      // falsely tell the customer their item was recorded. Say so
      // honestly instead and ask them to repeat it.
      try {
        await engineSendText({
          accountId: run.account_id,
          userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text: (await bizOf(db, run.account_id)).texts.captureFailed,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", currentNode.node_key, {
          reason: "reprompt_send_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (currentNode.node_type === "send_buttons") {
      await sendButtonsAndSuspend(db, run, currentNode);
    } else if (currentNode.node_type === "send_list") {
      await sendListAndSuspend(db, run, currentNode);
    } else if (currentNode.node_type === "collect_input") {
      // Customer typed something we couldn't accept (empty after trim,
      // or var_key missing — rare). Re-send the prompt so they try again
      // (a node without one asks the generic "didn't get that").
      const cfg = currentNode.config as unknown as CollectInputNodeConfig;
      try {
        await engineSendText({
          accountId: run.account_id,
    userId: run.user_id,
          conversationId: run.conversation_id!,
          contactId: run.contact_id!,
          text:
            interpolateVars(cfg.reprompt_text ?? "", run.vars).trim() ||
            interpolateVars(cfg.prompt_text ?? "", run.vars).trim() ||
            (await bizOf(db, run.account_id)).texts.captureFailed,
        });
      } catch (err) {
        await logEvent(db, run.id, "error", currentNode.node_key, {
          reason: "reprompt_send_failed",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { consumed: true, flow_run_id: run.id, outcome: "fallback_fired" };
  }
  if (action.type === "handoff") {
    if (run.conversation_id) {
      await db
        .from("conversations")
        .update({ status: "pending", updated_at: new Date().toISOString() })
        .eq("id", run.conversation_id);
    }
    await logEvent(db, run.id, "handoff", run.current_node_key, {
      reason: "fallback_exhausted",
    });
    await endRun(db, run.id, "handed_off", "fallback_exhausted");
    // This path used to end silently: the customer got no reply at all
    // and no one on staff was told, so the conversation just sat in
    // "pending" until somebody happened to open the inbox.
    await sendEngineText(
      db,
      run,
      run.current_node_key,
      (await bizOf(db, run.account_id)).texts.fallbackHandoff,
      "fallback_handoff_ack",
    );
    const orderSoFar =
      typeof run.vars.order_text === "string" && run.vars.order_text.trim()
        ? ` Pedido hasta ahora: ${run.vars.order_text}`
        : "";
    await notifyHandoff(db, run, run.current_node_key, {
      summary: `El bot no logró entender al cliente (paso "${run.current_node_key}").${orderSoFar}`,
    });
    return { consumed: true, flow_run_id: run.id, outcome: "handed_off" };
  }
  // action.type === 'end'
  await endRun(db, run.id, "completed", "fallback_exhausted_end");
  return { consumed: true, flow_run_id: run.id, outcome: "completed" };
}

/** A var filled before the run reached its question (see `__prefilled`). */
function prefilledVar(run: FlowRunRow, key: string | undefined): boolean {
  const list = run.vars.__prefilled;
  const value = key ? run.vars[key] : undefined;
  return !!key && Array.isArray(list) && list.includes(key) && typeof value === "string" && !!value.trim();
}

type ListRow = { title?: string; reply_id?: string; aliases?: string[]; next_node_key?: string };

function listRows(node: FlowNodeRow | undefined): ListRow[] {
  const cfg = node?.config as { sections?: { rows?: ListRow[] }[] } | undefined;
  return (cfg?.sections ?? []).flatMap((s) => s.rows ?? []);
}

const SERVICE_FILLER = new Set(
  "hola buenas buenos buen dia dias tardes noches necesito necesitaria busco requiero quiero quisiera un una el la de por favor urgente".split(" "),
);

/**
 * "Plomero", "necesito un electricista": a word of the service menu (Mi
 * negocio → serviceBoard.entryNode, e.g. "Gasfitería" with alias
 * "plomero") on its own starts that kind of request directly.
 */
async function startAtServiceWord(
  db: AdminClient,
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
): Promise<DispatchInboundResult | null> {
  if (input.message.kind !== "text") return null;
  const rest = normalizeForMatch(input.message.text).split(" ").filter((w) => w && !SERVICE_FILLER.has(w)).join(" ");
  if (!rest || rest.split(" ").length > 3) return null;
  const biz = await bizOf(db, input.accountId);
  const entryKey = biz.serviceBoard.entryNode;
  const flow = entryKey ? await findDefaultEntryFlow(db, input.accountId) : null;
  if (!flow || !entryKey) return null;
  const nodes = await loadAllNodes(db, flow.id);
  const row = listRows(nodes.get(entryKey)).find(
    (r) => r.next_node_key && nodes.has(r.next_node_key) && (r.aliases ?? []).some((a) => normalizeForMatch(a) === rest),
  );
  if (!row) return null;
  return startNewRun(db, flow, input, nodes, {
    startAt: row.next_node_key,
    vars: { [`${entryKey}_choice`]: row.title ?? rest },
  });
}

/**
 * The summary a web store's "ask for a technician" form has the customer
 * send. Starts the home-service request with what came in it (kind of
 * job, sector, day) marked as answered, so the bot only asks for the
 * photo; the number is the web's code.
 */
async function startWebServiceRequest(
  db: AdminClient,
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
): Promise<DispatchInboundResult | null> {
  if (input.message.kind !== "text") return null;
  const req = parseWebServiceRequest(input.message.text);
  if (!req) return null;
  const biz = await bizOf(db, input.accountId);
  const entryKey = biz.serviceBoard.entryNode;
  const flow = entryKey ? await findDefaultEntryFlow(db, input.accountId) : null;
  if (!flow || !entryKey) return null;
  const nodes = await loadAllNodes(db, flow.id);
  const entry = nodes.get(entryKey);
  if (!entry) return null;
  const said = normalizeForMatch(req.service);
  const row = listRows(entry).find(
    (r) => normalizeForMatch(r.title ?? "") === said || (r.aliases ?? []).some((a) => normalizeForMatch(a) === said),
  );
  const fallback = (entry.config as { text_fallback?: { var_key?: string; next_node_key?: string } }).text_fallback;
  const startAt = row?.next_node_key ?? fallback?.next_node_key;
  if (!startAt || !nodes.has(startAt)) return null;

  // Walk the request's questions and fill the ones the form answered.
  const problemVar = fallback?.var_key ?? "svc_problema";
  const job = [req.job, req.detail].filter(Boolean).join(". ") || req.service;
  const vars: Record<string, unknown> = {
    [`${entryKey}_choice`]: row?.title ?? req.service,
    [problemVar]: job,
    [`${problemVar}_resumen`]: req.job ? `${req.service} — ${req.job}` : req.service,
    service_number: req.code,
    web_service_ref: req.code,
  };
  const prefilled = [problemVar];
  let key: string | undefined = startAt;
  for (let i = 0; key && i < 15; i++) {
    const node = nodes.get(key);
    if (!node) break;
    const cfg = node.config as { var_key?: string; next_node_key?: string; text_fallback?: { var_key?: string; next_node_key?: string } };
    const varKey = node.node_type === "collect_input" ? cfg.var_key : cfg.text_fallback?.var_key;
    if (varKey && req.sector && /direccion|ubicacion|sector|address/.test(varKey) && !prefilled.includes(varKey)) {
      vars[varKey] = `Sector: ${req.sector}`;
      prefilled.push(varKey);
    } else if (varKey && req.when && /horario|dia|fecha|cuando/.test(varKey) && !prefilled.includes(varKey)) {
      vars[varKey] = req.when;
      prefilled.push(varKey);
    }
    if (node.node_type === "handoff") break;
    key = cfg.next_node_key ?? cfg.text_fallback?.next_node_key;
  }
  vars.__prefilled = prefilled;

  const active = await loadActiveRunForContact(db, input.accountId, input.contactId);
  if (active) await endRun(db, active.id, "timed_out", "superseded_by_web_service");
  const start = await customerStartVars(db, input.accountId, input.contactId);
  const confirm = renderText(biz.texts.webServiceReceived, {
    nombre: String(start.contact_name ?? ""),
    codigo: req.code,
    servicio: String(vars[`${problemVar}_resumen`]),
  }).trim();
  if (confirm) {
    try {
      await engineSendText({
        accountId: input.accountId,
        userId: input.userId,
        conversationId: input.conversationId,
        contactId: input.contactId,
        text: confirm,
      });
    } catch (err) {
      console.error("[flows] web service confirmation failed:", err);
    }
  }
  return startNewRun(db, flow, input, nodes, { startAt, vars });
}

/** Lines answered recently, so a second "hola, juguetes" isn't answered twice. */
const recentLineAnswers = new Map<string, number>();

/**
 * A campaign line (Mi negocio → adLines) named by the ad the customer
 * came from or by their first message: the line's answer, its pictures
 * from the media library, the catalog button, and — for a line that needs
 * advice (gifts, toys, parties) — a person asked to help.
 */
async function answerAdLine(
  db: AdminClient,
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
): Promise<DispatchInboundResult | null> {
  if (input.message.kind !== "text") return null;
  const biz = await bizOf(db, input.accountId);
  const line = adLineOf(biz.adLines, input.message.text, input.referral);
  if (!line) return null;
  const onceKey = `${input.contactId}|${line.key}`;
  if (Date.now() - (recentLineAnswers.get(onceKey) ?? 0) < 6 * 3_600_000) return null;
  recentLineAnswers.set(onceKey, Date.now());
  const send = {
    accountId: input.accountId,
    userId: input.userId,
    conversationId: input.conversationId,
    contactId: input.contactId,
  };
  await tagContact(db, { ...send, tagName: lineTag(line.key), color: "#ec4899" }).catch((err) =>
    console.error("[flows] line tag failed:", err),
  );
  const start = await customerStartVars(db, input.accountId, input.contactId);
  try {
    await engineSendText({ ...send, text: renderText(line.reply, { nombre: String(start.contact_name ?? "") }).trim() });
    if (line.photoTag) {
      const pieces = (await listLibrary(db, input.accountId, localDate(biz.utcOffsetHours)).catch(() => []))
        .filter((p) => p.tags.includes(line.photoTag) && p.mime_type.startsWith("image/"))
        .slice(0, 3);
      for (const p of pieces) await engineSendMedia({ ...send, kind: "image", link: p.url, caption: p.caption ?? undefined });
    }
    const link = await catalogLink(db, input.accountId, input.contactId, input.conversationId);
    const lead = renderText(biz.texts.adLineCatalog, { catalogo: `*${biz.shopName}*` }).trim();
    if (link && lead) {
      await engineSendCtaUrl({ ...send, bodyText: lead, buttonText: biz.shopButton, url: link });
    }
  } catch (err) {
    console.error("[flows] campaign line answer failed:", err);
  }
  if (line.toPerson) {
    const { data: contact } = await db.from("contacts").select("name, phone").eq("id", input.contactId).maybeSingle();
    const c = contact as { name?: string | null; phone?: string | null } | null;
    const phone = c?.phone ? localPhone(c.phone.replace(/^\+/, ""), biz.phoneCountryCode) : "";
    const said = input.message.text.replace(/\s+/g, " ").slice(0, 160);
    await notifyAccountInApp(db, {
      accountId: input.accountId,
      conversationId: input.conversationId,
      contactId: input.contactId,
      title: `📣 Cliente de la campaña ${line.key}: ${c?.name?.trim() || "Cliente"}${phone ? ` (${phone})` : ""}`,
      body: `Escribió: "${said}". Ayúdele a elegir por aquí.`,
    });
    await notifyStaffOfHandoff(db, {
      accountId: input.accountId,
      contactName: c?.name?.trim() || "Cliente",
      summary: `📣 CAMPAÑA ${line.key.toUpperCase()} — ${phone}\n"${said}"\n👉 Ayúdele a elegir`,
      conversationId: input.conversationId,
    }).catch(() => null);
    // A person helps from here: the chat AI steps aside.
    await db
      .from("conversations")
      .update({ status: "pending", ai_autoreply_disabled: true, updated_at: new Date().toISOString() })
      .eq("id", input.conversationId);
  }
  return { consumed: true, outcome: "no_match" };
}

/**
 * The catalog's name typed with no conversation open: open the main menu
 * silently and take the word as the menu choice (its row alias), so the
 * customer gets the catalog button — with its picture — without the menu
 * first. Only when the menu really has that word as an option.
 */
async function startAtShopKeyword(
  db: AdminClient,
  input: DispatchInboundInput & { isFirstInboundMessage: boolean },
): Promise<DispatchInboundResult | null> {
  if (input.message.kind !== "text") return null;
  const biz = await bizOf(db, input.accountId);
  const said = shopKeywordOf(biz, input.message.text);
  if (!said) return null;
  const flow = await findDefaultEntryFlow(db, input.accountId);
  if (!flow?.entry_node_id) return null;
  const nodes = await loadAllNodes(db, flow.id);
  const entry = nodes.get(flow.entry_node_id);
  const rows = ((entry?.config as { sections?: { rows?: { aliases?: string[] }[] }[] } | undefined)?.sections ?? [])
    .flatMap((s) => s.rows ?? []);
  if (!rows.some((r) => (r.aliases ?? []).some((a) => normalizeForMatch(a).trim() === said))) return null;
  // The menu was skipped: "{{vars.shop_intro}}" on the catalog button
  // carries the greeting, the thanks and today's promotion instead.
  const start = await customerStartVars(db, input.accountId, input.contactId);
  const shopIntro = renderText(biz.texts.shopWelcome, {
    nombre: String(start.contact_name ?? ""),
    promo: String(start.promo ?? ""),
  }).trim();
  const started = await startNewRun(db, flow, input, nodes, {
    silent: true,
    vars: { shop_intro: shopIntro ? `${shopIntro}\n\n` : "" },
  });
  if (!started.flow_run_id) return started;
  const { data: run } = await db.from("flow_runs").select("*").eq("id", started.flow_run_id).maybeSingle();
  if (!run) return started;
  // Taken as the menu's own option (its alias), whatever words came around it.
  return handleReplyForActiveRun(db, run as FlowRunRow, { ...input.message, text: said }, nodes);
}

async function startNewRun(
  db: AdminClient,
  flow: FlowRow,
  input: DispatchInboundInput,
  nodes: Map<string, FlowNodeRow>,
  /**
   * Start somewhere other than the entry node, with some vars already
   * known; `silent` only opens the run at that node (nothing is sent) —
   * the next message continues there.
   */
  opts: { startAt?: string; vars?: Record<string, unknown>; silent?: boolean } = {},
): Promise<DispatchInboundResult> {
  const startAt = opts.startAt && nodes.has(opts.startAt) ? opts.startAt : flow.entry_node_id!;
  // Seed `vars.contact_name` up front so any node's `{{vars.contact_name}}`
  // (send_message/send_buttons text, prompt_text, etc.) can greet the
  // customer by name without every flow author needing a collect_input
  // step just to ask for a name we already have on file. Leading space
  // is baked into the value itself (" Juan" vs "") rather than the
  // template, so "¡Hola{{vars.contact_name}}!" reads naturally as
  // either "¡Hola Juan!" or "¡Hola!" without a second no-name template.
  // Best-effort: a lookup failure just means an unpersonalized greeting,
  // never a reason to fail the run.
  const greetVars = await customerStartVars(db, flow.account_id, input.contactId);

  // INSERT — partial unique index `idx_one_active_run_per_contact`
  // catches concurrent inserts with 23505. We catch and return as
  // consumed:true (the parallel webhook handles it).
  const { data: inserted, error: insErr } = await db
    .from("flow_runs")
    .insert({
      flow_id: flow.id,
      // Tenancy: NOT NULL post-017. The partial unique index
      // `idx_one_active_run_per_contact` is over (account_id,
      // contact_id) WHERE status='active', so two accounts sharing
      // a contact phone number each run their own flows independently.
      account_id: flow.account_id,
      // Audit: preserves the flow's author on the run row for log
      // attribution.
      user_id: flow.user_id,
      contact_id: input.contactId,
      conversation_id: input.conversationId,
      status: "active",
      current_node_key: startAt,
      vars: { ...(opts.vars ?? {}), ...greetVars },
    })
    .select("*")
    .maybeSingle();
  if (insErr) {
    // 23505 = unique_violation → another webhook is starting the run.
    const msg = insErr.message ?? "";
    if (msg.includes("23505") || msg.includes("duplicate key")) {
      return { consumed: true, outcome: "duplicate_inbound_ignored" };
    }
    console.error("[flows] startNewRun insert error:", insErr.message);
    return { consumed: false, outcome: "no_match" };
  }
  const run = inserted as FlowRunRow;
  await logEvent(db, run.id, "started", flow.entry_node_id, {
    flow_id: flow.id,
    trigger_type: flow.trigger_type,
    meta_message_id: input.message.meta_message_id,
  });

  // A keyword trigger is the customer explicitly typing a command
  // ("menu"/"ayuda"/"inicio") to reclaim self-service — most commonly
  // the "back to menu" escape hatch. If an earlier `handoff` node (e.g.
  // "hablar con alguien") left this conversation assigned to a human
  // and the AI permanently muted, that assignment would otherwise
  // outlive the customer's change of mind: every later free-text
  // message (an actual order) silently gets zero reply forever, since
  // `dispatchInboundToAiReply` bails out the moment `assigned_agent_id`
  // is set — the customer only ever sees this flow's own scripted
  // replies and never realizes the bot's LLM half died hours earlier.
  // Typing the keyword again is an unambiguous signal they want the
  // bot back, so clear the human handoff here rather than leaving it
  // sticky until an agent notices and manually reopens it.
  if (flow.trigger_type === "keyword" && input.conversationId) {
    await db
      .from("conversations")
      .update({
        assigned_agent_id: null,
        ai_autoreply_disabled: false,
        ai_handoff_summary: null,
      })
      .eq("id", input.conversationId);
  }
  // Bump the flow's execution counter — used by the builder UI to
  // surface "X runs since activation" on the flow card.
  //
  // Atomic RPC (migration 012) rather than read-modify-write: two
  // concurrent webhooks starting runs for different contacts on the
  // same flow would otherwise both read N and both write N+1, losing
  // a count. Mirrors the automations engine's use of
  // `increment_automation_execution_count` (migration 007).
  const { error: incErr } = await db.rpc("increment_flow_execution_count", {
    p_flow_id: flow.id,
  });
  if (incErr) {
    // Non-fatal — the run itself succeeded; only the counter is off.
    console.error("[flows] execution_count rpc error:", incErr.message);
  }

  // A catalog cart that opened the conversation is treated as the
  // customer's answer to the entry node (e.g. the greeting's "type your
  // order" text_fallback) rather than something to greet over. If the
  // entry node can't take an order list, fall back to a normal start —
  // the cart itself is still in the inbox for staff.
  if (opts.silent) {
    await advanceCurrentNodeKey(db, run.id, startAt, startAt);
    return { consumed: true, flow_run_id: run.id, outcome: "started" };
  }

  if (input.message.kind === "order" && startAt === flow.entry_node_id) {
    const entry = nodes.get(flow.entry_node_id!);
    const entryTakesOrder =
      (entry && textFallbackOf(entry)?.append === true) ||
      (entry?.node_type === "collect_input" &&
        (entry.config as unknown as CollectInputNodeConfig).append === true);
    if (entryTakesOrder) {
      const result = await handleReplyForActiveRun(db, run, input.message, nodes);
      return {
        ...result,
        outcome: result.outcome === "advanced" ? "started" : result.outcome,
      };
    }
  }

  // Run the advance loop starting from the entry (or requested) node.
  const outcome = await advanceFromNodeKey(db, run, startAt, nodes);
  return {
    consumed: true,
    flow_run_id: run.id,
    outcome: outcome.outcome === "advanced" ? "started" : outcome.outcome,
  };
}

/**
 * Starts a flow run triggered by something other than an inbound
 * WhatsApp message — today, a WooCommerce "order created" webhook
 * (see src/app/api/webhooks/woocommerce/[accountId]/route.ts). Mirrors
 * startNewRun's core (insert flow_runs, log, bump the execution
 * counter, advance from the entry node) but drops everything tied to
 * a real inbound message: there's no meta_message_id to log, and no
 * keyword-trigger handoff-clearing to do (this was never a customer
 * typing "menu" to reclaim the bot from a human).
 *
 * `args.vars` seeds the run alongside the usual `contact_name` lookup
 * — e.g. `{ order_id, order_total, payment_method, order_items_summary }`
 * for a WooCommerce order, so the flow's own nodes can reference
 * `{{vars.order_total}}` etc. immediately, with no collect_input
 * needed for data the webhook already has.
 *
 * Caller is responsible for resolving/creating the contact and
 * conversation first (account-scoped — this function trusts
 * `args.contactId`/`args.conversationId` are already correct for
 * `flowId`'s account) and for treating a `no_match` outcome as
 * "nothing sent, log and move on" rather than retrying — same
 * best-effort spirit as the rest of the flow engine.
 */
export async function startFlowRunForExternalEvent(
  db: AdminClient,
  flowId: string,
  args: {
    contactId: string;
    conversationId: string;
    vars: Record<string, unknown>;
    /**
     * End the contact's current active run (if any) instead of giving
     * up. A web order is more important than whatever chat the buyer
     * left half-way; a birthday greeting is not, so it stays off there.
     */
    supersedeActive?: boolean;
  },
): Promise<DispatchInboundResult> {
  const flow = await loadFlow(db, flowId);
  if (!flow || flow.status !== "active" || !flow.entry_node_id) {
    return { consumed: false, outcome: "no_match" };
  }
  const nodes = await loadAllNodes(db, flow.id);

  const greetVars = await customerStartVars(db, flow.account_id, args.contactId);

  if (args.supersedeActive) {
    const existing = await loadActiveRunForContact(db, flow.account_id, args.contactId);
    if (existing) await endRun(db, existing.id, "timed_out", "superseded_by_external_event");
  }

  const { data: inserted, error: insErr } = await db
    .from("flow_runs")
    .insert({
      flow_id: flow.id,
      account_id: flow.account_id,
      user_id: flow.user_id,
      contact_id: args.contactId,
      conversation_id: args.conversationId,
      status: "active",
      current_node_key: flow.entry_node_id,
      vars: { ...greetVars, ...args.vars },
    })
    .select("*")
    .maybeSingle();
  if (insErr) {
    // 23505 = unique_violation → this contact already has an active
    // run (idx_one_active_run_per_contact) — most likely they're mid
    // WhatsApp conversation with the bot already. Don't fight it.
    const msg = insErr.message ?? "";
    if (msg.includes("23505") || msg.includes("duplicate key")) {
      return { consumed: true, outcome: "duplicate_inbound_ignored" };
    }
    console.error("[flows] startFlowRunForExternalEvent insert error:", insErr.message);
    return { consumed: false, outcome: "no_match" };
  }
  const run = inserted as FlowRunRow;
  await logEvent(db, run.id, "started", flow.entry_node_id, {
    flow_id: flow.id,
    trigger_type: flow.trigger_type,
    source: "external_event",
  });

  const { error: incErr } = await db.rpc("increment_flow_execution_count", {
    p_flow_id: flow.id,
  });
  if (incErr) {
    console.error("[flows] execution_count rpc error:", incErr.message);
  }

  const outcome = await advanceFromNodeKey(db, run, flow.entry_node_id!, nodes);
  return {
    consumed: true,
    flow_run_id: run.id,
    outcome: outcome.outcome === "advanced" ? "started" : outcome.outcome,
  };
}

/**
 * A partner's guest was just welcomed — the welcome already says what
 * we sell and how to order. Open the order quietly at the menu so their
 * next message (a list, a photo, a question) is handled as an answer to
 * it, without sending the general menu on top of the welcome. Not
 * consumed when there's no default flow or the contact is mid-run.
 */
export async function openOrderQuietly(input: DispatchInboundInput): Promise<DispatchInboundResult> {
  const db = supabaseAdmin();
  const flow = await findDefaultEntryFlow(db, input.accountId);
  if (!flow?.entry_node_id) return { consumed: false, outcome: "no_match" };
  if (await loadActiveRunForContact(db, input.accountId, input.contactId)) {
    return { consumed: false, outcome: "no_match" };
  }
  const nodes = await loadAllNodes(db, flow.id);
  return startNewRun(db, flow, input, nodes, { silent: true });
}
