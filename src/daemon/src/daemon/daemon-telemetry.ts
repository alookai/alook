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
  dayKeyInTimeZone,
  isProviderQuotaBackend,
  tokenUsageCapability,
  type BotContextUsage,
  type HostAgentActivity,
  type ProviderQuotaSnapshot,
  type TurnEndReason,
} from "@alook/shared";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import type { AccountAutoSwitchCoordinator } from "../accounts/account-autoswitch.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import { injectSystemProxyEnv } from "./system-proxy.js";
import type { Logger } from "../logger.js";
import type { AgentProcessManager, AgentRouter } from "../manager/index.js";
import type { WsControlChannel, WsControlTelemetryEvent } from "../server/ws-control-channel.js";
import {
  ActiveRuntimeTracker,
  DailyTokenUsageStore,
  OpTelemetryBuffer,
  parentRuntimeWorkerKey,
  recordWsControlTelemetryEvent,
  splitIntervalByLocalDay,
  type DaemonOpEvent,
} from "../telemetry/index.js";
import type { CreateDaemonOptions } from "./daemon-types.js";
import {
  applyUnavailableUsageToWindow,
  createDaemonTelemetryDedupeTracker,
} from "./daemon-telemetry-dedupe.js";

export interface DaemonTelemetryDeps {
  opts: Pick<
    CreateDaemonOptions,
    "providerQuotaReader" | "detectSystemProxy" | "sessionFactory" | "runtimeReport" | "activityReassertMs"
  >
    & Partial<Pick<CreateDaemonOptions, "serverUrl" | "analyticsServerUrl" | "daemonVersion">>;
  workingDirectoryBase: string;
  telemetryDir?: string;
  legacyTelemetryDir?: string;
  listHealthyRuntimes?: () => readonly string[];
  log: Logger;
  isStopping: () => boolean;
  getManager: () => AgentProcessManager | null;
  getLocalClones?: () => LocalCloneRuntime | null;
  hasBot?: (agentId: string) => boolean;
  getChannel: () => WsControlChannel | null;
  getRouter: () => AgentRouter | null;
  accountCoordinator?: Pick<
    AccountAutoSwitchCoordinator,
    "resolveActiveQuotaReadTarget" | "isActiveAccount" | "tagObservation" | "observeActiveQuota"
  >;
}

export interface DaemonTelemetryController {
  readonly dailyTokenUsage: DailyTokenUsageStore;
  readonly activeRuntimeTracker: ActiveRuntimeTracker;
  providerQuotaSnapshots: () => ProviderQuotaSnapshot[];
  refreshMachineQuota: (backend: string | undefined) => void;
  refreshMachineQuotas: () => void;
  observeSuccessfulTurn: (backend: string | undefined) => void;
  startQuotaRefreshTimer: () => void;
  stopQuotaRefreshTimer: () => void;
  clearTokenUsageAvailability: (agentId: string) => void;
  observeMainSession: (agentId: string, sessionId: string) => void;
  recordContextUsage: (info: { agentId: string; used: number; limit?: number | null }) => void;
  clearContextLimit: (agentId: string) => void;
  clearContextUsage: (agentId: string, options?: { notify?: boolean }) => void;
  clearAgent: (agentId: string) => void;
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
  recordTurnEndReason: (agentId: string, reason: TurnEndReason, occurredAtMs?: number) => void;
  recordOpTelemetry: (event: DaemonOpEvent) => void;
  incrementOpCounter: (key: string, base: Omit<DaemonOpEvent, "value">, delta?: number) => void;
  recordPiiTelemetry: (event: { outcome: "blocked" | "timeout" | "error"; code?: string }) => void;
  recordWsControlTelemetry: (event: WsControlTelemetryEvent) => void;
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
  reportAgentActivity: (info: {
    agentId: string;
    state: HostAgentActivity["state"];
    mainState?: HostAgentActivity["state"];
  }) => void;
  reportClonesSnapshot: (agentId: string) => void;
  syncDailyUsage: (agentId: string) => void;
  startActivityReassert: (agentId: string) => void;
  stopActivityReassert: (agentId: string) => void;
  stopAllActivityReasserts: () => void;
  activeAgentIds: () => string[];
  activeMainAgentIds: () => string[];
  markActivityReported: (activity: HostAgentActivity) => void;
  resyncActivities: () => Promise<HostAgentActivity[]>;
  sealAndDrain: () => Promise<void>;
}

