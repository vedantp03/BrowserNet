import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { AgentConnectionSchema, folderFor } from "@browsernet/contracts";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { ANN, openWorld, until } from "../../api/test/shared-world.ts";
import { createBackground, lastingEnvironment, lastingNode, NoBackground } from "../src/background.ts";
import { accountFile, decide, helpersOf, LISTENING, openComputer } from "./computer.ts";
import { installFakeSystem } from "./fake-system.ts";

type World = Awaited<ReturnType<typeof openWorld>>;
type Computer = Awaited<ReturnType<typeof openComputer>>;
const isReal = process.env["BROWSERNET_REAL_BACKGROUND"] === "1";
const DONE = /^Done\. Claude Code answers your texts from now on, also after a restart, whenever this computer is awake and you are logged in\. You can close this window\./m;

/** Runs the one line of the page, and connects it. */
async function stay(world: World, session: string, { start }: Computer) {
  const program = start("--stay");
  await decide(world, session, program, { name: "Claude Code" });
  expect(await program.ended, program.output()).toBe(0);
  expect(program.output()).toMatch(DONE);
}
const stopLine = (world: World): string => `node ~/.browsernet/${folderFor(world.running().apiUrl)}/agent.mjs --stop`;
const agentsOf = async (world: World, session: string) => z.array(AgentConnectionSchema).parse((await world.call(session, "GET", "/v1/agents")).body).filter(({ disconnectedAt }) => disconnectedAt === null);
const filesOf = async (world: World, home: string): Promise<string[]> => readdir(dirname(accountFile(home, world)));
/** Where macOS and Linux look for what to start. */
const startsAtLogin = async (home: string): Promise<string[]> => (await Promise.all(["Library/LaunchAgents", ".config/systemd/user"].map((folder) => readdir(join(home, folder)).catch(() => [])))).flat();
async function asks(world: World, text: string, answer: string | RegExp): Promise<void> {
  world.photon.receive(text, { from: ANN });
  await until(() => expect(world.photon.textsTo(ANN).at(-1)).toMatch(answer));
}

