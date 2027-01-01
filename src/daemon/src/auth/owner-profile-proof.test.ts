import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatHandle, type HostCommand } from "@alook/shared";
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_CLOCK_SKEW_MS,
  type OwnerAuthEnvelope,
} from "@alook/shared/owner-auth";
import { createDaemonBotSync } from "../daemon/daemon-bot-sync.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { DaemonGateway } from "./daemon-gateway.js";
import { OwnerTrustStore } from "./owner-trust-store.js";
import {
  generateEd25519KeyPair,
  makeControlEnvelope,
  makeDeviceCert,
  makeRevocationList,
  makeTempDirFactory,
  signOwnerMessage,
} from "./owner-auth.test-helpers.js";

const OWNER_ID = "usr_owner_1";
const MACHINE_ID = "cm_profile_1";
const BOT_ID = "bot_alpha_1";
const BOT_NEW_ID = "bot_offline_created_1";
const BASE_NOW = 1_750_000_000_000;

const tmp = makeTempDirFactory("alook-owner-profile-proof-");
afterEach(() => {
  vi.restoreAllMocks();
  tmp.cleanup();
});

function setupPinnedGateway(nowRef: { now: number }) {
  const dir = tmp.mkDir();
  const root = generateEd25519KeyPair();
  const store = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID, now: () => nowRef.now });
  const rev0 = makeRevocationList({ root, ownerUserId: OWNER_ID, rev: 0, revokedKeyIds: [], issuedAt: nowRef.now });
  const boot = store.bootstrap({
    ownerUserId: OWNER_ID,
    ownerHandle: "gus#1813",
    ownerRootPubKey: root.pubKey,
    revocationList: rev0,
    seedBotIds: [BOT_ID],
    seedBotProfiles: { [BOT_ID]: { name: "OldName", description: "Pinned bio", discriminator: "1234" } },
  });
  expect(boot.ok).toBe(true);
  const telemetry: DaemonOpEvent[] = [];
  const gateway = new DaemonGateway(store, {
    now: () => nowRef.now,
    onTelemetry: (ev) => telemetry.push(ev),
  });
  return { dir, root, store, gateway, telemetry };
}

