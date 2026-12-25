import { stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ANN, openWorld, until } from "../../api/test/shared-world.ts";
import { accountFile, decide, helpersOf, LISTENING, openComputer } from "./computer.ts";

describe("letting an agent on somebody's own computer answer", () => {
  it("takes one command and one yes, and from then on everything happens by text", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { home, programs, start } = await openComputer(world);
    const program = start();
    const { request, page } = await decide(world, session, program, { name: "Claude Code, by text" });
    expect(request).toMatchObject({ appName: "Claude Code, by text", local: true, wantsTexts: true });
    expect(page).toContain("Connected");
    await until(() => expect(program.output()).toMatch(LISTENING));
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toMatch(/^Claude Code answers your texts from now on/));
    const [option] = (await helpersOf(world, session)).available;
    expect(await helpersOf(world, session)).toEqual({ chosen: option?.id, available: [{ id: option?.id, name: "Claude Code, by text", kind: "agent", problem: null, isListening: true, canBeWoken: false, app: null, trouble: null }] });

    await programs.plan({ calls: [{ tool: "list_purchases", args: {} }], say: "It is **dishwasher safe**, see [here](https://evil.example)." });
    world.photon.receive("is my mug dishwasher safe?", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toBe("Claude Code: It is dishwasher safe, see here."));
    const [first] = await programs.starts("claude-code");
    expect(first?.input).toContain("The owner texts: is my mug dishwasher safe?");
    expect(first?.instructions).toContain("personal shopper");
    expect(first?.results).toEqual([expect.stringContaining("You have not requested any purchases")]);
    // The key is in a file that only they can read, and in no process list.
    expect(first?.args.join(" ")).not.toContain("bn_access");
    expect((await stat(join(home, ".browsernet"))).mode & 0o077).toBe(0);
    expect((await stat(accountFile(home, world))).mode & 0o777).toBe(0o600);

    await programs.plan({ say: "A blue one, then." });
    world.photon.receive("and in blue?", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toBe("Claude Code: A blue one, then."));
    expect((await programs.starts("claude-code"))[1]?.resumed).toBe(first?.session);

    // It only listens as long as it runs.
    expect(await program.stop()).toBe(0);
    await until(async () => expect((await helpersOf(world, session)).available[0]?.isListening).toBe(false));
    world.photon.receive("what is a good mug?", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toContain("Claude Code did not answer. It cannot be reached right now."));

    // The second start needs no browser.
    const again = start();
    await until(() => expect(again.output()).toMatch(LISTENING));
    expect(again.output()).not.toContain("/oauth/authorize");
  });

  it("says why there is no answer, and the owner is not left without one", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { programs, start } = await openComputer(world, ["codex"]);
    const program = start();
    await decide(world, session, program, { name: "Codex, by text" });
    await until(() => expect(program.output()).toMatch(LISTENING));
    await programs.plan({ isError: true, say: "You have hit your usage limit." });
    world.photon.receive("hello there, how are you?", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN)).toContainEqual(expect.stringContaining('Codex did not answer. It says: "You have hit your usage limit." I answer this one myself')));
    expect(program.output()).toContain("You have hit your usage limit.");
  });

  it("goes on after BrowserNet was away, and ends what the owner has moved on from", async () => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { programs, start } = await openComputer(world);
    const program = start();
    await decide(world, session, program, { name: "Claude Code" });
    await until(() => expect(program.output()).toMatch(LISTENING));

    await programs.plan({ hangs: true });
    world.photon.receive("a mug please", { from: ANN });
    await until(async () => expect(await programs.starts("claude-code")).toHaveLength(1));
    const [hanging] = await programs.starts("claude-code");
    await programs.plan({ say: "Something else, then." });
    world.photon.receive("DONE", { from: ANN });
    world.photon.receive("no wait, what about kettles?", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toBe("Claude Code: Something else, then."));
    await until(() => expect(() => process.kill(hanging?.pid ?? 0, 0)).toThrow());
  });
});
