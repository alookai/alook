import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageBlogMarkdownMirrors } from "./generate-markdown-mirrors";

export function stageBlogCacheAssets(outputDir: string): void {
	const source = resolve(outputDir, "cache");
	if (!existsSync(source) || readdirSync(source).length === 0) {
		throw new Error("Blog build has no prerendered cache to stage");
	}
	const destination = resolve(outputDir, "assets/cdn-cgi/_next_cache");
	rmSync(destination, { recursive: true, force: true });
	cpSync(source, destination, { recursive: true });
}

export function stageBlogPrefixedStaticAssets(outputDir: string): void {
	const source = resolve(outputDir, "assets/_next/static");
	if (!existsSync(source) || readdirSync(source).length === 0) {
		throw new Error("Blog build has no Next static assets to stage");
	}
	const destination = resolve(outputDir, "assets/blog-static/_next/static");
	rmSync(destination, { recursive: true, force: true });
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
	writeFileSync(
		resolve(outputDir, "blog-build-id.js"),
		`export function getBlogBuildId() {\n\treturn ${JSON.stringify(buildId)};\n}\n`,
		"utf8",
	);
	return buildId;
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
	writeFileSync(resolve(outputDir, "assets/_redirects"), lines.length ? `${lines.join("\n")}\n` : "", "utf8");
	return lines.length;
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
	const blogDir = resolve(dirname(scriptPath), "..");
	const outputDir = resolve(blogDir, ".open-next");
	stageBlogCacheAssets(outputDir);
	stageBlogPrefixedStaticAssets(outputDir);
	const buildId = stageBlogBuildId(blogDir, outputDir);
	const mirrorCount = stageBlogMarkdownMirrors(blogDir, outputDir);
	const redirectCount = stageBlogStaticRedirects(blogDir, outputDir);
	console.log(`Staged Blog prerendered cache, prefixed static assets, build ID (${buildId}), ${mirrorCount} Markdown mirrors, and ${redirectCount} static Markdown redirects for Workers Static Assets.`);
}
