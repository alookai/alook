import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { vi } from "vitest";
import {
  OWNER_AUTH_CERT_DOMAIN,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_MSG_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  OWNER_MESSAGE_AUTH_EMBED_KIND,
  OWNER_REVOCATION_MAX_TTL_MS,
  buildOwnerSigningInput,
  normalizeOwnerSignedPayload,
  type OwnerAuthEnvelope,
  type OwnerAuthScope,
  type OwnerCertAllowedScopes,
  type OwnerDeviceCert,
  type OwnerRevocationList,
} from "@alook/shared/owner-auth";
import { credentialFilePathByMachineId } from "../cli/daemon-state.js";
import type { RegisterDaemonWsHandlersDeps } from "../daemon/daemon-ws-handlers.js";
import type { HostCommand, Message } from "../server/contract.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import { DaemonGateway } from "./daemon-gateway.js";
import {
  OwnerTrustStore,
  computeOwnerKeyIdSync,
  computeOwnerPayloadHashSync,
  computeSha256HexSync,
} from "./owner-trust-store.js";

export interface TestKeyPair {
  privKey: crypto.KeyObject;
  pubKey: string;
  keyId: string;
  sign: (input: string) => string;
}

export function generateEd25519KeyPair(): TestKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const raw = der.subarray(12);
  return {
    privKey: privateKey,
    pubKey: raw.toString("base64url"),
    keyId: computeOwnerKeyIdSync(raw),
    sign: (input: string) =>
      crypto.sign(null, Buffer.from(input, "utf8"), privateKey).toString("base64url"),
  };
}

export function makeTempDirFactory(prefix: string): {
  mkDir: () => string;
  cleanup: () => void;
} {
  const dirs: string[] = [];
  return {
    mkDir: () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanup: () => {
      while (dirs.length > 0) {
        fs.rmSync(dirs.pop()!, { recursive: true, force: true });
      }
    },
  };
}

export function makeDeviceCert(opts: {
  root: TestKeyPair;
  device: Pick<TestKeyPair, "keyId" | "pubKey">;
  ownerUserId: string;
  allowedScopes: OwnerCertAllowedScopes;
  issuedAt: number;
  expiresAt: number;
  enrolledAt?: number;
  maxLifetimeExp?: number;
  deviceLabel?: string;
  domainOverride?: string;
}): OwnerDeviceCert {
  const enrolledAt = opts.enrolledAt ?? opts.issuedAt;
  const unsigned = {
    v: 1 as const,
    ownerUserId: opts.ownerUserId,
    deviceKeyId: opts.device.keyId,
    devicePubKey: opts.device.pubKey,
    deviceLabel: opts.deviceLabel ?? "Owner Phone",
    allowedScopes: opts.allowedScopes,
    issuedAt: opts.issuedAt,
    expiresAt: opts.expiresAt,
    enrolledAt,
    maxLifetimeExp: opts.maxLifetimeExp ?? enrolledAt + OWNER_DEVICE_MAX_LIFETIME_MS,
    issuerKeyId: opts.root.keyId,
  };
  const input = buildOwnerSigningInput(opts.domainOverride ?? OWNER_AUTH_CERT_DOMAIN, unsigned);
  return { ...unsigned, issuerSig: opts.root.sign(input) };
}

