import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	assertNoBlogSourceMaps,
	assertValidOgPng,
	stageBlogAssetsIgnore,
	stageBlogBuildId,
	stageBlogDiscoveryManifest,
	stageBlogIndexOgRoutes,
	stageBlogPrefixedStaticAssets,
	stageBlogStaticRedirects,
} from "./stage-blog-output";

const roots: string[] = [];
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "blog-stage-"));
	roots.push(root);
	return root;
}

function makeFakePng(width = 1200, height = 630): Buffer {
	const buf = Buffer.alloc(24);
	Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(buf, 0);
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	return buf;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Blog static output staging", () => {
	it("mirrors _next/static under /blog-static/_next/static and removes stale prefixed files", () => {
		const root = fixture();
		mkdirSync(join(root, "_next/static/chunks"), { recursive: true });
		writeFileSync(join(root, "_next/static/chunks/app-123.js"), "console.log('blog')");
		mkdirSync(join(root, "blog-static/_next/static/chunks"), { recursive: true });
		writeFileSync(join(root, "blog-static/_next/static/chunks/stale.js"), "old");
		stageBlogPrefixedStaticAssets(root);
		expect(readFileSync(join(root, "blog-static/_next/static/chunks/app-123.js"), "utf8"))
			.toBe("console.log('blog')");
		expect(existsSync(join(root, "blog-static/_next/static/chunks/stale.js"))).toBe(false);
	});

	it("fails the build if _next/static assets are missing or empty", () => {
		const root = fixture();
		expect(() => stageBlogPrefixedStaticAssets(root)).toThrow("no Next static assets");
		mkdirSync(join(root, "_next/static"), { recursive: true });
		expect(() => stageBlogPrefixedStaticAssets(root)).toThrow("no Next static assets");
	});

	it("stages .next/BUILD_ID into out/BUILD_ID and out/_internal/blog-build-id.js and fails if missing or empty", () => {
		const root = fixture();
		const outDir = join(root, "out");
		mkdirSync(outDir, { recursive: true });
		expect(() => stageBlogBuildId(root, outDir)).toThrow("missing .next/BUILD_ID");

		mkdirSync(join(root, ".next"), { recursive: true });
		writeFileSync(join(root, ".next/BUILD_ID"), "   \n");
		expect(() => stageBlogBuildId(root, outDir)).toThrow("BUILD_ID is empty");

		writeFileSync(join(root, ".next/BUILD_ID"), "build-2026-12-22\n");
		expect(stageBlogBuildId(root, outDir)).toBe("build-2026-12-22");
		expect(readFileSync(join(outDir, "BUILD_ID"), "utf8")).toBe("build-2026-12-22\n");
		expect(readFileSync(join(outDir, "_internal/blog-build-id.js"), "utf8")).toContain('return "build-2026-12-22"');
	});

	it("extracts and validates internal/blog-discovery into _internal/blog-discovery-manifest.js and removes out/internal/", () => {
		const outDir = fixture();
		expect(() => stageBlogDiscoveryManifest(outDir)).toThrow("missing exported internal/blog-discovery");

		mkdirSync(join(outDir, "internal"), { recursive: true });
		const payload = JSON.stringify({
			version: 1,
			posts: [{
				slug: "why-we-built-alook",
				title: "Why We Built Alook",
				date: "2026-05-15",
				author: "Gus",
				excerpt: "Origin story.",
			}],
		});
		writeFileSync(join(outDir, "internal/blog-discovery"), payload, "utf8");
		expect(stageBlogDiscoveryManifest(outDir)).toBe(1);
		expect(existsSync(join(outDir, "internal"))).toBe(false);
		expect(readFileSync(join(outDir, "_internal/blog-discovery-manifest.js"), "utf8")).toContain("why-we-built-alook");
	});

	it("discovers index opengraph-image and twitter-image dynamically and verifies against app-paths-manifest.json", () => {
		const root = fixture();
		const outDir = join(root, "out");
		mkdirSync(join(outDir, "blog"), { recursive: true });
		mkdirSync(join(root, ".next/server"), { recursive: true });
		writeFileSync(join(outDir, "blog/opengraph-image-abc123"), makeFakePng());
		writeFileSync(join(outDir, "blog/twitter-image-xyz789"), makeFakePng());
		writeFileSync(
			join(root, ".next/server/app-paths-manifest.json"),
			JSON.stringify({
				"/blog/(index)/opengraph-image-abc123/route": "app/blog/(index)/opengraph-image-abc123/route.js",
				"/blog/(index)/twitter-image-xyz789/route": "app/blog/(index)/twitter-image-xyz789/route.js",
			}),
		);

		expect(stageBlogIndexOgRoutes(root, outDir)).toEqual({
			openGraphPath: "/blog/opengraph-image-abc123",
			twitterPath: "/blog/twitter-image-xyz789",
		});
		const generated = readFileSync(join(outDir, "_internal/blog-og-routes.js"), "utf8");
		expect(generated).toContain("/blog/opengraph-image-abc123");
		expect(generated).toContain("/blog/twitter-image-xyz789");

		writeFileSync(
			join(root, ".next/server/app-paths-manifest.json"),
			JSON.stringify({
				"/blog/(index)/opengraph-image-mismatch/route": "app/blog/(index)/opengraph-image-mismatch/route.js",
				"/blog/(index)/twitter-image-xyz789/route": "app/blog/(index)/twitter-image-xyz789/route.js",
			}),
		);
		expect(() => stageBlogIndexOgRoutes(root, outDir)).toThrow("does not match compiled app-paths-manifest.json");
	});

	it("validates OG PNG signature and 1200x630 dimensions", () => {
		const root = fixture();
		const validPath = join(root, "valid");
		writeFileSync(validPath, makeFakePng(1200, 630));
		expect(() => assertValidOgPng(validPath)).not.toThrow();

		const wrongDimsPath = join(root, "wrong-dims");
		writeFileSync(wrongDimsPath, makeFakePng(800, 400));
		expect(() => assertValidOgPng(wrongDimsPath)).toThrow("800x400");

		const notPngPath = join(root, "not-png");
		writeFileSync(notPngPath, "not a png");
		expect(() => assertValidOgPng(notPngPath)).toThrow("Invalid PNG signature");
	});

	it("generates Workers Static Assets _redirects for retired blog .md mirrors and .assetsignore", () => {
		const root = fixture();
		const outDir = join(root, "out");
		mkdirSync(join(root, "src/lib/blog"), { recursive: true });
		mkdirSync(outDir, { recursive: true });
		writeFileSync(
			join(root, "src/lib/blog/redirects.json"),
			JSON.stringify([
				{ source: "/guides", destination: "/blog/prevent-coding-agents-duplicating-work", statusCode: 301 },
				{ source: "/blog/claude-code-slack-integration", destination: "/blog/connect-claude-code-and-codex-to-slack", statusCode: 301 },
			]),
		);
		expect(stageBlogStaticRedirects(root, outDir)).toBe(1);
		expect(readFileSync(join(outDir, "_redirects"), "utf8")).toBe(
			"/blog/claude-code-slack-integration.md /blog/connect-claude-code-and-codex-to-slack.md 301\n",
		);
		stageBlogAssetsIgnore(outDir);
		expect(readFileSync(join(outDir, ".assetsignore"), "utf8")).toBe("_internal/\nBUILD_ID\n");
	});

	it("rejects any .map source map file in Blog out/", () => {
		const outDir = fixture();
		mkdirSync(join(outDir, "_next/static/chunks"), { recursive: true });
		expect(() => assertNoBlogSourceMaps(outDir)).not.toThrow();
		writeFileSync(join(outDir, "_next/static/chunks/app.js.map"), "{}");
		expect(() => assertNoBlogSourceMaps(outDir)).toThrow("source maps");
	});
});
