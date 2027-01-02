import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";
import { StaticZipError } from "./zip.mjs";

export const TOKEN_HASH_RE = /^[a-f0-9]{24}$/;
export const ARTIFACT_ID_RE = /^art_[a-z0-9]{10,40}$/;
export const PRIVATE_HEADERS = {
  "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
};
const MIME_BY_EXT = Object.fromEntries([
  [[".html", ".htm"], "text/html; charset=utf-8"], [[".js", ".mjs"], "text/javascript; charset=utf-8"],
  [[".css"], "text/css; charset=utf-8"], [[".json"], "application/json; charset=utf-8"],
  [[".svg"], "image/svg+xml"], [[".png"], "image/png"], [[".webp"], "image/webp"],
  [[".jpg", ".jpeg"], "image/jpeg"], [[".gif"], "image/gif"], [[".ico"], "image/x-icon"],
  [[".woff"], "font/woff"], [[".woff2"], "font/woff2"], [[".ttf"], "font/ttf"], [[".otf"], "font/otf"],
  [[".txt"], "text/plain; charset=utf-8"], [[".md"], "text/markdown; charset=utf-8"],
  [[".xml"], "application/xml; charset=utf-8"], [[".wasm"], "application/wasm"],
  [[".mp4"], "video/mp4"], [[".webm"], "video/webm"], [[".mp3"], "audio/mpeg"],
  [[".wav"], "audio/wav"], [[".pdf"], "application/pdf"],
].flatMap(([exts, mime]) => exts.map((ext) => [ext, mime])));
export const contentTypeForPath = (p) => {
  const dot = p.lastIndexOf(".");
  if (dot === -1) return "application/octet-stream";
  return MIME_BY_EXT[p.slice(dot).toLowerCase()] ?? "application/octet-stream";
};
export const errJson = (error, status = 400, code) => Response.json(
  { error, ...(code ? { code } : {}) },
  { status, ...(code ? { headers: { "x-alook-live-code": code.toLowerCase() } } : {}) },
);

export function safeSend(ws, payload) {
  try { ws.send(typeof payload === "string" ? payload : JSON.stringify(payload)); } catch {}
}

export function safeClose(ws, code = 1000, reason = "") {
  const ok = code === 1000 || (code >= 1001 && code <= 1003)
    || (code >= 1007 && code <= 1011) || (code >= 3000 && code <= 4999);
  try {
    ws.close(ok ? code : 1000, reason || "");
  } catch {
    try { ws.close(1000, ""); } catch {}
  }
}

export async function readBodyBytes(request, limit) {
  if (Number(request.headers.get("content-length")) > limit) throw new StaticZipError("Page request too large", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new StaticZipError("Missing Page request body", 400);
  const chunks = [];
  let size = 0;
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    size += r.value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new StaticZipError("Page request too large", 413);
    }
    chunks.push(r.value);
  }
  return Buffer.concat(chunks, size);
}

export async function readBodyJson(request, limit = 4096, { allowEmpty = false, reviver } = {}) {
  if (allowEmpty && !request.body) return {};
  const bytes = await readBodyBytes(request, limit);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return allowEmpty && text.trim().length === 0 ? {} : JSON.parse(text, reviver);
  } catch { throw new StaticZipError("Invalid Page JSON payload", 400); }
}

export async function readR2Json(bucket, key) {
  const obj = await bucket.get(key);
  if (!obj) return null;
  try { return await obj.json(); } catch { return null; }
}

export const writeR2Json = (bucket, key, value) =>
  bucket.put(key, JSON.stringify(value), { httpMetadata: { contentType: "application/json; charset=utf-8" } });

export async function isLiveAuthorizedInR2(bucket, artifactId, scope, tokenHash) {
  if (!bucket || !artifactId) return false;
  const isPub = scope === "pub";
  const doc = await readR2Json(bucket, `pages/${artifactId}/${isPub ? "public" : "manifest"}.json`);
  return Boolean(doc?.live === true && (!isPub || (Boolean(tokenHash) && doc.tokenHash === tokenHash)));
}

export async function postPageLive(env, artifactId, path) {
  if (!env?.PAGE_LIVE) return true;
  try {
    const res = await env.PAGE_LIVE.get(env.PAGE_LIVE.idFromName(artifactId))
      .fetch(new Request(`https://internal${path}`, { method: "POST" }));
    await res.body?.cancel?.();
    return res.ok;
  } catch { return false; }
}

export function signHmacToken(secret, payload, prefix = "") {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${encoded}.${createHmac("sha256", secret).update(`${prefix}${encoded}`).digest("base64url")}`;
}

export function verifyHmacToken(secret, token, prefix = "", maxLen = 1024) {
  if (typeof secret !== "string" || Buffer.byteLength(secret) < 32) return null;
  if (typeof token !== "string" || token.length < 20 || token.length > maxLen) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const encoded = token.slice(0, dot);
  const expected = createHmac("sha256", secret).update(`${prefix}${encoded}`).digest();
  try {
    const given = Buffer.from(token.slice(dot + 1), "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

export const signAccessToken = (secret, payload) => signHmacToken(secret, payload);
export function verifyAccessToken(secret, token, expected, nowMs = Date.now()) {
  const p = verifyHmacToken(secret, token);
  if (!p || p.a !== expected.artifactId || p.v !== expected.ver || p.p !== expected.isPublic) return null;
  if (expected.isPublic && p.h !== expected.tokenHash) return null;
  return typeof p.e === "number" && Number.isFinite(p.e) && p.e > nowMs ? p : null;
}
