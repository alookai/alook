import { describe, expect, it } from "vitest";
import {
  BOT_MEMORY_EMIT_LINE_MAX_LENGTH,
  BOT_MEMORY_LINE_MAX_LENGTH,
  BOT_MEMORY_UPDATE_EMBED_KIND,
  BOT_MEMORY_UPDATE_MAX_BYTES,
  BotMemoryUpdatePayloadSchema,
  buildBotMemoryUpdateEmbed,
  extractBotMemoryUpdateFromEmbeds,
  formatBotMemoryUpdateCounts,
  formatBotMemoryUpdateFallbackContent,
  toBotMemoryUpdateAgentPayload,
  truncateBotMemoryLine,
} from "./bot-memory-update";
import { messagePreviewText } from "../lib/message-preview";

describe("bot-memory-update shared contract", () => {
  it("builds a valid bot_memory_updated embed without title for legacy client fallback", () => {
    const embed = buildBotMemoryUpdateEmbed({
      botId: "bot_1",
      eventId: "ev_mem_1",
      occurredAt: "2026-12-19T08:30:00.000Z",
      memoryChanged: true,
      addedLines: 2,
      removedLines: 1,
      sections: [
        {
          section: "Red Lines",
          changes: [{ op: "added", text: "- Always show UI screenshots first." }],
        },
      ],
      experiences: [{ path: "experiences/validation-and-ci-gates.md", op: "modified" }],
    });

    expect(embed.kind).toBe(BOT_MEMORY_UPDATE_EMBED_KIND);
    expect(embed.version).toBe(1);
    expect("title" in embed).toBe(false);
    expect(formatBotMemoryUpdateCounts(embed)).toBe("3 lines, 1 note");
    expect(formatBotMemoryUpdateFallbackContent(embed)).toBe("Updated memory (3 lines, 1 note)");
  });

  it("formats PII-filtered fallback text without leaking any diff content", () => {
    const embed = buildBotMemoryUpdateEmbed({
      botId: "bot_1",
      occurredAt: "2026-12-19T08:30:00.000Z",
      memoryChanged: true,
      addedLines: 2,
      removedLines: 0,
      piiFiltered: true,
      experiences: [{ path: "experiences/owner-preferences.md", op: "added" }],
    });

    expect(embed.sections).toBeUndefined();
    expect(embed.piiFiltered).toBe(true);
    expect(formatBotMemoryUpdateFallbackContent(embed)).toBe(
      "Updated memory (2 lines, 1 note, hidden by privacy filter)",
    );
    expect(formatBotMemoryUpdateFallbackContent({ memoryChanged: false, addedLines: 0, removedLines: 0, piiFiltered: true })).toBe(
      "Updated memory (hidden by privacy filter)",
    );
    expect(formatBotMemoryUpdateFallbackContent({ memoryChanged: true, addedLines: 0, removedLines: 0 })).toBe(
      "Updated memory",
    );
    expect(formatBotMemoryUpdateFallbackContent({ memoryChanged: false, addedLines: 0, removedLines: 0 })).toBe(
      "Updated memory",
    );
    expect(messagePreviewText({ content: "", embeds: [embed] })).toBe(
      "Updated memory (2 lines, 1 note, hidden by privacy filter)",
    );
    expect(messagePreviewText({ content: "", botMemoryUpdate: embed })).toBe(
      "Updated memory (2 lines, 1 note, hidden by privacy filter)",
    );
  });

  it("rejects payloads exceeding the 32 KiB byte cap", () => {
    const oversized = {
      memoryChanged: true,
      addedLines: 40,
      removedLines: 0,
      sections: [
        {
          section: "Rules",
          changes: Array.from({ length: 30 }, (_, index) => ({
            op: "added" as const,
            text: `rule-${index}-${"x".repeat(1500)}`,
          })),
        },
      ],
    };
    expect(new TextEncoder().encode(JSON.stringify(oversized)).byteLength).toBeGreaterThan(
      BOT_MEMORY_UPDATE_MAX_BYTES,
    );
    expect(BotMemoryUpdatePayloadSchema.safeParse(oversized).success).toBe(false);
  });

  it("extracts valid bot_memory_updated embeds while leaving other and invalid embeds intact", () => {
    const valid = buildBotMemoryUpdateEmbed({
      botId: "bot_1",
      occurredAt: "2026-12-19T08:30:00.000Z",
      memoryChanged: false,
      addedLines: 0,
      removedLines: 0,
      experiences: [{ path: "experiences/ci.md", op: "added" }],
    });
    const invalid = { kind: BOT_MEMORY_UPDATE_EMBED_KIND, version: 1, botId: "" };
    const link = { title: "Docs", url: "https://example.com" };

    const extracted = extractBotMemoryUpdateFromEmbeds([invalid, valid, link]);
    expect(extracted.card).toEqual(valid);
    expect(extracted.otherEmbeds).toEqual([invalid, link]);
    expect(extractBotMemoryUpdateFromEmbeds(undefined)).toEqual({ card: undefined, otherEmbeds: [] });
  });

  it("truncates lines to <= 300 chars safely without splitting UTF-16 surrogate pairs or leaving trailing spaces", () => {
    const exact = "a".repeat(BOT_MEMORY_EMIT_LINE_MAX_LENGTH);
    expect(truncateBotMemoryLine(exact)).toBe(exact);

    const over = `${"b".repeat(BOT_MEMORY_EMIT_LINE_MAX_LENGTH)}xyz`;
    const truncated = truncateBotMemoryLine(over);
    expect(truncated).toBe(`${"b".repeat(BOT_MEMORY_EMIT_LINE_MAX_LENGTH - 1)}…`);
    expect(truncated.length).toBe(BOT_MEMORY_EMIT_LINE_MAX_LENGTH);

    const withTrailingSpace = `${"c".repeat(BOT_MEMORY_EMIT_LINE_MAX_LENGTH - 4)}   tail`;
    const trimmed = truncateBotMemoryLine(withTrailingSpace);
    expect(trimmed).toBe(`${"c".repeat(BOT_MEMORY_EMIT_LINE_MAX_LENGTH - 4)}…`);
    expect(trimmed.length).toBeLessThanOrEqual(BOT_MEMORY_EMIT_LINE_MAX_LENGTH);

    // Surrogate-pair emoji straddling index 298..299 (split boundary) must back off instead of emitting a lone high surrogate.
    const splitEmoji = `${"d".repeat(BOT_MEMORY_EMIT_LINE_MAX_LENGTH - 2)}🚀tail`;
    const splitTruncated = truncateBotMemoryLine(splitEmoji);
    expect(splitTruncated).toBe(`${"d".repeat(BOT_MEMORY_EMIT_LINE_MAX_LENGTH - 2)}…`);
    expect(splitTruncated.length).toBe(BOT_MEMORY_EMIT_LINE_MAX_LENGTH - 1);
    expect(() => encodeURIComponent(splitTruncated)).not.toThrow();

    // Surrogate-pair emoji starting at index 299 (299 + emoji = 301 code units) drops cleanly before the emoji.
    const boundaryEmoji = `${"e".repeat(BOT_MEMORY_EMIT_LINE_MAX_LENGTH - 1)}🚀`;
    const boundaryTruncated = truncateBotMemoryLine(boundaryEmoji);
    expect(boundaryTruncated).toBe(`${"e".repeat(BOT_MEMORY_EMIT_LINE_MAX_LENGTH - 1)}…`);
    expect(boundaryTruncated.length).toBe(BOT_MEMORY_EMIT_LINE_MAX_LENGTH);
    expect(() => encodeURIComponent(boundaryTruncated)).not.toThrow();
  });

  it("normalizes incoming > 300-char lines in buildBotMemoryUpdateEmbed for rolling older-daemon compatibility", () => {
    const longLine = `- ${"x".repeat(500)}`;
    const embed = buildBotMemoryUpdateEmbed({
      botId: "bot_1",
      eventId: "ev_mem_old_daemon",
      occurredAt: "2026-12-19T08:30:00.000Z",
      memoryChanged: true,
      addedLines: 1,
      removedLines: 0,
      sections: [{ section: "Rules", changes: [{ op: "added", text: longLine }] }],
    });

    const storedText = embed.sections?.[0]?.changes[0]?.text;
    expect(storedText).toBe(truncateBotMemoryLine(longLine));
    expect(storedText?.length).toBe(BOT_MEMORY_EMIT_LINE_MAX_LENGTH);
    expect(storedText?.endsWith("…")).toBe(true);
  });

  it("keeps backward-compatible 2000-char read/wire parsing for legacy embeds while rejecting > 2000 chars", () => {
    const legacy400 = "m".repeat(400);
    const legacyMax = "n".repeat(BOT_MEMORY_LINE_MAX_LENGTH);
    const overMax = "o".repeat(BOT_MEMORY_LINE_MAX_LENGTH + 1);

    const legacyPayload = {
      memoryChanged: true,
      addedLines: 2,
      removedLines: 0,
      sections: [
        {
          section: "Rules",
          changes: [
            { op: "added" as const, text: legacy400 },
            { op: "added" as const, text: legacyMax },
          ],
        },
      ],
    };
    expect(BotMemoryUpdatePayloadSchema.safeParse(legacyPayload).success).toBe(true);
    expect(
      BotMemoryUpdatePayloadSchema.safeParse({
        ...legacyPayload,
        sections: [{ section: "Rules", changes: [{ op: "added", text: overMax }] }],
      }).success,
    ).toBe(false);

    const legacyStoredEmbed = {
      kind: BOT_MEMORY_UPDATE_EMBED_KIND,
      version: 1,
      botId: "bot_1",
      eventId: "ev_legacy_1",
      occurredAt: "2026-12-19T08:30:00.000Z",
      ...legacyPayload,
    };
    const extracted = extractBotMemoryUpdateFromEmbeds([legacyStoredEmbed]);
    expect(extracted.card?.sections?.[0]?.changes.map((c) => c.text)).toEqual([legacy400, legacyMax]);
    expect(extracted.otherEmbeds).toEqual([]);

    const rejectedEmbed = {
      ...legacyStoredEmbed,
      sections: [{ section: "Rules", changes: [{ op: "added", text: overMax }] }],
    };
    expect(extractBotMemoryUpdateFromEmbeds([rejectedEmbed])).toEqual({
      card: undefined,
      otherEmbeds: [rejectedEmbed],
    });
  });

  it("projects bot_memory_updated embeds to agent payloads without internal IDs and fail-closes sections on piiFiltered", () => {
    const full = buildBotMemoryUpdateEmbed({
      botId: "u_internal_bot_1",
      eventId: "ev_secret_1",
      occurredAt: "2026-12-20T07:38:00.000Z",
      memoryChanged: true,
      addedLines: 2,
      removedLines: 1,
      truncated: true,
      sections: [{ section: "Red Lines", changes: [{ op: "added", text: "- Keep diffs minimal." }] }],
      experiences: [{ path: "experiences/ci.md", op: "modified" }],
    });
    expect(toBotMemoryUpdateAgentPayload(full)).toEqual({
      occurredAt: "2026-12-20T07:38:00.000Z",
      memoryChanged: true,
      addedLines: 2,
      removedLines: 1,
      truncated: true,
      sections: [{ section: "Red Lines", changes: [{ op: "added", text: "- Keep diffs minimal." }] }],
      experiences: [{ path: "experiences/ci.md", op: "modified" }],
    });

    const pii = buildBotMemoryUpdateEmbed({
      botId: "u_internal_bot_1",
      occurredAt: "2026-12-20T07:40:00.000Z",
      memoryChanged: true,
      addedLines: 1,
      removedLines: 0,
      piiFiltered: true,
      sections: [{ section: "Secrets", changes: [{ op: "added", text: "- should never expose" }] }],
      experiences: [{ path: "experiences/prefs.md", op: "added" }],
    });
    expect(toBotMemoryUpdateAgentPayload(pii)).toEqual({
      occurredAt: "2026-12-20T07:40:00.000Z",
      memoryChanged: true,
      addedLines: 1,
      removedLines: 0,
      piiFiltered: true,
      experiences: [{ path: "experiences/prefs.md", op: "added" }],
    });

    expect(toBotMemoryUpdateAgentPayload(buildBotMemoryUpdateEmbed({
      botId: "u_internal_bot_1", occurredAt: "2026-12-20T07:41:00.000Z", memoryChanged: true, addedLines: 1, removedLines: 0,
    }))).toEqual({ occurredAt: "2026-12-20T07:41:00.000Z", memoryChanged: true, addedLines: 1, removedLines: 0 });
  });
});
