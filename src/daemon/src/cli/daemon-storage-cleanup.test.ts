import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupStaleDaemonLogs,
  DEFAULT_STALE_DAEMON_LOG_TTL_DAYS,
  purgeDeletedMachineStorage,
  removeManagedBotDirectory,
} from "./daemon-storage-cleanup.js";
import { isProcessAlive } from "./daemon-state.js";

const dirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function setMtime(filePath: string, ms: number): void {
  const sec = ms / 1000;
  fs.utimesSync(filePath, sec, sec);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("isProcessAlive EPERM handling", () => {
  it("treats EPERM from process.kill(pid, 0) as alive", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    expect(isProcessAlive(12345)).toBe(true);
  });

  it("treats ESRCH from process.kill(pid, 0) as dead", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    });
    expect(isProcessAlive(12345)).toBe(false);
  });
});

describe("cleanupStaleDaemonLogs", () => {
  it("unlinks only the 4 rotating log files in dead sibling cm_* dirs older than 30d and preserves all other state", () => {
    expect(DEFAULT_STALE_DAEMON_LOG_TTL_DAYS).toBe(30);
    const baseDir = mkTmp("daemon-stale-gc-");
    const outsideDir = mkTmp("daemon-stale-outside-");
    const daemonsRoot = path.join(baseDir, "daemons");
    const now = Date.UTC(2026, 11, 18, 12, 0, 0);
    const staleMs = now - 31 * 86_400_000;
    const freshMs = now - 29 * 86_400_000;

    const currentId = "cm_current_machine_1";
    const staleId = "cm_stale_zombie_1234";
    const freshId = "cm_recent_machine_12";
    const liveId = "cm_live_sibling_1234";
    const nonMachineDir = path.join(daemonsRoot, "other_dir");

    for (const dir of [
      path.join(daemonsRoot, currentId),
      path.join(daemonsRoot, staleId),
      path.join(daemonsRoot, freshId),
      path.join(daemonsRoot, liveId),
      nonMachineDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const credFile = path.join(daemonsRoot, `${staleId}.credential.json`);
    fs.writeFileSync(credFile, JSON.stringify({ credential: "cmk_keep", machineId: staleId }));
    setMtime(credFile, staleMs);

    const staleDir = path.join(daemonsRoot, staleId);
    const preservedFiles = [
      path.join(staleDir, "status.json"),
      path.join(staleDir, "interrupted-turns.json"),
      path.join(staleDir, "pii", "rules.json"),
      path.join(staleDir, "local-clones", "state.json"),
    ];
    fs.mkdirSync(path.join(staleDir, "pii"), { recursive: true });
    fs.mkdirSync(path.join(staleDir, "local-clones"), { recursive: true });
    for (const file of preservedFiles) {
      fs.writeFileSync(file, "{}");
      setMtime(file, staleMs);
    }
    setMtime(path.join(staleDir, "pii"), staleMs);
    setMtime(path.join(staleDir, "local-clones"), staleMs);

    const staleLogs = ["fsm-trace.jsonl", "fsm-trace.jsonl.1", "daemon.log", "daemon.log.1"];
    for (const name of staleLogs) {
      const p = path.join(staleDir, name);
      fs.writeFileSync(p, "log\n");
      setMtime(p, staleMs);
    }
    fs.writeFileSync(path.join(staleDir, "daemon.pid"), JSON.stringify({ pid: 999_991, machineId: staleId, startedAt: "2026-01-01T00:00:00Z", ownerToken: "tok" }));
    setMtime(path.join(staleDir, "daemon.pid"), staleMs);

    // Current machine: old log file MUST be skipped
    const currentLog = path.join(daemonsRoot, currentId, "daemon.log");
    fs.writeFileSync(currentLog, "current\n");
    setMtime(currentLog, staleMs);

    // Fresh sibling: touched 29d ago -> MUST be skipped
    const freshLog = path.join(daemonsRoot, freshId, "daemon.log");
    const freshStatus = path.join(daemonsRoot, freshId, "status.json");
    fs.writeFileSync(freshLog, "fresh\n");
    fs.writeFileSync(freshStatus, "{}");
    setMtime(freshLog, staleMs);
    setMtime(freshStatus, freshMs);

    // Live sibling: old files but live PID -> MUST be skipped
    const liveLog = path.join(daemonsRoot, liveId, "daemon.log");
    fs.writeFileSync(liveLog, "live\n");
    setMtime(liveLog, staleMs);
    const livePidFile = path.join(daemonsRoot, liveId, "daemon.pid");
    fs.writeFileSync(livePidFile, JSON.stringify({ pid: 424242, machineId: liveId, startedAt: "2026-01-01T00:00:00Z", ownerToken: "tok" }));
    setMtime(livePidFile, staleMs);

    // Symlink dir and symlink log file MUST never be followed or unlinked
    const outsideTarget = path.join(outsideDir, "daemon.log");
    fs.writeFileSync(outsideTarget, "outside\n");
    setMtime(outsideTarget, staleMs);
    const symlinkMachineId = "cm_symlink_dir_12345";
    const symlinkFileMachineId = "cm_symlink_file_1234";
    if (process.platform !== "win32") {
      fs.symlinkSync(outsideDir, path.join(daemonsRoot, symlinkMachineId));
      const symlinkFileDir = path.join(daemonsRoot, symlinkFileMachineId);
      fs.mkdirSync(symlinkFileDir, { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(symlinkFileDir, "daemon.log"));
      fs.lutimesSync(path.join(symlinkFileDir, "daemon.log"), staleMs / 1000, staleMs / 1000);
    }

    const removed = cleanupStaleDaemonLogs({
      baseDir,
      currentMachineId: currentId,
      now,
      isPidAlive: (pid) => pid === 424242,
    });

    expect(removed.map((p) => path.basename(p)).sort()).toEqual([...staleLogs].sort());
    for (const name of staleLogs) {
      expect(fs.existsSync(path.join(staleDir, name))).toBe(false);
    }
    expect(fs.existsSync(credFile)).toBe(true);
    for (const file of preservedFiles) {
      expect(fs.existsSync(file)).toBe(true);
    }
    expect(fs.existsSync(currentLog)).toBe(true);
    expect(fs.existsSync(freshLog)).toBe(true);
    expect(fs.existsSync(liveLog)).toBe(true);
    expect(fs.existsSync(outsideTarget)).toBe(true);
  });
});

describe("purgeDeletedMachineStorage", () => {
  it("deletes machine dir, credential file, and cascade deletedBotIds, and refuses if another live PID owns daemon.pid", () => {
    const baseDir = mkTmp("daemon-purge-");
    const machineId = "cm_deleted_machine_1";
    const machineDir = path.join(baseDir, "daemons", machineId);
    const credPath = path.join(baseDir, "daemons", `${machineId}.credential.json`);
    const botDir = path.join(baseDir, "bot_cascade_1");
    fs.mkdirSync(machineDir, { recursive: true });
    fs.mkdirSync(botDir, { recursive: true });
    fs.writeFileSync(path.join(machineDir, "daemon.log"), "log\n");
    fs.writeFileSync(path.join(machineDir, "fsm-trace.jsonl"), "{}\n");
    fs.writeFileSync(credPath, JSON.stringify({ credential: "cmk_x", machineId }));
    fs.writeFileSync(path.join(botDir, "memory.md"), "mem\n");

    // Refuses while a different live PID owns daemon.pid
    fs.writeFileSync(
      path.join(machineDir, "daemon.pid"),
      JSON.stringify({ pid: process.pid + 1, machineId, startedAt: "2026-01-01T00:00:00Z", ownerToken: "tok" }),
    );
    expect(purgeDeletedMachineStorage({
      baseDir,
      machineId,
      deletedBotIds: ["bot_cascade_1"],
      isPidAlive: () => true,
    })).toBe(false);
    expect(fs.existsSync(machineDir)).toBe(true);
    expect(fs.existsSync(credPath)).toBe(true);
    expect(fs.existsSync(botDir)).toBe(true);

    // Purges once no other live PID owns it
    expect(purgeDeletedMachineStorage({
      baseDir,
      machineId,
      deletedBotIds: ["bot_cascade_1"],
      isPidAlive: () => false,
    })).toBe(true);
    expect(fs.existsSync(machineDir)).toBe(false);
    expect(fs.existsSync(credPath)).toBe(false);
    expect(fs.existsSync(botDir)).toBe(false);
  });
});

describe("removeManagedBotDirectory", () => {
  it("deletes a managed bot workspace and refuses unsafe ids, reserved dirs, symlinks, and external custom dirs", () => {
    const baseDir = mkTmp("managed-bot-rm-");
    const externalCustomDir = mkTmp("custom-bot-workdir-");
    fs.writeFileSync(path.join(externalCustomDir, "important.txt"), "keep\n");

    const botDir = path.join(baseDir, "bot_alpha");
    fs.mkdirSync(path.join(botDir, ".context_timeline"), { recursive: true });
    fs.writeFileSync(path.join(botDir, "memory.md"), "# mem\n");
    fs.writeFileSync(path.join(botDir, ".commits.jsonl"), "{}\n");
    fs.writeFileSync(path.join(botDir, ".context_timeline", "2026-12-18.jsonl"), "{}\n");

    for (const reserved of ["daemons", ".telemetry", "session-runners", "guides"]) {
      fs.mkdirSync(path.join(baseDir, reserved), { recursive: true });
    }
    if (process.platform !== "win32") {
      fs.symlinkSync(externalCustomDir, path.join(baseDir, "bot_symlink"));
    }

    expect(removeManagedBotDirectory(baseDir, "bot_alpha")).toBe(true);
    expect(fs.existsSync(botDir)).toBe(false);

    for (const unsafe of ["", ".", "..", "../escape", "a/b", "a\\b", "daemons", ".telemetry", "session-runners", "guides"]) {
      expect(removeManagedBotDirectory(baseDir, unsafe)).toBe(false);
    }
    if (process.platform !== "win32") {
      expect(removeManagedBotDirectory(baseDir, "bot_symlink")).toBe(false);
    }
    expect(fs.existsSync(path.join(baseDir, "daemons"))).toBe(true);
    expect(fs.existsSync(path.join(baseDir, ".telemetry"))).toBe(true);
    expect(fs.existsSync(path.join(externalCustomDir, "important.txt"))).toBe(true);
  });
});
