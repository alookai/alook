import { describe, expect, it } from "vitest";
import {
  PII_REDACTIONS_EMBED_KIND,
  PiiAttachmentFiltersSchema,
  PiiRedactionSpansInputSchema,
  hasPiiRedactionsEmbed,
  stripAllPiiFlagsFromAttachment,
  stripPiiRedactionEmbeds,
  validatePiiRedactionSpansForContent,
} from "./pii-redactions";

describe("pii-redactions shared helpers", () => {
  it("validates sorted, non-overlapping spans and rejects out-of-bounds or overlapping spans", () => {
    const valid = [
      { start: 0, end: 10, filterId: "builtin.email", filterName: "Email" },
      { start: 12, end: 22, filterId: "builtin.phone", filterName: "Phone" },
    ];
    expect(PiiRedactionSpansInputSchema.safeParse(valid).success).toBe(true);
    expect(validatePiiRedactionSpansForContent(valid, 22)).toBe(true);
    expect(validatePiiRedactionSpansForContent(valid, 21)).toBe(false);
    expect(
      PiiRedactionSpansInputSchema.safeParse([
        { start: 0, end: 10, filterId: "a", filterName: "A" },
        { start: 9, end: 15, filterId: "b", filterName: "B" },
      ]).success,
    ).toBe(false);
  });

  it("strips legacy pii_redactions embeds while preserving other embeds", () => {
    const other = { url: "https://example.com", title: "Example" };
    const pii = {
      kind: PII_REDACTIONS_EMBED_KIND,
      spans: [{ start: 0, end: 5, filterId: "a", filterName: "A" }],
    };
    expect(hasPiiRedactionsEmbed([other])).toBe(false);
    expect(hasPiiRedactionsEmbed([other, pii])).toBe(true);
    expect(stripPiiRedactionEmbeds([other])).toEqual([other]);
    expect(stripPiiRedactionEmbeds([other, pii])).toEqual([other]);
    expect(stripPiiRedactionEmbeds([pii])).toBeUndefined();
  });

  it("dedupes attachment filter schemas and strips all PII flags from attachments", () => {
    expect(
      PiiAttachmentFiltersSchema.parse([
        { filterId: "a", filterName: "A" },
        { filterId: "a", filterName: "A dup" },
        { filterId: "b", filterName: "B" },
      ]),
    ).toEqual([
      { filterId: "a", filterName: "A" },
      { filterId: "b", filterName: "B" },
    ]);

    const clean: { id: string; piiFiltered?: true } = { id: "att-1" };
    expect(stripAllPiiFlagsFromAttachment(clean)).toBe(clean);
    expect(
      stripAllPiiFlagsFromAttachment({
        id: "att-2",
        piiFiltered: true as const,
        piiFilters: [{ filterId: "a", filterName: "A" }],
        piiBotId: "bot-1",
      }),
    ).toEqual({ id: "att-2" });
  });
});
