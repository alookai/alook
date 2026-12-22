import { WorkerEntrypoint } from "cloudflare:workers";
import { parseBlogDiscoveryManifest, type BlogDiscoveryManifestV1 } from "@/lib/blog-discovery-manifest";

import { getBlogBuildId } from "#blog-build-id";
import { getBlogDiscoveryManifestJson } from "#blog-discovery-manifest";
import { getBlogIndexOgRoutes } from "#blog-og-routes";
import gonePaths from "./src/lib/blog/gone.json";
import redirectRules from "./src/lib/blog/redirects.json";

const retiredArticlePaths = new Set<string>(gonePaths);
const permanentRedirects = new Map<string, string>();
for (const rule of redirectRules) {
	permanentRedirects.set(rule.source, rule.destination);
	if (rule.source.startsWith("/blog/") && rule.destination.startsWith("/blog/")) {
		permanentRedirects.set(`${rule.source}.md`, `${rule.destination}.md`);
	}
}

const IMMUTABLE_STATIC_CACHE_CONTROL = "public, max-age=31536000, immutable";
const PUBLIC_HTML_CACHE_CONTROL = "public, max-age=60, s-maxage=3600, stale-while-revalidate=86400";
const OG_IMAGE_CACHE_CONTROL = "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800";
const RSS_FEED_CACHE_CONTROL = "public, max-age=300, s-maxage=3600";
const REDIRECT_CACHE_CONTROL = "public, max-age=3600";
const STATIC_PUBLIC_CACHE_CONTROL = "public, max-age=300, must-revalidate";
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

const PUBLIC_HTML_DOCUMENT_PATH = /^\/(?:blog|tutorials|usecases)(?:\/[^/.]+)?$/;
const OG_BLOG_SLUG_PATH = /^\/og\/blog\/[^/]+$/;
const TOP_LEVEL_BLOG_MARKDOWN_PATH = /^\/blog\/([^/]+)\.md$/;
const STATIC_FILE_EXTENSION = /\/[^/]+\.[a-z0-9]{1,8}$/i;

function applySecurityHeaders(headers: Headers): Headers {
	for (const [name, value] of BLOG_SECURITY_HEADERS) {
		headers.set(name, value);
	}
	return headers;
}

function cancelBody(response: Response): void {
	void response.body?.cancel?.().catch(() => undefined);
}

function finalizeResponse(
	request: Request,
	response: Response,
	extraHeaders?: Record<string, string>,
	statusOverride?: number,
): Response {
	const headers = applySecurityHeaders(new Headers(response.headers));
	if (extraHeaders) {
		for (const [name, value] of Object.entries(extraHeaders)) {
			headers.set(name, value);
		}
	}
	const status = statusOverride ?? response.status;
	if (request.method === "HEAD") {
		cancelBody(response);
		return new Response(null, { status, statusText: response.statusText, headers });
	}
	return new Response(response.body, { status, statusText: response.statusText, headers });
}

function plainTextResponse(
	request: Request,
	status: number,
	body: string | null,
	extraHeaders?: Record<string, string>,
): Response {
	const headers = applySecurityHeaders(new Headers(extraHeaders));
	return new Response(request.method === "HEAD" ? null : body, { status, headers });
}

function isPublicHtmlDocumentPath(normalizedPath: string): boolean {
	if (!PUBLIC_HTML_DOCUMENT_PATH.test(normalizedPath)) return false;
	return !/\/(?:opengraph-image|twitter-image)(?:-[^/]+)?$/.test(normalizedPath);
}

function isCacheableRequest(request: Request, url: URL, normalizedPath: string): boolean {
	if (request.method !== "GET" && request.method !== "HEAD") return false;
	if (!isPublicHtmlDocumentPath(normalizedPath)) return false;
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
	try {
		const write = Promise.resolve(cache.put(cacheKey, response)).catch(() => {
			cancelBody(response);
		});
		if (typeof ctx?.waitUntil === "function") {
			ctx.waitUntil(write);
		}
	} catch {
		cancelBody(response);
	}
}

function buildAssetSubrequest(request: Request, pathname: string): Request {
	const assetUrl = new URL(request.url);
	assetUrl.pathname = pathname;
	assetUrl.search = "";
	const headers = new Headers();
	const acceptEncoding = request.headers.get("Accept-Encoding");
	if (acceptEncoding) headers.set("Accept-Encoding", acceptEncoding);
	return new Request(assetUrl.toString(), { method: request.method, headers });
}

