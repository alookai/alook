import { appendMemoryCommit } from "../memory/commit.js";
import { resolveProxyAuditOperation } from "../credentials/route-policy.js";
import { scrubRuntimeErrorDiagnosticText } from "../runtime/error-diagnostics.js";

import { homedir } from "os";
import { randomUUID } from "node:crypto";
import { PiiStore } from "../pii/store.js";
import { ImConnectorManager } from "../im/im-connector-manager.js";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writePrivateJsonAtomic } from "../cli/private-json-file.js";
import {
  interruptedTurnMessage,
  isActivelyWorking,
  markedReconnectMessage,
  type AgentMsg,
  type AgentState,
} from "../manager/manager-policy.js";
import { createRotatingFileSink, type RotatingFileSink } from "../util/rotating-file-sink.js";
import { createTraceSampler, DEFAULT_TRACE_FILE_MAX_BYTES } from "../util/trace-sampler.js";
import { writeStatusFile } from "../util/status-file.js";
import { WS_CONTROL_COMMAND_CONSUMED, WsControlChannel } from "../server/ws-control-channel.js";
import { CredentialBroker, startCredentialProxy } from "../credentials/index.js";
import {
  AgentProcessManager,
  AgentRouter,
  createTypingScopeTracker,
  mergeTypingChannelScopes,
  normalizeTypingChannelRefKey,
} from "../manager/index.js";
import type { ManagerTraceRecord, SessionFactory, TypingChannelScope, TypingScopeTracker } from "../manager/index.js";
import { UnknownBotError, BotEnrollFailedError, UnknownRuntimeError } from "../manager/agent-router.js";
import { createTimelineRecorder, sweepTimelineHistory } from "../timeline/index.js";
import { resolveAlookCliPathWithFallback } from "../discovery.js";
import { createLogger, type Logger } from "../logger.js";
import type { AgentBackend } from "../drivers/index.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import type { RuntimeConfig } from "../runtime-config.js";
import type { Cursor, HostCommand, InboxPullResponse } from "../server/contract.js";
import {
  BACKGROUND_ACK_RETRY_DELAYS_MS,
  formatInlinedUnreadWakePrompt,
  IN_FLIGHT_ACK_WAIT_CAP_MS,
  JIT_INBOX_PULL_TIMEOUT_MS,
  MAX_INLINE_UNREAD_MESSAGES,
} from "../manager/unread-delivery.js";
import { formatHandle } from "@alook/shared/lib/discriminator";
import { isProviderQuotaBackend, makeRuntimeConfig, resolveModelConfig, tokenUsageCapability, type DaemonFollowedChannelEntry, type DaemonFollowListResponse, type DaemonImTriggerConfig, type DiagnosticCollectCommand } from "@alook/shared";
import { createBuiltinAgentDriverSdk, readBuiltinProviderQuota, supportsBuiltinQuotaPolling } from "@alook/agent-driver/host";
import type { BuiltinBackendId, ProviderQuotaObservation } from "@alook/agent-driver";
import type { HostAgentActivity, ProviderQuotaSnapshot } from "@alook/shared";
import {
  createDiagnosticsCommandListener,
  type DiagnosticFailureReport,
} from "./diagnostics-command.js";
import { createSelfUpdateCommandListener } from "./self-update-command.js";
import { createMachineStopCommandListener } from "./machine-stop-command.js";
import {
  ChannelFollowWatchdog,
  type ChannelFollowWatchdogOptions,
} from "./channel-follow-watchdog.js";
import { createDaemonAgentDriverHost } from "../manager/agent-driver-host.js";
import { syncWorkspaceGuides } from "../drivers/workspace-guides.js";
import { toAgentBackendSelection } from "../runtime-config.js";
import {
  DaemonSelfSleepScheduler,
  type DaemonSelfSleepClock,
} from "./daemon-self-sleep.js";
import { ActiveRuntimeTracker, DailyTokenUsageStore } from "../telemetry/index.js";
import { createRecentContextPromptAppender } from "./recent-context-prompt.js";
import { LocalMachineService } from "./local-machine-service.js";
import { LocalSelfUploadCache } from "./local-self-upload-cache.js";
import { startLocalBridgeServer, type RunningLocalBridge } from "./local-bridge-server.js";
import type { DaemonLocalServices } from "./local-services.js";
import { resolveLocalBridgePath } from "../credentials/local-paths.js";

// Cold-start warmup backoff schedule (ms).
const WARMUP_BACKOFF_MS = [250, 500, 1000, 2000, 4000] as const;
const WARMUP_CEILING_MS = 30_000;
const FOLLOW_HYDRATION_TIMEOUT_MS = 10_000;
const FOLLOW_HYDRATION_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
/** Per-file cap for opt-in raw runtime stdout trace (independent of FSM trace). */
const RUNTIME_RAW_TRACE_MAX_BYTES = 8 * 1024 * 1024;
export const RUNTIME_RAW_TRACE_AGENT_IDS_ENV = "ALOOK_RUNTIME_RAW_TRACE_AGENT_IDS";
/** How often the daemon rewrites the `daemon status` snapshot file (batch E2). */
const STATUS_WRITE_INTERVAL_MS = 5_000;
const interruptedTurn = z.object({ agentId: z.string().min(1), sessionId: z.string().nullable(), interruptedAt: z.number().nonnegative() });
const RECOVERY_TTL_MS = 15 * 60_000;
type DaemonBot = {
  id: string; name: string; discriminator: string; description?: string; ownerName?: string; ownerDiscriminator?: string;
  runtime?: string; modelName?: string | null; reasoningEffort?: string | null; runtimeConfigRevision?: number;
};

export function parseRuntimeRawTraceAgentIds(value: string | undefined): ReadonlySet<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((agentId) => agentId.trim())
      .filter((agentId) => agentId.length > 0 && agentId !== "*"),
  );
}

export function createRuntimeRawLineTap(args: {
  traceDir?: string;
  enabledAgentIds: ReadonlySet<string>;
  logger: Pick<Logger, "warn">;
  maxBytes?: number;
}): ((agentId: string, line: string) => void) | undefined {
  if (!args.traceDir || args.enabledAgentIds.size === 0) return undefined;
  const traceDir = args.traceDir;
  const maxBytes = args.maxBytes ?? RUNTIME_RAW_TRACE_MAX_BYTES;
  const sinks = new Map<string, ReturnType<typeof createRotatingFileSink>>();
  const warned = new Set<string>();
  const warnOnce = (agentId: string, path: string, operation: string, error: unknown): void => {
    if (warned.has(agentId)) return;
    warned.add(agentId);
    args.logger.warn("runtime raw trace sink failed", {
      agentId,
      path,
      operation,
      error: error instanceof Error ? error.message : String(error),
    });
  };

  return (agentId, line) => {
    if (!args.enabledAgentIds.has(agentId)) return;
    const encodedAgentId = encodeURIComponent(agentId).replace(/\./g, "%2E");
    const path = `${traceDir}/runtime-raw-events-${encodedAgentId}.jsonl`;
    const serializedBytes = Buffer.byteLength(line, "utf8") + 1;
    if (serializedBytes > maxBytes) {
      warnOnce(
        agentId,
        path,
        "oversize",
        new Error(`raw line is ${serializedBytes} bytes; max is ${maxBytes}`),
      );
      return;
    }
    let sink = sinks.get(agentId);
    if (!sink) {
      try {
        mkdirSync(traceDir, { recursive: true });
      } catch (error) {
        warnOnce(agentId, path, "mkdir", error);
      }
      sink = createRotatingFileSink(path, maxBytes, {
        mode: 0o600,
        hardMaxBytes: true,
        onError: ({ operation, error }) => warnOnce(agentId, path, operation, error),
      });
      sinks.set(agentId, sink);
    }
    sink.write(line);
  };
}

export function deriveAuditLogSubcommand(pathname: string, method?: string): string | null {
  return resolveProxyAuditOperation(pathname, method);
}

/**
 * Implicit typing.stop on `alook message send`. Resolves the sent target ref
 * (or direct channelId) to the agent's tracked channelId, removes ONLY that
 * channel from `typingTracker` so the 5s heartbeat does not re-light the
 * replied channel, and emits `agent_typing_stop` for that channel alone.
 * Sibling active channels remain tracked until replied or cleared on turn end / idle.
 */
export function emitImplicitTypingStopOnSend(args: {
  subcommand: string;
  agentId: string;
  targetChannel?: string;
  targetChannelId?: string;
  isFollowed?: boolean;
  typingTracker: Pick<TypingScopeTracker, "remove" | "resolveChannelId">;
  reportAgentTypingStop?: (info: { agentId: string; channelId: string }) => void;
}): void {
  if (args.subcommand !== "send") return;
  if (args.isFollowed) return;
  const channelId = args.targetChannelId
    ?? (args.targetChannel ? args.typingTracker.resolveChannelId(args.agentId, args.targetChannel) : undefined);
  if (!channelId) return;
  if (!args.typingTracker.remove(args.agentId, channelId)) return;
  args.reportAgentTypingStop?.({ agentId: args.agentId, channelId });
}

function resolveInlinedTypingChannels(
  ackCursors: ReadonlyArray<Cursor>,
  fallbackTypingChannels?: readonly TypingChannelScope[],
): TypingChannelScope[] {
  const fallbackByRef = new Map<string, string>();
  for (const scope of fallbackTypingChannels ?? []) {
    if (!scope.channelId || !scope.channel) continue;
    const key = normalizeTypingChannelRefKey(scope.channel);
    if (key) fallbackByRef.set(key, scope.channelId);
  }
  const scopes: TypingChannelScope[] = [];
  for (const cursor of ackCursors) {
    const channelId = cursor.channelId ?? (() => {
      const key = normalizeTypingChannelRefKey(cursor.channel);
      return key ? fallbackByRef.get(key) : undefined;
    })();
    if (channelId) {
      scopes.push({ channelId, channel: cursor.channel });
    }
  }
  return mergeTypingChannelScopes(scopes);
}

export type DaemonWebSocketFactory = (url: string, headers: Record<string, string>) => unknown;

