import type { DaemonFollowedChannelEntry, DaemonFollowListResponse } from "@alook/shared";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import type { Logger } from "../logger.js";
import type { AgentProcessManager } from "../manager/index.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import {
  ChannelFollowWatchdog,
  type ChannelFollowMutation,
  type ChannelFollowWatchdogOptions,
} from "./channel-follow-watchdog.js";
import { deliverToRegisteredAgent, hasLiveOrStartingSession, isAgentBusy } from "./daemon-types.js";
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
  isStopping: () => boolean;
  hasBot: (agentId: string) => boolean;
  getRestoreEpoch: () => number;
  getManager: () => AgentProcessManager | null;
  getLocalClones?: () => LocalCloneRuntime | null;
  canDeliverFollowReminder?: (agentId: string) => boolean;
  deliverLocalMessage: (agentId: string, message: AgentMsg) => Promise<boolean>;
}

export interface DaemonFollowSyncController {
  readonly localFollowService: LocalChannelFollowService;
  getWatchdog: () => ChannelFollowWatchdog | null;
  initWatchdog: () => void;
  getMutationGeneration: () => number;
  clearAgent: (agentId: string) => void;
  cancelFollowHydrationRetry: () => void;
  applyFollowSnapshot: (followSnapshot: Record<string, DaemonFollowedChannelEntry[]>) => void;
  scheduleFollowHydrationRetry: (epoch: number, attempt: number) => void;
  fetchBotFollowsHttp: (botId?: string) => Promise<
    | { ok: true; follows: Record<string, DaemonFollowedChannelEntry[]> }
    | { ok: false; retryable: boolean }
  >;
  stop: () => void;
}

export function createDaemonFollowSync(deps: DaemonFollowSyncDeps): DaemonFollowSyncController {
  const { log } = deps;
  let followWatchdogRef: ChannelFollowWatchdog | null = null;
  let followMutationGeneration = 0;
  let followHydrationRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const followHydrationRetryDelaysMs = deps.followHydrationRetryDelaysMs && deps.followHydrationRetryDelaysMs.length > 0
    ? deps.followHydrationRetryDelaysMs
    : FOLLOW_HYDRATION_RETRY_DELAYS_MS;

  function cancelFollowHydrationRetry(): void {
    if (followHydrationRetryTimer !== null) {
      clearTimeout(followHydrationRetryTimer);
      followHydrationRetryTimer = null;
    }
  }

  function applyFollowSnapshot(followSnapshot: Record<string, DaemonFollowedChannelEntry[]>): void {
    const manager = deps.getManager();
    if (!manager) return;
    const filtered: Record<string, DaemonFollowedChannelEntry[]> = {};
    const agentsSnapshot = manager.snapshot().agents;
    const localClones = deps.getLocalClones?.() ?? null;
    for (const [agentId, entries] of Object.entries(followSnapshot)) {
      if (!deps.hasBot(agentId)) continue;
      filtered[agentId] = entries;
      const busy = isAgentBusy(agentsSnapshot[agentId]) || Boolean(localClones?.hasWorkingClones(agentId));
      followWatchdogRef?.observeAgentActivity(agentId, busy);
    }
    followWatchdogRef?.hydrateAll(filtered);
  }

  function clearAgent(agentId: string): void {
    followMutationGeneration += 1;
    followWatchdogRef?.clearAgent(agentId);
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
      followWatchdogRef?.applyMutation(input);
    },
  };

  return {
    localFollowService,
    getWatchdog: () => followWatchdogRef,
    initWatchdog: () => {
      followWatchdogRef = new ChannelFollowWatchdog({
        ...(deps.canDeliverFollowReminder ? { canDeliver: deps.canDeliverFollowReminder } : {}),
        deliver: (agentId, message) => {
          if (deps.isStopping() || !deps.hasBot(agentId)) return false;
          const manager = deps.getManager();
          if (manager && hasLiveOrStartingSession(manager, agentId)) {
            return deliverToRegisteredAgent(manager, agentId, message);
          }
          return deps.deliverLocalMessage(agentId, message);
        },
        syncAgentFollow: async (agentId) => {
          if (deps.isStopping() || !deps.hasBot(agentId)) return [];
          const result = await fetchBotFollowsHttp(agentId);
          if (!result.ok) return null;
          if (deps.isStopping() || !deps.hasBot(agentId)) return [];
          return result.follows[agentId] ?? [];
        },
        ...deps.channelFollowClock,
      });
    },
    getMutationGeneration: () => followMutationGeneration,
    clearAgent,
    cancelFollowHydrationRetry,
    applyFollowSnapshot,
    scheduleFollowHydrationRetry,
    fetchBotFollowsHttp,
    stop: () => {
      cancelFollowHydrationRetry();
      followWatchdogRef?.stop();
    },
  };
}
