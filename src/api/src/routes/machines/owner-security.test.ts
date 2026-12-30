import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared";
import { OWNER_MESSAGE_AUTH_EMBED_KIND } from "@alook/shared/owner-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRouteRequester,
  makeApiEnv,
  makeHumanSession,
  makeMockDbServices,
  mockSharedDbQueries,
} from "../route-test-helpers";

const m = vi.hoisted(() => ({
  getSessionWithUserByToken: vi.fn(),
  findActiveCredentialByBearer: vi.fn(),
  listMachinesForUser: vi.fn(),
  getMachineByIdForUser: vi.fn(),
  listBotsBoundToMachine: vi.fn(),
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
    },
    communityBot: {
      listBotsBoundToMachine: m.listBotsBoundToMachine,
    },
  }),
);

import { app } from "../../app";
import { stripMessageRowPiiFilterMetadataForViewer } from "../../services/message-payload";

const SECRET = "owner-security-test-secret";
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
const SAMPLE_INV_AUTH = {
  v: 1 as const,
  alg: "ed25519" as const,
  keyId: "B".repeat(22),
  pubKey: "E".repeat(43),
  ownerUserId: "usr_owner_1",
  scope: "owner:inventory" as const,
  nonce: "N".repeat(24),
  iat: NOW,
  exp: NOW + 60_000,
  payloadHash: "a".repeat(64),
  sig: "C".repeat(86),
};

