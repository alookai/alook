import type { BuiltinBackendId } from "@alook/agent-driver";
import type { DaemonFollowedChannelEntry, DaemonFollowListResponse } from "@alook/shared";
import type { ResolveAccountEnvFn } from "../accounts/account-store.js";
import { applyCloneLifecycleTeardown } from "../clones/daemon-runtime.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import { buildBotHostConfig } from "../clones/runtime.js";
import type { CredentialBroker } from "../credentials/index.js";
import type { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import type { Logger } from "../logger.js";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import { UnknownRuntimeError } from "../manager/agent-router.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import {
  AgentRouter,
  type AgentProcessManager,
  type ManagerRuntimeOpts,
  type PreparedUnreadDelivery,
  type SessionFactory,
  type UnreadDeliveryContext,
} from "../manager/index.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import type { WsControlChannel } from "../server/ws-control-channel.js";
import type { createTimelineRecorder } from "../timeline/index.js";
import type { MemoryReminder } from "../memory/size-reminder.js";
import type { MemoryTurnTracker } from "../memory/turn-diff.js";
import { writeStatusFile } from "../util/status-file.js";
import {
  ChannelFollowWatchdog,
  type ChannelFollowMutation,
  type ChannelFollowWatchdogOptions,
} from "./channel-follow-watchdog.js";
import type { DaemonBotSyncController } from "./daemon-bot-sync.js";
import type { LocalChannelFollowService } from "./local-services.js";
import {
  createStateReconciler,
  DaemonHttpError,
  fetchDaemonJson,
  isRetryableDaemonError,
} from "./state-reconciler.js";
import type { DiagnosticFsmTrace } from "./daemon-raw-trace.js";
import type { DaemonSelfSleepScheduler } from "./daemon-self-sleep.js";
import type { DaemonTelemetryController } from "./daemon-telemetry.js";
import { RunningLivenessReminder } from "./running-liveness-reminder.js";
import { ReplyDelayReminder } from "./reply-delay-reminder.js";
import {
  isCustomEndpointConfig,
  WakeCooldownController,
} from "./wake-cooldown.js";
import {
  deliverToRegisteredAgent,
  hasLiveOrStartingSession,
  isAgentBusy,
  type CreateDaemonOptions,
  type EmitBotAuditEventFn,
} from "./daemon-types.js";

/** How often the daemon rewrites the `daemon status` snapshot file (batch E2). */
const STATUS_WRITE_INTERVAL_MS = 5_000;

export interface DaemonManagerOptionsDeps {
  opts: Pick<
    CreateDaemonOptions,
    | "driverFor"
    | "sessionFactory"
    | "sessionSupportsBatchPreparation"
    | "capabilities"
    | "agentCliPath"
    | "handshakeTimeoutMs"
    | "tickIntervalMs"
    | "cloneIdleTimeoutMs"
  >;
  resolvedCliPath: string | null | undefined | (() => string | undefined);
  onAgentCliPathHealed?: (nextPath: string) => void;
  workdirFor: (agentId: string) => string;
  broker: CredentialBroker;
  proxyUrl: string;
  channel: WsControlChannel;
  inboxAckBeacons: InboxAckBeaconStore;
  timeline: ReturnType<typeof createTimelineRecorder>;
  memoryTurnTracker?: MemoryTurnTracker;
  memoryReminder?: Pick<
    MemoryReminder,
    "observeMainSession" | "observeTurnStart" | "observeTokenUsage" | "cancelPending" | "clearSession"
  >;
  telemetry: DaemonTelemetryController;
  botSync: DaemonBotSyncController;
  localClones?: LocalCloneRuntime;
  selfSleepScheduler: DaemonSelfSleepScheduler | null;
  onOperationalActivity?: () => void;
  diagnosticTrace: DiagnosticFsmTrace;
  onRuntimeRawLine?: (agentId: string, line: string) => void;
  resolveAccountEnv?: ResolveAccountEnvFn;
  activeAccountIdFor?: ManagerRuntimeOpts["activeAccountIdFor"];
  activeSessionScopeFor?: ManagerRuntimeOpts["activeSessionScopeFor"];
  onRuntimeError?: ManagerRuntimeOpts["onRuntimeError"];
  wakeCooldown?: WakeCooldownController;
  sessionFactory: SessionFactory;
  prepareUnreadDelivery: (
    agentId: string,
    message: AgentMsg,
    context?: UnreadDeliveryContext,
  ) => Promise<PreparedUnreadDelivery>;
  emitBotAuditEvent: EmitBotAuditEventFn;
  invalidateAgentUnreadBoundary: (agentId: string, preservePending?: boolean, dropLaunchId?: string) => void;
  log: Logger;
  isStopping: () => boolean;
  isOwnerPinned?: () => boolean;
  getManager: () => AgentProcessManager | null;
  getRouter: () => AgentRouter | null;
  getFollowWatchdog: () => ChannelFollowWatchdog | null;
  getLivenessReminder?: () => (
    Pick<RunningLivenessReminder, "observeActivity" | "clearAgent">
    & Partial<Pick<RunningLivenessReminder, "observeMainIdle" | "cancelPending">>
  ) | null;
}

