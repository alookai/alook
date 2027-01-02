import { Buffer } from "node:buffer";
import { createHmac, randomBytes } from "node:crypto";
import { recordPageHostAnalytics } from "./analytics.mjs";
import {
  ARTIFACT_ID_RE, isLiveAuthorizedInR2, liveAuthCacheUrl, PRIVATE_HEADERS, readBodyBytes, recordCacheUrl,
  signHmacToken, TOKEN_HASH_RE, verifyHmacToken,
} from "./host-utils.mjs";

const LIVE_AUTH_EDGE_TTL_S = 15;
const getEdgeCache = () => (typeof caches !== "undefined" && caches?.default ? caches.default : null);

const LIVE_EXTS = new Set([".html", ".htm", ".js", ".mjs"]);
const LIVE_ERROR_CODES = new Set([
  "quota_exceeded", "kv_observer_limit", "value_too_large", "kv_limit", "kv_total_limit",
  "not_numeric", "purged", "public_revoked", "not_live", "room_limit", "room_full", "score_limit", "meta_too_large",
]);
const VID_RE = /^[A-Za-z0-9_-]{12,64}$/;
const LIVE_APIS = ["kv", "room", "scores"];
const isIdent = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
const liveJson = (val, status = 200) => Response.json(val, { status, headers: PRIVATE_HEADERS });
const hmacKey = (secret, input) => createHmac("sha256", secret).update(input).digest("hex").slice(0, 24);

export function detectLiveSdkUsage(files) {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const list = [...(files instanceof Map ? files.entries() : (files ?? []))]
    .sort(([a], [b]) => (a === "index.html" ? -1 : b === "index.html" ? 1 : 0));
  let scanned = 0;
  for (const [relPath, bytes] of list) {
    const dot = typeof relPath === "string" ? relPath.lastIndexOf(".") : -1;
    if (dot === -1 || !(bytes instanceof Uint8Array) || !LIVE_EXTS.has(relPath.slice(dot).toLowerCase())) continue;
    const limit = Math.min(2 * 1024 * 1024, 8 * 1024 * 1024 - scanned);
    if (limit <= 0) break;
    const slice = bytes.byteLength > limit ? bytes.subarray(0, limit) : bytes;
    scanned += slice.byteLength;
    const text = decoder.decode(slice);
    for (let pos = 0, len = text.length; pos < len;) {
      const idx = text.indexOf("alook", pos);
      if (idx === -1) break;
      let cur = (pos = idx + 5);
      if (idx > 0 && isIdent(text.charCodeAt(idx - 1))) continue;
      while (cur < len && isSpace(text.charCodeAt(cur))) cur += 1;
      if (text.charCodeAt(cur) === 63 && text.charCodeAt(cur + 1) === 46) cur += 1;
      if (text.charCodeAt(cur) !== 46) {
        pos = Math.max(pos, cur);
        continue;
      }
      while (++cur < len && isSpace(text.charCodeAt(cur))) {}
      for (const api of LIVE_APIS) {
        if (text.startsWith(api, cur) && !isIdent(text.charCodeAt(cur + api.length))) return true;
      }
      pos = Math.max(pos, cur);
    }
  }
  return false;
}

export function signLiveTicket(secret, p) {
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) throw new Error("Invalid live signing secret");
  const s = p.s === "pub" ? "pub" : "member";
  return signHmacToken(secret, {
    a: p.a, s, e: p.e,
    ...(s === "pub" && p.h ? { h: p.h } : {}),
    ...(s === "member" && typeof p.pk === "string" && TOKEN_HASH_RE.test(p.pk) ? { pk: p.pk } : {}),
  }, "live:");
}

