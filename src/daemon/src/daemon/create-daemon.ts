import { homedir } from "os";
import { createBuiltinAgentDriverSdk } from "@alook/agent-driver/host";
import { CredentialBroker, startCredentialProxy } from "../credentials/index.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { resolveLocalBridgePath } from "../credentials/local-paths.js";
import { resolveAlookCliPathWithFallback } from "../discovery.js";
import { createLogger } from "../logger.js";
import { AgentProcessManager, type AgentRouter, type SessionFactory } from "../manager/index.js";
import { PiiStore } from "../pii/store.js";
import { scrubRuntimeErrorDiagnosticText } from "../runtime/error-diagnostics.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import { createTimelineRecorder, sweepTimelineHistory } from "../timeline/index.js";
import { createDaemonLocalCloneRuntime } from "../clones/daemon-runtime.js";
import { WorkThreadManager } from "../work-threads/index.js";
import { createDaemonBotSync } from "./daemon-bot-sync.js";
import { createDaemonFollowSync } from "./daemon-follow-sync.js";
import {
  createDaemonManagerOptions,
  createDaemonRouter,
  createEffectiveActivitySync,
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
  type CreateDaemonOptions,
  type EmitBotAuditEventFn,
  type RunningDaemon,
} from "./daemon-types.js";
import {
  createDaemonCredentialProxyOptions,
  createDaemonLocalServices,
  createPrepareUnreadDelivery,
} from "./daemon-unread-wiring.js";
import { createDaemonImConnectorManager, registerDaemonWsHandlers } from "./daemon-ws-handlers.js";
import { startLocalBridgeServer, type RunningLocalBridge } from "./local-bridge-server.js";
import { LocalMachineService } from "./local-machine-service.js";
import { LocalSelfUploadCache } from "./local-self-upload-cache.js";
import { createRecentContextPromptAppender } from "./recent-context-prompt.js";
import { RuntimeProbePiggyback } from "./runtime-probe-piggyback.js";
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

