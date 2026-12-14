import { withAuth } from "./auth-policy"
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: vi.fn(async () => ({ env: { DB: {} }, ctx: { waitUntil: vi.fn() } })),
}));

vi.mock("@/lib/db", () => ({
  getDb: vi.fn(() => ({})),
  getPrimaryDb: vi.fn(() => ({ primary: true })),
}));

vi.mock("@alook/shared/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared/db")>(),
  createDb: vi.fn(() => ({})),
  queries: {
    user: {
      getUserInternal: vi.fn(),
    },
    communityBot: {
      getBotOwnedBy: vi.fn(),
    },
  },
}));

const mockGetSession = vi.fn();
const mockSignOut = vi.fn();
vi.mock("@/lib/auth", () => ({
  getAuth: vi.fn(() => ({
    api: { getSession: mockGetSession, signOut: mockSignOut },
  })),
}));

import { humanAuthPolicy, cookieHumanAuthPolicy, optionalAuthPolicy } from "./auth";
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_BOT_ACTOR_HEADER, COMMUNITY_CONTRACT_HEADER } from "@alook/shared";
import { queries } from "@alook/shared/db";
import { communityActorPolicy, type CommunityActor } from "./community-actor";

const mockGetUserInternal = queries.user.getUserInternal as ReturnType<typeof vi.fn>;
const mockGetCloudflareContext = getCloudflareContext as unknown as ReturnType<typeof vi.fn>;

const testHandler = vi.fn(async (_req: NextRequest, ctx: any) =>
  NextResponse.json({ ok: true, ctx })
);

