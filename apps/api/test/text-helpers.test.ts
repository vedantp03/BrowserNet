import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecretMemory } from "@browsernet/contracts/secret-file";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakePrograms, installFakePrograms } from "../../../packages/programs/test/fake-programs.ts";
import { openAgentRegistry } from "../src/agents.ts";
import { openTextHelpers, type TextHelperOptions } from "../src/text-helpers.ts";

const NEVER = new AbortController().signal;
let home: string;
let programs: FakePrograms;
let now: number;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "browsernet-helper-"));
  programs = await installFakePrograms(join(home, "bin"));
  now = 1_000_000;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const CLAUDE = { id: "claude-code", name: "Claude Code", kind: "program", problem: null, isListening: true, canBeWoken: false, app: null, trouble: null };
const CODEX = { ...CLAUDE, id: "codex", name: "Codex" };

async function openIt({ file = createSecretMemory(), agentsFile = createSecretMemory(), ...options }: Partial<TextHelperOptions> & { agentsFile?: TextHelperOptions["file"] } = {}) {
  const agents = await openAgentRegistry({ file: agentsFile });
  const commands = { "claude-code": programs.command("claude-code"), codex: programs.command("codex") };
  const helpers = await openTextHelpers({ agents, file, home, limits: { perPurchase: 50_000, currency: "USD" }, mode: "live", commands, clock: () => (now += 120_000), ...options });
  return { agents, file, agentsFile, helpers };
}

