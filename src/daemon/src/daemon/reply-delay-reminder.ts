import { extractMentionedUserIds, parseNameAndTag, parseRef } from "@alook/shared";
import { normalizeChannelKey, parsePositiveSeq } from "../credentials/inbox-ack-beacon-store.js";
import type { Message } from "../server/contract.js";
import { clampTimeoutMs } from "../util/security.js";
import { isSafeFollowChannelRef } from "./channel-follow-watchdog.js";
import { sanitizeErrorDetail } from "./running-liveness-reminder.js";

export const DEFAULT_REPLY_DELAY_MS = 120_000;
const MAX_PENDING_CHANNELS = 128;
const MAX_CLEARED_KEYS = 256;

export interface ChannelReplyTarget {
  channel: string;
  seq?: number;
  kind: "send" | "emoji";
}

export interface ReplyDelayTelemetryEvent {
  surface: "dm" | "channel" | "thread";
  target: "steer" | "wake";
  outcome: "ok" | "error";
  errorCode?: string;
  durationMs: number;
  value?: number;
}

export interface ReplyDelayReminderOptions {
  isParentRunning: (agentId: string) => boolean;
  canDeliver?: (agentId: string) => boolean;
  deliver: (agentId: string, message: { id: string; text: string }) => boolean | Promise<boolean>;
  delayMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  onTelemetry?: (event: ReplyDelayTelemetryEvent) => void;
  onLog?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
}

