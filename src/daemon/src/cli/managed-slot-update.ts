import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { execFile } from "node:child_process";
import { parseReleaseVersion, releaseVersionGte } from "@alook/shared";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { isValidExternalPid, probeRawPidLiveness, type ProcessLiveness } from "./daemon-state.js";
import { DEFAULT_MANAGED_IDLE_TIMEOUT_MS, DEFAULT_MANAGED_TOTAL_TIMEOUT_MS, fetchManagedSlotBytes, resolveManagedProxyConfig } from "./managed-slot-http.js";
import { ensurePrivateDir, writePrivateJsonAtomic } from "./private-json-file.js";

export const DAEMON_MINISIGN_PUBLIC_KEYS: readonly string[] = ["RWT8m33rlQbJLuXevzbPAf4wXnykOLORd9WOMEhyIQz6fVq7ebHx/a9W"];
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const SLOT_MAX_BYTES = 32 * 1024 * 1024;
const SLOT_EXEC_ALLOWLIST = new Set(["dist/cli/index.js", "dist/assets/computer-driver/macos/alook-computer-macos"]);
const REQUIRED_SLOT_FILES = ["package.json", "dist/cli/index.js", "dist/assets/quickjs/package.json"] as const;
const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const MAX_TAR_META_BYTES = 4_096;
const LOCK_STALE_DEAD_AGE_MS = 15_000;
const LOCK_STALE_CORRUPT_AGE_MS = 20_000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
export const DIR_RENAME_RETRY_DELAYS_MS: readonly number[] = [50, 100, 200, 350, 500, 750, 1_000];

const MANAGED_SLOT_ERROR_CODES = [
  "minisign_failed",
  "sha256_mismatch",
  "size_mismatch",
  "downgrade_rejected",
  "slot_health_failed",
  "slot_lock_timeout",
] as const;
export type ManagedSlotUpdateErrorCode = (typeof MANAGED_SLOT_ERROR_CODES)[number];
const MANAGED_SLOT_ERROR_SET = new Set<string>(MANAGED_SLOT_ERROR_CODES);

