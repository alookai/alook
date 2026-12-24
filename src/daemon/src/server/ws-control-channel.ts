
import {
  AgentWakeCommandSchema,
  BotAuditEventAckFrameSchema,
  type EmailApproveSendResultFrame,
  type EmailConnectResultFrame,
  type HostMachineTelemetry,
  type PiiResultFrame,
} from "@alook/shared";
import type { WorkUplinkFrame } from "@alook/shared/community-cli-contract";
import type {
  HostControlChannel,
  HostCommand,
  HostReady,
  AgentId,
  AgentSessionReport,
  SessionErrorFrame,
  WebSocketLike,
  WebSocketFactory,
  HostAgentActivity,
  HostBotAuditEventFrame,
  HostRuntimeModelsFrame,
  ImStatusFrame,
  MachineTunnelResFrame,
  MachineUpdateStatusFrame,
  MachineAccountsResultFrame,
} from "./contract.js";
import { HostCommandSchema } from "./contract.js";
import { createLogger, type Logger } from "../logger.js";
import { WakeCoordinator, type PullObservationToken } from "../manager/wake-coordinator.js";

export type { WebSocketLike, WebSocketFactory } from "./contract.js";

export type ControlChannelStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed";
export type WakeIngressSource = "ws" | "local";
export type LocalWakeIngressOutcome = "accepted" | "suppressed" | "rejected";
export interface LocalWakeBoundaryCounters {
  localWin: number;
  wsWin: number;
  localErr: number;
}

/**
 * A synchronous, channel-owned dispatch result used by a pre-router consumer
 * to claim one command. Promises never consume: the decision must be visible
 * before the dispatcher advances to the next FIFO listener.
 */
export const WS_CONTROL_COMMAND_CONSUMED = Symbol("ws-control-command-consumed");
type CommandListener = (
  cmd: HostCommand,
) => void | Promise<void> | typeof WS_CONTROL_COMMAND_CONSUMED;
type WakeDesiredListener = (cmd: Extract<HostCommand, { type: "agent:wake" }>) => void;

/** Heartbeat: how often we ping the server WebSocket. */
const DEFAULT_PING_INTERVAL_MS = 15_000;
/** Heartbeat: how long we wait for a pong before declaring the socket dead. */
const DEFAULT_PONG_TIMEOUT_MS = 30_000;
/** Reconnect: initial backoff after a drop, doubling each attempt up to the max. */
const DEFAULT_RECONNECT_BASE_MS = 500;
/** Reconnect: ceiling on the exponential backoff. */
const DEFAULT_RECONNECT_MAX_MS = 30_000;
/** Reliable audit receipt timeout; retried forever with this bounded cadence. */
const DEFAULT_AUDIT_ACK_RETRY_MS = 5_000;

export interface AuthRejectedInfo {
  reason?: "machine_deleted" | "auth_401_verified";
  deletedBotIds?: string[];
}

export type MachineIdentityVerificationResult = "valid" | "unauthorized" | "transient";

export interface WsControlChannelOpts {
  url: string;
  /** Auth headers (e.g. Authorization, X-Agent-Id) — host-supplied. */
  headers?: Record<string, string>;
  webSocketFactory: WebSocketFactory;
  /** Exponential-backoff reconnect schedule. */
  reconnect?: {
    baseMs?: number;
    maxMs?: number;
    maxAttempts?: number;
  };
  /** Heartbeat: ping every `pingIntervalMs`, declare dead after `pongTimeoutMs`. */
  heartbeat?: { pingIntervalMs?: number; pongTimeoutMs?: number };
  /** Receipt retry cadence for durable audit completions. */
  auditAckRetryMs?: number;
  /** Clears the matching local durable fact; false keeps retrying. */
  onBotAuditEventAck?: (info: { agentId: AgentId; eventId: string }) => boolean;
  /** Authoritative identity probe invoked after `>= 2` consecutive WS 401 upgrade rejections. */
  verifyMachineIdentity?: () => Promise<MachineIdentityVerificationResult>;
  /** Called on explicit `AUTH_REJECTED` frame or confirmed `verifyMachineIdentity()` 401. */
  onAuthRejected?: (info?: AuthRejectedInfo) => void;
  onTelemetry?: (event: { kind: "reconnect"; attempt: number; durationMs: number } | { kind: "pong_timeout" }) => void;
  now?: () => number;
  /** Defaults to `createLogger({ header: "@alook/daemon:ws" })`. */
  logger?: Logger;
}

