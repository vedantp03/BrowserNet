import { runUntilSignal } from "../src/run.ts";

const dataDir = process.argv[2];
if (dataDir === undefined) throw new Error("Pass a data directory");

await runUntilSignal({ dataDir, routes: ["browser"], timeScale: 0.05, ports: { api: 0, sandbox: 0, payment: 0, rogue: 0 } });