export function verifyLiveTicket(secret, ticket, expectedArtifactId, nowMs = Date.now()) {
  if (typeof expectedArtifactId !== "string" || !ARTIFACT_ID_RE.test(expectedArtifactId)) return null;
  const p = verifyHmacToken(secret, ticket, "live:", 1024);
  if (!p || p.a !== expectedArtifactId || (p.s !== "member" && p.s !== "pub")) return null;
  if (typeof p.e !== "number" || !Number.isFinite(p.e) || p.e <= nowMs) return null;
  if (p.pk !== undefined && (typeof p.pk !== "string" || !TOKEN_HASH_RE.test(p.pk))) return null;
  return p.s === "pub" && (typeof p.h !== "string" || !TOKEN_HASH_RE.test(p.h)) ? null : p;
}

export function attachLiveDirectOpenFields(env, manifest, options = {}) {
  if (!manifest?.live) return { isLive: false };
  const isPub = options.isPublic === true, e = (options.nowMs ?? Date.now()) + (isPub ? 300_000 : 900_000);
  const pk = !isPub && typeof options.subject === "string" && options.subject
    ? hmacKey(env.ALOOK_PAGE_SERVICE_KEY, `pk:${manifest.artifactId}:${options.subject}`) : undefined;
  return {
    isLive: true,
    liveTicket: signLiveTicket(env.ALOOK_PAGE_SERVICE_KEY, {
      a: manifest.artifactId, s: isPub ? "pub" : "member", e,
      ...(isPub && options.tokenHash ? { h: options.tokenHash } : {}), ...(pk ? { pk } : {}),
    }),
  };
}

function hasValidLiveOrigin(request, url, isWs) {
  const origin = request.headers.get("origin");
  if (isWs || (request.method !== "GET" && request.method !== "HEAD") || origin !== null) return origin === url.origin;
  if (request.headers.get("sec-fetch-site") === "same-origin") return true;
  const ref = request.headers.get("referer");
  try {
    return Boolean(ref) && new URL(ref).origin === url.origin;
  } catch {
    return false;
  }
}

const ROUTES = {
  "/_alook/live/kv": [false, "/kv", "page_host.live_kv"],
  "/_alook/live/kv/ws": [true, "/kv/ws", "page_host.live_kv"],
  "/_alook/live/room/ws": [true, "/room/ws", "page_host.live_room"],
  "/_alook/live/scores": [false, "/scores", "page_host.live_scores"],
};

async function isLiveAuthorizedAtEdge(env, origin, artifactId, scope, tokenHash, ctx) {
  const cache = getEdgeCache();
  const cacheUrl = cache ? liveAuthCacheUrl(origin, scope, tokenHash) : null;
  if (cache && cacheUrl) {
    const hit = await cache.match(cacheUrl).catch(() => null);
    if (hit) {
      await Promise.resolve(hit.body?.cancel?.()).catch(() => {});
      return true;
    }
  }
  const ok = await isLiveAuthorizedInR2(env.PAGES_BUCKET, artifactId, scope, tokenHash);
  if (ok && cache && cacheUrl) {
    recordCacheUrl(artifactId, cacheUrl);
    const putTask = cache.put(
      cacheUrl,
      new Response("1", {
        status: 200,
        headers: { "content-type": "text/plain", "cache-control": `public, max-age=${LIVE_AUTH_EDGE_TTL_S}` },
      }),
    ).catch(() => {});
    if (ctx?.waitUntil) ctx.waitUntil(putTask);
    else await putTask;
  }
  return ok;
}

