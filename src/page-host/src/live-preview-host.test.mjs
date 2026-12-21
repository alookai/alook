import { describe, expect, it, vi } from "vitest";
import { LIVE_PREVIEW_BLOCKED_PATH_RE, LIVE_PREVIEW_ID_RE as SHARED_LIVE_PREVIEW_ID_RE } from "../../shared/src/community/live-preview.ts";
import { handleStaticPageHostRequest } from "./static-host.mjs";
import { BLOCKED_PATH_RE, LIVE_PREVIEW_ID_RE, livePreviewIdFromHostname } from "./live-preview-host.mjs";

const SERVICE_KEY = "test-page-host-service-key-32bytes-minimum-ok";
const INTERNAL_TOKEN = "test-internal-worker-token-secret";
const PREVIEW_A = "lp_0123456789abcdef01234567";
const PREVIEW_B = "lp_fedcba9876543210fedcba98";
const DO_NAME = "0123456789abcdef0123456789abcdef";

function dummyBucket() {
  return { async get() { return null; }, async put() {}, async delete() {}, async list() { return { objects: [], truncated: false }; } };
}

function makeEnv(wsDoHandler, overrides = {}) {
  return {
    PAGES_BUCKET: dummyBucket(),
    ALOOK_PAGE_SERVICE_KEY: SERVICE_KEY,
    ALOOK_INTERNAL_TOKEN: INTERNAL_TOKEN,
    ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
    ALOOK_CONTENT_ORIGIN: "https://{id}.alook.page",
    ALOOK_WEB_ORIGIN: "https://alook.ai",
    ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
    ALOOK_EMBED_ORIGINS: "[\"https://alook.ai\",\"https://alook.page\"]",
    WS_DO_WORKER: { fetch: wsDoHandler },
    ...overrides,
  };
}