/**
 * Outbound (host → server) control frames.
 *
 * `ready` is spread FLAT into the frame (not nested under a `ready` key) so
 * the shape matches `HostReadyMessageSchema` in @alook/shared — the server
 * (community DO) validates frames against that schema, so any nesting drop
 * would silently be discarded.
 */
/**
 * Command reply protocol — daemon → server. New in v0.2.0.
 *
 * `agent_wake_ack` means "daemon accepted/handled the `agent:wake` command,"
 * NOT "process started" — a wake may spawn, notify an already-running
 * process, or coalesce for later (see `HostControlChannel.reportWakeAck`).
 * `agent_deliver_ack` / `reportDeliverAck` are retired together with
 * `agent:deliver` — the server never decides start-vs-deliver, so there is
 * nothing left for the daemon to ack beyond the wake command itself.
 *
 * Error codes:
 *   - bot_unknown       daemon received a command for a bot not in botsById
 *   - bot_enroll_failed enrollAgent call failed (server 5xx / network)
 *   - bot_runtime_missing bot's runtime not in live availableRuntimes
 *   - bot_not_a_member  bot not a communityServerMember of target channel
 *   - internal_error    catch-all
 */
export type AgentCommandAckStatus = "ok" | "error";
export type AgentCommandAckError = { code: string; message: string };

type OutboundFrame =
  | EmailConnectResultFrame
  | EmailApproveSendResultFrame
  | MachineAccountsResultFrame
  | ({ type: "ready" } & HostReady)
  | { type: "agent_session"; agentId: AgentId; sessionId: string; launchId: string }
  | ({ type: "agent_activity" } & HostAgentActivity)
  | ({ type: "machine_telemetry" } & HostMachineTelemetry)
  | {
      type: "agent_wake_ack";
      agentId: AgentId;
      launchId: string;
      status: AgentCommandAckStatus;
      error?: AgentCommandAckError;
    }
  | {
      type: "agent_stopped_ack";
      agentId: AgentId;
      launchId?: string;
      status: AgentCommandAckStatus;
      error?: AgentCommandAckError;
    }
  | { type: "machine_heartbeat_ack"; nonce: string }
  | { type: "diagnostics_ack"; reportId: string }
  | HostBotAuditEventFrame
  | HostRuntimeModelsFrame
  | PiiResultFrame
  | ImStatusFrame
  | MachineUpdateStatusFrame
  | WorkUplinkFrame
  | MachineTunnelResFrame
  | SessionErrorFrame;

type ResyncProvider = () => {
  ready: HostReady;
  sessions: AgentSessionReport[];
  activities?: HostAgentActivity[] | Promise<HostAgentActivity[]>;
};
type WorkReconcileFrame = Extract<WorkUplinkFrame, { type: "work:reconcile" }>;
type WorkReconcileProvider = () => WorkReconcileFrame | null;

function describeErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class WsControlChannel implements HostControlChannel {
  private statusValue: ControlChannelStatus = "idle";

  private commandCbs: CommandListener[] = [];
  private wakeDesiredCbs: WakeDesiredListener[] = [];
  private resyncHooks: Array<() => void> = [];
  private ws: WebSocketLike | null = null;
  private attempt = 0;
  private disconnectedAtMs: number | null = null;
  private consecutiveAuth401s = 0;
  private identityVerifyInFlight: Promise<void> | null = null;
  private identityVerifyEpoch = 0;
  private closedByUser = false;
  private authRejected = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private auditRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingWorkTurnDone: Array<Extract<WorkUplinkFrame, { type: "work:turn_done" }>> = [];
  private pongDeadline = 0;
  private resyncProvider: ResyncProvider | null = null;
  private workReconcileProvider: WorkReconcileProvider | null = null;
  private readonly pendingBotAuditEvents = new Map<string, HostBotAuditEventFrame>();
  private readonly log: Logger;
  private readonly wakeCoordinator = new WakeCoordinator();
  private readonly wakeCounters: LocalWakeBoundaryCounters = {
    localWin: 0,
    wsWin: 0,
    localErr: 0,
  };

  constructor(private readonly opts: WsControlChannelOpts) {
    this.log = opts.logger ?? createLogger({ header: "@alook/daemon:ws" });
  }

  get status(): ControlChannelStatus {
    return this.statusValue;
  }

  connect(): void {
    this.clearReconnect();
    this.clearHeartbeat();
    this.clearAuditRetry();
    this.identityVerifyEpoch += 1;
    this.consecutiveAuth401s = 0;
    const previous = this.ws;
    this.ws = null;
    previous?.close();
    this.closedByUser = false;
    this.authRejected = false;
    this.openSocket();
  }

  close(): void {
    this.closedByUser = true;
    this.identityVerifyEpoch += 1;
    this.consecutiveAuth401s = 0;
    this.pendingWorkTurnDone.length = 0;
    this.clearReconnect();
    this.clearHeartbeat();
    this.clearAuditRetry();
    const previous = this.ws;
    this.ws = null;
    this.statusValue = "closed";
    previous?.close();
  }

  /**
   * Register a command listener. Multiple listeners may be registered; they
   * run in FIFO order on each inbound frame. This lets a pre-hook (bot cache)
   * observe frames before the AgentRouter's dispatcher without wrapping them.
   */
  onCommand(cb: CommandListener): void {
    this.commandCbs.push(cb);
  }

  /** Observe only wakes that advance an agent/channel desired watermark. */
  onWakeDesiredAdvance(cb: WakeDesiredListener): void {
    this.wakeDesiredCbs.push(cb);
  }

  /**
   * Inject a command through the same schema and semantic ingress as a WS
   * frame, so alternate control transports cannot bypass observers, routing,
   * lifecycle handling, or duplicate suppression.
   */
  async ingestCommand(frame: unknown, source: WakeIngressSource = "ws"): Promise<boolean> {
    const parsed = HostCommandSchema.safeParse(frame);
    if (!parsed.success) {
      if (source === "local") this.wakeCounters.localErr += 1;
      this.log.warn("dropped malformed HostCommand frame", {
        type: typeof frame === "object" && frame !== null && "type" in frame
          ? String((frame as { type?: unknown }).type)
          : "unknown",
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.code,
        })),
      });
      return false;
    }
    await this.dispatchIngressCommand(parsed.data as HostCommand, source);
    return true;
  }

  async ingestLocalWake(frame: unknown): Promise<LocalWakeIngressOutcome> {
    const parsed = AgentWakeCommandSchema.safeParse(frame);
    if (!parsed.success) {
      this.wakeCounters.localErr += 1;
      return "rejected";
    }
    try {
      const outcome = await this.dispatchIngressCommand(parsed.data as HostCommand, "local");
      return outcome === "suppressed" ? "suppressed" : "accepted";
    } catch (err) {
      this.wakeCounters.localErr += 1;
      this.log.warn("local wake ingress failed", { err: describeErr(err) });
      return "rejected";
    }
  }

  recordLocalWakeError(): void {
    this.wakeCounters.localErr += 1;
  }

  getLocalWakeCounters(): LocalWakeBoundaryCounters {
    return { ...this.wakeCounters };
  }

  invalidateAgentWakeCoverage(agentId: string, preservePending = false, hasUnackedWork = false, dropLaunchId?: string): void {
    this.wakeCoordinator.invalidate(agentId, preservePending, hasUnackedWork, dropLaunchId);
  }

  modelSeenGeneration(agentId: string): number {
    return this.wakeCoordinator.modelSeenGeneration(agentId);
  }

  beginInboxPull(agentId: string): PullObservationToken {
    return this.wakeCoordinator.beginInboxPull(agentId);
  }

  isPullTokenCurrent(agentId: string, token: PullObservationToken): boolean {
    return this.wakeCoordinator.isPullTokenCurrent(agentId, token);
  }

  recordPullSettled(
    agentId: string,
    token: PullObservationToken,
    options?: { hasMore?: boolean; drained?: boolean },
  ): boolean {
    return this.wakeCoordinator.recordPullSettled(agentId, token, options);
  }

  clearWaitingForPull(agentId: string): void {
    this.wakeCoordinator.clearWaitingForPull(agentId);
  }

  recordAccepted(
    agentId: string,
    epoch: number,
    options?: { truncated?: boolean; fallback?: boolean; launchId?: string; dirtyVersion?: number },
  ): boolean {
    return this.wakeCoordinator.recordAccepted(agentId, epoch, options);
  }

  recordReturned(
    agentId: string,
    epoch: number,
    options: { retryable: boolean; launchId?: string } = { retryable: false },
  ): boolean {
    return this.wakeCoordinator.recordReturned(agentId, epoch, options);
  }

  recordSkipped(agentId: string, epoch: number, launchId?: string, dirtyVersion?: number): void {
    this.wakeCoordinator.recordSkipped(agentId, epoch, launchId, dirtyVersion);
  }

  releaseInFlight(agentId: string, launchId?: string, retryable = false): void {
    this.wakeCoordinator.releaseInFlight(agentId, launchId, retryable);
  }

  /**
   * The resync provider builds the current-state snapshot the server needs on
   * every (re)connect. Only one provider makes sense; the last registration
   * wins (matches prior single-provider semantics).
   */
  onResync(provider: ResyncProvider): void {
    this.resyncProvider = provider;
  }

  onWorkReconcile(provider: WorkReconcileProvider): void {
    this.workReconcileProvider = provider;
  }

  /**
   * Register a side-effect hook fired every time the channel opens and
   * completes its resync — including the FIRST open, not just reconnects. Used
   * e.g. for daemon warmup fetches. Independent of the resync provider so
   * warmup composes with the state-snapshot path.
   */
  onOpen(hook: () => void): void {
    this.resyncHooks.push(hook);
  }

  async reportReady(ready: HostReady): Promise<void> {
    this.sendFrame({ type: "ready", ...ready });
  }

  /**
   * On-demand ready-frame resend. Same envelope as `reportReady` — matches
   * `HostReadyMessageSchema` on the server side. Used by `AgentRouter` to
   * push updated runtime-health without waiting for a reconnect. When the
   * socket isn't open, `sendFrame` no-ops and the next `resyncOnConnect`
   * emits the live snapshot instead.
   *
   * Sync (not async): the caller — health-mutation coalescer — schedules
   * this on a microtask boundary and does not await it.
   */
  sendReady(ready: HostReady): void {
    this.sendFrame({ type: "ready", ...ready });
  }

  async reportAgentSession(info: { agentId: AgentId; sessionId: string; launchId: string }): Promise<void> {
    this.sendFrame({ type: "agent_session", ...info });
  }

  recordAgentActivity(agentId: AgentId, state: HostAgentActivity["state"]): void {
    this.wakeCoordinator.recordAgentActivity(agentId, state);
  }

  async reportAgentActivity(
    info: HostAgentActivity,
    options?: { syncWakeCoordinator?: boolean },
  ): Promise<void> {
    if (options?.syncWakeCoordinator !== false) {
      this.wakeCoordinator.recordAgentActivity(info.agentId, info.state);
    }
    this.sendFrame({ type: "agent_activity", ...info });
  }

  reportMachineTelemetry(info: HostMachineTelemetry): boolean {
    if (this.closedByUser || this.authRejected || this.statusValue !== "open" || !this.ws) {
      return false;
    }
    this.sendFrame({ type: "machine_telemetry", ...info });
    return true;
  }

  /**
   * Emit a bot audit event upward. Automatic idle-reset completions are
   * reliable: assign a stable id, retain before the first send, replay on
   * reconnect, and clear only after the server acknowledges its durable write.
   * Other audit events remain point-in-time and may drop while disconnected.
   */
  async reportBotAuditEvent(frame: HostBotAuditEventFrame): Promise<void> {
    if (
      frame.event.kind === "session_reset" &&
      frame.event.payload.trigger === "idle_timeout"
    ) {
      if (!frame.eventId || !frame.occurredAt) {
        this.log.error("durable idle-reset audit missing local receipt", {
          agentId: frame.agentId,
        });
        return;
      }
      this.pendingBotAuditEvents.set(frame.eventId, frame);
      this.sendFrame(frame);
      this.scheduleAuditRetry();
      return;
    }
    if (frame.event.kind === "memory_updated" && frame.eventId) {
      let memoryPendingCount = 0;
      let oldestMemoryKey: string | null = null;
      for (const [key, existing] of this.pendingBotAuditEvents) {
        if (existing.event.kind === "memory_updated") {
          if (oldestMemoryKey === null) oldestMemoryKey = key;
          memoryPendingCount += 1;
        }
      }
      if (memoryPendingCount >= 32 && oldestMemoryKey !== null) {
        this.pendingBotAuditEvents.delete(oldestMemoryKey);
      }
      this.pendingBotAuditEvents.set(frame.eventId, frame);
      this.sendFrame(frame);
      this.scheduleAuditRetry();
      return;
    }
    this.sendFrame(frame);
  }

  reportPiiResult(frame: PiiResultFrame): void { this.sendFrame(frame); }

  reportAccountsResult(frame: MachineAccountsResultFrame): void { this.sendFrame(frame); }

  reportImStatus(frame: ImStatusFrame): void { this.sendFrame(frame); }

  reportEmailConnectResult(frame: EmailConnectResultFrame): void { this.sendFrame(frame); }

  reportEmailApproveSendResult(frame: EmailApproveSendResultFrame): void { this.sendFrame(frame); }

  reportMachineUpdateStatus(frame: MachineUpdateStatusFrame): boolean {
    return this.sendFrame(frame);
  }

  reportWorkFrame(frame: WorkUplinkFrame): void {
    if (this.pendingWorkTurnDone.length === 0 && this.sendFrame(frame)) return;
    if (frame.type === "work:turn_done" && !this.closedByUser && !this.authRejected) {
      if (this.pendingWorkTurnDone.length >= 64) this.pendingWorkTurnDone.shift();
      this.pendingWorkTurnDone.push(frame);
    }
  }

  reportRuntimeModels(frame: HostRuntimeModelsFrame): void {
    this.sendFrame(frame);
  }

  reportMachineTunnelRes(frame: MachineTunnelResFrame): boolean {
    return this.sendFrame(frame);
  }

  /** Restore one completion from the timeline's durable outbox after startup. */
  restorePendingBotAuditEvent(frame: HostBotAuditEventFrame): void {
    if (!frame.eventId || !frame.occurredAt) return;
    this.pendingBotAuditEvents.set(frame.eventId, frame);
    this.sendFrame(frame);
    this.scheduleAuditRetry();
  }

  /**
   * Reply to an `agent:wake` HostCommand with the wake outcome — "daemon
   * accepted/handled the wake command", NOT "process started" (see
   * `HostControlChannel.reportWakeAck`).
   */
  async reportWakeAck(info: {
    agentId: AgentId;
    launchId: string;
    status: AgentCommandAckStatus;
    error?: AgentCommandAckError;
  }): Promise<void> {
    this.wakeCoordinator.recordDeliveryAck(info.agentId, info.launchId, info.status);
    this.sendFrame({ type: "agent_wake_ack", ...info });
  }

  async reportStoppedAck(info: {
    agentId: AgentId;
    launchId?: string;
    status: AgentCommandAckStatus;
    error?: AgentCommandAckError;
  }): Promise<void> {
    this.sendFrame({ type: "agent_stopped_ack", ...info });
  }

  async reportSessionError(frame: SessionErrorFrame): Promise<void> {
    // `session.error` is a point-in-time report; dropping if not open matches
    // the ready/agent_session policy — the server won't have addressed the
    // launch anyway, so the daemon just no-ops until reconnect.
    this.sendFrame(frame);
  }

  private sendFrame(frame: OutboundFrame): boolean {
    // ready/agent_session are point-in-time state; if the socket isn't open we
    // drop them here and let the resync provider regenerate fresh state on the
    // next (re)connect — never replay a stale snapshot.
    if (this.closedByUser || this.authRejected || this.statusValue !== "open" || !this.ws) {
      this.log.debug("frame dropped — socket not open", { type: frame.type });
      return false;
    }
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private resyncOnConnect(socket: WebSocketLike): void {
    const sendFrame = (frame: OutboundFrame) => {
      if (this.ownsSocket(socket)) this.sendFrame(frame);
    };
    const sendActivities = (
      activities: HostAgentActivity[],
      counts: { ready: number; sessions: number },
    ): void => {
      for (const activity of activities) {
        sendFrame({ type: "agent_activity", ...activity });
      }
      this.log.info("resync sent", {
        ready: counts.ready,
        sessions: counts.sessions,
        activities: activities.length,
        pendingAuditEvents: this.pendingBotAuditEvents.size,
      });
    };

    if (this.resyncProvider) {
      const snapshot = this.resyncProvider();
      if (!this.ownsSocket(socket)) return;
      sendFrame({ type: "ready", ...snapshot.ready });
      for (const session of snapshot.sessions) {
        sendFrame({ type: "agent_session", ...session });
      }
      // Re-assert each live agent's current activity: `agent_activity` is
      // edge-triggered, so a frame dropped during the disconnect window is
      // otherwise lost forever, stranding the pill on a stale state.
      for (const frame of this.pendingBotAuditEvents.values()) sendFrame(frame);
      this.scheduleAuditRetry();
      const activities = snapshot.activities ?? [];
      const counts = {
        ready: snapshot.ready.runtimeReport.length,
        sessions: snapshot.sessions.length,
      };
      if (activities instanceof Promise) {
        void activities.then((resolved) => {
          if (this.ownsSocket(socket)) {
            sendActivities(resolved, counts);
          }
        }).catch((err: unknown) => {
          this.log.warn("resync provider failed", { err: describeErr(err) });
        });
      } else {
        sendActivities(activities, counts);
      }
    }
    for (const hook of this.resyncHooks) {
      if (!this.ownsSocket(socket)) return;
      try {
        hook();
      } catch {
        // Hooks are fire-and-forget; a hook failure must not block resync.
      }
    }
    while (this.ownsSocket(socket) && this.pendingWorkTurnDone.length > 0) {
      if (!this.sendFrame(this.pendingWorkTurnDone[0]!)) break;
      this.pendingWorkTurnDone.shift();
    }
    if (this.ownsSocket(socket) && this.pendingWorkTurnDone.length === 0 && this.workReconcileProvider) {
      try {
        const frame = this.workReconcileProvider();
        if (frame) this.sendFrame(frame);
      } catch (err) {
        this.log.warn("work reconcile provider failed", { err: describeErr(err) });
      }
    }
  }

  private ownsSocket(socket: WebSocketLike): boolean {
    return this.ws === socket && !this.closedByUser && !this.authRejected;
  }

  private openSocket(): void {
    this.statusValue = this.attempt === 0 ? "connecting" : "reconnecting";
    if (this.consecutiveAuth401s === 0) {
      this.identityVerifyEpoch += 1;
    }
    const ws = this.opts.webSocketFactory(this.opts.url, this.opts.headers ?? {});
    this.ws = ws;
    let sawAuth401ThisSocket = false;

    ws.on("open", () => {
      if (!this.ownsSocket(ws)) return;
      this.consecutiveAuth401s = 0;
      this.identityVerifyEpoch += 1;
      this.statusValue = "open";
      if (this.attempt > 0) {
        const durationMs = this.disconnectedAtMs !== null ? Math.max(0, this.now() - this.disconnectedAtMs) : 0;
        this.disconnectedAtMs = null;
        try { this.opts.onTelemetry?.({ kind: "reconnect", attempt: this.attempt, durationMs }); } catch {}
      }
      this.log.info("control channel open", { attempt: this.attempt });
      this.startHeartbeat(ws);
      this.resyncOnConnect(ws);
    });
    ws.on("message", (data: unknown) => { if (this.ownsSocket(ws)) this.onMessage(data); });
    ws.on("pong", () => {
      if (!this.ownsSocket(ws)) return;
      this.attempt = 0;
      this.pongDeadline = this.now() + (this.opts.heartbeat?.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS);
      this.log.debug("heartbeat pong");
    });
    ws.on("unexpected-response", (
      req?: { destroy?: () => void },
      res?: { statusCode?: number; resume?: () => void; destroy?: () => void },
    ) => {
      const owned = this.ownsSocket(ws);
      const statusCode = typeof res?.statusCode === "number" ? res.statusCode : undefined;
      if (owned) {
        if (statusCode === 401) {
          sawAuth401ThisSocket = true;
          this.consecutiveAuth401s += 1;
        } else {
          this.consecutiveAuth401s = 0;
          this.identityVerifyEpoch += 1;
        }
      }
      try { res?.resume?.(); } catch {}
      try { res?.destroy?.(); } catch {}
      try { req?.destroy?.(); } catch {}
      try { (ws.terminate ?? ws.close).call(ws); } catch {}
      if (owned && statusCode === 401 && this.consecutiveAuth401s >= 2 && this.opts.verifyMachineIdentity) {
        this.triggerIdentityVerification();
      }
    });
    ws.on("close", (code?: number, reason?: unknown) => this.onSocketClosed(ws, code, reason, sawAuth401ThisSocket));

    ws.on("error", () => {});
  }

  private triggerIdentityVerification(): void {
    const verify = this.opts.verifyMachineIdentity;
    if (!verify || this.identityVerifyInFlight || this.closedByUser || this.authRejected) return;
    const epoch = this.identityVerifyEpoch;
    let verifyPromise: Promise<MachineIdentityVerificationResult>;
    try {
      verifyPromise = Promise.resolve(verify());
    } catch (err) {
      this.log.warn("machine identity verification probe failed", { err: describeErr(err) });
      return;
    }
    this.identityVerifyInFlight = verifyPromise
      .then((outcome) => {
        if (
          this.closedByUser
          || this.authRejected
          || this.identityVerifyEpoch !== epoch
          || this.statusValue === "open"
        ) {
          return;
        }
        if (outcome === "unauthorized") {
          this.authRejected = true;
          this.pendingWorkTurnDone.length = 0;
          this.clearReconnect();
          this.clearHeartbeat();
          this.clearAuditRetry();
          const active = this.ws;
          this.ws = null;
          this.statusValue = "closed";
          try { active?.close(); } catch {}
          this.log.error("machine identity returned 401 after consecutive WS 401s — stopping reconnect");
          this.opts.onAuthRejected?.({ reason: "auth_401_verified" });
        } else if (outcome === "valid") {
          this.consecutiveAuth401s = 0;
        }
      })
      .catch((err: unknown) => {
        this.log.warn("machine identity verification probe failed", { err: describeErr(err) });
      })
      .finally(() => {
        this.identityVerifyInFlight = null;
      });
  }

  private onMessage(data: unknown): void {
    let frame: Record<string, unknown> | null = null;
    try {
      frame = JSON.parse(String(data)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!frame || typeof frame.type !== "string") return;

    if (frame.type === "error" && frame.code === "AUTH_REJECTED") {
      this.authRejected = true;
      this.pendingWorkTurnDone.length = 0;
      const reason = frame.reason === "machine_deleted" ? "machine_deleted" : undefined;
      const deletedBotIds = reason && Array.isArray(frame.deletedBotIds)
        ? frame.deletedBotIds.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
        : undefined;
      this.log.error("AUTH_REJECTED received — machine key rejected, not reconnecting");
      this.opts.onAuthRejected?.(
        reason
          ? { reason, ...(deletedBotIds && deletedBotIds.length > 0 ? { deletedBotIds } : {}) }
          : undefined,
      );
      return;
    }

    const auditAck = BotAuditEventAckFrameSchema.safeParse(frame);
    if (auditAck.success) {
      this.attempt = 0;
      const pending = this.pendingBotAuditEvents.get(auditAck.data.eventId);
      if (!pending) return;
      let durableCleared = pending.event.kind === "memory_updated" || this.opts.onBotAuditEventAck === undefined;
      if (pending.event.kind !== "memory_updated") {
        try {
          durableCleared = this.opts.onBotAuditEventAck?.({
            agentId: pending.agentId,
            eventId: auditAck.data.eventId,
          }) ?? true;
        } catch (err) {
          this.log.warn("bot audit ack local clear threw", {
            eventId: auditAck.data.eventId,
            err: describeErr(err),
          });
        }
      }
      if (durableCleared) this.pendingBotAuditEvents.delete(auditAck.data.eventId);
      else this.log.warn("bot audit ack local clear deferred", { eventId: auditAck.data.eventId });
      if (this.pendingBotAuditEvents.size === 0) this.clearAuditRetry();
      else this.scheduleAuditRetry();
      return;
    }

    // Valid server frame — reset backoff (server accepted us). AUTH_REJECTED
    // (above) is an `error` frame, NOT a HostCommand, so it stays ahead of the
    // schema gate and short-circuits regardless of command validity.
    this.attempt = 0;

    void this.ingestCommand(frame).catch((err: unknown) => {
      this.log.warn("command ingress failed", { type: frame.type, err: describeErr(err) });
    });
  }

  private async dispatchListeners(cmd: HostCommand): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const cb of this.commandCbs) {
      // Each listener is fire-and-forget; failures in one must not skip the
      // next. Catch rejections explicitly — a bare `void cb(cmd)` on an async
      // listener that throws would surface as an unhandled promise rejection
      // and, under Node ≥15 defaults, could terminate the daemon.
      try {
        const result = cb(cmd);
        if (result === WS_CONTROL_COMMAND_CONSUMED) break;
        pending.push(Promise.resolve(result).catch((err: unknown) => {
          this.log.warn("command listener threw", { type: cmd.type, err: describeErr(err) });
        }));
      } catch (err) {
        this.log.warn("command listener threw synchronously", { type: cmd.type, err: describeErr(err) });
      }
    }
    await Promise.all(pending);
  }

  private async dispatchIngressCommand(
    cmd: HostCommand,
    source: WakeIngressSource = "ws",
  ): Promise<"accepted" | "suppressed" | void> {
    if (cmd.type === "machine:heartbeat") {
      this.sendFrame({ type: "machine_heartbeat_ack", nonce: cmd.nonce });
      return;
    }
    if (cmd.type === "diagnostics:collect") {
      // Receipt means only that the daemon websocket ingress parsed this frame.
      // Collection acceptance/completion remains authoritative in the durable
      // diagnostic-report row and must never be inferred from this ack.
      this.sendFrame({ type: "diagnostics_ack", reportId: cmd.reportId });
      await this.dispatchListeners(cmd);
      return;
    }
    if (cmd.type === "agent:wake") {
      const result = await this.wakeCoordinator.run(cmd, (accepted) =>
        this.dispatchListeners(accepted), (advanced) => {
          for (const cb of this.wakeDesiredCbs) {
            try {
              cb(advanced);
            } catch (err) {
              this.log.warn("wake desired observer threw", { err: describeErr(err) });
            }
          }
        });
      if (result.state === "accepted") {
        if (source === "local") this.wakeCounters.localWin += 1;
        else this.wakeCounters.wsWin += 1;
        return "accepted";
      }
      if (result.state === "suppressed") {
        if (source === "ws") {
          await this.reportWakeAck({
            agentId: cmd.agentId,
            launchId: cmd.launchId,
            status: "ok",
          });
        }
        this.log.debug("duplicate wake suppressed", {
          agentId: cmd.agentId,
          channel: cmd.unreadNotice.channel,
          latestSeq: cmd.unreadNotice.latestSeq,
          coveredSeq: result.coveredSeq,
          source,
        });
        return "suppressed";
      }
    }

    if (cmd.type === "machine:reset_all") {
      for (const reset of cmd.resets) this.wakeCoordinator.invalidate(reset.agentId, false);
      await this.dispatchListeners(cmd);
      return;
    }
    if (cmd.type === "agent:stop") {
      this.wakeCoordinator.invalidate(cmd.agentId, false);
    } else if (cmd.type === "agent:reset") {
      this.wakeCoordinator.invalidate(cmd.agentId, false);
    } else if (cmd.type === "bot:removed") {
      this.wakeCoordinator.invalidate(cmd.botId, false);
    }
    await this.dispatchListeners(cmd);
  }

  private onSocketClosed(
    socket: WebSocketLike,
    code?: number,
    reason?: unknown,
    sawAuth401 = false,
  ): void {
    if (this.ws !== socket) return;
    this.log.warn("control channel closed", { code, reason: reason ? String(reason) : "" });
    this.clearHeartbeat();
    this.clearAuditRetry();
    this.ws = null;
    if (!sawAuth401) {
      this.consecutiveAuth401s = 0;
      this.identityVerifyEpoch += 1;
    }
    if (this.closedByUser) return;
    if (this.authRejected) {
      this.statusValue = "closed";
      return;
    }
    if (this.disconnectedAtMs === null) this.disconnectedAtMs = this.now();
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const base = this.opts.reconnect?.baseMs ?? DEFAULT_RECONNECT_BASE_MS;
    const max = this.opts.reconnect?.maxMs ?? DEFAULT_RECONNECT_MAX_MS;
    const maxAttempts = this.opts.reconnect?.maxAttempts ?? Infinity;
    if (this.attempt >= maxAttempts) {
      this.statusValue = "closed";
      return;
    }
    this.attempt += 1;
    const delayMs = Math.min(max, base * 2 ** (this.attempt - 1));
    this.statusValue = "reconnecting";
    this.log.info("reconnecting", { attempt: this.attempt, delayMs });
    // NOTE: do NOT `t.unref()` — this timer is what keeps the daemon alive
    // while it's waiting to reconnect. Unrefing it here caused the daemon
    // to silently exit(0) when the server dropped the socket (no other
    // refed handles once the WS handle was gone).
    this.clearReconnect();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUser && !this.authRejected) this.openSocket();
    }, delayMs);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private startHeartbeat(socket: WebSocketLike): void {
    this.clearHeartbeat();
    const interval = this.opts.heartbeat?.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    const timeout = this.opts.heartbeat?.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.pongDeadline = this.now() + timeout;
    this.pingTimer = setInterval(() => {
      if (!this.ownsSocket(socket)) return;
      if (this.now() > this.pongDeadline) {
        try { this.opts.onTelemetry?.({ kind: "pong_timeout" }); } catch {}
        this.log.warn("heartbeat pong timeout — forcing reconnect");
        if (socket.terminate) socket.terminate();
        else socket.close();
        return;
      }
      this.log.debug("heartbeat ping");
      socket.ping?.();
    }, interval);
    this.pingTimer.unref?.();
  }

  private clearHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleAuditRetry(): void {
    if (this.auditRetryTimer || this.pendingBotAuditEvents.size === 0) return;
    const delayMs = this.opts.auditAckRetryMs ?? DEFAULT_AUDIT_ACK_RETRY_MS;
    this.auditRetryTimer = setTimeout(() => {
      this.auditRetryTimer = null;
      if (this.statusValue === "open") {
        for (const frame of this.pendingBotAuditEvents.values()) this.sendFrame(frame);
      }
      this.scheduleAuditRetry();
    }, delayMs);
    this.auditRetryTimer.unref?.();
  }

  private clearAuditRetry(): void {
    if (!this.auditRetryTimer) return;
    clearTimeout(this.auditRetryTimer);
    this.auditRetryTimer = null;
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }
}
