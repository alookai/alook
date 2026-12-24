import { Buffer } from "node:buffer";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  ALOOK_FAVICON_ICO,
  ALOOK_LOGO_SVG,
  renderPublicSharePageResponse,
  renderPublicShareUnavailableResponse,
} from "./public-shell.mjs";
import { ALOOK_PAGE_SDK_JS } from "./page-sdk.mjs";
import { isAllowedStaticPagePath, PAGE_ZIP_LIMITS, StaticZipError, unpackStaticPageZip } from "./zip.mjs";

const ARTIFACT_ID_RE = /^art_[a-z0-9]{10,40}$/;
const PUBLIC_SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const TOKEN_HASH_RE = /^[a-f0-9]{24}$/;
const VERSION_RE = /^[a-f0-9]{8,32}$/;
const PRIVATE_TOKEN_TTL_MS = 15 * 60_000;
const PUBLIC_TOKEN_TTL_MS = 5 * 60_000;
const PUBLIC_EDGE_CACHE_TTL_S = 15;
const PUBLIC_EDGE_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const PUBLIC_RESOLVE_NEG_CACHE_TTL_S = 30;
const R2_WRITE_CONCURRENCY = 6;

const PRIVATE_HEADERS = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
};

const cachedUrlsByArtifact = new Map();

export function resetStaticHostMemoForTests() {
  cachedUrlsByArtifact.clear();
}

function getEdgeCache() {
  return typeof caches !== "undefined" && caches && caches.default ? caches.default : null;
}

function json(value, status = 200, extra = {}) {
  return Response.json(value, { status, headers: { ...PRIVATE_HEADERS, ...extra } });
}

function contentTypeForPath(relPath) {
  const dot = relPath.lastIndexOf(".");
  if (dot === -1) return "application/octet-stream";
  return MIME_BY_EXT[relPath.slice(dot).toLowerCase()] ?? "application/octet-stream";
}

function publicShareTokenHash(token) {
  return createHash("sha256").update(token).digest("hex").slice(0, 24);
}

function isLoopbackHost(hostname) {
  return hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function embedOrigins(value) {
  let origins;
  try { origins = JSON.parse(value); } catch { throw new Error("Invalid Alook embedding origins"); }
  if (!Array.isArray(origins) || origins.length === 0 || origins.length > 16) {
    throw new Error("Invalid Alook embedding origins");
  }
  return [...new Set(origins.map((entry) => {
    if (typeof entry !== "string") throw new Error("Invalid Alook embedding origin");
    const url = new URL(entry);
    const local = isLoopbackHost(url.hostname);
    if (
      entry !== url.origin
      || url.username
      || url.password
      || url.hostname.includes("*")
      || (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    ) {
      throw new Error("Invalid Alook embedding origin");
    }
    return url.origin;
  }))];
}

function serviceAuthorized(request, secret) {
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) return false;
  const given = request.headers.get("authorization");
  if (!given?.startsWith("Bearer ")) return false;
  return timingSafeEqual(
    createHash("sha256").update(given.slice(7)).digest(),
    createHash("sha256").update(secret).digest(),
  );
}

async function readBodyBytes(request, limit) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    throw new StaticZipError("Page request too large", 413);
  }
  const reader = request.body?.getReader();
  if (!reader) throw new StaticZipError("Missing Page request body", 400);
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new StaticZipError("Page request too large", 413);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readBodyJson(request, limit = 4096, { allowEmpty = false } = {}) {
  if (allowEmpty && !request.body) return {};
  const bytes = await readBodyBytes(request, limit);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (allowEmpty && text.trim().length === 0) return {};
    return JSON.parse(text);
  } catch {
    throw new StaticZipError("Invalid Page JSON payload", 400);
  }
}

function isAllowedDirectFrameRequest(request, origins, selfOrigin) {
  const dest = request.headers.get("sec-fetch-dest");
  const site = request.headers.get("sec-fetch-site");
  if (dest === "document") return false;
  if (site === "same-origin") return true;
  const referer = request.headers.get("referer");
  if (!referer) return dest === null && site === null;
  try {
    const refOrigin = new URL(referer).origin;
    return refOrigin === selfOrigin || origins.includes(refOrigin);
  } catch {
    return false;
  }
}

function contentOriginForArtifact(env, artifactId) {
  const template = typeof env?.ALOOK_CONTENT_ORIGIN === "string" && env.ALOOK_CONTENT_ORIGIN.trim()
    ? env.ALOOK_CONTENT_ORIGIN.trim()
    : "https://{id}.alook.page";
  return new URL(template.replace("{id}", artifactId.replace("_", "-"))).origin;
}

function normalizeHostname(hostname) {
  return typeof hostname === "string" ? hostname.toLowerCase().replace(/\.+$/, "") : "";
}

