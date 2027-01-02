import { join } from "node:path";
import { createBuiltinAgentDriverSdk, type QuotaReadOptions } from "@alook/agent-driver/host";
import type { BuiltinBackendId, ProviderQuotaObservation } from "@alook/agent-driver";
import type { ResolveAccountEnvFn } from "../accounts/account-store.js";
import {
  formatHandle,
  makeRuntimeConfig,
  resolveModelConfig,
  type BotMemoryUpdatePayload,
  type DiagnosticCollectCommand,
  type MachineUpdateRuntimeCommand,
  type MachineUpdateStatusFrame,
  type RuntimeInstallMethod,
  type RuntimeUpdateCapability,
} from "@alook/shared";
import type { AgentBackend } from "../drivers/index.js";
import { syncWorkspaceGuides } from "../drivers/workspace-guides.js";
import type { Logger } from "../logger.js";
import { createDaemonAgentDriverHost } from "../manager/agent-driver-host.js";
import type { AgentProcessManager, SessionFactory } from "../manager/index.js";
import { isActivelyWorking, type AgentMsg, type AgentState } from "../manager/manager-policy.js";
import { runtimeModelName, toAgentBackendSelection, type RuntimeConfig } from "../runtime-config.js";
import type { RotatingFileSink } from "../util/rotating-file-sink.js";
import type { AuthRejectedInfo } from "../server/ws-control-channel.js";
import type { DaemonInstallSource } from "../cli/daemon-install-source.js";
import type { ChannelFollowWatchdogOptions } from "./channel-follow-watchdog.js";
import type { DaemonSelfSleepClock } from "./daemon-self-sleep.js";
import type { DiagnosticFailureReport } from "./diagnostics-command.js";
import type { RunningLivenessReminderOptions } from "./running-liveness-reminder.js";
import type { ReplyDelayReminderOptions } from "./reply-delay-reminder.js";
import type { MemoryReminderOptions } from "../memory/size-reminder.js";
import type { RuntimeReprobeOptions, RuntimeSelfHealOptions } from "./runtime-self-heal.js";
import type { OwnerAuthEnvelope } from "@alook/shared/owner-auth";
import type { OwnerTrustStore } from "../auth/owner-trust-store.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { AutoUpdateBusyReason } from "./auto-update-scheduler.js";

export type DaemonBot = {
  id: string;
  name: string;
  discriminator: string;
  description?: string;
  ownerName?: string;
  ownerDiscriminator?: string;
  runtime?: string;
  modelName?: string | null;
  reasoningEffort?: string | null;
  runtimeConfigRevision?: number;
  isActive?: boolean;
  seedMemoryMd?: string;
  profileOwnerAuth?: OwnerAuthEnvelope;
};

type DaemonBotAuditEvent =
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
  | { kind: "memory_updated"; payload: BotMemoryUpdatePayload }
  | {
      kind: "error";
      payload: {
        scope: "spawn" | "runtime" | "exit" | "handshake_timeout" | "model_switch" | "reset";
        code: string;
        message: string;
        model: string | null;
      };
    };

export type BotAuditContext = {
  sessionId?: string | null;
  launchId?: string | null;
  eventId?: string;
  occurredAt?: string;
};

export type EmitBotAuditEventFn = (
  agentId: string,
  event: DaemonBotAuditEvent,
  context?: BotAuditContext,
) => void;

export type DaemonWebSocketFactory = (url: string, headers: Record<string, string>) => unknown;

