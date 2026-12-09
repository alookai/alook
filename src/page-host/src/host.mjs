import { Buffer } from "node:buffer";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { filterAlookActions, validateAlookActionCall } from "./actions.mjs";
import { alookUserId, alookWebFetch } from "./plugin.mjs";
import { renderPublicSharePageResponse, renderPublicShareUnavailableResponse } from "./public-shell.mjs";

const artifactIdPattern = /^art_[a-z0-9]{10,40}$/;
const shellPathPattern = /^\/a\/art_[a-z0-9]{10,40}$/;
const publicShareTokenPattern = /^[A-Za-z0-9_-]{43}$/;
const openAssertionNoncePattern = /^[A-Za-z0-9_-]{16,64}$/;
const OPEN_ASSERTION_MAX_TTL_MS = 120_000;
const USER_CACHE_TTL_MS = 300_000;
const USER_CACHE_MAX = 5_000;
const PUBLIC_EDGE_CACHE_TTL_S = 15;
const PLUGIN_KV_ID = "alook";
const usedAssertionNonces = new Map();
const userCache = new Map();
const registeredOpaques = new Set();
const cachedPublicUrlsByArtifact = new Map();
const privateHeaders = { "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };

export function resetHostMemoForTests() {
  usedAssertionNonces.clear();
  userCache.clear();
  registeredOpaques.clear();
  cachedPublicUrlsByArtifact.clear();
}

function getEdgeCache() {
  return typeof caches !== "undefined" && caches && caches.default ? caches.default : null;
}

function artifactIdFromContentHostname(hostname) {
  if (typeof hostname !== "string" || !hostname) return null;
  const label = hostname.split(".")[0]?.toLowerCase() ?? "";
  const base = label.includes("--") ? label.slice(0, label.indexOf("--")) : label;
  if (!base.startsWith("art-")) return null;
  const id = `art_${base.slice(4)}`;
  return artifactIdPattern.test(id) ? id : null;
}

function publicShareHostFromEnv(env) {
  const raw = typeof env?.ALOOK_PUBLIC_SHARE_ORIGIN === "string" ? env.ALOOK_PUBLIC_SHARE_ORIGIN.trim() : "";
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function recordPublicCacheUrl(artifactId, cacheUrl) {
  if (!artifactId || !cacheUrl) return;
  let set = cachedPublicUrlsByArtifact.get(artifactId);
  if (!set) {
    if (cachedPublicUrlsByArtifact.size >= 2_000) {
      cachedPublicUrlsByArtifact.delete(cachedPublicUrlsByArtifact.keys().next().value);
    }
    set = new Set();
    cachedPublicUrlsByArtifact.set(artifactId, set);
  }
  if (set.size >= 64) set.delete(set.values().next().value);
  set.add(cacheUrl);
}

async function purgeArtifactPublicCache(artifactId, extraUrls = []) {
  const cache = getEdgeCache();
  const urls = new Set(extraUrls.filter((u) => typeof u === "string" && u.length > 0));
  const tracked = cachedPublicUrlsByArtifact.get(artifactId);
  if (tracked) {
    for (const u of tracked) urls.add(u);
    cachedPublicUrlsByArtifact.delete(artifactId);
  }
  for (const key of [...registeredOpaques]) {
    if (key.startsWith(`${artifactId}:`)) registeredOpaques.delete(key);
  }
  if (!cache || urls.size === 0) return;
  await Promise.all([...urls].map((u) => cache.delete(u).catch(() => false)));
}

function isAllowedDirectFrameRequest(request, origins, selfOrigin) {
  const dest = request.headers.get("sec-fetch-dest");
  const site = request.headers.get("sec-fetch-site");
  if (dest === "document" || site === "same-origin") return true;
  const referer = request.headers.get("referer");
  if (!referer) return dest === null && site === null;
  try {
    const refOrigin = new URL(referer).origin;
    if (refOrigin === selfOrigin) return true;
    return origins.includes(refOrigin);
  } catch {
    return false;
  }
}

async function kvGet(catalog, key) {
  if (!catalog?.driver?.get) return null;
  try {
    const row = await catalog.driver.get(
      "SELECT value FROM plugin_kv WHERE plugin_id = ? AND key = ?",
      [PLUGIN_KV_ID, key],
    );
    return row && typeof row.value === "string" ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
}

async function kvSet(catalog, key, value) {
  if (!catalog?.driver?.run) return;
  try {
    await catalog.driver.run(
      "INSERT OR REPLACE INTO plugin_kv (plugin_id, key, value, expires_at) VALUES (?, ?, ?, NULL)",
      [PLUGIN_KV_ID, key, JSON.stringify(value)],
    );
  } catch { /* best-effort metadata cache */ }
}

async function kvDelete(catalog, key) {
  if (!catalog?.driver?.run) return;
  try {
    await catalog.driver.run(
      "DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?",
      [PLUGIN_KV_ID, key],
    );
  } catch { /* best-effort cleanup */ }
}

function publicShareTokenHash(token) {
  return createHash("sha256").update(token).digest("hex").slice(0, 24);
}

function isPublicSubject(subject) {
  return typeof subject === "string" && subject.startsWith("public:");
}

function makeEdgeResponse(body, response, cacheControl, extraHeaders = {}) {
  const headers = new Headers(response.headers);
  headers.set("cache-control", cacheControl);
  headers.delete("set-cookie");
  headers.delete("vary");
  for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

export function verifyOpenAssertion(token, secret, expectedOrigin, expectedArtifactId, nowMs = Date.now()) {
  if (typeof token !== "string" || token.length < 20 || token.length > 2048) return null;
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const encodedPayload = token.slice(0, dot);
  const encodedSig = token.slice(dot + 1);
  let givenSig;
  try { givenSig = Buffer.from(encodedSig, "base64url"); } catch { return null; }
  const expectedSig = createHmac("sha256", secret).update(encodedPayload).digest();
  if (givenSig.length !== expectedSig.length || !timingSafeEqual(givenSig, expectedSig)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")); } catch { return null; }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (payload.v !== 1 || payload.artifactId !== expectedArtifactId || payload.origin !== expectedOrigin) return null;
  if (typeof payload.subject !== "string" || !payload.subject || payload.subject.length > 128) return null;
  if (typeof payload.name !== "string" || payload.name.length > 256) return null;
  if (payload.role !== "editor" && payload.role !== "viewer") return null;
  if (typeof payload.nonce !== "string" || !openAssertionNoncePattern.test(payload.nonce)) return null;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowMs || payload.exp > nowMs + OPEN_ASSERTION_MAX_TTL_MS) return null;
  if (usedAssertionNonces.has(payload.nonce)) return null;
  if (usedAssertionNonces.size >= 10_000) {
    for (const [key, exp] of usedAssertionNonces) {
      if (exp <= nowMs) usedAssertionNonces.delete(key);
    }
    if (usedAssertionNonces.size >= 10_000) usedAssertionNonces.delete(usedAssertionNonces.keys().next().value);
  }
  usedAssertionNonces.set(payload.nonce, payload.exp);
  return { subject: payload.subject, name: payload.name, role: payload.role, artifactId: payload.artifactId };
}

function edgeCorsPreflight(request, appOrigin) {
  if (request.method !== "OPTIONS" || request.headers.get("origin") !== appOrigin) return null;
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": appOrigin,
      "access-control-allow-methods": "GET, POST",
      "access-control-allow-headers": "content-type",
      "access-control-expose-headers": "content-disposition, x-doc-export-notes",
      "access-control-max-age": "86400",
      "vary": "Origin",
    },
  });
}

function bootstrapErrorHtml(origins, message, status = 403, extra = {}) {
  const nonce = randomBytes(18).toString("base64url");
  const script = `try{if(window.parent&&window.parent!==window)window.parent.postMessage({openArtifact:'bootstrap_error',message:${JSON.stringify(message)}},'*');}catch{}document.body.textContent=${JSON.stringify(message)};`;
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Alook Page</title><body><script nonce="${nonce}">${script}</script>`;
  return new Response(html, {
    status,
    headers: {
      ...privateHeaders,
      ...extra,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors ${origins.join(" ")}`,
    },
  });
}

