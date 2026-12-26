import { describe, expect, it } from "vitest";
import { parseSlideInline } from "@alook/shared/slide-markdown";
import { CHANGELOG_ENTRIES, formatChangelogDate } from "./changelog";

describe("changelog inline rendering with parseSlideInline", () => {
  it("parses bold and inline code tokens while preserving unmatched delimiters", () => {
    expect(parseSlideInline("**Lead**: added `New chat` cleanly.")).toEqual([
      { type: "bold", text: "Lead" },
      { type: "text", text: ": added " },
      { type: "code", text: "New chat" },
      { type: "text", text: " cleanly." },
    ]);
    expect(parseSlideInline("Code `**literal**` stays code, **bold** parses.")).toEqual([
      { type: "text", text: "Code " },
      { type: "code", text: "**literal**" },
      { type: "text", text: " stays code, " },
      { type: "bold", text: "bold" },
      { type: "text", text: " parses." },
    ]);
    expect(parseSlideInline("Unclosed **bold stays plain")).toEqual([
      { type: "text", text: "Unclosed **bold stays plain" },
    ]);
    expect(parseSlideInline("Empty **** stays plain")).toEqual([
      { type: "text", text: "Empty **** stays plain" },
    ]);
    expect(parseSlideInline("Unmatched `backtick stays plain")).toEqual([
      { type: "text", text: "Unmatched `backtick stays plain" },
    ]);
  });

  it("parses all release entries without raw bold markers or unintended italic/link tokens", () => {
    let boldCount = 0;
    let codeCount = 0;
    for (const entry of CHANGELOG_ENTRIES) {
      for (const line of [entry.summary, ...entry.highlights]) {
        const tokens = parseSlideInline(line);
        for (const token of tokens) {
          expect(token.type).not.toBe("italic");
          expect(token.type).not.toBe("link");
          if (token.type === "bold") boldCount += 1;
          if (token.type === "code") codeCount += 1;
          if (token.type === "text") {
            expect(token.text).not.toContain("**");
          }
        }
      }
    }
    expect(boldCount).toBeGreaterThan(0);
    expect(codeCount).toBeGreaterThan(0);
    expect(formatChangelogDate("2026-04-20")).toBe("Apr 20, 2026");
  });

  it("handles large pathological unclosed delimiter strings in linear time", () => {
    const input = "**a ".repeat(5_000);
    const start = performance.now();
    const tokens = parseSlideInline(input);
    const elapsedMs = performance.now() - start;
    expect(tokens.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(50);
  });
});