describe("one line, once", () => {
  it("is all that it takes for texts to be answered, with every window closed", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world);
    const { home, file, programs, start, startCopy } = computer;
    await stay(world, session, computer);
    // People clear up.
    await rm(file);
    await asks(world, "what is a good kettle?", /^Claude Code: Here you go\.$/);
    const [trial, first, ...rest] = await programs.starts("claude-code");
    // It is only called done once the agent has given an answer.
    expect([trial, first, rest]).toMatchObject([{ input: expect.stringContaining("This is only a test"), mcp: null }, { input: expect.stringContaining("kettle"), resumed: null }, []]);
    expect((await helpersOf(world, session)).available).toMatchObject([{ isListening: true }]);
    // Nobody else on this computer can read any of it.
    for (const name of await filesOf(world, home)) expect((await stat(join(dirname(accountFile(home, world)), name))).mode & 0o077, name).toBe(0);

    // The same line again brings the newest version, and needs nobody.
    await writeFile(file, await (await fetch(`${world.running().apiUrl}/agent.mjs`)).text());
    const again = start("--stay");
    expect(await again.ended, again.output()).toBe(0);
    expect(again.output()).toMatch(DONE);
    expect(again.output()).not.toContain("Choose Connect there");
    await asks(world, "what is a good mug?", /^Claude Code: Here you go\.$/);
    expect(await agentsOf(world, session)).toHaveLength(1);

    const window = start();
    expect(await window.ended).toBe(1);
    expect(window.output()).toContain(`running in the background on this computer already. To stop it there: ${stopLine(world)}`);

    // The line that it names works without the file that people have fetched.
    await rm(file);
    const stopped = startCopy("--stop");
    expect(await stopped.ended).toBe(0);
    expect(stopped.output()).toContain("Stopped. Your agent does not answer your texts until you start it again");
    expect(await startsAtLogin(home)).toEqual([]);
    const nothing = startCopy("--stop");
    expect(await nothing.ended).toBe(0);
    expect(nothing.output()).toContain("It was not running in the background.");
    // It is still connected, so nobody is asked when it starts again.
    const back = startCopy("--stay");
    expect(await back.ended, back.output()).toBe(0);
    await asks(world, "what is a good lamp?", /^Claude Code: Here you go\.$/);
  });

  it("ends for good when the owner disconnects the agent, and the same line connects it again", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world);
    await stay(world, session, computer);
    expect(await startsAtLogin(computer.home)).toHaveLength(1);
    const [agent] = await agentsOf(world, session);
    await world.call(session, "POST", `/v1/agents/${agent?.id ?? ""}/disconnect`);
    await until(async () => expect(await startsAtLogin(computer.home)).toEqual([]));
    expect(await readFile(join(dirname(accountFile(computer.home, world)), "agent.log"), "utf8")).toContain("This agent is not connected any more");
    await stay(world, session, computer);
    await asks(world, "what is a good mug?", /^Claude Code: Here you go\.$/);
    expect(await agentsOf(world, session)).toHaveLength(1);
  });

  it("asks for a sign-in right away when BrowserNet has ended the last one while nothing ran", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world);
    await stay(world, session, computer);
    expect(await computer.start("--stop").ended).toBe(0);
    const [agent] = await agentsOf(world, session);
    await world.call(session, "POST", `/v1/agents/${agent?.id ?? ""}/disconnect`);
    await stay(world, session, computer);
  });

  it("leaves nothing behind when it is signed out", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world);
    await stay(world, session, computer);
    const out = computer.start("--sign-out");
    expect(await out.ended).toBe(0);
    expect(out.output()).toContain("Signed out. It does not answer your texts any more.");
    expect(await startsAtLogin(computer.home)).toEqual([]);
    expect(await agentsOf(world, session)).toEqual([]);
    expect(await readdir(join(computer.home, ".browsernet"))).toEqual([]);
  });

  it("changes nothing after a no or when an agent does not work, and the one from before goes on", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world, ["claude-code", "codex"]);
    const refused = computer.start("--stay", "--agent", "claude-code");
    await decide(world, session, refused, null);
    expect(await refused.ended).toBe(1);
    expect(refused.output()).toContain("You have not connected it, so nothing was changed.");
    expect(await startsAtLogin(computer.home)).toEqual([]);

    const first = computer.start("--stay", "--agent", "claude-code");
    await decide(world, session, first, { name: "Claude Code" });
    expect(await first.ended).toBe(0);
    const running = await computer.system?.pids();
    const other = computer.start("--stay", "--agent", "codex");
    await decide(world, session, other, null);
    expect(await other.ended).toBe(1);
    const left = computer.start("--stay", "--agent", "codex");
    await until(() => expect(left.output()).toContain("Choose Connect there"));
    // It takes the owner a while to decide, and they may text meanwhile.
    await asks(world, "what is a good kettle?", /^Claude Code: Here you go\.$/);
    // Some terminals say it more than once when their window is closed.
    void left.stop("SIGHUP");
    expect(await left.stop("SIGHUP")).toBe(0);
    expect(left.output()).toContain(`This setup is stopped. Claude Code runs in the background. To stop that too: ${stopLine(world)}`);

    for (const [plan, reason] of [[{ say: "No API key was found.", isError: true }, "It says: No API key was found."], [{ say: " " }, "Claude Code ended without an answer."]] as const) {
      await computer.programs.plan(plan);
      const again = computer.start("--stay", "--agent", "claude-code");
      expect(await again.ended).toBe(1);
      expect(again.output()).toContain(`Claude Code did not answer when it was tried just now, so nothing was changed. ${reason}`);
    }
    expect(await computer.system?.pids()).toEqual(running);
    expect((await filesOf(world, computer.home)).filter((name) => /trial|new/.test(name))).toEqual([]);
  });

  it("lets two at once finish, and one of them runs", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world);
    await stay(world, session, computer);
    const both = [computer.start("--stay"), computer.start("--stay")];
    await Promise.all(both.map(({ ended }) => ended));
    for (const one of both) expect(one.output()).not.toMatch(/did not answer|is stopped/);
    await until(async () => expect((await helpersOf(world, session)).available).toMatchObject([{ isListening: true }]));
    await asks(world, "what is a good kettle?", /^Claude Code: Here you go\.$/);
  });

  it("says what goes on when somebody leaves right after they have connected another agent", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world, ["claude-code", "codex"]);
    const first = computer.start("--stay", "--agent", "claude-code");
    await decide(world, session, first, { name: "Claude Code" });
    expect(await first.ended).toBe(0);
    const other = computer.start("--stay", "--agent", "codex");
    await decide(world, session, other, { name: "Codex" });
    await until(async () => expect(await readFile(accountFile(computer.home, world), "utf8")).toContain('"codex"'));
    expect(await other.stop()).toBe(0);
    expect(other.output()).toMatch(/This setup is stopped\. Codex runs in the background\. To stop that too: node|^Done\. Codex/m);
    await until(async () => expect((await helpersOf(world, session)).available).toMatchObject([{ name: "Codex", isListening: true }]));
    await asks(world, "what is a good kettle?", /^Codex: Here you go\.$/);
  });

  it("works from a folder of the owner's choice, and names what it leaves out", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { home, startWith } = await openComputer(world);
    const more = { BROWSERNET_AGENT_HOME: "my agents", HTTPS_PROXY: "http://me:secret@proxy.example:80" };
    const program = startWith(more, "--stay");
    await decide(world, session, program, { name: "Claude Code" });
    expect(await program.ended, program.output()).toBe(0);
    const copy = join(await realpath(home), "my agents", folderFor(world.running().apiUrl), "agent.mjs");
    expect(program.output()).toContain(`To stop it: node '${copy}' --stop`);
    expect(program.output()).toContain("HTTPS_PROXY may hold a password, so it is not used in the background");
    expect(await readdir(home)).not.toContain(".browsernet");
    for (const folder of ["Library/LaunchAgents", ".config/systemd/user"]) for (const name of await readdir(join(home, folder)).catch(() => [])) expect(await readFile(join(home, folder, name), "utf8")).not.toContain("secret");
    await asks(world, "what is a good kettle?", /^Claude Code: Here you go\.$/);
    expect(await startWith(more, "--stop").ended).toBe(0);
  });

  it.skipIf(isReal)("ends in a way that has the system start it again when somebody else ends it", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world);
    await stay(world, session, computer);
    await computer.start("--stop").ended;
    const program = computer.startCopy("--background");
    await until(() => expect(program.output()).toMatch(LISTENING));
    expect(program.output()).toMatch(/^\d{4}-\d\d-\d\dT\S+ Claude Code answers your texts now\. It does whenever this computer is awake\./);
    expect(await program.stop("SIGTERM")).toBe(1);
  });

  it.skipIf(isReal)("never says that it is stopped while it still answers", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world);
    await stay(world, session, computer);
    await computer.system?.doesNotStop();
    const stopped = computer.start("--stop");
    expect(await stopped.ended).toBe(1);
    expect(stopped.output()).toContain("This computer did not let it be stopped, so it still answers your texts.");
    expect(stopped.output()).not.toContain("Stopped.");
    const again = computer.start("--stay");
    expect(await again.ended).toBe(1);
    expect(again.output()).toContain("This computer did not let the one from before be stopped, so that one goes on.");
    expect(again.output()).not.toContain("is stopped");
    await asks(world, "what is a good mug?", /^Claude Code: Here you go\.$/);
  });

  it("says which folder it cannot write to", async () => {
    const world = await openWorld();
    const { home, start } = await openComputer(world);
    const folder = join(home, ".browsernet");
    await mkdir(folder, { mode: 0o500 });
    const program = start("--stay");
    expect(await program.ended).toBe(1);
    expect(program.output()).toContain(`This cannot write to ${folder}`);
  });

  it("says what is left when BrowserNet cannot be reached for signing out", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world);
    await stay(world, session, computer);
    await world.running().close();
    const out = computer.start("--sign-out");
    expect(await out.ended).toBe(1);
    expect(out.output()).toContain("It is stopped, but BrowserNet cannot be reached, so your agent is still connected there.");
    expect(await startsAtLogin(computer.home)).toEqual([]);
  });

  it("says who answers when the owner has chosen somebody else since", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const computer = await openComputer(world);
    await stay(world, session, computer);
    await world.call(session, "POST", "/v1/texts/helpers", { id: null });
    const again = computer.start("--stay");
    expect(await again.ended, again.output()).toBe(0);
    expect(again.output()).toContain("but you have chosen that Claude Code does not answer your texts");
  });

  it("does not put a key into any file, and says that the agent needs a sign-in of its own", async () => {
    const world = await openWorld();
    await world.signUp(ANN);
    const { home, programs, startWith } = await openComputer(world);
    await programs.plan({ isSignedOut: true });
    const program = startWith({ ANTHROPIC_API_KEY: "sk-ant-only-in-this-window" }, "--stay");
    expect(await program.ended).toBe(1);
    expect(program.output()).toContain("Claude Code works in this window, but not in the background, because it signs in with something that is only set here.");
    expect(await startsAtLogin(home)).toEqual([]);
  });

  it.skipIf(isReal).each(["the system refuses", "the folder is not theirs"])("goes on in the window on a computer that keeps nothing running, because %s", async (reason) => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { home, system, start } = await openComputer(world);
    if (reason === "the system refuses") await system?.refuses();
    else for (const name of ["Library", ".config"]) await writeFile(join(home, name), "");
    const program = start("--stay");
    await decide(world, session, program, { name: "Claude Code" });
    await until(() => expect(program.output()).toMatch(LISTENING));
    expect(program.output()).toMatch(/This computer does not keep it running in the background \(".+"\), so it answers from this window\./);
    await asks(world, "what is a good mug?", /^Claude Code: Here you go\.$/);
    await program.stop();
  });
});

