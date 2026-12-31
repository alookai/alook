import {
  accumulateMaxSeq,
  createMaxSeqIndex,
  lookupMaxSeq,
  normalizeChannelKey,
  parsePositiveSeq,
} from "../credentials/inbox-ack-beacon-store.js";
import type { Cursor, InboxPullResponse, Message } from "../server/contract.js";
import { formatAgentMessage } from "../util/agent-message.js";

export const MAX_INLINE_UNREAD_MESSAGES = 20;
export const MAX_INLINE_UNREAD_BYTES = 32 * 1024;
export const JIT_INBOX_PULL_TIMEOUT_MS = 8_000;

function formattedUnreadMessageBytes(message: Message): number {
  return Buffer.byteLength(JSON.stringify(formatAgentMessage(message)), "utf8");
}

export function selectInlinedUnreadBatch<T>(
  entries: readonly T[],
  messages: readonly Message[],
  maxBytes: number,
  trailingNotice?: Message,
): {
  batch: T[];
  messages: Message[];
  oversizedSingle: boolean;
  trailingIncluded: boolean;
} {
  const batch: T[] = [];
  const selected: Message[] = [];
  let inlinedBytes = 0;
  let oversizedSingle = false;
  for (let i = 0; i < entries.length; i += 1) {
    const msg = messages[i]!;
    const lineBytes = formattedUnreadMessageBytes(msg) + (selected.length > 0 ? 1 : 0);
    if (inlinedBytes + lineBytes > maxBytes) {
      if (selected.length === 0) {
        oversizedSingle = true;
        batch.push(entries[i]!);
        selected.push(msg);
      }
      break;
    }
    batch.push(entries[i]!);
    selected.push(msg);
    inlinedBytes += lineBytes;
  }
  let trailingIncluded = false;
  if (trailingNotice && !oversizedSingle) {
    const noticeBytes = formattedUnreadMessageBytes(trailingNotice) + (selected.length > 0 ? 1 : 0);
    if (inlinedBytes + noticeBytes <= maxBytes || selected.length === 0) {
      selected.push(trailingNotice);
      trailingIncluded = true;
    }
  }
  return { batch, messages: selected, oversizedSingle, trailingIncluded };
}

export type FormattedUnreadDelivery =
  | { kind: "empty" }
  | { kind: "fallback"; text: string; includeWakeFooter: true }
  | {
      kind: "inlined";
      text: string;
      includeWakeFooter: false;
      inlinedMessages: Message[];
      ackCursors: Cursor[];
      unackedCursors: Cursor[];
      ackBeaconId?: string;
      truncated: boolean;
    };

