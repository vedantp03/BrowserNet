import { createHmac, randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicPost } from "../src/public-post.ts";
import { createWakers, type Waker, type WakersOptions } from "../src/wakers.ts";

const NEVER = new AbortController().signal;
const CALLBACK = "https://agents.example/hooks/1";
const TASK = { address: "https://api.anthropic.com/v1/claude_code/routines/trig_01AbC/fire", token: `sk-ant-oat01-${"x".repeat(40)}` };
const newSecret = (): string => `whsec_${randomBytes(32).toString("base64")}`;

let kept: Record<string, Waker>;
let now: number;
let chosen: string | null;
let awake: string[];
let posts: (PublicPost & { url: string })[];
let starts: { url: string; headers: Headers; body: unknown }[];
/** What the callback and Anthropic answer next. The last one stays. */
let callback: ((body: string) => { status: number; body: string } | Error)[];
let anthropic: (number | Error)[];

const echo = (body: string) => ({ status: 200, body: JSON.stringify({ challenge: (JSON.parse(body) as { challenge?: string }).challenge }) });
const status = (code: number) => () => ({ status: code, body: "" });
const next = <T>(list: T[]): T | undefined => (list.length > 1 ? list.shift() : list[0]);

beforeEach(() => {
  [kept, now, chosen, awake, posts, starts, callback, anthropic] = [{}, Date.parse("2026-12-24T12:00:00Z"), "agt_1", [], [], [], [echo], [200]];
});

function wakers(options: Partial<WakersOptions> = {}) {
  return createWakers({
    read: (id) => kept[id],
    write: async (id, update) => void (kept[id] = update(kept[id] ?? { task: null, subscriptions: [] })),
    isChosen: (id) => id === chosen,
    onAwake: (id) => void awake.push(id),
    post: async (url, sent) => {
      posts.push({ url, ...sent });
      const answer = next(callback)?.(sent.body) ?? new Error("no answer");
      if (answer instanceof Error) throw answer;
      return answer;
    },
    send: async (url, init) => {
      starts.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
      const answer = next(anthropic) ?? new Error("no answer");
      if (answer instanceof Error) throw answer;
      return new Response("{}", { status: answer });
    },
    clock: () => now,
    ...options,
  });
}

/** As Standard Webhooks says, written out here once more. */
function isSignedWith(secret: string, { headers, body }: PublicPost): boolean {
  const expected = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
  return (headers["webhook-signature"] ?? "").split(" ").includes(`v1,${expected}`);
}