function artifactIdFromHostname(hostname) {
  const normalized = normalizeHostname(hostname);
  if (!normalized) return null;
  const label = normalized.split(".")[0] ?? "";
  if (!label.startsWith("art-")) return null;
  const id = `art_${label.slice(4)}`;
  return ARTIFACT_ID_RE.test(id) ? id : null;
}

function publicShareOriginFromEnv(env) {
  const raw = typeof env?.ALOOK_PUBLIC_SHARE_ORIGIN === "string" ? env.ALOOK_PUBLIC_SHARE_ORIGIN.trim() : "";
  if (!raw) return null;
  try { return new URL(raw).origin; } catch { return null; }
}

function publicShareHostFromEnv(env) {
  const origin = publicShareOriginFromEnv(env);
  if (!origin) return null;
  try { return normalizeHostname(new URL(origin).hostname) || null; } catch { return null; }
}

function publicShellCacheUrls(env, tokenHash) {
  if (!tokenHash || !TOKEN_HASH_RE.test(tokenHash)) return [];
  const origin = publicShareOriginFromEnv(env);
  return origin
    ? [
        `${origin}/__alook_edge/shell/${tokenHash}`,
        `${origin}/__alook_edge/neg-resolve/${tokenHash}`,
      ]
    : [];
}

function appOriginFromEnv(env) {
  const raw = typeof env?.ALOOK_PAGE_ORIGIN === "string" ? env.ALOOK_PAGE_ORIGIN.trim() : "";
  if (!raw) return "https://page.alook.ai";
  return new URL(raw).origin;
}

function signAccessToken(secret, payload) {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

function verifyAccessToken(secret, token, expected, nowMs = Date.now()) {
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) return null;
  if (typeof token !== "string" || token.length < 20 || token.length > 1024) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const encoded = token.slice(0, dot);
  const sigStr = token.slice(dot + 1);
  let givenSig;
  try { givenSig = Buffer.from(sigStr, "base64url"); } catch { return null; }
  const expectedSig = createHmac("sha256", secret).update(encoded).digest();
  if (givenSig.length !== expectedSig.length || !timingSafeEqual(givenSig, expectedSig)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); } catch { return null; }
  if (!payload || typeof payload !== "object") return null;
  if (payload.a !== expected.artifactId || payload.v !== expected.ver || payload.p !== expected.isPublic) return null;
  if (expected.isPublic && payload.h !== expected.tokenHash) return null;
  if (typeof payload.e !== "number" || !Number.isFinite(payload.e) || payload.e <= nowMs) return null;
  return payload;
}

function extractTitleFromHtml(htmlBytes) {
  try {
    const snippet = new TextDecoder("utf-8", { fatal: false }).decode(htmlBytes.subarray(0, 16_384));
    const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(snippet);
    if (!match) return null;
    const cleaned = match[1].replace(/\s+/g, " ").trim().slice(0, 256);
    return cleaned || null;
  } catch {
    return null;
  }
}

function decodeHeaderTitle(raw) {
  if (typeof raw !== "string") return null;
  try {
    return normalizeTitle(decodeURIComponent(raw));
  } catch {
    return normalizeTitle(raw);
  }
}

function normalizeTitle(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 256);
  return cleaned || null;
}

async function runPool(items, limit, worker) {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index];
      index += 1;
      await worker(item);
    }
  });
  await Promise.all(workers);
}

function recordCacheUrl(artifactId, url) {
  if (!artifactId || !url) return;
  let set = cachedUrlsByArtifact.get(artifactId);
  if (!set) {
    if (cachedUrlsByArtifact.size >= 2_000) {
      cachedUrlsByArtifact.delete(cachedUrlsByArtifact.keys().next().value);
    }
    set = new Set();
    cachedUrlsByArtifact.set(artifactId, set);
  }
  if (set.size >= 64) set.delete(set.values().next().value);
  set.add(url);
}

async function purgeArtifactCache(artifactId, extraUrls = []) {
  const cache = getEdgeCache();
  const urls = new Set(extraUrls.filter((u) => typeof u === "string" && u.length > 0));
  const tracked = cachedUrlsByArtifact.get(artifactId);
  if (tracked) {
    for (const u of tracked) urls.add(u);
    cachedUrlsByArtifact.delete(artifactId);
  }
  if (!cache || urls.size === 0) return;
  await Promise.all([...urls].map((u) => cache.delete(u).catch(() => false)));
}

async function readR2Json(bucket, key) {
  const obj = await bucket.get(key);
  if (!obj) return null;
  try { return await obj.json(); } catch { return null; }
}

