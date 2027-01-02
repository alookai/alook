import * as crypto from "node:crypto";
import { BUSINESS_SCHEMA_VERSION, SDK_WS_SESSION_PREFIX } from "@alook/shared";
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_BOT_CERT_CAPABILITY,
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
import { queries } from "@alook/shared/db";
import { createMockWebSocket } from "../__mocks__/cf";
import { handleOwnerSecurity } from "../routes/owner-security";
import {
  AUTH_MACHINE_ID_HEADER,
  MACHINE_BOT_CERT_INGEST_PATH,
  handleOwnerBotCertMachineFrame,
} from "./owner-machine-bot-cert";
import { handleCommunityMachineMessage } from "./machine-frames";
import { handleMachineControlFetch } from "./machine-control";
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

  it("relays #7 remote machine bot_cert SPAKE2 approval, machine_offline, machine_unsupported, and silent bot_cert_renew", async () => {
    const machineCommands: unknown[] = [];
    let machineDelivery: { sent: number; unsupported: number } = { sent: 1, unsupported: 0 };
    const spyMachine = vi.spyOn(queries.communityMachine, "getMachineByIdForUser")
      .mockResolvedValue({ id: "cm_remote_1", userId: "usr_1" } as never);
    const spyDoNames = vi.spyOn(queries.communityMachine, "getActiveDoNamesForMachine")
      .mockResolvedValue(["do_remote_1"]);
    const { durable, getWebSockets, stubGet } = createDO();
    stubGet.mockReturnValue({
      fetch: async (req: Request) => {
        const body = await req.json() as unknown;
        machineCommands.push(body);
        return Response.json(machineDelivery);
      },
    });
    try {
      const sendFrame = (sock: ReturnType<typeof createMockWebSocket>, frame: unknown) =>
        durable.webSocketMessage(sock as unknown as WebSocket, JSON.stringify(frame));
      const mainDesk = mkUserSock("s_main", "desktop");
      getWebSockets.mockReturnValue([mainDesk]);

      const root = await makeEd25519Keypair();
      const bot = await makeEd25519Keypair();
      const fakePakeA = Buffer.alloc(65, 4).toString("base64url");
      const fakePakeB = Buffer.alloc(65, 5).toString("base64url");
      const fakeTag = Buffer.alloc(32, 6).toString("base64url");
      const now = Date.now();
      const botCert = {
        v: 1 as const,
        ownerUserId: "usr_1",
        deviceKeyId: bot.keyId,
        devicePubKey: bot.pubKeyB64Url,
        deviceLabel: "Linux Server",
        allowedScopes: ["bot:message"] as ["bot:message"],
        issuedAt: now,
        enrolledAt: now,
        maxLifetimeExp: now + 90 * 86_400_000,
        expiresAt: now + 14 * 86_400_000,
        issuerKeyId: root.keyId,
        issuerSig: "S".repeat(86),
      };

      // 1. Offline target machine returns machine_offline immediately.
      machineDelivery = { sent: 0, unsupported: 0 };
      await sendFrame(mainDesk, {
        type: "owner_device:challenge",
        requestId: "rbot_off_1",
        ownerRootPubKey: root.pubKeyB64Url,
        rootKeyId: root.keyId,
        pakeA: fakePakeA,
        targetMachineId: "cm_remote_1",
      });
      expect(JSON.parse(String(mainDesk.send.mock.calls.at(-1)![0]))).toEqual({
        type: "owner_device:status", requestId: "rbot_off_1", status: "machine_offline",
      });

      // 1b. Legacy v27.1.101 daemon (ownerSigEnforced without owner-bot-cert-v1) returns machine_unsupported immediately.
      machineDelivery = { sent: 0, unsupported: 1 };
      await sendFrame(mainDesk, {
        type: "owner_device:challenge",
        requestId: "rbot_unsup_1",
        ownerRootPubKey: root.pubKeyB64Url,
        rootKeyId: root.keyId,
        pakeA: fakePakeA,
        targetMachineId: "cm_remote_1",
      });
      expect(JSON.parse(String(mainDesk.send.mock.calls.at(-1)![0]))).toEqual({
        type: "owner_device:status", requestId: "rbot_unsup_1", status: "machine_unsupported",
      });

      // 2. Online remote machine receives owner:bot_cert_challenge, submits PAKE2, and gets owner:bot_cert_install.
      machineDelivery = { sent: 1, unsupported: 0 };
      machineCommands.length = 0;
      await sendFrame(mainDesk, {
        type: "owner_device:challenge",
        requestId: "rbot_ok_1",
        ownerRootPubKey: root.pubKeyB64Url,
        rootKeyId: root.keyId,
        pakeA: fakePakeA,
        deviceLabel: "Linux Server",
        targetMachineId: "cm_remote_1",
      });
      expect(machineCommands[0]).toMatchObject({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_ok_1",
        rootKeyId: root.keyId,
        pakeA: fakePakeA,
        deviceLabel: "Linux Server",
      });
      expect("desktopLabel" in (machineCommands[0] as Record<string, unknown>)).toBe(false);

      // Wrong machineId submitting for rbot_ok_1 MUST be rejected.
      const wrongMachineRes = await durable.fetch(new Request(`http://internal${MACHINE_BOT_CERT_INGEST_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_1",
          [AUTH_MACHINE_ID_HEADER]: "cm_spoofed_9",
        },
        body: JSON.stringify({
          type: "owner:bot_cert_submit",
          requestId: "rbot_ok_1",
          devicePubKey: bot.pubKeyB64Url,
          deviceKeyId: bot.keyId,
          deviceLabel: "Linux Server",
          pakeB: fakePakeB,
          confirmB: fakeTag,
        }),
      }));
      expect(await wrongMachineRes.json()).toEqual({ ok: false, status: "invalid" });

      // Correct machine submits -> forwarded to Main Computer Desktop as owner_device:submit.
      const submitRes = await durable.fetch(new Request(`http://internal${MACHINE_BOT_CERT_INGEST_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_1",
          [AUTH_MACHINE_ID_HEADER]: "cm_remote_1",
        },
        body: JSON.stringify({
          type: "owner:bot_cert_submit",
          requestId: "rbot_ok_1",
          devicePubKey: bot.pubKeyB64Url,
          deviceKeyId: bot.keyId,
          deviceLabel: "Linux Server",
          pakeB: fakePakeB,
          confirmB: fakeTag,
        }),
      }));
      expect(await submitRes.json()).toEqual({ ok: true, status: "forwarded" });
      expect(JSON.parse(String(mainDesk.send.mock.calls.at(-1)![0]))).toMatchObject({
        type: "owner_device:submit",
        requestId: "rbot_ok_1",
        devicePubKey: bot.pubKeyB64Url,
      });

      // Main Computer approves -> delivered to remote machine as owner:bot_cert_install.
      await sendFrame(mainDesk, {
        type: "owner_device:approve",
        requestId: "rbot_ok_1",
        ownerRootPubKey: root.pubKeyB64Url,
        cert: botCert,
        minRevocationRev: 0,
        confirmA: fakeTag,
      });
      expect(machineCommands[1]).toMatchObject({
        type: "owner:bot_cert_install",
        requestId: "rbot_ok_1",
        confirmA: fakeTag,
        cert: { deviceKeyId: bot.keyId },
      });

      // 3. Silent renewal: machine sends owner:bot_cert_renew -> Main Desktop gets renew -> approves -> machine gets install.
      const renewRes = await durable.fetch(new Request(`http://internal${MACHINE_BOT_CERT_INGEST_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_1",
          [AUTH_MACHINE_ID_HEADER]: "cm_remote_1",
        },
        body: JSON.stringify({
          type: "owner:bot_cert_renew",
          requestId: "bren_1",
          currentCert: botCert,
          renewPopSig: "R".repeat(86),
          iat: now,
          nonce: "renew_nonce_remote_1",
        }),
      }));
      expect(await renewRes.json()).toEqual({ ok: true, status: "forwarded" });
      expect(JSON.parse(String(mainDesk.send.mock.calls.at(-1)![0]))).toMatchObject({
        type: "owner_device:request",
        requestId: "bren_1",
        kind: "renew",
      });
      await sendFrame(mainDesk, {
        type: "owner_device:approve",
        requestId: "bren_1",
        ownerRootPubKey: root.pubKeyB64Url,
        cert: { ...botCert, expiresAt: now + 28 * 86_400_000 },
      });
      expect(machineCommands[2]).toMatchObject({
        type: "owner:bot_cert_install",
        requestId: "bren_1",
        cert: { expiresAt: now + 28 * 86_400_000 },
      });

      // 4. Main Computer wrong_code reject forwards to remote machine, then disconnect cancels remaining pending.
      await sendFrame(mainDesk, {
        type: "owner_device:challenge",
        requestId: "rbot_dc_1",
        ownerRootPubKey: root.pubKeyB64Url,
        rootKeyId: root.keyId,
        pakeA: fakePakeA,
        targetMachineId: "cm_remote_1",
      });
      await sendFrame(mainDesk, {
        type: "owner_device:reject",
        requestId: "rbot_dc_1",
        reason: "wrong_code",
        attemptsLeft: 2,
      });
      expect(machineCommands.at(-1)).toMatchObject({
        type: "owner:bot_cert_reject",
        requestId: "rbot_dc_1",
        reason: "wrong_code",
        attemptsLeft: 2,
      });

      // Missing/foreign machine fails closed as machine_offline.
      spyMachine.mockResolvedValueOnce(null);
      await sendFrame(mainDesk, {
        type: "owner_device:challenge",
        requestId: "rbot_missing_1",
        ownerRootPubKey: root.pubKeyB64Url,
        rootKeyId: root.keyId,
        pakeA: fakePakeA,
        targetMachineId: "cm_missing_1",
      });
      expect(JSON.parse(String(mainDesk.send.mock.calls.at(-1)![0]))).toMatchObject({
        type: "owner_device:status",
        requestId: "rbot_missing_1",
        status: "machine_offline",
      });

      await durable.webSocketClose(mainDesk as unknown as WebSocket, 1001, "bye", false);
      expect(machineCommands.at(-1)).toMatchObject({
        type: "owner:bot_cert_reject",
        requestId: "rbot_dc_1",
        reason: "cancelled",
      });

      // 5. Machine WS uplink handleOwnerBotCertMachineFrame + /owner-bot-cert capability gating (P2-3).
      const forwardedReqs: Request[] = [];
      const legacyMachineWs = createMockWebSocket();
      legacyMachineWs.serializeAttachment({
        type: "community-machine",
        machineId: "cm_legacy_101",
        userId: "usr_1",
        authenticated: true,
        controlHeartbeat: true,
        ownerSig: true,
        ownerSigEnforced: true,
        ownerBotCert: false,
      });
      const mockMachineWs = createMockWebSocket();
      mockMachineWs.serializeAttachment({
        type: "community-machine",
        machineId: "cm_remote_1",
        userId: "usr_1",
        authenticated: true,
        controlHeartbeat: true,
        ownerSig: true,
        ownerSigEnforced: true,
        ownerBotCert: true,
        capabilities: [OWNER_SIG_ENFORCED_CAPABILITY, OWNER_BOT_CERT_CAPABILITY],
      });
      const identity = { machineId: "cm_remote_1", userId: "usr_1", doName: "do_remote_1" } as never;
      const hooks = { scheduleRestart: vi.fn(), cancelRestart: vi.fn() } as never;
      const mkCtx = (socks: unknown[]) => ({
        log: { warn: vi.fn(), info: vi.fn() },
        env: {
          WS_DO: {
            idFromName: (name: string) => name,
            get: () => ({
              fetch: async (req: Request) => {
                forwardedReqs.push(req);
                return Response.json({ ok: true });
              },
            }),
          },
        },
        ctx: {
          getWebSockets: () => socks,
          storage: { get: async () => identity },
        },
      }) as never;

      const mockCtx = mkCtx([mockMachineWs]);
      await handleCommunityMachineMessage(
        mockCtx,
        mockMachineWs as unknown as WebSocket,
        { type: "owner:bot_cert_renew", bad: true },
        hooks,
      );
      expect(forwardedReqs).toHaveLength(0);

      await handleOwnerBotCertMachineFrame(mockCtx, {
        type: "owner:bot_cert_renew",
        requestId: "bren_wrong_owner",
        currentCert: { ...botCert, ownerUserId: "usr_other" },
        renewPopSig: "R".repeat(86),
        iat: now,
        nonce: "nonce_wrong_owner_1234",
      }, identity);
      expect(forwardedReqs).toHaveLength(0);

      await handleCommunityMachineMessage(
        mockCtx,
        mockMachineWs as unknown as WebSocket,
        {
          type: "owner:bot_cert_submit",
          requestId: "rbot_uplink_1",
          devicePubKey: bot.pubKeyB64Url,
          deviceKeyId: bot.keyId,
          deviceLabel: "Linux Server",
          pakeB: fakePakeB,
          confirmB: fakeTag,
        },
        hooks,
      );
      expect(forwardedReqs).toHaveLength(1);
      expect(forwardedReqs[0]!.headers.get(AUTH_MACHINE_ID_HEADER)).toBe("cm_remote_1");

      const ctrlBad = await handleMachineControlFetch(
        mockCtx,
        new Request("http://internal/owner-bot-cert", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ type: "owner:bot_cert_reject" }),
        }),
        new URL("http://internal/owner-bot-cert"),
        hooks,
      );
      expect(ctrlBad?.status).toBe(400);

      // Legacy v27.1.101 socket (ownerSigEnforced=true, ownerBotCert=false) MUST report unsupported=1, sent=0!
      const ctrlLegacy = await handleMachineControlFetch(
        mkCtx([legacyMachineWs]),
        new Request("http://internal/owner-bot-cert", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "owner:bot_cert_reject",
            requestId: "rbot_legacy_1",
            reason: "denied",
          }),
        }),
        new URL("http://internal/owner-bot-cert"),
        hooks,
      );
      expect(ctrlLegacy?.status).toBe(200);
      expect(await ctrlLegacy?.json()).toEqual({ sent: 0, unsupported: 1 });

      const ctrlOk = await handleMachineControlFetch(
        mockCtx,
        new Request("http://internal/owner-bot-cert", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "owner:bot_cert_reject",
            requestId: "rbot_uplink_1",
            reason: "denied",
          }),
        }),
        new URL("http://internal/owner-bot-cert"),
        hooks,
      );
      expect(ctrlOk?.status).toBe(200);
      expect(await ctrlOk?.json()).toEqual({ sent: 1, unsupported: 0 });
    } finally {
      spyMachine.mockRestore();
      spyDoNames.mockRestore();
    }
  });

  it("P1-1 & P2-4: preserves concurrent pending requests across in-flight sendBot, counts failed deliveries toward rate limits, and preserves post-hibernation hasPendingOwnerPairing", async () => {
    const spyMachine = vi.spyOn(queries.communityMachine, "getMachineByIdForUser")
      .mockResolvedValue({ id: "cm_remote_1", userId: "usr_1" } as never);
    const spyDoNames = vi.spyOn(queries.communityMachine, "getActiveDoNamesForMachine")
      .mockResolvedValue(["do_remote_1"]);
    let sendBotGate: (() => void) | null = null;
    let sendBotResult: { sent: number; unsupported: number } = { sent: 0, unsupported: 0 };
    let sendBotCalls = 0;
    const { durable, getWebSockets, stubGet, storage } = createDO();
    stubGet.mockReturnValue({
      fetch: async () => {
        sendBotCalls += 1;
        if (sendBotGate) {
          await new Promise<void>((resolve) => {
            const prev = sendBotGate;
            sendBotGate = () => {
              prev?.();
              resolve();
            };
          });
        }
        return Response.json(sendBotResult);
      },
    });
    try {
      const sendFrame = (sock: ReturnType<typeof createMockWebSocket>, frame: unknown) =>
        durable.webSocketMessage(sock as unknown as WebSocket, JSON.stringify(frame));
      const mainDesk = mkUserSock("s_main", "desktop");
      const phone = mkUserSock("s_phone", "web");
      getWebSockets.mockReturnValue([mainDesk, phone]);
      const root = await makeEd25519Keypair();
      const fakePakeA = Buffer.alloc(65, 4).toString("base64url");

      // 1. P1-1(a): Concurrent owner_device:request arriving while targetMachineId sendBot is in flight survives rollback.
      let releaseBotFetch!: () => void;
      const inFlightStarted = new Promise<void>((resolve) => {
        stubGet.mockReturnValueOnce({
          fetch: async () => {
            sendBotCalls += 1;
            resolve();
            await new Promise<void>((r) => { releaseBotFetch = r; });
            return Response.json({ sent: 0, unsupported: 0 });
          },
        });
      });
      const challengeP = sendFrame(mainDesk, {
        type: "owner_device:challenge",
        requestId: "rbot_race_1",
        ownerRootPubKey: root.pubKeyB64Url,
        rootKeyId: root.keyId,
        pakeA: fakePakeA,
        targetMachineId: "cm_remote_1",
      });
      await inFlightStarted;
      await sendFrame(phone, {
        type: "owner_device:request",
        requestId: "req_concurrent_1",
        kind: "pair",
        deviceLabel: "Concurrent Phone",
      });
      releaseBotFetch();
      await challengeP;
      expect(JSON.parse(String(mainDesk.send.mock.calls.at(-1)![0]))).toEqual({
        type: "owner_device:status", requestId: "rbot_race_1", status: "machine_offline",
      });
      const afterRace = (await storage.get("owner_pairing_pending_v1")) as Record<string, unknown> | undefined;
      expect(afterRace?.rbot_race_1).toBeUndefined();
      expect(afterRace?.req_concurrent_1).toBeDefined();

      // 2. P1-1(b): Failed deliveries still count toward rate limits (10 hits/min; already 2 hits above -> 8 more then rate_limited).
      sendBotResult = { sent: 0, unsupported: 0 };
      sendBotCalls = 0;
      for (let i = 0; i < 8; i += 1) {
        await sendFrame(mainDesk, {
          type: "owner_device:challenge",
          requestId: `rbot_rl_${i}`,
          ownerRootPubKey: root.pubKeyB64Url,
          rootKeyId: root.keyId,
          pakeA: fakePakeA,
          targetMachineId: "cm_remote_1",
        });
        expect(JSON.parse(String(mainDesk.send.mock.calls.at(-1)![0]))).toEqual({
          type: "owner_device:status", requestId: `rbot_rl_${i}`, status: "machine_offline",
        });
      }
      expect(sendBotCalls).toBe(8);
      await sendFrame(mainDesk, {
        type: "owner_device:challenge",
        requestId: "rbot_rl_blocked",
        ownerRootPubKey: root.pubKeyB64Url,
        rootKeyId: root.keyId,
        pakeA: fakePakeA,
        targetMachineId: "cm_remote_1",
      });
      expect(JSON.parse(String(mainDesk.send.mock.calls.at(-1)![0]))).toEqual({
        type: "owner_device:status", requestId: "rbot_rl_blocked", status: "rate_limited",
      });
      expect(sendBotCalls).toBe(8);

      // 3. P2-4: Post-hibernation settling of machine-initiated renew preserves Main Desktop's hasPendingOwnerPairing flag.
      const now = Date.now();
      const bot = await makeEd25519Keypair();
      const hibDesk = mkUserSock("s_hib_main", "desktop", { hasPendingOwnerPairing: true });
      getWebSockets.mockReturnValue([hibDesk]);
      await storage.put("owner_pairing_pending_v1", {
        rbot_hib_active: {
          requestId: "rbot_hib_active",
          userId: "usr_1",
          requesterSessionId: "s_hib_main",
          machineId: "cm_remote_1",
          expiresAt: now + 60_000,
          stage: "challenged",
        },
        bren_hib_1: {
          requestId: "bren_hib_1",
          userId: "usr_1",
          requesterSessionId: null,
          machineId: "cm_remote_1",
          expiresAt: now + 30_000,
          stage: "requested",
        },
      });
      sendBotResult = { sent: 1, unsupported: 0 };
      await sendFrame(hibDesk, {
        type: "owner_device:approve",
        requestId: "bren_hib_1",
        ownerRootPubKey: root.pubKeyB64Url,
        cert: {
          v: 1,
          ownerUserId: "usr_1",
          deviceKeyId: bot.keyId,
          devicePubKey: bot.pubKeyB64Url,
          deviceLabel: "Linux Server",
          allowedScopes: ["bot:message"],
          issuedAt: now,
          enrolledAt: now,
          maxLifetimeExp: now + 90 * 86_400_000,
          expiresAt: now + 14 * 86_400_000,
          issuerKeyId: root.keyId,
          issuerSig: "S".repeat(86),
        },
      });
      const attAfterRenew = hibDesk.deserializeAttachment() as { hasPendingOwnerPairing?: boolean };
      expect(attAfterRenew.hasPendingOwnerPairing).toBe(true);
      const pendingAfterRenew = (await storage.get("owner_pairing_pending_v1")) as Record<string, unknown> | undefined;
      expect(pendingAfterRenew?.rbot_hib_active).toBeDefined();
      expect(pendingAfterRenew?.bren_hib_1).toBeUndefined();
    } finally {
      spyMachine.mockRestore();
      spyDoNames.mockRestore();
    }
  });

  it("R2 P1-1: commits pending mutations before awaiting sendBot on approve and reject so concurrent requests/submits are never clobbered", async () => {
    const spyMachine = vi.spyOn(queries.communityMachine, "getMachineByIdForUser")
      .mockResolvedValue({ id: "cm_remote_1", userId: "usr_1" } as never);
    const spyDoNames = vi.spyOn(queries.communityMachine, "getActiveDoNamesForMachine")
      .mockResolvedValue(["do_remote_1"]);
    const { durable, getWebSockets, stubGet, storage } = createDO();
    try {
      const sendFrame = (sock: ReturnType<typeof createMockWebSocket>, frame: unknown) =>
        durable.webSocketMessage(sock as unknown as WebSocket, JSON.stringify(frame));
      const mainDesk = mkUserSock("s_main_r2", "desktop", { hasPendingOwnerPairing: true });
      const phone = mkUserSock("s_phone_r2", "web");
      getWebSockets.mockReturnValue([mainDesk, phone]);
      const root = await makeEd25519Keypair();
      const bot = await makeEd25519Keypair();
      const fakePakeB = Buffer.alloc(65, 5).toString("base64url");
      const fakeTag = Buffer.alloc(32, 6).toString("base64url");
      const now = Date.now();
      const botCert = {
        v: 1 as const,
        ownerUserId: "usr_1",
        deviceKeyId: bot.keyId,
        devicePubKey: bot.pubKeyB64Url,
        deviceLabel: "Linux Server",
        allowedScopes: ["bot:message"] as ["bot:message"],
        issuedAt: now,
        enrolledAt: now,
        maxLifetimeExp: now + 90 * 86_400_000,
        expiresAt: now + 14 * 86_400_000,
        issuerKeyId: root.keyId,
        issuerSig: "S".repeat(86),
      };

      // (a) Approve in flight: concurrent owner_device:request + owner:bot_cert_submit MUST survive.
      await storage.put("owner_pairing_pending_v1", {
        rbot_app_1: {
          requestId: "rbot_app_1", userId: "usr_1", requesterSessionId: "s_main_r2",
          machineId: "cm_remote_1", expiresAt: now + 60_000, stage: "challenged",
        },
        rbot_other_1: {
          requestId: "rbot_other_1", userId: "usr_1", requesterSessionId: "s_main_r2",
          machineId: "cm_remote_1", expiresAt: now + 60_000, stage: "challenged", attempts: 0,
        },
      });
      let releaseApprove!: () => void;
      const approveInFlight = new Promise<void>((resolve) => {
        stubGet.mockReturnValueOnce({
          fetch: async () => {
            resolve();
            await new Promise<void>((r) => { releaseApprove = r; });
            return Response.json({ sent: 1, unsupported: 0 });
          },
        });
      });
      const approveP = sendFrame(mainDesk, {
        type: "owner_device:approve", requestId: "rbot_app_1",
        ownerRootPubKey: root.pubKeyB64Url, cert: botCert, confirmA: fakeTag,
      });
      await approveInFlight;
      // Pending entry for rbot_app_1 was ALREADY deleted before sendBot ran.
      const midApprove = (await storage.get("owner_pairing_pending_v1")) as Record<string, unknown> | undefined;
      expect(midApprove?.rbot_app_1).toBeUndefined();
      // Concurrent request & machine submit arrive while sendBot is in flight.
      await sendFrame(phone, {
        type: "owner_device:request", requestId: "req_during_approve", kind: "pair", deviceLabel: "Phone",
      });
      const subRes = await durable.fetch(new Request(`http://internal${MACHINE_BOT_CERT_INGEST_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_1",
          [AUTH_MACHINE_ID_HEADER]: "cm_remote_1",
        },
        body: JSON.stringify({
          type: "owner:bot_cert_submit", requestId: "rbot_other_1",
          devicePubKey: bot.pubKeyB64Url, deviceKeyId: bot.keyId, deviceLabel: "Linux Server",
          pakeB: fakePakeB, confirmB: fakeTag,
        }),
      }));
      expect(await subRes.json()).toEqual({ ok: true, status: "forwarded" });
      releaseApprove();
      await approveP;
      const afterApprove = (await storage.get("owner_pairing_pending_v1")) as
        Record<string, { attempts?: number }> | undefined;
      expect(afterApprove?.rbot_app_1).toBeUndefined();
      expect(afterApprove?.req_during_approve).toBeDefined();
      expect(afterApprove?.rbot_other_1?.attempts).toBe(1);

      // (b) Non-terminal wrong_code reject with dirty expired entry: savePending commits BEFORE sendBot so
      // a concurrent submit arriving while sendBot is in flight does NOT get its attempt counter clobbered.
      await storage.put("owner_pairing_pending_v1", {
        rbot_wc_1: {
          requestId: "rbot_wc_1", userId: "usr_1", requesterSessionId: "s_main_r2",
          machineId: "cm_remote_1", expiresAt: now + 60_000, stage: "challenged", attempts: 1,
        },
        rbot_expired_1: {
          requestId: "rbot_expired_1", userId: "usr_1", requesterSessionId: "s_main_r2",
          machineId: "cm_remote_1", expiresAt: now - 1_000, stage: "challenged",
        },
      });
      let releaseWrongCode!: () => void;
      const wrongCodeInFlight = new Promise<void>((resolve) => {
        stubGet.mockReturnValueOnce({
          fetch: async () => {
            resolve();
            await new Promise<void>((r) => { releaseWrongCode = r; });
            return Response.json({ sent: 1, unsupported: 0 });
          },
        });
      });
      const wrongCodeP = sendFrame(mainDesk, {
        type: "owner_device:reject", requestId: "rbot_wc_1", reason: "wrong_code", attemptsLeft: 2,
      });
      await wrongCodeInFlight;
      const sub2Res = await durable.fetch(new Request(`http://internal${MACHINE_BOT_CERT_INGEST_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-alook-owner-user-id": "usr_1",
          [AUTH_MACHINE_ID_HEADER]: "cm_remote_1",
        },
        body: JSON.stringify({
          type: "owner:bot_cert_submit", requestId: "rbot_wc_1",
          devicePubKey: bot.pubKeyB64Url, deviceKeyId: bot.keyId, deviceLabel: "Linux Server",
          pakeB: fakePakeB, confirmB: fakeTag,
        }),
      }));
      expect(await sub2Res.json()).toEqual({ ok: true, status: "forwarded" });
      releaseWrongCode();
      await wrongCodeP;
      const afterWrongCode = (await storage.get("owner_pairing_pending_v1")) as
        Record<string, { attempts?: number }> | undefined;
      expect(afterWrongCode?.rbot_expired_1).toBeUndefined();
      expect(afterWrongCode?.rbot_wc_1?.attempts).toBe(2);

      // (c) Terminal reject in flight: concurrent request survives without being clobbered.
      let releaseTermRej!: () => void;
      const termRejInFlight = new Promise<void>((resolve) => {
        stubGet.mockReturnValueOnce({
          fetch: async () => {
            resolve();
            await new Promise<void>((r) => { releaseTermRej = r; });
            return Response.json({ sent: 1, unsupported: 0 });
          },
        });
      });
      const termRejP = sendFrame(mainDesk, {
        type: "owner_device:reject", requestId: "rbot_wc_1", reason: "cancelled",
      });
      await termRejInFlight;
      await sendFrame(phone, {
        type: "owner_device:request", requestId: "req_during_reject", kind: "pair", deviceLabel: "Phone 2",
      });
      releaseTermRej();
      await termRejP;
      const afterTermRej = (await storage.get("owner_pairing_pending_v1")) as Record<string, unknown> | undefined;
      expect(afterTermRej?.rbot_wc_1).toBeUndefined();
      expect(afterTermRej?.req_during_reject).toBeDefined();
    } finally {
      spyMachine.mockRestore();
      spyDoNames.mockRestore();
    }
  });
});
