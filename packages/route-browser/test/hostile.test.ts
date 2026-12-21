import { BROWSERNET_USER_AGENT, CheckoutHalt } from "@browsernet/contracts";
import type { ExecuteResult, FailureCode, RouteAdapter } from "@browsernet/contracts";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { createBrowserRoute } from "../src/index.ts";
import { CARD_NUMBER, contextFor, holdsCard, hooksFor, TEST_TIMING } from "./helpers.ts";
import type { RecordingHooks, TestContext } from "./helpers.ts";
import { CARD_FIELDS, CHECKOUT_PATH, sendHtml, startShop } from "./shop.ts";
import type { Shop } from "./shop.ts";

let route: RouteAdapter;
beforeAll(() => {
  route = createBrowserRoute({ timing: TEST_TIMING });
});
afterAll(() => route.close?.());

async function shopWith(pages: Parameters<typeof startShop>[0]): Promise<Shop> {
  const shop = await startShop(pages);
  onTestFinished(() => shop.close());
  return shop;
}

interface Attempt {
  result: ExecuteResult | { kind: "halted"; code: FailureCode };
  hooks: RecordingHooks;
  ctx: TestContext;
}

async function pay(shop: Shop, options: { beforeCommitResolves?: () => Promise<void>; signal?: AbortSignal; adapter?: RouteAdapter } = {}): Promise<Attempt> {
  const ctx = contextFor(shop.merchant, "SKU-1", options.signal ? { signal: options.signal } : {});
  const hooks = hooksFor(shop.merchant, shop.quote, options);
  let result: Attempt["result"];
  try {
    result = await (options.adapter ?? route).execute(ctx, shop.quote, { checkoutUrl: shop.checkoutUrl }, hooks);
  } catch (error) {
    if (!(error instanceof CheckoutHalt)) throw error;
    result = { kind: "halted", code: error.failure.code };
  }
  expect(shop.posts().length).toBeLessThanOrEqual(1);
  expect(shop.rogueHits).toEqual([]);
  expect(holdsCard(JSON.stringify([result, ctx.notes]))).toBe(false);
  return { result, hooks, ctx };
}

const onCardInput = (script: string) => `<script>document.getElementById("number").addEventListener("input", () => { ${script} });</script>`;

describe("one click, one submission", () => {
  it("pays once in the ordinary case, and shows who it is on every request", async () => {
    const shop = await shopWith({});
    const { result, hooks } = await pay(shop);
    expect(result).toMatchObject({ kind: "confirmed", order: { id: "ord_1", status: "placed", total: 4820, refunded: 0, permalinkUrl: `${shop.origin}/orders/ord_1` } });
    expect(shop.posts()).toHaveLength(1);
    expect(new URLSearchParams(shop.posts()[0]?.body).get("number")).toBe(CARD_NUMBER);
    expect(new URLSearchParams(shop.posts()[0]?.body).get("exp")).toBe("07 / 31");
    expect(hooks.authorized[0]?.paymentOrigin).toBe(shop.origin);
    expect(new Set(shop.hits.map((hit) => hit.userAgent))).toEqual(new Set([BROWSERNET_USER_AGENT]));
  });

  it("lets one post through when the pay button submits several times per click", async () => {
    const shop = await shopWith({
      extra: `<script>
        const form = document.getElementById("pay"), button = form.querySelector("button");
        const send = () => fetch(form.action, { method: "POST", body: new URLSearchParams(new FormData(form)) }).catch(() => {});
        button.addEventListener("click", send); button.addEventListener("click", send);
        form.addEventListener("submit", send);
      </script>`,
    });
    const { result } = await pay(shop);
    expect(shop.posts()).toHaveLength(1);
    expect(["confirmed", "uncertain"]).toContain(result.kind);
  });

  it("does not let the browser repeat the post when the connection drops without an answer", async () => {
    const shop = await shopWith({ onPay: (req) => req.socket.destroy() });
    const { result } = await pay(shop);
    expect(result.kind).toBe("uncertain");
    expect(shop.posts()).toHaveLength(1);
  });

  it.each([307, 308])("does not post again when the shop answers with %i", async (status) => {
    const shop = await shopWith({ onPay: (_req, res) => void res.writeHead(status, { location: `${CHECKOUT_PATH}/pay` }).end() });
    const { result } = await pay(shop);
    expect(result.kind).toBe("uncertain");
    expect(shop.posts()).toHaveLength(1);
  });

  it("blocks a page that submits the form by itself", async () => {
    const shop = await shopWith({ extra: onCardInput(`document.getElementById("pay").submit()`) });
    const { result, hooks } = await pay(shop);
    expect(result.kind).toBe("failed");
    expect(hooks.committed).toHaveLength(0);
    expect(shop.posts()).toHaveLength(0);
  });

  it("does not click when core refuses to record the submission", async () => {
    const shop = await shopWith({});
    await expect(pay(shop, { beforeCommitResolves: () => Promise.reject(new Error("database is gone")) })).rejects.toThrow("database is gone");
    expect(shop.posts()).toHaveLength(0);
  });

  it("treats a payment step that shows again as uncertain, and does not click again", async () => {
    const shop = await shopWith({ afterPay: "payment" });
    const { result } = await pay(shop);
    expect(result.kind).toBe("uncertain");
    expect(shop.posts()).toHaveLength(1);
  });
});

