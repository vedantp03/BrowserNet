import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { AGENT_PROGRAM_IDS, type AgentProgramId, ConnectOutcomeSchema, ConnectRequestSchema, folderFor, TextHelpersSchema } from "@browsernet/contracts";
import { expect, onTestFinished } from "vitest";
import { openWorld, until } from "../../api/test/shared-world.ts";
import { installFakePrograms } from "../../../packages/programs/test/fake-programs.ts";
import { installFakeSystem } from "./fake-system.ts";

type World = Awaited<ReturnType<typeof openWorld>>;

/** Somebody's own computer, with the program from BrowserNet as they get it. */
export async function openComputer(world: World, ids: readonly AgentProgramId[] = ["claude-code"]) {
  const home = await mkdtemp(join(tmpdir(), "bn-agent-"));
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const programs = await installFakePrograms(join(home, "bin"), ids);
  const isReal = process.env["BROWSERNET_REAL_BACKGROUND"] === "1";
  const system = isReal ? null : await installFakeSystem(join(home, "bin"));
  await mkdir(join(home, ".openclaw"));
  await writeFile(join(home, ".openclaw", "openclaw.json"), "{}");
  // Nothing of this repository is near it.
  const file = join(home, "browsernet-agent.mjs");
  const text = await (await fetch(`${world.running().apiUrl}/agent.mjs`)).text();
  // Whoever runs BrowserNet pays for what it sends.
  expect(text.length).toBeLessThan(600_000);
  await writeFile(file, text);

  onTestFinished(async () => {
    if (isReal) {
      // A test may have cleared it up, as people do.
      await writeFile(file, text);
      await promisify(execFile)(process.execPath, [file, "--stop"], { cwd: home, env: { HOME: home, PATH: "/usr/bin:/bin" } });
    }
    await system?.endAll();
  });
  /** With more in its environment than the usual, when `more` says so. */
  const start = (...args: string[]) => startWith({}, ...args);
  const startWith = (more: Record<string, string>, ...args: string[]) => startFile(file, more, ...args);
  /** The one that runs in the background, which stays when people clear up. */
  const startCopy = (...args: string[]) => startFile(join(home, ".browsernet", folderFor(world.running().apiUrl), "agent.mjs"), {}, ...args);
  function startFile(which: string, more: Record<string, string>, ...args: string[]) {
    const child = spawn(process.execPath, [which, ...args], { cwd: home, env: { HOME: home, PATH: join(home, "bin") + delimiter + "/usr/bin:/bin", ...more }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    const ended = new Promise<number | null>((resolve) => child.once("close", resolve));
    onTestFinished(async () => {
      child.kill("SIGKILL");
      await ended;
    });
    return { output: () => output, ended, stop: (signal: NodeJS.Signals = "SIGINT") => (child.kill(signal), ended) };
  }
  return { home, file, programs, system, start, startWith, startCopy };
}
type Running = ReturnType<Awaited<ReturnType<typeof openComputer>>["start"]>;

/** What the owner's browser does with the page that the program sends them to. */
export async function decide(world: World, session: string, { output }: Running, answer: { name: string } | { agentId: string } | null) {
  let address = "";
  await until(() => {
    address = /http\S+\/oauth\/authorize\S+/g.exec(output())?.at(-1) ?? "";
    expect(address).not.toBe("");
  });
  const page = await fetch(address, { redirect: "manual" });
  const id = page.headers.get("location")?.split("/connect/")[1] ?? "";
  const request = ConnectRequestSchema.parse((await world.call(session, "GET", `/v1/connect-requests/${id}`)).body);
  const { returnTo } = ConnectOutcomeSchema.parse((await world.call(session, "POST", `/v1/connect-requests/${id}/${answer === null ? "decline" : "approve"}`, answer ?? {})).body);
  const end = await fetch(returnTo);
  return { request, page: await end.text() };
}

export const accountFile = (home: string, world: World): string => join(home, ".browsernet", new URL(world.running().apiUrl).host.replace(":", "_"), "account.json");
export const LISTENING = /answers your texts now/;
export const helpersOf = async (world: World, session: string) => TextHelpersSchema.parse((await world.call(session, "GET", "/v1/texts/helpers")).body);
