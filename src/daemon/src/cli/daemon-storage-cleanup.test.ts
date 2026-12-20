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
import { isProcessAlive, stopExactDaemonPid, stopExactPid } from "./daemon-state.js";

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
