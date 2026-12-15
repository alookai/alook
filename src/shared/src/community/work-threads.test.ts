import { describe, expect, it } from "vitest";
import { HTML_PREVIEW_THEME_VARIABLES, INLINE_HTML_PREVIEW_RULES, selectHtmlPreviews } from "../lib/html-preview";
import { attachWorkThreadInlineHtmlGuidePath, buildWorkThreadSystemPromptAppend } from "./work-threads";

describe("work-threads inline HTML prompt & rules", () => {
  it("documents marker syntax accepted by selectHtmlPreviews and rejects legacy angle brackets", () => {
    const prompt = buildWorkThreadSystemPromptAppend({ inlineHtmlGuidePath: "/tmp/guides/alook-inline-html.md" });
    const match = prompt.match(/\[alook-html-preview\]\([^)]+\)/);
    expect(match?.[0]).toBe("[alook-html-preview](attachment-id)");

    const attachment = { id: "attachment-id", name: "chart.html", contentType: "text/html", sizeBytes: 128 };
    expect([...selectHtmlPreviews(match![0], [attachment]).keys()]).toEqual(["attachment-id"]);
    expect([...selectHtmlPreviews("[alook-html-preview](<attachment-id>)", [attachment]).keys()]).toEqual([]);
  });

  it("upgrades cloud, legacy, fallback, and custom prompts idempotently without duplicating bullets", () => {
    const guidePath = "/Users/dev$home/.alook/guides/alook-inline-html.md";
    const expected = buildWorkThreadSystemPromptAppend({ inlineHtmlGuidePath: guidePath });

    expect(expected).toContain(`read \`${guidePath}\``);
    expect(expected).toContain("`vh`/`dvh`/`svh`/`lvh` are rejected with 422");
    expect(expected).toContain("(<= 2 MiB)");
    expect(expected).toContain("`[alook-html-preview](attachment-id)` in its own paragraph.");

    const cloudPrompt = buildWorkThreadSystemPromptAppend();
    const upgradedCloud = attachWorkThreadInlineHtmlGuidePath(cloudPrompt, guidePath);
    expect(upgradedCloud).toBe(expected);
    expect(upgradedCloud.match(/^- Render interactive inline HTML previews:/gm)).toHaveLength(1);

    const upgradedFallback = attachWorkThreadInlineHtmlGuidePath(undefined, guidePath);
    expect(upgradedFallback).toBe(expected);

    const legacyCloudPrompt = [
      "You are running inside an Alook Work Thread on the user's machine. Respond directly — your output streams natively to the user.",
      "Available `$ALOOK_CLI` utilities (owner-scoped to this thread):",
      "- Share local files/screenshots with the user: `$ALOOK_CLI message attachment upload --file <path>` (attaches automatically to your reply).",
      "- Render interactive inline HTML previews: upload a self-contained UTF-8 .html file via `$ALOOK_CLI message attachment upload --file <path>` and include `[alook-html-preview](<attachmentId>)` in your reply.",
      "- Download files the user attached: `$ALOOK_CLI message attachment download --id <attachmentId> --out <path>`.",
      "- Inspect or request owner-approved platform actions: `$ALOOK_CLI platform machine|bot|server|feedback`.",
    ].join("\n");
    expect(attachWorkThreadInlineHtmlGuidePath(legacyCloudPrompt, guidePath)).toBe(expected);

    // Idempotent when called repeatedly with the same path (including `$` chars in path).
    expect(attachWorkThreadInlineHtmlGuidePath(upgradedCloud, guidePath)).toBe(expected);

    // Preserves custom extra lines and appends the bullet once when absent.
    const custom = "Custom thread instructions.\nKeep responses concise.";
    const upgradedCustom = attachWorkThreadInlineHtmlGuidePath(custom, guidePath);
    expect(upgradedCustom).toContain(custom);
    expect(upgradedCustom).toContain(`read \`${guidePath}\``);
    expect(attachWorkThreadInlineHtmlGuidePath(upgradedCustom, guidePath)).toBe(upgradedCustom);

    // Fail-open when guidePath is absent.
    expect(attachWorkThreadInlineHtmlGuidePath(cloudPrompt, null)).toBe(cloudPrompt);
    expect(attachWorkThreadInlineHtmlGuidePath(null, null)).toBe(cloudPrompt);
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