function webFetch(env, path, body, method = "POST", extraHeaders = {}, withServiceAuth = true) {
  const webOrigin = typeof env?.ALOOK_WEB_ORIGIN === "string" && env.ALOOK_WEB_ORIGIN.trim()
    ? env.ALOOK_WEB_ORIGIN.trim()
    : "https://alook.ai";
  const target = new URL(path, webOrigin);
  const init = {
    method,
    headers: {
      ...extraHeaders,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
      ...(withServiceAuth ? { authorization: `Bearer ${env.ALOOK_PAGE_SERVICE_KEY}` } : {}),
    },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(10_000),
  };
  if (env.ALOOK_WEB?.fetch) return env.ALOOK_WEB.fetch(new Request(target.href, init));
  return fetch(target.href, init);
}

function buildDirectOpenResult(env, manifest, options = {}) {
  const isPublic = options.isPublic === true;
  const nowMs = options.nowMs ?? Date.now();
  const tokenHash = isPublic ? options.tokenHash : undefined;
  const contentOrigin = contentOriginForArtifact(env, manifest.artifactId);
  const exp = nowMs + (isPublic ? PUBLIC_TOKEN_TTL_MS : PRIVATE_TOKEN_TTL_MS);
  const sig = signAccessToken(env.ALOOK_PAGE_SERVICE_KEY, {
    a: manifest.artifactId,
    v: manifest.ver,
    p: isPublic,
    ...(tokenHash ? { h: tokenHash } : {}),
    e: exp,
  });
  const directUrl = isPublic
    ? `${contentOrigin}/_pub/${manifest.ver}/${tokenHash}/${sig}/index.html`
    : `${contentOrigin}/_p/${manifest.ver}/${sig}/index.html`;
  return {
    directUrl,
    contentOrigin,
    artifactId: manifest.artifactId,
    type: "page",
    staticDirect: true,
    contentVersion: manifest.ver,
  };
}

async function writePublicRecord(bucket, record) {
  const payload = JSON.stringify(record);
  const opts = { httpMetadata: { contentType: "application/json" } };
  await Promise.all([
    bucket.put(`pages/${record.artifactId}/public.json`, payload, opts),
    bucket.put(`pages/_public/${record.tokenHash}.json`, payload, opts),
  ]);
}

async function deletePrefix(bucket, prefix) {
  let cursor;
  for (let page = 0; page < 50; page += 1) {
    const listed = await bucket.list({ prefix, limit: 500, cursor });
    const keys = (listed.objects ?? []).map((o) => o.key);
    if (keys.length > 0) await bucket.delete(keys);
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }
}

async function handleImport(request, env, artifactId) {
  const bucket = env.PAGES_BUCKET;
  const rawZip = await readBodyBytes(request, PAGE_ZIP_LIMITS.maxCompressedBytes);
  const { files } = unpackStaticPageZip(rawZip);

  const indexHtml = files.get("index.html");
  if (!indexHtml) {
    throw new StaticZipError("Static HTML Page requires a root index.html", 400);
  }

  let manifestTitle = null;
  const rawArtifactJson = files.get(".artifact.json");
  if (rawArtifactJson) {
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawArtifactJson));
    } catch {
      throw new StaticZipError("Invalid .artifact.json", 400);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new StaticZipError("Invalid .artifact.json", 400);
    }
    if (typeof parsed.type === "string" && parsed.type !== "page") {
      throw new StaticZipError("Only static HTML pages (type: \"page\") are supported", 400);
    }
    manifestTitle = normalizeTitle(parsed.title);
  }

  const headerTitle = decodeHeaderTitle(request.headers.get("x-alook-title"));
  const title = headerTitle ?? manifestTitle ?? extractTitleFromHtml(indexHtml) ?? "Alook Page";
  const ver = createHash("sha256").update(rawZip).update(randomBytes(8)).digest("hex").slice(0, 12);
  const stageOnly = request.headers.get("x-alook-stage") === "1";
  const prevManifest = await readR2Json(bucket, `pages/${artifactId}/manifest.json`);

  const entries = [...files.entries()].filter(([relPath]) => relPath !== ".artifact.json");
  try {
    await runPool(entries, R2_WRITE_CONCURRENCY, async ([relPath, bytes]) => {
      await bucket.put(`pages/${artifactId}/${ver}/${relPath}`, bytes, {
        httpMetadata: { contentType: contentTypeForPath(relPath) },
      });
    });
  } catch (error) {
    const latest = await readR2Json(bucket, `pages/${artifactId}/manifest.json`).catch(() => null);
    if (latest?.ver !== ver && latest?.previousVer !== ver) {
      await deletePrefix(bucket, `pages/${artifactId}/${ver}/`).catch(() => {});
    }
    throw error;
  }

  if (stageOnly) {
    return json({
      artifactId,
      type: "page",
      title,
      ver,
      fileCount: entries.length,
      ...(prevManifest?.ver ? { previousVer: prevManifest.ver } : {}),
    });
  }

  const manifest = {
    artifactId,
    ver,
    type: "page",
    title,
    fileCount: entries.length,
    createdAt: prevManifest?.createdAt ?? new Date().toISOString(),
  };
  await bucket.put(`pages/${artifactId}/manifest.json`, JSON.stringify(manifest), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });

  return json({ artifactId, type: "page", title, ver });
}

