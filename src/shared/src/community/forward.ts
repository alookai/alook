import { z } from "zod";
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_MESSAGE_CONTENT_LENGTH } from "../constants/community";

export const ALOOK_FORWARD_EMBED_KIND = "forwarded_message" as const;
export const MAX_FORWARDED_MESSAGES = 10;
export const MAX_FORWARDED_ITEM_CONTENT_LENGTH = 4000;

export const ForwardedMessageAttachmentSummarySchema = z.strictObject({
  id: z.string().min(1).max(128),
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(128),
  size: z.number().int().nonnegative(),
  piiFiltered: z.literal(true).optional(),
});

export const ForwardedMessageItemSchema = z.strictObject({
  authorName: z.string().min(1).max(120),
  authorAvatar: z.string().max(512).optional(),
  authorAvatarVersion: z.number().int().nonnegative().optional(),
  authorId: z.string().min(1).max(128).optional(),
  authorIsBot: z.boolean().optional(),
  content: z.string().max(MAX_FORWARDED_ITEM_CONTENT_LENGTH),
  createdAt: z.iso.datetime(),
  attachments: z.array(ForwardedMessageAttachmentSummarySchema).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
});

export const ForwardedMessageEmbedSchema = z.strictObject({
  kind: z.literal(ALOOK_FORWARD_EMBED_KIND),
  sourceKind: z.enum(["channel", "thread", "dm", "group_dm"]),
  sourceLabel: z.string().min(1).max(160).optional(),
  sourceRef: z.string().min(1).max(256).optional(),
  items: z.array(ForwardedMessageItemSchema).min(1).max(MAX_FORWARDED_MESSAGES),
});

export const ForwardMessagesRequestSchema = z.strictObject({
  sourceChannelId: z.string().min(1).max(128),
  messageIds: z.array(z.string().min(1).max(128)).min(1).max(MAX_FORWARDED_MESSAGES),
  targetChannelId: z.string().min(1).max(128),
  comment: z.string().max(MAX_MESSAGE_CONTENT_LENGTH).optional(),
  nonce: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => !value.startsWith("srv:"), "Invalid nonce")
    .optional(),
});

export type ForwardedMessageAttachmentSummary = z.infer<typeof ForwardedMessageAttachmentSummarySchema>;
export type ForwardedMessageItem = z.infer<typeof ForwardedMessageItemSchema>;
export type ForwardedMessageEmbed = z.infer<typeof ForwardedMessageEmbedSchema>;
export type ForwardMessagesRequest = z.infer<typeof ForwardMessagesRequestSchema>;

export function extractForwardedMessageFromEmbeds(
  embeds: readonly unknown[] | undefined,
): { card?: ForwardedMessageEmbed; otherEmbeds: unknown[] } {
  let card: ForwardedMessageEmbed | undefined;
  const otherEmbeds: unknown[] = [];
  for (const entry of embeds ?? []) {
    if (!card) {
      const parsed = ForwardedMessageEmbedSchema.safeParse(entry);
      if (parsed.success) {
        card = parsed.data;
        continue;
      }
    }
    otherEmbeds.push(entry);
  }
  return { card, otherEmbeds };
}

export function formatForwardedMessagePreview(card: ForwardedMessageEmbed): string {
  if (card.items.length === 1) {
    const first = card.items[0]!;
    const snippet = first.content.replace(/\s+/gu, " ").trim();
    if (snippet) return `Forwarded: ${snippet}`;
    const attCount = first.attachments?.length ?? 0;
    if (attCount > 0) return attCount === 1 ? "Forwarded: 1 attachment" : `Forwarded: ${attCount} attachments`;
    return "Forwarded message";
  }
  return `Forwarded ${card.items.length} messages`;
}

export function formatForwardedMessageAgentText(
  card: ForwardedMessageEmbed,
  comment: string,
): string {
  const header = card.sourceLabel
    ? `[Forwarded from ${card.sourceLabel}]`
    : card.sourceKind === "dm"
      ? "[Forwarded from DM]"
      : card.sourceKind === "group_dm"
        ? "[Forwarded from Group Chat]"
        : "[Forwarded message]";
  const lines = card.items.map((item) => {
    const body = item.content.trim() || (item.attachments?.length ? `[${item.attachments.length} attachment(s)]` : "");
    return `> ${item.authorName}: ${body}`;
  });
  const block = [header, ...lines].join("\n");
  const trimmedComment = comment.trim();
  return trimmedComment ? `${trimmedComment}\n\n${block}` : block;
}