export function createDaemonManagerOptions(deps: DaemonManagerOptionsDeps): ManagerRuntimeOpts {
  const {
    opts,
    broker,
    proxyUrl,
    channel,
    inboxAckBeacons,
    timeline,
    telemetry,
    botSync,
    selfSleepScheduler,
    diagnosticTrace,
    log,
  } = deps;

  return {
    // Wrap the caller's driverFor to short-circuit dispatch to a known-unhealthy
    // runtime. If the router flags the runtime as unhealthy we throw
    // UnknownRuntimeError with the healthy-only id list — the existing catch
    // in agentRouter.onCommand produces bot_runtime_missing + runtime_not_available
    // frames, matching the "runtime not installed" path.
    driverFor: (agentId, runtimeConfig) => {
      const requested = runtimeConfig?.runtime;
      const router = deps.getRouter();
      if (requested && router && !router.isRuntimeHealthy(requested)) {
        throw new UnknownRuntimeError(requested, router.healthyRuntimeIds());
      }
      return opts.driverFor(agentId, runtimeConfig);
    },
    sessionFactory: deps.sessionFactory,
    ...(deps.isOwnerPinned ? { isOwnerPinned: deps.isOwnerPinned } : {}),
    onRuntimeSpawnFailed: (runtimeId, reason) => {
      deps.getRouter()?.recordRuntimeSpawnFailure(runtimeId, reason);
    },
    onRuntimeSessionEstablished: (runtimeId) => {
      deps.getRouter()?.markRuntimeHealthy(runtimeId);
    },
    baseContextFor: (agentId: string) => {
      const runnerKey = botSync.getEnrolledKey(agentId);
      if (!runnerKey) throw new Error(`agent ${agentId} not enrolled yet — enroll before deliver`);

      const botMeta = botSync.getBot(agentId);
      const cliPath = typeof deps.resolvedCliPath === "function" ? deps.resolvedCliPath() : deps.resolvedCliPath;
      return {
        agentId,
        workingDirectory: deps.workdirFor(agentId),
        credentialProxy: { broker, proxyUrl, runnerKey, capabilities: opts.capabilities },
        agentCliPath: cliPath ?? opts.agentCliPath,
        ...(deps.onAgentCliPathHealed ? { onAgentCliPathHealed: deps.onAgentCliPathHealed } : {}),
        ...(deps.resolveAccountEnv ? { resolveAccountEnv: deps.resolveAccountEnv } : {}),
        config: buildBotHostConfig(botMeta),
      } as Omit<HostLaunchContext, "prompt" | "standingPrompt"> & { config?: HostLaunchContext["config"] };
    },
    ...(opts.handshakeTimeoutMs !== undefined
      ? { handshakeTimeoutMs: opts.handshakeTimeoutMs }
      : {}),
    tickIntervalMs: opts.tickIntervalMs
      ?? (opts.cloneIdleTimeoutMs && opts.cloneIdleTimeoutMs > 0 && opts.cloneIdleTimeoutMs < 2_000
        ? Math.max(10, Math.floor(opts.cloneIdleTimeoutMs / 4))
        : 2000),
    onAgentSession: (info) => {
      if (deps.isStopping() || !deps.botSync.hasBot(info.agentId)) return;
      telemetry.clearTokenUsageAvailability(info.agentId);
      telemetry.observeMainSession(info.agentId, info.sessionId);
      deps.memoryReminder?.observeMainSession(info.agentId, info.sessionId);
      void channel.reportAgentSession(info);
    },
    onWorkloadActivity: ({
      workloadId, ownerAgentId, kind, state, effectiveState, mainState,
      stateChanged, mainStateChanged, effectiveSuppressed, backendId, model,
    }) => {
      if (deps.isStopping()) return;
      const manager = deps.getManager();
      const hasBot = deps.botSync.hasBot(ownerAgentId);
      selfSleepScheduler?.observeWorkloadActivity(workloadId, state === "running");
      deps.onOperationalActivity?.();
      const isMainIdle = kind === "main" && state === "idle";
      if (isMainIdle) {
        inboxAckBeacons.clearActiveTurn(ownerAgentId);
        channel.recordAgentActivity(ownerAgentId, "idle");
      }
      if (state !== "running" || hasBot) {
        void telemetry.activeRuntimeTracker.observeActivity(
          ownerAgentId, state, { backendId, model }, kind === "clone" ? workloadId : undefined,
        );
      }
      if (!hasBot) return;
      if (kind === "clone" && state === "idle") {
        const willReportIdle = !effectiveSuppressed && stateChanged && effectiveState === "idle";
        if (!willReportIdle) telemetry.syncDailyUsage?.(ownerAgentId);
        if (backendId && (effectiveState !== "idle" || effectiveSuppressed || !stateChanged)) {
          telemetry.refreshMachineQuota(backendId);
        }
      }
      if (effectiveSuppressed) return;
      const syncLiveness = (running: boolean) => {
        const reminder = deps.getLivenessReminder?.();
        if (isMainIdle) reminder?.observeMainIdle?.(ownerAgentId, running);
        else reminder?.observeActivity(ownerAgentId, running);
      };
      if (mainStateChanged && !isMainIdle) channel.recordAgentActivity(ownerAgentId, mainState);
      if (!stateChanged) {
        if (mainStateChanged) {
          telemetry.reportAgentActivity({ agentId: ownerAgentId, state: effectiveState, mainState });
        } else if (kind === "clone") {
          telemetry.reportClonesSnapshot?.(ownerAgentId);
        }
        if (effectiveState === "running") syncLiveness(true);
        return;
      }
      deps.getFollowWatchdog()?.observeAgentActivity(ownerAgentId, effectiveState !== "idle");
      telemetry.reportAgentActivity({ agentId: ownerAgentId, state: effectiveState, mainState });
      if (effectiveState === "idle") {
        telemetry.refreshMachineQuota(backendId ?? undefined);
        telemetry.stopActivityReassert(ownerAgentId);
        if (manager && !manager.hasLiveSession(ownerAgentId)) deps.getRouter()?.markLocallyStopped(ownerAgentId);
      } else if (effectiveState === "starting" || effectiveState === "running") {
        deps.getRouter()?.markLocallyStarted(ownerAgentId);
        telemetry.startActivityReassert(ownerAgentId);
      } else {
        telemetry.stopActivityReassert(ownerAgentId);
      }
      syncLiveness(effectiveState === "running");
    },
    onAgentIdleSettled: (agentId) => {
      if (deps.isStopping()) return;
      inboxAckBeacons.clearActiveTurn(agentId);
      channel.recordAgentActivity(agentId, "idle");
      const hasWorkingClones = Boolean(deps.getManager()?.hasWorkingClones(agentId));
      if (!hasWorkingClones) {
        telemetry.stopActivityReassert(agentId);
      }
      if (deps.botSync.hasBot(agentId)) {
        deps.getLivenessReminder?.()?.observeMainIdle?.(agentId, hasWorkingClones);
      }
    },
    onTurnStarted: ({ agentId }) => {
      if (!deps.isStopping() && deps.botSync.hasBot(agentId)) {
        deps.memoryReminder?.observeTurnStart(agentId);
        deps.memoryTurnTracker?.beginTurn(agentId);
      }
    },
    onTurnCompleted: ({ agentId, ok, interrupted, endReason, sessionClosing, sessionId, launchId }) => {
      if (!sessionClosing) {
        inboxAckBeacons.clearActiveTurn(agentId);
        if (!deps.isStopping()) channel.clearWaitingForPull(agentId);
      }
      if (deps.isStopping() || !deps.botSync.hasBot(agentId)) return;
      if (!ok || interrupted) deps.memoryReminder?.cancelPending(agentId);
      if (!ok || interrupted || sessionClosing) deps.getLivenessReminder?.()?.cancelPending?.(agentId);
      void deps.memoryTurnTracker?.finishTurn(agentId, {
        sessionId,
        launchId,
        sessionClosing: sessionClosing === true || !ok || interrupted === true,
      });
      if (ok) {
        deps.wakeCooldown?.observeTurnSuccess(agentId);
        telemetry.observeSuccessfulTurn(deps.getManager()?.agentBackendId(agentId) ?? undefined);
      }
      void telemetry.activeRuntimeTracker.checkpointWorker(agentId);
      if (endReason) {
        telemetry.recordTurnEndReason(agentId, endReason);
      } else {
        telemetry.syncDailyUsage(agentId);
      }
      deps.getFollowWatchdog()?.observeTurnOutcome(agentId, ok);
    },
    onTurnEnded: ({ agentId, endReason }) => {
      if (!deps.botSync.hasBot(agentId)) return;
      telemetry.recordTurnEndReason(agentId, endReason);
    },
    onTokenUsageStatus: (info) => {
      if (deps.isStopping() || !deps.botSync.hasBot(info.agentId)) return;
      telemetry.setTokenUsageAvailability(info);
    },
    onTokenUsage: (info) => {
      if (!deps.botSync.hasBot(info.agentId)) return;
      telemetry.recordTokenUsage(info);
      if (!deps.isStopping() && !info.cloneHandle) {
        deps.memoryReminder?.observeTokenUsage(info.agentId, info.usage, info.identity);
      }
    },
    onContextUsage: (info) => {
      if (!deps.isStopping() && deps.botSync.hasBot(info.agentId)) {
        telemetry.recordContextUsage(info);
      }
    },
    onProviderQuota: telemetry.handleProviderQuota,
    onOpTelemetry: telemetry.recordOpTelemetry,
    ...(deps.activeAccountIdFor ? { activeAccountIdFor: deps.activeAccountIdFor } : {}),
    ...(deps.activeSessionScopeFor ? { activeSessionScopeFor: deps.activeSessionScopeFor } : {}),
    ...(deps.onRuntimeError || deps.wakeCooldown
      ? {
          onRuntimeError: (info) => {
            deps.wakeCooldown?.observeRuntimeError(info);
            deps.onRuntimeError?.(info);
          },
        }
      : {}),
    ...(deps.wakeCooldown
      ? {
          canRunBackgroundWake: (agentId, source) =>
            deps.wakeCooldown!.canRunBackgroundWake(agentId, source),
        }
      : {}),
    onAgentTeardown: async (agentId, reason) => {
      deps.getLivenessReminder?.()?.cancelPending?.(agentId);
      if (!deps.localClones || deps.isStopping() || !deps.botSync.hasBot(agentId)) return;
      await applyCloneLifecycleTeardown(deps.localClones, agentId, reason);
    },
    onBotAuditEvent: (agentId, event, context) => {
      if (deps.isStopping() || !deps.botSync.hasBot(agentId)) return;
      deps.emitBotAuditEvent(agentId, event, context);
      if (event.kind === "error") {
        deps.getFollowWatchdog()?.observeTurnOutcome(agentId, false);
      }
    },
    onAgentLocallyStopped: (info) => {
      deps.memoryTurnTracker?.clearAgent(info.agentId);
      deps.getLivenessReminder?.()?.cancelPending?.(info.agentId);
      if (!deps.getManager()?.hasWorkingClones(info.agentId)) {
        deps.getRouter()?.markLocallyStopped(info.agentId);
      }
    },
    onRuntimeRawLine: deps.onRuntimeRawLine,
    ...(diagnosticTrace.onFsmTransition
      ? { onFsmTransition: diagnosticTrace.onFsmTransition }
      : {}),
    timeline,
    wakePromptFooter:
      "Use `alook inbox pull` to read your messages. If any message addresses you, pause your current work immediately to reply/ack and help first, then resume.",
    stampWakePromptTime: true,
    sessionSupportsBatchPreparation: opts.sessionSupportsBatchPreparation ?? !opts.sessionFactory,
    onUnreadDropped: (agentId, launchId, retryable) => {
      if (!deps.isStopping() && launchId !== undefined) channel.releaseInFlight(agentId, launchId, retryable === true);
    },
    onSessionBoundaryReset: (agentId, { preservePending, dropLaunchId, sessionForgotten, modelSwitched }) => {
      deps.memoryTurnTracker?.clearAgent(agentId);
      deps.getLivenessReminder?.()?.cancelPending?.(agentId);
      if (sessionForgotten) {
        telemetry.clearContextUsage(agentId);
        deps.memoryReminder?.clearSession(agentId);
      } else {
        if (modelSwitched) telemetry.clearContextLimit(agentId);
        deps.memoryReminder?.cancelPending(agentId);
      }
      if (!deps.isStopping()) deps.invalidateAgentUnreadBoundary(agentId, preservePending, dropLaunchId);
    },
    prepareUnreadDelivery: deps.prepareUnreadDelivery,
    logger: log.child("manager"),
  };
}

