import { Buffer } from "node:buffer";
import { recordPageHostAnalytics } from "./analytics.mjs";
import {
  ARTIFACT_ID_RE, isLiveAuthorizedInR2, PRIVATE_HEADERS, readBodyBytes,
  signHmacToken, TOKEN_HASH_RE, verifyHmacToken,
} from "./host-utils.mjs";

const LIVE_EXTS = new Set([".html", ".htm", ".js", ".mjs"]);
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
  if (!hasValidLiveOrigin(request, url, isWs)) return liveJson({ error: "Forbidden", code: "FORBIDDEN_ORIGIN" }, 403);
  const auth = request.headers.get("authorization");
  const raw = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : (url.searchParams.get("ticket") ?? "");
  const ticket = verifyLiveTicket(env.ALOOK_PAGE_SERVICE_KEY, raw, artifactId);
  if (!ticket) return liveJson({ error: "Invalid live ticket", code: "INVALID_TICKET" }, 401);
  let body;
  if (!isWs && request.method === "POST") {
    try { body = await readBodyBytes(request, 16_384); }
    catch (err) { return liveJson({ error: err?.message ?? "Invalid body" }, err?.status ?? 400); }
  }
  const isPub = ticket.s === "pub";
  if (!(await isLiveAuthorizedInR2(env.PAGES_BUCKET, artifactId, ticket.s, ticket.h))) {
    return liveJson({ error: "Live disabled", code: isPub ? "PUBLIC_REVOKED" : "NOT_LIVE" }, 403);
  }
  if (!env?.PAGE_LIVE) return liveJson({ error: "Live unavailable" }, 503);
  const headers = new Headers({
    "x-alook-artifact-id": ticket.a, "x-alook-scope": ticket.s,
    ...(isPub && ticket.h ? { "x-alook-token-hash": ticket.h } : {}),
    ...(isWs ? { upgrade: "websocket" } : body !== undefined ? { "content-type": "application/json" } : {}),
  });
  const res = await env.PAGE_LIVE.get(env.PAGE_LIVE.idFromName(artifactId)).fetch(new Request(
    `https://internal${isWs ? "/kv/ws" : `/kv${url.search}`}`,
    { method: isWs ? "GET" : request.method, headers, ...(body !== undefined ? { body } : {}) },
  ));
  const quotaHit = res.status === 429 || res.headers.get("x-alook-quota-hit") === "1";
  const errCode = quotaHit ? "http_429" : res.status >= 400 ? `http_${res.status}` : "";
  const emit = (name, target, dur, outc) => recordPageHostAnalytics(
    env, { name, surface: ticket.s, target, outcome: outc, errorCode: errCode, durationMs: dur },
  );
  emit("page_host.live_kv", "live", Date.now() - startedAt, res.status >= 500 ? "error" : "ok");
  if (quotaHit) emit("page_host.quota_hit", "page_host.live_kv", 0, "ok");
  const out = new Headers(res.headers);
  if (res.status === 101) {
    if (!out.has("x-alook-quota-hit") || !res.webSocket) return res;
    out.delete("x-alook-quota-hit");
    return new Response(null, { status: 101, webSocket: res.webSocket, headers: out });
  }
  for (const [k, v] of Object.entries(PRIVATE_HEADERS)) out.set(k, v);
  return new Response(res.body, { status: res.status, headers: out });
}
