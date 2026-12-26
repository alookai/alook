import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	assetsFetch: vi.fn(),
	buildId: "build-v1",
	discoveryManifestJson: JSON.stringify({ version: 1, posts: [] }),
	ogRoutes: {
		openGraphPath: "/blog/opengraph-image-dynhash",
		twitterPath: "/blog/twitter-image-dynhash",
	},
}));

vi.mock("cloudflare:workers", () => ({
	WorkerEntrypoint: class<Env> {
		protected ctx: ExecutionContext;
		protected env: Env;

		constructor(ctx: ExecutionContext, env: Env) {
			this.ctx = ctx;
			this.env = env;
		}
	},
}));

vi.mock("#blog-build-id", () => ({
	getBlogBuildId: () => mocks.buildId,
}));

vi.mock("#blog-discovery-manifest", () => ({
	getBlogDiscoveryManifestJson: () => mocks.discoveryManifestJson,
}));

vi.mock("#blog-og-routes", () => ({
	getBlogIndexOgRoutes: () => mocks.ogRoutes,
}));

import BlogWorker from "./custom-worker";

const EXPECTED_SECURITY_HEADERS: Record<string, string> = {
	"Strict-Transport-Security": "max-age=31536000",
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "SAMEORIGIN",
	"Content-Security-Policy": "frame-ancestors 'self'",
	"Referrer-Policy": "strict-origin-when-cross-origin",
	"Cross-Origin-Opener-Policy": "same-origin-allow-popups",
	"Permissions-Policy": "camera=(), geolocation=(), payment=(), usb=()",
};

const EXPECTED_PUBLIC_HTML_CACHE_CONTROL = "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400";

function expectAllSecurityHeaders(response: Response): void {
	for (const [name, value] of Object.entries(EXPECTED_SECURITY_HEADERS)) {
		expect(response.headers.get(name), `missing/mismatched ${name}`).toBe(value);
	}
}

function createStaticHtmlResponse(body = "<html><body>blog-html</body></html>", extraHeaders: Record<string, string> = {}): Response {
	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "public, max-age=0, must-revalidate",
			...extraHeaders,
		},
	});
}

interface StoredCacheEntry {
	body: Uint8Array;
	status: number;
	statusText: string;
	headers: [string, string][];
}

function createFakeCloudflareDefaultCache() {
	const store = new Map<string, StoredCacheEntry>();
	const match = vi.fn(async (request: Request | string): Promise<Response | undefined> => {
		const req = typeof request === "string" ? new Request(request) : request;
		if (req.method !== "GET" && req.method !== "HEAD") return undefined;
		const entry = store.get(req.url);
		if (!entry) return undefined;
		return new Response(entry.body.slice(), {
			status: entry.status,
			statusText: entry.statusText,
			headers: new Headers(entry.headers),
		});
	});
	const put = vi.fn(async (request: Request | string, response: Response): Promise<void> => {
		const req = typeof request === "string" ? new Request(request) : request;
		if (req.method !== "GET") {
			throw new TypeError("Cannot cache response to non-GET request");
		}
		const vary = response.headers.get("Vary");
		if (vary) {
			const tokens = vary.split(",").map((token) => token.trim().toLowerCase()).filter(Boolean);
			if (tokens.some((token) => token !== "accept-encoding")) {
				return;
			}
		}
		const body = new Uint8Array(await response.arrayBuffer());
		store.set(req.url, {
			body,
			status: response.status,
			statusText: response.statusText,
			headers: [...response.headers.entries()],
		});
	});
	return { store, match, put };
}

function parseHeadersForPath(content: string, pathname: string, headerName: string): string[] {
	let matches = false;
	const values: string[] = [];
	const prefix = `${headerName.toLowerCase()}:`;
	for (const line of content.split("\n")) {
		if (line.startsWith("/")) {
			const pattern = line
				.trim()
				.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
				.replace(/:[^/]+/g, "[^/]+")
				.replace(/\*/g, ".*");
			matches = new RegExp(`^${pattern}$`).test(pathname);
		} else if (matches && line.trim().toLowerCase().startsWith(prefix)) {
			values.push(line.trim().slice(prefix.length).trim());
		}
	}
	return values;
}

