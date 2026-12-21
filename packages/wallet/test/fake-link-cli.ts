import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

/** What the fake should do. Everything is optional; the default follows link-cli 1.7.1, plus the documented buffer option. */
export interface FakeBehavior {
  status?: string;
  /** Merged over every spend request the fake prints. `null` removes a field. */
  override?: Record<string, unknown>;
  /** Merged over the card in the card file. */
  card?: Record<string, unknown>;
  /** Write the card alone instead of the whole response. */
  bareCardFile?: boolean;
  cardFileText?: string;
  cardFileMode?: number;
  /** Fail this action after doing its work, with the card on stdout and stderr. */
  crash?: "create" | "retrieve" | "cancel" | "card";
  hang?: "create" | "card";
  flood?: boolean;
  ignoreCancel?: boolean;
  /** link-cli 1.7.1 has no option for the buffer, although Stripe documents the parameter. */
  noBufferFlag?: boolean;
}

const SCRIPT = String.raw`
import { appendFileSync, existsSync, readFileSync, writeFileSync, statSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const home = dirname(fileURLToPath(import.meta.url));
const read = (name, fallback) => (existsSync(join(home, name)) ? JSON.parse(readFileSync(join(home, name), "utf8")) : fallback);
const behavior = read("behavior.json", {});
const spends = read("spends.json", {});
const argv = process.argv.slice(2);
appendFileSync(join(home, "calls.jsonl"), JSON.stringify(argv) + "\n");

const die = (message) => { process.stdout.write(JSON.stringify({ code: "UNKNOWN", message })); process.exit(1); };
const card = {
  brand: "visa", number: "4000009990001984", cvc: "737", exp_month: 6, exp_year: 2031,
  billing_address: { name: "Jenny Rosen", line1: "123 Main St", city: "San Francisco", state: "CA", postal_code: "94015", country: "US" },
  valid_until: "2099-01-01T00:00:00Z", ...behavior.card,
};
const crash = () => { process.stdout.write(JSON.stringify(card)); process.stderr.write(JSON.stringify(card)); process.exit(1); };
const hang = () => setInterval(() => {}, 1000);

const [group, action, ...rest] = argv;
if (group !== "spend-request") die("unknown command");
const flags = {};
const positional = [];
const valued = {
  create: ["--amount", "--currency", "--buffer-amount", "--credential-type", "--merchant-name", "--merchant-url", "--context", "--idempotency-key", "--line-item", "--total", "--format"],
  retrieve: ["--include", "--output-file", "--format"],
  cancel: ["--format"],
}[action] ?? die("unknown action");
for (let i = 0; i < rest.length; i++) {
  if (rest[i] === "--test" && action === "create") flags["--test"] = true;
  else if (rest[i].startsWith("--")) {
    if (!valued.includes(rest[i]) || (behavior.noBufferFlag && rest[i] === "--buffer-amount")) die("Unknown flag: " + rest[i]);
    (flags[rest[i]] ??= []).push(rest[++i]);
  } else positional.push(rest[i]);
}
if (action === "create" && !flags["--test"]) die("this fake only does test mode");

const print = (spend) => {
  const shown = { ...spend, ...(behavior.status ? { status: behavior.status } : {}), ...behavior.override };
  for (const key of Object.keys(shown)) if (shown[key] === null) delete shown[key];
  // The real CLI prints a list for create and retrieve, but a bare object for cancel.
  process.stdout.write(JSON.stringify(action === "cancel" ? shown : [shown]));
};
const save = () => writeFileSync(join(home, "spends.json"), JSON.stringify(spends));

if (behavior.flood) {
  const block = "x".repeat(65536);
  const pump = () => { while (process.stdout.write(block)); process.stdout.once("drain", pump); };
  pump();
} else if (action === "create") {
  if ([...flags["--context"][0]].length < 100) die("context is too short");
  const key = flags["--idempotency-key"][0];
  let spend = Object.values(spends).find((s) => s.key === key)?.spend;
  if (!spend) {
    const id = "lsrq_" + (Object.keys(spends).length + 1);
    spend = {
      id, status: "pending_approval", amount: Number(flags["--amount"][0]), currency: flags["--currency"][0],
      merchant_name: flags["--merchant-name"][0], merchant_url: flags["--merchant-url"][0], credential_type: "card",
      ...(flags["--buffer-amount"]
        ? { buffer_amount: Number(flags["--buffer-amount"][0]), buffer_source: "manually_set" }
        : { buffer_amount: Math.round(Number(flags["--amount"][0]) / 5), buffer_source: "automatic" }), approval_url: "https://app.link.com/activity/approve/" + id,
      created_at: "2026-06-12T15:40:10Z", _next: { command: "spend-request retrieve " + id, until: "status changes" },
    };
    spends[id] = { key, spend };
    save();
  }
  if (behavior.crash === "create") crash();
  else if (behavior.hang === "create") hang();
  else print(spend);
} else {
  const entry = spends[positional[0]] ?? die("not found");
  if (action === "cancel") {
    if (!behavior.ignoreCancel) { entry.spend.status = "canceled"; save(); }
    if (behavior.crash === "cancel") crash();
    print(entry.spend);
  } else if (flags["--include"]?.[0] === "card") {
    const file = flags["--output-file"]?.[0] ?? die("refusing to print a card");
    if (existsSync(file)) die("the file exists");
    const directoryMode = (statSync(dirname(file)).mode & 0o777).toString(8);
    appendFileSync(join(home, "directories.jsonl"), JSON.stringify({ directory: dirname(file), mode: directoryMode }) + "\n");
    const content = behavior.cardFileText ?? JSON.stringify(behavior.bareCardFile ? card : { ...entry.spend, card });
    writeFileSync(file, content, { mode: 0o600 });
    if (behavior.cardFileMode) chmodSync(file, behavior.cardFileMode);
    if (behavior.crash === "card") crash();
    else if (behavior.hang === "card") hang();
    else process.stdout.write(JSON.stringify({ id: entry.spend.id, card: { brand: card.brand, last4: card.number.slice(-4) }, card_output_file: file }));
  } else {
    if (behavior.crash === "retrieve") crash();
    print(entry.spend);
  }
}
`;

const CallSchema = z.array(z.string());
const DirectorySchema = z.object({ directory: z.string(), mode: z.string() });

/** A real executable that stands in for @stripe/link-cli and keeps its state in a temporary directory. */
export async function createFakeLinkCli() {
  const home = await mkdtemp(join(tmpdir(), "fake-link-cli-"));
  const binary = join(home, "link-cli.mjs");
  await writeFile(binary, `#!${process.execPath}\n${SCRIPT}`);
  await chmod(binary, 0o755);

  async function lines<T>(name: string, schema: z.ZodType<T>): Promise<T[]> {
    const text = await readFile(join(home, name), "utf8").catch(() => "");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => schema.parse(JSON.parse(line)));
  }

  return {
    binary,
    behave: (behavior: FakeBehavior) => writeFile(join(home, "behavior.json"), JSON.stringify(behavior)),
    calls: () => lines("calls.jsonl", CallSchema),
    cardDirectories: () => lines("directories.jsonl", DirectorySchema),
    close: () => rm(home, { recursive: true, force: true }),
  };
}
