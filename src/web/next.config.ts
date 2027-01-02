import type { NextConfig } from "next";
import path from "node:path";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf-8"));
const daemonPkg = JSON.parse(readFileSync(path.resolve(__dirname, "../daemon/package.json"), "utf-8"));
const buildId = process.env.ALOOK_WEB_BUILD_ID;

const isDevServer = process.env.NODE_ENV === "development";

const nextConfig: NextConfig = {
  ...(isDevServer
    ? {
        async rewrites() {
          return {
            afterFiles: [
              {
                // Keep unknown single-segment paths (e.g. /device) from matching /[locale] in `next dev`.
                source: "/:segment((?!zh-cn$|zh-tw$|ja$|ko$)[^/]+)",
                destination: "/__alook_not_found/0/404",
              },
            ],
          };
        },
      }
    : { output: "export" }),
  generateBuildId: async () => {
    if (!buildId || !/^[a-zA-Z0-9_-]+$/.test(buildId)) throw new Error("Use pnpm build:next to produce the Web build identity");
    return buildId;
  },
  experimental: {
    turbopackFileSystemCacheForDev: false,
    turbopackFileSystemCacheForBuild: true,
    turbopackChunking: {
      minChunkSize: 100_000,
      maxMergeChunkSize: 320_000,
      maxChunkCountPerGroup: 12,
      maxChunkSize: 480_000,
    },
  },
  ...(process.env.ALOOK_CI_SKIP_NEXT_TYPECHECK === "1" ? { typescript: { ignoreBuildErrors: true } } : {}),
	images: { unoptimized: true },
	env: {
		NEXT_PUBLIC_APP_VERSION: pkg.version,
		NEXT_PUBLIC_WEB_BUILD_ID: buildId ?? "development",
		NEXT_PUBLIC_LATEST_DAEMON_VERSION: daemonPkg.version,
	},
	turbopack: {
		root: path.resolve(__dirname, "../.."),
	},
};

export default nextConfig;
