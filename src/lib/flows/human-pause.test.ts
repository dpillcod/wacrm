import { describe, expect, it } from "vitest";
import { humanStateOf, lastHumanReplyAt, type PauseMessage } from "./human-pause";

const T0 = Date.parse("2026-11-25T18:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const msg = (sender_type: string, min: number): PauseMessage => ({ sender_type, created_at: at(min) });
const now = (min: number) => T0 + min * 60_000;

describe("human pause", () => {
  it("the team writing first counts too (a delivery driver the staff wrote to)", () => {
    const driver = [msg("agent", 0), msg("customer", 1)];
    expect(lastHumanReplyAt(driver)).toBe(T0);
    expect(humanStateOf(driver, now(2), 25, false).attending).toBe(true);
  });

  it("a person who answered keeps the bot quiet for the pause, then it's over", () => {
    const chat = [msg("customer", 0), msg("bot", 0), msg("agent", 5), msg("customer", 6), msg("agent", 8)];
    expect(humanStateOf(chat, now(20), 25, false).attending).toBe(true);
    expect(humanStateOf(chat, now(40), 25, false)).toEqual({ attending: false, welcomeBack: true });
  });

  it("closing the conversation ends the pause right away", () => {
    const chat = [msg("customer", 0), msg("agent", 2)];
    expect(humanStateOf(chat, now(5), 25, true).attending).toBe(false);
  });

  it("no welcome back once the bot already spoke, or long after", () => {
    const spoke = [msg("customer", 0), msg("agent", 2), msg("bot", 40)];
    expect(humanStateOf(spoke, now(60), 25, false).welcomeBack).toBe(false);
    const old = [msg("customer", 0), msg("agent", 2)];
    expect(humanStateOf(old, now(13 * 60), 25, false).welcomeBack).toBe(false);
  });

  it("the pause runs from the latest team message", () => {
    const late = [msg("customer", 0), msg("agent", 4 * 60)];
    expect(humanStateOf(late, now(4 * 60 + 10), 25, false).attending).toBe(true);
  });
});
