import {
  readBuiltinProviderQuota,
  supportsBuiltinQuotaPolling,
  UNAUTHORIZED_QUOTA_BACKOFF_MS,
} from "@alook/agent-driver/host";
import type {
  BuiltinBackendId,
  ProviderQuotaObservation,
  TokenUsageDelta,
  TokenUsageIdentity,
  TokenUsageModelDelta,
} from "@alook/agent-driver";
import {
  isProviderQuotaBackend,
  tokenUsageCapability,
  type HostAgentActivity,
  type ProviderQuotaSnapshot,
} from "@alook/shared";
import type { Logger } from "../logger.js";
import type { AgentProcessManager, AgentRouter } from "../manager/index.js";
import type { WsControlChannel } from "../server/ws-control-channel.js";
import { ActiveRuntimeTracker, DailyTokenUsageStore, WorkThreadDailyUsageStore, fingerprintWorkThreadUsageWindow } from "../telemetry/index.js";
import type { WorkThreadRuntimeAttribution, WorkThreadTokenUsageEvent } from "../work-threads/turn-telemetry.js";
import type { CreateDaemonOptions } from "./daemon-types.js";

export interface DaemonTelemetryDeps {
  opts: Pick<CreateDaemonOptions, "providerQuotaReader" | "sessionFactory" | "runtimeReport" | "activityReassertMs">;
  workingDirectoryBase: string;
  log: Logger;
  isStopping: () => boolean;
  getManager: () => AgentProcessManager | null;
  getChannel: () => WsControlChannel | null;
  getRouter: () => AgentRouter | null;
  getWorkThreads?: () => { getThreadRuntimeAttribution: (channelId: string) => WorkThreadRuntimeAttribution | null } | null;
}

export interface DaemonTelemetryController {
  readonly dailyTokenUsage: DailyTokenUsageStore;
  readonly workThreadDailyUsage: WorkThreadDailyUsageStore;
  readonly activeRuntimeTracker: ActiveRuntimeTracker;
  readonly workThreadActiveRuntimeTracker: ActiveRuntimeTracker;
  providerQuotaSnapshots: () => ProviderQuotaSnapshot[];
  refreshMachineQuota: (backend: string | undefined) => void;
  refreshMachineQuotas: () => void;
  observeSuccessfulTurn: (backend: string | undefined) => void;
  startQuotaRefreshTimer: () => void;
  stopQuotaRefreshTimer: () => void;
  clearTokenUsageAvailability: (agentId: string) => void;
  setTokenUsageAvailability: (info: {
    agentId: string;
    backendId: BuiltinBackendId;
    status: "available" | "unavailable";
  }) => void;
  recordTokenUsage: (info: {
    agentId: string;
    backendId: BuiltinBackendId;
    usage: TokenUsageDelta;
    model?: string | null;
    byModel?: readonly TokenUsageModelDelta[];
    identity?: TokenUsageIdentity;
  }) => void;
  recordWorkThreadTokenUsage: (info: WorkThreadTokenUsageEvent) => void;
  observeWorkThreadActivity: (channelId: string, active: boolean, attribution?: WorkThreadRuntimeAttribution) => void;
  reportWorkThreadUsage: () => void;
  resetWorkThreadUsageSync: () => void;
  handleProviderQuota: (info: {
    agentId: string;
    backendId: BuiltinBackendId;
    quota: ProviderQuotaObservation;
  }) => void;
  reportAgentActivity: (info: { agentId: string; state: HostAgentActivity["state"] }) => void;
  startActivityReassert: (agentId: string) => void;
  stopActivityReassert: (agentId: string) => void;
  stopAllActivityReasserts: () => void;
  resyncActivities: () => Promise<HostAgentActivity[]>;
  sealAndDrain: () => Promise<void>;
}

