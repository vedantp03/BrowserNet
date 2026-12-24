import { AGENT_PROGRAM_IDS } from "@browsernet/contracts";
import { describe, expect, it } from "vitest";
import { ANN, openWorld, until } from "../../api/test/shared-world.ts";
import { decide, LISTENING, openComputer } from "./computer.ts";

describe("an agent on somebody's own computer", () => {
  it.each(AGENT_PROGRAM_IDS)("works with %s", async (id) => {
    const world = await openWorld();
    const session = await world.signUp(ANN);
    const { programs, start } = await openComputer(world, [id]);
    const program = start();
    await decide(world, session, program, { name: "My agent" });
    await until(() => expect(program.output()).toMatch(LISTENING));
    await programs.plan({ calls: [{ tool: "list_purchases", args: {} }], say: "Nothing yet." });
    world.photon.receive("what have I bought?", { from: ANN });
    await until(() => expect(world.photon.textsTo(ANN).at(-1)).toBe("My agent: Nothing yet."));
    expect((await programs.starts(id))[0]?.results).toEqual([expect.stringContaining("You have not requested any purchases")]);
    expect(await program.stop("SIGTERM")).toBe(0);
  });
});
