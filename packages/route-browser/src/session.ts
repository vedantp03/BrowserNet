import { setTimeout as delay } from "node:timers/promises";
import { BROWSERNET_USER_AGENT } from "@browsernet/contracts";
import type { RouteContext } from "@browsernet/contracts";
import type { Browser, BrowserContext, Frame, Locator, Page, Request, Route } from "playwright";
import { startEgress } from "./egress.ts";
import type { Egress } from "./egress.ts";
import { SubmissionGate } from "./gate.ts";
import type { Mode } from "./gate.ts";
import { LookSchema, PressSchema, runOn } from "./page-script.ts";
import type { Handle, Press } from "./page-script.ts";
import type { CheckoutProfile, Field, StepKind } from "./profile.ts";
import { HookError, Stop } from "./stop.ts";
import { safeOrigin } from "./text.ts";

export interface BrowserTiming {
  /** Longest wait for a page, a step or a form. */
  stepMs: number;
  /** The order summary counts as settled when nothing in it changed for this long. */
  quietMs: number;
  /** Longest wait for the order summary to settle. */
  settleMs: number;
  /** Longest wait for a known outcome after the pay button was clicked. */
  outcomeMs: number;
  /** How long a "processing" page may stay before core takes over with `inspect`. */
  processingMs: number;
  pollMs: number;
  /** How long a quote says it is valid. */
  quoteTtlMs: number;
}

export const DEFAULT_TIMING: BrowserTiming = {
  stepMs: 20_000,
  quietMs: 750,
  settleMs: 8_000,
  outcomeMs: 45_000,
  processingMs: 2_000,
  pollMs: 50,
  quoteTtlMs: 15 * 60_000,
};

/** What the tab shows at one instant. */
export interface View {
  /** Differs between two documents, even when they have the same address. */
  document: number;
  kind: StepKind | null;
  /** The browser's own error page: the connection dropped, or the request was refused here. */
  broken: boolean;
  /** HTTP status of the last page answer, or 0 before any. */
  status: number;
}

const isErrorPage = (url: string) => url.startsWith("chrome-error:");

/** Resolves to null after `ms`. The abandoned promise can no longer cause an unhandled rejection. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    work.catch(() => undefined);
  }
}

/** One isolated tab at one merchant. It can reach only that merchant and its registered payment origins. */
export class CheckoutSession {
  readonly page: Page;
  readonly gate: SubmissionGate;
  readonly ctx: RouteContext;
  readonly profile: CheckoutProfile;
  readonly timing: BrowserTiming;
  readonly signal: AbortSignal;
  readonly #context: BrowserContext;
  readonly #egress: Egress;
  readonly #allowed: ReadonlySet<string>;
  readonly #blockedFrames = new WeakMap<Frame, string>();
  readonly #notedOrigins = new Set<string>();
  readonly #pending = new Set<Request>();
  #status = 0;
  #closing: Promise<void> | undefined;

  private constructor(parts: {
    page: Page;
    context: BrowserContext;
    egress: Egress;
    allowed: ReadonlySet<string>;
    options: SessionOptions;
  }) {
    const { ctx, mode, profile, timing, signal } = parts.options;
    this.page = parts.page;
    this.#context = parts.context;
    this.#egress = parts.egress;
    this.#allowed = parts.allowed;
    this.ctx = ctx;
    this.profile = profile;
    this.timing = timing;
    this.signal = signal;
    this.gate = new SubmissionGate(mode, ctx.merchant.origin, profile);
  }

  static async open(browser: Browser, options: SessionOptions): Promise<CheckoutSession> {
    const allowed = new Set([options.ctx.merchant.origin, ...options.ctx.merchant.paymentOrigins]);
    const egress = await startEgress(allowed);
    let context: BrowserContext | undefined;
    try {
      context = await browser.newContext({
        userAgent: BROWSERNET_USER_AGENT,
        // Prices are parsed as en-US, so ask for them that way.
        locale: "en-US",
        serviceWorkers: "block",
        acceptDownloads: false,
        proxy: { server: egress.url },
      });
      context.setDefaultTimeout(options.timing.stepMs);
      const page = await context.newPage();
      const session = new CheckoutSession({ page, context, egress, allowed, options });
      await session.#contain();
      return session;
    } catch (error) {
      await context?.close().catch(() => undefined);
      await egress.close();
      throw error;
    }
  }

