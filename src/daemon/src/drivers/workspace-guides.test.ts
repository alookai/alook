import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALOOK_DOC_GUIDE_CONTENT,
  ALOOK_DOC_GUIDE_FILENAME,
  ALOOK_LOCAL_CLONES_GUIDE_CONTENT,
  ALOOK_LOCAL_CLONES_GUIDE_FILENAME,
  ALOOK_MEMORY_GUIDE_CONTENT,
  ALOOK_MEMORY_GUIDE_FILENAME,
  ALOOK_RICH_FORMAT_GUIDE_CONTENT,
  ALOOK_RICH_FORMAT_GUIDE_FILENAME,
  LEGACY_ALOOK_PAGE_GUIDE_CONTENT,
  LEGACY_ALOOK_PAGE_GUIDE_FILENAME,
  syncWorkspaceGuides,
} from "./workspace-guides.js";

describe("syncWorkspaceGuides", () => {
  it("writes managed guides, skips unchanged rewrites, and updates stale copies", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-workspace-guides-"));
    try {
      expect(syncWorkspaceGuides("")).toBe(false);
      expect(syncWorkspaceGuides(dir)).toBe(true);
      const richPath = join(dir, ALOOK_RICH_FORMAT_GUIDE_FILENAME);
      const docPath = join(dir, ALOOK_DOC_GUIDE_FILENAME);
      const clonesPath = join(dir, ALOOK_LOCAL_CLONES_GUIDE_FILENAME);
      const memoryPath = join(dir, ALOOK_MEMORY_GUIDE_FILENAME);
      expect(readFileSync(richPath, "utf8")).toBe(ALOOK_RICH_FORMAT_GUIDE_CONTENT);
      expect(readFileSync(docPath, "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);
      expect(readFileSync(clonesPath, "utf8")).toBe(ALOOK_LOCAL_CLONES_GUIDE_CONTENT);
      expect(readFileSync(memoryPath, "utf8")).toBe(ALOOK_MEMORY_GUIDE_CONTENT);

      expect(syncWorkspaceGuides(dir)).toBe(false);

      writeFileSync(richPath, "stale rich guide", "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(readFileSync(richPath, "utf8")).toBe(ALOOK_RICH_FORMAT_GUIDE_CONTENT);

      writeFileSync(docPath, "stale doc guide", "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(readFileSync(docPath, "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);

      writeFileSync(clonesPath, "stale clones guide", "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(readFileSync(clonesPath, "utf8")).toBe(ALOOK_LOCAL_CLONES_GUIDE_CONTENT);

      writeFileSync(memoryPath, "stale memory guide", "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(readFileSync(memoryPath, "utf8")).toBe(ALOOK_MEMORY_GUIDE_CONTENT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P2-3: local clones CLI workflow opens the root task thread before creating a new clone", () => {
    const openRootIdx = ALOOK_LOCAL_CLONES_GUIDE_CONTENT.indexOf('message send --target "/.local/clones"');
    const createCloneIdx = ALOOK_LOCAL_CLONES_GUIDE_CONTENT.indexOf("$ALOOK_CLI clone create");
    const handoffIdx = ALOOK_LOCAL_CLONES_GUIDE_CONTENT.indexOf('message send --target "/.local/clones/#1"');
    expect(openRootIdx).toBeGreaterThan(-1);
    expect(createCloneIdx).toBeGreaterThan(openRootIdx);
    expect(handoffIdx).toBeGreaterThan(createCloneIdx);
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("(up to 32 active)");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).not.toContain("(up to 5 active)");
  });

  it("includes active everyday memory curation and retains commit reset workflow in alook-memory.md", () => {
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("do not wait for a reset");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toMatch(/add durable facts.*update, merge, or delete/i);
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("## Reset yourself (commit)");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("$ALOOK_CLI commit");
  });

  it("removes legacy alook-page.md only when it matches the previous managed content", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-workspace-guides-legacy-"));
    try {
      const legacyPath = join(dir, LEGACY_ALOOK_PAGE_GUIDE_FILENAME);
      writeFileSync(legacyPath, LEGACY_ALOOK_PAGE_GUIDE_CONTENT, "utf8");

      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(existsSync(legacyPath)).toBe(false);
      expect(syncWorkspaceGuides(dir)).toBe(false);

      writeFileSync(legacyPath, "# Custom user notes\n", "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(false);
      expect(readFileSync(legacyPath, "utf8")).toBe("# Custom user notes\n");

      rmSync(legacyPath);
      const otherPath = join(dir, "custom-target.md");
      writeFileSync(otherPath, LEGACY_ALOOK_PAGE_GUIDE_CONTENT, "utf8");
      symlinkSync(otherPath, legacyPath);
      expect(syncWorkspaceGuides(dir)).toBe(false);
      expect(existsSync(legacyPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
