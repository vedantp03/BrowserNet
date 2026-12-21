import { sha256Canonical } from "@browsernet/contracts";

export interface Answer {
  status: number;
  body: object;
}

export type Attempt =
  | { kind: "answered"; answer: Answer }
  /** Processed, but the client never hears about it. A replay gets the stored answer. */
  | { kind: "lost"; answer: Answer }
  /** Dropped before processing. A replay starts over. */
  | { kind: "crashed" };

export type Delivery = { kind: "send"; answer: Answer } | { kind: "drop" } | { kind: "conflict" };

interface Entry {
  fingerprint: string;
  answer: Answer | null;
  running: Promise<Attempt> | null;
}

/** UCP replay protection: one key, one request, one result. */
export class IdempotencyStore {
  readonly #entries = new Map<string, Entry>();

  async run(key: string, request: { method: string; path: string; body: unknown }, produce: () => Promise<Attempt>): Promise<Delivery> {
    const fingerprint = sha256Canonical({ ...request, body: request.body ?? null });
    let entry = this.#entries.get(key);
    if (entry && entry.fingerprint !== fingerprint) return { kind: "conflict" };
    if (!entry) {
      entry = { fingerprint, answer: null, running: null };
      this.#entries.set(key, entry);
    }
    while (entry.running) await entry.running.catch(() => undefined);
    if (entry.answer) return { kind: "send", answer: entry.answer };

    entry.running = produce();
    try {
      const attempt = await entry.running;
      if (attempt.kind === "crashed") return { kind: "drop" };
      entry.answer = attempt.answer;
      return attempt.kind === "lost" ? { kind: "drop" } : { kind: "send", answer: attempt.answer };
    } finally {
      entry.running = null;
    }
  }

  clear(): void {
    this.#entries.clear();
  }
}
