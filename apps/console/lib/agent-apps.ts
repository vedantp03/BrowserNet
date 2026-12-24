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

/** What BrowserNet's own program can start for each text. */
export const PROGRAMS = "Claude Code, Codex, OpenCode or OpenClaw";

/** What the owner says to an agent that is connected and has to begin listening. */
export const TELL_AGENT = "Answer my texts on BrowserNet";

/** Gets the program for letting one's own agent answer texts, or its newest version, and starts it. */
export const answerCommand = (mcpUrl: string): string => `curl -fsSL ${new URL("agent.mjs", mcpUrl).href} -o ~/browsernet-agent.mjs && node ~/browsernet-agent.mjs`;

const base64 = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/** Whether apps that run on somebody else's servers can reach this BrowserNet. */
export const isOnInternet = (mcpUrl: string): boolean => mcpUrl.startsWith("https://");

const elsewhere = (mcpUrl: string, signIn: string): AgentApp[] => [
  {
    id: "claude",
    name: "Claude",
    hint: "On the web, your computer and your phone",
    steps: [
      { text: "Open Claude’s connectors in your browser. Choose Add, then “Add custom connector”. A free account can have one of these. On a Team or Enterprise plan, an owner of it has to add BrowserNet first.", link: { href: "https://claude.ai/customize/connectors", label: "Open Claude" } },
      { text: "Give it this address, and the name BrowserNet if it asks for one. Then choose Continue:", copy: mcpUrl },
      { text: "Leave what Claude has detected as it is, and choose Add. If it then shows Connect, choose that too." },
      { text: signIn },
      { text: "In a chat, choose the plus sign, then Connectors, and turn BrowserNet on." },
    ],
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    hint: "On the web",
    steps: [
      { text: "Open ChatGPT’s plugins in your browser. Choose the plus sign, then “Add custom MCP server”.", link: { href: "https://chatgpt.com/plugins", label: "Open ChatGPT" } },
      { text: "Name it BrowserNet, and write what it is for, such as: Shops for me. Give it this address as the server URL:", copy: mcpUrl },
      { text: "Choose OAuth to sign in, tick “I understand and want to continue”, and choose “Create as a plugin”. Then install it." },
      { text: signIn },
      { text: "Start a new chat, type @ and choose BrowserNet." },
    ],
  },
];

/** How each app is connected, in the words and commands of its own documentation. */
export function agentApps({ mcpUrl, stdio, hasAccounts }: Pick<AppInfo, "mcpUrl" | "stdio" | "hasAccounts">): AgentApp[] {
  const signIn = "Your browser opens a BrowserNet page. Choose Connect there.";
  const byText: AgentApp = {
    id: "by-text",
    name: "Your agent answers your texts",
    hint: PROGRAMS,
    steps: [
      { text: "Let your agent answer your texts. Run this in a terminal on your computer, on a Mac or Linux with Node 22 or newer:", copy: answerCommand(mcpUrl) },
      { text: signIn },
      { text: "Text what you want. Your agent answers for as long as that terminal stays open. It gets BrowserNet’s tools and nothing else." },
    ],
  };
  const apps: AgentApp[] = [
    // Where BrowserNet runs on the owner's own computer, it starts these itself.
    ...(hasAccounts ? [byText] : []),
    ...(isOnInternet(mcpUrl) ? elsewhere(mcpUrl, signIn) : []),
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
        { text: "If the app can sign in, it opens a BrowserNet page in your browser. Choose Connect there." },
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
