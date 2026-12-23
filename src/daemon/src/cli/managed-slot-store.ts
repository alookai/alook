import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { isProcessAlive, isValidExternalPid } from "./daemon-state.js";
import { ensurePrivateDir, syncDirectory } from "./private-json-file.js";
import {
  managedSemverGte,
  parseManagedSemver,
  verifyMinisignBytes,
} from "./managed-slot-verify.js";

export const ALOOK_MANAGED_ROOT_ENV = "ALOOK_MANAGED_ROOT";
export const ALOOK_DAEMON_SLOT_ID_ENV = "ALOOK_DAEMON_SLOT_ID";
export const ALOOK_RELEASE_CHANNEL_ENV = "ALOOK_RELEASE_CHANNEL";
export const ALOOK_RELEASE_BASE_URL_ENV = "ALOOK_RELEASE_BASE_URL";

export const MANAGED_SLOT_ARCHIVE_LIMITS = {
  maxCompressedBytes: 32 * 1024 * 1024,
  maxUncompressedBytes: 32 * 1024 * 1024,
  maxSingleFileBytes: 16 * 1024 * 1024,
  maxEntries: 256,
  maxPathDepth: 8,
} as const;

const SLOT_EXECUTABLE_ALLOWLIST = new Set([
  "dist/cli/index.js",
  "dist/assets/computer-driver/macos/alook-computer-macos",
]);

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const LEASE_FILE_RE = /^pid-(\d+)\.json$/;
const GC_RECENT_GRACE_MS = 10 * 60_000;
const LOCK_STALE_CORRUPT_AGE_MS = 15_000;

export interface ManagedCurrentPointer {
  readonly schemaVersion: 1;
  readonly nodeVersion?: string;
  readonly currentSlot: string;
  readonly previousSlot?: string | null;
  readonly minSecurityVersion: string;
  readonly highestManifestTimestamp: number;
  readonly updatedAt: string;
}

export interface ManagedSlotLease {
  readonly schemaVersion: 1;
  readonly pid: number;
  readonly slotId: string;
  readonly startedAt: string;
}

interface CurrentLockRecord {
  readonly pid: number;
  readonly ownerToken: string;
  readonly acquiredAt: string;
}

export function resolveDefaultManagedRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const explicit = env[ALOOK_MANAGED_ROOT_ENV]?.trim();
  if (explicit) return path.resolve(explicit);
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Alook", "runtime");
  }
  return path.join(os.homedir(), ".alook", "runtime");
}

export function managedSlotsDir(managedRoot: string): string {
  return path.join(managedRoot, "slots");
}

export function managedSlotDir(managedRoot: string, version: string): string {
  if (!parseManagedSemver(version)) {
    throw new Error(`Invalid managed slot version: ${version}`);
  }
  return path.join(managedSlotsDir(managedRoot), version);
}

export function managedSlotCliEntryPath(managedRoot: string, version: string): string {
  return path.join(managedSlotDir(managedRoot, version), "dist", "cli", "index.js");
}

export function managedCurrentJsonPath(managedRoot: string): string {
  return path.join(managedRoot, "current.json");
}

export function managedCurrentLockPath(managedRoot: string): string {
  return path.join(managedRoot, "current.lock");
}

export function managedLeasesDir(managedRoot: string): string {
  return path.join(managedRoot, "leases");
}

function validateAndNormalizeTarPath(rawPath: string, isDir: boolean): string {
  if (!rawPath || rawPath.includes("\0") || CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error("Archive entry path contains control or NUL characters");
  }
  if (rawPath.includes("\\")) {
    throw new Error(`Archive entry path contains backslash: ${rawPath}`);
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath) || rawPath.startsWith("//")) {
    throw new Error(`Archive entry path must be relative: ${rawPath}`);
  }
  const stripped = isDir ? rawPath.replace(/\/+$/, "") : rawPath;
  if (!stripped) {
    throw new Error("Archive entry path is empty");
  }
  const segments = stripped.split("/");
  if (segments.length > MANAGED_SLOT_ARCHIVE_LIMITS.maxPathDepth) {
    throw new Error(`Archive entry path exceeds max depth (${MANAGED_SLOT_ARCHIVE_LIMITS.maxPathDepth}): ${rawPath}`);
  }
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`Archive entry path contains unsafe segment: ${rawPath}`);
    }
    if (segment.includes(":")) {
      throw new Error(`Archive entry path contains colon/ADS separator: ${rawPath}`);
    }
    if (WINDOWS_RESERVED_NAME_RE.test(segment)) {
      throw new Error(`Archive entry path contains Windows reserved name: ${rawPath}`);
    }
    if (segment.endsWith(" ") || segment.endsWith(".")) {
      throw new Error(`Archive entry path contains trailing dot/space: ${rawPath}`);
    }
  }
  return segments.join("/");
}

