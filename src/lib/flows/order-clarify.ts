/**
 * AI help for turning a customer's typed order lines into a list a
 * clerk can pick from the shelf without calling the customer back.
 *
 * The store never quotes prices in chat (the catalog is too large and
 * messy to be sure which product is meant), so the catalog is used here
 * only as a HINT of which real variants exist — letting the model ask a
 * grounded question ("¿de 2 o de 3 litros?") instead of a generic one.
 * No prices ever reach the model.
 *
 * Two calls, each best-effort (any failure → null, and the caller keeps
 * the lines exactly as typed — clarification is a nicety, never a
 * reason to block or lose an order):
 *   1. reviewOrderLines: clean each line; if something a clerk would
 *      need is missing, ask ONE short combined question.
 *   2. applyClarificationAnswer: fold the customer's answer back into
 *      the lines. Never asks again, so the bot can't get stuck.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { loadAiConfig } from "../ai/config";
import { retrieveCatalogProducts } from "../ai/catalog";
import { aiRequestTimeoutMs } from "../ai/defaults";
import { generateAnthropic } from "../ai/providers/anthropic";
import { generateOpenAi } from "../ai/providers/openai";
import { logAiUsage } from "../ai/usage";
import type { AiConfig } from "../ai/types";
import { loadBusinessSettings, type BusinessSettings } from "../business/settings";

const CLARIFY_TIMEOUT_MS = 12_000;

export interface ReviewResult {
  lines: string[];
  question: string | null;
  /** The line written before this batch, completed by it ("para dormitorio"); null when untouched. */
  previous: string | null;
  previousSearch: string;
  /** Search words per kept line ("" = no models to show), same order as `lines`. */
  search: string[];
  /** Some lines were alcoholic drinks the business doesn't sell here; they're left out. */
  liquor?: boolean;
}

export interface ApplyResult {
  lines: string[];
  search: string[];
}

/** One search entry per line: missing or invalid entries become "". */
function searchesFor(value: unknown, count: number): string[] {
  const list = Array.isArray(value) ? value : [];
  return Array.from({ length: count }, (_, i) =>
    typeof list[i] === "string" ? (list[i] as string).replace(/\s+/g, " ").trim().slice(0, 60) : "",
  );
}

/** Who the assistant works for, from the business settings. */
export function businessIntro(biz: BusinessSettings): string {
  const name = biz.name.trim() || "la tienda";
  const place = [biz.city, biz.country].map((x) => x.trim()).filter(Boolean).join(", ");
  const what = biz.aiBusinessDescription.trim();
  return `Eres el asistente de pedidos de ${name}${place ? `, en ${place}` : ""}${what ? ` (${what})` : ""}.`;
}

const RULES = `Un cliente está armando por WhatsApp una lista de productos que luego un asesor va a cotizar y despachar.

Reglas:
- NUNCA hables de precios, costos, descuentos ni disponibilidad.
- No inventes datos que el cliente no dijo (marca, tamaño, color, cantidad).
- Si el cliente no dice cantidad, asume 1.
- Escribe cada línea así: cantidad + producto + detalles que el cliente dio (ej. "2 Coca-Cola de 3 litros", "1 foco LED de 12W rosca normal").
- Trata al cliente de "usted". Sé breve y cordial.
- Responde SOLO con JSON válido, sin texto antes ni después.`;

// Words to look the product up among the store's own (abbreviated,
// upper-case) product names, so the customer can be shown a few real
// models — only where there's a choice to make.
const SEARCH_RULE = `"search": para cada línea, 1 a 3 palabras para buscar el producto en el sistema de la tienda, en singular y sin tildes, con el nombre que usa una ferretería (ej. "chapa para dormitorio" → "cerradura dormitorio", "llave de lavabo" → "llave lavabo", "foco led" → "foco led", "pintura para pared" → "pintura latex", "manguera de jardín" → "manguera jardin"). Úsalo SOLO para productos donde el cliente escoge entre modelos (ferretería, cerrajería, grifería, eléctricos, iluminación, pintura, herramientas, tecnología, menaje); pon "" para alimentos, bebidas, panadería, aseo, papelería básica, servicios y lo que no sea un producto.`;

