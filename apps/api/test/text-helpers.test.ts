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

const CLAUDE = { id: "claude-code", name: "Claude Code", kind: "program", problem: null, isListening: true };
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
    expect(start?.mcp.url).toBe("http://127.0.0.1:4100/mcp");
    expect(agents.identify(start?.mcp.key ?? "")).toBe(helpers.current()?.agentId);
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
        { id: listening.id, name: "Hermes, by text", kind: "agent", problem: null, isListening: true },
        { id: quiet.id, name: "Quiet", kind: "agent", problem: null, isListening: false },
      ],
    });
    expect(helpers.current()).toMatchObject({ name: "Hermes", agentId: listening.id });
    const said = helpers.current()?.answer("a mug", NEVER);
    const { turn } = await next;
    expect(turn).toMatchObject({ text: "a mug", instructions: expect.stringContaining("personal shopper") });
    // The other one can neither listen nor answer.
    expect(await helpers.turns.next(quiet.id, { waitMs: 0 }, NEVER)).toEqual({ isChosen: false, turn: null, isOver: false });
    expect(helpers.turns.answer(quiet.id, turn?.id ?? "", { text: "Buy mine.", isProblem: false })).toBe(false);
    expect(helpers.turns.answer(listening.id, turn?.id ?? "", { text: "Here.", isProblem: false })).toBe(true);
    expect(await said).toBe("Here.");

    await agents.disconnect(listening.id);
    expect(helpers.current()).toBeNull();
    expect(await helpers.turns.next(listening.id, { waitMs: 0 }, NEVER)).toEqual({ isChosen: false, turn: null, isOver: false });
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
