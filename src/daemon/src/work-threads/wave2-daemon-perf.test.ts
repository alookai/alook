import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PII_DEFAULTS } from "../pii/defaults.js";
import { compilePiiSource, PiiRunner } from "../pii/evaluator.js";
import { createSystemEntry, timelineLine } from "../timeline/timeline-format.js";
import { sweepTimelineHistory } from "../timeline/timeline-io.js";
import { checkWorkCwd, listWorkDirs } from "./cwd-check.js";

describe("Wave 2 B5: daemon non-blocking cwd-check, native PII fast-path, and clean timeline sweep", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function mkTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("listWorkDirs and checkWorkCwd inspect directories, worktrees, symlinks, and missing paths asynchronously", async () => {
    const root = mkTempDir("alook-b5-cwd-");
    const repoB = path.join(root, "beta-repo");
    const repoA = path.join(root, "Alpha-repo");
    const plain = path.join(root, "notes");
    const hidden = path.join(root, ".secret");
    fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });
    fs.writeFileSync(path.join(repoB, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.mkdirSync(path.join(repoA, ".git"), { recursive: true });
    fs.writeFileSync(path.join(repoA, ".git", "HEAD"), "abcdef1234567890\n");
    fs.mkdirSync(plain);
    fs.mkdirSync(hidden);
    fs.writeFileSync(path.join(root, "file.txt"), "not a dir");

    const asyncList = await listWorkDirs(`${root}${path.sep}`);
    expect(asyncList.ok).toBe(true);
    expect(asyncList.entries.map((e) => ({ name: e.name, isGitRepo: e.isGitRepo }))).toEqual([
      { name: "Alpha-repo", isGitRepo: true },
      { name: "beta-repo", isGitRepo: true },
      { name: "notes", isGitRepo: false },
    ]);

    const asyncDot = await listWorkDirs(`${root}${path.sep}.`);
    expect(asyncDot.entries.map((e) => e.name)).toEqual([".secret"]);

    expect(await checkWorkCwd(repoB)).toMatchObject({ ok: true, exists: true, isGitRepo: true, gitBranch: "main" });
    expect(await checkWorkCwd(repoA)).toMatchObject({ ok: true, exists: true, isGitRepo: true, gitBranch: "abcdef1" });
    expect(await checkWorkCwd(path.join(root, "missing"))).toMatchObject({ ok: false, exists: false, isGitRepo: false });

    expect(await checkWorkCwd("   ")).toMatchObject({ ok: false, exists: false });
    expect(await checkWorkCwd(path.join(root, "file.txt"))).toMatchObject({ ok: false, exists: true });

    const wtDir = path.join(root, "wt-repo");
    const realGitDir = path.join(root, "real-git-dir");
    fs.mkdirSync(wtDir);
    fs.mkdirSync(realGitDir);
    fs.writeFileSync(path.join(realGitDir, "HEAD"), "ref: refs/heads/feat/wt\n");
    fs.writeFileSync(path.join(wtDir, ".git"), `gitdir: ${realGitDir}\n`);
    expect(await checkWorkCwd(wtDir)).toMatchObject({ ok: true, isGitRepo: true, gitBranch: "feat/wt" });

    const brokenGit = path.join(root, "broken-git");
    fs.mkdirSync(path.join(brokenGit, ".git"), { recursive: true });
    expect(await checkWorkCwd(brokenGit)).toMatchObject({ ok: true, isGitRepo: true, gitBranch: null });

    const symTarget = path.join(root, "sym-target");
    fs.mkdirSync(symTarget);
    fs.symlinkSync(symTarget, path.join(root, "sym-dir"));
    fs.symlinkSync(path.join(root, "does-not-exist"), path.join(root, "sym-broken"));
    const withSymlinks = await listWorkDirs(`${root}${path.sep}sym`);
    expect(withSymlinks.entries.map((e) => e.name)).toEqual(["sym-dir", "sym-target"]);

    expect(await listWorkDirs(path.join(root, "no-such-dir", "sub"))).toMatchObject({ ok: true, entries: [] });
    const bareRes = await listWorkDirs("nonexistent-bare-prefix-xyz");
    expect(bareRes.ok).toBe(true);
  });

  it("PiiRunner runs pure-native pipelines immediately without serializing on the sandbox queue and still respects close()", async () => {
    const runner = new PiiRunner();
    const builtin = PII_DEFAULTS[0]!;
    const nativePlugins = [{ id: builtin.id, code: compilePiiSource(builtin.source) }];
    const res = await runner.evaluateWithResult(nativePlugins, "hello world");
    expect(res.triggers).toEqual([{ pluginId: builtin.id, triggered: false }]);

    await runner.close();
    await expect(runner.evaluateWithResult(nativePlugins, "after close")).rejects.toThrow(/PII_UNAVAILABLE/);
  });

  it("sweepTimelineHistory skips rewriting already-clean timeline files", async () => {
    const base = mkTempDir("alook-b5-tl-");
    const agentDir = path.join(base, "agent-1");
    const tlDir = path.join(agentDir, ".context_timeline");
    fs.mkdirSync(tlDir, { recursive: true });
    const filePath = path.join(tlDir, "2026-12-14.jsonl");
    const line = timelineLine(createSystemEntry("reset_session", "2026-12-14T10:00:00.000Z"))!;
    fs.writeFileSync(filePath, `${line.text}\n`, "utf8");
    const beforeIno = fs.lstatSync(filePath).ino;

    await sweepTimelineHistory(base, { now: new Date(2026, 11, 14, 12, 0, 0), yieldAfterFile: async () => {} });
    const afterIno = fs.lstatSync(filePath).ino;
    expect(afterIno).toBe(beforeIno);
  });
});
