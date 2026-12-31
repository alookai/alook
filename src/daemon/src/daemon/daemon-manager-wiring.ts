import type { BuiltinBackendId } from "@alook/agent-driver";
import type { DaemonFollowedChannelEntry, DaemonFollowListResponse, HostAgentActivity } from "@alook/shared";
import type { ResolveAccountEnvFn } from "../accounts/account-store.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import { buildBotHostConfig } from "../clones/runtime.js";
import type { CredentialBroker } from "../credentials/index.js";
import type { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import type { Logger } from "../logger.js";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import { UnknownBotError, UnknownRuntimeError, type AgentRouterOpts } from "../manager/agent-router.js";
import { sanitizeRemoteRuntimeConfig } from "../runtime-config.js";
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
import { DM_SERVER, parseRef, type HostCommand } from "../server/contract.js";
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
  >;
  resolvedCliPath: string | null | undefined;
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
  syncEffectiveActivity: (agentId: string, parentStateOverride?: HostAgentActivity["state"]) => void;
  selfSleepScheduler: DaemonSelfSleepScheduler | null;
  diagnosticTrace: DiagnosticFsmTrace;
  onRuntimeRawLine?: (agentId: string, line: string) => void;
  resolveAccountEnv?: ResolveAccountEnvFn;
  activeAccountIdFor?: ManagerRuntimeOpts["activeAccountIdFor"];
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
}

export type EffectiveActivitySync = ((
  agentId: string,
  source: "parent" | "clone",
  parentStateOverride?: HostAgentActivity["state"],
  backendIdOverride?: BuiltinBackendId | null,
) => boolean) & {
  clearAgent: (agentId: string) => void;
};

