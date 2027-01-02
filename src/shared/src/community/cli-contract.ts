import type { BotAuditEvent, HostBotAuditEventWireFrame, SessionErrorFrame } from "../schemas";
import { MachineRefreshCommandSchema } from "../contracts/machine-refresh-contract";
import { RemoteClonesHostCommandSchema, type RemoteClonesHostCommand } from "../contracts/remote-clones-contract";
export * from "../contracts/remote-clones-contract";
export * from "../contracts/machine-update-contract";
import { MachineUpdateRuntimeCommandSchema, type MachineUpdateRuntimeCommand, type RuntimeInstallMethod, type RuntimeUpdateCapability } from "../contracts/runtime-update-contract";
export * from "../contracts/runtime-update-contract";
import { PiiCommandSchema, type PiiCommand, type PiiResultFrame } from "../contracts/pii-contract";
import {
  LocalTriggerCommandSchema, type LocalTriggerCommand, type LocalTriggerResultFrame,
} from "../contracts/local-trigger-contract";
import { MachineAccountsManageCommandSchema, type MachineAccountsManageCommand, type MachineAccountsResultFrame } from "../contracts/machine-accounts-contract";
export * from "../contracts/machine-accounts-contract";
import type { OwnerSecurityBlockFrame } from "../contracts/owner-security-blocks";
export * from "../contracts/owner-security-blocks";
import { UntrustedRuntimeConfigSchema } from "./runtime-config-schema";
import {
  AgentWakeCommandSchema,
  LocalWakesArraySchema,
  MAX_LOCAL_WAKE_FRAMES,
  UnreadNoticeSchema,
} from "./local-wakes";
export {
  AgentWakeCommandSchema,
  LocalWakesArraySchema,
  MAX_LOCAL_WAKE_FRAMES,
  UnreadNoticeSchema,
};
import { EmailApproveSendCommandSchema, EmailConnectCommandSchema, type EmailApproveSendResultFrame, type EmailConnectResultFrame } from "../contracts/email-trigger-contract";
import { ImConfigSyncCommandSchema, ImQrStartCommandSchema, type ExternalSendRequest, type ImCommand, type ImStatusFrame } from "../contracts/im-contract";
import {
  OwnerAuthEnvelopeSchema, OwnerRevocationListHostCommandSchema,
  type MachineBotReadyFields, type OwnerAuthEnvelope, type OwnerRevocationListHostCommand,
} from "../contracts/owner-auth-envelope";
export * from "../contracts/im-contract";
import type { BotFeedbackInput } from "./feedback";
import type { ForwardRequest } from "./forward";
import type { ExternalReplySendResponse, MailServerApi } from "./cli-mail-contract";
export type { ExternalReplySendResponse, MailAccountsResponse, MailDraftCreateRequest, MailSendRequest, MailServerApi } from "./cli-mail-contract";
import { BotInitialMemorySchema } from "./bot-initial-memory";
import type { DecisionCardInput } from "./decision-card";
import type { PlatformMachineRequest, PlatformBotRequest, PlatformServerRequest, PlatformTriggerRequest } from "./platform";
import type {
  AlookDocPageResult, AlookDocUpdate, AlookPageEmbed, AlookPageType, PageKvServerApi,
} from "./page";
import type { ScheduleCreateRequest, ScheduleEvent, ScheduleListResponse, ScheduleUpdateRequest } from "./schedule";
/**
 * Server API contract — shared agent ⇄ server boundary re-exported by
 * `src/daemon/src/server/contract.ts`.
 *
 * Domain model (Alook is Discord-like):
 *   User ──< Agent ──< (participates in) Server/workspace ──< Channel ──< Message
 *   - one User owns many Agents;
 *   - one Agent participates in many Servers (workspaces);
 *   - one Server has many Channels (+ DMs + threads);
 *   => because an agent spans multiple servers, **every Target carries a
 *      `server` reference** (a bare `#channel` would be ambiguous across servers).
 *
 * IDs are **nanoid** strings (not UUIDs).
 */
import { z } from "zod";
import type { RuntimeConfig, RuntimeReasoningCatalog } from "../runtime-config";
import { type ChannelType } from "../lib/community-roles";
import {
  isDmRef,
  type ChannelRef,
  type Seq,
} from "./channel-ref";
export {
  formatCanonicalMessageRef,
  formatCanonicalRef,
  formatRef,
  isDmRef,
  parseFullMessageRef,
  parseRef,
  parseSeq,
  type CanonicalRefScope,
  type ChannelRef,
  type ParsedRef,
  type Seq,
} from "./channel-ref";
import type {
  CategoryCreateResult, CategoryRef, ChannelCreateResult, ChannelRenameResult,
  CreateCategoryRequest, CreateChannelRequest, LeaveChannelResult, LeaveServerResult,
} from "./cli-space-contract";
export type {
  CategoryCreateResult, CategoryRef, ChannelCreateResult, ChannelRenameResult,
  CreateCategoryRequest, CreateChannelRequest, LeaveChannelResult, LeaveServerResult,
} from "./cli-space-contract";
import { DiagnosticCollectCommandSchema, type DiagnosticCollectCommand } from "../contracts/diagnostics-contract";
import { RuntimeModelDiscoveryCommandSchema, type RuntimeModelDiscoveryCommand, type RuntimeModelDiscoveryError } from "../models/runtime-models-contract";
export { RUNTIME_MODEL_DISCOVERY_CAPABILITY } from "../models/runtime-models-contract";
import type { DailyUsageSnapshot, HostMachineTelemetry, ProviderQuotaSnapshot } from "../models/provider-telemetry";

/* ------------------------------------------------------------------ */
/* Identifiers                                                         */
/* ------------------------------------------------------------------ */

/** All ids are nanoid strings. Aliased for intent at call sites. */
export type Id = string;
export type UserId = Id;
export type AgentId = Id;
export type ServerId = Id;
export type ChannelId = Id;
export type MessageId = Id;

export const AGENT_EVENT_PROMPT_MAX_LENGTH = 32_768;

/* ------------------------------------------------------------------ */
/* Entity hierarchy                                                    */
/* ------------------------------------------------------------------ */

export interface User {
  id: UserId;
  name: string;
}

export interface Agent {
  id: AgentId;
  name: string;
  /** The User that owns this agent. */
  userId: UserId;
}

/** A server == a workspace. An agent participates in many of these. */
export interface Server {
  handle: string;
}

export type ChannelKind = "channel" | "dm";

export interface Channel {
  id: ChannelId;
  /** The server this channel belongs to — always present. */
  serverId: ServerId;
  name: string;
  kind: ChannelKind;
  visibility?: "public" | "private";
  description?: string;
}

export type SenderType = "human" | "agent" | "system";

export interface Sender {
  id: Id;
  type: SenderType;
  name: string;
  /** Optional title/role text. */
  description?: string;
}

/* ------------------------------------------------------------------ */
/* Target — path-style, server-scoped addressing                      */
/* ------------------------------------------------------------------ */