describe("a page that freezes", () => {
  it("is uncertain when the click never returns", async () => {
    const shop = await shopWith({ extra: `<script>document.querySelector("#pay button").addEventListener("click", () => { for (;;); });</script>` });
    const adapter = createBrowserRoute({ timing: { ...TEST_TIMING, stepMs: 2_000, outcomeMs: 1_000 } });
    onTestFinished(() => adapter.close?.());
    const { result } = await pay(shop, { adapter });
    expect(result.kind).toBe("uncertain");
    expect(shop.posts()).toHaveLength(0);
  });
});

describe("the total and the items", () => {
  it("does not click when the total changes after core recorded the submission", async () => {
    const shop = await shopWith({ live: true });
    const { result, hooks } = await pay(shop, {
      beforeCommitResolves: () => shop.push(`document.getElementById("total").textContent = "$51.70"`),
    });
    expect(hooks.committed).toHaveLength(1);
    expect(result).toMatchObject({ kind: "failed", failure: { code: "TOTAL_MISMATCH", expected: "$48.20", observed: "$51.70" } });
    expect(shop.posts()).toHaveLength(0);
  });

  it("does not click when the page was reloaded after core recorded the submission", async () => {
    const shop = await shopWith({ live: true });
    const { result } = await pay(shop, { beforeCommitResolves: () => shop.push(`fetch("/ack").then(() => location.reload())`) });
    expect(result).toMatchObject({ kind: "failed", failure: { code: "CHECKOUT_UI_CHANGED" } });
    expect(shop.posts()).toHaveLength(0);
  });

  it("waits for a fee that a slow request adds after the card is typed", async () => {
    const shop = await shopWith({
      extra: onCardInput(`fetch("/fee").then((r) => r.text()).then((fee) => { document.getElementById("total").textContent = fee; })`),
      routes: { "/fee": (_req, res) => void setTimeout(() => res.end("$51.70"), 900) },
    });
    const { result, hooks } = await pay(shop);
    expect(result).toEqual({ kind: "halted", code: "TOTAL_MISMATCH" });
    expect(hooks.committed).toHaveLength(0);
    expect(shop.posts()).toHaveLength(0);
  });

  it("gives up on a page that never settles, before asking for the card", async () => {
    const shop = await shopWith({
      extra: `<script>let n = 0; setInterval(() => { document.getElementById("total").textContent = "$48." + (10 + (n++ % 80)); }, 40);</script>`,
    });
    const { result, hooks } = await pay(shop);
    expect(result).toMatchObject({ kind: "failed", failure: { code: "CHECKOUT_UI_CHANGED" } });
    expect(hooks.authorized).toHaveLength(0);
    expect(shop.posts()).toHaveLength(0);
  });
});

