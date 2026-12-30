import * as crypto from "node:crypto";
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared";
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_REVOCATION_MAX_TTL_MS,
  buildOwnerSigningInput,
  computeOwnerKeyId,
  computeOwnerPayloadHash,
  type OwnerRevocationList,
} from "@alook/shared/owner-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockWebSocket } from "../__mocks__/cf";
import {
  handleMachineLifecycleCommand,
  handleMachineOwnerRevocationList,
} from "../routes/community-machine-lifecycle";
import { handleOwnerSecurity } from "../routes/owner-security";
import { cleanupHarness, createDO, resetHarness } from "./test-harness";

function makeEd25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const rawPub = spki.subarray(spki.length - 32);
  const pubKey = rawPub.toString("base64url");
  const sign = (input: string) =>
    crypto.sign(null, Buffer.from(input, "utf8"), privateKey).toString("base64url");
  return { rawPub, pubKey, sign };
}

function makeNoopLog() {
  const log = {
    debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
    child: () => log,
  };
  return log;
}

describe("ws-do owner-device-pairing, routes/owner-security, routes/community-machine-lifecycle, machine-control coverage", () => {
  beforeEach(() => resetHarness());
  afterEach(() => cleanupHarness());

  it("covers oversized/malformed WS frames, duplicate/rate-limited requests, expired cleanup, hibernation sessionId match, reject non-retry clear, GET inventory, invalid PUT JSON, root takeover missing CRL, and replay nonce eviction", async () => {
    const { durable, getWebSockets, storage } = createDO();
    const reqSock = createMockWebSocket();
    const deskSock = createMockWebSocket();
    reqSock.serializeAttachment({
      type: "user", authenticated: true, userId: "usr_1",
      sessionId: "sess_req", clientKind: "web", communityContract: BUSINESS_SCHEMA_VERSION,
    });
    deskSock.serializeAttachment({
      type: "user", authenticated: true, userId: "usr_1",
      sessionId: "sess_desk", clientKind: "desktop", communityContract: BUSINESS_SCHEMA_VERSION,
    });
    getWebSockets.mockReturnValue([reqSock, deskSock]);

    // 1. Oversized frame (> MAX_OWNER_DEVICE_FRAME_BYTES) -> invalid status
    await durable.webSocketMessage(
      reqSock as unknown as WebSocket,
      JSON.stringify({ type: "owner_device:request", requestId: "req_big", pad: "x".repeat(20_000) }),
    );
    expect(JSON.parse(String(reqSock.send.mock.calls.at(-1)![0]))).toEqual({
      type: "owner_device:status", requestId: "req_big", status: "invalid",
    });

    // 2. Malformed schema frame -> invalid status
    await durable.webSocketMessage(
      reqSock as unknown as WebSocket,
      JSON.stringify({ type: "owner_device:request", requestId: "req_bad", kind: "bogus" }),
    );
    expect(JSON.parse(String(reqSock.send.mock.calls.at(-1)![0]))).toEqual({
      type: "owner_device:status", requestId: "req_bad", status: "invalid",
    });

    // 3. Seed an already-expired pending entry in storage so prunePending hits expired branch & dirty=true
    await storage.put("owner_pairing_pending_v1", {
      req_expired: {
        requestId: "req_expired", userId: "usr_1", requesterSessionId: "sess_req",
        expiresAt: Date.now() - 10_000,
      },
    });

    // Valid request req_1 (prunes req_expired)
    await durable.webSocketMessage(
      reqSock as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:request", requestId: "req_1", kind: "pair",
        deviceLabel: "Web", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      }),
    );

    // Duplicate requestId while dirty -> invalid
    await storage.put("owner_pairing_pending_v1", {
      ...((await storage.get("owner_pairing_pending_v1")) as Record<string, unknown>),
      req_exp2: { requestId: "req_exp2", userId: "usr_1", requesterSessionId: "sess_req", expiresAt: Date.now() - 1 },
    });
    await durable.webSocketMessage(
      reqSock as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:request", requestId: "req_1", kind: "pair",
        deviceLabel: "Web", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      }),
    );
    expect(JSON.parse(String(reqSock.send.mock.calls.at(-1)![0]))).toEqual({
      type: "owner_device:status", requestId: "req_1", status: "invalid",
    });

    // Unknown requestId follow-up frame while dirty -> silently saves & returns true
    await storage.put("owner_pairing_pending_v1", {
      ...((await storage.get("owner_pairing_pending_v1")) as Record<string, unknown>),
      req_exp3: { requestId: "req_exp3", userId: "usr_1", requesterSessionId: "sess_req", expiresAt: Date.now() - 1 },
    });
    await durable.webSocketMessage(
      deskSock as unknown as WebSocket,
      JSON.stringify({ type: "owner_device:reject", requestId: "req_unknown", reason: "denied" }),
    );

    // Challenge + wrong_code with attemptsLeft > 0 while dirty -> keeps pending & saves
    const kp = makeEd25519Keypair();
    const rootKeyId = await computeOwnerKeyId(kp.rawPub);
    await storage.put("owner_pairing_pending_v1", {
      ...((await storage.get("owner_pairing_pending_v1")) as Record<string, unknown>),
      req_exp4: { requestId: "req_exp4", userId: "usr_1", requesterSessionId: "sess_req", expiresAt: Date.now() - 1 },
    });
    await durable.webSocketMessage(
      deskSock as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:challenge", requestId: "req_1",
        ownerRootPubKey: kp.pubKey, rootKeyId, pakeA: "A".repeat(87),
      }),
    );
    await storage.put("owner_pairing_pending_v1", {
      ...((await storage.get("owner_pairing_pending_v1")) as Record<string, unknown>),
      req_exp5: { requestId: "req_exp5", userId: "usr_1", requesterSessionId: "sess_req", expiresAt: Date.now() - 1 },
    });
    await durable.webSocketMessage(
      deskSock as unknown as WebSocket,
      JSON.stringify({ type: "owner_device:reject", requestId: "req_1", reason: "wrong_code", attemptsLeft: 2 }),
    );

    // Second pending request req_2 on same socket so clearPendingEntry stillHas branch runs on req_1 reject!
    await durable.webSocketMessage(
      reqSock as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:request", requestId: "req_2", kind: "pair",
        deviceLabel: "Web", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      }),
    );
    // Reject req_1 with denied -> clears req_1 while req_2 keeps hasPendingOwnerPairing true
    await durable.webSocketMessage(
      deskSock as unknown as WebSocket,
      JSON.stringify({ type: "owner_device:reject", requestId: "req_1", reason: "denied" }),
    );

    // Hibernation fallback: simulate new DO instance where liveMap is empty, requester identified by sessionId + hasPendingOwnerPairing!
    const { durable: durable2, getWebSockets: getWs2, storage: storage2 } = createDO();
    const hibReq = createMockWebSocket();
    const hibDesk = createMockWebSocket();
    hibReq.serializeAttachment({
      type: "user", authenticated: true, userId: "usr_1",
      sessionId: "sess_hib", clientKind: "web", communityContract: BUSINESS_SCHEMA_VERSION,
      hasPendingOwnerPairing: true,
    });
    hibDesk.serializeAttachment({
      type: "user", authenticated: true, userId: "usr_1",
      sessionId: "sess_desk", clientKind: "desktop", communityContract: BUSINESS_SCHEMA_VERSION,
    });
    getWs2.mockReturnValue([hibReq, hibDesk]);
    await storage2.put("owner_pairing_pending_v1", {
      req_hib: {
        requestId: "req_hib",
        userId: "usr_1",
        requesterSessionId: "sess_hib",
        expiresAt: Date.now() + 60_000,
      },
    });
    await durable2.webSocketMessage(
      hibReq as unknown as WebSocket,
      JSON.stringify({ type: "owner_device:reject", requestId: "req_hib", reason: "cancelled" }),
    );
    expect(hibDesk.send).toHaveBeenCalled();

    // Rate limit exhaustion (send > 5 requests rapidly) + dirty prune
    for (let i = 3; i <= 10; i++) {
      await durable.webSocketMessage(
        reqSock as unknown as WebSocket,
        JSON.stringify({
          type: "owner_device:request", requestId: `req_rl_${i}`, kind: "pair",
          deviceLabel: "Web", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
        }),
      );
    }
    expect(JSON.parse(String(reqSock.send.mock.calls.at(-1)![0])).status).toBe("rate_limited");

    // 4. Internal HTTP routes: GET /internal/owner-security/inventory, invalid PUT JSON, root takeover missing CRL, replay nonce cap eviction
    const getRes = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "GET", headers: { "x-alook-owner-user-id": "usr_1" },
    }));
    expect(getRes.status).toBe(200);

    const badJsonRes = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: { "x-alook-owner-user-id": "usr_1" }, body: "{bad",
    }));
    expect(badJsonRes.status).toBe(400);

    // Seed an existing root + 65 nonces to exercise root takeover missing CRL & nonce cap pruning
    const now = Date.now();
    const root2 = makeEd25519Keypair();
    const root2Id = await computeOwnerKeyId(root2.rawPub);
    const rev1: OwnerRevocationList = {
      v: 1, ownerUserId: "usr_1", rev: 1, revokedKeyIds: [],
      issuedAt: now, expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
      issuerKeyId: rootKeyId, issuerSig: "S".repeat(86),
    };
    const nonces: Record<string, number> = {};
    for (let i = 0; i < 66; i++) nonces[`nonce_${i}`] = now + 60_000 + i;
    await storage.put("owner_security_state_v1", {
      inventory: {
        rootKeyId,
        rootPubKey: kp.pubKey,
        primaryDeviceLabel: "Old Mac",
        revocationRev: 1,
        trustedDevices: [],
      },
      revocationList: rev1,
      recentNonces: nonces,
    });

    const invPayload = {
      type: "owner:inventory", ownerUserId: "usr_1", primaryDeviceLabel: "New Mac", trustedDevices: [],
    };
    const payloadHash = await computeOwnerPayloadHash(invPayload);
    const makeInvAuth = (k: typeof root2, kid: string, nonce: string) => {
      const iat = now;
      const exp = now + 60_000;
      const input = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
        v: 1, keyId: kid, ownerUserId: "usr_1", scope: "owner:inventory", nonce, iat, exp, payloadHash,
      });
      return {
        v: 1, alg: "ed25519", keyId: kid, pubKey: k.pubKey, ownerUserId: "usr_1",
        scope: "owner:inventory", nonce, iat, exp, payloadHash, sig: k.sign(input),
      };
    };

    // replaceRoot: true WITHOUT revocationList -> 400 OWNER_SIG_REQUIRED
    const takeoverNoCrl = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT",
      headers: { "x-alook-owner-user-id": "usr_1", "content-type": "application/json" },
      body: JSON.stringify({
        rootKeyId: root2Id, rootPubKey: root2.pubKey, primaryDeviceLabel: "New Mac",
        revocationRev: 1, trustedDevices: [], replaceRoot: true,
        ownerAuth: makeInvAuth(root2, root2Id, "N_takeover_1234567890"),
      }),
    }));
    expect(takeoverNoCrl.status).toBe(400);

    // Valid PUT with >64 nonces triggers OWNER_INVENTORY_REPLAY_MAX_NONCES pruning
    const unsignedRev2 = {
      v: 1 as const, ownerUserId: "usr_1", rev: 2, revokedKeyIds: [],
      issuedAt: now, expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS, issuerKeyId: root2Id,
    };
    const rev2: OwnerRevocationList = {
      ...unsignedRev2,
      issuerSig: root2.sign(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, unsignedRev2)),
    };
    const okTakeover = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT",
      headers: { "x-alook-owner-user-id": "usr_1", "content-type": "application/json" },
      body: JSON.stringify({
        rootKeyId: root2Id, rootPubKey: root2.pubKey, primaryDeviceLabel: "New Mac",
        revocationRev: 2, trustedDevices: [], replaceRoot: true,
        ownerAuth: makeInvAuth(root2, root2Id, "N_takeover_2234567890"),
        revocationList: rev2,
      }),
    }));
    expect(okTakeover.status).toBe(200);
  });

  it("covers routes/owner-security, routes/community-machine-lifecycle invalid JSON & owner-revocation-list, and machine-control legacy strip/pass", async () => {
    const stubFetch = vi.fn(async () => Response.json({ ok: true, sent: 1 }));
    const env = {
      WS_DO: {
        idFromName: vi.fn((n: string) => n),
        get: vi.fn(() => ({ fetch: stubFetch })),
      },
      MACHINE_ROUTING: undefined,
    } as never;
    const log = makeNoopLog() as never;

    // routes/owner-security: non-match, bad percent encoding, GET, PUT
    expect(await handleOwnerSecurity({
      request: new Request("http://ws/other"), env, url: new URL("http://ws/other"), traceId: "t", log,
    })).toBeNull();
    const badUid = await handleOwnerSecurity({
      request: new Request("http://ws/user/%E0%A4%A/owner-security/inventory"),
      env, url: new URL("http://ws/user/%E0%A4%A/owner-security/inventory"), traceId: "t", log,
    });
    expect(badUid?.status).toBe(400);
    const getSec = await handleOwnerSecurity({
      request: new Request("http://ws/user/usr_1/owner-security/inventory"),
      env, url: new URL("http://ws/user/usr_1/owner-security/inventory"), traceId: "t", log,
    });
    expect(getSec?.status).toBe(200);
    const putSec = await handleOwnerSecurity({
      request: new Request("http://ws/user/usr_1/owner-security/inventory", { method: "PUT", body: "{}" }),
      env, url: new URL("http://ws/user/usr_1/owner-security/inventory"), traceId: "t", log,
    });
    expect(putSec?.status).toBe(200);

    // routes/community-machine-lifecycle: invalid JSON + array JSON on forward-update, valid & invalid forward-owner-revocation-list
    const badUpdateJson = await handleMachineLifecycleCommand({
      request: new Request("http://ws/community-machine/by-id/cm_1/forward-update", { method: "POST", body: "{bad" }),
      env, url: new URL("http://ws/community-machine/by-id/cm_1/forward-update"), traceId: "t", log,
    });
    expect(badUpdateJson?.status).toBe(400);
    const arrUpdateJson = await handleMachineLifecycleCommand({
      request: new Request("http://ws/community-machine/by-id/cm_1/forward-update", { method: "POST", body: "[]" }),
      env, url: new URL("http://ws/community-machine/by-id/cm_1/forward-update"), traceId: "t", log,
    });
    expect([200, 503]).toContain(arrUpdateJson?.status);

    const badRevList = await handleMachineOwnerRevocationList({
      request: new Request("http://ws/community-machine/by-id/cm_1/forward-owner-revocation-list", {
        method: "POST", body: JSON.stringify([]),
      }),
      env, url: new URL("http://ws/community-machine/by-id/cm_1/forward-owner-revocation-list"), traceId: "t", log,
    });
    expect(badRevList?.status).toBe(400);

    const now = Date.now();
    const okRevList = await handleMachineOwnerRevocationList({
      request: new Request("http://ws/community-machine/by-id/cm_1/forward-owner-revocation-list", {
        method: "POST",
        body: JSON.stringify({
          revocationList: {
            v: 1, ownerUserId: "usr_1", rev: 1, revokedKeyIds: [],
            issuedAt: now, expiresAt: now + 3_600_000, issuerKeyId: "A".repeat(22), issuerSig: "B".repeat(86),
          },
        }),
      }),
      env, url: new URL("http://ws/community-machine/by-id/cm_1/forward-owner-revocation-list"), traceId: "t", log,
    });
    expect([200, 503]).toContain(okRevList?.status);

    // machine-control: legacy daemon (ownerSig !== true) strips ownerAuth vs passes frame without ownerAuth vs modern daemon (ownerSig === true)
    const { durable, getWebSockets } = createDO();
    const legacyDaemon = createMockWebSocket();
    const modernDaemon = createMockWebSocket();
    legacyDaemon.serializeAttachment({
      type: "community-machine", authenticated: true, machineId: "cm_1", ownerUserId: "usr_1", ownerSig: false,
    });
    modernDaemon.serializeAttachment({
      type: "community-machine", authenticated: true, machineId: "cm_1", ownerUserId: "usr_1", ownerSig: true,
    });
    getWebSockets.mockReturnValue([legacyDaemon, modernDaemon]);

    // Push frame WITHOUT ownerAuth and malformed JSON frame via /push + /push-batch
    await durable.fetch(new Request("http://internal/push", {
      method: "POST",
      body: JSON.stringify({ type: "machine:update" }),
    }));
    await durable.fetch(new Request("http://internal/push", {
      method: "POST",
      body: "not-json-frame",
    }));
    expect(legacyDaemon.send).toHaveBeenCalledTimes(2);
    expect(modernDaemon.send).toHaveBeenCalledTimes(2);
  });
});
