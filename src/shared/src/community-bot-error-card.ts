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

export function formatBotErrorFallbackContent(
  embed: Pick<BotErrorEmbed, "code" | "scope" | "message">,
): string {
  const label = embed.code.trim() || embed.scope?.trim() || "error";
  const singleLineMessage = embed.message.replace(/\s+/gu, " ").trim();
  const full = singleLineMessage ? `[${label}] ${singleLineMessage}` : `[${label}]`;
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

export function extractBotErrorFromEmbeds(
  embeds: readonly unknown[] | undefined,
): { card: BotErrorEmbed | undefined; otherEmbeds: unknown[] } {
  if (!embeds || embeds.length === 0) {
    return { card: undefined, otherEmbeds: [] };
  }
  let card: BotErrorEmbed | undefined;
  const otherEmbeds: unknown[] = [];
  for (const item of embeds) {
    if (
      !card
      && item
      && typeof item === "object"
      && !Array.isArray(item)
      && (item as { kind?: unknown }).kind === BOT_ERROR_EMBED_KIND
    ) {
      const parsed = BotErrorEmbedSchema.safeParse(item);
      if (parsed.success) {
        card = parsed.data;
        continue;
      }
    }
    otherEmbeds.push(item);
  }
  return { card, otherEmbeds };
}

export function botErrorActivityHref(botId: string): string {
  return `/c/me/bots?audit=${encodeURIComponent(botId)}`;
}
