import type * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { DaemonImTriggerConfig } from "@alook/shared";
import {
  OWNER_AUTH_CERT_DOMAIN,
  OWNER_AUTH_CLOCK_SKEW_MS,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_EPHEMERAL_MAX_TTL_MS,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_ED25519_PUBKEY_RE,
  OWNER_KEY_ID_RE,
  OWNER_REVOCATION_MAX_TTL_MS,
  OWNER_ROOT_ONLY_SCOPES,
  OwnerAuthEnvelopeSchema,
  OwnerDeviceCertSchema,
  OwnerRevocationListSchema,
  buildOwnerSigningInput,
  isBotMessageCertScopes,
  validateOwnerCertStructure,
  type OwnerAuthEnvelope,
  type OwnerAuthErrorCode,
  type OwnerAuthScope,
  type OwnerDeviceCert,
} from "@alook/shared/owner-auth";
import {
  readPrivateRegularFile,
  writePrivateJsonExclusive,
  writePrivateTextAtomic,
} from "../cli/private-json-file.js";
import {
  CompactOwnerJournal,
  OWNER_DELIVERY_KEY_MAX_BYTES,
  OWNER_REPLAY_KEY_MAX_BYTES,
  OWNER_REPLAY_MAX_ENTRIES,
  OWNER_SEEN_KEY_MAX_BYTES,
  computeOwnerKeyIdSync,
  computeOwnerPayloadHashSync,
  computeSha256HexSync,
  generateEd25519KeyPairSync,
  importEd25519PrivateKeySync,
  importEd25519PubKey,
  verifyEd25519Signature,
} from "./owner-crypto-journal.js";
import {
  OwnerSchedulePinSchema,
  fitSchedulePinsToByteLimit,
  scheduleLedgerKey,
  seedSchedulePins,
  upsertSchedulePin,
  verifyScheduledTaskPrompt,
  type SchedulePinPatch,
  type SeedScheduleItem,
} from "./owner-schedule-ledger.js";

export {
  OWNER_REPLAY_MAX_ENTRIES,
  computeOwnerKeyIdSync,
  computeOwnerPayloadHashSync,
  computeSha256HexSync,
  verifyEd25519Signature,
};

const OWNER_TRUST_MAX_BYTES = 256 * 1024;
const TRUST_STAT_TTL_MS = 1_000;
const SAFE_MACHINE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const OwnerImPolicyCeilingSchema = z.strictObject({
  provider: z.enum(["wechat", "gmail"]),
  enabled: z.boolean(),
  name: z.string().max(80),
  accessPolicy: z.enum(["allowlist", "anyone"]),
  allowedSenders: z.array(z.string().max(128)).max(200),
  instruction: z.string().max(500),
  accountEmail: z.string().max(254).nullable().optional(),
  folderOrLabel: z.string().max(128).optional(),
  outboundPolicy: z.enum(["approval_required", "auto_send"]).optional(),
  readScope: z.enum(["allowed_senders", "folder"]).optional(),
});
export type OwnerImPolicyCeiling = z.infer<typeof OwnerImPolicyCeilingSchema>;

const OwnerBotEntrySchema = z.strictObject({
  name: z.string().max(120).optional(),
  description: z.string().max(4096).optional(),
  discriminator: z.string().regex(/^\d{4,}$/).optional(),
});
export type OwnerBotProfilePin = { name: string; description?: string; discriminator?: string };
type OwnerBotEntry = z.infer<typeof OwnerBotEntrySchema>;

const OwnerMachineAuthSchema = z.strictObject({
  keyId: z.string().regex(OWNER_KEY_ID_RE),
  pubKey: z.string().regex(OWNER_ED25519_PUBKEY_RE),
  privKeyPkcs8Base64Url: z.string().min(16).max(256),
  cert: OwnerDeviceCertSchema.optional(),
});
type OwnerMachineAuthRecord = z.infer<typeof OwnerMachineAuthSchema>;

const RawOwnerTrustRecordSchema = z.strictObject({
  version: z.literal(1),
  ownerUserId: z.string().trim().min(1).max(128),
  ownerHandle: z.string().trim().min(1).max(128).optional(),
  ownerRootPubKey: z.string().regex(OWNER_ED25519_PUBKEY_RE),
  rootKeyId: z.string().regex(OWNER_KEY_ID_RE),
  enforcementMode: z.literal("enforced"),
  pinnedAt: z.number().int().nonnegative(),
  revocationRev: z.number().int().nonnegative(),
  revocationIssuedAt: z.number().int().nonnegative().default(0),
  revocationExpiresAt: z.number().int().nonnegative().default(0),
  revokedKeyIds: z.array(z.string().regex(OWNER_KEY_ID_RE)).max(256),
  minRequiredRevocationRev: z.number().int().nonnegative(),
  authorizedBots: z.record(z.string(), OwnerBotEntrySchema).default({}),
  authorizedImPolicies: z.record(z.string(), OwnerImPolicyCeilingSchema).default({}),
  authorizedSchedules: z.record(z.string(), OwnerSchedulePinSchema).default({}),
  schedulesSeeded: z.boolean().default(false),
  machineAuth: OwnerMachineAuthSchema.optional(),
});

export type OwnerTrustRecord = z.infer<typeof RawOwnerTrustRecordSchema>;

export interface OwnerMachineAuthPublicInfo {
  keyId: string;
  pubKey: string;
  certExpiresAt?: number;
}

export interface MachineBotSigner {
  ownerUserId: string;
  keyId: string;
  pubKey: string;
  privKey: crypto.KeyObject;
  cert: OwnerDeviceCert;
  minRevocationRev: number;
}

export type OwnerTrustStatus =
  | { pinned: false; trust: null }
  | { pinned: true; trust: OwnerTrustRecord }
  | { pinned: true; trust: null; corrupt: true };

export type OwnerTrustMutationResult =
  | { ok: true; status: 200; trust: OwnerTrustRecord }
  | { ok: false; status: 400 | 403 | 409 | 500; code: OwnerAuthErrorCode; error: string };

export type OwnerVerifyCommandResult =
  | { ok: true; mode: "unpinned" }
  | { ok: true; mode: "enforced"; signerKind: "root" | "delegated"; keyId: string }
  | { ok: false; code: OwnerAuthErrorCode; error: string };

