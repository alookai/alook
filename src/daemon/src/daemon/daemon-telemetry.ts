import { existsSync } from "node:fs";
import { join } from "node:path";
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
import { sanitizeChildEnv } from "@alook/shared/child-env";
import type { AccountAutoSwitchCoordinator } from "../accounts/account-autoswitch.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import { injectSystemProxyEnv } from "./system-proxy.js";
import type { Logger } from "../logger.js";
import type { AgentProcessManager, AgentRouter } from "../manager/index.js";
import type { WsControlChannel } from "../server/ws-control-channel.js";
import {
  ActiveRuntimeTracker,
  DailyTokenUsageStore,
  OpTelemetryBuffer,
  WorkThreadDailyUsageStore,
  fingerprintWorkThreadUsageWindow,
  parentRuntimeWorkerKey,
  type DaemonOpEvent,
} from "../telemetry/index.js";
import type { WorkThreadRuntimeAttribution, WorkThreadTokenUsageEvent } from "../work-threads/turn-telemetry.js";
import type { CreateDaemonOptions } from "./daemon-types.js";

export interface DaemonTelemetryDeps {
  opts: Pick<CreateDaemonOptions, "providerQuotaReader" | "sessionFactory" | "runtimeReport" | "activityReassertMs">;
  workingDirectoryBase: string;
  telemetryDir?: string;
  legacyTelemetryDir?: string;
  log: Logger;
  isStopping: () => boolean;
  getManager: () => AgentProcessManager | null;
  getLocalClones?: () => LocalCloneRuntime | null;
  getChannel: () => WsControlChannel | null;
  getRouter: () => AgentRouter | null;
  getWorkThreads?: () => { getThreadRuntimeAttribution: (channelId: string) => WorkThreadRuntimeAttribution | null } | null;
  accountCoordinator?: Pick<
    AccountAutoSwitchCoordinator,
    "resolveActiveQuotaReadTarget" | "isActiveAccount" | "tagObservation" | "observeActiveQuota"
  >;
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
  recordOpTelemetry: (event: DaemonOpEvent) => void;
  incrementOpCounter: (key: string, base: Omit<DaemonOpEvent, "value">, delta?: number) => void;
  recordPiiTelemetry: (event: { outcome: "blocked" | "timeout" | "error"; code?: string }) => void;
  recordWsControlTelemetry: (
    event: { kind: "reconnect"; attempt: number; durationMs: number } | { kind: "pong_timeout" },
  ) => void;
  flushOpTelemetry: () => boolean;
  startOpTelemetryTimer: () => void;
  stopOpTelemetryTimer: () => void;
  handleProviderQuota: (info: {
    agentId: string;
    backendId: BuiltinBackendId;
    quota: ProviderQuotaObservation;
    accountId?: string | null;
  }) => void;
  applyAccountSwitchedQuota: (backend: BuiltinBackendId, observation: ProviderQuotaObservation | null) => void;
  reportAgentActivity: (info: { agentId: string; state: HostAgentActivity["state"] }) => void;
  reportClonesSnapshot: (agentId: string) => void;
  syncDailyUsage: (agentId: string) => void;
  startActivityReassert: (agentId: string) => void;
  stopActivityReassert: (agentId: string) => void;
  stopAllActivityReasserts: () => void;
  activeAgentIds: () => string[];
  resyncActivities: () => Promise<HostAgentActivity[]>;
  sealAndDrain: () => Promise<void>;
}

const SAFE_BOT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function hasLocalBotState(dir: string, botId: string): boolean {
  return SAFE_BOT_ID_RE.test(botId)
    && (
      existsSync(join(dir, botId, "pii"))
      || existsSync(join(dir, "vouchers", botId))
      || existsSync(join(dir, "local-clones", `${botId}.clones.json`))
      || existsSync(join(dir, "local-clones", `${botId}.jsonl`))
    );
}

function hasLocalWorkThreadState(dir: string): boolean {
  return existsSync(join(dir, "work_threads", "pii"))
    || existsSync(join(dir, "vouchers-work-threads"));
}