import { DM_SERVER, GROUP_SERVER } from "./ref-constants";
export {
  DM_SERVER, GROUP_SERVER, LOCAL_CLONES_CHANNEL, LOCAL_CLONES_REF,
  LOCAL_SERVER, RESERVED_SERVER_NAMES, isReservedServerName,
} from "./ref-constants";

/**
 * A path-style channel/target ref string — the ONE addressing grammar exposed
 * to the agent. Plain and direct:
 *
 *     /<server>/<channel>            a channel
 *     /<server>/<channel>#N          the N-th message (seq) in that channel
 *     /<server>/<channel>/#N         the thread rooted at message #N
 *     /.dm/<peer>                    a DM (DM is the standalone `.dm` server);
 *                                    <peer> is the peer's global handle
 *                                    (`name#0042`, e.g. `/.dm/gusye#1231`),
 *                                    NOT a raw user id — see `parseRef`'s
 *                                    `.dm`-specific branch below.
 *     /.dm/<peer>#N , /.dm/<peer>/#N a DM message / DM thread
 *
 * A message is located by **channel + seq** (`<channelRef>#N`) — there is no id.
 *
 * `<server>`/`<channel>` are server/channel display *names*, guaranteed free
 * of whitespace, `/`, and `#` (normalized via `slugify()` at creation/rename
 * time), so each segment is always a single, unambiguous token.
 *
 * On agent surfaces, segments are NAMES (or `#seq`) — raw ids are rejected.
 * The `/c` UI's `resolveChannelRefBase` still accepts ids for pill
 * navigation, since the wire type is a single string shared by both
 * surfaces; the split is enforced by the resolver, not the type. To descend
 * into a thread or forum post, use the canonical `<server>/<channel>/#N`
 * grammar; the underlying row's id is never a valid ref for agents.
 */
/**
 * Structured form of a target, kept for internal routing/resolution. The wire/
 * agent-facing form is the `ChannelRef` path string above; `parseRef`/`formatRef`
 * convert between them.
 */
export type Target =
  | { server: ServerId; kind: "channel"; channel: ChannelId | string }
  | { server: typeof DM_SERVER; kind: "dm"; peer: AgentId | UserId | string /** global handle (`name#0042`) on the wire; resolved server-side to a real id */ }
  | { server: typeof GROUP_SERVER; kind: "group_dm"; groupId: ChannelId }
  | {
    server: ServerId | typeof DM_SERVER | typeof GROUP_SERVER;
    kind: "thread";
    /** The parent channel (or DM peer / group id) the thread hangs under. */
    parentChannel: ChannelId | string;
    /** Seq of the root message the thread is rooted at. */
    rootSeq: Seq;
  };

/* ------------------------------------------------------------------ */
/* Message                                                             */
/* ------------------------------------------------------------------ */

/**
 * The flat, agent-facing message. This is exactly what the agent sees (one JSON
 * object per line, JSONL). Deliberately minimal:
 *   - `seq`     — "#N", the per-channel sequence (locate via channel + seq).
 *   - `channel` — the path ref, e.g. "/demo-workspace#1234/general" or "/.dm/gustavo#4821".
 *   - `sender`  — "@handle" (`name#0042`, no id, no human/agent/system type).
 *   - `content` — `{ text }` today; an object (not a bare string) so future
 *                 content kinds (attachments, embeds, …) can be added without
 *                 breaking the shape.
 *   - `hint`    — optional action guidance when the containing surface needs a
 *                 different write target, such as moving from a forum title
 *                 message into its discussion thread.
 *   - `time`    — ISO-8601 timestamp.
 * No `id`, no `type`.
 */
import type {
  AgentAttachmentDownloadResult,
  AgentAttachmentRef,
  AgentAttachmentUploadResult,
  AttachmentUploadRequest,
  FileHandle,
} from "./cli-attachment-contract";
export type {
  AgentAttachmentDownloadResult,
  AgentAttachmentRef,
  AgentAttachmentUploadResult,
  AttachmentUploadRequest,
  FileHandle,
};

export type {
  Cursor,
  Message,
  MessageContent,
  Page,
  ReplyRef,
  SendMessageContent,
} from "./cli-contract-messages";
import type { Cursor, Message, Page, SendMessageContent } from "./cli-contract-messages";

/* ------------------------------------------------------------------ */
/* Inbox projection                                                    */
/* ------------------------------------------------------------------ */

export type InboxFlag = "dm" | "thread" | "mention" | "task";

/** One per channel with pending unread, summarizing the unread without bodies. */
export interface InboxRow {
  channel: ChannelRef;
  pendingCount: number;
  firstPendingSeq?: Seq;
  latestSeq?: Seq;
  latestSender?: string;
  flags: InboxFlag[];
}

export interface InboxSnapshot {
  rows: InboxRow[];
  /** rows.length. */
  pendingChannels: number;
  /** Sum of pendingCount across rows. */
  pendingMessages: number;
}

/* ------------------------------------------------------------------ */
/* Request / response shapes                                           */
/* ------------------------------------------------------------------ */

export interface InboxPullRequest {
  agentId: AgentId;
  /** Optional: limit how many full messages to drain (inbox notice is unbounded). */
  max?: number;
  /** Optional: UTF-8 byte budget for returned messages; server trims before `ackPulled`. */
  maxBytes?: number;
  /** Optional 4-char daemon delivery beacon id; stripped & expanded by local proxy into `ackCursors`. */
  ack?: string;
  /** Optional pre-pull cursors to acknowledge before querying net-new unread messages. */
  ackCursors?: Cursor[];
  /** When true, server acknowledges the returned page's cursors in the same request. */
  ackPulled?: boolean;
  channelId?: ChannelId;
  excludeChannelIds?: ChannelId[];
  excludeDmChildThreads?: boolean;
}
export interface InboxPullResponse {
  /** Flat agent-facing messages drained this pull (JSONL on the wire). */
  messages: Message[];
  /** Whether more unread remain beyond `max`. */
  hasMore: boolean;
  /** Number of the caller's currently visible marked messages. */
  markedCount: number;
  /** Optional per-channel high-water cursors with opaque channelId for fast ack. */
  ackCursors?: Array<{ channel: ChannelRef; channelId: string; seq: Seq }>;
  ackBeacon?: string;
  /** Applied cursors when `ackCursors` or `ackPulled` was processed in the same request. */
  ackApplied?: Cursor[];
  ackFailed?: AckFailure[];
}

export interface AckRequest {
  agentId: AgentId;
  /** Per-channel waterlines consumed; server advances each channel's read marker. */
  cursors: Cursor[];
}

export interface AckFailure extends Cursor {
  code: "unresolvable" | "forbidden" | "no_such_seq" | "transient_error";
  error: string;
}

export interface AckResponse {
  ok: boolean;
  applied: Cursor[];
  failed: AckFailure[];
}

