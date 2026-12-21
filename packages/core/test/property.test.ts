import {
  canTransition,
  CheckoutHalt,
  FAILURE_CODES,
  isSettled,
  PURCHASE_STATES,
  PurchaseStateSchema,
  type ExecuteResult,
  type FailureCode,
  type InspectResult,
  type PurchaseState,
} from "@browsernet/contracts";
import * as fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { StoreClosedError, type Store } from "../src/store.ts";
import {
  agent,
  ask,
  auditOf,
  CARD_NUMBER,
  cleanUp,
  eventually,
  FakeRoute,
  FakeWallet,
  harness,
  memoryStore,
  never,
  observedCheckout,
  orderFor,
  owner,
  reach,
  type Execute,
} from "./fakes.ts";

afterEach(async () => {
  await cleanUp();
  vi.restoreAllMocks();
});

/** These say what BrowserNet could not see, so they never count as the merchant's answer. */
const NO_ANSWER: FailureCode[] = ["CHECKOUT_TIMEOUT", "CHECKOUT_INTERRUPTED", "CHECKOUT_UI_CHANGED", "PROTOCOL_ERROR", "INTERNAL"];

const stepArb = fc.oneof(
  { weight: 6, arbitrary: fc.record({ do: fc.constant("authorize" as const), good: fc.boolean() }) },
  { weight: 6, arbitrary: fc.record({ do: fc.constant("commit" as const), good: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ do: "note" as const }) },
  { weight: 1, arbitrary: fc.constant({ do: "pause" as const }) },
  { weight: 1, arbitrary: fc.constant({ do: "throw" as const }) },
);
const properStepsArb = fc.constant([
  { do: "authorize" as const, good: true },
  { do: "note" as const },
  { do: "commit" as const, good: true },
]);

const endArb = fc.oneof(
  fc.constantFrom("confirmed", "wrong total", "unreadable order", "uncertain", "handoff", "throw", "halt", "hang", "until abort", "failed after abort").map((kind) => ({ kind })),
  fc.constantFrom(...FAILURE_CODES).map((code) => ({ kind: "failed", code })),
);
const lookArb = fc.constantFrom("order", "cancelled order", "conclusive none", "silence", "handoff", "throw", "hang");

const behaviorArb = fc.record({
  steps: fc.oneof({ weight: 3, arbitrary: properStepsArb }, { weight: 2, arbitrary: fc.array(stepArb, { maxLength: 5 }) }),
  /** Whether the adapter ignores errors from the hooks and carries on. */
  swallows: fc.boolean(),
  end: endArb,
  looks: fc.array(lookArb, { minLength: 1, maxLength: 4 }),
  wallet: fc.constantFrom("approved", "approved", "approved", "slow", "denied"),
  /** Fails the nth write after approval, before or after it reached the database. */
  fault: fc.option(fc.record({ write: fc.integer({ min: 1, max: 6 }), when: fc.constantFrom("before", "after") }), { nil: null }),
  /** What happens to the service a few milliseconds after the approval. */
  event: fc.constantFrom("nothing", "nothing", "crash", "restart", "cancel"),
  eventAfterMs: fc.integer({ min: 0, max: 25 }),
});

/** The store as one process sees it: it can fail once, and it is gone after `die()`. */
function mortalStore(store: Store, fault: { write: number; when: string } | null) {
  let dead = false;
  let armed = false;
  let writes = 0;
  const view = new Proxy(store, {
    get(target, property) {
      if (property === "closed") return dead || target.closed;
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (dead) throw new StoreClosedError();
        const hit = armed && property === "apply" && (writes += 1) === fault?.write;
        if (hit && fault?.when === "before") throw new Error("injected: not written");
        const result: unknown = await Reflect.apply(value, target, args);
        if (hit) throw new Error("injected: written, answer lost");
        return result;
      };
    },
  });
  return { view, arm: () => (armed = true), die: () => (dead = true) };
}

