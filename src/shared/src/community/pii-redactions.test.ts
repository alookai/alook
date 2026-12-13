import { describe, expect, it } from "vitest";
import {
  PII_REDACTIONS_EMBED_KIND,
  PII_REDACTIONS_MAX_FILTER_ID_LENGTH,
  PII_REDACTIONS_MAX_FILTER_NAME_LENGTH,
  PII_REDACTIONS_MAX_SPANS,
  PiiRedactionsEmbedSchema,
  buildPiiRedactionsEmbed,
  extractPiiRedactionsFromEmbeds,
  hasPiiRedactionsEmbed,
  stripPiiRedactionFilterMetadataFromEmbeds,
  validatePiiRedactionSpansForContent,
} from "./pii-redactions";
import { CommunityAgentSendRequestSchema } from "../schemas";

describe("pii-redactions schema and helpers", () => {
  it("builds, extracts, and validates sorted non-overlapping spans within content bounds", () => {
    const content = "Email [REDACTED_EMAIL] and key ***";
    const embed = buildPiiRedactionsEmbed(
      [
        { start: 6, end: 22, filterId: "builtin.emails", filterName: "Email addresses" },
        { start: 31, end: 34, filterId: "custom.key", filterName: "Project X Secret" },
      ],
      content.length,
    );
    expect(embed).toEqual({
      kind: PII_REDACTIONS_EMBED_KIND,
      spans: [
        { start: 6, end: 22, filterId: "builtin.emails", filterName: "Email addresses" },
        { start: 31, end: 34, filterId: "custom.key", filterName: "Project X Secret" },
      ],
    });

    const other = { title: "Link" };
    const extracted = extractPiiRedactionsFromEmbeds([other, embed]);
    expect(extracted.redactions).toEqual(embed);
    expect(extracted.otherEmbeds).toEqual([other]);
    expect(hasPiiRedactionsEmbed([other, embed])).toBe(true);
    expect(hasPiiRedactionsEmbed([other])).toBe(false);
  });

  it("rejects out-of-order, overlapping, out-of-bounds, oversized, or decision-card piiSpans", () => {
    expect(
      PiiRedactionsEmbedSchema.safeParse({
        kind: PII_REDACTIONS_EMBED_KIND,
        spans: [
          { start: 5, end: 10 },
          { start: 9, end: 12 },
        ],
      }).success,
    ).toBe(false);

    expect(
      PiiRedactionsEmbedSchema.safeParse({
        kind: PII_REDACTIONS_EMBED_KIND,
        spans: [{ start: 5, end: 5 }],
      }).success,
    ).toBe(false);

    expect(
      validatePiiRedactionSpansForContent([{ start: 0, end: 10 }], 9),
    ).toBe(false);

    const tooMany = Array.from({ length: PII_REDACTIONS_MAX_SPANS + 1 }, (_, i) => ({
      start: i * 2,
      end: i * 2 + 1,
      filterId: "f",
      filterName: "Filter",
    }));
    expect(
      CommunityAgentSendRequestSchema.safeParse({
        channel: "/s#0001/general",
        content: { text: "x".repeat(100) },
        piiSpans: tooMany,
      }).success,
    ).toBe(false);

    expect(
      CommunityAgentSendRequestSchema.safeParse({
        channel: "/s#0001/general",
        content: { text: "short" },
        piiSpans: [{ start: 0, end: 6, filterId: "f", filterName: "Filter" }],
      }).success,
    ).toBe(false);

    expect(
      CommunityAgentSendRequestSchema.safeParse({
        channel: "/s#0001/general",
        content: { text: "hello world" },
        piiSpans: [{
          start: 0,
          end: 5,
          filterId: "a".repeat(PII_REDACTIONS_MAX_FILTER_ID_LENGTH + 1),
          filterName: "Filter",
        }],
      }).success,
    ).toBe(false);

    expect(
      CommunityAgentSendRequestSchema.safeParse({
        channel: "/s#0001/general",
        content: { text: "hello world" },
        piiSpans: [{
          start: 0,
          end: 5,
          filterId: "f",
          filterName: "n".repeat(PII_REDACTIONS_MAX_FILTER_NAME_LENGTH + 1),
        }],
      }).success,
    ).toBe(false);

    expect(
      CommunityAgentSendRequestSchema.safeParse({
        channel: "/s#0001/general",
        content: { text: "" },
        question: {
          summary: "Pick one",
          questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }],
        },
        piiSpans: [{ start: 0, end: 1, filterId: "f", filterName: "Filter" }],
      }).success,
    ).toBe(false);
  });

  it("strips filterId and filterName cleanly, fails closed on malformed embeds, and avoids copying when absent", () => {
    const plainEmbeds = [{ title: "Keep me" }];
    expect(stripPiiRedactionFilterMetadataFromEmbeds(plainEmbeds)).toBe(plainEmbeds);

    const mixed = [
      { title: "Keep me" },
      {
        kind: PII_REDACTIONS_EMBED_KIND,
        spans: [
          { start: 0, end: 3, filterId: "secret-id", filterName: "Project X Secret" },
          { start: 4, end: 8, filterId: "email-id", filterName: "Email" },
        ],
      },
      {
        kind: PII_REDACTIONS_EMBED_KIND,
        spans: [{ start: 5, end: 2, filterId: "bad", filterName: "Leaked Secret" }],
      },
    ];
    const stripped = stripPiiRedactionFilterMetadataFromEmbeds(mixed);
    expect(stripped).toEqual([
      { title: "Keep me" },
      {
        kind: PII_REDACTIONS_EMBED_KIND,
        spans: [
          { start: 0, end: 3 },
          { start: 4, end: 8 },
        ],
      },
    ]);
    expect(JSON.stringify(stripped)).not.toContain("Project X Secret");
    expect(JSON.stringify(stripped)).not.toContain("Leaked Secret");
    expect(JSON.stringify(stripped)).not.toContain("secret-id");
  });
});