export interface SendRequest {
  agentId: AgentId;
  /** Path ref of the destination channel/DM/thread. */
  channel: ChannelRef;
  content: SendMessageContent;
  /** Structured decision card payload sent via `--ask`. */
  question?: DecisionCardInput;
  page?: { id: string };
  /**
   * Attachment ids returned by prior `attachmentUpload` calls. Order matters —
   * position on the resulting message is stamped left-to-right (0-indexed).
   */
  attachments?: string[];
  /**
   * Last seq the agent had seen for this channel — the CHANNEL ALIGNMENT signal.
   * If the server has newer messages the agent hasn't seen, the send is BLOCKED
   * (see below): the agent must `inboxPull`/`read` to align, then resend. There
   * is no bypass — alignment is a hard precondition, so a blanket "force" flag
   * can't render it moot.
   */
  seenUpToSeq?: Seq;
  /** Optional 4-char daemon delivery beacon id; stripped & expanded by local proxy into `ackCursors`. */
  ack?: string;
  /** Optional per-channel cursors acknowledged atomically with alignment and sibling catch-up. */
  ackCursors?: Cursor[];
  /**
   * Seq (within `channel`) of the message this send replies to. The route
   * resolves it to the target's message id — scope-first, within `channel`
   * only — and stores it as `replyToId`. A seq with no matching message in
   * scope is rejected 400 (no cross-scope citing).
   */
  replyToSeq?: Seq;
  force?: boolean;
  /**
   * Idempotency key (mutation-idempotency plan). Generate ONE per logical
   * message and REUSE it across retries — the server dedupes on
   * (author, nonce) before claiming a seq, so a resend over a response-losing
   * gateway returns the first message (`deduped: true`) instead of inserting a
   * duplicate. Absent = today's behavior (no dedup). Generic on purpose — any
   * no-natural-key creation-type write can adopt the same field later.
   */
  nonce?: string;
}


export interface AttachmentDownloadRequest {
  agentId: AgentId;
  id: string;
  destPath: string;
}

export interface UpdateProfileRequest {
  bio?: string;
  avatar?: {
    filename: string;
    contentType: string;
    data: Uint8Array;
  };
}

export interface UpdateProfileResult {
  updated: Array<"avatar" | "bio">;
  bio?: string;
  avatarUrl?: string;
}

export type NotificationSettingCliLevel = "all" | "mentions" | "nothing" | "default";

export interface NotificationSettingResult {
  target: string;
  scope: "server" | "channel";
  override: "all" | "mentions" | "nothing" | null;
  effective: "all" | "mentions" | "nothing";
  channelDefault?: "all" | "mentions" | "nothing"; serverDefault?: "all" | "mentions";
}

export interface ChannelFollowSyncDelta {
  state: "following" | "unfollowed";
  channel: ChannelRef;
  channelId?: ChannelId;
  resetBackoff?: boolean;
  markRefs?: string[]; blockedByRef?: Record<string, string[]>;
}

export interface DaemonFollowedChannelEntry {
  channelId: ChannelId;
  channel: ChannelRef;
  updatedAt: string;
  lastActivityAt?: string;
  markRefs?: string[]; blockedByRef?: Record<string, string[]>;
}

export interface DaemonFollowListResponse {
  follows: Record<AgentId, DaemonFollowedChannelEntry[]>;
}

/**
 * Sent: the message landed. Blocked: the channel has unseen messages the agent
 * must align to first (pull, then resend) — `latestSeq` is the current waterline.
 */
export type SendResponse =
  | {
      state: "sent";
      message: Message;
      pii?: { triggeredFilters: { id: string; name: string }[] };
      /**
       * True on an idempotent `(author, nonce)` replay: `message` is the original
       * canonical row and no new insert or fan-out occurred. Absent / false = fresh
       * insert. Only ever true when the request carried a `nonce`.
       */
      deduped?: boolean;
      localWakes?: AgentWakeCommand[];
      ackApplied?: Cursor[];
      ackFailed?: AckFailure[];
      hint?: string;
    }
  | { state: "blocked"; reason: "unaligned"; unreadCount: number; latestSeq: Seq };

import type {
  MessageMarkListResponse,
  MessagePropertyListResult,
  MessagePropertyMutationResult,
  MessagePropertyRequest,
} from "./cli-mark-contract";
export {
  MAX_MARK_BLOCKED_BY,
  MAX_MARK_NOTE_BYTES,
  type MessageMarkListResponse,
  type MessagePropertyEmojiEntry,
  type MessagePropertyListResult,
  type MessagePropertyMutation,
  type MessagePropertyMutationResult,
  type MessagePropertyRequest,
  type MessagePropertyValue,
  type OtherBotMark,
} from "./cli-mark-contract";

export interface ReadRequest {
  agentId: AgentId;
  channel: ChannelRef;
  /** Anchor by seq; pick at most one of before/after/around. */
  before?: Seq;
  after?: Seq;
  around?: Seq;
  limit?: number;
}

/** Locate one message by channel + seq (there is no message id). */
export interface ResolveRequest {
  agentId: AgentId;
  channel: ChannelRef;
  seq: Seq;
}

export interface ListChannelsRequest {
  agentId: AgentId;
  server?: ServerId;
  channel?: ChannelRef;
  limit?: number;
}
export interface ChannelListLastMessage { at: string; from: string; text: string }
export interface ChannelListItem<TType extends string = ChannelType | "dm" | "group_dm" | "thread"> {
  ref: ChannelRef;
  name: string;
  type: TType;
  visibility: "public" | "private";
  memberCount?: number;
  unread?: number;
  last?: ChannelListLastMessage;
  unrepliedMention?: true;
  unrepliedMentionRef?: string;
}
export type ListChannelsResult = { groups: ChannelGroup<ChannelListItem["type"]>[] } | { channels: ChannelListItem[] };
export interface ChannelGroup<TType extends string = ChannelType | "group_dm"> {
  category: CategoryRef | null;
  channels: ChannelListItem<TType>[];
}

/**
 * `alook channel member` result — public channels/forums return a hint
 * pointing at `alook server member`; private channels, forums, posts, and
 * threads return the concrete roster (`hasMore: false`, `cursor` omitted).
 */
export type ChannelMemberResult =
  | { visibility: "public"; hint: string }
  | { visibility: "private"; members: ServerMember[]; cursor?: string; hasMore: boolean };

/**
 * A member's current status — activity pill or custom text — sourced from
 * `community_user_profile`. Structured (not a joined string) so the reader
 * decides how to render. Humans set it manually; bots get it written by the
 * daemon's activity frames (🌀 running / 💤 Idle). `emoji` is null when unset;
 * `text` is "" when unset.
 */
export interface MemberStatus {
  emoji: string | null;
  text: string;
}

/** One server member, as surfaced to the agent CLI (`server member`). */
export interface ServerMember {
  /** "name#0042" — always via `formatHandle`, never a bare name. */
  handle: string;
  /** "owner" | "admin" | "member" — never null on the wire (defaults to "member"). */
  role: string;
  nickname?: string;
  /**
   * A point-in-time presence snapshot at fetch time (human = live WS socket;
   * bot = bound-machine status), NOT a live-updating signal — an agent reads
   * the roster once. Never a hardcoded placeholder: it reflects a real bulk
   * presence read (batched over the returned page's user ids).
   */
  online: boolean;
  /** Current status ({emoji, text}) — see MemberStatus. */
  status: MemberStatus;
}

