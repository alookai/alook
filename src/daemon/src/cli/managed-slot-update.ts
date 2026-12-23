import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { execFile } from "node:child_process";
import { parseReleaseVersion, releaseVersionGte } from "@alook/shared";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { ensurePrivateDir, writePrivateJsonAtomic } from "./private-json-file.js";

export const DAEMON_MINISIGN_PUBLIC_KEYS: readonly string[] = ["RWT8m33rlQbJLuXevzbPAf4wXnykOLORd9WOMEhyIQz6fVq7ebHx/a9W"];
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const SLOT_MAX_BYTES = 32 * 1024 * 1024;
const SLOT_EXEC_ALLOWLIST = new Set(["dist/cli/index.js", "dist/assets/computer-driver/macos/alook-computer-macos"]);
const REQUIRED_SLOT_FILES = ["package.json", "dist/cli/index.js", "dist/assets/quickjs/package.json"] as const;
const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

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
  minSecurityVersion: string; manifestTimestamp: number; publishedAt: string; dryRun?: boolean;
}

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
  if (!comment || /[\0\r\n]/.test(comment)) throw new Error("invalid Minisign trusted comment");
  const fields = new Map<string, string>();
  for (const part of comment.split("\t")) {
    if (part === "hashed") continue;
    const sep = part.indexOf(":");
    if (sep <= 0 || sep === part.length - 1) throw new Error("malformed Minisign trusted comment field");
    const key = part.slice(0, sep);
    if (fields.has(key)) throw new Error(`duplicate Minisign field: ${key}`);
    fields.set(key, part.slice(sep + 1));
  }
  const rawTs = fields.get("timestamp");
  const timestamp = rawTs && !rawTs.startsWith("0") && /^\d+$/.test(rawTs) ? Number(rawTs) : NaN;
  const file = fields.get("file");
  const version = fields.get("version");
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !file || !version) throw new Error("Minisign trusted comment missing required fields");
  const minSecurityVersion = fields.get("min_security_version");
  return { timestamp, file, version, ...(minSecurityVersion ? { minSecurityVersion } : {}) };
}
export function verifyMinisignBytes(
  data: Buffer, sigText: string, publicKeys: readonly string[] = DAEMON_MINISIGN_PUBLIC_KEYS,
  expected?: { file?: string; version?: string; minSecurityVersion?: string },
) {
  if (Buffer.byteLength(sigText, "utf8") > 4096) throw new Error("Minisign signature exceeds max size");
  const lines = sigText.replace(/\r?\n$/, "").split("\n").map((l) => l.replace(/\r$/, ""));
  if (lines.length !== 4 || !lines[0]!.startsWith("untrusted comment: ") || !lines[2]!.startsWith("trusted comment: ")) throw new Error("invalid Minisign signature format");
  const sigBuf = Buffer.from(lines[1]!, "base64");
  const globalSig = Buffer.from(lines[3]!, "base64");
  if (sigBuf.length !== 74 || sigBuf[0] !== 0x45 || sigBuf[1] !== 0x44 || globalSig.length !== 64) throw new Error("invalid prehashed Ed25519 Minisign signature");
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
  if (!verified) throw new Error("Minisign signature verification failed");
  const trusted = parseTrustedComment(trustedComment);
  if (expected?.file && trusted.file !== expected.file) throw new Error("Minisign trusted file mismatch");
  if (expected?.version && trusted.version !== expected.version) throw new Error("Minisign trusted version mismatch");
  if (expected?.minSecurityVersion && trusted.minSecurityVersion !== expected.minSecurityVersion) throw new Error("Minisign trusted min_security_version mismatch");
  return trusted;
}
function validateReleaseUrl(rawUrl: string, allowLocal: boolean, isRedirect = false): URL {
  const u = new URL(rawUrl);
  const host = u.hostname.toLowerCase();
  if (u.username || u.password) throw new Error("release URL must not embed credentials");
  if (allowLocal && u.protocol === "http:" && LOCAL_HOSTS.has(host)) return u;
  if (u.protocol !== "https:") throw new Error(`release URL must use HTTPS: ${rawUrl}`);
  if ((host === "releases.alook.ai" && u.pathname.startsWith("/daemon/")) || (host === "github.com" && u.pathname.startsWith("/alookai/alook/releases/download/daemon-v"))) return u;
  if (isRedirect && (host === "release-assets.githubusercontent.com" || host === "objects.githubusercontent.com")) return u;
  throw new Error(`release URL not allowlisted: ${rawUrl}`);
}
async function fetchBoundedBytes(initialUrl: string, maxBytes: number, allowLocal: boolean, fetchFn: typeof fetch, signal?: AbortSignal): Promise<Buffer> {
  let current = validateReleaseUrl(initialUrl, allowLocal);
  for (let hop = 0; hop <= 2; hop += 1) {
    const r = await fetchFn(current.toString(), { redirect: "manual", signal });
    if (r.status >= 300 && r.status < 400) {
      await r.body?.cancel().catch(() => {});
      const loc = hop < 2 ? r.headers.get("location") : null;
      if (!loc) throw new Error(`invalid redirect fetching ${initialUrl}`);
      current = validateReleaseUrl(new URL(loc, current).toString(), allowLocal, true);
      continue;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status} fetching ${current.toString()}`);
    if (Number(r.headers.get("content-length") ?? "0") > maxBytes) throw new Error("download exceeds byte cap");
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of (r.body ? (r.body as AsyncIterable<Uint8Array>) : [new Uint8Array(await r.arrayBuffer())])) {
      const buf = Buffer.from(chunk);
      if ((total += buf.length) > maxBytes) throw new Error("download exceeds byte cap");
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
  }
  throw new Error("redirect loop exhausted");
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
const parseOctal = (buf: Buffer): number => parseInt(buf.toString("ascii").replace(/\0.*$/, "").trim() || "0", 8);
export function extractManagedSlotTarGz(compressed: Buffer, managedRoot: string, version: string): string {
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
    let paxPath: string | undefined;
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
      if (typeFlag === "x") {
        paxPath = data.toString("utf8").match(/^\d+ path=([^\n]+)\n/m)?.[1];
        continue;
      }
      if (typeFlag === "g") continue;
      if (++entries > 256) throw new Error("archive exceeded max entries");
      if (typeFlag !== "0" && typeFlag !== "5") throw new Error(`forbidden tar entry type '${typeFlag}'`);
      const prefix = hdr.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
      const name = hdr.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
      const rel = validateArchivePath(paxPath ?? (prefix ? `${prefix}/${name}` : name), typeFlag === "5");
      paxPath = undefined;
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
    if (!hasRequiredSlotFiles(stageDir)) throw new Error("extracted slot missing required files");
    const finalDir = path.join(slotsDir, version);
    try {
      fs.renameSync(stageDir, finalDir);
      return finalDir;
    } catch (renameErr) {
      const intact = hasRequiredSlotFiles(finalDir) && [...stagedHashes].every(([rel, hash]) => {
        const target = path.join(finalDir, rel);
        return isRegularFile(target) && crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex") === hash;
      });
      if (intact) {
        fs.rmSync(stageDir, { recursive: true, force: true });
        return finalDir;
      }
      throw renameErr;
    }
  } catch (err) {
    fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}
export function readManagedCurrentPointer(managedRoot: string): ManagedCurrentPointer | null {
  const filePath = path.join(managedRoot, "current.json");
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 65536) throw new Error("unsafe current.json");
  const p = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<ManagedCurrentPointer>;
  if (p.schemaVersion !== 1 || typeof p.currentSlot !== "string" || !parseReleaseVersion(p.currentSlot) || typeof p.minSecurityVersion !== "string" || !parseReleaseVersion(p.minSecurityVersion) || typeof p.highestManifestTimestamp !== "number" || !Number.isFinite(p.highestManifestTimestamp)) throw new Error("invalid current.json");
  return p as ManagedCurrentPointer;
}
export async function acquireManagedCurrentLock(managedRoot: string, timeoutMs = 35_000): Promise<() => void> {
  ensurePrivateDir(managedRoot);
  const lockPath = path.join(managedRoot, "current.lock");
  const ownerToken = crypto.randomBytes(16).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, ownerToken, acquiredAt: String(Math.floor(Date.now() / 1000)) });
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const tmp = path.join(managedRoot, `.current.lock.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`);
    try {
      writeExclusiveFile(tmp, payload, 0o600, true);
      fs.linkSync(tmp, lockPath);
      fs.rmSync(tmp, { force: true });
      break;
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (Date.now() >= deadline) throw new Error("managed runtime current.lock is busy");
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  return () => {
    try {
      if ((JSON.parse(fs.readFileSync(lockPath, "utf8")) as { ownerToken?: unknown }).ownerToken === ownerToken) fs.unlinkSync(lockPath);
    } catch {
      // already released
    }
  };
}
export async function withManagedCurrentLock<T>(managedRoot: string, action: () => T | Promise<T>, timeoutMs = 35_000): Promise<T> {
  const release = await acquireManagedCurrentLock(managedRoot, timeoutMs);
  try {
    return await action();
  } finally {
    release();
  }
}
export function commitManagedSlotPointerUnlocked(args: ManagedSlotCommitArgs): { pointer: ManagedCurrentPointer; pointerChanged: boolean } {
  const cur = readManagedCurrentPointer(args.managedRoot);
  const minSec = cur && releaseVersionGte(cur.minSecurityVersion, args.minSecurityVersion) ? cur.minSecurityVersion : args.minSecurityVersion;
  if (!releaseVersionGte(args.nextVersion, minSec)) throw new Error(`slot ${args.nextVersion} below minSecurityVersion ${minSec}`);
  if (cur && args.manifestTimestamp < cur.highestManifestTimestamp) throw new Error("manifest timestamp downgrade rejected");
  if (cur && !releaseVersionGte(args.nextVersion, cur.currentSlot)) throw new Error(`slot ${args.nextVersion} is not newer than currentSlot ${cur.currentSlot}`);
  const pointerChanged = !cur || args.nextVersion !== cur.currentSlot;
  if (!pointerChanged && !hasRequiredSlotFiles(path.join(args.managedRoot, "slots", args.nextVersion))) throw new Error(`catch-up slot ${args.nextVersion} is incomplete`);
  const prevCand = pointerChanged ? (args.livePriorVersion !== args.nextVersion ? args.livePriorVersion : undefined) : cur.previousSlot;
  const previousSlot = prevCand && parseReleaseVersion(prevCand) && releaseVersionGte(prevCand, minSec) ? prevCand : undefined;
  const nextTs = Math.max(cur?.highestManifestTimestamp ?? 0, args.manifestTimestamp);
  const needsWrite = pointerChanged || minSec !== cur.minSecurityVersion || nextTs > cur.highestManifestTimestamp || previousSlot !== cur.previousSlot;
  if (!needsWrite) return { pointer: cur, pointerChanged: false };
  const ptr: ManagedCurrentPointer = {
    schemaVersion: 1, ...(cur?.nodeVersion ? { nodeVersion: cur.nodeVersion } : {}),
    currentSlot: pointerChanged ? args.nextVersion : cur.currentSlot, ...(previousSlot ? { previousSlot } : {}),
    minSecurityVersion: minSec, highestManifestTimestamp: nextTs, updatedAt: args.publishedAt,
  };
  if (!args.dryRun) writePrivateJsonAtomic(path.join(args.managedRoot, "current.json"), ptr);
  return { pointer: ptr, pointerChanged };
}
export const commitManagedSlotPointer = (args: ManagedSlotCommitArgs) => withManagedCurrentLock(args.managedRoot, () => commitManagedSlotPointerUnlocked(args));
export function assertManagedSlotRollbackAllowed(managedRoot: string, livePriorVersion: string): void {
  const cur = readManagedCurrentPointer(managedRoot);
  if (!parseReleaseVersion(livePriorVersion) || (cur && !releaseVersionGte(livePriorVersion, cur.minSecurityVersion)) || !isRegularFile(managedSlotEntryPath(managedRoot, livePriorVersion))) throw new Error(`cannot roll back managed slot to ${livePriorVersion}`);
}
export function rollbackManagedSlotPointerUnlocked(args: { managedRoot: string; failedVersion: string; livePriorVersion: string }): ManagedCurrentPointer | null {
  const cur = readManagedCurrentPointer(args.managedRoot);
  if (!cur || cur.currentSlot !== args.failedVersion || args.livePriorVersion === args.failedVersion || !parseReleaseVersion(args.livePriorVersion) || !releaseVersionGte(args.livePriorVersion, cur.minSecurityVersion) || !isRegularFile(managedSlotEntryPath(args.managedRoot, args.livePriorVersion))) return null;
  const rolled: ManagedCurrentPointer = {
    schemaVersion: 1, ...(cur.nodeVersion ? { nodeVersion: cur.nodeVersion } : {}), currentSlot: args.livePriorVersion,
    minSecurityVersion: cur.minSecurityVersion, highestManifestTimestamp: cur.highestManifestTimestamp, updatedAt: new Date().toISOString(),
  };
  writePrivateJsonAtomic(path.join(args.managedRoot, "current.json"), rolled);
  return rolled;
}
export const rollbackManagedSlotPointer = (args: { managedRoot: string; failedVersion: string; livePriorVersion: string }) => withManagedCurrentLock(args.managedRoot, () => rollbackManagedSlotPointerUnlocked(args));
export async function prepareManagedSlotUpdate(options: {
  managedRoot: string; runningVersion: string; env?: NodeJS.ProcessEnv; nodePath?: string;
  fetchFn?: typeof fetch; publicKeys?: readonly string[]; signal?: AbortSignal; skipHealthCheck?: boolean;
}): Promise<{ status: "ready" | "not_newer"; nextVersion?: string; nextEntryPath?: string; minSecurityVersion?: string; manifestTimestamp?: number; publishedAt?: string; managedRoot: string }> {
  const { managedRoot, runningVersion, env = process.env, fetchFn = fetch, publicKeys = DAEMON_MINISIGN_PUBLIC_KEYS, signal, nodePath, skipHealthCheck } = options;
  const rawChan = env.ALOOK_RELEASE_CHANNEL?.trim().toLowerCase();
  const channel: "stable" | "prerelease" = rawChan === "prerelease" || (rawChan !== "stable" && runningVersion.includes("-")) ? "prerelease" : "stable";
  const baseUrl = (env.ALOOK_RELEASE_BASE_URL?.trim() || "https://releases.alook.ai").replace(/\/+$/, "");
  const allowLocal = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl);
  const manifestFile = channel === "prerelease" ? "manifest-prerelease.json" : "manifest.json";
  const manifestUrl = `${baseUrl}/daemon/${manifestFile}`;
  const manifestBytes = await fetchBoundedBytes(manifestUrl, 256 * 1024, allowLocal, fetchFn, signal);
  const sigText = (await fetchBoundedBytes(`${manifestUrl}.minisig`, 4096, allowLocal, fetchFn, signal)).toString("utf8");
  const cur = readManagedCurrentPointer(managedRoot);
  const trusted = verifyMinisignBytes(manifestBytes, sigText, publicKeys, { file: manifestFile });
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as SignedDaemonManifest;
  const { daemon } = manifest;
  if (manifest.schemaVersion !== 1 || manifest.channel !== channel || !parseReleaseVersion(daemon.version) || !parseReleaseVersion(daemon.minSecurityVersion) || daemon.tag !== `daemon-v${daemon.version}` || !/^[0-9a-f]{64}$/.test(daemon.sha256) || !Number.isFinite(daemon.sizeBytes) || daemon.sizeBytes <= 0 || trusted.version !== daemon.version || trusted.minSecurityVersion !== daemon.minSecurityVersion || !releaseVersionGte(daemon.version, daemon.minSecurityVersion)) throw new Error("invalid daemon release manifest");
  if (cur && trusted.timestamp < cur.highestManifestTimestamp) throw new Error("manifest timestamp downgrade rejected");
  if (cur && !releaseVersionGte(daemon.version, cur.minSecurityVersion)) throw new Error("manifest violates minSecurityVersion floor");
  if (daemon.version === runningVersion || !releaseVersionGte(daemon.version, runningVersion) || (cur && !releaseVersionGte(daemon.version, cur.currentSlot))) return { status: "not_newer", managedRoot };
  const fetchOrFallback = (primary: string, fallback: string | undefined, cap: number) =>
    fetchBoundedBytes(primary, cap, allowLocal, fetchFn, signal).catch((e) => fallback ? fetchBoundedBytes(fallback, cap, allowLocal, fetchFn, signal) : Promise.reject(e));
  const tarballSigText = (await fetchOrFallback(daemon.sigUrl, daemon.fallbackSigUrl, 4096)).toString("utf8");
  const tarballBytes = await fetchOrFallback(daemon.url, daemon.fallbackUrl, SLOT_MAX_BYTES);
  if (crypto.createHash("sha256").update(tarballBytes).digest("hex") !== daemon.sha256) throw new Error("tarball SHA-256 mismatch");
  verifyMinisignBytes(tarballBytes, tarballSigText, publicKeys, { file: `alook-daemon-${daemon.version}.tar.gz`, version: daemon.version });
  const nextEntryPath = path.join(extractManagedSlotTarGz(tarballBytes, managedRoot, daemon.version), "dist", "cli", "index.js");
  if (!skipHealthCheck) {
    await new Promise<void>((resolve, reject) => execFile(
      nodePath ?? process.execPath, ["--use-system-ca", nextEntryPath, "--version"],
      { env: sanitizeChildEnv(process.env), timeout: 10_000, windowsHide: true },
      (err, stdout) => err ? reject(err) : stdout.trim().replace(/^v/, "") === daemon.version ? resolve() : reject(new Error("staged slot version mismatch")),
    ));
  }
  return { status: "ready", nextVersion: daemon.version, nextEntryPath, minSecurityVersion: daemon.minSecurityVersion, manifestTimestamp: trusted.timestamp, publishedAt: manifest.publishedAt || new Date().toISOString(), managedRoot };
}
