/**
 * "Un compañero le escribe": when the bot says a person will do
 * something, the team must really be told — and the bot must not keep
 * saying it.
 *
 * In the Nov 30 chats the AI answered "déjeme llamar a alguien del
 * equipo" and "un compañero le envía la foto" without alerting anyone,
 * and repeated the same promise to each new message. So:
 *
 * - every promise raises an alert (alertPromisedPerson), and
 * - while it's still open, the customer gets at most one short "ya se lo
 *   pasé" and one apology per half hour (keepWaitingText), never the
 *   promise again.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { loadBusinessSettings, type BusinessSettings } from "../business/settings";
import { notifyAccountInApp } from "../pipelines/order-cards";
import { getStaffPhones, notifyStaffOfHandoff } from "../whatsapp/staff-notify";
import { localPhone } from "../whatsapp/phone-utils";
import { isWithinBusinessHours, nextOpeningPhrase, normalizeForMatch } from "./store-policy";

/** A promise stays open this long (or until someone from the team writes). */
const PROMISE_WINDOW_MS = 60 * 60_000;
/** One WhatsApp alert per conversation in this time. */
const ALERT_EVERY_MS = 10 * 60_000;
/** Before this, "I already passed it on"; after it, an apology. */
const STILL_FRESH_MS = 5 * 60_000;

const PERSON =
  "(companer[oa]s?|asesor|asesora|encargad[oa]|una persona|alguien|(nuestro|el) equipo)";
const WILL_DO =
  "(confirm|envi|mand|escrib|respond|llam|ayud|revis|atien|atend|contact|cotiz|pas[ae]|avis|prepar|coordin|recomiend|da(n|r|ra)?\\b)";

/** The reply tells the customer that a person will do something for them. */
export function promisesPerson(reply: string): boolean {
  // Offers are questions ("¿quiere que le llame un asesor?").
  const t = normalizeForMatch(reply.replace(/¿[^?]*\?/g, " "));
  // The general rule ("los precios los confirma un asesor al revisar su pedido") isn't a promise.
  if (/\bal revisar (su|el) (pedido|lista)\b/.test(t)) return false;
  return (
    new RegExp(`\\b${PERSON}\\b.{0,60}\\b${WILL_DO}`).test(t) ||
    new RegExp(`\\b(le aviso|le pido|le paso|le pregunto|le consulto|se lo paso|se la paso|llamar|avisar|preguntar|consultar)\\b.{0,30}\\b${PERSON}\\b`).test(t) ||
    /\ble (confirmo|paso|envio|mando)\b.{0,30}\b(en seguida|enseguida|en breve|en un momento|ya mismo|el valor|los valores|el precio|los precios)\b/.test(t) ||
    /\b(en breve|en un momento|enseguida|ahora|ya mismo)\b.{0,12}\b(le|les) (confirm|envi|mand|escrib|pas)/.test(t)
  );
}

/**
 * The reply without its "un compañero le confirma" sentences (already
 * said): the address, the hours… still go out. "" when nothing is left.
 */
