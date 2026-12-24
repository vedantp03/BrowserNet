import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin, stop } from "esbuild";

const ENTRY = fileURLToPath(new URL("../../agent/src/main.ts", import.meta.url));

/** zod brings its messages in fifty languages, which would be almost half of the program. */
const onlyEnglish: Plugin = {
  name: "only-english",
  setup({ onLoad }) {
    onLoad({ filter: /zod\/v4\/locales\/index\.js$/ }, ({ path }) => ({ contents: 'export { default as en } from "./en.js";', resolveDir: dirname(path) }));
  },
};

/**
 * The program that people run on their own computers, as one file that needs nothing but Node. It is made when
 * somebody first asks for it, and can be read by whoever wants to know what they are about to run.
 */
export function createAgentProgram(): (origin: string) => Promise<string> {
  let program: Promise<string> | null = null;
  async function make(): Promise<string> {
    const { outputFiles } = await build({ entryPoints: [ENTRY], bundle: true, write: false, platform: "node", format: "esm", target: "node22", legalComments: "none", plugins: [onlyEnglish], logLevel: "silent" });
    // It would stay around as a program of its own.
    await stop();
    return outputFiles[0]?.text ?? "";
  }
  return async (origin) => {
    program ??= make();
    try {
      return `// BrowserNet's program for letting your own agent answer your texts. --help says what it does.\nglobalThis.BROWSERNET_URL = ${JSON.stringify(origin)};\n${await program}`;
    } catch (error) {
      program = null;
      throw error;
    }
  };
}