describe("withAuth middleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no KV bound (cold-path every request), matching original tests.
    mockGetCloudflareContext.mockResolvedValue({ env: { DB: {} }, ctx: { waitUntil: vi.fn() } });
  });

  const wrapped = withAuth(humanAuthPolicy, testHandler);

  it("returns 401 when Authorization header is missing", async () => {
    const req = new NextRequest("http://localhost/api/test");
    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(body.error).toBe("unauthorized");
  });

  it("returns 401 when Authorization format is not Bearer", async () => {
    const req = new NextRequest("http://localhost/api/test", {
      headers: { Authorization: "Basic abc123" },
    });
    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(body.error).toBe("unauthorized");
  });

  it("returns 401 when Authorization has no token after Bearer", async () => {
    const req = new NextRequest("http://localhost/api/test", {
      headers: { Authorization: "Bearer " },
    });

    mockGetSession.mockResolvedValue({ headers: new Headers(), response: null });

    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(body.error).toBe("unauthorized");
  });

  it("rejects a crk_ runner-key bearer — a bot never authenticates as a human here (§5 red line)", async () => {
    // Privilege-escalation invariant: the human-only community
    // surfaces (/bots/*, /daemon/*, human inbox, channel management) stay on
    // withAuth, NOT communityActorPolicy. A crk_ bearer is neither an al_ machine
    // token nor a session, so it falls through to the session path and finds no
    // session → 401. This is what keeps a bot structurally unable to reach a
    // human-only route after the actor unification.
    const req = new NextRequest("http://localhost/api/test", {
      headers: { Authorization: "Bearer crk_somebottoken" },
    });
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: null });

    const res = await wrapped(req);
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("unauthorized");
  });

  it("authenticates valid Better Auth Cookie session and passes userId/email to handler", async () => {
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "user-1", email: "user@example.com" } },
    });

    const req = new NextRequest("http://localhost/api/test", {
      headers: { Cookie: "better-auth.session_token=live" },
    });
    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.ctx.userId).toBe("user-1");
    expect(body.ctx.email).toBe("user@example.com");
    expect(testHandler).toHaveBeenCalledOnce();
  });

  it("keeps concurrent cookie sessions request-local", async () => {
    mockGetSession.mockImplementation(async ({ headers }: { headers: Headers }) => {
      const id = headers.get("Cookie")?.split("=")[1] ?? "missing";
      return {
        headers: new Headers({ "Set-Cookie": `viewer=${id}; Path=/` }),
        response: { user: { id, email: `${id}@example.com` } },
      };
    });

    const [first, second] = await Promise.all([
      wrapped(new NextRequest("http://localhost/api/test", {
        headers: { Cookie: "viewer=user-a" },
      })),
      wrapped(new NextRequest("http://localhost/api/test", {
        headers: { Cookie: "viewer=user-b" },
      })),
    ]);
    const [firstBody, secondBody] = await Promise.all([first.json(), second.json()]);

    expect(firstBody.ctx.userId).toBe("user-a");
    expect(secondBody.ctx.userId).toBe("user-b");
    expect(first.headers.get("Set-Cookie")).toContain("viewer=user-a");
    expect(second.headers.get("Set-Cookie")).toContain("viewer=user-b");
  });

  it.each([
    [undefined, "Cookie, Authorization"],
    ["Accept-Encoding", "Accept-Encoding, Cookie, Authorization"],
    ["cOoKiE, Authorization", "cOoKiE, Authorization"],
    ["*", "*"],
  ])("keeps private cookie media credential-specific while preserving Vary %s", async (vary, expected) => {
    mockGetSession.mockResolvedValue({
      headers: new Headers({ "Set-Cookie": "viewer=refreshed; Path=/" }),
      response: { user: { id: "A", email: "a@example.com" } },
    });
    const original = new Response("media", { headers: {
      "Cache-Control": "private, max-age=31536000, immutable",
      ETag: '"media-v1"',
      ...(vary ? { Vary: vary } : {}),
    } });
    const res = await withAuth(humanAuthPolicy, async () => original)(new NextRequest("http://localhost/media", { headers: { Cookie: "viewer=A" } }));
    expect(res.headers.get("Vary")).toBe(expected === "*" ? expected : `${expected}, X-Alook-Bot-Id`);
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
    expect(res.headers.get("ETag")).toBe('"media-v1"');
    expect(res.headers.get("Set-Cookie")).toContain("viewer=refreshed");
    expect(res.body).toBe(original.body);
    expect(await res.text()).toBe("media");
  });

  it("preserves the declared public response policy", async () => {
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: { user: { id: "A", email: "a@example.com" } } });
    const original = new Response("public", { headers: { "Cache-Control": "public, max-age=300", Vary: "Accept-Encoding" } });
    const res = await withAuth(humanAuthPolicy, async () => original)(new NextRequest("http://localhost/public"));
    expect(res).toBe(original);
    expect(res.headers.get("Vary")).toBe("Accept-Encoding");
  });

  it("rejects a session whose user carries isBot=true (guard reads it off the session user, no getUserInternal)", async () => {
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "bot-1", email: "bot@x.ai", isBot: true, deletedAt: null } },
    });

    const req = new NextRequest("http://localhost/api/test", {
      headers: { Authorization: "Bearer some-session-token" },
    });
    const res = await wrapped(req);

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("session no longer valid");
    expect(testHandler).not.toHaveBeenCalled();
  });

  it("rejects a session whose user is soft-deleted (deletedAt set)", async () => {
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "user-x", email: "x@example.com", isBot: false, deletedAt: "2026-07-29T00:00:00.000Z" } },
    });

    const req = new NextRequest("http://localhost/api/test", {
      headers: { Authorization: "Bearer some-session-token" },
    });
    const res = await wrapped(req);

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("session no longer valid");
    expect(mockSignOut).toHaveBeenCalledWith({ headers: req.headers });
    expect(testHandler).not.toHaveBeenCalled();
  });

  it("returns 401 when Better Auth session is null", async () => {
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: null });

    const req = new NextRequest("http://localhost/api/test", {
      headers: { Authorization: "Bearer some-session-token" },
    });
    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(body.error).toBe("unauthorized");
  });

  it("rejects retired al_ credentials without consulting a live cookie or infrastructure", async () => {
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: { user: { id: "owner", email: "owner@example.test" } } });
    const res = await wrapped(new NextRequest("http://localhost/api/test", { headers: { Authorization: "Bearer al_retired", Cookie: "better-auth.session_token=live" } }));
    expect(res.status).toBe(401);
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(mockGetCloudflareContext).not.toHaveBeenCalled();
    expect(testHandler).not.toHaveBeenCalled();
  });

  it("resolves dynamic params from context", async () => {
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "user-p", email: "p@example.com" } },
    });

    const req = new NextRequest("http://localhost/api/test");
    const res = await wrapped(req, {
      params: Promise.resolve({ id: "x" }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ctx.params).toEqual({ id: "x" });
  });

  it("allows Better Auth cookieCache on community media GET/HEAD while disabling it on non-media community routes", async () => {
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "user-1", email: "user@example.com" } },
    });

    for (const [method, path, expectedDisable] of [
      ["GET", "/api/community/users/u1/avatar?v=1", false],
      ["HEAD", "/api/community/bots/b1/avatar?v=2", false],
      ["GET", "/api/community/servers/s1/icon?v=k", false],
      ["GET", "/api/community/channels/c1/attachments/a1/thumbnail", false],
      ["POST", "/api/community/bots/b1/avatar", true],
      ["GET", "/api/community/users/me/profile", true],
    ] as const) {
      mockGetSession.mockClear();
      const headers: Record<string, string> = { Cookie: "better-auth.session_token=live" };
      if (expectedDisable) headers[COMMUNITY_CONTRACT_HEADER] = String(BUSINESS_SCHEMA_VERSION);
      await wrapped(new NextRequest(`http://localhost${path}`, { method, headers }));
      expect(mockGetSession).toHaveBeenCalledWith(expect.objectContaining({
        query: { disableCookieCache: expectedDisable },
      }));
    }
  });
});