describe("a task in Claude", () => {
  it("is started once before it is kept, and then for every text, without the text itself", async () => {
    const it_ = wakers();
    expect(it_.canWake("agt_1")).toBe(false);
    expect(await it_.setTask("agt_1", TASK)).toEqual({ problem: null });
    expect([it_.canWake("agt_1"), awake]).toEqual([true, ["agt_1"]]);
    await it_.wake("agt_1", "text_7", NEVER);
    expect(starts.map(({ url }) => url)).toEqual([TASK.address, TASK.address]);
    expect(starts[1]?.headers.get("authorization")).toBe(`Bearer ${TASK.token}`);
    expect(starts[1]?.headers.get("anthropic-version")).toBe("2026-10-21");
    expect(starts[1]?.body).toEqual({ text: "A text is waiting. text_id: text_7" });
  });

  it.each([
    [[404], "did not accept these", "refused", 1],
    [[401], "did not accept these", "refused", 1],
    [[429], "reached its limit", "limit", 1],
    [[500], "could not start the task just now", "failed", 2],
    [[new Error("offline")], "could not start the task just now", "failed", 2],
  ] as const)("is not kept, and wakes nobody, when Claude answers %s", async (answers, problem, trouble, tries) => {
    vi.useFakeTimers();
    try {
      anthropic = [...answers];
      const it_ = wakers();
      const answer = it_.setTask("agt_1", TASK);
      await vi.runAllTimersAsync();
      expect(await answer).toEqual({ problem: expect.stringContaining(problem) });
      expect([it_.canWake("agt_1"), awake, starts.length]).toEqual([false, [], tries]);
      kept["agt_1"] = { task: TASK, subscriptions: [] };
      const woken = expect(it_.wake("agt_1", "text_7", NEVER)).rejects.toMatchObject({ isAway: true, trouble });
      await vi.runAllTimersAsync();
      await woken;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("an app that watches for texts", () => {
  it("has to prove that the address is its own, and then hears of every text in signed messages", async () => {
    const it_ = wakers();
    const secret = newSecret();
    const answer = await it_.subscribe("agt_1", { url: CALLBACK, secret });
    expect(answer).toEqual({ id: expect.stringMatching(/^sub_[\w-]{32}$/), refreshBefore: "2026-12-25T12:00:00.000Z" });
    expect(awake).toEqual(["agt_1"]);
    await it_.wake("agt_1", "text_7", NEVER);
    const [verification, event] = posts;
    expect(JSON.parse(verification?.body ?? "")).toEqual({ type: "verification", challenge: expect.stringMatching(/^[\w-]{32}$/) });
    expect(JSON.parse(event?.body ?? "")).toEqual({ eventId: "evt_text_7", name: "text.received", timestamp: "2026-12-24T12:00:00.000Z", data: { text_id: "text_7" }, cursor: null });
    expect(event?.headers).toMatchObject({ "webhook-id": "evt_text_7", "webhook-timestamp": String(now / 1_000), "x-mcp-subscription-id": "id" in answer ? answer.id : "" });
    for (const sent of posts) expect([sent.url, isSignedWith(secret, sent), isSignedWith(newSecret(), sent)]).toEqual([CALLBACK, true, false]);
  });

  it.each([
    ["does not repeat the challenge", () => ({ status: 200, body: JSON.stringify({ challenge: "x".repeat(32) }) }), "challenge_failed"],
    ["sends something else", () => ({ status: 200, body: "<html>" }), "challenge_failed"],
    ["does not want it", (body: string) => ({ ...echo(body), status: 404 }), "challenge_failed"],
    ["leads elsewhere", (body: string) => ({ ...echo(body), status: 302 }), "challenge_failed"],
    ["is not on the internet", () => new Error("This address is not on the public internet"), "challenge_failed"],
    ["does not answer", () => Object.assign(new Error("late"), { name: "TimeoutError" }), "timeout"],
  ] as const)("is not told anything at an address that %s", async (_, answer, problem) => {
    callback = [answer];
    const it_ = wakers();
    expect(await it_.subscribe("agt_1", { url: CALLBACK, secret: newSecret() })).toEqual({ problem });
    expect([it_.canWake("agt_1"), kept]).toEqual([false, {}]);
  });

  it("is refused when the owner wants somebody else to answer, but may renew what it has", async () => {
    const it_ = wakers();
    const secret = newSecret();
    chosen = "agt_2";
    expect(await it_.subscribe("agt_1", { url: CALLBACK, secret })).toEqual({ problem: "not_chosen" });
    expect(posts).toEqual([]);
    chosen = "agt_1";
    const first = await it_.subscribe("agt_1", { url: CALLBACK, secret });
    chosen = "agt_2";
    now += 3_600_000;
    expect(await it_.subscribe("agt_1", { url: CALLBACK, secret })).toEqual({ ...first, refreshBefore: "2026-12-25T13:00:00.000Z" });
    // The same address with the same secret has been checked already.
    expect([posts.length, awake]).toEqual([1, ["agt_1"]]);
  });

  it("gets a time that is neither too short nor too long, and nothing after it", async () => {
    const it_ = wakers();
    const until = async (ttlMs?: number | null) => {
      const answer = await it_.subscribe("agt_1", { url: CALLBACK, secret: newSecret(), ...(ttlMs !== undefined && { ttlMs }) });
      return "id" in answer ? (Date.parse(answer.refreshBefore) - now) / 3_600_000 : answer.problem;
    };
    expect([await until(), await until(1), await until(7_200_000), await until(1e12), await until(null)]).toEqual([24, 1, 2, 168, 168]);
    now += 169 * 3_600_000;
    expect(it_.canWake("agt_1")).toBe(false);
  });

  it("can change its secret, with both good for a moment", async () => {
    const it_ = wakers();
    const [before, after] = [newSecret(), newSecret()];
    await it_.subscribe("agt_1", { url: CALLBACK, secret: before });
    await it_.subscribe("agt_1", { url: CALLBACK, secret: after });
    await it_.wake("agt_1", "text_1", NEVER);
    now += 11 * 60_000;
    await it_.wake("agt_1", "text_2", NEVER);
    const [, , first, second] = posts;
    if (first === undefined || second === undefined) throw new Error("Nothing was sent");
    expect([isSignedWith(before, first), isSignedWith(after, first), isSignedWith(before, second), isSignedWith(after, second)]).toEqual([true, true, false, true]);
  });

  it("is tried again when it does not answer, under the same ID, and forgotten when it says that it is gone", async () => {
    vi.useFakeTimers();
    try {
      const it_ = wakers();
      await it_.subscribe("agt_1", { url: CALLBACK, secret: newSecret() });
      callback = [status(503), () => new Error("offline"), status(202)];
      const woken = it_.wake("agt_1", "text_1", NEVER);
      await vi.runAllTimersAsync();
      await woken;
      expect(posts.slice(1).map(({ headers }) => headers["webhook-id"])).toEqual(["evt_text_1", "evt_text_1", "evt_text_1"]);

      callback = [status(410)];
      await expect(it_.wake("agt_1", "text_2", NEVER)).rejects.toMatchObject({ isAway: true, message: expect.stringContaining("could not be told") });
      expect([posts.length, it_.canWake("agt_1")]).toEqual([5, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts one agent for a text, also when it watches from two places", async () => {
    vi.useFakeTimers();
    try {
      const it_ = wakers();
      for (const at of [1, 2]) await it_.subscribe("agt_1", { url: `https://agents.example/${at}`, secret: newSecret() });
      posts = [];
      callback = [status(202)];
      await it_.wake("agt_1", "text_1", NEVER);
      expect(posts.map(({ url }) => url)).toEqual(["https://agents.example/2"]);
      // The other one gets its chance before anybody has to wait.
      callback = [status(503), status(202)];
      await it_.wake("agt_1", "text_2", NEVER);
      expect(posts.slice(1).map(({ url }) => url)).toEqual(["https://agents.example/2", "https://agents.example/1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cannot have BrowserNet write to strangers without end", async () => {
    callback = [status(404)];
    const it_ = wakers();
    const answers = [];
    for (let at = 0; at < 20; at += 1) answers.push(await it_.subscribe("agt_1", { url: `https://stranger.example/${at}`, secret: newSecret() }));
    expect(posts).toHaveLength(12);
    expect(answers.at(-1)).toEqual({ problem: "too_many" });
    now += 3_600_000;
    callback = [echo];
    expect(await it_.subscribe("agt_1", { url: CALLBACK, secret: newSecret() })).toHaveProperty("id");
  });

  it("can stop, and cannot watch from any number of places", async () => {
    const it_ = wakers();
    for (const at of [1, 2, 3]) expect(await it_.subscribe("agt_1", { url: `https://agents.example/${at}`, secret: newSecret() })).toHaveProperty("id");
    expect(await it_.subscribe("agt_1", { url: "https://agents.example/4", secret: newSecret() })).toEqual({ problem: "too_many" });
    for (const at of [1, 2, 3, 3]) await it_.unsubscribe("agt_1", `https://agents.example/${at}`);
    expect(it_.canWake("agt_1")).toBe(false);
  });
});
