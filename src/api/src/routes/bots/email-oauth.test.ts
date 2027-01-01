import crypto from "node:crypto";
import http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AppEnv, ApiEnv } from "../../types";

const mockGetBotOwnedBy = vi.fn();
const mockGetBotWebhookById = vi.fn();
const mockCheckRateLimit = vi.fn();
let mockHumanAuthenticated = true;

vi.mock("../../middleware/auth", () => ({
  authenticateHumanRequest: async () =>
    mockHumanAuthenticated
      ? { ok: true, auth: { userId: "user_owner_1", isBot: false } }
      : { ok: false, response: Response.json({ error: "unauthorized" }, { status: 401 }) },
  requireHumanAuth: () => async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    c.set("humanAuth", { userId: "user_owner_1", isBot: false });
    await next();
  },
  requireDaemonAuth: () => async (c: { set: (k: string, v: unknown) => void }, next: () => Promise<void>) => {
    c.set("daemonAuth", { userId: "user_owner_1", machineId: "cm_test_1" });
    await next();
  },
}));

vi.mock("../../services/db", () => ({ getDb: () => ({}), getPrimaryDb: () => ({}) }));

vi.mock("@alook/shared/db", () => ({
  queries: {
    communityBot: { getBotOwnedBy: (...args: unknown[]) => mockGetBotOwnedBy(...args) },
    communityBotWebhook: { getBotWebhookById: (...args: unknown[]) => mockGetBotWebhookById(...args) },
  },
}));

vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}));

import {
  GMAIL_OAUTH_SCOPES,
  consumeEmailOAuthHandoff,
  createEmailOAuthRoutes,
  sanitizeRelativeReturnTo,
} from "./email-oauth";

