import type { DaemonFollowedChannelEntry, DaemonFollowListResponse } from "@alook/shared";
import type { Logger } from "../logger.js";
import type { AgentProcessManager, TypingScopeTracker } from "../manager/index.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import type { WsControlChannel } from "../server/ws-control-channel.js";
import {
  ChannelFollowWatchdog,
  type ChannelFollowMutation,
  type ChannelFollowWatchdogOptions,
} from "./channel-follow-watchdog.js";
import { isAgentBusy } from "./daemon-types.js";
import type { LocalChannelFollowService } from "./local-services.js";

const FOLLOW_HYDRATION_TIMEOUT_MS = 10_000;
const FOLLOW_HYDRATION_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;

export interface DaemonFollowSyncDeps {
  serverUrl: string;
  machineKey: string;
  followHydrationRetryDelaysMs?: readonly number[];
  channelFollowClock?: Pick<
    ChannelFollowWatchdogOptions,
    "now" | "setTimer" | "clearTimer" | "scheduleMs" | "maxConsecutiveErrors"
  >;
  stopSignal: AbortSignal;
  log: Logger;
  typingTracker: TypingScopeTracker;
  isStopping: () => boolean;
  getRestoreEpoch: () => number;
  getManager: () => AgentProcessManager | null;
  getChannel: () => WsControlChannel | null;
  activateFollowedTypingChannels: (agentId: string) => void;
  keepFollowedChannelTyping: (agentId: string, channelId: string, channelRefName?: string) => void;
  deliverLocalMessage: (agentId: string, message: AgentMsg) => Promise<boolean>;
}

export interface DaemonFollowSyncController {
  readonly localFollowService: LocalChannelFollowService;
  getWatchdog: () => ChannelFollowWatchdog | null;
  initWatchdog: () => void;
  getMutationGeneration: () => number;
  cancelFollowHydrationRetry: () => void;
  cancelAllAutoUnfollowRetries: () => void;
  applyFollowSnapshot: (followSnapshot: Record<string, DaemonFollowedChannelEntry[]>) => void;
  scheduleFollowHydrationRetry: (epoch: number, attempt: number) => void;
  fetchBotFollowsHttp: (botId?: string) => Promise<
    | { ok: true; follows: Record<string, DaemonFollowedChannelEntry[]> }
    | { ok: false; retryable: boolean }
  >;
  stop: () => void;
}

