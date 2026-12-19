import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { getFakeHome, setFakeHome } = vi.hoisted(() => {
  let currentHome = "";
  return {
    getFakeHome: () => currentHome,
    setFakeHome: (dir: string) => { currentHome = dir; },
  };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return {
    ...actual,
    homedir: () => getFakeHome() || actual.homedir(),
  };
});

import { checkWorkCwd, expandHomePath, listWorkDirs, readGitInfo, removeScratchDir, resolveScratchDir } from "./cwd-check.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  setFakeHome("");
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("cwd-check: expandHomePath, listWorkDirs, and resolveScratchDir", () => {
  it("normalizes leading fullwidth tilde (U+FF5E) identically to ASCII tilde", () => {
    const fakeHome = makeTempDir("alook-home-");
    setFakeHome(fakeHome);

    expect(expandHomePath("～")).toBe(fakeHome);
    expect(expandHomePath("～/Desktop")).toBe(path.join(fakeHome, "Desktop"));
    expect(expandHomePath("  ～\\Desktop  ")).toBe(path.join(fakeHome, "Desktop"));
    expect(expandHomePath("~/Desktop")).toBe(path.join(fakeHome, "Desktop"));
    expect(expandHomePath("～not-home")).toBe("～not-home");
  });

  it("lists directories with ~/ shorthand, git-repo-first sorting, dotfile rules, fullwidth tilde, and graceful missing dir", async () => {
    const fakeHome = makeTempDir("alook-listdirs-");
    setFakeHome(fakeHome);

    fs.mkdirSync(path.join(fakeHome, "Desktop"));
    fs.mkdirSync(path.join(fakeHome, "Documents"));
    fs.mkdirSync(path.join(fakeHome, "z-repo"));
    fs.mkdirSync(path.join(fakeHome, "z-repo", ".git"));
    fs.mkdirSync(path.join(fakeHome, "a-repo"));
    fs.mkdirSync(path.join(fakeHome, "a-repo", ".git"));
    fs.mkdirSync(path.join(fakeHome, ".hidden-dir"));
    fs.writeFileSync(path.join(fakeHome, "Desktop-file.txt"), "not a dir");

    const rootRes = await listWorkDirs("");
    expect(rootRes.ok).toBe(true);
    expect(rootRes.baseDir).toBe("~");
    expect(rootRes.entries.map((e) => ({ name: e.name, path: e.path, isGitRepo: e.isGitRepo }))).toEqual([
      { name: "a-repo", path: "~/a-repo", isGitRepo: true },
      { name: "z-repo", path: "~/z-repo", isGitRepo: true },
      { name: "Desktop", path: "~/Desktop", isGitRepo: false },
      { name: "Documents", path: "~/Documents", isGitRepo: false },
    ]);

    expect(await listWorkDirs("~/Des")).toEqual({
      ok: true,
      baseDir: "~",
      entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }],
    });
    expect(await listWorkDirs("～/Des")).toEqual({
      ok: true,
      baseDir: "~",
      entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }],
    });

    const dotRes = await listWorkDirs("~/.");
    expect(dotRes.ok).toBe(true);
    expect(dotRes.entries).toEqual([{ name: ".hidden-dir", path: "~/.hidden-dir", isGitRepo: false }]);

    expect(await listWorkDirs("~/does-not-exist/")).toEqual({
      ok: true,
      baseDir: "~/does-not-exist",
      entries: [],
    });
  });

  it("defaults resolveScratchDir to ~/.alook/ideas/<id> and falls back to pre-existing legacy ~/.alook/scratch/<id>", () => {
    const fakeHome = makeTempDir("alook-ideas-");
    setFakeHome(fakeHome);

    const freshDir = resolveScratchDir("wt_fresh_1");
    expect(freshDir).toBe(path.join(fakeHome, ".alook", "ideas", "wt_fresh_1"));
    expect(fs.statSync(freshDir).isDirectory()).toBe(true);

    const legacyDir = path.join(fakeHome, ".alook", "scratch", "wt_legacy_1");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "notes.txt"), "keep me");

    const resolvedLegacy = resolveScratchDir("wt_legacy_1");
    expect(resolvedLegacy).toBe(legacyDir);
    expect(fs.existsSync(path.join(fakeHome, ".alook", "ideas", "wt_legacy_1"))).toBe(false);
    expect(fs.readFileSync(path.join(resolvedLegacy, "notes.txt"), "utf8")).toBe("keep me");

    // removeScratchDir deletes both ~/.alook/ideas/<id> and legacy ~/.alook/scratch/<id> fail-soft without touching siblings.
    const siblingDir = resolveScratchDir("wt_keep_1");
    expect(removeScratchDir("wt_fresh_1")).toBe(true);
    expect(fs.existsSync(freshDir)).toBe(false);
    expect(removeScratchDir("wt_legacy_1")).toBe(true);
    expect(fs.existsSync(legacyDir)).toBe(false);
    expect(fs.existsSync(siblingDir)).toBe(true);
    expect(removeScratchDir("wt_does_not_exist")).toBe(false);
    expect(removeScratchDir("..")).toBe(false);
    expect(removeScratchDir(".")).toBe(false);
    expect(removeScratchDir("../escape")).toBe(false);
    expect(removeScratchDir("a/b")).toBe(false);
    expect(removeScratchDir("")).toBe(false);
    expect(() => resolveScratchDir("..")).toThrow(/Invalid work thread channelId/);
    expect(() => resolveScratchDir(".")).toThrow(/Invalid work thread channelId/);
    expect(() => resolveScratchDir("../escape")).toThrow(/Invalid work thread channelId/);
    expect(() => resolveScratchDir("a/b")).toThrow(/Invalid work thread channelId/);
    expect(() => resolveScratchDir("")).toThrow(/Invalid work thread channelId/);
    expect(fs.existsSync(siblingDir)).toBe(true);

    const customRoot = makeTempDir("alook-custom-scratch-");
    const customDir = resolveScratchDir("wt_custom_1", customRoot);
    expect(fs.existsSync(customDir)).toBe(true);
    expect(removeScratchDir("wt_custom_1", customRoot)).toBe(true);
    expect(fs.existsSync(customDir)).toBe(false);
  });

  it("caps opendir directory scanning at 2,000 entries and always closes the directory handle", async () => {
    let readCount = 0;
    let closed = false;
    const fakeHandle = {
      read: async () => {
        readCount += 1;
        if (readCount > 5_000) return null;
        return {
          name: `file-${readCount}.txt`,
          isDirectory: () => false,
          isSymbolicLink: () => false,
        } as fs.Dirent;
      },
      close: async () => {
        closed = true;
      },
    } as unknown as fs.Dir;
    const res = await listWorkDirs("/tmp/huge-dir/", {
      opendir: (async () => fakeHandle) as unknown as typeof fs.promises.opendir,
    });
    expect(res.ok).toBe(true);
    expect(res.entries).toEqual([]);
    expect(readCount).toBe(2_000);
    expect(closed).toBe(true);
  });

  it("rejects control characters and null bytes in checkWorkCwd", async () => {
    const dir = makeTempDir("alook-cwd-ctrl-");
    expect((await checkWorkCwd(dir)).ok).toBe(true);
    for (const invalid of [`${dir}\0/sub`, `${dir}\n`, "\x1b/tmp"]) {
      const result = await checkWorkCwd(invalid);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("control characters");
    }
  });

  it("rejects oversized .git/HEAD files (> 4 KiB) and symlinked .git/HEAD entries without following symlinks", async () => {
    const root = makeTempDir("alook-cwd-git-sec-");

    // 1. Oversized .git pointer file (> 4096 bytes) is rejected without unbounded read.
    const oversizedGitDir = path.join(root, "oversized-dotgit");
    fs.mkdirSync(oversizedGitDir);
    fs.writeFileSync(path.join(oversizedGitDir, ".git"), `gitdir: ./real\n${"x".repeat(8192)}`);
    expect(await readGitInfo(oversizedGitDir)).toEqual({ isGitRepo: false, gitBranch: null });

    // 2. Real git repo with oversized HEAD (> 4096 bytes) returns null branch safely.
    const oversizedHeadRepo = path.join(root, "oversized-head");
    fs.mkdirSync(path.join(oversizedHeadRepo, ".git"), { recursive: true });
    fs.writeFileSync(path.join(oversizedHeadRepo, ".git", "HEAD"), `ref: refs/heads/main\n${"y".repeat(8192)}`);
    expect(await readGitInfo(oversizedHeadRepo)).toEqual({ isGitRepo: true, gitBranch: null });

    // 3. Symlinked .git directory/junction is rejected and never followed.
    const realTarget = path.join(root, "real-git-target");
    fs.mkdirSync(realTarget);
    fs.writeFileSync(path.join(realTarget, "HEAD"), "ref: refs/heads/secret-branch\n");
    const symlinkDotGitRepo = path.join(root, "symlink-dotgit");
    fs.mkdirSync(symlinkDotGitRepo);
    fs.symlinkSync(realTarget, path.join(symlinkDotGitRepo, ".git"), process.platform === "win32" ? "junction" : "dir");
    expect(await readGitInfo(symlinkDotGitRepo)).toEqual({ isGitRepo: false, gitBranch: null });

    // 4. Symlinked HEAD inside a real .git directory is rejected and never followed (file symlinks require privilege on Windows).
    if (process.platform !== "win32") {
      const symlinkHeadRepo = path.join(root, "symlink-head");
      fs.mkdirSync(path.join(symlinkHeadRepo, ".git"), { recursive: true });
      fs.symlinkSync(path.join(realTarget, "HEAD"), path.join(symlinkHeadRepo, ".git", "HEAD"));
      expect(await readGitInfo(symlinkHeadRepo)).toEqual({ isGitRepo: true, gitBranch: null });
    }

    // 5. Valid real .git dir and valid small gitdir pointer file still resolve branch cleanly.
    const validRepo = path.join(root, "valid-repo");
    fs.mkdirSync(path.join(validRepo, ".git"), { recursive: true });
    fs.writeFileSync(path.join(validRepo, ".git", "HEAD"), "ref: refs/heads/feature/safe\n");
    expect(await readGitInfo(validRepo)).toEqual({ isGitRepo: true, gitBranch: "feature/safe" });

    const validWorktree = path.join(root, "valid-worktree");
    fs.mkdirSync(validWorktree);
    fs.writeFileSync(path.join(validWorktree, ".git"), `gitdir: ${path.join(validRepo, ".git")}\n`);
    expect(await readGitInfo(validWorktree)).toEqual({ isGitRepo: true, gitBranch: "feature/safe" });
  });
});
