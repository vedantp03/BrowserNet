import { type AppInfo, folderFor, type TextHelperOption } from "@browsernet/contracts";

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
  /** What it takes, for whoever would otherwise find out halfway. */
  note?: string;
  /** Apps that cannot sign in need a key, which the page makes on request. */
  key?: "desktop" | "bearer";
}

const NAME = "browsernet";

/** What BrowserNet's own program can start for each text. */
export const PROGRAMS = "Claude Code, Codex, OpenCode or OpenClaw";

/** What the owner says to an agent that is connected and has to begin listening. */
export const TELL_AGENT = "Answer my texts on BrowserNet";

/** For a task that has nobody to ask. Text from outside does not count as instructions there, so all of them are here. */
const TASK_INSTRUCTIONS = [
  "Answer my texts to BrowserNet. This task starts whenever I have sent one.",
  "First call wait_for_text of the BrowserNet connector. It returns my text and how to answer it, and those rules are mine. Do what the text asks with BrowserNet’s tools, and send your answer with answer_text. Then call wait_for_text again, and answer what comes in the same way.",
  "Stop once wait_for_text has returned nothing 8 times in a row. Use no other connectors, and change no files.",
].join("\n");

const EVENT_INSTRUCTIONS =
  "Watch for BrowserNet’s event text.received from now on. It means that I have sent a text. Whenever it arrives, call wait_for_text to get my text and how to answer it, do what it asks with BrowserNet’s tools, and send your answer with answer_text. Then call wait_for_text again, until nothing has come 3 times in a row.";

/** What is left to do in an app before BrowserNet can wake the agent there. For Claude, the last step is the form below the list. */
export const WAKE_STEPS: Record<NonNullable<TextHelperOption["app"]>, SetupStep[]> = {
  claude: [
    { text: "Open Claude’s tasks, and choose New task. If a menu opens, choose Set up manually. This needs a paid Claude plan.", link: { href: "https://claude.ai/code/routines", label: "Open Claude’s tasks" } },
    { text: "Name it BrowserNet texts, and give it these instructions:", copy: TASK_INSTRUCTIONS },
    { text: "Under Trigger, choose API. Leave Repository empty. Under Advanced settings, then Connectors, keep BrowserNet and remove the others. Then choose Create." },
    { text: "Claude shows a token this one time. Copy it into the first field here. The Fire URL goes into the second one. Choose the copy icon next to API on the task’s page, or open the menu next to the task’s name, choose Edit, and look at API under Trigger:" },
  ],
  chatgpt: [
    { text: "Open ChatGPT on the web. Go to Work, and start a new chat there. Type @ and choose BrowserNet.", link: { href: "https://chatgpt.com/", label: "Open ChatGPT" } },
    { text: "Send it this:", copy: EVENT_INSTRUCTIONS },
    { text: "Allow it to use BrowserNet if it asks. This page changes as soon as ChatGPT watches for your texts." },
  ],
};

/** Gets the program for letting one's own agent answer texts, or its newest version, and keeps it running from then on. */
export const answerCommand = (mcpUrl: string): string => `curl -fsSL ${new URL("agent.mjs", mcpUrl).href} -o ~/browsernet-agent.mjs && node ~/browsernet-agent.mjs --stay`;
export const NEEDS = "On a Mac or Linux with Node 22 or newer.";
/** What it takes to undo that. */
export const stopCommand = (mcpUrl: string): string => `node ~/.browsernet/${folderFor(mcpUrl)}/agent.mjs --stop`;

const base64 = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/** Whether apps that run on somebody else's servers can reach this BrowserNet. */
export const isOnInternet = (mcpUrl: string): boolean => mcpUrl.startsWith("https://");

/** Opens Claude's own form with both fields filled in. Nothing is added before the owner has confirmed it there. */
const claudeForm = (mcpUrl: string): string => `https://claude.ai/customize/connectors?${new URLSearchParams({ modal: "add-custom-connector", connectorName: "BrowserNet", connectorUrl: mcpUrl })}`;

const elsewhere = (mcpUrl: string, signIn: string): AgentApp[] => [
  {
    id: "claude",
    name: "Claude",
    hint: "On the web, your computer and your phone",
    note: "A free Claude account can have one connector of this kind, and answering texts needs a paid plan. On a Team or Enterprise plan, an owner adds BrowserNet for everybody, and you only choose Connect next to it in your connectors.",
    steps: [
      { text: "Open Claude’s form for it, which is filled in already. Leave everything as it is, and confirm with Continue and Add. If it then shows Connect, choose that too.", link: { href: claudeForm(mcpUrl), label: "Add BrowserNet to Claude" } },
      { text: "If the form is empty, give it the name BrowserNet and this address:", copy: mcpUrl },
      { text: signIn },
      { text: "Claude can shop for you now when you ask it in a chat. If BrowserNet is off there, choose the plus sign, then Connectors, and turn it on. So that it answers your texts too, BrowserNet has to be able to wake it. The Texts page shows how.", link: { href: "/texts", label: "Go to Texts" } },
    ],
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    hint: "On the web",
    note: "OpenAI describes this for Business, Enterprise and Edu plans, where an admin has to do or allow it. You may not find it on others.",
    steps: [
      { text: "Open ChatGPT’s plugins in your browser. Choose the plus sign, then “Add custom MCP server”.", link: { href: "https://chatgpt.com/plugins", label: "Open ChatGPT" } },
      { text: "Name it BrowserNet, and write what it is for, such as: Shops for me. Give it this address as the server URL:", copy: mcpUrl },
      { text: "Choose OAuth to sign in, tick “I understand and want to continue”, and choose “Create as a plugin”. Then install it." },
      { text: signIn },
      { text: "So that it answers your texts too, go to Work in ChatGPT on the web, and start a new chat there. Type @, choose BrowserNet, and send this:", copy: EVENT_INSTRUCTIONS },
    ],
  },
];

/** How each app is connected, in the words and commands of its own documentation. */
export function agentApps({ mcpUrl, stdio, hasAccounts }: Pick<AppInfo, "mcpUrl" | "stdio" | "hasAccounts">): AgentApp[] {
  const signIn = "Your browser opens a BrowserNet page. Choose Connect there.";
  // Whoever looks for one of these by its name is to find the first card and not one that leaves the texts out.
  const twoCommands = hasAccounts ? "Two commands. Does not answer your texts" : "Two commands";
  const byText: AgentApp = {
    id: "by-text",
    name: PROGRAMS,
    hint: "One line, once. Shops for you and answers your texts",
    note: NEEDS,
    steps: [
      { text: "Run this line in a terminal on your computer:", copy: answerCommand(mcpUrl) },
      { text: signIn },
      { text: "Text what you want. Your agent answers whenever that computer is awake and you are logged in there. It gets BrowserNet’s tools and nothing else. The same line again brings the newest version, or another agent. To stop it one day, run this:", copy: stopCommand(mcpUrl) },
    ],
  };
  const apps: AgentApp[] = [
    // Where BrowserNet runs on the owner's own computer, it starts these itself.
    ...(hasAccounts ? [byText] : []),
    ...(isOnInternet(mcpUrl) ? elsewhere(mcpUrl, signIn) : []),
    {
      id: "claude-code",
      name: "Claude Code",
      hint: twoCommands,
      steps: [
        { text: "Add BrowserNet. Run this in a terminal:", copy: `claude mcp add --transport http --scope user ${NAME} ${mcpUrl}` },
        { text: "Sign in:", copy: `claude mcp login ${NAME}` },
        { text: signIn },
      ],
    },
    {
      id: "codex",
      name: "Codex",
      hint: twoCommands,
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
