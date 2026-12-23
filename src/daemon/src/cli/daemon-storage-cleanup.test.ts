import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupOwnStaleDaemonLogs,
  cleanupStaleDaemonLogs,
  DEFAULT_STALE_DAEMON_LOG_TTL_DAYS,
  purgeDeletedMachineStorage,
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

describe("cleanupStaleDaemonLogs", () => {
  it("unlinks only the 4 rotating log files in dead sibling cm_* dirs older than 30d and fails closed on live/corrupt/symlinked dirs", () => {
    expect(DEFAULT_STALE_DAEMON_LOG_TTL_DAYS).toBe(30);
    const baseDir = mkTmp("daemon-stale-gc-");
    const outsideDir = mkTmp("daemon-stale-outside-");
    const daemonsRoot = path.join(baseDir, "daemons");
    const now = Date.UTC(2026, 11, 18, 12, 0, 0);
    const staleMs = now - 31 * 86_400_000;
    const freshMs = now - 29 * 86_400_000;
    const pidJson = (pid: number, machineId: string) =>
      JSON.stringify({ pid, machineId, startedAt: "2026-01-01T00:00:00Z", ownerToken: "tok" });

    const currentId = "cm_current_machine_1";
    const staleId = "cm_stale_zombie_1234";
    const staleDir = path.join(daemonsRoot, staleId);
    const credFile = path.join(daemonsRoot, `${staleId}.credential.json`);
    writeAged(credFile, JSON.stringify({ credential: "cmk_keep", machineId: staleId }), staleMs);

    const preserved = [
      path.join(staleDir, "status.json"),
      path.join(staleDir, "interrupted-turns.json"),
      path.join(staleDir, "pii", "rules.json"),
      path.join(staleDir, "local-clones", "state.json"),
    ];
    for (const file of preserved) writeAged(file, "{}", staleMs);
    for (const sub of ["pii", "local-clones"]) fs.utimesSync(path.join(staleDir, sub), staleMs / 1000, staleMs / 1000);
    const staleLogs = ["fsm-trace.jsonl", "fsm-trace.jsonl.1", "daemon.log", "daemon.log.1"];
    for (const name of staleLogs) writeAged(path.join(staleDir, name), "log\n", staleMs);
    writeAged(path.join(staleDir, "daemon.pid"), pidJson(999_991, staleId), staleMs);

    const protectedSiblings = [
      { id: currentId, extra: [] as Array<[string, string, number]> },
      { id: "cm_CURRENT_machine_1", extra: [] },
      { id: "cm_corrupt_pid_12345", extra: [["daemon.pid", '{"pid": 12345', staleMs]] },
      { id: "cm_recent_machine_12", extra: [["status.json", "{}", freshMs]] },
      { id: "cm_live_sibling_1234", extra: [["daemon.pid", pidJson(424242, "cm_live_sibling_1234"), staleMs]] },
      { id: "other_dir", extra: [] },
    ];
    for (const { id, extra } of protectedSiblings) {
      writeAged(path.join(daemonsRoot, id, "daemon.log"), "keep\n", staleMs);
      for (const [name, content, mtime] of extra) writeAged(path.join(daemonsRoot, id, name), content, mtime);
    }

    const outsideTarget = path.join(outsideDir, "daemon.log");
    writeAged(outsideTarget, "outside\n", staleMs);
    let symlinkPidLog: string | null = null;
    if (process.platform !== "win32") {
      fs.symlinkSync(outsideDir, path.join(daemonsRoot, "cm_symlink_dir_12345"));
      const symlinkFileDir = path.join(daemonsRoot, "cm_symlink_file_1234");
      fs.mkdirSync(symlinkFileDir, { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(symlinkFileDir, "daemon.log"));
      fs.lutimesSync(path.join(symlinkFileDir, "daemon.log"), staleMs / 1000, staleMs / 1000);
      const symlinkPidDir = path.join(daemonsRoot, "cm_symlink_pid_12345");
      symlinkPidLog = path.join(symlinkPidDir, "daemon.log");
      writeAged(symlinkPidLog, "keep\n", staleMs);
      fs.symlinkSync(outsideTarget, path.join(symlinkPidDir, "daemon.pid"));
      fs.lutimesSync(path.join(symlinkPidDir, "daemon.pid"), staleMs / 1000, staleMs / 1000);
    }

    const removed = cleanupStaleDaemonLogs({
      baseDir,
      currentMachineId: currentId,
      now,
      isPidAlive: (pid) => pid === 424242,
    });

    expect(removed.map((p) => path.basename(p)).sort()).toEqual([...staleLogs].sort());
    for (const name of staleLogs) expect(fs.existsSync(path.join(staleDir, name))).toBe(false);
    for (const file of [credFile, outsideTarget, ...preserved]) expect(fs.existsSync(file)).toBe(true);
    for (const { id } of protectedSiblings) expect(fs.existsSync(path.join(daemonsRoot, id, "daemon.log"))).toBe(true);
    if (symlinkPidLog) expect(fs.existsSync(symlinkPidLog)).toBe(true);
  });
});

describe("purgeDeletedMachineStorage", () => {
  it("deletes machine dir, credential, and cascade bots, failing closed on live or corrupt daemon.pid", () => {
    const baseDir = mkTmp("daemon-purge-");
    const machineId = "cm_deleted_machine_1";
    const machineDir = path.join(baseDir, "daemons", machineId);
    const credPath = path.join(baseDir, "daemons", `${machineId}.credential.json`);
    const botDir = path.join(baseDir, "bot_cascade_1");
    fs.mkdirSync(machineDir, { recursive: true });
    fs.mkdirSync(botDir, { recursive: true });
    fs.writeFileSync(path.join(machineDir, "daemon.log"), "log\n");
    fs.writeFileSync(credPath, JSON.stringify({ credential: "cmk_x", machineId }));
    fs.writeFileSync(path.join(botDir, "memory.md"), "mem\n");

    const validPid = JSON.stringify({ pid: process.pid + 1, machineId, startedAt: "2026-01-01T00:00:00Z", ownerToken: "tok" });
    fs.writeFileSync(path.join(machineDir, "daemon.pid"), validPid);
    expect(purgeDeletedMachineStorage({ baseDir, machineId, deletedBotIds: ["bot_cascade_1"], isPidAlive: () => true })).toBe(false);
    expect(fs.existsSync(machineDir)).toBe(true);

    fs.writeFileSync(path.join(machineDir, "daemon.pid"), '{"pid": 999');
    expect(purgeDeletedMachineStorage({ baseDir, machineId, deletedBotIds: ["bot_cascade_1"], isPidAlive: () => false })).toBe(false);
    expect(fs.existsSync(machineDir)).toBe(true);

    fs.writeFileSync(path.join(machineDir, "daemon.pid"), validPid);
    expect(purgeDeletedMachineStorage({ baseDir, machineId, deletedBotIds: ["bot_cascade_1"], isPidAlive: () => false })).toBe(true);
    expect(fs.existsSync(machineDir)).toBe(false);
    expect(fs.existsSync(credPath)).toBe(false);
    expect(fs.existsSync(botDir)).toBe(false);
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

    const reservedDirs = ["daemons", ".telemetry", "session-runners", "guides", "pii", "local-clones"];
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
});