export function createEffectiveActivitySync(deps: {
  isStopping: () => boolean;
  telemetry: DaemonTelemetryController;
  getManager: () => AgentProcessManager | null;
  getRouter: () => AgentRouter | null;
  getFollowWatchdog: () => ChannelFollowWatchdog | null;
  getLivenessReminder?: () => Pick<RunningLivenessReminder, "observeActivity" | "clearAgent"> | null;
  getLocalClones: () => LocalCloneRuntime | null;
}): EffectiveActivitySync {
  const lastEffectiveState = new Map<string, HostAgentActivity["state"]>();
  const lastMainState = new Map<string, HostAgentActivity["state"]>();

  const sync = (
    agentId: string,
    source: "parent" | "clone",
    parentStateOverride?: HostAgentActivity["state"],
    backendIdOverride?: BuiltinBackendId | null,
  ): boolean => {
    if (deps.isStopping()) return false;
    const manager = deps.getManager();
    const localClones = deps.getLocalClones();
    const hasWorkingClones = localClones?.hasWorkingClones(agentId) ?? false;
    const parentState = parentStateOverride ?? manager?.agentActivity(agentId) ?? null;
    const nextMainState: HostAgentActivity["state"] = parentState ?? "idle";
    const nextState: HostAgentActivity["state"] = hasWorkingClones
      ? "running"
      : nextMainState;
    const prevState = lastEffectiveState.get(agentId);
    const prevMainState = lastMainState.get(agentId);
    if (prevState === nextState) {
      if (nextState === "running") deps.getLivenessReminder?.()?.observeActivity(agentId, true);
      if (prevMainState === nextMainState) return false;
      lastMainState.set(agentId, nextMainState);
      deps.telemetry.reportAgentActivity({ agentId, state: nextState, mainState: nextMainState });
      return true;
    }
    if (source === "clone" && prevState === undefined && nextState === "idle") return false;
    lastEffectiveState.set(agentId, nextState);
    lastMainState.set(agentId, nextMainState);

    deps.getFollowWatchdog()?.observeAgentActivity(agentId, nextState !== "idle");
    deps.getLivenessReminder?.()?.observeActivity(agentId, nextState === "running");
    const backendId =
      manager?.agentBackendId(agentId)
      ?? localClones?.activeBackendId(agentId)
      ?? backendIdOverride
      ?? null;
    deps.telemetry.reportAgentActivity({ agentId, state: nextState, mainState: nextMainState });
    if (nextState === "idle") {
      deps.telemetry.refreshMachineQuota(backendId ?? undefined);
      deps.telemetry.stopActivityReassert(agentId);
      if (manager && !manager.hasLiveSession(agentId)) {
        deps.getRouter()?.markLocallyStopped(agentId);
      }
    } else if (nextState === "starting" || nextState === "running") {
      deps.getRouter()?.markLocallyStarted(agentId);
      deps.telemetry.startActivityReassert(agentId);
    } else {
      deps.telemetry.stopActivityReassert(agentId);
    }
    return true;
  };

  return Object.assign(sync, {
    clearAgent(agentId: string): void {
      lastEffectiveState.delete(agentId);
      lastMainState.delete(agentId);
      deps.getLivenessReminder?.()?.clearAgent(agentId);
    },
  });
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
      return {
        agentId,
        workingDirectory: deps.workdirFor(agentId),
        credentialProxy: { broker, proxyUrl, runnerKey, capabilities: opts.capabilities },
        agentCliPath: deps.resolvedCliPath ?? opts.agentCliPath,
        ...(deps.resolveAccountEnv ? { resolveAccountEnv: deps.resolveAccountEnv } : {}),
        config: buildBotHostConfig(botMeta),
      } as Omit<HostLaunchContext, "prompt" | "standingPrompt"> & { config?: HostLaunchContext["config"] };
    },
    ...(opts.handshakeTimeoutMs !== undefined
      ? { handshakeTimeoutMs: opts.handshakeTimeoutMs }
      : {}),
    tickIntervalMs: opts.tickIntervalMs ?? 2000,
    onAgentSession: (info) => {
      if (deps.isStopping() || !deps.botSync.hasBot(info.agentId)) return;
      telemetry.clearTokenUsageAvailability(info.agentId);
      telemetry.observeMainSession(info.agentId, info.sessionId);
      deps.memoryReminder?.observeMainSession(info.agentId, info.sessionId);
      void channel.reportAgentSession(info);
    },
    onAgentActivity: (info) => {
      if (deps.isStopping()) return;
      selfSleepScheduler?.observeAgentActivity(info.agentId, info.state === "running");
      if (info.state === "idle") {
        inboxAckBeacons.clearActiveTurn(info.agentId);
      }
      const manager = deps.getManager();
      const hasBot = deps.botSync.hasBot(info.agentId);
      if (info.state !== "running" || hasBot) {
        void telemetry.activeRuntimeTracker.observeActivity(info.agentId, info.state, {
          backendId: manager?.agentBackendId(info.agentId) ?? null,
          model: manager?.agentCurrentModel(info.agentId) ?? null,
        });
      }
      channel.recordAgentActivity(info.agentId, info.state);
      if (!hasBot) return;
      deps.syncEffectiveActivity(info.agentId, info.state);
    },
    onAgentIdleSettled: (agentId) => {
      if (deps.isStopping()) return;
      inboxAckBeacons.clearActiveTurn(agentId);
      if (!deps.localClones?.hasWorkingClones(agentId)) {
        telemetry.stopActivityReassert(agentId);
      }
      channel.recordAgentActivity(agentId, "idle");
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
      void deps.memoryTurnTracker?.finishTurn(agentId, {
        sessionId,
        launchId,
        sessionClosing: sessionClosing === true || !ok || interrupted === true,
      });
      if (ok) {
        deps.wakeCooldown?.observeTurnSuccess(agentId);
        telemetry.observeSuccessfulTurn(deps.getManager()?.agentBackendId(agentId) ?? undefined);
      }
      if (endReason) {
        telemetry.recordTurnEndReason(agentId, endReason);
      }
      void telemetry.activeRuntimeTracker.checkpointWorker(agentId);
      telemetry.syncDailyUsage(agentId);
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
      if (!deps.isStopping()) {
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
    onBotAuditEvent: (agentId, event, context) => {
      if (deps.isStopping() || !deps.botSync.hasBot(agentId)) return;
      deps.emitBotAuditEvent(agentId, event, context);
      if (event.kind === "error") {
        deps.getFollowWatchdog()?.observeTurnOutcome(agentId, false);
      }
    },
    onAgentLocallyStopped: (info) => {
      deps.memoryTurnTracker?.clearAgent(info.agentId);
      if (!deps.localClones?.hasWorkingClones(info.agentId)) {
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
  manager: Pick<AgentProcessManager, "runningAgentCount" | "statusProjection" | "hasLiveSession">;
  localClones?: Pick<LocalCloneRuntime, "hasWorkingClones" | "workingCloneAgentIds">;
}): ReturnType<typeof setInterval> | null {
  if (!args.statusFilePath) return null;
  const statusPath = args.statusFilePath;
  const writeStatus = () => {
    const nowMs = Date.now();
    const agents = args.manager.statusProjection(nowMs).map((row) => (
      args.localClones?.hasWorkingClones(row.agentId)
        ? { ...row, derivedActivity: "running" as const, turnActive: true }
        : row
    ));
    let cloneOnlyRunning = 0;
    for (const agentId of args.localClones?.workingCloneAgentIds() ?? []) {
      if (!args.manager.hasLiveSession(agentId)) cloneOnlyRunning += 1;
    }
    writeStatusFile(statusPath, {
      writtenAt: nowMs,
      agentSummary: {
        total: args.botSync.isBotCacheReady() ? args.botSync.botCount() : null,
        running: args.manager.runningAgentCount() + cloneOnlyRunning,
      },
      agents,
    });
  };
  writeStatus();
  const statusTimer = setInterval(writeStatus, STATUS_WRITE_INTERVAL_MS);
  statusTimer.unref?.();
  return statusTimer;
}

export function isDmThreadRef(channelRef: string): boolean {
  try {
    const p = parseRef(channelRef.trim());
    return p.server === DM_SERVER && p.threadRootSeq !== undefined && p.seq === undefined;
  } catch {
    return false;
  }
}

export function isVerifiedOwnerDmThreadRef(channelRef: string, ownerHandle: string | undefined): boolean {
  const cleanOwner = ownerHandle?.trim().replace(/^@+/, "").toLowerCase();
  if (!cleanOwner || !isDmThreadRef(channelRef)) return false;
  return parseRef(channelRef.trim()).channel.toLowerCase() === cleanOwner;
}

export function createSidechatWakeRouter(args: {
  botSync: Pick<DaemonBotSyncController, "getBot" | "ensureBotRuntime" | "seedBotRuntimeFallback">;
  localClones: Pick<LocalCloneRuntime, "wakeOrCreateSidechatClone">;
  isOwnerDmWake: (cmd: Extract<HostCommand, { type: "agent:wake" }>) => boolean;
}): NonNullable<AgentRouterOpts["routeWakeToClone"]> {
  return async (cmd, checkFence) => {
    if (!args.isOwnerDmWake(cmd)) return false;
    const isAlive = (): boolean => {
      const status = checkFence?.() ?? "ok";
      if (status === "removed") throw new UnknownBotError(cmd.agentId);
      return status === "ok";
    };
    if (!isAlive()) return false;
    if (!args.botSync.getBot(cmd.agentId)?.runtime) {
      try {
        await args.botSync.ensureBotRuntime(cmd.agentId);
      } catch {
        // Fall back to sanitized cmd.config below if runtime is still absent.
      }
      if (!isAlive()) return false;
      if (!args.botSync.getBot(cmd.agentId)?.runtime && cmd.config?.runtime) {
        args.botSync.seedBotRuntimeFallback(cmd.agentId, sanitizeRemoteRuntimeConfig(cmd.config));
      }
    }
    const { channelId, channel: chRef, latestSeq, channelName } = cmd.unreadNotice;
    let routed: boolean;
    try {
      routed = await args.localClones.wakeOrCreateSidechatClone(
        cmd.agentId,
        channelId!,
        chRef,
        latestSeq,
        channelName,
      );
    } catch (err) {
      if (!isAlive()) return false;
      throw err;
    }
    if (!routed) {
      if (!isAlive()) return false;
      throw new Error(`Sidechat clone unavailable for bot ${cmd.agentId}`);
    }
    return routed;
  };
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
  routeWakeToClone?: ConstructorParameters<typeof AgentRouter>[0]["routeWakeToClone"];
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
          onAgentConfigOrReset: (agentId) => {
            args.wakeCooldown!.clearAgent(agentId);
          },
        }
      : {}),
    ...(args.stopSignal ? { stopSignal: args.stopSignal } : {}),
    warmExplicitModels: opts.warmExplicitModels ?? Boolean(opts.discoverModels),
    ...(args.ensureRuntimeHealthy ? { ensureRuntimeHealthy: args.ensureRuntimeHealthy } : {}),
    ...(args.routeWakeToClone ? { routeWakeToClone: args.routeWakeToClone } : {}),
    ...(args.botSync.writeFence ? { botWriteFence: args.botSync.writeFence } : {}),
    onBeforeAgent: async (agentId, options) => {
      await args.botSync.ensureBotEnrolled(agentId);
      args.ensureAgentWorkdir?.(agentId, options?.seedMemoryMd);
    },
  });
}