export function makeControlEnvelope(opts: {
  signer: TestKeyPair;
  ownerUserId: string;
  machineId?: string;
  scope: OwnerAuthScope;
  payload: unknown;
  iat: number;
  exp?: number;
  ttlMs?: number;
  nonce?: string;
  cert?: OwnerDeviceCert;
  minRevocationRev?: number;
  domainOverride?: string;
}): OwnerAuthEnvelope {
  const fields = {
    v: 1 as const,
    keyId: opts.signer.keyId,
    ownerUserId: opts.ownerUserId,
    ...(opts.machineId !== undefined ? { machineId: opts.machineId } : {}),
    scope: opts.scope,
    nonce: opts.nonce ?? crypto.randomBytes(18).toString("base64url"),
    iat: opts.iat,
    exp: opts.exp ?? opts.iat + (opts.ttlMs ?? 60_000),
    payloadHash: computeOwnerPayloadHashSync(opts.payload),
    ...(opts.minRevocationRev !== undefined ? { minRevocationRev: opts.minRevocationRev } : {}),
  };
  const input = buildOwnerSigningInput(opts.domainOverride ?? OWNER_AUTH_CTRL_DOMAIN, fields);
  return {
    ...fields,
    alg: "ed25519",
    pubKey: opts.signer.pubKey,
    ...(opts.cert ? { cert: opts.cert } : {}),
    sig: opts.signer.sign(input),
  };
}

export function makeRevocationList(opts: {
  root: TestKeyPair;
  ownerUserId: string;
  rev: number;
  revokedKeyIds: string[];
  issuedAt: number;
  expiresAt?: number;
  domainOverride?: string;
}): OwnerRevocationList {
  const unsigned = {
    v: 1 as const,
    ownerUserId: opts.ownerUserId,
    rev: opts.rev,
    revokedKeyIds: opts.revokedKeyIds,
    issuedAt: opts.issuedAt,
    expiresAt: opts.expiresAt ?? opts.issuedAt + OWNER_REVOCATION_MAX_TTL_MS,
    issuerKeyId: opts.root.keyId,
  };
  const input = buildOwnerSigningInput(opts.domainOverride ?? OWNER_AUTH_REVOKE_DOMAIN, unsigned);
  return { ...unsigned, issuerSig: opts.root.sign(input) };
}

type TestAttachment = { id: string; bytes: Buffer; filename?: string; contentType?: string };

function mapAttachments(attachments: TestAttachment[] | undefined, defaultName: string) {
  return attachments?.map((a) => ({
    id: a.id,
    filename: a.filename ?? defaultName,
    contentType: a.contentType ?? "application/octet-stream",
    size: a.bytes.byteLength,
  }));
}

function signMsgEnvelope(opts: {
  signer: TestKeyPair;
  ownerUserId: string;
  scope: "message:send" | "bot:message";
  payload: Parameters<typeof normalizeOwnerSignedPayload>[0];
  iat: number;
  nonce?: string;
  cert?: OwnerDeviceCert;
  minRevocationRev?: number;
  includePubKey?: boolean;
}) {
  const payloadHash = computeOwnerPayloadHashSync(normalizeOwnerSignedPayload(opts.payload));
  const nonce = opts.nonce ?? crypto.randomBytes(16).toString("base64url");
  const sig = opts.signer.sign(buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
    v: 1,
    ownerUserId: opts.ownerUserId,
    scope: opts.scope,
    keyId: opts.signer.keyId,
    iat: opts.iat,
    nonce,
    payloadHash,
    minRevocationRev: opts.minRevocationRev,
  }));
  return {
    v: 1 as const,
    keyId: opts.signer.keyId,
    ...(opts.includePubKey ? { pubKey: opts.signer.pubKey } : {}),
    ownerUserId: opts.ownerUserId,
    scope: opts.scope,
    iat: opts.iat,
    nonce,
    payloadHash,
    sig,
    ...(opts.minRevocationRev !== undefined ? { minRevocationRev: opts.minRevocationRev } : {}),
    ...(opts.cert ? { cert: opts.cert } : {}),
  };
}