function parseTarOctal(buffer: Buffer, offset: number, length: number): number {
  const slice = buffer.subarray(offset, offset + length);
  if ((slice[0] ?? 0) === 0x80) {
    let value = 0;
    for (let i = 1; i < slice.length; i += 1) {
      value = value * 256 + slice[i]!;
    }
    return value;
  }
  const raw = slice.toString("ascii").replace(/\0.*$/, "").trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal header value: ${raw}`);
  }
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Tar octal field out of range: ${raw}`);
  }
  return parsed;
}

function readNullTerminatedUtf8(buffer: Buffer, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length);
  const zeroIndex = slice.indexOf(0);
  return (zeroIndex >= 0 ? slice.subarray(0, zeroIndex) : slice).toString("utf8");
}

function verifyTarHeaderChecksum(header: Buffer): void {
  const expected = parseTarOctal(header, 148, 8);
  let unsignedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  if (unsignedSum !== expected) {
    throw new Error("Invalid tar header checksum");
  }
}

function parsePaxRecords(data: Buffer): Map<string, string> {
  const result = new Map<string, string>();
  let offset = 0;
  while (offset < data.byteLength) {
    const spaceIndex = data.indexOf(0x20, offset);
    if (spaceIndex <= offset) throw new Error("Malformed PAX header record");
    const lenStr = data.subarray(offset, spaceIndex).toString("ascii");
    if (!/^[1-9]\d*$/.test(lenStr)) throw new Error("Invalid PAX record length");
    const recordLen = Number(lenStr);
    const end = offset + recordLen;
    if (end > data.byteLength || data[end - 1] !== 0x0a) {
      throw new Error("Truncated PAX header record");
    }
    const body = data.subarray(spaceIndex + 1, end - 1).toString("utf8");
    const eqIndex = body.indexOf("=");
    if (eqIndex > 0) {
      result.set(body.slice(0, eqIndex), body.slice(eqIndex + 1));
    }
    offset = end;
  }
  return result;
}

interface ParsedTarFileEntry {
  readonly kind: "file" | "dir";
  readonly relPath: string;
  readonly data: Buffer;
}

function parseStrictTarEntries(tarBuffer: Buffer): ParsedTarFileEntry[] {
  const entries: ParsedTarFileEntry[] = [];
  const seenCaseFolded = new Set<string>();
  let offset = 0;
  let totalUncompressed = 0;
  let pendingPax: Map<string, string> | null = null;

  while (offset + 512 <= tarBuffer.byteLength) {
    const header = tarBuffer.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((byte) => byte === 0)) {
      break;
    }
    verifyTarHeaderChecksum(header);

    const typeFlagByte = header[156] ?? 0;
    const typeFlag = typeFlagByte === 0 ? "0" : String.fromCharCode(typeFlagByte);
    const headerSize = parseTarOctal(header, 124, 12);
    const paxSizeRaw = pendingPax?.get("size");
    const entrySize = paxSizeRaw && /^\d+$/.test(paxSizeRaw) ? Number(paxSizeRaw) : headerSize;
    if (!Number.isSafeInteger(entrySize) || entrySize < 0) {
      throw new Error("Invalid tar entry size");
    }
    if (offset + entrySize > tarBuffer.byteLength) {
      throw new Error("Truncated tar archive entry");
    }
    const data = tarBuffer.subarray(offset, offset + entrySize);
    const paddedSize = Math.ceil(entrySize / 512) * 512;
    offset += paddedSize;

    if (typeFlag === "x") {
      if (entrySize > 64 * 1024) throw new Error("PAX extended header exceeds safety cap");
      pendingPax = parsePaxRecords(data);
      continue;
    }
    if (typeFlag === "g") {
      if (entrySize > 64 * 1024) throw new Error("PAX global header exceeds safety cap");
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "5") {
      throw new Error(`Disallowed tar entry type: ${typeFlag}`);
    }

    const prefix = readNullTerminatedUtf8(header, 345, 155);
    const name = readNullTerminatedUtf8(header, 0, 100);
    const rawPath = pendingPax?.get("path") ?? (prefix ? `${prefix}/${name}` : name);
    pendingPax = null;

    if (entries.length >= MANAGED_SLOT_ARCHIVE_LIMITS.maxEntries) {
      throw new Error(`Archive exceeds max entry limit (${MANAGED_SLOT_ARCHIVE_LIMITS.maxEntries})`);
    }

    const isDir = typeFlag === "5";
    const normalizedPath = validateAndNormalizeTarPath(rawPath, isDir);
    if (isDir) {
      entries.push({ kind: "dir", relPath: normalizedPath, data: Buffer.alloc(0) });
      continue;
    }

    const folded = normalizedPath.toLowerCase();
    if (seenCaseFolded.has(folded)) {
      throw new Error(`Duplicate or case-colliding archive path: ${normalizedPath}`);
    }
    seenCaseFolded.add(folded);

    if (entrySize > MANAGED_SLOT_ARCHIVE_LIMITS.maxSingleFileBytes) {
      throw new Error(`Archive file exceeds single-file cap: ${normalizedPath}`);
    }
    totalUncompressed += entrySize;
    if (totalUncompressed > MANAGED_SLOT_ARCHIVE_LIMITS.maxUncompressedBytes) {
      throw new Error("Archive exceeds total uncompressed byte cap");
    }
    entries.push({ kind: "file", relPath: normalizedPath, data });
  }

  return entries;
}

