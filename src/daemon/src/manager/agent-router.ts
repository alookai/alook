import { MEMORY_COMMIT_LOG_PREPARATION, MEMORY_REVIEW_STEPS } from "./memory-review-prompt.js";

import type { HostCommand, HostControlChannel, HostReady, HostReadyRuntime, UnreadNotice, AgentSessionReport, SessionErrorFrame, AgentId, HostAgentActivity } from "../server/contract.js";
import {
  EMAIL_CONNECTOR_CAPABILITY,
  EMAIL_OAUTH_CAPABILITY,
  IM_CONNECTOR_CAPABILITY,
  LOCAL_TRIGGERS_CAPABILITY,
  MACHINE_ACCOUNTS_CAPABILITY,
  MACHINE_ACCOUNTS_REACTIVE_CAPABILITY,
  MACHINE_REFRESH_CAPABILITY,
  PII_CAPABILITY,
  REMOTE_COMPUTER_CAPABILITY,
  requiresExplicitModel,
  type ProviderQuotaSnapshot,
} from "@alook/shared";
import {
  OWNER_MSG_SIG_CAPABILITY,
  OWNER_SIG_VERIFY_CAPABILITY,
} from "@alook/shared/owner-auth";
import {
  CONTROL_HEARTBEAT_CAPABILITY,
  isImmediateUnreadNotice,
  MACHINE_STOP_CAPABILITY,
  RUNTIME_MODEL_DISCOVERY_CAPABILITY,
  RUNTIME_UPDATE_CAPABILITY,
  sanitizeTaskAutoUnblocked,
} from "../server/contract.js";
import { getDriver, type AgentBackend } from "../drivers/index.js";
import type { BotWriteFence, BotWriteFenceStatus, BotWriteFenceToken } from "../daemon/daemon-bot-sync.js";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import { tagServerText } from "../auth/owner-message-trust.js";
import { LocalMachineService } from "../daemon/local-machine-service.js";
import type { AgentProcessManager } from "./manager-runtime.js";
import { sanitizeRemoteRuntimeConfig } from "../runtime-config.js";
import { createLogger, type Logger } from "../logger.js";

const DEFINITIVE_EXECUTABLE_FAILURES = new Set(["ENOENT", "EACCES", "ENOEXEC", "EPERM"]);

/**
 * Thrown by a `driverFor` implementation when the server asked for a runtime
 * that isn't available on this host. Caught by `AgentRouter` and forwarded
 * to the server as a `session.error{code:"runtime_not_available"}` frame so
 * the web-side machine card can surface the mismatch inline.
 */
/**
 * Thrown by onBeforeAgent when a command names a bot the daemon has never
 * heard of (post-warmup or after bot:removed evicted the cache entry).
 * Surfaces as `bot_unknown` in the ack frame.
 */
export class UnknownBotError extends Error {
  constructor(public readonly botId: string) {
    super(`Bot not in this daemon's cache: ${botId}`);
    this.name = "UnknownBotError";
  }
}

/**
 * Thrown by onBeforeAgent when the daemon's `enrollAgent` HTTP call fails
 * (server 5xx, network error, etc.).
 */
export class BotEnrollFailedError extends Error {
  constructor(public readonly botId: string, cause: unknown) {
    super(
      `Failed to enroll bot ${botId}: ${cause instanceof Error ? cause.message : String(cause)}`
    );
    this.name = "BotEnrollFailedError";
  }
}

function classifyErrorCode(err: unknown): string {
  if (err instanceof UnknownBotError) return "bot_unknown";
  if (err instanceof BotEnrollFailedError) return "bot_enroll_failed";
  if (err instanceof UnknownRuntimeError) return "bot_runtime_missing";
  return "internal_error";
}

export class UnknownRuntimeError extends Error {
  constructor(public readonly requested: string | undefined, public readonly available: string[]) {
    super(
      `Runtime not available on this host: ${requested ?? "<unspecified>"} — installed: ${available.join(", ") || "(none)"}`
    );
    this.name = "UnknownRuntimeError";
  }
}

export interface AgentCommandErrorReport {
  agentId: AgentId;
  launchId: string;
  err: unknown;
  includeWakeAckOnRuntimeError?: boolean;
}

export async function reportAgentCommandError(
  channel: Pick<HostControlChannel, "reportWakeAck" | "reportSessionError"> | null | undefined,
  report: AgentCommandErrorReport,
): Promise<string> {
  if (report.err instanceof UnknownRuntimeError) {
    const frame: SessionErrorFrame = {
      type: "session.error",
      code: "runtime_not_available",
      agentId: report.agentId,
      launchId: report.launchId,
      payload: { requested: report.err.requested ?? null, available: report.err.available },
    };
    await channel?.reportSessionError?.(frame);
    if (!report.includeWakeAckOnRuntimeError) return "runtime_not_available";
    await channel?.reportWakeAck?.({
      agentId: report.agentId,
      launchId: report.launchId,
      status: "error",
      error: { code: "bot_runtime_missing", message: report.err.message },
    });
    return "bot_runtime_missing";
  }
  const code = classifyErrorCode(report.err);
  await channel?.reportWakeAck?.({
    agentId: report.agentId,
    launchId: report.launchId,
    status: "error",
    error: { code, message: report.err instanceof Error ? report.err.message : String(report.err) },
  });
  return code;
}

