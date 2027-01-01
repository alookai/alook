import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { homedir } from "node:os";
import { parseReleaseVersion } from "@alook/shared";
import { ensurePrivateDir, writePrivateJsonAtomic, writePrivateJsonExclusive } from "./private-json-file.js";
import { parseDaemonInstallSource, type DaemonInstallSource } from "./daemon-install-source.js";
import { sameDaemonOwnership, type DaemonOwnerContext } from "./daemon-ownership.js";

/**
 * Grace window for a daemon to exit on SIGTERM before we escalate to SIGKILL.
 * Must stay strictly above `SESSION_STOP_GRACE_MS` — the daemon's own SIGTERM
 * handler awaits every agent session's kill (each with its own grace), so this
 * window has to contain those.
 */
const STOP_GRACE_MS = 5000;

const STOP_KILL_GRACE_MS = 2_000;

const POLL_MS = 100;

const YOUNG_LOCK_GRACE_MS = 2_000;

export type ProcessLiveness = "alive" | "dead" | "unknown";

const MACHINE_ID_PATTERN = /^cm_[A-Za-z0-9_-]{8,64}$/;

const LEGACY_DAEMON_ID_PATTERN = /^[a-f0-9]{12}$/;

function resolveDefaultBaseDir(): string {
  const root = process.env.ALOOK_PROJECT_ROOT || path.join(homedir(), ".alook");
  return path.join(root, "daemon");
}

export const DEFAULT_BASE_DIR = resolveDefaultBaseDir();

export function daemonsDir(baseDir: string): string {
  return path.join(baseDir, "daemons");
}

/**
 * Per-daemon subdirectory. Each daemon's own on-disk files (daemon.pid +
 * status.json + fsm-trace.jsonl + daemon.log) live under `daemons/<id>/`, so
 * multiple daemons sharing a baseDir never clobber a shared file.
 *
 * `<id>` is the daemon's STABLE identity — the server-issued **machineId**
 * (batch C0.1). It was `sha256(opts.machineKey)` (C0), but the reconnect flow
 * mints a fresh one-time `cmt_` every reconnect (all bound to the same
 * machineId), so hashing the CLI key drifted the directory on every reconnect —
 * orphan subdirs + a double-start guard that never fired. machineId is stable
 * across reconnects (activate reuses the same machine row) and is what
 * `daemon list` shows / `daemon stop <id>` takes.
 */
export function daemonDirById(baseDir: string, id: string): string {
  return path.join(daemonsDir(baseDir), validateDaemonId(id));
}

export function validateMachineId(machineId: string): string {
  if (!MACHINE_ID_PATTERN.test(machineId)) throw new Error("invalid machine identity returned by server");
  return machineId;
}

export function isDaemonId(id: string): boolean {
  return MACHINE_ID_PATTERN.test(id) || LEGACY_DAEMON_ID_PATTERN.test(id);
}

function validateDaemonId(id: string): string {
  if (!isDaemonId(id)) throw new Error("invalid daemon id");
  return id;
}

export function pidfilePathById(baseDir: string, id: string): string {
  return path.join(daemonDirById(baseDir, id), "daemon.pid");
}

export function statusFilePathById(baseDir: string, id: string): string {
  return path.join(daemonDirById(baseDir, id), "status.json");
}

export function isValidExternalPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1;
}

export function resolveWindowsTaskkillExe(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "taskkill.exe");
}

export function probeRawPidLiveness(pid: number): ProcessLiveness {
  if (!isValidExternalPid(pid)) return "dead";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ESRCH" ? "dead" : "unknown";
  }
}

export function isProcessAlive(pid: number): boolean {
  return probeRawPidLiveness(pid) !== "dead";
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<ProcessLiveness> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = probeRawPidLiveness(pid);
    if (status !== "alive") return status;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return probeRawPidLiveness(pid);
}

export interface DaemonPidFile {
  pid: number;
  machineId?: string;
  startedAt?: string;
  ownerToken?: string;
  key?: string;
}

export interface DaemonReplacementLock {
  pid: number;
  machineId: string;
  startedAt: string;
  ownerToken: string;
  requestId: string;
}

function parsePidFileContent(raw: string): DaemonPidFile | null {
  try {
    const content = JSON.parse(raw);
    if (!isValidExternalPid(content.pid)) return null;
    if (
      typeof content.machineId === "string" &&
      typeof content.startedAt === "string" &&
      typeof content.ownerToken === "string"
    ) {
      return {
        pid: content.pid,
        machineId: content.machineId,
        startedAt: content.startedAt,
        ownerToken: content.ownerToken,
      };
    }
    if (typeof content.key === "string") return { pid: content.pid, key: content.key };
  } catch {  }
  return null;
}