export interface CreateDaemonOptions {
  /** Machine id for this daemon; enables `<5ms` self-machine local proxy routes when set. */
  machineId?: string;
  /** Optional owner user id exposed on the local bridge health endpoint for multi-account guard. */
  ownerUserId?: string;
  /** Optional in-memory Desktop native rebind secret (never persisted or exposed to bot children). */
  nativeRebindSecret?: string;
  /** Optional injected OwnerTrustStore (defaults to `<daemonDir>/<machineId>.owner-trust.json`). */
  ownerTrustStore?: OwnerTrustStore;
  daemonDir?: string;
  /** Shared daemon data root (`~/.alook/daemon`) used for the OS-private local IPC bridge. */
  daemonDataDir?: string;
  /** Explicit override for the local IPC bridge path (primarily for tests). */
  localBridgePath?: string;
  /** Long-lived credential (`cmk_...`) minted by /activate. */
  machineKey: string;
  /** Server HTTP base, e.g. http://127.0.0.1:4517 (enroll + data plane upstream). */
  serverUrl: string;
  /** Optional native analytics HTTP base; empty string disables pre-WS/fallback native HTTPS. */
  analyticsServerUrl?: string;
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
    installMethod?: RuntimeInstallMethod;
    updateCapability?: RuntimeUpdateCapability;
  }>;
  /**
   * Per-agent runtime driver. `runtimeConfig` (server-pushed on
   * `agent:wake`) is passed so callers can dispatch on the actual runtime
   * the agent asked for; tests may omit it and hand back a stub driver.
   */
  driverFor: (agentId: string, runtimeConfig?: RuntimeConfig) => AgentBackend;
  /** Optional model-discovery override for local machine service & warmup (primarily for tests). */
  discoverModels?: (runtimeId: string) => ReturnType<AgentBackend["discoverModels"]>;
  /** Proactively warm model catalogs for healthy explicit-model runtimes after connect. */
  warmExplicitModels?: boolean;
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
  /** Override the non-idle `agent_activity` self-heal interval (primarily for tests; default 30_000ms). */
  activityReassertMs?: number;
  /** Override local clone idle hibernation timeout (primarily for tests; default 15m). */
  cloneIdleTimeoutMs?: number;
  /** Override local clone soft-delete TTL before hard-delete GC (primarily for tests; default 72h). */
  cloneSoftDeleteTtlMs?: number;
  /** Override periodic soft-delete hard-delete GC sweep interval (primarily for tests; default 30m). */
  cloneSoftDeleteGcIntervalMs?: number;
  /** Called when the server rejects our machine key (fatal — no reconnect). */
  onAuthRejected?: (info?: AuthRejectedInfo) => void;
  /** Optional machine metadata surfaced in the ready frame. */
  hostname?: string;
  platform?: string;
  arch?: string;
  osRelease?: string;
  daemonVersion?: string;
  deviceFingerprint?: string;
  installSource?: DaemonInstallSource;
  /** Physical-host fingerprint for blocking same-host remote computer tunnels (tests may override). */
  hostFingerprint?: string;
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
  handleRuntimeUpdate?: (command: MachineUpdateRuntimeCommand) => void | Promise<void>;
  onStopRequested?: () => void;
  /** Fixed-code failure callback used when diagnostics is not available. */
  reportDiagnosticFailure?: (failure: DiagnosticFailureReport) => void | Promise<void>;
  /** Injectable daemon-local channel follow clock; tests only, defaults to Node timers. */
  channelFollowClock?: Pick<ChannelFollowWatchdogOptions, "now" | "setTimer" | "clearTimer" | "scheduleMs" | "maxConsecutiveErrors">;
  /** Injectable running liveness reminder clock; tests only, defaults to Node timers. */
  runningLivenessClock?: Pick<RunningLivenessReminderOptions, "now" | "setTimer" | "clearTimer" | "intervalMs" | "maxConsecutiveErrors">;
  /** Injectable reply-delay reminder clock; tests only, defaults to Node timers. */
  replyDelayReminderClock?: Pick<ReplyDelayReminderOptions, "now" | "setTimer" | "clearTimer" | "delayMs">;
  /** Injectable memory reminder thresholds; tests only. */
  memorySizeReminderClock?: Pick<
    MemoryReminderOptions,
    "thresholdBytes" | "maxConsecutiveNoProgress" | "startTokens" | "stepTokens"
  >;
  /** Override managed multi-account storage root (defaults to `<alookHome>/accounts`). */
  accountsDir?: string;
  /** Override host home directory for account/default-slot resolution (tests only; defaults to os.homedir()). */
  hostHomeDir?: string;
  /** Override follow-hydration retry backoff delays (ms) when startup/reconnect hydration fails transiently; tests only. */
  followHydrationRetryDelaysMs?: readonly number[];
  providerQuotaReader?: (backend: BuiltinBackendId, options?: QuotaReadOptions) => Promise<ProviderQuotaObservation | null>;
  /** Injectable OS proxy detector for background quota probes; tests only, defaults to system detector. */
  detectSystemProxy?: () => Promise<Record<string, string>>;
  /** Called after one continuous 7-day window with no new message and no working agent. */
  onSelfSleep?: () => void;
  /** Injectable self-sleep clock; tests only, defaults to Node timers. */
  selfSleepClock?: DaemonSelfSleepClock;
  /** Injectable control-channel & recovery clock; tests only, defaults to Date.now. */
  clockNow?: () => number;
  /** Injectable runtime self-heal overrides; tests only. */
  runtimeSelfHeal?: Pick<RuntimeSelfHealOptions, "refreshPath" | "probeRuntime" | "cooldownMs" | "now">;
  /** Injectable runtime reprobe overrides; tests only. */
  runtimeReprobe?: Pick<
    RuntimeReprobeOptions,
    "refreshLivePath" | "refreshShellProfile" | "detectAllRuntimes" | "platform"
  >;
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
  reportMachineUpdateStatus(frame: MachineUpdateStatusFrame): boolean;
  getAutoUpdateBusyReason(): Exclude<AutoUpdateBusyReason, "busy_manual_update"> | null;
  recordOpTelemetry(event: DaemonOpEvent): void;
  flushOpTelemetry(): void;
  onOperationalActivity(listener: () => void): () => void;
  proxyUrl: string;
  installSource: DaemonInstallSource;
  localBridge?: {
    endpoint: string;
    protocolVersion: 1;
    ownerUserId: string | null;
    installSource: DaemonInstallSource;
  } | null;
  stop(): Promise<void>;
}