export interface AgentRouterOpts {
  manager: AgentProcessManager;
  channel: HostControlChannel & {
    modelSeenGeneration?: (agentId: string) => number;
    isWakeLaunchActive?: (agentId: string, launchId: string) => boolean;
    markInFlightDeferred?: (agentId: string, launchId: string) => void;
    releaseInFlight?: (agentId: string, launchId?: string, retryable?: boolean) => void;
  };
  botWriteFence?: BotWriteFence;

  runtimeReport: HostReadyRuntime[];
  machineService?: LocalMachineService;
  discoverModels?: (runtimeId: string) => ReturnType<AgentBackend["discoverModels"]>;
  supportsMachineStop?: boolean;
  supportsMachineRefresh?: boolean;
  hostname?: string;
  platform?: string;
  arch?: string;
  osRelease?: string;
  daemonVersion?: string;
  deviceFingerprint?: string;
  e2eePubKey?: string;
  hostFingerprint?: string;
  ownerIngress?: Pick<DaemonGateway, "getReadySecurityFields"> & Partial<Pick<DaemonGateway, "isPinned">>;
  timeZone?: string | (() => string);
  providerQuotas?: () => ProviderQuotaSnapshot[];
  runningAgents?: () => string[];
  runningMainAgents?: () => string[];
  resyncActivities?: () => HostAgentActivity[] | Promise<HostAgentActivity[]>;
  onResyncActivitySent?: (activity: HostAgentActivity) => void;
  /**
   * Called before registering/delivering to an agent. The daemon uses this to
   * enroll the agent (fetch its runner key) so the credential proxy can swap
   * vouchers. Must complete before the agent is spawned.
   */
  onBeforeAgent?: (agentId: string, options?: { seedMemoryMd?: string }) => Promise<void>;
  /**
   * Optional on-demand self-heal reprobe invoked ONLY when a command targets a
   * runtime currently marked `!isRuntimeHealthy(runtime)`. Zero cost on the
   * healthy hot path.
   */
  ensureRuntimeHealthy?: (runtimeId: string) => Promise<boolean>;
  /**
   * Expands an `agent:event` that explicitly opts into daemon-local recent
   * context. The normal absent/false event path never calls this seam.
   */
  appendRecentContext?: (
    prompt: string,
    config: Extract<HostCommand, { type: "agent:event" }>["config"],
  ) => Promise<string>;
  canDeliverScheduledEvent?: (agentId: string, launchId: string) => boolean;
  deferWakeIfCooledDown?: (
    cmd: Extract<HostCommand, { type: "agent:wake" }>,
    options: { immediate: boolean },
  ) => boolean;
  deferAmbientWakeIfCooledDown?: (cmd: Extract<HostCommand, { type: "agent:wake" }>) => boolean;
  onAgentConfigOrReset?: (agentId: string, options?: { dropDeferred?: boolean }) => void;
  /**
   * Format the bodiless `UnreadNotice` into the prompt text the agent
   * actually sees. The default is a generic unread-message line because one
   * admission may cover more channels than the selected wake command names.
   * Deliberately does NOT include the inbox-pull instruction — that's
   * `wakePromptFooter` on `ManagerRuntimeOpts`, appended once after
   * coalescing/dedup so a burst of notices doesn't repeat it.
   */
  formatUnreadNoticeText?: (notice: UnreadNotice) => string;
  /**
   * Coalescer scheduler for on-demand ready-frame resends. Defaults to
   * `queueMicrotask` so a burst of health mutations in the same tick collapse
   * into one wire frame. Tests inject a synchronous scheduler.
   */
  scheduleReadyResend?: (fn: () => void) => void;
  stopSignal?: AbortSignal;
  warmExplicitModels?: boolean;

  logger?: Logger;
}

function defaultFormatUnreadNoticeText(): string {
  return "You have unread messages.";
}

function formatTaskAutoUnblockedNotice(notice: UnreadNotice, pinned: boolean): string | undefined {
  const safe = sanitizeTaskAutoUnblocked(notice.channel, notice.taskAutoUnblocked);
  if (!safe) return undefined;
  const state = safe.hint.remainingBlocked
    ? "still blocked on other users (blocked: true)"
    : "now running (blocked: false, blockedBy: [])";
  const text = `[System notice] Task mark auto-unblocked for ${safe.targetRef}: `
    + `the replying user was automatically removed from blockedBy; mark is ${state}. `
    + "You do not need to manually remove them from blockedBy.";
  return pinned ? tagServerText(text) : text;
}

