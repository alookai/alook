import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ openNextFetch: vi.fn(), buildId: "build-v1" }));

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

vi.mock("#blog-open-next-worker", () => ({
	default: { fetch: mocks.openNextFetch },
}));

vi.mock("#blog-build-id", () => ({
	getBlogBuildId: () => mocks.buildId,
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

function createOpenNextHtmlResponse(body = "<html><body>blog-html</body></html>", extraHeaders: Record<string, string> = {}): Response {
	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "s-maxage=31536000, stale-while-revalidate",
			"Vary": "RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Url",
			"x-opennext-cache": "HIT",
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
		mocks.openNextFetch.mockReset();
		mocks.openNextFetch.mockImplementation(async (request: Request) => {
			if (new URL(request.url).pathname === "/internal/blog-discovery") {
				return Response.json({ version: 1, posts: [] });
			}
			return createOpenNextHtmlResponse();
		});
		fakeCache = createFakeCloudflareDefaultCache();
		vi.stubGlobal("caches", { default: fakeCache });
		waitUntilPromises = [];
		waitUntil = vi.fn((promise: Promise<unknown>) => {
			waitUntilPromises.push(Promise.resolve(promise));
		});
		worker = new BlogWorker(
			{ waitUntil } as unknown as ExecutionContext,
			{ ASSETS: {} as Fetcher },
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it.each([
		"/blog",
		"/blog/",
		"/blog/introducing-alook",
		"/tutorials",
		"/tutorials/",
		"/tutorials/codex-and-claude-code",
		"/tutorials/codex-and-claude-code/",
		"/usecases",
		"/usecases/ask-teammates-seo-bot",
	])("caches public HTML GET for %s on MISS and serves HIT with 0 origin calls", async (pathname) => {
		const url = `https://alook.ai${pathname}`;
		const first = await worker.fetch(new Request(url));
		await flushWaitUntil();

		expect(first.status).toBe(200);
		expect(await first.text()).toBe("<html><body>blog-html</body></html>");
		expect(first.headers.get("Cache-Control")).toBe(EXPECTED_PUBLIC_HTML_CACHE_CONTROL);
		expect(first.headers.get("Vary")).toBe("Accept-Encoding");
		expect(first.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expectAllSecurityHeaders(first);
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(1);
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
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(1);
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
		expect(fakeCache.store.has(coldUrl)).toBe(false);

		const getAfterHead = await worker.fetch(new Request(coldUrl, { method: "GET" }));
		await flushWaitUntil();
		expect(await getAfterHead.text()).toBe("<html><body>blog-html</body></html>");
		expect(getAfterHead.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(2);
		expect(fakeCache.put).toHaveBeenCalledTimes(1);

		const headHit = await worker.fetch(new Request(coldUrl, { method: "HEAD" }));
		expect(headHit.status).toBe(200);
		expect(await headHit.text()).toBe("");
		expect(headHit.headers.get("Cache-Control")).toBe(EXPECTED_PUBLIC_HTML_CACHE_CONTROL);
		expect(headHit.headers.get("Vary")).toBe("Accept-Encoding");
		expect(headHit.headers.get("X-Blog-Edge-Cache")).toBe("HIT");
		expectAllSecurityHeaders(headHit);
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(2);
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
		{ label: "POST method", url: "https://alook.ai/blog", init: { method: "POST" } },
	])("strictly bypasses caches.default for $label while preserving all security headers", async ({ url, init }) => {
		const response = await worker.fetch(new Request(url, init));
		await flushWaitUntil();

		expect(response.status).toBe(200);
		expect(response.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
		expectAllSecurityHeaders(response);
		expect(fakeCache.match).not.toHaveBeenCalled();
		expect(fakeCache.put).not.toHaveBeenCalled();
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(1);
	});

	it.each([
		{
			label: "Set-Cookie response",
			makeResponse: () => createOpenNextHtmlResponse("<html>private</html>", { "Set-Cookie": "sid=abc; HttpOnly" }),
		},
		{
			label: "Cache-Control private, no-store",
			makeResponse: () => createOpenNextHtmlResponse("<html>private</html>", { "Cache-Control": "private, no-store" }),
		},
		{
			label: "Cache-Control no-cache",
			makeResponse: () => createOpenNextHtmlResponse("<html>nocache</html>", { "Cache-Control": "no-cache" }),
		},
		{
			label: "Vary *",
			makeResponse: () => createOpenNextHtmlResponse("<html>vary-star</html>", { Vary: "*" }),
		},
		{
			label: "Vary Cookie",
			makeResponse: () => createOpenNextHtmlResponse("<html>vary-cookie</html>", { Vary: "Cookie, Accept-Encoding" }),
		},
		{
			label: "Content-Encoding pre-compressed response",
			makeResponse: () => createOpenNextHtmlResponse("<html>compressed</html>", { "Content-Encoding": "br" }),
		},
		{
			label: "404 Not Found HTML",
			makeResponse: () => new Response("<html>not found</html>", { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } }),
		},
		{
			label: "301 Redirect",
			makeResponse: () => new Response(null, { status: 301, headers: { Location: "/blog/new-slug" } }),
		},
		{
			label: "308 Redirect",
			makeResponse: () => new Response(null, { status: 308, headers: { Location: "/blog/new-slug" } }),
		},
		{
			label: "non-HTML application/json",
			makeResponse: () => new Response('{"ok":true}', { status: 200, headers: { "Content-Type": "application/json" } }),
		},
	])("never caches $label in caches.default while attaching all security headers", async ({ makeResponse }) => {
		const upstream = makeResponse();
		const expectedStatus = upstream.status;
		const expectedCacheControl = upstream.headers.get("Cache-Control");
		mocks.openNextFetch.mockResolvedValueOnce(upstream);

		const response = await worker.fetch(new Request("https://alook.ai/blog/uncacheable"));
		await flushWaitUntil();

		expect(response.status).toBe(expectedStatus);
		expect(response.headers.get("Cache-Control")).toBe(expectedCacheControl);
		expect(response.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
		expectAllSecurityHeaders(response);
		expect(fakeCache.put).not.toHaveBeenCalled();
	});

	it("falls back gracefully to origin without 500 when caches.default throws on match or put", async () => {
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

	it("denies the internal manifest over HTTP with all security headers", async () => {
		const response = await worker.fetch(new Request("https://alook.ai/internal/blog-discovery"));
		expect(response.status).toBe(404);
		expectAllSecurityHeaders(response);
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
		expect(mocks.openNextFetch).not.toHaveBeenCalled();
	});

	it.each([
		"/blog/claude-code-and-codex-same-team",
		"/guides",
		"/blog/prevent-claude-code-codex-duplicating-work",
		"/blog/prevent-codex-opencode-duplicating-work",
		"/blog/prevent-claude-code-opencode-duplicating-work",
		"/blog/ai-team-vs-ai-tools-extra",
		"/blog/ai-team-vs-ai-tools/hero.webp",
		"/blog/no-such-article",
		"/blog/ai-agent-team",
	])("delegates nonretired path %s and applies all security headers", async (pathname) => {
		const request = new Request(`https://alook.ai${pathname}`);
		const response = await worker.fetch(request);
		expect(response.status).toBe(200);
		expectAllSecurityHeaders(response);
		expect(mocks.openNextFetch).toHaveBeenCalledWith(request, expect.anything(), expect.anything());
	});

	it.each(["/_next/static/chunks/app.js", "/blog-static/_next/static/chunks/app.js", "/blog/post/hero.webp", "/og/blog/post", "/blog/opengraph-image-omdrk", "/blog/twitter-image-omdrk", "/blog/feed.xml", "/unknown"])("does not edge-cache non-document path %s and still applies all security headers", async (pathname) => {
		const upstream = new Response("asset", { headers: { "Cache-Control": "public, max-age=31536000, immutable", "Content-Type": "image/webp" } });
		mocks.openNextFetch.mockResolvedValueOnce(upstream);
		const response = await worker.fetch(new Request(`https://alook.ai${pathname}`));
		await flushWaitUntil();
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(response.headers.get("CDN-Cache-Control")).toBeNull();
		expectAllSecurityHeaders(response);
		expect(fakeCache.match).not.toHaveBeenCalled();
		expect(fakeCache.put).not.toHaveBeenCalled();
	});

	it.each(["/blog-static/_next/static/chunks/app.js", "/_next/static/chunks/app.js"])("applies immutable Cache-Control fallback and security headers to 200 %s responses missing Cache-Control", async (pathname) => {
		mocks.openNextFetch.mockResolvedValueOnce(new Response("chunk", { status: 200, headers: { "Content-Type": "application/javascript" } }));
		const response = await worker.fetch(new Request(`https://alook.ai${pathname}`));
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
		expect(response.headers.get("CDN-Cache-Control")).toBeNull();
		expectAllSecurityHeaders(response);

		mocks.openNextFetch.mockResolvedValueOnce(new Response("missing", { status: 404 }));
		const missing = await worker.fetch(new Request(`https://alook.ai${pathname}`));
		expect(missing.headers.get("Cache-Control")).toBeNull();
		expectAllSecurityHeaders(missing);
	});

	it("returns the active static manifest over RPC", async () => {
		await expect(worker.getDiscoveryManifest()).resolves.toEqual({ version: 1, posts: [] });
	});

	it("fails when the internal discovery route is unavailable", async () => {
		mocks.openNextFetch.mockResolvedValueOnce(new Response("missing", { status: 503 }));

		await expect(worker.getDiscoveryManifest()).rejects.toThrow("returned 503");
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
		mocks.openNextFetch.mockResolvedValueOnce(createOpenNextHtmlResponse("<html>v1-chunks</html>"));
		const first = await worker.fetch(new Request("https://alook.ai/blog"));
		await flushWaitUntil();
		expect(first.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expect(await first.text()).toBe("<html>v1-chunks</html>");
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(1);
		const passedReq = mocks.openNextFetch.mock.calls[0]?.[0] as Request;
		expect(passedReq.url).toBe("https://alook.ai/blog");
		expect(first.headers.get("Link")).toBeNull();

		const warm = await worker.fetch(new Request("https://alook.ai/blog"));
		expect(warm.headers.get("X-Blog-Edge-Cache")).toBe("HIT");
		expect(await warm.text()).toBe("<html>v1-chunks</html>");
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(1);

		// Simulate a new Blog deploy with a fresh Next BUILD_ID
		mocks.buildId = "build-v2";
		mocks.openNextFetch.mockResolvedValueOnce(createOpenNextHtmlResponse("<html>v2-chunks</html>"));
		const afterDeploy = await worker.fetch(new Request("https://alook.ai/blog"));
		await flushWaitUntil();
		expect(afterDeploy.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expect(await afterDeploy.text()).toBe("<html>v2-chunks</html>");
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(2);

		// Client spoofing ?__alook_blog_build=build-v1 cannot read stale v1 cache under build-v2
		const spoofed = await worker.fetch(new Request("https://alook.ai/blog?__alook_blog_build=build-v1"));
		expect(spoofed.headers.get("X-Blog-Edge-Cache")).toBe("HIT");
		expect(await spoofed.text()).toBe("<html>v2-chunks</html>");
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(2);

		// Fail-closed BYPASS if buildId is empty
		mocks.buildId = "   ";
		mocks.openNextFetch.mockResolvedValueOnce(createOpenNextHtmlResponse("<html>no-build-id</html>"));
		const unversioned = await worker.fetch(new Request("https://alook.ai/blog"));
		expect(unversioned.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
		expect(await unversioned.text()).toBe("<html>no-build-id</html>");
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(3);
		mocks.buildId = "build-v1";
	});

	it("strips ad/attribution query params after bypass checks so campaign traffic hits warm edge cache", async () => {
		mocks.buildId = "build-v1";
		mocks.openNextFetch.mockResolvedValueOnce(createOpenNextHtmlResponse("<html>cached-article</html>"));
		const miss = await worker.fetch(new Request("https://alook.ai/blog/introducing-alook"));
		await flushWaitUntil();
		expect(miss.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(1);

		const adClick = await worker.fetch(
			new Request("https://alook.ai/blog/introducing-alook?utm_source=twitter&utm_campaign=launch&gclid=abc123&fbclid=def456"),
		);
		expect(adClick.headers.get("X-Blog-Edge-Cache")).toBe("HIT");
		expect(await adClick.text()).toBe("<html>cached-article</html>");
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(1);

		// Bypass params like preview/draft/_rsc must still bypass even when combined with utm_*
		mocks.openNextFetch.mockResolvedValueOnce(createOpenNextHtmlResponse("<html>preview-html</html>"));
		const preview = await worker.fetch(
			new Request("https://alook.ai/blog/introducing-alook?preview=1&utm_source=twitter"),
		);
		expect(preview.headers.get("X-Blog-Edge-Cache")).toBe("BYPASS");
		expect(mocks.openNextFetch).toHaveBeenCalledTimes(2);
	});

	it("cancels cloned response body when caches.default.put rejects asynchronously", async () => {
		mocks.buildId = "build-v1";
		let cancelSpy: ReturnType<typeof vi.spyOn> | null = null;
		fakeCache.put.mockImplementationOnce((_key: Request, res: Response) => {
			if (res.body) {
				cancelSpy = vi.spyOn(res.body, "cancel");
			}
			return Promise.reject(new Error("async cache write failure"));
		});
		mocks.openNextFetch.mockResolvedValueOnce(createOpenNextHtmlResponse("<html>async-put-fail</html>"));

		const response = await worker.fetch(new Request("https://alook.ai/blog"));
		await flushWaitUntil();
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Blog-Edge-Cache")).toBe("MISS");
		expect(await response.text()).toBe("<html>async-put-fail</html>");
		expect(cancelSpy).not.toBeNull();
		expect(cancelSpy).toHaveBeenCalledTimes(1);
	});

	it.each(["GET", "HEAD"] as const)(
		"301-redirects retired blog Markdown mirrors to their replacement .md preserving query params on %s",
		async (method) => {
			const response = await worker.fetch(
				new Request("https://alook.ai/blog/claude-code-slack-integration.md?utm_source=test&ref=1", { method }),
			);
			expect(response.status).toBe(301);
			expect(response.headers.get("Location")).toBe("/blog/connect-claude-code-and-codex-to-slack.md?utm_source=test&ref=1");
			expect(await response.text()).toBe("");
			expectAllSecurityHeaders(response);
			expect(mocks.openNextFetch).not.toHaveBeenCalled();
		},
	);
});