function resolveOgAssetPath(pathname: string): string | null {
	const { openGraphPath, twitterPath } = getBlogIndexOgRoutes();
	if (pathname === openGraphPath || pathname === "/blog/opengraph-image") return openGraphPath;
	if (pathname === twitterPath || pathname === "/blog/twitter-image") return twitterPath;
	if (OG_BLOG_SLUG_PATH.test(pathname)) return pathname;
	return null;
}

async function serveNotFoundHtml(request: Request, assets: Fetcher): Promise<Response> {
	const fallbackHeaders = {
		"Cache-Control": "no-store",
		"X-Robots-Tag": "noindex",
		[EDGE_CACHE_HEADER]: "BYPASS",
	};
	const response = await assets.fetch(buildAssetSubrequest(request, "/404.html"));
	if (response.status === 200) {
		return finalizeResponse(
			request,
			response,
			{ "Content-Type": "text/html; charset=utf-8", ...fallbackHeaders },
			404,
		);
	}
	cancelBody(response);
	return plainTextResponse(request, 404, "Not Found\n", {
		"Content-Type": "text/plain; charset=utf-8",
		...fallbackHeaders,
	});
}

export default class BlogWorker extends WorkerEntrypoint<BlogCloudflareEnv> {
	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const pathname = url.pathname;
		const normalizedPath = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;

		if (retiredArticlePaths.has(normalizedPath)) {
			return plainTextResponse(
				request,
				410,
				"This article has been removed. Find current articles at https://alook.ai/blog.\n",
				{
					"Content-Type": "text/plain; charset=utf-8",
					"Cache-Control": "public, max-age=0, must-revalidate",
					"X-Robots-Tag": "noindex",
				},
			);
		}

		if (normalizedPath === "/internal" || normalizedPath.startsWith("/internal/")) {
			return plainTextResponse(request, 404, "Not Found", {
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": "no-store",
				"X-Robots-Tag": "noindex",
			});
		}

		const redirectDestination = permanentRedirects.get(normalizedPath);
		if (redirectDestination) {
			return plainTextResponse(request, 301, null, {
				Location: `${redirectDestination}${url.search}`,
				"Cache-Control": REDIRECT_CACHE_CONTROL,
				[EDGE_CACHE_HEADER]: "BYPASS",
			});
		}

		if (request.method !== "GET" && request.method !== "HEAD") {
			return plainTextResponse(request, 405, null, {
				Allow: "GET, HEAD",
				"Cache-Control": "no-store",
				[EDGE_CACHE_HEADER]: "BYPASS",
			});
		}

		if (pathname.length > 1 && pathname.endsWith("/") && isPublicHtmlDocumentPath(normalizedPath)) {
			return plainTextResponse(request, 308, null, {
				Location: `${normalizedPath}${url.search}`,
				"Cache-Control": REDIRECT_CACHE_CONTROL,
				[EDGE_CACHE_HEADER]: "BYPASS",
			});
		}

