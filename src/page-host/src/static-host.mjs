import { Buffer } from "node:buffer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  ALOOK_FAVICON_ICO,
  ALOOK_LOGO_SVG,
  renderPublicSharePageResponse,
  renderPublicShareUnavailableResponse,
} from "./public-shell.mjs";
import { ALOOK_PAGE_SDK_JS } from "./page-sdk.mjs";
import { finishPageHostAnalytics, recordPageHostAnalytics } from "./analytics.mjs";
import {
  ARTIFACT_ID_RE,
  contentTypeForPath,
  postPageLive,
  PRIVATE_HEADERS,
  readBodyBytes,
  readBodyJson,
  readR2Json,
  signAccessToken,
  TOKEN_HASH_RE,
  verifyAccessToken,
  writeR2Json,
} from "./host-utils.mjs";
import { attachLiveDirectOpenFields, detectLiveSdkUsage, handleLiveContentRequest } from "./live-routes.mjs";
import { isAllowedStaticPagePath, PAGE_ZIP_LIMITS, StaticZipError, unpackStaticPageZip } from "./zip.mjs";

const PUBLIC_SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const VERSION_RE = /^[a-f0-9]{8,32}$/;
const isStaticType = (t) => t === "page" || t === "game";
const resolveStaticType = (a, b) => (isStaticType(a) ? a : isStaticType(b) ? b : "page");
const PRIVATE_TOKEN_TTL_MS = 15 * 60_000;
const PRIVATE_TOKEN_BUCKET_MS = 5 * 60_000;
const PUBLIC_TOKEN_TTL_MS = 5 * 60_000;
const PUBLIC_EDGE_CACHE_TTL_S = 15;
const PRIVATE_EDGE_CACHE_TTL_S = 60;
const PRIVATE_HTML_CACHE_MAX_AGE_S = 60;
const PUBLIC_EDGE_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const PUBLIC_RESOLVE_NEG_CACHE_TTL_S = 30;
const R2_WRITE_CONCURRENCY = 6;
const publicShareTokenHash = (t) => createHash("sha256").update(t).digest("hex").slice(0, 24);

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

function isAllowedDirectFrameRequest(request, origins, selfOrigin, isPrivate) {
  const dest = request.headers.get("sec-fetch-dest");
  const mode = request.headers.get("sec-fetch-mode");
  const site = request.headers.get("sec-fetch-site");
  if (dest === "document") return false;
  if (site === "same-origin") return true;
  const referer = request.headers.get("referer");
  if (!referer) return !isPrivate && dest === null && mode === null && site === null;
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

function configuredAppOriginFromEnv(env) {
  const raw = typeof env?.ALOOK_PAGE_ORIGIN === "string" ? env.ALOOK_PAGE_ORIGIN.trim() : "";
  if (!raw) return null;
  try { return new URL(raw).origin; } catch { return null; }
}

function appOriginFromEnv(env) {
  return configuredAppOriginFromEnv(env) ?? "https://page.alook.ai";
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
  let firstError = null;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!firstError && index < items.length) {
      const item = items[index];
      index += 1;
      try {
        await worker(item);
      } catch (error) {
        if (!firstError) firstError = error;
        return;
      }
    }
  });
  await Promise.allSettled(workers);
  if (firstError) throw firstError;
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

function manifestCacheUrl(env, artifactId) {
  const origin = configuredAppOriginFromEnv(env);
  return origin ? `${origin}/__alook_edge/manifest/${artifactId}` : null;
}

async function readCachedManifest(env, artifactId, ctx) {
  const cache = getEdgeCache();
  const cacheUrl = cache ? manifestCacheUrl(env, artifactId) : null;
  if (cache && cacheUrl) {
    const hit = await cache.match(cacheUrl).catch(() => null);
    if (hit) {
      try {
        const parsed = await hit.json();
        if (parsed && parsed.artifactId === artifactId && VERSION_RE.test(parsed.ver ?? "")) {
          return parsed;
        }
      } catch {}
    }
  }
  const manifest = await readR2Json(env.PAGES_BUCKET, `pages/${artifactId}/manifest.json`);
  if (manifest && cache && cacheUrl) {
    recordCacheUrl(artifactId, cacheUrl);
    const putTask = cache.put(
      cacheUrl,
      new Response(JSON.stringify(manifest), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": `public, max-age=${PUBLIC_EDGE_CACHE_TTL_S}`,
        },
      }),
    ).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(putTask);
    else await putTask;
  }
  return manifest;
}