export function createDaemonTelemetry(deps: DaemonTelemetryDeps): DaemonTelemetryController {
  const { opts, log } = deps;
  const telemetryDir = deps.telemetryDir ?? deps.workingDirectoryBase;
  const dailyTokenUsage = new DailyTokenUsageStore(
    telemetryDir,
    undefined,
    undefined,
    undefined,
    deps.legacyTelemetryDir
      ? {
        legacyDir: deps.legacyTelemetryDir,
        includeLegacyBot: (botId) => hasLocalBotState(telemetryDir, botId),
      }
      : undefined,
  );
  const workThreadDailyUsage = new WorkThreadDailyUsageStore(
    telemetryDir,
    undefined,
    undefined,
    deps.legacyTelemetryDir
      ? {
        legacyDir: deps.legacyTelemetryDir,
        includeLegacy: () => hasLocalWorkThreadState(telemetryDir),
      }
      : undefined,
  );
  const activeWorkThreads = new Set<string>();
  const opTelemetry = new OpTelemetryBuffer();
  let lastWakeCounters = { localWin: 0, wsWin: 0, localErr: 0 };
  let opTelemetryTimer: ReturnType<typeof setInterval> | null = null;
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

  const effectiveActivity = (agentId: string): HostAgentActivity["state"] | null => {
    if (deps.getLocalClones?.()?.hasWorkingClones(agentId)) return "running";
    return deps.getManager()?.agentActivity(agentId) ?? null;
  };
  const resolveBackendId = (agentId: string): BuiltinBackendId | null =>
    deps.getManager()?.agentBackendId(agentId)
    ?? deps.getLocalClones?.()?.activeBackendId(agentId)
    ?? null;
  const resolveModel = (agentId: string): string | null =>
    deps.getManager()?.agentCurrentModel(agentId) ?? null;

  const activeRuntimeTracker = new ActiveRuntimeTracker({
    recordSegment: (botId, startMs, endMs, attribution) => {
      if (usageSealed) return;
      return trackTelemetry(dailyTokenUsage.recordActiveDuration(botId, startMs, endMs, attribution));
    },
    recordSegments: (botId, segments) => {
      if (usageSealed) return;
      return trackTelemetry(dailyTokenUsage.recordActiveDurations(botId, segments));
    },
    resolveAttribution: (botId, workerKey) => {
      if (workerKey !== parentRuntimeWorkerKey(botId)) return undefined;
      return {
        backendId: resolveBackendId(botId),
        model: resolveModel(botId),
      };
    },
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

  const collectWakeCounterDeltas = (): void => {
    const c = deps.getChannel()?.getLocalWakeCounters?.();
    if (!c) return;
    const deltas = [
      ["local_win", c.localWin - lastWakeCounters.localWin, "ok", undefined],
      ["ws_win", c.wsWin - lastWakeCounters.wsWin, "ok", undefined],
      ["local_err", c.localErr - lastWakeCounters.localErr, "error", "local_err"],
    ] as const;
    lastWakeCounters = { localWin: c.localWin, wsWin: c.wsWin, localErr: c.localErr };
    for (const [target, delta, outcome, errorCode] of deltas) {
      if (delta > 0) opTelemetry.increment(`wake:${target}`, { kind: "operation", name: "daemon.local_wake", surface: "wake_ingress", target, outcome, ...(errorCode ? { errorCode } : {}) }, delta);
    }
  };
  const flushOpTelemetry = (): boolean => {
    const channel = !deps.isStopping() ? deps.getChannel() : null;
    if (!channel?.reportMachineTelemetry || channel.status !== "open") return false;
    collectWakeCounterDeltas();
    const analyticsEvents = opTelemetry.hasPending() ? opTelemetry.drain() : [];
    return analyticsEvents.length > 0 ? channel.reportMachineTelemetry({ analyticsEvents }) : false;
  };

  const reportWorkThreadUsage = (): void => {
    if (deps.isStopping() || !workThreadDailyUsage.hasAnyUsage()) return;
    workThreadUsageReportTail = workThreadUsageReportTail
      .then(async () => {
        if (deps.isStopping() || !workThreadDailyUsage.hasAnyUsage()) return;
        const channel = deps.getChannel();
        if (!channel?.reportMachineTelemetry || channel.status !== "open") return;
        const capturedGen = workThreadUsageSyncGen;
        const window = await workThreadDailyUsage.usageWindow();
        if (deps.isStopping() || window.snapshots.length === 0) return;
        const latestChannel = deps.getChannel();
        if (!latestChannel?.reportMachineTelemetry || latestChannel.status !== "open") return;
        const fingerprint = fingerprintWorkThreadUsageWindow(window);
        if (workThreadUsageSyncGen === capturedGen && fingerprint === lastSentWorkThreadUsageFingerprint) {
          workThreadUsageDirty = false;
          return;
        }
        collectWakeCounterDeltas();
        const analyticsEvents = opTelemetry.hasPending() ? opTelemetry.drain() : undefined;
        const sent = latestChannel.reportMachineTelemetry({
          usageTimeZone: window.usageTimeZone,
          usageDay: window.usageDay,
          workThreadUsage: window.snapshots,
          ...(analyticsEvents && analyticsEvents.length > 0 ? { analyticsEvents } : {}),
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
    const target = deps.accountCoordinator?.resolveActiveQuotaReadTarget(backend);
    if (target?.kind === "blocked") return;
    const readOptions = target?.kind === "active" ? target.readOptions : undefined;
    const observedAccountId = target?.kind === "active" ? target.accountId : undefined;
    // Best-effort read-only background quota poll: results are discarded once
    // stopping is true, so never register in telemetryTasks or block stop().
    const readPromise = (async () => {
      const proxyOpts = { mirrorSocksToHttp: backend === "agy" };
      if (readOptions?.env) {
        await injectSystemProxyEnv(readOptions.env, process.platform, proxyOpts);
        return providerQuotaReader(backend, readOptions);
      }
      const proxyEnv = sanitizeChildEnv(process.env);
      const injected = await injectSystemProxyEnv(proxyEnv, process.platform, proxyOpts);
      if (injected.length > 0) {
        return providerQuotaReader(backend, { ...readOptions, env: proxyEnv });
      }
      return readOptions
        ? providerQuotaReader(backend, readOptions)
        : providerQuotaReader(backend);
    })();
    void readPromise.then((observed) => {
      if (deps.isStopping() || !observed) return;
      const tagged = deps.accountCoordinator?.tagObservation(backend, observed, observedAccountId) ?? observed;
      const stillActive = observedAccountId === undefined
        || deps.accountCoordinator?.isActiveAccount(backend, observedAccountId) !== false;
      if (stillActive) {
        updateAuthFailureBackoff(backend, tagged, startedAtGen);
        recordProviderQuota(backend, tagged);
        const snapshot = providerQuotaSnapshot(backend);
        if (snapshot) requestReadyQuotaResend([snapshot]);
      }
      void deps.accountCoordinator?.observeActiveQuota(backend, observed, observedAccountId).catch(() => {});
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
  const reportedClonesAgents = new Set<string>();
  const resolveClonesField = (
    agentId: string,
    forceEmpty = false,
  ): HostAgentActivity["clones"] | undefined => {
    const localClones = deps.getLocalClones?.();
    if (!localClones?.listCloneSnapshots) return undefined;
    const snapshots = localClones.listCloneSnapshots(agentId);
    if (snapshots.length > 0) {
      reportedClonesAgents.add(agentId);
      return snapshots;
    }
    if (forceEmpty || reportedClonesAgents.has(agentId)) {
      reportedClonesAgents.delete(agentId);
      return [];
    }
    return undefined;
  };
  const syncActivityPayload = (
    info: { agentId: string; state: HostAgentActivity["state"] },
    options?: { forceClones?: boolean },
  ): HostAgentActivity => {
    const modelObservation = deps.getManager()?.modelReportFor(info.agentId);
    const clones = resolveClonesField(info.agentId, options?.forceClones === true);
    return {
      ...info,
      ...(modelObservation ? { modelObservation } : {}),
      ...(clones !== undefined ? { clones } : {}),
    };
  };
  const activityPayload = async (
    info: { agentId: string; state: HostAgentActivity["state"] },
    options?: { includeUsage?: boolean; includeDirtyWorkThreadUsage?: boolean; forceClones?: boolean },
  ): Promise<{ payload: HostAgentActivity; workThreadUsageFingerprint?: string }> => {
    const syncOptions = options?.forceClones ? { forceClones: true } : undefined
    if (info.state !== "idle" && !options?.includeUsage) return { payload: syncActivityPayload(info, syncOptions) };
    const mainBackendId = deps.getManager()?.agentBackendId(info.agentId) ?? null;
    const backendId = mainBackendId ?? deps.getLocalClones?.()?.activeBackendId(info.agentId) ?? undefined;
    const quota = isProviderQuotaBackend(backendId)
      ? providerQuotaSnapshot(backendId)
      : undefined;
    const supportsTokenUsage = backendId !== undefined && tokenUsageCapability(backendId) === "supported";
    const unavailable = tokenUsageAvailability.get(info.agentId);
    const unavailableApplies =
      unavailable?.status === "unavailable"
      && tokenUsageCapability(unavailable.backendId) === "supported"
      && (!mainBackendId || unavailable.backendId === mainBackendId);
    const rawUsageWindow = await dailyTokenUsage.usageWindow(info.agentId);
    const usageWindow = rawUsageWindow && (supportsTokenUsage || unavailableApplies || rawUsageWindow.snapshots.length > 0)
      ? rawUsageWindow
      : null;
    if (usageWindow && unavailableApplies) {
      const existingToday = usageWindow.snapshots.find((snapshot) => snapshot.day === usageWindow.usageDay);
      const existingActiveMs = existingToday?.metrics.activeMs;
      const nextBreakdowns: NonNullable<NonNullable<typeof existingToday>["breakdowns"]> = [];
      const addSat = (acc: number, n: number) => Math.min(Number.MAX_SAFE_INTEGER, acc + n);
      let input = 0, output = 0, cache = 0;
      let hasTokens = false;
      for (const entry of existingToday?.breakdowns ?? []) {
        if (entry.backendId === unavailable.backendId) {
          if (entry.metrics.activeMs !== undefined && entry.metrics.activeMs !== null) {
            nextBreakdowns.push({
              backendId: entry.backendId,
              model: entry.model,
              metrics: { input: null, output: null, cache: null, activeMs: entry.metrics.activeMs },
            });
          }
          continue;
        }
        nextBreakdowns.push(entry);
        const m = entry.metrics;
        if (typeof m.input === "number" || typeof m.output === "number" || typeof m.cache === "number") {
          hasTokens = true;
          if (typeof m.input === "number") input = addSat(input, m.input);
          if (typeof m.output === "number") output = addSat(output, m.output);
          if (typeof m.cache === "number") cache = addSat(cache, m.cache);
        }
      }
      usageWindow.snapshots = usageWindow.snapshots.filter((snapshot) => snapshot.day !== usageWindow.usageDay);
      usageWindow.snapshots.push({
        botId: info.agentId,
        day: usageWindow.usageDay,
        metrics: {
          input: hasTokens ? input : null,
          output: hasTokens ? output : null,
          cache: hasTokens ? cache : null,
          ...(existingActiveMs !== undefined ? { activeMs: existingActiveMs } : {}),
        },
        ...(nextBreakdowns.length > 0 ? { breakdowns: nextBreakdowns } : {}),
      });
    }
    let workThreadUsage: HostAgentActivity["workThreadUsage"];
    let workThreadUsageFingerprint: string | undefined;
    let calendarTimeZone = usageWindow?.usageTimeZone;
    let calendarDay = usageWindow?.usageDay;
    if (options?.includeDirtyWorkThreadUsage && workThreadUsageDirty && workThreadDailyUsage.hasAnyUsage()) {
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
        ...syncActivityPayload(info, syncOptions),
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
  const queuedUsageSync = new Set<string>();
  const pendingIdleReports = new Map<string, number>();

  const enqueueUsageReport = (
    agentId: string,
    mode: { kind: "idle"; gen: number } | { kind: "usage_only" },
  ): void => {
    const channel = deps.getChannel();
    if (!channel || deps.isStopping()) return;
    if (mode.kind === "usage_only" && queuedUsageSync.has(agentId)) return;
    queuedUsageSync.add(agentId);
    if (mode.kind === "idle") {
      pendingIdleReports.set(agentId, (pendingIdleReports.get(agentId) ?? 0) + 1);
    }
    const prior = activityReportTails.get(agentId) ?? Promise.resolve();
    const next = prior
      .then(async () => {
        queuedUsageSync.delete(agentId);
        if (mode.kind === "idle") {
          const remaining = (pendingIdleReports.get(agentId) ?? 1) - 1;
          if (remaining <= 0) pendingIdleReports.delete(agentId);
          else pendingIdleReports.set(agentId, remaining);
        } else if ((pendingIdleReports.get(agentId) ?? 0) > 0) {
          return;
        }
        if (deps.isStopping()) return;
        const requestedState = mode.kind === "idle"
          ? "idle"
          : (effectiveActivity(agentId) ?? "idle");
        const wtSyncGen = workThreadUsageSyncGen;
        const built = await activityPayload(
          { agentId, state: requestedState },
          {
            includeUsage: true,
            includeDirtyWorkThreadUsage: mode.kind === "idle",
          },
        );
        if (deps.isStopping()) return;
        const canRecordSent = channel.status === "open";
        const stillCurrentIdle = mode.kind === "idle" && activityReportGenerations.get(agentId) === mode.gen;
        if (stillCurrentIdle) {
          await channel.reportAgentActivity(built.payload, { syncWakeCoordinator: false });
          if (canRecordSent && built.workThreadUsageFingerprint && workThreadUsageSyncGen === wtSyncGen) {
            lastSentWorkThreadUsageFingerprint = built.workThreadUsageFingerprint;
            workThreadUsageDirty = false;
          }
          return;
        }
        const hasUsageOrQuota = built.payload.dailyUsage !== undefined
          || built.payload.usageDay !== undefined
          || built.payload.quota !== undefined
          || built.payload.workThreadUsage !== undefined;
        if (!hasUsageOrQuota) return;
        const liveState = effectiveActivity(agentId) ?? "idle";
        await channel.reportAgentActivity(
          { ...built.payload, state: liveState },
          { syncWakeCoordinator: false },
        );
        if (canRecordSent && built.workThreadUsageFingerprint && workThreadUsageSyncGen === wtSyncGen) {
          lastSentWorkThreadUsageFingerprint = built.workThreadUsageFingerprint;
          workThreadUsageDirty = false;
        }
      })
      .catch(() => {
        log.warn("agent activity telemetry report failed", {
          agentId,
          state: mode.kind === "idle" ? "idle" : (effectiveActivity(agentId) ?? "idle"),
        });
      });
    activityReportTails.set(agentId, next);
    void next.finally(() => {
      if (activityReportTails.get(agentId) === next) activityReportTails.delete(agentId);
    });
  };

  const reportAgentActivity = (info: { agentId: string; state: HostAgentActivity["state"] }): void => {
    const channel = deps.getChannel();
    if (!channel || deps.isStopping()) return;
    const gen = (activityReportGenerations.get(info.agentId) ?? 0) + 1;
    activityReportGenerations.set(info.agentId, gen);
    if (info.state !== "idle") {
      void channel.reportAgentActivity(syncActivityPayload(info), { syncWakeCoordinator: false });
      return;
    }
    enqueueUsageReport(info.agentId, { kind: "idle", gen });
  };

  const reportClonesSnapshot = (agentId: string): void => {
    const channel = deps.getChannel();
    if (!channel || deps.isStopping()) return;
    const state = effectiveActivity(agentId) ?? "idle";
    void channel.reportAgentActivity(
      syncActivityPayload({ agentId, state }, { forceClones: true }),
      { syncWakeCoordinator: false },
    );
  };

  const syncDailyUsage = (agentId: string): void => {
    if (deps.isStopping()) return;
    enqueueUsageReport(agentId, { kind: "usage_only" });
  };

  const reportTelemetryForIdleAgent = (agentId: string): void => {
    if (deps.isStopping()) return;
    if (effectiveActivity(agentId) === "idle") {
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
      const state = effectiveActivity(agentId);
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
      const parentBackendId = deps.getManager()?.agentBackendId(agentId) ?? null;
      const resolvedModel = model !== undefined
        ? model
        : (backendId === parentBackendId ? resolveModel(agentId) : null);
      void trackTelemetry(dailyTokenUsage.record(agentId, usage, identity, {
        backendId,
        model: resolvedModel,
        ...(byModel && byModel.length > 0 ? { byModel } : {}),
      })
        .then(() => syncDailyUsage(agentId))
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
    recordOpTelemetry: (event) => { if (!deps.isStopping()) opTelemetry.record(event); },
    incrementOpCounter: (key, base, delta) => { if (!deps.isStopping()) opTelemetry.increment(key, base, delta); },
    recordPiiTelemetry: ({ outcome, code }) => {
      if (deps.isStopping()) return;
      if (outcome === "blocked") {
        opTelemetry.increment("pii:blocked", { kind: "operation", name: "daemon.pii_filter", surface: "pii_proxy", target: "blocked", outcome: "ok" });
      } else {
        opTelemetry.increment(`pii:${outcome}:${code ?? "err"}`, { kind: "operation", name: "daemon.pii_filter", surface: "pii_proxy", target: "plugin_error", outcome, ...(code ? { errorCode: code } : {}) });
      }
    },
    recordWsControlTelemetry: (ev) => {
      if (deps.isStopping()) return;
      if (ev.kind === "reconnect") {
        opTelemetry.record({ kind: "lifecycle", name: "daemon.ws_reconnect", surface: "control_ws", target: "reconnect", outcome: "ok", durationMs: ev.durationMs, value: ev.attempt });
      } else {
        opTelemetry.record({ kind: "lifecycle", name: "daemon.ws_reconnect", surface: "control_ws", target: "heartbeat", outcome: "timeout", errorCode: "pong_timeout" });
      }
    },
    flushOpTelemetry,
    startOpTelemetryTimer: () => { if (!opTelemetryTimer) { opTelemetryTimer = setInterval(flushOpTelemetry, 60_000); opTelemetryTimer.unref?.(); } },
    stopOpTelemetryTimer: () => { if (opTelemetryTimer) { clearInterval(opTelemetryTimer); opTelemetryTimer = null; } },
    handleProviderQuota: ({ agentId, backendId, quota, accountId }) => {
      if (!isProviderQuotaBackend(backendId)) return;
      const tagged = deps.accountCoordinator?.tagObservation(backendId, quota, accountId) ?? quota;
      const stillActive = accountId === undefined
        || deps.accountCoordinator?.isActiveAccount(backendId, accountId) !== false;
      if (stillActive) {
        if (supportsBuiltinQuotaPolling(backendId)) {
          if (tagged.status === "error" && tagged.code === "unauthorized") {
            updateAuthFailureBackoff(backendId, tagged);
          } else {
            clearAuthFailureBackoff(backendId);
          }
        }
        recordProviderQuota(backendId, tagged);
        reportTelemetryForIdleAgent(agentId);
      }
      void deps.accountCoordinator?.observeActiveQuota(backendId, quota, accountId).catch(() => {});
    },
    applyAccountSwitchedQuota: (backend, observation) => {
      if (deps.isStopping()) return;
      if (supportsBuiltinQuotaPolling(backend)) {
        clearAuthFailureBackoff(backend);
      }
      if (observation && isProviderQuotaBackend(backend)) {
        recordProviderQuota(backend, observation);
        const snapshot = providerQuotaSnapshot(backend);
        if (snapshot) requestReadyQuotaResend([snapshot]);
        return;
      }
      if (isProviderQuotaBackend(backend)) {
        providerQuotaByBackend.delete(backend);
      }
      if (supportsBuiltinQuotaPolling(backend)) {
        refreshMachineQuota(backend);
      }
    },
    reportAgentActivity,
    reportClonesSnapshot,
    syncDailyUsage,
    startActivityReassert,
    stopActivityReassert,
    stopAllActivityReasserts,
    activeAgentIds: () => {
      const active = new Set<string>();
      for (const info of deps.getManager()?.liveAgentActivities() ?? []) {
        if (info.state === "starting" || info.state === "running") {
          active.add(info.agentId);
        }
      }
      for (const agentId of deps.getLocalClones?.()?.workingCloneAgentIds() ?? []) {
        active.add(agentId);
      }
      return [...active];
    },
    resyncActivities: () => {
      const manager = deps.getManager();
      if (deps.isStopping() || !manager) return Promise.resolve([]);
      return trackTelemetry((async () => {
        const byAgent = new Map<string, HostAgentActivity["state"]>();
        for (const info of manager.liveAgentActivities()) {
          byAgent.set(info.agentId, info.state);
        }
        for (const agentId of deps.getLocalClones?.()?.workingCloneAgentIds() ?? []) {
          byAgent.set(agentId, "running");
        }
        for (const agentId of deps.getLocalClones?.()?.loadedCloneAgentIds?.() ?? []) {
          if (!byAgent.has(agentId)) {
            byAgent.set(agentId, "idle");
          }
        }
        for (const botId of await dailyTokenUsage.trackedBotIds()) {
          if (!byAgent.has(botId)) {
            byAgent.set(botId, "idle");
          }
        }
        const entries = [...byAgent.entries()].map(([agentId, state]) => ({ agentId, state }));
        const results = await Promise.allSettled(
          entries.map((info) => activityPayload(info, { includeUsage: true, forceClones: true }).then((built) => built.payload)),
        );
        const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (failed) throw failed.reason;
        const activities = results.map((result) => (result as PromiseFulfilledResult<HostAgentActivity>).value);
        // Telemetry enrichment can await local I/O.
        // Do not let an activity snapshot captured at connect overwrite a newer
        // live state transition that was sent while that work was in flight.
        return deps.isStopping() ? [] : activities.filter(
          (activity) => (effectiveActivity(activity.agentId) ?? "idle") === activity.state,
        );
      })());
    },
    sealAndDrain: async () => {
      usageSealed = true;
      await Promise.allSettled([...telemetryTasks, ...activityReportTails.values(), workThreadUsageReportTail]);
    },
  };
}
