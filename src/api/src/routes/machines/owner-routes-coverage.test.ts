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
  mockSharedDbQueries,
} from "../route-test-helpers";

const m = vi.hoisted(() => ({
  getSessionWithUserByToken: vi.fn(),
  findActiveCredentialByBearer: vi.fn(),
  listMachinesForUser: vi.fn(),
  getMachineByIdForUser: vi.fn(),
  deleteMachineForUser: vi.fn(),
  listBotsBoundToMachine: vi.fn(),
  getBotByIdForUser: vi.fn(),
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
      getBotOwnedBy: m.getBotByIdForUser,
    },
    communityBotWebhook: {
      getBotWebhookById: m.getBotWebhookById,
      deleteBotWebhook: m.deleteBotWebhook,
    },
  }),
);

import { app } from "../../app";
import { parseOptionalJsonBody } from "../route-helpers";

const SECRET = "owner-routes-cov-secret";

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

describe("api owner-auth route & helper coverage", () => {
  let wsFetch: ReturnType<typeof vi.fn>;
  let env: ReturnType<typeof makeApiEnv>;

  beforeEach(() => {
    vi.clearAllMocks();
    m.checkRateLimit.mockResolvedValue({ allowed: true });
    m.getSessionWithUserByToken.mockResolvedValue(
      makeHumanSession({ userId: "usr_1", email: "gus@example.com" }),
    );
    m.findActiveCredentialByBearer.mockResolvedValue({ machineId: "cm_1", userId: "usr_1" });
    m.getMachineByIdForUser.mockResolvedValue({
      id: "cm_1",
      userId: "usr_1",
      status: "online",
      daemonVersion: "26.12.9999",
      availableRuntimes: [{ id: "claude", updateCapability: "supported" }],
    });
    m.listMachinesForUser.mockResolvedValue([]);
    m.listBotsBoundToMachine.mockResolvedValue([]);
    m.deleteMachineForUser.mockResolvedValue(true);
    m.getBotByIdForUser.mockResolvedValue({ id: "bot_1", ownerUserId: "usr_1", machineId: "cm_1" });
    m.getBotWebhookById.mockResolvedValue({
      id: "wh_1", botId: "bot_1", provider: "wechat", transport: "daemon_poll", enabled: true,
    });
    m.deleteBotWebhook.mockResolvedValue(true);
    wsFetch = vi.fn(async () => Response.json({ sent: 1, unsupported: 0, inventory: {}, revocationList: null }));
    env = makeApiEnv(SECRET, { wsFetch: wsFetch as never });
  });

  it("covers parseOptionalJsonBody oversized/malformed, owner-security GET/PUT error paths, and daemon revocations 503", async () => {
    const [, bigErr] = await parseOptionalJsonBody(
      new Request("http://t", { method: "POST", body: "x".repeat(200) }),
      "too big",
      50,
    );
    expect(bigErr?.status).toBe(413);
    const [, badJsonErr] = await parseOptionalJsonBody(
      new Request("http://t", { method: "POST", body: "{broken" }),
      "bad json",
      500,
    );
    expect(badJsonErr?.status).toBe(400);

    const req = createRouteRequester(app, SECRET, { makeEnv: () => env });

    // GET /owner-security/inventory when wsDoFetch rejects -> 503
    wsFetch.mockRejectedValueOnce(new Error("do down"));
    expect((await req.human("GET", "/api/community/owner-security/inventory")).status).toBe(503);

    // GET /owner-security/inventory when wsDoFetch returns non-JSON 200 -> 503
    wsFetch.mockResolvedValueOnce(new Response("not-json", { status: 200 }));
    expect((await req.human("GET", "/api/community/owner-security/inventory")).status).toBe(503);

    // PUT /owner-security/inventory with mismatched ownerUserId -> 403
    const kp = makeKeypair();
    const wrongUserAuth = await makeValidOwnerAuth(kp, "usr_other", "owner:inventory", { type: "owner:inventory" });
    const putMismatch = await req.human("PUT", "/api/community/owner-security/inventory", {
      body: { ownerAuth: wrongUserAuth, trustedDevices: [], revocationRev: 0 },
    });
    expect(putMismatch.status).toBe(403);

    // PUT /owner-security/inventory when DO returns 502 -> mapped to 500
    const okAuth = await makeValidOwnerAuth(kp, "usr_1", "owner:inventory", { type: "owner:inventory" });
    wsFetch.mockResolvedValueOnce(Response.json({ error: "boom" }, { status: 502 }));
    const put500 = await req.human("PUT", "/api/community/owner-security/inventory", {
      body: { ownerAuth: okAuth, trustedDevices: [], revocationRev: 0 },
    });
    expect(put500.status).toBe(500);

    // Daemon GET /api/community/daemon/owner-revocations when wsDoFetch rejects -> 503
    wsFetch.mockRejectedValueOnce(new Error("do down"));
    const rev503 = await req.raw("GET", "/api/community/daemon/owner-revocations", {
      headers: {
        authorization: "Bearer cmk_valid_daemon_key",
      },
    });
    expect(rev503.status).toBe(503);
  });

  it("covers machines/control update & stop ownerAuth parsing, machines/core delete body/DO/sig verification, and bots/webhooks delete & qr ownerAuth parsing", async () => {
    const req = createRouteRequester(app, SECRET, { makeEnv: () => env });
    const kp = makeKeypair();
    const rootKeyId = await computeOwnerKeyId(kp.rawPub);

    // machines/control: update with invalid ownerAuth (400), array body, valid ownerAuth (200)
    expect((await req.human("POST", "/api/community/machines/cm_1/update", {
      body: { ownerAuth: { bad: 1 } },
    })).status).toBe(400);
    expect((await req.human("POST", "/api/community/machines/cm_1/update", {
      body: [],
    })).status).toBe(200);
    const updAuth = await makeValidOwnerAuth(
      kp,
      "usr_1",
      "machine:update",
      { type: "machine:update", machineId: "cm_1" },
      "cm_1",
    );
    expect((await req.human("POST", "/api/community/machines/cm_1/update", {
      body: { ownerAuth: updAuth },
    })).status).toBe(200);

    // machines/control: runtime update with array body, invalid ownerAuth (400), valid ownerAuth (200/202)
    expect([200, 202, 503]).toContain((await req.human("POST", "/api/community/machines/cm_1/runtimes/claude/update", {
      body: [],
    })).status);
    expect((await req.human("POST", "/api/community/machines/cm_1/runtimes/claude/update", {
      body: { ownerAuth: { bad: 1 } },
    })).status).toBe(400);
    const rtAuth = await makeValidOwnerAuth(
      kp, "usr_1", "machine:update", { type: "machine:update_runtime", machineId: "cm_1", runtimeId: "claude" }, "cm_1",
    );
    expect([200, 202, 503]).toContain((await req.human("POST", "/api/community/machines/cm_1/runtimes/claude/update", {
      body: { ownerAuth: rtAuth },
    })).status);

    // machines/core: DELETE invalid payload (400), DO fetch reject (503), DO non-JSON (503), bad sig (403), valid sig (200)
    expect((await req.human("DELETE", "/api/community/machines/cm_1", {
      body: { cascade: "not-bool" },
    })).status).toBe(400);

    wsFetch.mockRejectedValueOnce(new Error("do err"));
    expect((await req.human("DELETE", "/api/community/machines/cm_1")).status).toBe(503);

    wsFetch.mockResolvedValueOnce(new Response("not-json", { status: 200 }));
    expect((await req.human("DELETE", "/api/community/machines/cm_1")).status).toBe(503);

    const invResp = () => Response.json({
      inventory: { rootKeyId, rootPubKey: kp.pubKey, revocationRev: 1, trustedDevices: [] },
      revocationList: { rev: 1, revokedKeyIds: [] },
    });
    wsFetch.mockResolvedValueOnce(invResp());
    const badDelAuth = { ...updAuth, sig: "Z".repeat(86), scope: "machine:delete" as const };
    expect((await req.human("DELETE", "/api/community/machines/cm_1", {
      body: { cascade: true, ownerAuth: badDelAuth },
    })).status).toBe(403);

    wsFetch.mockResolvedValueOnce(invResp());
    const goodDelAuth = await makeValidOwnerAuth(
      kp, "usr_1", "machine:delete", { type: "machine:delete", machineId: "cm_1" }, "cm_1",
    );
    expect((await req.human("DELETE", "/api/community/machines/cm_1", {
      body: { cascade: true, ownerAuth: goodDelAuth },
    })).status).not.toBe(403);

    // bots/webhooks: DELETE invalid ownerAuth (400), valid ownerAuth (200); QR start invalid (400) & valid ownerAuth
    expect((await req.human("DELETE", "/api/community/bots/bot_1/webhooks/wh_1", {
      body: { ownerAuth: { bad: 1 } },
    })).status).toBe(400);

    const delWhAuth = await makeValidOwnerAuth(
      kp,
      "usr_1",
      "im:policy",
      { type: "im:config_sync", botId: "bot_1", triggerId: "wh_1", provider: "wechat", action: "delete" },
      "cm_1",
    );
    const delWhRes = await req.human("DELETE", "/api/community/bots/bot_1/webhooks/wh_1", {
      body: { ownerAuth: delWhAuth },
    });
    expect([200, 204]).toContain(delWhRes.status);

    expect((await req.human("POST", "/api/community/bots/bot_1/webhooks/wh_1/im-qr", {
      body: { ownerAuth: { bad: 1 } },
    })).status).toBe(400);

    const qrAuth = await makeValidOwnerAuth(
      kp,
      "usr_1",
      "im:qr_start",
      { type: "im:qr_start", botId: "bot_1", triggerId: "wh_1", provider: "wechat" },
      "cm_1",
    );
    const qrRes = await req.human("POST", "/api/community/bots/bot_1/webhooks/wh_1/im-qr", {
      body: { ownerAuth: qrAuth },
    });
    expect(qrRes.status).not.toBe(400);
    expect(OWNER_MESSAGE_AUTH_EMBED_KIND).toBe("owner_message_auth");
  });
});