function slotErr(code: ManagedSlotUpdateErrorCode, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function classifyManagedSlotError(error: unknown): ManagedSlotUpdateErrorCode | null {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && MANAGED_SLOT_ERROR_SET.has(code) ? (code as ManagedSlotUpdateErrorCode) : null;
}

export function classifyManagedSlotExitOutput(output: string): ManagedSlotUpdateErrorCode | null {
  for (const code of MANAGED_SLOT_ERROR_CODES) {
    if (output.includes(`"errorCode":"${code}"`)) return code;
  }
  return null;
}

export interface ManagedCurrentPointer {
  schemaVersion: 1; nodeVersion?: string; currentSlot: string; previousSlot?: string;
  minSecurityVersion: string; highestManifestTimestamp: number; updatedAt: string;
}
interface SignedDaemonManifest {
  schemaVersion: 1; channel: "stable" | "prerelease"; publishedAt: string;
  daemon: { version: string; minSecurityVersion: string; tag: string; url: string; fallbackUrl?: string; sigUrl: string; fallbackSigUrl?: string; sha256: string; sizeBytes: number };
}
export interface ManagedSlotCommitArgs {
  managedRoot: string; livePriorVersion: string; nextVersion: string;
  minSecurityVersion: string; manifestTimestamp: number; publishedAt: string;
}
export interface AcquireManagedLockOptions {
  now?: () => number; staleAgeMs?: number; corruptAgeMs?: number; pollIntervalMs?: number;
  probePidLiveness?: (pid: number) => ProcessLiveness; unlinkSync?: (p: string) => void; sleepFn?: (ms: number) => Promise<void>;
}
export interface StagedManagedSlot { stageDir: string; stagedHashes: Map<string, string> }

export function resolveManagedRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.ALOOK_MANAGED_ROOT?.trim();
  if (explicit) return explicit;
  if (process.platform === "win32") {
    const base = env.LOCALAPPDATA?.trim() || (env.USERPROFILE?.trim() ? path.join(env.USERPROFILE.trim(), "AppData", "Local") : "");
    return base ? path.join(base, "Alook", "runtime") : null;
  }
  const home = env.HOME?.trim() || os.homedir();
  return home ? path.join(home, ".alook", "runtime") : null;
}
export function managedSlotEntryPath(managedRoot: string, version: string): string {
  if (!parseReleaseVersion(version)) throw new Error(`invalid managed slot version: ${version}`);
  return path.join(managedRoot, "slots", version, "dist", "cli", "index.js");
}
function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}
const isRegularFile = (p: string): boolean => Boolean(lstatOrNull(p)?.isFile());
const hasRequiredSlotFiles = (dir: string): boolean => Boolean(lstatOrNull(dir)?.isDirectory() && REQUIRED_SLOT_FILES.every((req) => isRegularFile(path.join(dir, req))));
function parseTrustedComment(comment: string) {
  if (!comment || /[\0\r\n]/.test(comment)) throw slotErr("minisign_failed", "invalid Minisign trusted comment");
  const fields = new Map<string, string>();
  for (const part of comment.split("\t")) {
    if (part === "hashed") continue;
    const sep = part.indexOf(":");
    if (sep <= 0 || sep === part.length - 1) {
      throw slotErr("minisign_failed", "malformed Minisign trusted comment field");
    }
    const key = part.slice(0, sep);
    if (fields.has(key)) throw slotErr("minisign_failed", `duplicate Minisign field: ${key}`);
    fields.set(key, part.slice(sep + 1));
  }
  const rawTs = fields.get("timestamp");
  const timestamp = rawTs && !rawTs.startsWith("0") && /^\d+$/.test(rawTs) ? Number(rawTs) : NaN;
  const file = fields.get("file");
  const version = fields.get("version");
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !file || !version) {
    throw slotErr("minisign_failed", "Minisign trusted comment missing required fields");
  }
  const minSecurityVersion = fields.get("min_security_version");
  return { timestamp, file, version, ...(minSecurityVersion ? { minSecurityVersion } : {}) };
}
export function verifyMinisignBytes(
  data: Buffer, sigText: string, publicKeys: readonly string[] = DAEMON_MINISIGN_PUBLIC_KEYS,
  expected?: { file?: string; version?: string; minSecurityVersion?: string },
) {
  if (Buffer.byteLength(sigText, "utf8") > 4096) {
    throw slotErr("minisign_failed", "Minisign signature exceeds max size");
  }
  const lines = sigText.replace(/\r?\n$/, "").split("\n").map((l) => l.replace(/\r$/, ""));
  if (
    lines.length !== 4
    || !lines[0]!.startsWith("untrusted comment: ")
    || !lines[2]!.startsWith("trusted comment: ")
  ) {
    throw slotErr("minisign_failed", "invalid Minisign signature format");
  }
  const sigBuf = Buffer.from(lines[1]!, "base64");
  const globalSig = Buffer.from(lines[3]!, "base64");
  if (sigBuf.length !== 74 || sigBuf[0] !== 0x45 || sigBuf[1] !== 0x44 || globalSig.length !== 64) {
    throw slotErr("minisign_failed", "invalid prehashed Ed25519 Minisign signature");
  }
  const sigKeyId = sigBuf.subarray(2, 10);
  const sigBytes = sigBuf.subarray(10, 74);
  const trustedComment = lines[2]!.slice("trusted comment: ".length);
  const digest = crypto.createHash("blake2b512").update(data).digest();
  const globalMsg = Buffer.concat([sigBytes, Buffer.from(trustedComment, "utf8")]);
  const verified = publicKeys.some((rawKey) => {
    const buf = Buffer.from(rawKey.trim().split(/\r?\n/).pop()?.trim() ?? "", "base64");
    if (buf.length !== 42 || buf[0] !== 0x45 || buf[1] !== 0x64 || !buf.subarray(2, 10).equals(sigKeyId)) return false;
    const keyObj = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, buf.subarray(10, 42)]), format: "der", type: "spki" });
    return crypto.verify(null, digest, keyObj, sigBytes) && crypto.verify(null, globalMsg, keyObj, globalSig);
  });
  if (!verified) throw slotErr("minisign_failed", "Minisign signature verification failed");
  const trusted = parseTrustedComment(trustedComment);
  if (expected?.file && trusted.file !== expected.file) {
    throw slotErr("minisign_failed", "Minisign trusted file mismatch");
  }
  if (expected?.version && trusted.version !== expected.version) {
    throw slotErr("minisign_failed", "Minisign trusted version mismatch");
  }
  if (expected?.minSecurityVersion && trusted.minSecurityVersion !== expected.minSecurityVersion) {
    throw slotErr("minisign_failed", "Minisign trusted min_security_version mismatch");
  }
  return trusted;
}
function writeExclusiveFile(dest: string, data: Buffer | string, mode: number, sync = false): void {
  const fd = fs.openSync(dest, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), mode);
  try {
    fs.writeFileSync(fd, data);
    if (sync) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
function validateArchivePath(rawPath: string, isDir: boolean): string {
  if (!rawPath || /[\x00-\x1f\x7f\\]/.test(rawPath) || rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) throw new Error(`unsafe archive path: ${rawPath}`);
  const stripped = rawPath.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!stripped) {
    if (isDir) return "";
    throw new Error("empty archive file path");
  }
  const segs = stripped.split("/");
  if (segs.length > 8) throw new Error(`archive path too deep: ${rawPath}`);
  for (const s of segs) {
    if (!s || s === "." || s === ".." || s.includes(":") || s.endsWith(".") || s.endsWith(" ") || WIN_RESERVED_RE.test(s.split(".")[0] ?? s)) throw new Error(`unsafe archive segment: ${rawPath}`);
  }
  return segs.join("/");
}
function parseOctal(buf: Buffer): number {
  const raw = buf.toString("ascii").replace(/\0.*$/, "").trim();
  return /^[0-7]*$/.test(raw) ? (raw ? parseInt(raw, 8) : 0) : NaN;
}
function parsePaxExtendedHeader(data: Buffer): string | undefined {
  if (data.length > MAX_TAR_META_BYTES) throw new Error("PAX extended header exceeds max size");
  let paxPath: string | undefined;
  for (let pos = 0; pos < data.length;) {
    const sp = data.indexOf(0x20, pos);
    const lenStr = sp > pos ? data.subarray(pos, sp).toString("ascii") : "";
    const len = /^[1-9]\d*$/.test(lenStr) ? Number(lenStr) : NaN;
    if (!Number.isSafeInteger(len) || len < 5 || pos + len > data.length || data[pos + len - 1] !== 0x0a) throw new Error("malformed PAX header framing");
    const body = data.subarray(sp + 1, pos + len - 1);
    const eq = body.includes(0) ? -1 : body.indexOf(0x3d);
    if (eq <= 0) throw new Error("malformed PAX key/value");
    const key = body.subarray(0, eq).toString("utf8");
    const val = body.subarray(eq + 1).toString("utf8");
    if (key === "linkpath" || key === "size") throw new Error(`forbidden PAX header key: ${key}`);
    if (key === "path") {
      if (paxPath !== undefined || !val) throw new Error("invalid or duplicate PAX path header");
      paxPath = val;
    }
    pos += len;
  }
  return paxPath;
}
function parseGnuLongName(data: Buffer): string {
  if (data.length > MAX_TAR_META_BYTES) throw new Error("GNU LongName header exceeds max size");
  let end = data.length;
  while (end > 0 && data[end - 1] === 0) end -= 1;
  const trimmed = data.subarray(0, end);
  if (trimmed.length === 0 || trimmed.includes(0)) throw new Error("invalid GNU LongName tar entry");
  return trimmed.toString("utf8");
}
export function extractManagedSlotToStaging(compressed: Buffer, managedRoot: string, version: string): StagedManagedSlot {
  if (!parseReleaseVersion(version)) throw new Error(`invalid managed slot version: ${version}`);
  if (compressed.length > SLOT_MAX_BYTES) throw new Error("slot archive exceeds byte cap");
  const tarBuf = zlib.gunzipSync(compressed, { maxOutputLength: SLOT_MAX_BYTES });
  const slotsDir = path.join(managedRoot, "slots");
  const stageDir = path.join(managedRoot, "staging", `slot-${version}-${crypto.randomBytes(6).toString("hex")}`);
  ensurePrivateDir(slotsDir);
  ensurePrivateDir(stageDir);
  try {
    const seen = new Set<string>();
    const stagedHashes = new Map<string, string>();
    let entries = 0;
    let totalBytes = 0;
    let pendingPathOverride: string | undefined;
    for (let off = 0; off + 512 <= tarBuf.length;) {
      const hdr = tarBuf.subarray(off, off + 512);
      off += 512;
      if (hdr.every((b) => b === 0)) break;
      let sum = 0;
      for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 32 : hdr[i]!;
      if (sum !== parseOctal(hdr.subarray(148, 156))) throw new Error("corrupt tar checksum");
      const size = parseOctal(hdr.subarray(124, 136));
      if (!Number.isSafeInteger(size) || size < 0 || off + size > tarBuf.length) throw new Error("corrupt tar size");
      const data = tarBuf.subarray(off, off + size);
      off += Math.ceil(size / 512) * 512;
      const typeFlag = hdr[156] === 0 ? "0" : String.fromCharCode(hdr[156]!);
      if (++entries > 256) throw new Error("archive exceeded max entries");
      if (typeFlag === "x" || typeFlag === "L") {
        if (pendingPathOverride !== undefined) throw new Error("chained tar path override rejected");
        pendingPathOverride = typeFlag === "x" ? parsePaxExtendedHeader(data) : parseGnuLongName(data);
        continue;
      }
      if (typeFlag !== "0" && typeFlag !== "5") throw new Error(`forbidden tar entry type '${typeFlag}'`);
      const prefix = hdr.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
      const name = hdr.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
      const rel = validateArchivePath(pendingPathOverride ?? (prefix ? `${prefix}/${name}` : name), typeFlag === "5");
      pendingPathOverride = undefined;
      if (!rel) continue;
      if (seen.has(rel.toLowerCase())) throw new Error(`duplicate archive path: ${rel}`);
      seen.add(rel.toLowerCase());
      if (typeFlag === "5") {
        fs.mkdirSync(path.join(stageDir, rel), { recursive: true, mode: 0o700 });
        continue;
      }
      if (size > 16 * 1024 * 1024 || (totalBytes += size) > SLOT_MAX_BYTES) throw new Error("archive exceeded byte cap");
      const dest = path.join(stageDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const mode = SLOT_EXEC_ALLOWLIST.has(rel) ? 0o700 : 0o600;
      writeExclusiveFile(dest, data, mode);
      if (process.platform !== "win32") fs.chmodSync(dest, mode);
      stagedHashes.set(rel, crypto.createHash("sha256").update(data).digest("hex"));
    }
    if (pendingPathOverride !== undefined) throw new Error("dangling tar path override at EOF");
    if (!hasRequiredSlotFiles(stageDir)) throw new Error("extracted slot missing required files");
    return { stageDir, stagedHashes };
  } catch (err) {
    safeRmStageDir(stageDir);
    throw err;
  }
}
function safeRmStageDir(dir: string): void {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* best-effort */ }
}
const isIntactSlot = (finalDir: string, stagedHashes: ReadonlyMap<string, string>): boolean =>
  hasRequiredSlotFiles(finalDir) && [...stagedHashes].every(([rel, hash]) => {
    const target = path.join(finalDir, rel);
    return isRegularFile(target) && crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex") === hash;
  });
