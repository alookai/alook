import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "os";
import { join, resolve, sep } from "node:path";
import { createBuiltinAgentDriverSdk, scrubAgentDriverDiagnosticText } from "@alook/agent-driver/host";
import { formatHandle } from "@alook/shared/lib/discriminator";
import {
  AccountAutoSwitchCoordinator,
  AccountLoginManager,
  AccountStore,
  backendToAccountPool,
  createAccountEnvResolver,
  MachineAccountsService,
  poolToBackends,
  type AccountPool,
} from "../accounts/index.js";
import { CredentialBroker, startCredentialProxy } from "../credentials/index.js";
import { createLazyComputerDriverController } from "../credentials/proxy-local-computer.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { loadOrCreateMachineE2eeKey } from "../clones/e2ee.js";
import { PeerKeyPinStore, TunnelReplayGuard } from "../clones/e2ee-trust.js";
import { readHostFingerprint } from "../util/device-fingerprint.js";
import { resolveDaemonInstallSource } from "../cli/daemon-install-source.js";
import { resolveLocalBridgePath } from "../credentials/local-paths.js";
import { resolveAlookCliPathWithFallback } from "../discovery.js";
import { createLogger } from "../logger.js";
import {
  AgentProcessManager,
  UnknownBotError,
  type AgentRouter,
  type SessionFactory,
} from "../manager/index.js";
import { sanitizeRemoteRuntimeConfig } from "../runtime-config.js";
import { PiiStore } from "../pii/store.js";
import { createMemoryTurnTracker } from "../memory/turn-diff.js";
import { MemoryReminder } from "../memory/size-reminder.js";
import { LocalTriggerManager } from "../triggers/manager.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import { createTimelineRecorder, sweepTimelineHistory } from "../timeline/index.js";
import { removeManagedBotDirectory } from "../cli/daemon-storage-cleanup.js";
import { createDaemonLocalCloneRuntime } from "../clones/daemon-runtime.js";
import { createDaemonBotSync, type DaemonBotSyncController } from "./daemon-bot-sync.js";
import { createDaemonFollowSync } from "./daemon-follow-sync.js";
import {
  createDaemonManagerOptions,
  createDaemonRouter,
  createEffectiveActivitySync,
  isDmThreadRef,
  isVerifiedOwnerDmThreadRef,
  startDaemonStatusWriter,
} from "./daemon-manager-wiring.js";
import {
  createDiagnosticFsmTrace,
  createRuntimeRawLineTap,
  parseRuntimeRawTraceAgentIds,
  RUNTIME_RAW_TRACE_AGENT_IDS_ENV,
} from "./daemon-raw-trace.js";
import { createDaemonRecovery } from "./daemon-recovery.js";
import { DaemonSelfSleepScheduler } from "./daemon-self-sleep.js";
import { createDaemonTelemetry } from "./daemon-telemetry.js";
import {
  createBuiltinDaemonSessionFactory,
  deliverToRegisteredAgent,
  hasLiveOrStartingSession,
  resolveDaemonAccountStoreOptions,
  type CreateDaemonOptions,
  type EmitBotAuditEventFn,
  type RunningDaemon,
} from "./daemon-types.js";
import {
  createDaemonCredentialProxyOptions,
  createDaemonLocalServices,
  createPrepareUnreadDelivery,
  type PrepareUnreadDeliveryController,
} from "./daemon-unread-wiring.js";
import { createDaemonImConnectorManager, registerDaemonWsHandlers } from "./daemon-ws-handlers.js";
import { startLocalBridgeServer, type RunningLocalBridge } from "./local-bridge-server.js";
import { LocalMachineService } from "./local-machine-service.js";
import { LocalSelfUploadCache } from "./local-self-upload-cache.js";
import { createRecentContextPromptAppender } from "./recent-context-prompt.js";
import { RunningLivenessReminder } from "./running-liveness-reminder.js";
import { createRuntimeReprobe, createRuntimeSelfHeal } from "./runtime-self-heal.js";
import { RuntimeUpdater } from "./runtime-updater.js";

export {
  createRuntimeRawLineTap,
  deriveAuditLogSubcommand,
  parseRuntimeRawTraceAgentIds,
  RUNTIME_RAW_TRACE_AGENT_IDS_ENV,
} from "./daemon-raw-trace.js";
export {
  createBuiltinDaemonSessionFactory,
  type CreateDaemonOptions,
  type DaemonWebSocketFactory,
  type RunningDaemon,
} from "./daemon-types.js";

const SAFE_AGENT_WORKDIR_SEGMENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function resolveAgentWorkdir(workingDirectoryBase: string, agentId: string): string {
  if (!SAFE_AGENT_WORKDIR_SEGMENT_RE.test(agentId) || /^\.+$/.test(agentId)) {
    throw new Error(`Invalid agentId for working directory: ${JSON.stringify(agentId)}`);
  }
  const base = resolve(workingDirectoryBase);
  const target = resolve(base, agentId);
  const basePrefix = base.endsWith(sep) ? base : `${base}${sep}`;
  if (!target.startsWith(basePrefix)) {
    throw new Error(`Resolved agent working directory escapes base: ${JSON.stringify(agentId)}`);
  }
  return join(workingDirectoryBase, agentId);
}

