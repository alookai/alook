import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALOOK_DOC_GUIDE_CONTENT,
  ALOOK_DOC_GUIDE_FILENAME,
  ALOOK_LOCAL_CLONES_GUIDE_CONTENT,
  ALOOK_LOCAL_CLONES_GUIDE_FILENAME,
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
      expect(readFileSync(richPath, "utf8")).toBe(ALOOK_RICH_FORMAT_GUIDE_CONTENT);
      expect(readFileSync(docPath, "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);
      expect(readFileSync(clonesPath, "utf8")).toBe(ALOOK_LOCAL_CLONES_GUIDE_CONTENT);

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
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
