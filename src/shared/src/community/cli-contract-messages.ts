import type { BotMemoryUpdateAgentPayload } from "./bot-memory-update";
import type { AgentAttachmentRef } from "./cli-attachment-contract";
import type { DecisionCardAgentPayload } from "./decision-card";
import type { OwnerMessageAuthEmbed } from "../contracts/owner-auth-contract";

/** Cited message preview on a reply — seq + sender only, no body. */
export interface ReplyRef {
  /** Display form "#N" — matches `Message.seq` (string), NOT the numeric `Seq`. */
  seq: string;
  /** Sender global handle (`name#0042`), e.g. "@ana#0012". */
  sender: string;
}

export interface SendMessageContent {
  text: string;
  [extra: string]: unknown;
}

export interface MessageContent {
  pages?: import("./page").AlookPageEmbed[];
  /** Present on ordinary messages (and fallback rows without structured payloads). */
  text?: string;
  /** Structured decision card payload matching `--ask` with public `@handle` mentions (no internal user IDs). */
  question?: DecisionCardAgentPayload;
  /** Structured `bot_memory_updated` diff & timestamp (no internal `botId` or `eventId`). */
  memoryUpdate?: BotMemoryUpdateAgentPayload;
  /** Populated only on the read side (`inboxPull`, `send` response, `resolve`). */
  attachments?: AgentAttachmentRef[];
  /**
   * Present only on the read side, and only when this message replies to an
   * in-scope, non-deleted message. Lives inside `content` alongside
   * `text`/`question`/`memoryUpdate`/`attachments`. On the write side the reply
   * intent travels as the top-level `SendRequest.replyToSeq`, not here — the route
   * ignores any `content.replyTo` on input.
   */
  replyTo?: ReplyRef;
  /** Future: embeds, etc. — added without breaking `text`. */
  [extra: string]: unknown;
}

export type MessageSenderRelation = "owner" | "household_bot" | "owner_friend" | "bot_friend" | "stranger";

export interface Message {
  /** Per-channel sequence in display form, e.g. "#12". */
  seq: string;
  /** Path ref of the containing channel/DM. */
  channel: string;
  /** Sender global handle (`name#0042`), e.g. "@gustavo#4821". */
  sender: string;
  content: MessageContent;
  /** Read-side action guidance for the message's containing surface. */
  hint?: string;
  /** ISO-8601. */
  time: string;
  /** Sender relation relative to the bot's owner (verified by Daemon for owner/household_bot). */
  relation?: MessageSenderRelation;
  /** Internal daemon-stripped fields projected on capability-gated live inbox pulls. */
  _ownerAuth?: OwnerMessageAuthEmbed;
  _authorId?: string;
}

/* ------------------------------------------------------------------ */
/* Cursors & pagination                                                */
/* ------------------------------------------------------------------ */

/**
 * Per-channel read/ack waterline. `channel` is the path ref; `seq` is the
 * numeric high-water mark consumed.
 */
export interface Cursor {
  channel: string;
  channelId?: string;
  seq: number;
}

export interface Page<T> {
  items: T[];
  hasMore: boolean;
  /** Seq of the newest item in this page, for advancing a cursor. */
  latestSeq?: number;
}