const REVIEW_TASK = `Tarea: revisa las líneas del pedido. Las preguntas cansan al cliente: un asesor completa los detalles después, así que pregunta lo MÍNIMO.
- Solo si una línea es tan general que el empleado no sabría qué TIPO de producto buscar, haz UNA pregunta corta sobre el uso o el tipo principal, con 2 o 3 opciones comunes y generales (ej. "¿La chapa es para dormitorio, baño o puerta principal?", "¿El foco es LED de casa o reflector?", "¿La pintura es para pared, madera o metal?"). Nunca preguntes color, marca, acabado, modelo ni medidas finas: eso lo ve el asesor con el cliente.
- NO preguntes si la línea ya dice para qué es o qué tipo es (ej. "chapa de dormitorio", "1 libra de arroz", "10 panes de agua", "1 cuaderno de 100 hojas cuadros", "un dólar de huevos", "2 dólares de pan": una cantidad en dinero es clara). Para lo básico de todos los días (huevos, pan, leche, arroz, azúcar, sal, alimentos, aseo) asume la presentación común y no preguntes.
- Si en la conversación anterior la tienda YA le preguntó al cliente sobre ese producto, NO vuelvas a preguntar: anota lo que haya dicho.
- Nunca ofrezcas opciones absurdas ni de otra categoría (una chapa no es "para colgar"). No digas si lo tenemos o no.
Si hay conversación anterior, úsala: una línea que solo da cantidad, empaque, tamaño o presentación ("1 funda grande", "2 cajas", "la de 3 litros", "de 5,5 kilos en polvo") se refiere al producto del que se venía hablando (tras preguntar por un detergente líquido, "5,5 kilos en polvo" es "detergente en polvo de 5,5 kilos", nunca "polvo de tiza" ni "canela en polvo"); escríbela con ese producto ("1 funda grande de comida Royal Canin Kitten para gato") y no la tomes como otro producto (ahí "funda" es el empaque, no una funda de basura).
"Última línea anotada": si una línea nueva solo completa o corrige ESE producto (ej. "para dormitorio", "para chova", "para la cocina", "negra", "la de 1/2 pulgada", "y con instalación", "mejor 2"), NO la pongas como producto nuevo: pon "" en su posición y escribe en "previous" la última línea completa ya corregida (ej. "1 chapa para dormitorio negra (con instalación)"). Si no, "previous": null. "Con instalación" nunca se pierde: va entre paréntesis en el producto al que se refiere.
"fotos", "foto", "precio" o "valor" junto a un producto ("pistola de calor fotos") es lo que el cliente PIDE de él, no parte de su nombre: no lo escribas en la línea.
Nombra siempre el producto en la pregunta. Si varias líneas necesitan pregunta, empieza con "Para anotar bien su pedido:" y pon una línea por producto con viñeta "•", máximo 2 productos.

Si una línea NO es un producto (un comentario como "voy a pasar por la tienda", una aclaración como "no, gafas no", un saludo, una pregunta, un nombre de persona, un número de cédula, un correo o una dirección como "Bartolomé Serrano 161 y Simón Bolívar"), ponla como "" en su posición: no se anota.

${SEARCH_RULE}

"liquor": los números de las líneas que son bebidas alcohólicas, aunque solo digan la marca (cervezas, vinos, whisky, ron, "Old Time", "Grants", "Switch"…); [] si no hay. NO cuentan el alcohol antiséptico, la cerveza sin alcohol, el vinagre ni la levadura.

Formato: {"lines": ["línea 1", "línea 2"], "previous": "última línea corregida" o null, "previous_search": "palabras de búsqueda de esa línea corregida" o "", "question": "pregunta" o null, "search": ["palabras 1", ""], "liquor": []}
"lines" y "search" deben tener una entrada por cada línea recibida, en el mismo orden ("" para las que no son productos).`;

