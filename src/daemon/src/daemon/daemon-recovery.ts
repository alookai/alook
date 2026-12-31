import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { DaemonFollowedChannelEntry } from "@alook/shared";
import { mapWithConcurrency } from "@alook/shared/concurrency";
import { writePrivateJsonAtomic } from "../cli/private-json-file.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import type { Logger } from "../logger.js";
import type { AgentProcessManager } from "../manager/index.js";
import {
  interruptedTurnMessage,
  markedReconnectMessage,
  type AgentMsg,
} from "../manager/manager-policy.js";
import type { DaemonBotSyncController } from "./daemon-bot-sync.js";
import {
  deliverToRegisteredAgent,
  hasLiveOrStartingSession,
  isAgentBusy,
  registerInactiveBotForDelivery,
} from "./daemon-types.js";

const RECOVERY_TTL_MS = 15 * 60_000;
const MARKED_RECONNECT_MIN_DISCONNECT_MS = 2 * 60_000;
const MARKED_RECONNECT_COOLDOWN_MS = 30 * 60_000;

interface RestoreLocalWorkOptions {
  readonly isInitialConnect?: boolean;
  readonly disconnectedDurationMs?: number;
}

const interruptedTurn = z.object({
  agentId: z.string().min(1),
  sessionId: z.string().nullable(),
  interruptedAt: z.number().nonnegative(),
});

export interface DaemonRecoveryDeps {
  serverUrl: string;
  machineKey: string;
  daemonDir?: string;
  stopSignal: AbortSignal;
  log: Logger;
  botSync: DaemonBotSyncController;
  isStopping: () => boolean;
  getManager: () => AgentProcessManager | null;
  getLocalClones?: () => LocalCloneRuntime | null;
  canDeliverBackgroundWake?: (agentId: string, source: "interrupted_turn" | "marked_reconnect") => boolean;
  now?: () => number;
  cancelFollowHydrationRetry: () => void;
  getFollowMutationGeneration: () => number;
  fetchBotFollowsHttp: () => Promise<
    | { ok: true; follows: Record<string, DaemonFollowedChannelEntry[]> }
    | { ok: false; retryable: boolean }
  >;
  applyFollowSnapshot: (follows: Record<string, DaemonFollowedChannelEntry[]>) => void;
  scheduleFollowHydrationRetry: (epoch: number, attempt: number) => void;
}

export interface DaemonRecoveryController {
  getRestoreEpoch: () => number;
  bumpServerWakeEpoch: (agentId: string) => void;
  bumpLocalMessageEpoch: (agentId: string) => void;
  deliverLocalMessage: (
    agentId: string,
    message: AgentMsg,
    kind?: "default" | "interrupted_turn" | "marked_reconnect",
  ) => Promise<boolean>;
  restoreLocalWork: (options?: RestoreLocalWorkOptions) => Promise<void>;
  resyncPendingDiagnostics: () => Promise<void>;
  clearInterruptedTurnBestEffort: (agentId: string) => void;
  snapshotInterruptedTurnsForShutdown: (manager: AgentProcessManager) => void;
}