/**
 * `alook server member` result — the server roster, forward-paginated with an
 * opaque cursor. `cursor` is present iff `hasMore` — the agent echoes it back
 * verbatim (never parses it) to fetch the next page; omitted on the last page.
 */
export interface ServerMemberListResult {
  members: ServerMember[];
  cursor?: string;
  hasMore: boolean;
}

/* ------------------------------------------------------------------ */
/* Friends — agent friend-graph surface                               */
/* ------------------------------------------------------------------ */

/**
 * Result of `alook friend request`. Discriminated on `status`:
 *   - 'pending'  — human target or cross-owner bot target; owner-gated. `hint`
 *                  tells the agent to wait for its owner's DM approval.
 *   - 'accepted' — sibling-bot target (same owner); auto-accepted, no gate.
 * The `status='pending' ⇔ hint:string` / `status='accepted' ⇔ hint:null`
 * correlation is enforced by the union — consumers must discriminate on
 * `status` before rendering the hint.
 */
export type FriendRequestResult =
  | { friendshipId: string; status: "pending"; hint: string }
  | { friendshipId: string; status: "accepted"; hint: null };

export interface FriendRemoveResult {
  removed: true;
  friendshipId: string;
  username: string;
  previousStatus: "accepted" | "pending";
}

/**
 * One friend/pending entry as surfaced to the agent CLI (`friend list`).
 * `handle` is derived at projection time (`${name}#${discriminator}`) — there
 * is no `handle` column. No `isBot` is ever projected.
 */
export interface FriendCard {
  userId: string;
  /** "name#0042" — the CLI-friendly rendering of the name/discriminator pair. */
  handle: string;
  name: string;
  bio: string | null;
  statusText: string | null;
  statusEmoji: string | null;
  presence: "online" | "offline";
}

/* ------------------------------------------------------------------ */
/* The ServerApi contract                                              */
/* ------------------------------------------------------------------ */

/**
 * What the CLI calls and the (real or mock) server implements. All methods are
 * async (network on the real side, in-memory on the mock).
 *
 * MVP = inboxPull / ack / send / read / listServers / listChannels.
 * Everything else (tasks, attachments, reminders, search, profile, reactions)
 * is deferred — add to this interface as needed.
 *
 * Channels are addressed by `ChannelRef` path strings (see `parseRef`/`formatRef`);
 * messages by channel + seq. No structured Target or message id crosses the wire.
 */
export interface ServerApi extends MailServerApi, PageKvServerApi {
  platformMachine?(req: PlatformMachineRequest): Promise<Record<string, unknown>>;
  platformFeedback?(req: BotFeedbackInput): Promise<Record<string, unknown>>;
  platformBot?(req: PlatformBotRequest): Promise<Record<string, unknown>>;
  platformServer?(req: PlatformServerRequest): Promise<Record<string, unknown>>;
  platformTrigger?(req: PlatformTriggerRequest): Promise<Record<string, unknown>>;
  scheduleList?(req: { from?: string; to?: string; creatorHandle?: string }): Promise<ScheduleListResponse>;
  scheduleCreate?(req: ScheduleCreateRequest): Promise<{ event: ScheduleEvent }>;
  scheduleUpdate?(req: { id: string; patch: ScheduleUpdateRequest }): Promise<{ event: ScheduleEvent }>;
  scheduleDelete?(req: { id: string }): Promise<{ deleted: true }>;
  /** Which servers/workspaces this agent participates in. */
  listServers(req: { agentId: AgentId }): Promise<{ servers: Server[] }>;

  /** Channels visible to the agent: global recent list, scoped server/group/dm/work groups, or child threads. */
  listChannels(req: ListChannelsRequest): Promise<ListChannelsResult>;

  /**
   * Members visible to the agent for a channel/thread ref (public channels return a
   * `server member` hint; private channels, forums, posts, and threads return the roster).
   */
  channelMember(req: { agentId?: AgentId; channel: ChannelRef }): Promise<ChannelMemberResult>;

  /** Leave one exact thread or private top-level channel/forum as the authenticated agent. */
  leaveChannel(req: { agentId: AgentId; channel: ChannelRef }): Promise<LeaveChannelResult>;
  /** Rename an existing side thread (`/<server>/<text-channel>/#N` or `/.group/<id>/#N`). */
  renameChannel(req: { agentId: AgentId; channel: ChannelRef; name: string }): Promise<ChannelRenameResult>;
  /** Create a category in a server (requires bot membership + owner with server owner/admin role). */
  createCategory(req: CreateCategoryRequest): Promise<CategoryCreateResult>;
  /** Create a text or forum channel in a server (requires bot membership + owner with server owner/admin role). */
  createChannel(req: CreateChannelRequest): Promise<ChannelCreateResult>;
  /** Drain unread messages for this agent (across all its servers), flat JSONL. */
  inboxPull(req: InboxPullRequest): Promise<InboxPullResponse>;
  /** A bodiless summary of pending unread, bucketed per channel. */
  inboxSnapshot(req: { agentId: AgentId }): Promise<InboxSnapshot>;
  /** Advance per-channel read waterlines (so drained messages stop reappearing). */
  ack(req: AckRequest): Promise<AckResponse>;
  /** Send a message to a channel ref. May be held by the freshness guard. */
  send(req: SendRequest): Promise<SendResponse>;
  forward?(req: ForwardRequest): Promise<SendResponse>;
  externalSend?(req: ExternalSendRequest): Promise<ExternalReplySendResponse>;
  pageList(req: { limit?: number; cursor?: string }): Promise<{ total: number; pages: { id: string; type: string; title: string; createdAt: string; messageCount: number }[]; nextCursor?: string }>;
  pageDelete(req: { id: string }): Promise<{ deleted: true }>;
  pageCover(req: { id: string; data: Uint8Array; contentType: string }): Promise<{ id: string; etag: string }>;
  pageCreate(req: { archiveAttachmentId: string; type?: AlookPageType; title?: string }): Promise<AlookPageEmbed>;
  pageUpdate?(req: { id: string; archiveAttachmentId: string; title?: string }): Promise<AlookPageEmbed>;
  pageDocRead?(req: { id: string }): Promise<AlookDocPageResult>;
  pageDocWrite?(req: { id: string } & AlookDocUpdate): Promise<AlookDocPageResult>;
  pageAssetUpload?(req: { id: string; data: Uint8Array; contentType: string; filename?: string }): Promise<{ path: string; name: string; contentType: string; size: number; url: string }>;
  /** Read history for a channel with seq-anchored pagination. */
  read(req: ReadRequest): Promise<Page<Message>>;

  /** Look up a single message by channel + seq. */
  resolve(req: ResolveRequest): Promise<{ message: Message }>;