export async function handleLiveContentRequest(request, url, env, artifactId, ctx) {
  const startedAt = Date.now();
  const route = ROUTES[url.pathname];
  if (!route) return liveJson({ error: "Not found" }, 404);
  const [isWs, doPath, metric] = route;
  const isUpgrade = (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
  if (isWs && request.method !== "GET") return liveJson({ error: "Not allowed" }, 405);
  if (isWs && !isUpgrade) return liveJson({ error: "WebSocket upgrade required" }, 426);
  if (!isWs && request.method !== "GET" && request.method !== "POST") return liveJson({ error: "Not allowed" }, 405);
  const emit = (name, surface, target, outc, errorCode, durationMs) => recordPageHostAnalytics(
    env, { name, surface, target, outcome: outc, errorCode, durationMs },
  );
  const reject = (val, status, errorCode, surface = "pre_auth") => {
    emit(metric, surface, "live", "error", errorCode, Date.now() - startedAt);
    return liveJson(val, status);
  };
  if (!hasValidLiveOrigin(request, url, isWs)) {
    return reject({ error: "Forbidden", code: "FORBIDDEN_ORIGIN" }, 403, "forbidden_origin");
  }
  const auth = request.headers.get("authorization");
  const raw = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : (url.searchParams.get("ticket") ?? "");
  const ticket = verifyLiveTicket(env.ALOOK_PAGE_SERVICE_KEY, raw, artifactId);
  if (!ticket) return reject({ error: "Invalid live ticket", code: "INVALID_TICKET" }, 401, "invalid_ticket");
  let body;
  if (!isWs && request.method === "POST") {
    try { body = await readBodyBytes(request, 16_384); }
    catch (err) {
      const st = err?.status ?? 400;
      const errCode = st === 413 ? "payload_too_large" : "invalid_body";
      return reject({ error: err?.message ?? "Invalid body" }, st, errCode, ticket.s);
    }
  }
  const isPub = ticket.s === "pub";
  if (!(await isLiveAuthorizedAtEdge(env, url.origin, artifactId, ticket.s, ticket.h, ctx))) {
    const code = isPub ? "PUBLIC_REVOKED" : "NOT_LIVE";
    return reject({ error: "Live disabled", code }, 403, code.toLowerCase(), ticket.s);
  }
  if (!env?.PAGE_LIVE) return reject({ error: "Live unavailable" }, 503, "live_unavailable", ticket.s);
  const rawVid = request.headers.get("x-alook-vid") ?? "";
  const playerKey = doPath === "/scores" && request.method === "POST"
    ? (!isPub ? (ticket.pk ? `m:${ticket.pk}` : "m:anon")
      : VID_RE.test(rawVid)
        ? `p:${hmacKey(env.ALOOK_PAGE_SERVICE_KEY, `vid:${artifactId}:${rawVid}`)}`
        : `p:${randomBytes(12).toString("hex")}`)
    : undefined;
  const headers = new Headers({
    "x-alook-artifact-id": ticket.a, "x-alook-scope": ticket.s,
    ...(isPub && ticket.h ? { "x-alook-token-hash": ticket.h } : {}),
    ...(playerKey ? { "x-alook-player-key": playerKey } : {}),
    ...(isWs ? { upgrade: "websocket" } : body !== undefined ? { "content-type": "application/json" } : {}),
  });
  const res = await env.PAGE_LIVE.get(env.PAGE_LIVE.idFromName(artifactId)).fetch(new Request(
    `https://internal${doPath}${doPath === "/kv/ws" ? "" : url.search}`,
    { method: isWs ? "GET" : request.method, headers, ...(body !== undefined ? { body } : {}) },
  ));
  const rawCode = res.headers.get("x-alook-live-code") ?? "";
  const liveCode = LIVE_ERROR_CODES.has(rawCode) ? rawCode : "";
  const quotaHit = liveCode === "quota_exceeded" || (res.status === 429 && !liveCode);
  const errCode = liveCode || (quotaHit ? "quota_exceeded" : res.status >= 400 ? `http_${res.status}` : "");
  emit(metric, ticket.s, "live", errCode ? "error" : "ok", errCode, Date.now() - startedAt);
  if (quotaHit) emit("page_host.quota_hit", ticket.s, metric, "ok", errCode, 0);
  const out = new Headers(res.headers);
  const hadLiveCode = out.has("x-alook-live-code");
  out.delete("x-alook-live-code");
  if (res.status === 101) {
    if (!hadLiveCode || !res.webSocket) return res;
    return new Response(null, { status: 101, webSocket: res.webSocket, headers: out });
  }
  for (const [k, v] of Object.entries(PRIVATE_HEADERS)) out.set(k, v);
  return new Response(res.body, { status: res.status, headers: out });
}
