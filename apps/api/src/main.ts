import { resolve } from "node:path";
import { runUntilSignal } from "./run.ts";

await runUntilSignal({ dataDir: resolve(import.meta.dirname, "../../../.data") });
