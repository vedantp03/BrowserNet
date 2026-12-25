import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";

const COMMAND_TIMEOUT_MS = 20_000;
/** How long the system may take to let go of the one before. */
const FREE_WITHIN_MS = 10_000;
const RETRY_MS = 250;
const RESTART_SECONDS = 30;
/** Enough for the list of everything that somebody has turned off. */
const MAX_SAID = 100_000;
/** Of what the system said, for the owner. */
const MAX_REASON = 200;

export interface Started {
  command: string[];
  env: Record<string, string>;
  /** The folder that it runs in. */
  folder: string;
  /** Gets everything that it writes. */
  log: string;
}

/** The part of the system that starts programs when somebody logs in, and again when they fail. */
export interface Background {
  /** Starts it now and at every login. Rejects with `NoBackground` when that does not work on this computer. */
  start(started: Started): Promise<void>;
  /** Stops it for now. False when there was none. Whether it really has ended is for whoever asks to find out. */
  pause(): Promise<boolean>;
  /** Starts the one again that was paused. */
  resume(): Promise<void>;
  /** Stops it for good. False when there was none. Whether it really has ended is for whoever asks to find out. */
  stop(): Promise<boolean>;
  /** For the program itself, right before it ends by itself: it is not to be started again. */
  leave(): Promise<void>;
}

/** The message is what the system said. */
export class NoBackground extends Error {}

export interface BackgroundOptions {
  /** Tells several BrowserNets on one computer apart. */
  name: string;
  env: NodeJS.ProcessEnv;
  /** Only tests change it. */
  platform?: NodeJS.Platform;
}

const codeOf = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : null);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function ask(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<{ isDone: boolean; said: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], timeout: COMMAND_TIMEOUT_MS });
    let said = "";
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => (said = (said + chunk).slice(-MAX_SAID)));
    child.once("error", (error) => resolve({ isDone: false, said: error.message }));
    child.once("close", (code) => resolve({ isDone: code === 0, said: said.trim() }));
  });
}

/** False when there was no such file. */
async function remove(path: string): Promise<boolean> {
  try {
    await rm(path);
    return true;
  } catch (error) {
    if (codeOf(error) === "ENOENT") return false;
    throw error;
  }
}

const isThere = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

async function write(path: string, text: string): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { mode: 0o600 });
  } catch (error) {
    throw new NoBackground(`${dirname(path)} cannot be written to${error instanceof Error ? `: ${error.message.slice(0, MAX_REASON)}` : ""}`);
  }
}

const xml = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const list = (texts: string[]): string => `<array>${texts.map((text) => `<string>${xml(text)}</string>`).join("")}</array>`;
const dictionary = (entries: Record<string, string>): string => `<dict>${Object.entries(entries).map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join("")}</dict>`;

