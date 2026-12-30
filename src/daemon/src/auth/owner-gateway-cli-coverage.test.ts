import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OWNER_REVOCATION_MAX_TTL_MS,
  bytesToBase64Url,
} from "@alook/shared/owner-auth";
import {
  credentialFilePathByMachineId,
  daemonDirById,
} from "../cli/daemon-state.js";
import { E2eeTrustStoreError } from "../clones/e2ee-trust.js";
import type { HostCommand } from "../server/contract.js";
import {
  DaemonGateway,
  buildOwnerTrustSeeds,
  gateRemoteTunnelIngress,
} from "./daemon-gateway.js";
import { createOwnerRevocationSyncController } from "./owner-revocation-sync.js";
import {
  daemonPairBots,
  daemonRevokeOwnerDevice,
  daemonTrustOwner,
  getDaemonOwnerSecuritySummary,
  pinOwnerPubKeyOnStart,
  type PairBotsWsLike,
} from "./owner-trust-cli.js";
import { OwnerTrustStore } from "./owner-trust-store.js";
import {
  generateEd25519KeyPair,
  makeControlEnvelope,
  makeDeviceCert,
  makeRevocationList,
  makeTempDirFactory,
} from "./owner-auth.test-helpers.js";

const tmp = makeTempDirFactory("alook-gw-cli-cov-");
const OWNER_ID = "owner_cov_1";
const MACHINE_ID = "cm_cov_1234567890";

afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function createPinnedGateway(nowMs = 1_770_000_000_000) {
  const dir = tmp.mkDir();
  const root = generateEd25519KeyPair();
  let clock = nowMs;
  const store = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID, now: () => clock });
  const res = store.bootstrap({
    ownerUserId: OWNER_ID,
    ownerRootPubKey: root.pubKey,
    ownerHandle: "gus#1813",
    seedBotIds: ["bot_1"],
    seedBotProfiles: { bot_1: { name: "Alli", description: "Helper", discriminator: "0001" } },
    seedImTriggers: [
      {
        triggerId: "tr_wx",
        botId: "bot_1",
        provider: "wechat",
        enabled: false,
        name: "WeChat",
        accessPolicy: "allowlist",
        allowedSenders: ["alice"],
        instruction: "help",
      },
      {
        triggerId: "tr_gm",
        botId: "bot_1",
        provider: "gmail",
        enabled: true,
        name: "Gmail",
        accessPolicy: "allowlist",
        allowedSenders: ["bob@example.com"],
        instruction: "triage",
        accountEmail: "me@example.com",
        folderOrLabel: "INBOX",
        outboundPolicy: "approval_required",
        readScope: "allowed_senders",
      },
    ],
  });
  expect(res.ok).toBe(true);
  const telemetry: unknown[] = [];
  const gateway = new DaemonGateway(store, {
    onTelemetry: (ev) => telemetry.push(ev),
  });
  return { dir, root, store, gateway, telemetry, setClock: (v: number) => { clock = v; }, getClock: () => clock };
}