async function folder(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "bn-back-")));
  onTestFinished(() => rm(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
}

describe.each<NodeJS.Platform>(process.platform === "darwin" ? ["darwin", "linux"] : ["linux"])("what starts it on %s", (platform) => {
  /** Words that mean something in one of the two kinds of file. */
  const ODD = `100% "of" $HOME & <\\n> it's`;

  it("gets every word as it is, stops for good, and can leave by itself", async () => {
    const home = await folder();
    const system = await installFakeSystem(join(home, "bin"));
    onTestFinished(() => system.endAll());
    const env = { HOME: home, PATH: join(home, "bin") + delimiter + "/usr/bin:/bin" };
    const work = join(home, "100% & more");
    await mkdir(work);
    const [script, log] = [join(work, "say.mjs"), join(work, "out.log")];
    await writeFile(script, `console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: process.env })); setInterval(() => undefined, 1000);`);
    const background = createBackground({ name: "browsernet.example_1", env, platform });
    if (background === null) throw new Error("There has to be one");
    const said = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line): unknown => JSON.parse(line));
    expect(await background.stop()).toBe(false);
    const started = { command: [process.execPath, script, "--url", ODD], env: { HOME: home, ODD }, folder: work, log };
    await background.start(started);
    await until(async () => expect(await said()).toEqual([{ args: ["--url", ODD], cwd: work, env: expect.objectContaining({ HOME: home, ODD }) }]));
    const [before] = await system.pids();
    expect(await background.pause()).toBe(true);
    expect(await system.pids()).toEqual([]);
    await background.resume();
    await until(async () => expect(await said()).toHaveLength(2));
    // In place of the first.
    await background.start(started);
    await until(async () => expect(await said()).toHaveLength(3));
    const after = await system.pids();
    expect(after).toHaveLength(1);
    expect(after).not.toEqual([before]);
    expect(await background.stop()).toBe(true);
    expect([await system.pids(), await startsAtLogin(home), await background.stop()]).toEqual([[], [], false]);

    if (platform === "darwin") await system.turnOff("browsernet-agent.browsernet.example_1");
    await background.start(started);
    await background.leave();
    expect(await startsAtLogin(home)).toEqual([]);
    await system.refuses();
    await background.stop();
    await expect(background.start(started)).rejects.toThrow(NoBackground);
    expect(await startsAtLogin(home)).toEqual([]);
  });
});