export function readPidFile(filePath: string): DaemonPidFile | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return parsePidFileContent(fs.readFileSync(filePath, "utf8"));
  } catch {  }
  return null;
}

function secureExistingFile(filePath: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return;
    throw err;
  }
  if (!stat.isFile()) throw new Error("unsafe daemon ownership file type");
  try {
    fs.chmodSync(filePath, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw err;
  }
}

function unlinkIfUnchanged(filePath: string, expected: fs.BigIntStats, expectedRawBytes: Buffer): void {
  try {
    const cur = fs.lstatSync(filePath, { bigint: true });
    if (
      !cur.isFile()
      || cur.dev !== expected.dev
      || cur.ino !== expected.ino
      || cur.mtimeNs !== expected.mtimeNs
    ) return;
    if (fs.readFileSync(filePath).equals(expectedRawBytes)) fs.unlinkSync(filePath);
  } catch { /* raced or already removed */ }
}

function withNodeEvictGate(filePath: string, action: () => void): void {
  const gatePath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.node-evict.lock`);
  const token = crypto.randomBytes(12).toString("hex");
  const tryWriteGate = (): boolean => {
    try {
      writePrivateJsonExclusive(gatePath, { pid: process.pid, machineId: "evict", startedAt: new Date().toISOString(), ownerToken: token });
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST" || code === "EPERM" || code === "EACCES" || code === "EBUSY") return false;
      throw err;
    }
  };
  let acquired = tryWriteGate();
  if (!acquired) {
    try {
      const st = fs.lstatSync(gatePath, { bigint: true });
      const raw = st.isFile() ? fs.readFileSync(gatePath) : null;
      const parsed = raw ? parsePidFileContent(raw.toString("utf8")) : null;
      const age = Date.now() - Number(st.mtimeMs);
      if (raw && ((parsed && probeRawPidLiveness(parsed.pid) === "dead" && age >= 15_000) || (!parsed && age >= 20_000))) {
        unlinkIfUnchanged(gatePath, st, raw);
        acquired = tryWriteGate();
      }
    } catch { /* ignore */ }
  }
  if (!acquired) return;
  try { action(); } finally { removeOwnedFile(gatePath, process.pid, token); }
}

function removeRegularPidFileIf(filePath: string, predicate: (rec: DaemonPidFile) => boolean): void {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) return;
    const content = parsePidFileContent(fs.readFileSync(filePath, "utf8"));
    if (content && predicate(content)) fs.unlinkSync(filePath);
  } catch { /* already removed */ }
}

export function removeOwnedFile(filePath: string, pid: number, ownerToken: string): void {
  removeRegularPidFileIf(filePath, (c) => c.pid === pid && c.ownerToken === ownerToken);
}

export function removePidFileIfMatches(filePath: string, expected: DaemonPidFile): void {
  if (expected.ownerToken) removeOwnedFile(filePath, expected.pid, expected.ownerToken);
  else removeRegularPidFileIf(filePath, (c) => c.pid === expected.pid && c.key === expected.key);
}

function malformedPidHint(raw: string): number | null {
  const match = raw.match(/"pid"\s*:\s*(\d+)/);
  if (!match) return null;
  const pid = Number(match[1]);
  return isValidExternalPid(pid) ? pid : null;
}

function clearStaleOwnership(filePath: string, liveError: (pid: number) => Error, useEvictGate = false): void {
  let before: fs.BigIntStats;
  let rawBytes: Buffer;
  try {
    before = fs.lstatSync(filePath, { bigint: true });
    if (!before.isFile()) throw new Error("unsafe daemon ownership file type");
    rawBytes = fs.readFileSync(filePath);
    const afterRead = fs.lstatSync(filePath, { bigint: true });
    if (
      afterRead.dev !== before.dev
      || afterRead.ino !== before.ino
      || afterRead.size !== before.size
      || afterRead.mtimeNs !== before.mtimeNs
    ) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return;
    if (error instanceof Error && error.message.includes("unsafe daemon ownership")) throw error;
    return;
  }
  const raw = rawBytes.toString("utf8");
  const valid = parsePidFileContent(raw);
  const pid = valid ? valid.pid : malformedPidHint(raw);
  if (!valid && Date.now() - Number(before.mtimeMs) < YOUNG_LOCK_GRACE_MS) {
    throw new Error("daemon ownership lock was freshly created; refusing eviction");
  }
  if (pid) {
    const liveness = probeRawPidLiveness(pid);
    if (liveness === "alive") throw liveError(pid);
    if (liveness === "unknown") throw new Error(`cannot verify daemon lock/pidfile ownership (pid ${pid} status unknown)`);
  }
  const doUnlink = () => unlinkIfUnchanged(filePath, before, rawBytes);
  if (useEvictGate) withNodeEvictGate(filePath, doUnlink);
  else doUnlink();
}

function replacementLockPathById(baseDir: string, machineId: string): string {
  return path.join(daemonDirById(baseDir, machineId), "daemon.replace.lock");
}

function readReplacementLock(filePath: string): DaemonReplacementLock | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile()) throw new Error("unsafe daemon replacement lock type");
    const content = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<DaemonReplacementLock>;
    if (
      !isValidExternalPid(content.pid)
      || typeof content.machineId !== "string"
      || typeof content.startedAt !== "string"
      || typeof content.ownerToken !== "string"
      || typeof content.requestId !== "string"
    ) return null;
    return content as DaemonReplacementLock;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function replacementLocksEqual(a: DaemonReplacementLock, b: DaemonReplacementLock): boolean {
  return a.pid === b.pid
    && a.machineId === b.machineId
    && a.startedAt === b.startedAt
    && a.ownerToken === b.ownerToken
    && a.requestId === b.requestId;
}

export function removeReplacementLockIfMatches(
  filePath: string,
  expected: DaemonReplacementLock,
): void {
  try {
    const current = readReplacementLock(filePath);
    if (current && replacementLocksEqual(current, expected)) fs.unlinkSync(filePath);
  } catch {  }
}

function checkReplacementLock(
  baseDir: string,
  machineId: string,
  resumeRequestId?: string,
): void {
  const lockPath = replacementLockPathById(baseDir, machineId);
  if (!fs.existsSync(lockPath)) return;
  const lock = readReplacementLock(lockPath);
  if (!lock) {
    let before: fs.BigIntStats;
    let raw: string;
    try {
      before = fs.statSync(lockPath, { bigint: true });
      if (Date.now() - Number(before.mtimeMs) < YOUNG_LOCK_GRACE_MS) {
        throw new Error(`daemon '${machineId}' replacement lock was freshly created; refusing eviction`);
      }
      raw = fs.readFileSync(lockPath, "utf8");
      const afterRead = fs.statSync(lockPath, { bigint: true });
      if (
        afterRead.dev !== before.dev
        || afterRead.ino !== before.ino
        || afterRead.size !== before.size
        || afterRead.mtimeNs !== before.mtimeNs
      ) throw new Error(`daemon '${machineId}' replacement lock changed during recovery`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
    const pid = malformedPidHint(raw);
    if (pid) {
      const liveness = probeRawPidLiveness(pid);
      if (liveness === "alive") throw new Error(`daemon '${machineId}' replacement lock is malformed but owned by live pid ${pid}`);
      if (liveness === "unknown") throw new Error(`daemon '${machineId}' replacement lock pid ${pid} liveness could not be verified`);
    }
    try {
      const current = fs.statSync(lockPath, { bigint: true });
      if (
        current.dev === before.dev
        && current.ino === before.ino
        && current.size === before.size
        && current.mtimeNs === before.mtimeNs
      ) fs.unlinkSync(lockPath);
    } catch {  }
    return;
  }
  const liveness = probeRawPidLiveness(lock.pid);
  if (liveness === "dead") {
    removeReplacementLockIfMatches(lockPath, lock);
    return;
  }
  if (liveness === "unknown") {
    throw new Error(`daemon '${machineId}' replacement lock pid ${lock.pid} liveness could not be verified`);
  }
  if (resumeRequestId && lock.requestId === resumeRequestId) return;
  throw new Error(`daemon '${machineId}' replacement already in progress (pid ${lock.pid})`);
}

export function acquireDaemonReplacementLock(args: {
  baseDir: string;
  machineId: string;
  requestId: string;
}): { path: string; lock: DaemonReplacementLock } {
  const lockPath = replacementLockPathById(args.baseDir, args.machineId);
  ensurePrivateDir(path.dirname(lockPath));
  checkReplacementLock(args.baseDir, args.machineId);
  const lock: DaemonReplacementLock = {
    pid: process.pid,
    machineId: args.machineId,
    startedAt: new Date().toISOString(),
    ownerToken: crypto.randomBytes(24).toString("base64url"),
    requestId: args.requestId,
  };
  writePrivateJsonExclusive(lockPath, lock);
  return { path: lockPath, lock };
}

/**
 * COARSE start-lock for first pairing only: the machineId isn't known until
 * after async `/activate`, so this baseDir-level lock blocks a duplicate local
 * start during that window. Exact-machine reconnect already owns its replacement
 * request and goes straight to the per-machine launch lock.
 */
function coarseStartLockPath(baseDir: string): string {
  return path.join(daemonsDir(baseDir), ".start.lock");
}

export function acquireCoarseLock(baseDir: string, ownerToken: string): string {
  const lf = coarseStartLockPath(baseDir);
  ensurePrivateDir(path.dirname(lf));
  secureExistingFile(lf);
  clearStaleOwnership(lf, (pid) => new Error(`another daemon start is in progress on this machine (pid ${pid})`));
  writePrivateJsonExclusive(lf, { pid: process.pid, machineId: "coarse", startedAt: new Date().toISOString(), ownerToken });
  return lf;
}

export function acquireLaunchLock(
  baseDir: string,
  machineId: string,
  ownerToken: string,
  resumeRequestId?: string,
): string {
  const daemonDir = daemonDirById(baseDir, machineId);
  ensurePrivateDir(daemonDir);
  const lockPath = path.join(daemonDir, "daemon.launch.lock");
  const finalPath = pidfilePathById(baseDir, machineId);
  checkReplacementLock(baseDir, machineId, resumeRequestId);
  secureExistingFile(lockPath);
  secureExistingFile(finalPath);
  clearStaleOwnership(finalPath, (pid) => new Error(`daemon '${machineId}' already running (pid ${pid})`));
  clearStaleOwnership(lockPath, (pid) => new Error(`daemon '${machineId}' start already in progress (pid ${pid})`), true);
  writePrivateJsonExclusive(lockPath, { pid: process.pid, machineId, startedAt: new Date().toISOString(), ownerToken });
  return lockPath;
}

export function commitFinalPidfile(
  baseDir: string,
  machineId: string,
  pid: number,
  startedAt: string,
  ownerToken: string,
): string {
  const filePath = pidfilePathById(baseDir, machineId);
  writePrivateJsonExclusive(filePath, { pid, machineId, startedAt, ownerToken });
  return filePath;
}

function legacyPidfileCandidates(baseDir: string): string[] {
  const dir = daemonsDir(baseDir);
  if (!fs.existsSync(dir)) return [];
  const candidates: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      candidates.push(path.join(dir, entry.name, "daemon.pid"));
    } else if (entry.isFile() && entry.name.endsWith(".pid")) {
      candidates.push(path.join(dir, entry.name));
    }
  }
  return candidates;
}

export function reconcileLegacyMachineKeyOwnership(baseDir: string, machineKey: string): void {
  for (const candidate of legacyPidfileCandidates(baseDir)) {
    const owner = readPidFile(candidate);
    if (!owner?.key || owner.key !== machineKey) continue;
    secureExistingFile(candidate);
    const current = readPidFile(candidate);
    if (!current?.key || current.key !== machineKey) continue;
    if (isProcessAlive(current.pid)) {
      throw new Error(`legacy daemon already running (pid ${current.pid})`);
    }
    removePidFileIfMatches(candidate, current);
  }
}

/**
 * Core stop: SIGTERM → wait for the daemon's own ordered shutdown (stopAll
 * agent children, close channel/proxy, remove pidfile) → escalate to SIGKILL
 * only if it overruns the grace window. This kill/teardown semantic is
 * unchanged by stop-by-id —
 * only HOW the daemon is addressed changed (its list id, not a machine key).
 */
export async function stopExactPid(pid: number): Promise<void> {
  if (!isValidExternalPid(pid)) throw new Error("invalid daemon pid");
  const initial = probeRawPidLiveness(pid);
  if (initial === "dead") return;
  if (initial === "unknown") throw new Error(`refusing to stop pid ${pid}: process liveness is unknown`);
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if (probeRawPidLiveness(pid) !== "dead") throw error;
  }

  const afterTerm = await waitForPidExit(pid, STOP_GRACE_MS);
  if (afterTerm === "dead") return;
  if (afterTerm === "unknown") throw new Error(`refusing to escalate SIGKILL for pid ${pid}: process liveness is unknown`);
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (probeRawPidLiveness(pid) !== "dead") throw error;
  }
  const afterKill = await waitForPidExit(pid, STOP_KILL_GRACE_MS);
  if (afterKill !== "dead") {
    throw new Error(`daemon (pid ${pid}) is still running after SIGKILL`);
  }
}

export async function stopExactDaemonPid(pid: number): Promise<void> {
  if (!isValidExternalPid(pid)) throw new Error("invalid daemon pid");
  await stopExactPid(pid);
}

export interface DaemonLaunchRecord {
  schemaVersion: 1;
  credential: string;
  machineId: string;
  ownerUserId?: string;
  serverUrl: string;
  wsUrl: string;
  daemonVersion: string;
  installSource?: DaemonInstallSource;
  autoUpdate?: boolean;
}

/**
 * Path to the persisted `cmk_` credential file for a paired machine.
 * Derived from the server-supplied `machineId` (stable across credential
 * rotates), so the file self-overwrites on reconnect and no orphaned 0600
 * files accumulate on disk.
 */
export function credentialFilePathByMachineId(baseDir: string, machineId: string): string {
  return path.join(daemonsDir(baseDir), `${validateMachineId(machineId)}.credential.json`);
}

export function savedDaemonMachineIds(opts: { baseDir?: string } = {}): string[] {
  const baseDir = opts.baseDir || process.env.ALOOK_DATA_DIR || DEFAULT_BASE_DIR;
  const dir = daemonsDir(baseDir);
  let entries: string[];
  try { entries = fs.readdirSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((name) => name.endsWith(".credential.json"))
    .map((name) => name.slice(0, -".credential.json".length))
    .filter((id) => MACHINE_ID_PATTERN.test(id))
    .sort();
}

export function readCredentialFile(filePath: string): (DaemonLaunchRecord | { credential: string; machineId: string; ownerUserId?: string }) | null {
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile()) throw new Error("unsafe daemon credential file type");
  try {
    const content = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (
      typeof content.credential === "string" &&
      content.credential.startsWith("cmk_") &&
      typeof content.machineId === "string"
    ) {
      const ownerUserId = typeof content.ownerUserId === "string" && content.ownerUserId.trim().length > 0
        ? content.ownerUserId.trim()
        : undefined;
      if (
        content.schemaVersion === 1
        && typeof content.serverUrl === "string"
        && typeof content.wsUrl === "string"
        && typeof content.daemonVersion === "string"
      ) {
        const installSource = parseDaemonInstallSource(content.installSource) ?? undefined;
        const autoUpdate = content.autoUpdate === true ? true : undefined;
        return {
          schemaVersion: 1,
          credential: content.credential,
          machineId: content.machineId,
          ...(ownerUserId ? { ownerUserId } : {}),
          serverUrl: content.serverUrl,
          wsUrl: content.wsUrl,
          daemonVersion: content.daemonVersion,
          ...(installSource ? { installSource } : {}),
          ...(autoUpdate ? { autoUpdate } : {}),
        };
      }
      return { credential: content.credential, machineId: content.machineId, ...(ownerUserId ? { ownerUserId } : {}) };
    }
  } catch { /* malformed */ }
  return null;
}

export function writeCredentialFile(filePath: string, record: DaemonLaunchRecord): void {
  writePrivateJsonAtomic(filePath, record);
}

export function readDaemonLaunchRecord(baseDir: string, machineId: string): DaemonLaunchRecord {
  const record = readCredentialFile(credentialFilePathByMachineId(baseDir, machineId));
  if (
    !record
    || !("schemaVersion" in record)
    || record.schemaVersion !== 1
    || !parseReleaseVersion(record.daemonVersion)
  ) {
    throw new Error("daemon launch record is missing or requires a manual start upgrade");
  }
  validateMachineId(record.machineId);
  if (record.machineId !== machineId) throw new Error("daemon launch record machine mismatch");
  return record;
}

/**
 * Look through the daemons dir for a `<machineId>.credential.json` whose
 * stored bearer matches. Used when the caller passes an already-issued
 * `cmk_` so we can restore the paired `machineId` without a server call.
 */
export function findExistingCredentialForBearer(
  baseDir: string,
  bearer: string
): (DaemonLaunchRecord | { credential: string; machineId: string; ownerUserId?: string }) | null {
  const dir = daemonsDir(baseDir);
  if (!fs.existsSync(dir)) return null;
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".credential.json")) continue;
    const parsed = readCredentialFile(path.join(dir, file));
    if (parsed && parsed.credential === bearer) return parsed;
  }
  return null;
}

export function daemonProcessArguments(action: "run" | "refresh-run"): string[] {
  const command = process.env.ALOOK_DAEMON_PACKAGE_WRAPPER === "1" ? [action] : ["daemon", action];
  return [...process.execArgv, process.argv[1]!, ...command];
}

export function ownsDaemon(context: DaemonOwnerContext): boolean {
  const current = readPidFile(pidfilePathById(context.baseDir, context.machineId));
  return sameDaemonOwnership(current, context);
}