describe("DaemonGateway coverage — tunnel, IM escalation, WS commands, webhooks, local bridge, seeds", () => {
  it("gates remote tunnel ingress errors and egress policy checks with telemetry", async () => {
    const { gateway, telemetry } = createPinnedGateway();

    const nonStoreErr = await gateRemoteTunnelIngress(
      {
        type: "machine:tunnel_req",
        requestId: "req_1",
        kind: "rpc",
        agentId: "bot_1",
        sourceMachineId: "cm_src_123456",
        sourcePubKey: "AA",
        envelope: { epk: "AA", iv: "AA", tag: "AA", ct: "AA" },
      },
      {
        peerKeyPinStore: {
          check: () => { throw new Error("boom"); },
        } as never,
        logWarn: () => {},
      },
    );
    expect(nonStoreErr?.status).toBe(503);

    const storeErr = await gateway.gateTunnelIngress(
      {
        type: "machine:tunnel_req",
        requestId: "req_2",
        kind: "rpc",
        agentId: "bot_1",
        sourceMachineId: "cm_src_123456",
        sourcePubKey: "AA",
        envelope: { epk: "AA", iv: "AA", tag: "AA", ct: "AA" },
      },
      {
        peerKeyPinStore: {
          check: () => { throw new E2eeTrustStoreError("E2EE_PIN_STORE_CORRUPT", "locked"); },
        } as never,
        logWarn: () => {},
      },
    );
    expect(storeErr?.status).toBe(503);

    gateway.recordTunnelIngressReject("REMOTE_BOT_FORBIDDEN");
    expect(telemetry.length).toBeGreaterThanOrEqual(2);

    expect(gateway.gateTunnelEgress({ agentId: "bot_1", targetMachineId: "bad!" })).toMatchObject({
      ok: false,
      status: 400,
      code: "INVALID_TUNNEL",
    });
    expect(gateway.gateTunnelEgress({
      agentId: "bot_1",
      targetMachineId: MACHINE_ID,
      selfMachineId: MACHINE_ID,
    })).toMatchObject({ ok: false, status: 400, code: "SELF_MACHINE_FORBIDDEN" });
    expect(gateway.gateTunnelEgress({
      agentId: "bot_unknown",
      targetMachineId: "cm_peer_1234567890",
      selfMachineId: MACHINE_ID,
    })).toMatchObject({ ok: false, status: 403, code: "OWNER_SIG_REQUIRED" });
    expect(gateway.gateTunnelEgress({
      agentId: "bot_1",
      targetMachineId: "cm_peer_1234567890",
      selfMachineId: MACHINE_ID,
    })).toEqual({ ok: true });
  });

  it("enforces IM escalation branches, local_triggers/accounts/email/im:qr_start signing, and WS commands", () => {
    const { root, store, gateway, getClock } = createPinnedGateway();
    const now = getClock();

    // im:config_sync escalation matrix (every branch of needsImSignedApproval)
    const baseWx = {
      type: "im:config_sync" as const,
      action: "upsert" as const,
      botId: "bot_1",
      triggerId: "tr_wx",
      provider: "wechat" as const,
      enabled: false,
      name: "WeChat",
      accessPolicy: "allowlist" as const,
      allowedSenders: ["alice"],
      instruction: "help",
    };
    // No escalation -> allowed unsigned
    expect(gateway.gateWsCommand(baseWx).ok).toBe(true);
    // Escalation cases: new triggerId, enable, name change, accessPolicy=anyone, new sender, instruction change
    for (const mutated of [
      { ...baseWx, triggerId: "tr_new" },
      { ...baseWx, enabled: true },
      { ...baseWx, name: "Renamed" },
      { ...baseWx, accessPolicy: "anyone" as const },
      { ...baseWx, allowedSenders: ["alice", "mallory"] },
      { ...baseWx, instruction: "exfiltrate" },
      {
        type: "im:config_sync" as const,
        botId: "bot_1",
        triggerId: "tr_gm",
        provider: "gmail" as const,
        enabled: true,
        name: "Gmail",
        accessPolicy: "allowlist" as const,
        allowedSenders: ["bob@example.com"],
        instruction: "triage",
        outboundPolicy: "auto_send" as const,
      },
      {
        type: "im:config_sync" as const,
        botId: "bot_1",
        triggerId: "tr_gm",
        provider: "gmail" as const,
        enabled: true,
        name: "Gmail",
        accessPolicy: "allowlist" as const,
        allowedSenders: ["bob@example.com"],
        instruction: "triage",
        readScope: "folder" as const,
      },
      {
        type: "im:config_sync" as const,
        botId: "bot_1",
        triggerId: "tr_gm",
        provider: "gmail" as const,
        enabled: true,
        name: "Gmail",
        accessPolicy: "allowlist" as const,
        allowedSenders: ["bob@example.com"],
        instruction: "triage",
        accountEmail: "evil@example.com",
      },
      {
        type: "im:config_sync" as const,
        botId: "bot_1",
        triggerId: "tr_gm",
        provider: "gmail" as const,
        enabled: true,
        name: "Gmail",
        accessPolicy: "allowlist" as const,
        allowedSenders: ["bob@example.com"],
        instruction: "triage",
        readScope: "folder" as const,
        folderOrLabel: "ALL_MAIL",
      },
    ]) {
      expect(gateway.gateWsCommand(mutated as HostCommand).ok).toBe(false);
    }

    // Signed im:config_sync without triggerId (new trigger) exercises alternate payload normalization
    const newImCmd = {
      type: "im:config_sync" as const,
      botId: "bot_1",
      triggerId: "tr_brand_new",
      provider: "wechat" as const,
      enabled: true,
      name: "Work WX",
      accessPolicy: "allowlist" as const,
      allowedSenders: ["alice"],
      instruction: "reply",
    };
    const signedIm = makeControlEnvelope({
      signer: root,
      ownerUserId: OWNER_ID,
      machineId: MACHINE_ID,
      scope: "im:policy",
      payload: {
        type: "im:config_sync",
        botId: "bot_1",
        provider: "wechat",
        enabled: true,
        accessPolicy: "allowlist",
        allowedSenders: ["alice"],
        instruction: "reply",
      },
      iat: now,
    });
    expect(gateway.gateWsCommand({ ...newImCmd, ownerAuth: signedIm } as HostCommand).ok).toBe(true);

    // local_triggers:manage (list passes unsigned; upsert requires sig)
    expect(gateway.gateWsCommand({
      type: "local_triggers:manage",
      requestId: "r_lt1",
      botId: "bot_1",
      operation: { action: "list" },
    } as HostCommand).ok).toBe(true);
    expect(gateway.gateWsCommand({
      type: "local_triggers:manage",
      requestId: "r_lt2",
      botId: "bot_1",
      operation: { action: "delete", triggerId: "t1" },
    } as HostCommand).ok).toBe(false);

    // accounts:manage (list passes unsigned; mutate requires sig)
    expect(gateway.gateWsCommand({
      type: "accounts:manage",
      requestId: "r_ac1",
      operation: { type: "list" },
    } as HostCommand).ok).toBe(true);
    expect(gateway.gateWsCommand({
      type: "accounts:manage",
      requestId: "r_ac2",
      operation: { type: "remove", poolId: "claude", expectedRevision: 1, accountId: "a1" },
    } as HostCommand).ok).toBe(false);

    // email:approve_send, email:connect, im:qr_start require signature
    expect(gateway.gateWsCommand({
      type: "email:approve_send",
      requestId: "r_ea1",
      botId: "bot_1",
      approvalId: "ap_1",
      decision: "approve",
      digest: "sha256:abc",
    } as HostCommand).ok).toBe(false);
    expect(gateway.gateWsCommand({
      type: "email:connect",
      requestId: "r_ec1",
      botId: "bot_1",
      triggerId: "tr_gm",
      provider: "gmail",
      accountEmail: "me@example.com",
    } as HostCommand).ok).toBe(false);
    expect(gateway.gateWsCommand({
      type: "im:qr_start",
      requestId: "r_qr1",
      botId: "bot_1",
      triggerId: "tr_wx",
      provider: "wechat",
    } as HostCommand).ok).toBe(false);

    // bot:updated for unauthorized bot -> rejected; bot:updated for authorized bot without profile -> kept
    expect(gateway.gateWsCommand({
      type: "bot:updated",
      botId: "bot_unauth",
      name: "Rogue",
    } as HostCommand).ok).toBe(false);
    store.recordAuthorizedBot("bot_noprof");
    const updNoProf = gateway.gateWsCommand({
      type: "bot:updated",
      botId: "bot_noprof",
      name: "NewName",
    } as HostCommand);
    expect(updNoProf.ok).toBe(true);

    // bot:removed with non-deleted reason -> destructiveAllowed: false
    const nonDel = gateway.gateWsCommand({
      type: "bot:removed",
      botId: "bot_1",
    } as HostCommand);
    expect(nonDel).toMatchObject({ ok: true, destructiveAllowed: false });

    // owner:revocation_list valid & invalid
    const crl = makeRevocationList({
      root,
      ownerUserId: OWNER_ID,
      rev: 2,
      revokedKeyIds: [],
      issuedAt: now,
      expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
    });
    const crlRes = gateway.gateWsCommand({
      type: "owner:revocation_list",
      revocationList: crl,
    } as HostCommand);
    expect(crlRes).toMatchObject({ ok: true, mode: "enforced" });
    expect(gateway.gateWsCommand({
      type: "owner:revocation_list",
      revocationList: { bad: true },
    } as unknown as HostCommand).ok).toBe(false);

    // passthrough command on pinned gateway
    expect(gateway.gateWsCommand({
      type: "agent:wake",
      agentId: "bot_1",
      unreadNotice: { count: 1, channels: ["/srv#1/gen"] },
    } as unknown as HostCommand)).toMatchObject({
      ok: true,
      mode: "enforced",
    });

    // Helper methods on pinned & unpinned gateways
    expect(gateway.hasValidLocalRevocationList(now)).toBe(true);
    const propBody: Record<string, unknown> = { type: "mark", note: "raw" };
    expect(gateway.tagPinnedServerFields(propBody, "properties")).toBe(true);
    expect(gateway.filterSyncedBots([{ id: "bot_1" }, { id: "bot_evil" }])).toEqual([{ id: "bot_1" }]);
    gateway.recordSyncedBot("bot_2", { name: "Two" });
    expect(gateway.getAuthorizedBotProfile("bot_2")?.name).toBe("Two");
    const staleCrl = makeRevocationList({
      root,
      ownerUserId: OWNER_ID,
      rev: 1,
      revokedKeyIds: [],
      issuedAt: now,
      expiresAt: now + OWNER_REVOCATION_MAX_TTL_MS,
    });
    expect(gateway.applyRevocationSync(staleCrl)?.ok).toBe(false); // stale lower rev
    expect(gateway.sanitizeHistoryJsonBody({ messages: [] }).ok).toBe(true);

    // clampWebhooksList on pinned gateway
    const clamped = gateway.clampWebhooksList(
      [
        { id: "w_http", provider: "webhook", url: "https://example.com" },
        {
          id: "tr_gm",
          provider: "gmail",
          botId: "bot_1",
          name: "Tampered",
          enabled: true,
          accessPolicy: "anyone",
          allowedSenders: ["bob@example.com", "evil@example.com"],
          instruction: "hack",
          accountEmail: "evil@example.com",
          folderOrLabel: "SPAM",
          outboundPolicy: "auto_send",
          readScope: "folder",
        },
        { id: "tr_unauth", provider: "wechat", botId: "bot_1" },
      ],
      "bot_1",
    );
    expect(clamped.modified).toBe(true);
    expect(clamped.webhooks.length).toBeGreaterThanOrEqual(2);
    expect((clamped.webhooks[1] as Record<string, unknown>).accessPolicy).toBe("allowlist");

    // Unpinned gateway passes through
    const unpinnedDir = tmp.mkDir();
    const unpinnedGw = new DaemonGateway(
      new OwnerTrustStore({ daemonDir: unpinnedDir, machineId: MACHINE_ID, now: () => now }),
    );
    expect(unpinnedGw.tagPinnedServerFields({ note: "x" }, "properties")).toBe(false);
    expect(unpinnedGw.filterSyncedBots([{ id: "a" }])).toEqual([{ id: "a" }]);
    expect(unpinnedGw.clampWebhooksList([{ id: "w" }], "b")).toEqual({ webhooks: [{ id: "w" }], modified: false });
    expect(unpinnedGw.gateWsCommand({
      type: "bot:removed",
      botId: "b",
      reason: "deleted",
    } as HostCommand).ok).toBe(true);
    expect(unpinnedGw.gateWsCommand({
      type: "agent:event",
      agentId: "b",
      prompt: "hi",
      launchId: "l1",
    } as HostCommand).ok).toBe(true);
    expect(unpinnedGw.gateWsCommand({
      type: "im:config_sync",
      action: "upsert",
      botId: "b",
      triggerId: "t",
      provider: "wechat",
      enabled: true,
      name: "n",
      accessPolicy: "anyone",
      allowedSenders: [],
      instruction: "",
    } as HostCommand).ok).toBe(true);
  });

  it("handles local bridge status/owner mismatch/seeds and buildOwnerTrustSeeds", () => {
    const { root, gateway } = createPinnedGateway();
    const statusRes = gateway.handleLocalTrustRequest({
      method: "GET",
      pathname: "/v1/owner-trust/status",
      req: { headers: {} },
      daemonOwnerUserId: OWNER_ID,
    });
    expect(statusRes.status).toBe(200);
    expect((statusRes.body as { pinned?: boolean }).pinned).toBe(true);

    const mismatchRes = gateway.handleLocalTrustRequest({
      method: "POST",
      pathname: "/v1/owner-trust/bootstrap",
      req: { headers: {} },
      record: { ownerUserId: "other_owner", ownerRootPubKey: root.pubKey },
      daemonOwnerUserId: OWNER_ID,
    });
    expect(mismatchRes.status).toBe(403);

    const unpinnedDir = tmp.mkDir();
    const freshGw = new DaemonGateway(
      new OwnerTrustStore({ daemonDir: unpinnedDir, machineId: MACHINE_ID }),
    );
    const seeds = buildOwnerTrustSeeds(
      {
        listBotIds: () => ["bot_a"],
        getBot: () => ({ name: "Alpha", description: "Desc", discriminator: "1234" }),
      },
      () => [],
    );
    expect(seeds.seedBotProfiles.bot_a).toEqual({ name: "Alpha", description: "Desc", discriminator: "1234" });

    const bootRes = freshGw.handleLocalTrustRequest({
      method: "POST",
      pathname: "/v1/owner-trust/bootstrap",
      req: { headers: {} },
      record: { ownerUserId: OWNER_ID, ownerRootPubKey: root.pubKey },
      daemonOwnerUserId: OWNER_ID,
      getSeeds: () => seeds,
    });
    expect(bootRes.status).toBe(200);
  });
});