export function createDaemonFollowSync(deps: DaemonFollowSyncDeps): DaemonFollowSyncController {
  const { log, typingTracker } = deps;
  let followWatchdogRef: ChannelFollowWatchdog | null = null;
  let followMutationGeneration = 0;
  let followHydrationRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const followHydrationRetryDelaysMs = deps.followHydrationRetryDelaysMs && deps.followHydrationRetryDelaysMs.length > 0
    ? deps.followHydrationRetryDelaysMs
    : FOLLOW_HYDRATION_RETRY_DELAYS_MS;
  const pendingAutoUnfollowByBot = new Map<string, Set<string>>();
  const autoUnfollowRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function cancelFollowHydrationRetry(): void {
    if (followHydrationRetryTimer !== null) {
      clearTimeout(followHydrationRetryTimer);
      followHydrationRetryTimer = null;
    }
  }

  function clearPendingAutoUnfollow(botId: string, channelIds: readonly string[]): void {
    const pending = pendingAutoUnfollowByBot.get(botId);
    if (!pending) return;
    for (const id of channelIds) {
      pending.delete(id);
    }
    if (pending.size === 0) {
      pendingAutoUnfollowByBot.delete(botId);
      const timer = autoUnfollowRetryTimers.get(botId);
      if (timer) {
        clearTimeout(timer);
        autoUnfollowRetryTimers.delete(botId);
      }
    }
  }

  function cancelAllAutoUnfollowRetries(): void {
    for (const timer of autoUnfollowRetryTimers.values()) {
      clearTimeout(timer);
    }
    autoUnfollowRetryTimers.clear();
    pendingAutoUnfollowByBot.clear();
  }

  function filterPendingAutoUnfollows(
    botId: string,
    entries: DaemonFollowedChannelEntry[],
  ): DaemonFollowedChannelEntry[] {
    const pending = pendingAutoUnfollowByBot.get(botId);
    if (!pending || pending.size === 0) return entries;
    return entries.filter((entry) => !entry.channelId || !pending.has(entry.channelId));
  }

  function applyFollowSnapshot(followSnapshot: Record<string, DaemonFollowedChannelEntry[]>): void {
    const manager = deps.getManager();
    if (!manager) return;
    const filteredSnapshot: Record<string, DaemonFollowedChannelEntry[]> = {};
    for (const [agentId, entries] of Object.entries(followSnapshot)) {
      filteredSnapshot[agentId] = filterPendingAutoUnfollows(agentId, entries);
    }
    const agentsSnapshot = manager.snapshot().agents;
    for (const agentId of Object.keys(filteredSnapshot)) {
      followWatchdogRef?.observeAgentActivity(agentId, isAgentBusy(agentsSnapshot[agentId]));
    }
    followWatchdogRef?.hydrateAll(filteredSnapshot);
    for (const agentId of Object.keys(filteredSnapshot)) {
      if (manager.agentActivity(agentId) === "running") {
        deps.activateFollowedTypingChannels(agentId);
      }
    }
  }

  function scheduleAutoUnfollowRetry(botId: string, attempt: number): void {
    if (deps.isStopping()) return;
    const pending = pendingAutoUnfollowByBot.get(botId);
    if (!pending || pending.size === 0) return;
    const existing = autoUnfollowRetryTimers.get(botId);
    if (existing) clearTimeout(existing);
    const delayMs = followHydrationRetryDelaysMs[Math.min(attempt, followHydrationRetryDelaysMs.length - 1)]!;
    const timer = setTimeout(() => {
      autoUnfollowRetryTimers.delete(botId);
      const ids = [...(pendingAutoUnfollowByBot.get(botId) ?? [])];
      if (deps.isStopping() || ids.length === 0) return;
      void unfollowBotChannelsHttp(botId, ids, attempt + 1);
    }, delayMs);
    timer.unref?.();
    autoUnfollowRetryTimers.set(botId, timer);
  }

  async function unfollowBotChannelsHttp(
    botId: string,
    channelIds: string[],
    attempt = 0,
  ): Promise<void> {
    const uniqueIds = [...new Set(channelIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0 || deps.isStopping()) return;
    let pending = pendingAutoUnfollowByBot.get(botId);
    if (!pending) {
      pending = new Set();
      pendingAutoUnfollowByBot.set(botId, pending);
    }
    for (const id of uniqueIds) pending.add(id);

    try {
      const res = await fetch(`${deps.serverUrl}/api/community/daemon/follow`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${deps.machineKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ botId, channelIds: uniqueIds }),
        signal: AbortSignal.any([deps.stopSignal, AbortSignal.timeout(FOLLOW_HYDRATION_TIMEOUT_MS)]),
      });
      if (res.ok || res.status === 400 || res.status === 403 || res.status === 404) {
        clearPendingAutoUnfollow(botId, uniqueIds);
        if (!res.ok && !deps.isStopping()) {
          log.warn("follow auto-unfollow request rejected", { botId, channelIds: uniqueIds, status: res.status });
        }
        return;
      }
      if (!deps.isStopping()) {
        log.warn("follow auto-unfollow request failed; scheduling retry", {
          botId,
          channelIds: uniqueIds,
          status: res.status,
          attempt,
        });
        scheduleAutoUnfollowRetry(botId, attempt);
      }
    } catch (err) {
      if (!deps.isStopping()) {
        log.warn("follow auto-unfollow request errored; scheduling retry", {
          botId,
          channelIds: uniqueIds,
          attempt,
          err: err instanceof Error ? err.message : String(err),
        });
        scheduleAutoUnfollowRetry(botId, attempt);
      }
    }
  }

  function scheduleFollowHydrationRetry(epoch: number, attempt: number): void {
    if (deps.isStopping() || epoch !== deps.getRestoreEpoch()) return;
    cancelFollowHydrationRetry();
    const delayMs = followHydrationRetryDelaysMs[Math.min(attempt, followHydrationRetryDelaysMs.length - 1)]!;
    followHydrationRetryTimer = setTimeout(() => {
      followHydrationRetryTimer = null;
      void (async () => {
        if (deps.isStopping() || epoch !== deps.getRestoreEpoch()) return;
        const startMutationGen = followMutationGeneration;
        const result = await fetchBotFollowsHttp();
        if (deps.isStopping() || epoch !== deps.getRestoreEpoch()) return;
        if (result.ok) {
          if (followMutationGeneration !== startMutationGen) {
            scheduleFollowHydrationRetry(epoch, 0);
            return;
          }
          applyFollowSnapshot(result.follows);
          log.info("follow snapshot hydration recovered", {
            bots: Object.keys(result.follows).length,
            attempt: attempt + 1,
          });
          return;
        }
        if (result.retryable) {
          scheduleFollowHydrationRetry(epoch, attempt + 1);
        }
      })();
    }, delayMs);
    followHydrationRetryTimer.unref?.();
  }

  async function fetchBotFollowsHttp(
    botId?: string,
  ): Promise<
    | { ok: true; follows: Record<string, DaemonFollowedChannelEntry[]> }
    | { ok: false; retryable: boolean }
  > {
    try {
      const query = botId ? `?botId=${encodeURIComponent(botId)}` : "";
      const res = await fetch(`${deps.serverUrl}/api/community/daemon/follow${query}`, {
        method: "GET",
        headers: { authorization: `Bearer ${deps.machineKey}` },
        signal: AbortSignal.any([deps.stopSignal, AbortSignal.timeout(FOLLOW_HYDRATION_TIMEOUT_MS)]),
      });
      if (!res.ok) {
        const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
        if (!deps.isStopping()) {
          log.warn("follow snapshot fetch failed", {
            ...(botId ? { botId } : {}),
            status: res.status,
            retryable,
          });
        }
        return { ok: false, retryable };
      }
      const json = (await res.json()) as Partial<DaemonFollowListResponse>;
      if (!json || typeof json.follows !== "object" || json.follows === null || Array.isArray(json.follows)) {
        if (!deps.isStopping()) {
          log.warn("follow snapshot fetch failed", {
            ...(botId ? { botId } : {}),
            reason: "invalid_payload",
            retryable: false,
          });
        }
        return { ok: false, retryable: false };
      }
      return { ok: true, follows: json.follows };
    } catch (err) {
      if (!deps.isStopping()) {
        log.warn("follow snapshot fetch failed", {
          ...(botId ? { botId } : {}),
          err: err instanceof Error ? err.message : String(err),
          retryable: true,
        });
      }
      return { ok: false, retryable: !deps.isStopping() };
    }
  }

  const localFollowService: LocalChannelFollowService = {
    applyMutation: (input: ChannelFollowMutation) => {
      followMutationGeneration += 1;
      if (input.state === "following" && input.channelId) {
        clearPendingAutoUnfollow(input.agentId, [input.channelId]);
      }
      followWatchdogRef?.applyMutation(input);
      if (input.state === "following") {
        if (input.channelId) {
          deps.keepFollowedChannelTyping(input.agentId, input.channelId, input.channel);
        }
        return;
      }
      const channelId = input.channelId
        || typingTracker.resolveChannelId(input.agentId, input.channel);
      if (channelId && typingTracker.remove(input.agentId, channelId)) {
        deps.getChannel()?.reportAgentTypingStop?.({ agentId: input.agentId, channelId });
      }
    },
    onMessageSent: (input) => {
      const followed = followWatchdogRef?.findFollowedChannel(input.agentId, {
        channelId: input.channelId,
        channel: input.channel,
      });
      if (followed?.channelId) {
        deps.keepFollowedChannelTyping(input.agentId, followed.channelId, followed.channel);
      }
    },
  };

  return {
    localFollowService,
    getWatchdog: () => followWatchdogRef,
    initWatchdog: () => {
      followWatchdogRef = new ChannelFollowWatchdog({
        deliver: (agentId, message) => {
          const manager = deps.getManager();
          if (manager?.snapshot().agents[agentId]) {
            manager.deliver(agentId, message);
            return true;
          }
          return deps.deliverLocalMessage(agentId, message);
        },
        syncAgentFollow: async (agentId) => {
          const result = await fetchBotFollowsHttp(agentId);
          if (!result.ok) return null;
          return filterPendingAutoUnfollows(agentId, result.follows[agentId] ?? []);
        },
        onAutoUnfollow: async (agentId, entries) => {
          followMutationGeneration += 1;
          const channelIds: string[] = [];
          for (const entry of entries) {
            const channelId = entry.channelId || typingTracker.resolveChannelId(agentId, entry.channel);
            if (channelId) {
              channelIds.push(channelId);
              if (typingTracker.remove(agentId, channelId)) {
                deps.getChannel()?.reportAgentTypingStop?.({ agentId, channelId });
              }
            }
          }
          if (channelIds.length > 0) {
            await unfollowBotChannelsHttp(agentId, channelIds);
          }
        },
        ...deps.channelFollowClock,
      });
    },
    getMutationGeneration: () => followMutationGeneration,
    cancelFollowHydrationRetry,
    cancelAllAutoUnfollowRetries,
    applyFollowSnapshot,
    scheduleFollowHydrationRetry,
    fetchBotFollowsHttp,
    stop: () => {
      cancelFollowHydrationRetry();
      cancelAllAutoUnfollowRetries();
      followWatchdogRef?.stop();
    },
  };
}
