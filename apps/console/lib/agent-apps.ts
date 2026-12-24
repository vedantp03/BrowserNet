import type { AppInfo } from "@browsernet/contracts";

export interface SetupStep {
  text: string;
  /** Something to copy exactly. */
  copy?: string;
  /** Opens the agent app itself. */
  link?: { href: string; label: string };
}

export interface AgentApp {
  id: string;
  name: string;
  /** One line that tells the owner what this will take. */
  hint: string;
  steps: SetupStep[];
  /** Apps that cannot sign in need a key, which the page makes on request. */
  key?: "desktop" | "bearer";
}

const NAME = "browsernet";

const base64 = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/** How each app is connected, in the words and commands of its own documentation. */
export function agentApps({ mcpUrl, stdio }: Pick<AppInfo, "mcpUrl" | "stdio">): AgentApp[] {
  const signIn = "Your browser opens a BrowserNet page. Choose Connect there.";
  const apps: AgentApp[] = [
    {
      id: "claude-code",
      name: "Claude Code",
      hint: "Two commands",
      steps: [
        { text: "Add BrowserNet. Run this in a terminal:", copy: `claude mcp add --transport http --scope user ${NAME} ${mcpUrl}` },
        { text: "Sign in:", copy: `claude mcp login ${NAME}` },
        { text: signIn },
      ],
    },
    {
      id: "codex",
      name: "Codex",
      hint: "Two commands",
      steps: [
        { text: "Add BrowserNet. Run this in a terminal:", copy: `codex mcp add ${NAME} --url ${mcpUrl}` },
        { text: "Sign in, if Codex has not already asked you to:", copy: `codex mcp login ${NAME}` },
        { text: signIn },
      ],
    },
    {
      id: "cursor",
      name: "Cursor",
      hint: "One click",
      steps: [
        {
          text: "Add BrowserNet:",
          link: { href: `cursor://anysphere.cursor-deeplink/mcp/install?name=${NAME}&config=${encodeURIComponent(base64({ url: mcpUrl }))}`, label: "Open Cursor" },
        },
        { text: "If nothing opens, add this to the file ~/.cursor/mcp.json instead:", copy: JSON.stringify({ mcpServers: { [NAME]: { url: mcpUrl } } }, null, 2) },
        { text: `Sign in from Cursor’s MCP settings. ${signIn}` },
      ],
    },
    {
      id: "vscode",
      name: "VS Code",
      hint: "One click",
      steps: [
        { text: "Add BrowserNet:", link: { href: `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: NAME, type: "http", url: mcpUrl }))}`, label: "Open VS Code" } },
        { text: "If nothing opens, run “MCP: Add Server” from the command palette, choose HTTP, and give it this address:", copy: mcpUrl },
        { text: signIn },
      ],
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      hint: "A key and a settings file",
      steps: [{ text: "In Claude Desktop, open Settings, then Developer, then Edit Config. Make a key here, and put the text it gives you into that file. Then restart Claude Desktop." }],
      key: "desktop",
    },
    {
      id: "other",
      name: "Another app",
      hint: "Anything that supports MCP",
      steps: [
        { text: "Give the app this address, and choose “Streamable HTTP” if it asks for a type:", copy: mcpUrl },
        { text: `If the app can sign in, it opens your browser. ${signIn}` },
        { text: "If it cannot, make a key and send it as a bearer token." },
      ],
      key: "bearer",
    },
  ];
  // It starts a program of BrowserNet's, which only the computer that BrowserNet runs on has.
  return stdio === null ? apps.filter(({ key }) => key !== "desktop") : apps;
}

/** What goes into Claude Desktop's settings file. */
export function desktopConfig({ command, args, env, keyVariable }: NonNullable<AppInfo["stdio"]>, key: string): string {
  return JSON.stringify({ mcpServers: { [NAME]: { command, args, env: { ...env, [keyVariable]: key } } } }, null, 2);
}