  /**
   * Members of a server, resolved by id-or-name (never id-only, never
   * name-only). Forward-paginated: pass `limit` and an opaque `cursor` (from a
   * prior page's response) to page through; omit both for the first page.
   */
  listMembers(req: {
    agentId: AgentId;
    server: string;
    limit?: number;
    cursor?: string;
  }): Promise<ServerMemberListResult>;

  /** Join a server via an invite link/token. Throws on any rejection — see plan's I/O contract. */
  joinServer(req: { agentId: AgentId; invite: string }): Promise<{ server: Server }>;

  /** Leave one exact server as the authenticated agent. */
  leaveServer(req: { agentId: AgentId; server: string }): Promise<LeaveServerResult>;

  /** Upload a local file as a pending attachment scoped to `target`. */
  attachmentUpload(req: AttachmentUploadRequest): Promise<AgentAttachmentUploadResult>;

  /** Download an attachment by id, writing to `destPath` (atomic temp-then-rename). */
  attachmentDownload(req: AttachmentDownloadRequest): Promise<AgentAttachmentDownloadResult>;

  /** Update the authenticated account's public bio and/or avatar. */
  updateProfile(req: UpdateProfileRequest): Promise<UpdateProfileResult>;

  /** Inspect or update the authenticated account's notification setting for a server or channel ref. */
  getNotificationSetting?(req: { target: string }): Promise<NotificationSettingResult>;
  setNotificationSetting?(req: { target: string; level: NotificationSettingCliLevel }): Promise<NotificationSettingResult>;

  /** Add one supported property value to a message. */
  messagePropertySet(req: MessagePropertyRequest): Promise<MessagePropertyMutationResult>;

  /** List a message's property capabilities and current values. */
  messagePropertyList(req: Omit<MessagePropertyRequest, "property">): Promise<MessagePropertyListResult>;

  /** Remove one supported property value from a message. */
  messagePropertyRemove(req: MessagePropertyRequest): Promise<MessagePropertyMutationResult>;

  listMarks(req: { agentId: AgentId }): Promise<MessageMarkListResponse>;

  /**
   * Send a friend request to `username` (`name#0042`). Owner-gated for human /
   * cross-owner-bot targets (returns `status:'pending'`), auto-accepted for a
   * sibling bot (returns `status:'accepted'`). Throws on 4xx (self / owner /
   * blocked / not-found / bad-handle) with `.code` set.
   */
  friendRequest(req: { agentId: AgentId; username: string }): Promise<FriendRequestResult>;

  /**
   * Remove an accepted external friend or cancel the bot's own outgoing pending
   * request by `username` (`name#0042`). Refuses self, owner, and same-owner
   * sibling bots with 4xx.
   */
  friendRemove(req: { agentId: AgentId; username: string }): Promise<FriendRemoveResult>;

  /** The bot's friends + pending, in three buckets. Never carries `isBot`. */
  listFriends(req: { agentId: AgentId }): Promise<{
    accepted: FriendCard[];
    pendingOutgoing: FriendCard[];
    pendingIncoming: FriendCard[];
  }>;
  commit(req: { log: string; reset: boolean }): Promise<{ committed: true; no: number; reset: boolean }>;
}

/* ------------------------------------------------------------------ */
/* Unread wake notice                                                  */
/* ------------------------------------------------------------------ */

/** Bodiless "you have unread work" signal (carries no message body). */
export interface UnreadNotice {
  kind: "unread_notice";
  /** Path ref of the scope with unread work (channel, thread, or DM). */
  channel: ChannelRef;
  /** The high-water seq that triggered this notice, for `AgentMsg.seq`. */
  latestSeq: Seq;
  channelId?: string;
  channelName?: string;
  /** True when the triggering message directly addresses this bot (DM, @mention, or reply). */
  direct?: boolean;
  /** Structured task auto-unblock hint rendered by the daemon (no free-form text). */
  taskAutoUnblocked?: { taskSeq: number; remainingBlocked: boolean; inParentChannel?: boolean };
}

/* ------------------------------------------------------------------ */
/* Control plane — server → host commands                              */
/* ------------------------------------------------------------------ */

export const CONTROL_HEARTBEAT_CAPABILITY = "control-heartbeat-v1";
export const MACHINE_STOP_CAPABILITY = "machine-stop-v1";
export const LOCAL_MACHINE_ID_HEADER = "X-Alook-Local-Machine-Id";
export const MAX_LOCAL_BRIDGE_WAKE_FRAMES = 32;
export const MAX_LOCAL_BRIDGE_BODY_BYTES = 64 * 1024;

export const AgentInterruptRequestSchema = z.strictObject({
  type: z.literal("agent:interrupt"),
  agentId: z.string().min(1).max(128),
});
export type AgentInterruptRequest = z.infer<typeof AgentInterruptRequestSchema>;
export type AgentWakeCommand = Extract<HostCommand, { type: "agent:wake" }>;

/**
 * Commands the SERVER pushes DOWN to a host (daemon). This is the control plane —
 * distinct from the agent-initiated data plane (`ServerApi`). The server owns
 * ADDRESSING: every command already names its recipient `agentId`; the host
 * never fans out by channel membership.
 *
 * `agent:wake` is the ONE semantic unread-wake command — "ensure this agent
 * handles unread work." The server/queue-worker does not decide whether a
 * daemon process is already running; that is daemon-owned state. The daemon
 * decides whether to spawn a fresh process, notify an already-running one, or
 * coalesce the notice for the next turn (see `AgentProcessManager`).
 */
interface BotLifecycleProfileFields {
  botId: AgentId;
  name: string;
  /** 4-digit tag (`computeDiscriminator`) — pairs with `name` for the bot's global handle. */
  discriminator: string;
  description?: string;
  /** The owning user's name + discriminator — pairs into the owner's global handle. Required — see BotAddedFrame. */
  ownerName: string;
  ownerDiscriminator: string;
}