const APPLY_TASK = `Tarea: al cliente se le hizo una pregunta sobre su pedido y respondió. Reescribe las líneas incorporando lo que respondió. Si la respuesta no aclara algo, deja esa línea como estaba. Si en la respuesta pide productos nuevos, agrégalos como líneas nuevas al final. "Con instalación" va entre paréntesis en el producto al que se refiere. No hagas más preguntas.

${SEARCH_RULE}

Formato: {"lines": ["línea 1", "línea 2"], "search": ["palabras 1", ""]}
"search" lleva una entrada por cada línea de "lines".`;

const EDIT_TASK = `Tarea: el cliente revisó su lista y pide un cambio. Aplica EXACTAMENTE lo que pide: quitar, cambiar cantidad, reemplazar o agregar productos. Los números que menciona se refieren a la numeración de la lista ("quitar el 3" = quitar la línea 3). No toques las demás líneas.
Las líneas con precio y código ("2 × NOMBRE · $1,30 c/u (cód. 123)") cópialas EXACTAMENTE igual; si pide otra cantidad, cambia solo el número del inicio.
Si no se entiende qué quiere cambiar, devuelve la lista sin cambios con "understood": false.

Formato: {"lines": ["línea 1", "línea 2"], "understood": true}`;

const DUPLICATES_TASK = `Tarea: revisa si en la lista hay productos repetidos o que parecen el mismo producto escrito dos veces (ej. "1 libra de queso fresco" y "2 libras de queso fresco"). Productos distintos de la misma familia NO son repetidos (ej. "Coca-Cola de 2 litros" y "Coca-Cola de 3 litros" son distintos).
Si hay repetidos, escribe UNA pregunta corta para saber si el cliente quiere sumar las cantidades o si una de las líneas era una corrección, nombrando el producto y las cantidades. Si no hay, "question": null.

Formato: {"question": "pregunta" o null}`;

async function instructions(db: SupabaseClient, accountId: string, task: string): Promise<string> {
  const biz = await loadBusinessSettings(db, accountId);
  return `${businessIntro(biz)}\n${RULES}\n\n${task}`;
}

/**
 * The catalog search query for a line: without the quantity and vague
 * size words, which only dilute trigram matching — "1 coca cola grande"
 * found no 3-litre bottle, "coca cola" finds every size.
 */
const VAGUE_WORDS = new Set([
  "un", "una", "unos", "unas", "de", "del", "la", "el", "los", "las",
  "grande", "grandes", "pequeño", "pequeña", "pequeños", "pequeñas",
  "mediano", "mediana", "chico", "chica", "normal", "porfa", "porfavor", "favor",
]);

export function hintQuery(line: string): string {
  const words = line
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w && !/^\d+$/.test(w) && !VAGUE_WORDS.has(w));
  return words.length > 0 ? words.join(" ") : line;
}

/** First {...} block in the model output, parsed; null if none/invalid. */
export function extractJson(raw: string): Record<string, unknown> | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function cleanLines(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const lines = value
    .filter((l): l is string => typeof l === "string")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return lines.length > 0 ? lines : null;
}

/**
 * Validate a review response. The model must return one line per input
 * line — a response that drops or merges lines could silently lose an
 * item, so it's rejected (caller keeps the original lines).
 */