export function resolveDaemonAccountStoreOptions(
  opts: Pick<CreateDaemonOptions, "accountsDir" | "hostHomeDir" | "workingDirectoryBase" | "daemonDir">,
): { accountsDir?: string; hostHomeDir?: string } {
  const isolatedRoot = !opts.accountsDir && opts.workingDirectoryBase
    ? (opts.daemonDir ?? opts.workingDirectoryBase)
    : undefined;
  const accountsDir = opts.accountsDir ?? (isolatedRoot ? join(isolatedRoot, "accounts") : undefined);
  const hostHomeDir = opts.hostHomeDir ?? (isolatedRoot ? join(isolatedRoot, ".host-home") : undefined);
  return {
    ...(accountsDir ? { accountsDir } : {}),
    ...(hostHomeDir ? { hostHomeDir } : {}),
  };
}

export function isAgentBusy(agent: AgentState | undefined): boolean {
  return agent !== undefined && (
    agent.status === "starting"
    || agent.status === "stopping"
    || agent.resetting
    || isActivelyWorking(agent)
    || (agent.status === "running" && agent.sessionActivity !== undefined && agent.sessionActivity.status !== "idle")
  );
}

export function buildBotRuntimeConfig(bot: Omit<DaemonBot, "id"> & { runtime: string }): RuntimeConfig {
  return makeRuntimeConfig({
    runtime: bot.runtime,
    model: resolveModelConfig(bot.modelName ?? null),
    reasoningEffort: bot.reasoningEffort ?? undefined,
    runtimeConfigRevision: bot.runtimeConfigRevision,
    agentName: bot.name,
    agentHandle: `@${formatHandle(bot.name, bot.discriminator)}`,
  });
}