function writeFileExclusiveNoFollow(targetPath: string, data: Buffer, mode: number): void {
  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow;
  const fd = fs.openSync(targetPath, flags, mode);
  try {
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
  if (process.platform !== "win32") {
    fs.chmodSync(targetPath, mode);
  }
}

export function extractManagedSlotArchive(options: {
  readonly archiveBytes: Uint8Array;
  readonly expectedSha256: string;
  readonly signatureText: string;
  readonly version: string;
  readonly managedRoot: string;
  readonly publicKeys?: readonly string[];
}): { readonly slotDir: string; readonly cliEntryPath: string; readonly fileCount: number } {
  if (!parseManagedSemver(options.version)) {
    throw new Error(`Invalid target slot version: ${options.version}`);
  }
  if (
    options.archiveBytes.byteLength === 0
    || options.archiveBytes.byteLength > MANAGED_SLOT_ARCHIVE_LIMITS.maxCompressedBytes
  ) {
    throw new Error("Managed slot archive size is out of bounds");
  }
  const actualSha256 = crypto.createHash("sha256").update(options.archiveBytes).digest("hex");
  if (actualSha256 !== options.expectedSha256.toLowerCase()) {
    throw new Error(`Managed slot SHA-256 mismatch: expected ${options.expectedSha256}, got ${actualSha256}`);
  }

  verifyMinisignBytes({
    data: options.archiveBytes,
    signatureText: options.signatureText,
    publicKeys: options.publicKeys,
    expectedFile: `alook-daemon-${options.version}.tar.gz`,
    expectedVersion: options.version,
  });

  const tarBuffer = zlib.gunzipSync(options.archiveBytes, {
    maxOutputLength: MANAGED_SLOT_ARCHIVE_LIMITS.maxUncompressedBytes + 512 * 256,
  });
  const entries = parseStrictTarEntries(tarBuffer);

  ensurePrivateDir(options.managedRoot);
  const stagingRoot = path.join(options.managedRoot, "staging");
  ensurePrivateDir(stagingRoot);
  const slotsRoot = managedSlotsDir(options.managedRoot);
  ensurePrivateDir(slotsRoot);

  const stageDir = path.join(
    stagingRoot,
    `slot-${options.version}-${process.pid}-${crypto.randomBytes(8).toString("hex")}`,
  );
  fs.mkdirSync(stageDir, { mode: 0o700 });

  let extractedFiles = 0;
  try {
    for (const entry of entries) {
      const targetPath = path.resolve(stageDir, entry.relPath);
      if (!targetPath.startsWith(`${stageDir}${path.sep}`)) {
        throw new Error(`Archive entry escaped staging root: ${entry.relPath}`);
      }
      if (entry.kind === "dir") {
        fs.mkdirSync(targetPath, { recursive: true, mode: 0o755 });
        continue;
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o755 });
      const mode = SLOT_EXECUTABLE_ALLOWLIST.has(entry.relPath) ? 0o755 : 0o644;
      writeFileExclusiveNoFollow(targetPath, entry.data, mode);
      extractedFiles += 1;
    }

    const pkgPath = path.join(stageDir, "package.json");
    const cliEntry = path.join(stageDir, "dist", "cli", "index.js");
    const cliMain = path.join(stageDir, "dist", "cli", "main.js");
    if (!fs.existsSync(pkgPath) || !fs.existsSync(cliEntry) || !fs.existsSync(cliMain)) {
      throw new Error("Extracted managed slot is missing required entrypoints");
    }
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown; type?: unknown };
    if (pkg.version !== options.version || pkg.type !== "module") {
      throw new Error("Extracted managed slot package.json metadata mismatch");
    }

    const finalSlotDir = managedSlotDir(options.managedRoot, options.version);
    if (fs.existsSync(finalSlotDir)) {
      const existingCli = managedSlotCliEntryPath(options.managedRoot, options.version);
      if (fs.existsSync(existingCli)) {
        fs.rmSync(stageDir, { recursive: true, force: true });
        return { slotDir: finalSlotDir, cliEntryPath: existingCli, fileCount: extractedFiles };
      }
      fs.rmSync(finalSlotDir, { recursive: true, force: true });
    }
    fs.renameSync(stageDir, finalSlotDir);
    syncDirectory(slotsRoot);
    return {
      slotDir: finalSlotDir,
      cliEntryPath: managedSlotCliEntryPath(options.managedRoot, options.version),
      fileCount: extractedFiles,
    };
  } catch (error) {
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // Best-effort staging cleanup on failure.
    }
    throw error;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameSyncWithWindowsRetry(tempPath: string, targetPath: string): void {
  const retryCodes = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      fs.renameSync(tempPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (process.platform !== "win32" || !code || !retryCodes.has(code) || attempt === 9) {
        throw error;
      }
      sleepSync(25 * (attempt + 1));
    }
  }
}