describe("who answers", () => {
  it("is BrowserNet until the owner chooses, and then an agent like any other", async () => {
    const { helpers, agents, file, agentsFile } = await openIt();
    expect(helpers.current()).toBeNull();
    expect(await helpers.list()).toEqual({ chosen: null, available: [CLAUDE, CODEX] });
    expect((await helpers.choose("codex")).chosen).toBe("codex");
    const [agent] = agents.list();
    expect(agent).toMatchObject({ name: "Codex, by text", disconnectedAt: null });
    expect(helpers.current()).toMatchObject({ name: "Codex", agentId: agent?.id });

    const again = await openIt({ file, agentsFile });
    expect(again.helpers.current()?.agentId).toBe(agent?.id);
    // It is not offered a second time as the agent that it is connected as.
    expect(await again.helpers.list()).toEqual({ chosen: "codex", available: [CLAUDE, CODEX] });
    await again.helpers.choose(null);
    expect(again.helpers.current()).toBeNull();
    await again.helpers.choose("claude-code");
    await again.helpers.choose("codex");
    expect(again.agents.list().map(({ name }) => name).toSorted()).toEqual(["Claude Code, by text", "Codex, by text"]);
  });

  it("is still the one that was chosen when Claude Code was the only choice", async () => {
    const agentsFile = createSecretMemory();
    const { agent, key } = await (await openAgentRegistry({ file: agentsFile })).createKey("Claude Code, by text");
    const file = createSecretMemory();
    await file.save({ chosen: "claude-code", agent: { id: agent.id, key } });
    const { helpers } = await openIt({ file, agentsFile });
    expect(helpers.current()).toMatchObject({ name: "Claude Code", agentId: agent.id });
  });

  it("is started with its own key and none of BrowserNet's secrets", async () => {
    for (const name of ["BROWSERNET_OWNER_TOKEN", "SHOP_CLIENT_SECRET", "PHOTON_API_KEY"]) vi.stubEnv(name, "secret");
    const { helpers, agents } = await openIt();
    helpers.open("http://127.0.0.1:4100/mcp");
    await helpers.choose("claude-code");
    expect(await helpers.current()?.answer("a mug", NEVER)).toBe("Here you go.");
    const [start] = await programs.starts("claude-code");
    expect(start?.mcp?.url).toBe("http://127.0.0.1:4100/mcp");
    expect(agents.identify(start?.mcp?.key ?? "")).toBe(helpers.current()?.agentId);
    expect(start?.instructions).toContain("50000 ($500.00)");
    expect(Object.values(start?.env ?? {})).not.toContain("secret");
    await programs.plan({ say: "You have reached your limit.", isError: true });
    await expect(helpers.current()?.answer("a mug", NEVER)).rejects.toMatchObject({ name: "HelperError", message: "You have reached your limit.", isTheirs: true });
  });

  it("is BrowserNet again once the owner has disconnected the agent", async () => {
    const { helpers, agents } = await openIt();
    await helpers.choose("claude-code");
    const first = helpers.current()?.agentId ?? "";
    await agents.disconnect(first);
    expect(helpers.current()).toBeNull();
    expect((await helpers.list()).chosen).toBeNull();
    await helpers.choose("claude-code");
    expect(helpers.current()?.agentId).not.toBe(first);
  });

  it("stays as it is when the program is not ready, or there is no such agent", async () => {
    await programs.plan({ isSignedOut: true });
    const { helpers, agents } = await openIt();
    expect(await helpers.choose("claude-code")).toMatchObject({ chosen: null, available: [{ problem: expect.stringContaining("not signed in") }, {}] });
    for (const id of ["opencode", "agent_nobody"]) expect((await helpers.choose(id)).chosen).toBeNull();
    expect(agents.list()).toEqual([]);
  });

  it("can be any connected agent, also where no program may be started", async () => {
    const { helpers, agents } = await openIt({ home: null });
    // Nobody may start something on a server that others share.
    expect(await helpers.list()).toEqual({ chosen: null, available: [] });
    expect((await helpers.choose("claude-code")).chosen).toBeNull();

    const [quiet, listening] = [(await agents.createKey("Quiet")).agent, (await agents.createKey("Hermes, by text")).agent];
    await helpers.choose(listening.id);
    const next = helpers.turns.next(listening.id, { waitMs: 25_000 }, NEVER);
    expect(await helpers.list()).toEqual({
      chosen: listening.id,
      available: [
        { id: listening.id, name: "Hermes, by text", kind: "agent", problem: null, isListening: true, canBeWoken: false, app: null, trouble: null },
        { id: quiet.id, name: "Quiet", kind: "agent", problem: null, isListening: false, canBeWoken: false, app: null, trouble: null },
      ],
    });
    expect(helpers.current()).toMatchObject({ name: "Hermes", agentId: listening.id });
    const said = helpers.current()?.answer("a mug", NEVER);
    const { turn } = await next;
    expect(turn).toMatchObject({ text: "a mug", instructions: expect.stringContaining("personal shopper") });
    // The other one can neither listen nor answer.
    expect(await helpers.turns.next(quiet.id, { waitMs: 0 }, NEVER)).toEqual({ isChosen: false, turn: null, isOver: false, isTaken: false });
    expect(helpers.turns.answer(quiet.id, turn?.id ?? "", { text: "Buy mine.", isProblem: false })).toBe(false);
    expect(helpers.turns.answer(listening.id, turn?.id ?? "", { text: "Here.", isProblem: false })).toBe(true);
    expect(await said).toBe("Here.");

    await agents.disconnect(listening.id);
    expect(helpers.current()).toBeNull();
    expect(await helpers.turns.next(listening.id, { waitMs: 0 }, NEVER)).toEqual({ isChosen: false, turn: null, isOver: false, isTaken: false });
  });

  it("is BrowserNet for good after a disconnect, and not whoever connects as that agent later", async () => {
    const { helpers, agents, file, agentsFile } = await openIt({ home: null });
    const { agent, key } = await agents.createKey("Hermes");
    await helpers.choose(agent.id);
    await helpers.forget(agent.id);
    expect((await helpers.list()).chosen).toBeNull();
    // The same when BrowserNet stopped before it had written that down.
    await helpers.choose(agent.id);
    await agents.disconnect(agent.id);
    const again = await openIt({ file, agentsFile, home: null });
    expect(await file.load()).toMatchObject({ chosen: null });
    expect(again.agents.identify(key)).toBeNull();
    expect(again.helpers.current()).toBeNull();
  });

  it("changes at once, also for the text that the one before still works on", async () => {
    const { helpers, agents } = await openIt();
    helpers.open("http://127.0.0.1:4100/mcp");
    await helpers.choose("claude-code");
    await programs.plan({ hangs: true });
    const said = helpers.current()?.answer("a mug", NEVER);
    await vi.waitFor(async () => expect(await programs.starts("claude-code")).toHaveLength(1), { timeout: 10_000 });
    const { agent } = await agents.createKey("Hermes");
    await Promise.all([expect(said).rejects.toMatchObject({ name: "HelperError", isReplaced: true }), helpers.choose(agent.id)]);
    const [start] = await programs.starts("claude-code");
    expect(() => process.kill(start?.pid ?? 0, 0)).toThrow();
  });

  it("stays the same when it cannot be written down", async () => {
    const memory = createSecretMemory();
    let isFull = false;
    const file = { ...memory, save: (value: unknown) => (isFull ? Promise.reject(new Error("no room")) : memory.save(value)) };
    const { helpers, agents } = await openIt({ file, home: null });
    const [one, two] = [(await agents.createKey("One")).agent, (await agents.createKey("Two")).agent];
    await helpers.choose(one.id);
    isFull = true;
    await expect(helpers.choose(two.id)).rejects.toThrow("no room");
    expect(helpers.current()?.agentId).toBe(one.id);
    isFull = false;
    await helpers.choose(two.id);
    expect(helpers.current()?.agentId).toBe(two.id);
  });
});

