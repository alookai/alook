import { WorkerEntrypoint } from "cloudflare:workers";
import { parseBlogDiscoveryManifest, type BlogDiscoveryManifestV1 } from "@/lib/blog-discovery-manifest";

import { getBlogBuildId } from "#blog-build-id";
import openNextHandler from "#blog-open-next-worker";
import gonePaths from "./src/lib/blog/gone.json";
import blogRedirectRules from "./src/lib/blog/redirects.json";

const retiredArticlePaths = new Set(gonePaths);
const markdownRedirects = new Map(
	blogRedirectRules
		.filter((rule) => rule.source.startsWith("/blog/") && rule.destination.startsWith("/blog/"))
		.map((rule) => [`${rule.source}.md`, `${rule.destination}.md`]),
);

const MANIFEST_PATH = "/internal/blog-discovery";
const IMMUTABLE_STATIC_CACHE_CONTROL = "public, max-age=31536000, immutable";
const PUBLIC_HTML_CACHE_CONTROL = "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400";
const EDGE_CACHE_HEADER = "X-Blog-Edge-Cache";

const BLOG_SECURITY_HEADERS: readonly [string, string][] = [
	["Strict-Transport-Security", "max-age=31536000"],
	["X-Content-Type-Options", "nosniff"],
	["X-Frame-Options", "SAMEORIGIN"],
	["Content-Security-Policy", "frame-ancestors 'self'"],
	["Referrer-Policy", "strict-origin-when-cross-origin"],
	["Cross-Origin-Opener-Policy", "same-origin-allow-popups"],
	["Permissions-Policy", "camera=(), geolocation=(), payment=(), usb=()"],
];

const BYPASS_REQUEST_HEADERS = [
	"Cookie",
	"Authorization",
	"RSC",
	"Next-Router-State-Tree",
	"Next-Router-Prefetch",
	"Next-Router-Segment-Prefetch",
	"Next-Url",
	"Next-Action",
] as const;

const BYPASS_QUERY_PARAMS = ["_rsc", "preview", "draft"] as const;

const TRACKING_QUERY_PARAMS = new Set([
	"gclid",
	"gbraid",
	"wbraid",
	"fbclid",
	"msclkid",
	"ttclid",
	"mc_cid",
	"mc_eid",
	"ref_src",
	"_ga",
	"_gl",
]);

const INTERNAL_BUILD_CACHE_PARAM = "__alook_blog_build";

const SAFE_OR_BYPASSED_VARY_TOKENS = new Set([
	"accept-encoding",
	"rsc",
	"next-router-state-tree",
	"next-router-prefetch",
	"next-router-segment-prefetch",
	"next-url",
]);

const PUBLIC_HTML_DOCUMENT_PATH = /^\/(?:blog|tutorials|usecases)(?:\/[^/.]+)?\/?$/;

function applySecurityHeaders(headers: Headers): Headers {
	for (const [name, value] of BLOG_SECURITY_HEADERS) {
		headers.set(name, value);
	}
	return headers;
}

function withSecurityHeaders(response: Response, extraHeaders?: Record<string, string>): Response {
	const headers = applySecurityHeaders(new Headers(response.headers));
	if (extraHeaders) {
		for (const [name, value] of Object.entries(extraHeaders)) {
			headers.set(name, value);
		}
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function isPublicHtmlDocumentPath(pathname: string): boolean {
	if (!PUBLIC_HTML_DOCUMENT_PATH.test(pathname)) return false;
	const normalized = pathname.replace(/\/$/, "");
	return !/\/(?:opengraph-image|twitter-image)(?:-[^/]+)?$/.test(normalized);
}

function isCacheableRequest(request: Request, url: URL): boolean {
	if (request.method !== "GET" && request.method !== "HEAD") return false;
	if (!isPublicHtmlDocumentPath(url.pathname)) return false;
	if (BYPASS_REQUEST_HEADERS.some((header) => request.headers.has(header))) return false;
	if (BYPASS_QUERY_PARAMS.some((param) => url.searchParams.has(param))) return false;
	const accept = request.headers.get("Accept")?.toLowerCase() ?? "";
	if (accept.includes("text/x-component")) return false;
	return true;
}

function resolveActiveBuildId(): string | null {
	try {
		const buildId = getBlogBuildId().trim();
		return buildId.length > 0 ? buildId : null;
	} catch {
		return null;
	}
}

function buildEdgeCacheKey(url: URL, buildId: string): Request {
	const normalized = new URL(url.toString());
	normalized.hash = "";
	const keptParams: Array<[string, string]> = [];
	for (const [key, value] of normalized.searchParams.entries()) {
		const lower = key.toLowerCase();
		if (
			lower === INTERNAL_BUILD_CACHE_PARAM
			|| lower.startsWith("utm_")
			|| TRACKING_QUERY_PARAMS.has(lower)
		) {
			continue;
		}
		keptParams.push([key, value]);
	}
	keptParams.sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal));
	normalized.search = "";
	for (const [key, value] of keptParams) {
		normalized.searchParams.append(key, value);
	}
	normalized.searchParams.set(INTERNAL_BUILD_CACHE_PARAM, buildId);
	return new Request(normalized.toString(), { method: "GET" });
}