export function parseReviewResponse(raw: string, inputCount: number, dropLiquor = false): ReviewResult | null {
  const json = extractJson(raw);
  if (!json || !Array.isArray(json.lines)) return null;
  // One entry per input line; "" marks a line that isn't a product
  // (a comment, a clarification) — dropped, not lost by accident.
  const positioned = (json.lines as unknown[]).map((l) => (typeof l === "string" ? l.replace(/\s+/g, " ").trim() : null));
  if (positioned.length !== inputCount || positioned.some((l) => l === null)) return null;
  const liquorLines = dropLiquor && Array.isArray(json.liquor)
    ? (json.liquor as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= inputCount)
    : [];
  for (const n of liquorLines) positioned[n - 1] = "";
  const searches = searchesFor(json.search, inputCount);
  const lines = positioned.filter((l): l is string => !!l);
  const search = searches.filter((_, i) => !!positioned[i]);
  const question =
    typeof json.question === "string" && json.question.trim() ? json.question.trim() : null;
  const previous =
    typeof json.previous === "string" && json.previous.trim() ? json.previous.replace(/\s+/g, " ").trim() : null;
  const previousSearch = previous ? searchesFor([json.previous_search], 1)[0] : "";
  return {
    lines,
    question: liquorLines.length > 0 && lines.length === 0 ? null : question,
    previous,
    previousSearch,
    search,
    ...(liquorLines.length > 0 ? { liquor: true } : {}),
  };
}

/** An answer may add items but must not lose any. */
export function parseApplyResponse(raw: string, minCount: number): ApplyResult | null {
  const json = extractJson(raw);
  const lines = json ? cleanLines(json.lines) : null;
  return json && lines && lines.length >= minCount ? { lines, search: searchesFor(json.search, lines.length) } : null;
}

/**
 * An edit may add, remove or change lines. `understood: false` (or an
 * empty/invalid list) means "couldn't apply it" → null, so the caller
 * can fall back to editing by line number.
 */
export function parseEditResponse(raw: string): string[] | null {
  const json = extractJson(raw);
  if (!json || json.understood === false) return null;
  return cleanLines(json.lines);
}

export function parseDuplicatesResponse(raw: string): string | null {
  const json = extractJson(raw);
  return json && typeof json.question === "string" && json.question.trim()
    ? json.question.trim()
    : null;
}

/** Replace the last `count` lines of a newline-joined list. */
export function replaceTrailingLines(
  list: string,
  count: number,
  replacement: string[],
): string {
  const lines = list.split("\n").filter((l) => l.trim());
  const kept = lines.slice(0, Math.max(0, lines.length - count));
  return [...kept, ...replacement].join("\n");
}

async function callModel(
  db: SupabaseClient,
  config: AiConfig,
  accountId: string,
  conversationId: string | null,
  systemPrompt: string,
  userContent: string,
): Promise<string> {
  const args = {
    apiKey: config.apiKey,
    model: config.model,
    systemPrompt,
    messages: [{ role: "user" as const, content: userContent }],
    // A customer is waiting mid-conversation: cap well below the general
    // AI timeout — on timeout the lines are simply kept as typed.
    timeoutMs: Math.min(aiRequestTimeoutMs(), CLARIFY_TIMEOUT_MS),
  };
  const result =
    config.provider === "openai" ? await generateOpenAi(args) : await generateAnthropic(args);
  // ai_usage_log only knows 'auto_reply' | 'draft'; this is bot-side
  // (customer-facing, unattended) work, so it's accounted as auto_reply.
  void logAiUsage(db, {
    accountId,
    conversationId,
    mode: "auto_reply",
    provider: config.provider,
    model: config.model,
    usage: result.usage,
  });
  return result.text;
}

async function loadConfig(db: SupabaseClient, accountId: string): Promise<AiConfig | null> {
  try {
    return await loadAiConfig(db, accountId);
  } catch (err) {
    console.error("[order-clarify] AI config unavailable:", err);
    return null;
  }
}