it("keeps its promises whatever the adapter, the wallet and the database do", { timeout: 240_000 }, async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const seen = new Map<string, number>();

  await fc.assert(
    fc.asyncProperty(behaviorArb, async (behavior) => {
      let conclusive = false;
      let orderReported = false;
      const look = (kind: string | undefined): Promise<InspectResult> | InspectResult => {
        switch (kind) {
          case "order":
          case "cancelled order":
            orderReported = true;
            return { kind: "order", order: orderFor(kind === "order" ? {} : { status: "cancelled", refunded: 5036 }) };
          case "conclusive none":
            conclusive = true;
            return { kind: "none", conclusive: true, detail: "no order" };
          case "handoff":
            return { kind: "handoff", handoff: { reason: "THREE_DS_REQUIRED", message: "Authenticate" } };
          case "throw":
            throw new Error("offline");
          case "hang":
            return never();
          default:
            return { kind: "none", conclusive: false, detail: `processing ${CARD_NUMBER}` };
        }
      };

      const execute: Execute = async (ctx, hooks, { submit, routeState }) => {
        let allowed = false;
        for (const step of behavior.steps) {
          try {
            if (step.do === "authorize") {
              const card = await hooks.authorizePayment(observedCheckout(step.good ? {} : { currency: "CAD" }));
              await card.use(async () => undefined);
            } else if (step.do === "commit") {
              await hooks.commitSubmit(observedCheckout(step.good ? {} : { paymentOrigin: "http://localhost:4302" }), routeState);
              allowed = true;
              submit();
            } else if (step.do === "note") ctx.note("typed", { value: CARD_NUMBER });
            else if (step.do === "pause") await new Promise((resolve) => setTimeout(resolve, 5));
            else throw new Error(`adapter bug near ${CARD_NUMBER}`);
          } catch (error) {
            if (!behavior.swallows) throw error;
          }
        }
        const { end } = behavior;
        const fail = (code: FailureCode): ExecuteResult => {
          if (allowed && !ctx.signal.aborted && !NO_ANSWER.includes(code)) conclusive = true;
          return { kind: "failed", failure: { code, message: `no: ${CARD_NUMBER}` } };
        };
        const aborted = new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve()));
        if ("code" in end) return fail(end.code);
        switch (end.kind) {
          case "confirmed":
          case "wrong total":
            orderReported = true;
            return { kind: "confirmed", order: orderFor(end.kind === "confirmed" ? {} : { total: 1 }) };
          case "unreadable order":
            return { kind: "confirmed", order: orderFor({ total: -1 }) };
          case "handoff":
            return { kind: "handoff", handoff: { reason: "THREE_DS_REQUIRED", message: "Authenticate" } };
          case "throw":
            throw new Error("socket hang up");
          case "halt":
            throw new CheckoutHalt({ code: "PAYMENT_DECLINED", message: "guess" });
          case "hang":
            return never();
          case "until abort":
            await aborted;
            throw new Error("aborted");
          case "failed after abort":
            await aborted;
            return fail("PAYMENT_DECLINED");
          default:
            return { kind: "uncertain", detail: "no answer" };
        }
      };

      let looks = 0;
      const route = new FakeRoute({ execute, inspect: () => look(behavior.looks[Math.min(looks++, behavior.looks.length - 1)]) });
      const wallet = new FakeWallet();
      if (behavior.wallet === "slow") wallet.initial = "pending";
      if (behavior.wallet === "denied") wallet.initial = "denied";

      const store = await memoryStore();
      const process = mortalStore(store, behavior.fault);
      const timing = { executeTimeoutMs: 60, reconcileDeadlineMs: 60, orderWatchForMs: 60_000, orderWatchIntervalMs: 20 };
      const first = await harness({ store: process.view, route, wallet, timing });
      let { service } = first;

      const { id } = await ask(service);
      const { quoteHash } = await reach(service, id, "awaiting_approval");
      await service.approve(owner, id, quoteHash ?? "");
      process.arm();
      if (behavior.wallet === "slow") setTimeout(() => wallet.setAll("approved"), 5);
      await new Promise((resolve) => setTimeout(resolve, behavior.eventAfterMs));
      if (behavior.event === "cancel") await service.cancel(agent, id).catch(() => undefined);
      if (behavior.event === "restart") await service.stop();
      if (behavior.event === "crash") process.die();
      if (behavior.event === "restart" || behavior.event === "crash") ({ service } = await harness({ store, route, wallet, timing }));

      const purchase = await reach(service, id, ...PURCHASE_STATES.filter(isSettled));
      const released = purchase.state === "failed" || purchase.state === "abandoned";
      if (released && behavior.wallet !== "denied") {
        await eventually(() => wallet.spends.size === 0 || wallet.cancelled.length > 0, "the spend is cancelled");
      }
      await service.stop();

      const final = await service.getPurchase(owner, id);
      const { events, types, intact } = await auditOf(service, id);
      const states = types.filter((type) => type.startsWith("state.")).map((type): PurchaseState => PurchaseStateSchema.parse(type.slice(6)));
      const submittedAt = states.indexOf("submitted");
      seen.set(final.state, (seen.get(final.state) ?? 0) + 1);

      expect(intact).toBe(true);
      expect(route.executes.length).toBeLessThanOrEqual(1);
      expect(route.submits.length).toBeLessThanOrEqual(1);
      expect(states.filter((state) => state === "paying").length).toBe(Math.max(route.executes.length, states.includes("paying") ? 1 : 0));
      states.slice(1).forEach((state, i) => expect(canTransition(states[i] ?? "draft", state)).toBe(true));
      if (route.submits.length > 0) expect(submittedAt).toBeGreaterThan(0);
      if (submittedAt >= 0) {
        for (const state of states.slice(submittedAt + 1)) expect(["confirmed", "cancelled", "handed_off", "failed"]).toContain(state);
        if (final.state === "failed") expect(conclusive).toBe(true);
      }
      if (final.state === "confirmed" || final.state === "cancelled") expect(orderReported).toBe(true);
      if (final.state !== "failed" && final.state !== "abandoned" && final.card !== null) expect(wallet.cancelled).toEqual([]);
      expect(JSON.stringify([events, final])).not.toContain(CARD_NUMBER);

      await cleanUp();
    }),
    { numRuns: 150 },
  );
  // Guards against a generator that only ever explores one corner.
  for (const state of ["confirmed", "failed", "handed_off"]) expect(seen.get(state) ?? 0).toBeGreaterThan(3);
});
