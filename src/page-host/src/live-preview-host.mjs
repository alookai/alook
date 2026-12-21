import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";

export const LIVE_PREVIEW_ID_RE = /^lp_[a-f0-9]{16,32}$/;
const MACHINE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_REQ_BYTES = 2 * 1024 * 1024;
const MAX_SET_COOKIES = 16;
const TICKET_TTL_MS = 60_000;
const HTTPS_COOKIE = "__Host-alook_lp";
const DEV_COOKIE = "alook_lp";
const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
export const BLOCKED_PATH_RE = /(?:^|\/)(?:__open-in-editor|__open-stack-frame-in-editor|__nextjs_launch-editor|__launch_editor)(?:[/.;?#]|$)/i;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"]);
const STRIPPED_RES = new Set([...HOP_BY_HOP, "set-cookie", "content-length", "location", "x-alook-lp-port", "service-worker-allowed", "x-frame-options", "refresh", "clear-site-data", "report-to", "nel", "strict-transport-security"]);
const AUTH_COOKIE_NAMES = new Set([HTTPS_COOKIE.toLowerCase(), DEV_COOKIE.toLowerCase()]);
const SEC_HEADERS = { "cache-control": "private, no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" };

function stripTrailingDots(value) {
  let out = value;
  while (out.endsWith(".")) out = out.slice(0, -1);
  return out;
}

export function livePreviewIdFromHostname(hostname) {
  const normalized = typeof hostname === "string" ? stripTrailingDots(hostname.toLowerCase()) : "";
  const suffix = normalized.endsWith(".alook.page") ? ".alook.page" : normalized.endsWith(".localhost") ? ".localhost" : "";
  if (!suffix) return null;
  const label = normalized.slice(0, -suffix.length);
  if (!label || label.includes(".") || !label.startsWith("lp-")) return null;
  const id = `lp_${label.slice(3)}`;
  return LIVE_PREVIEW_ID_RE.test(id) ? id : null;
}

function isBlockedPreviewPath(pathname) {
  let candidate = pathname.split(/[?#]/, 1)[0] ?? "";
  for (let i = 0; i < 4; i += 1) {
    try {
      const decoded = decodeURIComponent(candidate);
      if (decoded === candidate) break;
      candidate = decoded.split(/[?#]/, 1)[0] ?? "";
    } catch {
      return true;
    }
  }
  return BLOCKED_PATH_RE.test(candidate.replace(/\\/g, "/").replace(/\/{2,}/g, "/"));
}

function firstCookie(headerValue, targetName) {
  for (const part of (headerValue ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === targetName) return part.slice(eq + 1).trim();
  }
  return null;
}

function stripAuthCookies(headerValue) {
  const kept = (headerValue ?? "").split(";").map((p) => p.trim()).filter((part) => {
    const eq = part.indexOf("=");
    return Boolean(part) && !AUTH_COOKIE_NAMES.has((eq > 0 ? part.slice(0, eq) : part).trim().toLowerCase());
  });
  return kept.length > 0 ? kept.join("; ") : null;
}

function sanitizeSetCookie(rawValue, isHttps) {
  const parts = rawValue.split(";").map((p) => p.trim()).filter(Boolean);
  const eq = parts[0]?.indexOf("=") ?? -1;
  const name = eq > 0 ? parts[0].slice(0, eq).trim().toLowerCase() : "";
  if (!name || AUTH_COOKIE_NAMES.has(name)) return null;
  const attrs = parts.slice(1).filter((attr) => !/^domain\s*=/i.test(attr));
  if (isHttps && !attrs.some((attr) => /^secure$/i.test(attr))) attrs.push("Secure");
  return [parts[0], ...attrs].join("; ");
}

function isPrivateOrLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "::" || host === "0.0.0.0" || /^(?:fc|fd|fe[89ab])[0-9a-f]*:|^::ffff:/i.test(host)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127) || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function sanitizeUpstreamLocation(rawLocation, baseOrigin, upstreamPort) {
  if (/[\u0000-\u001f\u007f]/.test(rawLocation)) return null;
  if (rawLocation.startsWith("/") && !rawLocation.startsWith("//") && !rawLocation.startsWith("/\\")) return rawLocation;
  let target;
  try {
    target = new URL(rawLocation, baseOrigin);
  } catch {
    return null;
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return null;
  const host = target.hostname.toLowerCase();
  if (host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1") {
    const targetPort = Number(target.port || (target.protocol === "https:" ? 443 : 80));
    if (target.protocol !== "http:" || upstreamPort <= 0 || targetPort !== upstreamPort) return null;
    const relative = `${target.pathname}${target.search}${target.hash}`;
    return !relative.startsWith("//") && !relative.startsWith("/\\") ? relative : null;
  }
  return isPrivateOrLoopbackHost(host) ? null : target.href;
}

async function wsDoFetch(env, path, init, helpers) {
  const headers = new Headers(init.headers);
  const token = typeof env?.ALOOK_INTERNAL_TOKEN === "string" ? env.ALOOK_INTERNAL_TOKEN.trim() : "";
  if (token) headers.set("authorization", `Bearer ${token}`);
  const rawOrigin = typeof env?.ALOOK_WS_DO_ORIGIN === "string" ? env.ALOOK_WS_DO_ORIGIN.trim() : "";
  const req = new Request(new URL(path, rawOrigin || "https://ws-do.internal").href, { ...init, headers });
  if (env?.WS_DO_WORKER?.fetch) return env.WS_DO_WORKER.fetch(req);
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol === "http:" && helpers.isLoopbackHost(parsed.hostname)) return fetch(req);
  } catch {}
  return helpers.json({ error: "Live Preview relay unavailable" }, 503);
}

export async function handleLivePreviewTicketMint(request, env, helpers) {
  const body = await helpers.readBodyJson(request, 4096);
  const previewId = typeof body?.previewId === "string" ? body.previewId.trim() : "";
  const machineId = typeof body?.machineId === "string" ? body.machineId.trim() : "";
  const ownerUserId = typeof body?.ownerUserId === "string" ? body.ownerUserId.trim() : "";
  if (!LIVE_PREVIEW_ID_RE.test(previewId) || !MACHINE_ID_RE.test(machineId) || !ownerUserId || ownerUserId.length > 128) {
    return helpers.json({ error: "Invalid Live Preview ticket request" }, 400);
  }
  if (ownerUserId.startsWith("public:")) {
    return helpers.json({ error: "Public sharing is forbidden for Live Preview Pages", code: "LIVE_PREVIEW_PUBLIC_SHARE_FORBIDDEN" }, 403);
  }
  const exp = Date.now() + TICKET_TTL_MS;
  const ticket = helpers.signToken(env.ALOOK_PAGE_SERVICE_KEY, { t: "lp_ticket", pid: previewId, mid: machineId, uid: ownerUserId, jti: randomBytes(16).toString("base64url"), exp }, "lp_ticket");
  const contentOrigin = helpers.contentOriginForArtifact(env, previewId);
  return helpers.json({
    authUrl: `${contentOrigin}/_lp/auth?ticket=${encodeURIComponent(ticket)}`,
    contentOrigin,
    previewId,
    expiresAt: new Date(exp).toISOString(),
  });
}

export async function handleLivePreviewHostRequest(request, url, env, previewId, helpers) {
  const isHttps = url.protocol === "https:";
  if (!isHttps && !helpers.isLoopbackHost(url.hostname)) return helpers.json({ error: "HTTPS required for Live Preview Page" }, 403);
  const cookieName = isHttps ? HTTPS_COOKIE : DEV_COOKIE;

  if (url.pathname === "/_lp/auth" && request.method === "GET") {
    const now = Date.now();
    const ticket = helpers.verifyToken(env.ALOOK_PAGE_SERVICE_KEY, url.searchParams.get("ticket"), "lp_ticket", now);
    if (!ticket || ticket.t !== "lp_ticket" || ticket.pid !== previewId || typeof ticket.jti !== "string" || typeof ticket.mid !== "string" || typeof ticket.uid !== "string") {
      return helpers.json({ error: "Invalid or expired Live Preview ticket" }, 403);
    }
    const exchangeRes = await wsDoFetch(
      env,
      `/community-machine/by-id/${encodeURIComponent(ticket.mid)}/live-preview/${encodeURIComponent(previewId)}/exchange`,
      { method: "POST", headers: { "content-type": "application/json", "x-alook-owner-id": ticket.uid }, body: JSON.stringify({ jti: ticket.jti, exp: ticket.exp }) },
      helpers,
    );
    if (!exchangeRes.ok) return helpers.json(await exchangeRes.json().catch(() => ({ error: "Live Preview unavailable" })), exchangeRes.status);
    const doName = exchangeRes.headers.get("x-alook-do-name")?.trim() || undefined;
    const sessionExp = Number((await exchangeRes.json()).expiresAt) || now + 60_000;
    const sessionCookie = helpers.signToken(env.ALOOK_PAGE_SERVICE_KEY, {
      t: "lp_session", pid: previewId, mid: ticket.mid, uid: ticket.uid, ...(doName ? { dn: doName } : {}), exp: sessionExp,
    }, "lp_session");
    const cookieParts = [`${cookieName}=${sessionCookie}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${Math.max(1, Math.floor((sessionExp - now) / 1000))}`, ...(isHttps ? ["Secure"] : [])];
    return new Response('<!doctype html><meta http-equiv="refresh" content="0;url=/"><a href="/">Continue</a>', {
      status: 200,
      headers: { ...SEC_HEADERS, "content-type": "text/html; charset=utf-8", "set-cookie": cookieParts.join("; "), "content-security-policy": "default-src 'none'; frame-ancestors 'none'" },
    });
  }

  if (!ALLOWED_METHODS.has(request.method)) return helpers.json({ error: "Method Not Allowed" }, 405);
  if (isBlockedPreviewPath(url.pathname)) return helpers.json({ error: "Forbidden Live Preview path" }, 403);

  const reqOrigin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase() ?? "";
  const fetchMode = request.headers.get("sec-fetch-mode")?.toLowerCase() ?? "";
  const isRead = request.method === "GET" || request.method === "HEAD";
  if (
    (reqOrigin && reqOrigin !== url.origin)
    || fetchSite === "same-site"
    || (!isRead && ((fetchSite && fetchSite !== "same-origin") || (reqOrigin !== url.origin && fetchSite !== "same-origin")))
    || (isRead && fetchSite === "cross-site" && fetchMode !== "navigate")
  ) {
    return helpers.json({ error: "Cross-origin Live Preview request forbidden" }, 403);
  }

  const rawSession = firstCookie(request.headers.get("cookie"), cookieName);
  if (!rawSession) return helpers.json({ error: "Owner authentication required for Live Preview Page" }, 401);
  const session = helpers.verifyToken(env.ALOOK_PAGE_SERVICE_KEY, rawSession, "lp_session");
  if (!session || session.t !== "lp_session" || session.pid !== previewId || typeof session.mid !== "string" || typeof session.uid !== "string") {
    return helpers.json({ error: "Forbidden: invalid or cross-preview session" }, 403);
  }

  let bodyBase64;
  if (request.body && !isRead) {
    try {
      const bytes = await helpers.readBodyBytes(request, MAX_REQ_BYTES);
      if (bytes.byteLength > 0) bodyBase64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    } catch (err) {
      if (err?.status === 413) return helpers.json({ error: "Request body exceeds 2 MiB limit" }, 413);
      throw err;
    }
  }

  const forwardHeaders = [];
  for (const [key, value] of request.headers.entries()) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower.startsWith("x-alook-") || lower.startsWith("cf-") || lower === "x-forwarded-host" || lower === "x-forwarded-proto") continue;
    if (lower === "cookie") {
      const stripped = stripAuthCookies(value);
      if (stripped) forwardHeaders.push(["cookie", stripped]);
      continue;
    }
    forwardHeaders.push([key, value]);
  }

  const upstreamRes = await wsDoFetch(
    env,
    `/community-machine/by-id/${encodeURIComponent(session.mid)}/live-preview/${encodeURIComponent(previewId)}/proxy`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-alook-owner-id": session.uid, ...(typeof session.dn === "string" && session.dn ? { "x-alook-do-name": session.dn } : {}) },
      body: JSON.stringify({ method: request.method, path: `${url.pathname}${url.search}`, headers: forwardHeaders, ...(bodyBase64 ? { bodyBase64 } : {}) }),
    },
    helpers,
  );

  const outHeaders = new Headers({ ...SEC_HEADERS, "x-robots-tag": "noindex, nofollow", "content-security-policy": "frame-ancestors 'self'" });
  const rawLocation = upstreamRes.headers.get("location");
  if (rawLocation) {
    const safeLoc = sanitizeUpstreamLocation(rawLocation, url.origin, Number(upstreamRes.headers.get("x-alook-lp-port")) || 0);
    if (!safeLoc) {
      await upstreamRes.body?.cancel?.().catch(() => {});
      return helpers.json({ error: "Blocked unsafe upstream redirect target" }, 502);
    }
    outHeaders.set("location", safeLoc);
  }
  for (const [key, value] of upstreamRes.headers.entries()) {
    const lower = key.toLowerCase();
    if (!STRIPPED_RES.has(lower) && !lower.startsWith("access-control-") && !outHeaders.has(lower)) outHeaders.append(key, value);
  }
  let cookieCount = 0;
  for (const rawCookie of typeof upstreamRes.headers.getSetCookie === "function" ? upstreamRes.headers.getSetCookie() : []) {
    if (cookieCount >= MAX_SET_COOKIES) break;
    const cleaned = sanitizeSetCookie(rawCookie, isHttps);
    if (cleaned) {
      outHeaders.append("set-cookie", cleaned);
      cookieCount += 1;
    }
  }
  const nullBody = request.method === "HEAD" || upstreamRes.status === 204 || upstreamRes.status === 205 || upstreamRes.status === 304;
  if (nullBody) await upstreamRes.body?.cancel?.().catch(() => {});
  return new Response(nullBody ? null : upstreamRes.body, { status: upstreamRes.status, headers: outHeaders });
}
