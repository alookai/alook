import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  EMAIL_REPLY_REF_PREFIX,
  EmailApprovalPayloadSchema,
  GmailAppPasswordSchema,
  StrictEmailAddressSchema,
  computeEmailApprovalPayloadDigest,
  type BotEmailProvider,
  type EmailApprovalPayload,
} from "@alook/shared";
import {
  ensurePrivateDir,
  writePrivateBytesExclusive,
  writePrivateJsonAtomic,
} from "../../cli/private-json-file.js";
import { EmailImapSyncCursorSchema, type EmailImapSyncCursor } from "./email-protocol.js";

const MAX_REPLY_REFS = 2_000;
const MAX_APPROVALS = 100;
const MAX_SENT_MESSAGE_IDS = 500;

export type StoredEmailCredentials =
  | { authType: "app_password"; accountEmail: string; appPassword: string; updatedAt: string }
  | { authType: "oauth"; accountEmail: string; refreshToken: string; scopes: string[]; updatedAt: string };

interface StoredGmailHistoryCursor { historyId: string; updatedAt: string }

export interface StoredEmailReplyRef {
  ref: string;
  uid: number;
  uidValidity: number;
  gmailMessageId?: string;
  folder: string;
  messageIdHeader?: string;
  references: string[];
  threadId: string;
  fromAddress: string;
  fromName?: string;
  replyToAddress?: string;
  toAddresses: string[];
  ccAddresses: string[];
  subject: string;
  createdAt: string;
}

interface StoredEmailApprovalAttachmentMeta {
  filename: string;
  contentType: string;
  sha256: string;
  blobFile: string;
}

export interface StoredEmailApproval {
  approvalId: string;
  payload: EmailApprovalPayload;
  digest: string;
  consumed: boolean;
  rejected?: boolean;
  consumedAt?: string;
  attachments: StoredEmailApprovalAttachmentMeta[];
  createdAt: string;
}

export interface ResolvedApprovalAttachment {
  filename: string;
  contentType: string;
  sha256: string;
  data: Buffer;
}

const safeSegment = (value: string): string => {
  const s = value.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 96);
  return !s || s === "." || s === ".." ? "default" : s;
};

function ensurePrivateChain(baseDir: string, segments: readonly string[]): string {
  let cur = baseDir;
  ensurePrivateDir(cur);
  for (const seg of segments) {
    cur = path.join(cur, safeSegment(seg));
    ensurePrivateDir(cur);
  }
  return cur;
}

function readPrivateNoFollow(filePath: string): Buffer | null {
  let fd: number | null = null;
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) return null;
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return null;
      if ((stat.mode & 0o077) !== 0) return null;
    }
    return fs.readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function writePrivateBytesAtomic(filePath: string, data: Buffer): void {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeFileSync(fd, data); } finally { fs.closeSync(fd); }
  try {
    fs.renameSync(tmp, filePath);
    try { fs.chmodSync(filePath, 0o600); } catch { /* win32 */ }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function readPrivateJson<T>(filePath: string): T | null {
  const buf = readPrivateNoFollow(filePath);
  if (!buf) return null;
  try { return JSON.parse(buf.toString("utf8")) as T; } catch { return null; }
}

function hydrateMap<T extends object>(filePath: string, keyField: keyof T): Map<string, T> {
  const raw = readPrivateJson<Record<string, T>>(filePath);
  const map = new Map<string, T>();
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === "object" && typeof (v as Record<string, unknown>)[keyField as string] === "string") map.set(k, v);
    }
  }
  return map;
}

function replyRefUidKey(folder: string, uidValidity: number, uid: number, gmailMessageId?: string): string {
  return gmailMessageId ? `gmail\0${gmailMessageId}` : `${folder}\0${uidValidity}\0${uid}`;
}

function loadOrCreateStoreKey(keyPath: string): Buffer {
  const existing = readPrivateNoFollow(keyPath);
  if (existing?.byteLength === 32) return existing;
  const generated = crypto.randomBytes(32);
  try {
    writePrivateBytesExclusive(keyPath, generated);
    return generated;
  } catch (err) {
    const raced = (err as NodeJS.ErrnoException)?.code === "EEXIST" ? readPrivateNoFollow(keyPath) : null;
    if (raced?.byteLength === 32) return raced;
    throw err;
  }
}

