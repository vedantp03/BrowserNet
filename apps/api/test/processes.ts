import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Browser processes that descend from `root`. The user's own Chrome never does, so it is never counted. */
export async function browserProcessesUnder(root: number): Promise<number[]> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,command="], { maxBuffer: 32 * 1024 * 1024 });
  const children = new Map<number, { pid: number; command: string }[]>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, pid, parent, command = ""] = match;
    const siblings = children.get(Number(parent)) ?? [];
    siblings.push({ pid: Number(pid), command });
    children.set(Number(parent), siblings);
  }
  const found: number[] = [];
  const queue = [root];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    for (const child of children.get(pid) ?? []) {
      queue.push(child.pid);
      if (/chrom/i.test(child.command)) found.push(child.pid);
    }
  }
  return found;
}

export function isRunning(pid: number): boolean {
  try {
    // Signal 0 only asks whether the process exists.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