export function startDaemonStatusWriter(args: {
  statusFilePath?: string;
  botSync: Pick<DaemonBotSyncController, "isBotCacheReady" | "botCount">;
  manager: Pick<AgentProcessManager, "runningAgentCount" | "statusProjection">;
}): ReturnType<typeof setInterval> | null {
  if (!args.statusFilePath) return null;
  const statusPath = args.statusFilePath;
  const writeStatus = () => {
    const nowMs = Date.now();
    writeStatusFile(statusPath, {
      writtenAt: nowMs,
      agentSummary: {
        total: args.botSync.isBotCacheReady() ? args.botSync.botCount() : null,
        running: args.manager.runningAgentCount(),
      },
      agents: args.manager.statusProjection(nowMs),
    });
  };
  writeStatus();
  const statusTimer = setInterval(writeStatus, STATUS_WRITE_INTERVAL_MS);
  statusTimer.unref?.();
  return statusTimer;
}

export function createDaemonRouter(args: {
  opts: Pick<
    CreateDaemonOptions,
    | "runtimeReport"
    | "onStopRequested"
    | "handleRefresh"
    | "hostname"
    | "platform"
    | "arch"
    | "osRelease"
    | "daemonVersion"
    | "deviceFingerprint"
    | "discoverModels"
    | "warmExplicitModels"
  >;
  manager: AgentProcessManager;
  channel: WsControlChannel;
  machineService: import("./local-machine-service.js").LocalMachineService;
  telemetry: DaemonTelemetryController;
  botSync: DaemonBotSyncController;
  ensureAgentWorkdir?: (agentId: string, seedMemoryMd?: string) => void;
  ensureRuntimeHealthy?: (runtimeId: string) => Promise<boolean>;
  e2eePubKey?: string;
  hostFingerprint?: string;
  ownerIngress?: Pick<DaemonGateway, "getReadySecurityFields">;
  appendRecentContext: ConstructorParameters<typeof AgentRouter>[0]["appendRecentContext"];
  wakeCooldown?: WakeCooldownController;
  stopSignal?: AbortSignal;
  log: Logger;
}): AgentRouter {
  const { opts } = args;
  return new AgentRouter({
    manager: args.manager,
    channel: args.channel,
    runtimeReport: opts.runtimeReport,
    machineService: args.machineService,
    supportsMachineStop: typeof opts.onStopRequested === "function",
    supportsMachineRefresh: typeof opts.handleRefresh === "function",
    hostname: opts.hostname,
    platform: opts.platform,
    arch: opts.arch,
    osRelease: opts.osRelease,
    daemonVersion: opts.daemonVersion,
    deviceFingerprint: opts.deviceFingerprint,
    ...(args.e2eePubKey ? { e2eePubKey: args.e2eePubKey } : {}),
    ...(args.hostFingerprint ? { hostFingerprint: args.hostFingerprint } : {}),
    ...(args.ownerIngress ? { ownerIngress: args.ownerIngress } : {}),
    timeZone: () => args.telemetry.dailyTokenUsage.timeZone,
    providerQuotas: args.telemetry.providerQuotaSnapshots,
    runningAgents: args.telemetry.activeAgentIds,
    runningMainAgents: args.telemetry.activeMainAgentIds,
    resyncActivities: args.telemetry.resyncActivities,
    onResyncActivitySent: args.telemetry.markActivityReported,
    logger: args.log.child("router"),
    appendRecentContext: args.appendRecentContext,
    ...(args.wakeCooldown
      ? {
          canDeliverScheduledEvent: (agentId) =>
            args.wakeCooldown!.canRunBackgroundWake(agentId, "cloud_schedule"),
          deferWakeIfCooledDown: (cmd, wakeOpts) =>
            args.wakeCooldown!.deferWake(cmd, wakeOpts),
          onAgentConfigOrReset: (agentId, options) => {
            args.wakeCooldown!.clearAgent(agentId, options);
          },
        }
      : {}),
    ...(args.stopSignal ? { stopSignal: args.stopSignal } : {}),
    warmExplicitModels: opts.warmExplicitModels ?? Boolean(opts.discoverModels),
    ...(args.ensureRuntimeHealthy ? { ensureRuntimeHealthy: args.ensureRuntimeHealthy } : {}),
    ...(args.botSync.writeFence ? { botWriteFence: args.botSync.writeFence } : {}),
    onBeforeAgent: async (agentId, options) => {
      await args.botSync.ensureBotEnrolled(agentId);
      args.ensureAgentWorkdir?.(agentId, options?.seedMemoryMd);
    },
  });
}

