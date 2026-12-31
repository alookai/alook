import { z } from "zod";

export const BOT_ERROR_EMBED_KIND = "bot_error" as const;
export const BOT_ERROR_EMBED_VERSION = 1 as const;
export const BOT_ERROR_CODE_MAX_LENGTH = 120;
export const BOT_ERROR_SCOPE_MAX_LENGTH = 64;
export const BOT_ERROR_MESSAGE_MAX_LENGTH = 500;
export const BOT_ERROR_MODEL_MAX_LENGTH = 160;
export const BOT_ERROR_FALLBACK_MAX_LENGTH = 300;

function truncateCodepoints(value: string, maxLength: number): string {
  const chars = [...value];
  if (chars.length <= maxLength) return value;
  if (maxLength <= 1) return chars.slice(0, maxLength).join("");
  return `${chars.slice(0, maxLength - 1).join("").trimEnd()}…`;
}

// Deliberately omits `title` so older clients' `MessageEmbedSchema` ignores this
// embed cleanly and falls back to rendering `message.content`.
export const BotErrorEmbedSchema = z.strictObject({
  kind: z.literal(BOT_ERROR_EMBED_KIND),
  version: z.literal(BOT_ERROR_EMBED_VERSION),
  botId: z.string().min(1),
  eventId: z.string().min(1).nullable(),
  scope: z.string().trim().min(1).max(BOT_ERROR_SCOPE_MAX_LENGTH).nullable(),
  code: z.string().trim().min(1).max(BOT_ERROR_CODE_MAX_LENGTH),
  message: z.string().trim().max(BOT_ERROR_MESSAGE_MAX_LENGTH),
  model: z.string().trim().min(1).max(BOT_ERROR_MODEL_MAX_LENGTH).nullable(),
  occurredAt: z.string().min(1),
});
export type BotErrorEmbed = z.infer<typeof BotErrorEmbedSchema>;

export interface BuildBotErrorEmbedInput {
  botId: string;
  eventId?: string | null;
  scope?: string | null;
  code?: string | null;
  message?: string | null;
  model?: string | null;
  occurredAt: string;
}

export function buildBotErrorEmbed(input: BuildBotErrorEmbedInput): BotErrorEmbed {
  const normalizedScope = input.scope?.trim()
    ? truncateCodepoints(input.scope.trim(), BOT_ERROR_SCOPE_MAX_LENGTH)
    : null;
  const rawCode = input.code?.trim() || normalizedScope || "error";
  const normalizedCode = truncateCodepoints(rawCode, BOT_ERROR_CODE_MAX_LENGTH);
  const normalizedMessage = truncateCodepoints(
    (input.message ?? "").trim(),
    BOT_ERROR_MESSAGE_MAX_LENGTH,
  );
  const normalizedModel = input.model?.trim()
    ? truncateCodepoints(input.model.trim(), BOT_ERROR_MODEL_MAX_LENGTH)
    : null;
  const normalizedEventId = input.eventId?.trim() ? input.eventId.trim() : null;

  return BotErrorEmbedSchema.parse({
    kind: BOT_ERROR_EMBED_KIND,
    version: BOT_ERROR_EMBED_VERSION,
    botId: input.botId.trim(),
    eventId: normalizedEventId,
    scope: normalizedScope,
    code: normalizedCode,
    message: normalizedMessage,
    model: normalizedModel,
    occurredAt: input.occurredAt,
  });
}

const KNOWN_BOT_ERROR_TITLES: ReadonlyMap<string, string> = new Map([
  ["abnormal_exit", "Session ended unexpectedly"],
  ["runtime_not_available", "AI agent unavailable"],
  ["incompatible_configuration", "Bot settings don't match this AI"],
  ["handshake_timeout", "Connection timed out"],
  ["stall_timeout", "Response timed out"],
  ["reset_required", "Fresh chat required"],
  ["provider_overloaded", "AI service is busy"],
  ["server_overloaded", "AI service is busy"],
  ["rate_limited", "Too many requests — try again soon"],
  ["quota_exhausted", "Usage limit exceeded"],
  ["model_not_found", "Model not found"],
  ["unsupported_model", "Model not supported"],
  ["usage_limit_exceeded", "Usage limit exceeded"],
  ["unauthorized", "Sign-in required"],
  ["authentication_required", "Sign-in required"],
  ["prompt_failed", "Couldn't send message to AI"],
  ["native_execution_failed", "Couldn't finish that step"],
  ["http_connection_failed", "Connection failed"],
  ["response_too_many_failed_attempts", "Too many failed attempts"],
  ["missing_outcome", "Incomplete response"],
  ["turn_completed_before_command_acceptance", "Reply ended unexpectedly"],
  ["duplicate_conflict", "Duplicate message skipped"],
  ["enospc", "Disk space full"],
  ["exit", "AI agent stopped unexpectedly"],
  ["failed_to_start", "Failed to start"],
  ["error", "Request failed"],
]);

