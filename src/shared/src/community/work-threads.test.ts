import { describe, expect, it } from "vitest";
import { HTML_PREVIEW_THEME_VARIABLES, INLINE_HTML_PREVIEW_RULES, selectHtmlPreviews } from "../lib/html-preview";
import { buildWorkThreadSystemPromptAppend } from "./work-threads";

describe("work-threads inline HTML prompt & rules", () => {
  it("documents marker syntax accepted by selectHtmlPreviews and rejects legacy angle brackets", () => {
    const prompt = buildWorkThreadSystemPromptAppend({ inlineHtmlGuidePath: "/tmp/guides/alook-inline-html.md" });
    const match = prompt.match(/\[alook-html-preview\]\([^)]+\)/);
    expect(match?.[0]).toBe("[alook-html-preview](attachment-id)");

    const attachment = { id: "attachment-id", name: "chart.html", contentType: "text/html", sizeBytes: 128 };
    expect([...selectHtmlPreviews(match![0], [attachment]).keys()]).toEqual(["attachment-id"]);
    expect([...selectHtmlPreviews("[alook-html-preview](<attachment-id>)", [attachment]).keys()]).toEqual([]);
  });

  it("emits the 1-line guide pointer when inlineHtmlGuidePath is provided and a concise fallback when absent", () => {
    const guidePath = "/Users/dev/.alook/guides/alook-inline-html.md";
    const withGuide = buildWorkThreadSystemPromptAppend({ inlineHtmlGuidePath: `  ${guidePath}\n` });
    expect(withGuide).toContain(`read \`${guidePath}\``);
    expect(withGuide).toContain("`vh`/`dvh`/`svh`/`lvh` are rejected with 422");
    expect(withGuide).toContain("(<= 2 MiB)");
    expect(withGuide).toContain("`[alook-html-preview](attachment-id)` in its own paragraph.");
    expect(withGuide.match(/^- Render interactive inline HTML previews:/gm)).toHaveLength(1);

    const fallback = buildWorkThreadSystemPromptAppend();
    expect(fallback).toContain("[alook-html-preview](attachment-id)");
    expect(fallback).not.toContain("[alook-html-preview](<attachmentId>)");
    expect(fallback).toContain("`vh`/`dvh`/`svh`/`lvh`");
    expect(buildWorkThreadSystemPromptAppend({ inlineHtmlGuidePath: "   " })).toBe(fallback);
  });

  it("keeps INLINE_HTML_PREVIEW_RULES aligned with all injected theme tokens and core authoring rules", () => {
    for (const token of HTML_PREVIEW_THEME_VARIABLES) {
      expect(INLINE_HTML_PREVIEW_RULES).toContain(`\`--${token}\``);
    }
    expect(INLINE_HTML_PREVIEW_RULES).toContain("html.dark");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("color-scheme");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("16px");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("var(--radius)");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("422");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("height: 100%");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("80–2000px");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("<= 2 MiB");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("connect-src 'none'");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("[alook-html-preview](attachment-id)");
  });
});
