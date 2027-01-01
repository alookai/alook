import { Buffer } from "node:buffer";
import { recordPageHostAnalytics } from "./analytics.mjs";
import {
  ARTIFACT_ID_RE, isLiveAuthorizedInR2, PRIVATE_HEADERS, readBodyBytes,
  signHmacToken, TOKEN_HASH_RE, verifyHmacToken,
} from "./host-utils.mjs";

const LIVE_EXTS = new Set([".html", ".htm", ".js", ".mjs"]);
const LIVE_ERROR_CODES = new Set([
  "quota_exceeded", "kv_observer_limit", "value_too_large",
  "kv_limit", "kv_total_limit", "not_numeric", "purged", "public_revoked", "not_live",
]);
const isIdent = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
const liveJson = (val, status = 200) => Response.json(val, { status, headers: PRIVATE_HEADERS });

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
      if (text.startsWith("kv", cur) && !isIdent(text.charCodeAt(cur + 2))) return true;
      pos = Math.max(pos, cur);
    }
  }
  return false;
}

export function signLiveTicket(secret, p) {
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) throw new Error("Invalid live signing secret");
  const s = p.s === "pub" ? "pub" : "member";
  return signHmacToken(secret, { a: p.a, s, ...(s === "pub" && p.h ? { h: p.h } : {}), e: p.e }, "live:");
}

export function verifyLiveTicket(secret, ticket, expectedArtifactId, nowMs = Date.now()) {
  if (typeof expectedArtifactId !== "string" || !ARTIFACT_ID_RE.test(expectedArtifactId)) return null;
  const p = verifyHmacToken(secret, ticket, "live:", 1024);
  if (!p || p.a !== expectedArtifactId || (p.s !== "member" && p.s !== "pub")) return null;
  if (typeof p.e !== "number" || !Number.isFinite(p.e) || p.e <= nowMs) return null;
  return p.s === "pub" && (typeof p.h !== "string" || !TOKEN_HASH_RE.test(p.h)) ? null : p;
}

export function attachLiveDirectOpenFields(env, manifest, options = {}) {
  if (!manifest?.live) return { isLive: false };
  const isPub = options.isPublic === true;
  const e = (options.nowMs ?? Date.now()) + (isPub ? 5 * 60_000 : 15 * 60_000);
  const p = {
    a: manifest.artifactId, s: isPub ? "pub" : "member", e,
    ...(isPub && options.tokenHash ? { h: options.tokenHash } : {}),
  };
  return { isLive: true, liveTicket: signLiveTicket(env.ALOOK_PAGE_SERVICE_KEY, p) };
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

export async function handleLiveContentRequest(request, url, env, artifactId) {
  const startedAt = Date.now();
  const isWs = url.pathname === "/_alook/live/kv/ws";
  if (!isWs && url.pathname !== "/_alook/live/kv") return liveJson({ error: "Not found" }, 404);
  const isUpgrade = (request.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
  if (isWs && request.method !== "GET") return liveJson({ error: "Not allowed" }, 405);
  if (isWs && !isUpgrade) return liveJson({ error: "WebSocket upgrade required" }, 426);
  if (!isWs && request.method !== "GET" && request.method !== "POST") return liveJson({ error: "Not allowed" }, 405);
  const emit = (name, surface, target, outc, errorCode, durationMs) => recordPageHostAnalytics(
    env, { name, surface, target, outcome: outc, errorCode, durationMs },
  );
  const reject = (val, status, errorCode, surface = "pre_auth") => {
    emit("page_host.live_kv", surface, "live", "error", errorCode, Date.now() - startedAt);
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
  if (!(await isLiveAuthorizedInR2(env.PAGES_BUCKET, artifactId, ticket.s, ticket.h))) {
    const code = isPub ? "PUBLIC_REVOKED" : "NOT_LIVE";
    return reject({ error: "Live disabled", code }, 403, code.toLowerCase(), ticket.s);
  }
  if (!env?.PAGE_LIVE) return reject({ error: "Live unavailable" }, 503, "live_unavailable", ticket.s);
  const headers = new Headers({
    "x-alook-artifact-id": ticket.a, "x-alook-scope": ticket.s,
    ...(isPub && ticket.h ? { "x-alook-token-hash": ticket.h } : {}),
    ...(isWs ? { upgrade: "websocket" } : body !== undefined ? { "content-type": "application/json" } : {}),
  });
  const res = await env.PAGE_LIVE.get(env.PAGE_LIVE.idFromName(artifactId)).fetch(new Request(
    `https://internal${isWs ? "/kv/ws" : `/kv${url.search}`}`,
    { method: isWs ? "GET" : request.method, headers, ...(body !== undefined ? { body } : {}) },
  ));
  const rawCode = res.headers.get("x-alook-live-code") ?? "";
  const liveCode = LIVE_ERROR_CODES.has(rawCode) ? rawCode : "";
  const quotaHit = res.status === 429 || liveCode === "quota_exceeded";
  const errCode = liveCode || (quotaHit ? "quota_exceeded" : res.status >= 400 ? `http_${res.status}` : "");
  emit("page_host.live_kv", ticket.s, "live", errCode ? "error" : "ok", errCode, Date.now() - startedAt);
  if (quotaHit) emit("page_host.quota_hit", ticket.s, "page_host.live_kv", "ok", errCode, 0);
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