function hasUncacheableCacheControl(headerValue: string | null): boolean {
	if (!headerValue) return false;
	return headerValue
		.split(",")
		.map((directive) => directive.trim().toLowerCase().split("=", 1)[0].trim())
		.some((name) => name === "no-store" || name === "private" || name === "no-cache");
}

function hasCacheableVary(headerValue: string | null): boolean {
	if (!headerValue) return true;
	const tokens = headerValue
		.split(",")
		.map((token) => token.trim().toLowerCase())
		.filter(Boolean);
	return tokens.every((token) => SAFE_OR_BYPASSED_VARY_TOKENS.has(token));
}

function isCacheableHtmlResponse(response: Response): boolean {
	if (response.status !== 200) return false;
	const mediaType = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
	if (mediaType !== "text/html") return false;
	if (response.headers.has("Set-Cookie") || response.headers.has("Content-Encoding")) return false;
	if (
		hasUncacheableCacheControl(response.headers.get("Cache-Control"))
		|| hasUncacheableCacheControl(response.headers.get("CDN-Cache-Control"))
		|| hasUncacheableCacheControl(response.headers.get("Cloudflare-CDN-Cache-Control"))
	) {
		return false;
	}
	if (!hasCacheableVary(response.headers.get("Vary"))) return false;
	return true;
}

function getDefaultEdgeCache(): Cache | null {
	try {
		if (typeof caches === "undefined") return null;
		const defaultCache = (caches as unknown as { default?: Cache }).default;
		return defaultCache && typeof defaultCache.match === "function" && typeof defaultCache.put === "function"
			? defaultCache
			: null;
	} catch {
		return null;
	}
}

async function tryMatchEdgeCache(cache: Cache | null, cacheKey: Request): Promise<Response | undefined> {
	if (!cache) return undefined;
	try {
		return await cache.match(cacheKey);
	} catch {
		return undefined;
	}
}

function scheduleCachePut(
	ctx: ExecutionContext | undefined,
	cache: Cache,
	cacheKey: Request,
	response: Response,
): void {
	const cancelBody = () => {
		void response.body?.cancel?.().catch(() => undefined);
	};
	try {
		const write = Promise.resolve(cache.put(cacheKey, response)).catch(() => {
			cancelBody();
		});
		if (typeof ctx?.waitUntil === "function") {
			ctx.waitUntil(write);
		}
	} catch {
		cancelBody();
	}
}

async function fetchOpenNext(
	request: Request,
	env: BlogCloudflareEnv,
	ctx: ExecutionContext,
): Promise<Response> {
	if (!openNextHandler.fetch) throw new Error("OpenNext Blog fetch handler is unavailable");
	return openNextHandler.fetch(request, env, ctx);
}