async function readOpenAssertion(request) {
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const bytes = await bodyBytes(request, 4096);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (contentType === "application/x-www-form-urlencoded") {
    return new URLSearchParams(text).get("assertion");
  }
  if (contentType === "application/json") {
    const parsed = JSON.parse(text);
    return typeof parsed?.assertion === "string" ? parsed.assertion : null;
  }
  return null;
}

export function isAllowedAppOriginRoute(method, pathname) {
  if (method === "GET" && shellPathPattern.test(pathname)) return true;
  if (method === "GET" && pathname === "/api/open-artifact.artifacts.boot") return true;
  if ((method === "GET" || method === "HEAD") && pathname === "/api/open-artifact.artifact.archive") return true;
  if ((method === "GET" || method === "HEAD") && pathname.startsWith("/_open-artifact/")) return true;
  if ((method === "GET" || method === "HEAD") && pathname === "/__open-artifact/health") return true;
  return false;
}

export function embedOrigins(value) {
  let origins;
  try { origins = JSON.parse(value); } catch { throw new Error("Invalid Alook embedding origins"); }
  if (!Array.isArray(origins) || origins.length === 0 || origins.length > 16) throw new Error("Invalid Alook embedding origins");
  return [...new Set(origins.map((value) => {
    if (typeof value !== "string") throw new Error("Invalid Alook embedding origin");
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname.endsWith(".localhost") || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    if (value !== url.origin || url.username || url.password || url.hostname.includes("*") || (url.protocol !== "https:" && !(url.protocol === "http:" && local))) throw new Error("Invalid Alook embedding origin");
    return url.origin;
  }))];
}

export function allowContentEmbedding(response, appOrigin, origins, hostname = "", options = {}) {
  const isStaticDirect = options.isStaticDirect === true || response.headers.get("x-alook-direct-static") === "1";
  const hasInternalHeaders = response.headers.has("x-alook-direct-static") || response.headers.has("x-alook-public");
  const csp = response.headers.get("content-security-policy");
  if (!csp) {
    if (!hasInternalHeaders && !isStaticDirect) return response;
    const headers = new Headers(response.headers);
    headers.delete("x-alook-direct-static");
    headers.delete("x-alook-public");
    if (isStaticDirect && response.headers.get("content-type")?.includes("text/html")) {
      headers.set("content-security-policy", `frame-ancestors ${origins.join(" ")}`);
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
  let changed = hasInternalHeaders;
  let hasFrameAncestors = false;
  const directives = csp.split(";").map((value) => value.trim()).filter(Boolean).map((directive) => {
    if (!/^frame-ancestors\s+/i.test(directive)) return directive;
    hasFrameAncestors = true;
    const tokens = directive.split(/\s+/).slice(1);
    if (!tokens.includes(appOrigin) && !isStaticDirect) return directive;
    changed = true;
    return `frame-ancestors ${[...new Set([...tokens, ...origins])].join(" ")}`;
  });
  const isOpaquePageHost = typeof hostname === "string" && hostname.split(".")[0].includes("--");
  if (!hasFrameAncestors && isStaticDirect && response.headers.get("content-type")?.includes("text/html")) {
    directives.push(`frame-ancestors ${origins.join(" ")}`);
    changed = true;
  } else if (!hasFrameAncestors && !isOpaquePageHost && response.headers.get("content-type")?.includes("text/html") && directives.some((d) => /^frame-src\s+/i.test(d))) {
    directives.push(`frame-ancestors ${[...new Set([appOrigin, ...origins])].join(" ")}`);
    changed = true;
  }
  if (!changed) return response;
  const headers = new Headers(response.headers);
  headers.delete("x-alook-direct-static");
  headers.delete("x-alook-public");
  headers.set("content-security-policy", directives.join("; "));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function allowShellEmbedding(response, origins) {
  if (response.status !== 200 || !response.headers.get("content-type")?.includes("text/html")) return response;
  const headers = new Headers(response.headers);
  const csp = headers.get("content-security-policy");
  if (!csp) throw new Error("Missing upstream Shell CSP");
  const directives = csp.split(";").map((value) => value.trim()).filter(Boolean).filter((value) => !/^frame-ancestors(?:\s|$)/i.test(value));
  directives.push(`frame-ancestors ${origins.join(" ")}`);
  headers.set("content-security-policy", directives.join("; "));
  headers.delete("x-frame-options");
  headers.set("cache-control", "private, no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(value, status = 200, extra = {}) {
  return Response.json(value, { status, headers: { ...privateHeaders, ...extra } });
}

async function bodyBytes(request, limit) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw Object.assign(new Error("Page request too large"), { status: 413 });
  const reader = request.body?.getReader();
  if (!reader) throw Object.assign(new Error("Missing Page request body"), { status: 400 });
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw Object.assign(new Error("Page request too large"), { status: 413 });
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function bodyJson(request, limit = 4096) {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await bodyBytes(request, limit))); }
  catch (error) { if (error.status) throw error; throw Object.assign(new Error("Invalid Page request"), { status: 400 }); }
}

function serviceAuthorized(request, secret) {
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) return false;
  const given = request.headers.get("authorization");
  if (!given?.startsWith("Bearer ")) return false;
  return timingSafeEqual(createHash("sha256").update(given.slice(7)).digest(), createHash("sha256").update(secret).digest());
}