export function buildAckCursorsForMessages(
  messages: ReadonlyArray<Message>,
  serverAckCursors?: InboxPullResponse["ackCursors"],
): Cursor[] {
  const channelIdByRef = new Map<string, string>();
  for (const cursor of serverAckCursors ?? []) {
    if (cursor.channel && cursor.channelId) {
      channelIdByRef.set(normalizeChannelKey(cursor.channel), cursor.channelId);
    }
  }
  const latest = new Map<string, Cursor>();
  for (const message of messages) {
    if (!message.channel?.trim()) continue;
    const seq = parsePositiveSeq(message.seq);
    if (seq === null) continue;
    const key = normalizeChannelKey(message.channel);
    const existing = latest.get(key);
    if (!existing || seq > existing.seq) {
      const channelId = channelIdByRef.get(key);
      latest.set(key, {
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
    alreadyAckedCursors?: ReadonlyArray<Cursor>;
    issueAckBeacon?: (ackCursors: Cursor[]) => string;
  } = {},
): FormattedUnreadDelivery {
  const maxMessages = options.maxMessages ?? MAX_INLINE_UNREAD_MESSAGES;
  const maxBytes = options.maxBytes ?? MAX_INLINE_UNREAD_BYTES;
  const fallbackText = options.fallbackText ?? "You have unread messages.";

  if (pull.messages.length === 0) {
    if (pull.hasMore) {
      return { kind: "fallback", text: fallbackText, includeWakeFooter: true };
    }
    return { kind: "empty" };
  }

  const channelIdByRef = new Map<string, string>();
  for (const cursor of pull.ackCursors ?? []) {
    if (cursor.channel && cursor.channelId) {
      channelIdByRef.set(normalizeChannelKey(cursor.channel), cursor.channelId);
    }
  }
  const ackedIndex = createMaxSeqIndex();
  if (options.alreadyAckedCursors && options.alreadyAckedCursors.length > 0) {
    accumulateMaxSeq(ackedIndex, options.alreadyAckedCursors);
  }
  const hasAckedCursors = ackedIndex.byChannelAll.size > 0 || ackedIndex.byChannelId.size > 0;
  const isMessageAlreadyAcked = (message: Message): boolean => {
    if (!hasAckedCursors || !message.channel?.trim()) return false;
    const seq = parsePositiveSeq(message.seq);
    if (seq === null) return false;
    const key = normalizeChannelKey(message.channel);
    return lookupMaxSeq(ackedIndex, key, channelIdByRef.get(key)) >= seq;
  };

  const inlinedMessages: Message[] = [];
  const lines: string[] = [];
  let totalBytes = 0;

  for (const message of pull.messages) {
    if (inlinedMessages.length >= maxMessages) break;
    const serialized = JSON.stringify(formatAgentMessage(message));
    const lineBytes = Buffer.byteLength(serialized, "utf8") + (lines.length > 0 ? 1 : 0);
    // Never drop a message the server already acknowledged (covers tiny server/client formatting deltas
    // and rolling deploys against servers that honor ackPulled without maxBytes).
    if (totalBytes + lineBytes > maxBytes && !isMessageAlreadyAcked(message)) break;
    totalBytes += lineBytes;
    inlinedMessages.push(message);
    lines.push(serialized);
  }

  if (inlinedMessages.length === 0) {
    return { kind: "fallback", text: fallbackText, includeWakeFooter: true };
  }

  const ackCursors = buildAckCursorsForMessages(inlinedMessages, pull.ackCursors);
  const unackedCursors = hasAckedCursors
    ? ackCursors.filter(
        (cursor) => lookupMaxSeq(ackedIndex, normalizeChannelKey(cursor.channel), cursor.channelId) < cursor.seq,
      )
    : ackCursors;
  const ackBeaconId = unackedCursors.length > 0 && options.issueAckBeacon
    ? options.issueAckBeacon(unackedCursors)
    : undefined;
  const truncated = inlinedMessages.length < pull.messages.length || pull.hasMore;
  const count = inlinedMessages.length;
  const plural = count === 1 ? "message" : "messages";
  const beaconTag = ackBeaconId ? ` [ack:${ackBeaconId}]` : "";
  const header = truncated
    ? `You have ${count} new unread ${plural}${beaconTag} (more unread remain):`
    : `You have ${count} new unread ${plural}${beaconTag}:`;

  const priorityDirective =
    "If any unread message addresses you, pause your current work immediately to reply and help first, then resume.";
  const sections = [header, lines.join("\n")];
  if (ackBeaconId) {
    sections.push(
      truncated
        ? `${priorityDirective} More unread remain. Run \`inbox pull --ack ${ackBeaconId}\` to ack and fetch the rest.`
        : `If any unread message addresses you, pause your current work immediately to reply (passing \`--ack ${ackBeaconId}\` on \`message send\`) and help first, then resume. Otherwise run \`inbox pull --ack ${ackBeaconId}\`.`,
    );
  } else if (truncated) {
    sections.push(`${priorityDirective} More unread remain. Run \`inbox pull\` to read the rest.`);
  } else {
    sections.push(
      `${priorityDirective} Otherwise stay silent or continue your work (already marked read, no ack needed).`,
    );
  }

  if (pull.markedCount > 0) {
    const markedWord = pull.markedCount === 1 ? "message" : "messages";
    const pronoun = pull.markedCount === 1 ? "it" : "them";
    sections.push(
      `You have ${pull.markedCount} marked ${markedWord}. Resolve ${pronoun} before going dark unless on hold.`,
    );
  }

  return {
    kind: "inlined",
    text: sections.join("\n\n"),
    includeWakeFooter: false,
    inlinedMessages,
    ackCursors,
    unackedCursors,
    ...(ackBeaconId ? { ackBeaconId } : {}),
    truncated,
  };
}

export function formatLocalUnreadPrompt(
  messages: readonly Message[],
  hasMore: boolean,
  ackBeaconId: string | null,
  options: { maxBytes?: number } = {},
): string {
  const fallbackText = ackBeaconId
    ? `You have unread messages [ack:${ackBeaconId}]. Run \`inbox pull --ack ${ackBeaconId}\` to read them.`
    : "You have unread messages. Run `inbox pull` to read them.";
  const formatted = formatInlinedUnreadWakePrompt(
    { messages: [...messages], hasMore, markedCount: 0 },
    {
      maxBytes: options.maxBytes ?? MAX_INLINE_UNREAD_BYTES,
      fallbackText,
      ...(ackBeaconId ? { issueAckBeacon: () => ackBeaconId } : {}),
    },
  );
  return formatted.kind === "empty" ? "" : formatted.text;
}
