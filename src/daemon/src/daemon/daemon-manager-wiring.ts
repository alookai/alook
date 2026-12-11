import { formatHandle } from "@alook/shared/lib/discriminator";
import type { CredentialBroker } from "../credentials/index.js";
import type { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import type { Logger } from "../logger.js";
import { UnknownRuntimeError } from "../manager/agent-router.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import {
  AgentRouter,
  type AgentProcessManager,
  type ManagerRuntimeOpts,
  type PreparedUnreadDelivery,
  type TypingChannelScope,
} from "../manager/index.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import { scrubRuntimeErrorDiagnosticText } from "../runtime/error-diagnostics.js";
import type { WsControlChannel } from "../server/ws-control-channel.js";
import type { createTimelineRecorder } from "../timeline/index.js";
import { writeStatusFile } from "../util/status-file.js";
import type { ChannelFollowWatchdog } from "./channel-follow-watchdog.js";
import type { DaemonBotSyncController } from "./daemon-bot-sync.js";
import type { DiagnosticFsmTrace } from "./daemon-raw-trace.js";
import type { DaemonSelfSleepScheduler } from "./daemon-self-sleep.js";
import type { DaemonTelemetryController } from "./daemon-telemetry.js";
import {
  createBuiltinDaemonSessionFactory,
  type CreateDaemonOptions,
  type EmitBotAuditEventFn,
} from "./daemon-types.js";
import type { DaemonTypingController } from "./daemon-typing.js";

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
  telemetry: DaemonTelemetryController;
  typing: DaemonTypingController;
  botSync: DaemonBotSyncController;
  selfSleepScheduler: DaemonSelfSleepScheduler | null;
  diagnosticTrace: DiagnosticFsmTrace;
  onRuntimeRawLine?: (agentId: string, line: string) => void;
  prepareUnreadDelivery: (
    agentId: string,
    message: AgentMsg,
    fallbackTypingChannels?: readonly TypingChannelScope[],
  ) => Promise<PreparedUnreadDelivery>;
  emitBotAuditEvent: EmitBotAuditEventFn;
  invalidateAgentUnreadBoundary: (agentId: string, preservePending?: boolean, dropLaunchId?: string) => void;
  log: Logger;
  isStopping: () => boolean;
  getManager: () => AgentProcessManager | null;
  getRouter: () => AgentRouter | null;
  getFollowWatchdog: () => ChannelFollowWatchdog | null;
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
    typing,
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
    sessionFactory: opts.sessionFactory ?? createBuiltinDaemonSessionFactory(deps.onRuntimeRawLine, (agentId, text) => {
      log.warn("runtime stderr", { agentId, message: scrubRuntimeErrorDiagnosticText(text).slice(0, 1_024) });
    }),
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
        config: {
          ...(botMeta?.name ? { agentName: botMeta.name } : {}),
          ...(botMeta?.discriminator ? { agentDiscriminator: botMeta.discriminator } : {}),
          ...(botMeta?.name && botMeta?.discriminator
            ? { agentHandle: `@${formatHandle(botMeta.name, botMeta.discriminator)}` }
            : {}),
          ...(botMeta?.description ? { description: botMeta.description } : {}),
          ...(botMeta?.ownerName && botMeta?.ownerDiscriminator
            ? { ownerHandle: `@${formatHandle(botMeta.ownerName, botMeta.ownerDiscriminator)}` }
            : {}),
        } as HostLaunchContext["config"],
      } as Omit<HostLaunchContext, "prompt" | "standingPrompt"> & { config?: HostLaunchContext["config"] };
    },
    ...(opts.handshakeTimeoutMs !== undefined
      ? { handshakeTimeoutMs: opts.handshakeTimeoutMs }
      : {}),
    tickIntervalMs: opts.tickIntervalMs ?? 2000,
    onAgentSession: (info) => {
      telemetry.clearTokenUsageAvailability(info.agentId);
      void channel.reportAgentSession(info);
    },
    onAgentActivity: (info) => {
      if (deps.isStopping()) return;
      selfSleepScheduler?.observeAgentActivity(info.agentId, info.state === "running");
      deps.getFollowWatchdog()?.observeAgentActivity(info.agentId, info.state !== "idle");
      const manager = deps.getManager();
      void telemetry.activeRuntimeTracker.observeActivity(info.agentId, info.state, {
        backendId: manager?.agentBackendId(info.agentId) ?? null,
        model: manager?.agentCurrentModel(info.agentId) ?? null,
      });
      telemetry.reportAgentActivity(info);
      if (info.state === "idle") {
        inboxAckBeacons.clearActiveTurn(info.agentId);
        telemetry.refreshMachineQuota(manager?.agentBackendId(info.agentId) ?? undefined);
      }
      channel.recordAgentActivity(info.agentId, info.state);
      if (info.state === "starting" || info.state === "running") {
        deps.getRouter()?.markLocallyStarted(info.agentId);
        if (info.state === "running") {
          typing.activateFollowedTypingChannels(info.agentId);
        }
        if (!typing.hasHeartbeat(info.agentId)) {
          typing.startTypingHeartbeat(info.agentId);
        }
      } else {
        typing.emitTypingStopsAndClear(info.agentId);
      }
    },
    onAgentIdleSettled: (agentId) => {
      if (deps.isStopping()) return;
      inboxAckBeacons.clearActiveTurn(agentId);
      channel.recordAgentActivity(agentId, "idle");
    },
    onTypingChannelsActivated: ({ agentId, channels }) => typing.activateTypingChannels(agentId, channels),
    onTurnCompleted: ({ agentId, ok, sessionClosing }) => {
      if (!sessionClosing) {
        inboxAckBeacons.clearActiveTurn(agentId);
        if (!deps.isStopping()) channel.clearWaitingForPull(agentId);
      }
      if (!deps.isStopping()) {
        typing.emitTypingStopsForUnfollowedScopes(agentId);
        deps.getFollowWatchdog()?.observeTurnOutcome(agentId, ok);
      }
    },
    onTokenUsageStatus: telemetry.setTokenUsageAvailability,
    onTokenUsage: telemetry.recordTokenUsage,
    onProviderQuota: telemetry.handleProviderQuota,
    onBotAuditEvent: (agentId, event, context) => {
      deps.emitBotAuditEvent(agentId, event, context);
      if (event.kind === "error") {
        deps.getFollowWatchdog()?.observeTurnOutcome(agentId, false);
      }
    },
    onAgentLocallyStopped: (info) => {
      deps.getRouter()?.markLocallyStopped(info.agentId);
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
      if (!deps.isStopping()) channel.releaseInFlight(agentId, launchId, retryable === true);
    },
    onSessionBoundaryReset: (agentId, { preservePending, dropLaunchId }) => {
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
  >;
  manager: AgentProcessManager;
  channel: WsControlChannel;
  machineService: import("./local-machine-service.js").LocalMachineService;
  telemetry: DaemonTelemetryController;
  botSync: DaemonBotSyncController;
  appendRecentContext: ConstructorParameters<typeof AgentRouter>[0]["appendRecentContext"];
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
    timeZone: () => args.telemetry.dailyTokenUsage.timeZone,
    providerQuotas: args.telemetry.providerQuotaSnapshots,
    resyncActivities: args.telemetry.resyncActivities,
    logger: args.log.child("router"),
    appendRecentContext: args.appendRecentContext,
    onBeforeAgent: args.botSync.ensureBotEnrolled,
  });
}
