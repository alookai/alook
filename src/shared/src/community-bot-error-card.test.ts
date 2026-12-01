import { describe, expect, it } from "vitest";
import {
  BOT_ERROR_EMBED_KIND,
  BOT_ERROR_EMBED_VERSION,
  BOT_ERROR_FALLBACK_MAX_LENGTH,
  BOT_ERROR_MESSAGE_MAX_LENGTH,
  BotErrorEmbedSchema,
  botErrorActivityHref,
  buildBotErrorEmbed,
  extractBotErrorFromEmbeds,
  formatBotErrorFallbackContent,
  formatBotErrorFixPrompt,
} from "./community-bot-error-card";
import { messagePreviewText } from "./lib/message-preview";

describe("community-bot-error-card", () => {
  it("builds a strict backward-compatible embed without title and caps oversized fields", () => {
    const longMessage = "a".repeat(BOT_ERROR_MESSAGE_MAX_LENGTH + 80);
    const embed = buildBotErrorEmbed({
      botId: "bot_1",
      eventId: "evt_1",
      scope: "runtime",
      code: "provider_overloaded",
      message: longMessage,
      model: "claude-sonnet-4-6",
      occurredAt: "2026-12-01T16:24:12.000Z",
    });

    expect(embed).toEqual({
      kind: BOT_ERROR_EMBED_KIND,
      version: BOT_ERROR_EMBED_VERSION,
      botId: "bot_1",
      eventId: "evt_1",
      scope: "runtime",
      code: "provider_overloaded",
      message: `${"a".repeat(BOT_ERROR_MESSAGE_MAX_LENGTH - 1)}…`,
      model: "claude-sonnet-4-6",
      occurredAt: "2026-12-01T16:24:12.000Z",
    });
    expect("title" in embed).toBe(false);
    expect(BotErrorEmbedSchema.safeParse({ ...embed, title: "legacy" }).success).toBe(false);
  });

  it("falls back code to scope or error when blank and normalizes nullable fields", () => {
    const fromScope = buildBotErrorEmbed({
      botId: "bot_1",
      scope: "spawn",
      code: "   ",
      message: "spawn failed",
      model: "  ",
      eventId: "",
      occurredAt: "2026-12-01T16:24:12.000Z",
    });
    expect(fromScope.code).toBe("spawn");
    expect(fromScope.model).toBeNull();
    expect(fromScope.eventId).toBeNull();

    const generic = buildBotErrorEmbed({
      botId: "bot_1",
      occurredAt: "2026-12-01T16:24:12.000Z",
    });
    expect(generic.code).toBe("error");
    expect(generic.scope).toBeNull();
    expect(generic.message).toBe("");
  });

  it("formats concise bounded fallback text and preview text", () => {
    const embed = buildBotErrorEmbed({
      botId: "bot_1",
      scope: "runtime",
      code: "provider_overloaded",
      message: "Line 1\n\tLine 2   details",
      model: null,
      occurredAt: "2026-12-01T16:24:12.000Z",
    });
    expect(formatBotErrorFallbackContent(embed)).toBe("[provider_overloaded] Line 1 Line 2 details");
    expect(messagePreviewText({ content: "ignored raw", embeds: [embed] })).toBe(
      "[provider_overloaded] Line 1 Line 2 details",
    );

    const longEmbed = buildBotErrorEmbed({
      botId: "bot_1",
      code: "runtime_error",
      message: "x".repeat(400),
      occurredAt: "2026-12-01T16:24:12.000Z",
    });
    expect([...formatBotErrorFallbackContent(longEmbed)].length).toBeLessThanOrEqual(
      BOT_ERROR_FALLBACK_MAX_LENGTH,
    );
  });

  it("extracts valid bot_error embed while leaving other embeds and invalid entries untouched", () => {
    const valid = buildBotErrorEmbed({
      botId: "bot_1",
      code: "abnormal_exit",
      message: "exit 137",
      occurredAt: "2026-12-01T16:29:04.000Z",
    });
    const other = { title: "Link preview", url: "https://example.test" };
    const malformed = { kind: BOT_ERROR_EMBED_KIND, version: 1 };

    const extracted = extractBotErrorFromEmbeds([other, malformed, valid]);
    expect(extracted.card).toEqual(valid);
    expect(extracted.otherEmbeds).toEqual([other, malformed]);
    expect(extractBotErrorFromEmbeds(undefined)).toEqual({ card: undefined, otherEmbeds: [] });
  });

  it("builds an encoded Bot Activity navigation href", () => {
    expect(botErrorActivityHref("bot_1")).toBe("/c/me/bots?audit=bot_1");
    expect(botErrorActivityHref("bot/a&b")).toBe("/c/me/bots?audit=bot%2Fa%26b");
  });

  it("formats a clean diagnostic fix prompt from scrubbed fields", () => {
    const full = buildBotErrorEmbed({
      botId: "bot_1",
      eventId: "ev_1",
      scope: "runtime",
      code: "provider_overloaded",
      message: "Upstream provider returned 529.",
      model: "claude-sonnet-4-6",
      occurredAt: "2026-09-09T06:24:12.000Z",
    });
    expect(formatBotErrorFixPrompt(full)).toBe([
      "My Alook bot encountered an error. Please diagnose the root cause and help me fix it.",
      "",
      "Code: provider_overloaded",
      "Scope: runtime",
      "Model: claude-sonnet-4-6",
      "Time: 2026-09-09T06:24:12.000Z",
      "Message: Upstream provider returned 529.",
    ].join("\n"));

    const minimal = buildBotErrorEmbed({
      botId: "bot_2",
      eventId: null,
      scope: null,
      code: "abnormal_exit",
      message: "",
      model: null,
      occurredAt: "2026-09-09T06:29:04.000Z",
    });
    expect(formatBotErrorFixPrompt(minimal)).toBe([
      "My Alook bot encountered an error. Please diagnose the root cause and help me fix it.",
      "",
      "Code: abnormal_exit",
      "Time: 2026-09-09T06:29:04.000Z",
    ].join("\n"));
  });
});
