import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupOwnStaleDaemonLogs,
  purgeDeletedMachineStorageDetailed,
  removeManagedBotDirectory,
} from "./daemon-storage-cleanup.js";
import {
  acquireDaemonReplacementLock,
  acquireLaunchLock,
  credentialFilePathByMachineId,
  isProcessAlive,
  readCredentialFile,
  stopExactDaemonPid,
  stopExactPid,
  writeCredentialFile,
} from "./daemon-state.js";

const dirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeAged(filePath: string, content: string, mtimeMs: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  const sec = mtimeMs / 1000;
  fs.utimesSync(filePath, sec, sec);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("isProcessAlive and stopExact* pid <= 1 safety", () => {
  it("treats EPERM as alive for pid > 1, ESRCH as dead, and rejects pid <= 1 / non-safe integers without calling process.kill", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    try {
      expect(isProcessAlive(12345)).toBe(true);
      killSpy.mockClear();

      for (const badPid of [-1, 0, 1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
        expect(isProcessAlive(badPid)).toBe(false);
        await expect(stopExactPid(badPid)).rejects.toThrow("invalid daemon pid");
        await expect(stopExactDaemonPid(badPid)).rejects.toThrow("invalid daemon pid");
      }
      expect(killSpy).not.toHaveBeenCalled();

      killSpy.mockImplementation(() => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      });
      expect(isProcessAlive(12345)).toBe(false);
    } finally {
      killSpy.mockRestore();
    }
  });
});

describe("removeManagedBotDirectory", () => {
  it("deletes managed bot workspace and blocks reserved/case-variant/Windows/symlink/traversal targets", () => {
    const baseDir = mkTmp("managed-bot-rm-");
    const externalCustomDir = mkTmp("custom-bot-workdir-");
    fs.writeFileSync(path.join(externalCustomDir, "important.txt"), "keep\n");

    const botDir = path.join(baseDir, "bot_alpha");
    fs.mkdirSync(path.join(botDir, ".context_timeline"), { recursive: true });
    fs.writeFileSync(path.join(botDir, "memory.md"), "# mem\n");
    fs.writeFileSync(path.join(botDir, ".commits.jsonl"), "{}\n");

    const reservedDirs = [
      "daemons", ".telemetry", "session-runners", "guides", "pii", "local-clones", "machine", "work_threads",
    ];
    for (const reserved of reservedDirs) {
      fs.mkdirSync(path.join(baseDir, reserved), { recursive: true });
      fs.writeFileSync(path.join(baseDir, reserved, "sentinel.txt"), "keep\n");
    }
    if (process.platform !== "win32") {
      fs.symlinkSync(externalCustomDir, path.join(baseDir, "bot_symlink"));
    }

    expect(removeManagedBotDirectory(baseDir, "bot_alpha")).toBe(true);
    expect(fs.existsSync(botDir)).toBe(false);

    // Exact-case mismatch against a real bot dir must also be rejected on case-insensitive FS
    const caseBotDir = path.join(baseDir, "BotMixedCase");
    fs.mkdirSync(caseBotDir, { recursive: true });
    expect(removeManagedBotDirectory(baseDir, "botmixedcase")).toBe(false);
    expect(fs.existsSync(caseBotDir)).toBe(true);

    for (const unsafe of [
      "", ".", "..", "../escape", "a/b", "a\\b", "bot\r\n",
      "daemons", "DAEMONS", "Daemons", "daemons.", "daemons ",
      "pii", "PII", "Local-Clones", ".telemetry", "session-runners", "guides",
      "machine", "Machine", "MACHINE", "work_threads", "WORK_THREADS",
      "CON", "NUL", "com1", "nul.txt",
    ]) {
      expect(removeManagedBotDirectory(baseDir, unsafe), unsafe).toBe(false);
    }
    if (process.platform !== "win32") expect(removeManagedBotDirectory(baseDir, "bot_symlink")).toBe(false);
    for (const reserved of reservedDirs) {
      expect(fs.existsSync(path.join(baseDir, reserved, "sentinel.txt")), reserved).toBe(true);
    }
    expect(fs.existsSync(path.join(externalCustomDir, "important.txt"))).toBe(true);
  });
});