it("nothing is there to start it on other systems", () => expect(createBackground({ name: "a", env: {}, platform: "win32" })).toBeNull());

describe("what it takes along", () => {
  it("is where things are, and no key", async () => {
    const home = await folder();
    const [real, ofWindow] = [join(home, "node", "bin"), join(home, "fnm_multishells", "1_2")];
    await mkdir(real, { recursive: true });
    await mkdir(dirname(ofWindow));
    await symlink(join(home, "node"), ofWindow);
    const kept = { HOME: home, LANG: "en_US.UTF-8", CLAUDE_CONFIG_DIR: "/c", CODEX_HOME: "/x", VOLTA_HOME: "/v", CLOUD_ML_REGION: "us-east5", ANTHROPIC_DEFAULT_SONNET_MODEL: "theirs", XDG_CONFIG_HOME: "/me@work", HTTPS_PROXY: "http://proxy.example:80" };
    const left = { ANTHROPIC_API_KEY: "sk", OPENAI_API_KEY: "sk", CLAUDE_CODE_OAUTH_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "s", NODE_OPTIONS: "--inspect", TERM: "x", XDG_DATA_HOME: "/a\nb" };
    const secret = { HTTP_PROXY: "http://me:secret@proxy.example", ALL_PROXY: "me:secret@proxy.example:80", ANTHROPIC_BASE_URL: "https://ai.example/v1?api_key=secret" };
    expect(await lastingEnvironment({ ...kept, ...left, ...secret, PATH: ["/usr/bin", join(ofWindow, "bin"), "", "/usr/bin", "/a\nExecStart=evil"].join(delimiter) })).toEqual({ env: { ...kept, PATH: ["/usr/bin", real].join(delimiter) }, leftOut: Object.keys(secret) });
  });

  it("is the Node that runs this, by the name that an update does not change", async () => {
    const home = await folder();
    const [older, shim] = [join(home, "older"), join(home, "shim")];
    // A version manager has a program of its own by that name, which goes by what is around it.
    for (const [path, text] of [[older, "echo v18.0.0"], [shim, `[ "$MANAGER" = yes ] && [ "$PWD" = "${home}" ] && echo ${process.version}`]] as const) {
      await mkdir(path);
      await writeFile(join(path, "node"), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    }
    const PATH = [join(home, "none"), older, shim].join(delimiter);
    expect(await lastingNode({ PATH, MANAGER: "yes" }, home)).toBe(join(shim, "node"));
    expect(await lastingNode({ PATH }, home)).toBe(process.execPath);
  });
});