export interface CreateDaemonOptions {
  /** Machine id for this daemon; enables `<5ms` self-machine local proxy routes when set. */
  machineId?: string;
  daemonDir?: string;
  /** Shared daemon data root (`~/.alook/daemon`) used for the OS-private local IPC bridge. */
  daemonDataDir?: string;
  /** Explicit override for the local IPC bridge path (primarily for tests). */
  localBridgePath?: string;
  /** Long-lived credential (`cmk_...`) minted by /activate. */
  machineKey: string;
  /** Server HTTP base, e.g. http://127.0.0.1:4517 (enroll + data plane upstream). */
  serverUrl: string;
  /** Server control-plane ws base, e.g. ws://127.0.0.1:4518. */
  serverWsUrl: string;
  /** Builds the real `ws` client (injected so this module has no hard ws dep). */
  webSocketFactory: DaemonWebSocketFactory;
  /** Runtime descriptors advertised on the ready frame. Must include unhealthy runtimes too. */
  runtimeReport: Array<{
    id: string;
    version?: string;
    status?: "healthy" | "unhealthy";
    lastError?: string;
    lastErrorAt?: string;
    reasoning?: import("@alook/shared").RuntimeReasoningCatalog;
  }>;
  /**
   * Per-agent runtime driver. `runtimeConfig` (server-pushed on
   * `agent:wake`) is passed so callers can dispatch on the actual runtime
   * the agent asked for; tests may omit it and hand back a stub driver.
   */
  driverFor: (agentId: string, runtimeConfig?: RuntimeConfig) => AgentBackend;
  /** Public-session construction seam used by deterministic daemon tests. */
  sessionFactory?: SessionFactory;
  /** Override whether `sessionFactory` executes `prepareDeliveryBatch` at dequeue time. */
  sessionSupportsBatchPreparation?: boolean;
  /** Default capability set granted to each agent's voucher. */
  capabilities: string[];
  /** Working directory base for agent launch contexts. */
  workingDirectoryBase?: string;
  /** Override the manager's pre-handshake watchdog (primarily for tests). */
  handshakeTimeoutMs?: number;
  /**
   * Directory for the DEFAULT-ON bounded FSM transition trace
   * (`<fsmTraceDir>/fsm-trace.jsonl`, size-capped/rotating — batch E1). When
   * omitted the default trace is off (test stubs). `ALOOK_FSM_TRACE=<path>`
   * overrides BOTH: it takes precedence and uses an unbounded single-file
   * append for deep investigations.
   */
  fsmTraceDir?: string;
  /**
   * Absolute path for the periodic `daemon status` snapshot file (batch E2).
   * The running daemon writes a slim per-agent FSM projection here (atomic
   * tmp→rename) on a timer; the `daemon status` CLI reads it. Omit for test
   * stubs → no snapshot writing.
   */
  statusFilePath?: string;
  /**
   * Absolute path to the host's agent CLI entrypoint. Real deployments point this
   * at the shim/binary the agent subprocess invokes (via a symlink in PATH).
   * Omit for test stubs that don't invoke the CLI.
   */
  agentCliPath?: string;
  tickIntervalMs?: number;
  /** Override the typing heartbeat interval (primarily for tests; default 5_000ms). */
  typingHeartbeatMs?: number;
  /**
   * Max duration an unfollowed channel keeps typing when the agent has
   * concurrent active work in multiple channels during the same run (default 30_000ms).
   */
  concurrentUnfollowedTypingMaxMs?: number;
  /** Called when the server rejects our machine key (fatal — no reconnect). */
  onAuthRejected?: () => void;
  /** Optional machine metadata surfaced in the ready frame. */
  hostname?: string;
  platform?: string;
  arch?: string;
  osRelease?: string;
  daemonVersion?: string;
  deviceFingerprint?: string;
  /**
   * Shared logger for the whole daemon process. Defaults to
   * `createLogger({ header: "@alook/daemon" })`; `.child("ws")` /
   * `.child("router")` / `.child("manager")` are passed into the respective
   * collaborators so every line from one daemon process shares one header
   * family. `daemonStart.ts` passes its own instance here so the process has
   * exactly one logger tree instead of two independent ones.
   */
  logger?: Logger;
  /** B2b interception seam; B2c supplies the local collector/uploader. */
  handleDiagnosticCommand?: (command: DiagnosticCollectCommand) => void | Promise<void>;
  /** Machine-level lifecycle command; consumed before bot observers/router. */
  handleRefresh?: () => Promise<void>;
  handleSelfUpdate?: () => void | Promise<void>;
  onStopRequested?: () => void;
  /** Fixed-code failure callback used when diagnostics is not available. */
  reportDiagnosticFailure?: (failure: DiagnosticFailureReport) => void | Promise<void>;
  /** Injectable daemon-local channel follow clock; tests only, defaults to Node timers. */
  channelFollowClock?: Pick<ChannelFollowWatchdogOptions, "now" | "setTimer" | "clearTimer" | "scheduleMs" | "maxConsecutiveErrors">;
  /** Override follow-hydration retry backoff delays (ms) when startup/reconnect hydration fails transiently; tests only. */
  followHydrationRetryDelaysMs?: readonly number[];
  providerQuotaReader?: (backend: BuiltinBackendId) => Promise<ProviderQuotaObservation | null>;
  /** Called after one continuous 7-day window with no new message and no working agent. */
  onSelfSleep?: () => void;
  /** Injectable self-sleep clock; tests only, defaults to Node timers. */
  selfSleepClock?: DaemonSelfSleepClock;
  /**
   * Share the credential proxy's 180s keep-alive HTTP/HTTPS agent for daemon
   * JIT inbox pull and background ack calls so they reuse the same warm TLS
   * sockets as CLI calls. Enabled in production (`daemonRunner.ts`); defaults
   * to false so `vi.stubGlobal("fetch")` tests stay isolated.
   */
  useProxyUpstreamPool?: boolean;
  /** Supplies only the bounded default FSM snapshot source and status snapshot path. */
  onDiagnosticSources?: (sources: {
    fsmTraceSource: Pick<RotatingFileSink, "openSnapshot"> | null;
    statusFilePath: string | undefined;
  }) => void;
}

export interface RunningDaemon {
  /** True once the control plane is open (machine key accepted). */
  isOpen(): boolean;
  /**
   * Register a hook fired after every (re)connect once the resync completes —
   * including the first open. Delegates to `channel.onOpen` (see
   * `WsControlChannel.onOpen`). Lets callers switch off event-driven signals
   * instead of polling `isOpen()`.
   *
   * The channel is already connecting by the time a caller can reach this, so
   * if the socket is ALREADY open at registration time the hook also fires
   * once immediately — otherwise a hook registered a tick too late would never
   * run for the connection it was meant to observe.
   */
  onOpen(hook: () => void): void;
  proxyUrl: string;
  stop(): Promise<void>;
}

export function createBuiltinDaemonSessionFactory(
  onRuntimeRawLine?: (agentId: string, line: string) => void,
  onRuntimeStderr?: (agentId: string, text: string) => void,
): SessionFactory {
  return async ({ ctx, runtimeConfig, prepareDeliveryBatch }) => {
    syncWorkspaceGuides(ctx.workingDirectory);
    const selected = toAgentBackendSelection(runtimeConfig);
    const sdk = createBuiltinAgentDriverSdk({
      host: createDaemonAgentDriverHost(
        ctx,
        onRuntimeRawLine?.bind(null, ctx.agentId),
        onRuntimeStderr?.bind(null, ctx.agentId),
        prepareDeliveryBatch,
      ),
    });
    const opened = await sdk.open({
      backend: selected.backend,
      launch: {
        workingDirectory: ctx.workingDirectory,
        instructions: { format: "markdown", content: ctx.standingPrompt },
        resumeSessionId: ctx.config.sessionId,
        launchId: ctx.launchId ?? ctx.agentId,
      },
      config: selected.config as never,
    });
    if (!opened.ok) throw Object.assign(new Error(opened.error.message), { code: opened.error.code });
    return opened.session;
  };
}