function webFetch(env, path, body) {
  return alookWebFetch(env, new URL(path, env.ALOOK_WEB_ORIGIN), {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.ALOOK_PAGE_SERVICE_KEY}` },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
}

async function ensureUser(catalog, subject, name) {
  const id = alookUserId(subject);
  const now = Date.now();
  const cached = userCache.get(id);
  if (cached && cached.until > now && cached.user.name === name && !cached.user.disabledAt) {
    return cached.user;
  }
  let user = await catalog.getUser(id);
  if (!user) {
    try { user = await catalog.createUser({ id, name, siteRole: "member" }); }
    catch (error) { user = await catalog.getUser(id); if (!user) throw error; }
  }
  if (user.disabledAt) {
    userCache.delete(id);
    throw Object.assign(new Error("Page account disabled"), { status: 403 });
  }
  if (user.name !== name) user = await catalog.updateUser(id, { name });
  if (userCache.size >= USER_CACHE_MAX) userCache.delete(userCache.keys().next().value);
  userCache.set(id, { user, until: now + USER_CACHE_TTL_MS });
  return user;
}

async function resolveStaticMeta(site, catalog, artifact, userId, role) {
  const stored = await kvGet(catalog, `meta:${artifact.id}`);
  if (stored && typeof stored.rev === "number" && (artifact.type !== "page" || typeof stored.staticPage === "boolean")) {
    return stored;
  }
  if (artifact.type !== "page") {
    const meta = { staticPage: false, ver: "", rev: 1 };
    await kvSet(catalog, `meta:${artifact.id}`, meta);
    return meta;
  }
  const room = site.room?.(artifact.id);
  if (!room?.warm) return { staticPage: false, ver: "", rev: 1 };
  const warmed = await room.warm(userId, role, { registerOpaque: true, includeMeta: true }).catch(() => null);
  if (!warmed || typeof warmed.staticPage !== "boolean") return { staticPage: false, ver: "", rev: 1 };
  if (warmed.opaque) registeredOpaques.add(`${artifact.id}:${warmed.opaque}`);
  const meta = { staticPage: warmed.staticPage, ver: typeof warmed.ver === "string" ? warmed.ver : "", rev: 1 };
  await kvSet(catalog, `meta:${artifact.id}`, meta);
  return meta;
}

async function mintDirectForSubject(site, catalog, ctx, input) {
  const [user, artifact] = await Promise.all([
    ensureUser(catalog, input.subject, input.name),
    catalog.getArtifact(input.artifactId),
  ]);
  if (!artifact || artifact.trashedAt !== null) return null;
  const principal = { kind: "user", id: user.id, name: user.name, siteRole: user.siteRole ?? "member" };
  const isPublic = input.isPublic === true || isPublicSubject(input.subject);
  const meta = await resolveStaticMeta(site, catalog, artifact, user.id, input.role);
  const minted = await site.mintDirectPageUrl(ctx, {
    artifact,
    principal,
    role: input.role,
    staticDirectMeta: meta,
    isPublic,
  });
  const room = site.room?.(artifact.id);
  if (room?.warm) {
    const needsOpaqueSync = minted.staticDirect && minted.opaque && !registeredOpaques.has(`${artifact.id}:${minted.opaque}`);
    if (needsOpaqueSync) {
      await room.warm(user.id, input.role, { registerOpaque: true }).catch(() => {});
      registeredOpaques.add(`${artifact.id}:${minted.opaque}`);
    } else {
      const warm = room.warm(user.id, input.role, { registerOpaque: Boolean(minted.staticDirect) })
        .then((res) => { if (res?.opaque) registeredOpaques.add(`${artifact.id}:${res.opaque}`); })
        .catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(warm);
    }
  }
  return {
    directUrl: minted.directUrl,
    contentOrigin: minted.contentOrigin,
    artifactId: artifact.id,
    type: artifact.type,
    staticDirect: Boolean(minted.staticDirect),
    contentVersion: minted.contentVersion || "",
  };
}

async function handlePublicShareHostRequest(request, url, env, ctx, site) {
  if (request.method === "GET" && url.pathname === "/robots.txt") {
    return new Response("User-agent: *\nDisallow: /\n", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" },
    });
  }
  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/favicon.ico") {
    return new Response(null, {
      status: 204,
      headers: { "cache-control": "public, max-age=86400" },
    });
  }
  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/alook.svg" && env.ASSETS) {
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) return asset;
  }
  const viewerTokenMatch = /^\/api\/public\/pages\/([A-Za-z0-9_-]{43})\/viewer-token$/.exec(url.pathname);
  if (viewerTokenMatch && request.method === "POST") {
    const token = viewerTokenMatch[1];
    const tokenHash = publicShareTokenHash(token);
    const catalog = await site.ready();
    let pub = await kvGet(catalog, `pub:${tokenHash}`);
    if (!pub) {
      const resolved = await webFetch(env, "/api/community/pages/public-resolve", { token });
      if (resolved.status === 404) return json({ error: "Page not found" }, 404);
      if (!resolved.ok) return json({ error: "Page host unavailable" }, 503);
      const data = await bodyJson(resolved);
      if (!data?.artifactId || data.publicTokenHash !== tokenHash) return json({ error: "Page not found" }, 404);
      pub = { artifactId: data.artifactId, title: String(data.title ?? "Alook Page"), type: String(data.type ?? "page"), tokenHash };
      await Promise.all([
        kvSet(catalog, `pub:${tokenHash}`, pub),
        kvSet(catalog, `pub-art:${pub.artifactId}`, { tokenHash }),
      ]);
    }
    const minted = await mintDirectForSubject(site, catalog, ctx, {
      artifactId: pub.artifactId,
      subject: `public:${tokenHash}`,
      name: "Guest",
      role: "viewer",
      isPublic: true,
    });
    if (!minted) return json({ error: "Page not found" }, 404);
    return json({
      embedUrl: `${site.config.appOrigin}/alook/open/${encodeURIComponent(minted.artifactId)}`,
      directUrl: minted.directUrl,
      contentOrigin: minted.contentOrigin,
      staticDirect: minted.staticDirect,
      contentVersion: minted.contentVersion,
      allowedOrigins: [site.config.appOrigin, minted.contentOrigin],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return renderPublicShareUnavailableResponse(404);
  }
  const rawToken = url.pathname.startsWith("/p/") ? url.pathname.slice(3) : url.pathname.slice(1);
  if (!publicShareTokenPattern.test(rawToken)) {
    return renderPublicShareUnavailableResponse(404);
  }
  const tokenHash = publicShareTokenHash(rawToken);
  const cache = getEdgeCache();
  const shellCacheUrl = `${url.origin}/__alook_edge/shell/${tokenHash}`;
  if (cache) {
    const hit = await cache.match(shellCacheUrl);
    if (hit) {
      const headers = new Headers(hit.headers);
      headers.set("cache-control", "private, no-store");
      headers.set("x-alook-cache", "HIT");
      return new Response(request.method === "HEAD" ? null : hit.body, { status: hit.status, statusText: hit.statusText, headers });
    }
  }
  const catalog = await site.ready();
  let pub = await kvGet(catalog, `pub:${tokenHash}`);
  if (!pub) {
    const resolved = await webFetch(env, "/api/community/pages/public-resolve", { token: rawToken });
    if (resolved.status === 404) {
      await resolved.body?.cancel?.().catch(() => {});
      return renderPublicShareUnavailableResponse(404);
    }
    if (!resolved.ok) {
      await resolved.body?.cancel?.().catch(() => {});
      return renderPublicShareUnavailableResponse(503);
    }
    const data = await bodyJson(resolved);
    if (!data?.artifactId || !artifactIdPattern.test(data.artifactId) || data.publicTokenHash !== tokenHash) {
      return renderPublicShareUnavailableResponse(404);
    }
    pub = { artifactId: data.artifactId, title: String(data.title ?? "Alook Page"), type: String(data.type ?? "page"), tokenHash };
    await Promise.all([
      kvSet(catalog, `pub:${tokenHash}`, pub),
      kvSet(catalog, `pub-art:${pub.artifactId}`, { tokenHash, shellCacheUrl }),
    ]);
  }
  const minted = await mintDirectForSubject(site, catalog, ctx, {
    artifactId: pub.artifactId,
    subject: `public:${tokenHash}`,
    name: "Guest",
    role: "viewer",
    isPublic: true,
  });
  if (!minted) {
    await kvDelete(catalog, `pub:${tokenHash}`);
    return renderPublicShareUnavailableResponse(404);
  }
  const response = renderPublicSharePageResponse({
    token: rawToken,
    title: pub.title,
    pageOrigin: site.config.appOrigin,
    directUrl: minted.directUrl,
    contentOrigin: minted.contentOrigin,
    staticDirect: minted.staticDirect,
  }, { "x-alook-cache": "MISS" });
  if (cache && request.method === "GET") {
    const bodyBuf = await response.arrayBuffer();
    recordPublicCacheUrl(pub.artifactId, shellCacheUrl);
    const cachePut = Promise.all([
      cache.put(shellCacheUrl, makeEdgeResponse(bodyBuf, response, `public, max-age=${PUBLIC_EDGE_CACHE_TTL_S}`)).catch(() => {}),
      kvSet(catalog, `pub-art:${pub.artifactId}`, { tokenHash, shellCacheUrl, contentCacheUrl: minted.directUrl }),
    ]);
    if (ctx?.waitUntil) ctx.waitUntil(cachePut);
    else await cachePut;
    return new Response(bodyBuf, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
  return request.method === "HEAD" ? new Response(null, { status: response.status, headers: response.headers }) : response;
}

export function pageSessionCookie(cookie, origin) {
  if (new URL(origin).protocol !== "https:") return cookie;
  let value = cookie.replace(/;\s*SameSite=[^;]+/i, "; SameSite=None");
  if (!/;\s*SameSite=/i.test(value)) value += "; SameSite=None";
  if (!/;\s*Secure(?:;|$)/i.test(value)) value += "; Secure";
  return /;\s*Partitioned(?:;|$)/i.test(value) ? value : `${value}; Partitioned`;
}

export function adaptSessionResponse(response, origin) {
  if (new URL(origin).protocol !== "https:" || !response.headers.has("set-cookie")) return response;
  const headers = new Headers(response.headers);
  const cookies = headers.getSetCookie();
  headers.delete("set-cookie");
  for (const cookie of cookies) headers.append("set-cookie", /^(?:__Host-)?oa_session=/.test(cookie) ? pageSessionCookie(cookie, origin) : cookie);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers, ...(response.webSocket ? { webSocket: response.webSocket } : {}) });
}

function contentPreconnectOrigin(contentOrigin, artifactId) {
  if (typeof contentOrigin !== "string" || !contentOrigin) return null;
  try {
    const url = new URL(contentOrigin.replace("{id}", artifactId.replace("_", "-")));
    if (url.username || url.password || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function shellPreloadLinks(shellHtml) {
  if (typeof shellHtml !== "string" || !shellHtml) return "";
  const seen = new Set();
  const links = [];
  for (const match of shellHtml.matchAll(/(?:href|src)="(\/_open-artifact\/shell\/assets\/[A-Za-z0-9._-]+\.(?:css|js))"/g)) {
    const asset = match[1];
    if (seen.has(asset)) continue;
    seen.add(asset);
    if (asset.endsWith(".css")) links.push(`<link rel="preload" as="style" href="${asset}">`);
    else links.push(`<link rel="modulepreload" href="${asset}" crossorigin>`);
    if (links.length >= 8) break;
  }
  return links.join("");
}

function bootstrap(artifactId, origins, hints = {}) {
  const nonce = randomBytes(18).toString("base64url");
  const preconnect = contentPreconnectOrigin(hints.contentOrigin, artifactId);
  const preconnectTag = preconnect ? `<link rel="preconnect" href="${preconnect}">` : "";
  const preloadTags = shellPreloadLinks(hints.shellHtml);
  const script = `
const ticket = new URLSearchParams(location.hash.slice(1)).get('ticket');
history.replaceState(null, '', location.pathname);
fetch('/alook/session', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ticket,artifactId:${JSON.stringify(artifactId)}})})
.then(async response => { if (!response.ok) throw new Error('This Page could not be opened. Return to Alook and try again.'); location.replace('/a/'+${JSON.stringify(artifactId)}); })
.catch(error => { try { if (window.parent && window.parent !== window) window.parent.postMessage({openArtifact:'bootstrap_error',message:error.message}, '*'); } catch {} document.body.textContent=error.message; });`;
  const connectSrc = preconnect ? `'self' ${preconnect}` : "'self'";
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Alook Page</title>${preconnectTag}${preloadTags}<body><script nonce="${nonce}">${script}</script>`;
  return new Response(html, { headers: { ...privateHeaders, "content-type": "text/html; charset=utf-8", "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}' 'self'; style-src 'self'; connect-src ${connectSrc}; base-uri 'none'; form-action 'none'; frame-ancestors ${origins.join(" ")}` } });
}

export async function handlePageHostRequest(request, env, ctx, { site, startSession, actionsOfType, purgeArtifact }) {
  const url = new URL(request.url);
  if (!site.config || site.configError) return json({ error: "Page host unavailable" }, 503);
  let sessionTiming;
  try {
    const origins = embedOrigins(env.ALOOK_EMBED_ORIGINS);
    const publicShareHost = publicShareHostFromEnv(env);
    if (publicShareHost && url.hostname.toLowerCase() === publicShareHost && url.origin !== site.config.appOrigin) {
      return handlePublicShareHostRequest(request, url, env, ctx, site);
    }
    if (url.origin !== site.config.appOrigin) {
      const preflight = edgeCorsPreflight(request, site.config.appOrigin);
      if (preflight) return preflight;
      if (
        (request.method === "GET" || request.method === "HEAD")
        && (url.pathname.startsWith("/_open-artifact/frame/") || url.pathname.startsWith("/_open-artifact/editors/_shared/assets/"))
        && env.ASSETS
      ) {
        const asset = await env.ASSETS.fetch(request);
        if (asset.status !== 404) return asset;
      }
      const isWebsocket = request.headers.get("upgrade")?.toLowerCase() === "websocket";
      const cache = !isWebsocket ? getEdgeCache() : null;
      const cacheableMethod = !isWebsocket && (request.method === "GET" || request.method === "HEAD");
      const cacheKeyUrl = cache && cacheableMethod ? `${url.origin}${url.pathname}${url.search}` : null;
      if (cache && cacheKeyUrl) {
        const hit = await cache.match(cacheKeyUrl);
        if (hit) {
          const isCachedStatic = hit.headers.get("x-alook-edge-static") === "1";
          if (isCachedStatic && !isAllowedDirectFrameRequest(request, origins, url.origin)) {
            return new Response("Forbidden\n", { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
          }
          const headers = new Headers(hit.headers);
          const isCachedImmutable = headers.get("x-alook-edge-immutable") === "1";
          headers.delete("x-alook-edge-static");
          headers.delete("x-alook-edge-immutable");
          headers.delete("x-alook-public");
          headers.delete("x-alook-direct-static");
          headers.set("cache-control", isCachedImmutable ? "private, max-age=31536000, immutable" : "no-cache");
          headers.set("x-alook-cache", "HIT");
          return new Response(request.method === "HEAD" ? null : hit.body, { status: hit.status, statusText: hit.statusText, headers });
        }
      }
      const raw = await site.fetch(request, ctx);
      if (raw.status === 101) return raw;
      const isPublic = raw.headers.get("x-alook-public") === "1";
      const isStaticDirect = raw.headers.get("x-alook-direct-static") === "1";
      const out = allowContentEmbedding(raw, site.config.appOrigin, origins, url.hostname, { isStaticDirect });
      if (cache && cacheKeyUrl && request.method === "GET" && out.status === 200 && isPublic) {
        const bodyBuf = await out.arrayBuffer();
        const artifactId = artifactIdFromContentHostname(url.hostname);
        if (artifactId) recordPublicCacheUrl(artifactId, cacheKeyUrl);
        const isImmutable = out.headers.get("cache-control")?.includes("immutable") ?? false;
        // Always cap Cloudflare per-POP caches.default TTL to PUBLIC_EDGE_CACHE_TTL_S so
        // revocation/deletion converges quickly across all POPs, even for immutable /_f/<ver>/* assets.
        const edgeCopy = makeEdgeResponse(
          bodyBuf,
          out,
          `public, max-age=${PUBLIC_EDGE_CACHE_TTL_S}`,
          {
            ...(isStaticDirect ? { "x-alook-edge-static": "1" } : {}),
            ...(isImmutable ? { "x-alook-edge-immutable": "1" } : {}),
          },
        );
        const putTask = cache.put(cacheKeyUrl, edgeCopy).catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(putTask);
        else await putTask;
        const clientHeaders = new Headers(out.headers);
        if (isImmutable) clientHeaders.set("cache-control", "private, max-age=31536000, immutable");
        clientHeaders.set("x-alook-cache", "MISS");
        return new Response(bodyBuf, { status: out.status, statusText: out.statusText, headers: clientHeaders });
      }
      if (cacheKeyUrl) {
        const headers = new Headers(out.headers);
        headers.set("x-alook-cache", isPublic ? "MISS" : "BYPASS");
        return new Response(out.body, { status: out.status, statusText: out.statusText, headers });
      }
      return out;
    }
    const directOpen = /^\/alook\/direct-open\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (directOpen && request.method === "POST") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      const started = performance.now();
      const timings = [];
      sessionTiming = () => [...timings, `alook_direct;dur=${Math.max(0, performance.now() - started).toFixed(1)}`].join(", ");
      const measure = async (name, action) => {
        const phaseStarted = performance.now();
        try { return await action(); }
        finally { timings.push(`${name};dur=${Math.max(0, performance.now() - phaseStarted).toFixed(1)}`); }
      };
      const body = await bodyJson(request, 4096);
      const subject = typeof body.subject === "string" ? body.subject : "";
      const name = typeof body.name === "string" ? body.name.slice(0, 256) : "";
      const role = body.role === "editor" || body.role === "viewer" ? body.role : null;
      if (!subject || subject.length > 128 || !role) return json({ error: "Invalid direct open request" }, 400);
      const catalog = await measure("oa_catalog", () => site.ready());
      const minted = await measure("oa_mint", () => mintDirectForSubject(site, catalog, ctx, {
        artifactId: directOpen[1],
        subject,
        name,
        role,
        isPublic: isPublicSubject(subject),
      }));
      if (!minted) return json({ error: "Page not found" }, 404, { "server-timing": sessionTiming() });
      return json(minted, 200, { "server-timing": sessionTiming() });
    }
    const publicShareSync = /^\/alook\/public-share\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (publicShareSync && request.method === "POST") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      const body = await bodyJson(request, 4096);
      const tokenHash = typeof body.tokenHash === "string" && /^[a-f0-9]{24}$/.test(body.tokenHash) ? body.tokenHash : null;
      if (!tokenHash) return json({ error: "Invalid public share payload" }, 400);
      const catalog = await site.ready();
      const [prev, artifact] = await Promise.all([
        kvGet(catalog, `pub-art:${publicShareSync[1]}`),
        catalog.getArtifact(publicShareSync[1]),
      ]);
      const title = typeof body.title === "string" && body.title.trim() ? body.title.slice(0, 256) : (artifact?.title || "Alook Page");
      const type = typeof body.type === "string" && body.type.trim() ? body.type.slice(0, 64) : (artifact?.type || "page");
      if (prev?.tokenHash && prev.tokenHash !== tokenHash) {
        await kvDelete(catalog, `pub:${prev.tokenHash}`);
      }
      await purgeArtifactPublicCache(publicShareSync[1], [prev?.shellCacheUrl, prev?.contentCacheUrl]);
      await Promise.all([
        kvSet(catalog, `pub:${tokenHash}`, { artifactId: publicShareSync[1], title, type, tokenHash }),
        kvSet(catalog, `pub-art:${publicShareSync[1]}`, { tokenHash }),
      ]);
      const publicUser = await ensureUser(catalog, `public:${tokenHash}`, "Guest");
      if (artifact && artifact.trashedAt === null) {
        await resolveStaticMeta(site, catalog, artifact, publicUser.id, "viewer");
      }
      return json({ synced: true });
    }
    const open = /^\/alook\/open\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (open && request.method === "GET") return bootstrap(open[1], origins, { contentOrigin: site.config.contentOrigin, shellHtml: site.build?.shellHtml });
    if (open && request.method === "POST") {
      const requestOrigin = request.headers.get("origin");
      if (!requestOrigin || !origins.includes(requestOrigin)) return json({ error: "Forbidden" }, 403);
      const started = performance.now();
      const timings = [];
      sessionTiming = () => [...timings, `alook_open;dur=${Math.max(0, performance.now() - started).toFixed(1)}`].join(", ");
      const measure = async (name, action) => {
        const phaseStarted = performance.now();
        try { return await action(); }
        finally { timings.push(`${name};dur=${Math.max(0, performance.now() - phaseStarted).toFixed(1)}`); }
      };
      let assertion = null;
      try { assertion = await readOpenAssertion(request); } catch { assertion = null; }
      const verified = verifyOpenAssertion(assertion, env.ALOOK_PAGE_SERVICE_KEY, url.origin, open[1]);
      if (!verified) return bootstrapErrorHtml(origins, "This Page could not be opened. Return to Alook and try again.", 403, { "server-timing": sessionTiming() });
      const catalog = await measure("oa_catalog", () => site.ready());
      const [user, artifact, epoch] = await measure("oa_lookup", () => Promise.all([
        ensureUser(catalog, verified.subject, verified.name.slice(0, 256)),
        catalog.getArtifact(open[1]),
        typeof catalog.siteEpoch === "function" ? catalog.siteEpoch() : Promise.resolve(1),
      ]));
      if (!artifact || artifact.trashedAt !== null) {
        return bootstrapErrorHtml(origins, "This Page could not be opened. Return to Alook and try again.", 404, { "server-timing": sessionTiming() });
      }
      const principal = { kind: "user", id: user.id, name: user.name, siteRole: user.siteRole ?? "member" };
      site.access?.prime?.(artifact.id, { kind: "user", id: user.id }, verified.role, artifact, epoch, principal);
      const warm = site.room?.(artifact.id)?.warm?.(user.id, verified.role)?.catch?.(() => {});
      if (warm) ctx?.waitUntil?.(warm);
      const cookie = await measure("oa_session", () => startSession(user, request, { catalog, config: site.config, now: () => new Date(), log: () => {} }));
      const setCookie = pageSessionCookie(cookie, url.origin);
      const preconnect = contentPreconnectOrigin(site.config.contentOrigin, artifact.id);
      const shellResponse = await measure("oa_shell", () => site.renderDirectShell(ctx, {
        artifact,
        principal,
        role: verified.role,
        embedHosts: origins,
        setCookie,
        preconnect,
      }));
      const framed = allowShellEmbedding(shellResponse, origins);
      const headers = new Headers(framed.headers);
      headers.set("server-timing", sessionTiming());
      return new Response(framed.body, { status: framed.status, statusText: framed.statusText, headers });
    }
    if (url.pathname === "/api/open-artifact.embed" && request.method === "GET") return json({ hosts: origins });
    if (url.pathname === "/alook/session" && request.method === "POST") {
      if (request.headers.get("origin") !== url.origin || !request.headers.get("content-type")?.startsWith("application/json")) return json({ error: "Forbidden" }, 403);
      const body = await bodyJson(request);
      if (typeof body.ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(body.ticket) || !artifactIdPattern.test(body.artifactId)) return json({ error: "Invalid viewer ticket" }, 400);
      const started = performance.now();
      const timings = [];
      sessionTiming = () => [...timings, `alook_session;dur=${Math.max(0, performance.now() - started).toFixed(1)}`].join(", ");
      const measure = async (name, action) => {
        const phaseStarted = performance.now();
        try { return await action(); }
        finally { timings.push(`${name};dur=${Math.max(0, performance.now() - phaseStarted).toFixed(1)}`); }
      };
      const catalogPromise = measure("oa_catalog", () => site.ready());
      catalogPromise.catch(() => {});
      const response = await measure("alook_exchange", () => webFetch(env, "/api/community/pages/viewer-exchange", { ticket: body.ticket, origin: url.origin }));
      if (!response.ok) return json({ error: "Page access expired" }, response.status === 404 ? 404 : 503, { "server-timing": sessionTiming() });
      const identity = await bodyJson(response);
      if (typeof identity.subject !== "string" || !identity.subject || identity.subject.length > 128 || typeof identity.name !== "string" || identity.artifactId !== body.artifactId) return json({ error: "Invalid Page identity" }, 403, { "server-timing": sessionTiming() });
      const catalog = await catalogPromise;
      const user = await measure("oa_user", () => ensureUser(catalog, identity.subject, identity.name.slice(0, 256)));
      if (identity.role === "editor" || identity.role === "viewer") {
        const warm = site.room?.(body.artifactId)?.warm?.(user.id, identity.role)?.catch?.(() => {});
        if (warm) ctx?.waitUntil?.(warm);
      }
      const cookie = await measure("oa_session", () => startSession(user, request, { catalog, config: site.config, now: () => new Date(), log: () => {} }));
      return json({ ok: true }, 200, { "set-cookie": pageSessionCookie(cookie, url.origin), "server-timing": sessionTiming() });
    }
    const invalidation = /^\/alook\/invalidate\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (invalidation && request.method === "POST") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      const artId = invalidation[1];
      site.access?.invalidate?.(artId);
      const catalog = await site.ready().catch(() => null);
      const [pubArt, prevMeta] = catalog
        ? await Promise.all([kvGet(catalog, `pub-art:${artId}`), kvGet(catalog, `meta:${artId}`)])
        : [null, null];
      if (catalog && pubArt?.tokenHash) {
        await Promise.all([
          kvDelete(catalog, `pub:${pubArt.tokenHash}`),
          kvDelete(catalog, `pub-art:${artId}`),
        ]);
      }
      if (catalog && prevMeta && typeof prevMeta.rev === "number") {
        await kvSet(catalog, `meta:${artId}`, { ...prevMeta, rev: prevMeta.rev + 1 });
      }
      await Promise.all([
        purgeArtifactPublicCache(artId, [pubArt?.shellCacheUrl, pubArt?.contentCacheUrl]),
        site.room?.(artId)?.refresh?.().catch(() => {}),
      ]);
      return json({ invalidated: true });
    }
    const deletion = /^\/alook\/resources\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (deletion && request.method === "DELETE") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      const subject = request.headers.get("x-alook-subject");
      if (!subject) return json({ error: "Unauthorized" }, 401);
      const legacySubject = request.headers.get("x-alook-legacy-subject");
      const catalog = await site.ready();
      const artifact = await catalog.getArtifact(deletion[1]);
      const allowedOwners = new Set([alookUserId(subject), ...(legacySubject ? [alookUserId(legacySubject)] : [])]);
      if (artifact && !allowedOwners.has(artifact.ownerUser)) return json({ error: "Page not found" }, 404);
      if (artifact) {
        site.access?.invalidate?.(artifact.id);
        const pubArt = await kvGet(catalog, `pub-art:${artifact.id}`);
        await Promise.all([
          pubArt?.tokenHash ? kvDelete(catalog, `pub:${pubArt.tokenHash}`) : Promise.resolve(),
          kvDelete(catalog, `pub-art:${artifact.id}`),
          kvDelete(catalog, `meta:${artifact.id}`),
          purgeArtifactPublicCache(artifact.id, [pubArt?.shellCacheUrl, pubArt?.contentCacheUrl]),
        ]);
        await catalog.trashArtifact(artifact.id);
        await purgeArtifact(catalog, id => site.removeArtifact(id), { id: artifact.id, actor: { kind: "user", id: artifact.ownerUser }, reason: "owner" });
      }
      return json({ deleted: true });
    }
    const operation = /^\/alook\/operate\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (operation && request.method === "POST") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      const subject = request.headers.get("x-alook-subject");
      if (!subject) return json({ error: "Unauthorized" }, 401);
      const catalog = await site.ready();
      const artifact = await catalog.getArtifact(operation[1]);
      if (!artifact || artifact.trashedAt !== null) return json({ error: "Page not found" }, 404);
      const body = await bodyJson(request, 2 * 1024 * 1024);
      const access = await webFetch(env, "/api/community/pages/access", { subject, artifactId: artifact.id });
      if (!access.ok) { await access.body?.cancel(); return json({ error: "Page access unavailable" }, 503); }
      const { role } = await bodyJson(access);
      if (role !== "editor" && role !== "viewer") return json({ error: "Page not found" }, 404);
      if ((body.kind === "write" || body.kind === "action") && role !== "editor") return json({ error: "Page is read only" }, 403);
      const room = site.room(artifact.id);
      if (body.kind === "actions") return json({ actions: filterAlookActions(artifact.type, actionsOfType(artifact.type)) });
      if (body.kind === "manifest") return json({ files: await room.manifest() });
      if (body.kind === "read" && typeof body.path === "string") {
        const file = await room.readFile(body.path);
        if (file && file.bytes.byteLength > 1024 * 1024) return json({ error: "Page file exceeds the 1 MiB read limit" }, 413);
        return file ? json({ content: Buffer.from(file.bytes).toString("base64"), etag: file.etag }) : json({ error: "File not found" }, 404);
      }
      if (body.kind === "write" && Array.isArray(body.writes) && body.writes.length > 0 && body.writes.length <= 16 && body.writes.every(write => Object.hasOwn(write, "if_match"))) {
        const results = await room.writeFiles(body.writes, "agent");
        const [prevMeta, pubArt, freshMeta] = await Promise.all([
          kvGet(catalog, `meta:${artifact.id}`),
          kvGet(catalog, `pub-art:${artifact.id}`),
          artifact.type === "page" && room.alookMeta ? room.alookMeta().catch(() => null) : Promise.resolve(null),
        ]);
        const nextRev = (typeof prevMeta?.rev === "number" ? prevMeta.rev : 1) + 1;
        await Promise.all([
          kvSet(catalog, `meta:${artifact.id}`, {
            staticPage: freshMeta ? freshMeta.staticPage : Boolean(prevMeta?.staticPage),
            ver: freshMeta ? freshMeta.ver : (typeof prevMeta?.ver === "string" ? prevMeta.ver : ""),
            rev: nextRev,
          }),
          purgeArtifactPublicCache(artifact.id, [pubArt?.shellCacheUrl, pubArt?.contentCacheUrl]),
        ]);
        return json({ results });
      }
      if (body.kind === "action" && typeof body.name === "string" && body.args && typeof body.args === "object") {
        const actionError = validateAlookActionCall(artifact.type, body.name, body.args);
        if (actionError) return json({ error: actionError }, 400);
        const result = await room.action(body.name, body.args);
        const [prevMeta, pubArt, freshMeta] = await Promise.all([
          kvGet(catalog, `meta:${artifact.id}`),
          kvGet(catalog, `pub-art:${artifact.id}`),
          artifact.type === "page" && room.alookMeta ? room.alookMeta().catch(() => null) : Promise.resolve(null),
        ]);
        const nextRev = (typeof prevMeta?.rev === "number" ? prevMeta.rev : 1) + 1;
        await Promise.all([
          kvSet(catalog, `meta:${artifact.id}`, {
            staticPage: freshMeta ? freshMeta.staticPage : Boolean(prevMeta?.staticPage),
            ver: freshMeta ? freshMeta.ver : (typeof prevMeta?.ver === "string" ? prevMeta.ver : ""),
            rev: nextRev,
          }),
          purgeArtifactPublicCache(artifact.id, [pubArt?.shellCacheUrl, pubArt?.contentCacheUrl]),
        ]);
        return json({ result });
      }
      return json({ error: "Invalid Page operation" }, 400);
    }
    const upload = /^\/alook\/import\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (upload && request.method === "POST") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      const subject = request.headers.get("x-alook-subject");
      if (!subject || !/^[A-Za-z0-9_-]{1,128}$/.test(subject)) return json({ error: "Invalid publisher" }, 400);
      const catalog = await site.ready();
      const owner = await ensureUser(catalog, subject, "Alook bot");
      const existing = await catalog.getArtifact(upload[1]);
      if (existing) return existing.ownerUser === owner.id && existing.trashedAt === null
        ? json({ artifactId: existing.id, type: existing.type, title: existing.title })
        : json({ error: "Page id conflict" }, 409);
      if (!request.headers.get("content-type")?.startsWith("application/zip")) return json({ error: "Expected a Page zip archive" }, 415);
      const bytes = await bodyBytes(request, 16 * 1024 * 1024);
      const imported = await site.services(ctx).importArchive(upload[1], bytes);
      if (!site.typeInfo(imported.type)) { await site.removeArtifact(upload[1]); return json({ error: "Unsupported Page type" }, 400); }
      let artifact;
      try {
        artifact = await catalog.createArtifact({ id: upload[1], type: imported.type, title: imported.title.trim().slice(0, 256) || "Untitled", ownerUser: owner.id, generalAccess: "restricted" });
      } catch (error) {
        artifact = await catalog.getArtifact(upload[1]);
        if (!artifact || artifact.ownerUser !== owner.id || artifact.trashedAt !== null) throw error;
      }
      if (artifact.type === "page" && site.room?.(artifact.id)?.alookMeta) {
        const meta = await site.room(artifact.id).alookMeta().catch(() => null);
        if (meta) await kvSet(catalog, `meta:${artifact.id}`, { staticPage: meta.staticPage, ver: meta.ver, rev: 1 });
      } else {
        await kvSet(catalog, `meta:${artifact.id}`, { staticPage: false, ver: "", rev: 1 });
      }
      return json({ artifactId: artifact.id, type: artifact.type, title: artifact.title }, 201);
    }
    if (!isAllowedAppOriginRoute(request.method, url.pathname)) {
      return json({ error: "Not found" }, 404);
    }
    const response = adaptSessionResponse(await site.fetch(request, ctx), url.origin);
    return shellPathPattern.test(url.pathname) ? allowShellEmbedding(response, origins) : response;
  } catch (error) {
    const status = error && typeof error === "object" && Number.isInteger(error.status) ? error.status : 503;
    return json({ error: status === 413 ? "Page request too large" : "Page host unavailable" }, status, sessionTiming ? { "server-timing": sessionTiming() } : {});
  }
}
