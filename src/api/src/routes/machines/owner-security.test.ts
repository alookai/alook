import * as crypto from "node:crypto";
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared";
import {
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_MESSAGE_AUTH_EMBED_KIND,
  buildOwnerSigningInput,
  bytesToBase64Url,
  computeOwnerKeyId,
  computeOwnerPayloadHash,
  type OwnerAuthEnvelope,
} from "@alook/shared/owner-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  makeSampleOwnerAuth,
  mockSharedDbQueries,
} from "../route-test-helpers";

const m = vi.hoisted(() => ({
  getSessionWithUserByToken: vi.fn(),
  findActiveCredentialByBearer: vi.fn(),
  listMachinesForUser: vi.fn(),
  getMachineByIdForUser: vi.fn(),
  deleteMachineForUser: vi.fn(),
  listBotsBoundToMachine: vi.fn(),
  getBotOwnedBy: vi.fn(),
  getBotWebhookById: vi.fn(),
  deleteBotWebhook: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock("../../services/db", () => makeMockDbServices());
vi.mock("../../services/rate-limit", () => ({
  checkRateLimit: (...args: unknown[]) => m.checkRateLimit(...args),
}));
vi.mock("@alook/shared/db", () =>
  mockSharedDbQueries({
    session: { getSessionWithUserByToken: m.getSessionWithUserByToken },
    communityMachine: {
      findActiveCredentialByBearer: m.findActiveCredentialByBearer,
      listMachinesForUser: m.listMachinesForUser,
      getMachineByIdForUser: m.getMachineByIdForUser,
      deleteMachineForUser: m.deleteMachineForUser,
    },
    communityBot: {
      listBotsBoundToMachine: m.listBotsBoundToMachine,
      getBotOwnedBy: m.getBotOwnedBy,
    },
    communityBotWebhook: {
      getBotWebhookById: m.getBotWebhookById,
      deleteBotWebhook: m.deleteBotWebhook,
    },
  }),
);

import { app } from "../../app";
import { stripMessageRowPiiFilterMetadataForViewer } from "../../services/message-payload";
import { parseOptionalJsonBody } from "../route-helpers";

const SECRET = "owner-security-test-secret";
const SAME_ORIGIN = { Origin: "https://alook.ai" };
const NOW = 1_700_000_000_000;
const SAMPLE_REV_LIST = {
  v: 1 as const,
  ownerUserId: "usr_owner_1",
  rev: 1,
  revokedKeyIds: ["A".repeat(22)],
  issuedAt: NOW,
  expiresAt: NOW + 48 * 3_600_000,
  issuerKeyId: "B".repeat(22),
  issuerSig: "C".repeat(86),
};
const SAMPLE_INV_AUTH = makeSampleOwnerAuth({
  ownerUserId: "usr_owner_1", pubKey: "E".repeat(43), scope: "owner:inventory", machineId: undefined,
});

function makeKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const rawPub = new Uint8Array(spki.subarray(spki.length - 32));
  const pubKey = bytesToBase64Url(rawPub);
  const sign = (input: string) =>
    bytesToBase64Url(new Uint8Array(crypto.sign(null, Buffer.from(input, "utf8"), privateKey)));
  return { rawPub, pubKey, sign };
}

async function makeValidOwnerAuth(
  kp: ReturnType<typeof makeKeypair>,
  ownerUserId: string,
  scope: OwnerAuthEnvelope["scope"],
  payload: unknown,
  machineId?: string,
): Promise<OwnerAuthEnvelope> {
  const keyId = await computeOwnerKeyId(kp.rawPub);
  const now = Date.now();
  const nonce = "N".repeat(22);
  const payloadHash = await computeOwnerPayloadHash(payload);
  const input = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
    v: 1, keyId, ownerUserId, ...(machineId ? { machineId } : {}),
    scope, nonce, iat: now, exp: now + 60_000, payloadHash,
  });
  return {
    v: 1, alg: "ed25519", keyId, pubKey: kp.pubKey, ownerUserId,
    ...(machineId ? { machineId } : {}), scope, nonce, iat: now, exp: now + 60_000,
    payloadHash, sig: kp.sign(input),
  };
}