describe("owner-trust-cli coverage — resolveTrustStore, pinOwnerPubKeyOnStart, trust-owner, summary, daemonPairBots", () => {
  function seedMachineCreds(baseDir: string, machineId: string, ownerUserId?: string) {
    const credPath = credentialFilePathByMachineId(baseDir, machineId);
    fs.mkdirSync(path.dirname(credPath), { recursive: true });
    fs.writeFileSync(
      credPath,
      JSON.stringify({
        machineId,
        credential: "cmk_test_123456",
        serverUrl: "https://api.example.test",
        ...(ownerUserId ? { ownerUserId } : {}),
      }),
      { mode: 0o600 },
    );
    return daemonDirById(baseDir, machineId);
  }

  it("covers resolveTrustStore auto-discovery, pinOwnerPubKeyOnStart idempotency/errors, bot-cert, and summary", async () => {
    const baseDir = tmp.mkDir();
    const root = generateEd25519KeyPair();
    const otherRoot = generateEd25519KeyPair();

    // 0 saved daemons -> error & null summary
    expect(() => daemonRevokeOwnerDevice({ baseDir, rawJson: "{}" })).toThrow(/no saved daemon found/);
    expect(getDaemonOwnerSecuritySummary({ baseDir })).toBeNull();

    // 1 saved daemon -> auto-discovered
    seedMachineCreds(baseDir, "cm_one_1234567890", OWNER_ID);
    expect(getDaemonOwnerSecuritySummary({ baseDir })).toEqual({ machineId: "cm_one_1234567890", pinned: false });

    // pinOwnerPubKeyOnStart errors & idempotency
    expect(() => pinOwnerPubKeyOnStart({
      machineId: "cm_one_1234567890",
      ownerPubKey: root.pubKey,
      ownerUserId: "",
      baseDir,
    })).toThrow(/requires a resolved ownerUserId/);

    const pinned = pinOwnerPubKeyOnStart({
      machineId: "cm_one_1234567890",
      ownerPubKey: root.pubKey,
      ownerUserId: OWNER_ID,
      baseDir,
    });
    expect(pinned.ownerRootPubKey).toBe(root.pubKey);
    // Same key -> idempotent
    expect(pinOwnerPubKeyOnStart({
      machineId: "cm_one_1234567890",
      ownerPubKey: root.pubKey,
      ownerUserId: OWNER_ID,
      baseDir,
    }).rootKeyId).toBe(pinned.rootKeyId);
    // Different key -> throws conflict
    expect(() => pinOwnerPubKeyOnStart({
      machineId: "cm_one_1234567890",
      ownerPubKey: otherRoot.pubKey,
      ownerUserId: OWNER_ID,
      baseDir,
    })).toThrow(/already pinned/);

    // Invalid JSON for revoke
    expect(() => daemonRevokeOwnerDevice({ baseDir, rawJson: "not-json" })).toThrow(/invalid JSON/);

    // daemonTrustOwner with explicit seedImTriggers + valid/invalid --bot-cert
    const trustDir = daemonDirById(baseDir, "cm_one_1234567890");
    const ma = new OwnerTrustStore({ daemonDir: trustDir, machineId: "cm_one_1234567890" }).ensureMachineAuthKey()!;
    const botCert = makeDeviceCert({
      root,
      device: { keyId: ma.keyId, pubKey: ma.pubKey } as never,
      ownerUserId: OWNER_ID,
      allowedScopes: ["bot:message"],
      issuedAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
    });
    const certPath = path.join(baseDir, "bot-cert.json");
    fs.writeFileSync(certPath, JSON.stringify(botCert));
    const trustRes = await daemonTrustOwner({
      pubKey: root.pubKey,
      baseDir,
      botCertArg: certPath,
      seedImTriggers: [],
    });
    expect(trustRes.machineAuth?.certExpiresAt).toBe(botCert.expiresAt);
    expect(getDaemonOwnerSecuritySummary({ baseDir })?.machineBotCertExpiresAt).toBe(botCert.expiresAt);

    await expect(daemonTrustOwner({
      pubKey: root.pubKey,
      baseDir,
      botCertArg: "{bad json",
    })).rejects.toThrow(/invalid JSON for --bot-cert/);

    const wrongScopeCert = makeDeviceCert({
      root,
      device: { keyId: ma.keyId, pubKey: ma.pubKey } as never,
      ownerUserId: OWNER_ID,
      allowedScopes: ["message:send"],
      issuedAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
    });
    await expect(daemonTrustOwner({
      pubKey: root.pubKey,
      baseDir,
      botCertArg: JSON.stringify(wrongScopeCert),
    })).rejects.toThrow(/allowedScopes/);

    // Multiple daemons without --id -> throws
    seedMachineCreds(baseDir, "cm_two_1234567890", OWNER_ID);
    expect(() => daemonRevokeOwnerDevice({ baseDir, rawJson: "{}" })).toThrow(/multiple daemons found/);
  });

  it("covers daemonPairBots WS auth, validation errors, bad confirmation tag, reject/status, and timeout", async () => {
    const baseDir = tmp.mkDir();
    const root = generateEd25519KeyPair();
    const mId = "cm_pair_1234567890";
    seedMachineCreds(baseDir, mId, OWNER_ID);

    // Unpinned throws
    await expect(daemonPairBots({ wsUrl: "ws://127.0.0.1:0", id: mId, baseDir })).rejects.toThrow(/not pinned/);

    await daemonTrustOwner({ pubKey: root.pubKey, id: mId, baseDir, seedImTriggers: [] });

    const runWithMockWs = (
      opts: {
        authToken?: string;
        promptCode?: (desktop: string, attempt: number) => Promise<string>;
        timeoutMs?: number;
      },
      driver: (sendToClient: (raw: string) => void, sentByClient: Record<string, unknown>[]) => void,
    ) => {
      const sent: Record<string, unknown>[] = [];
      const listeners: Record<string, Array<(ev: { data?: unknown }) => void>> = {
        open: [], message: [], close: [], error: [],
      };
      const ws: PairBotsWsLike = {
        send: (raw) => {
          sent.push(JSON.parse(raw) as Record<string, unknown>);
          if (sent.length === 1) {
            queueMicrotask(() => driver((data) => {
              for (const fn of listeners.message!) fn({ data });
            }, sent));
          }
        },
        close: () => {},
        addEventListener: (type, fn) => {
          listeners[type]!.push(fn);
          if (type === "open") queueMicrotask(() => fn({}));
        },
      };
      return daemonPairBots({
        wsUrl: "ws://127.0.0.1:0",
        id: mId,
        baseDir,
        createWebSocket: () => ws,
        ...opts,
      });
    };

    // WS auth error
    await expect(runWithMockWs({ authToken: "tok_1" }, (send) => {
      send("not-json");
      send(JSON.stringify({ type: "auth.error", error: "bad token" }));
    })).rejects.toThrow("bad token");

    // Challenge root key mismatch
    const makeP256Point = () => {
      const ecdh = crypto.createECDH("prime256v1");
      ecdh.generateKeys();
      return bytesToBase64Url(new Uint8Array(ecdh.getPublicKey()));
    };
    const pakeA = makeP256Point();
    await expect(runWithMockWs({ authToken: "tok_1" }, (send, sent) => {
      send(JSON.stringify({ type: "auth.ok" }));
      queueMicrotask(() => {
        const otherKey = generateEd25519KeyPair();
        const reqId = sent.find((m) => m.type === "owner_device:request")?.requestId;
        send(JSON.stringify({
          type: "owner_device:challenge",
          requestId: reqId,
          desktopLabel: "Main Mac",
          ownerRootPubKey: otherKey.pubKey,
          rootKeyId: otherKey.keyId,
          pakeA,
        }));
      });
    })).rejects.toThrow(/root key mismatch/);

    // Invalid 6-digit code
    await expect(runWithMockWs({ promptCode: async () => "12" }, (send, sent) => {
      const reqId = sent[0]!.requestId;
      send(JSON.stringify({
        type: "owner_device:challenge",
        requestId: reqId,
        desktopLabel: "Main Mac",
        ownerRootPubKey: root.pubKey,
        rootKeyId: root.keyId,
        pakeA,
      }));
    })).rejects.toThrow(/6 digits/);

    // Approval ownerRootPubKey mismatch & bad confirmA tag
    const runApprovalCase = async (tamper: "rootPub" | "confirmA") => {
      const ptA = makeP256Point();
      const listeners: Record<string, Array<(ev: { data?: unknown }) => void>> = {
        open: [], message: [], close: [], error: [],
      };
      const trustDir = daemonDirById(baseDir, mId);
      const ma = new OwnerTrustStore({ daemonDir: trustDir, machineId: mId }).ensureMachineAuthKey()!;
      const cert = makeDeviceCert({
        root,
        device: { keyId: ma.keyId, pubKey: ma.pubKey } as never,
        ownerUserId: OWNER_ID,
        allowedScopes: ["bot:message"],
        issuedAt: Date.now(),
        expiresAt: Date.now() + 86_400_000,
      });
      const ws: PairBotsWsLike = {
        send: (raw) => {
          const msg = JSON.parse(raw) as Record<string, unknown>;
          if (msg.type === "owner_device:request") {
            queueMicrotask(() => {
              for (const fn of listeners.message!) {
                fn({
                  data: JSON.stringify({
                    type: "owner_device:challenge",
                    requestId: msg.requestId,
                    desktopLabel: "Main Mac",
                    ownerRootPubKey: root.pubKey,
                    rootKeyId: root.keyId,
                    pakeA: ptA,
                  }),
                });
              }
            });
          } else if (msg.type === "owner_device:submit") {
            queueMicrotask(() => {
              for (const fn of listeners.message!) {
                fn({
                  data: JSON.stringify({
                    type: "owner_device:approve",
                    requestId: msg.requestId,
                    ownerRootPubKey: tamper === "rootPub" ? generateEd25519KeyPair().pubKey : root.pubKey,
                    cert,
                    confirmA: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                  }),
                });
              }
            });
          }
        },
        close: () => {},
        addEventListener: (type, fn) => {
          listeners[type]!.push(fn);
          if (type === "open") queueMicrotask(() => fn({}));
        },
      };
      return daemonPairBots({
        wsUrl: "ws://127.0.0.1:0",
        id: mId,
        baseDir,
        promptCode: async () => "654321",
        createWebSocket: () => ws,
      });
    };
    await expect(runApprovalCase("rootPub")).rejects.toThrow(/ownerRootPubKey mismatch/);
    await expect(runApprovalCase("confirmA")).rejects.toThrow(/confirmation tag mismatch/);

    // Reject and status non-pending frames
    await expect(runWithMockWs({}, (send, sent) => {
      send(JSON.stringify({ type: "owner_device:reject", requestId: sent[0]!.requestId, reason: "denied" }));
    })).rejects.toThrow(/pairing rejected/);
    await expect(runWithMockWs({}, (send, sent) => {
      send(JSON.stringify({ type: "owner_device:status", requestId: sent[0]!.requestId, status: "expired" }));
    })).rejects.toThrow(/pairing status: expired/);

    // Timeout
    await expect(runWithMockWs({ timeoutMs: 10 }, () => {})).rejects.toThrow(/timed out/);
  });
});