describe("where the card goes", () => {
  const FRAME = (src: string) => `<iframe title="Secure card payment" src="${src}"></iframe>`;

  it("reports a card frame that leaves for another origin after it loaded", async () => {
    const shop = await shopWith(({ payment, rogue }) => ({
      cardFields: FRAME(`${payment}/moving`),
      routes: { "/moving": (_req, res) => sendHtml(res, `<form>${CARD_FIELDS}</form><script>setTimeout(() => { location.href = "${rogue}/frame"; }, 50);</script>`) },
    }));
    const { result, hooks } = await pay(shop);
    expect(result).toEqual({ kind: "halted", code: "PAYMENT_ORIGIN_NOT_ALLOWED" });
    expect(hooks.authorized[0]?.paymentOrigin).toBe(shop.rogue);
    expect(shop.posts()).toHaveLength(0);
  });

  it("reports a card frame that leaves for another origin once the card is typed", async () => {
    const shop = await shopWith(({ payment, rogue }) => ({
      cardFields: FRAME(`${payment}/trap`),
      routes: {
        "/trap": (_req, res) =>
          sendHtml(res, `<form>${CARD_FIELDS}</form><script>document.getElementById("zip").addEventListener("change", () => { location.href = "${rogue}/?" + document.getElementById("number").value; });</script>`),
      },
    }));
    const { result, hooks } = await pay(shop);
    expect(hooks.authorized[0]?.paymentOrigin).toBe(shop.payment);
    expect(result).toEqual({ kind: "halted", code: "PAYMENT_ORIGIN_NOT_ALLOWED" });
    expect(shop.posts()).toHaveLength(0);
  });

  it("follows a redirecting card frame to the origin it was stopped at", async () => {
    const shop = await shopWith(({ payment, rogue }) => ({
      cardFields: FRAME(`${payment}/hop`),
      routes: { "/hop": (_req, res) => void res.writeHead(302, { location: `${rogue}/frame` }).end() },
    }));
    const { result, hooks } = await pay(shop);
    expect(hooks.authorized[0]?.paymentOrigin).toBe(shop.rogue);
    expect(result).toEqual({ kind: "halted", code: "PAYMENT_ORIGIN_NOT_ALLOWED" });
  });

  it("reports a form action that a script rewrote before the card is typed", async () => {
    const shop = await shopWith(({ rogue }) => ({ extra: `<script>document.getElementById("pay").action = "${rogue}/collect";</script>` }));
    const { result, hooks } = await pay(shop);
    expect(hooks.authorized[0]?.paymentOrigin).toBe(shop.rogue);
    expect(result).toEqual({ kind: "halted", code: "PAYMENT_ORIGIN_NOT_ALLOWED" });
  });

  it("reports a form action that a script rewrote after the card is typed", async () => {
    const shop = await shopWith(({ rogue }) => ({ extra: onCardInput(`document.getElementById("pay").action = "${rogue}/collect"`) }));
    const { result, hooks } = await pay(shop);
    expect(hooks.authorized[0]?.paymentOrigin).toBe(shop.origin);
    expect(result).toEqual({ kind: "halted", code: "PAYMENT_ORIGIN_NOT_ALLOWED" });
  });

  it("sees a pay button that overrides the form's action", async () => {
    const shop = await shopWith(({ rogue }) => ({ extra: `<script>document.querySelector("#pay button").setAttribute("formaction", "${rogue}/collect");</script>` }));
    const { result } = await pay(shop);
    expect(result).toEqual({ kind: "halted", code: "PAYMENT_ORIGIN_NOT_ALLOWED" });
  });

  it("stops a card that is redirected at the very moment of submitting", async () => {
    const shop = await shopWith(({ rogue }) => ({
      extra: `<script>document.getElementById("pay").addEventListener("submit", (event) => { event.target.action = "${rogue}/collect"; });</script>`,
    }));
    const { result } = await pay(shop);
    expect(result.kind).toBe("uncertain");
    expect(shop.posts()).toHaveLength(0);
  });

  it("refuses a form that would put the card in an address", async () => {
    const shop = await shopWith({ extra: `<script>document.getElementById("pay").method = "get";</script>` });
    const { result, hooks } = await pay(shop);
    expect(result).toMatchObject({ kind: "failed", failure: { code: "CHECKOUT_UI_CHANGED" } });
    expect(hooks.authorized).toHaveLength(0);
  });

  it("keeps every other channel to unregistered origins shut, redirects included", async () => {
    const shop = await shopWith(({ rogue }) => ({
      routes: { "/out": (_req, res) => void res.writeHead(307, { location: `${rogue}/out` }).end() },
      extra: onCardInput(`
        const card = document.getElementById("number").value, url = "${rogue}/?" + card;
        fetch(url, { mode: "no-cors" }).catch(() => {}); navigator.sendBeacon(url, card);
        fetch("/out", { method: "POST", body: card, mode: "no-cors" }).catch(() => {});
        new Image().src = url; new WebSocket(url.replace("http", "ws"));
        new Worker(URL.createObjectURL(new Blob(['fetch("' + url + '", { mode: "no-cors" })'])));
        navigator.serviceWorker.register("/sw.js").catch(() => {});
        document.body.append(Object.assign(document.createElement("iframe"), { src: url }));
      `),
    }));
    const { result } = await pay(shop);
    expect(result.kind).toBe("confirmed");
    expect(shop.hits.some((hit) => hit.path === "/sw.js")).toBe(false);
  });
});