describe("optionalAuthPolicy middleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCloudflareContext.mockResolvedValue({ env: { DB: {} }, ctx: { waitUntil: vi.fn() } });
  });

  const wrapped = withAuth(optionalAuthPolicy, testHandler);

  it("runs the handler anonymously (userId undefined, NOT 401) when there is no session", async () => {
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: null });

    const req = new NextRequest("http://localhost/api/test");
    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.ctx.userId).toBeUndefined();
    expect(testHandler).toHaveBeenCalledOnce();
  });

  it("passes userId/email when a valid session is present", async () => {
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "user-1", email: "user@example.com" } },
    });

    const req = new NextRequest("http://localhost/api/test");
    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ctx.userId).toBe("user-1");
    expect(body.ctx.email).toBe("user@example.com");
  });

  it("degrades a soft-deleted session to anonymous (NOT 401) and still runs the handler", async () => {
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "user-x", email: "x@example.com", isBot: false, deletedAt: "2026-07-29T00:00:00.000Z" } },
    });

    const req = new NextRequest("http://localhost/api/test");
    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ctx.userId).toBeUndefined();
    expect(testHandler).toHaveBeenCalledOnce();
  });

  it("degrades a bot session to anonymous (NOT 401)", async () => {
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "bot-1", email: "bot@x.ai", isBot: true, deletedAt: null } },
    });

    const req = new NextRequest("http://localhost/api/test");
    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ctx.userId).toBeUndefined();
    expect(testHandler).toHaveBeenCalledOnce();
  });

  it("degrades to anonymous (NOT 503) when getSession throws on both attempts — page is public-readable, fail open", async () => {
    mockGetSession.mockRejectedValue(new Error("better-auth down"));

    const req = new NextRequest("http://localhost/api/test");
    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ctx.userId).toBeUndefined();
    expect(testHandler).toHaveBeenCalledOnce();
  });

  it("does NOT consult the machine-token path — an al_ bearer is ignored, session resolves anonymous", async () => {
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: null });

    const req = new NextRequest("http://localhost/api/test", {
      headers: { Authorization: "Bearer al_secret_token" },
    });
    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ctx.userId).toBeUndefined();
    // The optional wrapper never touches the machine-token D1 lookup.
  });

  it("resolves dynamic params from context", async () => {
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: null });

    const req = new NextRequest("http://localhost/api/test");
    const res = await wrapped(req, { params: Promise.resolve({ token: "t1" }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.ctx.params).toEqual({ token: "t1" });
  });
});