export function shouldKeepExistingRuntimeConfig(
  existingConfig: RuntimeConfig | null | undefined,
  nextConfig: RuntimeConfig,
): boolean {
  if (!existingConfig) return false;
  const existingRev = existingConfig.runtimeConfigRevision ?? 0;
  const nextRev = nextConfig.runtimeConfigRevision ?? 0;
  if (existingRev > nextRev) return true;
  if (existingRev < nextRev) return false;
  return (
    existingConfig.runtime === nextConfig.runtime
    && runtimeModelName(existingConfig) === runtimeModelName(nextConfig)
    && (existingConfig.reasoningEffort ?? null) === (nextConfig.reasoningEffort ?? null)
  );
}

export function hasLiveOrStartingSession(
  manager: Pick<AgentProcessManager, "hasLiveSession" | "snapshot"> | null | undefined,
  agentId: string,
): boolean {
  return Boolean(
    manager && (manager.hasLiveSession(agentId) || manager.snapshot().agents[agentId]?.status === "starting"),
  );
}

export function deliverToRegisteredAgent(
  manager: Pick<AgentProcessManager, "deliver" | "snapshot">,
  agentId: string,
  message: AgentMsg,
): boolean {
  return (
    manager.deliver(agentId, message)
    || Boolean(manager.snapshot().agents[agentId]?.inbox.some((m) => m.id === message.id))
  );
}

export function registerInactiveBotForDelivery(
  manager: Pick<
    AgentProcessManager,
    "hasLiveSession" | "snapshot" | "agentRuntimeConfig" | "forgetAgent" | "register"
  >,
  botId: string,
  bot: Omit<DaemonBot, "id">,
  launchId: string,
  missingRuntimeError: string,
): boolean {
  if (hasLiveOrStartingSession(manager, botId)) return false;
  const existingConfig = manager.agentRuntimeConfig?.(botId);
  if (!bot.runtime) {
    if (!existingConfig) throw new Error(missingRuntimeError);
    manager.register(botId, { launchId });
    return true;
  }
  const nextConfig = buildBotRuntimeConfig({ ...bot, runtime: bot.runtime });
  const existing = manager.snapshot().agents[botId];
  const keepExistingConfig = shouldKeepExistingRuntimeConfig(existingConfig, nextConfig);
  const hasManagerState = Boolean(existing || existingConfig);
  const cleared = !keepExistingConfig && hasManagerState
    ? (manager.forgetAgent?.(botId) ?? false)
    : true;
  const hasHigherRevision =
    (nextConfig.runtimeConfigRevision ?? 0) > (existingConfig?.runtimeConfigRevision ?? 0);
  const passRuntimeConfig =
    !keepExistingConfig && (!existingConfig || cleared || hasHigherRevision);
  manager.register(botId, {
    ...(passRuntimeConfig ? { runtimeConfig: nextConfig } : {}),
    launchId,
  });
  return true;
}

export function createBuiltinDaemonSessionFactory(
  onRuntimeRawLine?: (agentId: string, line: string) => void,
  onRuntimeStderr?: (agentId: string, text: string) => void,
  resolveAccountEnv?: ResolveAccountEnvFn,
): SessionFactory {
  return async ({ agentId, ctx, runtimeConfig, prepareDeliveryBatch }) => {
    if (!ctx.credentialProxy?.preMintedVoucher?.clone) {
      syncWorkspaceGuides(ctx.workingDirectory);
    }
    const selected = toAgentBackendSelection(runtimeConfig);
    const launchCtx = resolveAccountEnv && !ctx.resolveAccountEnv
      ? { ...ctx, resolveAccountEnv }
      : ctx;
    const sdk = createBuiltinAgentDriverSdk({
      host: createDaemonAgentDriverHost(
        launchCtx,
        onRuntimeRawLine?.bind(null, agentId),
        onRuntimeStderr?.bind(null, agentId),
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
