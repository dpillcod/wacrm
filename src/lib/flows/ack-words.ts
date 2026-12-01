import { normalizeForMatch } from "./store-policy";

const ACK_ONLY = new Set([
  "si", "sii", "sip", "ok", "oki", "okey", "okay", "vale", "bueno", "bien", "perfecto", "dale",
  "claro", "gracias", "muchas gracias", "ok gracias", "si gracias", "listo gracias", "de acuerdo",
  "entendido", "ya", "aja", "mmm", "listo", "ya termine", "eso", "👍",
  // A nudge's "▶️ Continuar" typed out, or "sigamos".
  "continuar", "continuemos", "seguir", "sigamos", "siga", "sigo",
  "si por favor", "si porfa", "si porfavor", "ok por favor", "claro que si", "si claro", "esta bien", "ok esta bien",
]);

/** "Sí", "ok", "gracias", "👍" and nothing else. */
export function isAckText(text: string): boolean {
  const said = normalizeForMatch(text);
  return said === "" ? /^\s*(👍|👌|🙏|🙂|😊)+\s*$/u.test(text) : ACK_ONLY.has(said);
}