describe("read-only discovery and current-machine-scoped log cleanup", () => {
  it("readCredentialFile and readReplacementLock never mutate file permissions on read", () => {
    const baseDir = mkTmp("daemon-readonly-");
    const machineId = "cm_readonly_check_1";
    const credPath = credentialFilePathByMachineId(baseDir, machineId);
    writeCredentialFile(credPath, {
      schemaVersion: 1,
      credential: "cmk_readonly_secret",
      machineId,
      ownerUserId: "u_alice",
      serverUrl: "https://alook.ai",
      wsUrl: "wss://alook.ai/api/ws/community-daemon",
      daemonVersion: "0.1.113",
    });
    const replacement = acquireDaemonReplacementLock({
      baseDir,
      machineId,
      requestId: "readonly_req_1234567890",
    });

    if (process.platform !== "win32") {
      fs.chmodSync(credPath, 0o644);
      fs.chmodSync(replacement.path, 0o644);
    }
    const cred = readCredentialFile(credPath);
    expect(cred?.machineId).toBe(machineId);
    // Probing an active replacement lock via acquireLaunchLock reads it without mutating permissions.
    expect(() => acquireLaunchLock(baseDir, machineId, "other_owner_tok", "different_req_id_12345")).toThrow();
    if (process.platform !== "win32") {
      expect(fs.lstatSync(credPath).mode & 0o777).toBe(0o644);
      expect(fs.lstatSync(replacement.path).mode & 0o777).toBe(0o644);
    }
  });

  it("cleanupOwnStaleDaemonLogs only removes aged rotated logs inside the current machine directory", () => {
    const baseDir = mkTmp("daemon-own-gc-");
    const daemonsRoot = path.join(baseDir, "daemons");
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const staleMs = now - 31 * 86_400_000;
    const freshMs = now - 2 * 86_400_000;

    const currentId = "cm_current_machine_a";
    const siblingId = "cm_sibling_machine_b";
    const currentDir = path.join(daemonsRoot, currentId);
    const siblingDir = path.join(daemonsRoot, siblingId);

    writeAged(path.join(currentDir, "daemon.log"), "active\n", staleMs);
    writeAged(path.join(currentDir, "daemon.log.1"), "old rotated\n", staleMs);
    writeAged(path.join(currentDir, "fsm-trace.jsonl"), "active\n", staleMs);
    writeAged(path.join(currentDir, "fsm-trace.jsonl.1"), "fresh rotated\n", freshMs);

    // Sibling machine has aged rotated logs that MUST NEVER be touched by current machine startup.
    writeAged(path.join(siblingDir, "daemon.log.1"), "sibling log\n", staleMs);
    writeAged(path.join(siblingDir, "fsm-trace.jsonl.1"), "sibling trace\n", staleMs);

    const removed = cleanupOwnStaleDaemonLogs({
      baseDir,
      machineId: currentId,
      now,
    });

    expect(removed).toEqual([path.join(currentDir, "daemon.log.1")]);
    expect(fs.existsSync(path.join(currentDir, "daemon.log.1"))).toBe(false);
    expect(fs.existsSync(path.join(currentDir, "daemon.log"))).toBe(true);
    expect(fs.existsSync(path.join(currentDir, "fsm-trace.jsonl.1"))).toBe(true);
    expect(fs.existsSync(path.join(siblingDir, "daemon.log.1"))).toBe(true);
    expect(fs.existsSync(path.join(siblingDir, "fsm-trace.jsonl.1"))).toBe(true);
  });

  it("purgeDeletedMachineStorageDetailed distinguishes cleaned, skipped_live_or_unknown, and partial_fail without swallowing errors", () => {
    const baseDir = mkTmp("daemon-purge-detailed-");
    const daemonsRoot = path.join(baseDir, "daemons");

    // 1. Clean purge returns { status: "cleaned", failedCount: 0 }.
    const cleanId = "cm_purge_clean01";
    const cleanDir = path.join(daemonsRoot, cleanId);
    fs.mkdirSync(cleanDir, { recursive: true });
    fs.writeFileSync(path.join(daemonsRoot, `${cleanId}.credential.json`), "{}");
    expect(purgeDeletedMachineStorageDetailed({
      baseDir,
      machineId: cleanId,
      isPidAlive: () => false,
    })).toEqual({ status: "cleaned", failedCount: 0 });
    expect(fs.existsSync(cleanDir)).toBe(false);

    // 2. EPERM (unknown liveness) skips purge safely.
    const unknownId = "cm_purge_unkn002";
    const unknownDir = path.join(daemonsRoot, unknownId);
    fs.mkdirSync(unknownDir, { recursive: true });
    fs.writeFileSync(path.join(unknownDir, "daemon.pid"), JSON.stringify({
      pid: 4242, machineId: unknownId, startedAt: new Date().toISOString(), ownerToken: "tok_u",
    }));
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    try {
      expect(purgeDeletedMachineStorageDetailed({
        baseDir,
        machineId: unknownId,
      })).toEqual({ status: "skipped_live_or_unknown", failedCount: 0 });
      expect(fs.existsSync(unknownDir)).toBe(true);
    } finally {
      killSpy.mockRestore();
    }

    // 3. Non-ENOENT removal failure reports partial_fail and emits structured warning without raw paths.
    if (process.platform !== "win32") {
      const pfId = "cm_purge_pfail03";
      const pfDir = path.join(daemonsRoot, pfId);
      const lockedSub = path.join(pfDir, "locked");
      fs.mkdirSync(lockedSub, { recursive: true });
      fs.writeFileSync(path.join(lockedSub, "file.log"), "x");
      fs.chmodSync(lockedSub, 0o500);
      const warn = vi.fn();
      try {
        const res = purgeDeletedMachineStorageDetailed({
          baseDir,
          machineId: pfId,
          isPidAlive: () => false,
          log: { warn },
        });
        expect(res.status).toBe("partial_fail");
        expect(res.failedCount).toBeGreaterThanOrEqual(1);
        expect(warn).toHaveBeenCalledWith(
          "deleted machine storage cleanup partial failure",
          expect.objectContaining({ machineId: pfId, failedCount: res.failedCount }),
        );
      } finally {
        fs.chmodSync(lockedSub, 0o700);
      }
    }

    // 4. Unlinks `<machineId>.credential.json` FIRST while `daemon.launch.lock` is preserved.
    const orderId = "cm_purge_order04";
    const orderDir = path.join(daemonsRoot, orderId);
    fs.mkdirSync(orderDir, { recursive: true });
    const orderCred = path.join(daemonsRoot, `${orderId}.credential.json`);
    const orderLock = path.join(orderDir, "daemon.launch.lock");
    const orderLog = path.join(orderDir, "daemon.log");
    fs.writeFileSync(orderCred, "{}");
    fs.writeFileSync(orderLock, JSON.stringify({ pid: process.pid, machineId: orderId, startedAt: new Date().toISOString(), ownerToken: "tok" }));
    fs.writeFileSync(orderLog, "log");

    const orderRes = purgeDeletedMachineStorageDetailed({
      baseDir,
      machineId: orderId,
      preserveLaunchLock: true,
      isPidAlive: () => false,
    });
    expect(orderRes).toEqual({ status: "cleaned", failedCount: 0 });
    expect(fs.existsSync(orderCred)).toBe(false);
    expect(fs.existsSync(orderLog)).toBe(false);
    expect(fs.existsSync(orderLock)).toBe(true);

    // 5. Strict ENOENT on cred lstat: directory/symlink or EACCES/EIO fail-stops BEFORE touching machineDir.
    const badCredId = "cm_purge_badcred5";
    const badCredDir = path.join(daemonsRoot, badCredId);
    fs.mkdirSync(badCredDir, { recursive: true });
    fs.writeFileSync(path.join(badCredDir, "keep.log"), "keep");
    fs.mkdirSync(path.join(daemonsRoot, `${badCredId}.credential.json`));
    expect(purgeDeletedMachineStorageDetailed({ baseDir, machineId: badCredId, isPidAlive: () => false }))
      .toEqual({ status: "partial_fail", failedCount: 1 });
    expect(purgeDeletedMachineStorageDetailed({
      baseDir, machineId: badCredId, isPidAlive: () => false,
      lstatCred: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); },
    })).toEqual({ status: "partial_fail", failedCount: 1 });
    expect(fs.existsSync(path.join(badCredDir, "keep.log"))).toBe(true);
  });

  it("acquireLaunchLock evicts dead stale daemon.launch.lock via O_EXCL node-evict gate without touching Rust daemon.launch.evict.lock", () => {
    const baseDir = mkTmp("daemon-launch-evict-");
    const machineId = "cm_launch_aba_0001";
    const lockPath = path.join(baseDir, "daemons", machineId, "daemon.launch.lock");
    const rustEvictPath = path.join(baseDir, "daemons", machineId, "daemon.launch.evict.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(rustEvictPath, "rust-sentinel", { mode: 0o600 });
    const staleLock = JSON.stringify({ pid: 999_999_999, machineId, startedAt: "2026-01-01T00:00:00Z", ownerToken: "stale_tok" });
    fs.writeFileSync(lockPath, staleLock, { mode: 0o600 });

    const acquired = acquireLaunchLock(baseDir, machineId, "node_tok");
    expect(acquired).toBe(lockPath);
    expect(JSON.parse(fs.readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid, ownerToken: "node_tok" });
    expect(fs.readFileSync(rustEvictPath, "utf8")).toBe("rust-sentinel");
    expect(fs.existsSync(path.join(path.dirname(lockPath), ".daemon.launch.lock.node-evict.lock"))).toBe(false);
  });

  it("reclaims stale dead-PID node-evict gate and fences 64-bit NTFS bigint inode ABA races", () => {
    const baseDir = mkTmp("daemon-launch-bigint-aba-");
    const machineId = "cm_launch_aba_0002";
    const lockPath = path.join(baseDir, "daemons", machineId, "daemon.launch.lock");
    const gatePath = path.join(path.dirname(lockPath), ".daemon.launch.lock.node-evict.lock");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const staleLock = JSON.stringify({
      pid: 999_999_999,
      machineId,
      startedAt: "2026-01-01T00:00:00Z",
      ownerToken: "stale_tok",
    });
    fs.writeFileSync(lockPath, staleLock, { mode: 0o600 });
    fs.writeFileSync(gatePath, JSON.stringify({
      pid: 999_999_999,
      machineId: "evict",
      startedAt: "2026-01-01T00:00:00Z",
      ownerToken: "stale_gate",
    }), { mode: 0o600 });
    const oldTime = new Date(Date.now() - 30_000);
    fs.utimesSync(gatePath, oldTime, oldTime);

    // 1. Stale dead-PID node-evict gate is reclaimed and launch lock acquired cleanly.
    expect(acquireLaunchLock(baseDir, machineId, "node_tok_1")).toBe(lockPath);
    expect(fs.existsSync(gatePath)).toBe(false);

    // 2. Adjacent 64-bit NTFS bigint inodes (> Number.MAX_SAFE_INTEGER) fence ABA eviction cleanly.
    fs.writeFileSync(lockPath, staleLock, { mode: 0o600 });
    const inoA = 75_153_818_782_543_070n;
    const inoB = 75_153_818_782_543_071n;
    expect(Number(inoA)).toBe(Number(inoB));

    const originalLstat = nodeFs.lstatSync;
    const mutableFs = nodeFs as unknown as { lstatSync: typeof nodeFs.lstatSync };
    let lockStats = 0;
    const runWithSeq = (seq: readonly bigint[]) => {
      lockStats = 0;
      mutableFs.lstatSync = ((...args: Parameters<typeof nodeFs.lstatSync>) => {
        const res = originalLstat(...args);
        if (String(args[0]) === lockPath && res && typeof res.ino === "bigint") {
          const fakeIno = seq[Math.min(lockStats++, seq.length - 1)]!;
          return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { ino: fakeIno });
        }
        return res;
      }) as typeof nodeFs.lstatSync;
      syncBuiltinESMExports();
      try {
        expect(() => acquireLaunchLock(baseDir, machineId, "node_tok_2")).toThrow(/EEXIST|already exists/i);
      } finally {
        mutableFs.lstatSync = originalLstat;
        syncBuiltinESMExports();
      }
    };
    // Case A: inode changed between before-read and after-read in clearStaleOwnership.
    runWithSeq([inoA, inoB]);
    expect(fs.existsSync(lockPath)).toBe(true);
    // Case B: inode changed between clearStaleOwnership and unlinkIfUnchanged.
    runWithSeq([inoA, inoA, inoB]);
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it("handles young/aged malformed daemon.replace.lock and fences 64-bit NTFS bigint inode ABA races", () => {
    const baseDir = mkTmp("daemon-replace-lock-aba-");
    const machineId = "cm_replace_aba_0001";
    const daemonDir = path.join(baseDir, "daemons", machineId);
    const replaceLockPath = path.join(daemonDir, "daemon.replace.lock");
    const launchLockPath = path.join(daemonDir, "daemon.launch.lock");
    fs.mkdirSync(daemonDir, { recursive: true });

    // 1. Young malformed replacement lock (< 2s mtime) refuses eviction.
    fs.writeFileSync(replaceLockPath, "{corrupt-replace-lock", { mode: 0o600 });
    expect(() => acquireLaunchLock(baseDir, machineId, "tok_young"))
      .toThrow(/replacement lock was freshly created/i);
    expect(fs.existsSync(replaceLockPath)).toBe(true);

    // 2. Aged malformed replacement lock (>= 2s mtime) is evicted cleanly.
    const aged = new Date(Date.now() - 10_000);
    fs.utimesSync(replaceLockPath, aged, aged);
    expect(acquireLaunchLock(baseDir, machineId, "tok_evict")).toBe(launchLockPath);
    expect(fs.existsSync(replaceLockPath)).toBe(false);
    fs.unlinkSync(launchLockPath);

    // 3. Adjacent 64-bit NTFS bigint inodes (> Number.MAX_SAFE_INTEGER) fence ABA recovery/unlink.
    const inoA = 75_153_818_782_543_070n;
    const inoB = 75_153_818_782_543_071n;
    expect(Number(inoA)).toBe(Number(inoB));

    const originalStat = nodeFs.statSync;
    const mutableFs = nodeFs as unknown as { statSync: typeof nodeFs.statSync };
    const withStatSeq = (seq: readonly bigint[], run: () => void) => {
      let idx = 0;
      mutableFs.statSync = ((...args: Parameters<typeof nodeFs.statSync>) => {
        const res = originalStat(...args);
        if (String(args[0]) === replaceLockPath && res && typeof res.ino === "bigint") {
          const fakeIno = seq[Math.min(idx++, seq.length - 1)]!;
          return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { ino: fakeIno });
        }
        return res;
      }) as typeof nodeFs.statSync;
      syncBuiltinESMExports();
      try {
        run();
      } finally {
        mutableFs.statSync = originalStat;
        syncBuiltinESMExports();
      }
    };

    fs.writeFileSync(replaceLockPath, "{corrupt-replace-lock", { mode: 0o600 });
    fs.utimesSync(replaceLockPath, aged, aged);
    // Case A: inode changed between before-read and after-read -> throws recovery race error.
    withStatSeq([inoA, inoB], () => {
      expect(() => acquireLaunchLock(baseDir, machineId, "tok_aba_read"))
        .toThrow(/replacement lock changed during recovery/i);
    });
    expect(fs.existsSync(replaceLockPath)).toBe(true);

    // Case B: inode changed right before unlink -> unlink is skipped and replacement lock stays intact.
    withStatSeq([inoA, inoA, inoB], () => {
      expect(acquireLaunchLock(baseDir, machineId, "tok_aba_unlink")).toBe(launchLockPath);
    });
    expect(fs.existsSync(replaceLockPath)).toBe(true);
    fs.unlinkSync(launchLockPath);
  });
});
