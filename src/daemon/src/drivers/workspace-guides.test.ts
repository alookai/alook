import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { WORK_THREAD_CLI_GUIDE_CONTENT } from "@alook/shared/community-cli-contract";
import { GENUI_PREVIEW_RULES, INLINE_HTML_PREVIEW_RULES } from "@alook/shared/html-preview-rules";
import {
  ALOOK_DOC_GUIDE_CONTENT,
  ALOOK_DOC_GUIDE_FILENAME,
  ALOOK_INLINE_HTML_GUIDE_CONTENT,
  ALOOK_INLINE_HTML_GUIDE_FILENAME,
  ALOOK_LOCAL_CLONES_GUIDE_CONTENT,
  ALOOK_LOCAL_CLONES_GUIDE_FILENAME,
  ALOOK_MEMORY_GUIDE_CONTENT,
  ALOOK_MEMORY_GUIDE_FILENAME,
  ALOOK_RICH_FORMAT_GUIDE_CONTENT,
  ALOOK_RICH_FORMAT_GUIDE_FILENAME,
  ALOOK_WORK_THREAD_GUIDE_FILENAME,
  LEGACY_ALOOK_PAGE_GUIDE_CONTENT,
  LEGACY_ALOOK_PAGE_GUIDE_FILENAME,
  syncWorkThreadGuide,
  syncWorkThreadInlineHtmlGuide,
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

  it("documents streamlined clone create -> lean @handle dispatch, clone list, and 32-clone cap", () => {
    const createCloneIdx = ALOOK_LOCAL_CLONES_GUIDE_CONTENT.indexOf("$ALOOK_CLI clone create");
    const briefIdx = ALOOK_LOCAL_CLONES_GUIDE_CONTENT.indexOf('message send --target "/.local/clones"');
    const listIdx = ALOOK_LOCAL_CLONES_GUIDE_CONTENT.indexOf("$ALOOK_CLI clone list");
    expect(createCloneIdx).toBeGreaterThan(-1);
    expect(briefIdx).toBeGreaterThan(createCloneIdx);
    expect(listIdx).toBeGreaterThan(briefIdx);
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("(up to 32 active)");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("no 1 KiB body cap");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("clone list --deleted");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("clone recover");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("--backend");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("--model");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("platform machine --backends");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("Inherit your own backend & model by default");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("omit `--backend` and `--model` on `clone create`");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("Only pass `--backend` or `--model` when your owner explicitly asks");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).not.toContain('"Second-opinion review" --backend');
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("72h");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).not.toContain("(up to 5 active)");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).not.toContain("Hand off the cloud ref, local paths, and gathered context");
  });

  it("includes active everyday memory curation and retains commit reset workflow in alook-memory.md", () => {
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("in the same turn — never wait for a reset or reminder");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("before ending the turn or clearing a mark");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toMatch(/update or replace obsolete or duplicate entries instead of appending/i);
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("one-off task status");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("exceeds ~32 KiB");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).not.toContain("6 KiB");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("four sections (in order)");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).not.toContain("three sections");
    const redLinesIdx = ALOOK_MEMORY_GUIDE_CONTENT.indexOf("- `## Red Lines`");
    const factsIdx = ALOOK_MEMORY_GUIDE_CONTENT.indexOf("- `## Facts`");
    const rulesIdx = ALOOK_MEMORY_GUIDE_CONTENT.indexOf("- `## Rules`");
    const experiencesIdx = ALOOK_MEMORY_GUIDE_CONTENT.indexOf("- `## Experiences`");
    expect(redLinesIdx).toBeGreaterThan(-1);
    expect(factsIdx).toBeGreaterThan(redLinesIdx);
    expect(rulesIdx).toBeGreaterThan(factsIdx);
    expect(experiencesIdx).toBeGreaterThan(rulesIdx);
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain(
      "never compress them into cryptic fragments, evict them into `experiences/`, or delete them unless your owner explicitly lifts or replaces them",
    );
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("## Reset yourself (commit)");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("$ALOOK_CLI commit");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("Mark notes are visible to everyone with read access to that conversation (append-only history, PII-filtered)");
    expect(ALOOK_MEMORY_GUIDE_CONTENT).toContain("in the local-only `commit` log at session reset");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("into other channels or mark notes");
    expect(ALOOK_LOCAL_CLONES_GUIDE_CONTENT).toContain("into cloud channels or mark notes");
  });

  it("documents /.work/<id> Workbench threads, leak guard, channel list --server .work, and notification opt-in in alook-doc.md", () => {
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("| /.work/<id> |");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("| /.work/<id>#N |");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("Workbench thread (`/.work/<id>`)");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("setting notification --target /.work/<id> --level all");
    expect(ALOOK_DOC_GUIDE_CONTENT).toContain("channel list --server .work");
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

  it("shares canonical INLINE_HTML_PREVIEW_RULES across rich-format and work-thread guides and syncs alook-inline-html.md", () => {
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain(INLINE_HTML_PREVIEW_RULES);
    expect(ALOOK_INLINE_HTML_GUIDE_CONTENT).toContain(INLINE_HTML_PREVIEW_RULES);
    expect(ALOOK_INLINE_HTML_GUIDE_CONTENT).not.toContain("--ask");
    expect(ALOOK_INLINE_HTML_GUIDE_CONTENT).not.toContain("Alook Page");
    expect(ALOOK_INLINE_HTML_GUIDE_CONTENT).not.toContain("Alook Doc");
    expect(ALOOK_INLINE_HTML_GUIDE_CONTENT).not.toContain("--attachment");

    const dir = mkdtempSync(join(tmpdir(), "alook-inline-html-guide-"));
    try {
      const guidesDir = join(dir, "nested", "guides");
      const target = syncWorkThreadInlineHtmlGuide(guidesDir);
      expect(isAbsolute(target)).toBe(true);
      expect(target).toBe(resolve(guidesDir, ALOOK_INLINE_HTML_GUIDE_FILENAME));
      expect(readFileSync(target, "utf8")).toBe(ALOOK_INLINE_HTML_GUIDE_CONTENT);

      writeFileSync(target, "stale inline html guide", "utf8");
      expect(syncWorkThreadInlineHtmlGuide(guidesDir)).toBe(target);
      expect(readFileSync(target, "utf8")).toBe(ALOOK_INLINE_HTML_GUIDE_CONTENT);

      const workGuideTarget = syncWorkThreadGuide(guidesDir);
      expect(isAbsolute(workGuideTarget)).toBe(true);
      expect(workGuideTarget).toBe(resolve(guidesDir, ALOOK_WORK_THREAD_GUIDE_FILENAME));
      expect(readFileSync(workGuideTarget, "utf8")).toBe(WORK_THREAD_CLI_GUIDE_CONTENT);

      writeFileSync(workGuideTarget, "stale work thread guide", "utf8");
      expect(syncWorkThreadGuide(guidesDir)).toBe(workGuideTarget);
      expect(readFileSync(workGuideTarget, "utf8")).toBe(WORK_THREAD_CLI_GUIDE_CONTENT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("places the 4-surface Choosing the right surface decision guide up front in alook-rich-format.md without duplication", () => {
    const surfaceIdx = ALOOK_RICH_FORMAT_GUIDE_CONTENT.indexOf("## Choosing the right surface");
    const genuiIdx = ALOOK_RICH_FORMAT_GUIDE_CONTENT.indexOf("## Interactive UI");
    const inlineIdx = ALOOK_RICH_FORMAT_GUIDE_CONTENT.indexOf("## Inline HTML");
    const askIdx = ALOOK_RICH_FORMAT_GUIDE_CONTENT.indexOf("## Ask for a decision");
    const pageIdx = ALOOK_RICH_FORMAT_GUIDE_CONTENT.indexOf("## Alook Page");
    expect(surfaceIdx).toBeGreaterThan(-1);
    expect(genuiIdx).toBeGreaterThan(surfaceIdx);
    expect(inlineIdx).toBeGreaterThan(genuiIdx);
    expect(askIdx).toBeGreaterThan(inlineIdx);
    expect(pageIdx).toBeGreaterThan(askIdx);
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).not.toContain("### Choosing the right surface");

    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain(GENUI_PREVIEW_RULES);
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("--ui <file.jsx>");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("alook.sendReply");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("@layer alook-base");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("Living dashboards/boards updated in place");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("full-screen / multi-file HTML/CSS/JS artifacts needing a standalone shareable URL");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("Collaborative Markdown Docs that humans edit online");
    expect(ALOOK_RICH_FORMAT_GUIDE_CONTENT).toContain("$ALOOK_CLI page upload --id <page_id> --dir <dir>");
  });

  it("replaces symlinked or oversized managed guides without hanging and skips unsafe legacy guides", () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-workspace-guides-safe-"));
    try {
      const docPath = join(dir, ALOOK_DOC_GUIDE_FILENAME);
      const legacyPath = join(dir, LEGACY_ALOOK_PAGE_GUIDE_FILENAME);
      if (process.platform !== "win32") {
        symlinkSync("/dev/zero", docPath);
        symlinkSync("/dev/zero", legacyPath);
      } else {
        writeFileSync(docPath, "x".repeat(200_000), "utf8");
        writeFileSync(legacyPath, "x".repeat(200_000), "utf8");
      }

      const start = performance.now();
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(performance.now() - start).toBeLessThan(100);
      expect(lstatSync(docPath).isSymbolicLink()).toBe(false);
      expect(lstatSync(docPath).isFile()).toBe(true);
      expect(readFileSync(docPath, "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);
      expect(lstatSync(legacyPath).isSymbolicLink() || lstatSync(legacyPath).size > 128 * 1024).toBe(true);

      // Oversized regular guide is also treated as mismatch and atomically replaced
      writeFileSync(docPath, "y".repeat(200_000), "utf8");
      expect(syncWorkspaceGuides(dir)).toBe(true);
      expect(readFileSync(docPath, "utf8")).toBe(ALOOK_DOC_GUIDE_CONTENT);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