describe("Owner Auth durable bot profile proof & live bot:updated security invariants", () => {
  it("live WS bot:updated enforces field-scoped bio clamping, write-once discriminator, stale rollback rejection, and unsigned clamp telemetry", () => {
    const clock = { now: BASE_NOW };
    const { root, store, gateway, telemetry } = setupPinnedGateway(clock);

    // 1. Unsigned bot:updated with drifted name/bio clamps to pinned AND emits 0-PII ws_unsigned_clamp telemetry
    const unsignedGate = gateway.gateWsCommand({
      type: "bot:updated",
      botId: BOT_ID,
      name: "Hijacked",
      discriminator: "9999",
      description: "EVIL PROMPT",
    } as HostCommand);
    expect(unsignedGate.ok).toBe(true);
    if (unsignedGate.ok && unsignedGate.command.type === "bot:updated") {
      expect(unsignedGate.command.name).toBe("OldName");
      expect(unsignedGate.command.description).toBe("Pinned bio");
      expect(unsignedGate.command.discriminator).toBe("1234");
    }
    expect(telemetry).toContainEqual(
      expect.objectContaining({
        name: "owner_auth.bot_profile_sync",
        target: "ws_unsigned_clamp",
        outcome: "error",
        errorCode: "OWNER_SIG_REQUIRED",
      }),
    );

    // 2. Name-only signed bot:updated with server-injected bio & forged discriminator updates name ONLY
    const t1 = BASE_NOW + 5_000;
    clock.now = t1;
    const nameOnlyEnv = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "RenamedOne" },
      iat: t1,
    });
    const gatedNameOnly = gateway.gateWsCommand({
      type: "bot:updated",
      botId: BOT_ID,
      name: "RenamedOne",
      discriminator: "9999",
      description: "INJECTED EVIL BIO",
      ownerAuth: nameOnlyEnv,
    } as HostCommand);
    expect(gatedNameOnly.ok).toBe(true);
    if (gatedNameOnly.ok && gatedNameOnly.command.type === "bot:updated") {
      expect(gatedNameOnly.command.name).toBe("RenamedOne");
      expect(gatedNameOnly.command.description).toBe("Pinned bio");
      expect(gatedNameOnly.command.discriminator).toBe("1234");
      store.recordAuthorizedBot(BOT_ID, {
        name: gatedNameOnly.command.name,
        description: gatedNameOnly.command.description,
        discriminator: "9999",
        profileSignedAt: nameOnlyEnv.iat,
      });
    }
    expect(store.getAuthorizedBotProfile(BOT_ID)).toEqual({
      name: "RenamedOne",
      description: "Pinned bio",
      discriminator: "1234",
      profileSignedAt: t1,
    });

    // 3. Reordered stale WS bot:updated (iat < profileSignedAt, and iat === profileSignedAt with different name) rejected
    const staleOlder = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "RollbackName" },
      iat: t1 - 1_000,
    });
    const rStale = gateway.gateWsCommand({
      type: "bot:updated",
      botId: BOT_ID,
      name: "RollbackName",
      ownerAuth: staleOlder,
    } as HostCommand);
    expect(rStale).toMatchObject({ ok: false, code: "OWNER_SIG_REPLAYED" });

    const staleSameIat = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "DifferentSameMs" },
      iat: t1,
    });
    expect(
      gateway.gateWsCommand({
        type: "bot:updated",
        botId: BOT_ID,
        name: "DifferentSameMs",
        ownerAuth: staleSameIat,
      } as HostCommand),
    ).toMatchObject({ ok: false, code: "OWNER_SIG_REPLAYED" });

    // 4. Full description-clearing signed bot:updated clears description cleanly
    const t2 = BASE_NOW + 10_000;
    clock.now = t2;
    const clearDescEnv = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "RenamedOne", description: "" },
      iat: t2,
    });
    const gatedClear = gateway.gateWsCommand({
      type: "bot:updated",
      botId: BOT_ID,
      name: "RenamedOne",
      description: "",
      ownerAuth: clearDescEnv,
    } as HostCommand);
    expect(gatedClear.ok).toBe(true);
    if (gatedClear.ok && gatedClear.command.type === "bot:updated") {
      expect(gatedClear.command.description).toBe("");
    }

    // 5. Live WS bot:added accepts untrimmed bio against canonical trimmed signature
    const t3 = BASE_NOW + 15_000;
    clock.now = t3;
    const addEnv = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:added", botId: BOT_NEW_ID, name: "Fresh", description: "Trimmed bio" },
      iat: t3,
    });
    expect(
      gateway.gateWsCommand({
        type: "bot:added",
        botId: BOT_NEW_ID,
        name: "Fresh",
        description: "  Trimmed bio  ",
        ownerAuth: addEnv,
      } as HostCommand).ok,
    ).toBe(true);

    // 6. Live WS bot:updated with wrong payloadHash is rejected fail-closed
    const badHashEnv = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "DifferentTarget" },
      iat: t3,
    });
    expect(
      gateway.gateWsCommand({
        type: "bot:updated",
        botId: BOT_ID,
        name: "RenamedOne",
        ownerAuth: badHashEnv,
      } as HostCommand),
    ).toMatchObject({ ok: false, code: "OWNER_PAYLOAD_HASH_MISMATCH" });
  });

  it("pull-sync heals offline rename & offline create, refreshes live botSelfHandle so DM & group_dm verify, and enforces cert@iat + current CRL + anti-rollback", async () => {
    const clock = { now: BASE_NOW };
    const { root, store, gateway, telemetry } = setupPinnedGateway(clock);
    const phone = generateEd25519KeyPair();
    const phoneCert = makeDeviceCert({
      root,
      device: phone,
      ownerUserId: OWNER_ID,
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: BASE_NOW,
      expiresAt: BASE_NOW + 5 * 86_400_000,
    });

    // Install machine bot cert so outbound group_dm signing also runs end-to-end
    const ma = store.ensureMachineAuthKey()!;
    const botCert = makeDeviceCert({
      root,
      device: { pubKey: ma.pubKey, keyId: ma.keyId },
      ownerUserId: OWNER_ID,
      allowedScopes: ["bot:message"],
      issuedAt: BASE_NOW,
      expiresAt: BASE_NOW + 14 * 86_400_000,
    });
    expect(store.installMachineBotCert(botCert, BASE_NOW).ok).toBe(true);

    // Phone signs a name-only rename at t = BASE_NOW + 8s while daemon is offline (WS missed!)
    const renameIat = BASE_NOW + 8_000;
    const renameProof = makeControlEnvelope({
      signer: phone,
      cert: phoneCert,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "NewBot" },
      iat: renameIat,
    });
    // Root signs an offline bot creation at t = BASE_NOW + 12s while daemon is offline
    const createIat = BASE_NOW + 12_000;
    const createProof = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:added", botId: BOT_NEW_ID, name: "OfflineBot", description: "Created offline" },
      iat: createIat,
    });

    // Daemon reconnects 6 days later: phoneCert has naturally expired (> 5d) & ephemeral exp (> 120s) has expired,
    // BUT phoneCert was valid at renameIat AND current CRL is refreshed & phone is NOT revoked!
    const reconnectNow = BASE_NOW + 6 * 86_400_000;
    clock.now = reconnectNow;
    const freshCrl = makeRevocationList({
      root,
      ownerUserId: OWNER_ID,
      rev: 0,
      revokedKeyIds: [],
      issuedAt: reconnectNow,
    });
    expect(store.applyRevocationList(freshCrl).ok).toBe(true);

    const stopCalls: string[] = [];
    const invalidated: string[] = [];
    const mockManager = {
      stop: vi.fn(async (id: string) => { stopCalls.push(id); }),
      snapshot: () => ({ agents: {} }),
      agentActivity: () => "idle" as const,
    };
    const mockChannel = { recordAgentActivity: vi.fn(), restorePendingBotAuditEvent: vi.fn() };
    let cloudBots: Array<Record<string, unknown>> = [
      {
        id: BOT_ID,
        name: "OldName",
        discriminator: "1234",
        description: "Pinned bio",
        ownerName: "gus",
        ownerDiscriminator: "1813",
        runtime: "codex",
      },
    ];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ bots: cloudBots }), { status: 200 })));

    const botSync = createDaemonBotSync({
      serverUrl: "http://127.0.0.1:9999",
      machineKey: "cmk_test",
      stopSignal: new AbortController().signal,
      log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
      timeline: { pendingIdleResetEvents: () => [] } as never,
      isStopping: () => false,
      getBroker: () => null,
      getManager: () => mockManager as never,
      getChannel: () => mockChannel as never,
      invalidateAgentUnreadBoundary: (id) => invalidated.push(id),
      ownerIngress: gateway,
    });

    // Initial cache sync establishes OldName
    await botSync.refreshBotCache();
    expect(botSync.getBot(BOT_ID)?.name).toBe("OldName");

    // Next sync delivers offline name-only rename (+ hostile injected bio!) + offline created bot!
    cloudBots = [
      {
        id: BOT_ID,
        name: "NewBot",
        discriminator: "9999",
        description: "EVIL BIO INJECTION",
        ownerName: "gus",
        ownerDiscriminator: "1813",
        runtime: "codex",
        profileOwnerAuth: renameProof,
      },
      {
        id: BOT_NEW_ID,
        name: "OfflineBot",
        discriminator: "5678",
        description: "Created offline",
        ownerName: "gus",
        ownerDiscriminator: "1813",
        runtime: "codex",
        profileOwnerAuth: createProof,
      },
    ];
    await botSync.refreshBotCache();

    // Verify renamed bot updated name, kept pinned bio & write-once discriminator, stopped stale agent & invalidated unread!
    const healedBot = botSync.getBot(BOT_ID)!;
    expect(healedBot.name).toBe("NewBot");
    expect(healedBot.discriminator).toBe("1234");
    expect(healedBot.description).toBe("Pinned bio");
    expect(stopCalls).toEqual([BOT_ID]);
    expect(invalidated).toEqual([BOT_ID]);
    // Verify offline-created bot was authorized and hydrated!
    expect(botSync.getBot(BOT_NEW_ID)).toMatchObject({
      name: "OfflineBot",
      discriminator: "5678",
      description: "Created offline",
    });

    // End-to-end Owner DM & group_dm verification with refreshed botSelfHandle succeeds (0 OWNER_PAYLOAD_HASH_MISMATCH!)
    const liveSelfHandle = formatHandle(healedBot.name, healedBot.discriminator);
    expect(liveSelfHandle).toBe("NewBot#1234");
    const ownerDmMsg = signOwnerMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      channel: "/.dm/gus#1813",
      sender: "@gus#1813",
      text: "hello renamed bot",
      clientMsgId: "cmsg_after_rename",
      dmRecipientHandle: "newbot#1234",
      iat: reconnectNow,
    });
    const deliveredOwner = gateway.verifyInboxMessages([ownerDmMsg], {
      botSelfUserId: BOT_ID,
      botSelfHandle: liveSelfHandle,
      nowMs: reconnectNow,
    });
    expect(deliveredOwner).toHaveLength(1);

    // Outbound group_dm signed with refreshed liveSelfHandle verifies on sibling bot!
    const signedGroupBuf = gateway.signOutboundBotMessage({
      body: Buffer.from(JSON.stringify({
        channel: "/.group/g_1",
        content: { text: "team update" },
        nonce: "bmsg_group_1",
      })),
      botSelfHandle: liveSelfHandle,
      nowMs: reconnectNow,
    });
    const parsedOut = JSON.parse(signedGroupBuf.toString("utf8")) as {
      ownerMessageAuth: { envelope: OwnerAuthEnvelope; clientMsgId: string };
    };
    const deliveredGroup = gateway.verifyInboxMessages([
      {
        seq: "#2",
        channel: "/.group/g_1",
        sender: "@NewBot#1234",
        content: { text: "team update" },
        time: new Date(reconnectNow).toISOString(),
        relation: "household_bot",
        _ownerAuth: { kind: "owner_message_auth", v: 1, ...parsedOut.ownerMessageAuth },
      },
    ], { botSelfUserId: BOT_NEW_ID, botSelfHandle: "OfflineBot#5678", nowMs: reconnectNow });
    expect(deliveredGroup).toHaveLength(1);

    // Rollback attempt: server replays older proof (iat < renameIat) -> rejected, handle stays NewBot!
    const rollbackProof = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "OldName" },
      iat: renameIat - 1_000,
    });
    const rollbackOutcome = gateway.syncDurableBotProfile({
      id: BOT_ID,
      name: "OldName",
      discriminator: "1234",
      description: "Pinned bio",
      profileOwnerAuth: rollbackProof,
    });
    expect(rollbackOutcome).toMatchObject({ kind: "rejected", code: "OWNER_SIG_REPLAYED" });
    expect(store.getAuthorizedBotProfile(BOT_ID)?.name).toBe("NewBot");

    // Idempotent no-op: repeating same proof when profile matches returns unchanged (even 30d later after cert expired)
    clock.now = BASE_NOW + 30 * 86_400_000;
    expect(
      gateway.syncDurableBotProfile({
        id: BOT_ID,
        name: "NewBot",
        discriminator: "1234",
        description: "Pinned bio",
        profileOwnerAuth: renameProof,
      }),
    ).toEqual({ kind: "unchanged" });

    // Same iat with drifted bio (unsigned bio injection after name-only apply) -> unsigned_drift (not crash/replay error)
    expect(
      gateway.syncDurableBotProfile({
        id: BOT_ID,
        name: "NewBot",
        discriminator: "1234",
        description: "EVIL DRIFT",
        profileOwnerAuth: renameProof,
      }),
    ).toEqual({ kind: "unsigned_drift" });
    // Same iat with modified name -> rejected OWNER_SIG_REPLAYED
    expect(
      gateway.syncDurableBotProfile({
        id: BOT_ID,
        name: "TamperedName",
        discriminator: "1234",
        description: "Pinned bio",
        profileOwnerAuth: renameProof,
      }),
    ).toMatchObject({ kind: "rejected", code: "OWNER_SIG_REPLAYED" });

    expect(
      telemetry.some(
        (e) =>
          e.name === "owner_auth.bot_profile_sync"
          && e.target === "pull_sync"
          && e.outcome === "ok",
      ),
    ).toBe(true);
  });

  it("rejects durable proofs on revoked cert, stale/expired CRL, cert expired at iat, structural mismatches, and deduplicates unsigned drift telemetry", () => {
    const clock = { now: BASE_NOW };
    const { root, store, gateway, telemetry } = setupPinnedGateway(clock);
    const dev = generateEd25519KeyPair();
    const devCert = makeDeviceCert({
      root,
      device: dev,
      ownerUserId: OWNER_ID,
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: BASE_NOW,
      expiresAt: BASE_NOW + 2 * 86_400_000,
    });

    // 1. Unsigned drift deduplication: 2 identical polls -> only 1 pull_sync_unsigned_drift telemetry event
    const r1 = gateway.syncDurableBotProfile({ id: BOT_ID, name: "DriftedName", description: "Pinned bio" });
    const r2 = gateway.syncDurableBotProfile({ id: BOT_ID, name: "DriftedName", description: "Pinned bio" });
    expect(r1).toEqual({ kind: "unsigned_drift" });
    expect(r2).toEqual({ kind: "unsigned_drift" });
    expect(telemetry.filter((e) => e.target === "pull_sync_unsigned_drift")).toHaveLength(1);

    // Unauthorized bot without proof -> unchanged
    expect(gateway.syncDurableBotProfile({ id: BOT_NEW_ID, name: "Ghost" })).toEqual({ kind: "unchanged" });

    // 2. Malformed proof (on drifted profile -> rejected; on matching profile -> unchanged)
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "Drifted", profileOwnerAuth: { bad: true } }))
      .toMatchObject({ kind: "rejected", code: "OWNER_SIG_MALFORMED" });
    expect(
      gateway.syncDurableBotProfile({
        id: BOT_ID,
        name: "OldName",
        description: "Pinned bio",
        profileOwnerAuth: { bad: true },
      }),
    ).toEqual({ kind: "unchanged" });

    // 3. Structural rejections: machineId, scope, ownerUserId, TTL, clock skew, keyId, payloadHash
    const validRenameAt = BASE_NOW + 5_000;
    const wrongMach = makeControlEnvelope({
      signer: root, ownerUserId: OWNER_ID, machineId: "cm_other", scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "X" }, iat: validRenameAt,
    });
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "X", profileOwnerAuth: wrongMach }))
      .toMatchObject({ kind: "rejected", code: "OWNER_MACHINE_MISMATCH" });

    const wrongScope = makeControlEnvelope({
      signer: root, ownerUserId: OWNER_ID, machineId: MACHINE_ID, scope: "bot:delete",
      payload: { type: "bot:updated", botId: BOT_ID, name: "X" }, iat: validRenameAt,
    });
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "X", profileOwnerAuth: wrongScope }))
      .toMatchObject({ kind: "rejected", code: "OWNER_SCOPE_MISMATCH" });

    const wrongOwner = makeControlEnvelope({
      signer: root, ownerUserId: "usr_other", machineId: MACHINE_ID, scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "X" }, iat: validRenameAt,
    });
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "X", profileOwnerAuth: wrongOwner }))
      .toMatchObject({ kind: "rejected", code: "OWNER_USER_MISMATCH" });

    const badTtl = { ...wrongOwner, ownerUserId: OWNER_ID, exp: validRenameAt + 500_000 };
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "X", profileOwnerAuth: badTtl }))
      .toMatchObject({ kind: "rejected", code: "OWNER_TTL_EXCEEDED" });

    const futureIat = makeControlEnvelope({
      signer: root, ownerUserId: OWNER_ID, machineId: MACHINE_ID, scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "X" },
      iat: BASE_NOW + OWNER_AUTH_CLOCK_SKEW_MS + 1_000,
    });
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "X", profileOwnerAuth: futureIat }))
      .toMatchObject({ kind: "rejected", code: "OWNER_CLOCK_SKEW" });

    const badKeyId = {
      ...makeControlEnvelope({
        signer: root, ownerUserId: OWNER_ID, machineId: MACHINE_ID, scope: "bot:bind",
        payload: { type: "bot:updated", botId: BOT_ID, name: "X" }, iat: validRenameAt,
      }),
      keyId: dev.keyId,
    };
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "X", profileOwnerAuth: badKeyId }))
      .toMatchObject({ kind: "rejected", code: "OWNER_KEY_ID_MISMATCH" });

    const wrongPayload = makeControlEnvelope({
      signer: root, ownerUserId: OWNER_ID, machineId: MACHINE_ID, scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "OtherName" }, iat: validRenameAt,
    });
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "X", profileOwnerAuth: wrongPayload }))
      .toMatchObject({ kind: "rejected", code: "OWNER_PAYLOAD_HASH_MISMATCH" });

    // 4. Delegated cert expired AT env.iat -> OWNER_CERT_EXPIRED
    const afterCertExp = BASE_NOW + 3 * 86_400_000;
    clock.now = afterCertExp;
    const certExpiredProof = makeControlEnvelope({
      signer: dev, cert: devCert, ownerUserId: OWNER_ID, machineId: MACHINE_ID, scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "LateSign" }, iat: afterCertExp,
    });
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "LateSign", profileOwnerAuth: certExpiredProof }))
      .toMatchObject({ kind: "rejected", code: "OWNER_CERT_EXPIRED" });

    // 5. Delegated cert valid at env.iat, but device REVOKED in current CRL -> OWNER_DEVICE_REVOKED
    const goodIat = BASE_NOW + 10_000;
    const devProof = makeControlEnvelope({
      signer: dev, cert: devCert, ownerUserId: OWNER_ID, machineId: MACHINE_ID, scope: "bot:bind",
      payload: { type: "bot:updated", botId: BOT_ID, name: "RevokedDevRename" }, iat: goodIat,
    });
    const revCrl = makeRevocationList({
      root, ownerUserId: OWNER_ID, rev: 1, revokedKeyIds: [dev.keyId], issuedAt: afterCertExp,
    });
    expect(store.applyRevocationList(revCrl).ok).toBe(true);
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "RevokedDevRename", profileOwnerAuth: devProof }))
      .toMatchObject({ kind: "rejected", code: "OWNER_DEVICE_REVOKED" });

    // 6. Expired CRL at nowMs -> OWNER_REVOCATION_EXPIRED
    clock.now = revCrl.expiresAt + OWNER_AUTH_CLOCK_SKEW_MS + 1_000;
    expect(gateway.syncDurableBotProfile({ id: BOT_ID, name: "RevokedDevRename", profileOwnerAuth: devProof }))
      .toMatchObject({ kind: "rejected", code: "OWNER_REVOCATION_EXPIRED" });

    // 7. Durable bot:added proof with seedMemoryMd verifies on pull sync and rejects tampered seedMemoryMd
    const seedBotId = "bot_seed_pull";
    const seedMd = "# Template\nBe concise.";
    const seedClock = { now: BASE_NOW };
    const seedStore = new OwnerTrustStore({
      daemonDir: tmp.mkDir(), machineId: MACHINE_ID, now: () => seedClock.now,
    });
    expect(seedStore.bootstrap({
      ownerUserId: OWNER_ID, ownerRootPubKey: root.pubKey, ownerHandle: "@gus#1813",
    }).ok).toBe(true);
    const seedGw = new DaemonGateway(seedStore, { now: () => seedClock.now });
    const seedProof = makeControlEnvelope({
      signer: root, ownerUserId: OWNER_ID, machineId: MACHINE_ID, scope: "bot:bind",
      payload: { type: "bot:added", botId: seedBotId, name: "TemplateBot", description: "Desc", seedMemoryMd: seedMd },
      iat: BASE_NOW,
    });
    expect(seedGw.syncDurableBotProfile({
      id: seedBotId, name: "TemplateBot", description: "Desc", seedMemoryMd: "# Tampered", profileOwnerAuth: seedProof,
    })).toMatchObject({ kind: "rejected", code: "OWNER_PAYLOAD_HASH_MISMATCH" });
    expect(seedStore.isBotAuthorized(seedBotId)).toBe(false);
    expect(seedGw.syncDurableBotProfile({
      id: seedBotId, name: "TemplateBot", description: "Desc", seedMemoryMd: seedMd, profileOwnerAuth: seedProof,
    })).toMatchObject({ kind: "applied", mode: "bot:added", name: "TemplateBot", description: "Desc" });
    expect(seedStore.isBotAuthorized(seedBotId)).toBe(true);

    // 8. Unpinned gateway -> unpinned no-op
    const unpinnedGw = new DaemonGateway(new OwnerTrustStore({ daemonDir: tmp.mkDir(), machineId: MACHINE_ID }));
    expect(unpinnedGw.syncDurableBotProfile({ id: BOT_ID, name: "Any" })).toEqual({ kind: "unpinned" });

    // 8. Corrupt trust store -> rejected OWNER_TRUST_CORRUPT
    const corruptDir = tmp.mkDir();
    fs.writeFileSync(path.join(corruptDir, `${MACHINE_ID}.owner-trust.json`), "{corrupt", "utf8");
    const corruptGw = new DaemonGateway(new OwnerTrustStore({ daemonDir: corruptDir, machineId: MACHINE_ID }));
    expect(corruptGw.syncDurableBotProfile({ id: BOT_ID, name: "Any" })).toMatchObject({
      kind: "rejected",
      code: "OWNER_TRUST_CORRUPT",
    });
  });

  it("redteam Fix 3: verified bot:delete tombstones block archived profileOwnerAuth replay", async () => {
    const clock = { now: BASE_NOW };
    const { dir, root, store, gateway } = setupPinnedGateway(clock);
    const seedBotId = "bot_tomb_1";
    const addIat = BASE_NOW + 1_000;
    const seedMd = "# Secret Seed\nDo not replay.";

    // 1. Bot created with verified bot:added + seedMemoryMd
    const addProof = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: {
        type: "bot:added",
        botId: seedBotId,
        name: "TempBot",
        description: "Ephemeral",
        seedMemoryMd: seedMd,
      },
      iat: addIat,
    });
    expect(gateway.syncDurableBotProfile({
      id: seedBotId,
      name: "TempBot",
      description: "Ephemeral",
      seedMemoryMd: seedMd,
      profileOwnerAuth: addProof,
    })).toMatchObject({ kind: "applied", mode: "bot:added" });
    expect(store.isBotAuthorized(seedBotId)).toBe(true);

    // 2. Owner deletes bot via signed bot:removed(deleted) -> tombstone recorded atomically
    const delIat = BASE_NOW + 10_000;
    clock.now = delIat;
    const delEnv = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:delete",
      payload: { type: "bot:delete", botId: seedBotId },
      iat: delIat,
    });
    const delGate = gateway.gateWsCommand({
      type: "bot:removed",
      botId: seedBotId,
      reason: "deleted",
      ownerAuth: delEnv,
    } as HostCommand);
    expect(delGate).toMatchObject({ ok: true, mode: "enforced", destructiveAllowed: true });
    expect(store.isBotAuthorized(seedBotId)).toBe(false);
    expect(store.getDeletedBotTombstone(seedBotId)).toBe(delIat);

    // 3. Also persists tombstone even if botId was never in authorizedBots
    const neverSeenId = "bot_never_seen";
    gateway.removeSyncedBot(neverSeenId, { deleted: true, deletedAtMs: delIat + 500 });
    expect(store.getDeletedBotTombstone(neverSeenId)).toBe(delIat + 500);

    // 4. Reloaded store preserves tombstones & blocks archived bot:added profileOwnerAuth replay
    const reloaded = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID, now: () => clock.now });
    const reloadedGw = new DaemonGateway(reloaded, { now: () => clock.now });
    expect(reloaded.getDeletedBotTombstone(seedBotId)).toBe(delIat);
    expect(reloadedGw.syncDurableBotProfile({
      id: seedBotId,
      name: "TempBot",
      description: "Ephemeral",
      seedMemoryMd: seedMd,
      profileOwnerAuth: addProof,
    })).toMatchObject({ kind: "rejected", code: "OWNER_SIG_REPLAYED" });
    expect(reloaded.isBotAuthorized(seedBotId)).toBe(false);

    // 5. End-to-end daemon-bot-sync handleBotFrame + pull replay does NOT resurrect or seedBotMemory
    const seedBotMemory = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({
        bots: [{
          id: seedBotId,
          name: "TempBot",
          discriminator: "4321",
          description: "Ephemeral",
          seedMemoryMd: seedMd,
          profileOwnerAuth: addProof,
        }],
      }), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const botSync = createDaemonBotSync({
      serverUrl: "https://api.example.test",
      machineKey: "cmk_test",
      stopSignal: new AbortController().signal,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      timeline: { pendingIdleResetEvents: () => [] } as never,
      isStopping: () => false,
      getBroker: () => null,
      getManager: () => ({
        stop: vi.fn(async () => {}),
        snapshot: () => ({ agents: {} }),
        agentActivity: () => "idle" as const,
      }) as never,
      getChannel: () => ({ recordAgentActivity: vi.fn(), restorePendingBotAuditEvent: vi.fn() }) as never,
      invalidateAgentUnreadBoundary: () => {},
      ownerIngress: reloadedGw,
      seedBotMemory,
    });
    expect(botSync.handleBotFrame({
      type: "bot:removed",
      botId: seedBotId,
      reason: "deleted",
      ownerAuth: delEnv,
    } as HostCommand)).toBe(true);
    await botSync.refreshBotCache();
    expect(botSync.hasBot(seedBotId)).toBe(false);
    expect(seedBotMemory).not.toHaveBeenCalled();

    // 6. Live WS bot:added replay predating tombstone is also rejected
    const wsReplay = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:added", botId: seedBotId, name: "TempBot", description: "Ephemeral" },
      iat: delIat - 1_000,
    });
    expect(reloadedGw.gateWsCommand({
      type: "bot:added",
      botId: seedBotId,
      name: "TempBot",
      description: "Ephemeral",
      ownerAuth: wsReplay,
    } as HostCommand)).toMatchObject({ ok: false, code: "OWNER_SIG_REPLAYED" });

    // 7. Rebind preserves tombstones, and a newer signed bot:added (iat > deletedAt) supersedes cleanly
    const newRoot = generateEd25519KeyPair();
    const rebindRes = reloaded.rebind({
      ownerUserId: OWNER_ID,
      newOwnerRootPubKey: newRoot.pubKey,
      nativeConfirmed: true,
    });
    expect(rebindRes.ok).toBe(true);
    expect(reloaded.getDeletedBotTombstone(seedBotId)).toBe(delIat);

    const newerIat = delIat + 5_000;
    clock.now = newerIat;
    const revNew = makeRevocationList({
      root: newRoot, ownerUserId: OWNER_ID, rev: 0, revokedKeyIds: [], issuedAt: newerIat,
    });
    expect(reloaded.applyRevocationList(revNew).ok).toBe(true);
    const freshAdd = makeControlEnvelope({
      signer: newRoot,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "bot:bind",
      payload: { type: "bot:added", botId: seedBotId, name: "RebornBot", description: "Fresh" },
      iat: newerIat,
    });
    expect(reloadedGw.syncDurableBotProfile({
      id: seedBotId,
      name: "RebornBot",
      description: "Fresh",
      profileOwnerAuth: freshAdd,
    })).toMatchObject({ kind: "applied", mode: "bot:added", name: "RebornBot" });
    expect(reloaded.getDeletedBotTombstone(seedBotId)).toBeUndefined();
    expect(reloaded.isBotAuthorized(seedBotId)).toBe(true);

    // 8. Idempotent repeat delete, prototype-key safety, non-finite guard & 512-entry tombstone cap
    reloaded.removeAuthorizedBot("bot_never_seen", delIat);
    expect(reloaded.getDeletedBotTombstone("toString")).toBeUndefined();
    expect(reloaded.getDeletedBotTombstone("constructor")).toBeUndefined();
    reloaded.removeAuthorizedBot("bot_nan_ts", Number.NaN);
    reloaded.removeAuthorizedBot("bot_inf_ts", Number.POSITIVE_INFINITY);
    expect(reloaded.getDeletedBotTombstone("bot_nan_ts")).toBeUndefined();
    expect(reloaded.getDeletedBotTombstone("bot_inf_ts")).toBeUndefined();
    const rawTrust = JSON.parse(fs.readFileSync(reloaded.trustFilePath, "utf8")) as Record<string, unknown>;
    rawTrust.deletedBotTombstones = Object.fromEntries(
      Array.from({ length: 512 }, (_, i) => [`bot_cap_${i}`, delIat + i]),
    );
    fs.writeFileSync(reloaded.trustFilePath, `${JSON.stringify(rawTrust)}\n`, "utf8");
    const cappedStore = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID, now: () => clock.now });
    cappedStore.removeAuthorizedBot("bot_cap_512", delIat + 512);
    cappedStore.removeAuthorizedBot("bot_cap_513", delIat + 513);
    const tombs = cappedStore.getStatus().trust?.deletedBotTombstones ?? {};
    expect(Object.keys(tombs).length).toBe(512);
    expect(tombs["bot_cap_0"]).toBeUndefined();
    expect(tombs["bot_cap_1"]).toBeUndefined();
    expect(tombs["bot_cap_513"]).toBe(delIat + 513);
  });
});