export function readManagedCurrentPointer(managedRoot: string): ManagedCurrentPointer | null {
  const filePath = managedCurrentJsonPath(managedRoot);
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("Unsafe managed current.json file type");
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<ManagedCurrentPointer>;
    if (
      parsed.schemaVersion !== 1
      || typeof parsed.currentSlot !== "string"
      || !parseManagedSemver(parsed.currentSlot)
      || typeof parsed.minSecurityVersion !== "string"
      || !parseManagedSemver(parsed.minSecurityVersion)
      || typeof parsed.highestManifestTimestamp !== "number"
      || !Number.isSafeInteger(parsed.highestManifestTimestamp)
      || parsed.highestManifestTimestamp < 0
      || typeof parsed.updatedAt !== "string"
    ) {
      return null;
    }
    if (
      parsed.previousSlot !== undefined
      && parsed.previousSlot !== null
      && (typeof parsed.previousSlot !== "string" || !parseManagedSemver(parsed.previousSlot))
    ) {
      return null;
    }
    return parsed as ManagedCurrentPointer;
  } catch {
    return null;
  }
}

export function writeManagedCurrentPointer(
  managedRoot: string,
  pointer: ManagedCurrentPointer,
): void {
  ensurePrivateDir(managedRoot);
  const targetPath = managedCurrentJsonPath(managedRoot);
  const tempPath = path.join(
    managedRoot,
    `.current.json.${process.pid}.${crypto.randomBytes(10).toString("hex")}.tmp`,
  );
  let fd: number | null = fs.openSync(tempPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(pointer, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (process.platform !== "win32") {
      fs.chmodSync(tempPath, 0o600);
    }
    renameSyncWithWindowsRetry(tempPath, targetPath);
    syncDirectory(managedRoot);
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tempPath); } catch {}
  }
}

function tryEvictStaleCurrentLock(lockPath: string, nowMs: number): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return true;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("Unsafe current.lock file type");
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<CurrentLockRecord>;
    if (isValidExternalPid(parsed.pid) && isProcessAlive(parsed.pid)) {
      return false;
    }
  } catch {
    if (nowMs - stat.mtimeMs < LOCK_STALE_CORRUPT_AGE_MS) {
      return false;
    }
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Another waiter may have already evicted the lock.
  }
  return true;
}

export async function withManagedCurrentLock<T>(
  managedRoot: string,
  fn: () => Promise<T> | T,
  options: { readonly timeoutMs?: number; readonly pollMs?: number } = {},
): Promise<T> {
  ensurePrivateDir(managedRoot);
  const lockPath = managedCurrentLockPath(managedRoot);
  const ownerToken = crypto.randomBytes(16).toString("hex");
  const record: CurrentLockRecord = {
    pid: process.pid,
    ownerToken,
    acquiredAt: new Date().toISOString(),
  };
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pollMs = options.pollMs ?? 50;
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(record), "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw error;
      tryEvictStaleCurrentLock(lockPath, Date.now());
      if (Date.now() >= deadline) {
        throw new Error("Timed out acquiring managed current.lock");
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<CurrentLockRecord>;
      if (current.ownerToken === ownerToken && current.pid === process.pid) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // Best-effort release if already gone.
    }
  }
}