describe("Stateless Gmail OAuth API broker", () => {
  let mockServer: http.Server;
  let mockBaseUrl: string;
  let refreshFailureBody: { status: number; error: string } | null = null;
  let returnedScope = GMAIL_OAUTH_SCOPES.join(" ");
  let lastAuthCodeVerifier: string | null = null;
  let authCodeExchangeCount = 0;
  const claimedJtis = new Set<string>();

  beforeEach(async () => {
    refreshFailureBody = null;
    mockHumanAuthenticated = true;
    returnedScope = GMAIL_OAUTH_SCOPES.join(" ");
    lastAuthCodeVerifier = null;
    authCodeExchangeCount = 0;
    claimedJtis.clear();
    mockCheckRateLimit.mockImplementation(async (_env: unknown, name: string, key: string) => {
      if (name === "email:oauthJti") {
        if (claimedJtis.has(key)) return { allowed: false, retryAfterSec: 120 };
        claimedJtis.add(key);
        return { allowed: true };
      }
      return { allowed: true };
    });
    mockGetBotOwnedBy.mockResolvedValue({ id: "bot_1", machineId: "cm_test_1" });
    mockGetBotWebhookById.mockResolvedValue({ id: "wh_gm_1", category: "email", provider: "gmail", enabled: true });

    mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString("utf8");
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (url.pathname === "/token") {
        const form = new URLSearchParams(body);
        if (form.get("grant_type") === "authorization_code") {
          authCodeExchangeCount += 1;
          lastAuthCodeVerifier = form.get("code_verifier");
          return json(200, {
            access_token: "ya29.cb-access",
            refresh_token: "1//cb-refresh-secret",
            expires_in: 3600,
            scope: returnedScope,
          });
        }
        if (form.get("grant_type") === "refresh_token") {
          if (refreshFailureBody) return json(refreshFailureBody.status, { error: refreshFailureBody.error });
          return json(200, { access_token: "ya29.fresh-access", expires_in: 3600 });
        }
      }
      if (url.pathname === "/gmail/v1/users/me/profile") {
        return json(200, { emailAddress: "gus@gmail.com", historyId: "5001" });
      }
      json(404, { error: "not_found" });
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => {
        const addr = mockServer.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        mockBaseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((r) => mockServer.close(() => r()));
    vi.clearAllMocks();
  });

  const makeEnv = (): ApiEnv =>
    ({
      BETTER_AUTH_URL: "https://alook.ai",
      BETTER_AUTH_SECRET: "test-better-auth-secret-32-chars-minimum",
      ENCRYPTION_KEY: "test-encryption-key-32-chars-minimum",
      GOOGLE_GMAIL_CLIENT_ID: "gmail-client-id-123",
      GOOGLE_GMAIL_CLIENT_SECRET: "gmail-client-secret-456",
    }) as ApiEnv;

  const makeApp = () =>
    new Hono<AppEnv>().route(
      "/api/community/email/oauth",
      createEmailOAuthRoutes({
        urls: { authUrl: `${mockBaseUrl}/auth`, tokenUrl: `${mockBaseUrl}/token`, apiBase: mockBaseUrl },
      }),
    );

  it("blocks open redirects, non-/c/ paths, and hash fragments in returnTo", () => {
    expect(sanitizeRelativeReturnTo("https://evil.com")).toBe("/c/me/bots");
    expect(sanitizeRelativeReturnTo("//evil.com/phish")).toBe("/c/me/bots");
    expect(sanitizeRelativeReturnTo("/c/me#injected=1")).toBe("/c/me/bots");
    expect(sanitizeRelativeReturnTo("/p/secret-page")).toBe("/c/me/bots");
    expect(sanitizeRelativeReturnTo("/blog/post")).toBe("/c/me/bots");
    expect(sanitizeRelativeReturnTo("/api/community/bots")).toBe("/c/me/bots");
    expect(sanitizeRelativeReturnTo("/cc/me")).toBe("/c/me/bots");
    expect(sanitizeRelativeReturnTo("/c")).toBe("/c");
    expect(sanitizeRelativeReturnTo("/c/me/bots?open=1")).toBe("/c/me/bots?open=1");
  });

  it("enforces start errors, callback redirect, scopes, JTI replay, AAD, and refresh D1 binding", async () => {
    const app = makeApp();
    const env = makeEnv();

    // R7 P2-3: /start top-level navigation errors redirect cleanly with no-store + no-referrer (never raw JSON)
    const badStart = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/start?returnTo=%2Fc%2Fme%2Fbots"),
      env,
    );
    expect(badStart.status).toBe(302);
    expect(badStart.headers.get("location")).toBe("/c/me/bots#gmail_oauth_error=invalid_request");
    expect(badStart.headers.get("cache-control")).toContain("no-store");
    expect(badStart.headers.get("referrer-policy")).toBe("no-referrer");

    mockHumanAuthenticated = false;
    const unauthStart = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/start?botId=bot_1&webhookId=wh_gm_1&returnTo=%2Fc%2Fme"),
      env,
    );
    expect(unauthStart.status).toBe(302);
    expect(unauthStart.headers.get("location")).toBe("/c/me#gmail_oauth_error=auth_required");
    mockHumanAuthenticated = true;

    // P2-4 & P2-3: /start redirects on paused/disabled Gmail triggers
    mockGetBotWebhookById.mockResolvedValueOnce({
      id: "wh_gm_1", category: "email", provider: "gmail", enabled: false,
    });
    const pausedStart = await app.fetch(
      new Request(
        "https://alook.ai/api/community/email/oauth/start"
        + "?botId=bot_1&webhookId=wh_gm_1&intent=connect&returnTo=%2Fc%2Fme%2Fbots",
      ),
      env,
    );
    expect(pausedStart.status).toBe(302);
    expect(pausedStart.headers.get("location")).toBe("/c/me/bots#gmail_oauth_error=trigger_not_found");

    // 1. Start OAuth
    const startRes = await app.fetch(
      new Request(
        "https://alook.ai/api/community/email/oauth/start"
        + "?botId=bot_1&webhookId=wh_gm_1&intent=connect&returnTo=%2Fc%2Fme",
      ),
      env,
    );
    expect(startRes.status).toBe(302);
    const location = new URL(startRes.headers.get("location")!);
    expect(location.searchParams.get("scope")).toBe(GMAIL_OAUTH_SCOPES.join(" "));
    expect(location.searchParams.get("access_type")).toBe("offline");
    expect(location.searchParams.get("prompt")).toBe("consent");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    const codeChallenge = location.searchParams.get("code_challenge")!;
    expect(codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const state = location.searchParams.get("state")!;
    const bindCookie = (startRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(bindCookie).toMatch(/^alook_gmail_oauth_bind=[0-9a-f]{32}$/);

    // P1-1: /callback re-verifies owned & enabled trigger BEFORE calling Google token exchange
    mockGetBotWebhookById.mockResolvedValueOnce({
      id: "wh_gm_1", category: "email", provider: "gmail", enabled: false,
    });
    const disabledCb = await app.fetch(
      new Request(
        `https://alook.ai/api/community/email/oauth/callback?state=${encodeURIComponent(state)}&code=auth-code-1`,
        { headers: { Cookie: bindCookie } },
      ),
      env,
    );
    expect(disabledCb.status).toBe(302);
    expect(disabledCb.headers.get("location")).toBe("/c/me#gmail_oauth_error=trigger_not_found");
    expect(authCodeExchangeCount).toBe(0);

    // State ciphertext cannot be replayed as handoff token (AAD separation P2-1)
    const crossAad = await consumeEmailOAuthHandoff(env, state, {
      userId: "user_owner_1", botId: "bot_1", triggerId: "wh_gm_1", accountEmail: "gus@gmail.com",
    });
    expect(crossAad.ok).toBe(false);

    // Unauthenticated /callback redirects cleanly to /c/me/bots instead of raw 401 JSON (P1-3, P2-2)
    mockHumanAuthenticated = false;
    const unauthCb = await app.fetch(
      new Request(`https://alook.ai/api/community/email/oauth/callback?state=${encodeURIComponent(state)}&code=abc`),
      env,
    );
    expect(unauthCb.status).toBe(302);
    expect(unauthCb.headers.get("location")).toBe("/c/me/bots#gmail_oauth_error=auth_required");
    mockHumanAuthenticated = true;

    // Missing bind cookie rejected
    const csrfRes = await app.fetch(
      new Request(`https://alook.ai/api/community/email/oauth/callback?state=${encodeURIComponent(state)}&code=abc`),
      env,
    );
    expect(csrfRes.status).toBe(302);
    expect(csrfRes.headers.get("location")).toContain("#gmail_oauth_error=invalid_state");

    // Partial/granular scope missing compose rejected (P1-5)
    returnedScope = "https://www.googleapis.com/auth/gmail.readonly";
    const missingScopeRes = await app.fetch(
      new Request(`https://alook.ai/api/community/email/oauth/callback?state=${encodeURIComponent(state)}&code=abc`, {
        headers: { cookie: bindCookie },
      }),
      env,
    );
    expect(missingScopeRes.headers.get("location")).toBe("/c/me#gmail_oauth_error=missing_scopes");
    returnedScope = GMAIL_OAUTH_SCOPES.join(" ");

    // Valid callback exchanges code, verifies profile, returns sealed handoff
    const cbRes = await app.fetch(
      new Request(`https://alook.ai/api/community/email/oauth/callback?state=${encodeURIComponent(state)}&code=good`, {
        headers: { cookie: bindCookie },
      }),
      env,
    );
    const cbLoc = cbRes.headers.get("location")!;
    expect(cbLoc.startsWith("/c/me#gmail_oauth=")).toBe(true);
    expect(cbLoc).not.toContain("1//cb-refresh-secret");
    const handoffData = JSON.parse(decodeURIComponent(cbLoc.split("#gmail_oauth=")[1]!)) as {
      handoffToken: string; accountEmail: string;
    };

    // Concurrent single-use handoff claim (P0-5): strictly 1 of 3 parallel calls succeeds
    const parallel = await Promise.all([
      consumeEmailOAuthHandoff(env, handoffData.handoffToken, {
        userId: "user_owner_1", botId: "bot_1", triggerId: "wh_gm_1", accountEmail: "gus@gmail.com",
      }),
      consumeEmailOAuthHandoff(env, handoffData.handoffToken, {
        userId: "user_owner_1", botId: "bot_1", triggerId: "wh_gm_1", accountEmail: "gus@gmail.com",
      }),
      consumeEmailOAuthHandoff(env, handoffData.handoffToken, {
        userId: "user_owner_1", botId: "bot_1", triggerId: "wh_gm_1", accountEmail: "gus@gmail.com",
      }),
    ]);
    expect(parallel.filter((r) => r.ok)).toHaveLength(1);
    expect(parallel.filter((r) => !r.ok)).toHaveLength(2);

    // /refresh enforces bounded body (4 KiB -> 413), trigger ownership in D1 (P1-1), and invalid_grant
    const hugeRefresh = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ botId: "bot_1", triggerId: "wh_gm_1", refreshToken: "x".repeat(5000) }),
      }),
      env,
    );
    expect(hugeRefresh.status).toBe(413);

    mockGetBotOwnedBy.mockResolvedValueOnce({ id: "bot_1", machineId: "cm_other_machine" });
    const wrongMachine = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ botId: "bot_1", triggerId: "wh_gm_1", refreshToken: "1//cb-refresh-secret" }),
      }),
      env,
    );
    expect(wrongMachine.status).toBe(403);

    mockGetBotWebhookById.mockResolvedValueOnce({
      id: "wh_gm_1", category: "email", provider: "gmail", enabled: false,
    });
    const pausedTrigger = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ botId: "bot_1", triggerId: "wh_gm_1", refreshToken: "1//cb-refresh-secret" }),
      }),
      env,
    );
    expect(pausedTrigger.status).toBe(403);

    const refreshOk = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ botId: "bot_1", triggerId: "wh_gm_1", refreshToken: "1//cb-refresh-secret" }),
      }),
      env,
    );
    expect(refreshOk.status).toBe(200);
    expect(await refreshOk.json()).toMatchObject({ ok: true, accessToken: "ya29.fresh-access" });

    // P2-5: 400 invalid_client must NOT be misclassified as user token_expired
    refreshFailureBody = { status: 400, error: "invalid_client" };
    const refreshBadClient = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ botId: "bot_1", triggerId: "wh_gm_1", refreshToken: "1//cb-refresh-secret" }),
      }),
      env,
    );
    expect(refreshBadClient.status).toBe(502);
    expect(await refreshBadClient.json()).toMatchObject({ ok: false, code: "connection_failed" });

    refreshFailureBody = { status: 400, error: "invalid_grant" };
    const refreshExpired = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/refresh", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ botId: "bot_1", triggerId: "wh_gm_1", refreshToken: "1//cb-refresh-secret" }),
      }),
      env,
    );
    expect(refreshExpired.status).toBe(401);
    expect(await refreshExpired.json()).toMatchObject({ ok: false, code: "token_expired" });

    // Rate-limited /start, /callback, and /refresh + unconfigured env + invalid /refresh body
    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 60 });
    const rlStart = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/start?botId=bot_1&webhookId=wh_gm_1"),
      env,
    );
    expect(rlStart.status).toBe(302);
    expect(rlStart.headers.get("location")).toContain("#gmail_oauth_error=rate_limited");

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 60 });
    const rlCb = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/callback?state=s&code=c"),
      env,
    );
    expect(rlCb.status).toBe(302);
    expect(rlCb.headers.get("location")).toContain("#gmail_oauth_error=rate_limited");

    mockCheckRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 60 });
    const rlRef = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/refresh", {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      }),
      env,
    );
    expect(rlRef.status).toBe(429);

    const noCredsEnv = { ...env, GOOGLE_GMAIL_CLIENT_ID: "", GOOGLE_GMAIL_CLIENT_SECRET: "" };
    const uncfgStart = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/start?botId=bot_1&webhookId=wh_gm_1"),
      noCredsEnv,
    );
    expect(uncfgStart.headers.get("location")).toContain("#gmail_oauth_error=not_configured");
    const uncfgRef = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/refresh", {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      }),
      noCredsEnv,
    );
    expect(uncfgRef.status).toBe(503);

    const badRefBody = await app.fetch(
      new Request("https://alook.ai/api/community/email/oauth/refresh", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ botId: "" }),
      }),
      env,
    );
    expect(badRefBody.status).toBe(400);

    const badHandoff = await consumeEmailOAuthHandoff(env, "invalid-token", {
      userId: "user_owner_1", botId: "bot_1", triggerId: "wh_gm_1", accountEmail: "owner@gmail.com",
    });
    expect(badHandoff.ok).toBe(false);

    // P1-1 PKCE verifier matched S256 challenge; P2-4 cross-trigger mismatch fails closed
    expect(lastAuthCodeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const expectedChallenge = crypto
      .createHash("sha256")
      .update(lastAuthCodeVerifier!)
      .digest("base64url");
    expect(expectedChallenge).toBe(codeChallenge);

    const cbForMismatch = await app.fetch(
      new Request(
        `https://alook.ai/api/community/email/oauth/callback?state=${encodeURIComponent(state)}&code=auth-code-2`,
        { headers: { Cookie: bindCookie } },
      ),
      env,
    );
    const mismatchHash = decodeURIComponent(cbForMismatch.headers.get("location")!.split("#gmail_oauth=")[1]!);
    const mismatchTok = (JSON.parse(mismatchHash) as { handoffToken: string }).handoffToken;
    const mismatchRes = await consumeEmailOAuthHandoff(env, mismatchTok, {
      userId: "user_owner_1", botId: "bot_1", triggerId: "wh_other", accountEmail: "gus@gmail.com",
    });
    expect(mismatchRes).toEqual({ ok: false, error: "Gmail authorization does not match this trigger." });
  });
});