export function lookupKnownBotErrorTitle(code: string): string | undefined {
  const lower = code.trim().toLowerCase();
  if (!lower) return undefined;
  const direct = KNOWN_BOT_ERROR_TITLES.get(lower);
  if (direct) return direct;
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx >= 0 && dotIdx < lower.length - 1) {
    return KNOWN_BOT_ERROR_TITLES.get(lower.slice(dotIdx + 1));
  }
  return undefined;
}

export function formatBotErrorTitle(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) return "Request failed";
  const mapped = lookupKnownBotErrorTitle(trimmed);
  if (mapped) return mapped;
  const lower = trimmed.toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  const tail = dotIdx >= 0 && dotIdx < lower.length - 1 ? lower.slice(dotIdx + 1) : lower;
  const words = tail.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (!words) return "Request failed";
  return `${words.slice(0, 1).toUpperCase()}${words.slice(1)}`;
}

export function formatBotErrorFallbackContent(
  embed: Pick<BotErrorEmbed, "code" | "scope" | "message">,
): string {
  const title = formatBotErrorTitle(embed.code.trim() || embed.scope?.trim() || "error");
  const singleLineMessage = embed.message.replace(/\s+/gu, " ").trim();
  const full = singleLineMessage ? `${title}: ${singleLineMessage}` : title;
  return truncateCodepoints(full, BOT_ERROR_FALLBACK_MAX_LENGTH);
}

export function formatBotErrorFixPrompt(
  embed: Pick<BotErrorEmbed, "scope" | "code" | "message" | "model" | "occurredAt">,
): string {
  const lines = [
    "My Alook bot encountered an error. Please diagnose the root cause and help me fix it.",
    "",
    `Code: ${embed.code}`,
  ];
  if (embed.scope) {
    lines.push(`Scope: ${embed.scope}`);
  }
  if (embed.model) {
    lines.push(`Model: ${embed.model}`);
  }
  lines.push(`Time: ${embed.occurredAt}`);
  if (embed.message) {
    lines.push(`Message: ${embed.message}`);
  }
  return lines.join("\n");
}

export function extractTypedEmbedFromEmbeds<T>(
  embeds: readonly unknown[] | undefined,
  kind: string,
  schema: { safeParse: (item: unknown) => { success: true; data: T } | { success: false } },
): { card: T | undefined; otherEmbeds: unknown[] } {
  if (!embeds || embeds.length === 0) {
    return { card: undefined, otherEmbeds: [] };
  }
  let card: T | undefined;
  const otherEmbeds: unknown[] = [];
  for (const item of embeds) {
    if (
      !card
      && item
      && typeof item === "object"
      && !Array.isArray(item)
      && (item as { kind?: unknown }).kind === kind
    ) {
      const parsed = schema.safeParse(item);
      if (parsed.success) {
        card = parsed.data;
        continue;
      }
    }
    otherEmbeds.push(item);
  }
  return { card, otherEmbeds };
}

export function extractBotErrorFromEmbeds(
  embeds: readonly unknown[] | undefined,
): { card: BotErrorEmbed | undefined; otherEmbeds: unknown[] } {
  return extractTypedEmbedFromEmbeds(embeds, BOT_ERROR_EMBED_KIND, BotErrorEmbedSchema);
}

export function botErrorActivityHref(botId: string): string {
  return `/c/me/bots?audit=${encodeURIComponent(botId)}`;
}

export function botErrorEditHref(botId: string): string {
  return `/c/me/bots?edit=${encodeURIComponent(botId)}`;
}

export type BotErrorAlertDisposition = "suppress" | "transient" | "actionable";

export interface BotErrorAlertClassification {
  disposition: BotErrorAlertDisposition;
  signature: string;
}

const SUPPRESSED_BOT_ERROR_CODES = new Set([
  "turn_completed_before_command_acceptance",
  "duplicate_conflict",
  "session_stopping",
  "session_closed",
  "runtime_exit",
]);