describe("page-host Live Preview security & isolation", () => {
  it("keeps blocked path and preview ID regexes strictly synchronized with @alook/shared", () => {
    expect(BLOCKED_PATH_RE.source).toBe(LIVE_PREVIEW_BLOCKED_PATH_RE.source);
    expect(BLOCKED_PATH_RE.flags).toBe(LIVE_PREVIEW_BLOCKED_PATH_RE.flags);
    expect(LIVE_PREVIEW_ID_RE.source).toBe(SHARED_LIVE_PREVIEW_ID_RE.source);
    expect(LIVE_PREVIEW_ID_RE.flags).toBe(SHARED_LIVE_PREVIEW_ID_RE.flags);
  });

  it("requires a single-label .alook.page or .localhost subdomain and rejects multi-level hosts", async () => {
    expect(livePreviewIdFromHostname(`${PREVIEW_A.replace("_", "-")}.alook.page`)).toBe(PREVIEW_A);
    expect(livePreviewIdFromHostname(`${PREVIEW_A.replace("_", "-")}.sub.alook.page`)).toBeNull();
    expect(livePreviewIdFromHostname(`${PREVIEW_A.replace("_", "-")}.attacker.example`)).toBeNull();
    expect(livePreviewIdFromHostname(`${PREVIEW_A.replace("_", "-")}.localhost`)).toBe(PREVIEW_A);
    expect(livePreviewIdFromHostname(`${PREVIEW_A.replace("_", "-")}.sub.localhost`)).toBeNull();

    const env = makeEnv(async () => new Response("should not be called", { status: 500 }));
    const multiLevel = await handleStaticPageHostRequest(
      new Request(`https://${PREVIEW_A.replace("_", "-")}.sub.alook.page/`),
      env,
    );
    expect(multiLevel.status).toBe(404);
  });

  it("blocks public ticket minting (403) and rejects lp_* on art_*-only public/direct endpoints (404)", async () => {
    const env = makeEnv(async () => new Response("should not be called", { status: 500 }));
    const pubRes = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/public-share/${PREVIEW_A}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ tokenHash: "0123456789abcdef01234567" }),
      }),
      env,
    );
    expect(pubRes.status).toBe(404);

    const directRes = await handleStaticPageHostRequest(
      new Request(`https://page.alook.ai/alook/direct-open/${PREVIEW_A}`, {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ subject: "public:0123456789abcdef01234567" }),
      }),
      env,
    );
    expect(directRes.status).toBe(404);

    const publicTicketRes = await handleStaticPageHostRequest(
      new Request("https://page.alook.ai/alook/live-preview/ticket", {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ previewId: PREVIEW_A, machineId: "mach_1", ownerUserId: "public:abc" }),
      }),
      env,
    );
    expect(publicTicketRes.status).toBe(403);
    expect((await publicTicketRes.json()).code).toBe("LIVE_PREVIEW_PUBLIC_SHARE_FORBIDDEN");
  });

  it("sends Authorization: Bearer <ALOOK_INTERNAL_TOKEN> on /exchange and blocks non-loopback HTTP fallback", async () => {
    let seenAuth = null;
    let seenLegacyHeader = null;
    const env = makeEnv(async (req) => {
      seenAuth = req.headers.get("authorization");
      seenLegacyHeader = req.headers.get("x-alook-internal-token");
      return Response.json({ previewId: PREVIEW_A, ownerUserId: "owner_1", title: "Demo", expiresAt: Date.now() + 60_000 });
    });

    const ticketRes = await handleStaticPageHostRequest(
      new Request("https://page.alook.ai/alook/live-preview/ticket", {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ previewId: PREVIEW_A, machineId: "mach_1", ownerUserId: "owner_1" }),
      }),
      env,
    );
    expect(ticketRes.status).toBe(200);
    const { authUrl } = await ticketRes.json();

    const exchanged = await handleStaticPageHostRequest(new Request(authUrl), env);
    expect(exchanged.status).toBe(200);
    expect(seenAuth).toBe(`Bearer ${INTERNAL_TOKEN}`);
    expect(seenLegacyHeader).toBeNull();

    const noBindingEnv = makeEnv(async () => new Response("nope"), {
      WS_DO_WORKER: undefined,
      ALOOK_WS_DO_ORIGIN: "https://evil.example.com",
    });
    const blocked = await handleStaticPageHostRequest(new Request(authUrl), noBindingEnv);
    expect(blocked.status).toBe(503);
  });

  it("enforces ticket/session domain separation, strict CSP, CSRF origin proof, RCE path blocking, redirect safety, and stream cleanup", async () => {
    const expiresAt = Date.now() + 600_000;
    const burnedJtis = new Set();
    let lastProxyMeta = null;
    let nextUpstream = null;

    const env = makeEnv(async (req) => {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/exchange")) {
        if (req.headers.get("x-alook-owner-id") !== "owner_1") return Response.json({ error: "Forbidden" }, { status: 403 });
        const body = await req.json();
        if (burnedJtis.has(body.jti)) return Response.json({ error: "Live Preview ticket already used" }, { status: 403 });
        burnedJtis.add(body.jti);
        return Response.json(
          { previewId: PREVIEW_A, ownerUserId: "owner_1", title: "Demo", expiresAt },
          { headers: { "x-alook-do-name": DO_NAME } },
        );
      }
      const body = await req.json();
      lastProxyMeta = { doName: req.headers.get("x-alook-do-name"), headers: body.headers };
      if (nextUpstream) {
        const res = nextUpstream();
        nextUpstream = null;
        return res;
      }
      const headers = new Headers({
        "content-type": "text/html; charset=utf-8",
        "x-alook-lp-port": "3000",
        "access-control-allow-origin": "https://art-evil.alook.page",
        "access-control-allow-credentials": "true",
        "service-worker-allowed": "/",
        "x-frame-options": "DENY",
        refresh: "0;url=https://evil.com",
        "clear-site-data": "\"cookies\"",
        "strict-transport-security": "max-age=31536000",
      });
      headers.append("set-cookie", "=nameless; Path=/");
      headers.append("set-cookie", "__Host-alook_lp=hijack; Path=/");
      for (let i = 1; i <= 20; i += 1) {
        headers.append("set-cookie", `c${i}=v${i}; Domain=.alook.page; Path=/`);
      }
      return new Response("<h1>Hello Live</h1>", { status: 200, headers });
    });

    const hostUrl = `https://${PREVIEW_A.replace("_", "-")}.alook.page`;

    expect((await handleStaticPageHostRequest(new Request(`${hostUrl}/`), env)).status).toBe(401);

    const ticketRes = await handleStaticPageHostRequest(
      new Request("https://page.alook.ai/alook/live-preview/ticket", {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ previewId: PREVIEW_A, machineId: "mach_1", ownerUserId: "owner_1", next: "/admin" }),
      }),
      env,
    );
    expect(ticketRes.status).toBe(200);
    const { authUrl } = await ticketRes.json();
    expect(new URL(authUrl).searchParams.has("next")).toBe(false);

    // Presenting a ticket token as a session cookie must fail HMAC domain separation (403)
    const rawTicket = new URL(authUrl).searchParams.get("ticket");
    expect((await handleStaticPageHostRequest(
      new Request(`${hostUrl}/`, { headers: { cookie: `__Host-alook_lp=${rawTicket}`, "sec-fetch-site": "same-origin" } }),
      env,
    )).status).toBe(403);

    // Untrusted ?next= on /_lp/auth is ignored; always redirects to "/" with frame-ancestors 'none'
    const authRes = await handleStaticPageHostRequest(new Request(`${authUrl}&next=%2Fadmin`), env);
    expect(authRes.status).toBe(200);
    expect(await authRes.text()).toContain('content="0;url=/"');
    expect(authRes.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'none'");
    const setCookie = authRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("__Host-alook_lp=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Secure");
    expect(setCookie.toLowerCase()).not.toContain("domain=");
    const cookiePair = setCookie.split(";")[0];

    expect((await handleStaticPageHostRequest(new Request(authUrl), env)).status).toBe(403);

    expect((await handleStaticPageHostRequest(
      new Request(`https://${PREVIEW_B.replace("_", "-")}.alook.page/`, { headers: { cookie: cookiePair } }),
      env,
    )).status).toBe(403);

    // Sibling *.alook.page CSRF and mutations missing both Origin and Sec-Fetch-Site are rejected (403)
    expect((await handleStaticPageHostRequest(new Request(`${hostUrl}/api/mut`, {
      method: "POST",
      headers: { cookie: cookiePair },
    }), env)).status).toBe(403);
    expect((await handleStaticPageHostRequest(new Request(`${hostUrl}/api/mut`, {
      method: "DELETE",
      headers: { cookie: cookiePair },
    }), env)).status).toBe(403);
    expect((await handleStaticPageHostRequest(new Request(`${hostUrl}/api/mut`, {
      method: "POST",
      headers: { cookie: cookiePair, origin: "https://art-evil.alook.page", "sec-fetch-site": "same-site" },
    }), env)).status).toBe(403);
    expect((await handleStaticPageHostRequest(new Request(`${hostUrl}/secret`, {
      headers: { cookie: cookiePair, "sec-fetch-site": "same-site", "sec-fetch-mode": "cors" },
    }), env)).status).toBe(403);
    expect((await handleStaticPageHostRequest(new Request(`${hostUrl}/secret`, {
      headers: { cookie: cookiePair, "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" },
    }), env)).status).toBe(403);
    expect((await handleStaticPageHostRequest(new Request(`${hostUrl}/secret`, {
      headers: { cookie: cookiePair, "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" },
    }), env)).status).toBe(403);

    // Editor-launch RCE paths including encoded %3f / %23 / double-encoded %253f are blocked (403)
    for (const rcePath of [
      "/__open-in-editor?file=/etc/passwd",
      "/__open-in-editor.js?file=/etc/passwd",
      "/__open-in-editor%3ffile=/etc/passwd",
      "/__open-in-editor%23x",
      "/__open-in-editor%253ffile=/etc/passwd",
      "/__open-stack-frame-in-editor?fileName=/etc/passwd",
      "/%5f%5fopen-in-editor",
      "/__nextjs_launch-editor?file=x",
    ]) {
      expect((await handleStaticPageHostRequest(
        new Request(`${hostUrl}${rcePath}`, { headers: { cookie: cookiePair, "sec-fetch-site": "same-origin" } }),
        env,
      )).status, rcePath).toBe(403);
    }

    // Valid same-origin request checks frame-ancestors 'self' only, 0-D1 doName forwarding, header/cookie sanitization
    const okRes = await handleStaticPageHostRequest(
      new Request(`${hostUrl}/`, {
        headers: {
          cookie: `${cookiePair}; __Host-alook_lp=forged_second; app_pref=light`,
          "sec-fetch-site": "same-origin",
          "x-forwarded-host": "evil.example",
          "x-forwarded-proto": "https",
        },
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    expect(lastProxyMeta.doName).toBe(DO_NAME);
    expect(lastProxyMeta.headers.some(([k]) => k.toLowerCase() === "x-forwarded-host")).toBe(false);
    expect(lastProxyMeta.headers.some(([k]) => k.toLowerCase() === "x-forwarded-proto")).toBe(false);
    expect(lastProxyMeta.headers.find(([k]) => k === "cookie")?.[1]).toBe("app_pref=light");
    for (const forbidden of [
      "access-control-allow-origin", "access-control-allow-credentials", "service-worker-allowed",
      "x-frame-options", "refresh", "clear-site-data", "strict-transport-security", "x-alook-lp-port",
    ]) {
      expect(okRes.headers.get(forbidden)).toBeNull();
    }
    const outCookies = okRes.headers.getSetCookie();
    expect(outCookies).toHaveLength(16);
    expect(outCookies[0]).toBe("c1=v1; Path=/; Secure");

    // Same-port loopback redirect rewritten to relative path
    nextUpstream = () => new Response(null, {
      status: 302,
      headers: { location: "http://127.0.0.1:3000/login?ok=1", "x-alook-lp-port": "3000" },
    });
    const rewrote = await handleStaticPageHostRequest(
      new Request(`${hostUrl}/auth`, { headers: { cookie: cookiePair, "sec-fetch-site": "same-origin" } }),
      env,
    );
    expect(rewrote.status).toBe(302);
    expect(rewrote.headers.get("location")).toBe("/login?ok=1");

    // Unsafe redirects (metadata IP, CGNAT, protocol-relative loopback, other loopback port, javascript:) blocked (502)
    for (const badLoc of [
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/internal",
      "http://127.0.0.1:3000//evil.com",
      "http://127.0.0.1:3000/\\evil.com",
      "http://127.0.0.1:6379/",
      "javascript:alert(1)",
    ]) {
      nextUpstream = () => new Response(null, { status: 302, headers: { location: badLoc, "x-alook-lp-port": "3000" } });
      const blocked = await handleStaticPageHostRequest(
        new Request(`${hostUrl}/redir`, { headers: { cookie: cookiePair, "sec-fetch-site": "same-origin" } }),
        env,
      );
      expect(blocked.status, badLoc).toBe(502);
    }

    // Null-body responses (204, 205, 304, HEAD) succeed and cancel upstream body streams cleanly
    for (const status of [204, 205, 304]) {
      nextUpstream = () => new Response(null, { status, headers: { "x-alook-lp-port": "3000" } });
      const emptyRes = await handleStaticPageHostRequest(
        new Request(`${hostUrl}/empty`, { headers: { cookie: cookiePair, "sec-fetch-site": "same-origin" } }),
        env,
      );
      expect(emptyRes.status).toBe(status);
    }

    const cancelSpy = vi.fn(async () => {});
    nextUpstream = () => ({
      status: 200,
      headers: new Headers({ "x-alook-lp-port": "3000" }),
      body: { cancel: cancelSpy },
    });
    const headRes = await handleStaticPageHostRequest(
      new Request(`${hostUrl}/head-check`, { method: "HEAD", headers: { cookie: cookiePair, "sec-fetch-site": "same-origin" } }),
      env,
    );
    expect(headRes.status).toBe(200);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });
});