describe("cookieHumanAuthPolicy middleware", () => {
  const wrapped = withAuth(cookieHumanAuthPolicy, testHandler);

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCloudflareContext.mockResolvedValue({
      env: { DB: {} },
      ctx: { waitUntil: vi.fn() },
    });
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "user-1", email: "live@example.com", isBot: false, deletedAt: null } },
    });
  });

  it("requires a same-origin POST before resolving the session", async () => {
    const req = new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });

    const res = await wrapped(req);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "FORBIDDEN" });
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it("accepts the exact preserved localhost Host through the development ingress", async () => {
    const req = new NextRequest("http://127.0.0.1:3001/api/test", {
      method: "POST",
      headers: {
        Host: "localhost:3000",
        Origin: "http://localhost:3000",
        "X-Forwarded-Host": "localhost:3000",
      },
    });

    const res = await wrapped(req);

    expect(res.status).toBe(200);
    expect(testHandler).toHaveBeenCalledOnce();
  });

  it("rejects a mismatched Host and a non-loopback internal target", async () => {
    for (const req of [
      new NextRequest("http://127.0.0.1:3001/api/test", {
        method: "POST",
        headers: { Host: "evil.example", Origin: "http://localhost:3000" },
      }),
      new NextRequest("http://internal.example/api/test", {
        method: "POST",
        headers: { Host: "localhost:3000", Origin: "http://localhost:3000" },
      }),
    ]) {
      const res = await wrapped(req);
      expect(res.status).toBe(403);
    }
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it("rejects a malformed Origin without throwing", async () => {
    const req = new NextRequest("http://127.0.0.1:3001/api/test", {
      method: "POST",
      headers: { Host: "localhost:3000", Origin: "not-an-origin" },
    });

    const res = await wrapped(req);

    expect(res.status).toBe(403);
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it("distinguishes an absent cookie from transient session validation failure", async () => {
    const req = new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: { Origin: "https://alook.ai" },
    });
    mockGetSession.mockResolvedValueOnce({ headers: new Headers(), response: null });
    const absent = await wrapped(req);
    expect(absent.status).toBe(401);
    expect(await absent.json()).toEqual({ error: "UNAUTHORIZED" });

    mockGetSession.mockRejectedValue(new Error("auth unavailable"));
    const transient = await wrapped(req);
    expect(transient.status).toBe(503);
    expect(await transient.json()).toEqual({ error: "SESSION_VALIDATION_FAILED" });
  });

  it("rejects an al_ bearer even when a browser cookie could also resolve", async () => {
    const req = new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: {
        Origin: "https://alook.ai",
        Authorization: "Bearer al_machine_token",
      },
    });

    const res = await wrapped(req);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "UNAUTHORIZED" });
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it("rejects a Better Auth bearer because deletion is cookie-session only", async () => {
    const req = new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: {
        Origin: "https://alook.ai",
        Authorization: "Bearer browser_session_token",
      },
    });

    const res = await wrapped(req);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "UNAUTHORIZED" });
    expect(mockGetSession).not.toHaveBeenCalled();
  });

  it("resolves live primary session with disableCookieCache=true without a redundant getUserInternal lookup", async () => {
    const waitUntil = vi.fn();
    mockGetCloudflareContext.mockResolvedValue({ env: { DB: {} }, ctx: { waitUntil } });
    const req = new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: { Origin: "https://alook.ai" },
    });

    const res = await wrapped(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(mockGetSession).toHaveBeenCalledWith(expect.objectContaining({
      query: { disableCookieCache: true },
      returnHeaders: true,
    }));
    expect(mockGetUserInternal).not.toHaveBeenCalled();
    expect(body.ctx.email).toBe("live@example.com");
    expect(body.ctx.executionContext).toEqual({});
  });

  it("forwards both direct and promised route params", async () => {
    const request = () => new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: { Origin: "https://alook.ai" },
    });

    const direct = await wrapped(request(), { params: { source: "direct" } });
    expect((await direct.json()).ctx.params).toEqual({ source: "direct" });

    const promised = await wrapped(request(), {
      params: Promise.resolve({ source: "promised" }),
    });
    expect((await promised.json()).ctx.params).toEqual({ source: "promised" });
  });

  it("returns 503 when live session validation fails", async () => {
    mockGetSession.mockRejectedValue(new Error("primary down"));
    const req = new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: { Origin: "https://alook.ai" },
    });

    const res = await wrapped(req);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "SESSION_VALIDATION_FAILED" });
    expect(testHandler).not.toHaveBeenCalled();
  });

  it("rejects a soft-deleted live user from the session join and clears auth cookies", async () => {
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "user-1", email: "live@example.com", isBot: false, deletedAt: "2026-12-13T00:00:00.000Z" } },
    });
    const req = new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: { Origin: "https://alook.ai" },
    });

    const res = await wrapped(req);

    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toHaveLength(4);
    expect(mockGetUserInternal).not.toHaveBeenCalled();
    expect(testHandler).not.toHaveBeenCalled();
  });

  it("rejects a bot in the live session and clears auth cookies", async () => {
    mockGetSession.mockResolvedValue({
      headers: new Headers(),
      response: { user: { id: "bot-1", email: "bot@example.com", isBot: true, deletedAt: null } },
    });
    const req = new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: { Origin: "https://alook.ai" },
    });

    const res = await wrapped(req);

    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toHaveLength(4);
    expect(mockGetUserInternal).not.toHaveBeenCalled();
    expect(testHandler).not.toHaveBeenCalled();
  });

  it("forwards Better Auth cookie refresh headers", async () => {
    const headers = new Headers();
    headers.append("Set-Cookie", "better-auth.session_data=fresh; Path=/");
    mockGetSession.mockResolvedValue({
      headers,
      response: { user: { id: "user-1", email: "stale@example.com" } },
    });
    const req = new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: { Origin: "https://alook.ai" },
    });

    const res = await wrapped(req);

    expect(res.headers.getSetCookie()).toContain("better-auth.session_data=fresh; Path=/");
  });

  it("does not reissue a session cookie that the handler explicitly clears", async () => {
    const headers = new Headers();
    headers.append("Set-Cookie", "better-auth.session_data=fresh; Path=/");
    mockGetSession.mockResolvedValue({
      headers,
      response: { user: { id: "user-1", email: "stale@example.com" } },
    });
    const deletingHandler = vi.fn(async () => {
      const response = NextResponse.json({ ok: true });
      response.cookies.set("better-auth.session_data", "", { maxAge: 0, path: "/" });
      return response;
    });
    const req = new NextRequest("https://alook.ai/api/test", {
      method: "POST",
      headers: { Origin: "https://alook.ai" },
    });

    const res = await withAuth(cookieHumanAuthPolicy, deletingHandler)(req);
    const cookies = res.headers.getSetCookie();

    expect(cookies).not.toContain("better-auth.session_data=fresh; Path=/");
    expect(cookies.filter((cookie) => cookie.startsWith("better-auth.session_data=")))
      .toHaveLength(1);
  });
});

