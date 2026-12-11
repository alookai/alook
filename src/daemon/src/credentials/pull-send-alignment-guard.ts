export const DEFAULT_PULL_SEND_PARALLEL_WINDOW_MS = 300;

export interface PullSendAlignmentGuardOptions {
  /** Block same-channel sends within this window after `inbox pull` returns unread messages. */
  parallelWindowMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

export interface PullSendCheckInput {
  channel?: string;
  channelId?: string;
}

export type PullSendCheckResult =
  | { blocked: false }
  | {
      blocked: true;
      channel: string;
      reason: "parallel_turn";
      error: string;
      hint: string;
    };

interface PulledChannelRecord {
  channel: string;
  completedAtMs: number;
}

function normalizeChannelRef(ref: string): string {
  return ref.trim().toLowerCase();
}

/**
 * Per-(agentId, channel) guard preventing `alook inbox pull` + `alook message send`
 * from bypassing channel alignment when chained in one shell command (`pull && send`)
 * or dispatched as parallel tool calls in the same LLM turn before the model can read
 * `inbox pull`'s stdout.
 *
 * Uses only in-flight pull serialization plus a short time window (`300ms`), with no
 * OS/PPID heuristics, so exec-optimized shells (e.g. `zsh -c`) and persistent PTY
 * shells never suffer multi-second cross-turn lockouts.
 *
 * All state is strictly partitioned by `agentId`, so multiple bots running on the
 * same machine never block or affect one another.
 */
export class PullSendAlignmentGuard {
  private readonly parallelWindowMs: number;
  private readonly now: () => number;
  private readonly inFlightPullsByAgent = new Map<string, Set<Promise<void>>>();
  private readonly pulledByAgent = new Map<string, Map<string, PulledChannelRecord>>();

  constructor(options: PullSendAlignmentGuardOptions = {}) {
    this.parallelWindowMs = Math.max(0, options.parallelWindowMs ?? DEFAULT_PULL_SEND_PARALLEL_WINDOW_MS);
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Register an in-flight `inbox pull` for `agentId` only. Returns an idempotent
   * release callback that MUST be called once the pull finishes (or errors/closes).
   */
  beginInboxPull(agentId: string): () => void {
    let resolve!: () => void;
    const gate = new Promise<void>((r) => {
      resolve = r;
    });
    let set = this.inFlightPullsByAgent.get(agentId);
    if (!set) {
      set = new Set();
      this.inFlightPullsByAgent.set(agentId, set);
    }
    set.add(gate);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.inFlightPullsByAgent.get(agentId);
      if (current) {
        current.delete(gate);
        if (current.size === 0) this.inFlightPullsByAgent.delete(agentId);
      }
      resolve();
    };
  }

  /** Wait ONLY for `agentId`'s own in-flight `inbox pull` requests. */
  async waitForInFlightPulls(agentId: string): Promise<void> {
    while (true) {
      const set = this.inFlightPullsByAgent.get(agentId);
      if (!set || set.size === 0) return;
      await Promise.all([...set]);
    }
  }

  /** True iff `agentId` has an in-flight pull or any unexpired pulled-channel record. */
  hasStateForAgent(agentId: string): boolean {
    const inFlight = this.inFlightPullsByAgent.get(agentId);
    if (inFlight && inFlight.size > 0) return true;
    const map = this.pulledByAgent.get(agentId);
    if (!map || map.size === 0) return false;
    this.pruneAgent(agentId, this.now());
    return (this.pulledByAgent.get(agentId)?.size ?? 0) > 0;
  }

