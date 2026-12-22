import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseBlogDiscoveryManifest } from "../../src/lib/blog-discovery-manifest";
import { stageBlogMarkdownMirrors } from "./generate-markdown-mirrors";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function assertValidOgPng(filePath: string, expectedWidth = 1200, expectedHeight = 630): void {
	if (!existsSync(filePath)) {
		throw new Error(`Missing pregenerated OG PNG: ${filePath}`);
	}
	const bytes = readFileSync(filePath);
	if (bytes.byteLength < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
		throw new Error(`Invalid PNG signature for ${filePath}`);
	}
	if (bytes.subarray(12, 16).toString("ascii") !== "IHDR") {
		throw new Error(`Missing PNG IHDR header for ${filePath}`);
	}
	const width = bytes.readUInt32BE(16);
	const height = bytes.readUInt32BE(20);
	if (width !== expectedWidth || height !== expectedHeight) {
		throw new Error(`Unexpected OG PNG dimensions for ${filePath}: ${width}x${height} (expected ${expectedWidth}x${expectedHeight})`);
	}
}

export function stageBlogPrefixedStaticAssets(outputDir: string): void {
	const source = resolve(outputDir, "_next/static");
	if (!existsSync(source) || readdirSync(source).length === 0) {
		throw new Error("Blog build has no Next static assets to stage");
	}
	const destination = resolve(outputDir, "blog-static/_next/static");
	rmSync(destination, { recursive: true, force: true });
	mkdirSync(dirname(destination), { recursive: true });
	cpSync(source, destination, { recursive: true });
}

export function stageBlogBuildId(blogDir: string, outputDir: string): string {
	const buildIdPath = resolve(blogDir, ".next/BUILD_ID");
	if (!existsSync(buildIdPath)) {
		throw new Error("Blog build is missing .next/BUILD_ID");
	}
	const buildId = readFileSync(buildIdPath, "utf8").trim();
	if (!buildId) {
		throw new Error("Blog build .next/BUILD_ID is empty");
	}
	const internalDir = resolve(outputDir, "_internal");
	mkdirSync(internalDir, { recursive: true });
	writeFileSync(resolve(outputDir, "BUILD_ID"), `${buildId}\n`, "utf8");
	writeFileSync(
		resolve(internalDir, "blog-build-id.js"),
		`export function getBlogBuildId() {\n\treturn ${JSON.stringify(buildId)};\n}\n`,
		"utf8",
	);
	return buildId;
}

export function stageBlogDiscoveryManifest(outputDir: string): number {
	const manifestPath = resolve(outputDir, "internal/blog-discovery");
	if (!existsSync(manifestPath)) {
		throw new Error("Blog build is missing exported internal/blog-discovery");
	}
	const serialized = readFileSync(manifestPath, "utf8");
	const manifest = parseBlogDiscoveryManifest(JSON.parse(serialized), serialized);
	const internalDir = resolve(outputDir, "_internal");
	mkdirSync(internalDir, { recursive: true });
	writeFileSync(
		resolve(internalDir, "blog-discovery-manifest.js"),
		`const serialized = ${JSON.stringify(serialized)};\nexport function getBlogDiscoveryManifestJson() {\n\treturn serialized;\n}\n`,
		"utf8",
	);
	rmSync(resolve(outputDir, "internal"), { recursive: true, force: true });
	return manifest.posts.length;
}

function discoverSingleMetadataImage(blogAssetsDir: string, prefix: "opengraph-image" | "twitter-image"): string {
	const matches = readdirSync(blogAssetsDir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && (entry.name === prefix || entry.name.startsWith(`${prefix}-`)))
		.map((entry) => entry.name)
		.sort();
	if (matches.length !== 1) {
		throw new Error(`Expected exactly one ${prefix} asset in ${blogAssetsDir}, found: ${matches.join(", ") || "none"}`);
	}
	const filename = matches[0];
	assertValidOgPng(resolve(blogAssetsDir, filename));
	return `/blog/${filename}`;
}