function launchd({ name, env }: BackgroundOptions): Background {
  const label = `browsernet-agent.${name}`;
  const path = join(env["HOME"] ?? homedir(), "Library", "LaunchAgents", `${label}.plist`);
  // The one of the screen. Without it, a program does not get at the sign-ins in the keychain.
  const domain = `gui/${userInfo().uid}`;
  const launchctl = (...args: string[]) => ask("launchctl", args, env);
  const target = `${domain}/${label}`;
  async function look(): Promise<"running" | "loaded" | "unknown"> {
    const { isDone, said } = await launchctl("print", target);
    return !isDone ? "unknown" : /^\s*pid = \d+$/m.test(said) ? "running" : "loaded";
  }

  /** Resolves with whether it was running until now. */
  async function letGo(): Promise<boolean> {
    const before = await look();
    if (before === "unknown") return false;
    const { isDone, said } = await launchctl("bootout", target);
    // It may answer before the program has ended, and refuses a new one until then. After any other refusal there is nothing to wait for.
    const isEnding = isDone || said.includes("in progress");
    for (const until = Date.now() + FREE_WITHIN_MS; isEnding && (await look()) !== "unknown" && Date.now() < until; ) await sleep(RETRY_MS);
    return before === "running";
  }

  async function load(): Promise<void> {
    // Somebody may have turned it off in the settings before, and has asked for it again now. The system never forgets such an entry, so none is made without need.
    if (new RegExp(`"${label.replaceAll(".", "\\.")}" => (?:disabled|true)`).test((await launchctl("print-disabled", domain)).said)) await launchctl("enable", target);
    let answer = await launchctl("bootstrap", domain, path);
    for (const until = Date.now() + FREE_WITHIN_MS; !answer.isDone && Date.now() < until && (await look()) !== "unknown"; ) {
      await sleep(RETRY_MS);
      answer = await launchctl("bootstrap", domain, path);
    }
    if (!answer.isDone) throw new NoBackground(answer.said.slice(0, MAX_REASON));
  }

  return {
    async start({ command, env: given, folder, log }) {
      await letGo();
      await write(
        path,
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
<key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key>${list(command)}
<key>EnvironmentVariables</key>${dictionary(given)}
<key>WorkingDirectory</key><string>${xml(folder)}</string>
<key>StandardOutPath</key><string>${xml(log)}</string>
<key>StandardErrorPath</key><string>${xml(log)}</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>${RESTART_SECONDS}</integer>
</dict>
</plist>
`,
      );
      await load().catch(async (error: unknown) => {
        await remove(path);
        throw error;
      });
    },
    async pause() {
      await letGo();
      return isThere(path);
    },
    async resume() {
      if ((await look()) === "unknown") await load();
    },
    async stop() {
      const wasThere = await remove(path);
      return (await letGo()) || wasThere;
    },
    leave: async () => void (await remove(path)),
  };
}

/** In quotes, where a percent sign and a dollar sign stand for something as well. */
const quoted = (text: string): string => `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
/** Only the arguments of a command replace variables. */
const word = (text: string): string => quoted(text).replaceAll("$", "$$$$");

function systemd({ name, env }: BackgroundOptions): Background {
  const unit = `browsernet-agent-${name}.service`;
  const path = join(env["XDG_CONFIG_HOME"] ?? join(env["HOME"] ?? homedir(), ".config"), "systemd", "user", unit);
  const systemctl = (...args: string[]) => ask("systemctl", ["--user", ...args], env);

  async function forget(...how: string[]): Promise<boolean> {
    await systemctl("disable", ...how, unit);
    const wasThere = await remove(path);
    if (wasThere) await systemctl("daemon-reload");
    return wasThere;
  }

  return {
    async start({ command, env: given, folder, log }) {
      await write(
        path,
        `[Unit]
Description=Lets your own agent answer your texts to BrowserNet
[Service]
ExecStart=/usr/bin/env ${command.map(word).join(" ")}
${Object.entries(given).map(([key, value]) => `Environment=${quoted(`${key}=${value}`)}`).join("\n")}
WorkingDirectory=${folder.replaceAll("%", "%%")}
StandardOutput=append:${log.replaceAll("%", "%%")}
StandardError=append:${log.replaceAll("%", "%%")}
Restart=on-failure
RestartSec=${RESTART_SECONDS}
[Install]
WantedBy=default.target
`,
      );
      for (const args of [["daemon-reload"], ["enable", unit], ["restart", unit]]) {
        const { isDone, said } = await systemctl(...args);
        if (isDone) continue;
        await forget();
        throw new NoBackground(said.slice(0, MAX_REASON));
      }
    },
    async pause() {
      await systemctl("stop", unit);
      return isThere(path);
    },
    async resume() {
      const { isDone, said } = await systemctl("start", unit);
      if (!isDone) throw new NoBackground(said.slice(0, MAX_REASON));
    },
    stop: () => forget("--now"),
    leave: async () => void (await forget()),
  };
}

/** Null where there is nothing that could keep it running. */
export function createBackground(options: BackgroundOptions): Background | null {
  const platform = options.platform ?? process.platform;
  return platform === "darwin" ? launchd(options) : platform === "linux" ? systemd(options) : null;
}

/** What says where things are and which AI to use. Keys are not among it, because all of this ends up in a file. */
const KEPT = new RegExp(
  `^(?:${[
    "HOME|USER|LOGNAME|SHELL|LANG|LC_\\w+|TZ|XDG_\\w+_(?:HOME|DIRS)|BROWSERNET_AGENT_HOME",
    "NO_PROXY|HTTPS?_PROXY|ALL_PROXY|SSL_CERT_(?:FILE|DIR)|NODE_(?:EXTRA_CA_CERTS|USE_ENV_PROXY|USE_SYSTEM_CA)",
    // Version managers do not find Node without these.
    "ASDF_(?:DIR|DATA_DIR|CONFIG_FILE)|MISE_(?:DATA|CONFIG|CACHE)_DIR|VOLTA_HOME|NVM_DIR|FNM_DIR|NODENV_ROOT|N_PREFIX",
    "CLAUDE_CONFIG_DIR|CLAUDE_CODE_(?:(?:USE|SKIP)_\\w+|CLIENT_CERT|CLIENT_KEY)|ANTHROPIC_(?:MODEL|SMALL_FAST_MODEL|DEFAULT_\\w+_MODEL|BASE_URL|BEDROCK_BASE_URL|VERTEX_BASE_URL|VERTEX_PROJECT_ID|FOUNDRY_BASE_URL|FOUNDRY_RESOURCE)",
    "CLOUD_ML_REGION|VERTEX_REGION_\\w+|GOOGLE_(?:APPLICATION_CREDENTIALS|CLOUD_PROJECT|CLOUD_LOCATION)|GCLOUD_PROJECT|CLOUDSDK_CONFIG",
    "AWS_(?:PROFILE|REGION|DEFAULT_REGION|CONFIG_FILE|SHARED_CREDENTIALS_FILE)|AZURE_CONFIG_DIR",
    "CODEX_HOME|OPENCODE_CONFIG(?:_DIR)?|OPENCLAW_(?:CONFIG_PATH|STATE_DIR|AGENT_DIR|HOME)",
  ].join("|")})$`,
  "i",
);
/** An address can have a password in front of an at sign, and a key behind a question mark. */
const IS_ADDRESS = /_(?:PROXY|URL)$/i;
const HOLDS_SECRET = /[@?]/;
const ODD = /[\n\r\0]/;
/** Version managers that make a folder for each window, which is gone with it. */
const OF_A_WINDOW = /[\\/]fnm_multishells[\\/]/;

export interface Lasting {
  env: Record<string, string>;
  /** The names of those that may hold a password. */
  leftOut: string[];
}

/** What a program that is started without a window has to be told, because it does not know the owner's shell. */
export async function lastingEnvironment(env: NodeJS.ProcessEnv): Promise<Lasting> {
  const folders = (env["PATH"] ?? "").split(delimiter).filter((folder) => folder !== "" && !ODD.test(folder));
  const lasting = await Promise.all(folders.map((folder) => (OF_A_WINDOW.test(folder) ? realpath(folder).catch(() => folder) : folder)));
  const known = Object.entries(env).flatMap(([name, value]) => (value !== undefined && KEPT.test(name) && !ODD.test(value) ? [{ name, value, isSecret: IS_ADDRESS.test(name) && HOLDS_SECRET.test(value) }] : []));
  return {
    env: { ...Object.fromEntries(known.filter(({ isSecret }) => !isSecret).map(({ name, value }) => [name, value])), PATH: [...new Set(lasting)].join(delimiter) },
    leftOut: known.flatMap(({ name, isSecret }) => (isSecret ? [name] : [])),
  };
}

/**
 * The Node that runs this, by the name that stays the same when it is updated. Version managers have a small
 * program by that name, which finds the real one, so what counts is what it says and not which file it is.
 */
export async function lastingNode(env: Record<string, string>, folder: string): Promise<string> {
  for (const place of (env["PATH"] ?? "").split(delimiter)) {
    const candidate = join(place, "node");
    if (!(await access(candidate, constants.X_OK).then(() => true, () => false))) continue;
    const { isDone, said } = await ask(candidate, ["--version"], env, folder);
    if (isDone && said === process.version) return candidate;
  }
  return process.execPath;
}