  /**
   * Record channels that received at least one unread message during `inbox pull`.
   * Empty pulls record nothing (zero friction when there are no new messages).
   */
  recordInboxPull(
    agentId: string,
    input: {
      messages: ReadonlyArray<{ channel?: unknown }>;
      ackCursors?: ReadonlyArray<{ channel: string; channelId: string; seq: number }>;
    },
  ): void {
    if (input.messages.length === 0) return;
    const nowMs = this.now();
    this.pruneAgent(agentId, nowMs);
    let map = this.pulledByAgent.get(agentId);
    if (!map) {
      map = new Map();
      this.pulledByAgent.set(agentId, map);
    }

    if (input.ackCursors && input.ackCursors.length > 0) {
      for (const cursor of input.ackCursors) {
        const record: PulledChannelRecord = {
          channel: cursor.channel,
          completedAtMs: nowMs,
        };
        if (cursor.channel.trim()) {
          map.set(`ref:${normalizeChannelRef(cursor.channel)}`, record);
        }
        if (cursor.channelId.trim()) {
          map.set(`id:${cursor.channelId.trim()}`, record);
        }
      }
    }

    for (const msg of input.messages) {
      if (!msg || typeof msg !== "object" || typeof msg.channel !== "string" || !msg.channel.trim()) continue;
      const key = `ref:${normalizeChannelRef(msg.channel)}`;
      if (!map.has(key)) {
        map.set(key, {
          channel: msg.channel,
          completedAtMs: nowMs,
        });
      }
    }
  }

  /**
   * Refresh `completedAtMs` when the `inbox pull` CLI finishes its paired `/inbox/ack`
   * call so the short parallel-turn window starts when the CLI command actually returns.
   */
  recordInboxAck(
    agentId: string,
    input: {
      applied: ReadonlyArray<{ channel: string; seq: number }>;
    },
  ): void {
    if (input.applied.length === 0) return;
    const map = this.pulledByAgent.get(agentId);
    if (!map || map.size === 0) return;
    const nowMs = this.now();
    this.pruneAgent(agentId, nowMs);
    const live = this.pulledByAgent.get(agentId);
    if (!live) return;

    for (const cursor of input.applied) {
      if (typeof cursor.channel !== "string" || !cursor.channel.trim()) continue;
      const key = `ref:${normalizeChannelRef(cursor.channel)}`;
      const existing = live.get(key);
      if (!existing) continue;
      existing.completedAtMs = nowMs;
    }
  }

  /**
   * Decide whether `agentId` is allowed to send to `input.channel` / `input.channelId` right now.
   */
  checkSend(agentId: string, input: PullSendCheckInput): PullSendCheckResult {
    const map = this.pulledByAgent.get(agentId);
    if (!map || map.size === 0) return { blocked: false };

    const nowMs = this.now();
    this.pruneAgent(agentId, nowMs);
    const live = this.pulledByAgent.get(agentId);
    if (!live || live.size === 0) return { blocked: false };

    const refKey = input.channel?.trim() ? `ref:${normalizeChannelRef(input.channel)}` : null;
    const idKey = input.channelId?.trim() ? `id:${input.channelId.trim()}` : null;
    const record = (refKey ? live.get(refKey) : undefined) ?? (idKey ? live.get(idKey) : undefined);
    if (!record) return { blocked: false };

    const elapsedMs = Math.max(0, nowMs - record.completedAtMs);
    if (elapsedMs < this.parallelWindowMs) {
      return {
        blocked: true,
        channel: record.channel,
        reason: "parallel_turn",
        error: `channel not aligned: new messages in ${record.channel} were just pulled in the same turn`,
        hint: "Read the messages already returned by inbox pull first, then decide whether to send, adjust, or skip in the next turn. Never chain inbox pull and message send in one command or run them in parallel.",
      };
    }

    if (refKey) live.delete(refKey);
    if (idKey) live.delete(idKey);
    if (live.size === 0) this.pulledByAgent.delete(agentId);
    return { blocked: false };
  }

  private pruneAgent(agentId: string, nowMs: number): void {
    const map = this.pulledByAgent.get(agentId);
    if (!map) return;
    for (const [key, record] of map) {
      if (nowMs - record.completedAtMs >= this.parallelWindowMs) {
        map.delete(key);
      }
    }
    if (map.size === 0) {
      this.pulledByAgent.delete(agentId);
    }
  }
}