const SAFE_BOT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const CONTEXT_USAGE_COALESCE_MS = 1_500;

function hasLocalBotState(dir: string, botId: string): boolean {
  return SAFE_BOT_ID_RE.test(botId)
    && (
      existsSync(join(dir, botId, "pii"))
      || existsSync(join(dir, "vouchers", botId))
      || existsSync(join(dir, "local-clones", `${botId}.clones.json`))
      || existsSync(join(dir, "local-clones", `${botId}.jsonl`))
    );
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
  const opTelemetry = new OpTelemetryBuffer();
  let lastWakeCounters = { localWin: 0, wsWin: 0, localErr: 0 };
  let opTelemetryTimer: ReturnType<typeof setInterval> | null = null;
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
  const dedupe = createDaemonTelemetryDedupeTracker();
  const authFailureBackoffByBackend = new Map<BuiltinBackendId, { failures: number; retryAfterMs: number }>();
  const authRecoveryGenByBackend = new Map<BuiltinBackendId, number>();

  const clearAuthFailureBackoff = (backend: BuiltinBackendId): void => {
    authRecoveryGenByBackend.set(backend, (authRecoveryGenByBackend.get(backend) ?? 0) + 1);
    authFailureBackoffByBackend.delete(backend);
    (providerQuotaReader as { clearAuthBackoff?: (b?: BuiltinBackendId) => void }).clearAuthBackoff?.(backend);
  };
  const updateAuthFailureBackoff = (
    backend: BuiltinBackendId,
    observation: ProviderQuotaObservation,
    startedAtGen?: number,
  ): void => {
    if (observation.status === "error" && observation.code === "unauthorized") {
      if (startedAtGen !== undefined && (authRecoveryGenByBackend.get(backend) ?? 0) !== startedAtGen) return;
      const failures = (authFailureBackoffByBackend.get(backend)?.failures ?? 0) + 1;
      const delayMs = UNAUTHORIZED_QUOTA_BACKOFF_MS[Math.min(failures - 1, UNAUTHORIZED_QUOTA_BACKOFF_MS.length - 1)]!;
      authFailureBackoffByBackend.set(backend, { failures, retryAfterMs: Date.now() + delayMs });
      return;
    }
    authFailureBackoffByBackend.delete(backend);
  };
  const requestReadyQuotaResend = (quotas?: ProviderQuotaSnapshot[]): void => {
    if (deps.isStopping()) return;
    const router = deps.getRouter();
    const channel = deps.getChannel();
    if (router && channel?.sendReady) {
      channel.sendReady({ ...router.buildReady(), ...(quotas ? { providerQuotas: quotas } : {}) });
      if (quotas && (channel.status === undefined || channel.status === "open")) {
        const nowMs = Date.now();
        for (const quota of quotas) dedupe.markQuotaSent(quota, nowMs);
      }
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

  const mainActivity = (agentId: string): HostAgentActivity["state"] =>
    deps.getManager()?.agentActivity(agentId) ?? "idle";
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

  const markDirtyDayAt = (agentId: string, ms: number): void => {
    if (isBotRemoved(agentId) || !Number.isFinite(ms)) return;
    dedupe.markDirtyDays(agentId, [dayKeyInTimeZone(ms, dailyTokenUsage.timeZone)]);
  };
  const markDirtySegments = (botId: string, segments: readonly { startMs: number; endMs: number }[]): void => {
    if (isBotRemoved(botId)) return;
    const tz = dailyTokenUsage.timeZone;
    const days = segments.flatMap((s) => splitIntervalByLocalDay(s.startMs, s.endMs, tz));
    dedupe.markDirtyDays(botId, days.filter((p) => p.durationMs > 0).map((p) => p.day));
  };

  const activeRuntimeTracker = new ActiveRuntimeTracker({
    recordSegment: (botId, startMs, endMs, attribution) => {
      if (usageSealed) return;
      return trackTelemetry(
        dailyTokenUsage.recordActiveDuration(botId, startMs, endMs, attribution)
          .then(() => markDirtySegments(botId, [{ startMs, endMs }])),
      );
    },
    recordSegments: (botId, segments) => {
      if (usageSealed) return;
      return trackTelemetry(
        dailyTokenUsage.recordActiveDurations(botId, segments)
          .then(() => markDirtySegments(botId, segments)),
      );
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
  type PollableQuotaBackend = ProviderQuotaSnapshot["agentBackendId"];
  let quotaRefreshTimer: ReturnType<typeof setInterval> | null = null;
  const inFlightQuotaPolls = new Map<PollableQuotaBackend, { dirty: boolean }>();
  const healthyRuntimeIds = (): readonly string[] => (
    deps.listHealthyRuntimes
      ? deps.listHealthyRuntimes()
      : opts.runtimeReport.filter((r) => r.status === "healthy").map((r) => r.id)
  );
  const pollBackendQuota = async (backend: PollableQuotaBackend): Promise<void> => {
    const authBackoff = authFailureBackoffByBackend.get(backend);
    if (deps.isStopping() || (authBackoff && Date.now() < authBackoff.retryAfterMs)) return;
    const startedAtGen = authRecoveryGenByBackend.get(backend) ?? 0;
    const target = deps.accountCoordinator?.resolveActiveQuotaReadTarget(backend);
    if (target?.kind === "blocked") return;
    const readOptions = target?.kind === "active" ? target.readOptions : undefined;
    const observedAccountId = target?.kind === "active" ? target.accountId : undefined;
    const env = readOptions?.env ?? sanitizeChildEnv(process.env);
    const injected = await injectSystemProxyEnv(env, process.platform, {
      detect: opts.detectSystemProxy,
      mirrorSocksToHttp: backend === "agy",
    });
    const finalOpts = readOptions?.env || injected.length > 0 ? { ...readOptions, env } : readOptions;
    const observed = finalOpts ? await providerQuotaReader(backend, finalOpts) : await providerQuotaReader(backend);
    if (deps.isStopping() || !observed) return;
    const tagged = deps.accountCoordinator?.tagObservation(backend, observed, observedAccountId) ?? observed;
    const stillActive = observedAccountId === undefined
      || deps.accountCoordinator?.isActiveAccount(backend, observedAccountId) !== false;
    if (stillActive) {
      updateAuthFailureBackoff(backend, tagged, startedAtGen);
      recordProviderQuota(backend, tagged);
      const snapshot = providerQuotaSnapshot(backend);
      if (snapshot && dedupe.shouldResendReadyQuota(backend, snapshot)) {
        requestReadyQuotaResend([snapshot]);
      }
    }
    void deps.accountCoordinator?.observeActiveQuota(backend, observed, observedAccountId).catch(() => {});
  };
  const runQuotaPoll = (backend: PollableQuotaBackend): void => {
    const state = { dirty: false };
    inFlightQuotaPolls.set(backend, state);
    // Best-effort read-only background quota poll: never register in telemetryTasks or block stop().
    void pollBackendQuota(backend)
      .catch(() => { if (!deps.isStopping()) log.warn("machine quota read failed", { backend }); })
      .finally(() => {
        inFlightQuotaPolls.delete(backend);
        if (state.dirty && !deps.isStopping()) runQuotaPoll(backend);
      });
  };
  const refreshMachineQuota = (backend: string | undefined, opts?: { forceDirty?: boolean }): void => {
    if (deps.isStopping() || !supportsBuiltinQuotaPolling(backend)) return;
    const authBackoff = authFailureBackoffByBackend.get(backend);
    if (!opts?.forceDirty && authBackoff && Date.now() < authBackoff.retryAfterMs) return;
    const active = inFlightQuotaPolls.get(backend);
    if (active) {
      if (opts?.forceDirty) active.dirty = true;
      return;
    }
    runQuotaPoll(backend);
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
  const contextUsageByAgent = new Map<string, BotContextUsage>();
  const reportedContextUsageAgents = new Set<string>();
  const activeReportGuards = new Map<string, { cancelled: boolean; queuedUsageSync: boolean }>();
  const isBotRemoved = (agentId: string): boolean => Boolean(deps.hasBot && !deps.hasBot(agentId));
  const getReportGuard = (agentId: string): { cancelled: boolean; queuedUsageSync: boolean } => {
    let guard = activeReportGuards.get(agentId);
    if (!guard) {
      guard = { cancelled: false, queuedUsageSync: false };
      activeReportGuards.set(agentId, guard);
    }
    return guard;
  };
  const mainSessionIdByAgent = new Map<string, string>();
  const contextThrottle = new Map<string, { lastSentAt: number; timer: ReturnType<typeof setTimeout> | null }>();
  const cancelContextTimer = (agentId: string): void => {
    const entry = contextThrottle.get(agentId);
    if (entry?.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };
  const recordReportedActivity = (payload: HostAgentActivity, maxDirtySeq?: number): void => {
    if (payload.clones !== undefined) {
      if (payload.clones.length > 0) reportedClonesAgents.add(payload.agentId);
      else reportedClonesAgents.delete(payload.agentId);
    }
    if (payload.contextUsage === null) reportedContextUsageAgents.delete(payload.agentId);
    else if (payload.contextUsage !== undefined) reportedContextUsageAgents.add(payload.agentId);
    dedupe.recordReportedActivity(payload, maxDirtySeq);
  };
  const sendActivityPayload = (
    channel: WsControlChannel,
    payload: HostAgentActivity,
    maxDirtySeq?: number,
  ): Promise<void> => {
    const guard = getReportGuard(payload.agentId);
    return Promise.resolve(channel.reportAgentActivity(payload, { syncWakeCoordinator: false })).then((sent) => {
      if (sent === false || guard.cancelled) return;
      recordReportedActivity(payload, maxDirtySeq);
    });
  };
  const resolveClonesField = (
    agentId: string,
    forceEmpty = false,
  ): HostAgentActivity["clones"] | undefined => {
    const localClones = deps.getLocalClones?.();
    if (!localClones?.listCloneSnapshots) return undefined;
    const snapshots = localClones.listCloneSnapshots(agentId);
    if (snapshots.length > 0) return snapshots;
    if (forceEmpty || reportedClonesAgents.has(agentId)) return [];
    return undefined;
  };
  const syncActivityPayload = (
    info: { agentId: string; state: HostAgentActivity["state"]; mainState?: HostAgentActivity["state"] },
    options?: { forceClones?: boolean; forceContextUsage?: boolean },
  ): HostAgentActivity => {
    const modelObservation = deps.getManager()?.modelReportFor(info.agentId);
    const clones = resolveClonesField(info.agentId, options?.forceClones === true);
    const currentCtx = contextUsageByAgent.get(info.agentId);
    const contextUsage = currentCtx !== undefined
      ? { ...currentCtx }
      : (options?.forceContextUsage || reportedContextUsageAgents.has(info.agentId) ? null : undefined);
    const mainState = info.mainState ?? mainActivity(info.agentId);
    return {
      agentId: info.agentId,
      state: info.state,
      mainState,
      ...(modelObservation ? { modelObservation } : {}),
      ...(clones !== undefined ? { clones } : {}),
      ...(contextUsage !== undefined ? { contextUsage } : {}),
    };
  };
  type UsageAndQuotaFields = Pick<
    HostAgentActivity,
    "usageTimeZone" | "usageDay" | "dailyUsage" | "dailyTurnEnds" | "quota"
  >;
  const readDailyTokenUsage = async <T>(
    op: () => Promise<T>,
    fallback: T,
    meta: Record<string, unknown>,
  ): Promise<T> => {
    try {
      return await op();
    } catch (err) {
      log.warn("daily token usage read failed; continuing without dailyUsage", {
        ...meta,
        err: err instanceof Error ? err.message : String(err),
      });
      return fallback;
    }
  };

  const resolveUsageAndQuota = async (
    agentId: string,
    options?: { fullWindow?: boolean },
  ): Promise<{ fields: UsageAndQuotaFields; dirtySeq: number }> => {
    const readDirtySeq = dedupe.currentDirtySeq();
    const mainBackendId = deps.getManager()?.agentBackendId(agentId) ?? null;
    const backendId = mainBackendId ?? deps.getLocalClones?.()?.activeBackendId(agentId) ?? undefined;
    const quota = isProviderQuotaBackend(backendId)
      ? providerQuotaSnapshot(backendId)
      : undefined;
    const supportsTokenUsage = backendId !== undefined && tokenUsageCapability(backendId) === "supported";
    const unavailable = tokenUsageAvailability.get(agentId);
    const unavailableApplies =
      unavailable?.status === "unavailable"
      && tokenUsageCapability(unavailable.backendId) === "supported"
      && (!mainBackendId || unavailable.backendId === mainBackendId);
    const rawUsageWindow = await readDailyTokenUsage(
      () => dailyTokenUsage.usageWindow(agentId),
      null,
      { agentId, op: "usageWindow" },
    );
    const hasWindowData = supportsTokenUsage
      || unavailableApplies
      || (rawUsageWindow?.snapshots.length ?? 0) > 0
      || (rawUsageWindow?.turnEnds?.length ?? 0) > 0;
    const usageWindow = rawUsageWindow && hasWindowData ? rawUsageWindow : null;
    if (usageWindow && unavailableApplies) {
      applyUnavailableUsageToWindow(agentId, unavailable.backendId, usageWindow);
    }
    const { snapshots, turnEnds } = dedupe.filterUsageWindow(agentId, usageWindow, options?.fullWindow === true);
    return {
      dirtySeq: readDirtySeq,
      fields: {
        ...(usageWindow?.usageTimeZone && usageWindow?.usageDay ? {
          usageTimeZone: usageWindow.usageTimeZone,
          usageDay: usageWindow.usageDay,
        } : {}),
        ...(snapshots.length > 0 ? { dailyUsage: snapshots } : {}),
        ...(turnEnds.length > 0 ? { dailyTurnEnds: turnEnds } : {}),
        ...(quota ? { quota: structuredClone(quota) } : {}),
      },
    };
  };

  const activityReportTails = new Map<string, Promise<void>>();
  const activityReportGenerations = new Map<string, number>();
  const pendingIdleReports = new Map<string, number>();
  const idleReportSeq = new Map<string, number>();

  const enqueueUsageReport = (
    agentId: string,
    mode: { kind: "idle"; gen: number } | { kind: "usage_only" },
  ): void => {
    const channel = deps.getChannel();
    if (!channel || deps.isStopping() || isBotRemoved(agentId)) return;
    const guard = getReportGuard(agentId);
    if (mode.kind === "usage_only" && guard.queuedUsageSync) return;
    guard.queuedUsageSync = true;
    if (mode.kind === "idle") {
      pendingIdleReports.set(agentId, (pendingIdleReports.get(agentId) ?? 0) + 1);
    }
    const prior = activityReportTails.get(agentId) ?? Promise.resolve();
    const next = prior
      .then(async () => {
        guard.queuedUsageSync = false;
        if (mode.kind === "idle") {
          const remaining = (pendingIdleReports.get(agentId) ?? 1) - 1;
          if (remaining <= 0) pendingIdleReports.delete(agentId);
          else pendingIdleReports.set(agentId, remaining);
        } else if ((pendingIdleReports.get(agentId) ?? 0) > 0) {
          return;
        }
        if (deps.isStopping() || guard.cancelled || isBotRemoved(agentId)) return;
        const { fields, dirtySeq } = await resolveUsageAndQuota(agentId);
        if (deps.isStopping() || guard.cancelled || isBotRemoved(agentId)) return;
        const stillCurrentIdle = mode.kind === "idle" && activityReportGenerations.get(agentId) === mode.gen;
        const hasUsageOrQuota = fields.dailyUsage !== undefined
          || fields.dailyTurnEnds !== undefined
          || fields.usageDay !== undefined
          || fields.quota !== undefined;
        if (!stillCurrentIdle && !hasUsageOrQuota) return;
        const state = stillCurrentIdle ? "idle" : (effectiveActivity(agentId) ?? "idle");
        const mainState = stillCurrentIdle ? "idle" : mainActivity(agentId);
        await sendActivityPayload(
          channel,
          { ...syncActivityPayload({ agentId, state, mainState }), ...fields },
          dirtySeq,
        );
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

  const reportAgentActivity = (info: {
    agentId: string;
    state: HostAgentActivity["state"];
    mainState?: HostAgentActivity["state"];
  }): void => {
    const channel = deps.getChannel();
    if (!channel || deps.isStopping()) return;
    const gen = (activityReportGenerations.get(info.agentId) ?? 0) + 1;
    activityReportGenerations.set(info.agentId, gen);
    if (info.state !== "idle") {
      void sendActivityPayload(channel, syncActivityPayload(info)).catch(() => {});
      return;
    }
    idleReportSeq.set(info.agentId, (idleReportSeq.get(info.agentId) ?? 0) + 1);
    cancelContextTimer(info.agentId);
    dedupe.cancelWorkingUsageTimer(info.agentId);
    enqueueUsageReport(info.agentId, { kind: "idle", gen });
  };

  const reportClonesSnapshot = (agentId: string): void => {
    const channel = deps.getChannel();
    if (!channel || deps.isStopping()) return;
    const state = effectiveActivity(agentId) ?? "idle";
    void sendActivityPayload(channel, syncActivityPayload({ agentId, state }, { forceClones: true })).catch(() => {});
  };

  const flushContextUsage = (agentId: string, forceNull = false): void => {
    cancelContextTimer(agentId);
    const channel = deps.getChannel();
    if (!channel || deps.isStopping()) return;
    const throttle = contextThrottle.get(agentId) ?? { lastSentAt: 0, timer: null };
    throttle.lastSentAt = Date.now();
    contextThrottle.set(agentId, throttle);
    const state = effectiveActivity(agentId) ?? "idle";
    void sendActivityPayload(
      channel,
      syncActivityPayload({ agentId, state }, forceNull ? { forceContextUsage: true } : undefined),
    ).catch(() => {});
  };

  const clearContextUsage = (agentId: string, options?: { notify?: boolean }): void => {
    cancelContextTimer(agentId);
    contextThrottle.delete(agentId);
    const hadValue = contextUsageByAgent.delete(agentId);
    const wasReported = reportedContextUsageAgents.has(agentId);
    mainSessionIdByAgent.delete(agentId);
    if (options?.notify === false) {
      reportedContextUsageAgents.delete(agentId);
      return;
    }
    if (!hadValue && !wasReported) return;
    flushContextUsage(agentId, true);
  };

  const clearContextLimit = (agentId: string): void => {
    const current = contextUsageByAgent.get(agentId);
    if (!current || current.limit == null) return;
    contextUsageByAgent.set(agentId, { used: current.used });
    flushContextUsage(agentId);
  };

  const observeMainSession = (agentId: string, sessionId: string): void => {
    if (!sessionId) return;
    const prev = mainSessionIdByAgent.get(agentId);
    if (prev !== undefined && prev !== sessionId) clearContextUsage(agentId);
    mainSessionIdByAgent.set(agentId, sessionId);
  };

  const recordContextUsage = ({
    agentId,
    used,
    limit,
  }: {
    agentId: string;
    used: number;
    limit?: number | null;
  }): void => {
    if (deps.isStopping() || !Number.isSafeInteger(used) || used < 0) return;
    const validLimit = typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
    const next: BotContextUsage = validLimit !== undefined ? { used, limit: validLimit } : { used };
    const prev = contextUsageByAgent.get(agentId);
    if (prev && prev.used === next.used && (prev.limit ?? null) === (next.limit ?? null)) return;
    contextUsageByAgent.set(agentId, next);
    const throttle = contextThrottle.get(agentId) ?? { lastSentAt: -Infinity, timer: null };
    const elapsed = Date.now() - throttle.lastSentAt;
    if (elapsed >= CONTEXT_USAGE_COALESCE_MS) {
      flushContextUsage(agentId);
      return;
    }
    if (!throttle.timer) {
      throttle.timer = setTimeout(() => {
        throttle.timer = null;
        flushContextUsage(agentId);
      }, CONTEXT_USAGE_COALESCE_MS - elapsed);
      throttle.timer.unref?.();
      contextThrottle.set(agentId, throttle);
    }
  };

  const syncDailyUsage = (agentId: string): void => {
    if (deps.isStopping()) return;
    dedupe.cancelWorkingUsageTimer(agentId);
    enqueueUsageReport(agentId, { kind: "usage_only" });
  };
  const scheduleWorkingUsageSync = (agentId: string): void => {
    if (deps.isStopping() || isBotRemoved(agentId)) return;
    const state = effectiveActivity(agentId);
    if (state !== "starting" && state !== "running") {
      syncDailyUsage(agentId);
      return;
    }
    dedupe.scheduleWorkingUsageTimer(agentId, () => {
      if (!deps.isStopping() && !isBotRemoved(agentId)) enqueueUsageReport(agentId, { kind: "usage_only" });
    });
  };

  const reportTelemetryForIdleAgent = (agentId: string): void => {
    if (deps.isStopping() || isBotRemoved(agentId)) return;
    if (effectiveActivity(agentId) === "idle") {
      reportAgentActivity({ agentId, state: "idle" });
    }
  };

  const refreshMachineQuotas = (): void => {
    if (deps.isStopping()) return;
    for (const id of healthyRuntimeIds()) refreshMachineQuota(id);
  };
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
  const clearAgent = (agentId: string): void => {
    const guard = activeReportGuards.get(agentId);
    if (guard) {
      guard.cancelled = true;
      activeReportGuards.delete(agentId);
    }
    dedupe.clearAgent(agentId);
    activityReportGenerations.delete(agentId);
    idleReportSeq.delete(agentId);
    clearContextUsage(agentId, { notify: false });
    stopActivityReassert(agentId);
    reportedClonesAgents.delete(agentId);
    tokenUsageAvailability.delete(agentId);
    void activeRuntimeTracker.clearAgent(agentId);
  };

  const activeMainAgentIds = (): string[] => {
    const active = new Set<string>();
    for (const info of deps.getManager()?.liveAgentActivities() ?? []) {
      if (isBotRemoved(info.agentId)) continue;
      if (info.state === "starting" || info.state === "running") {
        active.add(info.agentId);
      }
    }
    return [...active];
  };
  return {
    dailyTokenUsage,
    activeRuntimeTracker,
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
      if (!quotaRefreshTimer) return;
      clearInterval(quotaRefreshTimer);
      quotaRefreshTimer = null;
    },
    clearTokenUsageAvailability: (agentId) => {
      tokenUsageAvailability.delete(agentId);
    },
    observeMainSession,
    recordContextUsage,
    clearContextLimit,
    clearContextUsage,
    clearAgent,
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
      const occurredAtMs = identity ? Date.parse(identity.occurredAt) : Date.now();
      void trackTelemetry(dailyTokenUsage.record(agentId, usage, identity, {
        backendId,
        model: resolvedModel,
        ...(byModel && byModel.length > 0 ? { byModel } : {}),
      })
        .then(() => {
          markDirtyDayAt(agentId, occurredAtMs);
          scheduleWorkingUsageSync(agentId);
        })
        .catch(() => {
          log.warn("daily token usage persistence failed", { agentId });
        }));
    },
    recordTurnEndReason: (agentId, reason, occurredAtMs) => {
      if (usageSealed) return;
      const targetMs = occurredAtMs ?? Date.now();
      const startIdleSeq = idleReportSeq.get(agentId) ?? 0;
      const coveredByIdle = (pendingIdleReports.get(agentId) ?? 0) > 0;
      void trackTelemetry(dailyTokenUsage.recordTurnEndReason(agentId, reason, occurredAtMs)
        .then(() => {
          markDirtyDayAt(agentId, targetMs);
          if (!coveredByIdle && (idleReportSeq.get(agentId) ?? 0) === startIdleSeq) scheduleWorkingUsageSync(agentId);
        })
        .catch(() => {
          log.warn("daily turn end reason persistence failed", { agentId });
        }));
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
      recordWsControlTelemetryEvent(ev, opTelemetry, {
        serverUrl: opts.analyticsServerUrl ?? opts.serverUrl,
        appVersion: opts.daemonVersion,
      });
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
        dedupe.clearQuotaSent(backend);
      }
      if (supportsBuiltinQuotaPolling(backend)) {
        refreshMachineQuota(backend, { forceDirty: true });
      }
    },
    reportAgentActivity,
    reportClonesSnapshot,
    syncDailyUsage,
    startActivityReassert,
    stopActivityReassert,
    stopAllActivityReasserts,
    activeMainAgentIds,
    activeAgentIds: () => {
      const active = new Set<string>(activeMainAgentIds());
      for (const agentId of deps.getLocalClones?.()?.workingCloneAgentIds() ?? []) {
        if (isBotRemoved(agentId)) continue;
        active.add(agentId);
      }
      return [...active];
    },
    markActivityReported: recordReportedActivity,
    resyncActivities: () => {
      const manager = deps.getManager();
      if (deps.isStopping() || !manager) return Promise.resolve([]);
      return trackTelemetry((async () => {
        const byAgent = new Map<string, { state: HostAgentActivity["state"]; mainState: HostAgentActivity["state"] }>();
        const addAgent = (agentId: string, state: HostAgentActivity["state"]) => {
          if (isBotRemoved(agentId)) return;
          byAgent.set(agentId, { state, mainState: mainActivity(agentId) });
        };
        for (const info of manager.liveAgentActivities()) addAgent(info.agentId, info.state);
        for (const agentId of deps.getLocalClones?.()?.workingCloneAgentIds() ?? []) {
          addAgent(agentId, "running");
        }
        for (const agentId of deps.getLocalClones?.()?.loadedCloneAgentIds?.() ?? []) {
          if (!byAgent.has(agentId)) addAgent(agentId, "idle");
        }
        for (const agentId of contextUsageByAgent.keys()) {
          if (!byAgent.has(agentId)) addAgent(agentId, "idle");
        }
        for (const agentId of reportedClonesAgents) {
          if (!byAgent.has(agentId)) addAgent(agentId, "idle");
        }
        for (const agentId of reportedContextUsageAgents) {
          if (!byAgent.has(agentId)) addAgent(agentId, "idle");
        }
        const trackedBotIds = await readDailyTokenUsage(
          () => dailyTokenUsage.trackedBotIds(),
          [],
          { op: "trackedBotIds" },
        );
        for (const botId of trackedBotIds) {
          if (!byAgent.has(botId)) addAgent(botId, "idle");
        }
        const entries = [...byAgent.entries()];
        const results = await Promise.allSettled(
          entries.map(async ([agentId, initial]) => ({
            agentId,
            initial,
            telemetry: await resolveUsageAndQuota(agentId, { fullWindow: true }),
          })),
        );
        const failed = results.find(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        );
        if (failed) throw failed.reason;
        if (deps.isStopping()) return [];
        // Drop snapshots whose live state/mainState moved while awaiting I/O,
        // and sample clones/contextUsage synchronously AFTER all awaits settle
        // so concurrent clone deletes or context clears are never resurrected.
        const activities: HostAgentActivity[] = [];
        for (const result of results) {
          const { agentId, initial, telemetry } = (
            result as PromiseFulfilledResult<{
              agentId: string;
              initial: { state: HostAgentActivity["state"]; mainState: HostAgentActivity["state"] };
              telemetry: { fields: UsageAndQuotaFields; dirtySeq: number };
            }>
          ).value;
          if (isBotRemoved(agentId)) continue;
          const liveState = effectiveActivity(agentId) ?? "idle";
          const liveMainState = mainActivity(agentId);
          if (liveState !== initial.state || liveMainState !== initial.mainState) continue;
          const activity: HostAgentActivity = {
            ...syncActivityPayload(
              { agentId, state: liveState, mainState: liveMainState },
              { forceClones: true, forceContextUsage: true },
            ),
            ...telemetry.fields,
          };
          dedupe.tagPayloadDirtySeq(activity, telemetry.dirtySeq);
          activities.push(activity);
        }
        return activities;
      })());
    },
    sealAndDrain: async () => {
      usageSealed = true;
      for (const agentId of contextThrottle.keys()) cancelContextTimer(agentId);
      contextThrottle.clear();
      dedupe.clearAllWorkingUsageTimers();
      await Promise.allSettled([...telemetryTasks, ...activityReportTails.values()]);
    },
  };
}
