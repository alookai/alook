import type * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { DaemonImTriggerConfig } from "@alook/shared";
import {
  OWNER_AUTH_CERT_DOMAIN, OWNER_AUTH_CLOCK_SKEW_MS, OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_EPHEMERAL_MAX_TTL_MS, OWNER_AUTH_REVOKE_DOMAIN, OWNER_ED25519_PUBKEY_RE,
  OWNER_KEY_ID_RE, OWNER_REVOCATION_MAX_TTL_MS, OWNER_ROOT_ONLY_SCOPES,
  OwnerAuthEnvelopeSchema, OwnerDeviceCertSchema, OwnerRevocationListSchema,
  buildOwnerSigningInput, isBotMessageCertScopes, normalizeOwnerHandle, validateOwnerCertStructure,
  type OwnerAuthEnvelope, type OwnerAuthErrorCode, type OwnerAuthScope, type OwnerDeviceCert,
} from "@alook/shared/owner-auth";
import { readPrivateRegularFile, writePrivateJsonExclusive, writePrivateTextAtomic } from "../cli/private-json-file.js";
import {
  CompactOwnerJournal, computeOwnerKeyIdSync, computeOwnerPayloadHashSync, computeSha256HexSync,
  generateEd25519KeyPairSync, importEd25519PrivateKeySync, importEd25519PubKey, verifyEd25519Signature,
} from "./owner-crypto-journal.js";
import {
  OwnerSchedulePinSchema, fitSchedulePinsToByteLimit, scheduleLedgerKey, seedSchedulePins,
  upsertSchedulePin, verifyScheduledTaskPrompt, type SchedulePinPatch, type SeedScheduleItem,
} from "./owner-schedule-ledger.js";

export { computeOwnerKeyIdSync, computeOwnerPayloadHashSync, computeSha256HexSync };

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
  replyMode: z.enum(["ask_first", "draft_only", "read_only"]).optional(),
  readScope: z.enum(["allowed_senders", "folder"]).optional(),
});
export type OwnerImPolicyCeiling = z.infer<typeof OwnerImPolicyCeilingSchema>;

const OwnerBotEntrySchema = z.strictObject({
  name: z.string().max(120).optional(),
  description: z.string().max(4096).optional(),
  discriminator: z.string().regex(/^\d{4,}$/).optional(),
  profileSignedAt: z.number().int().nonnegative().optional(),
});
export type OwnerBotProfilePin = {
  name: string;
  description?: string;
  discriminator?: string;
  profileSignedAt?: number;
};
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
  deletedBotTombstones: z.record(z.string(), z.number().int().nonnegative()).optional(),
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
  | { ok: true; status: 200; trust: OwnerTrustRecord; machineAuthRotated?: boolean }
  | { ok: false; status: 400 | 403 | 409 | 500; code: OwnerAuthErrorCode; error: string };

export type OwnerVerifyCommandResult =
  | { ok: true; mode: "unpinned" }
  | { ok: true; mode: "enforced"; signerKind: "root" | "delegated"; keyId: string }
  | { ok: false; code: OwnerAuthErrorCode; error: string };

const toPublicMachineAuth = (
  ma?: OwnerMachineAuthRecord,
  revokedKeyIds?: readonly string[],
): OwnerMachineAuthPublicInfo | null => {
  if (!ma) return null;
  const revoked = revokedKeyIds?.includes(ma.keyId) === true;
  return {
    keyId: ma.keyId,
    pubKey: ma.pubKey,
    ...(ma.cert && !revoked ? { certExpiresAt: ma.cert.expiresAt } : {}),
  };
};

export const toMachineBotWireFields = (
  ma?: OwnerMachineAuthPublicInfo | null,
): { machineBotKeyId?: string; machineBotPubKey?: string; machineBotCertExpiresAt?: number } =>
  ma ? {
    machineBotKeyId: ma.keyId, machineBotPubKey: ma.pubKey,
    ...(ma.certExpiresAt !== undefined ? { machineBotCertExpiresAt: ma.certExpiresAt } : {}),
  } : {};