const toPublicMachineAuth = (ma?: OwnerMachineAuthRecord): OwnerMachineAuthPublicInfo | null =>
  ma ? { keyId: ma.keyId, pubKey: ma.pubKey, ...(ma.cert ? { certExpiresAt: ma.cert.expiresAt } : {}) } : null;

export function stripPrivateMachineAuth(
  trust: OwnerTrustRecord,
): Omit<OwnerTrustRecord, "machineAuth"> & {
  machineAuth?: { keyId: string; pubKey: string; cert?: OwnerDeviceCert };
} {
  if (!trust.machineAuth) return trust;
  const { machineAuth: { keyId, pubKey, cert }, ...rest } = trust;
  return { ...rest, machineAuth: { keyId, pubKey, ...(cert ? { cert } : {}) } };
}

const fail = (code: OwnerAuthErrorCode, error: string): OwnerVerifyCommandResult => ({ ok: false, code, error });
const mutFail = (status: 400 | 403 | 409 | 500, code: OwnerAuthErrorCode, error: string): OwnerTrustMutationResult =>
  ({ ok: false, status, code, error });
const imKey = (botId: string, triggerId: string): string => `${botId}:${triggerId}`;
const normSender = (s: string): string => s.trim().replace(/^@/, "").toLowerCase();
const capBotMap = (bots: Record<string, OwnerBotEntry>): Record<string, OwnerBotEntry> => {
  const keys = Object.keys(bots);
  return keys.length > 256 ? Object.fromEntries(keys.slice(-256).map((k) => [k, bots[k]!])) : bots;
};
const keyIdMatchesPubKey = (pubKey: string, keyId: string): boolean => {
  const imp = importEd25519PubKey(pubKey);
  return Boolean(imp && computeOwnerKeyIdSync(imp.raw) === keyId);
};

function toImCeiling(t: DaemonImTriggerConfig): OwnerImPolicyCeiling {
  return {
    provider: t.provider, enabled: t.enabled, name: t.name, accessPolicy: t.accessPolicy,
    allowedSenders: [...t.allowedSenders], instruction: t.instruction,
    ...(t.accountEmail !== undefined ? { accountEmail: t.accountEmail } : {}),
    ...(t.folderOrLabel !== undefined ? { folderOrLabel: t.folderOrLabel } : {}),
    ...(t.outboundPolicy !== undefined ? { outboundPolicy: t.outboundPolicy } : {}),
    ...(t.readScope !== undefined ? { readScope: t.readScope } : {}),
  };
}

function clampTriggerWithCeiling(t: DaemonImTriggerConfig, c: OwnerImPolicyCeiling): DaemonImTriggerConfig | null {
  if (t.provider !== c.provider) return null;
  const allowedSet = new Set(c.allowedSenders.map(normSender));
  const readScope = c.readScope === "folder"
    ? t.readScope
    : (t.readScope !== undefined ? "allowed_senders" : undefined);
  return {
    ...t,
    name: c.name, enabled: c.enabled ? t.enabled : false, instruction: c.instruction,
    accessPolicy: c.accessPolicy === "anyone" ? t.accessPolicy : "allowlist",
    allowedSenders: t.allowedSenders.filter((sender) => allowedSet.has(normSender(sender))),
    ...(c.accountEmail !== undefined ? { accountEmail: c.accountEmail } : {}),
    ...(readScope === "folder" && c.folderOrLabel !== undefined
      ? { folderOrLabel: c.folderOrLabel }
      : t.folderOrLabel !== undefined ? { folderOrLabel: t.folderOrLabel } : {}),
    ...(t.outboundPolicy !== undefined
      ? { outboundPolicy: c.outboundPolicy === "auto_send" ? t.outboundPolicy : "approval_required" }
      : {}),
    ...(readScope !== undefined ? { readScope } : {}),
  };
}

type LoadedTrust = { state: "unpinned" } | { state: "corrupt" } | { state: "pinned"; trust: OwnerTrustRecord };

export class OwnerTrustStore {
  readonly machineId: string;
  readonly trustFilePath: string;
  readonly journalFilePath: string;
  private readonly nowFn: () => number;
  private readonly journal: CompactOwnerJournal;
  private trustCache: {
    state: LoadedTrust; mtimeMs: number; size: number; ino: number; checkedAt: number;
  } | null = null;
  private revSyncEpoch = 0;
  private revSyncState: "idle" | "syncing" | "synced" | "failed" = "idle";
  private revSyncCompleted = false;
  private cachedMachKey: { encoded: string; key: crypto.KeyObject } | null = null;
  private cachedBotSignerCert: { issuerSig: string; rootPubKey: string; deviceKeyId: string } | null = null;

  constructor(opts: { daemonDir: string; machineId: string; now?: () => number }) {
    if (!SAFE_MACHINE_ID_RE.test(opts.machineId)) throw new Error(`Invalid machineId: ${opts.machineId}`);
    this.machineId = opts.machineId;
    this.trustFilePath = path.join(opts.daemonDir, `${opts.machineId}.owner-trust.json`);
    this.journalFilePath = path.join(opts.daemonDir, `${opts.machineId}.owner-journal.jsonl`);
    this.nowFn = opts.now ?? Date.now;
    this.journal = new CompactOwnerJournal(this.journalFilePath, this.nowFn);
  }