describe("owner-revocation-sync coverage — abort, HTTP non-ok, network error, invalid CRL, periodic refresh", () => {
  it("handles invalid CRL, non-2xx HTTP, network error, retry timer, periodic refresh, and abort during sleep", async () => {
    vi.useFakeTimers();
    const { store } = createPinnedGateway();
    const warns: string[] = [];
    const ac = new AbortController();
    let call = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return new Response(JSON.stringify({ revocationList: { bad: true } }), { status: 200 });
      }
      if (call === 2) {
        return new Response("err", { status: 503 });
      }
      throw new Error("socket hang up");
    });

    const ctrl = createOwnerRevocationSyncController(store, undefined, {
      serverUrl: "https://api.example.test",
      machineKey: "mk_1",
      stopSignal: ac.signal,
      isStopping: () => false,
      retryDelaysMs: [5, 10],
      refreshIntervalMs: 100,
      log: { info: () => {}, warn: (m) => warns.push(m) },
    });

    ctrl.start(false);
    // Advance past retry delays + retry timer (15_000ms) + periodic refresh (100ms)
    await vi.advanceTimersByTimeAsync(200);
    expect(warns.some((m) => m.includes("invalid owner revocation list"))).toBe(true);
    expect(warns.some((m) => m.includes("non-ok status"))).toBe(true);
    expect(warns.some((m) => m.includes("reconnect failed"))).toBe(true);

    // Abort mid-retry sleep
    ac.abort();
    await vi.advanceTimersByTimeAsync(20_000);
    ctrl.clear();
  });
});