export function writeManagedSlotLease(
  managedRoot: string,
  lease: Omit<ManagedSlotLease, "schemaVersion">,
): string {
  const dir = managedLeasesDir(managedRoot);
  ensurePrivateDir(dir);
  const filePath = path.join(dir, `pid-${lease.pid}.json`);
  const payload: ManagedSlotLease = {
    schemaVersion: 1,
    pid: lease.pid,
    slotId: lease.slotId,
    startedAt: lease.startedAt,
  };
  const tempPath = path.join(dir, `.pid-${lease.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tempPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  renameSyncWithWindowsRetry(tempPath, filePath);
  return filePath;
}

export function removeManagedSlotLease(managedRoot: string, pid: number = process.pid): void {
  const filePath = path.join(managedLeasesDir(managedRoot), `pid-${pid}.json`);
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore missing lease on exit.
  }
}

export function garbageCollectManagedSlots(
  managedRoot: string,
  options: { readonly nowMs?: number; readonly isPidAlive?: (pid: number) => boolean } = {},
): { readonly removedSlots: string[]; readonly keptSlots: string[] } {
  const nowMs = options.nowMs ?? Date.now();
  const aliveCheck = options.isPidAlive ?? isProcessAlive;
  const keep = new Set<string>();

  const pointer = readManagedCurrentPointer(managedRoot);
  if (pointer) {
    keep.add(pointer.currentSlot);
    if (pointer.previousSlot) keep.add(pointer.previousSlot);
  }

  const leasesDir = managedLeasesDir(managedRoot);
  if (fs.existsSync(leasesDir)) {
    for (const file of fs.readdirSync(leasesDir)) {
      const match = LEASE_FILE_RE.exec(file);
      if (!match) continue;
      const leasePath = path.join(leasesDir, file);
      const pid = Number(match[1]);
      if (!isValidExternalPid(pid) || !aliveCheck(pid)) {
        try { fs.unlinkSync(leasePath); } catch {}
        continue;
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(leasePath, "utf8")) as Partial<ManagedSlotLease>;
        if (typeof parsed.slotId === "string" && parseManagedSemver(parsed.slotId)) {
          keep.add(parsed.slotId);
        }
      } catch {
        // Ignore malformed lease.
      }
    }
  }

  const slotsRoot = managedSlotsDir(managedRoot);
  const removedSlots: string[] = [];
  const keptSlots: string[] = [];
  if (!fs.existsSync(slotsRoot)) {
    return { removedSlots, keptSlots };
  }

  for (const name of fs.readdirSync(slotsRoot)) {
    const slotPath = path.join(slotsRoot, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(slotPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    if (keep.has(name) || nowMs - stat.mtimeMs < GC_RECENT_GRACE_MS) {
      keptSlots.push(name);
      continue;
    }
    try {
      fs.rmSync(slotPath, { recursive: true, force: true });
      removedSlots.push(name);
    } catch {
      // Tolerate Windows EBUSY/EPERM locks with deferred cleanup on next GC pass.
      keptSlots.push(name);
    }
  }

  return { removedSlots, keptSlots };
}

export function isManagedRollbackAllowed(
  managedRoot: string,
  priorVersion: string,
): { readonly allowed: boolean; readonly cliEntryPath?: string; readonly reason?: string } {
  if (!parseManagedSemver(priorVersion)) {
    return { allowed: false, reason: "invalid_prior_version" };
  }
  const pointer = readManagedCurrentPointer(managedRoot);
  if (pointer && !managedSemverGte(priorVersion, pointer.minSecurityVersion)) {
    return {
      allowed: false,
      reason: `rollback_blocked_by_min_security_version:${pointer.minSecurityVersion}`,
    };
  }
  const entry = managedSlotCliEntryPath(managedRoot, priorVersion);
  try {
    const stat = fs.lstatSync(entry);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { allowed: false, reason: "prior_slot_entry_invalid" };
    }
  } catch {
    return { allowed: false, reason: "prior_slot_missing" };
  }
  return { allowed: true, cliEntryPath: entry };
}