export function stripPrivateMachineAuth(
  trust: OwnerTrustRecord,
): Omit<OwnerTrustRecord, "machineAuth"> & { machineAuth?: { keyId: string; pubKey: string; cert?: OwnerDeviceCert } } {
  if (!trust.machineAuth) return trust;
  const { machineAuth: { keyId, pubKey, cert }, ...rest } = trust;
  return { ...rest, machineAuth: { keyId, pubKey, ...(cert ? { cert } : {}) } };
}

const fail = (code: OwnerAuthErrorCode, error: string): OwnerVerifyCommandResult => ({ ok: false, code, error });
const mutFail = (
  status: 400 | 403 | 409 | 500, code: OwnerAuthErrorCode, error: string,
): Extract<OwnerTrustMutationResult, { ok: false }> => ({ ok: false, status, code, error });
const imKey = (botId: string, triggerId: string): string => `${botId}:${triggerId}`;
const normSender = (s: string): string => normalizeOwnerHandle(s) ?? "";
const capBotMap = (bots: Record<string, OwnerBotEntry>): Record<string, OwnerBotEntry> => {
  const keys = Object.keys(bots);
  return keys.length > 256 ? Object.fromEntries(keys.slice(-256).map((k) => [k, bots[k]!])) : bots;
};
const capTombstones = (m: Record<string, number>): Record<string, number> => {
  const entries = Object.entries(m);
  return entries.length > 512 ? Object.fromEntries(entries.sort((a, b) => a[1] - b[1]).slice(-512)) : m;
};
const readTomb = (m: Record<string, number> | undefined, k: string) => (m && Object.hasOwn(m, k) ? m[k] : undefined);
const keyIdMatchesPubKey = (pubKey: string, keyId: string): boolean => {
  const imp = importEd25519PubKey(pubKey);
  return Boolean(imp && computeOwnerKeyIdSync(imp.raw) === keyId);
};

export type ImPolicyDelta =
  | { action: "allow_sender"; senderId: string }
  | { action: "set_enabled"; enabled: boolean };

export function pickImCeilingFields(
  t: Pick<
    OwnerImPolicyCeiling,
    "provider" | "enabled" | "name" | "accessPolicy" | "allowedSenders" | "instruction"
    | "accountEmail" | "folderOrLabel" | "outboundPolicy" | "replyMode" | "readScope"
  >,
): OwnerImPolicyCeiling {
  return {
    provider: t.provider, enabled: t.enabled, name: t.name, accessPolicy: t.accessPolicy,
    allowedSenders: [...t.allowedSenders], instruction: t.instruction,
    ...(t.accountEmail !== undefined ? { accountEmail: t.accountEmail } : {}),
    ...(t.folderOrLabel !== undefined ? { folderOrLabel: t.folderOrLabel } : {}),
    ...(t.outboundPolicy !== undefined ? { outboundPolicy: t.outboundPolicy } : {}),
    ...(t.replyMode !== undefined ? { replyMode: t.replyMode } : {}),
    ...(t.readScope !== undefined ? { readScope: t.readScope } : {}),
  };
}

export function applyImDeltaToCeiling(prev: OwnerImPolicyCeiling, delta: ImPolicyDelta): OwnerImPolicyCeiling {
  if (delta.action === "set_enabled") return { ...prev, enabled: delta.enabled };
  const target = normSender(delta.senderId);
  const allowedSenders = prev.allowedSenders.some((s) => normSender(s) === target)
    ? prev.allowedSenders
    : [...prev.allowedSenders, delta.senderId].slice(0, 200);
  return { ...prev, allowedSenders };
}

interface OwnerTrustSeedBase {
  ownerUserId: string;
  ownerHandle?: string;
  revocationList?: unknown;
  seedBotIds?: readonly string[];
  seedBotProfiles?: Readonly<Record<string, OwnerBotProfilePin>>;
  seedImTriggers?: readonly DaemonImTriggerConfig[];
}

