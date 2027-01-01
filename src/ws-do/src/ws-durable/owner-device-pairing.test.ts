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
import { handleOwnerSecurity } from "../routes/owner-security";
import { cleanupHarness, createDO, createUserSocket, resetHarness } from "./test-harness";

async function makeEd25519Keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const rawPub = spki.subarray(spki.length - 32);
  const pubKeyB64Url = rawPub.toString("base64url");
  const keyId = await computeOwnerKeyId(rawPub);
  const sign = (input: string) =>
    crypto.sign(null, Buffer.from(input, "utf8"), privateKey).toString("base64url");
  return { rawPub, pubKeyB64Url, keyId, sign };
}

const mkUserSock = (sessionId: string, clientKind: "web" | "desktop", extra: Record<string, unknown> = {}) =>
  createUserSocket({ userId: "usr_1", sessionId, clientKind, communityContract: BUSINESS_SCHEMA_VERSION, ...extra });

describe("owner-device-pairing & owner-security DO V2", () => {
  beforeEach(() => resetHarness());
  afterEach(() => cleanupHarness());

  it("relays SPAKE2-P256 pairing, handles invalid/rate-limited/expired/hibernation cases, and blocks SDK", async () => {
    const { durable, getWebSockets, storage } = createDO();
    const sendPair = (sock: ReturnType<typeof createMockWebSocket>, frame: unknown) =>
      durable.webSocketMessage(sock as unknown as WebSocket, JSON.stringify(frame));
    const seedExpired = async (id: string) => {
      await storage.put("owner_pairing_pending_v1", {
        ...((await storage.get("owner_pairing_pending_v1")) as Record<string, unknown> ?? {}),
        [id]: { requestId: id, userId: "usr_1", requesterSessionId: "sess_mobile", expiresAt: Date.now() - 1_000 },
      });
    };

    const requester = mkUserSock("sess_mobile", "web");
    const desktop = mkUserSock("sess_desktop", "desktop");
    const sdkSock = mkUserSock(`${SDK_WS_SESSION_PREFIX}token_1`, "desktop");

    // Zero storage.get() on normal disconnect when no pairing request is active
    const idleSock = mkUserSock("sess_idle", "web");
    const storageGetSpy = vi.spyOn(storage, "get");
    await durable.webSocketClose(idleSock as unknown as WebSocket, 1000, "bye", true);
    expect(storageGetSpy).not.toHaveBeenCalledWith("owner_pairing_pending_v1");

    const pakeA = "P".repeat(87);
    const pakeB = "Q".repeat(87);
    const tagB = "T".repeat(43);
    const tagA = "U".repeat(43);

    // 1. Oversized & malformed frames -> invalid; no real desktop online -> desktop_offline
    getWebSockets.mockReturnValue([requester, sdkSock]);
    await sendPair(requester, { type: "owner_device:request", requestId: "req_big", pad: "x".repeat(20_000) });
    expect(JSON.parse(String(requester.send.mock.calls.at(-1)![0]))).toEqual({
      type: "owner_device:status", requestId: "req_big", status: "invalid",
    });
    await sendPair(requester, { type: "owner_device:request", requestId: "req_bad", kind: "bogus" });
    expect(JSON.parse(String(requester.send.mock.calls.at(-1)![0]))).toEqual({
      type: "owner_device:status", requestId: "req_bad", status: "invalid",
    });
    await sendPair(requester, {
      type: "owner_device:request", requestId: "req_offline", kind: "pair",
      deviceLabel: "iPhone", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
    });
    expect(JSON.parse(String(requester.send.mock.calls.at(-1)![0]))).toEqual({
      type: "owner_device:status", requestId: "req_offline", status: "desktop_offline",
    });

    // 2. Desktop online -> request -> dup/unknown -> challenge -> dup drop -> submit -> retry -> approve
    getWebSockets.mockReturnValue([requester, desktop, sdkSock]);
    requester.send.mockClear();
    await seedExpired("req_exp_1");
    await sendPair(requester, {
      type: "owner_device:request", requestId: "req_ok", kind: "pair",
      deviceLabel: "iPhone", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
    });
    expect(desktop.send).toHaveBeenCalledTimes(1);
    expect(sdkSock.send).not.toHaveBeenCalled();

    // Duplicate requestId & unknown requestId follow-up while expired entry is dirty
    await seedExpired("req_exp_2");
    await sendPair(requester, {
      type: "owner_device:request", requestId: "req_ok", kind: "pair",
      deviceLabel: "iPhone", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
    });
    expect(JSON.parse(String(requester.send.mock.calls.at(-1)![0]))).toEqual({
      type: "owner_device:status", requestId: "req_ok", status: "invalid",
    });
    await seedExpired("req_exp_3");
    await sendPair(desktop, { type: "owner_device:reject", requestId: "req_unknown", reason: "denied" });

    const now = Date.now();
    requester.send.mockClear();
    await seedExpired("req_exp_4");
    await sendPair(desktop, {
      type: "owner_device:challenge", requestId: "req_ok", ownerRootPubKey: "B".repeat(43),
      rootKeyId: "D".repeat(22), desktopLabel: "MacBook", pakeA,
    });
    expect(JSON.parse(String(requester.send.mock.calls[0]![0]))).toMatchObject({
      type: "owner_device:challenge", requestId: "req_ok", pakeA,
    });

    // 2nd challenge dropped; wrong_code keeps pending alive for retry; approve completes
    requester.send.mockClear();
    await sendPair(desktop, {
      type: "owner_device:challenge", requestId: "req_ok", ownerRootPubKey: "B".repeat(43),
      rootKeyId: "D".repeat(22), desktopLabel: "MacBook-2", pakeA,
    });
    expect(requester.send).not.toHaveBeenCalled();

    desktop.send.mockClear();
    const submitBody = {
      type: "owner_device:submit", requestId: "req_ok", devicePubKey: "A".repeat(43),
      deviceKeyId: "C".repeat(22), deviceLabel: "iPhone", pakeB, confirmB: tagB,
    };
    await sendPair(requester, submitBody);
    expect(JSON.parse(String(desktop.send.mock.calls[0]![0]))).toMatchObject({
      type: "owner_device:submit", requestId: "req_ok", pakeB, confirmB: tagB,
    });

    requester.send.mockClear();
    await seedExpired("req_exp_5");
    await sendPair(desktop, {
      type: "owner_device:reject", requestId: "req_ok", reason: "wrong_code", attemptsLeft: 2,
    });
    expect(JSON.parse(String(requester.send.mock.calls[0]![0]))).toMatchObject({
      type: "owner_device:reject", requestId: "req_ok", reason: "wrong_code", attemptsLeft: 2,
    });

    desktop.send.mockClear();
    await sendPair(requester, submitBody);
    expect(desktop.send).toHaveBeenCalledTimes(1);
    requester.send.mockClear();
    await sendPair(desktop, {
      type: "owner_device:approve", requestId: "req_ok", ownerRootPubKey: "B".repeat(43), confirmA: tagA,
      cert: {
        v: 1, ownerUserId: "usr_1", deviceKeyId: "C".repeat(22), devicePubKey: "A".repeat(43),
        deviceLabel: "iPhone", allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
        issuedAt: now, expiresAt: now + OWNER_DEVICE_CERT_MAX_TTL_MS,
        enrolledAt: now, maxLifetimeExp: now + OWNER_DEVICE_MAX_LIFETIME_MS,
        issuerKeyId: "D".repeat(22), issuerSig: "H".repeat(86),
      },
    });
    expect(JSON.parse(String(requester.send.mock.calls[0]![0]))).toMatchObject({
      type: "owner_device:approve", requestId: "req_ok", confirmA: tagA,
    });

    // 3. Multiple pending on same socket -> rejecting one keeps hasPendingOwnerPairing true; disconnect cancels rest
    await sendPair(requester, {
      type: "owner_device:request", requestId: "req_drop", kind: "pair", deviceLabel: "iPhone",
    });
    await sendPair(requester, {
      type: "owner_device:request", requestId: "req_drop_2", kind: "pair", deviceLabel: "iPhone",
    });
    await sendPair(desktop, { type: "owner_device:reject", requestId: "req_drop_2", reason: "denied" });
    expect((requester.deserializeAttachment() as { hasPendingOwnerPairing?: boolean }).hasPendingOwnerPairing)
      .toBe(true);
    desktop.send.mockClear();
    await durable.webSocketClose(requester as unknown as WebSocket, 1001, "closed", true);
    expect(JSON.parse(String(desktop.send.mock.calls[0]![0]))).toEqual({
      type: "owner_device:reject", requestId: "req_drop", reason: "cancelled",
    });
    expect((requester.deserializeAttachment() as { hasPendingOwnerPairing?: boolean }).hasPendingOwnerPairing)
      .toBe(false);

    // 4. Shared sessionId (live + post-DO-hibernation) & hibernation cancel by requester
    const sharedReq = mkUserSock("sess_shared", "web");
    const sharedDesk = mkUserSock("sess_shared", "desktop");
    getWebSockets.mockReturnValue([sharedReq, sharedDesk]);
    await sendPair(sharedReq, {
      type: "owner_device:request", requestId: "req_shared", kind: "pair", deviceLabel: "Chrome",
    });
    await sendPair(sharedDesk, {
      type: "owner_device:challenge", requestId: "req_shared", ownerRootPubKey: "B".repeat(43),
      rootKeyId: "D".repeat(22), desktopLabel: "MacBook", pakeA,
    });
    await sendPair(sharedReq, { ...submitBody, requestId: "req_shared", deviceLabel: "Chrome" });
    sharedReq.send.mockClear();
    sharedDesk.send.mockClear();
    await sendPair(sharedDesk, {
      type: "owner_device:reject", requestId: "req_shared", reason: "wrong_code", attemptsLeft: 2,
    });
    expect(sharedDesk.send).not.toHaveBeenCalled();
    expect(JSON.parse(String(sharedReq.send.mock.calls[0]![0]))).toEqual({
      type: "owner_device:reject", requestId: "req_shared", reason: "wrong_code", attemptsLeft: 2,
    });

    const pendingSnapshot = await storage.get("owner_pairing_pending_v1");
    const hib = createDO();
    await hib.storage.put("owner_pairing_pending_v1", pendingSnapshot);
    hib.getWebSockets.mockReturnValue([sharedReq, sharedDesk]);
    sharedReq.send.mockClear();
    sharedDesk.send.mockClear();
    await hib.durable.webSocketMessage(
      sharedDesk as unknown as WebSocket,
      JSON.stringify({ type: "owner_device:reject", requestId: "req_shared", reason: "wrong_code", attemptsLeft: 1 }),
    );
    expect(sharedDesk.send).not.toHaveBeenCalled();
    expect(JSON.parse(String(sharedReq.send.mock.calls[0]![0]))).toEqual({
      type: "owner_device:reject", requestId: "req_shared", reason: "wrong_code", attemptsLeft: 1,
    });
    await hib.durable.webSocketMessage(
      sharedReq as unknown as WebSocket,
      JSON.stringify({ type: "owner_device:reject", requestId: "req_shared", reason: "cancelled" }),
    );
    expect(sharedDesk.send).toHaveBeenCalled();

    // 5. Rate limit exhaustion
    const rlReq = mkUserSock("sess_rl", "web");
    getWebSockets.mockReturnValue([rlReq, desktop]);
    for (let i = 0; i < 11; i++) {
      await sendPair(rlReq, {
        type: "owner_device:request", requestId: `req_rl_${i}`, kind: "pair",
        deviceLabel: "Web", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      });
    }
    expect(JSON.parse(String(rlReq.send.mock.calls.at(-1)![0])).status).toBe("rate_limited");
  });

  it("unifies PUT /inventory, revocations, same-rev refresh, replay pruning, takeover, and routes", async () => {
    const { durable, storage } = createDO();
    const root = await makeEd25519Keypair();
    const hdr = { "content-type": "application/json", "x-alook-owner-user-id": "usr_1" };
    const putInv = (body: unknown) => durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT", headers: hdr, body: typeof body === "string" ? body : JSON.stringify(body),
    }));

    let seq = 0;
    const baseIat = Date.now();
    const signInv = async (
      primaryDeviceLabel: string | null,
      trustedDevices: Array<{ deviceKeyId: string; deviceLabel: string; approvedAt: number; lastActiveAt: number }>,
      opts?: { signer?: Awaited<ReturnType<typeof makeEd25519Keypair>>; iat?: number; nonce?: string },
    ) => {
      seq += 1;
      const signer = opts?.signer ?? root;
      const iat = opts?.iat ?? (baseIat + seq * 10);
      const nonce = opts?.nonce ?? `I${String(seq).padStart(4, "0")}${"N".repeat(19)}`;
      const payloadHash = await computeOwnerPayloadHash({
        type: "owner:inventory", ownerUserId: "usr_1", primaryDeviceLabel, trustedDevices,
      });
      const fields = {
        v: 1 as const, keyId: signer.keyId, ownerUserId: "usr_1", scope: "owner:inventory" as const,
        nonce, iat, exp: iat + 60_000, payloadHash,
      };
      return {
        ...fields, alg: "ed25519" as const, pubKey: signer.pubKeyB64Url,
        sig: signer.sign(buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, fields)),
      };
    };
    const makeRevList = (
      rev: number,
      opts?: { signer?: Awaited<ReturnType<typeof makeEd25519Keypair>>; issuedAt?: number; expiresAt?: number },
    ): OwnerRevocationList => {
      const signer = opts?.signer ?? root;
      const issuedAt = opts?.issuedAt ?? Date.now();
      const unsigned = {
        v: 1 as const, ownerUserId: "usr_1", rev, revokedKeyIds: rev > 0 ? ["D".repeat(22)] : [],
        issuedAt, expiresAt: opts?.expiresAt ?? issuedAt + OWNER_REVOCATION_MAX_TTL_MS, issuerKeyId: signer.keyId,
      };
      return {
        ...unsigned,
        issuerSig: signer.sign(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, unsigned)),
      };
    };

    expect((await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "GET", headers: { "x-alook-owner-user-id": "usr_1" },
    }))).status).toBe(200);
    expect((await putInv("{bad")).status).toBe(400);
    expect((await putInv({ primaryDeviceLabel: "NoAuth", trustedDevices: [] })).status).toBe(403);

    // Bootstrap & replay rejection
    const auth0 = await signInv("MacBook", []);
    const rev0 = makeRevList(0);
    const bootRes = await putInv({
      primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: auth0, revocationList: rev0,
    });
    expect(bootRes.status).toBe(200);
    expect(await bootRes.json()).toMatchObject({
      inventory: { rootPubKey: root.pubKeyB64Url, rootKeyId: root.keyId, revocationRev: 0, ownerAuth: auth0 },
      revocationAdvanced: true,
    });
    expect((await putInv({ primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: auth0 })).status).toBe(409);

    // Advance rev=1, same-rev fresh refresh, stale rev=0, missing expiresAt, over-TTL CRL
    const rev1 = makeRevList(1, { issuedAt: baseIat + 100 });
    const advRes = await putInv({
      primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: await signInv("MacBook", []), revocationList: rev1,
    });
    expect(advRes.status).toBe(200);
    expect(await advRes.json()).toMatchObject({
      inventory: { revocationRev: 1 }, revocationList: { rev: 1 }, revocationAdvanced: true,
    });

    const rev1Fresh = makeRevList(1, { issuedAt: baseIat + 500 });
    const refreshRes = await putInv({
      primaryDeviceLabel: "MacBook", trustedDevices: [],
      ownerAuth: await signInv("MacBook", []), revocationList: rev1Fresh,
    });
    expect(refreshRes.status).toBe(200);
    expect(await refreshRes.json()).toMatchObject({
      revocationList: { rev: 1, issuedAt: baseIat + 500 }, revocationAdvanced: true,
    });

    expect((await putInv({
      primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: await signInv("MacBook", []), revocationList: rev0,
    })).status).toBe(409);

    const { expiresAt: _dropExp, ...noExpRev } = rev1Fresh;
    expect((await putInv({
      primaryDeviceLabel: "MacBook", trustedDevices: [],
      ownerAuth: await signInv("MacBook", []), revocationList: noExpRev,
    })).status).toBe(400);

    expect((await putInv({
      primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: await signInv("MacBook", []),
      revocationList: makeRevList(2, {
        issuedAt: baseIat + 600, expiresAt: baseIat + 600 + OWNER_REVOCATION_MAX_TTL_MS + 1,
      }),
    })).status).toBe(403);

    // Seed 257 live replayNonces on same root -> triggers OWNER_INVENTORY_REPLAY_MAX_NONCES (256) pruning!
    const currentState = (await storage.get("owner_security_state_v1")) as Record<string, unknown>;
    const fullNonces: Record<string, number> = {};
    for (let i = 0; i < 257; i++) fullNonces[`nonce_${i}`] = baseIat + 600_000 + i;
    await storage.put("owner_security_state_v1", { ...currentState, replayNonces: fullNonces });
    expect((await putInv({
      primaryDeviceLabel: "MacBook", trustedDevices: [], ownerAuth: await signInv("MacBook", []),
    })).status).toBe(200);
    const prunedState = (await storage.get("owner_security_state_v1")) as { replayNonces: Record<string, number> };
    expect(Object.keys(prunedState.replayNonces).length).toBe(256);

    // Single storage key & dead routes
    expect(await storage.get("owner_security_inventory_v1")).toBeUndefined();
    expect(await storage.get("owner_security_revocations_v1")).toBeUndefined();
    const getRev = await durable.fetch(new Request("http://internal/internal/owner-security/revocations"));
    expect((await getRev.json()) as { revocationList: OwnerRevocationList | null }).toMatchObject({
      revocationList: { rev: 1, issuedAt: baseIat + 500 },
    });
    expect((await durable.fetch(new Request("http://internal/internal/owner-security/revocations", {
      method: "POST", headers: hdr, body: JSON.stringify({ revocationList: rev1 }),
    }))).status).toBe(426);
    expect((await durable.fetch(new Request("http://internal/internal/owner-security/rebind", {
      method: "POST", headers: hdr, body: JSON.stringify({}),
    }))).status).toBe(426);

    // P0-COL2: root takeover requires replaceRoot: true + signed revocationList
    const rootB = await makeEd25519Keypair();
    const takeoverIat = baseIat + 1_000;
    const takeoverAuth = await signInv("Mac #2", [], { signer: rootB, iat: takeoverIat });
    const takeoverRev = makeRevList(0, { signer: rootB, issuedAt: takeoverIat });
    expect((await putInv({
      rootPubKey: rootB.pubKeyB64Url, rootKeyId: rootB.keyId, primaryDeviceLabel: "Mac #2",
      trustedDevices: [], ownerAuth: takeoverAuth, revocationList: takeoverRev,
    })).status).toBe(403);
    expect((await putInv({
      rootPubKey: rootB.pubKeyB64Url, rootKeyId: rootB.keyId, primaryDeviceLabel: "Mac #2",
      trustedDevices: [], ownerAuth: takeoverAuth, replaceRoot: true,
    })).status).toBe(400);
    const acceptTakeover = await putInv({
      rootPubKey: rootB.pubKeyB64Url, rootKeyId: rootB.keyId, primaryDeviceLabel: "Mac #2",
      trustedDevices: [], ownerAuth: takeoverAuth, revocationList: takeoverRev, replaceRoot: true,
    });
    expect(acceptTakeover.status).toBe(200);
    expect(await acceptTakeover.json()).toMatchObject({
      inventory: { rootKeyId: rootB.keyId, primaryDeviceLabel: "Mac #2" },
      revocationList: { issuerKeyId: rootB.keyId, rev: 0 },
    });

    // routes/owner-security dispatch (non-match, bad percent-encoding, GET, PUT)
    const stubFetch = vi.fn(async () => Response.json({ ok: true }));
    const routeEnv = {
      WS_DO: { idFromName: vi.fn((n: string) => n), get: vi.fn(() => ({ fetch: stubFetch })) },
    } as never;
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log } as never;
    expect(await handleOwnerSecurity({
      request: new Request("http://ws/other"), env: routeEnv, url: new URL("http://ws/other"), traceId: "t", log,
    })).toBeNull();
    expect((await handleOwnerSecurity({
      request: new Request("http://ws/user/%E0%A4%A/owner-security/inventory"),
      env: routeEnv, url: new URL("http://ws/user/%E0%A4%A/owner-security/inventory"), traceId: "t", log,
    }))?.status).toBe(400);
    expect((await handleOwnerSecurity({
      request: new Request("http://ws/user/usr_1/owner-security/inventory"),
      env: routeEnv, url: new URL("http://ws/user/usr_1/owner-security/inventory"), traceId: "t", log,
    }))?.status).toBe(200);
    expect((await handleOwnerSecurity({
      request: new Request("http://ws/user/usr_1/owner-security/inventory", { method: "PUT", body: "{}" }),
      env: routeEnv, url: new URL("http://ws/user/usr_1/owner-security/inventory"), traceId: "t", log,
    }))?.status).toBe(200);
  });

  it("gates owner:revocation_list behind ownerSigEnforced and removes /owner-security-status", async () => {
    const { durable, getWebSockets } = createDO();
    const modern = createMockWebSocket();
    const unpinnedModern = createMockWebSocket();
    const legacy = createMockWebSocket();
    modern.serializeAttachment({
      type: "community-machine", authenticated: true, machineId: "cm_1", userId: "usr_1",
      ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true,
      capabilities: [OWNER_SIG_VERIFY_CAPABILITY, OWNER_SIG_ENFORCED_CAPABILITY, OWNER_MSG_SIG_CAPABILITY],
    });
    unpinnedModern.serializeAttachment({
      type: "community-machine", authenticated: true, machineId: "cm_1", userId: "usr_1",
      ownerSig: true, ownerSigEnforced: false, ownerMsgSig: true,
      capabilities: [OWNER_SIG_VERIFY_CAPABILITY, OWNER_MSG_SIG_CAPABILITY],
    });
    legacy.serializeAttachment({
      type: "community-machine", authenticated: true, machineId: "cm_1", userId: "usr_1", ownerSig: false,
    });
    getWebSockets.mockReturnValue([modern, unpinnedModern, legacy]);

    expect((await durable.fetch(new Request("http://internal/owner-security-status"))).status).toBe(426);
    const pushRes = await durable.fetch(new Request("http://internal/owner-revocation-list", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "owner:revocation_list",
        revocationList: {
          v: 1, ownerUserId: "usr_1", rev: 1, revokedKeyIds: [],
          issuedAt: 1000, expiresAt: 1000 + OWNER_REVOCATION_MAX_TTL_MS,
          issuerKeyId: "A".repeat(22), issuerSig: "B".repeat(86),
        },
      }),
    }));
    expect(pushRes.status).toBe(200);
    expect(modern.send).toHaveBeenCalledTimes(1);
    expect(unpinnedModern.send).not.toHaveBeenCalled();
    expect(legacy.send).not.toHaveBeenCalled();
  });

  it("broadcasts owner.security_changed only to owner browser sockets on enable and root replace", async () => {
    const { durable, getWebSockets } = createDO();
    const rootA = await makeEd25519Keypair();
    const rootB = await makeEd25519Keypair();
    const ownerWeb = mkUserSock("s_owner_web", "web");
    const ownerDesktop = mkUserSock("s_owner_desk", "desktop");
    const otherUser = createUserSocket({
      userId: "usr_other", sessionId: "s_other", clientKind: "web", communityContract: BUSINESS_SCHEMA_VERSION,
    });
    const sdkSock = mkUserSock(`${SDK_WS_SESSION_PREFIX}sdk_1`, "web");
    const staleContract = createUserSocket({
      userId: "usr_1", sessionId: "s_stale", clientKind: "web", communityContract: BUSINESS_SCHEMA_VERSION - 1,
    });
    const machineSock = createMockWebSocket();
    machineSock.serializeAttachment({
      type: "community-machine", authenticated: true, machineId: "cm_1", userId: "usr_1",
    });
    getWebSockets.mockReturnValue([ownerWeb, ownerDesktop, otherUser, sdkSock, staleContract, machineSock]);

    const signPut = async (
      signer: Awaited<ReturnType<typeof makeEd25519Keypair>>,
      label: string,
      iat: number,
      replaceRoot?: boolean,
    ) => {
      const revList = {
        v: 1 as const, ownerUserId: "usr_1", rev: 0, revokedKeyIds: [] as string[],
        issuedAt: iat, expiresAt: iat + OWNER_REVOCATION_MAX_TTL_MS, issuerKeyId: signer.keyId,
      };
      const revSig = signer.sign(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, revList));
      const invPayload = {
        type: "owner:inventory" as const, ownerUserId: "usr_1", primaryDeviceLabel: label, trustedDevices: [],
      };
      const envUnsigned = {
        v: 1 as const, keyId: signer.keyId, ownerUserId: "usr_1", scope: "owner:inventory" as const,
        nonce: `sec_changed_${iat}_${signer.keyId.slice(0, 6)}`, iat, exp: iat + 60_000,
        payloadHash: await computeOwnerPayloadHash(invPayload),
      };
      return {
        rootKeyId: signer.keyId, rootPubKey: signer.pubKeyB64Url, primaryDeviceLabel: label,
        revocationRev: 0, trustedDevices: [],
        revocationList: { ...revList, issuerSig: revSig },
        ownerAuth: {
          ...envUnsigned, alg: "ed25519" as const, pubKey: signer.pubKeyB64Url,
          sig: signer.sign(buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, envUnsigned)),
        },
        ...(replaceRoot ? { replaceRoot: true } : {}),
      };
    };

    const now = Date.now();
    const res1 = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-alook-owner-user-id": "usr_1" },
      body: JSON.stringify(await signPut(rootA, "Mac A", now)),
    }));
    expect(res1.status).toBe(200);
    expect(ownerWeb.send).toHaveBeenCalledTimes(1);
    expect(ownerDesktop.send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(ownerWeb.send.mock.calls[0]![0]))).toMatchObject({
      type: "community:owner.security_changed",
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      rootKeyId: rootA.keyId,
      protectionEnabled: true,
    });

    const res2 = await durable.fetch(new Request("http://internal/internal/owner-security/inventory", {
      method: "PUT",
      headers: { "content-type": "application/json", "x-alook-owner-user-id": "usr_1" },
      body: JSON.stringify(await signPut(rootB, "Mac B", now + 1000, true)),
    }));
    expect(res2.status).toBe(200);
    expect(ownerWeb.send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(ownerWeb.send.mock.calls[1]![0]))).toMatchObject({
      type: "community:owner.security_changed",
      rootKeyId: rootB.keyId,
      protectionEnabled: true,
    });
    expect(otherUser.send).not.toHaveBeenCalled();
    expect(sdkSock.send).not.toHaveBeenCalled();
    expect(staleContract.send).not.toHaveBeenCalled();
    expect(machineSock.send).not.toHaveBeenCalled();
  });

  it("excludes tagged secondary_desktop sockets from pairing while keeping untagged N desktops", async () => {
    const { durable, getWebSockets } = createDO();
    const sendFrame = (sock: ReturnType<typeof createMockWebSocket>, frame: unknown) =>
      durable.webSocketMessage(sock as unknown as WebSocket, JSON.stringify(frame));
    const web = mkUserSock("s_web", "web");
    const secondary = mkUserSock("s_sec_desk", "desktop");
    const sdkDesk = mkUserSock(`${SDK_WS_SESSION_PREFIX}sdk_desk`, "desktop");
    getWebSockets.mockReturnValue([web, secondary, sdkDesk]);

    // Tag secondary desktop via client.desktop_role; SDK & web sockets must ignore it
    await sendFrame(secondary, { type: "client.desktop_role", role: "secondary_desktop" });
    await sendFrame(web, { type: "client.desktop_role", role: "main_computer" });
    await sendFrame(sdkDesk, { type: "client.desktop_role", role: "main_computer" });
    expect((secondary.deserializeAttachment() as { desktopOwnerRole?: string }).desktopOwnerRole)
      .toBe("secondary_desktop");
    expect((web.deserializeAttachment() as { desktopOwnerRole?: string }).desktopOwnerRole).toBeUndefined();
    expect((sdkDesk.deserializeAttachment() as { desktopOwnerRole?: string }).desktopOwnerRole).toBeUndefined();

    // With only a tagged secondary_desktop online, pairing immediately gets desktop_offline (no 180s spin)
    await sendFrame(web, {
      type: "owner_device:request", requestId: "req_sec_only", kind: "pair",
      deviceLabel: "iPhone", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
    });
    expect(secondary.send).not.toHaveBeenCalled();
    expect(JSON.parse(String(web.send.mock.calls.at(-1)![0]))).toEqual({
      type: "owner_device:status", requestId: "req_sec_only", status: "desktop_offline",
    });

    // Promoting secondary -> main_computer OR having an untagged N desktop routes pairing normally
    await sendFrame(secondary, { type: "client.desktop_role", role: "main_computer" });
    const legacyDesktop = mkUserSock("s_legacy_desk", "desktop");
    getWebSockets.mockReturnValue([web, secondary, legacyDesktop]);
    await sendFrame(web, {
      type: "owner_device:request", requestId: "req_main_online", kind: "pair",
      deviceLabel: "iPhone", requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
    });
    expect(secondary.send).toHaveBeenCalledTimes(1);
    expect(legacyDesktop.send).toHaveBeenCalledTimes(1);
  });

  it("stores strongly-consistent QR cert handoff state, checks pinned root, enforces single-use", async () => {
    const { durable, storage } = createDO();
    const root = await makeEd25519Keypair();
    const otherRoot = await makeEd25519Keypair();
    const device = await makeEd25519Keypair();
    const otherDevice = await makeEd25519Keypair();
    const callQr = (body: unknown) =>
      durable.fetch(new Request("http://internal/internal/owner-security/qr-cert", {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-user-id": "usr_1" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }));

    // Route dispatch accepts /user/:id/owner-security/qr-cert
    const stubFetch = vi.fn(async () => Response.json({ ok: true }));
    const routeEnv = {
      WS_DO: { idFromName: vi.fn((n: string) => n), get: vi.fn(() => ({ fetch: stubFetch })) },
    } as never;
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log } as never;
    expect((await handleOwnerSecurity({
      request: new Request("http://ws/user/usr_1/owner-security/qr-cert", { method: "POST", body: "{}" }),
      env: routeEnv, url: new URL("http://ws/user/usr_1/owner-security/qr-cert"), traceId: "t", log,
    }))?.status).toBe(200);

    // Invalid JSON, params, op
    expect((await callQr("{bad")).status).toBe(400);
    expect((await callQr({ op: "get_req", sessionId: "short" })).status).toBe(400);
    expect((await callQr({ op: "unknown", sessionId: "s".repeat(24) })).status).toBe(400);

    // Seed pinned owner root in DO storage
    await storage.put("owner_security_state_v1", {
      rootPubKey: root.pubKeyB64Url,
      inventory: { rootPubKey: root.pubKeyB64Url, rootKeyId: root.keyId, revocationRev: 1, trustedDevices: [] },
      replayLastIat: 0,
      replayNonces: {},
    });

    const sid = "mh_session_0123456789abcd";
    const reqPayload = { devicePubKey: device.pubKeyB64Url, deviceLabel: "Safari on iPhone", reqMac: "M".repeat(43) };
    const now = Date.now();
    const makeBundle = (dev: typeof device, rt: typeof root) => ({
      ownerRootPubKey: rt.pubKeyB64Url,
      minRevocationRev: 1,
      respMac: "R".repeat(43),
      cert: {
        v: 1, ownerUserId: "usr_1", deviceKeyId: dev.keyId, devicePubKey: dev.pubKeyB64Url,
        deviceLabel: "Safari on iPhone", allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
        issuedAt: now, expiresAt: now + OWNER_DEVICE_CERT_MAX_TTL_MS,
        enrolledAt: now, maxLifetimeExp: now + OWNER_DEVICE_MAX_LIFETIME_MS,
        issuerKeyId: rt.keyId, issuerSig: "H".repeat(86),
      },
    });

    // put_bundle without prior put_req is rejected; invalid request rejected; put_req + get_req roundtrip succeeds
    expect(await (await callQr({
      op: "put_bundle", sessionId: sid, bundle: makeBundle(device, root),
    })).json()).toEqual({ ok: false, errorCode: "cert_pubkey_mismatch" });
    expect((await callQr({ op: "put_req", sessionId: sid, req: { bad: true } })).status).toBe(400);
    expect((await callQr({ op: "put_req", sessionId: sid, req: reqPayload })).status).toBe(200);
    expect(await (await callQr({ op: "get_req", sessionId: sid })).json()).toEqual({
      req: reqPayload,
    });

    // put_bundle checks invalid schema, pinned rootPubKey, and devicePubKey match
    expect(await (await callQr({ op: "put_bundle", sessionId: sid, bundle: { bad: true } })).json())
      .toEqual({ ok: false, errorCode: "invalid_bundle" });
    expect(await (await callQr({
      op: "put_bundle", sessionId: sid, bundle: makeBundle(device, otherRoot),
    })).json()).toEqual({ ok: false, errorCode: "cert_root_mismatch" });
    expect(await (await callQr({
      op: "put_bundle", sessionId: sid, bundle: makeBundle(otherDevice, root),
    })).json()).toEqual({ ok: false, errorCode: "cert_pubkey_mismatch" });

    // Valid put_bundle drops request and stores bundle; consume_bundle returns once atomically
    const validBundle = makeBundle(device, root);
    expect(await (await callQr({
      op: "put_bundle", sessionId: sid, bundle: validBundle,
    })).json()).toEqual({ ok: true });
    expect(await (await callQr({ op: "get_req", sessionId: sid })).json()).toEqual({
      req: null,
    });
    expect(await (await callQr({ op: "consume_bundle", sessionId: sid })).json()).toEqual({
      bundle: validBundle,
    });
    expect(await (await callQr({ op: "consume_bundle", sessionId: sid })).json()).toEqual({
      bundle: null,
    });

    // clear deletes entry; expired entries pruned & cap enforced
    const clrSid = "clr_session_0123456789abcd";
    expect((await callQr({ op: "put_req", sessionId: clrSid, req: reqPayload })).status).toBe(200);
    expect(await (await callQr({ op: "clear", sessionId: clrSid })).json()).toEqual({ ok: true });
    expect(await (await callQr({ op: "get_req", sessionId: clrSid })).json()).toEqual({ req: null });

    // Seed expired entry -> consume_bundle on another key prunes expired entry cleanly; fill > 8 entries evicts oldest
    await storage.put("owner_qr_cert_handoff_v1", {
      expired_entry_0123456789ab: { expiresAt: now - 1_000, req: reqPayload },
    });
    expect(await (await callQr({
      op: "consume_bundle", sessionId: "missing_session_0123456789",
    })).json()).toEqual({ bundle: null });
    expect(await storage.get("owner_qr_cert_handoff_v1")).toBeUndefined();
    await storage.put("owner_qr_cert_handoff_v1", {
      expired_entry_0123456789ab: { expiresAt: now - 1_000, req: reqPayload },
    });
    for (let i = 0; i < 9; i++) {
      await callQr({
        op: "put_req", sessionId: `cap_session_${String(i).padStart(12, "0")}`, req: reqPayload,
      });
    }
    const storedMap = (await storage.get("owner_qr_cert_handoff_v1")) as Record<string, unknown>;
    expect(Object.keys(storedMap).length).toBe(8);
    expect(storedMap.expired_entry_0123456789ab).toBeUndefined();
  });
});