export function withoutPromise(reply: string): string {
  const kept = reply
    .split(/(?<=[.!?…])\s+|\n+/)
    .filter((part) => part.trim() && (/https?:\/\//.test(part) || !promisesPerson(part)));
  const rest = kept.join(" ").trim();
  return /\p{L}{3,}/u.test(rest) ? rest : "";
}

/** "Perfecto, …", "Entiendo, …": straight to the answer. */
export function withoutFiller(reply: string): string {
  const rest = reply.replace(/^\s*(¡?(perfecto|entiendo|entendido|excelente|con mucho gusto)\s*[!.,:]+\s*)+/i, "");
  return rest && rest !== reply ? rest.charAt(0).toUpperCase() + rest.slice(1) : reply;
}

/** Both replies are about the same product ("arroz", "Arroz mil uno de 5lb"). */
export function sameProduct(a: string | null | undefined, b: string | null | undefined): boolean {
  const words = (x: string | null | undefined) => normalizeForMatch(x ?? "").split(" ").filter((w) => w.length >= 4).map((w) => w.replace(/e?s$/, ""));
  const other = new Set(words(b));
  return words(a).some((w) => other.has(w));
}

/** "Por aquí en un momento", or when the shop opens: what a promise can honestly say. */
export function whenAnswered(biz: BusinessSettings, now: Date = new Date()): string {
  return isWithinBusinessHours(biz, now) ? "por aquí en un momento" : `por aquí ${nextOpeningPhrase(biz, now)}`;
}

interface ChatRow {
  sender_type: string;
  content_text: string | null;
  status?: string | null;
  created_at: string;
}

/** When the bot last promised a person (ms), with nobody from the team writing since; null when nothing is open. */
export function openPromiseAt(newestFirst: ChatRow[]): number | null {
  for (const m of newestFirst) {
    if (m.sender_type === "agent" && m.status !== "failed") return null;
    if (m.sender_type === "bot" && m.status !== "failed" && promisesPerson(m.content_text ?? "")) {
      return new Date(m.created_at).getTime();
    }
  }
  return null;
}

/** openPromiseAt for a conversation (last hour). */
export async function loadOpenPromise(db: SupabaseClient, conversationId: string): Promise<number | null> {
  const { data } = await db
    .from("messages")
    .select("sender_type, content_text, status, created_at")
    .eq("conversation_id", conversationId)
    .gte("created_at", new Date(Date.now() - PROMISE_WINDOW_MS).toISOString())
    .order("created_at", { ascending: false })
    .limit(40);
  return openPromiseAt((data ?? []) as ChatRow[]);
}

export const PASSED_ON_TEXT = "Sí, ya se lo pasé a mi compañero 🙂";
export const PRICE_ASKED_TEXT = "Ya le pido el precio a mi compañero 🙂";
export const STILL_WAITING_TEXT = "Disculpe la demora 🙏 Ya le avisé otra vez a mi compañero.";

/** What to say to a customer who writes while a promise is open (send each at most once per half hour). */
export function keepWaitingText(promisedAt: number, now: number = Date.now()): string {
  return now - promisedAt < STILL_FRESH_MS ? PASSED_ON_TEXT : STILL_WAITING_TEXT;
}

const lastAlert = new Map<string, number>();

/** Conversations the staff were just told about ("💬 NUEVA CONVERSACIÓN"). */
const justAnnounced = new Map<string, number>();
const ANNOUNCED_MS = 3 * 60_000;

/** The staff's phones just got this conversation: a promise in the next minutes doesn't ring them again. */
export function markAnnounced(conversationId: string): void {
  justAnnounced.set(conversationId, Date.now());
}

export interface PromiseArgs {
  accountId: string;
  conversationId: string;
  contactId: string;
  /** The customer's message. */
  said: string;
}

/**
 * Tell the team a customer is waiting for them: CRM + WhatsApp to the
 * staff on shift, at most once every 10 minutes per conversation. The
 * title is one the cron repeats (⏰) and escalates (🔴).
 */
export async function alertPromisedPerson(
  db: SupabaseClient,
  args: PromiseArgs,
  kind: "promise" | "complaint" = "promise",
): Promise<boolean> {
  const key = `${kind}:${args.conversationId}`;
  if (Date.now() - (lastAlert.get(key) ?? 0) < ALERT_EVERY_MS) return false;
  lastAlert.set(key, Date.now());
  const biz = await loadBusinessSettings(db, args.accountId);
  const { data } = await db.from("contacts").select("name, phone").eq("id", args.contactId).maybeSingle();
  const c = data as { name?: string | null; phone?: string | null } | null;
  const digits = String(c?.phone ?? "").replace(/\D/g, "");
  if (digits && getStaffPhones(biz).includes(digits)) return false;
  const name = c?.name?.trim() || "Cliente";
  const phone = digits ? localPhone(digits, biz.phoneCountryCode) : "";
  const quote = args.said.replace(/\s+/g, " ").trim().slice(0, 200);
  const complaint = kind === "complaint";
  await notifyAccountInApp(db, {
    accountId: args.accountId,
    conversationId: args.conversationId,
    contactId: args.contactId,
    title: `${complaint ? "🚨 RECLAMO O DEVOLUCIÓN" : "⚠️ Ayuda al cliente"}: ${name}${phone ? ` (${phone})` : ""}`,
    body: complaint
      ? `Respóndale primero. El cliente dice: "${quote}"`
      : `El cliente espera que una persona le responda. Último mensaje: "${quote}"`,
  }).catch((err) => console.error("[person-promise] notify failed:", err));
  // Too many alerts and the staff stop reading them. If nobody answers,
  // the cron sends the "⏰" to their phones in 10 minutes anyway.
  if (!complaint && Date.now() - (justAnnounced.get(args.conversationId) ?? 0) < ANNOUNCED_MS) {
    // Their phones didn't ring for this one: the next message may.
    justAnnounced.delete(args.conversationId);
    lastAlert.delete(key);
    return true;
  }
  await notifyStaffOfHandoff(db, {
    accountId: args.accountId,
    contactName: name,
    summary: `${complaint ? "🚨 RECLAMO O DEVOLUCIÓN: respóndale primero" : "⚠️ ESPERA SU RESPUESTA"}${phone ? ` · ${phone}` : ""}\n"${quote}"`,
    conversationId: args.conversationId,
  }).catch((err) => console.error("[person-promise] staff alert failed:", err));
  return true;
}

/**
 * The customer asks for their money back or wants to complain about
 * something that happened — not "¿hacen devoluciones?".
 */
export function isRefundOrComplaint(text: string): boolean {
  const t = normalizeForMatch(text);
  if (!t || t.split(" ").length > 80) return false;
  return (
    /\b(devuelv\w*|devolver\w*|devolucion|reembols\w*|regres(en|e|ar|enme|eme)) ?.{0,25}\b(mi|el|del) (dinero|plata|pago)\b/.test(t) ||
    /\b(mi (devolucion|reembolso)|(necesito|quiero|quisiera|exijo|solicito|espero|pido|deseo) (la |una |un |el |mi )?(devolucion|reembolso)|me (devuelvan|devuelva|reembolsen|reembolse))\b/.test(t) ||
    /\b((poner|hacer|presentar|dejar|tengo) (una |un |mi )?(queja|reclamo)|mi (queja|reclamo)|estafa\w*|me robaron|ladrones)\b/.test(t)
  );
}

/**
 * The website's product chat button: "Hola…! Necesito más información
 * sobre <product> https://…/product/…" (or a search results page).
 * Returns the product, or null for any other message.
 */
export function webProductInquiry(text: string): string | null {
  const m = text.match(/necesito m[aá]s informaci[oó]n sobre\s+([\s\S]+)/i);
  if (!m) return null;
  let name = m[1].replace(/https?:\/\/\S+/g, " ").replace(/\s+/g, " ").trim();
  const search = name.match(/resultados de (?:la )?b[uú]squeda (?:de|para)\s*[«"“]?\s*([^»"”]+)/i);
  if (search) name = search[1].trim();
  else if (!/https?:\/\/\S+\/product(o)?\//i.test(m[1])) return null;
  return name && name.length <= 120 ? name : null;
}
