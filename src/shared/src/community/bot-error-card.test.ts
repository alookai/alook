import { describe, expect, it } from "vitest";
import {
  BOT_ERROR_EMBED_KIND,
  BOT_ERROR_EMBED_VERSION,
  BOT_ERROR_FALLBACK_MAX_LENGTH,
  BOT_ERROR_MESSAGE_MAX_LENGTH,
  BotErrorEmbedSchema,
  botErrorActivityHref,
  botErrorEditHref,
  buildBotErrorEmbed,
  classifyBotErrorAlert,
  extractBotErrorFromEmbeds,
  formatBotErrorFallbackContent,
  formatBotErrorFixPrompt,
  formatBotErrorTitle,
  lookupKnownBotErrorTitle,
} from "./bot-error-card";
import { messagePreviewText } from "../lib/message-preview";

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
    expect(formatBotErrorFallbackContent(embed)).toBe("AI service is busy: Line 1 Line 2 details");
    expect(messagePreviewText({ content: "ignored raw", embeds: [embed] })).toBe(
      "AI service is busy: Line 1 Line 2 details",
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

  it("builds an encoded Bot Edit navigation href", () => {
    expect(botErrorEditHref("bot_1")).toBe("/c/me/bots?edit=bot_1");
    expect(botErrorEditHref("bot/a&b c")).toBe("/c/me/bots?edit=bot%2Fa%26b%20c");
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

  it("classifies internal races as suppress, upstream glitches as transient, and persistent faults as actionable", () => {
    for (const code of [
      "turn_completed_before_command_acceptance",
      "duplicate_conflict",
      "session_stopping",
      "session_closed",
      "runtime_exit",
    ]) {
      expect(classifyBotErrorAlert({ scope: "runtime", code, message: "internal race" }).disposition).toBe("suppress");
    }

    const transientSamples = [
      {
        code: "agy.prompt_failed",
        message: "execution error: generating and executing: transport error (NotFound, HTTP 404): Requested entity was not found.: NOT_FOUND (code 404): Requested entity was not found.",
      },
      {
        code: "agy.prompt_failed",
        message: "execution error: generating and executing: transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-neon-high",
      },
      {
        code: "agy.prompt_failed",
        message: "Antigravity CLI native executor failed",
      },
      {
        code: "agy.prompt_failed",
        message: "Antigravity CLI native execution terminal could not be verified",
      },
      {
        code: "failed_to_start",
        message: "Error: Agy ACP session/resume timed out",
      },
      {
        code: "native_execution_failed",
        message: "Native execution failed",
      },
      {
        code: "failed_to_start",
        message: "TypeError: fetch failed",
      },
      {
        code: "failed_to_start",
        message: "Error: Internal error",
      },
    ];
    for (const sample of transientSamples) {
      expect(classifyBotErrorAlert({ scope: "runtime", ...sample }).disposition).toBe("transient");
    }

    const actionableSamples = [
      { code: "claude.result_error", message: "Failed to authenticate: OAuth session expired and could not be refreshed" },
      { code: "opencode.turn_failed", message: "Insufficient balance. Top up at https://example.test/billing" },
      { code: "input_delivery_returned", message: "Input responsibility returned (unknown): You have exceeded your monthly quota (Request ID: 41ED:1C23D5:AC9D00:B3ACD8:6B102210)" },
      { code: "codex.other", message: '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The gpt-6.2-sol model is not supported"}}' },
      { code: "agy.prompt_failed", message: "execution error: generating and executing: unknown model key MODEL_PLACEHOLDER_M532: model not found" },
      { code: "failed_to_start", message: "Error: Not logged in · Please run /login before using Qoder models" },
      { code: "failed_to_start", message: "Error: codex-cli is not installed" },
      { code: "runtime_not_available", message: 'Runtime "codex" is not available on this machine' },
      { code: "abnormal_exit", message: "Session ended unexpectedly (code 1)" },
      { code: "authentication_required", message: "Grok authentication failed; run `grok login` and retry" },
      { code: "claude.unauthorized", message: "Not logged in · Please run /login" },
      { code: "claude.usage_limit_exceeded", message: "You've hit your limit · resets 3pm (UTC)" },
      { code: "claude.rate_limited", message: "API Error: 429 rate limited" },
      { code: "grok.unauthorized", message: "Grok authentication failed; run `grok login` and retry" },
      { code: "devin.unauthorized", message: "Devin CLI authentication failed; run `devin auth login` and retry" },
      { code: "opencode.rate_limited", message: "HTTP 429 Too Many Requests" },
      { code: "novel_unclassified_error", message: "Unexpected fatal state" },
    ];
    for (const sample of actionableSamples) {
      expect(classifyBotErrorAlert({ scope: "runtime", ...sample }).disposition).toBe("actionable");
    }
    expect(lookupKnownBotErrorTitle("authentication_required")).toBe("Sign-in required");
    expect(formatBotErrorTitle("authentication_required")).toBe("Sign-in required");
    expect(formatBotErrorTitle("claude.usage_limit_exceeded")).toBe("Usage limit exceeded");
    expect(formatBotErrorTitle("claude.rate_limited")).toBe("Too many requests — try again soon");
    expect(formatBotErrorTitle("grok.unauthorized")).toBe("Sign-in required");
  });

  it("normalizes signatures across scopes and dynamic request IDs or reset times", () => {
    const spawnLogin = classifyBotErrorAlert({
      scope: "spawn",
      code: "failed_to_start",
      message: "Error: Not logged in · Please run /login before using Qoder models",
    });
    const runtimeLogin = classifyBotErrorAlert({
      scope: "runtime",
      code: "failed_to_start",
      message: "Error: Not logged in · Please run /login before using Qoder models",
    });
    expect(spawnLogin.signature).toBe(runtimeLogin.signature);

    const quotaA = classifyBotErrorAlert({
      scope: "runtime",
      code: "input_delivery_returned",
      message: "Input responsibility returned (unknown): You have exceeded your monthly quota (Request ID: 41ED:1C23D5:AC9D00:B3ACD8:6B102210)",
    });
    const quotaB = classifyBotErrorAlert({
      scope: "runtime",
      code: "input_delivery_returned",
      message: "Input responsibility returned (unknown): You have exceeded your monthly quota (Request ID: 5AB8:123557:73BFE:79C9C:6B113121)",
    });
    expect(quotaA.signature).toBe(quotaB.signature);

    const limitA = classifyBotErrorAlert({
      scope: "runtime",
      code: "codex.usage_limit_exceeded",
      message: "You hit your usage limit. Upgrade at https://example.test/a or try again at 9:38 PM.",
    });
    const limitB = classifyBotErrorAlert({
      scope: "runtime",
      code: "codex.usage_limit_exceeded",
      message: "You hit your usage limit. Upgrade at https:/[redacted-path] or try again at 11:15 PM.",
    });
    expect(limitA.signature).toBe(limitB.signature);

    expect(formatBotErrorFallbackContent(buildBotErrorEmbed({
      botId: "bot_1",
      code: "devin.quota_exhausted",
      message: "Your daily usage quota has been exhausted. Resets at 14:15 UTC.",
      occurredAt: "2026-12-22T10:00:00.000Z",
    }))).toBe("Usage limit exceeded: Your daily usage quota has been exhausted. Resets at 14:15 UTC.");
    const devinA = classifyBotErrorAlert({
      scope: "runtime",
      code: "devin.quota_exhausted",
      message: "Your daily usage quota has been exhausted. Resets at 14:15 UTC.",
    });
    const devinB = classifyBotErrorAlert({
      scope: "runtime",
      code: "devin.quota_exhausted",
      message: "Your daily usage quota has been exhausted. Resets at 18:00 UTC.",
    });
    expect(devinA.disposition).toBe("actionable");
    expect(devinA.signature).toBe(devinB.signature);
    expect(classifyBotErrorAlert({
      scope: "runtime",
      code: "devin.rate_limited",
      message: "Reached free model rate limit. Try again in 10 minutes.",
    }).disposition).toBe("actionable");
  });

  it("maps stall_timeout to a human title and classifies it as actionable despite timeout wording", () => {
    const message = "No response before timeout. Check your AI agent sign-in or network connection, then try again.";
    expect(formatBotErrorTitle("stall_timeout")).toBe("Response timed out");
    const embed = buildBotErrorEmbed({
      botId: "bot_stall",
      eventId: "ev_stall",
      scope: "runtime",
      code: "stall_timeout",
      message,
      model: "claude-sonnet-4-6",
      occurredAt: "2026-12-27T04:00:00.000Z",
    });
    expect(formatBotErrorFallbackContent(embed)).toBe(`Response timed out: ${message}`);
    expect(formatBotErrorFixPrompt(embed)).toContain("Code: stall_timeout");
    const first = classifyBotErrorAlert({ scope: "runtime", code: "stall_timeout", message });
    const repeat = classifyBotErrorAlert({ scope: "runtime", code: "stall_timeout", message });
    expect(first.disposition).toBe("actionable");
    expect(first.signature).toBe(repeat.signature);
  });

  it("exposes prototype-safe lookupKnownBotErrorTitle with vendor-prefix stripping", () => {
    expect(lookupKnownBotErrorTitle("codex.usage_limit_exceeded")).toBe("Usage limit exceeded");
    expect(lookupKnownBotErrorTitle("codex.unsupported_model")).toBe("Model not supported");
    expect(lookupKnownBotErrorTitle("AGY.PROMPT_FAILED")).toBe("Couldn't send message to AI");
    expect(lookupKnownBotErrorTitle("native_execution_failed")).toBe("Couldn't finish that step");
    expect(lookupKnownBotErrorTitle("reset_required")).toBe("Fresh chat required");
    expect(lookupKnownBotErrorTitle("toString")).toBeUndefined();
    expect(lookupKnownBotErrorTitle("constructor")).toBeUndefined();
    expect(lookupKnownBotErrorTitle("__proto__")).toBeUndefined();
    expect(lookupKnownBotErrorTitle("   ")).toBeUndefined();
  });

  it("classifies codex.unsupported_model as actionable with Model not supported title", () => {
    const message = "The 'o3-pro' model is not supported when using Codex with a ChatGPT account. Choose a supported model in Bot Settings.";
    expect(formatBotErrorTitle("codex.unsupported_model")).toBe("Model not supported");
    expect(classifyBotErrorAlert({
      scope: "runtime",
      code: "codex.unsupported_model",
      message,
    }).disposition).toBe("actionable");
    const embed = buildBotErrorEmbed({
      botId: "bot_codex",
      scope: "runtime",
      code: "codex.unsupported_model",
      message,
      model: "o3-pro",
      occurredAt: "2026-12-31T03:00:00.000Z",
    });
    expect(formatBotErrorFallbackContent(embed)).toBe(`Model not supported: ${message}`);
  });
});