		if (isPublicHtmlDocumentPath(normalizedPath)) {
			const htmlAssetPath = `${normalizedPath}.html`;
			const buildId = isCacheableRequest(request, url, normalizedPath) ? resolveActiveBuildId() : null;
			if (!buildId) {
				const response = await this.env.ASSETS.fetch(buildAssetSubrequest(request, htmlAssetPath));
				if (response.status === 404) {
					cancelBody(response);
					return serveNotFoundHtml(request, this.env.ASSETS);
				}
				return finalizeResponse(request, response, { [EDGE_CACHE_HEADER]: "BYPASS" });
			}

			const cache = getDefaultEdgeCache();
			const cacheKey = buildEdgeCacheKey(url, buildId);
			const cached = await tryMatchEdgeCache(cache, cacheKey);
			if (cached) {
				return finalizeResponse(request, cached, { [EDGE_CACHE_HEADER]: "HIT" });
			}

			const response = await this.env.ASSETS.fetch(buildAssetSubrequest(request, htmlAssetPath));
			if (response.status === 404) {
				cancelBody(response);
				return serveNotFoundHtml(request, this.env.ASSETS);
			}
			if (!isCacheableHtmlResponse(response)) {
				return finalizeResponse(request, response, { [EDGE_CACHE_HEADER]: "BYPASS" });
			}

			const storeHeaders = applySecurityHeaders(new Headers(response.headers));
			storeHeaders.set("Content-Type", "text/html; charset=utf-8");
			storeHeaders.set("Cache-Control", PUBLIC_HTML_CACHE_CONTROL);
			storeHeaders.set("Vary", "Accept-Encoding");
			storeHeaders.delete("CDN-Cache-Control");
			storeHeaders.delete("Cloudflare-CDN-Cache-Control");
			storeHeaders.delete(EDGE_CACHE_HEADER);

			const clientHeaders = new Headers(storeHeaders);
			clientHeaders.set(EDGE_CACHE_HEADER, "MISS");

			if (request.method === "HEAD") {
				cancelBody(response);
				return new Response(null, { status: response.status, statusText: response.statusText, headers: clientHeaders });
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

		const ogAssetPath = resolveOgAssetPath(pathname);
		if (ogAssetPath) {
			const response = await this.env.ASSETS.fetch(buildAssetSubrequest(request, ogAssetPath));
			if (response.status === 200) {
				return finalizeResponse(request, response, {
					"Content-Type": "image/png",
					"Cache-Control": OG_IMAGE_CACHE_CONTROL,
					[EDGE_CACHE_HEADER]: "BYPASS",
				});
			}
			cancelBody(response);
			return plainTextResponse(request, 404, "Not Found", {
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": "no-store",
				"X-Robots-Tag": "noindex",
				[EDGE_CACHE_HEADER]: "BYPASS",
			});
		}

		if (pathname === "/blog/feed.xml") {
			const response = await this.env.ASSETS.fetch(buildAssetSubrequest(request, "/blog/feed.xml"));
			if (response.status === 200) {
				return finalizeResponse(request, response, {
					"Content-Type": "application/rss+xml",
					"Cache-Control": RSS_FEED_CACHE_CONTROL,
					[EDGE_CACHE_HEADER]: "BYPASS",
				});
			}
			cancelBody(response);
			return plainTextResponse(request, 404, "Not Found", {
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": "no-store",
				[EDGE_CACHE_HEADER]: "BYPASS",
			});
		}

		const assetResponse = await this.env.ASSETS.fetch(buildAssetSubrequest(request, pathname));
		if (assetResponse.status !== 404) {
			const extraHeaders: Record<string, string> = { [EDGE_CACHE_HEADER]: "BYPASS" };
			if (assetResponse.status === 200) {
				if (pathname.startsWith("/blog-static/_next/static/") || pathname.startsWith("/_next/static/")) {
					extraHeaders["Cache-Control"] = IMMUTABLE_STATIC_CACHE_CONTROL;
				} else {
					const topLevelMarkdownMatch = TOP_LEVEL_BLOG_MARKDOWN_PATH.exec(pathname);
					if (topLevelMarkdownMatch) {
						const slug = topLevelMarkdownMatch[1];
						extraHeaders["Content-Type"] = "text/markdown; charset=utf-8";
						extraHeaders["X-Robots-Tag"] = "noindex";
						extraHeaders.Link = `<https://alook.ai/blog/${slug}>; rel="canonical"`;
						extraHeaders["Cache-Control"] = STATIC_PUBLIC_CACHE_CONTROL;
					} else if (pathname.endsWith(".md")) {
						extraHeaders["Content-Type"] = "text/markdown; charset=utf-8";
						extraHeaders["Cache-Control"] = STATIC_PUBLIC_CACHE_CONTROL;
					}
				}
			}
			return finalizeResponse(request, assetResponse, extraHeaders);
		}
		cancelBody(assetResponse);

		if (STATIC_FILE_EXTENSION.test(pathname)) {
			return plainTextResponse(request, 404, "Not Found", {
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": "no-store",
				[EDGE_CACHE_HEADER]: "BYPASS",
			});
		}

		return serveNotFoundHtml(request, this.env.ASSETS);
	}

	async getDiscoveryManifest(): Promise<BlogDiscoveryManifestV1> {
		const serialized = getBlogDiscoveryManifestJson();
		return parseBlogDiscoveryManifest(JSON.parse(serialized), serialized);
	}
}
