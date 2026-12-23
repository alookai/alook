import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyCachedPathSnapshot,
  PATH_SNAPSHOT_DEFAULT_TTL_MS,
  pathSnapshotFilePath,
  readPathSnapshot,
  refreshPathSnapshotInBackground,
  writePathSnapshot,
} from "./path-snapshot-cache.js";

const dirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-path-snap-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("path-snapshot-cache", () => {
  it("writes 0600 absolute PATH snapshots and reads strictly read-only without mutating permissions", () => {
    const baseDir = mkTmp();
    const nowMs = Date.UTC(2026, 11, 23, 0, 0, 0);
    expect(
      writePathSnapshot(baseDir, ["/opt/homebrew/bin", "./relative", "/usr/local/bin", "/opt/homebrew/bin"], {
        platform: "darwin",
        nowMs,
      }),
    ).toBe(true);

    const filePath = pathSnapshotFilePath(baseDir);
    if (process.platform !== "win32") {
      expect(fs.lstatSync(filePath).mode & 0o777).toBe(0o600);
      fs.chmodSync(filePath, 0o644);
    }

    const snap = readPathSnapshot(baseDir, { platform: "darwin", nowMs: nowMs + 1000 });
    if (process.platform !== "win32") {
      expect(fs.lstatSync(filePath).mode & 0o777).toBe(0o644);
    }
    expect(snap).toEqual({
      schemaVersion: 1,
      platform: "darwin",
      entries: ["/opt/homebrew/bin", "/usr/local/bin"],
      updatedAtMs: nowMs,
    });
  });

  it("rejects expired, wrong-platform, future-skewed, or relative-entry snapshots", () => {
    const baseDir = mkTmp();
    const nowMs = Date.UTC(2026, 11, 23, 0, 0, 0);
    writePathSnapshot(baseDir, ["/opt/homebrew/bin"], { platform: "darwin", nowMs });

    expect(
      readPathSnapshot(baseDir, { platform: "darwin", nowMs: nowMs + PATH_SNAPSHOT_DEFAULT_TTL_MS + 1 }),
    ).toBeNull();
    expect(readPathSnapshot(baseDir, { platform: "linux", nowMs })).toBeNull();
    expect(readPathSnapshot(baseDir, { platform: "darwin", nowMs: nowMs - 120_000 })).toBeNull();

    fs.writeFileSync(
      pathSnapshotFilePath(baseDir),
      JSON.stringify({ schemaVersion: 1, platform: "darwin", entries: ["relative/bin"], updatedAtMs: nowMs }),
    );
    expect(readPathSnapshot(baseDir, { platform: "darwin", nowMs })).toBeNull();
  });

  it("applies cached PATH snapshot synchronously and refreshes asynchronously in background", async () => {
    const baseDir = mkTmp();
    const nowMs = Date.UTC(2026, 11, 23, 0, 0, 0);
    writePathSnapshot(baseDir, ["/opt/homebrew/bin", "/Users/alice/.local/bin"], {
      platform: "darwin",
      nowMs,
    });

    const targetEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
    const extraEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    const applied = applyCachedPathSnapshot({
      baseDir,
      targetEnv,
      extraTargetEnv: extraEnv,
      platform: "darwin",
      nowMs: nowMs + 500,
    });
    expect(applied).toEqual({ hit: true, merged: true });
    expect(targetEnv.PATH).toBe("/usr/bin:/bin:/opt/homebrew/bin:/Users/alice/.local/bin");
    expect(extraEnv.PATH).toBe("/usr/bin:/opt/homebrew/bin:/Users/alice/.local/bin");

    const refreshed = await refreshPathSnapshotInBackground({
      baseDir,
      targetEnv,
      platform: "darwin",
      nowMs: nowMs + 10_000,
      readEnvironment: async () => ({ PATH: "/opt/homebrew/bin:/opt/new-tool/bin" }),
    });
    expect(refreshed).toEqual({ refreshed: true, merged: true });
    expect(targetEnv.PATH).toContain("/opt/new-tool/bin");
    expect(readPathSnapshot(baseDir, { platform: "darwin", nowMs: nowMs + 10_500 })?.entries).toEqual([
      "/opt/homebrew/bin",
      "/opt/new-tool/bin",
    ]);
  });

  it("uses fast Windows Registry PATH lookup in refreshPathSnapshotInBackground and falls back to PowerShell when empty", async () => {
    const baseDir = mkTmp();
    const nowMs = Date.UTC(2026, 11, 23, 0, 0, 0);
    const targetEnv: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
    const fallbackRead = vi.fn(async () => ({ PATH: "C:\\Windows\\System32;C:\\PS\\Fallback" }));

    const fast = await refreshPathSnapshotInBackground({
      baseDir,
      targetEnv,
      platform: "win32",
      nowMs,
      readWindowsPath: async () => "C:\\Windows\\System32;C:\\Users\\alice\\AppData\\Roaming\\npm",
      readEnvironment: fallbackRead,
    });
    expect(fast).toEqual({ refreshed: true, merged: true });
    expect(targetEnv.Path).toContain("C:\\Users\\alice\\AppData\\Roaming\\npm");
    expect(fallbackRead).not.toHaveBeenCalled();

    const fallbackEnv: NodeJS.ProcessEnv = { Path: "C:\\Windows\\System32" };
    const fallback = await refreshPathSnapshotInBackground({
      baseDir,
      targetEnv: fallbackEnv,
      platform: "win32",
      nowMs: nowMs + 1000,
      readWindowsPath: async () => null,
      readEnvironment: fallbackRead,
    });
    expect(fallback).toEqual({ refreshed: true, merged: true });
    expect(fallbackEnv.Path).toContain("C:\\PS\\Fallback");
    expect(fallbackRead).toHaveBeenCalledTimes(1);
  });

  it("rejects UNC and drive-relative paths on win32 snapshots", () => {
    const baseDir = mkTmp();
    const nowMs = Date.UTC(2026, 11, 23, 0, 0, 0);
    expect(
      writePathSnapshot(
        baseDir,
        ["C:\\Windows\\System32", "\\\\smb\\share", "//smb/share", "C:relative", ".\\local"],
        { platform: "win32", nowMs },
      ),
    ).toBe(true);
    expect(readPathSnapshot(baseDir, { platform: "win32", nowMs })?.entries).toEqual([
      "C:\\Windows\\System32",
    ]);
  });
});
