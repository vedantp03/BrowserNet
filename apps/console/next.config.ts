import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["@browsernet/contracts"],
  turbopack: { root: fileURLToPath(new URL("../..", import.meta.url)) },
  poweredByHeader: false,
  reactStrictMode: true,
  // Not used, and it would otherwise work on pictures for anybody who asks.
  images: { unoptimized: true },
  // `next dev` would otherwise write its own block into the repo's AGENTS.md.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default config;