describe("owner-security API routes, ownerAuth route coverage & message-plane viewer strip V2", () => {
  const wsCalls: Array<{ path: string; method: string; body: string | null }> = [];
  let wsFetch: ReturnType<typeof vi.fn>;
  let env: ReturnType<typeof makeApiEnv>;

  beforeEach(() => {
    vi.clearAllMocks();
    wsCalls.length = 0;
    m.checkRateLimit.mockResolvedValue({ allowed: true });
    m.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "usr_owner_1", email: "gus@example.com" }),
    );
    m.findActiveCredentialByBearer.mockResolvedValue({ machineId: "cm_1", userId: "usr_owner_1" });
    m.listMachinesForUser.mockResolvedValue([
      {
        id: "cm_protected", displayName: "Mac", hostname: "mac", status: "online",
        ownerSecurity: {
          ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true,
          machineBotKeyId: "M".repeat(22), machineBotPubKey: "P".repeat(43), machineBotCertExpiresAt: NOW + 86_400_000,
        },
      },
      {
        id: "cm_unpinned_modern", displayName: "UnpinnedMac", hostname: "unpinned", status: "online",
        ownerSecurity: { ownerSig: true, ownerSigEnforced: false, ownerMsgSig: true },
      },
      {
        id: "cm_old", displayName: "Old", hostname: "old", status: "online",
        ownerSecurity: { ownerSig: false, ownerSigEnforced: false, ownerMsgSig: false },
      },
      { id: "cm_offline", displayName: "Off", hostname: "off", status: "offline" },
    ]);
    m.getMachineByIdForUser.mockImplementation(async (_db: unknown, _userId: string, id: string) =>
      id === "cm_protected"
        ? {
          id: "cm_protected", userId: "usr_owner_1", status: "online", daemonVersion: "26.12.9999",
          availableRuntimes: [{ id: "claude", updateCapability: "supported" }],
        }
        : null,
    );
    m.deleteMachineForUser.mockResolvedValue(true);
    m.listBotsBoundToMachine.mockResolvedValue([]);
    m.getBotOwnedBy.mockResolvedValue({ id: "bot_1", ownerUserId: "usr_owner_1", machineId: "cm_protected" });
    m.getBotWebhookById.mockResolvedValue({
      id: "wh_1", botId: "bot_1", provider: "wechat", transport: "daemon_poll", enabled: true,
    });
    m.deleteBotWebhook.mockResolvedValue(true);
    wsFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const body = typeof init?.body === "string" ? init.body : null;
      wsCalls.push({ path: url.pathname, method: init?.method ?? "GET", body });
      if (url.pathname.endsWith("/owner-security/inventory") && (init?.method ?? "GET") === "GET") {
        return Response.json({
          inventory: { primaryDeviceLabel: "Mac", revocationRev: 1, trustedDevices: [] },
          revocationList: SAMPLE_REV_LIST,
        });
      }
      if (url.pathname.endsWith("/owner-security/inventory") && init?.method === "PUT") {
        return Response.json({
          inventory: { primaryDeviceLabel: "Mac", revocationRev: 1, trustedDevices: [] },
          revocationList: SAMPLE_REV_LIST,
          revocationAdvanced: true,
        });
      }
      if (url.pathname.endsWith("/owner-security/revocations")) {
        return Response.json({ revocationList: SAMPLE_REV_LIST });
      }
      if (url.pathname.endsWith("/owner-security/blocks/clear") && init?.method === "POST") {
        return Response.json({ clearedBefore: 1_760_000_123_456, sent: 2 });
      }
      if (url.pathname.endsWith("/forward-owner-revocation-list")) {
        return Response.json({ sent: 1, unsupported: 0 });
      }
      return Response.json({ ok: true, sent: 1, unsupported: 0 });
    });
    env = makeApiEnv(SECRET, { wsFetch: wsFetch as never });
  });

  it("derives machine protection without N+1 DO calls, handles DO errors, and fans out revocations", async () => {
    const req = createRouteRequester(app, SECRET, { makeEnv: () => env });

    // parseOptionalJsonBody oversized (413) & malformed (400)
    const [, bigErr] = await parseOptionalJsonBody(
      new Request("http://t", { method: "POST", body: "x".repeat(200) }), "too big", 50,
    );
    expect(bigErr?.status).toBe(413);
    const [, badJsonErr] = await parseOptionalJsonBody(
      new Request("http://t", { method: "POST", body: "{broken" }), "bad json", 500,
    );
    expect(badJsonErr?.status).toBe(400);

    // SDK tokens blocked
    expect((await req.raw("GET", "/api/community/owner-security/inventory", {
      headers: {
        authorization: `Bearer aac_${"a".repeat(64)}`,
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
    })).status).toBe(403);

    // GET /inventory: pure DO read + error fallbacks (reject, non-JSON, 500 -> 503)
    const res = await req.human("GET", "/api/community/owner-security/inventory");
    expect(res.status).toBe(200);
    expect(m.listMachinesForUser).not.toHaveBeenCalled();
    expect(wsCalls.filter((c) => c.path.includes("owner-security-status"))).toHaveLength(0);
    expect(await res.json()).toMatchObject({
      inventory: { primaryDeviceLabel: "Mac" }, revocationList: SAMPLE_REV_LIST,
    });

    for (const failMock of [
      () => wsFetch.mockRejectedValueOnce(new Error("do down")),
      () => wsFetch.mockResolvedValueOnce(new Response("not-json", { status: 200 })),
      () => wsFetch.mockResolvedValueOnce(new Response("do_unavailable", { status: 500 })),
    ]) {
      failMock();
      expect((await req.human("GET", "/api/community/owner-security/inventory")).status).toBe(503);
    }

    // PUT /inventory: fresh-session + same-origin cookie enforcement
    const invBody = {
      primaryDeviceLabel: "Mac", rootPubKey: "E".repeat(43), rootKeyId: "B".repeat(22),
      revocationRev: 1, trustedDevices: [], revocationList: SAMPLE_REV_LIST, ownerAuth: SAMPLE_INV_AUTH,
    };
    // Missing Origin -> 403
    expect((await req.human("PUT", "/api/community/owner-security/inventory", { body: invBody })).status).toBe(403);
    // Cross-origin -> 403
    expect((await req.human("PUT", "/api/community/owner-security/inventory", {
      headers: { Origin: "https://evil.example" }, body: invBody,
    })).status).toBe(403);
    // Authorization Bearer (SDK/runner) rejected -> 401
    expect((await req.human("PUT", "/api/community/owner-security/inventory", {
      headers: { ...SAME_ORIGIN, Authorization: `Bearer aac_${"a".repeat(64)}` }, body: invBody,
    })).status).toBe(401);
    // Missing cookie -> 401
    expect((await req.raw("PUT", "/api/community/owner-security/inventory", {
      headers: { ...SAME_ORIGIN, [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
      body: invBody,
    })).status).toBe(401);
    // Revoked DB session rejected even if a valid cached session_data cookie is present -> 401
    const cacheExp = Date.now() + 300_000;
    const cacheSession = {
      session: { token: "tok_test", expiresAt: "2099-01-01T00:00:00.000Z" },
      user: { id: "usr_owner_1", email: "gus@example.com", isBot: false },
      version: "1",
    };
    const cacheSig = crypto
      .createHmac("sha256", SECRET)
      .update(JSON.stringify({ ...cacheSession, expiresAt: cacheExp }))
      .digest("base64url");
    const encodedCache = Buffer.from(
      JSON.stringify({ session: cacheSession, expiresAt: cacheExp, signature: cacheSig }),
    ).toString("base64url");
    m.getSessionWithUserByToken.mockResolvedValueOnce(null);
    const tokenCookie = `better-auth.session_token=${encodeURIComponent(
      `tok_test.${crypto.createHmac("sha256", SECRET).update("tok_test").digest("base64")}`,
    )}`;
    const secureTokenCookie = `__Secure-${tokenCookie}`;
    const staleRes = await req.raw("PUT", "/api/community/owner-security/inventory", {
      headers: {
        ...SAME_ORIGIN,
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        Cookie: `${secureTokenCookie}; __Secure-better-auth.session_data=${encodeURIComponent(encodedCache)}`,
      },
      body: invBody,
    });
    expect(staleRes.status).toBe(401);

    // PUT /inventory: fan-out, rate limit 429, owner mismatch 403, 409 pass-through, 502 -> 500
    wsCalls.length = 0;
    const putInv = await req.human("PUT", "/api/community/owner-security/inventory", {
      headers: SAME_ORIGIN,
      body: invBody,
    });
    expect(putInv.status).toBe(200);
    expect(await putInv.json()).toMatchObject({ pushedMachines: 1 });
    const pushCalls = wsCalls.filter((c) => c.path.endsWith("/forward-owner-revocation-list"));
    expect(pushCalls).toHaveLength(1);
    expect(JSON.parse(pushCalls[0]!.body!)).toMatchObject({ revocationList: SAMPLE_REV_LIST });

    m.checkRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 15 });
    expect((await req.human("PUT", "/api/community/owner-security/inventory", {
      headers: SAME_ORIGIN,
      body: { primaryDeviceLabel: "Mac", trustedDevices: [], ownerAuth: SAMPLE_INV_AUTH },
    })).status).toBe(429);

    expect((await req.human("PUT", "/api/community/owner-security/inventory", {
      headers: SAME_ORIGIN,
      body: { ownerAuth: { ...SAMPLE_INV_AUTH, ownerUserId: "usr_other" }, trustedDevices: [], revocationRev: 0 },
    })).status).toBe(403);

    wsFetch.mockResolvedValueOnce(Response.json({ error: "replayed", code: "OWNER_SIG_REPLAYED" }, { status: 409 }));
    expect((await req.human("PUT", "/api/community/owner-security/inventory", {
      headers: SAME_ORIGIN,
      body: { primaryDeviceLabel: "Mac", trustedDevices: [], ownerAuth: SAMPLE_INV_AUTH },
    })).status).toBe(409);

    wsFetch.mockResolvedValueOnce(Response.json({ error: "boom" }, { status: 502 }));
    expect((await req.human("PUT", "/api/community/owner-security/inventory", {
      headers: SAME_ORIGIN,
      body: { primaryDeviceLabel: "Mac", trustedDevices: [], ownerAuth: SAMPLE_INV_AUTH },
    })).status).toBe(500);

    // Dead routes -> 404
    expect((await req.human("POST", "/api/community/owner-security/revocations", { body: {} })).status).toBe(404);
    expect((await req.human("POST", "/api/community/owner-security/rebind", { body: {} })).status).toBe(404);

    // POST /blocks/clear: cookie human auth + same-origin, JSON body to ws-do, rolling 404/405 & 503 handling
    expect((await req.human("POST", "/api/community/owner-security/blocks/clear")).status).toBe(403);
    expect((await req.human("POST", "/api/community/owner-security/blocks/clear", {
      headers: { Origin: "https://evil.example" },
    })).status).toBe(403);
    expect((await req.raw("POST", "/api/community/owner-security/blocks/clear", {
      headers: { ...SAME_ORIGIN, [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
    })).status).toBe(401);
    expect((await req.human("POST", "/api/community/owner-security/blocks/clear", {
      headers: { ...SAME_ORIGIN, Authorization: `Bearer aac_${"a".repeat(64)}` },
    })).status).toBe(401);

    wsCalls.length = 0;
    const clearOk = await req.human("POST", "/api/community/owner-security/blocks/clear", { headers: SAME_ORIGIN });
    expect(clearOk.status).toBe(200);
    expect(await clearOk.json()).toEqual({ clearedBefore: 1_760_000_123_456 });
    const clearWsCall = wsFetch.mock.calls.at(-1);
    expect(clearWsCall?.[1]?.body).toBe("{}");
    expect((clearWsCall?.[1]?.headers as Record<string, string>)?.["Content-Type"]).toBe("application/json");

    // Rolling N+1 API -> N WS-DO 404/405 degrades gracefully; network/5xx -> 503; rate limit -> 429
    const clearPath = "/api/community/owner-security/blocks/clear";
    for (const rollingStatus of [404, 405] as const) {
      wsFetch.mockResolvedValueOnce(new Response("not found", { status: rollingStatus }));
      const rollingRes = await req.human("POST", clearPath, { headers: SAME_ORIGIN });
      expect(rollingRes.status).toBe(200);
      expect(await rollingRes.json()).toMatchObject({ unsupported: true });
    }
    wsFetch.mockRejectedValueOnce(new Error("timeout"));
    expect((await req.human("POST", clearPath, { headers: SAME_ORIGIN })).status).toBe(503);
    wsFetch.mockResolvedValueOnce(Response.json({ error: "boom" }, { status: 502 }));
    expect((await req.human("POST", clearPath, { headers: SAME_ORIGIN })).status).toBe(503);
    m.checkRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 10 });
    expect((await req.human("POST", clearPath, { headers: SAME_ORIGIN })).status).toBe(429);

    // DELETE /machines/:id: invalid body (400), DO failures (503), missing/bad sig (403), valid sig (200)
    expect((await req.human("DELETE", "/api/community/machines/cm_protected", {
      body: { cascade: "not-bool" },
    })).status).toBe(400);
    for (const failMock of [
      () => wsFetch.mockRejectedValueOnce(new Error("do err")),
      () => wsFetch.mockResolvedValueOnce(new Response("not-json", { status: 200 })),
      () => wsFetch.mockResolvedValueOnce(new Response("do_unavailable", { status: 500 })),
    ]) {
      failMock();
      expect((await req.human("DELETE", "/api/community/machines/cm_protected", { body: {} })).status).toBe(503);
    }

    const kp = makeKeypair();
    const rootKeyId = await computeOwnerKeyId(kp.rawPub);
    const protectedInvResp = () => Response.json({
      inventory: {
        primaryDeviceLabel: "Mac", rootKeyId, rootPubKey: kp.pubKey, revocationRev: 1, trustedDevices: [],
      },
      revocationList: { rev: 1, revokedKeyIds: [] },
    });
    wsFetch.mockResolvedValueOnce(protectedInvResp());
    const delUnsigned = await req.human("DELETE", "/api/community/machines/cm_protected", { body: {} });
    expect(delUnsigned.status).toBe(403);
    expect(await delUnsigned.json()).toMatchObject({
      error: { code: "not_allowed", message: "owner signature required" },
    });

    const goodDelAuth = await makeValidOwnerAuth(
      kp, "usr_owner_1", "machine:delete", { type: "machine:delete", machineId: "cm_protected" }, "cm_protected",
    );
    wsFetch.mockResolvedValueOnce(protectedInvResp());
    expect((await req.human("DELETE", "/api/community/machines/cm_protected", {
      body: { cascade: true, ownerAuth: { ...goodDelAuth, sig: "Z".repeat(86) } },
    })).status).toBe(403);

    wsFetch.mockResolvedValueOnce(protectedInvResp());
    expect((await req.human("DELETE", "/api/community/machines/cm_protected", {
      body: { cascade: true, ownerAuth: goodDelAuth },
    })).status).not.toBe(403);

    // Optional ownerAuth parsing across machines/update, runtimes/update, webhooks DELETE, and im-qr POST
    const routeCases: Array<{
      method: string
      path: string
      scope: OwnerAuthEnvelope["scope"]
      payload: unknown
      acceptsArray?: boolean
    }> = [
      {
        method: "POST", path: "/api/community/machines/cm_protected/update",
        scope: "machine:update", payload: { type: "machine:update", machineId: "cm_protected" }, acceptsArray: true,
      },
      {
        method: "POST", path: "/api/community/machines/cm_protected/runtimes/claude/update",
        scope: "machine:update",
        payload: { type: "machine:update_runtime", machineId: "cm_protected", runtimeId: "claude" },
        acceptsArray: true,
      },
      {
        method: "DELETE", path: "/api/community/bots/bot_1/webhooks/wh_1",
        scope: "im:policy",
        payload: { type: "im:config_sync", botId: "bot_1", triggerId: "wh_1", provider: "wechat", action: "delete" },
      },
      {
        method: "POST", path: "/api/community/bots/bot_1/webhooks/wh_1/im-qr",
        scope: "im:qr_start",
        payload: { type: "im:qr_start", botId: "bot_1", triggerId: "wh_1", provider: "wechat" },
      },
    ];
    for (const c of routeCases) {
      expect((await req.human(c.method, c.path, { body: { ownerAuth: { bad: 1 } } })).status).toBe(400);
      if (c.acceptsArray) {
        expect([200, 202, 503]).toContain((await req.human(c.method, c.path, { body: [] })).status);
      }
      const validAuth = await makeValidOwnerAuth(kp, "usr_owner_1", c.scope, c.payload, "cm_protected");
      expect((await req.human(c.method, c.path, { body: { ownerAuth: validAuth } })).status).not.toBe(400);
    }
  });

  it("serves daemon revocation pull route (200 + 503 on outage) and strips embeds zero-alloc", async () => {
    const req = createRouteRequester(app, SECRET, { makeEnv: () => env });
    const daemonPull = await req.raw("GET", "/api/community/daemon/owner-revocations", {
      headers: { authorization: "Bearer cmk_valid_daemon_key" },
    });
    expect(daemonPull.status).toBe(200);
    expect(await daemonPull.json()).toEqual({ revocationList: SAMPLE_REV_LIST });

    for (const failMock of [
      () => wsFetch.mockResolvedValueOnce(new Response("do_unavailable", { status: 500 })),
      () => wsFetch.mockRejectedValueOnce(new Error("do down")),
    ]) {
      failMock();
      expect((await req.raw("GET", "/api/community/daemon/owner-revocations", {
        headers: { authorization: "Bearer cmk_valid_daemon_key" },
      })).status).toBe(503);
    }

    // Zero-alloc fast path when no hidden embeds present
    const cleanEmbeds = [{ kind: "link_preview", url: "https://alook.ai" }];
    const cleanRow = { authorId: "u1", authorOwnerUserId: null, embeds: cleanEmbeds };
    expect(stripMessageRowPiiFilterMetadataForViewer(cleanRow, "u2").embeds).toBe(cleanEmbeds);

    const authEmbed = {
      kind: OWNER_MESSAGE_AUTH_EMBED_KIND,
      v: 1 as const,
      clientMsgId: "cmsg_1",
      envelope: {
        v: 1 as const, keyId: "B".repeat(22), ownerUserId: "usr_owner_1", scope: "message:send" as const,
        iat: NOW, nonce: "N".repeat(24), payloadHash: "a".repeat(64), sig: "C".repeat(86),
      },
    };
    const stripped = stripMessageRowPiiFilterMetadataForViewer(
      { authorId: "u1", authorOwnerUserId: null, embeds: [authEmbed, ...cleanEmbeds] },
      "u2",
    );
    expect(stripped.embeds).toEqual(cleanEmbeds);

    const invalidInv = await req.human("PUT", "/api/community/owner-security/inventory", {
      headers: { Origin: "https://alook.ai" },
      body: { invalid: true },
    });
    expect(invalidInv.status).toBe(400);
    await expect(invalidInv.json()).resolves.toMatchObject({
      error: { domainCode: "invalid_owner_security_inventory" },
    });
  });
});
