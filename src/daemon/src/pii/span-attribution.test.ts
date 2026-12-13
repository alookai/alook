import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PII_REDACTIONS_MAX_FILTER_NAME_LENGTH,
  PII_REDACTIONS_MAX_SPANS,
  validatePiiRedactionSpansForContent,
} from "@alook/shared";
import { computePiiSpans } from "./span-attribution.js";
import { PiiStore } from "./store.js";

const tempDirs: string[] = [];

function createStore(): PiiStore {
  const dir = mkdtempSync(join(tmpdir(), "alook-pii-spans-"));
  tempDirs.push(dir);
  return new PiiStore(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("computePiiSpans", () => {
  it("handles single-hit replacement via O(N) prefix/suffix fast path", () => {
    const initial = "Reach out to alice@example.com for details.";
    const after = "Reach out to [REDACTED_EMAIL] for details.";
    const spans = computePiiSpans(initial, [
      { pluginId: "builtin.emails", pluginName: "Email addresses", triggered: true, after },
    ]);
    expect(spans).toEqual([
      {
        start: 13,
        end: 29,
        filterId: "builtin.emails",
        filterName: "Email addresses",
      },
    ]);
    expect(after.slice(spans[0]!.start, spans[0]!.end)).toBe("[REDACTED_EMAIL]");
  });

  it("handles multiple hits from the same plugin with exact UTF-16 spans", () => {
    const initial = "Primary alice@example.com and backup bob@example.org (cc carol@example.net).";
    const after = "Primary [REDACTED_EMAIL] and backup [REDACTED_EMAIL] (cc [REDACTED_EMAIL]).";
    const spans = computePiiSpans(initial, [
      { pluginId: "builtin.emails", pluginName: "Email addresses", triggered: true, after },
    ]);
    expect(spans).toHaveLength(3);
    for (const span of spans) {
      expect(after.slice(span.start, span.end)).toBe("[REDACTED_EMAIL]");
      expect(span.filterId).toBe("builtin.emails");
      expect(span.filterName).toBe("Email addresses");
    }
    expect(validatePiiRedactionSpansForContent(spans, after.length)).toBe(true);
  });

  it("shifts prior spans cleanly across sequential multi-plugin edits", () => {
    const step0 = "Phone +1-415-555-0199, email alice@example.com, token sk-live-1234567890.";
    const step1 = "Phone +1-415-555-0199, email [REDACTED_EMAIL], token sk-live-1234567890.";
    const step2 = "Phone [REDACTED_PHONE], email [REDACTED_EMAIL], token sk-live-1234567890.";
    const step3 = "Phone [REDACTED_PHONE], email [REDACTED_EMAIL], token ***.";

    const spans = computePiiSpans(step0, [
      { pluginId: "builtin.emails", pluginName: "Email addresses", triggered: true, after: step1 },
      { pluginId: "builtin.phones", pluginName: "Phone numbers", triggered: true, after: step2 },
      { pluginId: "custom.secret", pluginName: "Project X Secret", triggered: true, after: step3 },
    ]);

    expect(spans.map((s) => ({ text: step3.slice(s.start, s.end), id: s.filterId, name: s.filterName }))).toEqual([
      { text: "[REDACTED_PHONE]", id: "builtin.phones", name: "Phone numbers" },
      { text: "[REDACTED_EMAIL]", id: "builtin.emails", name: "Email addresses" },
      { text: "***", id: "custom.secret", name: "Project X Secret" },
    ]);
    expect(validatePiiRedactionSpansForContent(spans, step3.length)).toBe(true);
  });

  it("handles overlapping full and interior re-edits by later plugins without overlapping or fragmented spans", () => {
    const initial = "Contact alice@example.com now";
    const step1 = "Contact [REDACTED_EMAIL] now";
    const step2 = "Contact *** now";

    const fullOverwrite = computePiiSpans(initial, [
      { pluginId: "builtin.emails", pluginName: "Email addresses", triggered: true, after: step1 },
      { pluginId: "custom.mask", pluginName: "Strict Mask", triggered: true, after: step2 },
    ]);
    expect(fullOverwrite).toEqual([
      { start: 8, end: 11, filterId: "custom.mask", filterName: "Strict Mask" },
    ]);
    expect(step2.slice(fullOverwrite[0]!.start, fullOverwrite[0]!.end)).toBe("***");

    const interiorEdit = "Contact [REDACTED_MAIL] now";
    const interior = computePiiSpans(initial, [
      { pluginId: "builtin.emails", pluginName: "Email addresses", triggered: true, after: step1 },
      { pluginId: "custom.shorten", pluginName: "Shorten Label", triggered: true, after: interiorEdit },
    ]);
    expect(interior).toEqual([
      { start: 8, end: 23, filterId: "custom.shorten", filterName: "Shorten Label" },
    ]);
    expect(interiorEdit.slice(interior[0]!.start, interior[0]!.end)).toBe("[REDACTED_MAIL]");
  });

  it("handles custom non-[REDACTED_*] replacements inside bold markdown and preserves pure deletions without empty spans", () => {
    const boldBefore = "My key is **sk-123456** done";
    const boldAfter = "My key is ******* done";
    const boldSpans = computePiiSpans(boldBefore, [
      { pluginId: "custom.stars", pluginName: "Star Mask", triggered: true, after: boldAfter },
    ]);
    expect(boldSpans).toEqual([
      { start: 12, end: 15, filterId: "custom.stars", filterName: "Star Mask" },
    ]);
    expect(boldAfter.slice(boldSpans[0]!.start, boldSpans[0]!.end)).toBe("***");

    const delBefore = "drop secret123 and email alice@example.com";
    const delStep1 = "drop secret123 and email [REDACTED_EMAIL]";
    const delStep2 = "drop  and email [REDACTED_EMAIL]";
    const delSpans = computePiiSpans(delBefore, [
      { pluginId: "builtin.emails", pluginName: "Email addresses", triggered: true, after: delStep1 },
      { pluginId: "custom.drop", pluginName: "Drop Secret", triggered: true, after: delStep2 },
    ]);
    expect(delSpans).toEqual([
      { start: 16, end: 32, filterId: "builtin.emails", filterName: "Email addresses" },
    ]);
    expect(delStep2.slice(delSpans[0]!.start, delSpans[0]!.end)).toBe("[REDACTED_EMAIL]");
  });

  it("leaves literal [REDACTED_EMAIL] untouched when triggered is false and shifts spans across non-triggered mutations", () => {
    const literal = "Docs mention [REDACTED_EMAIL] as an example.";
    expect(computePiiSpans(literal, [])).toEqual([]);
    expect(
      computePiiSpans(literal, [
        { pluginId: "noop", pluginName: "Noop", triggered: false, after: literal },
      ]),
    ).toEqual([]);

    const before = "hello alice@example.com";
    const step1 = "hello [REDACTED_EMAIL]";
    const step2 = "prefix: hello [REDACTED_EMAIL]";
    const shifted = computePiiSpans(before, [
      { pluginId: "builtin.emails", pluginName: "Email addresses", triggered: true, after: step1 },
      { pluginId: "non-trigger", pluginName: "Prefixer", triggered: false, after: step2 },
    ]);
    expect(shifted).toEqual([
      { start: 14, end: 30, filterId: "builtin.emails", filterName: "Email addresses" },
    ]);
    expect(step2.slice(shifted[0]!.start, shifted[0]!.end)).toBe("[REDACTED_EMAIL]");
  });

  it("handles CJK multi-hit and emoji surrogate pairs without splitting code points", () => {
    const cjkBefore = "联系alice@example.com或者bob@example.com谢谢";
    const cjkAfter = "联系[REDACTED_EMAIL]或者[REDACTED_EMAIL]谢谢";
    const cjkSpans = computePiiSpans(cjkBefore, [
      { pluginId: "builtin.emails", pluginName: "Email addresses", triggered: true, after: cjkAfter },
    ]);
    expect(cjkSpans.map((s) => cjkAfter.slice(s.start, s.end))).toEqual([
      "[REDACTED_EMAIL]",
      "[REDACTED_EMAIL]",
    ]);

    const emojiBefore = "Key 🔐 😀secret😀 ok";
    const emojiAfter = "Key 🔐 😎***😎 ok";
    const emojiSpans = computePiiSpans(emojiBefore, [
      { pluginId: "custom.emoji", pluginName: "Emoji Secret", triggered: true, after: emojiAfter },
    ]);
    expect(emojiSpans).toHaveLength(1);
    const slice = emojiAfter.slice(emojiSpans[0]!.start, emojiSpans[0]!.end);
    expect(slice).toBe("😎***😎");
  });

  it("falls back cleanly when maxD budget is exceeded, caps at 32 spans, and truncates long filter names", () => {
    // 40 distinct single-word replacements exceed both maxD=64 (80 token ops) and 32-span cap.
    const tokensBefore = Array.from({ length: 40 }, (_, i) => `s${i} keep${i}`).join(" ");
    const tokensAfter = Array.from({ length: 40 }, (_, i) => `*** keep${i}`).join(" ");
    const longName = "X".repeat(80);
    const fallbackSpans = computePiiSpans(tokensBefore, [
      { pluginId: "custom.heavy", pluginName: longName, triggered: true, after: tokensAfter },
    ]);
    expect(fallbackSpans.length).toBeGreaterThanOrEqual(1);
    expect(fallbackSpans.length).toBeLessThanOrEqual(PII_REDACTIONS_MAX_SPANS);
    expect(fallbackSpans[0]!.filterName.length).toBe(PII_REDACTIONS_MAX_FILTER_NAME_LENGTH);
    expect(validatePiiRedactionSpansForContent(fallbackSpans, tokensAfter.length)).toBe(true);

    // 35 distinct spans produced across 2 sequential steps (each <= maxD) are capped at 32.
    const step0 = Array.from({ length: 35 }, (_, i) => `tok${i}`).join(" / ");
    const step1 = Array.from({ length: 35 }, (_, i) => (i < 18 ? "***" : `tok${i}`)).join(" / ");
    const step2 = Array.from({ length: 35 }, () => "***").join(" / ");
    const capped = computePiiSpans(step0, [
      { pluginId: "p1", pluginName: "First", triggered: true, after: step1 },
      { pluginId: "p2", pluginName: "Second", triggered: true, after: step2 },
    ]);
    expect(capped).toHaveLength(PII_REDACTIONS_MAX_SPANS);
    expect(validatePiiRedactionSpansForContent(capped, step2.length)).toBe(true);
  });

  it("tokenizes non-ASCII whitespace and CRLF->LF losslessly without shifting downstream spans", () => {
    // Non-breaking space (\u00A0), ideographic space (\u3000), narrow NBSP (\u202F),
    // form feed (\f), vertical tab (\v), and standalone \r between multi-plugin edits.
    const initial = "a\u00A0secret1\u3000b\u202F\f\v\rsecret2\r\nend";
    const step1 = "a\u00A0[MASK1]\u3000b\u202F\f\v\rsecret2\r\nend";
    const step2 = "a\u00A0[MASK1]\u3000b\u202F\f\v\r***\nend";
    const spans = computePiiSpans(initial, [
      { pluginId: "p.one", pluginName: "Plugin One", triggered: true, after: step1 },
      { pluginId: "p.two", pluginName: "Plugin Two", triggered: true, after: step2 },
    ]);
    expect(spans.map((span) => ({
      slice: step2.slice(span.start, span.end),
      filterId: span.filterId,
    }))).toEqual([
      { slice: "[MASK1]", filterId: "p.one" },
      { slice: "***", filterId: "p.two" },
    ]);
    expect(validatePiiRedactionSpansForContent(spans, step2.length)).toBe(true);

    // Multi-plugin CRLF -> LF normalization before an existing downstream span shifts it accurately.
    const crlfBefore = "line1\r\nline2\r\nsecret@example.com\r\ntail";
    const crlfStep1 = "line1\r\nline2\r\n[REDACTED_EMAIL]\r\ntail";
    const crlfStep2 = "line1\nline2\n[REDACTED_EMAIL]\ntail";
    const shifted = computePiiSpans(crlfBefore, [
      { pluginId: "builtin.email", pluginName: "Email", triggered: true, after: crlfStep1 },
      { pluginId: "custom.norm", pluginName: "Normalize", triggered: false, after: crlfStep2 },
    ]);
    expect(shifted).toHaveLength(1);
    expect(crlfStep2.slice(shifted[0]!.start, shifted[0]!.end)).toBe("[REDACTED_EMAIL]");
    expect(validatePiiRedactionSpansForContent(shifted, crlfStep2.length)).toBe(true);
  });

  it("truncates blank-pluginName fallback from long pluginId to max filterName length", () => {
    const longId = `custom.${"a".repeat(100)}`;
    const before = "secret=12345";
    const after = "secret=***";
    const spans = computePiiSpans(before, [
      { pluginId: longId, pluginName: "   ", triggered: true, after },
    ]);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.filterId).toBe(longId);
    expect(spans[0]!.filterName.length).toBe(PII_REDACTIONS_MAX_FILTER_NAME_LENGTH);
    expect(spans[0]!.filterName).toBe(longId.slice(0, PII_REDACTIONS_MAX_FILTER_NAME_LENGTH));
    expect(validatePiiRedactionSpansForContent(spans, after.length)).toBe(true);
  });
});

describe("PiiStore.filterWithResult end-to-end QuickJS span attribution", () => {
  it("attributes spans across built-in and custom plugins while ignoring literal [REDACTED_EMAIL]", async () => {
    const store = createStore();
    try {
      await store.local("bot-1", {
        action: "add",
        name: "Project X Codename",
        description: "Replaces internal codename with stars",
        source: `export default (text: string) => {
          const next = text.replaceAll("OMEGA-9", "***");
          return { text: next, triggered: next !== text };
        }`,
      });

      const res = await store.filterWithResult(
        "bot-1",
        "Literal [REDACTED_EMAIL] stays; real alice@example.com and **OMEGA-9** redacted.",
      );
      expect(res.text).toBe(
        "Literal [REDACTED_EMAIL] stays; real [REDACTED_EMAIL] and ******* redacted.",
      );
      expect(res.spans).toBeDefined();
      expect(res.spans!.map((span) => ({
        slice: res.text.slice(span.start, span.end),
        filterName: span.filterName,
      }))).toEqual([
        { slice: "[REDACTED_EMAIL]", filterName: "Email addresses" },
        { slice: "***", filterName: "Project X Codename" },
      ]);

      // Untouched literal [REDACTED_EMAIL] produces no spans.
      const literalRes = await store.filterWithResult("bot-1", "Literal [REDACTED_EMAIL] only.");
      expect(literalRes.triggeredFilters).toEqual([]);
      expect(literalRes.spans).toBeUndefined();
    } finally {
      await store.close();
    }
  });
});