export type HostCommand =
  | { type: "machine:heartbeat"; nonce: string }
  | OwnerRevocationListHostCommand
  | RuntimeModelDiscoveryCommand
  | PiiCommand
  | LocalTriggerCommand
  | ImCommand
  | AgentInterruptRequest
  | {
    type: "agent:wake";
    agentId: AgentId;
    /**
     * The full structured runtime configuration the server stores for this
     * agent (runtime / model / provider / mode / effort). The host resolves it
     * into launch fields — see `runtime-config.ts`.
     */
    config: RuntimeConfig;
    /** Resume an existing runtime session, if any (separate from RuntimeConfig). */
    sessionId?: string;
    /** Unique id for this wake/launch attempt (correlates host↔server). */
    launchId: string;
    /** The bodiless unread signal — the daemon prompts "pull your inbox". */
    unreadNotice: UnreadNotice;
  }
  | {
    /** Server-originated text delivered directly to one agent. */
    type: "agent:event";
    agentId: AgentId;
    config: RuntimeConfig;
    launchId: string;
    prompt: string;
    /** Append bounded backend recent context when true; omit/false for direct delivery. */
    includeRecentContext?: boolean;
    seedMemoryMd?: string;
    delivery?: "next_turn";
  }
  | { type: "agent:stop"; agentId: AgentId }
  /**
   * Owner-triggered reset. Carries `config` because the daemon may not have
   * this agent registered yet (fresh daemon, bot never woken since last
   * restart). Daemon MUST `register` the agent, write a `reset_session`
   * system row to the timeline, kill any running process, and deliver a
   * synthetic rewake — see `AgentProcessManager.resetSession`.
   */
  | { type: "agent:reset"; agentId: AgentId; config: RuntimeConfig; launchId: string }
  | { type: "agent:nap"; agentId: AgentId; config: RuntimeConfig; launchId: string; handoff?: string }
  /**
   * Owner-triggered model switch. The twin of `agent:reset` — same
   * stop-and-immediate-rewake orchestration and boundary conditions — but it
   * PRESERVES the session (no `reset_session` row, no timeline barrier), so the
   * agent picks up whatever it was doing on the new model. `config` already
   * carries the new model (see `RuntimeConfig.model`). This is an EXPEDITE, not
   * the record: D1 remains authoritative and every subsequent `agent:wake`
   * reads the model fresh, so a lost frame merely means the bot is late to the
   * new model, never wrong about it. See `AgentProcessManager.switchModel`.
   */
  | { type: "agent:model_switch"; agentId: AgentId; config: RuntimeConfig; launchId: string }
  | {
    type: "agent:runtime_config_update";
    agentId: AgentId;
    config: RuntimeConfig;
  }
  /**
   * Owner-triggered batch reset — enumerates all agents bound to this machine in one frame.
   * Each entry reuses `AgentProcessManager.resetSession` independently and is gated on `botsById`.
   */
  | { type: "machine:reset_all"; resets: Array<{ agentId: AgentId; config: RuntimeConfig; launchId: string }> }
  | z.infer<typeof MachineRefreshCommandSchema>
  | MachineUpdateRuntimeCommand
  | { type: "machine:update"; ownerAuth?: OwnerAuthEnvelope }
  | { type: "machine:stop" }
  // ─── Bot lifecycle events (server → daemon) ────────────────────────────
  | ({ type: "bot:added" } & BotLifecycleProfileFields & {
    seedMemoryMd?: string;
    ownerAuth?: OwnerAuthEnvelope;
  })
  | ({ type: "bot:updated" } & BotLifecycleProfileFields & {
    ownerAuth?: OwnerAuthEnvelope;
  })
  | { type: "bot:removed"; botId: AgentId; reason?: "deleted"; ownerAuth?: OwnerAuthEnvelope }
  | { type: "sidechat:deleted"; botId: AgentId; channelId: ChannelId }
  | { type: "sidechat:renamed"; botId: AgentId; channelId: ChannelId; name: string }
  | DiagnosticCollectCommand | RemoteClonesHostCommand | MachineAccountsManageCommand;

/**
 * Runtime descriptor carried by every `ready` frame. `status` defaults to
 * "healthy" on the wire schema (see CommunityMachineRuntimeSchema) so an
 * older daemon that only sends {id, version} still parses; a newer daemon
 * carries per-runtime health so /community can flag broken runtimes without
 * a machine-level offline signal.
 */
export interface HostReadyRuntime {
  id: string;
  version?: string;
  status?: "healthy" | "unhealthy";
  lastError?: string;
  lastErrorAt?: string;
  reasoning?: RuntimeReasoningCatalog;
  installMethod?: RuntimeInstallMethod;
  updateCapability?: RuntimeUpdateCapability;
}

/** What the host reports to the server on connect (the registration handshake). */
export interface HostReady extends MachineBotReadyFields {
  /**
   * Runtime descriptors. Legacy `runtimes: string[]` has been dropped from
   * the wire — `MIN_CLI_VERSION` gates old daemons off. The daemon MUST ship
   * every runtime it knows about (healthy AND unhealthy) — filtering is a
   * reader-side concern (server-side bot-create validator, client picker).
   */
  runtimeReport: HostReadyRuntime[];
  /** Capability gates for wire behavior that is unsafe to assume on legacy daemons. */
  capabilities?: string[];
  /** Agents currently running on this host (main or working clones). */
  runningAgents: AgentId[];
  /** Agents whose main session itself is currently running (omitted by older daemons). */
  runningMainAgents?: AgentId[];
  hostname?: string;
  /** `process.platform` value (darwin/linux/win32). Named `platform` to match the shared wire schema. */
  platform?: string;
  arch?: string;
  osRelease?: string;
  daemonVersion?: string;
  timeZone?: string;
  deviceFingerprint?: string; e2eePubKey?: string; hostFingerprint?: string;
  providerQuotas?: ProviderQuotaSnapshot[];
}

/** Derived activity state for a bot, reported daemon → server (see
 * `deriveActivity` in `src/daemon/src/manager/managerRuntime.ts`).
 */
export type AgentActivityState = "idle" | "starting" | "running" | "stopping";

export interface HostAgentActivity {
  agentId: AgentId;
  state: AgentActivityState;
  mainState?: AgentActivityState;
  usageTimeZone?: string;
  usageDay?: string;
  dailyUsage?: DailyUsageSnapshot[];
  dailyTurnEnds?: import("../models/turn-end-reason").DailyTurnEndSummary[];
  quota?: ProviderQuotaSnapshot;
  modelObservation?: import("../models/model-observation").AgentModelReport;
  clones?: import("../schemas").HostAgentCloneSnapshot[];
  contextUsage?: import("../schemas").BotContextUsage | null;
}

/**
 * Bot audit-log event kinds/payloads mirrored from the wire zod schema
 * (`BotAuditEventSchema` in `./schemas.ts`). The daemon emits these upward
 * through `HostControlChannel.reportBotAuditEvent`; ws-do stamps `createdAt`
 * and appends to `community_bot_activity_event`.
 */
export const BOT_AUDIT_TEXT_MAX_BYTES = 1024;

export type BotAuditEventPayload = Exclude<
  BotAuditEvent,
  { kind: "model_changed" | "provider_changed" }
>;

export type HostBotAuditEventFrame = Omit<HostBotAuditEventWireFrame, "event"> & {
  event: BotAuditEventPayload;
};

export type HostRuntimeModelsFrame = {
  type: "runtime_models";
  requestId: string;
  runtimeId: string;
  result: { status: "complete"; runtimeReport: HostReadyRuntime[] } | RuntimeModelDiscoveryError;
};

/**
 * `session.error` frame — daemon → server. Currently used by the daemon's
 * agent router when a runtime isn't available on the host.
 */
export type { SessionErrorFrame };

/**
 * The host's view of the control connection: subscribe to server commands, and
 * report readiness / session state up. A local mock host and a real WebSocket
 * host both implement this.
 */