export const REWAKE_PROMPT = `Your session was reset by your owner. Prior conversation context is gone. Read recent .commits.jsonl entries and @memory.md for durable context, then pull your inbox. Read .context_timeline only when you need to check the original exchanges. If it reports marked messages, run \`$ALOOK_CLI message mark list\` to identify outstanding work. Before continuing work, read \`@alook-memory.md\` first and review memory.md and experiences:

${MEMORY_REVIEW_STEPS}
5. ${MEMORY_COMMIT_LOG_PREPARATION}

Edit only your own memory files. This review is internal maintenance; perform it silently. Do not proactively send the owner, users, or channels progress updates, completion notices, or details about your memory state. Communicate task-relevant results, questions, and blockers normally. If nothing needs a user-facing response, send no message.

After the review and edits, run \`$ALOOK_CLI commit --file <log-file> --no-reset\` (or --stdin --no-reset) exactly once. This saves the log and keeps this session running. Do not reset again. After a successful commit, resume outstanding work and handle your inbox messages.`;

const MODEL_SWITCH_REWAKE_PROMPT =
  "You were just switched to a different model. Continue any unfinished work.";


export class AgentRouter {
  private readonly running = new Set<string>();
  private readonly pendingAgentEvents = new Map<string, Promise<void>>();
  // WakeCoordinator may deliberately re-admit the same semantic watermark
  // until its coverage is model-seen. Each admission is a new driver command.
  private nextWakeAdmissionOrdinal = 1;

  private readonly machine: LocalMachineService;

  private started = false;
  private pendingResend = false;
  private readonly explicitModelWarmupInFlight = new Set<string>();
  private readonly explicitModelWarmedVersion = new Map<string, string | null>();
  private readonly scheduleResend: (fn: () => void) => void;
  private readonly log: Logger;

  constructor(private readonly opts: AgentRouterOpts) {
    this.log = opts.logger ?? createLogger({ header: "@alook/daemon:router" });
    this.scheduleResend = opts.scheduleReadyResend ?? queueMicrotask.bind(globalThis);
    this.machine = opts.machineService ?? new LocalMachineService({
      runtimeReport: opts.runtimeReport,
      discoverModels: opts.discoverModels ?? ((runtimeId) => getDriver(runtimeId).discoverModels()),
    });
  }

  async start(): Promise<void> {
    this.opts.channel.onCommand((cmd) => this.onCommand(cmd));
    this.opts.channel.onResync?.(() => ({
      ready: this.buildReady(),
      sessions: this.opts.manager.liveSessionReports() as AgentSessionReport[],
      activities: this.opts.resyncActivities
        ? this.opts.resyncActivities()
        : this.opts.manager.liveAgentActivities(),
      onActivitySent: this.opts.onResyncActivitySent,
    }));
    await this.opts.channel.reportReady(this.buildReady());
    this.started = true;
    this.warmExplicitModelRuntimes();
  }

  buildReady(): HostReady {
    const timeZone = typeof this.opts.timeZone === "function"
      ? this.opts.timeZone()
      : this.opts.timeZone;
    const ownerSecurity = this.opts.ownerIngress?.getReadySecurityFields();
    return {
      runtimeReport: this.machine.listRuntimes(),
      capabilities: [
        ...(this.opts.supportsMachineRefresh ? [MACHINE_REFRESH_CAPABILITY] : []),
        ...(this.opts.channel.reportPiiResult ? [PII_CAPABILITY] : []),
        ...(this.opts.channel.reportLocalTriggersResult ? [LOCAL_TRIGGERS_CAPABILITY] : []),
        ...(this.opts.channel.reportAccountsResult ? [MACHINE_ACCOUNTS_CAPABILITY, MACHINE_ACCOUNTS_REACTIVE_CAPABILITY] : []),
        ...(this.opts.channel.reportImStatus ? [IM_CONNECTOR_CAPABILITY] : []),
        ...(this.opts.channel.reportEmailConnectResult ? [EMAIL_CONNECTOR_CAPABILITY, EMAIL_OAUTH_CAPABILITY] : []),
        CONTROL_HEARTBEAT_CAPABILITY,
        ...(this.opts.supportsMachineStop ? [MACHINE_STOP_CAPABILITY] : []),
        ...(this.opts.channel.reportRuntimeModels ? [RUNTIME_MODEL_DISCOVERY_CAPABILITY] : []),
        RUNTIME_UPDATE_CAPABILITY,
        REMOTE_COMPUTER_CAPABILITY,
        ...(ownerSecurity?.capabilities ?? [OWNER_SIG_VERIFY_CAPABILITY, OWNER_MSG_SIG_CAPABILITY]),
      ],
      runningAgents: this.opts.runningAgents ? this.opts.runningAgents() : [...this.running],
      ...(this.opts.runningMainAgents ? { runningMainAgents: this.opts.runningMainAgents() } : {}),
      hostname: this.opts.hostname,
      platform: this.opts.platform,
      arch: this.opts.arch,
      osRelease: this.opts.osRelease,
      daemonVersion: this.opts.daemonVersion,
      timeZone,
      ...(this.opts.deviceFingerprint ? { deviceFingerprint: this.opts.deviceFingerprint } : {}),
      ...(this.opts.e2eePubKey ? { e2eePubKey: this.opts.e2eePubKey } : {}),
      ...(this.opts.hostFingerprint ? { hostFingerprint: this.opts.hostFingerprint } : {}),
      ...(ownerSecurity?.pinnedRootKeyId ? { pinnedRootKeyId: ownerSecurity.pinnedRootKeyId } : {}),
      ...(ownerSecurity?.machineBotKeyId ? { machineBotKeyId: ownerSecurity.machineBotKeyId } : {}),
      ...(ownerSecurity?.machineBotPubKey ? { machineBotPubKey: ownerSecurity.machineBotPubKey } : {}),
      ...(ownerSecurity?.machineBotCertExpiresAt !== undefined
        ? { machineBotCertExpiresAt: ownerSecurity.machineBotCertExpiresAt }
        : {}),
      ...(this.opts.providerQuotas ? { providerQuotas: this.opts.providerQuotas() } : {}),
    };
  }

