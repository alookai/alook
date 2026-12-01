import type { Cursor, InboxPullResponse, Message } from "../server/contract.js";
import { toLocalISO } from "../util/localTime.js";

export const MAX_INLINE_UNREAD_MESSAGES = 20;
export const MAX_INLINE_UNREAD_BYTES = 32 * 1024;
export const JIT_INBOX_PULL_TIMEOUT_MS = 3_000;
export const IN_FLIGHT_ACK_WAIT_CAP_MS = 1_500;
export const BACKGROUND_ACK_RETRY_DELAYS_MS = [200, 500, 1_500] as const;

export type FormattedUnreadDelivery =
  | { kind: "empty" }
  | { kind: "fallback"; text: string; includeWakeFooter: true }
  | {
      kind: "inlined";
      text: string;
      includeWakeFooter: false;
      inlinedMessages: Message[];
      ackCursors: Cursor[];
      truncated: boolean;
    };

function parseSeqNumber(seq: string): number | null {
  const numeric = Number(seq.startsWith("#") ? seq.slice(1) : seq);
  return Number.isSafeInteger(numeric) && numeric >= 1 ? numeric : null;
}

export function buildAckCursorsForMessages(
  messages: ReadonlyArray<Message>,
  serverAckCursors?: InboxPullResponse["ackCursors"],
): Cursor[] {
  const channelIdByRef = new Map<string, string>();
  for (const cursor of serverAckCursors ?? []) {
    if (cursor.channel && cursor.channelId) {
      channelIdByRef.set(cursor.channel, cursor.channelId);
    }
  }
  const latest = new Map<string, Cursor>();
  for (const message of messages) {
    const seq = parseSeqNumber(message.seq);
    if (seq === null) continue;
    const existing = latest.get(message.channel);
    if (!existing || seq > existing.seq) {
      const channelId = channelIdByRef.get(message.channel);
      latest.set(message.channel, {
        channel: message.channel,
        ...(channelId ? { channelId } : {}),
        seq,
      });
    }
  }
  return [...latest.values()];
}

export function formatInlinedUnreadWakePrompt(
  pull: InboxPullResponse,
  options: {
    maxMessages?: number;
    maxBytes?: number;
    fallbackText?: string;
  } = {},
): FormattedUnreadDelivery {
  const maxMessages = options.maxMessages ?? MAX_INLINE_UNREAD_MESSAGES;
  const maxBytes = options.maxBytes ?? MAX_INLINE_UNREAD_BYTES;
  const fallbackText = options.fallbackText ?? "You have unread messages.";

  if (pull.messages.length === 0) {
    return { kind: "empty" };
  }

  const inlinedMessages: Message[] = [];
  const lines: string[] = [];
  let totalBytes = 0;

  for (const message of pull.messages) {
    if (inlinedMessages.length >= maxMessages) break;
    const localized: Message = {
      ...message,
      time: toLocalISO(message.time),
    };
    const serialized = JSON.stringify(localized);
    const lineBytes = Buffer.byteLength(serialized, "utf8") + (lines.length > 0 ? 1 : 0);
    if (totalBytes + lineBytes > maxBytes) break;
    totalBytes += lineBytes;
    inlinedMessages.push(message);
    lines.push(serialized);
  }

  if (inlinedMessages.length === 0) {
    return { kind: "fallback", text: fallbackText, includeWakeFooter: true };
  }

  const truncated = inlinedMessages.length < pull.messages.length || pull.hasMore;
  const count = inlinedMessages.length;
  const plural = count === 1 ? "message" : "messages";
  const header = truncated
    ? `You have ${count} new unread ${plural} (more unread messages remain; run \`$ALOOK_CLI inbox pull\` to read the rest):`
    : `You have ${count} new unread ${plural}:`;

  const sections = [header, lines.join("\n")];
  if (pull.markedCount > 0) {
    const markedWord = pull.markedCount === 1 ? "message" : "messages";
    const pronoun = pull.markedCount === 1 ? "it" : "them";
    sections.push(
      `You have ${pull.markedCount} marked ${markedWord}. Resolve ${pronoun} before going dark unless blocked.`,
    );
  }

  return {
    kind: "inlined",
    text: sections.join("\n\n"),
    includeWakeFooter: false,
    inlinedMessages,
    ackCursors: buildAckCursorsForMessages(inlinedMessages, pull.ackCursors),
    truncated,
  };
}