export async function reviewOrderLines(
  db: SupabaseClient,
  accountId: string,
  conversationId: string | null,
  lines: string[],
  /** The last messages before this batch ("Tienda: …", "Cliente: …"), oldest first. */
  recent: string[] = [],
  /** The list's line just before this batch, which a new line may complete. */
  previousLine = "",
): Promise<ReviewResult | null> {
  if (lines.length === 0) return null;
  const config = await loadConfig(db, accountId);
  if (!config) return null;
  try {
    const hints = await Promise.all(
      lines.map((line) =>
        retrieveCatalogProducts(db, accountId, hintQuery(line), 8).catch(() => []),
      ),
    );
    const content =
      (recent.length ? `Conversación anterior (para entender a qué producto se refiere cada línea):\n${recent.join("\n")}\n\n` : "") +
      (previousLine ? `Última línea anotada (antes de estas): ${previousLine}\n\n` : "") +
      "Líneas del pedido:\n" +
      numbered(lines) +
      "\n\nReferencias del catálogo (nombres abreviados del sistema; solo para sugerir opciones, pueden no coincidir):\n" +
      lines
        .map((_, i) => `${i + 1}. ${hints[i].map((h) => h.name).join(" | ") || "(sin referencias)"}`)
        .join("\n");
    const raw = await callModel(db, config, accountId, conversationId, await instructions(db, accountId, REVIEW_TASK), content);
    const biz = await loadBusinessSettings(db, accountId);
    return parseReviewResponse(raw, lines.length, biz.blockedProducts.terms.length > 0);
  } catch (err) {
    console.error("[order-clarify] review failed:", err);
    return null;
  }
}

export async function applyClarificationAnswer(
  db: SupabaseClient,
  accountId: string,
  conversationId: string | null,
  args: { lines: string[]; question: string; answer: string },
): Promise<ApplyResult | null> {
  const config = await loadConfig(db, accountId);
  if (!config) return null;
  try {
    const content =
      "Líneas del pedido:\n" +
      numbered(args.lines) +
      `\n\nPregunta que se le hizo al cliente: ${args.question}` +
      `\nRespuesta del cliente: ${args.answer}`;
    const raw = await callModel(db, config, accountId, conversationId, await instructions(db, accountId, APPLY_TASK), content);
    return parseApplyResponse(raw, args.lines.length);
  } catch (err) {
    console.error("[order-clarify] apply failed:", err);
    return null;
  }
}

function numbered(lines: string[]): string {
  return lines.map((l, i) => `${i + 1}. ${l}`).join("\n");
}

/**
 * Apply a customer's free-text correction ("quita el 3 y los panes que
 * sean 12") to their list. Null when it couldn't be understood or the
 * AI is unavailable — the caller then asks for a line number instead.
 */
export async function editOrderList(
  db: SupabaseClient,
  accountId: string,
  conversationId: string | null,
  args: { lines: string[]; instruction: string },
): Promise<string[] | null> {
  const config = await loadConfig(db, accountId);
  if (!config) return null;
  try {
    const content =
      `Lista actual:\n${numbered(args.lines)}\n\nCambio que pide el cliente: ${args.instruction}`;
    const raw = await callModel(db, config, accountId, conversationId, await instructions(db, accountId, EDIT_TASK), content);
    return parseEditResponse(raw);
  } catch (err) {
    console.error("[order-clarify] edit failed:", err);
    return null;
  }
}

/**
 * One question about a product that appears twice, or null when there
 * are no duplicates (or the AI is unavailable — the list then just
 * proceeds as confirmed).
 */
export async function findDuplicateQuestion(
  db: SupabaseClient,
  accountId: string,
  conversationId: string | null,
  lines: string[],
): Promise<string | null> {
  if (lines.length < 2) return null;
  const config = await loadConfig(db, accountId);
  if (!config) return null;
  try {
    const raw = await callModel(
      db,
      config,
      accountId,
      conversationId,
      await instructions(db, accountId, DUPLICATES_TASK),
      `Lista:\n${numbered(lines)}`,
    );
    return parseDuplicatesResponse(raw);
  } catch (err) {
    console.error("[order-clarify] duplicate check failed:", err);
    return null;
  }
}