export async function createDaemon(opts: CreateDaemonOptions): Promise<RunningDaemon> {
  const log = opts.logger ?? createLogger({ header: "@alook/daemon" });
  const recentContextSdk = createBuiltinAgentDriverSdk();
  const appendRecentContext = createRecentContextPromptAppender(
    (input) => recentContextSdk.discoverRecentContext(input as never),
  );
  const fallbackBase = (process.env.ALOOK_PROJECT_ROOT || `${homedir()}/.alook`) + "/daemon";
  const workingDirectoryBase = opts.workingDirectoryBase ?? fallbackBase;
  const workdirFor = (agentId: string) => `${workingDirectoryBase}/${agentId}`;

  let stopping = false;
  const stopAbort = new AbortController();
  let stopPromise: Promise<void> | undefined;
  let managerRef: AgentProcessManager | null = null;
  let channelRef: WsControlChannel | null = null;
  let router: AgentRouter | null = null;
  let brokerRef: CredentialBroker | null = null;
  let localClonesRef: ReturnType<typeof createDaemonLocalCloneRuntime> | null = null;
  let workThreadsRef: WorkThreadManager | null = null;

  const telemetry = createDaemonTelemetry({
    opts,
    workingDirectoryBase,
    log,
    isStopping: () => stopping,
    getManager: () => managerRef,
    getLocalClones: () => localClonesRef?.runtime ?? null,
    getChannel: () => channelRef,
    getRouter: () => router,
    getWorkThreads: () => workThreadsRef,
  });

  const localPiiStore = new PiiStore(opts.fsmTraceDir ?? workingDirectoryBase);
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

  void sweepTimelineHistory(workingDirectoryBase).catch(() => {
    log.warn("timeline startup sweep failed");
  });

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
  let runtimePiggyback: RuntimeProbePiggyback | null = null;
  let runtimeUpdaterRef: RuntimeUpdater | null = null;
  const localMachineService = new LocalMachineService({
    machineId: opts.machineId,
    runtimeReport: opts.runtimeReport,
    reportRuntimeModels: (frame) => {
      channelRef?.reportRuntimeModels?.(frame);
    },
    onDiscoverModels: () => {
      void runtimePiggyback?.onDiscoverModels();
    },
  });
  const localSelfUploadCache = new LocalSelfUploadCache();
  const invalidateAgentUnreadBoundary = (agentId: string, preservePending = false, dropLaunchId?: string): void => {
    const hasUnackedWork = inboxAckBeacons.hasActiveTurnPending(agentId);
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
    getRestoreEpoch: () => recovery.getRestoreEpoch(),
    getManager: () => managerRef,
    getLocalClones: () => localClonesRef?.runtime ?? null,
    deliverLocalMessage: (agentId, message) => recovery.deliverLocalMessage(agentId, message),
  });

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
  });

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

  const broker = new CredentialBroker({ upstreamBaseUrl: opts.serverUrl });
  brokerRef = broker;
  const rawDaemonSessionFactory: SessionFactory = opts.sessionFactory ?? createBuiltinDaemonSessionFactory(onRuntimeRawLine, (agentId, text) => {
    log.warn("runtime stderr", { agentId, message: scrubRuntimeErrorDiagnosticText(text).slice(0, 1_024) });
  });
  const daemonSessionFactory: SessionFactory = (args) => {
    void runtimePiggyback?.onSessionLaunch(args.runtimeConfig.runtime);
    return rawDaemonSessionFactory(args);
  };
  const syncEffectiveActivity = createEffectiveActivitySync({
    isStopping: () => stopping,
    telemetry,
    getManager: () => managerRef,
    getRouter: () => router,
    getFollowWatchdog: () => followSync.getWatchdog(),
    getLocalClones: () => localClonesRef?.runtime ?? null,
  });

  const localClones = createDaemonLocalCloneRuntime({
    stateRootDir: opts.fsmTraceDir ?? workingDirectoryBase,
    broker,
    capabilities: opts.capabilities,
    agentCliPath: resolvedCliPath ?? opts.agentCliPath,
    workdirFor,
    daemonSessionFactory,
    getBot: botSync.getBot,
    getEnrolledKey: botSync.getEnrolledKey,
    deliverLocalMessage: (agentId, message) => recovery.deliverLocalMessage(agentId, message),
    getManager: () => managerRef,
    onCloneActivityChange: (clone, working) => {
      selfSleepScheduler?.observeAgentActivity(clone.cloneKey, working);
      void telemetry.activeRuntimeTracker.observeActivity(
        clone.agentId,
        working ? "running" : "idle",
        {
          backendId: clone.backendId ?? null,
          model: clone.model ?? null,
        },
        clone.cloneKey,
      );
      const emitted = syncEffectiveActivity(clone.agentId, "clone", undefined, clone.backendId);
      if (!emitted) {
        telemetry.reportClonesSnapshot(clone.agentId);
      }
      if (!working) {
        telemetry.syncDailyUsage(clone.agentId);
      }
    },
    onClonesChanged: (agentId) => {
      telemetry.reportClonesSnapshot(agentId);
    },
    onCloneTokenUsage: ({ agentId, backendId, usage, model, byModel, identity }) => {
      telemetry.recordTokenUsage({
        agentId,
        backendId,
        usage,
        ...(model !== undefined ? { model } : {}),
        ...(byModel && byModel.length > 0 ? { byModel } : {}),
        ...(identity ? { identity } : {}),
      });
    },
    onCloneProviderQuota: ({ agentId, backendId, quota }) => {
      telemetry.handleProviderQuota({ agentId, backendId, quota });
    },
    ...(opts.cloneIdleTimeoutMs !== undefined ? { idleTimeoutMs: opts.cloneIdleTimeoutMs } : {}),
    log,
  });
  localClonesRef = localClones;

  const localServices = createDaemonLocalServices({
    machineId: opts.machineId,
    ownerUserId: opts.ownerUserId,
    localMachineService,
    localClones: localClones.runtime,
    localPiiStore,
    imConnectorManager,
    localFollowService: followSync.localFollowService,
    localSelfUploadCache,
    inboxAckBeacons,
    timeline,
    workdirFor,
    log,
    hasBot: botSync.hasBot,
    getManager: () => managerRef,
    getRouter: () => router,
    getChannel: () => channelRef,
    getWorkThreads: () => workThreadsRef,
    emitBotAuditEvent,
  });

  const proxy = await startCredentialProxy(
    broker,
    createDaemonCredentialProxyOptions({
      localServices,
      timeline,
      inboxAckBeacons,
      log,
      getManager: () => managerRef,
      getChannel: () => channelRef,
      getWorkThreads: () => workThreadsRef,
      emitBotAuditEvent,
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
      localServices,
      logger: log.child("local-bridge"),
    })
    : null;

  const channel = new WsControlChannel({
    url: opts.serverWsUrl,
    headers: { Authorization: `Bearer ${opts.machineKey}` },
    webSocketFactory: opts.webSocketFactory as never,
    onAuthRejected: opts.onAuthRejected,
    onBotAuditEventAck: ({ agentId, eventId }) =>
      timeline.acknowledgeIdleResetEvent(agentId, eventId),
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
  });

  const manager = new AgentProcessManager(createDaemonManagerOptions({
    opts,
    resolvedCliPath,
    workdirFor,
    broker,
    proxyUrl: proxy.url,
    channel,
    inboxAckBeacons,
    timeline,
    telemetry,
    botSync,
    localClones: localClones.runtime,
    syncEffectiveActivity: (agentId, parentState) => syncEffectiveActivity(agentId, "parent", parentState),
    selfSleepScheduler,
    diagnosticTrace,
    onRuntimeRawLine,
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

  const workThreads = new WorkThreadManager({
    cliCredential: {
      broker,
      proxyUrl: proxy.url,
      machineKey: opts.machineKey,
      agentCliPath: resolvedCliPath ?? opts.agentCliPath,
    },
    sendFrame: (frame) => {
      channelRef?.reportWorkFrame(frame);
    },
    isRuntimeHealthy: (backend) => (router ? router.isRuntimeHealthy(backend) : true),
    openSession: opts.workThreadOpenSession,
    onSessionLaunch: (backend) => {
      void runtimePiggyback?.onSessionLaunch(backend);
    },
    onActivityChange: (channelId, active, attribution) => {
      selfSleepScheduler?.observeAgentActivity(`work:${channelId}`, active);
      telemetry.observeWorkThreadActivity(channelId, active, attribution);
    },
    onTokenUsage: telemetry.recordWorkThreadTokenUsage,
    logger: log.child("work-threads"),
  });
  workThreadsRef = workThreads;
  channel.onWorkReconcile(() => workThreads.buildReconcileFrame());

  router = createDaemonRouter({
    opts,
    manager,
    channel,
    machineService: localServices.machine,
    telemetry,
    botSync,
    appendRecentContext,
    log,
  });

  const runtimeUpdater = new RuntimeUpdater({
    reportStatus: (frame) => {
      channelRef?.reportRuntimeUpdateStatus?.(frame);
    },
    onRuntimeUpdated: (runtime) => {
      router?.applyRuntimeProbe(runtime, { forceResend: true });
      runtimePiggyback?.recordRuntimeUpdated(runtime.id);
    },
    getKnownRuntime: (runtimeId) => localMachineService.getRuntime(runtimeId),
    stopSignal: stopAbort.signal,
    logger: log.child("runtime-updater"),
  });
  runtimeUpdaterRef = runtimeUpdater;

  if (opts.probeRuntime !== undefined || (!opts.sessionFactory && !opts.workThreadOpenSession)) {
    runtimePiggyback = new RuntimeProbePiggyback({
      listRuntimeIds: () => localMachineService.listRuntimeIds(),
      getKnownRuntime: (runtimeId) => localMachineService.getRuntime(runtimeId),
      applyRuntimeProbe: (runtime) => router?.applyRuntimeProbe(runtime) ?? false,
      isRuntimeUpdating: (runtimeId) => runtimeUpdaterRef?.isUpdating(runtimeId) ?? false,
      probeRuntime: opts.probeRuntime,
      stopSignal: stopAbort.signal,
      isStopping: () => stopping,
      logger: log.child("runtime-piggyback"),
    });
    runtimePiggyback.seedBaselines();
  }

  registerDaemonWsHandlers({
    opts,
    channel,
    imConnectorManager,
    workThreads,
    runtimeUpdater,
    localPiiStore,
    inboxAckBeacons,
    selfSleepScheduler,
    botSync,
    recovery,
    stopSignal: stopAbort.signal,
    log,
    isStopping: () => stopping,
    getFollowWatchdog: () => followSync.getWatchdog(),
    getManager: () => managerRef,
    getLocalClones: () => localClonesRef,
    invalidateAgentUnreadBoundary,
    refreshMachineQuotas: telemetry.refreshMachineQuotas,
    onWorkThreadUsageResync: () => {
      telemetry.resetWorkThreadUsageSync();
      telemetry.reportWorkThreadUsage();
    },
    onReconnectRuntimeRefresh: () => {
      void runtimePiggyback?.onReconnect();
    },
  });

  telemetry.startQuotaRefreshTimer();

  channel.connect();
  await router.start();
  selfSleepScheduler?.start();

  return {
    isOpen: () => !stopping && channel.status === "open",
    onOpen: (hook: () => void) => {
      channel.onOpen(hook);
      if (channel.status === "open") queueMicrotask(hook);
    },
    proxyUrl: proxy.url,
    stop: () => {
      if (stopPromise) return stopPromise;
      stopping = true;
      stopAbort.abort();
      telemetry.stopQuotaRefreshTimer();
      const failures: unknown[] = [];
      try {
        recovery.snapshotInterruptedTurnsForShutdown(manager);
      } catch (error) { failures.push(error); }
      stopPromise = Promise.resolve().then(async () => {
        try {
          try { await telemetry.activeRuntimeTracker.flushAll(); } catch (error) { failures.push(error); }
          try { await telemetry.workThreadActiveRuntimeTracker.flushAll(); } catch (error) { failures.push(error); }
          try { imConnectorManager.stopAll(); } catch (error) { failures.push(error); }
          try { await workThreads.closeAll(); } catch (error) { failures.push(error); }
          try { await localPiiStore.close(); } catch (error) { failures.push(error); }
          try { await localBridge?.close(); } catch (error) { failures.push(error); }
          try { await localClones.runtime.closeAll(); } catch (error) { failures.push(error); }
          try { await manager.stopAll(); } catch (error) { failures.push(error); }
          try { await proxy.close(); } catch (error) { failures.push(error); }
        } finally {
          // stopAll joins factories, closed results and the unique consumers.
          // No accepted source can append usage after this sealing point.
          await telemetry.sealAndDrain();
        }
        if (failures.length) throw new AggregateError(failures, "Daemon shutdown did not complete cleanly");
      });
      manager.beginShutdown();
      workThreads.beginShutdown();
      selfSleepScheduler?.stop();
      followSync.stop();
      telemetry.stopAllActivityReasserts();
      if (statusTimer) clearInterval(statusTimer);
      try { channel.close(); } catch (error) { failures.push(error); }
      return stopPromise;
    },
  };
}