export async function publishStagedManagedSlot(options: {
  managedRoot: string; version: string; stageDir: string; stagedHashes: ReadonlyMap<string, string>;
  platform?: NodeJS.Platform; renameFn?: (src: string, dst: string) => void; sleepFn?: (ms: number) => Promise<void>;
}): Promise<string> {
  const { managedRoot, version, stageDir, stagedHashes, platform = process.platform, renameFn = fs.renameSync, sleepFn = (ms: number) => new Promise((r) => setTimeout(r, ms)) } = options;
  const finalDir = path.join(managedRoot, "slots", version);
  try {
    for (let attempt = 0; ; attempt += 1) {
      try { renameFn(stageDir, finalDir); return finalDir; }
      catch (renameErr) {
        const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
        if (platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY") && attempt < DIR_RENAME_RETRY_DELAYS_MS.length) {
          await sleepFn(DIR_RENAME_RETRY_DELAYS_MS[attempt]!);
          continue;
        }
        if (isIntactSlot(finalDir, stagedHashes)) { safeRmStageDir(stageDir); return finalDir; }
        throw renameErr;
      }
    }
  } catch (err) {
    safeRmStageDir(stageDir);
    throw err;
  }
}
export function extractManagedSlotTarGz(compressed: Buffer, managedRoot: string, version: string): string {
  const { stageDir, stagedHashes } = extractManagedSlotToStaging(compressed, managedRoot, version);
  const finalDir = path.join(managedRoot, "slots", version);
  try {
    fs.renameSync(stageDir, finalDir);
    return finalDir;
  } catch (renameErr) {
    if (isIntactSlot(finalDir, stagedHashes)) { safeRmStageDir(stageDir); return finalDir; }
    safeRmStageDir(stageDir);
    throw renameErr;
  }
}
export function readManagedCurrentPointer(managedRoot: string): ManagedCurrentPointer | null {
  const filePath = path.join(managedRoot, "current.json");
  let stat: fs.Stats;
  try { stat = fs.lstatSync(filePath); }
  catch (err) { if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null; throw err; }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 65536) throw new Error("unsafe current.json");
  const p = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<ManagedCurrentPointer>;
  if (
    p.schemaVersion !== 1 || typeof p.currentSlot !== "string" || !parseReleaseVersion(p.currentSlot)
    || typeof p.minSecurityVersion !== "string" || !parseReleaseVersion(p.minSecurityVersion)
    || (p.previousSlot !== undefined && (typeof p.previousSlot !== "string" || !parseReleaseVersion(p.previousSlot)))
    || (p.nodeVersion !== undefined && (typeof p.nodeVersion !== "string" || !parseReleaseVersion(p.nodeVersion)))
    || typeof p.highestManifestTimestamp !== "number" || !Number.isSafeInteger(p.highestManifestTimestamp) || p.highestManifestTimestamp < 0
    || typeof p.updatedAt !== "string" || p.updatedAt.trim().length === 0
  ) throw new Error("invalid current.json");
  return p as ManagedCurrentPointer;
}
function probeManagedLockPidLiveness(pid: number): ProcessLiveness {
  const base = probeRawPidLiveness(pid);
  if (base !== "alive" || process.platform !== "linux") return base;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const rp = stat.lastIndexOf(")");
    if (rp !== -1 && stat.slice(rp + 1).trimStart().startsWith("Z")) return "dead";
  } catch (err) { if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return "dead"; }
  return base;
}
interface StaleLockObs { dev: bigint; ino: bigint; mtimeNs: bigint; rawBytes: Buffer }
function parseLockRecord(rawBytes: Buffer): { pid: number; ownerToken: string; acquiredAt: string } | null {
  try {
    const r = JSON.parse(rawBytes.toString("utf8")) as Record<string, unknown>;
    if (isValidExternalPid(r.pid) && typeof r.ownerToken === "string" && r.ownerToken && typeof r.acquiredAt === "string" && r.acquiredAt) {
      return { pid: r.pid, ownerToken: r.ownerToken, acquiredAt: r.acquiredAt };
    }
  } catch { /* corrupt */ }
  return null;
}
function inspectStaleLock(lockPath: string, nowMs: number, staleAgeMs: number, corruptAgeMs: number, probePid: (pid: number) => ProcessLiveness): StaleLockObs | null {
  let stat: fs.BigIntStats;
  try { stat = fs.lstatSync(lockPath, { bigint: true }); }
  catch (err) { if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null; throw err; }
  if (stat.isSymbolicLink()) throw new Error(`symlink_rejected: ${lockPath}`);
  if (!stat.isFile() || Number(stat.size) > 65536) return null;
  let rawBytes: Buffer;
  try { rawBytes = fs.readFileSync(lockPath); } catch { return null; }
  const age = nowMs - Number(stat.mtimeMs);
  const rec = parseLockRecord(rawBytes);
  const obs: StaleLockObs = {
    dev: stat.dev,
    ino: stat.ino,
    mtimeNs: stat.mtimeNs,
    rawBytes,
  };
  if (rec) return probePid(rec.pid) === "dead" && age >= staleAgeMs ? obs : null;
  return age >= corruptAgeMs ? obs : null;
}
const sameObs = (a: StaleLockObs | null, b: StaleLockObs | null): boolean =>
  Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.rawBytes.equals(b.rawBytes));