  healthyRuntimeIds(): string[] {
    return this.machine.healthyRuntimeIds();
  }

  isRuntimeHealthy(id: string): boolean {
    return this.machine.isRuntimeHealthy(id);
  }

  /**
   * Apply a pre-handshake spawn failure to host-wide runtime health only when
   * the error proves the executable is missing or cannot be executed. A
   * handshake timeout, early process exit, or unclassified start rejection is
   * scoped to that one launch: globally disabling the runtime would make
   * `driverFor` reject every later wake before another handshake could heal it.
   */
  recordRuntimeSpawnFailure(id: string, reason: string): void {
    if (!DEFINITIVE_EXECUTABLE_FAILURES.has(reason)) return;
    this.markRuntimeUnhealthy(id, reason);
  }

  /**
   * Mark a runtime explicitly unhealthy. Spawn-failure callers should use
   * `recordRuntimeSpawnFailure`, which keeps transient launch failures scoped
   * to their session. Idempotent: a call whose (status, lastError) matches the
   * existing entry is a no-op and does NOT schedule a resend. Silent no-op on
   * unknown ids — the daemon never advertised them, so we don't want to
   * synthesize a phantom entry on the wire.
   */
  markRuntimeUnhealthy(id: string, reason: string): void {
    if (requiresExplicitModel(id) && this.machine.getRuntime(id)) {
      this.explicitModelWarmedVersion.set(id, null);
    }
    if (!this.machine.markRuntimeUnhealthy(id, reason)) return;
    this.log.warn("runtime marked unhealthy", { runtimeId: id, reason });
    this.scheduleReadyFrameResend();
  }

  markRuntimeHealthy(id: string): void {
    if (!this.machine.markRuntimeHealthy(id)) return;
    this.log.info("runtime marked healthy again", { runtimeId: id });
    this.scheduleReadyFrameResend();
    if (this.started) this.warmExplicitModelRuntimes();
  }

  applyRuntimeProbe(runtime: HostReadyRuntime, options?: { forceResend?: boolean }): boolean {
    const changed = this.machine.applyRuntimeProbe(runtime);
    if (changed || options?.forceResend) {
      this.scheduleReadyFrameResend();
    }
    if (this.started) this.warmExplicitModelRuntimes();
    return changed;
  }

  applyRuntimeReport(runtimes: readonly HostReadyRuntime[], options?: { forceResend?: boolean }): boolean {
    const changed = this.machine.applyRuntimeReport(runtimes);
    if (changed || options?.forceResend) {
      this.scheduleReadyFrameResend();
    }
    if (this.started) this.warmExplicitModelRuntimes();
    return changed;
  }

  /**
   * Drop an agent from the running set because the daemon itself decided to
   * stop it — idle hibernation or stall-recovery termination — WITHOUT a
   * server-sent `agent:stop`. Keeps `runningAgents` on `ready` frames aligned
   * with what's really live, so the server's `reconcileBotActivityFromRunningAgents`
   * safety net can clear stale "still running" pills on reconnect. Idempotent
   * for unknown ids.
   */
  markLocallyStopped(agentId: string): void {
    if (!this.running.delete(agentId)) return;
    this.log.info("agent removed from running set (local stop)", { agentId });
    this.scheduleReadyFrameResend();
  }

  markLocallyStarted(agentId: string): void {
    if (this.running.has(agentId)) return;
    this.running.add(agentId);
    this.scheduleReadyFrameResend();
  }

  notifyOwnerTrustChanged(): void {
    this.scheduleReadyFrameResend();
  }

  private scheduleReadyFrameResend(): void {
    if (this.pendingResend || this.opts.stopSignal?.aborted) return;
    this.pendingResend = true;
    this.scheduleResend(() => {
      this.pendingResend = false;
      if (this.opts.stopSignal?.aborted) return;
      try {
        this.opts.channel.sendReady?.(this.buildReady());
      } catch {
        // A transport failure here must not crash the host — the next
        // reconnect's resync provider re-emits the current state.
      }
    });
  }