export function createDaemonReminders(args: {
  botSync: Pick<DaemonBotSyncController, "hasBot">;
  telemetry: Pick<DaemonTelemetryController, "recordOpTelemetry">;
  getManager: () => AgentProcessManager | null;
  getLocalClones: () => LocalCloneRuntime | null;
  deliverLocalMessage: (agentId: string, message: AgentMsg) => Promise<boolean>;
  wakeCooldown: WakeCooldownController;
  runningLivenessClock?: CreateDaemonOptions["runningLivenessClock"];
  replyDelayReminderClock?: CreateDaemonOptions["replyDelayReminderClock"];
  log: Logger;
}) {
  const isParentRunning = (agentId: string) => {
    const manager = args.getManager();
    const agentState = manager?.snapshot().agents[agentId];
    return Boolean(agentState && !agentState.resetting && manager?.agentActivity(agentId) === "running");
  };
  const deliverEphemeral = (agentId: string, message: { id: string; text: string }, delivery?: "next_turn") => {
    const manager = args.getManager();
    if (!args.botSync.hasBot(agentId) || manager?.snapshot().agents[agentId]?.resetting) return false;
    const msg: AgentMsg = { ...message, ephemeral: true, ...(delivery ? { delivery } : {}) };
    return hasLiveOrStartingSession(manager, agentId)
      ? deliverToRegisteredAgent(manager!, agentId, msg)
      : args.deliverLocalMessage(agentId, msg);
  };
  const onLog = (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => args.log[level](msg, fields);
  const telemetryFor = (name: string) => (
    event: Omit<import("../telemetry/op-telemetry-buffer.js").DaemonOpEvent, "kind" | "name">,
  ) => args.telemetry.recordOpTelemetry({ kind: "operation", name, ...event });

  const livenessReminder = new RunningLivenessReminder({
    getActivity: (agentId) => ({
      parentRunning: isParentRunning(agentId),
      hasWorkingClones: args.getLocalClones()?.hasWorkingClones(agentId) ?? false,
    }),
    canDeliver: (agentId) => args.wakeCooldown.canRunBackgroundWake(agentId, "liveness_reminder"),
    deliver: (agentId, message) => deliverEphemeral(agentId, message, "next_turn"),
    onTelemetry: telemetryFor("daemon.liveness_reminder"),
    onLog,
    ...args.runningLivenessClock,
  });
  const replyDelayReminder = new ReplyDelayReminder({
    isParentRunning,
    canDeliver: (agentId) => args.wakeCooldown.canRunBackgroundWake(agentId, "reply_delay_reminder"),
    deliver: (agentId, message) => deliverEphemeral(agentId, message),
    onTelemetry: telemetryFor("daemon.reply_delay_reminder"),
    onLog,
    ...args.replyDelayReminderClock,
  });
  return {
    livenessReminder,
    replyDelayReminder,
    clearReminders: (agentId: string) => {
      livenessReminder.clearAgent(agentId);
      replyDelayReminder.clearAgent(agentId);
    },
    stopReminders: () => {
      livenessReminder.stop();
      replyDelayReminder.stop();
    },
  };
}

export function createDaemonWakeCooldown(args: {
  botSync: Pick<DaemonBotSyncController, "getBot">;
  accountCoordinator: {
    getCachedQuota: (
      pool: import("../accounts/index.js").AccountPool,
      accountId: string | null,
    ) => { earliestResetAt?: string | null } | null | undefined;
  };
  getManager: () => AgentProcessManager | null;
  activeAccountIdFor: (backendId: string, options?: { hasCustomEndpoint?: boolean }) => string | null;
  onOpTelemetry?: (event: import("../telemetry/op-telemetry-buffer.js").DaemonOpEvent) => void;
  onReplayDeferredWake?: (cmd: import("./wake-cooldown.js").DeferredAmbientWake) => void;
  now?: () => number;
  log: Logger;
}): WakeCooldownController {
  return new WakeCooldownController({
    resolveScope: (agentId) => {
      const manager = args.getManager();
      const cfg = manager?.agentRuntimeConfig(agentId);
      const rawBackend = cfg?.runtime
        ?? manager?.agentBackendId(agentId)
        ?? args.botSync.getBot(agentId)?.runtime
        ?? null;
      const backendId = rawBackend ? (rawBackend as BuiltinBackendId) : null;
      const hasCustomEndpoint = isCustomEndpointConfig(cfg);
      const accountId = backendId
        ? args.activeAccountIdFor(backendId, { hasCustomEndpoint })
        : null;
      return { backendId, accountId, hasCustomEndpoint };
    },
    getCachedQuotaResetAt: (pool, accountId) =>
      args.accountCoordinator.getCachedQuota(pool, accountId)?.earliestResetAt ?? undefined,
    ...(args.onOpTelemetry ? { onOpTelemetry: args.onOpTelemetry } : {}),
    ...(args.onReplayDeferredWake ? { onReplayDeferredWake: args.onReplayDeferredWake } : {}),
    ...(args.now ? { now: args.now } : {}),
    log: args.log.child("cooldown"),
  });
}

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
  getManager: () => AgentProcessManager | null;
  getLocalClones?: () => LocalCloneRuntime | null;
  canDeliverFollowReminder?: (agentId: string) => boolean;
  deliverLocalMessage: (agentId: string, message: AgentMsg) => Promise<boolean>;
}