export function stageBlogIndexOgRoutes(blogDir: string, outputDir: string): { openGraphPath: string; twitterPath: string } {
	const blogAssetsDir = resolve(outputDir, "blog");
	const appPathsManifestPath = resolve(blogDir, ".next/server/app-paths-manifest.json");
	if (!existsSync(blogAssetsDir)) {
		throw new Error("Blog build is missing exported blog assets directory");
	}
	const openGraphPath = discoverSingleMetadataImage(blogAssetsDir, "opengraph-image");
	const twitterPath = discoverSingleMetadataImage(blogAssetsDir, "twitter-image");

	if (existsSync(appPathsManifestPath)) {
		const appPaths = Object.keys(
			JSON.parse(readFileSync(appPathsManifestPath, "utf8")) as Record<string, string>,
		);
		const ogFile = openGraphPath.slice("/blog/".length);
		const twitterFile = twitterPath.slice("/blog/".length);
		if (!appPaths.some((route) => route.endsWith(`/${ogFile}/route`))) {
			throw new Error(`Emitted OG asset ${openGraphPath} does not match compiled app-paths-manifest.json`);
		}
		if (!appPaths.some((route) => route.endsWith(`/${twitterFile}/route`))) {
			throw new Error(`Emitted Twitter asset ${twitterPath} does not match compiled app-paths-manifest.json`);
		}
	}

	const internalDir = resolve(outputDir, "_internal");
	mkdirSync(internalDir, { recursive: true });
	writeFileSync(
		resolve(internalDir, "blog-og-routes.js"),
		`const routes = Object.freeze(${JSON.stringify({ openGraphPath, twitterPath })});\nexport function getBlogIndexOgRoutes() {\n\treturn routes;\n}\n`,
		"utf8",
	);
	return { openGraphPath, twitterPath };
}

export function stageBlogStaticRedirects(blogDir: string, outputDir: string): number {
	const redirectsPath = resolve(blogDir, "src/lib/blog/redirects.json");
	if (!existsSync(redirectsPath)) {
		throw new Error("Blog build is missing src/lib/blog/redirects.json");
	}
	const rules = JSON.parse(readFileSync(redirectsPath, "utf8")) as Array<{
		source: string;
		destination: string;
		statusCode: number;
	}>;
	const lines = rules
		.filter(({ source, destination }) => source.startsWith("/blog/") && destination.startsWith("/blog/"))
		.map(({ source, destination, statusCode }) => `${source}.md ${destination}.md ${statusCode}`);
	writeFileSync(resolve(outputDir, "_redirects"), lines.length ? `${lines.join("\n")}\n` : "", "utf8");
	return lines.length;
}

export function stageBlogAssetsIgnore(outputDir: string): void {
	writeFileSync(resolve(outputDir, ".assetsignore"), "_internal/\nBUILD_ID\n", "utf8");
}

export function assertNoBlogSourceMaps(outputDir: string): void {
	if (!existsSync(outputDir)) return;
	const found: string[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = resolve(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name.endsWith(".map")) found.push(relative(outputDir, full));
		}
	};
	walk(outputDir);
	if (found.length > 0) {
		throw new Error(`Blog static export must not contain source maps: ${found.join(", ")}`);
	}
}

export function stageBlogStaticOutput(blogDir: string, outputDir = resolve(blogDir, "out")): {
	buildId: string;
	postCount: number;
	mirrorCount: number;
	redirectCount: number;
	ogRoutes: { openGraphPath: string; twitterPath: string };
} {
	stageBlogPrefixedStaticAssets(outputDir);
	const buildId = stageBlogBuildId(blogDir, outputDir);
	const postCount = stageBlogDiscoveryManifest(outputDir);
	const ogRoutes = stageBlogIndexOgRoutes(blogDir, outputDir);
	const mirrorCount = stageBlogMarkdownMirrors(blogDir, outputDir);
	const redirectCount = stageBlogStaticRedirects(blogDir, outputDir);
	stageBlogAssetsIgnore(outputDir);
	assertNoBlogSourceMaps(outputDir);
	return { buildId, postCount, mirrorCount, redirectCount, ogRoutes };
}

const scriptPath = fileURLToPath(import.meta.url);
/* istanbul ignore if */
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
	const blogDir = resolve(dirname(scriptPath), "..");
	const result = stageBlogStaticOutput(blogDir);
	console.log(
		`Staged Blog static output: build ID (${result.buildId}), ${result.postCount} discovery posts, ${result.mirrorCount} Markdown mirrors, ${result.redirectCount} Markdown redirects, and index OG routes (${result.ogRoutes.openGraphPath}, ${result.ogRoutes.twitterPath}).`,
	);
}
