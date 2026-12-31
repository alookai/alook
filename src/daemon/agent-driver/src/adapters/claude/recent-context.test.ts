import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fsError } from "../../testing/acp-harness.js";
import { discoverClaudeRecentContext, readClaudeProjectPath } from "./recent-context.js";

const projectPath = (...segments: string[]) => path.join(path.parse(process.cwd()).root, "projects", ...segments);

function writeSession(filePath: string, cwd: string, modifiedAt: string): void {
  writeFileSync(filePath, `{\"type\":\"queue-operation\"}\n{\"cwd\":${JSON.stringify(cwd)}}\n`);
  const date = new Date(modifiedAt);
  utimesSync(filePath, date, date);
}

describe("Claude recent-context discovery", () => {
  it("uses CLAUDE_CONFIG_DIR when the projects root is not injected", async () => {
    const configRoot = mkdtempSync(path.join(tmpdir(), "claude-config-root-"));
    const original = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = configRoot;
    try {
      await expect(discoverClaudeRecentContext({
        recentSessionFilesTopK: 1,
        recentProjectsTopK: 1,
      })).resolves.toEqual({
        sessionFiles: { capability: "supported", items: [] },
        recentProjects: [],
      });
    } finally {
      if (original == null) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = original;
      rmSync(configRoot, { recursive: true, force: true });
    }
  });

  it("treats a missing projects root as empty", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "claude-missing-root-"));
    try {
      await expect(discoverClaudeRecentContext({
        recentSessionFilesTopK: 1,
        recentProjectsTopK: 1,
      }, { projectsRoot: path.join(parent, "missing") })).resolves.toEqual({
        sessionFiles: { capability: "supported", items: [] },
        recentProjects: [],
      });
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("rejects when the projects root cannot be read as a directory", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "claude-invalid-root-"));
    const projectsRoot = path.join(parent, "projects.jsonl");
    writeFileSync(projectsRoot, "not a directory\n");
    try {
      await expect(discoverClaudeRecentContext({
        recentSessionFilesTopK: 1,
        recentProjectsTopK: 1,
      }, { projectsRoot })).rejects.toBeInstanceOf(Error);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("distinguishes a vanished session file from another read failure", async () => {
    const parent = mkdtempSync(path.join(tmpdir(), "claude-read-error-"));
    try {
      await expect(readClaudeProjectPath(path.join(parent, "missing.jsonl"))).resolves.toBeNull();
      await expect(readClaudeProjectPath(parent)).rejects.toBeInstanceOf(Error);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("skips a vanished project directory and rejects other nested directory errors", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-nested-errors-"));
    const project = path.join(root, "encoded-project");
    mkdirSync(project);
    const rootEntries = readdirSync(root, { withFileTypes: true });
    try {
      await expect(discoverClaudeRecentContext({
        recentSessionFilesTopK: 1,
        recentProjectsTopK: 1,
      }, {
        projectsRoot: root,
        readDirectory: async (directory) => {
          if (directory === root) return rootEntries;
          throw fsError("ENOENT");
        },
      })).resolves.toEqual({
        sessionFiles: { capability: "supported", items: [] },
        recentProjects: [],
      });
      await expect(discoverClaudeRecentContext({
        recentSessionFilesTopK: 1,
        recentProjectsTopK: 1,
      }, {
        projectsRoot: root,
        readDirectory: async (directory) => {
          if (directory === root) return rootEntries;
          throw fsError("EACCES");
        },
      })).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles candidate stat disappearance without hiding other stat errors", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-stat-errors-"));
    const project = path.join(root, "encoded-project");
    mkdirSync(project);
    writeFileSync(path.join(project, "session.jsonl"), "{}\n");
    const readDirectory = async (directory: string) => readdirSync(directory, { withFileTypes: true });
    try {
      await expect(discoverClaudeRecentContext({
        recentSessionFilesTopK: 1,
        recentProjectsTopK: 1,
      }, { projectsRoot: root, readDirectory, statPath: async () => { throw fsError("ENOENT"); } }))
        .resolves.toEqual({ sessionFiles: { capability: "supported", items: [] }, recentProjects: [] });
      await expect(discoverClaudeRecentContext({
        recentSessionFilesTopK: 1,
        recentProjectsTopK: 1,
      }, { projectsRoot: root, readDirectory, statPath: async () => { throw fsError("EIO"); } }))
        .rejects.toMatchObject({ code: "EIO" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("scans root JSONL only and applies separate session/project Top-K values", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-discovery-"));
    const projectA = path.join(root, "encoded-a");
    const projectB = path.join(root, "encoded-b");
    mkdirSync(path.join(projectA, "subagents"), { recursive: true });
    mkdirSync(projectB, { recursive: true });
    const sessionA = path.join(projectA, "a.jsonl");
    const sessionB = path.join(projectB, "b.jsonl");
    writeSession(sessionA, projectPath("a"), "2026-01-03T00:00:00Z");
    writeSession(sessionB, projectPath("b"), "2026-01-01T00:00:00Z");
    writeSession(path.join(projectA, "subagents", "child.jsonl"), projectPath("child"), "2026-01-04T00:00:00Z");
    try {
      const result = await discoverClaudeRecentContext({
        recentSessionFilesTopK: 2,
        recentProjectsTopK: 1,
      }, { projectsRoot: root });
      expect(result.sessionFiles.items.map((item) => item.sessionFilePath)).toEqual([sessionA, sessionB]);
      expect(result.recentProjects).toEqual([{
        projectPath: projectPath("a"),
        modifiedAt: "2026-01-03T00:00:00.000Z",
      }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips malformed and symlink entries while retaining a deleted project path", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-discovery-invalid-"));
    const project = path.join(root, "encoded-project");
    mkdirSync(project);
    const malformed = path.join(project, "malformed.jsonl");
    const session = path.join(project, "root.jsonl");
    const linked = path.join(project, "linked.jsonl");
    const deletedProject = projectPath("deleted", "project");
    writeFileSync(malformed, "not-json\n");
    const newest = new Date("2026-01-04T00:00:00Z");
    utimesSync(malformed, newest, newest);
    writeSession(session, deletedProject, "2026-01-03T00:00:00Z");
    symlinkSync(session, linked);
    try {
      const result = await discoverClaudeRecentContext({
        recentSessionFilesTopK: 1,
        recentProjectsTopK: 1,
      }, { projectsRoot: root });
      expect(result.sessionFiles.items[0]?.sessionFilePath).toBe(session);
      expect(result.recentProjects[0]?.projectPath).toBe(deletedProject);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips oversized non-cwd lines, handles chunk-boundary CRLF, and bounds orphan scans", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-read-bounds-"));
    try {
      const longFirstLine = path.join(root, "long-first.jsonl");
      const targetCwd = projectPath("after-long-line");
      writeFileSync(
        longFirstLine,
        `${JSON.stringify({ type: "file-history-snapshot", blob: "x".repeat(90_000) })}\r\n`
        + `{"type":"user","cwd":${JSON.stringify(targetCwd)}}\r\n`,
      );
      await expect(readClaudeProjectPath(longFirstLine)).resolves.toBe(targetCwd);

      const boundaryCrlf = path.join(root, "boundary-crlf.jsonl");
      const boundaryCwd = projectPath("boundary-cwd");
      // Place '\r' at exact 16 KiB chunk boundary (16383) and '\n' at 16384, plus multi-chunk line and trailing '\r'
      const pad = "a".repeat(16 * 1024 - 11);
      const longPad = "b".repeat(16 * 1024);
      writeFileSync(
        boundaryCrlf,
        `{"p":"${pad}"}\r\n{"mid":"${"m".repeat(20_000)}"}\n`
        + `{"cwd":invalid}\r\n{"pad":"${longPad}","cwd":${JSON.stringify(boundaryCwd)}}\r`,
      );
      await expect(readClaudeProjectPath(boundaryCrlf)).resolves.toBe(boundaryCwd);

      const bigOrphan = path.join(root, "big-orphan.jsonl");
      writeFileSync(
        bigOrphan,
        `${"{\"type\":\"snapshot\"}\n".repeat(40_000)}{"cwd":${JSON.stringify(targetCwd)}}\n`,
      );
      await expect(readClaudeProjectPath(bigOrphan)).resolves.toBeNull();

      // Oversized (>64 KiB) single-turn JSONL lines carrying top-level "cwd" at start, across chunks, or invalid
      const longLineStartCwd = path.join(root, "long-start-cwd.jsonl");
      const startCwd = projectPath("long-start");
      writeFileSync(
        longLineStartCwd,
        `{"type":"user","cwd":${JSON.stringify(startCwd)},"blob":"${"z".repeat(90_000)}"}\n`,
      );
      await expect(readClaudeProjectPath(longLineStartCwd)).resolves.toBe(startCwd);

      const longLineEndCwd = path.join(root, "long-end-cwd.jsonl");
      const endCwd = projectPath("long-end");
      writeFileSync(
        longLineEndCwd,
        `{"type":"user","cwd":"relative/ignored","bad":"x","cwd":"\\u12","blob":"${"y".repeat(115_000)}",`
        + `"cwd":${JSON.stringify(endCwd)}}\n`,
      );
      await expect(readClaudeProjectPath(longLineEndCwd)).resolves.toBe(endCwd);

      const longLineMidCwd = path.join(root, "long-mid-cwd.jsonl");
      const midCwd = projectPath("long-mid");
      writeFileSync(
        longLineMidCwd,
        `{"type":"user","blob":"${"w".repeat(88_000)}","cwd":${JSON.stringify(midCwd)},`
        + `"tail":"${"q".repeat(30_000)}"}\n`,
      );
      await expect(readClaudeProjectPath(longLineMidCwd)).resolves.toBe(midCwd);

      // Nested tool_use.input.cwd in >64 KiB line must NOT shadow top-level cwd
      const nestedBeforeTop = path.join(root, "long-nested-before-top.jsonl");
      const realProject = projectPath("real", "project");
      const wrongNested = projectPath("tmp", "wrong");
      writeFileSync(
        nestedBeforeTop,
        `{"type":"assistant","count":1,"tool_use":{"input":{"cwd":${JSON.stringify(wrongNested)},`
        + `"arr":["a\\"b"]}},"blob":"${"n".repeat(90_000)}","cwd":${JSON.stringify(realProject)}}\n`,
      );
      await expect(readClaudeProjectPath(nestedBeforeTop)).resolves.toBe(realProject);

      // >64 KiB line with ONLY nested cwd must not match -> falls through to next line or null
      const nestedOnlyFallback = path.join(root, "long-nested-only.jsonl");
      const nextLineCwd = projectPath("next-line-project");
      writeFileSync(
        nestedOnlyFallback,
        `{"tool_use":{"input":{"cwd":${JSON.stringify(wrongNested)}}},"blob":"${"k".repeat(90_000)}"}\n`
        + `{"type":"user","cwd":${JSON.stringify(nextLineCwd)}}\n`,
      );
      await expect(readClaudeProjectPath(nestedOnlyFallback)).resolves.toBe(nextLineCwd);

      const nestedOnlyNull = path.join(root, "long-nested-only-null.jsonl");
      writeFileSync(
        nestedOnlyNull,
        `{"tool_use":{"input":{"cwd":${JSON.stringify(wrongNested)}}},"blob":"${"k".repeat(90_000)}"}`,
      );
      await expect(readClaudeProjectPath(nestedOnlyNull)).resolves.toBeNull();

      // Multibyte CJK + emoji directory name straddling exact 16 KiB boundary in >64 KiB line
      const multibyteBoundary = path.join(root, "long-multibyte-boundary.jsonl");
      const unicodeDir = "\u4e2d\u6587-\u{1f680}-proj";
      const unicodeCwd = projectPath(unicodeDir);
      const prefixHead = '{"type":"user","pad":"';
      const midField = '","cwd":"';
      const dirStartOffset = Buffer.byteLength(`${prefixHead}${midField}${path.dirname(unicodeCwd)}${path.sep}`);
      // Align 3-byte CJK character so byte 16383 holds its leading byte and byte 16384 holds its continuation
      const padLen = 16 * 1024 - dirStartOffset - 1;
      const multibyteLine = `${prefixHead}${"p".repeat(padLen)}${midField}`
        + `${JSON.stringify(unicodeCwd).slice(1, -1)}","blob":"${"b".repeat(80_000)}"}\n`;
      writeFileSync(multibyteBoundary, multibyteLine);
      await expect(readClaudeProjectPath(multibyteBoundary)).resolves.toBe(unicodeCwd);

      // Non-object >64 KiB line is ignored cleanly without crashing
      const nonObjectLong = path.join(root, "long-non-object.jsonl");
      writeFileSync(nonObjectLong, `["${"a".repeat(90_000)}"]\n`);
      await expect(readClaudeProjectPath(nonObjectLong)).resolves.toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores speculative batch errors after topK is satisfied and rethrows reached errors", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-speculative-err-"));
    const project = path.join(root, "encoded-project");
    mkdirSync(project);
    const newestFile = path.join(project, "newest.jsonl");
    const olderFailingFile = path.join(project, "older-fail.jsonl");
    const newestCwd = projectPath("newest");
    writeSession(newestFile, newestCwd, "2026-01-05T00:00:00Z");
    writeSession(olderFailingFile, projectPath("older"), "2026-01-04T00:00:00Z");
    const readProjectPath = async (filePath: string) => {
      if (filePath === olderFailingFile) throw fsError("EACCES");
      return readClaudeProjectPath(filePath);
    };
    try {
      const topOne = await discoverClaudeRecentContext(
        { recentSessionFilesTopK: 1, recentProjectsTopK: 1 },
        { projectsRoot: root, readProjectPath },
      );
      expect(topOne.recentProjects.map((item) => item.projectPath)).toEqual([newestCwd]);

      await expect(
        discoverClaudeRecentContext(
          { recentSessionFilesTopK: 2, recentProjectsTopK: 2 },
          { projectsRoot: root, readProjectPath },
        ),
      ).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
