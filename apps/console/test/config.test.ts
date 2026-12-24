import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ConsoleConfig, loadConfig } from "../lib/config.ts";

const TOKEN = "bn_owner_from_the_file_0123456789abcdef";

const tokenOf = (config: ConsoleConfig): string => {
  if (config.signIn !== "password") throw new Error("There is no token");
  return config.ownerToken.reveal();
};

describe("loadConfig", () => {
  let root: string;
  let consoleDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "browsernet-config-"));
    consoleDir = join(root, "apps", "console");
    await mkdir(consoleDir, { recursive: true });
    await mkdir(join(root, ".data"));
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "browsernet" }));
    await writeFile(join(consoleDir, "package.json"), JSON.stringify({ name: "@browsernet/console" }));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const writeCredentials = (content: string) => writeFile(join(root, ".data", "credentials.json"), content);
  /** The format of apps/api/src/credentials.ts. */
  const good = JSON.stringify({ ownerToken: TOKEN, agentKey: "bn_agent_0123456789abcdef0123456789abcdef" });

  it("finds the file from the console's directory and from the root", async () => {
    await writeCredentials(good);
    for (const from of [consoleDir, root]) {
      const loaded = await loadConfig({}, from);
      if (!loaded.ok) throw new Error(loaded.problem.kind);
      expect(loaded.config.apiUrl).toBe("http://127.0.0.1:4100");
      expect(tokenOf(loaded.config)).toBe(TOKEN);
    }
  });

  it("prefers the environment", async () => {
    await writeCredentials(good);
    const loaded = await loadConfig({ BROWSERNET_API_URL: "http://localhost:4555/", BROWSERNET_OWNER_TOKEN: "from-env" }, consoleDir);
    if (!loaded.ok) throw new Error(loaded.problem.kind);
    expect(loaded.config.apiUrl).toBe("http://127.0.0.1:4555");
    expect(tokenOf(loaded.config)).toBe("from-env");
  });

  it.each([
    ["http://localhost", "http://127.0.0.1"],
    ["HTTP://LocalHost:4100/", "http://127.0.0.1:4100"],
    ["https://localhost.example", "https://localhost.example"],
  ])("never looks up a name that another program could answer to: %s", async (url, expected) => {
    const loaded = await loadConfig({ BROWSERNET_API_URL: url, BROWSERNET_OWNER_TOKEN: "t" }, consoleDir);
    expect(loaded).toMatchObject({ ok: true, config: { apiUrl: expected } });
  });

  it("reads the file it was told to read, and no other", async () => {
    await writeCredentials(good);
    const elsewhere = join(root, "other.json");
    expect(await loadConfig({ BROWSERNET_CREDENTIALS_FILE: elsewhere }, consoleDir)).toEqual({ ok: false, problem: { kind: "token_missing" } });
    await writeFile(elsewhere, JSON.stringify({ ownerToken: "from-the-other-file" }));
    const loaded = await loadConfig({ BROWSERNET_CREDENTIALS_FILE: elsewhere }, consoleDir);
    if (!loaded.ok) throw new Error(loaded.problem.kind);
    expect(tokenOf(loaded.config)).toBe("from-the-other-file");
  });

  it("does not print the token or keep the agent key", async () => {
    await writeCredentials(good);
    const loaded = await loadConfig({}, consoleDir);
    expect(`${JSON.stringify(loaded)}${inspect(loaded, { depth: 9 })}`).not.toMatch(/bn_owner|bn_agent/);
  });

  it("has no token where people sign in with their phones, whatever else it was told", async () => {
    await writeCredentials(good);
    expect(await loadConfig({ BROWSERNET_SIGN_IN: "phone", BROWSERNET_OWNER_TOKEN: TOKEN }, consoleDir)).toEqual({ ok: true, config: { signIn: "phone", apiUrl: "http://127.0.0.1:4100" } });
    expect(await loadConfig({ BROWSERNET_SIGN_IN: "phone", BROWSERNET_API_URL: "http://api.example.com" }, consoleDir)).toEqual({ ok: false, problem: { kind: "api_url_invalid" } });
  });

  it("says when there is no token", async () => {
    expect(await loadConfig({}, consoleDir)).toEqual({ ok: false, problem: { kind: "token_missing" } });
    expect(await loadConfig({ BROWSERNET_OWNER_TOKEN: "" }, consoleDir)).toEqual({ ok: false, problem: { kind: "token_missing" } });
  });

  it.each(["not json", "{}", '{"ownerToken":""}', '{"ownerToken":"has space"}', "[]"])("says when the file is unusable: %s", async (content) => {
    await writeCredentials(content);
    expect(await loadConfig({}, consoleDir)).toEqual({ ok: false, problem: { kind: "credentials_unreadable" } });
  });

  it.each(["http://api.example.com", "http://192.168.1.5:4100", "ftp://localhost", "https://user:pw@api.example.com", "http://localhost:4100/v1", "nonsense"])(
    "refuses to send the token to %s",
    async (url) => {
      const loaded = await loadConfig({ BROWSERNET_API_URL: url, BROWSERNET_OWNER_TOKEN: "t" }, consoleDir);
      expect(loaded).toEqual({ ok: false, problem: { kind: "api_url_invalid" } });
    },
  );
});