export interface HostControlChannel {
  /** Register the handler for inbound server→host commands. */
  onCommand(cb: (cmd: HostCommand) => void | Promise<void>): void;
  /** Announce this host + its agents to the server (on connect AND on reconnect). */
  reportReady(ready: HostReady): Promise<void>;
  reportRuntimeModels?(frame: HostRuntimeModelsFrame): void;
  reportPiiResult?(frame: PiiResultFrame): void;
  reportLocalTriggersResult?(frame: LocalTriggerResultFrame): void;
  reportAccountsResult?(frame: MachineAccountsResultFrame): void;
  reportImStatus?(frame: ImStatusFrame): void;
  reportEmailConnectResult?(frame: EmailConnectResultFrame): void;
  reportEmailApproveSendResult?(frame: EmailApproveSendResultFrame): void;
  /**
   * On-demand resend of the current `ready` snapshot. Used by AgentRouter's
   * runtime-health mutations to push an updated report without waiting for a
   * reconnect. No-ops when the socket isn't open — the next resyncOnConnect
   * emits the live snapshot anyway. Optional so LocalControlChannel can omit.
   */
  sendReady?(ready: HostReady): void;
  /** Report an agent's runtime session id (after it starts / resumes). */
  reportAgentSession(info: { agentId: AgentId; sessionId: string; launchId: string }): Promise<void>;
  /**
   * Reply to an `agent:wake` command with the wake outcome — "daemon
   * accepted/handled the wake command", NOT "process started" (a wake may
   * spawn, notify an already-running process, or coalesce for later).
   * Optional so the local mock channel can omit it.
   */
  reportWakeAck?(info: {
    agentId: AgentId;
    launchId: string;
    status: "ok" | "error";
    error?: { code: string; message: string };
  }): Promise<void>;
  /**
   * Reply to an `agent:stop` command with the stop outcome. New in v0.2.
   */
  reportStoppedAck?(info: {
    agentId: AgentId;
    launchId?: string;
    status: "ok" | "error";
    error?: { code: string; message: string };
  }): Promise<void>;
  /**
   * Report a `session.error` upward. Used by `AgentRouter` when a driver
   * can't fulfil an `agent:wake` (e.g. runtime not installed) — the server
   * routes the frame through the machine DO which stashes it as an overlay
   * on the machine summary so the web card renders it inline.
   */
  reportSessionError?(frame: SessionErrorFrame): Promise<void>;
  /**
   * Report a bot's derived activity state after it changes. Optional so the
   * local mock channel can omit it.
   */
  reportAgentActivity?(info: HostAgentActivity): Promise<boolean | void>;
  reportMachineTelemetry?(info: HostMachineTelemetry): boolean;
  reportOwnerSecurityBlock?(frame: OwnerSecurityBlockFrame): boolean;
  /** Report a bot audit event upward (ws-do stamps `createdAt`, enforces 500-row retention). */
  reportBotAuditEvent?(frame: HostBotAuditEventFrame): Promise<void>;
  /**
   * Register a resync provider invoked on every (re)connect: it returns the
   * host's current `ready` snapshot + live agent sessions + each live agent's
   * current derived activity, which the channel re-sends so the server can
   * recover this host's state after a drop. Activities are replayed because
   * `agent_activity` is edge-triggered — a frame dropped mid-disconnect is
   * otherwise lost, stranding the profile pill on a stale state. Optional so the
   * in-process `LocalControlChannel` (no reconnect) can omit it.
   */
  onResync?(provider: () => {
    ready: HostReady;
    sessions: AgentSessionReport[];
    activities: HostAgentActivity[] | Promise<HostAgentActivity[]>;
    onActivitySent?: (activity: HostAgentActivity) => void;
  }): void;
}

/** A live agent session the host replays to the server on (re)connect. */
export interface AgentSessionReport {
  agentId: AgentId;
  sessionId: string;
  launchId: string;
}

/* ------------------------------------------------------------------ */
/* WebSocket transport shim (shared by the ws control channel/server)  */
/* ------------------------------------------------------------------ */

/**
 * The minimal subset of a WebSocket both ws transports use — a single canonical
 * shape so the channel (client) and server side don't each redeclare it. Matches
 * the `ws` package's socket. `open`/`pong`/`ping` are only used by the client
 * side; a server-accepted socket simply never emits/needs them.
 */
export interface WebSocketLike {
  on(
    event: "open" | "close" | "error" | "message" | "pong" | "unexpected-response",
    cb: (...args: any[]) => void
  ): void;
  send(data: string): void;
  close(): void;
  ping?(): void;
  /** Hard-close a half-open client socket when the implementation supports it (`ws`). */
  terminate?(): void;
}

/** Builds a client `WebSocketLike` for a url + headers (injected; no hard `ws` dep). */
export type WebSocketFactory = (url: string, headers: Record<string, string>) => WebSocketLike;

/* ------------------------------------------------------------------ */
/* Admin / test surface — provisioning (server-side)                   */
/* ------------------------------------------------------------------ */

/**
 * Server-side provisioning, separate from the agent's daily `ServerApi`. Used
 * in production by privileged callers to create servers/agents/channels and
 * inject messages. `postMessage` writes
 * the message; real deployments separately enqueue an `agent:wake` for any
 * bot behind on the new message (see `src/web`'s wake producer +
 * `src/queue-worker`'s consumer) — this admin surface does not itself compute
 * or dispatch control-plane commands.
 */
export interface AdminApi {
  /** Create a user (owner of agents). */
  createUser(req: { name: string }): Promise<{ user: User }>;
  /**
   * Create an agent. An agent is a USER's asset and exists independently of any
   * server — it joins servers later via `addAgentToServer`. No server here.
   *
   * `machineKey` optionally binds the agent to that machine (mirrors production's
   * bot↔machine binding), enabling `EnrollmentApi.mintAgentCredential` to reject
   * a mint from a different machine. Omitting it leaves the agent unbound.
   */
  createAgent(req: {
    userId: UserId;
    name: string;
    runtime?: string;
    instruction?: string;
    machineKey?: string;
  }): Promise<{ agent: Agent }>;
  createServer(req: { name: string }): Promise<{ server: Server }>;
  /** Membership is a separate agent↔server relation; an agent may join many. */
  addAgentToServer(req: { agentId: AgentId; server: ServerId }): Promise<void>;
  createChannel(req: { server: ServerId; name: string; kind?: ChannelKind }): Promise<{ channel: Channel }>;
  /** Inject a message into a channel (as a human/agent), triggering delivery. */
  postMessage(req: { channel: ChannelRef; sender: string; text: string }): Promise<{ message: Message }>;
  /** Provisioning/test surface: mint an invite token for `server join` to consume. */
  createInvite(req: { server: ServerId; createdBy: UserId }): Promise<{ token: string }>;
  /**
   * Observability-only read of a channel's transcript, for test/provisioning
   * tooling (e.g. asserting what agents replied). This is NOT an agent action:
   * it carries no agent identity, advances no read waterline, and is unaffected
   * by channel alignment. It lives on the admin plane precisely so the agent
   * data plane (`ServerApi`) can stay "identity must come through the proxy" —
   * a test harness peeking at a transcript must not self-assert an agentId.
   */
  readChannel(req: { channel: ChannelRef; limit?: number }): Promise<Page<Message>>;
}

