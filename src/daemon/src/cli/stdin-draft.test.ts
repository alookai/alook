import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { snapshotBotMemory } from "../memory/turn-diff.js";
import {
  SEND_DRAFTS_MAX_AGE_MS,
  SEND_DRAFTS_MAX_FILES,
  formatDraftSavedHint,
  saveStdinDraft,
} from "./stdin-draft.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix = "alook-stdin-draft-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("stdin-draft", () => {
  it("saves into <ALOOK_WORKSPACE_PATH>/.tmp/send-drafts with short id filename, 0700/0600 modes, exact UTF-8, and zero memory-snapshot noise", () => {
    const workspaceDir = makeTmpDir("alook-ws-");
    const fallbackTmp = makeTmpDir("alook-tmp-");
    fs.writeFileSync(path.join(workspaceDir, "memory.md"), "## Facts\n- ok\n", "utf8");
    const before = snapshotBotMemory(workspaceDir);

    const body = "@gus#1813 中文内容 🎉\r\n第二行\n"; // cjk-fixture
    const saved = saveStdinDraft(body, {
      env: { ALOOK_WORKSPACE_PATH: workspaceDir },
      tmpDir: fallbackTmp,
    });
    expect(saved).not.toBeNull();
    const draftsDir = path.join(workspaceDir, ".tmp", "send-drafts");
    expect(path.dirname(saved!)).toBe(draftsDir);
    expect(path.basename(saved!)).toMatch(/^draft-[0-9a-f]{8}\.txt$/);
    expect(fs.readFileSync(saved!, "utf8")).toBe(body);

    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(workspaceDir, ".tmp")).mode & 0o777).toBe(0o700);
      expect(fs.statSync(draftsDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(saved!).mode & 0o777).toBe(0o600);
    }

    // Memory turn-diff snapshot ignores .tmp/send-drafts completely.
    const after = snapshotBotMemory(workspaceDir);
    expect(after.memoryHash).toBe(before.memoryHash);
    expect(after.experiences.size).toBe(0);
    expect(fs.readdirSync(fallbackTmp)).toEqual([]);
  });

  it("falls back to per-UID tmpdir when ALOOK_WORKSPACE_PATH is unset, missing, or a symlink", () => {
    const fallbackTmp = makeTmpDir("alook-tmp-");
    const realTarget = makeTmpDir("alook-real-");
    const linkParent = makeTmpDir("alook-link-");
    const linkPath = path.join(linkParent, "ws-link");
    if (process.platform !== "win32") fs.symlinkSync(realTarget, linkPath, "dir");

    const badDotTmpWs = makeTmpDir("alook-bad-dottmp-");
    fs.writeFileSync(path.join(badDotTmpWs, ".tmp"), "not a dir", "utf8");

    const cases: NodeJS.ProcessEnv[] = [
      {},
      { ALOOK_WORKSPACE_PATH: path.join(linkParent, "does-not-exist") },
      { ALOOK_WORKSPACE_PATH: badDotTmpWs },
      ...(process.platform !== "win32" ? [{ ALOOK_WORKSPACE_PATH: linkPath }] : []),
    ];

    const expectedDirName =
      process.platform !== "win32" && typeof process.getuid === "function"
        ? `alook-send-drafts-${process.getuid()}`
        : "alook-send-drafts";

    for (const env of cases) {
      const saved = saveStdinDraft("hello fallback", { env, tmpDir: fallbackTmp });
      expect(saved).not.toBeNull();
      expect(path.dirname(saved!)).toBe(path.join(fallbackTmp, expectedDirName));
      expect(fs.readFileSync(saved!, "utf8")).toBe("hello fallback");
    }
    expect(fs.readdirSync(realTarget)).toEqual([]);
  });

  it("falls back to a fresh mkdtemp dir when shared tmpdir path is a symlink or owned by another UID", () => {
    const baseTmp = makeTmpDir("alook-shared-trap-");
    const expectedDirName =
      process.platform !== "win32" && typeof process.getuid === "function"
        ? `alook-send-drafts-${process.getuid()}`
        : "alook-send-drafts";
    const sharedPath = path.join(baseTmp, expectedDirName);

    // Plant a regular file (or symlink on POSIX) at the shared path so ensurePrivateDir rejects it.
    if (process.platform !== "win32") {
      const decoy = makeTmpDir("alook-decoy-");
      fs.symlinkSync(decoy, sharedPath, "dir");
    } else {
      fs.writeFileSync(sharedPath, "not a dir", "utf8");
    }

    const saved = saveStdinDraft("safe fallback body", { env: {}, tmpDir: baseTmp });
    expect(saved).not.toBeNull();
    expect(path.dirname(saved!)).not.toBe(sharedPath);
    expect(path.basename(path.dirname(saved!))).toMatch(/^alook-send-draft-/);
    expect(fs.readFileSync(saved!, "utf8")).toBe("safe fallback body");
    if (process.platform !== "win32") {
      expect(fs.statSync(path.dirname(saved!)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(saved!).mode & 0o777).toBe(0o600);
    }
  });

  it("prunes .txt drafts older than 1 hour and keeps at most the newest 5 .txt files while leaving non-.txt untouched", () => {
    const workspaceDir = makeTmpDir("alook-prune-ws-");
    const draftsDir = path.join(workspaceDir, ".tmp", "send-drafts");
    fs.mkdirSync(draftsDir, { recursive: true, mode: 0o700 });

    const nowMs = Date.now();
    // Seed 1 expired draft (>1h old), 6 recent drafts, and 1 non-.txt file.
    const expired = path.join(draftsDir, "draft-00000000.txt");
    fs.writeFileSync(expired, "expired", "utf8");
    const expiredSec = (nowMs - SEND_DRAFTS_MAX_AGE_MS - 60_000) / 1000;
    fs.utimesSync(expired, expiredSec, expiredSec);

    const keepNote = path.join(draftsDir, "keep.md");
    fs.writeFileSync(keepNote, "do not delete", "utf8");

    const seeded: string[] = [];
    for (let i = 1; i <= 6; i += 1) {
      const p = path.join(draftsDir, `draft-0000000${i}.txt`);
      fs.writeFileSync(p, `draft-${i}`, "utf8");
      const sec = (nowMs - (7 - i) * 10_000) / 1000;
      fs.utimesSync(p, sec, sec);
      seeded.push(p);
    }

    const newest = saveStdinDraft("latest draft", {
      env: { ALOOK_WORKSPACE_PATH: workspaceDir },
      nowMs,
    });
    expect(newest).not.toBeNull();

    const remainingTxt = fs.readdirSync(draftsDir).filter((f) => f.endsWith(".txt"));
    expect(remainingTxt).toHaveLength(SEND_DRAFTS_MAX_FILES);
    expect(fs.existsSync(expired)).toBe(false);
    // Oldest two recent seeded drafts (1 and 2) evicted; drafts 3, 4, 5, 6 + newest remain.
    expect(fs.existsSync(seeded[0]!)).toBe(false);
    expect(fs.existsSync(seeded[1]!)).toBe(false);
    for (const kept of seeded.slice(2)) expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(newest!)).toBe(true);
    expect(fs.existsSync(keepNote)).toBe(true);
  });

  it("retries up to 3 attempts on EEXIST filename collisions and returns null if all 3 collide", () => {
    const workspaceDir = makeTmpDir("alook-eexist-ws-");
    const draftsDir = path.join(workspaceDir, ".tmp", "send-drafts");
    fs.mkdirSync(draftsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(draftsDir, "draft-aaaaaaaa.txt"), "existing", "utf8");

    const seq = ["aaaaaaaa", "bbbbbbbb"];
    let idx = 0;
    const retried = saveStdinDraft("retried content", {
      env: { ALOOK_WORKSPACE_PATH: workspaceDir },
      randomHex: () => seq[idx++] ?? "cccccccc",
    });
    expect(retried).toBe(path.join(draftsDir, "draft-bbbbbbbb.txt"));
    expect(fs.readFileSync(retried!, "utf8")).toBe("retried content");

    const exhausted = saveStdinDraft("all collide", {
      env: { ALOOK_WORKSPACE_PATH: workspaceDir },
      randomHex: () => "aaaaaaaa",
    });
    expect(exhausted).toBeNull();
  });

  it("returns null without throwing when both workspace and tmpdir cannot be written", () => {
    const tmpDir = makeTmpDir("alook-ro-");
    const blockingFile = path.join(tmpDir, "not-a-dir");
    fs.writeFileSync(blockingFile, "block", "utf8");

    const saved = saveStdinDraft("never throw", {
      env: { ALOOK_WORKSPACE_PATH: blockingFile },
      tmpDir: blockingFile,
    });
    expect(saved).toBeNull();
  });

  it("formats alignment, over-length, and truncated hints cleanly (merging existing hints)", () => {
    expect(formatDraftSavedHint("/ws/.tmp/send-drafts/draft-a1b2c3d4.txt", {
      alignmentPullCmd: "alook inbox pull --ack a7f2",
    })).toBe(
      "Original --stdin text saved to /ws/.tmp/send-drafts/draft-a1b2c3d4.txt. "
        + "Run `alook inbox pull --ack a7f2` and read the new messages before resending or editing "
        + 'with --file "/ws/.tmp/send-drafts/draft-a1b2c3d4.txt".',
    );
    expect(formatDraftSavedHint("/ws/.tmp/send-drafts/draft-a1b2c3d4.txt", {
      alignmentPullCmd: "alook inbox pull",
      existingHint: "Read pulled messages first.",
    })).toContain("Read pulled messages first. Original --stdin text saved to /ws/.tmp/send-drafts/draft-a1b2c3d4.txt");
    expect(formatDraftSavedHint("/ws/.tmp/send-drafts/draft-a1b2c3d4.txt", {
      truncatedMaxBytes: 65536,
    })).toContain("65536-byte read cap");
  });
});
