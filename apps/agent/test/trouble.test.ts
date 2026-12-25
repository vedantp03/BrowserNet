import { readFile, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { ANN, openWorld, until } from "../../api/test/shared-world.ts";
import { decide, helpersOf, LISTENING, openComputer } from "./computer.ts";

interface Passing {
  path: string;
  /** What was asked for, and what came back. */
  asked: string;
  answer: string;
}

/** A connection to BrowserNet that can lose an answer: the request got through, and nobody at this end learns that. */
async function openConnection(target: () => string) {
  const state = { isLost: (_passing: Passing): boolean => false, lost: 0 };
  const server = createServer((incoming, response) => {
    const asked: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => asked.push(chunk));
    incoming.on("end", () => {
      const outgoing = httpRequest(`${target()}${incoming.url ?? "/"}`, { method: incoming.method ?? "GET", headers: incoming.headers, agent: false }, (answer) => {
        const parts: Buffer[] = [];
        answer.on("data", (part: Buffer) => parts.push(part));
        answer.on("error", () => response.destroy());
        answer.on("end", () => {
          const body = Buffer.concat(parts);
          if (state.isLost({ path: incoming.url ?? "", asked: Buffer.concat(asked).toString(), answer: body.toString() })) {
            state.lost += 1;
            return void incoming.socket.destroy();
          }
          response.writeHead(answer.statusCode ?? 502, answer.headers).end(body);
        });
      });
      outgoing.on("error", () => incoming.socket.destroy());
      response.once("close", () => outgoing.destroy());
      outgoing.end(Buffer.concat(asked));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => (server.close(() => resolve()), server.closeAllConnections())));
  const { port } = z.custom<AddressInfo>((value) => typeof value === "object" && value !== null && "port" in value).parse(server.address());
  return { url: `http://localhost:${port}`, state };
}

/** Ann, whose agent answers her texts from her computer, through a connection that things can happen to. */
async function openAnn() {
  let target = "";
  const { url, state: connection } = await openConnection(() => target);
  const world = await openWorld({ publicUrl: url });
  target = world.running().apiUrl;
  const session = await world.signUp(ANN);
  const computer = await openComputer(world);
  const start = () => computer.start("--url", url);
  const program = start();
  await decide(world, session, program, { name: "Claude Code, by text" });
  await until(() => expect(program.output()).toMatch(LISTENING));
  const texts = () => world.photon.textsTo(ANN);
  await until(() => expect(texts().at(-1)).toContain("answers your texts from now on"));
  return { world, session, connection, program, start, programs: computer.programs, texts, account: join(computer.home, ".browsernet", new URL(url).host.replace(":", "_"), "account.json") };
}
const isRunning = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

describe("an agent on somebody's own computer", () => {
  it("gets a text again that was lost on its way, and an answer whose confirmation was lost counts once", async () => {
    const { world, connection, programs, program, texts } = await openAnn();
    await programs.plan({ say: "A blue one." });
    connection.isLost = ({ answer }) => connection.lost === 0 && answer.includes("The owner texts");
    const before = texts().length;
    world.photon.receive("which mug is good?", { from: ANN });
    await until(() => expect(texts().slice(before)).toEqual(["Claude Code: A blue one."]));
    expect(connection.lost).toBe(1);

    connection.isLost = ({ asked }) => connection.lost === 1 && asked.includes('"answer_text"');
    world.photon.receive("and which kettle?", { from: ANN });
    await until(() => expect(program.output().match(/Answered\./g)).toHaveLength(2));
    expect(connection.lost).toBe(2);
    expect(program.output()).not.toContain("too late");
    await until(() => expect(texts().slice(before)).toEqual(["Claude Code: A blue one.", "Claude Code: A blue one."]));
    expect(await programs.starts("claude-code")).toHaveLength(2);
  });

  it("stops at once when the owner is done, or wants somebody else to answer", async () => {
    const { world, session, programs, program, texts } = await openAnn();
    await programs.plan({ hangs: true });
    world.photon.receive("a mug please", { from: ANN });
    await until(async () => expect(await programs.starts("claude-code")).toHaveLength(1));
    const [first] = await programs.starts("claude-code");
    world.photon.receive("DONE", { from: ANN });
    await until(() => expect(isRunning(first?.pid ?? 0)).toBe(false));
    await until(() => expect(program.output()).toContain("That one is over."));

    world.photon.receive("what is a good kettle?", { from: ANN });
    await until(async () => expect(await programs.starts("claude-code")).toHaveLength(2));
    const [, second] = await programs.starts("claude-code");
    const before = texts().length;
    await world.call(session, "POST", "/v1/texts/helpers", { id: null });
    await until(() => expect(isRunning(second?.pid ?? 0)).toBe(false));
    // The simple rules have answered instead.
    await until(() => expect(texts().length).toBeGreaterThan(before));
    expect(texts().slice(before).join("\n")).not.toContain("Claude Code did not answer");
    await until(() => expect(program.output()).toContain("Claude Code does not answer your texts at the moment."));
  });

  it("stays connected when the answer to renewing its sign-in was lost and the computer slept on", async () => {
    const { world, session, connection, programs, program, start, texts, account } = await openAnn();
    await program.stop();
    const saved = z.looseObject({ tokens: z.looseObject({}) }).parse(JSON.parse(await readFile(account, "utf8")));
    await writeFile(account, JSON.stringify({ ...saved, tokens: { ...saved.tokens, expiresAt: Date.now() } }));
    connection.isLost = ({ path }) => path.startsWith("/oauth/token") && connection.lost === 0;
    const again = start();
    await until(() => expect(connection.lost).toBe(1));
    world.time.ahead += 30 * 60_000;
    await until(() => expect(again.output()).toMatch(LISTENING));
    expect((await helpersOf(world, session)).available).toHaveLength(1);
    await programs.plan({ say: "Good morning." });
    world.photon.receive("are you there?", { from: ANN });
    await until(() => expect(texts().at(-1)).toBe("Claude Code: Good morning."));
  });

  it("is cut off when somebody else has its sign-in as well, and the owner hears that by text", async () => {
    const { world, session, program, start, texts, account } = await openAnn();
    await program.stop();
    const SavedSchema = z.object({ tokens: z.object({ clientId: z.string(), refreshToken: z.string() }) });
    const { clientId, refreshToken } = SavedSchema.parse(JSON.parse(await readFile(account, "utf8"))).tokens;
    const renew = async (token: string) => {
      const response = await fetch(`${world.running().apiUrl}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: clientId }) });
      return z.object({ refresh_token: z.string().optional() }).parse(await response.json()).refresh_token ?? "";
    };
    await renew(await renew(refreshToken));
    expect(await renew(refreshToken)).toBe("");
    await until(() => expect(texts().at(-1)).toMatch(/^Claude Code is not connected any more: its sign-in was used twice.* Until then I answer your texts myself/));
    expect(await helpersOf(world, session)).toEqual({ chosen: null, available: [] });
    const second = start();
    expect(await second.ended).toBe(1);
    expect(second.output()).toContain("This agent is not connected any more");
    const third = start();
    await until(() => expect(third.output()).toContain("/oauth/authorize"));
  });
});
