import createMDX from "@next/mdx";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";
import type { NextConfig } from "next";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const { createBlogMdxOptions } = createRequire(path.resolve(__dirname, "next.config.ts"))("./mdx-options.mts") as typeof import("./mdx-options.mjs");

const blogRedirectRules = JSON.parse(
	readFileSync(path.resolve(__dirname, "src/lib/blog/redirects.json"), "utf8"),
) as Array<{ source: string; destination: string; statusCode: 301 }>;
const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8"));

const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_APP_VERSION: pkg.version,
  },
	assetPrefix: "/blog-static",
	experimental: {
		turbopackFileSystemCacheForBuild: true,
	},
	images: { unoptimized: true },
	...(process.env.ALOOK_CI_SKIP_NEXT_TYPECHECK === "1" ? { typescript: { ignoreBuildErrors: true } } : {}),
	pageExtensions: ["js", "jsx", "md", "mdx", "ts", "tsx"],
	turbopack: {
		root: path.resolve(__dirname, "../../.."),
	},
	async redirects() {
		return [
			...blogRedirectRules,
			...blogRedirectRules
				.filter(({ source, destination }) => source.startsWith("/blog/") && destination.startsWith("/blog/"))
				.map(({ source, destination, statusCode }) => ({
					source: `${source}.md`,
					destination: `${destination}.md`,
					statusCode,
				})),
		];
	},
};

export default async function blogConfig() {
	const { prepareBlogImages } = createRequire(path.resolve(__dirname, "next.config.ts"))("./scripts/prepare-images.mjs");
	await prepareBlogImages(__dirname);
	const imageManifestHash = createHash("sha256")
		.update(readFileSync(path.resolve(__dirname, "src/lib/blog/image-assets.json")))
		.digest("hex")
		.slice(0, 16);
	const withMDX = createMDX({ options: createBlogMdxOptions(imageManifestHash) });
	return withMDX(nextConfig);
}

void initOpenNextCloudflareForDev({
	configPath: path.resolve(__dirname, "wrangler.toml"),
});