describe("an agent in a chat app", () => {
  const TASK = { address: "https://api.anthropic.com/v1/claude_code/routines/trig_01AbC/fire", token: `sk-ant-oat01-${"x".repeat(40)}` };
  const signIn = async (agents: Awaited<ReturnType<typeof openIt>>["agents"], returnsTo: string, local = false) => (await agents.signIn({ id: `app of ${returnsTo}`, appName: "Claude", redirectUris: [] }, { name: "Claude" }, { origin: { returnsTo, local }, at: now, wantsTexts: false }))?.agentId ?? "";

  it("is shown with the app that it is in, and only when the address says so", async () => {
    const { helpers, agents } = await openIt({ home: null });
    const ids = { claude: await signIn(agents, "claude.ai"), chatgpt: await signIn(agents, "chatgpt.com"), other: await signIn(agents, "claude.ai.evil.example"), local: await signIn(agents, "claude.ai", true) };
    const { available } = await helpers.list();
    expect(Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, available.find((option) => option.id === id)?.app]))).toEqual({ claude: "claude", chatgpt: "chatgpt", other: null, local: null });
  });

  it("is woken by its task from then on, also after a restart, and the task is forgotten with it", async () => {
    const send = vi.fn(async () => new Response("{}"));
    const onAwake = vi.fn();
    const files = { file: createSecretMemory(), agentsFile: createSecretMemory() };
    const { helpers, agents } = await openIt({ ...files, home: null, reach: { send }, onAwake });
    const id = await signIn(agents, "claude.ai");
    await helpers.welcome(id);
    expect([helpers.isReady(id), helpers.current()?.answerMs]).toEqual([false, undefined]);
    expect(await helpers.wakeByTask("agt_gone", TASK)).toMatchObject({ problem: expect.stringContaining("not connected any more") });
    expect(await helpers.wakeByTask(id, TASK)).toEqual({ problem: null });
    await helpers.wakeByTask(id, TASK);
    // The owner hears of it once.
    expect(onAwake).toHaveBeenCalledExactlyOnceWith(id);

    const again = await openIt({ ...files, home: null, reach: { send } });
    expect([again.helpers.isReady(id), again.helpers.current()?.answerMs]).toEqual([true, 390_000]);
    expect((await again.helpers.list()).available).toEqual([{ id, name: "Claude", kind: "agent", problem: null, isListening: false, canBeWoken: true, app: "claude", trouble: null }]);
    // Nobody ever gets to see the token again.
    expect(JSON.stringify(await again.helpers.list())).not.toContain("sk-ant");
    await again.agents.disconnect(id);
    await again.helpers.forget(id);
    expect(await files.file.load()).toMatchObject({ chosen: null, wakers: {} });
  });

  const EVENTS = { url: "https://agents.example/hook", secret: `whsec_${"A".repeat(43)}=` };
  const post = async (_: string, { body }: { body: string }) => ({ status: 200, body: JSON.stringify({ challenge: (JSON.parse(body) as { challenge: string }).challenge }) });

  it("cannot have its owner texted by ending and beginning to watch again and again", async () => {
    const onAwake = vi.fn();
    const { helpers, agents } = await openIt({ home: null, reach: { post }, onAwake });
    const id = await signIn(agents, "chatgpt.com");
    await helpers.welcome(id);
    for (let i = 0; i < 5; i += 1) {
      expect(await helpers.events.subscribe(id, EVENTS)).toHaveProperty("id");
      await helpers.events.unsubscribe(id, EVENTS.url);
    }
    await helpers.choose(id);
    await helpers.events.subscribe(id, EVENTS);
    expect(onAwake).toHaveBeenCalledExactlyOnceWith(id);
    // After the owner has connected it anew, this is news again.
    await helpers.events.unsubscribe(id, EVENTS.url);
    await helpers.welcome(id);
    await helpers.events.subscribe(id, EVENTS);
    await vi.waitFor(() => expect(onAwake).toHaveBeenCalledTimes(2));
  });

  it("takes its secrets with it when BrowserNet stops in the middle of a disconnect", async () => {
    const files = { file: createSecretMemory(), agentsFile: createSecretMemory() };
    const { helpers, agents } = await openIt({ ...files, home: null, reach: { post, send: async () => new Response("{}") } });
    const [gone, other] = [await signIn(agents, "chatgpt.com"), await signIn(agents, "claude.ai")];
    await helpers.welcome(gone);
    await helpers.events.subscribe(gone, EVENTS);
    await helpers.wakeByTask(other, TASK);
    await helpers.choose(other);
    await agents.disconnect(gone);
    await openIt({ ...files, home: null });
    expect(await files.file.load()).toMatchObject({ chosen: other, wakers: { [other]: { task: TASK } } });
    expect(JSON.stringify(await files.file.load())).not.toContain("whsec_");
  });
});