export function createDaemonFollowSync(deps: DaemonFollowSyncDeps) {
  let watchdog: ChannelFollowWatchdog | null = null;
  let mutationGen = 0;
  const logErr = (err: unknown, botId?: string) => {
    if (deps.isStopping()) return;
    const detail = err instanceof DaemonHttpError
      ? { status: err.status }
      : { err: err instanceof Error ? err.message : String(err) };
    deps.log.warn("follow snapshot fetch failed", {
      ...(botId ? { botId } : {}),
      ...detail,
      retryable: isRetryableDaemonError(err),
    });
  };
  const fetchFollows = async (botId?: string, signal?: AbortSignal) => {
    const json = await fetchDaemonJson<Partial<DaemonFollowListResponse>>({
      serverUrl: deps.serverUrl,
      path: `/api/community/daemon/follow${botId ? `?botId=${encodeURIComponent(botId)}` : ""}`,
      machineKey: deps.machineKey,
      signal: signal ?? deps.stopSignal,
      timeoutMs: signal ? 0 : 10_000,
      label: "follow",
    });
    if (!json || typeof json.follows !== "object" || json.follows === null || Array.isArray(json.follows)) {
      throw Object.assign(new Error("invalid_payload"), { retryable: false });
    }
    return json.follows;
  };
  const applyFollowSnapshot = (snapshot: Record<string, DaemonFollowedChannelEntry[]>) => {
    const manager = deps.getManager();
    if (!manager) return;
    const filtered: Record<string, DaemonFollowedChannelEntry[]> = {};
    const agents = manager.snapshot().agents;
    const clones = deps.getLocalClones?.() ?? null;
    for (const [id, entries] of Object.entries(snapshot)) {
      if (!deps.hasBot(id)) continue;
      filtered[id] = entries;
      watchdog?.observeAgentActivity(id, isAgentBusy(agents[id]) || Boolean(clones?.hasWorkingClones(id)));
    }
    watchdog?.hydrateAll(filtered);
  };
  const followReconciler = createStateReconciler({
    stopSignal: deps.stopSignal,
    backoffMs: deps.followHydrationRetryDelaysMs ?? FOLLOW_HYDRATION_RETRY_DELAYS_MS,
    reconcile: async (ctx) => {
      const startGen = mutationGen;
      const follows = await fetchFollows(undefined, ctx.signal);
      if (deps.isStopping()) return;
      if (mutationGen !== startGen) {
        followReconciler.request("local_mutation");
        return;
      }
      applyFollowSnapshot(follows);
      if (ctx.attempt > 0) {
        deps.log.info("follow snapshot hydration recovered", {
          bots: Object.keys(follows).length,
          attempt: ctx.attempt,
        });
      }
    },
    onError: (err) => logErr(err),
  });
  return {
    localFollowService: {
      applyMutation: (input: ChannelFollowMutation) => {
        mutationGen += 1;
        watchdog?.applyMutation(input);
      },
    } satisfies LocalChannelFollowService,
    getWatchdog: () => watchdog,
    initWatchdog: () => {
      watchdog = new ChannelFollowWatchdog({
        ...(deps.canDeliverFollowReminder ? { canDeliver: deps.canDeliverFollowReminder } : {}),
        deliver: (agentId, message) => {
          if (deps.isStopping() || !deps.hasBot(agentId)) return false;
          const manager = deps.getManager();
          return manager && hasLiveOrStartingSession(manager, agentId)
            ? deliverToRegisteredAgent(manager, agentId, message)
            : deps.deliverLocalMessage(agentId, message);
        },
        syncAgentFollow: async (agentId) => {
          if (deps.isStopping() || !deps.hasBot(agentId)) return [];
          const startGen = mutationGen;
          try {
            const follows = await fetchFollows(agentId);
            if (deps.isStopping() || !deps.hasBot(agentId)) return [];
            return mutationGen === startGen ? (follows[agentId] ?? []) : null;
          } catch (err) {
            logErr(err, agentId);
            return null;
          }
        },
        ...deps.channelFollowClock,
      });
    },
    getMutationGeneration: () => mutationGen,
    clearAgent: (agentId: string) => {
      mutationGen += 1;
      watchdog?.clearAgent(agentId);
    },
    applyFollowSnapshot,
    requestSync: (reason: string) => followReconciler.request(reason),
    pause: () => followReconciler.pause(),
    resume: (triggerReason?: string) => followReconciler.resume(triggerReason ? { triggerReason } : undefined),
    stop: () => {
      followReconciler.stop();
      watchdog?.stop();
    },
  };
}