export function ensureAgentWorkdir(workingDirectoryBase: string, agentId: string): string {
  const target = resolveAgentWorkdir(workingDirectoryBase, agentId);
  try {
    if (!lstatSync(workingDirectoryBase).isDirectory()) return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return target;
    mkdirSync(workingDirectoryBase, { recursive: true });
    if (!lstatSync(workingDirectoryBase).isDirectory()) return target;
  }
  try {
    lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        mkdirSync(target);
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
      }
    }
  }
  return target;
}

export async function createDaemon(opts: CreateDaemonOptions): Promise<RunningDaemon> {
  const log = opts.logger ?? createLogger({ header: "@alook/daemon" });
  const recentContextSdk = createBuiltinAgentDriverSdk();
  const appendRecentContext = createRecentContextPromptAppender(
    (input) => recentContextSdk.discoverRecentContext(input as never),
  );
  const fallbackBase = (process.env.ALOOK_PROJECT_ROOT || `${homedir()}/.alook`) + "/daemon";
  const workingDirectoryBase = opts.workingDirectoryBase ?? fallbackBase;
  const workdirFor = (agentId: string) => resolveAgentWorkdir(workingDirectoryBase, agentId);

  let stopping = false;
  const stopAbort = new AbortController();
  let stopPromise: Promise<void> | undefined;
  let managerRef: AgentProcessManager | null = null;
  let channelRef: WsControlChannel | null = null;
  let router: AgentRouter | null = null;
  let brokerRef: CredentialBroker | null = null;
  let localClonesRef: ReturnType<typeof createDaemonLocalCloneRuntime> | null = null;
  let localTriggersRef: LocalTriggerManager | null = null;
  let prepareUnreadDeliveryRef: PrepareUnreadDeliveryController | null = null;

  const telemetryDir = opts.daemonDir ?? opts.fsmTraceDir ?? workingDirectoryBase;
  const legacyTelemetryDir = resolve(telemetryDir) !== resolve(workingDirectoryBase)
    ? workingDirectoryBase
    : undefined;

  const accountStore = new AccountStore(resolveDaemonAccountStoreOptions(opts));
  let localMachineServiceRef: LocalMachineService | null = null;
  const getLiveRuntime = (id: string) =>
    localMachineServiceRef?.getRuntime(id) ?? opts.runtimeReport.find((r) => r.id === id);
  const initialAgy = opts.runtimeReport.find((r) => r.id === "agy");
  let lastReportedAgyVersion: string | null = initialAgy?.status === "healthy" ? (initialAgy.version ?? null) : null;
  let cachedAgyVersion: string | null = lastReportedAgyVersion;
  let cachedAgyCheckedAt = Date.now();
  let agyVersionProbeInFlight = false;
  let accountLoginManagerRef: AccountLoginManager | null = null;
  const getAgyVersion = (): string | null => {
    const live = getLiveRuntime("agy");
    if (!live || live.status !== "healthy") return null;
    const reported = live.version ?? null;
    if (reported !== lastReportedAgyVersion) {
      lastReportedAgyVersion = reported;
      cachedAgyVersion = reported;
      cachedAgyCheckedAt = Date.now();
    }
    if (!stopping && !opts.sessionFactory && !agyVersionProbeInFlight && Date.now() - cachedAgyCheckedAt >= 60_000) {
      agyVersionProbeInFlight = true;
      void accountLoginManagerRef?.probeAgyVersion().finally(() => { agyVersionProbeInFlight = false; });
    }
    return cachedAgyVersion;
  };
  const isPoolInstalled = (pool: AccountPool): boolean =>
    poolToBackends(pool).some((b) => getLiveRuntime(b)?.status === "healthy");
  const activeAccountIdFor = (
    backendId: string,
    options?: { hasCustomEndpoint?: boolean },
  ): string | null => {
    const pool = backendToAccountPool(backendId);
    if (!pool || (pool === "claude" && options?.hasCustomEndpoint)) return null;
    return accountStore.getState(pool).activeAccountId;
  };
  const resolveAccountEnv = createAccountEnvResolver(accountStore, { getAgyVersion });
  let telemetryRef: ReturnType<typeof createDaemonTelemetry> | null = null;
  let accountsServiceRef: MachineAccountsService | null = null;
  const accountCoordinator = new AccountAutoSwitchCoordinator({
    store: accountStore,
    getAgyVersion,
    isPoolInstalled,
    onAccountSwitched: async ({ pool, previousAccountId, nextAccountId, reason, cachedObservation }) => {
      if (stopping) return;
      const backends = poolToBackends(pool);
      for (const b of backends) telemetryRef?.applyAccountSwitchedQuota(b, cachedObservation);
      const clones = localClonesRef?.runtime.rolloverIdleSessions(backends);
      const bots = await managerRef?.rolloverBackendSessions(backends, { immediate: reason === "auto_rate_limit" });
      log.info("account_switched", {
        pool, reason, immediateBots: bots?.immediate ?? 0,
        deferredBots: bots?.deferred ?? 0, recoveredClones: clones?.recovered ?? 0,
      });
      accountsServiceRef?.emitAutoSwitched({ pool, previousAccountId, nextAccountId, reason });
    },
    onQuotaRefreshed: (pool, _accountId, observation) => {
      if (stopping || !observation) return;
      for (const b of poolToBackends(pool)) telemetryRef?.applyAccountSwitchedQuota(b, observation);
    },
  });
  const accountLoginManager = new AccountLoginManager({
    store: accountStore,
    onAgyVersionObserved: (version) => {
      cachedAgyVersion = version;
      cachedAgyCheckedAt = Date.now();
    },
    onUpdate: (pool, flow) => {
      if (!stopping) accountsServiceRef?.emitLoginProgress(pool, flow);
    },
    onCompleted: (pool, accountId) => {
      if (!stopping) void accountCoordinator.notifyLoginCompleted(pool, accountId).catch(() => {});
    },
    onLog: (level, message, fields) => {
      if (level === "warn") log.warn(message, fields);
      else log.info(message, fields);
    },
  });
  accountLoginManagerRef = accountLoginManager;
  const accountsService = new MachineAccountsService({
    store: accountStore,
    coordinator: accountCoordinator,
    loginManager: accountLoginManager,
    onUnsolicitedResult: (frame) => {
      if (!stopping) channelRef?.reportAccountsResult?.(frame);
    },
  });
  accountsServiceRef = accountsService;

  let botSyncRef: DaemonBotSyncController | null = null;
  const telemetry = createDaemonTelemetry({
    opts,
    workingDirectoryBase,
    telemetryDir,
    legacyTelemetryDir,
    log,
    isStopping: () => stopping,
    getManager: () => managerRef,
    getLocalClones: () => localClonesRef?.runtime ?? null,
    hasBot: (agentId) => !botSyncRef?.isBotCacheReady() || botSyncRef.hasBot(agentId),
    getChannel: () => channelRef,
    getRouter: () => router,
    accountCoordinator,
  });
  telemetryRef = telemetry;

  const localPiiStore = new PiiStore(opts.fsmTraceDir ?? workingDirectoryBase, {
    getActiveBotIds: () => (botSyncRef?.isBotCacheReady() ? botSyncRef.listBotIds() : undefined),
    onTelemetry: telemetry.recordPiiTelemetry,
    log: log.child("pii"),
  });
  const imConnectorManager = createDaemonImConnectorManager({
    stateRootDir: opts.fsmTraceDir ?? workingDirectoryBase,
    serverUrl: opts.serverUrl,
    machineKey: opts.machineKey,
    stopSignal: stopAbort.signal,
    log,
    isStopping: () => stopping,
    getChannel: () => channelRef,
    getManager: () => managerRef,
    getRouter: () => router,
    getBotSync: () => botSync,
  });

  const allowedTimelineAgentIds = () => (botSyncRef?.isBotCacheReady() ? botSyncRef.listBotIds() : undefined);
  void sweepTimelineHistory(workingDirectoryBase, {
    signal: stopAbort.signal,
    allowedAgentIds: allowedTimelineAgentIds,
  }).catch(() => {
    log.warn("timeline startup sweep failed");
  });
  const timelineSweepTimer = setInterval(() => {
    if (stopping) return;
    void sweepTimelineHistory(workingDirectoryBase, {
      signal: stopAbort.signal,
      allowedAgentIds: allowedTimelineAgentIds,
    }).catch(() => {
      log.warn("timeline periodic sweep failed");
    });
  }, 24 * 60 * 60 * 1000);
  timelineSweepTimer.unref?.();

  const resolvedCliPath = resolveAlookCliPathWithFallback(opts.agentCliPath);
  const onRuntimeRawLine = createRuntimeRawLineTap({
    traceDir: opts.fsmTraceDir,
    enabledAgentIds: parseRuntimeRawTraceAgentIds(process.env[RUNTIME_RAW_TRACE_AGENT_IDS_ENV]),
    logger: log,
  });

  const timeline = createTimelineRecorder({
    timelineDirFor: (agentId) => `${workdirFor(agentId)}/.context_timeline`,
    providerFor: (agentId) => managerRef?.agentBackendId(agentId) ?? null,
  });

  const selfSleepScheduler = opts.onSelfSleep
    ? new DaemonSelfSleepScheduler({
      onSleep: opts.onSelfSleep,
      ...(opts.selfSleepClock ? { clock: opts.selfSleepClock } : {}),
    })
    : null;

  const emitBotAuditEvent: EmitBotAuditEventFn = (agentId, event, context) => {
    void channelRef?.reportBotAuditEvent?.({
      type: "bot_audit_event",
      ...(context?.eventId ? { eventId: context.eventId } : {}),
      ...(context?.occurredAt ? { occurredAt: context.occurredAt } : {}),
      agentId,
      sessionId: context?.sessionId ?? null,
      launchId: context?.launchId ?? null,
      event,
    });
  };

  const inboxAckBeacons = new InboxAckBeaconStore();
  const e2eeKeyFile = opts.machineId ? `e2ee-key-${opts.machineId}.json` : "e2ee-key.json";
  const e2eeKey = loadOrCreateMachineE2eeKey(
    join(opts.daemonDir ?? opts.fsmTraceDir ?? workingDirectoryBase, e2eeKeyFile),
  );
  const hostFingerprint = opts.hostFingerprint ?? opts.deviceFingerprint ?? readHostFingerprint();
  const localMachineService = new LocalMachineService({
    machineId: opts.machineId,
    runtimeReport: opts.runtimeReport,
    resolveAccountEnv,
    reportRuntimeModels: (frame) => {
      channelRef?.reportRuntimeModels?.(frame);
    },
  });
  localMachineServiceRef = localMachineService;
  const localSelfUploadCache = new LocalSelfUploadCache();
  const invalidateAgentUnreadBoundary = (agentId: string, preservePending = false, dropLaunchId?: string): void => {
    const hasUnackedWork = inboxAckBeacons.hasActiveTurnPending(agentId)
      || (prepareUnreadDeliveryRef?.hasStashed(agentId) ?? false);
    inboxAckBeacons.clearAgent(agentId);
    channelRef?.invalidateAgentWakeCoverage(agentId, preservePending, hasUnackedWork, dropLaunchId);
  };

  const followSync = createDaemonFollowSync({
    serverUrl: opts.serverUrl,
    machineKey: opts.machineKey,
    followHydrationRetryDelaysMs: opts.followHydrationRetryDelaysMs,
    channelFollowClock: opts.channelFollowClock,
    stopSignal: stopAbort.signal,
    log,
    isStopping: () => stopping,
    hasBot: (agentId) => botSyncRef?.hasBot(agentId) ?? false,
    getRestoreEpoch: () => recovery.getRestoreEpoch(),
    getManager: () => managerRef,
    getLocalClones: () => localClonesRef?.runtime ?? null,
    deliverLocalMessage: (agentId, message) => recovery.deliverLocalMessage(agentId, message),
  });

  let onBotCacheRemovedRef: ((agentId: string) => void) | null = null;
  const botSync = createDaemonBotSync({
    serverUrl: opts.serverUrl,
    machineKey: opts.machineKey,
    stopSignal: stopAbort.signal,
    log,
    timeline,
    isStopping: () => stopping,
    getBroker: () => brokerRef,
    getLocalClones: () => localClonesRef,
    getManager: () => managerRef,
    getChannel: () => channelRef,
    invalidateAgentUnreadBoundary,
    onSchedulesStatus: (active) => {
      selfSleepScheduler?.setHasActiveSchedules(active);
    },
    removeManagedBotDirectory: (botId) => removeManagedBotDirectory(workingDirectoryBase, botId, log),
    onBotCacheRemoved: (botId) => onBotCacheRemovedRef?.(botId),
    onBotRemovedTeardown: (botId, deleted) => (
      deleted ? localTriggersRef?.purgeAgent(botId) : localTriggersRef?.stopForAgent(botId)
    ) ?? Promise.resolve(),
    onBotsReady: (botIds) => localTriggersRef?.resumePersistedAgents(botIds),
  });
  botSyncRef = botSync;

  const recovery = createDaemonRecovery({
    serverUrl: opts.serverUrl,
    machineKey: opts.machineKey,
    daemonDir: opts.daemonDir,
    stopSignal: stopAbort.signal,
    log,
    botSync,
    isStopping: () => stopping,
    getManager: () => managerRef,
    getLocalClones: () => localClonesRef?.runtime ?? null,
    cancelFollowHydrationRetry: followSync.cancelFollowHydrationRetry,
    getFollowMutationGeneration: followSync.getMutationGeneration,
    fetchBotFollowsHttp: () => followSync.fetchBotFollowsHttp(),
    applyFollowSnapshot: followSync.applyFollowSnapshot,
    scheduleFollowHydrationRetry: followSync.scheduleFollowHydrationRetry,
  });

  const voucherDir = join(opts.daemonDir ?? opts.fsmTraceDir ?? workingDirectoryBase, "vouchers");
  const broker = new CredentialBroker({ upstreamBaseUrl: opts.serverUrl, voucherDir });
  brokerRef = broker;
  const daemonSessionFactory: SessionFactory = opts.sessionFactory ?? createBuiltinDaemonSessionFactory(onRuntimeRawLine, (agentId, text) => {
    log.warn("runtime stderr", { agentId, message: scrubAgentDriverDiagnosticText(text).slice(0, 1_024) });
  }, resolveAccountEnv);
  const livenessReminder = new RunningLivenessReminder({
    getActivity: (agentId) => {
      const agentState = managerRef?.snapshot().agents[agentId];
      return {
        parentRunning: Boolean(agentState && !agentState.resetting && managerRef?.agentActivity(agentId) === "running"),
        hasWorkingClones: localClonesRef?.runtime.hasWorkingClones(agentId) ?? false,
      };
    },
    deliver: (agentId, message) => (
      !botSync.hasBot(agentId)
        ? false
        : hasLiveOrStartingSession(managerRef, agentId)
          ? deliverToRegisteredAgent(managerRef!, agentId, message)
          : recovery.deliverLocalMessage(agentId, message)
    ),
    onTelemetry: (event) => telemetry.recordOpTelemetry({ kind: "operation", name: "daemon.liveness_reminder", ...event }),
    onLog: (level, msg, fields) => log[level](msg, fields),
    ...opts.runningLivenessClock,
  });
  const syncEffectiveActivity = createEffectiveActivitySync({
    isStopping: () => stopping,
    telemetry,
    getManager: () => managerRef,
    getRouter: () => router,
    getFollowWatchdog: () => followSync.getWatchdog(),
    getLivenessReminder: () => livenessReminder,
    getLocalClones: () => localClonesRef?.runtime ?? null,
  });

  const localClonesStateRoot = opts.fsmTraceDir ?? workingDirectoryBase;
  const peerKeyPinStore = new PeerKeyPinStore(join(localClonesStateRoot, "local-clones", "peer-key-pins.json"));
  const tunnelReplayGuard = new TunnelReplayGuard();
  const computerController = createLazyComputerDriverController();

  const localClones = createDaemonLocalCloneRuntime({
    stateRootDir: localClonesStateRoot,
    broker,
    machineService: localMachineService,
    capabilities: opts.capabilities,
    agentCliPath: resolvedCliPath ?? opts.agentCliPath,
    workdirFor,
    daemonSessionFactory,
    getBot: botSync.getBot,
    ensureBotRuntime: botSync.ensureBotRuntime,
    isStopping: () => stopping,
    getEnrolledKey: botSync.getEnrolledKey,
    deliverLocalMessage: (agentId, message) => recovery.deliverLocalMessage(agentId, message),
    getManager: () => managerRef,
    onCloneActivityChange: (clone, working) => {
      selfSleepScheduler?.observeCloneActivity(clone.cloneKey, working);
      const attribution = {
        backendId: clone.backendId ?? null,
        model: clone.model ?? null,
      };
      if (!working) {
        void telemetry.activeRuntimeTracker.observeActivity(
          clone.agentId,
          "idle",
          attribution,
          clone.cloneKey,
        );
      }
      if (!botSync.hasBot(clone.agentId)) return;
      if (working) {
        void telemetry.activeRuntimeTracker.observeActivity(
          clone.agentId,
          "running",
          attribution,
          clone.cloneKey,
        );
      }
      const emitted = syncEffectiveActivity(clone.agentId, "clone", undefined, clone.backendId);
      if (!emitted) {
        telemetry.reportClonesSnapshot(clone.agentId);
      }
      if (!working) {
        telemetry.syncDailyUsage(clone.agentId);
        const liveParentBackendId = managerRef?.agentBackendId(clone.agentId) ?? null;
        const parentBackendId = liveParentBackendId ?? botSync.getBot(clone.agentId)?.runtime ?? null;
        const refreshedByIdle = emitted ? (liveParentBackendId ?? localClonesRef?.runtime.activeBackendId(clone.agentId) ?? clone.backendId) : null;
        if (clone.backendId && clone.backendId !== parentBackendId && clone.backendId !== refreshedByIdle) {
          telemetry.refreshMachineQuota(clone.backendId);
        }
      }
    },
    onClonesChanged: (agentId) => {
      if (!botSync.hasBot(agentId)) return;
      telemetry.reportClonesSnapshot(agentId);
    },
    onCloneTokenUsage: ({ agentId, backendId, usage, model, byModel, identity }) => {
      if (!botSync.hasBot(agentId)) return;
      telemetry.recordTokenUsage({
        agentId,
        backendId,
        usage,
        ...(model !== undefined ? { model } : {}),
        ...(byModel && byModel.length > 0 ? { byModel } : {}),
        ...(identity ? { identity } : {}),
      });
    },
    onCloneProviderQuota: ({ agentId, backendId, quota, accountId }) => {
      telemetry.handleProviderQuota({ agentId, backendId, quota, accountId });
    },
    onCloneTurnEnded: ({ agentId, backendId, endReason, durationMs }) => {
      if (!botSync.hasBot(agentId)) return;
      telemetry.recordTurnEndReason(agentId, endReason);
      const outcome = endReason === "stall_timeout" || endReason === "admission_timeout"
        ? "timeout"
        : endReason === "interrupted" || endReason === "lifecycle_reset"
          ? "cancelled"
          : endReason === "errored" || endReason === "abnormal_exit"
            ? "error"
            : "ok";
      telemetry.recordOpTelemetry({
        kind: "operation",
        name: "daemon.agent_turn",
        surface: backendId ?? "unknown",
        target: "clone_turn",
        outcome,
        ...(outcome === "error" || outcome === "timeout" ? { errorCode: endReason } : {}),
        endReason,
        durationMs,
      });
    },
    onCloneMemoryTokenTelemetry: (event) => telemetry.recordOpTelemetry({
      kind: "operation",
      name: "daemon.memory_token_reminder",
      ...event,
    }),
    activeAccountIdFor,
    resolveAccountEnv,
    onRuntimeSpawnFailed: (runtimeId, reason) => {
      router?.recordRuntimeSpawnFailure(runtimeId, reason);
    },
    onRuntimeSessionEstablished: (runtimeId) => {
      router?.markRuntimeHealthy(runtimeId);
    },
    onRuntimeError: (info) => {
      if (!stopping) void accountCoordinator.handleRuntimeError(info).catch(() => {});
    },
    ...(opts.cloneIdleTimeoutMs !== undefined ? { idleTimeoutMs: opts.cloneIdleTimeoutMs } : {}),
    ...(opts.cloneSoftDeleteTtlMs !== undefined ? { softDeleteTtlMs: opts.cloneSoftDeleteTtlMs } : {}),
    ...(opts.cloneSoftDeleteGcIntervalMs !== undefined ? { softDeleteGcIntervalMs: opts.cloneSoftDeleteGcIntervalMs } : {}),
    log,
  });
  localClonesRef = localClones;
  try {
    localClones.runtime.purgeExpiredDeletedClones();
  } catch {
    log.warn("local clones soft-delete startup sweep failed");
  }

  const memoryReminder = new MemoryReminder({
    canDeliver: (agentId) => (
      !stopping && botSync.hasBot(agentId) && Boolean(managerRef?.canDeliverToLiveSession(agentId, { idleOnly: true }))
    ),
    deliver: (agentId, message) => (
      managerRef ? deliverToRegisteredAgent(managerRef, agentId, { ...message, ephemeral: true }) : false
    ),
    onSizeTelemetry: (event) => telemetry.recordOpTelemetry({
      kind: "operation",
      name: "daemon.memory_size_reminder",
      ...event,
    }),
    onTokenTelemetry: (event) => telemetry.recordOpTelemetry({
      kind: "operation",
      name: "daemon.memory_token_reminder",
      ...event,
    }),
    onLog: (level, msg, fields) => log[level](msg, fields),
    ...opts.memorySizeReminderClock,
  });

  const memoryTurnTracker = createMemoryTurnTracker({
    workdirFor,
    pii: localPiiStore,
    emitBotAuditEvent,
    onMemoryObserved: (agentId, observation) => memoryReminder.observeTurnFinish(agentId, observation),
    isStopping: () => stopping,
    log,
  });

  const localTriggers = new LocalTriggerManager({
    stateRootDir: opts.fsmTraceDir ?? workingDirectoryBase,
    workdirFor,
    deliverWake: async (agentId, message) => {
      const hadAgent = Boolean(managerRef?.snapshot().agents[agentId]);
      const delivered = await recovery.deliverLocalMessage(agentId, message);
      if (delivered && !hadAgent) router?.markLocallyStarted(agentId);
      return delivered;
    },
    onActiveCountChange: (count) => {
      selfSleepScheduler?.setHasActiveLocalTriggers(count > 0);
    },
    log: log.child("local-triggers"),
  });
  localTriggersRef = localTriggers;

  const reprobeRuntimes = createRuntimeReprobe({
    baseDir: opts.daemonDataDir,
    applyRuntimeReport: (runtimes, options) => router?.applyRuntimeReport(runtimes, options) ?? false,
    stopSignal: stopAbort.signal,
    logger: log.child("runtime-reprobe"),
    ...opts.runtimeReprobe,
  });

  const installSource = resolveDaemonInstallSource({ explicit: opts.installSource });
  const localServices = createDaemonLocalServices({
    machineId: opts.machineId,
    machineApiKey: opts.machineKey,
    hostFingerprint,
    ownerUserId: opts.ownerUserId,
    installSource,
    localMachineService,
    localClones: localClones.runtime,
    localTriggers,
    localPiiStore,
    imConnectorManager,
    localFollowService: followSync.localFollowService,
    localSelfUploadCache,
    inboxAckBeacons,
    e2eeKey,
    peerKeyPinStore,
    timeline,
    memoryTurnTracker,
    workdirFor,
    log,
    hasBot: botSync.hasBot,
    getManager: () => managerRef,
    getRouter: () => router,
    getChannel: () => channelRef,
    reprobeRuntimes,
    emitBotAuditEvent,
  });

  const resolveOwnerHandle = (agentId: string): string | undefined => {
    const bot = botSync.getBot(agentId);
    return bot?.ownerName && bot?.ownerDiscriminator ? formatHandle(bot.ownerName, bot.ownerDiscriminator) : undefined;
  };
  const isOwnerDmWake = (cmd: { agentId: string; unreadNotice: { channelId?: string; channel: string } }): boolean => {
    const cid = cmd.unreadNotice.channelId;
    if (!cid) return false;
    if (isVerifiedOwnerDmThreadRef(cmd.unreadNotice.channel, resolveOwnerHandle(cmd.agentId))) return true;
    return Boolean(
      isDmThreadRef(cmd.unreadNotice.channel)
      && localClones.runtime.store.findByOwnerDmChannelId(cmd.agentId, cid),
    );
  };

  const proxy = await startCredentialProxy(
    broker,
    createDaemonCredentialProxyOptions({
      localServices,
      timeline,
      inboxAckBeacons,
      memoryTurnTracker,
      log,
      getManager: () => managerRef,
      getChannel: () => channelRef,
      resolveOwnerHandle,
      computerController,
      emitBotAuditEvent,
      onOutboundMessageSent: (agentId) => livenessReminder.observeOutboundMessage(agentId),
      onOpTelemetry: telemetry.recordOpTelemetry,
    }),
  );
  localClones.setProxyUrl(proxy.url);

  const bridgePath = opts.machineId
    ? resolveLocalBridgePath({
      explicitPath: opts.localBridgePath,
      daemonDataDir: opts.daemonDataDir,
    })
    : null;
  const localBridge: RunningLocalBridge | null = bridgePath
    ? await startLocalBridgeServer({
      socketPath: bridgePath,
      daemonDataDir: opts.daemonDataDir,
      installSource,
      localServices,
      logger: log.child("local-bridge"),
    })
    : null;

  let normalizedServerBaseEnd = opts.serverUrl.length;
  while (normalizedServerBaseEnd > 0 && opts.serverUrl.charCodeAt(normalizedServerBaseEnd - 1) === 47) {
    normalizedServerBaseEnd -= 1;
  }
  const normalizedServerBaseUrl = opts.serverUrl.slice(0, normalizedServerBaseEnd);

  const channel = new WsControlChannel({
    url: opts.serverWsUrl,
    headers: { Authorization: `Bearer ${opts.machineKey}` },
    webSocketFactory: opts.webSocketFactory as never,
    verifyMachineIdentity: async () => {
      if (stopping || stopAbort.signal.aborted) return "transient";
      try {
        const res = await fetch(`${normalizedServerBaseUrl}/api/community/daemon/identity`, {
          method: "GET",
          headers: { authorization: `Bearer ${opts.machineKey}` },
          redirect: "error",
          signal: AbortSignal.any([stopAbort.signal, AbortSignal.timeout(5_000)]),
        });
        if (res.status === 401) return "unauthorized";
        if (res.status === 200) return "valid";
        return "transient";
      } catch {
        return "transient";
      }
    },
    onAuthRejected: opts.onAuthRejected,
    onTelemetry: telemetry.recordWsControlTelemetry,
    onBotAuditEventAck: ({ agentId, eventId }) =>
      timeline.acknowledgeIdleResetEvent(agentId, eventId),
    shouldBypassWakeCoordinator: isOwnerDmWake,
    logger: log.child("ws"),
  });
  channelRef = channel;

  const diagnosticTrace = createDiagnosticFsmTrace(opts.fsmTraceDir);
  const prepareUnreadDelivery = createPrepareUnreadDelivery({
    serverUrl: opts.serverUrl,
    useProxyUpstreamPool: opts.useProxyUpstreamPool,
    stopSignal: stopAbort.signal,
    proxy,
    inboxAckBeacons,
    log,
    isStopping: () => stopping,
    getEnrolledKey: botSync.getEnrolledKey,
    getChannel: () => channelRef,
    getFollowWatchdog: () => followSync.getWatchdog(),
    listExcludeChannelIds: (agentId) => localClones.runtime.listActiveOwnerDmChannelIds(agentId),
  });
  prepareUnreadDeliveryRef = prepareUnreadDelivery;

  const manager = new AgentProcessManager(createDaemonManagerOptions({
    opts,
    resolvedCliPath,
    workdirFor,
    broker,
    proxyUrl: proxy.url,
    channel,
    inboxAckBeacons,
    timeline,
    memoryTurnTracker,
    memoryReminder,
    telemetry,
    botSync,
    localClones: localClones.runtime,
    syncEffectiveActivity: (agentId, parentState) => syncEffectiveActivity(agentId, "parent", parentState),
    selfSleepScheduler,
    diagnosticTrace,
    onRuntimeRawLine,
    resolveAccountEnv,
    activeAccountIdFor,
    onRuntimeError: (info) => {
      if (!stopping) void accountCoordinator.handleRuntimeError(info).catch(() => {});
    },
    sessionFactory: daemonSessionFactory,
    prepareUnreadDelivery,
    emitBotAuditEvent,
    invalidateAgentUnreadBoundary,
    log,
    isStopping: () => stopping,
    getManager: () => managerRef,
    getRouter: () => router,
    getFollowWatchdog: () => followSync.getWatchdog(),
  }));
  managerRef = manager;
  manager.start();
  followSync.initWatchdog();

  const statusTimer = startDaemonStatusWriter({
    statusFilePath: opts.statusFilePath,
    botSync,
    manager,
    localClones: localClones.runtime,
  });
  opts.onDiagnosticSources?.({
    fsmTraceSource: diagnosticTrace.source,
    statusFilePath: opts.statusFilePath,
  });

  const ensureRuntimeHealthy = process.env.NODE_ENV === "test" && !opts.runtimeSelfHeal
    ? undefined
    : createRuntimeSelfHeal({
      isRuntimeHealthy: (id) => (router ? router.isRuntimeHealthy(id) : true),
      applyRuntimeProbe: (runtime, options) => router?.applyRuntimeProbe(runtime, options) ?? false,
      stopSignal: stopAbort.signal,
      logger: log.child("runtime-self-heal"),
      ...opts.runtimeSelfHeal,
    });

  router = createDaemonRouter({
    opts,
    manager,
    channel,
    machineService: localServices.machine,
    telemetry,
    botSync,
    ensureAgentWorkdir: (agentId) => ensureAgentWorkdir(workingDirectoryBase, agentId),
    ...(ensureRuntimeHealthy ? { ensureRuntimeHealthy } : {}),
    routeWakeToClone: async (cmd) => {
      if (!isOwnerDmWake(cmd)) return false;
      const assertCloneWakeTargetActive = () => {
        if (stopping) throw new Error("Daemon is stopping");
        if (!botSync.hasBot(cmd.agentId)) throw new UnknownBotError(cmd.agentId);
      };
      assertCloneWakeTargetActive();
      if (!botSync.getBot(cmd.agentId)?.runtime) {
        try {
          await botSync.ensureBotRuntime(cmd.agentId);
        } catch {
          // Fall back to sanitized cmd.config below if runtime is still absent.
        }
        assertCloneWakeTargetActive();
        if (!botSync.getBot(cmd.agentId)?.runtime && cmd.config?.runtime) {
          botSync.seedBotRuntimeFallback(cmd.agentId, sanitizeRemoteRuntimeConfig(cmd.config));
        }
      }
      const { channelId, channel, latestSeq, channelName } = cmd.unreadNotice;
      const routed = await localClones.runtime.wakeOrCreateSidechatClone(
        cmd.agentId,
        channelId!,
        channel,
        latestSeq,
        channelName,
      );
      if (!routed) {
        assertCloneWakeTargetActive();
        throw new Error(`Sidechat clone unavailable for bot ${cmd.agentId}`);
      }
      return routed;
    },
    e2eePubKey: e2eeKey.pubKeyB64Url,
    hostFingerprint,
    appendRecentContext,
    log,
  });

  const runtimeUpdater = new RuntimeUpdater({
    onRuntimeUpdated: (runtime) => {
      router?.applyRuntimeProbe(runtime, { forceResend: true });
    },
    stopSignal: stopAbort.signal,
    logger: log.child("runtime-updater"),
  });

  const cleanupBotRemovedState = (agentId: string, reason?: "deleted"): void => {
    try {
      peerKeyPinStore.clear(agentId);
    } catch (err) {
      log.warn("failed to clear peer E2EE pins on bot removal", { agentId, error: String(err) });
    }
    imConnectorManager.stopAndPurgeBot(agentId, reason === "deleted");
    prepareUnreadDelivery.clearAgent(agentId);
    memoryTurnTracker.clearAgent(agentId);
    memoryReminder.clearAgent(agentId);
    telemetry.clearAgent(agentId);
    syncEffectiveActivity.clearAgent(agentId);
    livenessReminder.clearAgent(agentId);
    followSync.clearAgent(agentId);
  };
  onBotCacheRemovedRef = (agentId) => {
    cleanupBotRemovedState(agentId);
    channelRef?.invalidateAgentWakeCoverage(agentId, false);
    inboxAckBeacons.clearAgent(agentId);
    recovery.bumpLocalMessageEpoch(agentId);
    recovery.clearInterruptedTurnBestEffort(agentId);
  };

  registerDaemonWsHandlers({
    opts,
    channel,
    imConnectorManager,
    runtimeUpdater,
    accountsService,
    localPiiStore,
    localTriggers,
    inboxAckBeacons,
    selfMachineId: opts.machineId,
    e2eeKey,
    peerKeyPinStore,
    replayGuard: tunnelReplayGuard,
    computerController,
    selfSleepScheduler,
    botSync,
    recovery,
    stopSignal: stopAbort.signal,
    log,
    isStopping: () => stopping,
    getFollowWatchdog: () => followSync.getWatchdog(),
    getLivenessReminder: () => livenessReminder,
    getManager: () => managerRef,
    getLocalClones: () => localClonesRef,
    onBotStopped: (agentId) => {
      void localTriggers.stopForAgent(agentId);
      memoryTurnTracker.fenceReminder(agentId);
      memoryReminder.cancelPending(agentId);
    },
    onBotRemoved: cleanupBotRemovedState,
    invalidateAgentUnreadBoundary,
    refreshMachineQuotas: telemetry.refreshMachineQuotas,
  });

  telemetry.startQuotaRefreshTimer();
  telemetry.startOpTelemetryTimer();

  channel.connect();
  await router.start();
  selfSleepScheduler?.start();

  return {
    isOpen: () => !stopping && channel.status === "open",
    onOpen: (hook: () => void) => {
      channel.onOpen(hook);
      if (channel.status === "open") queueMicrotask(hook);
    },
    reportMachineUpdateStatus: (frame) => channel.reportMachineUpdateStatus(frame),
    proxyUrl: proxy.url,
    installSource,
    localBridge: localBridge
      ? {
        endpoint: localBridge.socketPath,
        protocolVersion: localBridge.protocolVersion,
        ownerUserId: opts.ownerUserId ?? null,
        installSource: localBridge.installSource,
      }
      : null,
    stop: () => {
      if (stopPromise) return stopPromise;
      stopping = true;
      stopAbort.abort();
      telemetry.stopQuotaRefreshTimer();
      telemetry.stopOpTelemetryTimer();
      const failures: unknown[] = [];
      try {
        recovery.snapshotInterruptedTurnsForShutdown(manager);
      } catch (error) { failures.push(error); }
      stopPromise = Promise.resolve().then(async () => {
        try {
          try { await telemetry.activeRuntimeTracker.flushAll(); } catch (error) { failures.push(error); }
          try { await accountLoginManager.cancelAll(); } catch (error) { failures.push(error); }
          try { imConnectorManager.stopAll(); } catch (error) { failures.push(error); }
          const teardownResults = await Promise.allSettled([
            Promise.resolve().then(() => localTriggers.stopAll()),
            Promise.resolve().then(() => localClones.runtime.closeAll()),
            Promise.resolve().then(() => manager.stopAll()),
          ]);
          for (const result of teardownResults) {
            if (result.status === "rejected") failures.push(result.reason);
          }
          try { await localPiiStore.close(); } catch (error) { failures.push(error); }
          try {
            await computerController.dispose();
          } catch (error) {
            failures.push(error);
          }
          try { await localBridge?.close(); } catch (error) { failures.push(error); }
          try { await proxy.close(); } catch (error) { failures.push(error); }
        } finally {
          // stopAll joins factories, closed results and the unique consumers.
          // No accepted source can append usage after this sealing point.
          await telemetry.sealAndDrain();
          diagnosticTrace.source?.close();
        }
        if (failures.length) throw new AggregateError(failures, "Daemon shutdown did not complete cleanly");
      });
      manager.beginShutdown();
      selfSleepScheduler?.stop();
      followSync.stop();
      livenessReminder.stop();
      memoryReminder.stop();
      telemetry.stopAllActivityReasserts();
      if (statusTimer) clearInterval(statusTimer);
      clearInterval(timelineSweepTimer);
      try { channel.close(); } catch (error) { failures.push(error); }
      return stopPromise;
    },
  };
}