describe("Blog Worker entrypoint", () => {
	let worker: BlogWorker;
	let fakeCache: ReturnType<typeof createFakeCloudflareDefaultCache>;
	let waitUntilPromises: Promise<unknown>[];
	let waitUntil: ReturnType<typeof vi.fn>;

	async function flushWaitUntil(): Promise<void> {
		await Promise.all(waitUntilPromises.splice(0));
	}

	beforeEach(() => {
		mocks.buildId = "build-v1";
		mocks.discoveryManifestJson = JSON.stringify({ version: 1, posts: [] });
		mocks.assetsFetch.mockReset();
		mocks.assetsFetch.mockImplementation(async (request: Request) => {
			const pathname = new URL(request.url).pathname;
			if (pathname === "/404.html") {
				return new Response("<html><body>404 page</body></html>", {
					status: 200,
					headers: { "Content-Type": "text/html; charset=utf-8" },
				});
			}
			if (pathname.endsWith(".html")) {
				return createStaticHtmlResponse();
			}
			if (pathname === "/blog/feed.xml") {
				return new Response("<rss />", {
					status: 200,
					headers: { "Content-Type": "application/xml" },
				});
			}
			if (
				pathname.startsWith("/og/blog/")
				|| pathname === mocks.ogRoutes.openGraphPath
				|| pathname === mocks.ogRoutes.twitterPath
			) {
				return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 });
			}
			return new Response("Not Found", { status: 404 });
		});
		fakeCache = createFakeCloudflareDefaultCache();
		vi.stubGlobal("caches", { default: fakeCache });
		waitUntilPromises = [];
		waitUntil = vi.fn((promise: Promise<unknown>) => {
			waitUntilPromises.push(Promise.resolve(promise));
		});
		worker = new BlogWorker(
			{ waitUntil } as unknown as ExecutionContext,
			{ ASSETS: { fetch: mocks.assetsFetch } as unknown as Fetcher },
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it.each([
		"/blog",
		"/blog/introducing-alook",
		"/tutorials",
		"/tutorials/codex-and-claude-code",
		"/usecases",
		"/usecases/ask-teammates-seo-bot",
	])("caches public HTML GET for %s on MISS and serves HIT with 0 ASSETS calls", async (pathname) => {
		const url = `https://alook.ai${pathname}`;
		const first = await worker.fetch(new Request(url));
		await flushWaitUntil();

		expect(first.status).toBe(200);
		expect(await first.text()).toBe("<html><body>blog-html</body></html>");
		expect(first.headers.get("Cache-Control")).toBe(EXPECTED_PUBLIC_HTML_CACHE_CONTROL);
		expect(first.headers.get("Vary")).toBe("Accept-Encoding");
		expect(first.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expectAllSecurityHeaders(first);
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(1);
		expect(new URL((mocks.assetsFetch.mock.calls[0]?.[0] as Request).url).pathname).toBe(`${pathname}.html`);
		expect(waitUntil).toHaveBeenCalledTimes(1);
		expect(fakeCache.put).toHaveBeenCalledTimes(1);
		const expectedCacheKey = `${url}?__alook_blog_build=build-v1`;
		expect(fakeCache.store.has(expectedCacheKey)).toBe(true);
		const storedHeaders = new Headers(fakeCache.store.get(expectedCacheKey)!.headers);
		expect(storedHeaders.get("X-Blog-Edge-Cache")).toBeNull();
		expect(storedHeaders.get("Vary")).toBe("Accept-Encoding");
		expect(storedHeaders.get("Cache-Control")).toBe(EXPECTED_PUBLIC_HTML_CACHE_CONTROL);

		const second = await worker.fetch(new Request(url));
		expect(second.status).toBe(200);
		expect(await second.text()).toBe("<html><body>blog-html</body></html>");
		expect(second.headers.get("Cache-Control")).toBe(EXPECTED_PUBLIC_HTML_CACHE_CONTROL);
		expect(second.headers.get("Vary")).toBe("Accept-Encoding");
		expect(second.headers.get("X-Blog-Edge-Cache")).toBe("HIT");
		expectAllSecurityHeaders(second);
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(1);
	});

	it.each([
		["/blog/", "/blog"],
		["/blog/introducing-alook/?utm_source=x", "/blog/introducing-alook?utm_source=x"],
		["/tutorials/", "/tutorials"],
		["/tutorials/codex-and-claude-code/", "/tutorials/codex-and-claude-code"],
		["/usecases/", "/usecases"],
		["/usecases/ask-teammates-seo-bot/", "/usecases/ask-teammates-seo-bot"],
	])("returns 308 Permanent Redirect for trailing-slash HTML route %s -> %s", async (input, expectedLocation) => {
		for (const method of ["GET", "HEAD"]) {
			const response = await worker.fetch(new Request(`https://alook.ai${input}`, { method }));
			expect(response.status).toBe(308);
			expect(response.headers.get("Location")).toBe(expectedLocation);
			expect(response.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
			expect(await response.text()).toBe("");
			expectAllSecurityHeaders(response);
		}
		expect(mocks.assetsFetch).not.toHaveBeenCalled();
	});

	it("returns 301 Permanent Redirect for redirects.json entries (including trailing-slash, query, and .md mirrors) before 308", async () => {
		const cases = [
			["/guides", "/blog/prevent-coding-agents-duplicating-work"],
			["/guides/", "/blog/prevent-coding-agents-duplicating-work"],
			["/guides/?ref=nav", "/blog/prevent-coding-agents-duplicating-work?ref=nav"],
			["/blog/ai-agent-team", "/blog/personal-ai-company"],
			["/blog/ai-agent-team/", "/blog/personal-ai-company"],
			["/blog/ai-agent-team.md", "/blog/personal-ai-company.md"],
			["/blog/claude-code-slack-integration", "/blog/connect-claude-code-and-codex-to-slack"],
		] as const;

		for (const [source, destination] of cases) {
			for (const method of ["GET", "HEAD"]) {
				const response = await worker.fetch(new Request(`https://alook.ai${source}`, { method }));
				expect(response.status, `${method} ${source}`).toBe(301);
				expect(response.headers.get("Location")).toBe(destination);
				expect(response.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
				expect(await response.text()).toBe("");
				expectAllSecurityHeaders(response);
			}
		}
		expect(mocks.assetsFetch).not.toHaveBeenCalled();
	});

	it("rejects non-GET/HEAD methods with 405 Method Not Allowed and Allow header", async () => {
		for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
			const response = await worker.fetch(new Request("https://alook.ai/blog", { method }));
			expect(response.status).toBe(405);
			expect(response.headers.get("Allow")).toBe("GET, HEAD");
			expect(response.headers.get("Cache-Control")).toBe("no-store");
			expect(response.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
			expectAllSecurityHeaders(response);
		}
		expect(mocks.assetsFetch).not.toHaveBeenCalled();
	});

	it("serves HEAD HIT with empty body after GET and never pollutes caches.default on HEAD MISS", async () => {
		const coldUrl = "https://alook.ai/blog/cold-head-article";
		const headMiss = await worker.fetch(new Request(coldUrl, { method: "HEAD" }));
		await flushWaitUntil();

		expect(headMiss.status).toBe(200);
		expect(await headMiss.text()).toBe("");
		expect(headMiss.headers.get("Cache-Control")).toBe(EXPECTED_PUBLIC_HTML_CACHE_CONTROL);
		expect(headMiss.headers.get("Vary")).toBe("Accept-Encoding");
		expect(headMiss.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expectAllSecurityHeaders(headMiss);
		expect(fakeCache.put).not.toHaveBeenCalled();

		const getAfterHead = await worker.fetch(new Request(coldUrl, { method: "GET" }));
		await flushWaitUntil();
		expect(await getAfterHead.text()).toBe("<html><body>blog-html</body></html>");
		expect(getAfterHead.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(2);
		expect(fakeCache.put).toHaveBeenCalledTimes(1);

		const headHit = await worker.fetch(new Request(coldUrl, { method: "HEAD" }));
		expect(headHit.status).toBe(200);
		expect(await headHit.text()).toBe("");
		expect(headHit.headers.get("Cache-Control")).toBe(EXPECTED_PUBLIC_HTML_CACHE_CONTROL);
		expect(headHit.headers.get("Vary")).toBe("Accept-Encoding");
		expect(headHit.headers.get("X-Blog-Edge-Cache")).toBe("HIT");
		expectAllSecurityHeaders(headHit);
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(2);
	});

	it.each([
		{ label: "RSC header", url: "https://alook.ai/blog", init: { headers: { RSC: "1" } } },
		{ label: "Next-Router-State-Tree header", url: "https://alook.ai/blog", init: { headers: { "Next-Router-State-Tree": "%5B%5D" } } },
		{ label: "Next-Router-Prefetch header", url: "https://alook.ai/blog", init: { headers: { "Next-Router-Prefetch": "1" } } },
		{ label: "Next-Router-Segment-Prefetch header", url: "https://alook.ai/blog", init: { headers: { "Next-Router-Segment-Prefetch": "/_tree" } } },
		{ label: "Next-Url header", url: "https://alook.ai/blog", init: { headers: { "Next-Url": "/blog" } } },
		{ label: "_rsc query param", url: "https://alook.ai/blog?_rsc=abc123", init: {} },
		{ label: "Accept text/x-component", url: "https://alook.ai/blog", init: { headers: { Accept: "text/x-component" } } },
		{ label: "Cookie header", url: "https://alook.ai/blog", init: { headers: { Cookie: "session=1" } } },
		{ label: "Authorization header", url: "https://alook.ai/blog", init: { headers: { Authorization: "Bearer secret" } } },
		{ label: "preview query param", url: "https://alook.ai/blog?preview=1", init: {} },
		{ label: "draft query param", url: "https://alook.ai/blog?draft=1", init: {} },
	])("strictly bypasses caches.default for $label while preserving all security headers", async ({ url, init }) => {
		const response = await worker.fetch(new Request(url, init as RequestInit));
		await flushWaitUntil();

		expect(response.status).toBe(200);
		expect(response.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
		expectAllSecurityHeaders(response);
		expect(fakeCache.match).not.toHaveBeenCalled();
		expect(fakeCache.put).not.toHaveBeenCalled();
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(1);
	});

	it.each([
		{
			label: "Set-Cookie response",
			makeResponse: () => createStaticHtmlResponse("<html>private</html>", { "Set-Cookie": "sid=abc; HttpOnly" }),
		},
		{
			label: "Cache-Control private, no-store",
			makeResponse: () => createStaticHtmlResponse("<html>private</html>", { "Cache-Control": "private, no-store" }),
		},
		{
			label: "Cache-Control no-cache",
			makeResponse: () => createStaticHtmlResponse("<html>nocache</html>", { "Cache-Control": "no-cache" }),
		},
		{
			label: "Vary *",
			makeResponse: () => createStaticHtmlResponse("<html>vary-star</html>", { Vary: "*" }),
		},
		{
			label: "Vary Cookie",
			makeResponse: () => createStaticHtmlResponse("<html>vary-cookie</html>", { Vary: "Cookie, Accept-Encoding" }),
		},
		{
			label: "Content-Encoding pre-compressed response",
			makeResponse: () => createStaticHtmlResponse("<html>compressed</html>", { "Content-Encoding": "br" }),
		},
		{
			label: "non-HTML application/json",
			makeResponse: () => new Response('{"ok":true}', { status: 200, headers: { "Content-Type": "application/json" } }),
		},
	])("never caches $label in caches.default while attaching all security headers", async ({ makeResponse }) => {
		const upstream = makeResponse();
		const expectedStatus = upstream.status;
		const expectedCacheControl = upstream.headers.get("Cache-Control");
		mocks.assetsFetch.mockResolvedValueOnce(upstream);

		const response = await worker.fetch(new Request("https://alook.ai/blog/uncacheable"));
		await flushWaitUntil();

		expect(response.status).toBe(expectedStatus);
		expect(response.headers.get("Cache-Control")).toBe(expectedCacheControl);
		expect(response.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
		expectAllSecurityHeaders(response);
		expect(fakeCache.put).not.toHaveBeenCalled();
	});

	it("serves 404.html with 404 status, noindex, and no-store on missing HTML routes and cancels stream on HEAD", async () => {
		mocks.assetsFetch.mockImplementationOnce(async () => new Response("missing", { status: 404 }));
		const getRes = await worker.fetch(new Request("https://alook.ai/blog/no-such-article"));
		expect(getRes.status).toBe(404);
		expect(await getRes.text()).toBe("<html><body>404 page</body></html>");
		expect(getRes.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
		expect(getRes.headers.get("X-Robots-Tag")).toBe("noindex");
		expect(getRes.headers.get("Cache-Control")).toBe("no-store");
		expect(getRes.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
		expectAllSecurityHeaders(getRes);
		expect(fakeCache.put).not.toHaveBeenCalled();

		const notFoundUpstream = new Response("<html><body>404 page</body></html>", {
			status: 200,
			headers: { "Content-Type": "text/html; charset=utf-8" },
		});
		const cancelSpy = vi.spyOn(notFoundUpstream.body!, "cancel");
		mocks.assetsFetch
			.mockResolvedValueOnce(new Response("missing", { status: 404 }))
			.mockResolvedValueOnce(notFoundUpstream);
		const headRes = await worker.fetch(new Request("https://alook.ai/blog/no-such-article", { method: "HEAD" }));
		expect(headRes.status).toBe(404);
		expect(await headRes.text()).toBe("");
		expect(cancelSpy).toHaveBeenCalledTimes(1);
		expectAllSecurityHeaders(headRes);
	});

	it("falls back gracefully to ASSETS without 500 when caches.default throws on match or put", async () => {
		fakeCache.match.mockRejectedValueOnce(new Error("cache match failure"));
		fakeCache.put.mockRejectedValueOnce(new Error("cache put failure"));

		const first = await worker.fetch(new Request("https://alook.ai/blog/resilient"));
		await flushWaitUntil();
		expect(first.status).toBe(200);
		expect(await first.text()).toBe("<html><body>blog-html</body></html>");
		expect(first.headers.get("Cache-Control")).toBe(EXPECTED_PUBLIC_HTML_CACHE_CONTROL);
		expectAllSecurityHeaders(first);

		fakeCache.put.mockImplementationOnce(() => {
			throw new Error("sync cache put throw");
		});
		const second = await worker.fetch(new Request("https://alook.ai/blog/resilient-sync"));
		await flushWaitUntil();
		expect(second.status).toBe(200);
		expect(await second.text()).toBe("<html><body>blog-html</body></html>");
		expectAllSecurityHeaders(second);
	});

	it("denies /internal/* over HTTP with all security headers", async () => {
		for (const pathname of ["/internal/blog-discovery", "/internal/blog-discovery/", "/internal/other"]) {
			for (const method of ["GET", "HEAD"]) {
				const response = await worker.fetch(new Request(`https://alook.ai${pathname}`, { method }));
				expect(response.status).toBe(404);
				expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
				expect(response.headers.get("Cache-Control")).toBe("no-store");
				if (method === "HEAD") expect(await response.text()).toBe("");
				expectAllSecurityHeaders(response);
			}
		}
		expect(mocks.assetsFetch).not.toHaveBeenCalled();
	});

	it.each([
		"ai-team-vs-ai-tools",
		"multi-agent-collaboration-without-code",
		"no-code-automation-ai-agents",
	])("returns 410 directly for retired article %s with all security headers", async (slug) => {
		for (const suffix of ["", "/", "?utm_source=old-link", "/?utm_source=old-link"]) {
			for (const method of ["GET", "HEAD"]) {
				const response = await worker.fetch(new Request(`https://alook.ai/blog/${slug}${suffix}`, { method }));
				expect(response.status).toBe(410);
				expect(response.headers.get("Location")).toBeNull();
				expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
				expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
				expect(response.headers.get("Cache-Control")).toBe("public, max-age=0, must-revalidate");
				expectAllSecurityHeaders(response);
				const body = await response.text();
				if (method === "HEAD") expect(body).toBe("");
				else expect(body).toContain("This article has been removed.");
			}
		}
		expect(mocks.assetsFetch).not.toHaveBeenCalled();
	});

	it("serves pregenerated OG/Twitter PNGs (discovered hashed + unhashed aliases + /og/blog/[slug]) with image/png and cancels HEAD bodies", async () => {
		const paths = [
			["/og/blog/ai-agent-identity", "/og/blog/ai-agent-identity"],
			[mocks.ogRoutes.openGraphPath, mocks.ogRoutes.openGraphPath],
			["/blog/opengraph-image", mocks.ogRoutes.openGraphPath],
			[mocks.ogRoutes.twitterPath, mocks.ogRoutes.twitterPath],
			["/blog/twitter-image", mocks.ogRoutes.twitterPath],
		] as const;

		for (const [requestPath, expectedAssetPath] of paths) {
			mocks.assetsFetch.mockClear();
			const getRes = await worker.fetch(new Request(`https://alook.ai${requestPath}`));
			expect(getRes.status, requestPath).toBe(200);
			expect(getRes.headers.get("Content-Type")).toBe("image/png");
			expect(getRes.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
			expectAllSecurityHeaders(getRes);
			expect(new URL((mocks.assetsFetch.mock.calls[0]?.[0] as Request).url).pathname).toBe(expectedAssetPath);

			const upstream = new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 });
			const cancelSpy = vi.spyOn(upstream.body!, "cancel");
			mocks.assetsFetch.mockResolvedValueOnce(upstream);
			const headRes = await worker.fetch(new Request(`https://alook.ai${requestPath}`, { method: "HEAD" }));
			expect(headRes.status, `HEAD ${requestPath}`).toBe(200);
			expect(headRes.headers.get("Content-Type")).toBe("image/png");
			expect(await headRes.text()).toBe("");
			expect(cancelSpy).toHaveBeenCalledTimes(1);
			expectAllSecurityHeaders(headRes);
		}

		mocks.assetsFetch.mockResolvedValueOnce(new Response("missing", { status: 404 }));
		const missingOg = await worker.fetch(new Request("https://alook.ai/og/blog/nonexistent"));
		expect(missingOg.status).toBe(404);
		expect(missingOg.headers.get("X-Robots-Tag")).toBe("noindex");
		expectAllSecurityHeaders(missingOg);
		expect(fakeCache.match).not.toHaveBeenCalled();
	});

	it("serves /blog/feed.xml with application/rss+xml and cancels HEAD upstream body", async () => {
		const getRes = await worker.fetch(new Request("https://alook.ai/blog/feed.xml"));
		expect(getRes.status).toBe(200);
		expect(getRes.headers.get("Content-Type")).toBe("application/rss+xml");
		expect(getRes.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
		expect(await getRes.text()).toBe("<rss />");
		expectAllSecurityHeaders(getRes);

		const upstream = new Response("<rss />", { status: 200, headers: { "Content-Type": "application/xml" } });
		const cancelSpy = vi.spyOn(upstream.body!, "cancel");
		mocks.assetsFetch.mockResolvedValueOnce(upstream);
		const headRes = await worker.fetch(new Request("https://alook.ai/blog/feed.xml", { method: "HEAD" }));
		expect(headRes.status).toBe(200);
		expect(headRes.headers.get("Content-Type")).toBe("application/rss+xml");
		expect(await headRes.text()).toBe("");
		expect(cancelSpy).toHaveBeenCalledTimes(1);
		expectAllSecurityHeaders(headRes);
	});

	it("scopes canonical Link and X-Robots-Tag noindex strictly to top-level /blog/:slug.md, preserving nested .md files", async () => {
		mocks.assetsFetch.mockResolvedValueOnce(new Response("# top-level", { status: 200 }));
		const topLevel = await worker.fetch(new Request("https://alook.ai/blog/introducing-alook.md"));
		expect(topLevel.status).toBe(200);
		expect(topLevel.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
		expect(topLevel.headers.get("X-Robots-Tag")).toBe("noindex");
		expect(topLevel.headers.get("Link")).toBe('<https://alook.ai/blog/introducing-alook>; rel="canonical"');
		expectAllSecurityHeaders(topLevel);

		const nestedUpstream = new Response("# nested record", { status: 200 });
		const cancelSpy = vi.spyOn(nestedUpstream.body!, "cancel");
		mocks.assetsFetch
			.mockResolvedValueOnce(new Response("# nested record", { status: 200 }))
			.mockResolvedValueOnce(nestedUpstream);
		const nested = await worker.fetch(new Request("https://alook.ai/blog/claude-code-memory/test-record.md"));
		expect(nested.status).toBe(200);
		expect(nested.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
		expect(nested.headers.get("X-Robots-Tag")).toBeNull();
		expect(nested.headers.get("Link")).toBeNull();
		expectAllSecurityHeaders(nested);

		const nestedHead = await worker.fetch(new Request("https://alook.ai/blog/claude-code-memory/test-record.md", { method: "HEAD" }));
		expect(nestedHead.status).toBe(200);
		expect(await nestedHead.text()).toBe("");
		expect(cancelSpy).toHaveBeenCalledTimes(1);
	});

	it.each(["/blog-static/_next/static/chunks/app.js", "/_next/static/chunks/app.js"])("applies immutable Cache-Control fallback and security headers to 200 %s responses missing Cache-Control", async (pathname) => {
		mocks.assetsFetch.mockResolvedValueOnce(new Response("chunk", { status: 200, headers: { "Content-Type": "application/javascript" } }));
		const response = await worker.fetch(new Request(`https://alook.ai${pathname}`));
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(response.headers.get("CDN-Cache-Control")).toBeNull();
		expectAllSecurityHeaders(response);

		mocks.assetsFetch.mockResolvedValueOnce(new Response("missing", { status: 404 }));
		const missing = await worker.fetch(new Request(`https://alook.ai${pathname}`));
		expect(missing.status).toBe(404);
		expect(missing.headers.get("Cache-Control")).toBe("no-store");
		expectAllSecurityHeaders(missing);
	});

	it("returns the validated build-time manifest over RPC and rejects invalid payloads", async () => {
		await expect(worker.getDiscoveryManifest()).resolves.toEqual({ version: 1, posts: [] });

		mocks.discoveryManifestJson = JSON.stringify({ version: 99, posts: [] });
		await expect(worker.getDiscoveryManifest()).rejects.toThrow("Unsupported Blog discovery manifest version");
	});

	it("declares all 7 security headers in blog/public/_headers without duplicating X-Content-Type-Options or adding wildcard Cache-Control", () => {
		const headersContent = readFileSync(path.resolve(import.meta.dirname, "public/_headers"), "utf8");
		for (const samplePath of [
			"/_next/static/chunks/app.js",
			"/blog-static/_next/static/chunks/app.js",
			"/blog/introducing-alook/hero.webp",
			"/blog/introducing-alook.md",
			"/alook.svg",
		]) {
			for (const [name, value] of Object.entries(EXPECTED_SECURITY_HEADERS)) {
				expect(
					parseHeadersForPath(headersContent, samplePath, name),
					`${samplePath} header ${name}`,
				).toEqual([value]);
			}
		}
		expect(parseHeadersForPath(headersContent, "/unmatched-path", "Cache-Control")).toEqual([]);
	});

	it("versions caches.default keys by BUILD_ID so deploys immediately invalidate stale HTML without leaking internal key", async () => {
		mocks.buildId = "build-v1";
		mocks.assetsFetch.mockResolvedValueOnce(createStaticHtmlResponse("<html>v1-chunks</html>"));
		const first = await worker.fetch(new Request("https://alook.ai/blog"));
		await flushWaitUntil();
		expect(first.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expect(await first.text()).toBe("<html>v1-chunks</html>");
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(1);
		expect(first.headers.get("Link")).toBeNull();

		const warm = await worker.fetch(new Request("https://alook.ai/blog"));
		expect(warm.headers.get("X-Blog-Edge-Cache")).toBe("HIT");
		expect(await warm.text()).toBe("<html>v1-chunks</html>");
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(1);

		mocks.buildId = "build-v2";
		mocks.assetsFetch.mockResolvedValueOnce(createStaticHtmlResponse("<html>v2-chunks</html>"));
		const afterDeploy = await worker.fetch(new Request("https://alook.ai/blog"));
		await flushWaitUntil();
		expect(afterDeploy.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expect(await afterDeploy.text()).toBe("<html>v2-chunks</html>");
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(2);

		const spoofed = await worker.fetch(new Request("https://alook.ai/blog?__alook_blog_build=build-v1"));
		expect(spoofed.headers.get("X-Blog-Edge-Cache")).toBe("HIT");
		expect(await spoofed.text()).toBe("<html>v2-chunks</html>");
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(2);

		mocks.buildId = "   ";
		mocks.assetsFetch.mockResolvedValueOnce(createStaticHtmlResponse("<html>no-build-id</html>"));
		const unversioned = await worker.fetch(new Request("https://alook.ai/blog"));
		expect(unversioned.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
		expect(await unversioned.text()).toBe("<html>no-build-id</html>");
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(3);
	});

	it("strips ad/attribution query params after bypass checks so campaign traffic hits warm edge cache", async () => {
		mocks.buildId = "build-v1";
		mocks.assetsFetch.mockResolvedValueOnce(createStaticHtmlResponse("<html>cached-article</html>"));
		const miss = await worker.fetch(new Request("https://alook.ai/blog/introducing-alook"));
		await flushWaitUntil();
		expect(miss.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(1);

		const adClick = await worker.fetch(
			new Request("https://alook.ai/blog/introducing-alook?utm_source=twitter&utm_campaign=launch&gclid=abc123&fbclid=def456"),
		);
		expect(adClick.headers.get("X-Blog-Edge-Cache")).toBe("HIT");
		expect(await adClick.text()).toBe("<html>cached-article</html>");
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(1);

		mocks.assetsFetch.mockResolvedValueOnce(createStaticHtmlResponse("<html>preview-html</html>"));
		const preview = await worker.fetch(
			new Request("https://alook.ai/blog/introducing-alook?preview=1&utm_source=twitter"),
		);
		expect(preview.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
		expect(mocks.assetsFetch).toHaveBeenCalledTimes(2);
	});

	it("cancels cloned response body when caches.default.put rejects asynchronously", async () => {
		mocks.buildId = "build-v1";
		let cancelSpy: ReturnType<typeof vi.spyOn> | null = null;
		fakeCache.put.mockImplementationOnce((_key: string | Request, res: Response) => {
			if (res.body) {
				cancelSpy = vi.spyOn(res.body, "cancel");
			}
			return Promise.reject(new Error("async cache write failure"));
		});
		mocks.assetsFetch.mockResolvedValueOnce(createStaticHtmlResponse("<html>async-put-fail</html>"));

		const response = await worker.fetch(new Request("https://alook.ai/blog"));
		await flushWaitUntil();
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expect(await response.text()).toBe("<html>async-put-fail</html>");
		expect(cancelSpy).not.toBeNull();
		expect(cancelSpy).toHaveBeenCalledTimes(1);
	});
});
