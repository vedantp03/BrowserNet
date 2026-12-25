import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { AGENT_PROGRAM_IDS, AgentConnectionSchema, type AgentProgramId, ConnectOutcomeSchema } from "@browsernet/contracts";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { ANN, openWorld, until } from "../../api/test/shared-world.ts";
import { installFakePrograms } from "../../../packages/programs/test/fake-programs.ts";
import { run } from "../src/run.ts";
import { decide, helpersOf, LISTENING } from "./computer.ts";

const CTRL_C = "\u0003";
const CTRL_D = "\u0004";

/** Somebody at a terminal, where the keys go to whatever holds it. */
async function sitDown(world: Awaited<ReturnType<typeof openWorld>>, ids: readonly AgentProgramId[] = AGENT_PROGRAM_IDS) {
  const home = await mkdtemp(join(tmpdir(), "bn-terminal-"));
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  await installFakePrograms(join(home, "bin"), ids);
  await mkdir(join(home, ".openclaw"));
  await writeFile(join(home, ".openclaw", "openclaw.json"), "{}");

  function start(...args: string[]) {
    let shown = "";
    let asked = 0;
    let isRaw = false;
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (raw: boolean) => (isRaw = raw) });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 200 });
    output.setEncoding("utf8").on("data", (chunk: string) => (shown += chunk));
    const stop = new AbortController();
    const ended = run({ args, defaultUrl: world.running().apiUrl, file: "", env: { HOME: home, PATH: join(home, "bin") + delimiter + "/usr/bin:/bin" }, signal: stop.signal, say: (line) => void (shown += `${line}\n`), open: () => undefined, input, output });
    onTestFinished(async () => {
      stop.abort();
      await ended.catch(() => undefined);
    });
    const type = async (question: string, keys: string): Promise<void> => {
      await until(() => expect(shown.slice(asked)).toContain(question));
      asked = shown.indexOf(question, asked) + question.length;
      input.write(keys);
    };
    return { output: () => shown, type, isHeld: () => isRaw, ended, stop: () => (stop.abort(), ended) };
  }
  return { home, start };
}

describe("at a terminal", () => {
  it("asks which agent, takes no wrong number, and offers the one from the last time", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { start } = await sitDown(world, ["claude-code", "codex"]);
    const first = start();
    await first.type("Number: ", "7\r");
    await first.type("Type a number from 1 to 2.\n", "");
    await first.type("Number: ", "2\r");
    await decide(world, session, first, { name: "Codex, by text" });
    await until(() => expect(first.output()).toMatch(LISTENING));
    // Whoever presses Ctrl+C now ends the program, because nothing else takes the key.
    expect(first.isHeld()).toBe(false);
    expect(await first.stop()).toBe(0);
    expect(first.output()).toContain("Stopped. Codex does not answer your texts until you start this again.");

    const again = start();
    await again.type("Enter for Codex as last time: ", "\r");
    await until(() => expect(again.output()).toMatch(LISTENING));
    await again.stop();

    // The other one takes over, and nothing is left of the first.
    const other = start();
    await other.type("Enter for Codex as last time: ", "1\r");
    await decide(world, session, other, { name: "Claude Code, by text" });
    await until(() => expect(other.output()).toMatch(LISTENING));
    const { chosen, available } = await helpersOf(world, session);
    expect(available).toMatchObject([{ id: chosen, name: "Claude Code, by text" }]);
    const agents = z.array(AgentConnectionSchema).parse((await world.call(session, "GET", "/v1/agents")).body);
    expect(agents.filter(({ disconnectedAt }) => disconnectedAt === null)).toHaveLength(1);
  });

  it.each([["Ctrl+C", CTRL_C], ["Ctrl+D", CTRL_D]])("stops at every question with %s", async (_name, key) => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { start } = await sitDown(world, ["claude-code", "codex"]);
    const choosing = start();
    await choosing.type("Number: ", key);
    expect(await choosing.ended).toBe(0);
    expect(choosing.output()).toContain("Stopped.");
    const signingIn = start("--agent", "codex");
    await signingIn.type("Paste that page's address here: ", key);
    expect(await signingIn.ended).toBe(0);

    const connected = start("--agent", "codex");
    await decide(world, session, connected, { name: "Codex" });
    await until(() => expect(connected.output()).toMatch(LISTENING));
    const [agent] = z.array(AgentConnectionSchema).parse((await world.call(session, "GET", "/v1/agents")).body);
    await world.call(session, "POST", `/v1/agents/${agent?.id ?? ""}/disconnect`);
    await connected.type("Press Enter to connect it here, or Ctrl+C to stop. ", key);
    expect(await connected.ended).toBe(0);
  });

  it("takes the address from another device, and asks again after anything else", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { start } = await sitDown(world, ["codex"]);
    const program = start();
    await program.type("Paste that page's address here: ", "\r");
    await program.type("Paste it here: ", "https://browsernet.example/connect\r");
    await program.type("Paste it here: ", "");
    // This one it cannot get by itself.
    const address = /http\S+\/oauth\/authorize\S+/.exec(program.output())?.[0] ?? "";
    const id = (await fetch(address, { redirect: "manual" })).headers.get("location")?.split("/connect/")[1] ?? "";
    const { returnTo } = ConnectOutcomeSchema.parse((await world.call(session, "POST", `/v1/connect-requests/${id}/approve`, { name: "Codex" })).body);
    await program.type("", ` ${returnTo} \r`);
    await until(() => expect(program.output()).toMatch(LISTENING));
  });

  it("answers from the computer that was connected last", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const [desk, laptop] = [await sitDown(world, ["codex"]), await sitDown(world, ["codex"])];
    const first = desk.start();
    const { request } = await decide(world, session, first, { name: "Codex, by text" });
    expect(request.earlier).toEqual([]);
    await until(() => expect(first.output()).toMatch(LISTENING));
    const [agent] = (await helpersOf(world, session)).available;
    const second = laptop.start();
    await decide(world, session, second, { agentId: agent?.id ?? "" });
    await until(() => expect(second.output()).toMatch(LISTENING));
    await until(() => expect(first.output()).toContain("or it answers from another computer now."));
    expect((await helpersOf(world, session)).available).toEqual([{ ...agent, isListening: true }]);
  });

  it("says so when it cannot keep its sign-in", async () => {
    const world = await openWorld();
    const { home, start } = await sitDown(world, ["codex"]);
    await mkdir(join(home, ".browsernet"));
    await chmod(join(home, ".browsernet"), 0o500);
    const program = start();
    expect(await program.ended).toBe(1);
    expect(program.output()).toContain(`This cannot write to ${join(home, ".browsernet")}, where it keeps its sign-in.`);
  });
});