export function createDaemonLivenessReminder(args: {
  botSync: Pick<DaemonBotSyncController, "hasBot">;
  telemetry: Pick<DaemonTelemetryController, "recordOpTelemetry">;
  getManager: () => AgentProcessManager | null;
  getLocalClones: () => LocalCloneRuntime | null;
  deliverLocalMessage: (agentId: string, message: AgentMsg) => Promise<boolean>;
  wakeCooldown: WakeCooldownController;
  runningLivenessClock?: CreateDaemonOptions["runningLivenessClock"];
  log: Logger;
}): RunningLivenessReminder {
  return new RunningLivenessReminder({
    getActivity: (agentId) => {
      const manager = args.getManager();
      const agentState = manager?.snapshot().agents[agentId];
      return {
        parentRunning: Boolean(agentState && !agentState.resetting && manager?.agentActivity(agentId) === "running"),
        hasWorkingClones: args.getLocalClones()?.hasWorkingClones(agentId) ?? false,
      };
    },
    canDeliver: (agentId) => args.wakeCooldown.canRunBackgroundWake(agentId, "liveness_reminder"),
    deliver: (agentId, message) => {
      if (!args.botSync.hasBot(agentId)) return false;
      const ephemeralMsg = { ...message, ephemeral: true };
      const manager = args.getManager();
      return hasLiveOrStartingSession(manager, agentId)
        ? deliverToRegisteredAgent(manager!, agentId, ephemeralMsg)
        : args.deliverLocalMessage(agentId, ephemeralMsg);
    },
    onTelemetry: (event) =>
      args.telemetry.recordOpTelemetry({ kind: "operation", name: "daemon.liveness_reminder", ...event }),
    onLog: (level, msg, fields) => args.log[level](msg, fields),
    ...args.runningLivenessClock,
  });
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
  now?: () => number;
  log: Logger;
}): WakeCooldownController {
  return new WakeCooldownController({
    resolveScope: (agentId) => {
      const manager = args.getManager();
      const cfg = manager?.agentRuntimeConfig(agentId);
      const rawBackend = manager?.agentBackendId(agentId)
        ?? cfg?.runtime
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
