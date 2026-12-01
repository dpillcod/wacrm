import { describe, expect, it } from "vitest";
import { tiresCustomer, withoutStockDenial } from "./question-answer";
import {
  isRefundOrComplaint,
  keepWaitingText,
  openPromiseAt,
  PASSED_ON_TEXT,
  promisesPerson,
  sameProduct,
  STILL_WAITING_TEXT,
  webProductInquiry,
  withoutFiller,
  withoutPromise,
} from "./person-promise";

describe("promisesPerson", () => {
  it("spots a reply that says a person will do something", () => {
    for (const t of [
      "Ahora le confirmo los precios; un compañero del equipo se los pasa en un momento 🙂",
      "Entiendo, déjeme llamar a alguien del equipo para que le confirme los precios ya mismo.",
      "Un compañero le envía la foto por aquí.",
      "Ya le pido el precio a un compañero; le escribe por aquí en un momento 🙂",
      "Mándeme el archivo; alguien le confirma el valor.",
      "Envíe su archivo y le confirmo todo en seguida.",
    ]) expect(promisesPerson(t), t).toBe(true);
  });

  it("not offers, general rules or plain answers", () => {
    for (const t of [
      "Sí, tenemos micas A4. ¿Cuántas necesita?",
      "¿Quiere que le llame un asesor?",
      "Los precios los confirma un asesor al revisar su pedido.",
      "Estamos abiertos hasta las 10 pm.",
      "Anotado ✅ 1 escoba",
    ]) expect(promisesPerson(t), t).toBe(false);
  });
});

describe("withoutPromise", () => {
  it("keeps what's new and drops the repeated promise", () => {
    expect(withoutPromise("La tienda abre hasta las 10 pm. Un compañero le confirma el precio.")).toBe("La tienda abre hasta las 10 pm.");
    expect(withoutPromise("Un compañero le confirma el precio 🙂")).toBe("");
    expect(withoutPromise("Aquí está 👉 https://example.com/x y un asesor le ayuda")).toContain("https://example.com/x");
  });
});

describe("withoutFiller", () => {
  it("goes straight to the answer", () => {
    expect(withoutFiller("Perfecto, ¿cuántas copias necesita?")).toBe("¿cuántas copias necesita?");
    expect(withoutFiller("Entiendo. La tienda abre a las 7.")).toBe("La tienda abre a las 7.");
    expect(withoutFiller("Sí, tenemos.")).toBe("Sí, tenemos.");
  });
});

describe("openPromiseAt", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 10, min)).toISOString();
  const promise = { sender_type: "bot", content_text: "Un compañero le escribe por aquí.", created_at: at(1) };

  it("is open until a person writes", () => {
    const customer = { sender_type: "customer", content_text: "ok", created_at: at(2) };
    expect(openPromiseAt([customer, promise])).toBe(Date.parse(at(1)));
    expect(openPromiseAt([{ sender_type: "agent", content_text: "Hola", status: "sent", created_at: at(3) }, customer, promise])).toBeNull();
    expect(openPromiseAt([customer])).toBeNull();
  });

  it("a failed message isn't a person", () => {
    expect(openPromiseAt([{ sender_type: "agent", content_text: "Hola", status: "failed", created_at: at(3) }, promise])).toBe(Date.parse(at(1)));
  });
});

it("keepWaitingText: first 'passed on', later an apology", () => {
  expect(keepWaitingText(0, 60_000)).toBe(PASSED_ON_TEXT);
  expect(keepWaitingText(0, 10 * 60_000)).toBe(STILL_WAITING_TEXT);
});

it("isRefundOrComplaint: their money or their complaint, not the policy", () => {
  for (const t of [
    "Por favor necesito la devolución de mi dinero",
    "No me hacen mi devolución",
    "Dónde puedo poner mi queja",
    "Quiero que me devuelvan la plata, quiero el reembolso",
    "Esto es una estafa",
  ]) expect(isRefundOrComplaint(t), t).toBe(true);
  for (const t of [
    "¿Hacen devoluciones?",
    "¿Cómo son los cambios y devoluciones?",
    "queja",
    "2 fundas de arroz",
    "¿Cuándo me devuelven la llamada?",
  ]) expect(isRefundOrComplaint(t), t).toBe(false);
});

it("webProductInquiry reads the web's product button", () => {
  expect(webProductInquiry("Hola *tienda.com*! Necesito más información sobre ARROZ DE 5LB https://tienda.com/product/arroz-de-5lb/")).toBe("ARROZ DE 5LB");
  expect(webProductInquiry("Hola! Necesito más información sobre Resultados de la búsqueda de «Nutella » https://tienda.com/")).toBe("Nutella");
  expect(webProductInquiry("Hola! Necesito más información sobre tienda.com https://tienda.com")).toBeNull();
  expect(webProductInquiry("Necesito más información sobre el arroz")).toBeNull();
});

it("withoutStockDenial: only a person says no", () => {
  expect(withoutStockDenial("Buenas noches, no tenemos esas esencias en el catálogo. Un compañero le confirma si podemos conseguirlas.")).toBe(
    "Un compañero le confirma si podemos conseguirlas.",
  );
  expect(withoutStockDenial("No manejamos ese tamaño.")).toBe("Un compañero le confirma si lo tenemos 🙂");
  expect(withoutStockDenial("Sí, tenemos arroz. ¿Cuántos necesita?")).toBe("Sí, tenemos arroz. ¿Cuántos necesita?");
});

it("tiresCustomer: short type questions only", () => {
  expect(tiresCustomer("¿La chapa es para dormitorio, baño o puerta principal?")).toBe(false);
  expect(tiresCustomer("Tenemos presentaciones de 140g y 200g. ¿Cuál le conviene más?")).toBe(true);
});

it("sameProduct", () => {
  expect(sameProduct("arroz", "Arroz mil uno de 5lb")).toBe(true);
  expect(sameProduct("trompos", "Trompo artesanal")).toBe(true);
  expect(sameProduct("cemento", "Arroz")).toBe(false);
  expect(sameProduct("", "Arroz")).toBe(false);
});