describe("owner-security API routes & message-plane viewer strip V2", () => {
  const wsCalls: Array<{ path: string; method: string; body: string | null }> = [];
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
        id: "cm_old", displayName: "Old", hostname: "old", status: "online",
        ownerSecurity: { ownerSig: false, ownerSigEnforced: false, ownerMsgSig: false },
      },
      { id: "cm_offline", displayName: "Off", hostname: "off", status: "offline" },
    ]);
    m.getMachineByIdForUser.mockImplementation(async (_db: unknown, _userId: string, id: string) =>
      id === "cm_protected" ? { id: "cm_protected", userId: "usr_owner_1", status: "online" } : null,
    );
    m.listBotsBoundToMachine.mockResolvedValue([]);
    env = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const body = typeof init?.body === "string" ? init.body : null;
        wsCalls.push({ path: url.pathname, method: init?.method ?? "GET", body });
        if (url.pathname.endsWith("/owner-security/inventory") && (init?.method ?? "GET") === "GET") {
          return new Response(
            JSON.stringify({
              inventory: { primaryDeviceLabel: "Mac", revocationRev: 1, trustedDevices: [] },
              revocationList: SAMPLE_REV_LIST,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/owner-security/inventory") && init?.method === "PUT") {
          return new Response(
            JSON.stringify({
              inventory: { primaryDeviceLabel: "Mac", revocationRev: 1, trustedDevices: [] },
              revocationList: SAMPLE_REV_LIST,
              revocationAdvanced: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/owner-security/revocations")) {
          return new Response(
            JSON.stringify({ revocationList: SAMPLE_REV_LIST }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.pathname.endsWith("/forward-owner-revocation-list")) {
          return new Response(JSON.stringify({ sent: 1, unsupported: 0 }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    });
  });

  it("derives machine protection with 0 N+1 DO calls, rate-limits PUT, and fans out revocations", async () => {
    const req = createRouteRequester(app, SECRET, { makeEnv: () => env });

    // SDK tokens blocked
    const sdkBlocked = await req.raw("GET", "/api/community/owner-security/inventory", {
      headers: {
        authorization: `Bearer aac_${"a".repeat(64)}`,
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
    });
    expect(sdkBlocked.status).toBe(403);

    // GET /inventory: pure DO read (zero D1 listMachinesForUser & zero N+1 DO status calls)
    const res = await req.human("GET", "/api/community/owner-security/inventory");
    expect(res.status).toBe(200);
    expect(m.listMachinesForUser).not.toHaveBeenCalled();
    expect(wsCalls.filter((c) => c.path.includes("owner-security-status"))).toHaveLength(0);
    const data = (await res.json()) as { inventory: { primaryDeviceLabel: string }; revocationList: unknown };
    expect(data.inventory.primaryDeviceLabel).toBe("Mac");
    expect(data.revocationList).toEqual(SAMPLE_REV_LIST);

    // PUT /inventory fans out owner:revocation_list ONLY to online ownerSig === true machines (COLLAB-P2-2)
    wsCalls.length = 0;
    const putInv = await req.human("PUT", "/api/community/owner-security/inventory", {
      body: {
        primaryDeviceLabel: "Mac",
        rootPubKey: "E".repeat(43),
        rootKeyId: "B".repeat(22),
        revocationRev: 1,
        trustedDevices: [],
        revocationList: SAMPLE_REV_LIST,
        ownerAuth: SAMPLE_INV_AUTH,
      },
    });
    expect(putInv.status).toBe(200);
    expect((await putInv.json()) as { pushedMachines: number }).toMatchObject({ pushedMachines: 1 });
    const pushCalls = wsCalls.filter((c) => c.path.endsWith("/forward-owner-revocation-list"));
    expect(pushCalls).toHaveLength(1);
    expect(JSON.parse(pushCalls[0]!.body!)).toMatchObject({ revocationList: SAMPLE_REV_LIST });

    // Rate limit enforced -> 429
    m.checkRateLimit.mockResolvedValueOnce({ allowed: false, retryAfterSec: 15 });
    const rateLimited = await req.human("PUT", "/api/community/owner-security/inventory", {
      body: { primaryDeviceLabel: "Mac", trustedDevices: [], ownerAuth: SAMPLE_INV_AUTH },
    });
    expect(rateLimited.status).toBe(429);

    // 409 pass-through from DO
    const replayEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => new Response(
        JSON.stringify({ error: "replayed", code: "OWNER_SIG_REPLAYED" }),
        { status: 409, headers: { "content-type": "application/json" } },
      )),
    });
    const replayPut = await createRouteRequester(app, SECRET, { makeEnv: () => replayEnv }).human(
      "PUT",
      "/api/community/owner-security/inventory",
      { body: { primaryDeviceLabel: "Mac", trustedDevices: [], ownerAuth: SAMPLE_INV_AUTH } },
    );
    expect(replayPut.status).toBe(409);

    // Dead POST /revocations & POST /rebind removed -> 404
    expect((await req.human("POST", "/api/community/owner-security/revocations", { body: {} })).status).toBe(404);
    expect((await req.human("POST", "/api/community/owner-security/rebind", { body: {} })).status).toBe(404);

    // Track B P1-2: DELETE /machines/:id requires verified ownerAuth when device protection is enabled
    const protectedEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.endsWith("/owner-security/inventory")) {
          return new Response(
            JSON.stringify({
              inventory: {
                primaryDeviceLabel: "Mac",
                rootKeyId: "B".repeat(22),
                rootPubKey: "E".repeat(43),
                revocationRev: 1,
                trustedDevices: [],
              },
              revocationList: SAMPLE_REV_LIST,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    });
    const delUnsigned = await createRouteRequester(app, SECRET, { makeEnv: () => protectedEnv }).human(
      "DELETE",
      "/api/community/machines/cm_protected",
      { body: {} },
    );
    expect(delUnsigned.status).toBe(403);
    expect(await delUnsigned.json()).toMatchObject({
      error: { code: "not_allowed", message: "owner signature required" },
    });

    // R9 P0-4 / Track B P0-3 & P0-4: GET /inventory & DELETE /machines/:id MUST fail closed (503) on DO 5xx
    const doErrEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => new Response("do_unavailable", { status: 500 })),
    });
    const errReq = createRouteRequester(app, SECRET, { makeEnv: () => doErrEnv });
    expect((await errReq.human("GET", "/api/community/owner-security/inventory")).status).toBe(503);
    expect((await errReq.human("DELETE", "/api/community/machines/cm_protected", { body: {} })).status).toBe(503);
  });

  it("serves daemon revocation pull route (200 + 503 on outage) and strips embeds zero-alloc", async () => {
    const req = createRouteRequester(app, SECRET, { makeEnv: () => env });
    const daemonPull = await req.raw("GET", "/api/community/daemon/owner-revocations", {
      headers: { authorization: "Bearer cmk_valid_daemon_key" },
    });
    expect(daemonPull.status).toBe(200);
    expect(await daemonPull.json()).toEqual({ revocationList: SAMPLE_REV_LIST });

    const errEnv = makeApiEnv(SECRET, {
      wsFetch: vi.fn(async () => new Response("do_unavailable", { status: 500 })),
    });
    expect((await createRouteRequester(app, SECRET, { makeEnv: () => errEnv }).raw(
      "GET", "/api/community/daemon/owner-revocations",
      { headers: { authorization: "Bearer cmk_valid_daemon_key" } },
    )).status).toBe(503);

    // Zero-alloc fast path when no hidden embeds present
    const cleanEmbeds = [{ kind: "link_preview", url: "https://alook.ai" }];
    const cleanRow = { authorId: "u1", authorOwnerUserId: null, embeds: cleanEmbeds };
    const cleanRes = stripMessageRowPiiFilterMetadataForViewer(cleanRow, "u2");
    expect(cleanRes.embeds).toBe(cleanEmbeds);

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
  });
});