const ACTIONABLE_BOT_ERROR_CODES = new Set([
  "runtime_not_available",
  "incompatible_configuration",
  "authentication_required",
  "handshake_timeout",
  "stall_timeout",
  "reset_required",
  "abnormal_exit",
  "enospc",
  "codex.unauthorized",
  "codex.usage_limit_exceeded",
  "devin.quota_exhausted",
  "devin.rate_limited",
]);

const ACTIONABLE_BOT_ERROR_SUFFIXES = new Set([
  "unauthorized",
  "authentication_required",
  "usage_limit_exceeded",
  "quota_exhausted",
  "rate_limited",
  "unsupported_model",
]);

function isActionableBotErrorCode(code: string): boolean {
  if (ACTIONABLE_BOT_ERROR_CODES.has(code)) return true;
  const dotIdx = code.lastIndexOf(".");
  if (dotIdx >= 0 && dotIdx < code.length - 1) {
    return ACTIONABLE_BOT_ERROR_SUFFIXES.has(code.slice(dotIdx + 1));
  }
  return false;
}

const ACTIONABLE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\bnot logged in\b/i,
  /\bplease run \/login\b/i,
  /\boauth\b/i,
  /\bfailed to authenticate\b/i,
  /\bauthentication failed\b/i,
  /\bauthentication required\b/i,
  /\binvalid api key\b/i,
  /\bunauthorized\b/i,
  /\bhttp\s*(?:401|403)\b/i,
  /\binsufficient balance\b/i,
  /\bmonthly quota\b/i,
  /\busage limit\b/i,
  /\bquota exceeded\b/i,
  /\bhit your\b.*\blimit\b/i,
  /\bpurchase more credits\b/i,
  /\btop up\b/i,
  /\bmodel is not supported\b/i,
  /\bmodel access is disabled\b/i,
  /\bunknown model\b/i,
  /\bmodel_not_found\b/i,
  /\bmodel not found\b/i,
  /\bis not installed\b/i,
  /\benoent\b/i,
  /\benospc\b/i,
  /\bno rollout found\b/i,
];

const TRANSIENT_BOT_ERROR_CODES = new Set([
  "native_execution_failed",
  "codex.http_connection_failed",
  "codex.server_overloaded",
  "codex.response_too_many_failed_attempts",
  "agy.missing_outcome",
  "opencode.missing_outcome",
]);

const TRANSIENT_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\bhttp\s*(?:404|408|429|500|502|503|504)\b/i,
  /\bcode\s*(?:404|408|429|500|502|503|504)\b/i,
  /\bnot_found\b/i,
  /\brequested entity was not found\b/i,
  /\bno capacity available\b/i,
  /\bserver_overloaded\b/i,
  /\boverloaded\b/i,
  /\bunavailable\b/i,
  /\btimed out\b/i,
  /\btimeout\b/i,
  /\bfetch failed\b/i,
  /\beconnreset\b/i,
  /\beconnrefused\b/i,
  /\betimedout\b/i,
  /\bsocket hang up\b/i,
  /\baborterror\b/i,
  /\boperation was aborted\b/i,
  /\bantigravity cli native executor failed\b/i,
  /\bnative execution terminal could not be verified\b/i,
  /\bcould not report its version\b/i,
  /\bworkspace routing discovery\b/i,
  /(?:^|:\s*)internal error\b/i,
];

function normalizeSignatureMessage(message: string): string {
  return message
    .replace(/https?:\/{1,2}\S+/giu, "<url>")
    .replace(/request id:\s*[a-f0-9:-]+/giu, "request id:<id>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, "<uuid>")
    .replace(/\b[0-9a-f]{12,}\b/giu, "<hex>")
    .replace(/\btry again at\s+[^.,;)]+/giu, "try again at <time>")
    .replace(/\bresets\s+[^.,;)]+/giu, "resets <time>")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase()
    .slice(0, 96);
}

export function classifyBotErrorAlert(
  input: Pick<BotErrorEmbed, "code" | "scope" | "message">,
): BotErrorAlertClassification {
  const code = input.code.trim().toLowerCase();
  const message = input.message.trim();
  const normalizedMessage = normalizeSignatureMessage(message);
  const signature = normalizedMessage ? `${code}:${normalizedMessage}` : code;

  if (SUPPRESSED_BOT_ERROR_CODES.has(code)) {
    return { disposition: "suppress", signature };
  }
  if (
    isActionableBotErrorCode(code)
    || ACTIONABLE_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
  ) {
    return { disposition: "actionable", signature };
  }
  if (
    TRANSIENT_BOT_ERROR_CODES.has(code)
    || TRANSIENT_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
  ) {
    return { disposition: "transient", signature };
  }
  return { disposition: "actionable", signature };
}