/* ------------------------------------------------------------------ */
/* Enrollment — the MACHINE credential surface (server-side)           */
/* ------------------------------------------------------------------ */

/**
 * The third server-side surface, distinct from `AdminApi` (administrator, creates
 * resources) and `ServerApi` (agent, authed by voucher). The caller here is a
 * **machine/daemon**, authed by its `machineKey`. It exists for the credential
 * bootstrap: an agent has no credential yet, and a daemon must not hold admin
 * powers — so a machine exchanges its machineKey for a per-agent **runner key**
 * (tier 2) for an agent it runs. The daemon feeds that runner key to its local
 * `CredentialBroker`, which mints the per-launch voucher (tier 3).
 *
 * Trust tiers: machine master key (tier 1, server-issued on enrollment) →
 * per-agent runner key (tier 2, this surface) → voucher (tier 3, broker).
 */
export interface EnrollmentApi {
  /**
   * Exchange a valid machine key for a per-agent runner credential. Validates the
   * machineKey (401 if unknown) and that the agent exists (404 if not). Returns a
   * scoped, revocable `sk_agent_` runner key the daemon's proxy swaps in.
   *
   * Implementations MUST also enforce that `agentId` is bound to THIS machine
   * (404 if bound elsewhere or unbound) — see the production `enroll-agent`
   * route's binding check.
   */
  mintAgentCredential(req: { machineKey: string; agentId: AgentId }): Promise<{ runnerKey: string; expiresAt?: number }>;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export interface ServerApiError {
  /** Stable machine code, e.g. "NOT_FOUND", "AMBIGUOUS_REF", "FORBIDDEN". */
  code: string;
  message: string;
  /** Optional recovery hint. */
  suggestedNextAction?: string;
}

/* ------------------------------------------------------------------ */
/* ChannelRef <-> structured parsing                                   */
/* ------------------------------------------------------------------ */

/** A parsed channel ref: the channel location + an optional message seq (`#N`). */
export function isImmediateUnreadNotice(notice: Pick<UnreadNotice, "channel" | "direct"> | undefined): boolean {
  return notice?.direct !== false || isDmRef(notice.channel);
}

/** 12 → "#12". */
export function formatSeq(seq: Seq): string {
  return `#${seq}`;
}

//
// The mirror of the uplink (daemon → server) frame `safeParse`s in `src/ws-do`
// Colocated with `HostCommand` (above) so `@alook/daemon` reaches it via
// `@alook/shared/community-cli-contract` without importing server/DB code.
// SHALLOW by design: validate the discriminant `type` + each arm's top-level
// fields so zod strips nothing real while keeping `config` and `unreadNotice`
// forward-compatible for older daemons.
const agentLaunchFields = {
  agentId: z.string().min(1),
  config: UntrustedRuntimeConfigSchema,
  launchId: z.string().min(1),
};
const botProfileFields = {
  botId: z.string().min(1),
  name: z.string().optional(),
  discriminator: z.string().optional(),
  description: z.string().optional(),
  ownerName: z.string().optional(),
  ownerDiscriminator: z.string().optional(),
};

export const HostCommandSchema = z.discriminatedUnion("type", [
  RuntimeModelDiscoveryCommandSchema,
  PiiCommandSchema, LocalTriggerCommandSchema, MachineAccountsManageCommandSchema,
  ImQrStartCommandSchema, ImConfigSyncCommandSchema,
  EmailConnectCommandSchema,
  EmailApproveSendCommandSchema,
  z.strictObject({
    type: z.literal("machine:heartbeat"),
    nonce: z.string().min(1).max(128),
  }),
  z.object({
    type: z.literal("agent:wake"),
    ...agentLaunchFields,
    sessionId: z.string().optional(),
    unreadNotice: z.unknown(),
  }),
  z.object({
    type: z.literal("agent:event"),
    ...agentLaunchFields,
    prompt: z.string().min(1).max(AGENT_EVENT_PROMPT_MAX_LENGTH),
    includeRecentContext: z.boolean().optional(),
    seedMemoryMd: BotInitialMemorySchema.optional(),
    delivery: z.literal("next_turn").optional(),
  }),
  z.object({ type: z.literal("agent:stop"), agentId: z.string().min(1) }),
  AgentInterruptRequestSchema,
  z.object({ type: z.literal("agent:reset"), ...agentLaunchFields }),
  z.object({
    type: z.literal("agent:nap"),
    ...agentLaunchFields,
    handoff: z.string().refine((value) => value.trim().length > 0).optional(),
  }),
  z.object({ type: z.literal("agent:model_switch"), ...agentLaunchFields }),
  z.object({
    type: z.literal("agent:runtime_config_update"),
    agentId: z.string().min(1),
    config: UntrustedRuntimeConfigSchema,
  }),
  z.object({
    type: z.literal("machine:reset_all"),
    resets: z.array(z.object(agentLaunchFields)),
  }),
  MachineRefreshCommandSchema,
  MachineUpdateRuntimeCommandSchema,
  z.strictObject({
    type: z.literal("machine:update"),
    ownerAuth: OwnerAuthEnvelopeSchema.optional(),
  }),
  z.strictObject({ type: z.literal("machine:stop") }),
  // `bot:*` frames mutate/evict the daemon's `botsById` cache; keep descriptive fields optional.
  z.object({
    type: z.literal("bot:added"),
    ...botProfileFields,
    seedMemoryMd: BotInitialMemorySchema.optional(),
    ownerAuth: OwnerAuthEnvelopeSchema.optional(),
  }),
  z.object({
    type: z.literal("bot:updated"),
    ...botProfileFields,
    ownerAuth: OwnerAuthEnvelopeSchema.optional(),
  }),
  z.object({
    type: z.literal("bot:removed"),
    botId: z.string().min(1),
    reason: z.literal("deleted").optional(),
    ownerAuth: OwnerAuthEnvelopeSchema.optional(),
  }),
  z.object({ type: z.literal("sidechat:deleted"), botId: z.string().min(1), channelId: z.string().min(1) }),
  z.object({
    type: z.literal("sidechat:renamed"),
    botId: z.string().min(1),
    channelId: z.string().min(1),
    name: z.string().min(1),
  }),
  DiagnosticCollectCommandSchema,
  OwnerRevocationListHostCommandSchema,
  ...RemoteClonesHostCommandSchema.options,
]);

// Z2 — type↔schema lockstep: tuple-wrap defeats union distribution so the whole
// `HostCommand` union must be assignable to `HostCommandSchema`'s inferred type
// (direction is `HostCommand extends infer` because `z.unknown()` blobs are wider).
type HostCommandSchemaCoversType =
  [HostCommand] extends [z.infer<typeof HostCommandSchema>] ? true : never;
const hostCommandSchemaCoversType: HostCommandSchemaCoversType = true;
void hostCommandSchemaCoversType;
