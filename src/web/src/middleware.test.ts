import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({ env: {} })),
}));

const mockGetSession = vi.fn();
vi.mock("@/lib/auth", () => ({
  getAuth: vi.fn(() => ({ api: { getSession: mockGetSession } })),
}));

import { config, middleware } from "./middleware";
import { SIGN_OUT_ENTRY_HEADER, SIGN_OUT_ENTRY_PATH } from "@/lib/sign-out-navigation";

/** Build a request with controllable forwarded-proto + headers. */
function makeReq(url: string, headers: Record<string, string> = {}) {
  return new NextRequest(url, { headers });
}

describe("middleware", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(["Cookie", "Authorization"])("keeps an explicit local logout at the form with unresolved %s credentials", async name => {
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: { user: { id: "A" } } })
    const res = await middleware(makeReq(`https://app.com${SIGN_OUT_ENTRY_PATH}`, { [name]: "fixture" }))
    expect(res.headers.get("x-middleware-next")).toBe("1")
    expect(res.headers.get(`x-middleware-request-${SIGN_OUT_ENTRY_HEADER}`)).toBe("1")
    expect(res.headers.get("location")).toBeNull()
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(mockGetSession).not.toHaveBeenCalled()
  })

  it("does not accept a client-supplied logout header as an ordinary sign-in bypass", async () => {
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: { user: { id: "A" } } })
    const res = await middleware(makeReq("https://app.com/sign-in?logout=0", { Cookie: "fixture", [SIGN_OUT_ENTRY_HEADER]: "1" }))
    expect(res.headers.get("location")).toBe("https://app.com/c/me")
    expect(mockGetSession).toHaveBeenCalledOnce()
  })

  it("strips the logout marker from an unrelated request", async () => {
    const res = await middleware(makeReq("https://app.com/c/me", { [SIGN_OUT_ENTRY_HEADER]: "1" }))
    expect(res.headers.get(`x-middleware-request-${SIGN_OUT_ENTRY_HEADER}`)).toBeNull()
    expect(res.headers.get("location")).toBeNull()
    expect(mockGetSession).not.toHaveBeenCalled()
  })

  it.each(["/c", "/c/me", "/c/me/machines", "/c/channels/server/channel", "/c/invite/token"])("serves public community document %s without session work or cookie changes", async path => {
    mockGetSession.mockImplementation(() => { throw new Error("Session must not gate the public shell") })
    const res = await middleware(makeReq(`https://app.com${path}`, { Cookie: "session=fixture" }))
    expect(res.headers.get("x-middleware-next")).toBe("1")
    expect(res.headers.get("location")).toBeNull()
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(mockGetSession).not.toHaveBeenCalled()
  })

  it.each(["/sign-in", "/sign-up"])("skips session work for credential-free %s", async path => {
    mockGetSession.mockImplementation(() => { throw new Error("No credentials") })
    const res = await middleware(makeReq(`https://app.com${path}`))
    expect(res.headers.get("x-middleware-next")).toBe("1")
    expect(mockGetSession).not.toHaveBeenCalled()
  })

  it.each(["Cookie", "Authorization"])("validates %s credentials and preserves renewal cookies", async name => {
    mockGetSession.mockResolvedValue({ headers: new Headers({ "Set-Cookie": "session=renewed; HttpOnly" }), response: { user: { id: "u1" } } })
    const res = await middleware(makeReq("https://app.com/sign-up?redirect=%2Fc%2Fme", { [name]: "fixture" }))
    expect(mockGetSession).toHaveBeenCalledOnce()
    expect(res.headers.get("location")).toBe("https://app.com/c/me")
    expect(res.headers.get("Set-Cookie")).toContain("session=renewed")
  })

  describe("HTTPS enforcement", () => {
    it("301-redirects http → https for non-local hosts", async () => {
      const req = makeReq("http://example.com/c/me", { "x-forwarded-proto": "http" });
      const res = await middleware(req);
      expect(res.status).toBe(301);
      expect(res.headers.get("location")).toBe("https://example.com/c/me");
    });

    it("does NOT force https for localhost", async () => {
      mockGetSession.mockResolvedValue({ headers: new Headers(), response: null });
      const req = makeReq("http://localhost/c/me", { "x-forwarded-proto": "http" });
      const res = await middleware(req);
      // localhost is exempt → falls through to auth handling (sign-in redirect), not a 301 https redirect
      expect(res.status).not.toBe(301)
    });

    it("does NOT force https for 127.x", async () => {
      mockGetSession.mockResolvedValue({ headers: new Headers(), response: null });
      const req = makeReq("http://127.0.0.1/c/me", { "x-forwarded-proto": "http" });
      const res = await middleware(req);
      expect(res.status).not.toBe(301);
    });
  });

  describe("auth-required routes", () => {
    it.each(["/w", "/w/sample/home", "/w/sample.name/home", "/w/sample/agents/a/chat/b", "/w/sample/%broken", "/%77/sample/home", "/workspaces", "/dashboard", "/studio/new", "/studio/new/", "/invite/old-token"])("leaves deleted frontend path %s to ordinary route handling without looking up a session", async path => {
      for (const response of [null, { user: { id: "viewer" } }]) {
        mockGetSession.mockResolvedValue({ headers: new Headers({ "set-cookie": "session=renewed; Path=/" }), response });
        const res = await middleware(makeReq(`https://app.com${path}?token=private&workspace_id=private`));
        expect(res.headers.get("location")).toBeNull();
        expect(res.headers.get("x-middleware-next")).toBe("1");
        expect(res.headers.get("set-cookie")).toBeNull();
        expect(mockGetSession).not.toHaveBeenCalled();
      }
    });
    it("does not require auth for unlisted public paths", async () => {
      const req = makeReq("https://app.com/about", { "x-forwarded-proto": "https" });
      const res = await middleware(req);
      expect(res.headers.get("location")).toBeNull();
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it("serves /c/invite/<token> anonymously (preview-first, no login wall)", async () => {
      // The invite landing page is public even though it's under /c/ — a
      // logged-out visitor must SEE the invite and only hit login on Join.
      const req = makeReq("https://app.com/c/invite/tok_1", { "x-forwarded-proto": "https" });
      const res = await middleware(req);
      expect(res.headers.get("location")).toBeNull();
      expect(mockGetSession).not.toHaveBeenCalled();
    });


  });

  describe("crawler metadata HTTPS routing", () => {
    it.each(["/sitemap.xml", "/robots.txt"])("matches and redirects public HTTP metadata %s without session work", async path => {
      const url = `http://alook.ai${path}?source=fixture`;
      expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(true);
      const res = await middleware(makeReq(url, { "x-forwarded-proto": "http", Cookie: "session=fixture" }));
      expect(res.status).toBe(301);
      expect(res.headers.get("location")).toBe(`https://alook.ai${path}?source=fixture`);
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it.each(["/sitemap.xml", "/robots.txt"])("passes HTTPS metadata %s through without a session lookup", async path => {
      expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: `https://alook.ai${path}` })).toBe(true);
      const res = await middleware(makeReq(`https://alook.ai${path}`, { "x-forwarded-proto": "https", Cookie: "session=fixture" }));
      expect(res.headers.get("x-middleware-next")).toBe("1");
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it.each(["localhost", "127.0.0.1"])("keeps metadata HTTP usable on %s", async host => {
      for (const path of ["/sitemap.xml", "/robots.txt"]) {
        const url = `http://${host}:3001${path}`;
        expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(true);
        const res = await middleware(makeReq(url, { "x-forwarded-proto": "http" }));
        expect(res.headers.get("x-middleware-next")).toBe("1");
        expect(res.headers.get("location")).toBeNull();
      }
    });
  });

  describe("Next route matcher", () => {
    it.each(["/c/me", "/c/demo", "/demo", "/sign-in", "/w", "/studio/new"])("runs the ordinary middleware matcher for %s", url => {
      expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(true);
    });
    it.each(["/favicon.ico", "/_next/static/chunk.js", "/images/logo.png", "/about.pdf", "/w/sample.name/home", "/w/sample/agents/a.name/chat/b.json"])("retains the ordinary dotted-path exclusion for %s", url => {
      expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url })).toBe(false);
    });
  });

  describe("sign-in redirect when already authenticated (isSafeRedirect guard)", () => {
    async function signInWith(redirectParam: string | null) {
      mockGetSession.mockResolvedValue({
        headers: new Headers(),
        response: { user: { id: "u1" } },
      });
      const qs = redirectParam === null ? "" : `?redirect=${encodeURIComponent(redirectParam)}`;
      const req = makeReq(`https://app.com/sign-in${qs}`, { "x-forwarded-proto": "https", Cookie: "session=fixture" });
      const res = await middleware(req);
      return new URL(res.headers.get("location")!);
    }

    it("keeps a supplied safe same-origin return path", async () => {
      const loc = await signInWith("/removed/page");
      expect(loc.pathname).toBe("/removed/page");
    });

    it("rejects protocol-relative //evil.com → falls back to /c/me", async () => {
      const loc = await signInWith("//evil.com");
      expect(loc.pathname).toBe("/c/me");
      expect(loc.host).toBe("app.com");
    });

    it("rejects absolute https://evil.com → falls back to /c/me", async () => {
      const loc = await signInWith("https://evil.com");
      expect(loc.pathname).toBe("/c/me");
      expect(loc.host).toBe("app.com");
    });

    // Regression guard for the open-redirect bug fixed 2026-05-30 (planner approved + applied):
    // a backslash-prefixed path "/\evil.com" used to pass isSafeRedirect() (starts with "/",
    // not "//"), and the WHATWG URL parser treats "\" as "/", so it resolved to https://evil.com.
    // The guard now rejects any path whose 2nd char is "/" or "\", falling back to the default.
    it("rejects backslash /\\evil.com → falls back to /c/me (open-redirect guard)", async () => {
      const loc = await signInWith("/\\evil.com");
      expect(loc.pathname).toBe("/c/me");
      expect(loc.host).toBe("app.com");
    });

    it("does nothing special on /sign-in when unauthenticated", async () => {
      mockGetSession.mockResolvedValue({ headers: new Headers(), response: null });
      const req = makeReq("https://app.com/sign-in", { "x-forwarded-proto": "https" });
      const res = await middleware(req);
      // No session → NextResponse.next(), no redirect
      expect(res.headers.get("location")).toBeNull();
    });
  });

  describe("onboarding demo path rewrite", () => {
    it.each(["/c/demo", "/c/demo/"])("rewrites %s to /demo while preserving search params and avoiding session lookups", async path => {
      mockGetSession.mockImplementation(() => { throw new Error("Demo preview must not look up a session") });
      const res = await middleware(makeReq(`https://alook.ai${path}?tn=dark&theme=technostalgia`, {
        "x-forwarded-proto": "https",
        Cookie: "session=fixture",
        [SIGN_OUT_ENTRY_HEADER]: "1",
      }));
      expect(res.headers.get("x-middleware-rewrite")).toBe("https://alook.ai/demo?tn=dark&theme=technostalgia");
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("set-cookie")).toBeNull();
      expect(res.headers.get(`x-middleware-request-${SIGN_OUT_ENTRY_HEADER}`)).toBeNull();
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it("keeps /demo passed through unchanged for external callers", async () => {
      mockGetSession.mockImplementation(() => { throw new Error("Demo preview must not look up a session") });
      const res = await middleware(makeReq("https://alook.ai/demo?tn=light", { "x-forwarded-proto": "https" }));
      expect(res.headers.get("x-middleware-next")).toBe("1");
      expect(res.headers.get("x-middleware-rewrite")).toBeNull();
      expect(res.headers.get("location")).toBeNull();
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it("301-upgrades http://alook.ai/c/demo to https before rewriting", async () => {
      const res = await middleware(makeReq("http://alook.ai/c/demo", { "x-forwarded-proto": "http" }));
      expect(res.status).toBe(301);
      expect(res.headers.get("location")).toBe("https://alook.ai/c/demo");
    });

    it("still 302-redirects /c/demo on alook.page to https://alook.ai/", async () => {
      const res = await middleware(makeReq("https://alook.page/c/demo", { "x-forwarded-proto": "https" }));
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("https://alook.ai/");
      expect(mockGetSession).not.toHaveBeenCalled();
    });
  });

  describe("alook.page public share host routing", () => {
    const validToken = "A".repeat(43);

    it("rewrites /<43-char-token> on alook.page to /p/<token>", async () => {
      const res = await middleware(makeReq(`https://alook.page/${validToken}`, { "x-forwarded-proto": "https" }));
      expect(res.headers.get("x-middleware-rewrite")).toBe(`https://alook.page/p/${validToken}`);
      expect(res.headers.get("location")).toBeNull();
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it("keeps /p/<43-char-token> and /api/public/pages/* working on alook.page", async () => {
      const compat = await middleware(makeReq(`https://alook.page/p/${validToken}`, { "x-forwarded-proto": "https" }));
      expect(compat.headers.get("x-middleware-next")).toBe("1");
      expect(compat.headers.get("location")).toBeNull();

      const api = await middleware(makeReq(`https://alook.page/api/public/pages/${validToken}/viewer-token`, { "x-forwarded-proto": "https" }));
      expect(api.headers.get("x-middleware-next")).toBe("1");
      expect(api.headers.get("location")).toBeNull();
    });

    it("serves Disallow-all robots.txt on alook.page", async () => {
      const res = await middleware(makeReq("https://alook.page/robots.txt", { "x-forwarded-proto": "https" }));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("User-agent: *\nDisallow: /\n");
    });

    it("returns 404 for non-public API paths on alook.page", async () => {
      for (const path of ["/api/auth/get-session", "/api/community/pages/p1/share", "/api/health"]) {
        const res = await middleware(makeReq(`https://alook.page${path}`, { "x-forwarded-proto": "https" }));
        expect(res.status).toBe(404);
      }
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it("302-redirects root and non-public routes on alook.page to https://alook.ai/", async () => {
      for (const path of ["/", "/sign-in", "/c/me", "/pricing", "/sitemap.xml", "/too-short"]) {
        const res = await middleware(makeReq(`https://alook.page${path}`, { "x-forwarded-proto": "https" }));
        expect(res.status).toBe(302);
        expect(res.headers.get("location")).toBe("https://alook.ai/");
      }
      expect(mockGetSession).not.toHaveBeenCalled();
    });

    it("301-upgrades http://alook.page/<token> to https before rewriting", async () => {
      const res = await middleware(makeReq(`http://alook.page/${validToken}`, { "x-forwarded-proto": "http" }));
      expect(res.status).toBe(301);
      expect(res.headers.get("location")).toBe(`https://alook.page/${validToken}`);
    });
  });
});
