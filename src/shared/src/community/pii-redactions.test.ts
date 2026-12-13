import { describe, expect, it } from "vitest";
import {
  PII_ATTACHMENT_MAX_BYTES,
  PII_ATTACHMENT_MAX_FILTERS,
  PII_REDACTIONS_EMBED_KIND,
  PII_REDACTIONS_MAX_FILTER_ID_LENGTH,
  PII_REDACTIONS_MAX_FILTER_NAME_LENGTH,
  PII_REDACTIONS_MAX_SPANS,
  PiiRedactionsEmbedSchema,
  buildPiiRedactionsEmbed,
  decodePiiAttachmentFiltersHeader,
  encodePiiAttachmentFiltersHeader,
  extractPiiRedactionsFromEmbeds,
  hasPiiAttachmentMetadata,
  hasPiiRedactionsEmbed,
  parsePiiAttachmentFiltersJson,
  serializePiiAttachmentFilters,
  stripPiiFilterMetadataFromAttachments,
  stripPiiRedactionFilterMetadataFromEmbeds,
  validatePiiRedactionSpansForContent,
} from "./pii-redactions";
import { parseMessageDeliveryBatch } from "./message-delivery";
import { BUSINESS_SCHEMA_VERSION } from "../business-schema-version";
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

  it("encodes, decodes, deduplicates, serializes, and strips attachment PII filter metadata", () => {
    expect(PII_ATTACHMENT_MAX_BYTES).toBe(65_536);
    const input = [
      { filterId: "builtin.emails", filterName: "Email addresses" },
      { filterId: "builtin.emails", filterName: "Duplicate ignored" },
      { filterId: "custom.zh", filterName: "自定义敏感词" }, // cjk-fixture
    ];
    const header = encodePiiAttachmentFiltersHeader(input);
    expect(decodePiiAttachmentFiltersHeader(header)).toEqual({
      ok: true,
      filters: [
        { filterId: "builtin.emails", filterName: "Email addresses" },
        { filterId: "custom.zh", filterName: "自定义敏感词" }, // cjk-fixture
      ],
    });

    const json = serializePiiAttachmentFilters(input);
    expect(parsePiiAttachmentFiltersJson(json)).toEqual([
      { filterId: "builtin.emails", filterName: "Email addresses" },
      { filterId: "custom.zh", filterName: "自定义敏感词" }, // cjk-fixture
    ]);

    expect(decodePiiAttachmentFiltersHeader("")).toEqual({ ok: false });
    expect(decodePiiAttachmentFiltersHeader("not!valid!base64")).toEqual({ ok: false });
    expect(decodePiiAttachmentFiltersHeader(encodePiiAttachmentFiltersHeader([{ filterId: "a", filterName: "A" }]) + "x".repeat(20_000))).toEqual({ ok: false });
    expect(parsePiiAttachmentFiltersJson("not-json")).toBeUndefined();
    expect(parsePiiAttachmentFiltersJson("[]")).toBeUndefined();
    expect(() =>
      serializePiiAttachmentFilters(
        Array.from({ length: PII_ATTACHMENT_MAX_FILTERS + 1 }, (_, i) => ({
          filterId: `f-${i}`,
          filterName: `Filter ${i}`,
        })),
      ),
    ).toThrow();

    const cleanAttachments: Array<{ id: string; piiFiltered?: true; piiFilters?: unknown; piiBotId?: unknown }> = [{ id: "att-clean" }];
    expect(hasPiiAttachmentMetadata(cleanAttachments)).toBe(false);
    expect(stripPiiFilterMetadataFromAttachments(cleanAttachments)).toBe(cleanAttachments);

    const filteredAttachments = [
      {
        id: "att-1",
        piiFiltered: true as const,
        piiFilters: [{ filterId: "custom.zh", filterName: "自定义敏感词" }], // cjk-fixture
        piiBotId: "bot-1",
      },
    ];
    expect(hasPiiAttachmentMetadata(filteredAttachments)).toBe(true);
    const stripped = stripPiiFilterMetadataFromAttachments(filteredAttachments);
    expect(stripped).toEqual([{ id: "att-1", piiFiltered: true }]);
    expect(JSON.stringify(stripped)).not.toContain("自定义敏感词"); // cjk-fixture
    expect(JSON.stringify(stripped)).not.toContain("bot-1");

    const batchResult = parseMessageDeliveryBatch({
      communityContract: BUSINESS_SCHEMA_VERSION,
      messageId: "m-1",
      messageEvent: {
        type: "community:message.create",
        channelId: "ch-1",
        profiles: [{ id: "u-forwarder", name: "Forwarder", discriminator: "0001", avatar: null, avatarVersion: 0 }],
        message: {
          id: "m-1",
          channelId: "ch-1",
          seq: 1,
          authorId: "u-forwarder",
          authorName: "Forwarder",
          authorAvatarVersion: 0,
          createdAt: "2026-12-13T04:00:00.000Z",
          type: "chat",
          content: "",
          replyToId: null,
          clientNonce: null,
          attachments: [
            {
              id: "att-1",
              name: "report.md",
              url: "/att-1",
              thumbnailUrl: null,
              contentType: "text/markdown",
              sizeBytes: 42,
              width: null,
              height: null,
              piiFiltered: true,
              piiFilters: [{ filterId: "custom.zh", filterName: "自定义敏感词" }], // cjk-fixture
              piiBotId: "bot-1",
            },
          ],
        },
      },
      contentUserIds: ["u-owner", "u-forwarder"],
      unreadPlainUserIds: [],
      unreadMentionUserIds: [],
      mentionUserIds: [],
      attachmentPiiOwnerById: { "att-1": "u-owner" },
    });
    expect(batchResult).toMatchObject({ ok: true });
    if (batchResult.ok) {
      expect(batchResult.batch.attachmentPiiOwnerById).toEqual({ "att-1": "u-owner" });
    }
  });
});
