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

import { expandHomePath, listWorkDirs, resolveScratchDir } from "./cwd-check.js";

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

  it("lists directories with ~/ shorthand, git-repo-first sorting, dotfile rules, fullwidth tilde, and graceful missing dir", () => {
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

    const rootRes = listWorkDirs("");
    expect(rootRes.ok).toBe(true);
    expect(rootRes.baseDir).toBe("~");
    expect(rootRes.entries.map((e) => ({ name: e.name, path: e.path, isGitRepo: e.isGitRepo }))).toEqual([
      { name: "a-repo", path: "~/a-repo", isGitRepo: true },
      { name: "z-repo", path: "~/z-repo", isGitRepo: true },
      { name: "Desktop", path: "~/Desktop", isGitRepo: false },
      { name: "Documents", path: "~/Documents", isGitRepo: false },
    ]);

    expect(listWorkDirs("~/Des")).toEqual({
      ok: true,
      baseDir: "~",
      entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }],
    });
    expect(listWorkDirs("～/Des")).toEqual({
      ok: true,
      baseDir: "~",
      entries: [{ name: "Desktop", path: "~/Desktop", isGitRepo: false }],
    });

    const dotRes = listWorkDirs("~/.");
    expect(dotRes.ok).toBe(true);
    expect(dotRes.entries).toEqual([{ name: ".hidden-dir", path: "~/.hidden-dir", isGitRepo: false }]);

    expect(listWorkDirs("~/does-not-exist/")).toEqual({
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
  });

  it("caps opendirSync directory scanning at 2,000 entries and always closes the directory handle", () => {
    let readCount = 0;
    let closed = false;
    const fakeHandle = {
      readSync: () => {
        readCount += 1;
        if (readCount > 5_000) return null;
        return {
          name: `file-${readCount}.txt`,
          isDirectory: () => false,
          isSymbolicLink: () => false,
        } as fs.Dirent;
      },
      closeSync: () => {
        closed = true;
      },
    } as unknown as fs.Dir;
    const res = listWorkDirs("/tmp/huge-dir/", {
      opendirSync: (() => fakeHandle) as unknown as typeof fs.opendirSync,
    });
    expect(res.ok).toBe(true);
    expect(res.entries).toEqual([]);
    expect(readCount).toBe(2_000);
    expect(closed).toBe(true);
  });
});