async function handleCommitManifest(request, env, artifactId) {
  const bucket = env.PAGES_BUCKET;
  const body = await readBodyJson(request, 4096);
  const ver = typeof body?.ver === "string" && VERSION_RE.test(body.ver) ? body.ver : null;
  const title = normalizeTitle(body?.title);
  const fileCount = typeof body?.fileCount === "number" && Number.isInteger(body.fileCount) && body.fileCount >= 1
    ? body.fileCount
    : null;
  if (!ver || !title || !fileCount) {
    return json({ error: "Invalid Page manifest payload" }, 400);
  }
  const stagedIndex = await bucket.get(`pages/${artifactId}/${ver}/index.html`);
  if (!stagedIndex) {
    return json({ error: "Staged Page version not found" }, 404);
  }
  await stagedIndex.body?.cancel?.().catch?.(() => {});
  const [prevManifest, pub] = await Promise.all([
    readR2Json(bucket, `pages/${artifactId}/manifest.json`),
    readR2Json(bucket, `pages/${artifactId}/public.json`),
  ]);
  if (body && "expectedPreviousVer" in body && (prevManifest?.ver ?? null) !== body.expectedPreviousVer) {
    return json({ error: "Page was updated concurrently; retry" }, 409);
  }
  const previousVer = prevManifest?.ver && prevManifest.ver !== ver && VERSION_RE.test(prevManifest.ver)
    ? prevManifest.ver
    : prevManifest?.previousVer && prevManifest.previousVer !== ver && VERSION_RE.test(prevManifest.previousVer)
      ? prevManifest.previousVer
      : undefined;
  const evictedVer = prevManifest?.ver && prevManifest.ver !== ver
    && prevManifest?.previousVer && prevManifest.previousVer !== ver && prevManifest.previousVer !== previousVer
    && VERSION_RE.test(prevManifest.previousVer)
    ? prevManifest.previousVer
    : null;
  const now = new Date().toISOString();
  const manifest = {
    artifactId,
    ver,
    ...(previousVer ? { previousVer } : {}),
    type: "page",
    title,
    fileCount,
    createdAt: prevManifest?.createdAt ?? now,
    updatedAt: now,
  };
  await bucket.put(`pages/${artifactId}/manifest.json`, JSON.stringify(manifest), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
  if (pub?.tokenHash && TOKEN_HASH_RE.test(pub.tokenHash)) {
    if (pub.title !== title) await writePublicRecord(bucket, { ...pub, title });
    await purgeArtifactCache(artifactId, publicShellCacheUrls(env, pub.tokenHash));
  } else {
    await purgeArtifactCache(artifactId);
  }
  if (evictedVer) {
    await deletePrefix(bucket, `pages/${artifactId}/${evictedVer}/`).catch(() => {});
  }
  return json({ artifactId, type: "page", title, ver, updatedAt: now });
}

async function handleDeleteVersion(env, artifactId, ver) {
  const bucket = env.PAGES_BUCKET;
  const manifest = await readR2Json(bucket, `pages/${artifactId}/manifest.json`);
  if (manifest?.ver === ver || manifest?.previousVer === ver) {
    return json({ error: "Cannot delete active or retained Page version" }, 409);
  }
  await deletePrefix(bucket, `pages/${artifactId}/${ver}/`);
  return json({ deleted: true });
}

async function handleDelete(env, artifactId) {
  const bucket = env.PAGES_BUCKET;
  let pub;
  try {
    pub = await readR2Json(bucket, `pages/${artifactId}/public.json`);
    if (pub?.tokenHash && TOKEN_HASH_RE.test(pub.tokenHash)) {
      await bucket.delete(`pages/_public/${pub.tokenHash}.json`);
    }
  } catch {
    return json({ error: "Failed to delete public share" }, 503);
  }
  await deletePrefix(bucket, `pages/${artifactId}/`);
  await purgeArtifactCache(artifactId, publicShellCacheUrls(env, pub?.tokenHash));
  return json({ deleted: true });
}

function faviconResponse(method) {
  return new Response(method === "HEAD" ? null : ALOOK_FAVICON_ICO, {
    status: 200,
    headers: {
      "content-type": "image/x-icon",
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    },
  });
}

async function handlePublicShareHost(request, url, env, ctx) {
  const bucket = env.PAGES_BUCKET;
  if (request.method === "GET" && url.pathname === "/robots.txt") {
    return new Response("User-agent: *\nDisallow: /\n", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" },
    });
  }
  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/favicon.ico") {
    return faviconResponse(request.method);
  }
  if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/alook.svg") {
    return new Response(request.method === "HEAD" ? null : ALOOK_LOGO_SVG, {
      status: 200,
      headers: { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=86400" },
    });
  }

  const resolvePublicRecord = async (token, tokenHash) => {
    let pub = await readR2Json(bucket, `pages/_public/${tokenHash}.json`);
    if (pub && ARTIFACT_ID_RE.test(pub.artifactId ?? "") && pub.tokenHash === tokenHash) return pub;
    const negCache = getEdgeCache();
    const negCacheUrl = `${url.origin}/__alook_edge/neg-resolve/${tokenHash}`;
    if (negCache) {
      const negHit = await negCache.match(negCacheUrl).catch(() => null);
      if (negHit) {
        await negHit.body?.cancel?.().catch(() => {});
        return null;
      }
    }
    const resolved = await webFetch(env, "/api/community/pages/public-resolve", { token });
    if (resolved.status === 404) {
      await resolved.body?.cancel?.().catch(() => {});
      if (negCache) {
        const putTask = negCache.put(
          negCacheUrl,
          new Response(null, { status: 404, headers: { "cache-control": `public, max-age=${PUBLIC_RESOLVE_NEG_CACHE_TTL_S}` } }),
        ).catch(() => {});
        if (ctx?.waitUntil) ctx.waitUntil(putTask);
        else await putTask;
      }
      return null;
    }
    if (!resolved.ok) {
      await resolved.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error("Page host unavailable"), { status: 503 });
    }
    const data = await readBodyJson(resolved);
    if (!data?.artifactId || !ARTIFACT_ID_RE.test(data.artifactId) || data.publicTokenHash !== tokenHash) return null;
    pub = {
      artifactId: data.artifactId,
      title: normalizeTitle(data.title) ?? "Alook Page",
      type: "page",
      tokenHash,
    };
    await writePublicRecord(bucket, pub);
    return pub;
  };

  const publicStateMatch = /^\/api\/public\/pages\/([A-Za-z0-9_-]{43})\/state$/.exec(url.pathname);
  if (publicStateMatch && request.method === "GET") {
    const ip = request.headers.get("cf-connecting-ip");
    const upstream = await webFetch(env, `/api/public/pages/${encodeURIComponent(publicStateMatch[1])}/state`, undefined, "GET", ip ? { "cf-connecting-ip": ip } : {}, false);
    const retryAfter = upstream.headers.get("retry-after");
    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: { ...PRIVATE_HEADERS, "content-type": upstream.headers.get("content-type") ?? "application/json; charset=utf-8", ...(retryAfter ? { "retry-after": retryAfter } : {}) },
    });
  }

  const viewerTokenMatch = /^\/api\/public\/pages\/([A-Za-z0-9_-]{43})\/viewer-token$/.exec(url.pathname);
  if (viewerTokenMatch && request.method === "POST") {
    const token = viewerTokenMatch[1];
    const tokenHash = publicShareTokenHash(token);
    const pub = await resolvePublicRecord(token, tokenHash);
    if (!pub) return json({ error: "Page not found" }, 404);
    const manifest = await readR2Json(bucket, `pages/${pub.artifactId}/manifest.json`);
    if (!manifest) return json({ error: "Page not found" }, 404);
    const minted = buildDirectOpenResult(env, manifest, { isPublic: true, tokenHash });
    return json({
      embedUrl: minted.directUrl,
      directUrl: minted.directUrl,
      contentOrigin: minted.contentOrigin,
      staticDirect: true,
      contentVersion: minted.contentVersion,
      allowedOrigins: [minted.contentOrigin],
      expiresAt: new Date(Date.now() + PUBLIC_TOKEN_TTL_MS).toISOString(),
    });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return renderPublicShareUnavailableResponse(404);
  }
  const rawToken = url.pathname.startsWith("/p/") ? url.pathname.slice(3) : url.pathname.slice(1);
  if (!PUBLIC_SHARE_TOKEN_RE.test(rawToken)) {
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
      return new Response(request.method === "HEAD" ? null : hit.body, { status: hit.status, headers });
    }
  }

  const pub = await resolvePublicRecord(rawToken, tokenHash);
  if (!pub) return renderPublicShareUnavailableResponse(404);
  const manifest = await readR2Json(bucket, `pages/${pub.artifactId}/manifest.json`);
  if (!manifest) {
    await bucket.delete(`pages/_public/${tokenHash}.json`).catch(() => {});
    return renderPublicShareUnavailableResponse(404);
  }

  const minted = buildDirectOpenResult(env, manifest, { isPublic: true, tokenHash });
  const response = renderPublicSharePageResponse({
    token: rawToken,
    title: manifest.title || pub.title,
    directUrl: minted.directUrl,
    contentOrigin: minted.contentOrigin,
  }, { "x-alook-cache": "MISS" });

  if (cache && request.method === "GET") {
    const bodyBuf = await response.arrayBuffer();
    recordCacheUrl(pub.artifactId, shellCacheUrl);
    const edgeHeaders = new Headers(response.headers);
    edgeHeaders.set("cache-control", `public, max-age=${PUBLIC_EDGE_CACHE_TTL_S}`);
    const putTask = cache.put(shellCacheUrl, new Response(bodyBuf, { status: 200, headers: edgeHeaders })).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(putTask);
    else await putTask;
    return new Response(bodyBuf, { status: 200, headers: response.headers });
  }
  return request.method === "HEAD" ? new Response(null, { status: 200, headers: response.headers }) : response;
}

