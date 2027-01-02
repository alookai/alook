import { z } from "zod";
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_MESSAGE_CONTENT_LENGTH } from "../constants/community";
import { OwnerMessageAuthInputSchema } from "../contracts/owner-auth-envelope";
import { formatPlainMessagePreview } from "../lib/plain-message-preview";
import { formatRef, parseFullMessageRef, parseRef } from "./channel-ref";
import { isLocalRef } from "./local-clones-ref";
import { AlookPageEmbedSchema, type AlookPageEmbed } from "./page";

export const ALOOK_FORWARD_EMBED_KIND = "forwarded_message" as const;
export const MAX_FORWARDED_MESSAGES = 10;
export const MAX_FORWARDED_ITEM_CONTENT_LENGTH = 4000;
export const BOT_FORWARD_COMMENT_MAX_BYTES = 1024;
export const DM_FORWARD_FORBIDDEN_HINT =
  "1:1 DM messages cannot be forwarded outward by a bot; keep DM content inside the 1:1 DM "
  + "or summarize explicitly only if your owner authorized sharing.";

export interface ForwardRequest {
  agentId: string;
  target: string;
  messageRefs: string[];
  comment?: string;
  seenUpToSeq?: number;
  ack?: string;
  ackCursors?: Array<{ channel: string; channelId?: string; seq: number }>;
  nonce?: string;
}

export type ParsedForwardMessageRefsResult =
  | { ok: true; sourceChannelRef: string; seqs: number[] }
  | { ok: false; code: "invalid_refs" | "local_ref_forbidden" | "mixed_channels"; error: string };

export function parseForwardMessageRefs(
  messageRefs: readonly string[],
): ParsedForwardMessageRefsResult {
  if (messageRefs.length === 0) {
    return { ok: false, code: "invalid_refs", error: "at least one message ref is required" };
  }
  if (messageRefs.length > MAX_FORWARDED_MESSAGES) {
    return {
      ok: false,
      code: "invalid_refs",
      error: `at most ${MAX_FORWARDED_MESSAGES} messages can be forwarded at once`,
    };
  }
  let sourceChannelRef: string | null = null;
  let sourceChannelKey: string | null = null;
  const uniqueSeqs = new Set<number>();
  for (const rawRef of messageRefs) {
    const trimmed = rawRef.trim();
    if (!trimmed) {
      return { ok: false, code: "invalid_refs", error: "message ref must not be empty" };
    }
    if (isLocalRef(trimmed)) {
      return {
        ok: false,
        code: "local_ref_forbidden",
        error: "local refs (/.local/*) cannot be forwarded",
      };
    }
    const full = parseFullMessageRef(trimmed);
    if (!full) {
      return {
        ok: false,
        code: "invalid_refs",
        error: `invalid message ref "${trimmed}": expected a full msg_ref with #seq (e.g. /server#1234/general#42)`,
      };
    }
    const key = full.channelRef.toLowerCase();
    if (sourceChannelKey === null) {
      sourceChannelKey = key;
      sourceChannelRef = full.channelRef;
    } else if (key !== sourceChannelKey) {
      return {
        ok: false,
        code: "mixed_channels",
        error:
          "all forwarded messages must belong to the same source channel "
          + `(got ${sourceChannelRef} and ${full.channelRef})`,
      };
    }
    uniqueSeqs.add(full.seq);
  }
  return {
    ok: true,
    sourceChannelRef: sourceChannelRef!,
    seqs: [...uniqueSeqs].sort((a, b) => a - b),
  };
}

export type ParsedForwardTargetRefResult =
  | { ok: true; targetRef: string }
  | {
      ok: false;
      code: "invalid_target" | "local_ref_forbidden" | "target_has_seq";
      error: string;
      hint?: string;
    };

export function parseForwardTargetRef(rawTarget: string): ParsedForwardTargetRefResult {
  const trimmed = rawTarget.trim();
  if (!trimmed) {
    return { ok: false, code: "invalid_target", error: "target ref is required" };
  }
  if (isLocalRef(trimmed)) {
    return {
      ok: false,
      code: "local_ref_forbidden",
      error: "local refs (/.local/*) cannot be used as forward target",
    };
  }
  let parsed: ReturnType<typeof parseRef>;
  try {
    parsed = parseRef(trimmed);
  } catch {
    return { ok: false, code: "invalid_target", error: `invalid target ref "${trimmed}"` };
  }
  if (parsed.seq !== undefined) {
    const targetChannel = formatRef({
      server: parsed.server,
      channel: parsed.channel,
      ...(parsed.threadRootSeq !== undefined ? { threadRootSeq: parsed.threadRootSeq } : {}),
    });
    return {
      ok: false,
      code: "target_has_seq",
      error: `target must be a channel, thread, or DM ref without trailing #${parsed.seq}`,
      hint: `strip the trailing #${parsed.seq} from msg_ref: use --target "${targetChannel}"`,
    };
  }
  return { ok: true, targetRef: trimmed };
}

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
  pages: z.array(AlookPageEmbedSchema).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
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
  ownerMessageAuth: OwnerMessageAuthInputSchema.optional(),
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
    const snippet = formatPlainMessagePreview(first.content);
    if (snippet) return `Forwarded: ${snippet}`;
    const pageCount = first.pages?.length ?? 0;
    const attCount = first.attachments?.length ?? 0;
    if (pageCount > 0 && attCount === 0) {
      return pageCount === 1 ? `Forwarded: ${first.pages![0]!.title}` : `Forwarded: ${pageCount} pages`;
    }
    if (attCount > 0 && pageCount === 0) {
      return attCount === 1 ? "Forwarded: 1 attachment" : `Forwarded: ${attCount} attachments`;
    }
    if (attCount > 0 && pageCount > 0) {
      const attPart = attCount === 1 ? "1 attachment" : `${attCount} attachments`;
      const pagePart = pageCount === 1 ? "1 page" : `${pageCount} pages`;
      return `Forwarded: ${attPart}, ${pagePart}`;
    }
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
    const text = item.content.trim();
    if (text) return `> ${item.authorName}: ${text}`;
    const parts: string[] = [];
    if (item.pages?.length) {
      for (const page of item.pages) {
        const labels = {
          docs: "Doc", slides: "Slides", dashboard: "Dashboard", game: "Game", skill: "Skill",
        } as const;
        const label = labels[page.type as keyof typeof labels] ?? "Page";
        parts.push(`[${label}: ${page.title}]`);
      }
    }
    if (item.attachments?.length) {
      parts.push(`[${item.attachments.length} attachment(s)]`);
    }
    return `> ${item.authorName}: ${parts.join(" ")}`;
  });
  const block = [header, ...lines].join("\n");
  const trimmedComment = comment.trim();
  return trimmedComment ? `${trimmedComment}\n\n${block}` : block;
}

export function mergeForwardedPageEmbeds(
  directPages: readonly AlookPageEmbed[],
  card: ForwardedMessageEmbed | undefined,
): AlookPageEmbed[] {
  if (!card) return [...directPages];
  const byId = new Map(directPages.map((page) => [page.id, page]));
  for (const item of card.items) {
    for (const page of item.pages ?? []) {
      if (!byId.has(page.id)) byId.set(page.id, page);
    }
  }
  return [...byId.values()];
}