async function purgeArtifactCache(env, artifactId, extraUrls = []) {
  const cache = getEdgeCache();
  const manifestUrl = manifestCacheUrl(env, artifactId);
  const urls = new Set([
    ...(manifestUrl ? [manifestUrl] : []),
    ...extraUrls.filter((u) => typeof u === "string" && u.length > 0),
  ]);
  const tracked = cachedUrlsByArtifact.get(artifactId);
  if (tracked) {
    for (const u of tracked) urls.add(u);
    cachedUrlsByArtifact.delete(artifactId);
  }
  if (!cache || urls.size === 0) return;
  await Promise.all([...urls].map((u) => cache.delete(u).catch(() => false)));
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
  const exp = isPublic
    ? nowMs + PUBLIC_TOKEN_TTL_MS
    : Math.floor(nowMs / PRIVATE_TOKEN_BUCKET_MS) * PRIVATE_TOKEN_BUCKET_MS + PRIVATE_TOKEN_TTL_MS;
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
    type: isStaticType(manifest.type) ? manifest.type : "page",
    staticDirect: true,
    contentVersion: manifest.ver,
    ...attachLiveDirectOpenFields(env, manifest, options),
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

async function commitManifestAndFence(env, artifactId, manifest, prevManifest, pub, title, live) {
  const bucket = env.PAGES_BUCKET;
  await writeR2Json(bucket, `pages/${artifactId}/manifest.json`, manifest);
  const pubValid = Boolean(pub?.tokenHash && TOKEN_HASH_RE.test(pub.tokenHash));
  const pubUpdate = pubValid && (pub.title !== title || Boolean(pub.live) !== live);
  if (pubUpdate) await writePublicRecord(bucket, { ...pub, title, live });
  if (prevManifest?.live === true && !live && !(await postPageLive(env, artifactId, "/purge"))) {
    await writeR2Json(bucket, `pages/${artifactId}/manifest.json`, prevManifest);
    if (pubUpdate) await writePublicRecord(bucket, pub);
    return { ok: false, pubValid };
  }
  return { ok: true, pubValid };
}

async function handleImport(request, env, artifactId, metrics = null) {
  const bucket = env.PAGES_BUCKET;
  const rawZip = await readBodyBytes(request, PAGE_ZIP_LIMITS.maxCompressedBytes);
  if (metrics) metrics.compressedBytes = rawZip.byteLength;
  const { files } = unpackStaticPageZip(rawZip);

  const indexHtml = files.get("index.html");
  if (!indexHtml) {
    throw new StaticZipError("Static HTML Page requires a root index.html", 400);
  }

  let manifestTitle = null;
  let manifestType = null;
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
    if (typeof parsed.type === "string" && !isStaticType(parsed.type)) {
      throw new StaticZipError("Only static HTML pages (type: \"page\" or \"game\") are supported", 400);
    }
    manifestType = isStaticType(parsed.type) ? parsed.type : null;
    manifestTitle = normalizeTitle(parsed.title);
  }

  const pageType = resolveStaticType(request.headers.get("x-alook-type"), manifestType);
  const headerTitle = decodeHeaderTitle(request.headers.get("x-alook-title"));
  const title = headerTitle ?? manifestTitle ?? extractTitleFromHtml(indexHtml) ?? "Alook Page";
  const ver = randomBytes(6).toString("hex");
  const stageOnly = request.headers.get("x-alook-stage") === "1";
  const manifestKey = `pages/${artifactId}/manifest.json`;

  const entries = [...files.entries()].filter(([relPath]) => relPath !== ".artifact.json");
  const live = detectLiveSdkUsage(entries);
  if (metrics) metrics.fileCount = entries.length;
  let prevManifest = null;
  const r2Tasks = [
    async () => { prevManifest = await readR2Json(bucket, manifestKey); },
    ...entries.map(([relPath, bytes]) => () => bucket.put(`pages/${artifactId}/${ver}/${relPath}`, bytes, {
      httpMetadata: { contentType: contentTypeForPath(relPath) },
      ...(relPath === "index.html" ? { customMetadata: { live: live ? "1" : "0" } } : {}),
    })),
  ];
  try {
    await runPool(r2Tasks, R2_WRITE_CONCURRENCY, (task) => task());
  } catch (error) {
    const latest = await readR2Json(bucket, manifestKey).catch(() => null);
    if (latest?.ver !== ver && latest?.previousVer !== ver) {
      await deletePrefix(bucket, `pages/${artifactId}/${ver}/`).catch(() => {});
    }
    throw error;
  }

  if (stageOnly) {
    return json({
      artifactId,
      type: pageType,
      title,
      ver,
      live,
      fileCount: entries.length,
      ...(prevManifest?.ver ? { previousVer: prevManifest.ver } : {}),
    });
  }

  const pub = await readR2Json(bucket, `pages/${artifactId}/public.json`);
  const manifest = {
    artifactId, ver, type: pageType, title, live, fileCount: entries.length,
    createdAt: prevManifest?.createdAt ?? new Date().toISOString(),
  };
  const committed = await commitManifestAndFence(env, artifactId, manifest, prevManifest, pub, title, live);
  if (!committed.ok) return json({ error: "Failed to close active live sessions" }, 503);
  await purgeArtifactCache(env, artifactId, committed.pubValid ? publicShellCacheUrls(env, pub.tokenHash) : []);
  return json({ artifactId, type: pageType, title, ver, live });
}

