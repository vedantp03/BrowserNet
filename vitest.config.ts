import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Many tests start browsers and programs of their own. With a file for every core, those starve each other
    // until limits on time are missed, and the whole run takes longer as well.
    maxWorkers: "70%",
  },
});
