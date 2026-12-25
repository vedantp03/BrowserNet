import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat, symlink, utimes } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { beTheOnlyOne as open } from "../src/only-one.ts";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "bn-one-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const beTheOnlyOne = (folder: string, name: string) => open(folder, name, undefined, base);

describe.each([["with a short name", "a"], ["whose name is too long for a socket", "a".repeat(120)]])("in a folder %s", (_which, name) => {
  it("there is one at a time, for each BrowserNet", async () => {
    const folder = join(base, name);
    const first = await beTheOnlyOne(folder, "browsernet.example");
    expect(first).not.toBeNull();
    expect(await beTheOnlyOne(folder, "browsernet.example")).toBeNull();
    const other = await beTheOnlyOne(folder, "other.example");
    expect(other).not.toBeNull();
    await Promise.all([first, other].map((server) => new Promise((resolve) => server?.close(resolve))));
    const next = await beTheOnlyOne(folder, "browsernet.example");
    expect(next).not.toBeNull();
    next?.close();
  });
});

describe("what one that was killed has left behind", () => {
  /** A socket that nobody listens at, as SIGKILL leaves it. */
  async function leaveBehind(folder: string): Promise<void> {
    const server = await beTheOnlyOne(folder, "browsernet.example");
    const [file = ""] = (await readdir(folder)).filter((entry) => entry.endsWith(".sock"));
    await rename(join(folder, file), join(folder, "kept"));
    await new Promise((resolve) => server?.close(resolve));
    await rename(join(folder, "kept"), join(folder, file));
  }

  it("does not keep the next from starting, and never lets two start", async () => {
    for (let round = 0; round < 25; round += 1) {
      const folder = join(base, `r${round}`);
      await leaveBehind(folder);
      const started = (await Promise.all([1, 2, 3, 4, 5].map(() => beTheOnlyOne(folder, "browsernet.example")))).filter((server) => server !== null);
      expect(started).toHaveLength(1);
      expect(await beTheOnlyOne(folder, "browsernet.example")).toBeNull();
      expect(await readdir(folder)).toHaveLength(1);
      started[0]?.close();
    }
  });
});

describe("one that was killed while it cleared up", () => {
  it("does not keep the next from starting for long", async () => {
    const folder = join(base, "killed");
    const server = await beTheOnlyOne(folder, "browsernet.example");
    const [file = ""] = (await readdir(folder)).filter((entry) => entry.endsWith(".sock"));
    await rename(join(folder, file), join(folder, "kept"));
    await new Promise((resolve) => server?.close(resolve));
    await rename(join(folder, "kept"), join(folder, file));
    const lock = join(folder, `${file}.lock`);
    await mkdir(lock);
    const longAgo = new Date(Date.now() - 60_000);
    await utimes(lock, longAgo, longAgo);
    const next = await beTheOnlyOne(folder, "browsernet.example");
    expect(next).not.toBeNull();
    next?.close();
  });
});

describe("a shared folder that others may write into", () => {
  const long = (): string => join(base, "a".repeat(120));
  const ours = (): string => join(base, `browsernet-${userInfo().uid}`);

  it("gets one that only this user can look into", async () => {
    const server = await beTheOnlyOne(long(), "browsernet.example");
    expect((await stat(ours())).mode & 0o777).toBe(0o700);
    server?.close();
  });

  it("is not trusted when somebody else has put something there before", async () => {
    await mkdir(join(base, "theirs"), { mode: 0o700 });
    await symlink(join(base, "theirs"), ours());
    await expect(beTheOnlyOne(long(), "browsernet.example")).rejects.toThrow("belongs to somebody else");
    await rm(ours());
    await mkdir(ours());
    await chmod(ours(), 0o777);
    await expect(beTheOnlyOne(long(), "browsernet.example")).rejects.toThrow("belongs to somebody else");
  });
});