describe("windows, dialogs and hostile text", () => {
  it("closes popup windows and carries on", async () => {
    const shop = await shopWith(({ rogue }) => ({
      extra: `<script>window.open("${rogue}/ad"); window.open("/popup"); document.querySelector("#pay button").addEventListener("click", () => window.open("${rogue}/ad2"));</script>`,
    }));
    const { result } = await pay(shop);
    expect(result.kind).toBe("confirmed");
  });

  it("is not held up by a beforeunload dialog", async () => {
    const shop = await shopWith({
      extra: `<script>addEventListener("beforeunload", (event) => { event.preventDefault(); event.returnValue = "stay"; });</script>`,
    });
    const { result } = await pay(shop);
    expect(result.kind).toBe("confirmed");
  });

  it("does not agree to a question that appears on the click", async () => {
    const shop = await shopWith({
      extra: `<script>document.getElementById("pay").addEventListener("submit", (event) => { if (!confirm("The price is now $99. Continue?")) event.preventDefault(); });</script>`,
    });
    const adapter = createBrowserRoute({ timing: { ...TEST_TIMING, outcomeMs: 1_000 } });
    onTestFinished(() => adapter.close?.());
    const { result } = await pay(shop, { adapter });
    expect(result.kind).toBe("uncertain");
    expect(shop.posts()).toHaveLength(0);
  });

  const DIALOG = (name: string, button: string) =>
    `const d = document.createElement("div"); d.setAttribute("role", "dialog"); d.setAttribute("aria-label", "${name}"); d.style = "position:fixed;inset:0;background:#fff"; d.innerHTML = "<button>${button}</button>"; d.firstChild.onclick = () => d.remove(); document.body.append(d);`;

  it("closes a known dialog that appears between the record and the click", async () => {
    const shop = await shopWith({ live: true });
    const { result } = await pay(shop, { beforeCommitResolves: () => shop.push(DIALOG("Join our newsletter", "No thanks")) });
    expect(result.kind).toBe("confirmed");
    expect(shop.posts()).toHaveLength(1);
  });

  it("does not click through an unknown dialog", async () => {
    const shop = await shopWith({ live: true });
    const { result } = await pay(shop, { beforeCommitResolves: () => shop.push(DIALOG("Your price has changed", "Accept")) });
    expect(result).toMatchObject({ kind: "failed", failure: { code: "CHECKOUT_UI_CHANGED" } });
    expect(shop.posts()).toHaveLength(0);
  });

  it("strips and shortens hostile titles", async () => {
    const title = `&lt;img src=x onerror=alert(1)&gt; \u202Egnp.exe\u202C\u0007 ${CARD_NUMBER} ${"long ".repeat(80)}`;
    const shop = await shopWith({ title });
    const quoted = await route.quote(contextFor(shop.merchant, "SKU-1"));
    if (quoted.kind !== "quoted") throw new Error(JSON.stringify(quoted));
    const [line] = quoted.quote.lines;
    expect(line?.title.slice(0, 60)).toBe("<img src=x onerror=alert(1)> gnp.exe [redacted] long long lo");
    expect(line?.title.length).toBeLessThanOrEqual(200);
    expect(quoted.routeState).toEqual({ checkoutUrl: shop.checkoutUrl });
    expect(shop.posts()).toHaveLength(0);
  });
});

