import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOT_INITIAL_MEMORY_MAX_BYTES } from "@alook/shared";
import {
  ensureAgentWorkdirAndSeedMemory,
  seedBotMemoryIfMissing,
} from "./agent-workdir.js";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("seedBotMemoryIfMissing", () => {
  it("writes memory.md atomically with 0600 permissions when missing and ignores EEXIST", () => {
    const dir = makeTempDir("alook-seed-memory-");
    const initial = "## Red Lines\n\n1. Stay concise.\n";
    expect(seedBotMemoryIfMissing(dir, initial)).toBe(true);
    const memoryPath = join(dir, "memory.md");
    expect(readFileSync(memoryPath, "utf8")).toBe(initial);
    if (process.platform !== "win32") {
      expect(statSync(memoryPath).mode & 0o777).toBe(0o600);
    }

    // Second write must never overwrite existing memory.md
    expect(seedBotMemoryIfMissing(dir, "## Red Lines\n\n1. Overwrite attempt.\n")).toBe(false);
    expect(readFileSync(memoryPath, "utf8")).toBe(initial);
  });

  it("refuses blank, NUL-containing, or oversized UTF-8 seed content and never creates memory.md", () => {
    const dir = makeTempDir("alook-seed-invalid-");
    expect(seedBotMemoryIfMissing(dir, undefined)).toBe(false);
    expect(seedBotMemoryIfMissing(dir, "")).toBe(false);
    expect(seedBotMemoryIfMissing(dir, "   \n\t ")).toBe(false);
    expect(seedBotMemoryIfMissing(dir, "bad\0content")).toBe(false);
    expect(seedBotMemoryIfMissing(dir, "a".repeat(BOT_INITIAL_MEMORY_MAX_BYTES + 1))).toBe(false);
    // Multibyte UTF-8 characters exceed byte cap even when UTF-16 length is below it.
    expect(seedBotMemoryIfMissing(dir, "\u4e2d".repeat(Math.floor(BOT_INITIAL_MEMORY_MAX_BYTES / 3) + 1))).toBe(false);
    expect(existsSync(join(dir, "memory.md"))).toBe(false);
  });

  it("never follows symlinked working directories or symlinked memory.md targets", () => {
    const root = makeTempDir("alook-seed-symlink-");
    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir);

    // 1. Symlinked working directory -> refuse to write outside
    const symlinkedWorkdir = join(root, "linked-workdir");
    symlinkSync(outsideDir, symlinkedWorkdir);
    expect(seedBotMemoryIfMissing(symlinkedWorkdir, "## Red Lines\n")).toBe(false);
    expect(existsSync(join(outsideDir, "memory.md"))).toBe(false);

    // 2. Dangling symlink at memory.md -> wx returns EEXIST without creating outside target
    const realWorkdir = join(root, "real-workdir");
    mkdirSync(realWorkdir);
    const danglingTarget = join(outsideDir, "escaped.md");
    symlinkSync(danglingTarget, join(realWorkdir, "memory.md"));
    expect(seedBotMemoryIfMissing(realWorkdir, "## Red Lines\n")).toBe(false);
    expect(lstatSync(join(realWorkdir, "memory.md")).isSymbolicLink()).toBe(true);
    expect(existsSync(danglingTarget)).toBe(false);

    // 3. Symlinked base directory via ensureAgentWorkdirAndSeedMemory -> no write outside
    const symlinkedBase = join(root, "linked-base");
    symlinkSync(outsideDir, symlinkedBase);
    ensureAgentWorkdirAndSeedMemory(symlinkedBase, "bot_1", "## Red Lines\n");
    expect(existsSync(join(outsideDir, "bot_1"))).toBe(false);
  });

  it("creates missing workdir and seeds memory.md via ensureAgentWorkdirAndSeedMemory", () => {
    const root = makeTempDir("alook-seed-ensure-");
    const base = join(root, "nested", "daemon");
    const seed = "## Red Lines\n\n1. Seeded.\n";
    const workdir = ensureAgentWorkdirAndSeedMemory(base, "bot_seeded", seed);
    expect(workdir).toBe(join(base, "bot_seeded"));
    expect(readFileSync(join(workdir, "memory.md"), "utf8")).toBe(seed);
  });
});