  private hasDiscoveredModels(runtime: HostReadyRuntime): boolean {
    return Boolean(
      runtime.reasoning
      && (runtime.reasoning.defaultModelId || runtime.reasoning.models.length > 0),
    );
  }

  private warmExplicitModelRuntimes(): void {
    if (this.opts.warmExplicitModels === false || this.opts.stopSignal?.aborted) return;
    for (const runtime of this.machine.listRuntimes()) {
      if (!requiresExplicitModel(runtime.id)) continue;
      if ((runtime.status ?? "healthy") !== "healthy") {
        this.explicitModelWarmedVersion.set(runtime.id, null);
        continue;
      }
      const versionKey = runtime.version ?? "";
      const prevVersion = this.explicitModelWarmedVersion.get(runtime.id);
      if (prevVersion === undefined && this.hasDiscoveredModels(runtime)) {
        this.explicitModelWarmedVersion.set(runtime.id, versionKey);
        continue;
      }
      if (prevVersion === versionKey) continue;
      if (this.explicitModelWarmupInFlight.has(runtime.id)) continue;
      this.explicitModelWarmupInFlight.add(runtime.id);
      this.explicitModelWarmedVersion.set(runtime.id, versionKey);
      void this.runExplicitModelWarmup(runtime.id, versionKey);
    }
  }