  /** Safe to call more than once, and while other calls are running: those then reject. */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      this.gate.seal();
      await this.#context.close().catch(() => undefined);
      await this.#egress.close();
    })();
    return this.#closing;
  }

  async #contain(): Promise<void> {
    const { page } = this;
    await this.#context.route(() => true, (route) => this.#decide(route));
    this.#context.on("page", (popup) => {
      if (popup !== page) popup.close().catch(() => undefined);
    });
    // Leaving a page is always fine. Any other question from the page is declined, because agreeing to
    // text that nobody has read could mean agreeing to a different price.
    this.#context.on("dialog", (dialog) => {
      const answer = dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss();
      answer.catch(() => undefined);
    });
    page.on("request", (request) => {
      if (request.resourceType() === "fetch" || request.resourceType() === "xhr") this.#pending.add(request);
    });
    page.on("requestfinished", (request) => this.#pending.delete(request));
    page.on("requestfailed", (request) => {
      this.#pending.delete(request);
      const frame = this.#navigatingFrame(request);
      const origin = new URL(request.url()).origin;
      if (frame && !this.allows(origin)) this.#blockedFrames.set(frame, origin);
    });
    page.on("framenavigated", (frame) => {
      if (!isErrorPage(frame.url())) this.#blockedFrames.delete(frame);
    });
    page.on("response", (response) => {
      const isRedirect = response.status() >= 300 && response.status() < 400;
      if (!isRedirect && this.#navigatingFrame(response.request()) === page.mainFrame()) this.#status = response.status();
    });
  }

  #navigatingFrame(request: Request): Frame | null {
    if (!request.isNavigationRequest()) return null;
    try {
      return request.frame();
    } catch {
      // Playwright has no frame yet for the first request of a new window.
      return null;
    }
  }

  async #decide(route: Route): Promise<void> {
    const request = route.request();
    try {
      const url = new URL(request.url());
      if (url.protocol.startsWith("http") && !this.allows(url.origin)) {
        this.#noteBlocked(url.origin);
        await route.abort("blockedbyclient");
        return;
      }
      const frame = this.#navigatingFrame(request);
      const topLevelNavigation = request.isNavigationRequest() && (frame === null || frame.parentFrame() === null);
      switch (this.gate.judge({ method: request.method(), url: request.url(), topLevelNavigation })) {
        case "pass":
          await route.continue();
          return;
        case "refuse":
          await route.abort("blockedbyclient");
          return;
        case "submit":
          await this.#submitOnce(route);
          return;
      }
    } catch {
      // The request or the whole context is gone, so there is nothing left to answer.
      await route.abort("failed").catch(() => undefined);
    }
  }

  /**
   * Sends the payment from here instead of letting Chrome send it. When a connection drops without an
   * answer, Chrome repeats the request by itself, POST included, which would pay twice for one click.
   */
  async #submitOnce(route: Route): Promise<void> {
    const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 0 });
    // These two statuses tell the browser to post the same form again somewhere else.
    if (response.status() === 307 || response.status() === 308) await route.abort("failed");
    else await route.fulfill({ response });
  }

  #noteBlocked(origin: string): void {
    const shown = safeOrigin(origin);
    if (this.#notedOrigins.has(shown) || this.#notedOrigins.size >= 10) return;
    this.#notedOrigins.add(shown);
    this.ctx.note("browser.request_blocked", { origin: shown });
  }

  allows(origin: string): boolean {
    return this.#allowed.has(origin);
  }

  /** Where a frame was heading when it was stopped. Null when the frame is not on an error page. */
  blockedOrigin(frame: Frame): string | null {
    return isErrorPage(frame.url()) ? (this.#blockedFrames.get(frame) ?? null) : null;
  }

  isBroken(frame: Frame): boolean {
    return isErrorPage(frame.url());
  }

  get requestsPending(): boolean {
    return this.#pending.size > 0;
  }

  throwIfInterrupted(): void {
    if (this.signal.aborted) throw new Stop("CHECKOUT_INTERRUPTED", "The checkout was stopped before it finished.");
  }

  /**
   * Repeats `probe` until it returns something, for at most `budgetMs`. A page that navigates in the
   * middle of a read makes Playwright throw, which only means that the read has to be repeated.
   */
  async until<T>(budgetMs: number, probe: () => Promise<T | null>): Promise<T | null> {
    const deadline = performance.now() + budgetMs;
    for (;;) {
      this.throwIfInterrupted();
      const left = deadline - performance.now();
      if (left <= 0) return null;
      try {
        const found = await within(probe(), left);
        if (found !== null) return found;
      } catch (error) {
        if (error instanceof Stop || error instanceof HookError) throw error;
      }
      await this.pause();
    }
  }

  /** One polling interval, or less when the operation is interrupted. */
  async pause(): Promise<void> {
    await delay(this.timing.pollMs, undefined, { signal: this.signal }).catch(() => undefined);
  }

  async look(): Promise<View> {
    const seen = LookSchema.parse(await runOn(this.page, { op: "look", profile: this.profile }));
    const broken = isErrorPage(this.page.url());
    if (!seen.ready) throw new Error("The page is still loading");
    // A step name counts only on the merchant's own pages.
    const name = seen.origin === this.ctx.merchant.origin ? seen.step : null;
    const kind = name !== null && Object.hasOwn(this.profile.step.names, name) ? (this.profile.step.names[name] ?? null) : null;
    return { document: seen.document, kind, broken, status: this.#status };
  }

  /** Opens an address on the merchant's own site. */
  async open(url: string): Promise<View> {
    if (!URL.canParse(url) || new URL(url).origin !== this.ctx.merchant.origin) {
      throw new Stop("INTERNAL", "The checkout address is not on the merchant's site.");
    }
    try {
      await this.page.goto(url, { waitUntil: "commit" });
    } catch {
      this.throwIfInterrupted();
      const blocked = this.blockedOrigin(this.page.mainFrame());
      if (blocked) throw new Stop("MERCHANT_ERROR", "The shop sent the browser to a site that is not registered for it.", { observed: safeOrigin(blocked) });
      throw new Stop("MERCHANT_ERROR", "The shop could not be reached.");
    }
    const view = await this.until(this.timing.stepMs, () => this.look());
    if (!view) throw new Stop("CHECKOUT_TIMEOUT", "The shop did not finish loading its page in time.");
    return view;
  }

  /** Waits for a known step. With `since`, it has to be another step, or the same one in a new document. */
  async nextStep(since: View | null): Promise<View> {
    let moved = since === null;
    const view = await this.until(this.timing.stepMs, async () => {
      const now = await this.look();
      if (since && now.document === since.document && now.kind === since.kind) return null;
      moved = true;
      return now.kind !== null || now.broken || now.status >= 400 ? now : null;
    });
    if (view) return view;
    throw moved
      ? new Stop("CHECKOUT_UI_CHANGED", "The shop shows a page that BrowserNet does not know.")
      : new Stop("CHECKOUT_TIMEOUT", "The shop did not move on to the next step in time.");
  }

  /** The one visible control for a field. Null when it is missing. */
  async findField(scope: Page | Frame, field: Field): Promise<Handle | null> {
    const controls = scope.locator("input, select, textarea");
    const byLabel = await this.#onlyVisible(scope.getByLabel(field.label, { exact: true }).and(controls), field.label);
    if (byLabel || !field.autocomplete) return byLabel;
    return this.#onlyVisible(controls.and(scope.locator(`[autocomplete~="${field.autocomplete}"]`)), field.label);
  }

  findButton(name: string): Promise<Handle | null> {
    return this.#onlyVisible(this.page.getByRole("button", { name, exact: true }), name);
  }

  async #onlyVisible(locator: Locator, name: string): Promise<Handle | null> {
    const handles = await locator.filter({ visible: true }).elementHandles();
    if (handles.length > 1) throw new Stop("CHECKOUT_UI_CHANGED", `The shop shows "${name}" more than once.`);
    return handles[0] ?? null;
  }

  async fill(field: Field, value: string | undefined): Promise<void> {
    if (value === undefined) return;
    const filled = await this.until(this.timing.stepMs, async () => {
      const control = await this.findField(this.page, field);
      if (!control) return field.optional ? "absent" : null;
      return (await runOn(control, { op: "set", value })) === true ? "filled" : null;
    });
    if (filled === null) throw new Stop("CHECKOUT_UI_CHANGED", `The shop's "${field.label}" field is missing or did not take its value.`);
  }

  /**
   * One attempt to click, in a single call into the page. It never waits or retries, unlike Playwright's
   * own click. `unknown` means that the call was cut short, and the click may have happened.
   */
  async press(button: Handle, expected: string | null): Promise<Press | { outcome: "unknown" }> {
    try {
      const result = await within(runOn(button, { op: "press", profile: this.profile, expected }), this.timing.stepMs);
      const parsed = PressSchema.safeParse(result);
      return parsed.success ? parsed.data : { outcome: "unknown" };
    } catch {
      return { outcome: "unknown" };
    }
  }

  /** Clicks an ordinary button once, closing known dialogs that cover it. Not for the pay button. */
  async pressButton(name: string): Promise<void> {
    const pressed = await this.until(this.timing.stepMs, async () => {
      const button = await this.findButton(name);
      if (button) {
        const { outcome } = await this.press(button, null);
        if (outcome === "pressed" || outcome === "unknown") return true;
      }
      await this.dismissOverlays();
      return null;
    });
    if (!pressed) throw new Stop("CHECKOUT_UI_CHANGED", `The shop's "${name}" button is missing or cannot be clicked.`);
  }

  /** Closes the dialogs that the profile knows, and leaves all others alone. Returns how many it closed. */
  async dismissOverlays(): Promise<number> {
    let closed = 0;
    for (const overlay of this.profile.overlays) {
      const dialog = this.page.getByRole("dialog", { name: overlay.dialog, exact: true });
      const button = await this.#onlyVisible(dialog.getByRole("button", { name: overlay.close, exact: true }), overlay.close);
      if (!button || (await this.press(button, null)).outcome !== "pressed") continue;
      closed += 1;
      this.ctx.note("browser.overlay_closed", { dialog: overlay.dialog });
    }
    return closed;
  }
}

export interface SessionOptions {
  ctx: RouteContext;
  mode: Mode;
  profile: CheckoutProfile;
  timing: BrowserTiming;
  /** Aborts with the caller's signal, and when the route is closed. */
  signal: AbortSignal;
}
