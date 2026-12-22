import { createServer, request } from "node:http";
import { connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { describeChange, readLines, readOrder, readTotals } from "../src/checkout.ts";
import { startEgress } from "../src/egress.ts";
import { SubmissionGate } from "../src/gate.ts";
import type { SummaryText } from "../src/page-script.ts";
import { CheckoutProfileSchema, matchesPath, SANDBOX_STORE } from "../src/profile.ts";
import { cleanText, mentionsCardNumber, priceInLabel, safeOrigin } from "../src/text.ts";
import { contextFor } from "./helpers.ts";

const ORIGIN = "http://localhost:4300";
const MERCHANT = {
  id: "shop",
  name: "Shop",
  origin: ORIGIN,
  paymentOrigins: ["http://localhost:4301"],
  routes: ["browser" as const],
  browserProfile: "sandbox-store",
  currency: "USD",
  mode: "test" as const,
  payer: "browsernet" as const,
};
const ctx = contextFor(MERCHANT, "BN-OK");

function summary(rows: Record<string, string>, items: SummaryText["items"] = [{ sku: "BN-OK", cells: ["Mug", "2", "$10.00"] }]): SummaryText {
  return { document: 1, origin: ORIGIN, step: "payment", items, rows: Object.entries(rows).map(([label, value]) => ({ label, value })), target: null };
}
const PLAIN = { Subtotal: "$20.00", Shipping: "$5.00", Tax: "$1.60", Total: "$26.60" };

describe("reading a summary", () => {
  it("counts a handling fee as shipping and a discount as a positive number", () => {
    const rows = { ...PLAIN, Discount: "\u2212$2.00", Handling: "$3.50", Total: "$28.10" };
    expect(readTotals(summary(rows), SANDBOX_STORE, "USD")).toEqual({ subtotal: 2000, shipping: 850, tax: 160, discount: 200, total: 2810 });
  });

  it.each([
    ["a missing total", { ...PLAIN, Total: "" }],
    ["shipping that is not a price", { ...PLAIN, Shipping: "Calculated at next step" }],
    ["another currency", { ...PLAIN, Total: "\u20ac26.60" }],
    ["two prices in one cell", { ...PLAIN, Total: "$30.00 $26.60" }],
    ["a discount in words", { ...PLAIN, Discount: "10% off" }],
  ])("refuses %s", (_name, rows) => {
    expect(() => readTotals(summary(rows), SANDBOX_STORE, "USD")).toThrow(expect.objectContaining({ failure: expect.objectContaining({ code: "CHECKOUT_UI_CHANGED" }) }));
  });

  it("refuses a total that is shown twice", () => {
    const doubled = summary(PLAIN);
    doubled.rows.push({ label: "total", value: "$26.60" });
    expect(() => readTotals(doubled, SANDBOX_STORE, "USD")).toThrow('"Total" more than once');
  });

  it.each([
    ["no items", []],
    ["a quantity that is not a number", [{ sku: "BN-OK", cells: ["Mug", "two", "$10.00"] }]],
    ["an item without a title", [{ sku: "BN-OK", cells: ["\u200b", "1", "$10.00"] }]],
    ["a card number as the SKU", [{ sku: "4000009990001984", cells: ["Mug", "1", "$10.00"] }]],
  ])("refuses %s", (_name, items) => {
    expect(() => readLines(summary(PLAIN, items), SANDBOX_STORE, ctx)).toThrow(expect.objectContaining({ failure: expect.objectContaining({ code: "CHECKOUT_UI_CHANGED" }) }));
  });

  it("names what changed before the click", () => {
    const change = (after: SummaryText) => describeChange(JSON.stringify(summary(PLAIN)), JSON.stringify(after), SANDBOX_STORE, ctx).code;
    expect(change(summary({ ...PLAIN, Total: "$27.60" }))).toBe("TOTAL_MISMATCH");
    expect(change(summary(PLAIN, [{ sku: "OTHER", cells: ["Mug", "2", "$10.00"] }]))).toBe("ITEM_MISMATCH");
    expect(change(summary({ ...PLAIN, Total: "soon" }))).toBe("CHECKOUT_UI_CHANGED");
  });
});

describe("reading an order", () => {
  const page = (changes: object = {}) => ({
    origin: ORIGIN,
    id: ["ord_1"],
    status: ["Cancelled"],
    rows: [{ label: "Total", value: "$26.60" }, { label: "Refunded", value: "$26.60" }],
    ...changes,
  });

  it("reads status, total and refunds", () => {
    expect(readOrder(page(), MERCHANT, SANDBOX_STORE)).toEqual({
      id: "ord_1", permalinkUrl: `${ORIGIN}/orders/ord_1`, status: "cancelled", total: 2660, currency: "USD", refunded: 2660,
    });
  });

  it("reads the reason and the parcel when the page shows them, and never lets them hide the order", () => {
    const rows = (extra: Record<string, string>) => [...page().rows, ...Object.entries(extra).map(([label, value]) => ({ label, value }))];
    const read = (extra: Record<string, string>, status = "Placed") => readOrder(page({ status: [status], rows: rows(extra) }), MERCHANT, SANDBOX_STORE);
    expect(read({ Reason: "Could not\n verify" }, "Cancelled")).toMatchObject({ status: "cancelled", cancelReason: "Could not verify" });
    expect(read({ Reason: "Gift" })).not.toHaveProperty("cancelReason");
    expect(read({ Delivery: "Shipped", Carrier: "Post", "Tracking number": "TRK-1" })?.shipment).toEqual({ status: "shipped", carrier: "Post", trackingNumber: "TRK-1" });
    expect(read({ Delivery: "Delivery problem" })?.shipment).toEqual({ status: "problem" });
    const oddities: Record<string, string>[] = [{ Delivery: "Any day now" }, { "Tracking number": "TRK-1" }];
    for (const odd of oddities) {
      expect(read(odd)).toMatchObject({ id: "ord_1" });
      expect(read(odd)).not.toHaveProperty("shipment");
    }
    expect(read({ Delivery: "Shipped", "Tracking number": "9400111899223197428490" })?.shipment?.trackingNumber).toBe("9400111899223197428490");
    expect(read({ Reason: "Card 4000009990001984 was refused" }, "Cancelled")?.cancelReason).toBe("Card [redacted] was refused");
  });

  it.each([
    ["on another origin", { origin: "http://localhost:4302" }],
    ["with two numbers", { id: ["ord_1", "ord_2"] }],
    ["with an unknown status", { status: ["On its way"] }],
    ["with a number that is a path", { id: ["../../pay"] }],
    ["without a refunded row", { rows: [{ label: "Total", value: "$26.60" }] }],
  ])("does not accept one %s", (_name, changes) => {
    expect(readOrder(page(changes), MERCHANT, SANDBOX_STORE)).toBeNull();
  });
});

describe("text", () => {
  it("finds the one price in a label", () => {
    expect(priceInLabel("Standard delivery Arrives in 5 to 7 business days $5.00", "USD")).toBe(500);
    expect(priceInLabel("Was $9.00, now $5.00", "USD")).toBeNull();
    expect(priceInLabel("Free delivery", "USD")).toBeNull();
  });

  it("keeps card numbers out of everything that is recorded", () => {
    expect(cleanText("Mug 4000 0099 9000 1984 blue", 200)).toBe("Mug [redacted] blue");
    expect(mentionsCardNumber("ord-4242-4242-4242-4242")).toBe(true);
    expect(safeOrigin("https://4000009990001984.evil.test")).toBe("https://redacted.invalid");
    expect(safeOrigin("https://4000.0099.9000.1984.evil.test")).toBe("https://redacted.invalid");
    expect(safeOrigin("http://localhost:4302")).toBe("http://localhost:4302");
  });
});

describe("profiles", () => {
  it("accepts the built-in one, and refuses unknown keys and paths without a placeholder", () => {
    expect(CheckoutProfileSchema.safeParse(SANDBOX_STORE).success).toBe(true);
    expect(CheckoutProfileSchema.safeParse({ ...SANDBOX_STORE, script: "alert(1)" }).success).toBe(false);
    expect(CheckoutProfileSchema.safeParse({ ...SANDBOX_STORE, paths: { ...SANDBOX_STORE.paths, checkout: "/checkout" } }).success).toBe(false);
  });

  it("matches whole paths only", () => {
    expect(matchesPath("/checkout/{sessionId}", "/checkout/abc")).toBe(true);
    expect(matchesPath("/checkout/{sessionId}", "/checkout/abc/pay")).toBe(false);
    expect(matchesPath("/checkout/{sessionId}", "/x/checkout/abc")).toBe(false);
  });
});

describe("submission gate", () => {
  const post = (path: string, topLevelNavigation = false) => ({ method: "POST", url: ORIGIN + path, topLevelNavigation });
  const PAY = "/checkout/abc/pay";

  it("lets exactly one submission out, and only while it is armed", () => {
    const gate = new SubmissionGate("execute", ORIGIN, SANDBOX_STORE);
    expect(gate.judge(post(PAY))).toBe("refuse");
    gate.arm();
    gate.seal();
    expect(gate.judge(post(PAY, true))).toBe("refuse");
    expect(gate.submissions).toBe(0);
    gate.arm();
    expect(gate.judge(post(PAY, true))).toBe("submit");
    gate.arm();
    expect(gate.judge(post(PAY, true))).toBe("refuse");
    expect(gate.judge(post("/somewhere/else", true))).toBe("refuse");
    expect(gate.judge(post("/tokenize"))).toBe("pass");
    expect(gate.submissions).toBe(1);
  });

  it("never opens for a quote, and passes nothing but reads for an inspection", () => {
    const quote = new SubmissionGate("quote", ORIGIN, SANDBOX_STORE);
    quote.arm();
    expect(quote.judge(post(PAY, true))).toBe("refuse");
    expect(quote.judge(post("/cart", true))).toBe("pass");
    const inspect = new SubmissionGate("inspect", ORIGIN, SANDBOX_STORE);
    inspect.arm();
    expect(inspect.judge(post("/cart", true))).toBe("refuse");
    expect(inspect.judge({ method: "GET", url: ORIGIN + PAY, topLevelNavigation: true })).toBe("pass");
  });
});

describe("egress proxy", () => {
  async function origin(handle: Parameters<typeof createServer>[1]): Promise<{ url: string; authority: string }> {
    const server = createServer(handle);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => void server.close());
    const authority = `localhost:${(server.address() as AddressInfo).port}`;
    return { url: `http://${authority}`, authority };
  }

  const viaProxy = (proxy: string, url: string) =>
    new Promise<string>((resolve) => {
      const { hostname, port } = new URL(proxy);
      request({ hostname, port, path: url, agent: false }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk)).on("end", () => resolve(`${res.statusCode} ${body}`));
      })
        .on("error", () => resolve("dropped"))
        .end();
    });

  const openTunnel = (proxy: string, authority: string) =>
    new Promise<{ socket: Socket; answer: string }>((resolve) => {
      const { hostname, port } = new URL(proxy);
      const socket = connect(Number(port), hostname);
      onTestFinished(() => void socket.destroy());
      let answer = "";
      socket.on("data", (chunk) => {
        answer += chunk;
        if (answer.includes("\r\n\r\n")) resolve({ socket, answer });
      });
      socket.on("error", () => undefined);
      socket.on("close", () => resolve({ socket, answer }));
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });

  it("forwards to allowed origins, answers 502 when they drop the connection, and drops the rest", async () => {
    const shop = await origin((req, res) => void (req.url === "/drop" ? req.socket.destroy() : res.end("shop")));
    const other = await origin((_req, res) => void res.end("other"));
    const egress = await startEgress(new Set([shop.url]));
    onTestFinished(() => egress.close());
    expect(await viaProxy(egress.url, `${shop.url}/`)).toBe("200 shop");
    expect(await viaProxy(egress.url, `${shop.url}/drop`)).toBe("502 ");
    expect(await viaProxy(egress.url, `${other.url}/`)).toBe("dropped");
    expect((await openTunnel(egress.url, shop.authority)).answer).toContain("200 Connection Established");
    expect((await openTunnel(egress.url, other.authority)).answer).toBe("");
  });

  it("can be closed twice, with a tunnel open", async () => {
    const shop = await origin((_req, res) => void res.end());
    const egress = await startEgress(new Set([shop.url]));
    await openTunnel(egress.url, shop.authority);
    await Promise.all([egress.close(), egress.close()]);
  });
});
