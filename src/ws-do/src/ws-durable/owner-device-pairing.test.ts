import * as crypto from "node:crypto";
import { BUSINESS_SCHEMA_VERSION, SDK_WS_SESSION_PREFIX } from "@alook/shared";
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  OWNER_MSG_SIG_CAPABILITY,
  OWNER_REVOCATION_MAX_TTL_MS,
  OWNER_SIG_ENFORCED_CAPABILITY,
  OWNER_SIG_VERIFY_CAPABILITY,
  buildOwnerSigningInput,
  computeOwnerKeyId,
  computeOwnerPayloadHash,
  type OwnerRevocationList,
} from "@alook/shared/owner-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMockWebSocket } from "../__mocks__/cf";
import { cleanupHarness, createDO, resetHarness } from "./test-harness";

function makeEd25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const rawPub = spki.subarray(spki.length - 32);
  const pubKeyB64Url = rawPub.toString("base64url");
  const sign = (input: string) =>
    crypto.sign(null, Buffer.from(input, "utf8"), privateKey).toString("base64url");
  return { rawPub, pubKeyB64Url, sign };
}

describe("owner-device-pairing & owner-security DO V2", () => {
  beforeEach(() => resetHarness());
  afterEach(() => cleanupHarness());

  it("relays RFC 9382 SPAKE2-P256 pairing, blocks SDK sockets, and skips storage reads on idle close", async () => {
    const { durable, getWebSockets, storage } = createDO();
    const requester = createMockWebSocket();
    const desktop = createMockWebSocket();
    const sdkSock = createMockWebSocket();

    requester.serializeAttachment({
      type: "user", authenticated: true, userId: "usr_1",
      sessionId: "sess_mobile", clientKind: "web", communityContract: BUSINESS_SCHEMA_VERSION,
    });
    sdkSock.serializeAttachment({
      type: "user", authenticated: true, userId: "usr_1",
      sessionId: `${SDK_WS_SESSION_PREFIX}token_1`, clientKind: "desktop", communityContract: BUSINESS_SCHEMA_VERSION,
    });

    // Zero storage.get() on normal disconnect when no pairing request is active
    const idleSock = createMockWebSocket();
    idleSock.serializeAttachment({
      type: "user", authenticated: true, userId: "usr_1",
      sessionId: "sess_idle", clientKind: "web", communityContract: BUSINESS_SCHEMA_VERSION,
    });
    const storageGetSpy = vi.spyOn(storage, "get");
    await durable.webSocketClose(idleSock as unknown as WebSocket, 1000, "bye", true);
    expect(storageGetSpy).not.toHaveBeenCalledWith("owner_pairing_pending_v1");

    const pakeA = "P".repeat(87);
    const pakeB = "Q".repeat(87);
    const tagB = "T".repeat(43);
    const tagA = "U".repeat(43);

    // 1. No real desktop online (SDK socket with clientKind=desktop must NOT count)
    getWebSockets.mockReturnValue([requester, sdkSock]);
    await durable.webSocketMessage(
      requester as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:request", requestId: "req_offline", kind: "pair",
        deviceLabel: "iPhone", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      }),
    );
    expect(JSON.parse(String(requester.send.mock.calls[0]![0]))).toEqual({
      type: "owner_device:status", requestId: "req_offline", status: "desktop_offline",
    });

    // 2. Desktop online -> request -> challenge(pakeA) -> submit -> wrong_code retry -> approve(confirmA)
    desktop.serializeAttachment({
      type: "user", authenticated: true, userId: "usr_1",
      sessionId: "sess_desktop", clientKind: "desktop", communityContract: BUSINESS_SCHEMA_VERSION,
    });
    getWebSockets.mockReturnValue([requester, desktop, sdkSock]);
    requester.send.mockClear();

    await durable.webSocketMessage(
      requester as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:request", requestId: "req_ok", kind: "pair",
        deviceLabel: "iPhone", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      }),
    );
    expect(desktop.send).toHaveBeenCalledTimes(1);
    expect(sdkSock.send).not.toHaveBeenCalled();

    const now = Date.now();
    await durable.webSocketMessage(
      desktop as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:challenge", requestId: "req_ok", ownerRootPubKey: "B".repeat(43),
        rootKeyId: "D".repeat(22), desktopLabel: "MacBook", pakeA,
      }),
    );
    expect(JSON.parse(String(requester.send.mock.calls[0]![0]))).toMatchObject({
      type: "owner_device:challenge", requestId: "req_ok", pakeA,
    });

    // Strict one-way state machine: 2nd owner_device:challenge MUST be dropped
    requester.send.mockClear();
    await durable.webSocketMessage(
      desktop as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:challenge", requestId: "req_ok", ownerRootPubKey: "B".repeat(43),
        rootKeyId: "D".repeat(22), desktopLabel: "MacBook-2", pakeA,
      }),
    );
    expect(requester.send).not.toHaveBeenCalled();

    // Attempt 1: wrong code keeps pending entry alive for retry
    desktop.send.mockClear();
    await durable.webSocketMessage(
      requester as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:submit", requestId: "req_ok",
        devicePubKey: "A".repeat(43), deviceKeyId: "C".repeat(22), deviceLabel: "iPhone",
        pakeB, confirmB: tagB,
      }),
    );
    expect(desktop.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(desktop.send.mock.calls[0]![0]))).toMatchObject({
      type: "owner_device:submit", requestId: "req_ok", pakeB, confirmB: tagB,
    });

    requester.send.mockClear();
    await durable.webSocketMessage(
      desktop as unknown as WebSocket,
      JSON.stringify({ type: "owner_device:reject", requestId: "req_ok", reason: "wrong_code", attemptsLeft: 2 }),
    );
    expect(JSON.parse(String(requester.send.mock.calls[0]![0]))).toMatchObject({
      type: "owner_device:reject", requestId: "req_ok", reason: "wrong_code", attemptsLeft: 2,
    });

    // Attempt 2: retry succeeds and approves with confirmA
    desktop.send.mockClear();
    await durable.webSocketMessage(
      requester as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:submit", requestId: "req_ok",
        devicePubKey: "A".repeat(43), deviceKeyId: "C".repeat(22), deviceLabel: "iPhone",
        pakeB, confirmB: tagB,
      }),
    );
    expect(desktop.send).toHaveBeenCalledTimes(1);

    requester.send.mockClear();
    await durable.webSocketMessage(
      desktop as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:approve", requestId: "req_ok", ownerRootPubKey: "B".repeat(43),
        confirmA: tagA,
        cert: {
          v: 1, ownerUserId: "usr_1", deviceKeyId: "C".repeat(22), devicePubKey: "A".repeat(43),
          deviceLabel: "iPhone", allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
          issuedAt: now, expiresAt: now + OWNER_DEVICE_CERT_MAX_TTL_MS,
          enrolledAt: now, maxLifetimeExp: now + OWNER_DEVICE_MAX_LIFETIME_MS,
          issuerKeyId: "D".repeat(22), issuerSig: "H".repeat(86),
        },
      }),
    );
    expect(JSON.parse(String(requester.send.mock.calls[0]![0]))).toMatchObject({
      type: "owner_device:approve", requestId: "req_ok", confirmA: tagA,
    });

    // 3. Requester disconnect cancels active pending request on Desktop & survives DO hibernation via attachment flag
    desktop.send.mockClear();
    await durable.webSocketMessage(
      requester as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:request", requestId: "req_drop", kind: "pair", deviceLabel: "iPhone",
      }),
    );
    expect((requester.deserializeAttachment() as { hasPendingOwnerPairing?: boolean }).hasPendingOwnerPairing)
      .toBe(true);
    desktop.send.mockClear();
    await durable.webSocketClose(requester as unknown as WebSocket, 1001, "closed", true);
    expect(JSON.parse(String(desktop.send.mock.calls[0]![0]))).toEqual({
      type: "owner_device:reject", requestId: "req_drop", reason: "cancelled",
    });
    expect((requester.deserializeAttachment() as { hasPendingOwnerPairing?: boolean }).hasPendingOwnerPairing)
      .toBe(false);

    // 4. V15 P2: When requester and desktop share a sessionId, desktop wrong_code reject routes to requester (NOT back to desktop)
    const sharedReq = createMockWebSocket();
    const sharedDesk = createMockWebSocket();
    sharedReq.serializeAttachment({
      type: "user", authenticated: true, userId: "usr_1",
      sessionId: "sess_shared", clientKind: "web", communityContract: BUSINESS_SCHEMA_VERSION,
    });
    sharedDesk.serializeAttachment({
      type: "user", authenticated: true, userId: "usr_1",
      sessionId: "sess_shared", clientKind: "desktop", communityContract: BUSINESS_SCHEMA_VERSION,
    });
    getWebSockets.mockReturnValue([sharedReq, sharedDesk]);
    await durable.webSocketMessage(
      sharedReq as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:request", requestId: "req_shared", kind: "pair", deviceLabel: "Chrome",
      }),
    );
    await durable.webSocketMessage(
      sharedDesk as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:challenge", requestId: "req_shared", ownerRootPubKey: "B".repeat(43),
        rootKeyId: "D".repeat(22), desktopLabel: "MacBook", pakeA,
      }),
    );
    await durable.webSocketMessage(
      sharedReq as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:submit", requestId: "req_shared",
        devicePubKey: "A".repeat(43), deviceKeyId: "C".repeat(22), deviceLabel: "Chrome",
        pakeB, confirmB: tagB,
      }),
    );
    sharedReq.send.mockClear();
    sharedDesk.send.mockClear();
    await durable.webSocketMessage(
      sharedDesk as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:reject", requestId: "req_shared", reason: "wrong_code", attemptsLeft: 2,
      }),
    );
    expect(sharedDesk.send).not.toHaveBeenCalled();
    expect(JSON.parse(String(sharedReq.send.mock.calls[0]![0]))).toEqual({
      type: "owner_device:reject", requestId: "req_shared", reason: "wrong_code", attemptsLeft: 2,
    });

    // 5. V16 Track B P2-2: Post-DO-hibernation (empty liveMap), shared-sessionId desktop without
    // hasPendingOwnerPairing is NOT misclassified as requester and does not receive requester frames.
    const pendingSnapshot = await storage.get("owner_pairing_pending_v1");
    const hib = createDO();
    await hib.storage.put("owner_pairing_pending_v1", pendingSnapshot);
    hib.getWebSockets.mockReturnValue([sharedReq, sharedDesk]);
    sharedReq.send.mockClear();
    sharedDesk.send.mockClear();
    await hib.durable.webSocketMessage(
      sharedDesk as unknown as WebSocket,
      JSON.stringify({
        type: "owner_device:reject", requestId: "req_shared", reason: "wrong_code", attemptsLeft: 1,
      }),
    );
    expect(sharedDesk.send).not.toHaveBeenCalled();
    expect(JSON.parse(String(sharedReq.send.mock.calls[0]![0]))).toEqual({
      type: "owner_device:reject", requestId: "req_shared", reason: "wrong_code", attemptsLeft: 1,
    });
  });

  it("unifies PUT /inventory + monotonic revocations + same-rev refresh, replay guard, and dead routes", async () => {
    const { durable, storage } = createDO();
    const root = makeEd25519Keypair();
    const rootKeyId = await computeOwnerKeyId(root.rawPub);
    const hdr = { "content-type": "application/json", "x-alook-owner-user-id": "usr_1" };
    let seq = 0;
    const baseIat = Date.now();
    const signInv = async (
      primaryDeviceLabel: string | null,
      trustedDevices: Array<{ deviceKeyId: string; deviceLabel: string; approvedAt: number; lastActiveAt: number }>,
      opts?: { signer?: ReturnType<typeof makeEd25519Keypair>; signerKeyId?: string; iat?: number; nonce?: string },
    ) => {
      seq += 1;
      const signer = opts?.signer ?? root;
      const signerKeyId = opts?.signerKeyId ?? rootKeyId;
      const iat = opts?.iat ?? (baseIat + seq * 10);
      const nonce = opts?.nonce ?? `I${String(seq).padStart(4, "0")}${"N".repeat(19)}`;
      const payloadHash = await computeOwnerPayloadHash({
        type: "owner:inventory", ownerUserId: "usr_1", primaryDeviceLabel, trustedDevices,
      });
      const fields = {
        v: 1 as const, keyId: signerKeyId, ownerUserId: "usr_1", scope: "owner:inventory" as const,
        nonce, iat, exp: iat + 60_000, payloadHash,
      };
      return {
        ...fields, alg: "ed25519" as const, pubKey: signer.pubKeyB64Url,
        sig: signer.sign(buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, fields)),
      };
    };
    const makeRevList = (
      rev: number,
      opts?: { signer?: ReturnType<typeof makeEd25519Keypair>; issuedAt?: number; expiresAt?: number },
    ): OwnerRevocationList => {
      const issuedAt = opts?.issuedAt ?? Date.now();
      const unsigned = {
        v: 1 as const, ownerUserId: "usr_1", rev, revokedKeyIds: rev > 0 ? ["D".repeat(22)] : [],
        issuedAt, expiresAt: opts?.expiresAt ?? issuedAt + OWNER_REVOCATION_MAX_TTL_MS, issuerKeyId: rootKeyId,
      };
      return {
        ...unsigned,
        issuerSig: (opts?.signer ?? root).sign(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, unsigned)),
      };
    };

    // Unpinned unsigned PUT rejected
    const unsigned = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr, body: JSON.stringify({ primaryDeviceLabel: "NoAuth", trustedDevices: [] }),
    }));
    expect(unsigned.status).toBe(403);

    // Unpinned omitting rootPubKey WITH valid root-signed owner:inventory succeeds & pins root + persists ownerAuth
    const auth0 = await signInv("MacBook", []);
    const rev0 = makeRevList(0);
    const bootRes = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr,
      body: JSON.stringify({
        primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: auth0, revocationList: rev0,
      }),
    }));
    expect(bootRes.status).toBe(200);
    expect(await bootRes.json()).toMatchObject({
      inventory: { rootPubKey: root.pubKeyB64Url, rootKeyId, revocationRev: 0, ownerAuth: auth0 },
      revocationAdvanced: true,
    });

    // Replaying exact same nonce -> 409 OWNER_SIG_REPLAYED
    const replayRes = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr,
      body: JSON.stringify({ primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: auth0 }),
    }));
    expect(replayRes.status).toBe(409);

    // Valid rev=1 via PUT /inventory advances revocationRev & sets revocationAdvanced: true
    const auth1 = await signInv("MacBook", []);
    const rev1 = makeRevList(1, { issuedAt: baseIat + 100 });
    const advRes = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr,
      body: JSON.stringify({
        primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: auth1, revocationList: rev1,
      }),
    }));
    expect(advRes.status).toBe(200);
    expect(await advRes.json()).toMatchObject({
      inventory: { revocationRev: 1 },
      revocationList: { rev: 1 },
      revocationAdvanced: true,
    });

    // Same-rev fresher CRL (higher issuedAt) refreshes stored CRL & sets revocationAdvanced: true
    const authRefresh = await signInv("MacBook", []);
    const rev1Fresh = makeRevList(1, { issuedAt: baseIat + 500 });
    const refreshRes = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr,
      body: JSON.stringify({
        primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: authRefresh, revocationList: rev1Fresh,
      }),
    }));
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.json()).toMatchObject({
      revocationList: { rev: 1, issuedAt: baseIat + 500 },
      revocationAdvanced: true,
    });

    // Decreasing rev=0 rejected with 409 OWNER_REVOCATION_STALE
    const authStale = await signInv("MacBook", []);
    const staleRes = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr,
      body: JSON.stringify({
        primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: authStale, revocationList: rev0,
      }),
    }));
    expect(staleRes.status).toBe(409);

    // Missing mandatory expiresAt rejected with 400
    const authNoExp = await signInv("MacBook", []);
    const { expiresAt: _dropExp, ...noExpRev } = rev1Fresh;
    const noExpRes = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr,
      body: JSON.stringify({
        primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: authNoExp, revocationList: noExpRev,
      }),
    }));
    expect(noExpRes.status).toBe(400);

    // Revocation list TTL > 7d rejected with 403 OWNER_SIG_INVALID
    const authOverTtl = await signInv("MacBook", []);
    const overTtlRev = makeRevList(2, {
      issuedAt: baseIat + 600,
      expiresAt: baseIat + 600 + OWNER_REVOCATION_MAX_TTL_MS + 1,
    });
    const overTtlRes = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr,
      body: JSON.stringify({
        primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: authOverTtl, revocationList: overTtlRev,
      }),
    }));
    expect(overTtlRes.status).toBe(403);

    // Single combined DO storage key (no split inventory/revocation keys)
    expect(await storage.get("owner_security_state_v1")).toBeDefined();
    expect(await storage.get("owner_security_inventory_v1")).toBeUndefined();
    expect(await storage.get("owner_security_revocations_v1")).toBeUndefined();

    // GET /revocations serves latest rev=1; dead POST /revocations & POST /rebind fall through to 426
    const getRev = await durable.fetch(new Request("http://internal/internal/owner-security/revocations"));
    expect((await getRev.json()) as { revocationList: OwnerRevocationList | null }).toMatchObject({
      revocationList: { rev: 1, issuedAt: baseIat + 500 },
    });
    const deadPostRev = await durable.fetch(new Request("http://internal/internal/owner-security/revocations", {
      method: "POST", headers: hdr, body: JSON.stringify({ revocationList: rev1 }),
    }));
    expect(deadPostRev.status).toBe(426);
    const deadRebind = await durable.fetch(new Request("http://internal/internal/owner-security/rebind", {
      method: "POST", headers: hdr, body: JSON.stringify({}),
    }));
    expect(deadRebind.status).toBe(426);

    // P0-COL2: explicit replaceRoot: true atomically replaces pinned cloud root + resets rev/replay floor
    const { publicKey: rootBPubObj, privateKey: rootBPriv } = crypto.generateKeyPairSync("ed25519");
    const rootBPub = rootBPubObj.export({ format: "der", type: "spki" }).subarray(-32).toString("base64url");
    const rootBKeyId = crypto.createHash("sha256").update(Buffer.from(rootBPub, "base64url")).digest().subarray(0, 16)
      .toString("base64url");
    const takeoverIat = baseIat + 1_000;
    const takeoverHash = await computeOwnerPayloadHash({
      type: "owner:inventory", ownerUserId: "usr_1", primaryDeviceLabel: "Mac #2", trustedDevices: [],
    });
    const takeoverAuthFields = {
      v: 1, keyId: rootBKeyId, ownerUserId: "usr_1", scope: "owner:inventory",
      nonce: `takeover_${"n".repeat(16)}`, iat: takeoverIat, exp: takeoverIat + 120_000,
      payloadHash: takeoverHash,
    };
    const takeoverAuth = {
      ...takeoverAuthFields, alg: "ed25519" as const, pubKey: rootBPub,
      sig: crypto.sign(
        null, Buffer.from(buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, takeoverAuthFields), "utf8"), rootBPriv,
      ).toString("base64url"),
    };
    const takeoverRevFields = {
      v: 1, ownerUserId: "usr_1", rev: 0, revokedKeyIds: [] as string[],
      issuedAt: takeoverIat, expiresAt: takeoverIat + OWNER_REVOCATION_MAX_TTL_MS, issuerKeyId: rootBKeyId,
    };
    const takeoverRev = {
      ...takeoverRevFields,
      issuerSig: crypto.sign(
        null, Buffer.from(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, takeoverRevFields), "utf8"), rootBPriv,
      ).toString("base64url"),
    };
    // Without replaceRoot: true -> 403 OWNER_UNTRUSTED_SIGNER
    const rejectTakeover = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr,
      body: JSON.stringify({
        rootPubKey: rootBPub, rootKeyId: rootBKeyId, primaryDeviceLabel: "Mac #2",
        trustedDevices: [], ownerAuth: takeoverAuth, revocationList: takeoverRev,
      }),
    }));
    expect(rejectTakeover.status).toBe(403);
    // With replaceRoot: true + fresh signed inventory & 7d CRL -> 200 OK & persisted
    const acceptTakeover = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr,
      body: JSON.stringify({
        rootPubKey: rootBPub, rootKeyId: rootBKeyId, primaryDeviceLabel: "Mac #2",
        trustedDevices: [], ownerAuth: takeoverAuth, revocationList: takeoverRev, replaceRoot: true,
      }),
    }));
    expect(acceptTakeover.status).toBe(200);
    const afterTakeover = (await acceptTakeover.json()) as {
      inventory: { rootKeyId: string; primaryDeviceLabel: string };
      revocationList: { issuerKeyId: string; rev: number };
    };
    expect(afterTakeover.inventory.rootKeyId).toBe(rootBKeyId);
    expect(afterTakeover.inventory.primaryDeviceLabel).toBe("Mac #2");
    expect(afterTakeover.revocationList.issuerKeyId).toBe(rootBKeyId);
  });

  it("gates owner:revocation_list push behind ownerSig capability and removes /owner-security-status", async () => {
    const { durable, getWebSockets } = createDO();
    const modern = createMockWebSocket();
    const legacy = createMockWebSocket();
    modern.serializeAttachment({
      type: "community-machine", authenticated: true, machineId: "cm_1", userId: "usr_1",
      ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true,
      capabilities: [
        OWNER_SIG_VERIFY_CAPABILITY, OWNER_SIG_ENFORCED_CAPABILITY, OWNER_MSG_SIG_CAPABILITY,
      ],
    });
    legacy.serializeAttachment({
      type: "community-machine", authenticated: true, machineId: "cm_1", userId: "usr_1", ownerSig: false,
    });
    getWebSockets.mockReturnValue([modern, legacy]);

    const removedStatusRes = await durable.fetch(new Request("http://internal/owner-security-status"));
    expect(removedStatusRes.status).toBe(426);

    const pushRes = await durable.fetch(new Request("http://internal/owner-revocation-list", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "owner:revocation_list",
        revocationList: {
          v: 1, ownerUserId: "usr_1", rev: 1, revokedKeyIds: [],
          issuedAt: 1000,
          expiresAt: 1000 + OWNER_REVOCATION_MAX_TTL_MS,
          issuerKeyId: "A".repeat(22),
          issuerSig: "B".repeat(86),
        },
      }),
    }));
    expect(pushRes.status).toBe(200);
    expect(modern.send).toHaveBeenCalledTimes(1);
    expect(legacy.send).not.toHaveBeenCalled();
  });
});