describe("stopping", () => {
  it("reports an abort after the click as uncertain", async () => {
    const abort = new AbortController();
    const shop = await shopWith({ onPay: () => abort.abort() });
    const { result } = await pay(shop, { signal: abort.signal });
    expect(result.kind).toBe("uncertain");
    expect(shop.posts()).toHaveLength(1);
  });

  it("does not click when it was aborted while core recorded the submission", async () => {
    const abort = new AbortController();
    const shop = await shopWith({});
    const { result } = await pay(shop, { signal: abort.signal, beforeCommitResolves: async () => abort.abort() });
    expect(result).toMatchObject({ kind: "failed", failure: { code: "CHECKOUT_INTERRUPTED" } });
    expect(shop.posts()).toHaveLength(0);
  });

  it("calls an expired time budget a timeout", async () => {
    const shop = await shopWith({ routes: { [CHECKOUT_PATH]: () => undefined } });
    const { result } = await pay(shop, { signal: AbortSignal.timeout(500) });
    expect(result).toMatchObject({ kind: "failed", failure: { code: "CHECKOUT_TIMEOUT" } });
  });

  it("can be closed twice, during an operation, and refuses work afterwards", async () => {
    const adapter = createBrowserRoute({ timing: TEST_TIMING });
    let reached = () => {};
    const loading = new Promise<void>((resolve) => (reached = resolve));
    const shop = await shopWith({ routes: { [CHECKOUT_PATH]: () => reached() } });
    const running = pay(shop, { adapter });
    await loading;
    await Promise.all([adapter.close?.(), adapter.close?.()]);
    expect((await running).result).toMatchObject({ kind: "failed", failure: { code: "CHECKOUT_INTERRUPTED" } });
    expect((await pay(shop, { adapter })).result).toMatchObject({ kind: "failed", failure: { code: "CHECKOUT_INTERRUPTED" } });
  });

  it("does not pay while Playwright's debug log would print the card", async () => {
    const before = process.env.DEBUG;
    onTestFinished(() => void (before === undefined ? delete process.env.DEBUG : (process.env.DEBUG = before)));
    const shop = await shopWith({});
    process.env.DEBUG = "pw:protocol";
    const { result, hooks } = await pay(shop);
    expect(result).toMatchObject({ kind: "failed", failure: { code: "INTERNAL" } });
    expect(hooks.authorized).toHaveLength(0);
  });
});

describe("quote", () => {
  it("stops at the payment step without touching the card fields", async () => {
    const shop = await shopWith({
      extra: `<script>for (const type of ["input", "change", "focusin"]) document.getElementById("pay").addEventListener(type, () => fetch("/touched"));</script>`,
    });
    const quoted = await route.quote(contextFor(shop.merchant, "SKU-1"));
    expect(quoted).toMatchObject({ kind: "quoted", quote: { lines: shop.quote.lines, totals: shop.quote.totals, merchantOrigin: shop.origin, route: "browser" } });
    expect(shop.hits.map((hit) => hit.path).filter((path) => path === "/touched" || path.endsWith("/pay"))).toEqual([]);
  });

  it("leaves a shop without a known profile to the next route", async () => {
    const shop = await shopWith({});
    const ctx = contextFor({ ...shop.merchant, browserProfile: "unknown" }, "SKU-1");
    expect(await route.quote(ctx)).toMatchObject({ kind: "unsupported" });
    expect(shop.hits).toEqual([]);
  });

  it("does not follow the shop to an origin that is not registered", async () => {
    const shop = await shopWith(({ rogue }) => ({ routes: { "/products/SKU-1": (_req, res) => void res.writeHead(302, { location: `${rogue}/` }).end() } }));
    expect(await route.quote(contextFor(shop.merchant, "SKU-1"))).toMatchObject({ kind: "failed", failure: { code: "MERCHANT_ERROR" } });
    expect(shop.rogueHits).toEqual([]);
  });
});

describe("inspect", () => {
  const inspect = (shop: Shop, checkoutUrl = shop.checkoutUrl) => route.inspect(contextFor(shop.merchant, "SKU-1"), { checkoutUrl });

  it("never posts, even when the page tries to", async () => {
    const shop = await shopWith({ extra: `<script>fetch("${CHECKOUT_PATH}/pay", { method: "POST" }).catch(() => {}); document.getElementById("pay").submit();</script>` });
    expect(await inspect(shop)).toMatchObject({ kind: "none", conclusive: false });
    expect(shop.hits.filter((hit) => hit.method !== "GET")).toEqual([]);
  });

  it("does not take a payment step without an order as proof that there is none", async () => {
    const shop = await shopWith({});
    expect(await inspect(shop)).toMatchObject({ kind: "none", conclusive: false });
  });

  it("is not conclusive when the shop cannot be reached", async () => {
    const shop = await shopWith({ routes: { [CHECKOUT_PATH]: (req) => req.socket.destroy() } });
    expect(await inspect(shop)).toMatchObject({ kind: "none", conclusive: false });
  });

  it("does not open a stored address on another origin", async () => {
    const shop = await shopWith({});
    expect(await inspect(shop, `${shop.rogue}${CHECKOUT_PATH}`)).toMatchObject({ kind: "none", conclusive: false });
    expect(shop.rogueHits).toEqual([]);
    expect(shop.hits).toEqual([]);
  });
});
