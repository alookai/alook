import { describe, expect, it } from "vitest";
import {
  BOT_MEMORY_UPDATE_EMBED_KIND,
  BOT_MEMORY_UPDATE_MAX_BYTES,
  BotMemoryUpdatePayloadSchema,
  buildBotMemoryUpdateEmbed,
  extractBotMemoryUpdateFromEmbeds,
  formatBotMemoryUpdateCounts,
  formatBotMemoryUpdateFallbackContent,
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
    expect(formatBotMemoryUpdateCounts(embed)).toBe("3 lines, 1 experience");
    expect(formatBotMemoryUpdateFallbackContent(embed)).toBe("Updated memory (3 lines, 1 experience)");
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
      "Updated memory (2 lines, 1 experience, hidden by privacy filter)",
    );
    expect(formatBotMemoryUpdateFallbackContent({ memoryChanged: false, addedLines: 0, removedLines: 0, piiFiltered: true })).toBe(
      "Updated memory (hidden by privacy filter)",
    );
    expect(formatBotMemoryUpdateFallbackContent({ memoryChanged: true, addedLines: 0, removedLines: 0 })).toBe(
      "Updated memory (memory.md)",
    );
    expect(formatBotMemoryUpdateFallbackContent({ memoryChanged: false, addedLines: 0, removedLines: 0 })).toBe(
      "Updated memory",
    );
    expect(messagePreviewText({ content: "", embeds: [embed] })).toBe(
      "Updated memory (2 lines, 1 experience, hidden by privacy filter)",
    );
    expect(messagePreviewText({ content: "", botMemoryUpdate: embed })).toBe(
      "Updated memory (2 lines, 1 experience, hidden by privacy filter)",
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
});
