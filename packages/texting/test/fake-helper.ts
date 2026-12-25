import { type Purchase } from "@browsernet/contracts";
import { HelperError, type TextHelper } from "../src/index.ts";
import { MERCHANT, open, World } from "./world.ts";

/** Stands in for the owner's own agent. Each turn does what the test says. */
export class FakeHelper implements TextHelper {
  readonly name = "Claude";
  readonly agentId = "agent-helper";
  readonly heard: string[] = [];
  /** What it was told about the time before each text. */
  readonly earlier: string[] = [];
  turns: ((signal: AbortSignal, onWoken: () => void) => Promise<string>)[] = [];
  answer(text: string, signal: AbortSignal, onWoken: () => void = () => undefined, earlier = ""): Promise<string> {
    this.heard.push(text);
    this.earlier.push(earlier);
    const next = this.turns.shift();
    return next === undefined ? Promise.resolve("Nothing to say.") : next(signal, onWoken);
  }
}

export async function openWithHelper(world = new World()) {
  const helper = new FakeHelper();
  let chosen: TextHelper | null = helper;
  const talk = await open(world, { helper: () => chosen });
  let requests = 0;
  const picks = (sku: string): Promise<Purchase> => talk.service.requestPurchase({ kind: "agent", id: helper.agentId }, { merchantId: MERCHANT.id, sku, quantity: 1, maxTotal: 50_000, reason: "It fits" }, `helper-${(requests += 1)}`);
  const disconnect = (): void => void (chosen = null);
  return { ...talk, helper, picks, disconnect };
}

export const away = (): Promise<string> => Promise.reject(new HelperError("It cannot be reached right now.", { isAway: true }));

/** A turn that begins with waking the agent and lasts until the test ends it. */
export function slowTurn() {
  let settle: { resolve(text: string): void; reject(error: Error): void } = { resolve: () => undefined, reject: () => undefined };
  const work = new Promise<string>((resolve, reject) => void (settle = { resolve, reject }));
  return {
    turn: (_: AbortSignal, onWoken: () => void): Promise<string> => (onWoken(), work),
    answers: (text: string) => settle.resolve(text),
    fails: () => settle.reject(new HelperError("It was woken, but has not come for your text.", { isAway: true })),
  };
}