async function handleCommitManifest(request, env, artifactId, ctx) {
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
  const [stagedIndex, prevManifest, pub] = await Promise.all([
    bucket.head(`pages/${artifactId}/${ver}/index.html`),
    readR2Json(bucket, `pages/${artifactId}/manifest.json`),
    readR2Json(bucket, `pages/${artifactId}/public.json`),
  ]);
  if (!stagedIndex) {
    return json({ error: "Staged Page version not found" }, 404);
  }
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
  const stagedMeta = stagedIndex.customMetadata?.live;
  const live = typeof body.live === "boolean"
    ? body.live : (stagedMeta ? stagedMeta === "1" : Boolean(prevManifest?.live));
  const pageType = resolveStaticType(body?.type, prevManifest?.type);
  const manifest = {
    artifactId, ver, ...(previousVer ? { previousVer } : {}), type: pageType, title, live, fileCount,
    createdAt: prevManifest?.createdAt ?? now, updatedAt: now,
  };
  const committed = await commitManifestAndFence(env, artifactId, manifest, prevManifest, pub, title, live);
  if (!committed.ok) return json({ error: "Failed to close active live sessions" }, 503);
  await purgeArtifactCache(env, artifactId, committed.pubValid ? publicShellCacheUrls(env, pub.tokenHash) : []);
  if (evictedVer) {
    const cleanup = deletePrefix(bucket, `pages/${artifactId}/${evictedVer}/`).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(cleanup);
    else await cleanup;
  }
  return json({ artifactId, type: pageType, title, ver, live, updatedAt: now });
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
  let manifest;
  try {
    [pub, manifest] = await Promise.all([
      readR2Json(bucket, `pages/${artifactId}/public.json`),
      readR2Json(bucket, `pages/${artifactId}/manifest.json`),
    ]);
    if (pub?.tokenHash && TOKEN_HASH_RE.test(pub.tokenHash)) {
      await bucket.delete(`pages/_public/${pub.tokenHash}.json`);
    }
  } catch {
    return json({ error: "Failed to delete public share" }, 503);
  }
  if (manifest?.live === true || pub?.live === true) {
    if (manifest?.live === true) {
      await writeR2Json(bucket, `pages/${artifactId}/manifest.json`, { ...manifest, live: false });
    }
    if (pub) await bucket.delete(`pages/${artifactId}/public.json`);
    if (!(await postPageLive(env, artifactId, "/purge"))) {
      if (manifest?.live === true) await writeR2Json(bucket, `pages/${artifactId}/manifest.json`, manifest);
      if (pub?.tokenHash && TOKEN_HASH_RE.test(pub.tokenHash)) await writePublicRecord(bucket, pub);
      return json({ error: "Failed to purge live page state" }, 503);
    }
  }
  await deletePrefix(bucket, `pages/${artifactId}/`);
  await purgeArtifactCache(env, artifactId, publicShellCacheUrls(env, pub?.tokenHash));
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
    const resolvedManifest = await readR2Json(bucket, `pages/${data.artifactId}/manifest.json`);
    const resolvedType = resolveStaticType(data.type, resolvedManifest?.type);
    pub = {
      artifactId: data.artifactId,
      title: normalizeTitle(data.title) ?? "Alook Page",
      type: resolvedType,
      live: Boolean(resolvedManifest?.live),
      tokenHash,
    };
    await writePublicRecord(bucket, pub);
    return pub;
  };

  const viewerTokenMatch = /^\/api\/public\/pages\/([A-Za-z0-9_-]{43})\/viewer-token$/.exec(url.pathname);
  if (viewerTokenMatch && request.method === "POST") {
    const token = viewerTokenMatch[1];
    const tokenHash = publicShareTokenHash(token);
    const pub = await resolvePublicRecord(token, tokenHash);
    if (!pub) return json({ error: "Page not found" }, 404);
    const manifest = await readCachedManifest(env, pub.artifactId, ctx);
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
      isLive: minted.isLive,
      ...(minted.liveTicket ? { liveTicket: minted.liveTicket } : {}),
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
  const manifest = await readCachedManifest(env, pub.artifactId, ctx);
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
    isLive: minted.isLive,
    liveTicket: minted.liveTicket ?? null,
  }, { "x-alook-cache": minted.isLive ? "BYPASS" : "MISS" });

  if (cache && request.method === "GET" && !minted.isLive) {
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
  const plain = (body, status) => new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
  const artifactId = artifactIdFromHostname(url.hostname);
  if (!artifactId) return plain("Not Found\n", 404);
  if (url.pathname.startsWith("/_alook/live/")) {
    return handleLiveContentRequest(request, url, env, artifactId);
  }
  if (request.method !== "GET" && request.method !== "HEAD") return plain("Method Not Allowed\n", 405);
  if (url.pathname === "/favicon.ico") return faviconResponse(request.method);
  if (url.pathname === "/_alook/sdk.js") {
    return new Response(request.method === "HEAD" ? null : ALOOK_PAGE_SDK_JS, {
      status: 200,
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "public, max-age=300",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      },
    });
  }

  const pubMatch = /^\/_pub\/([a-f0-9]{8,32})\/([a-f0-9]{24})\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
  const privMatch = !pubMatch ? /^\/_p\/([a-f0-9]{8,32})\/([^/]+)(?:\/(.*))?$/.exec(url.pathname) : null;
  if (!pubMatch && !privMatch) return plain("Not Found\n", 404);
  const isPublic = Boolean(pubMatch);
  const ver = pubMatch ? pubMatch[1] : privMatch[1];
  const tokenHash = pubMatch ? pubMatch[2] : "";
  const sig = pubMatch ? pubMatch[3] : privMatch[2];
  const rawRelPath = (pubMatch ? pubMatch[4] : privMatch[3]) ?? "";

  if (!isAllowedDirectFrameRequest(request, origins, url.origin, !isPublic)) return plain("Forbidden\n", 403);
  if (!VERSION_RE.test(ver)) return plain("Not Found\n", 404);
  if (!verifyAccessToken(env.ALOOK_PAGE_SERVICE_KEY, sig, { artifactId, ver, isPublic, tokenHash })) {
    return plain("Forbidden\n", 403);
  }

  let decodedPath;
  try { decodedPath = decodeURIComponent(rawRelPath); } catch {
    return plain("Bad Request\n", 400);
  }
  const normalized = (!decodedPath || decodedPath.endsWith("/")) ? `${decodedPath}index.html` : decodedPath;
  if (normalized === ".artifact.json" || !isAllowedStaticPagePath(normalized)) return plain("Not Found\n", 404);

  const clientCacheControl = (isHtml) => (
    isHtml
      ? (isPublic ? "private, no-cache" : `private, max-age=${PRIVATE_HTML_CACHE_MAX_AGE_S}`)
      : "private, max-age=31536000, immutable"
  );
  const cache = getEdgeCache();
  const cacheKeyUrl = cache
    ? (isPublic
        ? `${url.origin}/_pub/${ver}/${tokenHash}/${normalized}`
        : `${url.origin}/__alook_edge/content/${ver}/${normalized}`)
    : null;
  if (cache && cacheKeyUrl) {
    const hit = await cache.match(cacheKeyUrl);
    if (hit) {
      const headers = new Headers(hit.headers);
      const isHtml = (headers.get("content-type") ?? "").includes("text/html");
      headers.set("cache-control", clientCacheControl(isHtml));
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
  const cacheable = Boolean(
    cache
    && cacheKeyUrl
    && request.method === "GET"
    && typeof object.size === "number"
    && object.size <= PUBLIC_EDGE_CACHE_MAX_BYTES,
  );
  const headers = new Headers({
    "content-type": contentType,
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin",
    "cache-control": clientCacheControl(isHtml),
    "x-alook-cache": cache && (cacheable || request.method === "HEAD") ? "MISS" : "BYPASS",
  });
  const frameAncestors = origins.join(" ");
  const csp = isHtml
    ? `connect-src 'self'; worker-src 'none'; child-src 'none'; form-action 'none'; `
      + `frame-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors ${frameAncestors}`
    : isJs
      ? "default-src 'none'; connect-src 'self'"
      : isSvg
        ? `sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors ${frameAncestors}`
        : isXml
          ? `sandbox; default-src 'none'; frame-ancestors ${frameAncestors}`
          : `default-src 'none'; frame-ancestors ${frameAncestors}`;
  headers.set("content-security-policy", csp);

  if (cacheable) {
    const bodyBuf = await object.arrayBuffer();
    recordCacheUrl(artifactId, cacheKeyUrl);
    const edgeHeaders = new Headers(headers);
    const edgeTtl = isPublic ? PUBLIC_EDGE_CACHE_TTL_S : PRIVATE_EDGE_CACHE_TTL_S;
    edgeHeaders.set("cache-control", `public, max-age=${edgeTtl}`);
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

export async function handleStaticPageHostRequest(request, env, ctx) {
  if (!env?.PAGES_BUCKET) return json({ error: "Page storage unavailable" }, 503);
  const url = new URL(request.url);
  const startedAt = Date.now();
  let analyticsOp = null;
  try {
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/__health") {
      return json({ ok: true });
    }

    const origins = embedOrigins(env.ALOOK_EMBED_ORIGINS ?? "[\"https://alook.ai\",\"https://alook.page\"]");
    const appOrigin = appOriginFromEnv(env);
    const publicShareHost = publicShareHostFromEnv(env);

    if (publicShareHost && normalizeHostname(url.hostname) === publicShareHost && url.origin !== appOrigin) {
      analyticsOp = { name: "page_host.public_share", surface: "public_share" };
      return finishPageHostAnalytics(env, startedAt, analyticsOp.name, analyticsOp.surface, await handlePublicShareHost(request, url, env, ctx));
    }

    if (url.origin !== appOrigin) {
      if (url.pathname.startsWith("/_alook/live/")) {
        return await handleContentHost(request, url, env, ctx, origins);
      }
      analyticsOp = { name: "page_host.content", surface: "content" };
      return finishPageHostAnalytics(
        env, startedAt, analyticsOp.name, analyticsOp.surface, await handleContentHost(request, url, env, ctx, origins),
      );
    }

    const importMatch = /^\/alook\/import\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (importMatch && request.method === "POST") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      const metrics = { fileCount: 0, compressedBytes: 0 };
      analyticsOp = {
        name: "page_host.import",
        surface: "import",
        extraDoubles: () => [metrics.fileCount, metrics.compressedBytes],
      };
      const res = await handleImport(request, env, importMatch[1], metrics);
      return finishPageHostAnalytics(
        env, startedAt, analyticsOp.name, analyticsOp.surface, res, analyticsOp.extraDoubles(),
      );
    }

    const deleteMatch = /^\/alook\/resources\/(art_[a-z0-9]{10,40})$/.exec(url.pathname);
    if (deleteMatch && request.method === "DELETE") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      return await handleDelete(env, deleteMatch[1]);
    }

    const commitManifestMatch = /^\/alook\/resources\/(art_[a-z0-9]{10,40})\/manifest$/.exec(url.pathname);
    if (commitManifestMatch && request.method === "PUT") {
      if (!serviceAuthorized(request, env.ALOOK_PAGE_SERVICE_KEY)) return json({ error: "Unauthorized" }, 401);
      return await handleCommitManifest(request, env, commitManifestMatch[1], ctx);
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
      const manifest = await readCachedManifest(env, directOpenMatch[1], ctx);
      if (!manifest) return json({ error: "Page not found" }, 404);
      const isPublic = subject.startsWith("public:");
      const tokenHash = isPublic ? subject.slice("public:".length) : undefined;
      if (isPublic && !TOKEN_HASH_RE.test(tokenHash ?? "")) {
        return json({ error: "Invalid public subject" }, 400);
      }
      return json(buildDirectOpenResult(env, manifest, { isPublic, tokenHash, subject }));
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
      const live = Boolean(manifest?.live);
      const rotating = Boolean(prev?.tokenHash && prev.tokenHash !== tokenHash);
      if (rotating) {
        try {
          await env.PAGES_BUCKET.delete(`pages/_public/${prev.tokenHash}.json`);
        } catch {
          return json({ error: "Failed to revoke previous public share" }, 503);
        }
      }
      const title = normalizeTitle(body.title) ?? manifest?.title ?? "Alook Page";
      const pageType = isStaticType(manifest?.type) ? manifest.type : "page";
      const record = { artifactId, tokenHash, title, type: pageType, live };
      await writePublicRecord(env.PAGES_BUCKET, record);
      if (rotating && (prev.live === true || live) && !(await postPageLive(env, artifactId, "/revoke-public"))) {
        await env.PAGES_BUCKET.delete(`pages/_public/${tokenHash}.json`).catch(() => {});
        await writePublicRecord(env.PAGES_BUCKET, prev);
        return json({ error: "Failed to revoke previous public share" }, 503);
      }
      await purgeArtifactCache(env, artifactId, [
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
      let manifest;
      const tokenHashes = new Set();
      try {
        [prev, manifest] = await Promise.all([
          readR2Json(env.PAGES_BUCKET, `pages/${artifactId}/public.json`),
          readR2Json(env.PAGES_BUCKET, `pages/${artifactId}/manifest.json`),
        ]);
        if (bodyTokenHash) tokenHashes.add(bodyTokenHash);
        if (prev?.tokenHash && TOKEN_HASH_RE.test(prev.tokenHash)) tokenHashes.add(prev.tokenHash);
        for (const hash of tokenHashes) {
          await env.PAGES_BUCKET.delete(`pages/_public/${hash}.json`);
        }
        await env.PAGES_BUCKET.delete(`pages/${artifactId}/public.json`);
      } catch {
        return json({ error: "Failed to invalidate public share" }, 503);
      }
      if ((prev?.live === true || manifest?.live === true)
        && !(await postPageLive(env, artifactId, "/revoke-public"))) {
        if (prev?.tokenHash && TOKEN_HASH_RE.test(prev.tokenHash)) await writePublicRecord(env.PAGES_BUCKET, prev);
        return json({ error: "Failed to revoke live sessions" }, 503);
      }
      const cacheUrls = [...tokenHashes].flatMap((hash) => publicShellCacheUrls(env, hash));
      await purgeArtifactCache(env, artifactId, cacheUrls);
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
        extraDoubles: analyticsOp.extraDoubles?.() ?? [],
      });
    }
    return json({ error: message }, status);
  }
}