describe("human-only bot-selection rejection", () => {
  it.each([humanAuthPolicy, cookieHumanAuthPolicy, optionalAuthPolicy])("rejects bot selection before a human-only handler can mutate the owner (%#)", async (policy) => {
    const handler = vi.fn(async () => NextResponse.json({ ok: true }))
    const response = await withAuth(policy, handler)(new NextRequest("http://localhost/api/community/bots", { headers: { "X-Alook-Bot-Id": "bot_1", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }, method: "POST" }))
    expect(response.status).toBe(403)
    expect(handler).not.toHaveBeenCalled()
  })
})

describe("current contract with actual owner-delegated actor authentication", () => {
  const ownedBot = queries.communityBot.getBotOwnedBy as ReturnType<typeof vi.fn>
  const route = vi.fn(async (_request: NextRequest, context: { actor: CommunityActor }) => NextResponse.json({ actor: context.actor }))
  const request = (version: string | null = String(BUSINESS_SCHEMA_VERSION)) => {
    const headers = new Headers({ Cookie: "owner-session", [COMMUNITY_BOT_ACTOR_HEADER]: "selected-bot" })
    if (version !== null) headers.set(COMMUNITY_CONTRACT_HEADER, version)
    return new NextRequest("http://localhost/api/community/servers/channels", { headers })
  }
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetCloudflareContext.mockResolvedValue({ env: { DB: {} }, ctx: { waitUntil: vi.fn() } })
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: { user: { id: "owner", email: "owner@example.test", isBot: false, deletedAt: null } } })
    ownedBot.mockResolvedValue({ id: "selected-bot", machineId: "machine", isActive: true })
  })
  it("admits the current owner session only after real auth and scoped bot resolution", async () => {
    const response = await withAuth(communityActorPolicy(), route)(request())
    expect(response.status).toBe(200)
    expect(ownedBot).toHaveBeenCalledWith({}, "selected-bot", "owner")
    expect(await response.json()).toEqual({ actor: { kind: "bot", userId: "selected-bot", ownerUserId: "owner", machineId: "machine", isActive: true, delegatedByUserId: "owner" } })
    expect(response.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(response.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    for (const field of ["Cookie", "Authorization", COMMUNITY_CONTRACT_HEADER, COMMUNITY_BOT_ACTOR_HEADER]) expect(response.headers.get("Vary")).toContain(field)
  })
  it.each([null, "2", "3", String(BUSINESS_SCHEMA_VERSION + 1)])("does not exempt a cookie request with bot selection and contract %s", async version => {
    const response = await withAuth(communityActorPolicy(), route)(request(version))
    expect(response.status).toBe(400)
    expect(mockGetSession).not.toHaveBeenCalled()
    expect(ownedBot).not.toHaveBeenCalled()
    expect(route).not.toHaveBeenCalled()
  })
  it("does not resolve or impersonate a selected bot without an authenticated owner", async () => {
    mockGetSession.mockResolvedValue({ headers: new Headers(), response: null })
    const response = await withAuth(communityActorPolicy(), route)(request())
    expect(response.status).toBe(401)
    expect(ownedBot).not.toHaveBeenCalled()
    expect(route).not.toHaveBeenCalled()
  })
  it("keeps foreign or missing bot refusal after the owner is authenticated", async () => {
    ownedBot.mockResolvedValue(null)
    const response = await withAuth(communityActorPolicy(), route)(request())
    expect(response.status).toBe(404)
    expect(ownedBot).toHaveBeenCalledWith({}, "selected-bot", "owner")
    expect(route).not.toHaveBeenCalled()
  })
  it("rejects retired tokens before resolving an owner-selected bot", async () => {
    const req = request(null)
    req.headers.set("Authorization", "Bearer al_retired")
    const response = await withAuth(communityActorPolicy(), route)(req)
    expect(response.status).toBe(401)
    expect(mockGetSession).not.toHaveBeenCalled()
    expect(ownedBot).not.toHaveBeenCalled()
    expect(route).not.toHaveBeenCalled()
  })
})
