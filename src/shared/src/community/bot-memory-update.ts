import { z } from "zod";
import { extractTypedEmbedFromEmbeds } from "./bot-error-card";

export const BOT_MEMORY_UPDATE_EMBED_KIND = "bot_memory_updated" as const;
export const BOT_MEMORY_UPDATE_EMBED_VERSION = 1 as const;
export const BOT_MEMORY_UPDATE_MAX_BYTES = 32 * 1024;
export const BOT_MEMORY_EXPERIENCE_PATH_MAX_LENGTH = 160;
export const BOT_MEMORY_SECTION_MAX_LENGTH = 80;
export const BOT_MEMORY_LINE_MAX_LENGTH = 2000;
export const BOT_MEMORY_EMIT_LINE_MAX_LENGTH = 300;
export const BOT_MEMORY_MAX_SECTIONS = 32;
export const BOT_MEMORY_MAX_LINES_PER_SECTION = 200;
export const BOT_MEMORY_MAX_EXPERIENCES = 64;

export const BotMemoryExperienceChangeSchema = z.strictObject({
  path: z.string().trim().min(1).max(BOT_MEMORY_EXPERIENCE_PATH_MAX_LENGTH),
  op: z.enum(["added", "modified", "deleted"]),
});
export type BotMemoryExperienceChange = z.infer<typeof BotMemoryExperienceChangeSchema>;

export const BotMemoryLineChangeSchema = z.strictObject({
  op: z.enum(["added", "removed"]),
  text: z.string().min(1).max(BOT_MEMORY_LINE_MAX_LENGTH),
});
export type BotMemoryLineChange = z.infer<typeof BotMemoryLineChangeSchema>;

export const BotMemorySectionChangeSchema = z.strictObject({
  section: z.string().trim().min(1).max(BOT_MEMORY_SECTION_MAX_LENGTH),
  changes: z.array(BotMemoryLineChangeSchema).min(1).max(BOT_MEMORY_MAX_LINES_PER_SECTION),
});
export type BotMemorySectionChange = z.infer<typeof BotMemorySectionChangeSchema>;

const BotMemoryUpdateFieldsShape = {
  memoryChanged: z.boolean(),
  addedLines: z.number().int().min(0),
  removedLines: z.number().int().min(0),
  piiFiltered: z.boolean().optional(),
  truncated: z.boolean().optional(),
  sections: z.array(BotMemorySectionChangeSchema).max(BOT_MEMORY_MAX_SECTIONS).optional(),
  experiences: z.array(BotMemoryExperienceChangeSchema).max(BOT_MEMORY_MAX_EXPERIENCES).optional(),
};

const fitsMemoryByteBudget = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength <= BOT_MEMORY_UPDATE_MAX_BYTES;

export const BotMemoryUpdatePayloadSchema = z.strictObject(BotMemoryUpdateFieldsShape).refine(
  fitsMemoryByteBudget,
  { message: `memory_updated payload exceeds ${BOT_MEMORY_UPDATE_MAX_BYTES} bytes` },
);
export type BotMemoryUpdatePayload = z.infer<typeof BotMemoryUpdatePayloadSchema>;

// Deliberately omits `title` so older clients' `MessageEmbedSchema` ignores this
// embed cleanly and falls back to rendering `message.content`.
export const BotMemoryUpdateEmbedSchema = z.strictObject({
  kind: z.literal(BOT_MEMORY_UPDATE_EMBED_KIND),
  version: z.literal(BOT_MEMORY_UPDATE_EMBED_VERSION),
  botId: z.string().min(1),
  eventId: z.string().min(1).nullable(),
  occurredAt: z.string().min(1),
  ...BotMemoryUpdateFieldsShape,
}).refine(
  ({ kind: _k, version: _v, botId: _b, eventId: _e, occurredAt: _o, ...payload }) =>
    fitsMemoryByteBudget(payload),
  { message: `memory_updated payload exceeds ${BOT_MEMORY_UPDATE_MAX_BYTES} bytes` },
);
export type BotMemoryUpdateEmbed = z.infer<typeof BotMemoryUpdateEmbedSchema>;

export interface BuildBotMemoryUpdateEmbedInput extends BotMemoryUpdatePayload {
  botId: string;
  eventId?: string | null;
  occurredAt: string;
}

export function truncateBotMemoryLine(
  text: string,
  maxLength = BOT_MEMORY_EMIT_LINE_MAX_LENGTH,
): string {
  if (text.length <= maxLength) return text;
  let end = Math.max(0, maxLength - 1);
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
}

export function buildBotMemoryUpdateEmbed(
  input: BuildBotMemoryUpdateEmbedInput,
): BotMemoryUpdateEmbed {
  const { botId, eventId, occurredAt, sections, ...payload } = input;
  return BotMemoryUpdateEmbedSchema.parse({
    kind: BOT_MEMORY_UPDATE_EMBED_KIND,
    version: BOT_MEMORY_UPDATE_EMBED_VERSION,
    botId: botId.trim(),
    eventId: eventId?.trim() || null,
    occurredAt,
    ...payload,
    ...(sections !== undefined
      ? {
          sections: sections.map((section) => ({
            ...section,
            changes: section.changes.map((change) => ({
              ...change,
              text: truncateBotMemoryLine(change.text),
            })),
          })),
        }
      : {}),
  });
}

export function formatBotMemoryUpdateCounts(
  embed: Pick<BotMemoryUpdatePayload, "memoryChanged" | "addedLines" | "removedLines" | "experiences">,
): string {
  const parts: string[] = [];
  if (embed.memoryChanged) {
    const totalLines = embed.addedLines + embed.removedLines;
    if (totalLines > 0) {
      parts.push(`${totalLines} ${totalLines === 1 ? "line" : "lines"}`);
    }
  }
  const expCount = embed.experiences?.length ?? 0;
  if (expCount > 0) {
    parts.push(`${expCount} ${expCount === 1 ? "note" : "notes"}`);
  }
  return parts.join(", ");
}

export function formatBotMemoryUpdateFallbackContent(
  embed: Pick<BotMemoryUpdatePayload, "memoryChanged" | "addedLines" | "removedLines" | "experiences" | "piiFiltered">,
): string {
  const counts = formatBotMemoryUpdateCounts(embed);
  if (embed.piiFiltered) {
    return counts ? `Updated memory (${counts}, hidden by privacy filter)` : "Updated memory (hidden by privacy filter)";
  }
  return counts ? `Updated memory (${counts})` : "Updated memory";
}

export type BotMemoryUpdateAgentPayload = BotMemoryUpdatePayload & {
  occurredAt: string;
};

export function toBotMemoryUpdateAgentPayload(
  embed: BotMemoryUpdateEmbed,
): BotMemoryUpdateAgentPayload {
  return {
    occurredAt: embed.occurredAt,
    memoryChanged: embed.memoryChanged,
    addedLines: embed.addedLines,
    removedLines: embed.removedLines,
    ...(embed.piiFiltered ? { piiFiltered: true } : {}),
    ...(embed.truncated ? { truncated: true } : {}),
    ...(!embed.piiFiltered && embed.sections ? { sections: embed.sections } : {}),
    ...(embed.experiences ? { experiences: embed.experiences } : {}),
  };
}

export function extractBotMemoryUpdateFromEmbeds(
  embeds: readonly unknown[] | undefined,
): { card: BotMemoryUpdateEmbed | undefined; otherEmbeds: unknown[] } {
  return extractTypedEmbedFromEmbeds(embeds, BOT_MEMORY_UPDATE_EMBED_KIND, BotMemoryUpdateEmbedSchema);
}