interface PendingEpisode {
  channel: string;
  surface: ReplyDelayTelemetryEvent["surface"];
  openerChannelKey?: string;
  openerSeq?: number;
  maxSeq: number;
  observedAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface AgentState {
  pending: Map<string, PendingEpisode>;
  cleared: Map<string, number>;
}

export function buildReplyDelayReminderPrompt(channel: string): string {
  return (
    `[Reply Delay Reminder] Over 120s have passed since you were directly addressed in ${channel} without a reply. `
    + "Consider sending a brief ack first so the sender is not left waiting, "
    + "and check whether your waking session is occupied by a long task "
    + "that should be offloaded to local clones or subagents."
  );
}

const asTrimmedString = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export function replyToSenderKey(channel: string, seq: number, replySeq: number): string {
  return `${normalizeChannelKey(channel)}|${seq}|${replySeq}`;
}

export function extractReplyToSenders(messages: readonly Message[]): Map<string, string> | undefined {
  let out: Map<string, string> | undefined;
  for (const msg of messages) {
    const channel = asTrimmedString(msg?.channel);
    const seq = parsePositiveSeq(asTrimmedString(msg?.seq));
    const replySeq = parsePositiveSeq(asTrimmedString(msg?.content?.replyTo?.seq));
    const replySender = asTrimmedString(msg?.content?.replyTo?.sender);
    if (!channel || seq === null || replySeq === null || !replySender) continue;
    (out ??= new Map()).set(replyToSenderKey(channel, seq, replySeq), replySender);
  }
  return out;
}

function setCapped<V>(map: Map<string, V>, key: string, value: V, max: number, onEvict?: (v: V) => void): void {
  if (!map.has(key) && map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      onEvict?.(map.get(oldest)!);
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

function recordCleared(cleared: Map<string, number>, key: string, seq: number): void {
  if (seq > 0 && (cleared.get(key) ?? 0) < seq) setCapped(cleared, key, seq, MAX_CLEARED_KEYS);
}

export class ReplyDelayReminder {
  private readonly agents = new Map<string, AgentState>();
  private readonly delayMs: number;
  private deliverySeq = 0;
  private stopped = false;

  constructor(private readonly options: ReplyDelayReminderOptions) {
    this.delayMs = options.delayMs && Number.isFinite(options.delayMs) && options.delayMs > 0
      ? Math.floor(options.delayMs)
      : DEFAULT_REPLY_DELAY_MS;
  }

  observeMessages(
    agentId: string,
    messages: readonly Message[],
    botHandle?: string,
    replyToSenders?: ReadonlyMap<string, string>,
  ): void {
    if (this.stopped || messages.length === 0) return;
    const rawHandle = botHandle?.trim().replace(/^@/, "");
    const selfSender = rawHandle ? `@${rawHandle.toLowerCase()}` : undefined;
    const parsedHandle = rawHandle ? parseNameAndTag(rawHandle) : null;
    const candidate = parsedHandle ? { userId: agentId, ...parsedHandle } : undefined;

    for (const msg of messages) {
      const rawChannel = asTrimmedString(msg?.channel);
      if (!isSafeFollowChannelRef(rawChannel) || msg.relation === "household_bot") continue;
      if (selfSender && asTrimmedString(msg.sender).toLowerCase() === selfSender) continue;

      const parsed = parseRef(rawChannel);
      const seq = parsePositiveSeq(asTrimmedString(msg.seq)) ?? 0;
      const isDm = parsed.server === ".dm";
      const replySeq = parsePositiveSeq(asTrimmedString(msg.content?.replyTo?.seq));
      const replySender = asTrimmedString(msg.content?.replyTo?.sender)
        || (seq > 0 && replySeq !== null
          ? replyToSenders?.get(replyToSenderKey(rawChannel, seq, replySeq))
          : undefined);
      const isDirectReply = Boolean(selfSender && replySender?.toLowerCase() === selfSender);
      const text = typeof msg.content?.text === "string" ? msg.content.text : "";
      const isMention = Boolean(candidate && text && extractMentionedUserIds(text, [candidate]).length > 0);
      if (!isDm && !isDirectReply && !isMention) continue;

      const forumRef = seq > 0 && parsed.threadRootSeq === undefined
        && parsed.server !== ".dm" && parsed.server !== ".group"
        ? `${rawChannel}/#${seq}`
        : undefined;
      const hint = asTrimmedString(msg.hint);
      const isForumOpener = Boolean(
        forumRef
        && hint.toLowerCase() === `this is a forum post, please reply in ${forumRef}.`.toLowerCase(),
      );
      const channel = isForumOpener ? forumRef! : rawChannel;
      const channelKey = normalizeChannelKey(channel);
      const openerChannelKey = isForumOpener ? normalizeChannelKey(rawChannel) : undefined;
      const dedupKey = openerChannelKey ? `${openerChannelKey}#${seq}` : channelKey;

      let state = this.agents.get(agentId);
      if (!state) {
        state = { pending: new Map(), cleared: new Map() };
        this.agents.set(agentId, state);
      }
      if (seq > 0 && (state.cleared.get(dedupKey) ?? 0) >= seq) continue;

      const existing = state.pending.get(channelKey);
      if (existing) {
        if (openerChannelKey) {
          existing.openerChannelKey = openerChannelKey;
          existing.openerSeq = seq;
        } else {
          existing.maxSeq = Math.max(existing.maxSeq, seq);
        }
        continue;
      }

      const episode: PendingEpisode = {
        channel,
        surface: isDm ? "dm" : isForumOpener || parsed.threadRootSeq !== undefined ? "thread" : "channel",
        ...(openerChannelKey ? { openerChannelKey, openerSeq: seq } : {}),
        maxSeq: isForumOpener ? 0 : seq,
        observedAtMs: (this.options.now ?? Date.now)(),
        timer: null,
      };
      setCapped(state.pending, channelKey, episode, MAX_PENDING_CHANNELS, (evicted) => this.cancelTimer(evicted));
      const setTimer = this.options.setTimer ?? ((cb, ms) => setTimeout(cb, clampTimeoutMs(ms)));
      const timer = setTimer(() => {
        episode.timer = null;
        void this.fire(agentId, channelKey, episode);
      }, Math.max(1, this.delayMs));
      (timer as { unref?: () => void } | null)?.unref?.();
      episode.timer = timer;
    }
  }

  observeChannelReply(agentId: string, target: ChannelReplyTarget): void {
    const state = this.stopped ? undefined : this.agents.get(agentId);
    const trimmed = asTrimmedString(target.channel);
    const targetKey = trimmed ? normalizeChannelKey(trimmed) : undefined;
    if (!state || !targetKey || state.pending.size === 0) return;

    for (const [channelKey, ep] of [...state.pending]) {
      const openerMatch = target.kind === "emoji"
        && ep.openerChannelKey === targetKey
        && target.seq === ep.openerSeq;
      if (channelKey === targetKey || openerMatch) this.finishEpisode(state, channelKey, ep);
    }
  }

  clearAgent(agentId: string): void {
    const state = this.agents.get(agentId);
    if (!state) return;
    for (const ep of state.pending.values()) this.cancelTimer(ep);
    this.agents.delete(agentId);
  }

  isTracking(agentId: string, channel?: string): boolean {
    const state = this.agents.get(agentId);
    if (!state) return false;
    return channel === undefined ? state.pending.size > 0 : state.pending.has(normalizeChannelKey(channel));
  }

  stop(): void {
    this.stopped = true;
    for (const agentId of [...this.agents.keys()]) this.clearAgent(agentId);
  }

  private cancelTimer(episode: PendingEpisode): void {
    if (episode.timer === null) return;
    (this.options.clearTimer ?? ((timer) => clearTimeout(timer)))(episode.timer);
    episode.timer = null;
  }

  private finishEpisode(state: AgentState, channelKey: string, ep: PendingEpisode): void {
    this.cancelTimer(ep);
    state.pending.delete(channelKey);
    if (ep.openerChannelKey && ep.openerSeq !== undefined) {
      recordCleared(state.cleared, `${ep.openerChannelKey}#${ep.openerSeq}`, ep.openerSeq);
    }
    recordCleared(state.cleared, channelKey, ep.maxSeq);
  }

  private emit(event: ReplyDelayTelemetryEvent): void {
    try {
      this.options.onTelemetry?.(event);
    } catch {}
  }

  private async fire(agentId: string, channelKey: string, episode: PendingEpisode): Promise<void> {
    const state = this.agents.get(agentId);
    if (this.stopped || !state || state.pending.get(channelKey) !== episode) return;
    const nowMs = (this.options.now ?? Date.now)();
    const durationMs = Math.max(this.delayMs, nowMs - episode.observedAtMs);
    if (this.options.canDeliver && !this.options.canDeliver(agentId)) {
      this.finishEpisode(state, channelKey, episode);
      return;
    }

    const target: ReplyDelayTelemetryEvent["target"] = this.options.isParentRunning(agentId) ? "steer" : "wake";
    let delivered = false;
    let errorCode: string | undefined;
    let errorDetail: string | undefined;
    try {
      delivered = (await this.options.deliver(agentId, {
        id: `${agentId}:reply-delay:${nowMs}:${++this.deliverySeq}`,
        text: buildReplyDelayReminderPrompt(episode.channel),
      })) === true;
      if (!delivered) errorCode = "deliver_rejected";
    } catch (error) {
      errorCode = "deliver_threw";
      errorDetail = sanitizeErrorDetail(error);
    }

    if (delivered) this.emit({ surface: episode.surface, target, outcome: "ok", durationMs, value: 1 });
    if (this.stopped || this.agents.get(agentId) !== state || state.pending.get(channelKey) !== episode) return;
    if (!delivered) {
      this.emit({ surface: episode.surface, target, outcome: "error", errorCode, durationMs });
      this.options.onLog?.("warn", "reply delay reminder delivery failed", {
        agentId,
        surface: episode.surface,
        target,
        errorCode,
        ...(errorDetail ? { error: errorDetail } : {}),
      });
    }
    this.finishEpisode(state, channelKey, episode);
  }
}
