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
import { buildBotRuntimeConfig, isAgentBusy, shouldKeepExistingRuntimeConfig } from "./daemon-types.js";

const RECOVERY_TTL_MS = 15 * 60_000;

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
  restoreLocalWork: () => Promise<void>;
  resyncPendingDiagnostics: () => Promise<void>;
  clearInterruptedTurnBestEffort: (agentId: string) => void;
  snapshotInterruptedTurnsForShutdown: (manager: AgentProcessManager) => void;
}

export function deliverToRegisteredAgent(
  manager: AgentProcessManager,
  agentId: string,
  message: AgentMsg,
): boolean {
  return (
    manager.deliver(agentId, message)
    || Boolean(manager.snapshot().agents[agentId]?.inbox.some((m) => m.id === message.id))
  );
}

export function createDaemonRecovery(deps: DaemonRecoveryDeps): DaemonRecoveryController {
  const { log, botSync } = deps;
  const recoveryPath = deps.daemonDir ? join(deps.daemonDir, "interrupted-turns.json") : undefined;
  let interruptedTurns: z.infer<typeof interruptedTurn>[] = [];
  const localMessageEpochs = new Map<string, number>();
  const serverWakeEpochs = new Map<string, number>();
  const inFlightMarkedRecovery = new Set<string>();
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
    if (deps.isStopping() || !botSync.hasBot(agentId) || !manager) return false;
    if (kind === "marked_reconnect") {
      if (inFlightMarkedRecovery.has(agentId) || isEffectivelyBusy(agentId, manager.snapshot().agents[agentId])) return false;
      inFlightMarkedRecovery.add(agentId);
    }
    try {
      const epoch = localMessageEpochs.get(agentId);
      const wakeEpoch = serverWakeEpochs.get(agentId);
      await botSync.enrollAgent(agentId);
      let bot = botSync.getBot(agentId);
      if (deps.isStopping() || !bot || localMessageEpochs.get(agentId) !== epoch) return false;
      let hasLiveSession = manager.hasLiveSession(agentId);
      if (!hasLiveSession && !bot.runtime) {
        await botSync.ensureBotRuntime(agentId);
        bot = botSync.getBot(agentId);
        if (deps.isStopping() || !bot || localMessageEpochs.get(agentId) !== epoch) return false;
        hasLiveSession = manager.hasLiveSession(agentId);
      }
      const existing = manager.snapshot().agents[agentId];
      if (kind === "interrupted_turn") {
        if (hasLiveSession || isEffectivelyBusy(agentId, existing)) { clearInterruptedTurn(agentId); return false; }
        const record = interruptedTurns.find((item) => item.agentId === agentId);
        if (!record || Date.now() - record.interruptedAt >= RECOVERY_TTL_MS) {
          clearInterruptedTurn(agentId);
          return false;
        }
        clearInterruptedTurn(agentId);
      } else if (kind === "marked_reconnect") {
        if (serverWakeEpochs.get(agentId) !== wakeEpoch || isEffectivelyBusy(agentId, existing)) return false;
      }
      if (!hasLiveSession) {
        if (!bot.runtime) throw new Error("Bot runtime unavailable for local recovery");
        const nextConfig = buildBotRuntimeConfig({ ...bot, runtime: bot.runtime });
        const keepExistingConfig = Boolean(
          existing && shouldKeepExistingRuntimeConfig(manager.agentRuntimeConfig?.(agentId), nextConfig),
        );
        if (!keepExistingConfig) manager.forgetAgent?.(agentId);
        manager.register(agentId, {
          ...(keepExistingConfig ? {} : { runtimeConfig: nextConfig }),
          launchId: randomUUID(),
        });
      }
      return deliverToRegisteredAgent(manager, agentId, message);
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

  async function restoreLocalWork(): Promise<void> {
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
    const interruptedByAgent = new Map<string, z.infer<typeof interruptedTurn>[]>();
    for (const record of [...interruptedTurns]) {
      const list = interruptedByAgent.get(record.agentId);
      if (list) list.push(record);
      else interruptedByAgent.set(record.agentId, [record]);
    }
    const markedSet = new Set(resync.markedBotIds);
    const agentIds = [...new Set([...interruptedByAgent.keys(), ...markedSet])];
    if (agentIds.length === 0) return;

    const markedNow = Date.now();
    const recoverAgent = async (agentId: string) => {
      let wasRecovered = false;
      const records = interruptedByAgent.get(agentId);
      if (records) {
        for (const record of records) {
          if (deps.isStopping() || myRestoreEpoch !== restoreEpoch) return;
          const age = Date.now() - record.interruptedAt;
          if (
            age < 0
            || age >= RECOVERY_TTL_MS
            || !botSync.hasBot(agentId)
            || manager.hasLiveSession(agentId)
          ) {
            clearInterruptedTurn(agentId);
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
          interruptedAt: Date.now(),
        });
      }
      interruptedTurns = [...saved.values()];
      persistInterruptedTurns();
    },
  };
}
