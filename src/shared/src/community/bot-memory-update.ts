import { z } from "zod";

export const BOT_MEMORY_UPDATE_EMBED_KIND = "bot_memory_updated" as const;
export const BOT_MEMORY_UPDATE_EMBED_VERSION = 1 as const;
export const BOT_MEMORY_UPDATE_MAX_BYTES = 32 * 1024;
export const BOT_MEMORY_EXPERIENCE_PATH_MAX_LENGTH = 160;
export const BOT_MEMORY_SECTION_MAX_LENGTH = 80;
export const BOT_MEMORY_LINE_MAX_LENGTH = 2000;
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

export const BotMemoryUpdatePayloadSchema = z.strictObject(BotMemoryUpdateFieldsShape).refine(
  (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= BOT_MEMORY_UPDATE_MAX_BYTES,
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
});
export type BotMemoryUpdateEmbed = z.infer<typeof BotMemoryUpdateEmbedSchema>;

export interface BuildBotMemoryUpdateEmbedInput extends BotMemoryUpdatePayload {
  botId: string;
  eventId?: string | null;
  occurredAt: string;
}

export function buildBotMemoryUpdateEmbed(
  input: BuildBotMemoryUpdateEmbedInput,
): BotMemoryUpdateEmbed {
  const { botId, eventId, occurredAt, ...payload } = input;
  const validatedPayload = BotMemoryUpdatePayloadSchema.parse(payload);
  return BotMemoryUpdateEmbedSchema.parse({
    kind: BOT_MEMORY_UPDATE_EMBED_KIND,
    version: BOT_MEMORY_UPDATE_EMBED_VERSION,
    botId: botId.trim(),
    eventId: eventId?.trim() ? eventId.trim() : null,
    occurredAt,
    ...validatedPayload,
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
    } else {
      parts.push("memory.md");
    }
  }
  const expCount = embed.experiences?.length ?? 0;
  if (expCount > 0) {
    parts.push(`${expCount} ${expCount === 1 ? "experience" : "experiences"}`);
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

export function extractBotMemoryUpdateFromEmbeds(
  embeds: readonly unknown[] | undefined,
): { card: BotMemoryUpdateEmbed | undefined; otherEmbeds: unknown[] } {
  if (!embeds || embeds.length === 0) {
    return { card: undefined, otherEmbeds: [] };
  }
  let card: BotMemoryUpdateEmbed | undefined;
  const otherEmbeds: unknown[] = [];
  for (const item of embeds) {
    if (
      !card
      && item
      && typeof item === "object"
      && !Array.isArray(item)
      && (item as { kind?: unknown }).kind === BOT_MEMORY_UPDATE_EMBED_KIND
    ) {
      const parsed = BotMemoryUpdateEmbedSchema.safeParse(item);
      if (parsed.success) {
        card = parsed.data;
        continue;
      }
    }
    otherEmbeds.push(item);
  }
  return { card, otherEmbeds };
}