export async function createDaemon(opts: CreateDaemonOptions): Promise<RunningDaemon> {
  const log = opts.logger ?? createLogger({ header: "@alook/daemon" });
  const recentContextSdk = createBuiltinAgentDriverSdk();
  const appendRecentContext = createRecentContextPromptAppender(
    (input) => recentContextSdk.discoverRecentContext(input as never),
  );
  const fallbackBase = (process.env.ALOOK_PROJECT_ROOT || `${homedir()}/.alook`) + "/daemon";
  const workingDirectoryBase = opts.workingDirectoryBase ?? fallbackBase;
  const workdirFor = (agentId: string) => `${workingDirectoryBase}/${agentId}`;
  const dailyTokenUsage = new DailyTokenUsageStore(workingDirectoryBase);
  const localPiiStore = new PiiStore(opts.fsmTraceDir ?? workingDirectoryBase);
  const imConnectorManager = new ImConnectorManager({
    stateRootDir: opts.fsmTraceDir ?? workingDirectoryBase,
    logger: log.child("im"),
    onStatus: (frame) => {
      channelRef?.reportImStatus?.(frame);
    },
    onDeliverImEvent: async (botId, promptLine) => {
      if (!managerRef) {
        throw new Error("Daemon manager not ready for external IM delivery");
      }
      if (!botsById.has(botId)) {
        const bots = await listMyBotsHttp();
        replaceBotCache(bots);
      }
      const botMeta = botsById.get(botId);
      if (!botMeta) {
        throw new Error(`Bot ${botId} is not bound to this machine`);
      }
      await enrollAgent(botId);
      const existing = managerRef.snapshot().agents[botId];
      if (!existing) {
        if (!botMeta.runtime) {
          throw new Error(`Bot ${botId} runtime unavailable for external IM delivery`);
        }
        managerRef.register(botId, {
          runtimeConfig: makeRuntimeConfig({
            runtime: botMeta.runtime,
            model: resolveModelConfig(botMeta.modelName ?? null),
            reasoningEffort: botMeta.reasoningEffort ?? undefined,
            runtimeConfigRevision: botMeta.runtimeConfigRevision,
            agentName: botMeta.name,
            agentHandle: `@${formatHandle(botMeta.name, botMeta.discriminator)}`,
          }),
          launchId: `im_${randomUUID()}`,
        });
        router?.markLocallyStarted(botId);
      }
      managerRef.deliver(botId, {
        id: `${botId}:im:${randomUUID()}`,
        text: promptLine,
      });
    },
    onReportDelivery: async (report) => {
      if (stopping) return;
      await fetch(`${opts.serverUrl}/api/community/daemon/im-deliveries`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${opts.machineKey}`,
        },
        body: JSON.stringify(report),
        signal: stopAbort.signal,
      });
    },
  });
  let stopping = false;
  const stopAbort = new AbortController();
  let usageSealed = false;
  let stopPromise: Promise<void> | undefined;
  const telemetryTasks = new Set<Promise<unknown>>();
  const trackTelemetry = <T>(task: Promise<T>): Promise<T> => {
    telemetryTasks.add(task);
    void task.then(() => telemetryTasks.delete(task), () => telemetryTasks.delete(task));
    return task;
  };
  const providerQuotaReader = opts.providerQuotaReader
    ?? (opts.sessionFactory ? async () => null : readBuiltinProviderQuota);
  const providerQuotaByBackend = new Map<ProviderQuotaSnapshot["agentBackendId"], { snapshot: ProviderQuotaSnapshot; readAt: number }>();
  let requestReadyQuotaResend: (quotas?: ProviderQuotaSnapshot[]) => void = () => {};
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
  void sweepTimelineHistory(workingDirectoryBase).catch(() => {
    log.warn("timeline startup sweep failed");
  });

  const resolvedCliPath = resolveAlookCliPathWithFallback(opts.agentCliPath);
  const onRuntimeRawLine = createRuntimeRawLineTap({
    traceDir: opts.fsmTraceDir,
    enabledAgentIds: parseRuntimeRawTraceAgentIds(process.env[RUNTIME_RAW_TRACE_AGENT_IDS_ENV]),
    logger: log,
  });

  let managerRef: AgentProcessManager | null = null;
  const activeRuntimeTracker = new ActiveRuntimeTracker({
    recordSegment: (botId, startMs, endMs, attribution) => {
      if (usageSealed) return;
      return trackTelemetry(dailyTokenUsage.recordActiveDuration(botId, startMs, endMs, attribution));
    },
    resolveAttribution: (botId) => ({
      backendId: managerRef?.agentBackendId(botId) ?? null,
      model: managerRef?.agentCurrentModel(botId) ?? null,
    }),
    onError: (agentId) => {
      log.warn("daily active runtime persistence failed", { agentId });
    },
  });

  const timeline = createTimelineRecorder({
    timelineDirFor: (agentId) => `${workdirFor(agentId)}/.context_timeline`,
    providerFor: (agentId) => managerRef?.agentBackendId(agentId) ?? null,
  });

  let channelRef: WsControlChannel | null = null;

  const providerQuotaSnapshot = (backend: ProviderQuotaSnapshot["agentBackendId"]): ProviderQuotaSnapshot | undefined => {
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
    [...providerQuotaByBackend.keys()].flatMap((backend) => { const snapshot = providerQuotaSnapshot(backend); return snapshot ? [snapshot] : []; });
  const refreshMachineQuota = (backend: string | undefined): void => {
    if (stopping || !supportsBuiltinQuotaPolling(backend)) return;
    // Best-effort read-only background quota poll: results are discarded once
    // stopping is true, so never register in telemetryTasks or block stop().
    void providerQuotaReader(backend).then((observed) => {
      if (stopping || !observed) return;
      recordProviderQuota(backend, observed);
      const snapshot = providerQuotaSnapshot(backend);
      if (snapshot) requestReadyQuotaResend([snapshot]);
    }).catch(() => { log.warn("machine quota read failed", { backend }); });
  };
  const tokenUsageAvailability = new Map<string, { backendId: BuiltinBackendId; status: "available" | "unavailable" }>();
  const syncActivityPayload = (
    info: { agentId: string; state: HostAgentActivity["state"] },
  ): HostAgentActivity => {
    const modelObservation = managerRef?.modelReportFor(info.agentId);
    return {
      ...info,
      ...(modelObservation ? { modelObservation } : {}),
    };
  };
  const activityPayload = async (
    info: { agentId: string; state: HostAgentActivity["state"] },
  ): Promise<HostAgentActivity> => {
    if (info.state !== "idle") return syncActivityPayload(info);
    const backendId = managerRef?.agentBackendId(info.agentId) ?? undefined;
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
    return {
      ...syncActivityPayload(info),
      ...(usageWindow ? {
        usageTimeZone: usageWindow.usageTimeZone,
        usageDay: usageWindow.usageDay,
        ...(usageWindow.snapshots.length > 0 ? { dailyUsage: usageWindow.snapshots } : {}),
      } : {}),
      ...(quota ? { quota: structuredClone(quota) } : {}),
    };
  };
  let reportAgentActivity = (info: { agentId: string; state: HostAgentActivity["state"] }): void => {
    void channelRef?.reportAgentActivity?.(info);
  };
  const reportTelemetryForIdleAgent = (agentId: string): void => {
    if (stopping) return;
    if (managerRef?.agentActivity(agentId) === "idle") {
      reportAgentActivity({ agentId, state: "idle" });
    }
  };
  let followWatchdogRef: ChannelFollowWatchdog | null = null;
  const recoveryPath = opts.daemonDir ? join(opts.daemonDir, "interrupted-turns.json") : undefined;
  let interruptedTurns: z.infer<typeof interruptedTurn>[] = [];
  const localMessageEpochs = new Map<string, number>();
  const serverWakeEpochs = new Map<string, number>();
  const inFlightMarkedRecovery = new Set<string>();
  let restoreEpoch = 0;
  const isAgentBusy = (agent: AgentState | undefined): boolean =>
    agent !== undefined && (
      agent.status === "starting"
      || agent.status === "stopping"
      || agent.resetting
      || isActivelyWorking(agent)
      || (agent.status === "running" && agent.sessionActivity !== undefined && agent.sessionActivity.status !== "idle")
    );
  if (recoveryPath) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(recoveryPath, "utf8"));
      if (Array.isArray(parsed)) interruptedTurns = parsed.flatMap(value => {
        const record = interruptedTurn.safeParse(value);
        return record.success ? [record.data] : [];
      });
    } catch { interruptedTurns = []; }
  }
  const persistInterruptedTurns = () => {
    if (recoveryPath) writePrivateJsonAtomic(recoveryPath, interruptedTurns);
  };
  const clearInterruptedTurn = (agentId: string) => {
    if (!interruptedTurns.some(record => record.agentId === agentId)) return;
    const previous = interruptedTurns;
    interruptedTurns = interruptedTurns.filter(record => record.agentId !== agentId);
    try { persistInterruptedTurns(); }
    catch (error) { interruptedTurns = previous; throw error; }
  };
  const selfSleepScheduler = opts.onSelfSleep
    ? new DaemonSelfSleepScheduler({
      onSleep: opts.onSelfSleep,
      ...(opts.selfSleepClock ? { clock: opts.selfSleepClock } : {}),
    })
    : null;
  const emitBotAuditEvent = (
    agentId: string,
    event:
      | {
          kind: "cli_invocation";
          payload: {
            subcommand: string;
            propertyType?: "emoji" | "tag" | "mark";
          };
        }
      | { kind: "tool_call"; payload: { name: string; target?: string } }
      | { kind: "text"; payload: { text: string; truncated: boolean; chars: number } }
      | { kind: "turn_interrupt"; payload: { status: "accepted" } }
      | { kind: "session_reset"; payload: { trigger: "idle_timeout" } }
      | {
          kind: "error";
          payload: {
            scope: "spawn" | "runtime" | "exit" | "handshake_timeout" | "model_switch" | "reset";
            code: string;
            message: string;
            model: string | null;
          };
        },
    context?: {
      sessionId?: string | null;
      launchId?: string | null;
      eventId?: string;
      occurredAt?: string;
    }
  ) => {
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

  const typingTracker: TypingScopeTracker = createTypingScopeTracker();

  const inFlightBackgroundAcks = new Map<string, Set<Promise<void>>>();
  const trackBackgroundAck = (agentId: string, task: Promise<void>): void => {
    let set = inFlightBackgroundAcks.get(agentId);
    if (!set) {
      set = new Set();
      inFlightBackgroundAcks.set(agentId, set);
    }
    set.add(task);
    void task.finally(() => {
      const current = inFlightBackgroundAcks.get(agentId);
      current?.delete(task);
      if (current && current.size === 0) inFlightBackgroundAcks.delete(agentId);
    });
  };
  const waitForInFlightBackgroundAcks = async (agentId: string): Promise<void> => {
    const pending = inFlightBackgroundAcks.get(agentId);
    if (!pending || pending.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...pending]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, IN_FLIGHT_ACK_WAIT_CAP_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const localMachineService = new LocalMachineService({
    machineId: opts.machineId,
    runtimeReport: opts.runtimeReport,
    reportRuntimeModels: (frame) => {
      channelRef?.reportRuntimeModels?.(frame);
    },
  });
  const localSelfUploadCache = new LocalSelfUploadCache();
  const localServices: DaemonLocalServices = {
    ...(opts.machineId ? { machineId: opts.machineId } : {}),
    machine: localMachineService,
    pii: {
      filterWithResult: (botId, text) => localPiiStore.filterWithResult(botId, text),
      filterBatchWithResult: (botId, texts) => localPiiStore.filterBatchWithResult(botId, texts),
      local: (botId, input) => localPiiStore.local(botId, input),
    },
    im: {
      sendExternalReply: ({ agentId, externalRef, text, attachments }) =>
        imConnectorManager.sendExternalReply(agentId, externalRef, text, attachments),
    },
    follow: {
      applyMutation: (input) => {
        followMutationGeneration += 1;
        if (input.state === "following" && input.channelId) {
          clearPendingAutoUnfollow(input.agentId, [input.channelId]);
        }
        followWatchdogRef?.applyMutation(input);
        if (input.state === "following") {
          if (input.channelId) {
            keepFollowedChannelTyping(input.agentId, input.channelId, input.channel);
          }
          return;
        }
        const channelId = input.channelId
          || typingTracker.resolveChannelId(input.agentId, input.channel);
        if (channelId && typingTracker.remove(input.agentId, channelId)) {
          channelRef?.reportAgentTypingStop?.({ agentId: input.agentId, channelId });
        }
      },
      onMessageSent: (input) => {
        const followed = followWatchdogRef?.findFollowedChannel(input.agentId, {
          channelId: input.channelId,
          channel: input.channel,
        });
        if (followed?.channelId) {
          keepFollowedChannelTyping(input.agentId, followed.channelId, followed.channel);
        }
      },
    },
    memory: {
      commit: ({ agentId, launchId }, input) => {
        if (!botsById.has(agentId) || !managerRef) throw new Error("commit: unknown or unavailable bot");
        const resetSession = managerRef.prepareLocalReset(agentId, launchId, () => channelRef?.invalidateAgentWakeCoverage(agentId));
        const entry = appendMemoryCommit(workdirFor(agentId), input);
        if (!timeline.recordCommit(agentId, entry.no)) throw new Error(`commit: record ${entry.no} saved, but timeline write failed; session not reset`);
        return {
          no: entry.no,
          reset: entry.reset,
          ...(entry.reset
            ? {
                resetSession: async () => {
                  await resetSession();
                  if (managerRef?.snapshot().agents[agentId]?.status === "idle") router?.markLocallyStopped(agentId);
                },
              }
            : {}),
        };
      },
      onResetError: (agentId, error) => {
        const message = error instanceof Error ? error.message : String(error);
        log.error("memory commit saved but reset failed", { agentId, error: message });
        emitBotAuditEvent(
          agentId,
          { kind: "error", payload: { scope: "reset", code: "commit_reset_failed", message, model: null } },
          managerRef?.auditContext(agentId),
        );
      },
    },
    selfUploads: localSelfUploadCache,
    waitInFlightAcks: waitForInFlightBackgroundAcks,
    wakeIngress: (frame) => (channelRef ? channelRef.ingestLocalWake(frame) : Promise.resolve("rejected")),
    getWakeCounters: () => channelRef?.getLocalWakeCounters() ?? { localWin: 0, wsWin: 0, localErr: 0 },
    recordLocalWakeError: () => channelRef?.recordLocalWakeError(),
  };

  const broker = new CredentialBroker({ upstreamBaseUrl: opts.serverUrl });
  const proxy = await startCredentialProxy(broker, {
    localServices,
    onInboxPullStart: (agentId) => ({
      owner: managerRef?.timelineTurnOwner(agentId) ?? null,
    }),
    onInboxPullResponse: (agentId, messages, observationToken, ackCursors) => {
      const token = observationToken && typeof observationToken === "object"
        ? observationToken as {
            owner?: ReturnType<AgentProcessManager["timelineTurnOwner"]>;
          }
        : null;
      timeline.recordInboxPull(agentId, token?.owner ?? null, messages);
      if (!stopping && ackCursors && ackCursors.length > 0 && typingHeartbeats.has(agentId)) {
        activateTypingChannels(
          agentId,
          ackCursors.map(({ channelId, channel: channelRef }) => ({ channelId, channel: channelRef })),
        );
      }
    },
    onInboxPullObservationError: ({ agentId, reason, contentEncoding }) => {
      log.warn("inbox pull timeline observation failed", { agentId, reason, contentEncoding });
    },
    onInboxAckStart: (agentId) => channelRef?.modelSeenGeneration(agentId),
    onInboxAckResponse: (agentId, applied, observationToken) => {
      if (typeof observationToken !== "number") return;
      channelRef?.recordModelSeen(
        agentId,
        applied.map((cursor) => ({ channel: cursor.channel, seq: `#${cursor.seq}` })),
        observationToken,
      );
    },
    onInboxAckObservationError: ({ agentId, reason, contentEncoding }) => {
      log.warn("inbox ack observation failed", { agentId, reason, contentEncoding });
    },
    // Bot audit log — Producer B (authoritative for `alook <sub>`). Fires
    // ONLY on `verdict.ok === true`, before the upstream request is written.
    onProxyRequest: (agentId, _method, _pathname, metadata, subcommand, sendTarget) => {
      if (!subcommand) return;

      const context = managerRef?.auditContext(agentId);
      emitBotAuditEvent(agentId, {
        kind: "cli_invocation",
        payload: { subcommand, ...(metadata ? { propertyType: metadata.propertyType } : {}) },
      }, context);

      const isFollowed = Boolean(
        sendTarget
        && followWatchdogRef?.findFollowedChannel(agentId, {
          channelId: sendTarget.channelId,
          channel: sendTarget.channel,
        }),
      );
      emitImplicitTypingStopOnSend({
        subcommand,
        agentId,
        targetChannel: sendTarget?.channel,
        targetChannelId: sendTarget?.channelId,
        isFollowed,
        typingTracker,
        reportAgentTypingStop: channelRef?.reportAgentTypingStop?.bind(channelRef),
      });
    },
  });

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

  const enrolledKeys = new Map<string, string>();
  const inFlightEnrollments = new Map<string, Promise<string>>();
  const enrollEpochs = new Map<string, number>();

  const pullAgentInboxForDelivery = async (agentId: string): Promise<InboxPullResponse | null> => {
    const runnerKey = enrolledKeys.get(agentId);
    if (!runnerKey || stopping) return null;
    try {
      const headers = {
        authorization: `Bearer ${runnerKey}`,
        "content-type": "application/json",
        "x-agent-id": agentId,
        "x-client": "daemon",
      };
      const body = JSON.stringify({ max: MAX_INLINE_UNREAD_MESSAGES + 1 });
      const signal = AbortSignal.any([stopAbort.signal, AbortSignal.timeout(JIT_INBOX_PULL_TIMEOUT_MS)]);
      const res = opts.useProxyUpstreamPool
        ? await proxy.fetchUpstream("/api/community/users/me/inbox/pull", {
          method: "POST",
          headers,
          body,
          signal,
        })
        : await fetch(`${opts.serverUrl.replace(/\/+$/, "")}/api/community/users/me/inbox/pull`, {
          method: "POST",
          headers,
          body,
          signal,
        });
      if (!res.ok) return null;
      const parsed = (await res.json()) as unknown;
      if (
        !parsed
        || typeof parsed !== "object"
        || Array.isArray(parsed)
        || !Array.isArray((parsed as { messages?: unknown }).messages)
      ) {
        return null;
      }
      const data = parsed as Partial<InboxPullResponse>;
      return {
        messages: data.messages!,
        hasMore: data.hasMore === true,
        markedCount: typeof data.markedCount === "number" ? data.markedCount : 0,
        ...(Array.isArray(data.ackCursors) ? { ackCursors: data.ackCursors } : {}),
      };
    } catch (err) {
      log.warn("jit inbox pull failed; falling back to wake notice", {
        agentId,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  };

  const ackAgentInboxInBackground = (
    agentId: string,
    cursors: Cursor[],
    generation: number,
  ): void => {
    if (cursors.length === 0 || stopping) return;
    const runnerKey = enrolledKeys.get(agentId);
    if (!runnerKey) return;
    const task = (async () => {
      const maxAttempts = BACKGROUND_ACK_RETRY_DELAYS_MS.length + 1;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (stopping) return;
        try {
          const headers = {
            authorization: `Bearer ${runnerKey}`,
            "content-type": "application/json",
            "x-agent-id": agentId,
            "x-client": "daemon",
          };
          const body = JSON.stringify({ cursors });
          const signal = AbortSignal.any([stopAbort.signal, AbortSignal.timeout(10_000)]);
          const res = opts.useProxyUpstreamPool
            ? await proxy.fetchUpstream("/api/community/users/me/inbox/ack", {
              method: "POST",
              headers,
              body,
              signal,
            })
            : await fetch(`${opts.serverUrl.replace(/\/+$/, "")}/api/community/users/me/inbox/ack`, {
              method: "POST",
              headers,
              body,
              signal,
            });
          if (res.ok) {
            const parsed = (await res.json().catch(() => null)) as { applied?: unknown } | null;
            const applied = Array.isArray(parsed?.applied)
              ? parsed.applied.filter((cursor): cursor is { channel: string; seq: number } => (
                  Boolean(cursor)
                  && typeof cursor === "object"
                  && typeof (cursor as { channel?: unknown }).channel === "string"
                  && typeof (cursor as { seq?: unknown }).seq === "number"
                  && Number.isSafeInteger((cursor as { seq: number }).seq)
                  && (cursor as { seq: number }).seq > 0
                ))
              : [];
            if (applied.length > 0) {
              channelRef?.recordModelSeen(
                agentId,
                applied.map((cursor) => ({ channel: cursor.channel, seq: `#${cursor.seq}` })),
                generation,
              );
            }
            return;
          }
          if (res.status >= 400 && res.status < 500) {
            log.warn("background inbox ack rejected", { agentId, status: res.status });
            return;
          }
        } catch (err) {
          if (attempt === maxAttempts - 1) {
            log.warn("background inbox ack failed", {
              agentId,
              err: err instanceof Error ? err.message : String(err),
            });
            return;
          }
        }
        const delayMs = BACKGROUND_ACK_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined || stopping) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delayMs);
          timer.unref?.();
        });
      }
    })();
    trackBackgroundAck(agentId, task);
  };

  const typingHeartbeats = new Map<string, ReturnType<typeof setInterval>>();
  const typingHeartbeatMs = opts.typingHeartbeatMs ?? 5_000;
  const concurrentUnfollowedTypingMaxMs = opts.concurrentUnfollowedTypingMaxMs ?? 30_000;
  function stopTypingHeartbeat(agentId: string): void {
    const timer = typingHeartbeats.get(agentId);
    if (timer) {
      clearInterval(timer);
      typingHeartbeats.delete(agentId);
    }
  }
  // Level-triggered activity re-assert (durability for the profile pill).
  // `onAgentActivity` is edge-triggered, so an `agent_activity` frame dropped
  // during a disconnect window strands the pill on a stale state with no
  // recovery. This re-sends the manager's CURRENT derived activity
  // unconditionally each heartbeat — independent of any transition diff — so a
  // live, never-reconnecting agent's pill self-heals within one interval. The
  // heartbeat only runs while the agent is in a starting/running-family state
  // (torn down on idle/stopping), so it never wrongly asserts "working" for an
  // idle agent. Idempotent on the ws-do side (rewrites the same preset).
  function reassertAgentActivity(agentId: string): void {
    const state = managerRef?.agentActivity(agentId);
    if (state) reportAgentActivity({ agentId, state });
  }
  function followedTypingScopes(agentId: string): TypingChannelScope[] {
    const followed = followWatchdogRef?.getFollowedChannels(agentId) ?? [];
    return followed
      .map((entry) => ({ channelId: entry.channelId.trim(), channel: entry.channel }))
      .filter((entry) => entry.channelId.length > 0);
  }
  function activateFollowedTypingChannels(agentId: string): void {
    const scopes = followedTypingScopes(agentId);
    if (scopes.length > 0) activateTypingChannels(agentId, scopes, { passive: true });
  }
  function emitTypingHeartbeatTick(agentId: string): void {
    if (managerRef?.agentActivity(agentId) === "running") {
      for (const scope of followedTypingScopes(agentId)) {
        typingTracker.add(agentId, scope.channelId, scope.channel, undefined, { passive: true });
      }
    }
    const entries = typingTracker.snapshotEntries(agentId);
    const nowMs = Date.now();
    const isConcurrent = typingTracker.isConcurrent(agentId);
    for (const { channelId, activatedAtMs } of entries) {
      const isFollowed = Boolean(followWatchdogRef?.findFollowedChannel(agentId, { channelId }));
      if (!isFollowed && isConcurrent && nowMs - activatedAtMs >= concurrentUnfollowedTypingMaxMs) {
        if (typingTracker.remove(agentId, channelId)) {
          channel.reportAgentTypingStop?.({ agentId, channelId });
        }
        continue;
      }
      channel.reportAgentTyping?.({ agentId, channelId });
    }
  }
  function startTypingHeartbeat(agentId: string): void {
    stopTypingHeartbeat(agentId);
    // Immediate emit + every 5s while active — comfortably refreshes the
    // client's 8s expiry, and bypasses the ws-do 8s dedup gate (which only
    // guards the client-inbound `community:typing.start` path — daemon
    // metered heartbeats reach clients unconditionally).
    for (const channelId of typingTracker.snapshot(agentId)) {
      channel.reportAgentTyping?.({ agentId, channelId });
    }
    const timer = setInterval(() => {
      emitTypingHeartbeatTick(agentId);
      reassertAgentActivity(agentId);
    }, typingHeartbeatMs);
    timer.unref?.();
    typingHeartbeats.set(agentId, timer);
  }
  function activateTypingChannels(
    agentId: string,
    channels: readonly TypingChannelScope[],
    options?: { passive?: boolean },
  ): void {
    if (stopping || channels.length === 0) return;
    const added: string[] = [];
    for (const scope of channels) {
      if (!scope.channelId) continue;
      if (typingTracker.add(agentId, scope.channelId, scope.channel, undefined, options)) {
        added.push(scope.channelId);
      }
    }
    if (added.length === 0) return;
    if (typingHeartbeats.has(agentId)) {
      for (const channelId of added) {
        channel.reportAgentTyping?.({ agentId, channelId });
      }
    }
  }
  function keepFollowedChannelTyping(agentId: string, channelId: string, channelRefName?: string): void {
    if (stopping || !channelId || !typingHeartbeats.has(agentId)) return;
    typingTracker.add(agentId, channelId, channelRefName);
    // Always re-emit once after a followed send commits so the browser's
    // `clearTypingIndicator` on `community:message.create` is immediately
    // superseded without waiting for the next 5s heartbeat tick.
    channel.reportAgentTyping?.({ agentId, channelId });
  }
  function emitTypingStopsForUnfollowedScopes(agentId: string): void {
    for (const channelId of typingTracker.snapshot(agentId)) {
      if (followWatchdogRef?.findFollowedChannel(agentId, { channelId })) continue;
      if (typingTracker.remove(agentId, channelId)) {
        channel.reportAgentTypingStop?.({ agentId, channelId });
      }
    }
    typingTracker.resetConcurrency(agentId);
  }
  function emitTypingStopsForActiveScopes(agentId: string): void {
    for (const channelId of typingTracker.snapshot(agentId)) {
      channel.reportAgentTypingStop?.({ agentId, channelId });
    }
    typingTracker.clear(agentId);
  }
  function emitTypingStopsAndClear(agentId: string): void {
    // Order: emit stops FIRST, then clear tracker. If two transitions fire
    // (running→stopping→idle), the second sees an empty tracker and
    // per-scope loop no-ops — matches the "emit-then-clear" rule in the
    // plan's race-handling section.
    stopTypingHeartbeat(agentId);
    emitTypingStopsForActiveScopes(agentId);
  }

  // ── Bot cache ──────────────────────────────────────────────────────────
  //
  // `botsById` holds the minimum info the daemon needs to assemble system
  // prompts + gate `agent:*` commands. Maintained by:
  //   1. Cold-start warmup on WS `ready` (HTTP fetch, retried with backoff).
  //   2. Steady-state server pushes: bot:added / bot:updated / bot:removed.
  //   3. Reconnect: warmup re-runs; server's snapshot wins.
  //
  // Note: `cmk_`-rotation-implies-re-pair is documented as an assumption;
  // runtime code doesn't handle rotation.
  const botsById = new Map<
    string,
    Omit<DaemonBot, "id">
  >();
  let botCacheReady = false;

  async function listMyBotsHttp(includeInactive = false): Promise<DaemonBot[]> {
    const res = await fetch(`${opts.serverUrl}/api/community/daemon/bots${includeInactive ? "?includeInactive=true" : ""}`, {
      method: "GET",
      headers: { authorization: `Bearer ${opts.machineKey}` },
      signal: AbortSignal.any([stopAbort.signal, AbortSignal.timeout(10_000)]),
    });
    if (!res.ok) throw new Error(`listMyBots ${res.status}`);
    const json = (await res.json()) as {
      bots?: DaemonBot[];
    };
    return json.bots ?? [];
  }

  function replaceBotCache(bots: Awaited<ReturnType<typeof listMyBotsHttp>>): void {
    botsById.clear();
    for (const b of bots) {
      botsById.set(b.id, {
        runtime: b.runtime, modelName: b.modelName, reasoningEffort: b.reasoningEffort, runtimeConfigRevision: b.runtimeConfigRevision,
        name: b.name,
        discriminator: b.discriminator,
        description: b.description,
        ownerName: b.ownerName,
        ownerDiscriminator: b.ownerDiscriminator,
      });
      restorePendingIdleResetEvents(b.id);
    }
    botCacheReady = true;
  }

  async function coldStartWarmup(): Promise<boolean> {
    const start = Date.now();
    let attempt = 0;
    while (!stopping && Date.now() - start < WARMUP_CEILING_MS) {
      try {
        const bots = await listMyBotsHttp();
        if (stopping) return false;

        replaceBotCache(bots);
        log.info("cold-start bot-cache warmup succeeded", { bots: bots.length, attempt });
        return true;
      } catch {
        const delay = WARMUP_BACKOFF_MS[Math.min(attempt, WARMUP_BACKOFF_MS.length - 1)];
        await new Promise((r) => setTimeout(r, delay));
        attempt++;
      }
    }

    log.warn("cold-start bot-cache warmup exhausted its ceiling", { ceilingMs: WARMUP_CEILING_MS, attempts: attempt });
    return false;
  }

  async function deliverLocalMessage(
    agentId: string,
    message: AgentMsg,
    kind: "default" | "interrupted_turn" | "marked_reconnect" = "default",
  ): Promise<boolean> {
    if (stopping || !botsById.has(agentId)) return false;
    if (kind === "marked_reconnect") {
      if (inFlightMarkedRecovery.has(agentId) || isAgentBusy(manager.snapshot().agents[agentId])) return false;
      inFlightMarkedRecovery.add(agentId);
    }
    try {
      const epoch = localMessageEpochs.get(agentId);
      const wakeEpoch = serverWakeEpochs.get(agentId);
      await enrollAgent(agentId);
      const bot = botsById.get(agentId);
      if (stopping || !bot || localMessageEpochs.get(agentId) !== epoch) return false;
      const existing = manager.snapshot().agents[agentId];
      if (kind === "interrupted_turn") {
        if (existing) { clearInterruptedTurn(agentId); return false; }
        const record = interruptedTurns.find(record => record.agentId === agentId);
        if (!record || Date.now() - record.interruptedAt >= RECOVERY_TTL_MS) { clearInterruptedTurn(agentId); return false; }
        clearInterruptedTurn(agentId);
      } else if (kind === "marked_reconnect") {
        if (serverWakeEpochs.get(agentId) !== wakeEpoch || isAgentBusy(existing)) return false;
      }
      if (!existing) {
        if (!bot.runtime) throw new Error("Bot runtime unavailable for local recovery");
        manager.register(agentId, {
          runtimeConfig: makeRuntimeConfig({
            runtime: bot.runtime, model: resolveModelConfig(bot.modelName ?? null),
            reasoningEffort: bot.reasoningEffort ?? undefined, runtimeConfigRevision: bot.runtimeConfigRevision,
            agentName: bot.name, agentHandle: `@${formatHandle(bot.name, bot.discriminator)}`,
          }),
          launchId: randomUUID(),
        });
      }
      manager.deliver(agentId, message);
      return true;
    } finally {
      if (kind === "marked_reconnect") inFlightMarkedRecovery.delete(agentId);
    }
  }

  let followMutationGeneration = 0;
  let followHydrationRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const followHydrationRetryDelaysMs = opts.followHydrationRetryDelaysMs && opts.followHydrationRetryDelaysMs.length > 0
    ? opts.followHydrationRetryDelaysMs
    : FOLLOW_HYDRATION_RETRY_DELAYS_MS;
  const pendingAutoUnfollowByBot = new Map<string, Set<string>>();
  const autoUnfollowRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function cancelFollowHydrationRetry(): void {
    if (followHydrationRetryTimer !== null) {
      clearTimeout(followHydrationRetryTimer);
      followHydrationRetryTimer = null;
    }
  }

  function clearPendingAutoUnfollow(botId: string, channelIds: readonly string[]): void {
    const pending = pendingAutoUnfollowByBot.get(botId);
    if (!pending) return;
    for (const id of channelIds) {
      pending.delete(id);
    }
    if (pending.size === 0) {
      pendingAutoUnfollowByBot.delete(botId);
      const timer = autoUnfollowRetryTimers.get(botId);
      if (timer) {
        clearTimeout(timer);
        autoUnfollowRetryTimers.delete(botId);
      }
    }
  }

  function cancelAllAutoUnfollowRetries(): void {
    for (const timer of autoUnfollowRetryTimers.values()) {
      clearTimeout(timer);
    }
    autoUnfollowRetryTimers.clear();
    pendingAutoUnfollowByBot.clear();
  }

  function filterPendingAutoUnfollows(
    botId: string,
    entries: DaemonFollowedChannelEntry[],
  ): DaemonFollowedChannelEntry[] {
    const pending = pendingAutoUnfollowByBot.get(botId);
    if (!pending || pending.size === 0) return entries;
    return entries.filter((entry) => !entry.channelId || !pending.has(entry.channelId));
  }

  function applyFollowSnapshot(followSnapshot: Record<string, DaemonFollowedChannelEntry[]>): void {
    const filteredSnapshot: Record<string, DaemonFollowedChannelEntry[]> = {};
    for (const [agentId, entries] of Object.entries(followSnapshot)) {
      filteredSnapshot[agentId] = filterPendingAutoUnfollows(agentId, entries);
    }
    const agentsSnapshot = manager.snapshot().agents;
    for (const agentId of Object.keys(filteredSnapshot)) {
      followWatchdogRef?.observeAgentActivity(agentId, isAgentBusy(agentsSnapshot[agentId]));
    }
    followWatchdogRef?.hydrateAll(filteredSnapshot);
    for (const agentId of Object.keys(filteredSnapshot)) {
      if (manager.agentActivity(agentId) === "running") {
        activateFollowedTypingChannels(agentId);
      }
    }
  }

  function scheduleAutoUnfollowRetry(botId: string, attempt: number): void {
    if (stopping) return;
    const pending = pendingAutoUnfollowByBot.get(botId);
    if (!pending || pending.size === 0) return;
    const existing = autoUnfollowRetryTimers.get(botId);
    if (existing) clearTimeout(existing);
    const delayMs = followHydrationRetryDelaysMs[Math.min(attempt, followHydrationRetryDelaysMs.length - 1)]!;
    const timer = setTimeout(() => {
      autoUnfollowRetryTimers.delete(botId);
      const ids = [...(pendingAutoUnfollowByBot.get(botId) ?? [])];
      if (stopping || ids.length === 0) return;
      void unfollowBotChannelsHttp(botId, ids, attempt + 1);
    }, delayMs);
    timer.unref?.();
    autoUnfollowRetryTimers.set(botId, timer);
  }

  async function unfollowBotChannelsHttp(
    botId: string,
    channelIds: string[],
    attempt = 0,
  ): Promise<void> {
    const uniqueIds = [...new Set(channelIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0 || stopping) return;
    let pending = pendingAutoUnfollowByBot.get(botId);
    if (!pending) {
      pending = new Set();
      pendingAutoUnfollowByBot.set(botId, pending);
    }
    for (const id of uniqueIds) pending.add(id);

    try {
      const res = await fetch(`${opts.serverUrl}/api/community/daemon/follow`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${opts.machineKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ botId, channelIds: uniqueIds }),
        signal: AbortSignal.any([stopAbort.signal, AbortSignal.timeout(FOLLOW_HYDRATION_TIMEOUT_MS)]),
      });
      if (res.ok || res.status === 400 || res.status === 403 || res.status === 404) {
        clearPendingAutoUnfollow(botId, uniqueIds);
        if (!res.ok && !stopping) {
          log.warn("follow auto-unfollow request rejected", { botId, channelIds: uniqueIds, status: res.status });
        }
        return;
      }
      if (!stopping) {
        log.warn("follow auto-unfollow request failed; scheduling retry", {
          botId,
          channelIds: uniqueIds,
          status: res.status,
          attempt,
        });
        scheduleAutoUnfollowRetry(botId, attempt);
      }
    } catch (err) {
      if (!stopping) {
        log.warn("follow auto-unfollow request errored; scheduling retry", {
          botId,
          channelIds: uniqueIds,
          attempt,
          err: err instanceof Error ? err.message : String(err),
        });
        scheduleAutoUnfollowRetry(botId, attempt);
      }
    }
  }

  function scheduleFollowHydrationRetry(epoch: number, attempt: number): void {
    if (stopping || epoch !== restoreEpoch) return;
    cancelFollowHydrationRetry();
    const delayMs = followHydrationRetryDelaysMs[Math.min(attempt, followHydrationRetryDelaysMs.length - 1)]!;
    followHydrationRetryTimer = setTimeout(() => {
      followHydrationRetryTimer = null;
      void (async () => {
        if (stopping || epoch !== restoreEpoch) return;
        const startMutationGen = followMutationGeneration;
        const result = await fetchBotFollowsHttp();
        if (stopping || epoch !== restoreEpoch) return;
        if (result.ok) {
          if (followMutationGeneration !== startMutationGen) {
            scheduleFollowHydrationRetry(epoch, 0);
            return;
          }
          applyFollowSnapshot(result.follows);
          log.info("follow snapshot hydration recovered", {
            bots: Object.keys(result.follows).length,
            attempt: attempt + 1,
          });
          return;
        }
        if (result.retryable) {
          scheduleFollowHydrationRetry(epoch, attempt + 1);
        }
      })();
    }, delayMs);
    followHydrationRetryTimer.unref?.();
  }

  async function fetchBotFollowsHttp(
    botId?: string,
  ): Promise<
    | { ok: true; follows: Record<string, DaemonFollowedChannelEntry[]> }
    | { ok: false; retryable: boolean }
  > {
    try {
      const query = botId ? `?botId=${encodeURIComponent(botId)}` : "";
      const res = await fetch(`${opts.serverUrl}/api/community/daemon/follow${query}`, {
        method: "GET",
        headers: { authorization: `Bearer ${opts.machineKey}` },
        signal: AbortSignal.any([stopAbort.signal, AbortSignal.timeout(FOLLOW_HYDRATION_TIMEOUT_MS)]),
      });
      if (!res.ok) {
        const retryable = res.status === 408 || res.status === 429 || res.status >= 500;
        if (!stopping) {
          log.warn("follow snapshot fetch failed", {
            ...(botId ? { botId } : {}),
            status: res.status,
            retryable,
          });
        }
        return { ok: false, retryable };
      }
      const json = (await res.json()) as Partial<DaemonFollowListResponse>;
      if (!json || typeof json.follows !== "object" || json.follows === null || Array.isArray(json.follows)) {
        if (!stopping) {
          log.warn("follow snapshot fetch failed", {
            ...(botId ? { botId } : {}),
            reason: "invalid_payload",
            retryable: false,
          });
        }
        return { ok: false, retryable: false };
      }
      return { ok: true, follows: json.follows };
    } catch (err) {
      if (!stopping) {
        log.warn("follow snapshot fetch failed", {
          ...(botId ? { botId } : {}),
          err: err instanceof Error ? err.message : String(err),
          retryable: true,
        });
      }
      return { ok: false, retryable: !stopping };
    }
  }

  async function restoreLocalWork(): Promise<void> {
    const myRestoreEpoch = ++restoreEpoch;
    cancelFollowHydrationRetry();
    const startLocalEpochs = new Map(localMessageEpochs);
    const startWakeEpochs = new Map(serverWakeEpochs);
    const followStartMutationGen = followMutationGeneration;
    const [warmed, resync, followResult] = await Promise.all([
      coldStartWarmup(),
      resyncPendingWakes(),
      fetchBotFollowsHttp(),
    ]);
    if (!warmed || stopping || myRestoreEpoch !== restoreEpoch) return;
    if (followResult.ok) {
      if (followMutationGeneration === followStartMutationGen) {
        applyFollowSnapshot(followResult.follows);
      } else {
        scheduleFollowHydrationRetry(myRestoreEpoch, 0);
      }
    } else if (followResult.retryable) {
      scheduleFollowHydrationRetry(myRestoreEpoch, 0);
    }
    const recovered = new Set<string>();
    for (const record of [...interruptedTurns]) {
      if (stopping || myRestoreEpoch !== restoreEpoch) return;
      const age = Date.now() - record.interruptedAt;
      if (age < 0 || age >= RECOVERY_TTL_MS || !botsById.has(record.agentId) || manager.snapshot().agents[record.agentId]) {
        clearInterruptedTurn(record.agentId);
        continue;
      }
      try {
        const delivered = await deliverLocalMessage(
          record.agentId,
          interruptedTurnMessage(record.agentId, "daemon_restart", record.interruptedAt),
          "interrupted_turn",
        );
        if (delivered) recovered.add(record.agentId);
      }
      catch (error) { log.warn("interrupted turn recovery failed", { agentId: record.agentId, error: String(error) }); }
    }
    const markedNow = Date.now();
    for (const agentId of new Set(resync.markedBotIds)) {
      if (stopping || myRestoreEpoch !== restoreEpoch) return;
      if (recovered.has(agentId) || !botsById.has(agentId)) continue;
      if ((localMessageEpochs.get(agentId) ?? 0) !== (startLocalEpochs.get(agentId) ?? 0)) continue;
      if ((serverWakeEpochs.get(agentId) ?? 0) !== (startWakeEpochs.get(agentId) ?? 0)) continue;
      if (isAgentBusy(manager.snapshot().agents[agentId])) continue;
      try {
        await deliverLocalMessage(agentId, markedReconnectMessage(agentId, markedNow), "marked_reconnect");
      } catch (error) {
        log.warn("marked reconnect recovery failed", { agentId, error: String(error) });
      }
    }
  }

  /**
   * Ask the server to re-check each of this machine's bots for unread work
   * and re-wake any that have some. Recovers a message that arrived while
   * this daemon was offline: the wake-queue consumer acks (never retries) a
   * `attempted_nowhere` outcome, so without this call that wake is gone for
   * good once the daemon reconnects. The daemon drives WHEN this runs; the
   * server alone decides WHAT an `agent:wake` looks like (same
   * `dispatchOneUnreadWake` rebuild the queue consumer uses) — this call
   * carries no addressing/config, just "check now". Also returns
   * `markedBotIds` for bots that still hold visible un-cleared marks so the
   * daemon can wake non-busy ones locally. Best-effort: logged, never
   * thrown, never blocks the rest of connect.
   */
  async function resyncPendingWakes(): Promise<{ attempted: number; markedBotIds: string[] }> {
    try {
      const res = await fetch(`${opts.serverUrl}/api/community/daemon/resync-wakes`, {
        method: "POST",
        headers: { authorization: `Bearer ${opts.machineKey}` },
        signal: AbortSignal.any([stopAbort.signal, AbortSignal.timeout(10_000)]),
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
      const res = await fetch(`${opts.serverUrl}/api/community/daemon/resync-diagnostics`, {
        method: "POST",
        headers: { authorization: `Bearer ${opts.machineKey}` },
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

  const enrollAgent = (agentId: string): Promise<string> => {
    const existing = enrolledKeys.get(agentId);
    if (existing) return Promise.resolve(existing);
    const inFlight = inFlightEnrollments.get(agentId);
    if (inFlight) return inFlight;

    const epoch = enrollEpochs.get(agentId) ?? 0;
    // Bot-scoped cache-invalidation: if this agent isn't in `botsById` we
    // don't have authoritative confirmation the server thinks it exists;
    // proceed anyway (the server-side enroll route is the source of truth
    // and will 404 if the bot is unknown/cross-owner).
    const promise = (async () => {
      try {
        const res = await fetch(`${opts.serverUrl}/api/community/daemon/enroll-agent`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${opts.machineKey}` },
          body: JSON.stringify({ agentId }),
        });
        const text = await res.text();
        let json: { runnerKey?: string; error?: string } = {};
        if (text) {
          try {
            json = JSON.parse(text) as { runnerKey?: string; error?: string };
          } catch {
            json = {};
          }
        }
        if (!res.ok || !json.runnerKey) {
          if (res.status === 404) {
            throw new UnknownBotError(agentId);
          }
          throw new BotEnrollFailedError(
            agentId,
            new Error(json.error ?? `enroll failed (${res.status})${text ? `: ${text.slice(0, 512)}` : ""}`),
          );
        }
        if ((enrollEpochs.get(agentId) ?? 0) !== epoch) {
          throw new UnknownBotError(agentId);
        }
        enrolledKeys.set(agentId, json.runnerKey);
        broker.updateRunnerKey(agentId, json.runnerKey);
        return json.runnerKey;
      } catch (err) {
        if (err instanceof UnknownBotError || err instanceof BotEnrollFailedError) {
          log.warn("agent enroll failed", { agentId, err: err.message });
          throw err;
        }
        const wrapped = new BotEnrollFailedError(agentId, err);
        log.warn("agent enroll failed", { agentId, err: wrapped.message });
        throw wrapped;
      }
    })();

    inFlightEnrollments.set(agentId, promise);
    const clearInFlight = () => {
      if (inFlightEnrollments.get(agentId) === promise) {
        inFlightEnrollments.delete(agentId);
      }
    };
    promise.then(clearInFlight, clearInFlight);
    return promise;
  };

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
  const activityReportTails = new Map<string, Promise<void>>();
  const activityReportGenerations = new Map<string, number>();
  reportAgentActivity = (info): void => {
    if (stopping) return;
    const gen = (activityReportGenerations.get(info.agentId) ?? 0) + 1;
    activityReportGenerations.set(info.agentId, gen);
    if (info.state !== "idle") {
      void channel.reportAgentActivity(syncActivityPayload(info), { syncWakeCoordinator: false });
      return;
    }
    const prior = activityReportTails.get(info.agentId) ?? Promise.resolve();
    const next = prior
      .then(async () => {
        if (stopping || activityReportGenerations.get(info.agentId) !== gen) return;
        const payload = await activityPayload(info);
        if (stopping || activityReportGenerations.get(info.agentId) !== gen) return;
        await channel.reportAgentActivity(payload, { syncWakeCoordinator: false });
      })
      .catch(() => {
        log.warn("agent activity telemetry report failed", { agentId: info.agentId, state: info.state });
      });
    activityReportTails.set(info.agentId, next);
    void next.finally(() => {
      if (activityReportTails.get(info.agentId) === next) activityReportTails.delete(info.agentId);
    });
  };

  function restorePendingIdleResetEvents(agentId: string): void {
    for (const pending of timeline.pendingIdleResetEvents(agentId)) {
      channel.restorePendingBotAuditEvent({
        type: "bot_audit_event",
        eventId: pending.eventId,
        occurredAt: pending.occurredAt,
        agentId,
        sessionId: null,
        launchId: null,
        event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
      });
    }
  }

  // Cache-side handler for bot:* frames. Runs BEFORE AgentRouter sees them,
  // via a channel wrapper (registered below).
  function handleBotFrame(cmd: HostCommand): void {
    switch (cmd.type) {
      case "bot:added":
        botsById.set(cmd.botId, {
          name: cmd.name,
          discriminator: cmd.discriminator,
          description: cmd.description,
          ownerName: cmd.ownerName,
          ownerDiscriminator: cmd.ownerDiscriminator,
        });
        restorePendingIdleResetEvents(cmd.botId);
        log.debug("bot:added", { botId: cmd.botId, name: cmd.name });
        break;
      case "bot:updated": {
        const prev = botsById.get(cmd.botId);
        botsById.set(cmd.botId, {
          name: cmd.name,
          discriminator: cmd.discriminator,
          description: cmd.description,
          ownerName: cmd.ownerName,
          ownerDiscriminator: cmd.ownerDiscriminator,
        });
        // If a subprocess is running for this bot AND name/description changed,
        // stop it so the next wake trigger spawns a fresh subprocess with the
        // new system prompt. Rename is effective on next spawn, not mid-flight.
        const nameChanged = prev && prev.name !== cmd.name;
        const descChanged = prev && (prev.description ?? "") !== (cmd.description ?? "");
        log.debug("bot:updated", { botId: cmd.botId, name: cmd.name });
        if (nameChanged || descChanged) {
          void manager.stop(cmd.botId);
        }
        break;
      }
      case "bot:removed":
        botsById.delete(cmd.botId);
        enrolledKeys.delete(cmd.botId);
        inFlightEnrollments.delete(cmd.botId);
        enrollEpochs.set(cmd.botId, (enrollEpochs.get(cmd.botId) ?? 0) + 1);
        log.debug("bot:removed", { botId: cmd.botId });
        void manager.stop(cmd.botId);
        break;
      default:
        break;
    }
  }

  let router: AgentRouter | null = null;

  const diagnosticTrace = (() => {
    const overridePath = process.env.ALOOK_FSM_TRACE;
    if (overridePath) {
      return {
        source: null,
        onFsmTransition: (rec: ManagerTraceRecord) => {
          try {
            appendFileSync(overridePath, JSON.stringify(rec) + "\n");
          } catch {
            /* never let tracing break the daemon */
          }
        },
      };
    }
    if (!opts.fsmTraceDir) return { source: null };
    try {
      mkdirSync(opts.fsmTraceDir, { recursive: true });
    } catch {
      /* best-effort: if the dir can't be made, sink writes just no-op */
    }
    const source = createRotatingFileSink(
      `${opts.fsmTraceDir}/fsm-trace.jsonl`,
      DEFAULT_TRACE_FILE_MAX_BYTES,
    );
    const sampler = createTraceSampler((rec) => source.write(JSON.stringify(rec)));
    return {
      source,
      onFsmTransition: (rec: ManagerTraceRecord) => sampler.offer(rec),
    };
  })();

  const manager = new AgentProcessManager({
    // Wrap the caller's driverFor to short-circuit dispatch to a known-unhealthy
    // runtime. If the router flags the runtime as unhealthy we throw
    // UnknownRuntimeError with the healthy-only id list — the existing catch
    // in agentRouter.onCommand produces bot_runtime_missing + runtime_not_available
    // frames, matching the "runtime not installed" path.
    driverFor: (agentId, runtimeConfig) => {
      const requested = runtimeConfig?.runtime;
      if (requested && router && !router.isRuntimeHealthy(requested)) {
        throw new UnknownRuntimeError(requested, router.healthyRuntimeIds());
      }
      return opts.driverFor(agentId, runtimeConfig);
    },
    sessionFactory: opts.sessionFactory ?? createBuiltinDaemonSessionFactory(onRuntimeRawLine, (agentId, text) => {
      log.warn("runtime stderr", { agentId, message: scrubRuntimeErrorDiagnosticText(text).slice(0, 1_024) });
    }),
    onRuntimeSpawnFailed: (runtimeId, reason) => {
      router?.recordRuntimeSpawnFailure(runtimeId, reason);
    },
    onRuntimeSessionEstablished: (runtimeId) => {
      router?.markRuntimeHealthy(runtimeId);
    },
    baseContextFor: (agentId: string) => {
      const runnerKey = enrolledKeys.get(agentId);
      if (!runnerKey) throw new Error(`agent ${agentId} not enrolled yet — enroll before deliver`);

      const botMeta = botsById.get(agentId);
      return {
        agentId,
        workingDirectory: workdirFor(agentId),
        credentialProxy: { broker, proxyUrl: proxy.url, runnerKey, capabilities: opts.capabilities },
        agentCliPath: resolvedCliPath ?? opts.agentCliPath,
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
    onAgentSession: (info) => { tokenUsageAvailability.delete(info.agentId); void channel.reportAgentSession(info); },
    onAgentActivity: (info) => {
      if (stopping) return;
      selfSleepScheduler?.observeAgentActivity(info.agentId, info.state === "running");
      followWatchdogRef?.observeAgentActivity(info.agentId, info.state !== "idle");
      void activeRuntimeTracker.observeActivity(info.agentId, info.state, {
        backendId: managerRef?.agentBackendId(info.agentId) ?? null,
        model: managerRef?.agentCurrentModel(info.agentId) ?? null,
      });
      reportAgentActivity(info);
      channel.recordAgentActivity(info.agentId, info.state);
      if (info.state === "idle") refreshMachineQuota(managerRef?.agentBackendId(info.agentId) ?? undefined);
      // Bot typing indicator (DM-only) — install / tear down the daemon-metered
      // heartbeat off the derived FSM activity, so the pill lifecycle exactly
      // mirrors "is this bot actively working."
      //
      // `onAgentActivity` fires on every derived-activity change, so a natural
      // `idle → starting → running` sequence emits BOTH starting and running.
      // The `typingHeartbeats.has(agentId)` guard makes install idempotent —
      // subsequent starting/running transitions are no-ops instead of
      // restarting the interval + firing a duplicate immediate frame.
      if (info.state === "starting" || info.state === "running") {
        router?.markLocallyStarted(info.agentId);
        if (info.state === "running") {
          activateFollowedTypingChannels(info.agentId);
        }
        if (!typingHeartbeats.has(info.agentId)) {
          startTypingHeartbeat(info.agentId);
        }
      } else {
        emitTypingStopsAndClear(info.agentId);
      }
    },
    onTypingChannelsActivated: ({ agentId, channels }) => activateTypingChannels(agentId, channels),
    onTurnCompleted: ({ agentId, ok }) => {
      if (!stopping) {
        emitTypingStopsForUnfollowedScopes(agentId);
        followWatchdogRef?.observeTurnOutcome(agentId, ok);
      }
    },
    onTokenUsageStatus: ({ agentId, backendId, status }) => { tokenUsageAvailability.set(agentId, { backendId, status }); reportTelemetryForIdleAgent(agentId); },
    onTokenUsage: ({ agentId, backendId, usage, model, byModel, identity }) => {
      if (usageSealed) return;
      const resolvedModel = model ?? managerRef?.agentCurrentModel(agentId) ?? null;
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
    onProviderQuota: ({ agentId, backendId, quota }) => {
      if (!isProviderQuotaBackend(backendId)) return;
      recordProviderQuota(backendId, quota);
      reportTelemetryForIdleAgent(agentId);
    },

    onBotAuditEvent: (agentId, event, context) => {
      emitBotAuditEvent(agentId, event, context);
      if (event.kind === "error") {
        followWatchdogRef?.observeTurnOutcome(agentId, false);
      }
    },
    // Idle hibernation / stall-recovery stops the subprocess without a
    // server-sent agent:stop; keep AgentRouter.running aligned so the next
    // `ready` frame's `runningAgents` reflects what's actually live and the
    // server's reconciler safety net can flip stale pills to idle.
    onAgentLocallyStopped: (info) => router?.markLocallyStopped(info.agentId),
    onRuntimeRawLine,
    // FSM transition trace → file. One JSON line per reduce so a wedge that
    // logs nothing else is reconstructable from its FSM history (the "no log
    // when it breaks" fix). Two modes:
    //   - DEFAULT ON (batch E1): a bounded, size-capped/rotating sink at
    //     `<fsmTraceDir>/fsm-trace.jsonl` — so we're never blind to the last
    //     wedge without pre-setting an env, and it can't fill the disk.
    //   - `ALOOK_FSM_TRACE=<path>` OVERRIDE: unbounded single-file append at
    //     that path (deep-investigation mode; takes precedence over the
    //     default). Content is FSM metadata only (no PII) — safe to default on.
    ...(diagnosticTrace.onFsmTransition
      ? { onFsmTransition: diagnosticTrace.onFsmTransition }
      : {}),
    timeline,
    wakePromptFooter: "Use `alook inbox pull` to read your messages.",
    stampWakePromptTime: true,
    sessionSupportsBatchPreparation: opts.sessionSupportsBatchPreparation ?? !opts.sessionFactory,
    prepareUnreadDelivery: async (agentId, message, fallbackTypingChannels) => {
      const generation = channelRef?.modelSeenGeneration(agentId);
      await waitForInFlightBackgroundAcks(agentId);
      const pull = await pullAgentInboxForDelivery(agentId);
      if (!pull) {
        return {
          kind: "deliver",
          text: message.text,
          includeWakeFooter: true,
          ...(fallbackTypingChannels?.length ? { typingChannels: fallbackTypingChannels } : {}),
        };
      }
      const formatted = formatInlinedUnreadWakePrompt(pull, { fallbackText: message.text });
      if (formatted.kind === "empty") {
        return {
          kind: "skip",
          onSkipped: () => {
            if (typeof generation === "number") {
              channelRef?.releaseEmptyPullAdmission(agentId, generation);
            }
          },
        };
      }
      if (formatted.kind === "fallback") {
        return {
          kind: "deliver",
          text: formatted.text,
          includeWakeFooter: true,
          ...(fallbackTypingChannels?.length ? { typingChannels: fallbackTypingChannels } : {}),
        };
      }
      const typingChannels = resolveInlinedTypingChannels(formatted.ackCursors, fallbackTypingChannels);
      for (const cursor of formatted.ackCursors) {
        followWatchdogRef?.observeIncomingChannelMessage(agentId, cursor.channel, cursor.channelId);
      }
      return {
        kind: "deliver",
        text: formatted.text,
        includeWakeFooter: false,
        inlinedMessages: formatted.inlinedMessages,
        typingChannels,
        onAccepted: () => {
          if (typeof generation === "number") {
            ackAgentInboxInBackground(agentId, formatted.ackCursors, generation);
          }
        },
      };
    },
    logger: log.child("manager"),
  });
  managerRef = manager;
  manager.start();
  followWatchdogRef = new ChannelFollowWatchdog({
    deliver: (agentId, message) => {
      if (manager.snapshot().agents[agentId]) {
        manager.deliver(agentId, message);
        return true;
      }
      return deliverLocalMessage(agentId, message);
    },
    syncAgentFollow: async (agentId) => {
      const result = await fetchBotFollowsHttp(agentId);
      if (!result.ok) return null;
      return filterPendingAutoUnfollows(agentId, result.follows[agentId] ?? []);
    },
    onAutoUnfollow: async (agentId, entries) => {
      followMutationGeneration += 1;
      const channelIds: string[] = [];
      for (const entry of entries) {
        const channelId = entry.channelId || typingTracker.resolveChannelId(agentId, entry.channel);
        if (channelId) {
          channelIds.push(channelId);
          if (typingTracker.remove(agentId, channelId)) {
            channelRef?.reportAgentTypingStop?.({ agentId, channelId });
          }
        }
      }
      if (channelIds.length > 0) {
        await unfollowBotChannelsHttp(agentId, channelIds);
      }
    },
    ...opts.channelFollowClock,
  });

  // Periodic `daemon status` snapshot (batch E2): the daemon has no IPC, so it
  // writes a slim per-agent FSM projection to a file that the out-of-band
  // `daemon status` CLI reads. Best-effort + atomic (inside writeStatusFile).
  // Interval a bit slower than the tick — this is for human/agent diagnosis,
  // not a hot path; staleness is bounded by this interval and the reader always
  // flags the snapshot's age via `writtenAt`.
  let statusTimer: ReturnType<typeof setInterval> | null = null;
  if (opts.statusFilePath) {
    const statusPath = opts.statusFilePath;
    const writeStatus = () => {
      const nowMs = Date.now();
      writeStatusFile(statusPath, {
        writtenAt: nowMs,
        agentSummary: {
          total: botCacheReady ? botsById.size : null,
          running: manager.runningAgentCount(),
        },
        agents: manager.statusProjection(nowMs),
      });
    };
    writeStatus();
    statusTimer = setInterval(writeStatus, STATUS_WRITE_INTERVAL_MS);
    statusTimer.unref?.();
  }
  opts.onDiagnosticSources?.({
    fsmTraceSource: diagnosticTrace.source,
    statusFilePath: opts.statusFilePath,
  });

  router = new AgentRouter({
    manager,
    channel,
    runtimeReport: opts.runtimeReport,
    machineService: localServices.machine,
    supportsMachineStop: typeof opts.onStopRequested === "function",
    supportsMachineRefresh: typeof opts.handleRefresh === "function",
    hostname: opts.hostname,
    platform: opts.platform,
    arch: opts.arch,
    osRelease: opts.osRelease,
    daemonVersion: opts.daemonVersion,
    deviceFingerprint: opts.deviceFingerprint,
    timeZone: () => dailyTokenUsage.timeZone,
    providerQuotas: providerQuotaSnapshots,
    resyncActivities: () => {
      if (stopping) return Promise.resolve([]);
      return trackTelemetry((async () => {
        const results = await Promise.allSettled(
          manager.liveAgentActivities().map((info) => activityPayload(info)),
        );
        const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
        if (failed) throw failed.reason;
        const activities = results.map((result) => (result as PromiseFulfilledResult<HostAgentActivity>).value);
        // Telemetry enrichment can await local I/O.
        // Do not let an activity snapshot captured at connect overwrite a newer
        // live state transition that was sent while that work was in flight.
        return stopping ? [] : activities.filter(
          (activity) => manager.agentActivity(activity.agentId) === activity.state,
        );
      })());
    },
    logger: log.child("router"),
    appendRecentContext,
    // onBeforeAgent gate — reject unknown bots BEFORE enroll to keep the
    // failure code stable (`bot_unknown` vs `bot_enroll_failed`).
    onBeforeAgent: async (agentId) => {
      if (!botsById.has(agentId)) {
        // Try one deferred warmup pass — the ceiling-exhaustion case parks
        // the daemon with an empty cache; the first real frame should retry
        // the fetch once before erroring out.
        try {
          const bots = await listMyBotsHttp();
          replaceBotCache(bots);
        } catch {

        }
      }
      if (!botsById.has(agentId)) {
        throw new UnknownBotError(agentId);
      }
      await enrollAgent(agentId);
    },
  });
  requestReadyQuotaResend = (quotas) => {
    if (stopping) return;
    if (router) channel.sendReady?.({ ...router.buildReady(), ...(quotas ? { providerQuotas: quotas } : {}) });
  };

  let imCommandGeneration = 0;
  // Machine lifecycle commands are claimed before diagnostics, bot observers,
  // and AgentRouter; updates never enter agent lifecycle routing.
  channel.onCommand((command) => {
    if (command.type !== "im:qr_start" && command.type !== "im:config_sync") return;
    imCommandGeneration += 1;
    void imConnectorManager.handleCommand(command).catch(() => {
      log.warn("im command failed", { type: command.type });
    });
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "pii:manage") return;
    void (async () => {
      try {
        const bots = await listMyBotsHttp(true);
        const bound = bots.some((bot) => bot.id === command.botId);
        channel.reportPiiResult({ type: "pii_result", botId: command.botId, requestId: command.requestId,
          result: bound ? await localPiiStore.manage(command.botId, command.operation) : { status: "error", code: "PII_BOT_NOT_FOUND" } });
      } catch {
        channel.reportPiiResult({ type: "pii_result", botId: command.botId, requestId: command.requestId, result: { status: "error", code: "PII_UNAVAILABLE" } });
      }
    })();
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "machine:refresh") return;
    void opts.handleRefresh?.().catch(() => { log.warn("machine refresh failed"); });
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand(createSelfUpdateCommandListener(opts.handleSelfUpdate));
  channel.onCommand(createMachineStopCommandListener(opts.onStopRequested));
  // Diagnostics likewise claims its machine-level command before bot/router.
  channel.onCommand(createDiagnosticsCommandListener({
    handleDiagnosticCommand: opts.handleDiagnosticCommand,
    reportDiagnosticFailure: opts.reportDiagnosticFailure,
  }));
  // Local reminder bookkeeping observes real desired-watermark advances even
  // when an active agent coalesces the wake before AgentRouter. Replayed/old
  // wakes do not create a second observation or enter agent routing.
  channel.onWakeDesiredAdvance((cmd) => {
    serverWakeEpochs.set(cmd.agentId, (serverWakeEpochs.get(cmd.agentId) ?? 0) + 1);
    selfSleepScheduler?.observeMessage();
    followWatchdogRef?.observeIncomingChannelMessage(cmd.agentId, cmd.unreadNotice.channel);
  });
  channel.onCommand((cmd) => {
    if (
      cmd.type === "agent:wake"
      || cmd.type === "agent:event"
      || cmd.type === "agent:reset"
      || cmd.type === "agent:model_switch"
    ) {
      serverWakeEpochs.set(cmd.agentId, (serverWakeEpochs.get(cmd.agentId) ?? 0) + 1);
      return;
    }
    if (cmd.type !== "agent:stop" && cmd.type !== "bot:removed") return;
    const agentId = cmd.type === "agent:stop" ? cmd.agentId : cmd.botId;
    localMessageEpochs.set(agentId, (localMessageEpochs.get(agentId) ?? 0) + 1);
    try { clearInterruptedTurn(agentId); }
    catch { interruptedTurns = interruptedTurns.filter(record => record.agentId !== agentId); log.warn("interrupted turn cancellation persistence failed"); }
    followWatchdogRef?.clearAgent(agentId);
  });
  channel.onCommand((cmd) => {
    handleBotFrame(cmd);
  });

  const syncImTriggers = async (): Promise<void> => {
    if (stopping) return;
    const startGeneration = imCommandGeneration;
    try {
      const res = await fetch(`${opts.serverUrl}/api/community/daemon/im-triggers`, {
        method: "GET",
        headers: { authorization: `Bearer ${opts.machineKey}` },
        signal: stopAbort.signal,
      });
      if (!res.ok || stopping) {
        if (!stopping) {
          log.warn("im trigger sync returned non-ok status", { status: res.status });
        }
        return;
      }
      const data = (await res.json()) as { triggers?: DaemonImTriggerConfig[] };
      if (!stopping && Array.isArray(data.triggers)) {
        // Never let a stale in-flight GET /im-triggers wipe an adapter added by a
        // newer im:config_sync / im:qr_start that arrived while the fetch was pending.
        if (imCommandGeneration !== startGeneration) return;
        imConnectorManager.syncTriggers(data.triggers);
      }
    } catch (error) {
      if (!stopping) {
        log.warn("im trigger sync failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  channel.onOpen(() => {
    if (stopping) return;
    void restoreLocalWork().catch(error => log.warn("local work restore failed", { error: String(error) }));
    void resyncPendingDiagnostics();
    void syncImTriggers();
    refreshMachineQuotas();
  });

  const refreshMachineQuotas = (): void => {
    if (stopping) return;
    for (const runtime of opts.runtimeReport) {
      if (runtime.status === "healthy") refreshMachineQuota(runtime.id);
    }
  };
  const quotaRefreshTimer = setInterval(refreshMachineQuotas, 300_000);
  quotaRefreshTimer.unref?.();

  channel.connect();
  await router!.start();
  selfSleepScheduler?.start();

  return {
    isOpen: () => !stopping && channel.status === "open",
    // `channel.connect()` already ran above, so a caller registering here is
    // racing the first open: if the socket won that race the hook would never
    // fire at all. Fire it once immediately in that case (on a microtask, so
    // registration itself stays side-effect-free for the caller) and still
    // register it for every subsequent reconnect.
    onOpen: (hook: () => void) => {
      channel.onOpen(hook);
      if (channel.status === "open") queueMicrotask(hook);
    },
    proxyUrl: proxy.url,
    stop: () => {
      if (stopPromise) return stopPromise;
      stopping = true;
      stopAbort.abort();
      clearInterval(quotaRefreshTimer);
      const failures: unknown[] = [];
      try {
        const saved = new Map(interruptedTurns.map(record => [record.agentId, record]));
        for (const agent of manager.interruptedTurns()) {
          saved.set(agent.agentId, {
            agentId: agent.agentId, sessionId: agent.sessionId, interruptedAt: Date.now(),
          });
        }
        interruptedTurns = [...saved.values()];
        persistInterruptedTurns();
      } catch (error) { failures.push(error); }
      stopPromise = Promise.resolve().then(async () => {
        try {
          try { await activeRuntimeTracker.flushAll(); } catch (error) { failures.push(error); }
          try { imConnectorManager.stopAll(); } catch (error) { failures.push(error); }
          try { await localPiiStore.close(); } catch (error) { failures.push(error); }
          try { await localBridge?.close(); } catch (error) { failures.push(error); }
          try { await proxy.close(); } catch (error) { failures.push(error); }
          try { await manager.stopAll(); } catch (error) { failures.push(error); }
        } finally {
          // stopAll joins factories, closed results and the unique consumers.
          // No accepted source can append usage after this sealing point.
          usageSealed = true;
          await Promise.allSettled([...telemetryTasks, ...activityReportTails.values()]);
        }
        if (failures.length) throw new AggregateError(failures, "Daemon shutdown did not complete cleanly");
      });
      manager.beginShutdown();
      selfSleepScheduler?.stop();
      cancelFollowHydrationRetry();
      cancelAllAutoUnfollowRetries();
      followWatchdogRef?.stop();

      for (const agentId of [...typingHeartbeats.keys()]) {
        try { emitTypingStopsAndClear(agentId); } catch (error) { failures.push(error); }
      }
      if (statusTimer) clearInterval(statusTimer);
      try { channel.close(); } catch (error) { failures.push(error); }
      return stopPromise;
    },
  };
}
