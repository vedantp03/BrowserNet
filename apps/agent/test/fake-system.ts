import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Stands in for `launchctl` and `systemctl`, so that no test leaves anything behind in the system of whoever runs
 * it. It starts what the file says, with nothing in the environment but what the file says, and does not start
 * anything again. `BROWSERNET_REAL_BACKGROUND=1` has the tests use the real one.
 */
const SCRIPT = `#!${process.execPath}
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
const [, self, ...args] = process.argv;
const jobs = join(dirname(self), "jobs");
mkdirSync(jobs, { recursive: true });
const fail = (code, text) => { console.error(text); process.exit(code); };
const refusal = join(dirname(self), "no-background");
const stubborn = join(dirname(self), "does-not-stop");
const at = (name) => join(jobs, name);
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const always = JSON.parse(readFileSync(join(dirname(self), "always.json"), "utf8"));
const start = (name, { command: [program, ...rest], env, cwd, log }) => {
  const out = openSync(log, "a");
  const child = spawn(program, rest, { env: { ...always, ...env }, cwd, detached: true, stdio: ["ignore", out, out] });
  writeFileSync(at(name), String(child.pid));
  child.unref();
};
const end = async (name) => {
  const pid = Number(readFileSync(at(name), "utf8"));
  try { process.kill(pid, "SIGTERM"); } catch {}
  while (isAlive(pid)) await sleep(20);
  rmSync(at(name));
};
if (basename(self) === "launchctl") {
  const [verb, target, path] = args;
  const name = target.split("/")[2];
  if (verb === "print" && !existsSync(at(name))) fail(113, "Could not find service");
  if (verb === "print" && isAlive(Number(readFileSync(at(name), "utf8")))) console.log("\\tpid = " + readFileSync(at(name), "utf8"));
  if (verb === "bootout" && existsSync(stubborn)) fail(5, "Input/output error");
  const off = join(dirname(self), "turned-off");
  if (verb === "print-disabled" && existsSync(off)) console.log('disabled services = {\\n\\t"' + readFileSync(off, "utf8") + '" => disabled\\n}');
  if (verb === "enable") rmSync(off);
  if (verb === "bootstrap" && existsSync(off)) fail(5, "Service is disabled");
  if (verb === "bootout") existsSync(at(name)) ? await end(name) : fail(3, "No such process");
  if (verb === "bootstrap") {
    if (existsSync(refusal)) fail(125, "Domain does not support specified action");
    const { Label, ProgramArguments, EnvironmentVariables, WorkingDirectory, StandardOutPath, RunAtLoad, KeepAlive } = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf8" }));
    if (existsSync(at(Label))) fail(5, "Input/output error");
    if (!RunAtLoad || KeepAlive.SuccessfulExit !== false) fail(1, "It would not be kept");
    start(Label, { command: ProgramArguments, env: EnvironmentVariables, cwd: WorkingDirectory, log: StandardOutPath });
  }
} else {
  const [, verb, ...rest] = args;
  const unit = rest.at(-1);
  const path = join(process.env.XDG_CONFIG_HOME ?? join(process.env.HOME, ".config"), "systemd/user", unit ?? "");
  if (existsSync(refusal)) fail(1, "Failed to connect to bus: No medium found");
  if (verb === "disable" && !existsSync(path)) fail(1, "Failed to disable unit");
  if ((verb === "stop" || (verb === "disable" && rest.includes("--now"))) && existsSync(at(unit))) existsSync(stubborn) ? fail(1, "Failed to connect to bus") : await end(unit);
  if (verb === "restart" || verb === "start") {
    if (existsSync(at(unit))) await end(unit);
    const lines = readFileSync(path, "utf8").split("\\n");
    const all = (key) => lines.filter((line) => line.startsWith(key + "=")).map((line) => line.slice(key.length + 1));
    const words = (text) => [...text.matchAll(/"((?:[^"\\\\]|\\\\.)*)"/g)].map(([, inner]) => inner.replace(/\\\\(.)/g, "$1").replaceAll("%%", "%"));
    const env = Object.fromEntries(all("Environment").flatMap(words).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]));
    start(unit, { command: ["/usr/bin/env", ...words(all("ExecStart")[0].replace("/usr/bin/env ", ""))].map((word) => word.replaceAll("$$", "$")), env, cwd: all("WorkingDirectory")[0].replaceAll("%%", "%"), log: all("StandardOutput")[0].replace("append:", "").replaceAll("%%", "%") });
  }
}
`;

/** `always` is in the environment of whatever it starts, for tests that change the world around a program. */
export async function installFakeSystem(folder: string, always: Record<string, string> = {}) {
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "always.json"), JSON.stringify(always));
  await writeFile(join(folder, "package.json"), '{"type":"module"}');
  for (const command of ["launchctl", "systemctl"]) {
    await writeFile(join(folder, command), SCRIPT);
    await chmod(join(folder, command), 0o755);
  }
  const pids = async (): Promise<number[]> => Promise.all((await readdir(join(folder, "jobs")).catch(() => [])).map(async (name) => Number(await readFile(join(folder, "jobs", name), "utf8"))));
  return {
    pids,
    /** As the owner does in the settings of macOS. */
    turnOff: (label: string) => writeFile(join(folder, "turned-off"), label),
    /** As over SSH, or in a container. */
    refuses: () => writeFile(join(folder, "no-background"), ""),
    doesNotStop: () => writeFile(join(folder, "does-not-stop"), ""),
    async endAll() {
      for (const pid of await pids()) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // It has ended by itself.
        }
      }
    },
  };
}
