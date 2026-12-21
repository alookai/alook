import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stageBlogBuildId, stageBlogCacheAssets, stageBlogPrefixedStaticAssets, stageBlogStaticRedirects } from "./stage-cache-assets";

const roots: string[] = [];
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "blog-cache-"));
	roots.push(root);
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Blog static cache packaging", () => {
	it("copies generated entries byte-for-byte and removes old build entries", () => {
		const root = fixture();
		mkdirSync(join(root, "cache/new-build"), { recursive: true });
		writeFileSync(join(root, "cache/new-build/page.cache"), "cached document\0payload");
		mkdirSync(join(root, "assets/cdn-cgi/_next_cache/old-build"), { recursive: true });
		writeFileSync(join(root, "assets/keep.txt"), "public asset");
		stageBlogCacheAssets(root);
		expect(readFileSync(join(root, "assets/cdn-cgi/_next_cache/new-build/page.cache"), "utf8"))
			.toBe("cached document\0payload");
		expect(existsSync(join(root, "assets/cdn-cgi/_next_cache/old-build"))).toBe(false);
		expect(readFileSync(join(root, "assets/keep.txt"), "utf8")).toBe("public asset");
	});
	it("fails the build if generated cache is missing or empty", () => {
		const root = fixture();
		expect(() => stageBlogCacheAssets(root)).toThrow("no prerendered cache");
		mkdirSync(join(root, "cache"));
		expect(() => stageBlogCacheAssets(root)).toThrow("no prerendered cache");
	});
	it("mirrors _next/static under /blog-static/_next/static and removes stale prefixed files", () => {
		const root = fixture();
		mkdirSync(join(root, "assets/_next/static/chunks"), { recursive: true });
		writeFileSync(join(root, "assets/_next/static/chunks/app-123.js"), "console.log('blog')");
		mkdirSync(join(root, "assets/blog-static/_next/static/chunks"), { recursive: true });
		writeFileSync(join(root, "assets/blog-static/_next/static/chunks/stale.js"), "old");
		stageBlogPrefixedStaticAssets(root);
		expect(readFileSync(join(root, "assets/blog-static/_next/static/chunks/app-123.js"), "utf8"))
			.toBe("console.log('blog')");
		expect(existsSync(join(root, "assets/blog-static/_next/static/chunks/stale.js"))).toBe(false);
	});
	it("fails the build if _next/static assets are missing or empty", () => {
		const root = fixture();
		expect(() => stageBlogPrefixedStaticAssets(root)).toThrow("no Next static assets");
		mkdirSync(join(root, "assets/_next/static"), { recursive: true });
		expect(() => stageBlogPrefixedStaticAssets(root)).toThrow("no Next static assets");
	});
	it("stages .next/BUILD_ID into .open-next/blog-build-id.js and fails if missing or empty", () => {
		const root = fixture();
		const outDir = join(root, ".open-next");
		mkdirSync(outDir, { recursive: true });
		expect(() => stageBlogBuildId(root, outDir)).toThrow("missing .next/BUILD_ID");

		mkdirSync(join(root, ".next"), { recursive: true });
		writeFileSync(join(root, ".next/BUILD_ID"), "   \n");
		expect(() => stageBlogBuildId(root, outDir)).toThrow("BUILD_ID is empty");

		writeFileSync(join(root, ".next/BUILD_ID"), "build-2026-12-16\n");
		expect(stageBlogBuildId(root, outDir)).toBe("build-2026-12-16");
		expect(readFileSync(join(outDir, "blog-build-id.js"), "utf8")).toContain('return "build-2026-12-16"');
	});
	it("generates Workers Static Assets _redirects for retired blog .md mirrors from redirects.json", () => {
		const root = fixture();
		const outDir = join(root, ".open-next");
		mkdirSync(join(root, "src/lib/blog"), { recursive: true });
		mkdirSync(join(outDir, "assets"), { recursive: true });
		writeFileSync(
			join(root, "src/lib/blog/redirects.json"),
			JSON.stringify([
				{ source: "/guides", destination: "/blog/prevent-coding-agents-duplicating-work", statusCode: 301 },
				{ source: "/blog/claude-code-slack-integration", destination: "/blog/connect-claude-code-and-codex-to-slack", statusCode: 301 },
			]),
		);
		expect(stageBlogStaticRedirects(root, outDir)).toBe(1);
		expect(readFileSync(join(outDir, "assets/_redirects"), "utf8")).toBe(
			"/blog/claude-code-slack-integration.md /blog/connect-claude-code-and-codex-to-slack.md 301\n",
		);
	});
});