export default class BlogWorker extends WorkerEntrypoint<BlogCloudflareEnv> {
	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const pathname = url.pathname;
		const markdownDestination = markdownRedirects.get(pathname);
		if (markdownDestination && (request.method === "GET" || request.method === "HEAD")) {
			return new Response(null, {
				status: 301,
				headers: applySecurityHeaders(new Headers({
					Location: `${markdownDestination}${url.search}`,
					"Cache-Control": "public, max-age=0, must-revalidate",
				})),
			});
		}
		if (retiredArticlePaths.has(pathname.replace(/\/$/, ""))) {
			const headers = applySecurityHeaders(new Headers({
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": "public, max-age=0, must-revalidate",
				"X-Robots-Tag": "noindex",
			}));
			return new Response(request.method === "HEAD" ? null : "This article has been removed. Find current articles at https://alook.ai/blog.\n", {
				status: 410,
				headers,
			});
		}
		if (pathname === MANIFEST_PATH) {
			return new Response(request.method === "HEAD" ? null : "Not Found", {
				status: 404,
				headers: applySecurityHeaders(new Headers()),
			});
		}

		if (!isCacheableRequest(request, url)) {
			const response = await fetchOpenNext(request, this.env, this.ctx);
			if (
				response.status === 200
				&& (request.method === "GET" || request.method === "HEAD")
				&& (pathname.startsWith("/blog-static/_next/static/") || pathname.startsWith("/_next/static/"))
				&& !response.headers.has("Cache-Control")
			) {
				return withSecurityHeaders(response, {
					"Cache-Control": IMMUTABLE_STATIC_CACHE_CONTROL,
					[EDGE_CACHE_HEADER]: "BYPASS",
				});
			}
			return withSecurityHeaders(response, { [EDGE_CACHE_HEADER]: "BYPASS" });
		}

		const buildId = resolveActiveBuildId();
		if (!buildId) {
			const response = await fetchOpenNext(request, this.env, this.ctx);
			return withSecurityHeaders(response, { [EDGE_CACHE_HEADER]: "BYPASS" });
		}

		const cache = getDefaultEdgeCache();
		const cacheKey = buildEdgeCacheKey(url, buildId);
		const cached = await tryMatchEdgeCache(cache, cacheKey);
		if (cached) {
			const headers = applySecurityHeaders(new Headers(cached.headers));
			headers.set(EDGE_CACHE_HEADER, "HIT");
			if (request.method === "HEAD") {
				void cached.body?.cancel?.().catch(() => undefined);
				return new Response(null, { status: cached.status, statusText: cached.statusText, headers });
			}
			return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
		}

		const response = await fetchOpenNext(request, this.env, this.ctx);
		if (!isCacheableHtmlResponse(response)) {
			return withSecurityHeaders(response, { [EDGE_CACHE_HEADER]: "BYPASS" });
		}

		const storeHeaders = applySecurityHeaders(new Headers(response.headers));
		storeHeaders.set("Cache-Control", PUBLIC_HTML_CACHE_CONTROL);
		storeHeaders.set("Vary", "Accept-Encoding");
		storeHeaders.delete("CDN-Cache-Control");
		storeHeaders.delete("Cloudflare-CDN-Cache-Control");
		storeHeaders.delete(EDGE_CACHE_HEADER);

		const clientHeaders = new Headers(storeHeaders);
		clientHeaders.set(EDGE_CACHE_HEADER, "MISS");

		if (request.method === "HEAD") {
			void response.body?.cancel?.().catch(() => undefined);
			return new Response(null, {
				status: response.status,
				statusText: response.statusText,
				headers: clientHeaders,
			});
		}

		const storable = new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: storeHeaders,
		});
		if (cache) {
			scheduleCachePut(this.ctx, cache, cacheKey, storable.clone());
		}
		return new Response(storable.body, {
			status: storable.status,
			statusText: storable.statusText,
			headers: clientHeaders,
		});
	}

	async getDiscoveryManifest(): Promise<BlogDiscoveryManifestV1> {
		const response = await fetchOpenNext(
			new Request(`https://blog-internal.invalid${MANIFEST_PATH}`),
			this.env,
			this.ctx,
		);
		if (!response.ok) {
			throw new Error(`Blog discovery route returned ${response.status}`);
		}
		const serialized = await response.text();
		return parseBlogDiscoveryManifest(JSON.parse(serialized), serialized);
	}
}