const isTransientWinLockErr = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
};
function releaseOwnedLock(lockPath: string, ownerToken: string): void {
  try {
    const st = fs.lstatSync(lockPath);
    if (!st.isSymbolicLink() && st.isFile() && st.size <= 65536 && parseLockRecord(fs.readFileSync(lockPath))?.ownerToken === ownerToken) fs.unlinkSync(lockPath);
  } catch { /* best-effort evict gate */ }
}
async function releaseOwnedLockWithRetry(
  lockPath: string, ownerToken: string,
  unlinkFn: (p: string) => void = fs.unlinkSync,
  sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const st = lstatOrNull(lockPath);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 65536 || parseLockRecord(fs.readFileSync(lockPath))?.ownerToken !== ownerToken) return;
    try {
      unlinkFn(lockPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return;
      if (isTransientWinLockErr(err) && attempt < 4) { await sleepFn(DIR_RENAME_RETRY_DELAYS_MS[attempt]!); continue; }
      throw new Error(`failed releasing owned current.lock: ${code ?? String(err)}`);
    }
  }
}
function unlinkVerifiedStale(filePath: string, expected: StaleLockObs, inspect: (p: string) => StaleLockObs | null): boolean {
  if (!sameObs(inspect(filePath), expected)) return false;
  try { fs.unlinkSync(filePath); return true; }
  catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return true;
    if (isTransientWinLockErr(err)) return false;
    throw err;
  }
}
function tryEvictStaleNodeCurrentLock(managedRoot: string, lockPath: string, expected: StaleLockObs, nowMs: number, inspect: (p: string) => StaleLockObs | null): boolean {
  const evictPath = path.join(managedRoot, ".current.node-evict.lock");
  const evictOwner = crypto.randomBytes(16).toString("hex");
  const tryOpen = () => {
    try { writeExclusiveFile(evictPath, JSON.stringify({ pid: process.pid, ownerToken: evictOwner, acquiredAt: new Date(nowMs).toISOString() }), 0o600, true); return true; }
    catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === "EEXIST" || isTransientWinLockErr(err)) return false;
      throw err;
    }
  };
  let acquired = tryOpen();
  if (!acquired) {
    const staleEvict = inspect(evictPath);
    if (staleEvict && unlinkVerifiedStale(evictPath, staleEvict, inspect)) acquired = tryOpen();
  }
  if (!acquired) return false;
  try { return unlinkVerifiedStale(lockPath, expected, inspect); } finally { releaseOwnedLock(evictPath, evictOwner); }
}
async function acquireManagedCurrentLock(
  managedRoot: string,
  timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  internalOpts: AcquireManagedLockOptions = {},
): Promise<() => Promise<void>> {
  ensurePrivateDir(managedRoot);
  const lockPath = path.join(managedRoot, "current.lock");
  const now = internalOpts.now ?? (() => Date.now());
  const staleAgeMs = internalOpts.staleAgeMs ?? LOCK_STALE_DEAD_AGE_MS;
  const corruptAgeMs = internalOpts.corruptAgeMs ?? LOCK_STALE_CORRUPT_AGE_MS;
  const pollMs = internalOpts.pollIntervalMs ?? 25;
  const sleep = internalOpts.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const probePid = internalOpts.probePidLiveness ?? probeManagedLockPidLiveness;
  const inspect = (p: string) => inspectStaleLock(p, now(), staleAgeMs, corruptAgeMs, probePid);
  const ownerToken = crypto.randomBytes(16).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, ownerToken, acquiredAt: new Date(now()).toISOString() });
  const tmp = path.join(managedRoot, `.current.lock.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
  let prevObs: StaleLockObs | null = null;
  try {
    // Stage & fsync the hardlink source once instead of repeating sync file creation on every contention poll.
    writeExclusiveFile(tmp, payload, 0o600, true);
    const deadline = now() + timeoutMs;
    while (true) {
      try {
        fs.linkSync(tmp, lockPath);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const obs = inspect(lockPath);
        if (obs && sameObs(obs, prevObs) && now() < deadline) {
          const evicted = tryEvictStaleNodeCurrentLock(managedRoot, lockPath, obs, now(), inspect);
          prevObs = null;
          // Always make one acquire attempt after successful eviction even if eviction crossed deadline.
          if (evicted) continue;
        } else prevObs = obs;
        if (now() >= deadline) throw slotErr("slot_lock_timeout", "managed runtime current.lock is busy");
        await sleep(pollMs);
      }
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  }
  return () => releaseOwnedLockWithRetry(lockPath, ownerToken, internalOpts.unlinkSync, internalOpts.sleepFn);
}
export async function withManagedCurrentLock<T>(managedRoot: string, action: () => T | Promise<T>, timeoutMs = DEFAULT_LOCK_TIMEOUT_MS, internalOpts?: AcquireManagedLockOptions): Promise<T> {
  const release = await acquireManagedCurrentLock(managedRoot, timeoutMs, internalOpts);
  try { return await action(); } finally { await release(); }
}
function commitManagedSlotPointerUnlocked(args: ManagedSlotCommitArgs): { pointer: ManagedCurrentPointer; pointerChanged: boolean } {
  const cur = readManagedCurrentPointer(args.managedRoot);
  if (!cur || !cur.nodeVersion) throw new Error("managed runtime current.json missing or lacks nodeVersion");
  if (!releaseVersionGte(args.minSecurityVersion, cur.minSecurityVersion)) {
    throw slotErr("downgrade_rejected", "minSecurityVersion downgrade rejected");
  }
  const minSec = args.minSecurityVersion;
  if (!releaseVersionGte(args.nextVersion, minSec)) {
    throw slotErr("downgrade_rejected", `slot ${args.nextVersion} below minSecurityVersion ${minSec}`);
  }
  if (args.manifestTimestamp < cur.highestManifestTimestamp) {
    throw slotErr("downgrade_rejected", "manifest timestamp downgrade rejected");
  }
  if (!releaseVersionGte(args.nextVersion, cur.currentSlot)) throw new Error(`slot ${args.nextVersion} is not newer than currentSlot ${cur.currentSlot}`);
  const pointerChanged = args.nextVersion !== cur.currentSlot;
  if (!pointerChanged && !hasRequiredSlotFiles(path.join(args.managedRoot, "slots", args.nextVersion))) throw new Error(`catch-up slot ${args.nextVersion} is incomplete`);
  const prevCand = pointerChanged ? (args.livePriorVersion !== args.nextVersion ? args.livePriorVersion : undefined) : cur.previousSlot;
  const previousSlot = prevCand && parseReleaseVersion(prevCand) && releaseVersionGte(prevCand, minSec) ? prevCand : undefined;
  const nextTs = Math.max(cur.highestManifestTimestamp, args.manifestTimestamp);
  const needsWrite = pointerChanged || minSec !== cur.minSecurityVersion || nextTs > cur.highestManifestTimestamp || previousSlot !== cur.previousSlot;
  if (!needsWrite) return { pointer: cur, pointerChanged: false };
  const ptr: ManagedCurrentPointer = {
    schemaVersion: 1, nodeVersion: cur.nodeVersion,
    currentSlot: pointerChanged ? args.nextVersion : cur.currentSlot, ...(previousSlot ? { previousSlot } : {}),
    minSecurityVersion: minSec, highestManifestTimestamp: nextTs, updatedAt: args.publishedAt,
  };
  writePrivateJsonAtomic(path.join(args.managedRoot, "current.json"), ptr);
  return { pointer: ptr, pointerChanged };
}
export const commitManagedSlotPointer = (args: ManagedSlotCommitArgs, timeoutMs = DEFAULT_LOCK_TIMEOUT_MS) => withManagedCurrentLock(args.managedRoot, () => commitManagedSlotPointerUnlocked(args), timeoutMs);
export function assertManagedSlotRollbackAllowed(managedRoot: string, livePriorVersion: string): void {
  const cur = readManagedCurrentPointer(managedRoot);
  if (!cur || !cur.nodeVersion || !parseReleaseVersion(livePriorVersion) || !releaseVersionGte(livePriorVersion, cur.minSecurityVersion) || !isRegularFile(managedSlotEntryPath(managedRoot, livePriorVersion))) throw new Error(`cannot roll back managed slot to ${livePriorVersion}`);
}
function rollbackManagedSlotPointerUnlocked(args: { managedRoot: string; failedVersion: string; livePriorVersion: string }): ManagedCurrentPointer | null {
  const cur = readManagedCurrentPointer(args.managedRoot);
  if (!cur || !cur.nodeVersion || cur.currentSlot !== args.failedVersion || args.livePriorVersion === args.failedVersion || !parseReleaseVersion(args.livePriorVersion) || !releaseVersionGte(args.livePriorVersion, cur.minSecurityVersion) || !isRegularFile(managedSlotEntryPath(args.managedRoot, args.livePriorVersion))) return null;
  const rolled: ManagedCurrentPointer = {
    schemaVersion: 1, nodeVersion: cur.nodeVersion, currentSlot: args.livePriorVersion,
    minSecurityVersion: cur.minSecurityVersion, highestManifestTimestamp: cur.highestManifestTimestamp, updatedAt: new Date().toISOString(),
  };
  writePrivateJsonAtomic(path.join(args.managedRoot, "current.json"), rolled);
  return rolled;
}
export const rollbackManagedSlotPointer = (args: { managedRoot: string; failedVersion: string; livePriorVersion: string }, timeoutMs = DEFAULT_LOCK_TIMEOUT_MS) => withManagedCurrentLock(args.managedRoot, () => rollbackManagedSlotPointerUnlocked(args), timeoutMs);
export interface PreparedManagedSlotReady {
  status: "ready";
  nextVersion: string;
  nextEntryPath: string;
  minSecurityVersion: string;
  manifestTimestamp: number;
  publishedAt: string;
  managedRoot: string;
}

export type ManagedSlotManifestCheckResult =
  | { status: "not_newer"; managedRoot: string }
  | {
    status: "available";
    nextVersion: string;
    minSecurityVersion: string;
    manifestTimestamp: number;
    publishedAt: string;
    managedRoot: string;
  };

interface ManagedManifestFetchOptions {
  managedRoot: string;
  runningVersion: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fetchFn?: typeof fetch;
  publicKeys?: readonly string[];
  signal?: AbortSignal;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  detectProxy?: (
    platform: NodeJS.Platform,
    opts: { signal?: AbortSignal },
  ) => Record<string, string> | Promise<Record<string, string>>;
}

async function withVerifiedManagedManifest<T>(
  options: ManagedManifestFetchOptions,
  run: (ctx: {
    cur: ManagedCurrentPointer;
    manifest: SignedDaemonManifest;
    trusted: ReturnType<typeof verifyMinisignBytes>;
    isNewer: boolean;
    fetchBytes: (url: string, maxBytes: number, budgetMs?: number) => Promise<Buffer>;
    remainingMs: () => number;
    totalCtrl: AbortController;
  }) => Promise<T>,
): Promise<T> {
  const {
    managedRoot,
    runningVersion,
    env = process.env,
    platform = process.platform,
    fetchFn,
    publicKeys = DAEMON_MINISIGN_PUBLIC_KEYS,
    signal,
    detectProxy,
  } = options;
  const cur = readManagedCurrentPointer(managedRoot);
  if (!cur || !cur.nodeVersion) throw new Error("managed runtime current.json missing or lacks nodeVersion");
  const totalTimeoutMs = options.timeoutMs ?? DEFAULT_MANAGED_TOTAL_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_MANAGED_IDLE_TIMEOUT_MS;
  const totalDeadline = Date.now() + totalTimeoutMs;
  const totalCtrl = new AbortController();
  const onOuterAbort = () => totalCtrl.abort(signal?.reason);
  if (signal?.aborted) onOuterAbort();
  else signal?.addEventListener("abort", onOuterAbort, { once: true });
  const totalTimer = setTimeout(() => totalCtrl.abort(Object.assign(
    new Error(`managed slot update timed out after ${totalTimeoutMs}ms`),
    { name: "TimeoutError", code: "ETIMEDOUT" },
  )), Math.max(1, totalTimeoutMs));
  totalTimer.unref?.();
  try {
    const remainingMs = () => Math.max(1, totalDeadline - Date.now());
    const rawChan = env.ALOOK_RELEASE_CHANNEL?.trim().toLowerCase();
    const channel: "stable" | "prerelease" =
      rawChan === "prerelease" || (rawChan !== "stable" && runningVersion.includes("-"))
        ? "prerelease"
        : "stable";
    const baseUrl = (env.ALOOK_RELEASE_BASE_URL?.trim() || "https://releases.alook.ai").replace(/\/+$/, "");
    const allowLocal = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl);
    const manifestFile = channel === "prerelease" ? "manifest-prerelease.json" : "manifest.json";
    const manifestUrl = `${baseUrl}/daemon/${manifestFile}`;
    const proxyConfig = fetchFn
      ? undefined
      : await resolveManagedProxyConfig({ env, platform, signal: totalCtrl.signal, detectProxy });
    const fetchBytes = (url: string, maxBytes: number, budgetMs = remainingMs()) => fetchManagedSlotBytes({
      initialUrl: url,
      maxBytes,
      allowLocal,
      fetchFn,
      proxyConfig,
      env,
      platform,
      signal: totalCtrl.signal,
      timeoutMs: Math.min(budgetMs, remainingMs()),
      idleTimeoutMs,
    });
    const manifestBytes = await fetchBytes(manifestUrl, 256 * 1024);
    const sigText = (await fetchBytes(`${manifestUrl}.minisig`, 4096)).toString("utf8");
    const trusted = verifyMinisignBytes(manifestBytes, sigText, publicKeys, { file: manifestFile });
    const manifest = JSON.parse(manifestBytes.toString("utf8")) as SignedDaemonManifest;
    const { daemon } = manifest;
    if (
      manifest.schemaVersion !== 1 || manifest.channel !== channel
      || !parseReleaseVersion(daemon.version) || !parseReleaseVersion(daemon.minSecurityVersion)
      || daemon.tag !== `daemon-v${daemon.version}` || !/^[0-9a-f]{64}$/.test(daemon.sha256)
      || !Number.isSafeInteger(daemon.sizeBytes) || daemon.sizeBytes <= 0 || daemon.sizeBytes > SLOT_MAX_BYTES
      || trusted.version !== daemon.version || trusted.minSecurityVersion !== daemon.minSecurityVersion
      || !releaseVersionGte(daemon.version, daemon.minSecurityVersion)
    ) throw new Error("invalid daemon release manifest");
    if (trusted.timestamp < cur.highestManifestTimestamp) {
      throw slotErr("downgrade_rejected", "manifest timestamp downgrade rejected");
    }
    if (!releaseVersionGte(daemon.minSecurityVersion, cur.minSecurityVersion)) {
      throw slotErr("downgrade_rejected", "minSecurityVersion downgrade rejected");
    }
    if (!releaseVersionGte(daemon.version, cur.minSecurityVersion)) {
      throw slotErr("downgrade_rejected", "manifest violates minSecurityVersion floor");
    }
    const isNewer = daemon.version !== runningVersion
      && releaseVersionGte(daemon.version, runningVersion)
      && releaseVersionGte(daemon.version, cur.currentSlot);
    return await run({ cur, manifest, trusted, isNewer, fetchBytes, remainingMs, totalCtrl });
  } finally {
    clearTimeout(totalTimer);
    signal?.removeEventListener("abort", onOuterAbort);
  }
}

export async function checkManagedSlotUpdateAvailable(
  options: ManagedManifestFetchOptions,
): Promise<ManagedSlotManifestCheckResult> {
  return withVerifiedManagedManifest(options, async ({ manifest, trusted, isNewer }) => {
    if (!isNewer) return { status: "not_newer", managedRoot: options.managedRoot };
    const { daemon } = manifest;
    return {
      status: "available",
      nextVersion: daemon.version,
      minSecurityVersion: daemon.minSecurityVersion,
      manifestTimestamp: trusted.timestamp,
      publishedAt: manifest.publishedAt || new Date().toISOString(),
      managedRoot: options.managedRoot,
    };
  });
}

export async function prepareManagedSlotUpdate(options: ManagedManifestFetchOptions & {
  nodePath?: string;
  skipHealthCheck?: boolean;
}): Promise<{
  status: "ready" | "not_newer";
  nextVersion?: string;
  nextEntryPath?: string;
  minSecurityVersion?: string;
  manifestTimestamp?: number;
  publishedAt?: string;
  managedRoot: string;
}> {
  const {
    managedRoot,
    env = process.env,
    platform = process.platform,
    publicKeys = DAEMON_MINISIGN_PUBLIC_KEYS,
    signal,
    nodePath,
    skipHealthCheck,
  } = options;
  return withVerifiedManagedManifest(
    options,
    async ({ manifest, trusted, isNewer, fetchBytes, remainingMs, totalCtrl }) => {
    if (!isNewer) return { status: "not_newer", managedRoot };
    const { daemon } = manifest;
    const fallbackUrl = daemon.fallbackUrl ?? daemon.url;
    const fallbackSigUrl = daemon.fallbackSigUrl ?? daemon.sigUrl;
    const hasFallback = fallbackUrl !== daemon.url || fallbackSigUrl !== daemon.sigUrl;
    const fetchAndVerifyTarball = async (tarballUrl: string, sigUrl: string, budgetMs: number): Promise<Buffer> => {
      const attemptDeadline = Date.now() + budgetMs;
      const attemptBudget = () => Math.max(1, attemptDeadline - Date.now());
      const tarballSigText = (await fetchBytes(sigUrl, 4096, attemptBudget())).toString("utf8");
      const tarballBytes = await fetchBytes(tarballUrl, SLOT_MAX_BYTES, attemptBudget());
      if (tarballBytes.length !== daemon.sizeBytes) throw slotErr("size_mismatch", "tarball size mismatch");
      if (crypto.createHash("sha256").update(tarballBytes).digest("hex") !== daemon.sha256) {
        throw slotErr("sha256_mismatch", "tarball SHA-256 mismatch");
      }
      verifyMinisignBytes(tarballBytes, tarballSigText, publicKeys, {
        file: `alook-daemon-${daemon.version}.tar.gz`,
        version: daemon.version,
      });
      return tarballBytes;
    };
    const primaryBudget = hasFallback ? Math.max(1_000, Math.floor(remainingMs() / 2)) : remainingMs();
    let tarballBytes: Buffer;
    try {
      tarballBytes = await fetchAndVerifyTarball(daemon.url, daemon.sigUrl, primaryBudget);
    } catch (primaryErr) {
      if (!hasFallback || totalCtrl.signal.aborted || signal?.aborted) throw primaryErr;
      tarballBytes = await fetchAndVerifyTarball(fallbackUrl, fallbackSigUrl, remainingMs());
    }
    const staged = extractManagedSlotToStaging(tarballBytes, managedRoot, daemon.version);
    try {
      if (!skipHealthCheck) {
        await new Promise<void>((resolve, reject) => execFile(
          nodePath ?? process.execPath,
          ["--use-system-ca", path.join(staged.stageDir, "dist", "cli", "index.js"), "--version"],
          {
            env: sanitizeChildEnv(env),
            timeout: 10_000,
            maxBuffer: 64 * 1024,
            windowsHide: true,
            signal: totalCtrl.signal,
          },
          (err, stdout) => {
            if (err) {
              const aborted = totalCtrl.signal.aborted || err.name === "AbortError" || err.code === "ABORT_ERR";
              reject(aborted ? err : slotErr("slot_health_failed", err.message || "staged slot health check failed"));
              return;
            }
            if (stdout.trim().replace(/^v/, "") === daemon.version) resolve();
            else reject(slotErr("slot_health_failed", "staged slot version mismatch"));
          },
        ));
      }
      const publishedDir = await publishStagedManagedSlot({
        managedRoot,
        version: daemon.version,
        stageDir: staged.stageDir,
        stagedHashes: staged.stagedHashes,
        platform,
      });
      return {
        status: "ready",
        nextVersion: daemon.version,
        nextEntryPath: path.join(publishedDir, "dist", "cli", "index.js"),
        minSecurityVersion: daemon.minSecurityVersion,
        manifestTimestamp: trusted.timestamp,
        publishedAt: manifest.publishedAt || new Date().toISOString(),
        managedRoot,
      };
    } catch (err) {
      safeRmStageDir(staged.stageDir);
      throw err;
    }
  });
}
