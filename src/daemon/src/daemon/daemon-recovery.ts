import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { mapWithConcurrency } from "@alook/shared/concurrency";
import { writePrivateJsonAtomic } from "../cli/private-json-file.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import { stripTrailingSlashes } from "../credentials/credential-broker.js";
import type { Logger } from "../logger.js";
import type { AgentProcessManager } from "../manager/index.js";
import { interruptedTurnMessage, markedReconnectMessage, type AgentMsg } from "../manager/manager-policy.js";
import type { DaemonBotSyncController } from "./daemon-bot-sync.js";
import {
  deliverToRegisteredAgent,
  hasLiveOrStartingSession,
  isAgentBusy,
  registerInactiveBotForDelivery,
} from "./daemon-types.js";
import { createStateReconciler, fetchDaemonJson, isRetryableDaemonError } from "./state-reconciler.js";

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
  requestFollowSync?: (reason: string) => void;
  recoveryRetryDelaysMs?: readonly number[];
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
  pause?: () => void;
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
  let warmedEpoch = 0;
  let interruptedRecoveredEpoch = 0;
  let recoveredInterruptedIds = new Set<string>();
  let startLocalEpochs = new Map<string, number>();
  let startWakeEpochs = new Map<string, number>();
  const logErr = (msg: string, err: unknown) => {
    if (!deps.isStopping()) log.warn(msg, { err: err instanceof Error ? err.message : String(err) });
  };

  if (recoveryPath) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(recoveryPath, "utf8"));
      if (Array.isArray(parsed)) {
        interruptedTurns = parsed.flatMap((v) => {
          const r = interruptedTurn.safeParse(v);
          return r.success ? [r.data] : [];
        });
      }
    } catch {
      interruptedTurns = [];
    }
  }

  const persistInterruptedTurns = () => { if (recoveryPath) writePrivateJsonAtomic(recoveryPath, interruptedTurns); };
  const clearInterruptedTurn = (agentId: string) => {
    if (!interruptedTurns.some((r) => r.agentId === agentId)) return;
    const prev = interruptedTurns;
    interruptedTurns = interruptedTurns.filter((r) => r.agentId !== agentId);
    try {
      persistInterruptedTurns();
    } catch (error) {
      interruptedTurns = prev;
      throw error;
    }
  };
  const isEffectivelyBusy = (
    agentId: string,
    agent: ReturnType<AgentProcessManager["snapshot"]>["agents"][string],
  ): boolean => isAgentBusy(agent) || Boolean(deps.getLocalClones?.()?.hasWorkingClones(agentId));

  async function deliverLocalMessage(
    agentId: string,
    message: AgentMsg,
    kind: "default" | "interrupted_turn" | "marked_reconnect" = "default",
  ): Promise<boolean> {
    const manager = deps.getManager();
    const fence = botSync.writeFence?.capture(agentId);
    const isFenced = () => Boolean(fence && botSync.writeFence.check(fence, { requireNotStopped: true }) !== "ok");
    if (deps.isStopping() || !botSync.hasBot(agentId) || !manager || isFenced()) return false;
    if (kind === "marked_reconnect") {
      const last = lastMarkedReconnectAt.get(agentId);
      if (last !== undefined && now() - last < MARKED_RECONNECT_COOLDOWN_MS) return false;
      if (inFlightMarkedRecovery.has(agentId) || isEffectivelyBusy(agentId, manager.snapshot().agents[agentId])) {
        return false;
      }
      inFlightMarkedRecovery.add(agentId);
    }
    try {
      const epoch = localMessageEpochs.get(agentId);
      const wakeEpoch = serverWakeEpochs.get(agentId);
      await botSync.enrollAgent(agentId);
      let bot = botSync.getBot(agentId);
      if (deps.isStopping() || !bot || localMessageEpochs.get(agentId) !== epoch || isFenced()) return false;
      let isActive = hasLiveOrStartingSession(manager, agentId);
      if (!isActive && !bot.runtime) {
        try {
          await botSync.ensureBotRuntime(agentId);
        } catch (err) {
          if (!botSync.getBot(agentId) || !manager.agentRuntimeConfig?.(agentId)) throw err;
        }
        bot = botSync.getBot(agentId);
        if (deps.isStopping() || !bot || localMessageEpochs.get(agentId) !== epoch || isFenced()) return false;
        isActive = hasLiveOrStartingSession(manager, agentId);
      }
      const existing = manager.snapshot().agents[agentId];
      if (kind === "interrupted_turn") {
        const rec = !isActive && !isEffectivelyBusy(agentId, existing)
          ? interruptedTurns.find((item) => item.agentId === agentId)
          : undefined;
        clearInterruptedTurn(agentId);
        if (!rec || now() - rec.interruptedAt >= RECOVERY_TTL_MS) return false;
      } else if (kind === "marked_reconnect") {
        if (serverWakeEpochs.get(agentId) !== wakeEpoch || isEffectivelyBusy(agentId, existing)) return false;
      }
      registerInactiveBotForDelivery(manager, agentId, bot, randomUUID(), "Bot runtime unavailable for local recovery");
      const delivered = deliverToRegisteredAgent(manager, agentId, message);
      if (kind === "marked_reconnect" && delivered) lastMarkedReconnectAt.set(agentId, now());
      return delivered;
    } finally {
      if (kind === "marked_reconnect") inFlightMarkedRecovery.delete(agentId);
    }
  }

  const recoverAgents = async (markedBotIds: readonly string[], allowMarked: boolean, isStale: () => boolean) => {
    const manager = isStale() ? null : deps.getManager();
    if (!manager) return;
    const interruptedByAgent = new Map<string, z.infer<typeof interruptedTurn>[]>();
    for (const r of [...interruptedTurns]) {
      const list = interruptedByAgent.get(r.agentId);
      if (list) list.push(r);
      else interruptedByAgent.set(r.agentId, [r]);
    }
    const markedSet = allowMarked ? new Set(markedBotIds) : new Set<string>();
    const agentIds = [...new Set([...interruptedByAgent.keys(), ...markedSet])];
    if (agentIds.length === 0) return;

    const markedNow = now();
    await mapWithConcurrency(
      agentIds,
      6,
      async (agentId) => {
        for (const rec of interruptedByAgent.get(agentId) ?? []) {
          if (isStale()) return;
          const age = now() - rec.interruptedAt;
          const skip = age < 0
            || age >= RECOVERY_TTL_MS
            || !botSync.hasBot(agentId)
            || hasLiveOrStartingSession(manager, agentId);
          if (skip) {
            clearInterruptedTurn(agentId);
            continue;
          }
          if (deps.canDeliverBackgroundWake && !deps.canDeliverBackgroundWake(agentId, "interrupted_turn")) continue;
          try {
            const msg = interruptedTurnMessage(agentId, "daemon_restart", rec.interruptedAt);
            if (await deliverLocalMessage(agentId, msg, "interrupted_turn")) recoveredInterruptedIds.add(agentId);
          } catch (error) {
            log.warn("interrupted turn recovery failed", { agentId, error: String(error) });
          }
        }
        if (recoveredInterruptedIds.has(agentId) || !markedSet.has(agentId) || isStale() || !botSync.hasBot(agentId)) {
          return;
        }
        if ((localMessageEpochs.get(agentId) ?? 0) !== (startLocalEpochs.get(agentId) ?? 0)) return;
        if ((serverWakeEpochs.get(agentId) ?? 0) !== (startWakeEpochs.get(agentId) ?? 0)) return;
        if (isEffectivelyBusy(agentId, manager.snapshot().agents[agentId])) return;
        if (deps.canDeliverBackgroundWake && !deps.canDeliverBackgroundWake(agentId, "marked_reconnect")) return;
        try {
          await deliverLocalMessage(agentId, markedReconnectMessage(agentId, markedNow), "marked_reconnect");
        } catch (error) {
          log.warn("marked reconnect recovery failed", { agentId, error: String(error) });
        }
      },
      { shouldStop: isStale },
    );
  };

  const reconnectWakeReconciler = createStateReconciler({
    stopSignal: deps.stopSignal,
    backoffMs: deps.recoveryRetryDelaysMs,
    attemptTimeoutMs: 0,
    reconcile: async (ctx) => {
      const myEpoch = restoreEpoch;
      const isStale = () => deps.isStopping() || myEpoch !== restoreEpoch;
      if (warmedEpoch !== myEpoch) {
        const warmed = await botSync.coldStartWarmup();
        if (!warmed || ctx.signal.aborted || isStale()) return;
        warmedEpoch = myEpoch;
        recoveredInterruptedIds = new Set<string>();
        deps.requestFollowSync?.("ws_open");
      }

      let markedBotIds: string[] = [];
      let resyncOk = false;
      let retryErr: unknown = null;
      try {
        const json = await fetchDaemonJson<{ attempted?: number; markedBotIds?: unknown }>({
          serverUrl: deps.serverUrl,
          path: "/api/community/daemon/resync-wakes",
          method: "POST",
          machineKey: deps.machineKey,
          signal: ctx.signal,
          label: "resync-wakes",
        });
        markedBotIds = Array.isArray(json.markedBotIds)
          ? json.markedBotIds.filter((id): id is string => typeof id === "string" && id.length > 0)
          : [];
        log.info("wake resync completed", { attempted: json.attempted ?? 0, marked: markedBotIds.length });
        resyncOk = true;
      } catch (err) {
        if (isRetryableDaemonError(err)) retryErr = err;
        else logErr("wake resync failed", err);
      }

      if (retryErr !== null) {
        if (interruptedRecoveredEpoch !== myEpoch && !ctx.signal.aborted && !isStale()) {
          interruptedRecoveredEpoch = myEpoch;
          await recoverAgents([], false, isStale);
        }
        throw retryErr;
      }

      if (isStale()) return;
      const allowMarked = resyncOk && pendingMarkedReconnect;
      if (resyncOk) pendingMarkedReconnect = false;
      interruptedRecoveredEpoch = myEpoch;
      await recoverAgents(markedBotIds, allowMarked, isStale);
    },
    onError: (err) => logErr("wake resync failed", err),
  });

  const diagnosticsResyncReconciler = createStateReconciler({
    stopSignal: deps.stopSignal,
    backoffMs: deps.recoveryRetryDelaysMs,
    reconcile: async (ctx) => {
      const json = await fetchDaemonJson<{ pending?: number; attempted?: number; ambiguous?: number }>({
        serverUrl: deps.serverUrl,
        path: "/api/community/daemon/resync-diagnostics",
        method: "POST",
        machineKey: deps.machineKey,
        signal: ctx.signal,
        timeoutMs: 0,
        label: "resync-diagnostics",
      });
      log.info("diagnostics resync completed", {
        pending: json.pending ?? 0, attempted: json.attempted ?? 0, ambiguous: json.ambiguous ?? 0,
      });
    },
    onError: (err) => logErr("diagnostics resync failed", err),
  });

  return {
    getRestoreEpoch: () => restoreEpoch,
    bumpServerWakeEpoch: (id) => { serverWakeEpochs.set(id, (serverWakeEpochs.get(id) ?? 0) + 1); },
    bumpLocalMessageEpoch: (id) => { localMessageEpochs.set(id, (localMessageEpochs.get(id) ?? 0) + 1); },
    deliverLocalMessage,
    restoreLocalWork: async (options) => {
      const longDisconnect = (options?.disconnectedDurationMs ?? 0) >= MARKED_RECONNECT_MIN_DISCONNECT_MS;
      if (!options || options.isInitialConnect || longDisconnect) {
        pendingMarkedReconnect = true;
      }
      restoreEpoch += 1;
      startLocalEpochs = new Map(localMessageEpochs);
      startWakeEpochs = new Map(serverWakeEpochs);
      await reconnectWakeReconciler.ensureConverged("ws_open", { fresh: true, resume: true });
    },
    resyncPendingDiagnostics: async () => {
      await diagnosticsResyncReconciler.ensureConverged("ws_open", { fresh: true, resume: true });
    },
    clearInterruptedTurnBestEffort: (agentId) => {
      try {
        clearInterruptedTurn(agentId);
      } catch {
        interruptedTurns = interruptedTurns.filter((r) => r.agentId !== agentId);
        log.warn("interrupted turn cancellation persistence failed");
      }
    },
    snapshotInterruptedTurnsForShutdown: (manager) => {
      const saved = new Map(interruptedTurns.map((r) => [r.agentId, r]));
      for (const a of manager.interruptedTurns()) {
        saved.set(a.agentId, { agentId: a.agentId, sessionId: a.sessionId, interruptedAt: now() });
      }
      interruptedTurns = [...saved.values()];
      persistInterruptedTurns();
    },
    pause: () => {
      reconnectWakeReconciler.pause();
      diagnosticsResyncReconciler.pause();
    },
  };
}

export function createMachineIdentityVerifier(opts: {
  serverUrl: string;
  machineKey: string;
  isStopping: () => boolean;
  stopSignal: AbortSignal;
}): () => Promise<"valid" | "unauthorized" | "transient"> {
  const baseUrl = stripTrailingSlashes(opts.serverUrl);
  return async () => {
    if (opts.isStopping() || opts.stopSignal.aborted) return "transient";
    try {
      const res = await fetch(`${baseUrl}/api/community/daemon/identity`, {
        method: "GET",
        headers: { authorization: `Bearer ${opts.machineKey}` },
        redirect: "error",
        signal: AbortSignal.any([opts.stopSignal, AbortSignal.timeout(5_000)]),
      });
      return res.status === 401 ? "unauthorized" : res.status === 200 ? "valid" : "transient";
    } catch {
      return "transient";
    }
  };
}
