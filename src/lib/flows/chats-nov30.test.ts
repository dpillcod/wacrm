import { describe, expect, it } from "vitest";
import { DEMO_STORE } from "../business/__fixtures__/demo-store";
import { pickName } from "./customer-profile";
import { bigQuantityLine, isComingToStore, isPhotoOfProductRequest, isPlainGreeting, isVendorPitch, isWaitingComplaint } from "./engine";
import { humanStateOf } from "./human-pause";
import { isPriceQuestion } from "./price-question";
import { acceptOfferedProduct } from "./question-answer";
import { isBlockedProduct } from "./store-policy";

// The Nov 30 chats (invented names and numbers).
describe("price", () => {
  it.each([
    "Precio", "precio?", "Precio quintal", "Precio con el envio", "Deseo saber cuanto es con el delivery",
    "¿Cómo sale por galón?", "Ayúdeme con el precio a color y a blanco y negro", "Ok que me indique el precio",
    "ayúdeme con el costo de 200 trompos",
  ])("%s asks the price", (t) => expect(isPriceQuestion(t)).toBe(true));
  it.each(["2 fundas de arroz", "para chova", "listo", "Buenas tardes", "necesito un saco de cemento"])(
    "%s doesn't",
    (t) => expect(isPriceQuestion(t)).toBe(false),
  );
});

describe("pause", () => {
  const t0 = Date.UTC(2026, 10, 30, 12, 0);
  it("a failed message isn't a person attending", () => {
    const m = { sender_type: "agent", created_at: new Date(t0).toISOString() };
    expect(humanStateOf([{ ...m, status: "sent" }], t0 + 60_000, 25, false).attending).toBe(true);
    expect(humanStateOf([{ ...m, status: "failed" }], t0 + 60_000, 25, false).attending).toBe(false);
  });
});

it("liquor brands of two words", () => {
  const biz = { ...DEMO_STORE, blockedProducts: { terms: ["marca azul"], reply: "" } };
  expect(isBlockedProduct(biz, "50 unidades de Marca Azul de 1 litro")).toBe(true);
  expect(isBlockedProduct(biz, "pintura azul de buena marca")).toBe(false);
});

it("sizes aren't a big order; units are", () => {
  expect(bigQuantityLine("200 o 220")).toBeNull();
  expect(bigQuantityLine("200 trompos")).toBe("200 trompos");
});

it("product + fotos asks for photos; printing photos doesn't", () => {
  expect(isPhotoOfProductRequest("Pistola de calor fotos")).toBe(true);
  expect(isPhotoOfProductRequest("marco para fotos")).toBe(false);
  expect(isPhotoOfProductRequest("imprimir fotos")).toBe(false);
});

it("coming to the store", () => {
  expect(isComingToStore("No, gracias. Mañana la estoy visitando por ahí para saber los precios.")).toBe(true);
  expect(isComingToStore("mañana necesito 2 sacos de cemento")).toBe(false);
  expect(isComingToStore("¿mañana paso por el pedido?")).toBe(false);
});

it("what it's for completes the product on offer", () => {
  expect(acceptOfferedProduct("Para chova", "pistola de calor")).toBe("1 pistola de calor para chova");
  expect(acceptOfferedProduct("para cuando me la entregan", "pistola de calor")).toBeNull();
  expect(acceptOfferedProduct("2", "pistola de calor")).toBe("2 pistola de calor");
});

it("a name followed by courtesy words", () => {
  expect(pickName(["PEDRO PEREZ A LA ORDEN 010-999-8880"])).toBe("Pedro Perez");
});

it("suppliers from abroad, hurried customers, 'feliz noche'", () => {
  expect(isVendorPitch("Saludos desde lejos, somos fabricantes y exportadores de fibra de coco")).toBe(true);
  expect(isWaitingComplaint("lo más pronto, sino para ir mejor")).toBe(true);
  expect(isPlainGreeting("Hola feliz noche")).toBe(true);
});