export function signOwnerMessage(opts: {
  signer: TestKeyPair;
  ownerUserId: string;
  channel: string;
  sender: string;
  text: string;
  clientMsgId: string;
  iat: number;
  seq?: string;
  hint?: string;
  replyTo?: { seq: string; sender: string };
  attachments?: TestAttachment[];
  pageId?: string;
  pages?: NonNullable<Message["content"]["pages"]>;
  cert?: OwnerDeviceCert;
  minRevocationRev?: number;
  signConversationRefOverride?: string;
  dmRecipientHandle?: string;
}): Message {
  const attachmentIds = (opts.attachments ?? []).map((a) => a.id);
  const envelope = signMsgEnvelope({
    signer: opts.signer,
    ownerUserId: opts.ownerUserId,
    scope: "message:send",
    iat: opts.iat,
    cert: opts.cert,
    minRevocationRev: opts.minRevocationRev,
    payload: {
      type: "message:send",
      conversationRef: opts.signConversationRefOverride ?? opts.channel,
      senderUserId: opts.ownerUserId,
      clientMsgId: opts.clientMsgId,
      textHash: computeSha256HexSync(opts.text),
      attachmentIds,
      replyToRef: opts.replyTo?.seq ?? null,
      ...(opts.dmRecipientHandle ? { dmRecipientHandle: opts.dmRecipientHandle } : {}),
      ...(opts.pageId ? { pageId: opts.pageId } : {}),
    },
  });
  const mappedAttachments = mapAttachments(opts.attachments, "file.bin");
  return {
    seq: opts.seq ?? "#1",
    channel: opts.channel,
    sender: opts.sender,
    ...(opts.hint ? { hint: opts.hint } : {}),
    time: new Date(opts.iat).toISOString(),
    relation: "owner",
    content: {
      text: opts.text,
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      ...(mappedAttachments ? { attachments: mappedAttachments } : {}),
      ...(opts.pages ? { pages: opts.pages } : {}),
    },
    _authorId: opts.ownerUserId,
    _ownerAuth: {
      kind: OWNER_MESSAGE_AUTH_EMBED_KIND,
      v: 1,
      clientMsgId: opts.clientMsgId,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      envelope,
    },
  };
}

export function signOwnerForwardMessage(opts: {
  signer: TestKeyPair;
  ownerUserId: string;
  channel: string;
  sender: string;
  comment: string;
  renderedText: string;
  sourceMessageIds: string[];
  clientMsgId: string;
  iat: number;
  seq?: string;
  attachments?: TestAttachment[];
  dmRecipientHandle?: string;
}): Message {
  const envelope = signMsgEnvelope({
    signer: opts.signer,
    ownerUserId: opts.ownerUserId,
    scope: "message:send",
    iat: opts.iat,
    payload: {
      type: "message:forward",
      conversationRef: opts.channel,
      senderUserId: opts.ownerUserId,
      clientMsgId: opts.clientMsgId,
      commentHash: computeSha256HexSync(opts.comment.trim()),
      sourceMessageIds: opts.sourceMessageIds,
      ...(opts.dmRecipientHandle ? { dmRecipientHandle: opts.dmRecipientHandle } : {}),
    },
  });
  const mappedAttachments = mapAttachments(opts.attachments, "fwd.bin");
  return {
    seq: opts.seq ?? "#2",
    channel: opts.channel,
    sender: opts.sender,
    time: new Date(opts.iat).toISOString(),
    relation: "owner",
    content: {
      text: opts.renderedText,
      ...(mappedAttachments ? { attachments: mappedAttachments } : {}),
    },
    _authorId: opts.ownerUserId,
    _ownerAuth: {
      kind: OWNER_MESSAGE_AUTH_EMBED_KIND,
      v: 1,
      clientMsgId: opts.clientMsgId,
      forwardSourceMessageIds: opts.sourceMessageIds,
      forwardComment: opts.comment.trim(),
      envelope,
    },
  };
}

