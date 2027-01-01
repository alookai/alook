import { describe, expect, it } from "vitest";
import {
  deriveSkillTitle,
  encodeAssetPathSegments,
  extractSkillExcerpt,
  inferSkillAssetContentType,
  isSafePageAssetPath,
  PAGE_ASSET_MAX_PATH_LENGTH,
  parseSkillFrontmatter,
  resolveSafePageAssetMime,
  SKILL_DESCRIPTION_MAX_CHARS,
  skillAssetBasename,
} from "./skill-markdown";
import { isSafeSlideAssetName } from "./slide-markdown";

describe("skill-markdown", () => {
  it("parses YAML frontmatter scalars, quotes, comments, block scalars, BOM, and CRLF", () => {
    const md = [
      "\uFEFF---",
      "name: 'Deploy''s Helper'",
      "description: >",
      "  Automates release checks",
      "  across staging and prod.",
      "  ",
      "# comment ignored",
      "nested:",
      "  child: ignored",
      "---",
      "",
      "# Ignored Heading",
      "Body paragraph.",
    ].join("\r\n");
    const parsed = parseSkillFrontmatter(md);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.meta).toEqual({
      name: "Deploy's Helper",
      description: "Automates release checks across staging and prod.",
    });
    expect(parsed.bodyMarkdown).toBe("# Ignored Heading\nBody paragraph.");
    expect(deriveSkillTitle(md)).toBe("Deploy's Helper");
    expect(extractSkillExcerpt(md)).toBe("Automates release checks across staging and prod.");

    const doubleQuoted = [
      "---",
      'name: "Quoted \\"Skill\\"\\tName"',
      "description: |-",
      "  Line one",
      "  Line two",
      "...",
      "Body only.",
    ].join("\n");
    expect(parseSkillFrontmatter(doubleQuoted)).toEqual({
      hasFrontmatter: true,
      meta: { name: 'Quoted "Skill" Name', description: "Line one Line two" },
      bodyMarkdown: "Body only.",
    });

    const inlineComment = [
      "---",
      "name: Simple Skill # inline note",
      "description: Short desc # note",
      "---",
      "Hello",
    ].join("\n");
    expect(parseSkillFrontmatter(inlineComment).meta).toEqual({
      name: "Simple Skill",
      description: "Short desc",
    });

    const quotedComment = [
      "---",
      'name: "Audit #1" # trailing comment',
      "description: 'Checks ''PRs'' #2' # note",
      "---",
      "Body",
    ].join("\n");
    expect(parseSkillFrontmatter(quotedComment).meta).toEqual({
      name: "Audit #1",
      description: "Checks 'PRs' #2",
    });

    const longDesc = `---\ndescription: ${"d".repeat(SKILL_DESCRIPTION_MAX_CHARS + 500)}\n---\nBody`;
    expect(parseSkillFrontmatter(longDesc).meta.description).toHaveLength(SKILL_DESCRIPTION_MAX_CHARS);

    expect(extractSkillExcerpt("---\ndescription: " + "x".repeat(300) + "\n---\nBody", 20)).toBe(`${"x".repeat(19)}…`);
    expect(parseSkillFrontmatter("# No frontmatter\nBody")).toEqual({
      meta: {},
      bodyMarkdown: "# No frontmatter\nBody",
      hasFrontmatter: false,
    });
    const blockExtras = [
      "---",
      "name: |2",
      "  Indented Name",
      "description: |- # trailing comment",
      "  First line",
      "  Second line",
      "---",
      "Body",
    ].join("\n");
    expect(parseSkillFrontmatter(blockExtras).meta).toEqual({
      name: "Indented Name",
      description: "First line Second line",
    });

    expect(parseSkillFrontmatter("---\nname: Unclosed\nBody")).toMatchObject({ hasFrontmatter: false, meta: {} });
    expect(parseSkillFrontmatter("---")).toMatchObject({ hasFrontmatter: false, meta: {} });
    expect(deriveSkillTitle("# Fallback Heading\nBody")).toBe("Fallback Heading");
    expect(extractSkillExcerpt("# Title\n\nBody excerpt here.")).toBe("Body excerpt here.");
  });

  it("enforces strict isSafePageAssetPath without weakening isSafeSlideAssetName", () => {
    for (const ok of [
      "run.py",
      "scripts/run.py",
      "references/v1/guide.md",
      "a/b/c/d.json",
      "_helper/sub-1/file_2.sh",
      "assets/icon.svg",
    ]) {
      expect(isSafePageAssetPath(ok, "SKILL.md"), ok).toBe(true);
    }

    for (const bad of [
      "",
      "SKILL.md",
      "skill.md",
      "Skill.MD",
      "/scripts/run.py",
      "scripts/run.py/",
      "scripts//run.py",
      "scripts\\run.py",
      "../secret.py",
      "scripts/../secret.py",
      "scripts/a..b.py",
      ".git/config",
      ".env",
      "scripts/.hidden",
      "a/b/c/d/e.txt",
      "scripts/has space.py",
      "scripts/bad\nname.py",
      "a".repeat(PAGE_ASSET_MAX_PATH_LENGTH + 1),
    ]) {
      expect(isSafePageAssetPath(bad, "SKILL.md"), bad).toBe(false);
    }
    expect(isSafePageAssetPath("document.md", "document.md")).toBe(false);
    expect(isSafePageAssetPath("slides.md", "slides.md")).toBe(false);
    expect(isSafePageAssetPath("SKILL.md", "document.md")).toBe(true);

    // Never weaken isSafeSlideAssetName for slides
    expect(isSafeSlideAssetName("hero.png")).toBe(true);
    expect(isSafeSlideAssetName("assets/hero.png")).toBe(false);
    expect(isSafeSlideAssetName("icon.svg")).toBe(false);
  });

  it("computes basenames, segment-encoded paths, and inferred content types", () => {
    expect(skillAssetBasename("scripts/run.py")).toBe("run.py");
    expect(skillAssetBasename("README.md")).toBe("README.md");
    expect(encodeAssetPathSegments("scripts/run.py")).toBe("scripts/run.py");
    for (const bad of ["", ".", "..", "../../pg_other", "scripts/../a.py", "a//b", "/a", "a/", "a\\b", "a\nb"]) {
      expect(() => encodeAssetPathSegments(bad), bad).toThrow("Invalid asset path");
    }
    expect(inferSkillAssetContentType("scripts/run.py")).toBe("text/x-python; charset=utf-8");
    expect(inferSkillAssetContentType("assets/schema.json")).toBe("application/json; charset=utf-8");
    expect(inferSkillAssetContentType("assets/icon.svg")).toBe("image/svg+xml");
    expect(inferSkillAssetContentType("assets/pic.png")).toBe("image/png");
    expect(inferSkillAssetContentType("bin/noext")).toBe("application/octet-stream");
    expect(inferSkillAssetContentType("bin/data.unknownext")).toBe("application/octet-stream");

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
      "base64",
    );
    expect(resolveSafePageAssetMime("images/ok.png", png, "image/png")).toBe("image/png");
    expect(resolveSafePageAssetMime("images/ok.png", png)).toBe("image/png");
    expect(
      resolveSafePageAssetMime("images/fake.png", new TextEncoder().encode("<script>alert(1)</script>"), "image/png"),
    ).toBe("application/octet-stream");
    expect(
      resolveSafePageAssetMime("notes.txt", new TextEncoder().encode("GIF89a<script>alert(1)</script>"), "text/plain"),
    ).toBe("text/plain");
    expect(
      resolveSafePageAssetMime("notes.txt", new TextEncoder().encode("GIF89a<script>alert(1)</script>")),
    ).toBe("text/plain; charset=utf-8");
    expect(
      resolveSafePageAssetMime("assets/icon.svg", new TextEncoder().encode("<svg/>"), "image/svg+xml"),
    ).toBe("image/svg+xml");
  });
});