  private loadTrustState(forceStat = false): LoadedTrust {
    const now = Date.now();
    if (!forceStat && this.trustCache && now - this.trustCache.checkedAt < TRUST_STAT_TTL_MS) {
      return this.trustCache.state;
    }
    let st: fs.Stats;
    try { st = fs.lstatSync(this.trustFilePath); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.trustCache = { state: { state: "unpinned" }, mtimeMs: 0, size: 0, ino: 0, checkedAt: now };
        return { state: "unpinned" };
      }
      return { state: "corrupt" };
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size > OWNER_TRUST_MAX_BYTES) return { state: "corrupt" };
    if (this.trustCache?.state.state === "pinned" && this.trustCache.mtimeMs === st.mtimeMs
      && this.trustCache.size === st.size && this.trustCache.ino === st.ino) {
      this.trustCache.checkedAt = now;
      return this.trustCache.state;
    }
    const read = readPrivateRegularFile(this.trustFilePath, OWNER_TRUST_MAX_BYTES);
    if (!read.ok) return read.reason === "not_found" ? { state: "unpinned" } : { state: "corrupt" };
    let parsed: z.ZodSafeParseResult<z.infer<typeof RawOwnerTrustRecordSchema>>;
    try {
      parsed = RawOwnerTrustRecordSchema.safeParse(JSON.parse(read.text));
    } catch {
      return { state: "corrupt" };
    }
    if (!parsed.success) return { state: "corrupt" };
    if (!keyIdMatchesPubKey(parsed.data.ownerRootPubKey, parsed.data.rootKeyId)) return { state: "corrupt" };
    const state: LoadedTrust = { state: "pinned", trust: parsed.data };
    this.trustCache = { state, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, checkedAt: now };
    return state;
  }

  private writeTrustAtomic(record: OwnerTrustRecord): void {
    const serialized = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > OWNER_TRUST_MAX_BYTES) {
      throw new Error("OWNER_TRUST_MAX_BYTES exceeded");
    }
    writePrivateTextAtomic(this.trustFilePath, serialized);
    this.trustCache = null;
    this.cachedBotSignerCert = null;
  }

  private updatePinnedTrust(mutator: (trust: OwnerTrustRecord) => OwnerTrustRecord | null): void {
    const s = this.loadTrustState();
    if (s.state !== "pinned") return;
    const next = mutator(s.trust);
    if (next) this.writeTrustAtomic(next);
  }

  flushJournal(nowMs = this.nowFn()): void { this.journal.flush(nowMs); }

  private createTrustRecord(input: {
    ownerUserId: string;
    ownerRootPubKey: string;
    rootKeyId: string;
    ownerHandle?: string;
    seedBotIds?: readonly string[];
    seedBotProfiles?: Readonly<Record<string, OwnerBotProfilePin>>;
    seedImTriggers?: readonly DaemonImTriggerConfig[];
    preserveFrom?: OwnerTrustRecord;
  }): OwnerTrustRecord {
    const ownerHandle = input.ownerHandle?.trim() || input.preserveFrom?.ownerHandle;
    const prevMa = input.preserveFrom?.machineAuth;
    let authorizedBots: Record<string, OwnerBotEntry> = { ...(input.preserveFrom?.authorizedBots ?? {}) };
    if (input.seedBotIds || input.seedBotProfiles) {
      authorizedBots = {};
      for (const id of input.seedBotIds ?? []) {
        authorizedBots[id] = { ...(input.preserveFrom?.authorizedBots[id] ?? {}) };
      }
      for (const [id, p] of Object.entries(input.seedBotProfiles ?? {})) {
        authorizedBots[id] = { ...(authorizedBots[id] ?? {}), ...p };
      }
      authorizedBots = capBotMap(authorizedBots);
    }
    return {
      version: 1, ownerUserId: input.ownerUserId, ownerRootPubKey: input.ownerRootPubKey,
      ...(ownerHandle ? { ownerHandle } : {}), rootKeyId: input.rootKeyId, enforcementMode: "enforced",
      pinnedAt: this.nowFn(), revocationRev: 0, revocationIssuedAt: 0, revocationExpiresAt: 0,
      revokedKeyIds: [], minRequiredRevocationRev: 0, authorizedBots,
      authorizedImPolicies: input.seedImTriggers
        ? Object.fromEntries(input.seedImTriggers.map((t) => [imKey(t.botId, t.triggerId), toImCeiling(t)]))
        : { ...(input.preserveFrom?.authorizedImPolicies ?? {}) },
      authorizedSchedules: { ...(input.preserveFrom?.authorizedSchedules ?? {}) },
      schedulesSeeded: input.preserveFrom?.schedulesSeeded ?? false,
      ...(prevMa && input.preserveFrom?.ownerUserId === input.ownerUserId
        ? {
          machineAuth: {
            keyId: prevMa.keyId, pubKey: prevMa.pubKey, privKeyPkcs8Base64Url: prevMa.privKeyPkcs8Base64Url,
          },
        }
        : {}),
    };
  }

  private consumeReplayNonce(
    env: Pick<OwnerAuthEnvelope, "scope" | "keyId" | "nonce" | "exp">,
    nowMs: number,
  ): OwnerVerifyCommandResult | null {
    const st = this.journal.load();
    if (st === "corrupt") return fail("OWNER_REPLAY_CORRUPT", "Owner replay ledger is corrupt.");
    for (const [k, exp] of st.replayNonces) if (exp <= nowMs) st.replayNonces.delete(k);
    const replayKey = `${env.scope}\0${env.keyId}\0${env.nonce}`;
    if (Buffer.byteLength(replayKey, "utf8") > OWNER_REPLAY_KEY_MAX_BYTES) {
      return fail("OWNER_SIG_MALFORMED", "Owner signature replay key exceeds limit.");
    }
    if (st.replayNonces.has(replayKey)) return fail("OWNER_SIG_REPLAYED", "Owner signature nonce already used.");
    if (st.replayNonces.size >= OWNER_REPLAY_MAX_ENTRIES) {
      return fail("OWNER_REPLAY_CAPACITY_EXCEEDED", "Owner replay ledger is at capacity.");
    }
    const expUntil = (env.exp ?? nowMs) + OWNER_AUTH_CLOCK_SKEW_MS;
    st.replayNonces.set(replayKey, expUntil);
    this.journal.queue({ k: "r", id: replayKey, e: expUntil });
    this.journal.flush(nowMs);
    return null;
  }

  beginRevocationSyncEpoch(): number {
    this.revSyncEpoch += 1;
    this.revSyncState = "syncing";
    return this.revSyncEpoch;
  }
  markRevocationSyncSucceeded(epoch: number): void {
    if (epoch === this.revSyncEpoch) {
      this.revSyncState = "synced";
      this.revSyncCompleted = true;
    }
  }
  markRevocationSyncFailed(epoch: number): void { if (epoch === this.revSyncEpoch) this.revSyncState = "failed"; }
  isRevocationSyncDegraded(): boolean { return this.revSyncState === "syncing" || this.revSyncState === "failed"; }

  private checkRevocationFreshness(
    trust: OwnerTrustRecord,
    requiredRev: number,
    checkTimeMs: number,
  ): { ok: false; code: OwnerAuthErrorCode; error: string } | null {
    if (this.isRevocationSyncDegraded()) {
      return { ok: false, code: "OWNER_REVOCATION_STALE", error: "Owner revocation sync is pending or failed." };
    }
    if (trust.revocationRev < requiredRev) {
      return { ok: false, code: "OWNER_REVOCATION_STALE", error: "Local revocation list is stale." };
    }
    if (
      (trust.revocationExpiresAt <= 0 && (trust.revocationRev > 0 || this.revSyncCompleted))
      || (trust.revocationExpiresAt > 0 && checkTimeMs > trust.revocationExpiresAt + OWNER_AUTH_CLOCK_SKEW_MS)
    ) {
      return { ok: false, code: "OWNER_REVOCATION_EXPIRED", error: "Owner revocation list expired." };
    }
    return null;
  }

  /** Single unified certificate verifier shared across control commands, messages, and machine bot certs. */
  verifyCertAgainstTrust(
    cert: OwnerDeviceCert,
    trust: OwnerTrustRecord,
    expected: { keyId: string; pubKey?: string; scope: OwnerAuthScope; minRevocationRev?: number },
    checkTimeMs: number,
    opts?: { skipSyncStateCheck?: boolean },
  ): { ok: true } | { ok: false; code: OwnerAuthErrorCode; error: string } {
    if (!opts?.skipSyncStateCheck) {
      const freshErr = this.checkRevocationFreshness(
        trust,
        Math.max(trust.minRequiredRevocationRev, expected.minRevocationRev ?? 0),
        checkTimeMs,
      );
      if (freshErr) return freshErr;
    }
    const fieldCheck = validateOwnerCertStructure(
      cert,
      {
        ownerUserId: trust.ownerUserId,
        pubKey: expected.pubKey,
        keyId: expected.keyId,
        scope: expected.scope,
        issuerKeyId: trust.rootKeyId,
      },
      checkTimeMs,
      keyIdMatchesPubKey,
    );
    if (!fieldCheck.ok) return fieldCheck;
    if (trust.revokedKeyIds.includes(cert.deviceKeyId)) {
      return { ok: false, code: "OWNER_DEVICE_REVOKED", error: "Delegated device key has been revoked." };
    }
    const { issuerSig, ...unsigned } = cert;
    const certInput = buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, unsigned);
    if (!verifyEd25519Signature(trust.ownerRootPubKey, certInput, issuerSig)) {
      return { ok: false, code: "OWNER_CERT_SIG_INVALID", error: "Invalid owner root signature on device cert." };
    }
    return { ok: true };
  }

  pinOwnerHandleIfUnset(handle: string): void {
    const clean = handle.trim().replace(/^@+/, "");
    if (!clean) return;
    this.updatePinnedTrust((trust) => (trust.ownerHandle ? null : { ...trust, ownerHandle: clean }));
  }

  checkAndRecordInboxSeen(
    actorKey: string,
    clientMsgId: string,
    channel: string,
    seq: string,
    iatMs: number,
    opts?: { deferFlush?: boolean },
  ): { ok: true } | { ok: false; code: "OWNER_SIG_REPLAYED" | "OWNER_REPLAY_CORRUPT" } {
    const chLower = channel.trim().toLowerCase();
    const seenKey = `${actorKey}:${clientMsgId}`;
    const deliveryKey = `${actorKey}:${chLower}:${seq}`;
    const watermarkKey = `${actorKey}\0${chLower}`;
    if (
      !clientMsgId
      || Buffer.byteLength(seenKey, "utf8") > OWNER_SEEN_KEY_MAX_BYTES
      || !chLower
      || Buffer.byteLength(deliveryKey, "utf8") > OWNER_DELIVERY_KEY_MAX_BYTES
      || Buffer.byteLength(watermarkKey, "utf8") > OWNER_DELIVERY_KEY_MAX_BYTES
    ) {
      return { ok: false, code: "OWNER_REPLAY_CORRUPT" };
    }
    const seqNum = /^#[1-9]\d{0,11}$/.test(seq) ? Number.parseInt(seq.slice(1), 10) : Number.NaN;
    if (!Number.isSafeInteger(seqNum) || seqNum <= 0) {
      return { ok: false, code: "OWNER_REPLAY_CORRUPT" };
    }
    const st = this.journal.load();
    if (st === "corrupt") return { ok: false, code: "OWNER_REPLAY_CORRUPT" };
    const maxAcked = st.ackedWatermarks.get(watermarkKey) ?? 0;
    if (maxAcked >= seqNum) {
      return { ok: false, code: "OWNER_SIG_REPLAYED" };
    }
    const existing = st.seenMsgs.get(seenKey);
    if (existing !== undefined) {
      if (existing.acked) return { ok: false, code: "OWNER_SIG_REPLAYED" };
      return existing.deliveryKey === deliveryKey ? { ok: true } : { ok: false, code: "OWNER_SIG_REPLAYED" };
    }
    if (iatMs <= st.evictedBeforeIat) return { ok: false, code: "OWNER_SIG_REPLAYED" };
    st.seenMsgs.set(seenKey, { deliveryKey, iat: iatMs });
    this.journal.queue({ k: "m", id: seenKey, d: deliveryKey, t: iatMs });
    this.journal.evictSeenIfFull(st);
    if (!opts?.deferFlush) this.journal.flush();
    return { ok: true };
  }

  recordInboxAckedCursors(
    actorKey: string,
    cursors: ReadonlyArray<{ channel: string; seq: number }>,
    nowMs = this.nowFn(),
  ): void {
    if (!this.isPinned() || cursors.length === 0) return;
    const st = this.journal.load();
    if (st === "corrupt") return;
    const maxByChannel = new Map<string, number>();
    for (const c of cursors) {
      const ch = c.channel.trim().toLowerCase();
      if (!ch || !Number.isSafeInteger(c.seq) || c.seq <= 0) continue;
      maxByChannel.set(ch, Math.max(maxByChannel.get(ch) ?? 0, c.seq));
    }
    if (maxByChannel.size === 0) return;
    let queued = false;
    for (const [ch, seq] of maxByChannel) {
      const key = `${actorKey}\0${ch}`;
      if (Buffer.byteLength(key, "utf8") <= OWNER_DELIVERY_KEY_MAX_BYTES
        && this.journal.setAckWatermark(st, key, seq)) {
        queued = true;
      }
    }
    if (queued) this.journal.flush(nowMs);
  }

  getStatus(): OwnerTrustStatus {
    const s = this.loadTrustState();
    return s.state === "unpinned"
      ? { pinned: false, trust: null }
      : s.state === "corrupt"
        ? { pinned: true, trust: null, corrupt: true }
        : { pinned: true, trust: s.trust };
  }

  isPinned(): boolean { return this.loadTrustState().state !== "unpinned"; }
  hasValidLocalRevocationList(nowMs = this.nowFn()): boolean {
    const s = this.loadTrustState();
    return s.state === "pinned" && s.trust.revocationExpiresAt > nowMs + OWNER_AUTH_CLOCK_SKEW_MS;
  }

  ensureMachineAuthKey(): OwnerMachineAuthPublicInfo | null {
    const s = this.loadTrustState();
    if (s.state !== "pinned") return null;
    if (!s.trust.machineAuth) {
      const created = generateEd25519KeyPairSync();
      this.writeTrustAtomic({ ...s.trust, machineAuth: created });
      return toPublicMachineAuth(created);
    }
    return toPublicMachineAuth(s.trust.machineAuth);
  }

  getMachineAuthPublicInfo(): OwnerMachineAuthPublicInfo | null {
    const s = this.loadTrustState();
    return s.state === "pinned" ? toPublicMachineAuth(s.trust.machineAuth) : null;
  }

  installMachineBotCert(rawCert: unknown, nowMs = this.nowFn()): OwnerTrustMutationResult {
    const s = this.loadTrustState(true);
    if (s.state === "corrupt") return mutFail(500, "OWNER_TRUST_CORRUPT", "Owner trust store is corrupt.");
    if (s.state === "unpinned") return mutFail(409, "OWNER_TRUST_UNPINNED", "Owner trust is not pinned.");
    const { trust } = s;
    if (!trust.machineAuth) return mutFail(409, "OWNER_CERT_INVALID", "Machine bot keypair is not initialized.");
    const parsed = OwnerDeviceCertSchema.safeParse(rawCert);
    if (!parsed.success) return mutFail(400, "OWNER_CERT_INVALID", "Malformed machine bot cert.");
    const cert = parsed.data;
    if (!isBotMessageCertScopes(cert.allowedScopes)) {
      return mutFail(400, "OWNER_CERT_SCOPE_DENIED", "Machine cert allowedScopes must be ['bot:message'].");
    }
    const verdict = this.verifyCertAgainstTrust(
      cert,
      trust,
      { keyId: trust.machineAuth.keyId, pubKey: trust.machineAuth.pubKey, scope: "bot:message" },
      nowMs,
      { skipSyncStateCheck: true },
    );
    if (!verdict.ok) return mutFail(403, verdict.code, verdict.error);
    if (trust.machineAuth.cert?.issuerSig === cert.issuerSig) return { ok: true, status: 200, trust };
    const next: OwnerTrustRecord = { ...trust, machineAuth: { ...trust.machineAuth, cert } };
    this.writeTrustAtomic(next);
    return { ok: true, status: 200, trust: next };
  }

  getMachineBotSigner(nowMs = this.nowFn()): MachineBotSigner | null {
    const s = this.loadTrustState();
    if (s.state !== "pinned" || !s.trust.machineAuth?.cert) return null;
    const { trust } = s;
    const ma = trust.machineAuth!;
    const cert = ma.cert!;
    if (!isBotMessageCertScopes(cert.allowedScopes) || nowMs > cert.expiresAt - 5_000) return null;
    const cached = this.cachedBotSignerCert;
    if (cached && cached.issuerSig === cert.issuerSig && cached.rootPubKey === trust.ownerRootPubKey
      && cached.deviceKeyId === ma.keyId) {
      if (this.checkRevocationFreshness(trust, trust.minRequiredRevocationRev, nowMs)
        || trust.revokedKeyIds.includes(ma.keyId) || nowMs < cert.issuedAt - OWNER_AUTH_CLOCK_SKEW_MS) return null;
    } else {
      const v = this.verifyCertAgainstTrust(
        cert,
        trust,
        { keyId: ma.keyId, pubKey: ma.pubKey, scope: "bot:message" },
        nowMs,
      );
      if (!v.ok) return null;
      this.cachedBotSignerCert = {
        issuerSig: cert.issuerSig,
        rootPubKey: trust.ownerRootPubKey,
        deviceKeyId: ma.keyId,
      };
    }
    if (this.cachedMachKey?.encoded !== ma.privKeyPkcs8Base64Url) {
      const imported = importEd25519PrivateKeySync(ma.privKeyPkcs8Base64Url);
      if (!imported) return null;
      this.cachedMachKey = { encoded: ma.privKeyPkcs8Base64Url, key: imported };
    }
    return {
      ownerUserId: trust.ownerUserId,
      keyId: ma.keyId,
      pubKey: ma.pubKey,
      privKey: this.cachedMachKey.key,
      cert,
      minRevocationRev: trust.revocationRev,
    };
  }

  bumpMinRequiredRevocationRev(rev: number): void {
    this.updatePinnedTrust((t) => (rev > t.minRequiredRevocationRev ? { ...t, minRequiredRevocationRev: rev } : null));
  }

  isBotAuthorized(botId: string): boolean {
    const s = this.loadTrustState();
    return s.state === "unpinned" || (s.state === "pinned" && Object.hasOwn(s.trust.authorizedBots, botId));
  }

  getAuthorizedBotProfile(botId: string): OwnerBotProfilePin | undefined {
    const s = this.loadTrustState();
    const e = s.state === "pinned" ? s.trust.authorizedBots[botId] : undefined;
    return e?.name ? { name: e.name, description: e.description, discriminator: e.discriminator } : undefined;
  }

  recordAuthorizedBot(botId: string, profile?: { name?: string; description?: string; discriminator?: string }): void {
    this.updatePinnedTrust((t) => {
      const prev = t.authorizedBots[botId];
      const entry: OwnerBotEntry = {
        ...((profile?.name ?? prev?.name) ? { name: profile?.name ?? prev?.name } : {}),
        ...((profile?.description !== undefined ? profile.description : prev?.description)
          ? { description: profile?.description !== undefined ? profile.description : prev?.description } : {}),
        ...((profile?.discriminator ?? prev?.discriminator) !== undefined
          ? { discriminator: profile?.discriminator ?? prev?.discriminator } : {}),
      };
      if (prev && prev.name === entry.name && prev.description === entry.description
        && prev.discriminator === entry.discriminator) return null;
      return { ...t, authorizedBots: capBotMap({ ...t.authorizedBots, [botId]: entry }) };
    });
  }

  removeAuthorizedBot(botId: string): void {
    this.updatePinnedTrust((t) => {
      if (!Object.hasOwn(t.authorizedBots, botId)) return null;
      const { [botId]: _removed, ...rest } = t.authorizedBots;
      return { ...t, authorizedBots: rest };
    });
  }

  getAuthorizedImPolicy(botId: string, triggerId: string): OwnerImPolicyCeiling | undefined {
    const s = this.loadTrustState();
    return s.state === "pinned" ? s.trust.authorizedImPolicies[imKey(botId, triggerId)] : undefined;
  }

  recordAuthorizedImPolicy(trigger: DaemonImTriggerConfig): void {
    const key = imKey(trigger.botId, trigger.triggerId);
    this.updatePinnedTrust((t) => ({
      ...t,
      authorizedImPolicies: { ...t.authorizedImPolicies, [key]: toImCeiling(trigger) },
    }));
  }

  applyAuthorizedImDelta(
    botId: string,
    triggerId: string,
    delta: { action: "allow_sender"; senderId: string } | { action: "set_enabled"; enabled: boolean },
  ): OwnerImPolicyCeiling | null {
    let updated: OwnerImPolicyCeiling | null = null;
    const key = imKey(botId, triggerId);
    this.updatePinnedTrust((t) => {
      const prev = t.authorizedImPolicies[key];
      if (!prev) return null;
      updated = delta.action === "set_enabled"
        ? { ...prev, enabled: delta.enabled }
        : {
            ...prev,
            allowedSenders: prev.allowedSenders.some((s) => normSender(s) === normSender(delta.senderId))
              ? prev.allowedSenders
              : [...prev.allowedSenders, delta.senderId].slice(0, 200),
          };
      return { ...t, authorizedImPolicies: { ...t.authorizedImPolicies, [key]: updated } };
    });
    return updated;
  }

  removeAuthorizedImPolicy(botId: string, triggerId: string): void {
    const key = imKey(botId, triggerId);
    this.updatePinnedTrust((t) => {
      if (!Object.hasOwn(t.authorizedImPolicies, key)) return null;
      const { [key]: _removed, ...rest } = t.authorizedImPolicies;
      return { ...t, authorizedImPolicies: rest };
    });
  }

  needsScheduleSeed(): boolean {
    const s = this.loadTrustState();
    return s.state === "pinned" && s.trust.schedulesSeeded !== true;
  }
  recordAuthorizedSchedule(botId: string, scheduleId: string, patch: SchedulePinPatch, isCreate: boolean): void {
    this.updatePinnedTrust((t) => {
      const next = upsertSchedulePin(t.authorizedSchedules, botId, scheduleId, patch, isCreate);
      return next ? fitSchedulePinsToByteLimit({ ...t, authorizedSchedules: next }, OWNER_TRUST_MAX_BYTES) : null;
    });
  }
  seedAuthorizedSchedules(items: readonly SeedScheduleItem[], markSeeded = true): void {
    this.updatePinnedTrust((t) => {
      if (t.schedulesSeeded) return null;
      const next = seedSchedulePins(t.authorizedSchedules, items);
      if (!next && !markSeeded) return null;
      return fitSchedulePinsToByteLimit(
        { ...t, ...(next ? { authorizedSchedules: next } : {}), ...(markSeeded ? { schedulesSeeded: true } : {}) },
        OWNER_TRUST_MAX_BYTES,
      );
    });
  }
  removeAuthorizedSchedule(botId: string, scheduleId: string): void {
    const key = scheduleLedgerKey(botId, scheduleId);
    this.updatePinnedTrust((t) => {
      if (!Object.hasOwn(t.authorizedSchedules, key)) return null;
      const { [key]: _removed, ...rest } = t.authorizedSchedules;
      return { ...t, authorizedSchedules: rest };
    });
  }
  verifyScheduledEvent(botId: string, prompt: string): boolean {
    const s = this.loadTrustState();
    if (s.state === "unpinned") return true;
    if (s.state !== "pinned") return false;
    return verifyScheduledTaskPrompt(prompt, (sid) => s.trust.authorizedSchedules[scheduleLedgerKey(botId, sid)]);
  }

  clampImTriggersForPullSync(triggers: readonly DaemonImTriggerConfig[]): DaemonImTriggerConfig[] {
    const s = this.loadTrustState();
    if (s.state !== "pinned") return s.state === "unpinned" ? [...triggers] : [];
    const out: DaemonImTriggerConfig[] = [];
    for (const t of triggers) {
      const c = s.trust.authorizedImPolicies[imKey(t.botId, t.triggerId)];
      if (!c) {
        if (!t.enabled && t.accessPolicy === "allowlist" && t.allowedSenders.length === 0
          && t.outboundPolicy !== "auto_send" && t.readScope !== "folder" && !t.instruction.trim()) out.push(t);
        continue;
      }
      const clamped = clampTriggerWithCeiling(t, c);
      if (clamped) out.push(clamped);
    }
    return out;
  }

  private seedTrust(mode: "bootstrap" | "rebind", input: {
    ownerUserId: string;
    pubKey: string;
    ownerHandle?: string;
    revocationList?: unknown;
    oldRootAuth?: unknown;
    nativeConfirmed?: boolean;
    seedBotIds?: readonly string[];
    seedBotProfiles?: Readonly<Record<string, OwnerBotProfilePin>>;
    seedImTriggers?: readonly DaemonImTriggerConfig[];
  }): OwnerTrustMutationResult {
    const ownerUserId = input.ownerUserId.trim();
    if (!ownerUserId || ownerUserId.length > 128) return mutFail(400, "OWNER_INVALID_INPUT", "Invalid ownerUserId.");
    const imp = importEd25519PubKey(input.pubKey);
    if (!imp) return mutFail(400, "OWNER_INVALID_INPUT", "Invalid owner root pubKey.");
    const s = this.loadTrustState(true);
    if (mode === "bootstrap") {
      if (s.state === "corrupt") return mutFail(500, "OWNER_TRUST_CORRUPT", "Owner trust store is corrupt.");
      if (s.state === "pinned") {
        return mutFail(409, "OWNER_TRUST_ALREADY_PINNED", "Owner trust is already pinned; use rebind to rotate.");
      }
    } else {
      if (s.state === "corrupt" && input.nativeConfirmed !== true) {
        return mutFail(500, "OWNER_TRUST_CORRUPT", "Owner trust store is corrupt; native confirmation required.");
      }
      if (s.state === "pinned" && input.nativeConfirmed !== true) {
        if (input.oldRootAuth === undefined) {
          return mutFail(
            403,
            "OWNER_REBIND_UNAUTHORIZED",
            "Rebind requires old-root signature or native confirmation.",
          );
        }
        const v = this.verifyCommand({
          envelope: input.oldRootAuth,
          expectedScope: "owner:rebind",
          expectedPayload: { type: "owner:rebind", newOwnerRootPubKey: input.pubKey, ownerUserId },
          requireMachineId: true,
          requireRootOnly: true,
        });
        if (!v.ok) return mutFail(403, v.code, v.error);
      }
    }
    const record = fitSchedulePinsToByteLimit(
      this.createTrustRecord({
        ...input,
        ownerUserId,
        ownerRootPubKey: input.pubKey,
        rootKeyId: computeOwnerKeyIdSync(imp.raw),
        preserveFrom: mode === "rebind" && s.state === "pinned" ? s.trust : undefined,
      }),
      OWNER_TRUST_MAX_BYTES,
    );
    if (Buffer.byteLength(`${JSON.stringify(record)}\n`, "utf8") > OWNER_TRUST_MAX_BYTES) {
      return mutFail(500, "OWNER_TRUST_CORRUPT", "Owner trust store exceeds maximum size.");
    }
    if (mode === "bootstrap") {
      try {
        writePrivateJsonExclusive(this.trustFilePath, record);
      } catch (err) {
        this.trustCache = null;
        return (err as NodeJS.ErrnoException)?.code === "EEXIST"
          ? mutFail(409, "OWNER_TRUST_ALREADY_PINNED", "Owner trust is already pinned; use rebind to rotate.")
          : mutFail(500, "OWNER_TRUST_CORRUPT", "Failed to persist owner trust store.");
      }
      this.trustCache = null;
    } else {
      this.writeTrustAtomic(record);
    }
    if (input.revocationList !== undefined) {
      const revRes = this.applyRevocationList(input.revocationList);
      if (revRes.ok) return revRes;
    }
    return { ok: true, status: 200, trust: record };
  }

  bootstrap(input: {
    ownerUserId: string;
    ownerRootPubKey: string;
    ownerHandle?: string;
    revocationList?: unknown;
    seedBotIds?: readonly string[];
    seedBotProfiles?: Readonly<Record<string, OwnerBotProfilePin>>;
    seedImTriggers?: readonly DaemonImTriggerConfig[];
  }): OwnerTrustMutationResult {
    return this.seedTrust("bootstrap", { ...input, pubKey: input.ownerRootPubKey });
  }

  rebind(input: {
    ownerUserId: string;
    newOwnerRootPubKey: string;
    ownerHandle?: string;
    revocationList?: unknown;
    oldRootAuth?: unknown;
    nativeConfirmed?: boolean;
    seedBotIds?: readonly string[];
    seedBotProfiles?: Readonly<Record<string, OwnerBotProfilePin>>;
    seedImTriggers?: readonly DaemonImTriggerConfig[];
  }): OwnerTrustMutationResult {
    return this.seedTrust("rebind", { ...input, pubKey: input.newOwnerRootPubKey });
  }

  applyRevocationList(rawList: unknown): OwnerTrustMutationResult {
    const s = this.loadTrustState(true);
    if (s.state === "corrupt") return mutFail(500, "OWNER_TRUST_CORRUPT", "Owner trust store is corrupt.");
    if (s.state === "unpinned") return mutFail(409, "OWNER_TRUST_UNPINNED", "Owner trust is not pinned.");
    const parsed = OwnerRevocationListSchema.safeParse(rawList);
    if (!parsed.success) return mutFail(400, "OWNER_SIG_MALFORMED", "Malformed owner revocation list.");
    const list = parsed.data;
    const { trust } = s;
    if (list.ownerUserId !== trust.ownerUserId) return mutFail(403, "OWNER_USER_MISMATCH", "ownerUserId mismatch.");
    if (list.issuerKeyId !== trust.rootKeyId) return mutFail(403, "OWNER_UNTRUSTED_SIGNER", "issuerKeyId mismatch.");
    if (list.issuedAt > this.nowFn() + OWNER_AUTH_CLOCK_SKEW_MS) {
      return mutFail(400, "OWNER_CLOCK_SKEW", "Revocation list issuedAt is in the future.");
    }
    if (list.expiresAt < list.issuedAt || list.expiresAt - list.issuedAt > OWNER_REVOCATION_MAX_TTL_MS) {
      return mutFail(400, "OWNER_TTL_EXCEEDED", "Revocation list TTL invalid or exceeds 7 days.");
    }
    const { issuerSig, ...unsigned } = list;
    const revInput = buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, unsigned);
    if (!verifyEd25519Signature(trust.ownerRootPubKey, revInput, issuerSig)) {
      return mutFail(403, "OWNER_SIG_INVALID", "Invalid revocation list signature.");
    }
    const sameRev = list.rev === trust.revocationRev;
    const dedupIds = [...new Set(list.revokedKeyIds)];
    const sameRevokedKeys = dedupIds.length === trust.revokedKeyIds.length
      && dedupIds.every((id) => trust.revokedKeyIds.includes(id));
    if (
      sameRev
      && list.issuedAt === trust.revocationIssuedAt
      && list.expiresAt === trust.revocationExpiresAt
      && sameRevokedKeys
    ) {
      if (list.expiresAt > this.nowFn() + OWNER_AUTH_CLOCK_SKEW_MS) {
        this.revSyncEpoch += 1;
        this.revSyncState = "synced";
        this.revSyncCompleted = true;
      }
      return { ok: true, status: 200, trust };
    }
    const fresherSameRev = sameRev
      && list.issuedAt >= trust.revocationIssuedAt
      && list.expiresAt >= trust.revocationExpiresAt
      && (list.issuedAt > trust.revocationIssuedAt || list.expiresAt > trust.revocationExpiresAt);
    if (list.rev < trust.revocationRev || (sameRev && !fresherSameRev)) {
      return mutFail(409, "OWNER_REVOCATION_STALE", `Revocation rev ${list.rev} <= ${trust.revocationRev}.`);
    }
    const next: OwnerTrustRecord = {
      ...trust,
      revocationRev: list.rev,
      revocationIssuedAt: list.issuedAt,
      revocationExpiresAt: list.expiresAt,
      revokedKeyIds: [...new Set(list.revokedKeyIds)],
    };
    this.writeTrustAtomic(next);
    this.revSyncEpoch += 1;
    this.revSyncState = "synced";
    this.revSyncCompleted = true;
    return { ok: true, status: 200, trust: next };
  }

  verifyCommand(input: {
    envelope: unknown;
    expectedScope: OwnerAuthScope;
    expectedPayload: unknown;
    alternateExpectedPayloads?: readonly unknown[];
    requireMachineId?: boolean;
    requireRootOnly?: boolean;
    now?: number;
  }): OwnerVerifyCommandResult {
    const nowMs = input.now ?? this.nowFn();
    const state = this.loadTrustState(true);
    if (state.state === "corrupt") return fail("OWNER_TRUST_CORRUPT", "Owner trust store is corrupt.");
    if (state.state === "unpinned" && input.envelope === undefined) return { ok: true, mode: "unpinned" };
    if (input.envelope === undefined) return fail("OWNER_SIG_REQUIRED", "Owner signature is required.");
    const parsed = OwnerAuthEnvelopeSchema.safeParse(input.envelope);
    if (!parsed.success) return fail("OWNER_SIG_MALFORMED", "Malformed ownerAuth envelope.");
    const env = parsed.data;
    if (!env.pubKey || env.exp === undefined) {
      return fail("OWNER_SIG_MALFORMED", "Control envelope requires pubKey and exp.");
    }
    const envPubKey = env.pubKey;
    const envExp = env.exp;
    if ((input.requireMachineId && env.machineId !== this.machineId)
      || (env.machineId !== undefined && env.machineId !== this.machineId)) {
      return fail("OWNER_MACHINE_MISMATCH", "Envelope machineId mismatch.");
    }
    if (env.scope !== input.expectedScope) return fail("OWNER_SCOPE_MISMATCH", "Envelope scope mismatch.");
    if (envExp < env.iat || envExp - env.iat > OWNER_AUTH_EPHEMERAL_MAX_TTL_MS) {
      return fail("OWNER_TTL_EXCEEDED", "Envelope TTL exceeded.");
    }
    if (env.iat > nowMs + OWNER_AUTH_CLOCK_SKEW_MS) return fail("OWNER_CLOCK_SKEW", "Envelope iat exceeds skew.");
    if (nowMs > envExp + OWNER_AUTH_CLOCK_SKEW_MS) return fail("OWNER_SIG_EXPIRED", "Envelope signature expired.");
    const payloads = [input.expectedPayload, ...(input.alternateExpectedPayloads ?? [])];
    if (!payloads.some((p) => computeOwnerPayloadHashSync(p) === env.payloadHash)) {
      return fail("OWNER_PAYLOAD_HASH_MISMATCH", "Envelope payloadHash mismatch.");
    }
    if (!keyIdMatchesPubKey(envPubKey, env.keyId)) return fail("OWNER_KEY_ID_MISMATCH", "Envelope keyId mismatch.");
    const rootOnly = input.requireRootOnly
      || (OWNER_ROOT_ONLY_SCOPES as readonly string[]).includes(input.expectedScope);
    if (env.cert && rootOnly) {
      return fail("OWNER_ROOT_REQUIRED", "Root owner signature is required for this command.");
    }
    const ctrlInput = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
      v: env.v, keyId: env.keyId, ownerUserId: env.ownerUserId, machineId: env.machineId || undefined,
      scope: env.scope, nonce: env.nonce, iat: env.iat, exp: envExp,
      payloadHash: env.payloadHash, minRevocationRev: env.minRevocationRev,
    });
    if (state.state === "unpinned") {
      if (env.cert) {
        const certCheck = validateOwnerCertStructure(
          env.cert,
          { ownerUserId: env.ownerUserId, pubKey: envPubKey, keyId: env.keyId, scope: input.expectedScope },
          nowMs,
          keyIdMatchesPubKey,
        );
        if (!certCheck.ok) return certCheck;
      }
      return verifyEd25519Signature(envPubKey, ctrlInput, env.sig)
        ? { ok: true, mode: "unpinned" }
        : fail("OWNER_SIG_INVALID", "Invalid ownerAuth signature.");
    }
    const { trust } = state;
    if (env.ownerUserId !== trust.ownerUserId) return fail("OWNER_USER_MISMATCH", "Envelope ownerUserId mismatch.");
    const signerKind: "root" | "delegated" = env.cert ? "delegated" : "root";
    const verifyPubKey = env.cert ? env.cert.devicePubKey : trust.ownerRootPubKey;
    if (!env.cert) {
      if (envPubKey !== trust.ownerRootPubKey || env.keyId !== trust.rootKeyId) {
        return fail("OWNER_UNTRUSTED_SIGNER", "Signer does not match pinned owner root key.");
      }
    } else {
      const certVerdict = this.verifyCertAgainstTrust(env.cert, trust, {
        keyId: env.keyId, pubKey: envPubKey, scope: input.expectedScope, minRevocationRev: env.minRevocationRev,
      }, nowMs);
      if (!certVerdict.ok) return fail(certVerdict.code, certVerdict.error);
    }
    if (!verifyEd25519Signature(verifyPubKey, ctrlInput, env.sig)) {
      return fail("OWNER_SIG_INVALID", "Invalid ownerAuth signature.");
    }
    const replayErr = this.consumeReplayNonce(env, nowMs);
    if (replayErr) return replayErr;
    if (signerKind === "root" && env.minRevocationRev !== undefined
      && env.minRevocationRev > trust.minRequiredRevocationRev) {
      this.writeTrustAtomic({ ...trust, minRequiredRevocationRev: env.minRevocationRev });
    }
    return { ok: true, mode: "enforced", signerKind, keyId: env.keyId };
  }
}