export function signBotMessage(opts: {
  signer: TestKeyPair;
  cert: OwnerDeviceCert;
  ownerUserId: string;
  channel: string;
  signConversationRef?: string;
  sender: string;
  text: string;
  clientMsgId: string;
  iat: number;
  seq?: string;
  authorId?: string;
  dmRecipientHandle?: string;
  pageId?: string;
  pages?: Message["content"]["pages"];
}): Message {
  const envelope = signMsgEnvelope({
    signer: opts.signer,
    ownerUserId: opts.ownerUserId,
    scope: "bot:message",
    iat: opts.iat,
    cert: opts.cert,
    includePubKey: true,
    payload: {
      type: "bot:message",
      conversationRef: opts.signConversationRef ?? opts.channel,
      senderHandle: opts.sender,
      clientMsgId: opts.clientMsgId,
      textHash: computeSha256HexSync(opts.text),
      attachmentIds: [],
      replyToRef: null,
      ...(opts.dmRecipientHandle ? { dmRecipientHandle: opts.dmRecipientHandle } : {}),
      ...(opts.pageId ? { pageId: opts.pageId } : {}),
    },
  });
  return {
    seq: opts.seq ?? "#5",
    channel: opts.channel,
    sender: opts.sender,
    time: new Date(opts.iat).toISOString(),
    relation: "household_bot",
    content: {
      text: opts.text,
      ...(opts.pages ? { pages: opts.pages } : {}),
    },
    _authorId: opts.authorId ?? "bot_2",
    _ownerAuth: {
      kind: OWNER_MESSAGE_AUTH_EMBED_KIND,
      v: 1,
      clientMsgId: opts.clientMsgId,
      envelope,
    },
  };
}

export function createPinnedGateway(opts: {
  daemonDir: string;
  machineId: string;
  ownerUserId: string;
  root?: TestKeyPair;
  nowMs?: number;
  gatewayOptions?: ConstructorParameters<typeof DaemonGateway>[1];
} & Omit<Parameters<OwnerTrustStore["bootstrap"]>[0], "ownerUserId" | "ownerRootPubKey">) {
  let clock = opts.nowMs ?? Date.now();
  const root = opts.root ?? generateEd25519KeyPair();
  const store = new OwnerTrustStore({ daemonDir: opts.daemonDir, machineId: opts.machineId, now: () => clock });
  const boot = store.bootstrap({
    ownerUserId: opts.ownerUserId,
    ownerRootPubKey: root.pubKey,
    ownerHandle: opts.ownerHandle,
    revocationList: opts.revocationList,
    seedBotIds: opts.seedBotIds,
    seedBotProfiles: opts.seedBotProfiles,
    seedImTriggers: opts.seedImTriggers,
  });
  if (!boot.ok) throw new Error(`bootstrap failed: ${boot.error}`);
  const gateway = new DaemonGateway(store, opts.gatewayOptions);
  return {
    dir: opts.daemonDir,
    root,
    store,
    gateway,
    setClock: (v: number) => { clock = v; },
    getClock: () => clock,
  };
}

export function seedMachineCredentialFile(
  baseDir: string,
  machineId: string,
  fields: Record<string, unknown> = {},
): string {
  const credPath = credentialFilePathByMachineId(baseDir, machineId);
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  fs.writeFileSync(
    credPath,
    JSON.stringify({
      schemaVersion: 1,
      machineId,
      credential: "cmk_test_123456",
      serverUrl: "https://api.example.test",
      ...fields,
    }),
    { mode: 0o600 },
  );
  return credPath;
}

