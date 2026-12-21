import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("works when tsx compiles it, which changes the functions that are sent to the page", async () => {
  const script = fileURLToPath(new URL("./tsx-run.ts", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", script]);
  expect(JSON.parse(stdout)).toEqual({ result: "confirmed", inspected: "order", posts: 1 });
});