  private async runExplicitModelWarmup(runtimeId: string, versionKey: string): Promise<void> {
    try {
      const outcome = await this.machine.discoverRuntimeModels(runtimeId, { refresh: true });
      if (this.opts.stopSignal?.aborted) return;
      if (outcome.status === "ok" && this.hasDiscoveredModels(outcome.runtime)) {
        this.scheduleReadyFrameResend();
      }
    } catch (err) {
      this.log.debug("explicit-model warmup skipped", {
        runtimeId,
        version: versionKey,
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.explicitModelWarmupInFlight.delete(runtimeId);
      const latest = this.machine.getRuntime(runtimeId);
      if (
        latest
        && (latest.status ?? "healthy") === "healthy"
        && this.explicitModelWarmedVersion.get(runtimeId) !== (latest.version ?? "")
      ) {
        this.warmExplicitModelRuntimes();
      }
    }
  }

  private needsRuntimeSelfHeal(runtime: string | undefined): runtime is string {
    return Boolean(runtime && !this.isRuntimeHealthy(runtime) && this.opts.ensureRuntimeHealthy);
  }

  private captureCommandFence(agentId: AgentId): BotWriteFenceToken {
    if (this.opts.botWriteFence) return this.opts.botWriteFence.capture(agentId);
    const modelSeenGen = this.opts.channel.modelSeenGeneration?.(agentId);
    return { botId: agentId, lifecycleEpoch: 0, ...(modelSeenGen !== undefined ? { modelSeenGen } : {}) };
  }

  private checkCommandFence(
    fence: BotWriteFenceToken,
    opts?: { requireCached?: boolean; checkModelSeen?: boolean; requireNotStopped?: boolean },
  ): BotWriteFenceStatus {
    if (this.opts.botWriteFence) {
      return this.opts.botWriteFence.check(fence, {
        requireCached: opts?.requireCached ?? true,
        requireNotStopped: opts?.requireNotStopped,
        checkModelSeen: opts?.checkModelSeen,
      });
    }
    if (opts?.checkModelSeen && fence.modelSeenGen !== undefined) {
      const currentModelSeenGen = this.opts.channel.modelSeenGeneration?.(fence.botId);
      if (currentModelSeenGen !== undefined && currentModelSeenGen !== fence.modelSeenGen) {
        return "stopped";
      }
    }
    return "ok";
  }

  private async runRestartCommand(
    agentId: AgentId,
    launchId: string,
    opName: "agent:reset" | "agent:model_switch",
    run: () => Promise<void>,
    requestedRuntime?: string,
    capturedFence?: BotWriteFenceToken,
  ): Promise<void> {
    this.log.info(`${opName} received`, { agentId, launchId });
    const fence = capturedFence ?? this.captureCommandFence(agentId);
    const checkRestartFence = (requireCached = true): boolean => {
      const status = this.checkCommandFence(fence, {
        requireCached,
        checkModelSeen: false,
        requireNotStopped: true,
      });
      if (status === "removed") throw new UnknownBotError(agentId);
      return status === "ok";
    };
    try {
      if (capturedFence && !checkRestartFence(false)) return;
      await this.opts.onBeforeAgent?.(agentId);
      if (!checkRestartFence()) return;
      if (this.needsRuntimeSelfHeal(requestedRuntime)) {
        await this.opts.ensureRuntimeHealthy!(requestedRuntime);
        if (!checkRestartFence()) return;
      }
      await run();
      if (this.checkCommandFence(fence, { checkModelSeen: false, requireNotStopped: true }) === "ok") {
        this.running.add(agentId);
        this.scheduleReadyFrameResend();
      }
      this.log.info(`${opName} ok`, { agentId });
    } catch (err) {
      const code = await reportAgentCommandError(this.opts.channel, {
        agentId,
        launchId,
        err,
      });
      if (code === "runtime_not_available") {
        this.log.info(`${opName} error`, { agentId, "error.code": code });
      } else {
        this.log.warn(`${opName} failed`, {
          agentId,
          "error.code": code,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async deliverAgentEvent(
    cmd: Extract<HostCommand, { type: "agent:event" }>,
    fence: BotWriteFenceToken,
  ): Promise<void> {
    const isEventAlive = (requireCached = true): boolean =>
      this.checkCommandFence(fence, {
        requireCached,
        checkModelSeen: false,
        requireNotStopped: true,
      }) === "ok";
    try {
      if (!isEventAlive(false)) return;
      if (
        cmd.launchId.startsWith("schrun_")
        && this.opts.canDeliverScheduledEvent
        && !this.opts.canDeliverScheduledEvent(cmd.agentId, cmd.launchId)
      ) {
        return;
      }
      await this.opts.onBeforeAgent?.(
        cmd.agentId,
        cmd.seedMemoryMd !== undefined ? { seedMemoryMd: cmd.seedMemoryMd } : undefined,
      );
      if (!isEventAlive()) return;
      if (this.needsRuntimeSelfHeal(cmd.config?.runtime)) {
        await this.opts.ensureRuntimeHealthy!(cmd.config.runtime);
        if (!isEventAlive()) return;
      }
      const sanitizedConfig = sanitizeRemoteRuntimeConfig(cmd.config);
      const prompt = cmd.includeRecentContext && this.opts.appendRecentContext
        ? await this.opts.appendRecentContext(cmd.prompt, sanitizedConfig)
        : cmd.prompt;
      if (!isEventAlive()) return;
      this.opts.manager.register(cmd.agentId, {
        runtimeConfig: sanitizedConfig,
        launchId: cmd.launchId,
      });
      this.running.add(cmd.agentId);
      this.opts.manager.deliver(cmd.agentId, {
        id: `${cmd.agentId}:event:${cmd.launchId}`,
        text: prompt,
        ...(cmd.delivery ? { delivery: cmd.delivery } : {}),
      });
    } catch (err) {
      this.log.warn("agent:event failed", {
        agentId: cmd.agentId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private enqueueAgentEvent(
    cmd: Extract<HostCommand, { type: "agent:event" }>,
  ): Promise<void> {
    const fence = this.captureCommandFence(cmd.agentId);
    const previous = this.pendingAgentEvents.get(cmd.agentId) ?? Promise.resolve();
    const pending = previous.then(() => this.deliverAgentEvent(cmd, fence));
    this.pendingAgentEvents.set(cmd.agentId, pending);
    void pending.finally(() => {
      if (this.pendingAgentEvents.get(cmd.agentId) === pending) {
        this.pendingAgentEvents.delete(cmd.agentId);
      }
    });
    return pending;
  }

  private async onCommand(cmd: HostCommand): Promise<void> {
    switch (cmd.type) {
      case "runtime:discover_models": {
        const reply = this.opts.channel.reportRuntimeModels;
        if (!reply) return;
        const identity = { type: "runtime_models" as const, requestId: cmd.requestId, runtimeId: cmd.runtimeId };
        try {
          if (this.needsRuntimeSelfHeal(cmd.runtimeId)) {
            await this.opts.ensureRuntimeHealthy!(cmd.runtimeId);
          }
          const outcome = await this.machine.discoverRuntimeModels(cmd.runtimeId, { refresh: true });
          if (outcome.status === "not_found") {
            throw new UnknownRuntimeError(cmd.runtimeId, this.machine.listRuntimeIds());
          }
          if (outcome.status === "timeout") {
            reply.call(this.opts.channel, { ...identity, result: { status: "error", code: "model_discovery_timeout", message: "Model discovery timed out; retry the request" } });
            return;
          }
          if (outcome.status === "error") {
            reply.call(this.opts.channel, { ...identity, result: { status: "error", code: outcome.code, message: outcome.message } });
            return;
          }
          reply.call(this.opts.channel, { ...identity, result: { status: "complete", runtimeReport: outcome.runtimeReport } });
        } catch {
          reply.call(this.opts.channel, { ...identity, result: { status: "error", code: "model_discovery_failed", message: "Couldn't load models for this AI agent." } });
        }
        return;
      }
      case "agent:wake":
        this.log.info("agent:wake received", {
          agentId: cmd.agentId,
          channel: cmd.unreadNotice.channel,
          latestSeq: cmd.unreadNotice.latestSeq,
        });
        try {
          const fence = this.captureCommandFence(cmd.agentId);
          await this.pendingAgentEvents.get(cmd.agentId);
          const checkWakeFence = async (requireCached = true): Promise<boolean> => {
            const status = this.checkCommandFence(fence, {
              requireCached,
              checkModelSeen: true,
              requireNotStopped: true,
            });
            if (status === "removed") throw new UnknownBotError(cmd.agentId);
            if (status === "stopped") {
              await this.opts.channel.reportWakeAck?.({
                agentId: cmd.agentId,
                launchId: cmd.launchId,
                status: "ok",
              });
              this.opts.channel.releaseInFlight?.(cmd.agentId, cmd.launchId, false);
              return false;
            }
            if (this.opts.channel.isWakeLaunchActive?.(cmd.agentId, cmd.launchId) === false) {
              await this.opts.channel.reportWakeAck?.({
                agentId: cmd.agentId,
                launchId: cmd.launchId,
                status: "ok",
              });
              return false;
            }
            return true;
          };
          if (!(await checkWakeFence(false))) return;
          const immediate = isImmediateUnreadNotice(cmd.unreadNotice)
            || Boolean(cmd.unreadNotice.taskAutoUnblocked);
          const deferred = this.opts.deferWakeIfCooledDown
            ? this.opts.deferWakeIfCooledDown(cmd, { immediate })
            : (!immediate && Boolean(this.opts.deferAmbientWakeIfCooledDown?.(cmd)));
          if (deferred) {
            this.opts.channel.releaseInFlight?.(cmd.agentId, cmd.launchId, false);
            await this.opts.channel.reportWakeAck?.({
              agentId: cmd.agentId,
              launchId: cmd.launchId,
              status: "ok",
            });
            return;
          }
          const agentSnapshot = this.opts.manager.snapshot?.().agents?.[cmd.agentId];
          const beforeStatus = agentSnapshot?.status ?? "unregistered";
          await this.opts.onBeforeAgent?.(cmd.agentId);
          if (!(await checkWakeFence())) return;
          if (this.needsRuntimeSelfHeal(cmd.config?.runtime)) {
            await this.opts.ensureRuntimeHealthy!(cmd.config.runtime);
            if (!(await checkWakeFence())) return;
          }
          const isDoorbellReplay = cmd.launchId.startsWith("doorbell-");
          const hasSavedConfig = agentSnapshot !== undefined
            || this.opts.manager.agentRuntimeConfig?.(cmd.agentId) != null;
          this.opts.manager.register(cmd.agentId, {
            ...(isDoorbellReplay && hasSavedConfig
              ? {}
              : { runtimeConfig: sanitizeRemoteRuntimeConfig(cmd.config), sessionId: cmd.sessionId }),
            launchId: cmd.launchId,
          });
          this.running.add(cmd.agentId);
          const systemNotice = formatTaskAutoUnblockedNotice(
            cmd.unreadNotice,
            Boolean(this.opts.ownerIngress?.isPinned?.()),
          );
          const baseText = (this.opts.formatUnreadNoticeText ?? defaultFormatUnreadNoticeText)(cmd.unreadNotice);
          const text = systemNotice ? `${baseText}\n\n${systemNotice}` : baseText;
          // The manager (not this router) decides spawn vs. in-process notify
          // vs. coalesce — see managerPolicy's `onWake`.
          const producedEffect = this.opts.manager.deliver(cmd.agentId, {
            id: `${cmd.agentId}:wake:${cmd.unreadNotice.channel}:${cmd.unreadNotice.latestSeq}:admission:${this.nextWakeAdmissionOrdinal++}`,
            seq: cmd.unreadNotice.latestSeq,
            text,
            includeWakeFooter: true,
            unreadLaunchId: cmd.launchId,
            ...(systemNotice ? { systemNotice } : {}),
            ...(immediate ? {} : { delivery: "next_turn" as const }),
          });
          // Honest-ack diagnostic: a wake that produced NO executable effect was only
          // coalesced into the inbox. Coalescing is BENIGN and routine for the
          // queue-and-drain states (starting/stopping/reset-window/per-turn/next_turn) —
          // logging those is just noise on a busy-spawning agent. The
          // pathological shape is a wake landing on an ALREADY-`running` agent
          // that produces nothing: the message may be stacking behind a process
          // that will never drain it (the deaf-orphan class). So gate the
          // diagnostic on `beforeStatus === "running"` to keep the signal
          // pointed at the real fault. Surfaced as a daemon-local log line so
          // the stall stops masquerading as a healthy `status:"ok"` ack; this
          // does NOT change the wire ack status — reachability-based honesty is
          // batch D's job (it needs a liveness probe this router deliberately
          // avoids). `producedEffect` is `false` for a legacy mock manager
          // whose `deliver` returns void, so the diagnostic won't fire there.
          if (producedEffect === false && !immediate) {
            this.opts.channel.markInFlightDeferred?.(cmd.agentId, cmd.launchId);
          }
          if (producedEffect === false && beforeStatus === "running" && immediate) {
            this.log.info("agent:wake produced no effect (coalesced onto running agent)", {
              agentId: cmd.agentId,
              latestSeq: cmd.unreadNotice.latestSeq,
            });
          }
          await this.opts.channel.reportWakeAck?.({
            agentId: cmd.agentId,
            launchId: cmd.launchId,
            status: "ok",
          });
          this.log.info("agent:wake ack", { agentId: cmd.agentId, status: "ok" });
        } catch (err) {
          const code = await reportAgentCommandError(this.opts.channel, {
            agentId: cmd.agentId,
            launchId: cmd.launchId,
            err,
            includeWakeAckOnRuntimeError: true,
          });
          this.log.info("agent:wake ack", { agentId: cmd.agentId, status: "error", "error.code": code });
          return;
        }
        break;
      case "agent:event":
        this.log.info("agent:event received", {
          agentId: cmd.agentId,
          includeRecentContext: cmd.includeRecentContext === true,
        });
        await this.enqueueAgentEvent(cmd);
        break;
      case "agent:reset":
        this.opts.onAgentConfigOrReset?.(cmd.agentId, { dropDeferred: true });
        await this.runRestartCommand(cmd.agentId, cmd.launchId, "agent:reset", () =>
          this.opts.manager.resetSession(cmd.agentId, {
            runtimeConfig: sanitizeRemoteRuntimeConfig(cmd.config),
            launchId: cmd.launchId,
            rewakePrompt: REWAKE_PROMPT,
          }), cmd.config?.runtime);
        break;
      case "machine:reset_all": {
        const fences = cmd.resets.map((r) => this.captureCommandFence(r.agentId));
        for (let i = 0; i < cmd.resets.length; i += 1) {
          const r = cmd.resets[i]!;
          this.opts.onAgentConfigOrReset?.(r.agentId, { dropDeferred: true });
          await this.runRestartCommand(r.agentId, r.launchId, "agent:reset", () =>
            this.opts.manager.resetSession(r.agentId, {
              runtimeConfig: sanitizeRemoteRuntimeConfig(r.config),
              launchId: r.launchId,
              rewakePrompt: REWAKE_PROMPT,
            }), r.config?.runtime, fences[i]);
        }
        break;
      }
      case "agent:nap":
        await this.opts.channel.reportWakeAck?.({
          agentId: cmd.agentId, launchId: cmd.launchId, status: "error",
          error: { code: "command_removed", message: "nap was removed; memory reviews use local commit" },
        });
        break;
      case "agent:model_switch":
        // `switchModel` preserves the session (no forget, no barrier); onBeforeAgent
        // (enroll) still runs first via runRestartCommand — the only writer of
        // `enrolledKeys`, without which the respawn's `baseContextFor` would throw.
        await this.runRestartCommand(cmd.agentId, cmd.launchId, "agent:model_switch", () =>
          this.opts.manager.switchModel(cmd.agentId, {
            runtimeConfig: sanitizeRemoteRuntimeConfig(cmd.config),
            launchId: cmd.launchId,
            rewakePrompt: MODEL_SWITCH_REWAKE_PROMPT,
          }), cmd.config?.runtime);
        this.opts.onAgentConfigOrReset?.(cmd.agentId);
        break;
      case "agent:runtime_config_update": {
        const sanitizedConfig = sanitizeRemoteRuntimeConfig(cmd.config);
        this.log.info("agent:runtime_config_update received", {
          agentId: cmd.agentId,
          revision: sanitizedConfig.runtimeConfigRevision ?? 0,
        });
        try {
          const result = await this.opts.manager.updateRuntimeConfig(cmd.agentId, sanitizedConfig);
          if (result !== "stale" && result !== "idempotent") {
            this.opts.onAgentConfigOrReset?.(cmd.agentId);
          }
          this.log.info("agent:runtime_config_update accepted", {
            agentId: cmd.agentId,
            revision: sanitizedConfig.runtimeConfigRevision ?? 0,
            result,
          });
        } catch (err) {
          this.log.warn("agent:runtime_config_update rejected", {
            agentId: cmd.agentId,
            revision: sanitizedConfig.runtimeConfigRevision ?? 0,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
      case "agent:interrupt": {
        await this.opts.manager.interrupt(cmd.agentId);
        break;
      }
      case "agent:stop":
        this.log.info("agent:stop received", { agentId: cmd.agentId });
        try {
          this.running.delete(cmd.agentId);
          await this.opts.manager.stop(cmd.agentId);
          await this.opts.channel.reportStoppedAck?.({
            agentId: cmd.agentId,
            status: "ok",
          });
          this.log.info("agent:stop ack", { agentId: cmd.agentId, status: "ok" });
        } catch (err) {
          const code = classifyErrorCode(err);
          await this.opts.channel.reportStoppedAck?.({
            agentId: cmd.agentId,
            status: "error",
            error: {
              code,
              message: err instanceof Error ? err.message : String(err),
            },
          });
          this.log.info("agent:stop ack", { agentId: cmd.agentId, status: "error", "error.code": code });
        }
        break;
      // bot:* frames are handled at the daemon layer (createDaemon), NOT here.
      // agentRouter is intentionally thin on control-plane routing.
      case "bot:added":
      case "bot:updated":
      case "bot:removed":
        break;
    }
  }
}
