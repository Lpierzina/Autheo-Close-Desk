import type { NextConfig } from "next";

const staticBuildId = process.env.CLOSE_DESK_STATIC_BUILD_ID;
const nextConfig: NextConfig = {
  // Next emits only static files in out/. The separate Node service serves those files
  // and handles account/billing requests; reconciliation data stays in the browser.
  output: "export",
  ...(staticBuildId ? { generateBuildId: async () => staticBuildId } : {}),
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: true,
  // Keeps `next dev` from writing an AGENTS.md into the repository.
  agentRules: false,
  devIndicators: false,
};

export default nextConfig;
