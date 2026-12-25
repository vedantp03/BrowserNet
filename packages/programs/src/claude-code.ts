import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { SHOPPING_TOOLS, TEXT_TOOLS } from "@browsernet/contracts";
import { createSecretFile } from "@browsernet/contracts/secret-file";
import { z } from "zod";
import { parseJson, parseSettings } from "./json.ts";
import { type Adapter, saidInstead } from "./program.ts";

const CHECK_TIMEOUT_MS = 15_000;
const AnswerSchema = z.object({ is_error: z.boolean(), result: z.string().optional().catch(undefined) });
const AuthSchema = z.object({ loggedIn: z.boolean() });

const NOT_SIGNED_IN = "Claude Code is not signed in. Open a terminal, run: claude, sign in, and try again.";
/** Variables that say how it signs in, and where its AI is. */
const SIGN_IN = /^(?:ANTHROPIC_|AWS_|AZURE_|GOOGLE_|GCLOUD_|CLOUD_ML_|VERTEX_|HTTPS?_PROXY$|NO_PROXY$|NODE_EXTRA_CA_CERTS$|CLAUDE_CODE_(?:OAUTH_TOKEN|USE_|SKIP_\w+_AUTH|CLIENT_))/i;
/** The part of the owner's settings that is about that. The rest could bring hooks and permissions along. */
const TheirsSchema = z.object({
  apiKeyHelper: z.string().optional(),
  awsAuthRefresh: z.string().optional(),
  awsCredentialExport: z.string().optional(),
  model: z.string().optional(),
  env: z.record(z.string(), z.string()).default({}).transform((all) => Object.fromEntries(Object.entries(all).filter(([name]) => SIGN_IN.test(name)))),
});
async function theirSettings(env: NodeJS.ProcessEnv): Promise<z.infer<typeof TheirsSchema>> {
  const path = join(env["CLAUDE_CONFIG_DIR"] ?? join(env["HOME"] ?? homedir(), ".claude"), "settings.json");
  return parseSettings(TheirsSchema, await readFile(path, "utf8").catch(() => "")) ?? { env: {} };
}
/** Also in a store's title, which BrowserNet passes on with a text. This one looks the same and means nothing to it. */
const withoutMentions = (text: string): string => text.replaceAll("@", "\uFF20");
const named = (tools: readonly string[]): string => tools.map((tool) => `mcp__browsernet__${tool}`).join(",");

export const claudeCode: Adapter = {
  name: "Claude Code",
  command: "claude",
  site: "claude.com/claude-code",
  // The rest are marks of a Claude Code that this may itself have been started from.
  variables: { all: /^CLAUDE/, kept: /^CLAUDE_CONFIG_DIR$|^CLAUDE_CODE_(?:OAUTH_TOKEN|USE_|SKIP_\w+_AUTH|CLIENT_)/ },

  async problem(run) {
    const { stdout } = await run(["auth", "status"], { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    return parseJson(AuthSchema, stdout)?.loggedIn === true ? null : NOT_SIGNED_IN;
  },

  async ask({ turn, connection, session, folder, home, run, env, signal }) {
    const { model: theirModel, ...signIn } = await theirSettings(env);
    const { ANTHROPIC_BASE_URL: elsewhere, ANTHROPIC_MODEL: model = theirModel } = { ...env, ...signIn.env };
    // Not on the command line, where every program on this computer could read the keys.
    const [configPath, settingsPath] = [join(home, "claude-code-mcp.json"), join(home, "claude-code-settings.json")];
    // Without any tool it still puts a file into the conversation when a text names one after an at sign, unless reading is denied.
    await createSecretFile(settingsPath).save({ ...signIn, permissions: { deny: ["Read"] } });
    await createSecretFile(configPath).save({ mcpServers: connection === null ? {} : { browsernet: { type: "http", url: connection.mcpUrl, headers: { Authorization: `Bearer ${connection.key}` } } } });
    const id = session ?? randomUUID();
    const { stdout } = await run(
      [
        "--print",
        "--output-format", "json",
        // Somebody else's service may know no other model than the one that they have set.
        "--model", (elsewhere === undefined ? undefined : model) ?? "sonnet",
        "--effort", "low",
        "--tools", "",
        "--strict-mcp-config",
        "--mcp-config", configPath,
        "--allowedTools", named(SHOPPING_TOOLS),
        "--disallowedTools", named(TEXT_TOOLS),
        "--setting-sources", "",
        "--settings", settingsPath,
        "--disable-slash-commands",
        "--no-chrome",
        "--system-prompt", turn.instructions,
        session === null ? "--session-id" : "--resume", id,
      ],
      // It would try for minutes, and the owner waits.
      { cwd: folder, env: { CLAUDE_CODE_DISABLE_ATTACHMENTS: "1", CLAUDE_CODE_MAX_RETRIES: "5" }, input: withoutMentions(turn.text), signal },
    );
    const answer = parseJson(AnswerSchema, stdout);
    if (answer?.result === undefined) return null;
    if (answer.is_error) throw saidInstead(answer.result);
    return { text: answer.result, session: id };
  },
};