export function createDaemonRecovery(deps: DaemonRecoveryDeps): DaemonRecoveryController {
  const { log, botSync } = deps;
  const recoveryPath = deps.daemonDir ? join(deps.daemonDir, "interrupted-turns.json") : undefined;
  let interruptedTurns: z.infer<typeof interruptedTurn>[] = [];
  const localMessageEpochs = new Map<string, number>();
  const serverWakeEpochs = new Map<string, number>();
  const inFlightMarkedRecovery = new Set<string>();
  const lastMarkedReconnectAt = new Map<string, number>();
  const now = deps.now ?? Date.now;
  let pendingMarkedReconnect = false;
  let restoreEpoch = 0;

  if (recoveryPath) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(recoveryPath, "utf8"));
      if (Array.isArray(parsed)) {
        interruptedTurns = parsed.flatMap((value) => {
          const record = interruptedTurn.safeParse(value);
          return record.success ? [record.data] : [];
        });
      }
    } catch {
      interruptedTurns = [];
    }
  }

  const persistInterruptedTurns = () => {
    if (recoveryPath) writePrivateJsonAtomic(recoveryPath, interruptedTurns);
  };
  const clearInterruptedTurn = (agentId: string) => {
    if (!interruptedTurns.some((record) => record.agentId === agentId)) return;
    const previous = interruptedTurns;
    interruptedTurns = interruptedTurns.filter((record) => record.agentId !== agentId);
    try {
      persistInterruptedTurns();
    } catch (error) {
      interruptedTurns = previous;
      throw error;
    }
  };

  const isEffectivelyBusy = (agentId: string, agent: ReturnType<AgentProcessManager["snapshot"]>["agents"][string]): boolean =>
    isAgentBusy(agent) || Boolean(deps.getLocalClones?.()?.hasWorkingClones(agentId));

  async function deliverLocalMessage(
    agentId: string,
    message: AgentMsg,
    kind: "default" | "interrupted_turn" | "marked_reconnect" = "default",
  ): Promise<boolean> {
    const manager = deps.getManager();
    const fence = botSync.writeFence?.capture(agentId);
    const isFenced = (): boolean =>
      Boolean(fence && botSync.writeFence.check(fence, { requireNotStopped: true }) !== "ok");
    if (deps.isStopping() || !botSync.hasBot(agentId) || !manager || isFenced()) return false;
    if (kind === "marked_reconnect") {
      const lastSentAt = lastMarkedReconnectAt.get(agentId);
      if (lastSentAt !== undefined && now() - lastSentAt < MARKED_RECONNECT_COOLDOWN_MS) return false;
      if (inFlightMarkedRecovery.has(agentId) || isEffectivelyBusy(agentId, manager.snapshot().agents[agentId])) return false;
      inFlightMarkedRecovery.add(agentId);
    }
    try {
      const epoch = localMessageEpochs.get(agentId);
      const wakeEpoch = serverWakeEpochs.get(agentId);
      await botSync.enrollAgent(agentId);
      let bot = botSync.getBot(agentId);
      if (deps.isStopping() || !bot || localMessageEpochs.get(agentId) !== epoch || isFenced()) return false;
      let isActiveSession = hasLiveOrStartingSession(manager, agentId);
      if (!isActiveSession && !bot.runtime) {
        try {
          await botSync.ensureBotRuntime(agentId);
        } catch (err) {
          if (!botSync.getBot(agentId) || !manager.agentRuntimeConfig?.(agentId)) throw err;
        }
        bot = botSync.getBot(agentId);
        if (deps.isStopping() || !bot || localMessageEpochs.get(agentId) !== epoch || isFenced()) return false;
        isActiveSession = hasLiveOrStartingSession(manager, agentId);
      }
      const existing = manager.snapshot().agents[agentId];
      if (kind === "interrupted_turn") {
        if (isActiveSession || isEffectivelyBusy(agentId, existing)) {
          clearInterruptedTurn(agentId);
          return false;
        }
        const record = interruptedTurns.find((item) => item.agentId === agentId);
        if (!record || now() - record.interruptedAt >= RECOVERY_TTL_MS) {
          clearInterruptedTurn(agentId);
          return false;
        }
        clearInterruptedTurn(agentId);
      } else if (kind === "marked_reconnect") {
        if (serverWakeEpochs.get(agentId) !== wakeEpoch || isEffectivelyBusy(agentId, existing)) return false;
      }
      registerInactiveBotForDelivery(
        manager,
        agentId,
        bot,
        randomUUID(),
        "Bot runtime unavailable for local recovery",
      );
      const delivered = deliverToRegisteredAgent(manager, agentId, message);
      if (kind === "marked_reconnect" && delivered) lastMarkedReconnectAt.set(agentId, now());
      return delivered;
    } finally {
      if (kind === "marked_reconnect") inFlightMarkedRecovery.delete(agentId);
    }
  }

  /**
   * Ask the server to re-check each of this machine's bots for unread work
   * and re-wake any that have some. Also returns `markedBotIds` for bots that
   * still hold visible un-cleared marks so the daemon can wake non-busy ones
   * locally. Best-effort: logged, never thrown, never blocks the rest of connect.
   */
  async function resyncPendingWakes(): Promise<{ attempted: number; markedBotIds: string[] }> {
    try {
      const res = await fetch(`${deps.serverUrl}/api/community/daemon/resync-wakes`, {
        method: "POST",
        headers: { authorization: `Bearer ${deps.machineKey}` },
        signal: AbortSignal.any([deps.stopSignal, AbortSignal.timeout(10_000)]),
      });
      if (!res.ok) throw new Error(`resync-wakes ${res.status}`);
      const json = (await res.json()) as { attempted?: number; markedBotIds?: unknown };
      const markedBotIds = Array.isArray(json.markedBotIds)
        ? json.markedBotIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : [];
      const attempted = json.attempted ?? 0;
      log.info("wake resync completed", { attempted, marked: markedBotIds.length });
      return { attempted, markedBotIds };
    } catch (err) {
      log.warn("wake resync failed", { err: err instanceof Error ? err.message : String(err) });
      return { attempted: 0, markedBotIds: [] };
    }
  }

  async function resyncPendingDiagnostics(): Promise<void> {
    try {
      const res = await fetch(`${deps.serverUrl}/api/community/daemon/resync-diagnostics`, {
        method: "POST",
        headers: { authorization: `Bearer ${deps.machineKey}` },
      });
      if (!res.ok) throw new Error(`resync-diagnostics ${res.status}`);
      const json = (await res.json()) as { pending?: number; attempted?: number; ambiguous?: number };
      log.info("diagnostics resync completed", {
        pending: json.pending ?? 0,
        attempted: json.attempted ?? 0,
        ambiguous: json.ambiguous ?? 0,
      });
    } catch (err) {
      log.warn("diagnostics resync failed", { err: err instanceof Error ? err.message : String(err) });
    }
  }

  async function restoreLocalWork(options?: RestoreLocalWorkOptions): Promise<void> {
    if (
      options === undefined
      || options.isInitialConnect === true
      || (options.disconnectedDurationMs ?? 0) >= MARKED_RECONNECT_MIN_DISCONNECT_MS
    ) {
      pendingMarkedReconnect = true;
    }
    const myRestoreEpoch = ++restoreEpoch;
    deps.cancelFollowHydrationRetry();
    const startLocalEpochs = new Map(localMessageEpochs);
    const startWakeEpochs = new Map(serverWakeEpochs);
    const followStartMutationGen = deps.getFollowMutationGeneration();
    const [warmed, resync, followResult] = await Promise.all([
      botSync.coldStartWarmup(),
      resyncPendingWakes(),
      deps.fetchBotFollowsHttp(),
    ]);
    if (!warmed || deps.isStopping() || myRestoreEpoch !== restoreEpoch) return;
    if (followResult.ok) {
      if (deps.getFollowMutationGeneration() === followStartMutationGen) {
        deps.applyFollowSnapshot(followResult.follows);
      } else {
        deps.scheduleFollowHydrationRetry(myRestoreEpoch, 0);
      }
    } else if (followResult.retryable) {
      deps.scheduleFollowHydrationRetry(myRestoreEpoch, 0);
    }
    const manager = deps.getManager();
    if (!manager) return;
    const allowMarkedReconnect = pendingMarkedReconnect;
    pendingMarkedReconnect = false;
    const interruptedByAgent = new Map<string, z.infer<typeof interruptedTurn>[]>();
    for (const record of [...interruptedTurns]) {
      const list = interruptedByAgent.get(record.agentId);
      if (list) list.push(record);
      else interruptedByAgent.set(record.agentId, [record]);
    }
    const markedSet = allowMarkedReconnect ? new Set(resync.markedBotIds) : new Set<string>();
    const agentIds = [...new Set([...interruptedByAgent.keys(), ...markedSet])];
    if (agentIds.length === 0) return;

    const markedNow = now();
    const recoverAgent = async (agentId: string) => {
      let wasRecovered = false;
      const records = interruptedByAgent.get(agentId);
      if (records) {
        for (const record of records) {
          if (deps.isStopping() || myRestoreEpoch !== restoreEpoch) return;
          const age = now() - record.interruptedAt;
          if (
            age < 0
            || age >= RECOVERY_TTL_MS
            || !botSync.hasBot(agentId)
            || hasLiveOrStartingSession(manager, agentId)
          ) {
            clearInterruptedTurn(agentId);
            continue;
          }
          if (deps.canDeliverBackgroundWake && !deps.canDeliverBackgroundWake(agentId, "interrupted_turn")) {
            continue;
          }
          try {
            const delivered = await deliverLocalMessage(
              agentId,
              interruptedTurnMessage(agentId, "daemon_restart", record.interruptedAt),
              "interrupted_turn",
            );
            if (delivered) wasRecovered = true;
          } catch (error) {
            log.warn("interrupted turn recovery failed", { agentId, error: String(error) });
          }
        }
      }
      if (wasRecovered || !markedSet.has(agentId)) return;
      if (deps.isStopping() || myRestoreEpoch !== restoreEpoch || !botSync.hasBot(agentId)) return;
      if ((localMessageEpochs.get(agentId) ?? 0) !== (startLocalEpochs.get(agentId) ?? 0)) return;
      if ((serverWakeEpochs.get(agentId) ?? 0) !== (startWakeEpochs.get(agentId) ?? 0)) return;
      if (isEffectivelyBusy(agentId, manager.snapshot().agents[agentId])) return;
      if (deps.canDeliverBackgroundWake && !deps.canDeliverBackgroundWake(agentId, "marked_reconnect")) return;
      try {
        await deliverLocalMessage(agentId, markedReconnectMessage(agentId, markedNow), "marked_reconnect");
      } catch (error) {
        log.warn("marked reconnect recovery failed", { agentId, error: String(error) });
      }
    };

    await mapWithConcurrency(
      agentIds,
      6,
      async (agentId) => {
        if (deps.isStopping() || myRestoreEpoch !== restoreEpoch) return;
        await recoverAgent(agentId);
      },
      { shouldStop: () => deps.isStopping() || myRestoreEpoch !== restoreEpoch },
    );
  }

  return {
    getRestoreEpoch: () => restoreEpoch,
    bumpServerWakeEpoch: (agentId) => {
      serverWakeEpochs.set(agentId, (serverWakeEpochs.get(agentId) ?? 0) + 1);
    },
    bumpLocalMessageEpoch: (agentId) => {
      localMessageEpochs.set(agentId, (localMessageEpochs.get(agentId) ?? 0) + 1);
    },
    deliverLocalMessage,
    restoreLocalWork,
    resyncPendingDiagnostics,
    clearInterruptedTurnBestEffort: (agentId) => {
      try {
        clearInterruptedTurn(agentId);
      } catch {
        interruptedTurns = interruptedTurns.filter((record) => record.agentId !== agentId);
        log.warn("interrupted turn cancellation persistence failed");
      }
    },
    snapshotInterruptedTurnsForShutdown: (manager) => {
      const saved = new Map(interruptedTurns.map((record) => [record.agentId, record]));
      for (const agent of manager.interruptedTurns()) {
        saved.set(agent.agentId, {
          agentId: agent.agentId,
          sessionId: agent.sessionId,
          interruptedAt: now(),
        });
      }
      interruptedTurns = [...saved.values()];
      persistInterruptedTurns();
    },
  };
}

export function createMachineIdentityVerifier(opts: {
  serverUrl: string;
  machineKey: string;
  isStopping: () => boolean;
  stopSignal: AbortSignal;
}): () => Promise<"valid" | "unauthorized" | "transient"> {
  let end = opts.serverUrl.length;
  while (end > 0 && opts.serverUrl.charCodeAt(end - 1) === 47) end -= 1;
  const baseUrl = opts.serverUrl.slice(0, end);
  return async () => {
    if (opts.isStopping() || opts.stopSignal.aborted) return "transient";
    try {
      const res = await fetch(`${baseUrl}/api/community/daemon/identity`, {
        method: "GET",
        headers: { authorization: `Bearer ${opts.machineKey}` },
        redirect: "error",
        signal: AbortSignal.any([opts.stopSignal, AbortSignal.timeout(5_000)]),
      });
      if (res.status === 401) return "unauthorized";
      if (res.status === 200) return "valid";
      return "transient";
    } catch {
      return "transient";
    }
  };
}
