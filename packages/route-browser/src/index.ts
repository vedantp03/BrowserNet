import type { Failure, RouteAdapter, RouteContext } from "@browsernet/contracts";
import { chromium } from "playwright";
import type { Browser } from "playwright";
import { z } from "zod";
import { executeCheckout, inspectCheckout } from "./execute.ts";
import type { Mode } from "./gate.ts";
import { CheckoutProfileSchema, matchesPath, SANDBOX_STORE } from "./profile.ts";
import type { CheckoutProfile } from "./profile.ts";
import { quoteCheckout } from "./quote.ts";
import { CheckoutSession, DEFAULT_TIMING } from "./session.ts";
import type { BrowserTiming } from "./session.ts";
import { HookError, interruption, Stop } from "./stop.ts";

export { CheckoutProfileSchema } from "./profile.ts";
export type { CheckoutProfile } from "./profile.ts";
export type { BrowserTiming } from "./session.ts";

export interface BrowserRouteOptions {
  headless?: boolean;
  /** Added to the built-in "sandbox-store". Keys are what `merchant.browserProfile` refers to. */
  profiles?: Record<string, CheckoutProfile>;
  timing?: Partial<BrowserTiming>;
}

const StateSchema = z.looseObject({ checkoutUrl: z.url().max(2000) });

/** Playwright's own debug log prints every message to the browser, and with it the card. */
const debugLogIsOn = () => /(?:^|[\s,])(?:pw:|\*)/.test(process.env.DEBUG ?? "");

export function createBrowserRoute(options: BrowserRouteOptions = {}): RouteAdapter {
  const profiles = z.record(z.string(), CheckoutProfileSchema).parse({ "sandbox-store": SANDBOX_STORE, ...options.profiles });
  const timing: BrowserTiming = { ...DEFAULT_TIMING, ...options.timing };
  const shutdown = new AbortController();
  let browser: Promise<Browser> | null = null;
  let closing: Promise<void> | undefined;
  const tabs = new Set<Promise<CheckoutSession>>();

  const profileOf = (ctx: RouteContext): CheckoutProfile | undefined => {
    const name = ctx.merchant.browserProfile;
    return name !== undefined && Object.hasOwn(profiles, name) ? profiles[name] : undefined;
  };

  function sharedBrowser(): Promise<Browser> {
    if (browser) return browser;
    const launched = chromium.launch({
      channel: "chrome",
      headless: options.headless ?? true,
      // Stopping is up to the process that owns this route: it has to settle its purchases first.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      // Keeps WebRTC, which does not use the proxy, from reaching other hosts over UDP.
      args: ["--webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });
    browser = launched;
    const forget = () => {
      if (browser === launched) browser = null;
    };
    launched.then((running) => running.on("disconnected", forget), forget);
    return launched;
  }

  /**
   * Runs one operation in its own context, which is gone when this returns. Errors from Playwright can
   * quote page text and typed values, so they never leave this function.
   */
  async function run<T>(ctx: RouteContext, mode: Mode, work: (session: CheckoutSession, profile: CheckoutProfile) => Promise<T>, onFailure: (failure: Failure) => T): Promise<T> {
    const signal = AbortSignal.any([ctx.signal, shutdown.signal]);
    const profile = profileOf(ctx);
    if (!profile) return onFailure({ code: "INTERNAL", message: "No browser checkout profile is registered for this shop." });
    if (signal.aborted) return onFailure(interruption(signal));
    let session: CheckoutSession | undefined;
    const stop = () => void session?.close();
    signal.addEventListener("abort", stop, { once: true });
    const tab = sharedBrowser().then((running) => CheckoutSession.open(running, { ctx, mode, profile, timing, signal }));
    tabs.add(tab);
    try {
      session = await tab;
      // An abort while the tab was still opening found nothing to close.
      session.throwIfInterrupted();
      return await work(session, profile);
    } catch (error) {
      if (error instanceof HookError) throw error.original;
      if (signal.aborted) return onFailure(interruption(signal));
      if (error instanceof Stop) return onFailure(error.failure);
      return onFailure({ code: "INTERNAL", message: session ? "The browser failed during this checkout." : "The browser could not be started." });
    } finally {
      signal.removeEventListener("abort", stop);
      await session?.close();
      tabs.delete(tab);
    }
  }

  return {
    route: "browser",

    async quote(ctx) {
      if (!ctx.merchant.routes.includes("browser") || !profileOf(ctx)) {
        return { kind: "unsupported", detail: "No browser checkout profile is registered for this shop." };
      }
      return run(ctx, "quote", quoteCheckout, (failure) => ({ kind: "failed", failure }));
    },

    async execute(ctx, _quote, routeState, hooks) {
      const failed = (failure: Failure) => ({ kind: "failed" as const, failure });
      if (debugLogIsOn()) return failed({ code: "INTERNAL", message: "Playwright's debug log is on and would print the card, so BrowserNet did not pay." });
      return run(
        ctx,
        "execute",
        async (session, profile) => executeCheckout(session, checkedState(ctx, profile, routeState), hooks),
        failed,
      );
    },

    async inspect(ctx, routeState) {
      return run(
        ctx,
        "inspect",
        async (session, profile) => inspectCheckout(session, checkedState(ctx, profile, routeState)),
        // Not being able to look says nothing about whether there is an order.
        (failure) => ({ kind: "none", conclusive: false, detail: failure.message }),
      );
    },

    close() {
      closing ??= (async () => {
        shutdown.abort();
        // Tabs go first: Chrome hangs for half a minute when it is told to quit while a tab is closing.
        await Promise.allSettled([...tabs].map(async (tab) => (await tab).close()));
        const running = await browser?.catch(() => null);
        await running?.close().catch(() => undefined);
      })();
      return closing;
    },
  };
}

function checkedState(ctx: RouteContext, profile: CheckoutProfile, routeState: unknown) {
  const state = StateSchema.safeParse(routeState);
  if (state.success) {
    const url = new URL(state.data.checkoutUrl);
    if (url.origin === ctx.merchant.origin && matchesPath(profile.paths.checkout, url.pathname)) return state.data;
  }
  throw new Stop("INTERNAL", "The stored checkout address is missing or not on the shop's site.");
}
