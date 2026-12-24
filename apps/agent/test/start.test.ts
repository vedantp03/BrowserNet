import { readFile } from "node:fs/promises";
import { AgentConnectionSchema } from "@browsernet/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ANN, BEN, openWorld, until } from "../../api/test/shared-world.ts";
import { accountFile, decide, helpersOf, LISTENING, openComputer } from "./computer.ts";

describe("starting and stopping", () => {
  it("stops when the owner disconnects it or lets somebody else answer", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { start } = await openComputer(world);
    const program = start();
    await decide(world, session, program, { name: "Claude Code" });
    await until(() => expect(program.output()).toMatch(LISTENING));
    await world.call(session, "POST", "/v1/texts/helpers", { id: null });
    await until(() => expect(program.output()).toContain("Claude Code does not answer your texts at the moment. To have it answer, choose it on"));
    expect((await helpersOf(world, session)).chosen).toBeNull();
    const [agent] = z.array(AgentConnectionSchema).parse((await world.call(session, "GET", "/v1/agents")).body);
    await program.stop();
    await world.call(session, "POST", `/v1/agents/${agent?.id ?? ""}/disconnect`);
    const again = start();
    expect(await again.ended).toBe(1);
    expect(again.output()).toContain("This agent is not connected any more, or it answers from another computer now. Run this again to connect it here.");
  });

  it("does nothing after a no, and can sign itself out", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { home, start } = await openComputer(world);
    const refused = start();
    expect((await decide(world, session, refused, null)).page).toContain("Not connected");
    expect(await refused.ended).toBe(1);
    expect(refused.output()).toContain("You have not connected it, so nothing was changed.");
    expect(await helpersOf(world, session)).toEqual({ chosen: null, available: [] });

    const program = start();
    await decide(world, session, program, { name: "Claude Code" });
    await until(() => expect(program.output()).toMatch(LISTENING));
    // Two at once would take texts from each other.
    const second = start();
    expect(await second.ended).toBe(1);
    expect(second.output()).toContain("already running on this computer, in another window. To let another agent answer, stop it there with Ctrl+C first.");
    await program.stop();
    const out = start("--sign-out");
    expect(await out.ended).toBe(0);
    expect(out.output()).toContain("Signed out.");
    expect(await helpersOf(world, session)).toEqual({ chosen: null, available: [] });
    await expect(readFile(accountFile(home, world))).rejects.toThrow("ENOENT");
  });

  it("explains itself when it cannot start", async () => {
    const world = await openWorld();
    const none = await openComputer(world, []);
    const nothing = none.start();
    expect(await nothing.ended).toBe(1);
    expect(nothing.output()).toContain("No agent that this can start was found on this computer. Install Claude Code, Codex, OpenCode, or OpenClaw");
    const { programs, start } = await openComputer(world, ["claude-code", "codex"]);
    const several = start();
    expect(await several.ended).toBe(1);
    expect(several.output()).toContain("--agent claude-code");
    await programs.plan({ isSignedOut: true });
    const signedOut = start("--agent", "codex");
    expect(await signedOut.ended).toBe(1);
    expect(signedOut.output()).toContain("Codex is not signed in.");
    const unknown = start("--agent", "hal");
    expect(await unknown.ended).toBe(1);
    expect(unknown.output()).toContain('There is no agent called "hal" here.');
    await programs.plan({});
    const nowhere = start("--agent", "codex", "--url", "http://localhost:9");
    expect(await nowhere.ended).toBe(1);
    expect(nowhere.output()).toContain("BrowserNet cannot be reached at http://localhost:9.");
    const unprotected = start("--agent", "codex", "--url", "http://browsernet.example");
    expect(await unprotected.ended).toBe(1);
    expect(unprotected.output()).toContain("has to begin with https://");
    const help = start("--help");
    expect(await help.ended).toBe(0);
    expect(help.output()).toContain("it can never approve a purchase");
  });

  it("never gets the texts of anybody else", async () => {
    const world = await openWorld();
    const ann = await world.signUp(ANN);
    await world.signUp(BEN);
    const { programs, start } = await openComputer(world);
    const program = start();
    await decide(world, ann, program, { name: "Claude Code" });
    await until(() => expect(program.output()).toMatch(LISTENING));
    world.photon.receive("what is a good kettle?", { from: BEN });
    world.photon.receive("what is a good mug?", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toBe("Claude Code: Here you go."));
    await until(() => expect(world.photon.textsTo(BEN).length).toBeGreaterThan(1));
    const inputs = (await programs.starts("claude-code")).map(({ input }) => input);
    expect(inputs).toEqual([expect.stringContaining("mug")]);
  });
});