async function handleContentHost(request, url, env, ctx, origins) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed\n", { status: 405, headers: { "cache-control": "no-store" } });
  }
  const artifactId = artifactIdFromHostname(url.hostname);
  if (!artifactId) return new Response("Not Found\n", { status: 404, headers: { "cache-control": "no-store" } });

  if (url.pathname === "/favicon.ico") {
    return faviconResponse(request.method);
  }
  if (url.pathname === "/_alook/sdk.js") {
    return new Response(request.method === "HEAD" ? null : ALOOK_PAGE_SDK_JS, {
      status: 200,
      headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
    });
  }

  if (!isAllowedDirectFrameRequest(request, origins, url.origin)) {
    return new Response("Forbidden\n", { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }

  let isPublic = false;
  let ver = "";
  let tokenHash = "";
  let sig = "";
  let rawRelPath = "";

  const pubMatch = /^\/_pub\/([a-f0-9]{8,32})\/([a-f0-9]{24})\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
  const privMatch = !pubMatch ? /^\/_p\/([a-f0-9]{8,32})\/([^/]+)(?:\/(.*))?$/.exec(url.pathname) : null;
  if (pubMatch) {
    isPublic = true;
    [, ver, tokenHash, sig, rawRelPath = ""] = pubMatch;
  } else if (privMatch) {
    [, ver, sig, rawRelPath = ""] = privMatch;
  } else {
    return new Response("Not Found\n", { status: 404, headers: { "cache-control": "no-store" } });
  }

  if (!VERSION_RE.test(ver)) {
    return new Response("Not Found\n", { status: 404, headers: { "cache-control": "no-store" } });
  }
  const verified = verifyAccessToken(env.ALOOK_PAGE_SERVICE_KEY, sig, { artifactId, ver, isPublic, tokenHash });
  if (!verified) {
    return new Response("Forbidden\n", { status: 403, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
  }

  let decodedPath;
  try { decodedPath = decodeURIComponent(rawRelPath); } catch {
    return new Response("Bad Request\n", { status: 400, headers: { "cache-control": "no-store" } });
  }
  const normalized = (!decodedPath || decodedPath.endsWith("/")) ? `${decodedPath}index.html` : decodedPath;
  if (normalized === ".artifact.json" || !isAllowedStaticPagePath(normalized)) {
    return new Response("Not Found\n", { status: 404, headers: { "cache-control": "no-store" } });
  }

  const cache = isPublic ? getEdgeCache() : null;
  const cacheKeyUrl = cache ? `${url.origin}/_pub/${ver}/${tokenHash}/${normalized}` : null;
  if (cache && cacheKeyUrl) {
    const hit = await cache.match(cacheKeyUrl);
    if (hit) {
      const headers = new Headers(hit.headers);
      const isHtml = (headers.get("content-type") ?? "").includes("text/html");
      headers.set("cache-control", isHtml ? "private, no-cache" : "private, max-age=31536000, immutable");
      headers.set("x-alook-cache", "HIT");
      if (request.method === "HEAD") {
        await Promise.resolve(hit.body?.cancel?.()).catch(() => {});
        return new Response(null, { status: 200, headers });
      }
      return new Response(hit.body, { status: 200, headers });
    }
  }

  const bucket = env.PAGES_BUCKET;
  const assetKey = `pages/${artifactId}/${ver}/${normalized}`;
  let object;
  if (isPublic) {
    const [pubResult, assetResult] = await Promise.allSettled([
      readR2Json(bucket, `pages/${artifactId}/public.json`),
      bucket.get(assetKey),
    ]);
    if (pubResult.status === "rejected") {
      if (assetResult.status === "fulfilled") {
        await Promise.resolve(assetResult.value?.body?.cancel?.()).catch(() => {});
      }
      throw pubResult.reason;
    }
    if (assetResult.status === "rejected") {
      throw assetResult.reason;
    }
    const pub = pubResult.value;
    const fetched = assetResult.value;
    if (!pub || pub.tokenHash !== tokenHash) {
      await Promise.resolve(fetched?.body?.cancel?.()).catch(() => {});
      return new Response("Not Found\n", { status: 404, headers: { "cache-control": "no-store" } });
    }
    object = fetched;
  } else {
    object = await bucket.get(assetKey);
  }
  if (!object) {
    return new Response("Not Found\n", { status: 404, headers: { "cache-control": "no-store" } });
  }

  const contentType = object.httpMetadata?.contentType || contentTypeForPath(normalized);
  const lowerContentType = contentType.toLowerCase();
  const isHtml = lowerContentType.includes("text/html");
  const isJs = /\b(?:text|application)\/(?:javascript|ecmascript)\b/.test(lowerContentType);
  const isSvg = lowerContentType.includes("image/svg+xml");
  const isXml = !isSvg && /\b(?:application|text)\/xml\b|\+xml\b/.test(lowerContentType);
  const headers = new Headers({
    "content-type": contentType,
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin",
    "cache-control": isHtml ? "private, no-cache" : "private, max-age=31536000, immutable",
    "x-alook-cache": isPublic ? "MISS" : "BYPASS",
  });
  if (isHtml) {
    headers.set(
      "content-security-policy",
      `connect-src 'self'; worker-src 'none'; child-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors ${origins.join(" ")}`,
    );
  } else if (isJs) {
    headers.set("content-security-policy", "default-src 'none'; connect-src 'self'");
  } else if (isSvg) {
    headers.set("content-security-policy", `sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors ${origins.join(" ")}`);
  } else if (isXml) {
    headers.set("content-security-policy", `sandbox; default-src 'none'; frame-ancestors ${origins.join(" ")}`);
  }

  if (
    cache
    && cacheKeyUrl
    && request.method === "GET"
    && typeof object.size === "number"
    && object.size <= PUBLIC_EDGE_CACHE_MAX_BYTES
  ) {
    const bodyBuf = await object.arrayBuffer();
    recordCacheUrl(artifactId, cacheKeyUrl);
    const edgeHeaders = new Headers(headers);
    edgeHeaders.set("cache-control", `public, max-age=${PUBLIC_EDGE_CACHE_TTL_S}`);
    const putTask = cache.put(cacheKeyUrl, new Response(bodyBuf, { status: 200, headers: edgeHeaders })).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(putTask);
    else await putTask;
    return new Response(bodyBuf, { status: 200, headers });
  }

  if (request.method === "HEAD") {
    await Promise.resolve(object.body?.cancel?.()).catch(() => {});
    return new Response(null, { status: 200, headers });
  }
  return new Response(object.body, { status: 200, headers });
}

export function recordPageHostAnalytics(env, { name, surface = "", target = "", outcome = "ok", errorCode = "", durationMs = 0 }) {
  try {
    const dataset = env?.ANALYTICS;
    if (!dataset || typeof dataset.writeDataPoint !== "function") return false;
    const clampedDuration = Number.isFinite(durationMs) && durationMs > 0 ? Math.min(durationMs, 86_400_000) : 0;
    dataset.writeDataPoint({
      indexes: [`operation:${name}:api`.slice(0, 96)],
      blobs: ["operation", name, "", "api", "server", "", surface, target, outcome, errorCode, ""],
      doubles: [clampedDuration, 1],
    });
    return true;
  } catch {
    return false;
  }
}

export async function handleStaticPageHostRequest(request, env, ctx) {
  if (!env?.PAGES_BUCKET) return json({ error: "Page storage unavailable" }, 503);
  const url = new URL(request.url);
  const startedAt = Date.now();
  let analyticsOp = null;
  const finish = (op, surface, res) => {
    const cacheTarget = (res.headers.get("x-alook-cache") ?? "").toLowerCase();
    const isError = op === "page_host.import" ? res.status >= 400 : res.status >= 500;
    recordPageHostAnalytics(env, {
      name: op,
      surface,
      target: cacheTarget,
      outcome: isError ? "error" : "ok",
      errorCode: res.status >= 400 ? `http_${res.status}` : "",
      durationMs: Date.now() - startedAt,
    });
    return res;
  };
  try {
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/__health") {
      return json({ ok: true });
    }

    const origins = embedOrigins(env.ALOOK_EMBED_ORIGINS ?? "[\"https://alook.ai\",\"https://alook.page\"]");
    const appOrigin = appOriginFromEnv(env);
    const publicShareHost = publicShareHostFromEnv(env);

    if (publicShareHost && normalizeHostname(url.hostname) === publicShareHost && url.origin !== appOrigin) {
      analyticsOp = { name: "page_host.public_share", surface: "public_share" };
      return finish(analyticsOp.name, analyticsOp.surface, await handlePublicShareHost(request, url, env, ctx));
    }

    if (url.origin !== appOrigin) {
      analyticsOp = { name: "page_host.content", surface: "content" };
      return finish(analyticsOp.name, analyticsOp.surface, await handleContentHost(request, url, env, ctx, origins));
    }

    const importMatch = /^\/alook\/import\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (importMatch && request.method === "POST") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      analyticsOp = { name: "page_host.import", surface: "import" };
      return finish(analyticsOp.name, analyticsOp.surface, await handleImport(request, env, importMatch[1]));
    }

    const deleteMatch = /^\/alook\/resources\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (deleteMatch && request.method === "DELETE") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      return await handleDelete(env, deleteMatch[1]);
    }

    const commitManifestMatch = /^\/alook\/resources\/(art_[a-z0-9]{10,40})\/manifest$/.exec(url.pathname);
    if (commitManifestMatch && request.method === "PUT") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      return await handleCommitManifest(request, env, commitManifestMatch[1]);
    }

    const deleteVersionMatch = /^\/alook\/resources\/(art_[a-z0-9]{10,40})\/versions\/([a-f0-9]{8,32})$/.exec(url.pathname);
    if (deleteVersionMatch && request.method === "DELETE") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      return await handleDeleteVersion(env, deleteVersionMatch[1], deleteVersionMatch[2]);
    }

    const directOpenMatch = /^\/alook\/direct-open\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (directOpenMatch && request.method === "POST") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      const body = await readBodyJson(request, 4096);
      const subject = typeof body.subject === "string" ? body.subject : "";
      if (!subject || subject.length > 128) return json({ error: "Invalid direct open request" }, 400);
      const manifest = await readR2Json(env.PAGES_BUCKET, `pages/${directOpenMatch[1]}/manifest.json`);
      if (!manifest) return json({ error: "Page not found" }, 404);
      const isPublic = subject.startsWith("public:");
      const tokenHash = isPublic ? subject.slice("public:".length) : undefined;
      if (isPublic && !TOKEN_HASH_RE.test(tokenHash ?? "")) {
        return json({ error: "Invalid public subject" }, 400);
      }
      return json(buildDirectOpenResult(env, manifest, { isPublic, tokenHash }));
    }

    const publicShareMatch = /^\/alook\/public-share\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (publicShareMatch && request.method === "POST") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      const artifactId = publicShareMatch[1];
      const body = await readBodyJson(request, 4096);
      const tokenHash = typeof body.tokenHash === "string" && TOKEN_HASH_RE.test(body.tokenHash) ? body.tokenHash : null;
      if (!tokenHash) return json({ error: "Invalid public share payload" }, 400);
      const [prev, manifest] = await Promise.all([
        readR2Json(env.PAGES_BUCKET, `pages/${artifactId}/public.json`),
        readR2Json(env.PAGES_BUCKET, `pages/${artifactId}/manifest.json`),
      ]);
      if (prev?.tokenHash && prev.tokenHash !== tokenHash) {
        try {
          await env.PAGES_BUCKET.delete(`pages/_public/${prev.tokenHash}.json`);
        } catch {
          return json({ error: "Failed to revoke previous public share" }, 503);
        }
      }
      const title = normalizeTitle(body.title) ?? manifest?.title ?? "Alook Page";
      const record = { artifactId, tokenHash, title, type: "page" };
      await writePublicRecord(env.PAGES_BUCKET, record);
      await purgeArtifactCache(artifactId, [
        ...publicShellCacheUrls(env, prev?.tokenHash),
        ...publicShellCacheUrls(env, tokenHash),
      ]);
      return json({ synced: true });
    }

    const invalidateMatch = /^\/alook\/invalidate\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (invalidateMatch && request.method === "POST") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      const artifactId = invalidateMatch[1];
      const parsedBody = await readBodyJson(request, 4096, { allowEmpty: true });
      const bodyTokenHash = typeof parsedBody?.tokenHash === "string" && TOKEN_HASH_RE.test(parsedBody.tokenHash)
        ? parsedBody.tokenHash
        : null;
      let prev;
      const tokenHashes = new Set();
      try {
        prev = await readR2Json(env.PAGES_BUCKET, `pages/${artifactId}/public.json`);
        if (bodyTokenHash) tokenHashes.add(bodyTokenHash);
        if (prev?.tokenHash && TOKEN_HASH_RE.test(prev.tokenHash)) tokenHashes.add(prev.tokenHash);
        for (const hash of tokenHashes) {
          await env.PAGES_BUCKET.delete(`pages/_public/${hash}.json`);
        }
        await env.PAGES_BUCKET.delete(`pages/${artifactId}/public.json`);
      } catch {
        return json({ error: "Failed to invalidate public share" }, 503);
      }
      const cacheUrls = [...tokenHashes].flatMap((hash) => publicShellCacheUrls(env, hash));
      await purgeArtifactCache(artifactId, cacheUrls);
      return json({ invalidated: true });
    }

    return json({ error: "Not found" }, 404);
  } catch (error) {
    const status = typeof error?.status === "number" ? error.status : 500;
    const message = status < 500 && error?.message ? error.message : "Page host unavailable";
    if (analyticsOp) {
      recordPageHostAnalytics(env, {
        name: analyticsOp.name,
        surface: analyticsOp.surface,
        outcome: "error",
        errorCode: `http_${status}`,
        durationMs: Date.now() - startedAt,
      });
    }
    return json({ error: message }, status);
  }
}