function sealCreds(key: Buffer, creds: StoredEmailCredentials, aad: string) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(JSON.stringify(creds), "utf8"), cipher.final()]);
  return {
    v: 2, alg: "aes-256-gcm",
    iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ct: ct.toString("base64"),
  };
}

function unsealCreds(key: Buffer, raw: Record<string, unknown>, aad: string): Record<string, unknown> | null {
  if ((raw.v !== 1 && raw.v !== 2) || raw.alg !== "aes-256-gcm") return null;
  if (typeof raw.iv !== "string" || typeof raw.tag !== "string" || typeof raw.ct !== "string") return null;
  try {
    const iv = Buffer.from(raw.iv, "base64");
    const tag = Buffer.from(raw.tag, "base64");
    if (iv.byteLength !== 12 || tag.byteLength !== 16) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    if (raw.v === 2) decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(Buffer.from(raw.ct, "base64")), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(plain) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseStoredCredentialsObject(raw: Record<string, unknown>): StoredEmailCredentials | null {
  const email = StrictEmailAddressSchema.safeParse(raw.accountEmail);
  if (!email.success) return null;
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString();
  if (raw.authType === "oauth") {
    if (typeof raw.refreshToken !== "string" || !raw.refreshToken.trim()) return null;
    const scopes = Array.isArray(raw.scopes)
      ? raw.scopes.filter((s): s is string => typeof s === "string" && s.length > 0).slice(0, 16)
      : [];
    return { authType: "oauth", accountEmail: email.data, refreshToken: raw.refreshToken.trim(), scopes, updatedAt };
  }
  const pwd = GmailAppPasswordSchema.safeParse(raw.appPassword);
  return pwd.success ? { authType: "app_password", accountEmail: email.data, appPassword: pwd.data, updatedAt } : null;
}

function fileStatSignature(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    return `${stat.dev}:${stat.ino}:${stat.uid}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.mode}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return "missing";
    return null;
  }
}

export class EmailStore {
  private readonly rootDir: string;
  private readonly blobDir: string;
  private readonly keyPath: string;
  private readonly credAad: string;
  private readonly inFlightApprovals = new Set<string>();
  private replyRefCache: Map<string, StoredEmailReplyRef> | null = null;
  private replyRefByUidKey: Map<string, StoredEmailReplyRef> | null = null;
  private replyRefsDirty = false;
  private credsCache: { sig: string; value: StoredEmailCredentials | null } | null = null;
  private approvalCache: Map<string, StoredEmailApproval> | null = null;
  private sentMessageIdCache: Set<string> | null = null;

  constructor(stateRootDir: string, botId: string, triggerId: string) {
    const emailBase = ensurePrivateChain(stateRootDir, ["email"]);
    this.keyPath = path.join(emailBase, ".store.key");
    this.credAad = `alook:email-creds:${botId}:${triggerId}`;
    this.rootDir = ensurePrivateChain(emailBase, [botId, triggerId]);
    this.blobDir = ensurePrivateChain(this.rootDir, ["approval-blobs"]);
  }

  private file(name: string): string { return path.join(this.rootDir, name); }

  loadCredentials(): StoredEmailCredentials | null {
    const filePath = this.file("credentials.json");
    const sig = fileStatSignature(filePath);
    if (sig && this.credsCache && this.credsCache.sig === sig) {
      return this.credsCache.value ? { ...this.credsCache.value } : null;
    }
    if (sig === "missing") {
      this.credsCache = { sig, value: null };
      return null;
    }
    const raw = readPrivateJson<Record<string, unknown>>(filePath);
    if (!raw) return null;
    let payload: Record<string, unknown> | null = raw;
    if (raw.alg === "aes-256-gcm") {
      const key = readPrivateNoFollow(this.keyPath);
      if (!key || key.byteLength !== 32) return null;
      payload = unsealCreds(key, raw, this.credAad);
      if (!payload) return null;
    }
    const value = parseStoredCredentialsObject(payload);
    if (!value) return null;
    if (sig) this.credsCache = { sig, value };
    return { ...value };
  }

  private writeEncryptedCredentials(
    creds: Omit<Extract<StoredEmailCredentials, { authType: "app_password" }>, "updatedAt">
      | Omit<Extract<StoredEmailCredentials, { authType: "oauth" }>, "updatedAt">,
  ): StoredEmailCredentials {
    const full: StoredEmailCredentials = { ...creds, updatedAt: new Date().toISOString() };
    const key = loadOrCreateStoreKey(this.keyPath);
    this.credsCache = null;
    writePrivateJsonAtomic(this.file("credentials.json"), sealCreds(key, full, this.credAad));
    return full;
  }

  saveCredentials(accountEmail: string, appPassword: string): StoredEmailCredentials {
    return this.writeEncryptedCredentials({
      authType: "app_password", accountEmail: StrictEmailAddressSchema.parse(accountEmail),
      appPassword: GmailAppPasswordSchema.parse(appPassword),
    });
  }

  saveOAuthCredentials(accountEmail: string, refreshToken: string, scopes: readonly string[]): StoredEmailCredentials {
    const cleanToken = refreshToken.trim();
    if (!cleanToken) throw new Error("Refresh token is required");
    return this.writeEncryptedCredentials({
      authType: "oauth", accountEmail: StrictEmailAddressSchema.parse(accountEmail),
      refreshToken: cleanToken, scopes: [...scopes].slice(0, 16),
    });
  }

  loadHistoryCursor(): StoredGmailHistoryCursor | null {
    const raw = readPrivateJson<Record<string, unknown>>(this.file("history-cursor.json"));
    if (!raw || typeof raw.historyId !== "string" || !/^\d+$/.test(raw.historyId)) return null;
    const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString();
    return { historyId: raw.historyId, updatedAt };
  }

  saveHistoryCursor(historyId: string): void {
    if (!/^\d+$/.test(historyId)) throw new Error("Invalid Gmail historyId");
    writePrivateJsonAtomic(this.file("history-cursor.json"), { historyId, updatedAt: new Date().toISOString() });
  }

  loadCursor(): EmailImapSyncCursor | null {
    const parsed = EmailImapSyncCursorSchema.safeParse(readPrivateJson<unknown>(this.file("cursor.json")));
    return parsed.success ? parsed.data : null;
  }

  saveCursor(cursor: EmailImapSyncCursor): void {
    writePrivateJsonAtomic(this.file("cursor.json"), EmailImapSyncCursorSchema.parse(cursor));
  }

  private replyRefs(): Map<string, StoredEmailReplyRef> {
    if (!this.replyRefCache) {
      this.replyRefCache = hydrateMap<StoredEmailReplyRef>(this.file("reply-refs.json"), "ref");
      const byUid = new Map<string, StoredEmailReplyRef>();
      for (const entry of this.replyRefCache.values()) {
        const key = replyRefUidKey(entry.folder, entry.uidValidity, entry.uid, entry.gmailMessageId);
        if (!byUid.has(key)) byUid.set(key, entry);
      }
      this.replyRefByUidKey = byUid;
    }
    return this.replyRefCache;
  }

  createReplyRef(
    provider: BotEmailProvider,
    data: Omit<StoredEmailReplyRef, "ref" | "createdAt">,
    opts?: { deferPersist?: boolean },
  ): StoredEmailReplyRef {
    const map = this.replyRefs();
    const byUid = this.replyRefByUidKey!;
    const key = replyRefUidKey(data.folder, data.uidValidity, data.uid, data.gmailMessageId);
    const existing = byUid.get(key);
    if (existing) {
      if (!opts?.deferPersist && this.replyRefsDirty) this.flushReplyRefs();
      return existing;
    }
    const entry: StoredEmailReplyRef = {
      ...data,
      ref: `${EMAIL_REPLY_REF_PREFIX[provider]}${crypto.randomBytes(9).toString("base64url")}`,
      createdAt: new Date().toISOString(),
    };
    map.set(entry.ref, entry);
    byUid.set(key, entry);
    while (map.size > MAX_REPLY_REFS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      const evicted = map.get(oldest);
      map.delete(oldest);
      if (evicted) {
        const evictedKey = replyRefUidKey(evicted.folder, evicted.uidValidity, evicted.uid, evicted.gmailMessageId);
        if (byUid.get(evictedKey)?.ref === oldest) byUid.delete(evictedKey);
      }
    }
    this.replyRefsDirty = true;
    if (!opts?.deferPersist) this.flushReplyRefs();
    return entry;
  }

  flushReplyRefs(): void {
    if (!this.replyRefsDirty || !this.replyRefCache) return;
    writePrivateJsonAtomic(this.file("reply-refs.json"), Object.fromEntries(this.replyRefCache.entries()));
    this.replyRefsDirty = false;
  }

  getReplyRef(ref: string): StoredEmailReplyRef | null { return this.replyRefs().get(ref) ?? null; }
  hasReplyRef(ref: string): boolean { return this.replyRefs().has(ref); }

  pruneReplyRefs(keep: (entry: StoredEmailReplyRef) => boolean): number {
    const map = this.replyRefs();
    const byUid = this.replyRefByUidKey!;
    let removed = 0;
    for (const [ref, entry] of map.entries()) {
      if (keep(entry)) continue;
      map.delete(ref);
      const key = replyRefUidKey(entry.folder, entry.uidValidity, entry.uid, entry.gmailMessageId);
      if (byUid.get(key)?.ref === ref) byUid.delete(key);
      removed += 1;
    }
    if (removed > 0) {
      this.replyRefsDirty = true;
      this.flushReplyRefs();
    }
    return removed;
  }

  private approvals(): Map<string, StoredEmailApproval> {
    if (!this.approvalCache) this.approvalCache = hydrateMap<StoredEmailApproval>(this.file("approvals.json"), "approvalId");
    return this.approvalCache;
  }

  private removeBlobs(entry: StoredEmailApproval): void {
    for (const att of entry.attachments ?? []) {
      try { fs.unlinkSync(path.join(this.blobDir, path.basename(att.blobFile))); } catch { /* ignore */ }
    }
  }

  private flushApprovals(map: Map<string, StoredEmailApproval>, nowMs = Date.now()): void {
    const staleBefore = nowMs - 24 * 60 * 60 * 1000;
    for (const [id, item] of map.entries()) {
      const exp = Date.parse(item.payload.expiresAt);
      if (Number.isFinite(exp) && exp < staleBefore) {
        this.removeBlobs(item);
        map.delete(id);
      }
    }
    while (map.size > MAX_APPROVALS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      const item = map.get(oldest);
      if (item) this.removeBlobs(item);
      map.delete(oldest);
    }
    writePrivateJsonAtomic(this.file("approvals.json"), Object.fromEntries(map.entries()));
  }

  saveApproval(input: {
    approvalId: string;
    payload: EmailApprovalPayload;
    digest: string;
    attachments: ResolvedApprovalAttachment[];
  }): StoredEmailApproval {
    const map = this.approvals();
    const safeId = safeSegment(input.approvalId);
    const meta = input.attachments.map((att, idx) => {
      const blobFile = `${safeId}-${idx}.bin`;
      writePrivateBytesAtomic(path.join(this.blobDir, blobFile), att.data);
      return { filename: att.filename, contentType: att.contentType, sha256: att.sha256, blobFile };
    });
    const entry: StoredEmailApproval = {
      approvalId: input.approvalId,
      payload: EmailApprovalPayloadSchema.parse(input.payload),
      digest: input.digest,
      consumed: false,
      attachments: meta,
      createdAt: new Date().toISOString(),
    };
    map.set(entry.approvalId, entry);
    this.flushApprovals(map);
    return entry;
  }

  getApproval(approvalId: string): StoredEmailApproval | null { return this.approvals().get(approvalId) ?? null; }

  tryClaimApproval(approvalId: string): boolean {
    if (this.inFlightApprovals.has(approvalId)) return false;
    const entry = this.approvals().get(approvalId);
    if (entry?.consumed) return false;
    this.inFlightApprovals.add(approvalId);
    return true;
  }

  releaseApprovalClaim(approvalId: string): void {
    this.inFlightApprovals.delete(approvalId);
  }

  private sentMessageIds(): Set<string> {
    if (!this.sentMessageIdCache) {
      const raw = readPrivateJson<unknown>(this.file("sent-message-ids.json"));
      const set = new Set<string>();
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (typeof item === "string" && item.trim()) set.add(item.trim().toLowerCase());
        }
      }
      this.sentMessageIdCache = set;
    }
    return this.sentMessageIdCache;
  }

  recordSentMessageId(messageId: string): void {
    const normalized = messageId.trim().toLowerCase();
    if (!normalized) return;
    const set = this.sentMessageIds();
    set.delete(normalized);
    set.add(normalized);
    while (set.size > MAX_SENT_MESSAGE_IDS) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
    writePrivateJsonAtomic(this.file("sent-message-ids.json"), [...set]);
  }

  hasSentMessageId(messageId: string): boolean {
    const normalized = messageId.trim().toLowerCase();
    return Boolean(normalized && this.sentMessageIds().has(normalized));
  }

  async verifyApprovalForDecision(
    approvalId: string,
    digest: string,
    nowMs = Date.now(),
  ): Promise<
    | { ok: true; approval: StoredEmailApproval; attachments: ResolvedApprovalAttachment[] }
    | { ok: false; code: "not_found" | "already_consumed" | "expired" | "digest_mismatch" }
  > {
    const entry = this.approvals().get(approvalId);
    if (!entry) return { ok: false, code: "not_found" };
    if (entry.consumed) return { ok: false, code: "already_consumed" };
    const exp = Date.parse(entry.payload.expiresAt);
    if (!Number.isFinite(exp) || nowMs > exp) {
      this.removeBlobs(entry);
      return { ok: false, code: "expired" };
    }
    const recomputed = await computeEmailApprovalPayloadDigest(entry.payload);
    const a = Buffer.from(digest.toLowerCase(), "utf8");
    const b = Buffer.from(recomputed, "utf8");
    const c = Buffer.from(entry.digest, "utf8");
    if (a.length !== b.length || a.length !== c.length || !crypto.timingSafeEqual(a, b) || !crypto.timingSafeEqual(b, c)) {
      return { ok: false, code: "digest_mismatch" };
    }
    const attKey = (att: { filename: string; contentType: string; sha256: string }) =>
      `${att.sha256}\0${att.contentType}\0${att.filename}`;
    const expectedAtts = entry.payload.attachments.map(attKey).sort();
    const storedAtts = (entry.attachments ?? []).map(attKey).sort();
    if (expectedAtts.length !== storedAtts.length || expectedAtts.some((val, idx) => val !== storedAtts[idx])) {
      return { ok: false, code: "digest_mismatch" };
    }
    const attachments: ResolvedApprovalAttachment[] = [];
    for (const att of entry.attachments ?? []) {
      const data = readPrivateNoFollow(path.join(this.blobDir, path.basename(att.blobFile)));
      if (!data || crypto.createHash("sha256").update(data).digest("hex") !== att.sha256) {
        return { ok: false, code: "digest_mismatch" };
      }
      attachments.push({ filename: att.filename, contentType: att.contentType, sha256: att.sha256, data });
    }
    return { ok: true, approval: entry, attachments };
  }

  deleteApproval(approvalId: string): void {
    const map = this.approvals();
    const entry = map.get(approvalId);
    if (!entry) return;
    this.removeBlobs(entry);
    map.delete(approvalId);
    this.flushApprovals(map);
  }

  markApprovalConsumed(approvalId: string, rejected = false): void {
    const map = this.approvals();
    const entry = map.get(approvalId);
    if (!entry) return;
    entry.consumed = true;
    entry.rejected = rejected;
    entry.consumedAt = new Date().toISOString();
    this.removeBlobs(entry);
    this.flushApprovals(map);
  }

  clearAll(): void {
    this.inFlightApprovals.clear();
    this.replyRefCache = null;
    this.replyRefByUidKey = null;
    this.replyRefsDirty = false;
    this.credsCache = null;
    this.approvalCache = null;
    this.sentMessageIdCache = null;
    try { fs.rmSync(this.rootDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