export const REPLY_MODE_RANK = { read_only: 0, draft_only: 1, ask_first: 2 } as const;

function clampTriggerWithCeiling(t: DaemonImTriggerConfig, c: OwnerImPolicyCeiling): DaemonImTriggerConfig | null {
  if (t.provider !== c.provider) return null;
  const allowedSet = new Set(c.allowedSenders.map(normSender));
  const readScope = c.readScope === "folder"
    ? t.readScope
    : (t.readScope !== undefined ? "allowed_senders" : undefined);
  const clampedReplyMode = c.replyMode !== undefined
    ? (REPLY_MODE_RANK[t.replyMode ?? "ask_first"] > REPLY_MODE_RANK[c.replyMode]
        ? c.replyMode
        : (t.replyMode ?? "ask_first"))
    : t.replyMode;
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
    ...(clampedReplyMode !== undefined ? { replyMode: clampedReplyMode } : {}),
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
    state: LoadedTrust; mtimeNs: bigint; size: bigint; ino: bigint; checkedAt: number;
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
    let st: fs.BigIntStats;
    try { st = fs.lstatSync(this.trustFilePath, { bigint: true }); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.trustCache = { state: { state: "unpinned" }, mtimeNs: 0n, size: 0n, ino: 0n, checkedAt: now };
        return { state: "unpinned" };
      }
      return { state: "corrupt" };
    }
    if (!st.isFile() || st.isSymbolicLink() || Number(st.size) > OWNER_TRUST_MAX_BYTES) return { state: "corrupt" };
    if (this.trustCache?.state.state === "pinned" && this.trustCache.mtimeNs === st.mtimeNs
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
    this.trustCache = { state, mtimeNs: st.mtimeNs, size: st.size, ino: st.ino, checkedAt: now };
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
    try {
      const st = fs.lstatSync(this.trustFilePath, { bigint: true });
      if (!st.isFile() || st.size !== BigInt(Buffer.byteLength(serialized, "utf8"))) return;
      const state: LoadedTrust = { state: "pinned", trust: record };
      this.trustCache = { state, mtimeNs: st.mtimeNs, size: st.size, ino: st.ino, checkedAt: Date.now() };
    } catch {}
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
      ...(input.preserveFrom?.deletedBotTombstones
        ? { deletedBotTombstones: { ...input.preserveFrom.deletedBotTombstones } } : {}),
      authorizedImPolicies: input.seedImTriggers
        ? Object.fromEntries(input.seedImTriggers.map((t) => [imKey(t.botId, t.triggerId), pickImCeilingFields(t)]))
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

  private markRevSynced(): void {
    this.revSyncEpoch += 1;
    this.revSyncState = "synced";
    this.revSyncCompleted = true;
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
    opts?: { skipSyncStateCheck?: boolean; certCheckTimeMs?: number },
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
      opts?.certCheckTimeMs ?? checkTimeMs,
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
    return this.journal.checkAndRecordInboxSeen(actorKey, clientMsgId, channel, seq, iatMs, opts);
  }

  recordInboxAckedCursors(
    actorKey: string,
    cursors: ReadonlyArray<{ channel: string; seq: number }>,
    nowMs = this.nowFn(),
  ): void {
    if (!this.isPinned() || cursors.length === 0) return;
    this.journal.recordAckedCursors(actorKey, cursors, nowMs);
  }

  getStatus(forceStat = false): OwnerTrustStatus {
    const s = this.loadTrustState(forceStat);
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
    const ma = s.trust.machineAuth;
    if (!ma || s.trust.revokedKeyIds.includes(ma.keyId)) {
      const created = generateEd25519KeyPairSync();
      this.writeTrustAtomic({ ...s.trust, machineAuth: created });
      this.cachedMachKey = null;
      return toPublicMachineAuth(created);
    }
    return toPublicMachineAuth(ma, s.trust.revokedKeyIds);
  }

  getMachineAuthPublicInfo(): OwnerMachineAuthPublicInfo | null {
    const s = this.loadTrustState();
    return s.state === "pinned" ? toPublicMachineAuth(s.trust.machineAuth, s.trust.revokedKeyIds) : null;
  }

  validateMachineBotCert(
    rawCert: unknown,
    nowMs = this.nowFn(),
  ):
    | { ok: true; trust: OwnerTrustRecord; cert: OwnerDeviceCert; unchanged: boolean }
    | { ok: false; status: 400 | 403 | 409 | 500; code: OwnerAuthErrorCode; error: string } {
    const s = this.loadTrustState(true);
    if (s.state === "corrupt") return mutFail(500, "OWNER_TRUST_CORRUPT", "Owner trust store is corrupt.");
    if (s.state === "unpinned") return mutFail(409, "OWNER_TRUST_UNPINNED", "Owner trust is not pinned.");
    const { trust } = s;
    const ma = trust.machineAuth;
    if (!ma) return mutFail(409, "OWNER_CERT_INVALID", "Machine bot keypair is not initialized.");
    const parsed = OwnerDeviceCertSchema.safeParse(rawCert);
    if (!parsed.success) return mutFail(400, "OWNER_CERT_INVALID", "Malformed machine bot cert.");
    const cert = parsed.data;
    if (!isBotMessageCertScopes(cert.allowedScopes)) {
      return mutFail(400, "OWNER_CERT_SCOPE_DENIED", "Machine cert allowedScopes must be ['bot:message'].");
    }
    const verdict = this.verifyCertAgainstTrust(
      cert,
      trust,
      { keyId: ma.keyId, pubKey: ma.pubKey, scope: "bot:message" },
      nowMs,
      { skipSyncStateCheck: true },
    );
    if (!verdict.ok) return mutFail(403, verdict.code, verdict.error);
    if (ma.cert?.issuerSig === cert.issuerSig) return { ok: true, trust, cert, unchanged: true };
    const prev = ma.cert;
    if (prev && (cert.issuedAt < prev.issuedAt || cert.expiresAt < prev.expiresAt)) {
      return mutFail(409, "OWNER_CERT_INVALID", "Machine bot cert downgrade rejected.");
    }
    return { ok: true, trust, cert, unchanged: false };
  }

  installMachineBotCert(rawCert: unknown, nowMs = this.nowFn()): OwnerTrustMutationResult {
    const v = this.validateMachineBotCert(rawCert, nowMs);
    if (!v.ok) return v;
    if (v.unchanged) return { ok: true, status: 200, trust: v.trust };
    const next: OwnerTrustRecord = { ...v.trust, machineAuth: { ...v.trust.machineAuth!, cert: v.cert } };
    this.writeTrustAtomic(next);
    return { ok: true, status: 200, trust: next };
  }

  getMachineBotSigner(
    nowMs = this.nowFn(), opts?: { forRenewal?: boolean; renewWindowMs?: number },
  ): MachineBotSigner | null {
    const s = this.loadTrustState();
    if (s.state !== "pinned" || !s.trust.machineAuth?.cert) return null;
    const { trust } = s;
    const ma = trust.machineAuth!;
    const cert = ma.cert!;
    if (!isBotMessageCertScopes(cert.allowedScopes)) return null;
    if (opts?.forRenewal) {
      if (trust.revokedKeyIds.includes(ma.keyId)) return null;
      if (nowMs >= cert.expiresAt + 30 * 86_400_000 + OWNER_AUTH_CLOCK_SKEW_MS) return null;
      const renewWindowMs = opts.renewWindowMs ?? 7 * 86_400_000;
      if (cert.expiresAt > nowMs && cert.expiresAt - nowMs >= renewWindowMs) return null;
    } else {
      if (nowMs > cert.expiresAt - 5_000) return null;
      const c = this.cachedBotSignerCert;
      if (c && c.issuerSig === cert.issuerSig && c.rootPubKey === trust.ownerRootPubKey && c.deviceKeyId === ma.keyId) {
        if (this.checkRevocationFreshness(trust, trust.minRequiredRevocationRev, nowMs)
          || trust.revokedKeyIds.includes(ma.keyId) || nowMs < cert.issuedAt - OWNER_AUTH_CLOCK_SKEW_MS) return null;
      } else {
        const exp = { keyId: ma.keyId, pubKey: ma.pubKey, scope: "bot:message" as const };
        if (!this.verifyCertAgainstTrust(cert, trust, exp, nowMs).ok) return null;
        this.cachedBotSignerCert = {
          issuerSig: cert.issuerSig, rootPubKey: trust.ownerRootPubKey, deviceKeyId: ma.keyId,
        };
      }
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

  verifyEnvelopeSignature(
    env: Pick<OwnerAuthEnvelope, "keyId" | "pubKey" | "cert" | "sig" | "minRevocationRev">,
    trust: OwnerTrustRecord,
    expectedScope: OwnerAuthScope,
    signingInput: string,
    nowMs: number,
    opts?: { skipRevBump?: boolean; certCheckTimeMs?: number },
  ): { ok: true; signerKind: "root" | "delegated" } | { ok: false; code: OwnerAuthErrorCode; error: string } {
    const signerKind: "root" | "delegated" = env.cert ? "delegated" : "root";
    const verifyPubKey = env.cert ? env.cert.devicePubKey : trust.ownerRootPubKey;
    if (!env.cert) {
      if (env.keyId !== trust.rootKeyId || (env.pubKey && env.pubKey !== trust.ownerRootPubKey)) {
        return { ok: false, code: "OWNER_UNTRUSTED_SIGNER", error: "Signer does not match pinned owner root key." };
      }
    } else {
      const certVerdict = this.verifyCertAgainstTrust(
        env.cert,
        trust,
        { keyId: env.keyId, pubKey: env.pubKey, scope: expectedScope, minRevocationRev: env.minRevocationRev },
        nowMs,
        opts?.certCheckTimeMs !== undefined ? { certCheckTimeMs: opts.certCheckTimeMs } : undefined,
      );
      if (!certVerdict.ok) return certVerdict;
    }
    if (!verifyEd25519Signature(verifyPubKey, signingInput, env.sig)) {
      return { ok: false, code: "OWNER_SIG_INVALID", error: "Invalid ownerAuth signature." };
    }
    if (
      !opts?.skipRevBump && signerKind === "root"
      && env.minRevocationRev !== undefined && env.minRevocationRev > trust.minRequiredRevocationRev
    ) {
      this.writeTrustAtomic({ ...trust, minRequiredRevocationRev: env.minRevocationRev });
    }
    return { ok: true, signerKind };
  }

  isBotAuthorized(botId: string): boolean {
    const s = this.loadTrustState();
    return s.state === "unpinned" || (s.state === "pinned" && Object.hasOwn(s.trust.authorizedBots, botId));
  }

  getAuthorizedBotProfile(botId: string): OwnerBotProfilePin | undefined {
    const s = this.loadTrustState();
    const e = s.state === "pinned" ? s.trust.authorizedBots[botId] : undefined;
    return e?.name
      ? {
          name: e.name,
          description: e.description,
          discriminator: e.discriminator,
          ...(e.profileSignedAt !== undefined ? { profileSignedAt: e.profileSignedAt } : {}),
        }
      : undefined;
  }

  getDeletedBotTombstone(botId: string): number | undefined {
    const s = this.loadTrustState();
    return s.state === "pinned" ? readTomb(s.trust.deletedBotTombstones, botId) : undefined;
  }

  recordAuthorizedBot(
    botId: string,
    profile?: { name?: string; description?: string; discriminator?: string; profileSignedAt?: number },
  ): void {
    this.updatePinnedTrust((t) => {
      const prev = t.authorizedBots[botId];
      const nextDesc = profile?.description !== undefined ? profile.description : prev?.description;
      const nextDisc = prev?.discriminator ?? profile?.discriminator;
      const nextSignedAt = profile?.profileSignedAt !== undefined
        ? Math.max(prev?.profileSignedAt ?? 0, profile.profileSignedAt)
        : prev?.profileSignedAt;
      const entry: OwnerBotEntry = {
        ...((profile?.name ?? prev?.name) ? { name: profile?.name ?? prev?.name } : {}),
        ...(nextDesc ? { description: nextDesc } : {}),
        ...(nextDisc !== undefined ? { discriminator: nextDisc } : {}),
        ...(nextSignedAt !== undefined ? { profileSignedAt: nextSignedAt } : {}),
      };
      const tomb = readTomb(t.deletedBotTombstones, botId);
      const clearTomb = tomb !== undefined
        && profile?.profileSignedAt !== undefined && profile.profileSignedAt > tomb;
      if (!clearTomb && prev && prev.name === entry.name && prev.description === entry.description
        && prev.discriminator === entry.discriminator && prev.profileSignedAt === entry.profileSignedAt) return null;
      let next = t;
      if (clearTomb && t.deletedBotTombstones) {
        const { [botId]: _cleared, ...restTombs } = t.deletedBotTombstones;
        next = { ...t, deletedBotTombstones: restTombs };
      }
      return { ...next, authorizedBots: capBotMap({ ...t.authorizedBots, [botId]: entry }) };
    });
  }

  removeAuthorizedBot(botId: string, deletedAtMs?: number): void {
    this.updatePinnedTrust((t) => {
      const hadBot = Object.hasOwn(t.authorizedBots, botId);
      const prevTs = readTomb(t.deletedBotTombstones, botId);
      const nextTs = typeof deletedAtMs === "number" && Number.isFinite(deletedAtMs) && deletedAtMs >= 0
        ? Math.max(prevTs ?? 0, Math.trunc(deletedAtMs)) : undefined;
      const tombChanged = nextTs !== undefined && nextTs !== prevTs;
      if (!hadBot && !tombChanged) return null;
      const { [botId]: _removed, ...rest } = t.authorizedBots;
      const tombstones = tombChanged
        ? capTombstones({ ...(t.deletedBotTombstones ?? {}), [botId]: nextTs })
        : undefined;
      return { ...t, authorizedBots: rest, ...(tombstones ? { deletedBotTombstones: tombstones } : {}) };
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
      authorizedImPolicies: { ...t.authorizedImPolicies, [key]: pickImCeilingFields(trigger) },
    }));
  }

  applyAuthorizedImDelta(botId: string, triggerId: string, delta: ImPolicyDelta): OwnerImPolicyCeiling | null {
    let updated: OwnerImPolicyCeiling | null = null;
    const key = imKey(botId, triggerId);
    this.updatePinnedTrust((t) => {
      const prev = t.authorizedImPolicies[key];
      if (!prev) return null;
      updated = applyImDeltaToCeiling(prev, delta);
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
  seedAuthorizedSchedules(items: readonly SeedScheduleItem[]): void {
    this.updatePinnedTrust((t) => {
      if (t.schedulesSeeded) return null;
      const next = seedSchedulePins(t.authorizedSchedules, items);
      return fitSchedulePinsToByteLimit(
        { ...t, ...(next ? { authorizedSchedules: next } : {}), schedulesSeeded: true },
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
  consumeOneTimeSchedule(botId: string, scheduleId: string): void {
    const key = scheduleLedgerKey(botId, scheduleId);
    this.updatePinnedTrust((t) => {
      const pin = t.authorizedSchedules[key];
      if (!pin || pin.isRecurring !== false) return null;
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

  private seedTrust(
    mode: "bootstrap" | "rebind",
    input: OwnerTrustSeedBase & { pubKey: string; oldRootAuth?: unknown; nativeConfirmed?: boolean },
  ): OwnerTrustMutationResult {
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

  bootstrap(input: OwnerTrustSeedBase & { ownerRootPubKey: string }): OwnerTrustMutationResult {
    return this.seedTrust("bootstrap", { ...input, pubKey: input.ownerRootPubKey });
  }

  rebind(
    input: OwnerTrustSeedBase & { newOwnerRootPubKey: string; oldRootAuth?: unknown; nativeConfirmed?: boolean },
  ): OwnerTrustMutationResult {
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
    const nowMs = this.nowFn();
    if (list.issuedAt > nowMs + OWNER_AUTH_CLOCK_SKEW_MS) {
      return mutFail(400, "OWNER_CLOCK_SKEW", "Revocation list issuedAt is in the future.");
    }
    if (list.expiresAt < list.issuedAt || list.expiresAt - list.issuedAt > OWNER_REVOCATION_MAX_TTL_MS) {
      return mutFail(400, "OWNER_TTL_EXCEEDED", "Revocation list TTL invalid or exceeds 30 days.");
    }
    const { issuerSig, ...unsigned } = list;
    const revInput = buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, unsigned);
    if (!verifyEd25519Signature(trust.ownerRootPubKey, revInput, issuerSig)) {
      return mutFail(403, "OWNER_SIG_INVALID", "Invalid revocation list signature.");
    }
    const sameRev = list.rev === trust.revocationRev;
    const dedupIds = [...new Set(list.revokedKeyIds)];
    const selfRevoked = Boolean(trust.machineAuth && dedupIds.includes(trust.machineAuth.keyId));
    const samePayload = sameRev && list.issuedAt === trust.revocationIssuedAt
      && list.expiresAt === trust.revocationExpiresAt && dedupIds.length === trust.revokedKeyIds.length
      && dedupIds.every((id) => trust.revokedKeyIds.includes(id));
    if (samePayload && !selfRevoked) {
      if (list.expiresAt > nowMs + OWNER_AUTH_CLOCK_SKEW_MS) this.markRevSynced();
      return { ok: true, status: 200, trust };
    }
    const fresherSameRev = sameRev && list.issuedAt >= trust.revocationIssuedAt
      && list.expiresAt >= trust.revocationExpiresAt
      && (list.issuedAt > trust.revocationIssuedAt || list.expiresAt > trust.revocationExpiresAt);
    if (!samePayload && (list.rev < trust.revocationRev || (sameRev && !fresherSameRev))) {
      return mutFail(409, "OWNER_REVOCATION_STALE", `Revocation rev ${list.rev} <= ${trust.revocationRev}.`);
    }
    const next: OwnerTrustRecord = {
      ...trust,
      revocationRev: list.rev,
      revocationIssuedAt: list.issuedAt,
      revocationExpiresAt: list.expiresAt,
      revokedKeyIds: dedupIds,
      ...(selfRevoked ? { machineAuth: generateEd25519KeyPairSync() } : {}),
    };
    this.writeTrustAtomic(next);
    if (selfRevoked) this.cachedMachKey = null;
    if (!samePayload || list.expiresAt > nowMs + OWNER_AUTH_CLOCK_SKEW_MS) this.markRevSynced();
    return { ok: true, status: 200, trust: next, ...(selfRevoked ? { machineAuthRotated: true } : {}) };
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
    const sigVerdict = this.verifyEnvelopeSignature(env, trust, input.expectedScope, ctrlInput, nowMs, {
      skipRevBump: true,
    });
    if (!sigVerdict.ok) return sigVerdict;
    const replayErr = this.journal.consumeReplayNonce(env, nowMs);
    if (replayErr) return replayErr;
    if (sigVerdict.signerKind === "root" && env.minRevocationRev !== undefined
      && env.minRevocationRev > trust.minRequiredRevocationRev) {
      this.writeTrustAtomic({ ...trust, minRequiredRevocationRev: env.minRevocationRev });
    }
    return { ok: true, mode: "enforced", signerKind: sigVerdict.signerKind, keyId: env.keyId };
  }
}