export function createDaemonTelemetry(deps: DaemonTelemetryDeps): DaemonTelemetryController {
  const { opts, log } = deps;
  const dailyTokenUsage = new DailyTokenUsageStore(deps.workingDirectoryBase);
  const workThreadDailyUsage = new WorkThreadDailyUsageStore(deps.workingDirectoryBase);
  const activeWorkThreads = new Set<string>();
  let lastSentWorkThreadUsageFingerprint: string | null = null;
  let workThreadUsageDirty = false;
  let workThreadUsageSyncGen = 0;
  let workThreadUsageReportTail: Promise<void> = Promise.resolve();
  let usageSealed = false;
  const telemetryTasks = new Set<Promise<unknown>>();
  const trackTelemetry = <T>(task: Promise<T>): Promise<T> => {
    telemetryTasks.add(task);
    void task.then(() => telemetryTasks.delete(task), () => telemetryTasks.delete(task));
    return task;
  };

  const providerQuotaReader = opts.providerQuotaReader
    ?? (opts.sessionFactory ? async () => null : readBuiltinProviderQuota);
  const providerQuotaByBackend = new Map<
    ProviderQuotaSnapshot["agentBackendId"],
    { snapshot: ProviderQuotaSnapshot; readAt: number }
  >();
  const authFailureBackoffByBackend = new Map<
    BuiltinBackendId,
    { failures: number; retryAfterMs: number }
  >();
  const authRecoveryGenByBackend = new Map<BuiltinBackendId, number>();

  const clearReaderAuthBackoff = (backend: BuiltinBackendId): void => {
    const reader = providerQuotaReader as { clearAuthBackoff?: (backend?: BuiltinBackendId) => void };
    reader.clearAuthBackoff?.(backend);
  };
  const clearAuthFailureBackoff = (backend: BuiltinBackendId): void => {
    authRecoveryGenByBackend.set(backend, (authRecoveryGenByBackend.get(backend) ?? 0) + 1);
    authFailureBackoffByBackend.delete(backend);
    clearReaderAuthBackoff(backend);
  };
  const updateAuthFailureBackoff = (
    backend: BuiltinBackendId,
    observation: ProviderQuotaObservation,
    startedAtGen?: number,
  ): void => {
    if (observation.status === "error" && observation.code === "unauthorized") {
      if (startedAtGen !== undefined && (authRecoveryGenByBackend.get(backend) ?? 0) !== startedAtGen) {
        return;
      }
      const failures = (authFailureBackoffByBackend.get(backend)?.failures ?? 0) + 1;
      const delayIndex = Math.min(failures - 1, UNAUTHORIZED_QUOTA_BACKOFF_MS.length - 1);
      const delayMs = UNAUTHORIZED_QUOTA_BACKOFF_MS[delayIndex]!;
      authFailureBackoffByBackend.set(backend, {
        failures,
        retryAfterMs: Date.now() + delayMs,
      });
      return;
    }
    authFailureBackoffByBackend.delete(backend);
  };
  const requestReadyQuotaResend = (quotas?: ProviderQuotaSnapshot[]): void => {
    if (deps.isStopping()) return;
    const router = deps.getRouter();
    const channel = deps.getChannel();
    if (router && channel) {
      channel.sendReady?.({ ...router.buildReady(), ...(quotas ? { providerQuotas: quotas } : {}) });
    }
  };
  const recordProviderQuota = (
    backendId: ProviderQuotaSnapshot["agentBackendId"],
    quota: ProviderQuotaObservation,
  ): void => {
    const previous = providerQuotaByBackend.get(backendId);
    const snapshot: ProviderQuotaSnapshot = {
      agentBackendId: backendId,
      observation: structuredClone(quota) as ProviderQuotaSnapshot["observation"],
    };
    providerQuotaByBackend.set(backendId, { snapshot, readAt: Date.now() });
    if (previous && previous.snapshot.observation.sourceEpoch !== quota.sourceEpoch) {
      requestReadyQuotaResend([structuredClone(snapshot)]);
    }
  };

  const activeRuntimeTracker = new ActiveRuntimeTracker({
    recordSegment: (botId, startMs, endMs, attribution) => {
      if (usageSealed) return;
      return trackTelemetry(dailyTokenUsage.recordActiveDuration(botId, startMs, endMs, attribution));
    },
    resolveAttribution: (botId) => ({
      backendId: deps.getManager()?.agentBackendId(botId) ?? null,
      model: deps.getManager()?.agentCurrentModel(botId) ?? null,
    }),
    onError: (agentId) => {
      log.warn("daily active runtime persistence failed", { agentId });
    },
  });

  const workThreadActiveRuntimeTracker = new ActiveRuntimeTracker({
    recordSegment: (_channelId, startMs, endMs, attribution) => {
      if (usageSealed) return;
      return trackTelemetry(workThreadDailyUsage.recordActiveDuration(startMs, endMs, attribution));
    },
    resolveAttribution: (channelId) => deps.getWorkThreads?.()?.getThreadRuntimeAttribution(channelId) ?? {},
    onError: (channelId) => {
      log.warn("work thread daily active runtime persistence failed", { channelId });
    },
  });

  const reportWorkThreadUsage = (): void => {
    if (deps.isStopping() || !workThreadDailyUsage.hasAnyUsage()) return;
    workThreadUsageReportTail = workThreadUsageReportTail
      .then(async () => {
        if (deps.isStopping() || !workThreadDailyUsage.hasAnyUsage()) return;
        const channel = deps.getChannel();
        if (!channel?.reportMachineTelemetry) return;
        const capturedGen = workThreadUsageSyncGen;
        const window = await workThreadDailyUsage.usageWindow();
        if (deps.isStopping() || window.snapshots.length === 0) return;
        const fingerprint = fingerprintWorkThreadUsageWindow(window);
        if (workThreadUsageSyncGen === capturedGen && fingerprint === lastSentWorkThreadUsageFingerprint) {
          workThreadUsageDirty = false;
          return;
        }
        const sent = channel.reportMachineTelemetry({
          usageTimeZone: window.usageTimeZone,
          usageDay: window.usageDay,
          workThreadUsage: window.snapshots,
        });
        if (sent && workThreadUsageSyncGen === capturedGen) {
          lastSentWorkThreadUsageFingerprint = fingerprint;
          workThreadUsageDirty = false;
        } else if (sent) {
          reportWorkThreadUsage();
        }
      })
      .catch(() => {
        log.warn("work thread daily token usage report failed");
      });
  };

  const providerQuotaSnapshot = (
    backend: ProviderQuotaSnapshot["agentBackendId"],
  ): ProviderQuotaSnapshot | undefined => {
    const saved = providerQuotaByBackend.get(backend);
    if (!saved) return undefined;
    const snapshot = structuredClone(saved.snapshot);
    if (snapshot.observation.status === "available") {
      snapshot.observation.freshForSeconds -= Math.floor(Math.max(0, Date.now() - saved.readAt) / 1_000);
      if (snapshot.observation.freshForSeconds <= 0) return undefined;
    }
    return snapshot;
  };
  const providerQuotaSnapshots = (): ProviderQuotaSnapshot[] =>
    [...providerQuotaByBackend.keys()].flatMap((backend) => {
      const snapshot = providerQuotaSnapshot(backend);
      return snapshot ? [snapshot] : [];
    });
  const refreshMachineQuota = (backend: string | undefined): void => {
    if (deps.isStopping() || !supportsBuiltinQuotaPolling(backend)) return;
    const authBackoff = authFailureBackoffByBackend.get(backend);
    if (authBackoff && Date.now() < authBackoff.retryAfterMs) return;
    const startedAtGen = authRecoveryGenByBackend.get(backend) ?? 0;
    // Best-effort read-only background quota poll: results are discarded once
    // stopping is true, so never register in telemetryTasks or block stop().
    void providerQuotaReader(backend).then((observed) => {
      if (deps.isStopping() || !observed) return;
      updateAuthFailureBackoff(backend, observed, startedAtGen);
      recordProviderQuota(backend, observed);
      const snapshot = providerQuotaSnapshot(backend);
      if (snapshot) requestReadyQuotaResend([snapshot]);
    }).catch(() => { log.warn("machine quota read failed", { backend }); });
  };
  const observeSuccessfulTurn = (backend: string | undefined): void => {
    if (!supportsBuiltinQuotaPolling(backend)) return;
    clearAuthFailureBackoff(backend);
  };

  const tokenUsageAvailability = new Map<
    string,
    { backendId: BuiltinBackendId; status: "available" | "unavailable" }
  >();
  const syncActivityPayload = (
    info: { agentId: string; state: HostAgentActivity["state"] },
  ): HostAgentActivity => {
    const modelObservation = deps.getManager()?.modelReportFor(info.agentId);
    return {
      ...info,
      ...(modelObservation ? { modelObservation } : {}),
    };
  };
  const activityPayload = async (
    info: { agentId: string; state: HostAgentActivity["state"] },
    optsPayload?: { includeDirtyWorkThreadUsage?: boolean },
  ): Promise<{ payload: HostAgentActivity; workThreadUsageFingerprint?: string }> => {
    if (info.state !== "idle") return { payload: syncActivityPayload(info) };
    const backendId = deps.getManager()?.agentBackendId(info.agentId) ?? undefined;
    const quota = isProviderQuotaBackend(backendId)
      ? providerQuotaSnapshot(backendId)
      : undefined;
    const supportsTokenUsage = backendId !== undefined && tokenUsageCapability(backendId) === "supported";
    const rawUsageWindow = await dailyTokenUsage.usageWindow(info.agentId);
    const usageWindow = rawUsageWindow && (supportsTokenUsage || rawUsageWindow.snapshots.length > 0)
      ? rawUsageWindow
      : null;
    if (
      usageWindow
      && supportsTokenUsage
      && tokenUsageAvailability.get(info.agentId)?.backendId === backendId
      && tokenUsageAvailability.get(info.agentId)?.status === "unavailable"
    ) {
      const existingToday = usageWindow.snapshots.find((snapshot) => snapshot.day === usageWindow.usageDay);
      const existingActiveMs = existingToday?.metrics.activeMs;
      const existingBreakdowns = existingToday?.breakdowns
        ?.filter((entry) => entry.metrics.activeMs !== undefined && entry.metrics.activeMs !== null)
        .map((entry) => ({
          backendId: entry.backendId,
          model: entry.model,
          metrics: { input: null, output: null, cache: null, activeMs: entry.metrics.activeMs },
        }));
      usageWindow.snapshots = usageWindow.snapshots.filter((snapshot) => snapshot.day !== usageWindow.usageDay);
      usageWindow.snapshots.push({
        botId: info.agentId,
        day: usageWindow.usageDay,
        metrics: {
          input: null,
          output: null,
          cache: null,
          ...(existingActiveMs !== undefined ? { activeMs: existingActiveMs } : {}),
        },
        ...(existingBreakdowns && existingBreakdowns.length > 0 ? { breakdowns: existingBreakdowns } : {}),
      });
    }
    let workThreadUsage: HostAgentActivity["workThreadUsage"];
    let workThreadUsageFingerprint: string | undefined;
    let calendarTimeZone = usageWindow?.usageTimeZone;
    let calendarDay = usageWindow?.usageDay;
    if (optsPayload?.includeDirtyWorkThreadUsage && workThreadUsageDirty && workThreadDailyUsage.hasAnyUsage()) {
      const wtWindow = await workThreadDailyUsage.usageWindow();
      if (wtWindow.snapshots.length > 0) {
        const wtFingerprint = fingerprintWorkThreadUsageWindow(wtWindow);
        const calendarCompatible = !usageWindow
          || (usageWindow.usageTimeZone === wtWindow.usageTimeZone && usageWindow.usageDay === wtWindow.usageDay);
        if (calendarCompatible && wtFingerprint !== lastSentWorkThreadUsageFingerprint) {
          workThreadUsage = wtWindow.snapshots;
          workThreadUsageFingerprint = wtFingerprint;
          calendarTimeZone ??= wtWindow.usageTimeZone;
          calendarDay ??= wtWindow.usageDay;
        }
      }
    }
    return {
      payload: {
        ...syncActivityPayload(info),
        ...(calendarTimeZone && calendarDay ? {
          usageTimeZone: calendarTimeZone,
          usageDay: calendarDay,
        } : {}),
        ...(usageWindow && usageWindow.snapshots.length > 0 ? { dailyUsage: usageWindow.snapshots } : {}),
        ...(workThreadUsage ? { workThreadUsage } : {}),
        ...(quota ? { quota: structuredClone(quota) } : {}),
      },
      ...(workThreadUsageFingerprint ? { workThreadUsageFingerprint } : {}),
    };
  };

  const activityReportTails = new Map<string, Promise<void>>();
  const activityReportGenerations = new Map<string, number>();
  const reportAgentActivity = (info: { agentId: string; state: HostAgentActivity["state"] }): void => {
    const channel = deps.getChannel();
    if (!channel || deps.isStopping()) return;
    const gen = (activityReportGenerations.get(info.agentId) ?? 0) + 1;
    activityReportGenerations.set(info.agentId, gen);
    if (info.state !== "idle") {
      void channel.reportAgentActivity(syncActivityPayload(info), { syncWakeCoordinator: false });
      return;
    }
    const prior = activityReportTails.get(info.agentId) ?? Promise.resolve();
    const next = prior
      .then(async () => {
        if (deps.isStopping() || activityReportGenerations.get(info.agentId) !== gen) return;
        const wtSyncGen = workThreadUsageSyncGen;
        const built = await activityPayload(info, { includeDirtyWorkThreadUsage: true });
        if (deps.isStopping() || activityReportGenerations.get(info.agentId) !== gen) return;
        const canRecordSent = channel.status === "open";
        await channel.reportAgentActivity(built.payload, { syncWakeCoordinator: false });
        if (canRecordSent && built.workThreadUsageFingerprint && workThreadUsageSyncGen === wtSyncGen) {
          lastSentWorkThreadUsageFingerprint = built.workThreadUsageFingerprint;
          workThreadUsageDirty = false;
        }
      })
      .catch(() => {
        log.warn("agent activity telemetry report failed", { agentId: info.agentId, state: info.state });
      });
    activityReportTails.set(info.agentId, next);
    void next.finally(() => {
      if (activityReportTails.get(info.agentId) === next) activityReportTails.delete(info.agentId);
    });
  };

  const reportTelemetryForIdleAgent = (agentId: string): void => {
    if (deps.isStopping()) return;
    if (deps.getManager()?.agentActivity(agentId) === "idle") {
      reportAgentActivity({ agentId, state: "idle" });
    }
  };

  const refreshMachineQuotas = (): void => {
    if (deps.isStopping()) return;
    for (const runtime of opts.runtimeReport) {
      if (runtime.status === "healthy") refreshMachineQuota(runtime.id);
    }
  };
  let quotaRefreshTimer: ReturnType<typeof setInterval> | null = null;
  const activityReassertTimers = new Map<string, ReturnType<typeof setInterval>>();
  const activityReassertMs = Math.max(1, opts.activityReassertMs ?? 30_000);

  // Level-triggered activity self-heal (only active while an agent is starting
  // or running — zero timers while idle). Re-sends the manager's current live
  // activity every 30s so a dropped edge-triggered `agent_activity` frame
  // cannot leave the server/UI stranded on a stale state.
  const stopActivityReassert = (agentId: string): void => {
    const timer = activityReassertTimers.get(agentId);
    if (timer) {
      clearInterval(timer);
      activityReassertTimers.delete(agentId);
    }
  };
  const startActivityReassert = (agentId: string): void => {
    if (deps.isStopping() || activityReassertTimers.has(agentId)) return;
    const timer = setInterval(() => {
      if (deps.isStopping()) {
        stopActivityReassert(agentId);
        return;
      }
      const state = deps.getManager()?.agentActivity(agentId);
      if (state === "starting" || state === "running") {
        reportAgentActivity({ agentId, state });
      } else {
        stopActivityReassert(agentId);
      }
    }, activityReassertMs);
    timer.unref?.();
    activityReassertTimers.set(agentId, timer);
  };
  const stopAllActivityReasserts = (): void => {
    for (const timer of activityReassertTimers.values()) {
      clearInterval(timer);
    }
    activityReassertTimers.clear();
  };

  return {
    dailyTokenUsage,
    workThreadDailyUsage,
    activeRuntimeTracker,
    workThreadActiveRuntimeTracker,
    providerQuotaSnapshots,
    refreshMachineQuota,
    refreshMachineQuotas,
    observeSuccessfulTurn,
    startQuotaRefreshTimer: () => {
      if (quotaRefreshTimer) return;
      quotaRefreshTimer = setInterval(refreshMachineQuotas, 300_000);
      quotaRefreshTimer.unref?.();
    },
    stopQuotaRefreshTimer: () => {
      if (quotaRefreshTimer) {
        clearInterval(quotaRefreshTimer);
        quotaRefreshTimer = null;
      }
    },
    clearTokenUsageAvailability: (agentId) => {
      tokenUsageAvailability.delete(agentId);
    },
    setTokenUsageAvailability: ({ agentId, backendId, status }) => {
      tokenUsageAvailability.set(agentId, { backendId, status });
      reportTelemetryForIdleAgent(agentId);
    },
    recordTokenUsage: ({ agentId, backendId, usage, model, byModel, identity }) => {
      if (usageSealed) return;
      const resolvedModel = model ?? deps.getManager()?.agentCurrentModel(agentId) ?? null;
      void trackTelemetry(dailyTokenUsage.record(agentId, usage, identity, {
        backendId,
        model: resolvedModel,
        ...(byModel && byModel.length > 0 ? { byModel } : {}),
      })
        .then(() => reportTelemetryForIdleAgent(agentId))
        .catch(() => {
          log.warn("daily token usage persistence failed", { agentId });
        }));
    },
    recordWorkThreadTokenUsage: ({ channelId, backendId, usage, model, byModel, identity }) => {
      if (usageSealed) return;
      workThreadUsageDirty = true;
      workThreadUsageSyncGen += 1;
      const resolvedModel = model ?? deps.getWorkThreads?.()?.getThreadRuntimeAttribution(channelId)?.model ?? null;
      void trackTelemetry(workThreadDailyUsage.record(usage, identity, {
        backendId,
        model: resolvedModel,
        ...(byModel && byModel.length > 0 ? { byModel } : {}),
      })
        .then(() => {
          if (!activeWorkThreads.has(channelId)) {
            reportWorkThreadUsage();
          }
        })
        .catch(() => {
          log.warn("work thread daily token usage persistence failed", { channelId });
        }));
    },
    observeWorkThreadActivity: (channelId, active, attribution) => {
      if (active) {
        activeWorkThreads.add(channelId);
        void workThreadActiveRuntimeTracker.observeActivity(channelId, "running", attribution);
        return;
      }
      activeWorkThreads.delete(channelId);
      workThreadUsageDirty = true;
      workThreadUsageSyncGen += 1;
      void workThreadActiveRuntimeTracker.observeActivity(channelId, "idle", attribution)
        .finally(() => {
          reportWorkThreadUsage();
        });
    },
    reportWorkThreadUsage,
    resetWorkThreadUsageSync: () => {
      workThreadUsageSyncGen += 1;
      lastSentWorkThreadUsageFingerprint = null;
      if (workThreadDailyUsage.hasAnyUsage()) {
        workThreadUsageDirty = true;
      }
    },
    handleProviderQuota: ({ agentId, backendId, quota }) => {
      if (!isProviderQuotaBackend(backendId)) return;
      if (supportsBuiltinQuotaPolling(backendId)) {
        if (quota.status === "error" && quota.code === "unauthorized") {
          updateAuthFailureBackoff(backendId, quota);
        } else {
          clearAuthFailureBackoff(backendId);
        }
      }
      recordProviderQuota(backendId, quota);
      reportTelemetryForIdleAgent(agentId);
    },
    reportAgentActivity,
    startActivityReassert,
    stopActivityReassert,
    stopAllActivityReasserts,
    resyncActivities: () => {
      const manager = deps.getManager();
      if (deps.isStopping() || !manager) return Promise.resolve([]);
      return trackTelemetry((async () => {
        const results = await Promise.allSettled(
          manager.liveAgentActivities().map((info) => activityPayload(info).then((built) => built.payload)),
        );
        const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (failed) throw failed.reason;
        const activities = results.map((result) => (result as PromiseFulfilledResult<HostAgentActivity>).value);
        // Telemetry enrichment can await local I/O.
        // Do not let an activity snapshot captured at connect overwrite a newer
        // live state transition that was sent while that work was in flight.
        return deps.isStopping() ? [] : activities.filter(
          (activity) => manager.agentActivity(activity.agentId) === activity.state,
        );
      })());
    },
    sealAndDrain: async () => {
      usageSealed = true;
      await Promise.allSettled([...telemetryTasks, ...activityReportTails.values(), workThreadUsageReportTail]);
    },
  };
}