export function makeStubWsHandlersDeps(
  overrides: Record<string, unknown> = {},
): RegisterDaemonWsHandlersDeps {
  const noop = vi.fn();
  const base = {
    opts: { serverUrl: "https://api.example.test", machineKey: "mk_1" },
    channel: {
      onCommand: noop,
      onOpen: noop,
      onClose: noop,
      onWakeDesiredAdvance: noop,
      setOwnerIngressRejectionHandler: noop,
      reportLocalTriggersResult: noop,
      reportPiiResult: noop,
      reportAccountsResult: noop,
      reportImStatus: noop,
      reportEmailConnectResult: noop,
      reportEmailApproveSendResult: noop,
      reportRuntimeModels: noop,
      reportMachineUpdateStatus: noop,
      reportMachineTunnelRes: noop,
      invalidateAgentWakeCoverage: noop,
    },
    imConnectorManager: {
      handleCommand: vi.fn().mockResolvedValue(undefined),
      hasTrigger: vi.fn().mockReturnValue(false),
      syncTriggers: noop,
      listTriggerConfigs: vi.fn().mockReturnValue([]),
      syncAuthoritativeTriggers: vi.fn().mockResolvedValue(undefined),
    },
    localPiiStore: { manage: noop },
    localTriggers: {},
    inboxAckBeacons: { clearAgent: noop },
    selfSleepScheduler: { cancelForAgent: noop, cancelAll: noop },
    botSync: {
      listMyBotsHttp: vi.fn().mockResolvedValue([]),
      hasBot: vi.fn().mockReturnValue(true),
      handleBotFrame: vi.fn().mockReturnValue(true),
      listBotIds: vi.fn().mockReturnValue([]),
      isBotCacheReady: vi.fn().mockReturnValue(true),
      getEnrolledKey: vi.fn().mockReturnValue(undefined),
      enrollAgent: vi.fn().mockResolvedValue("rk_1"),
    },
    recovery: {
      restoreLocalWork: vi.fn().mockResolvedValue(undefined),
      resyncPendingDiagnostics: vi.fn().mockResolvedValue(undefined),
      bumpServerWakeEpoch: noop,
      bumpLocalMessageEpoch: noop,
      clearInterruptedTurnBestEffort: noop,
      getRestoreEpoch: vi.fn().mockReturnValue(0),
      deliverLocalMessage: vi.fn().mockResolvedValue({ delivered: false }),
      snapshotInterruptedTurnsForShutdown: vi.fn().mockReturnValue([]),
    },
    stopSignal: new AbortController().signal,
    log: { info: noop, warn: noop, error: noop, debug: noop, child: noop },
    isStopping: vi.fn().mockReturnValue(false),
    getManager: vi.fn().mockReturnValue(null),
    getLocalClones: vi.fn().mockReturnValue(null),
    getLivenessReminder: vi.fn().mockReturnValue(null),
    getFollowWatchdog: vi.fn().mockReturnValue(null),
    invalidateAgentUnreadBoundary: noop,
    refreshMachineQuotas: noop,
  };
  const mergePlain = <T extends Record<string, unknown>>(fallback: T, override: unknown): unknown =>
    override && typeof override === "object" && Object.getPrototypeOf(override) === Object.prototype
      ? { ...fallback, ...(override as Record<string, unknown>) }
      : (override ?? fallback);
  return {
    ...base,
    ...overrides,
    channel: mergePlain(base.channel, overrides.channel),
    imConnectorManager: mergePlain(base.imConnectorManager, overrides.imConnectorManager),
    botSync: mergePlain(base.botSync, overrides.botSync),
    recovery: mergePlain(base.recovery, overrides.recovery),
    log: mergePlain(base.log, overrides.log),
  } as unknown as RegisterDaemonWsHandlersDeps;
}

export function createTestControlChannel(opts: {
  ownerIngress?: DaemonGateway;
  managedSlotUpdate?: boolean;
}) {
  const sentFrames: unknown[] = [];
  const handlers: { message?: (raw: string) => void; open?: () => void } = {};
  const fakeWs = {
    readyState: 1,
    send: (raw: string) => { sentFrames.push(JSON.parse(raw)); },
    close: () => {},
    terminate: () => {},
    on: (ev: string, fn: (arg?: unknown) => void) => {
      if (ev === "message") handlers.message = fn as (raw: string) => void;
      if (ev === "open") handlers.open = fn as (arg?: unknown) => void;
    },
    off: () => {},
  };
  const channel = new WsControlChannel({
    url: "ws://127.0.0.1:0",
    webSocketFactory: () => fakeWs as never,
    ownerIngress: opts.ownerIngress,
    managedSlotUpdate: opts.managedSlotUpdate,
  });
  channel.connect();
  handlers.open?.();
  return {
    channel,
    sentFrames,
    pushCommand: async (cmd: HostCommand) => {
      handlers.message?.(JSON.stringify(cmd));
      await new Promise((r) => setImmediate(r));
    },
  };
}
