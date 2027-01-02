import type {
  EmailApproveSendResultFrame,
  EmailConnectResultFrame,
  HostMachineTelemetry,
  LocalTriggerResultFrame,
  PiiResultFrame,
} from "@alook/shared";
import type { OwnerAuthErrorCode, OwnerBotCertMachineFrame } from "@alook/shared/owner-auth";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import type {
  AgentId,
  AgentSessionReport,
  HostAgentActivity,
  HostBotAuditEventFrame,
  HostCommand,
  HostReady,
  HostRuntimeModelsFrame,
  ImStatusFrame,
  MachineAccountsResultFrame,
  MachineTunnelResFrame,
  MachineUpdateStatusFrame,
  OwnerSecurityBlockFrame,
  SessionErrorFrame,
  WebSocketFactory,
} from "./contract.js";
import type { Logger } from "../logger.js";

export type { WebSocketLike, WebSocketFactory } from "./contract.js";

export type ControlChannelStatus = "idle" | "connecting" | "open" | "reconnecting" | "closed";

export interface ControlChannelOpenInfo {
  readonly isInitialConnect: boolean;
  readonly disconnectedDurationMs: number;
}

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

export type CommandListener = (
  cmd: HostCommand,
) => void | Promise<void> | typeof WS_CONTROL_COMMAND_CONSUMED;

export type WakeDesiredListener = (cmd: Extract<HostCommand, { type: "agent:wake" }>) => void;

export interface AuthRejectedInfo {
  reason?: "machine_deleted" | "auth_401_verified";
  deletedBotIds?: string[];
}

export type MachineIdentityVerificationResult = "valid" | "unauthorized" | "transient";

export type WsControlTelemetryEvent =
  | { kind: "reconnect"; attempt: number; durationMs: number }
  | { kind: "pong_timeout" }
  | { kind: "connect_error"; errorCode: string; consecutivePreOpenFailures: number; nativeOnly?: boolean }
  | { kind: "close"; errorCode: string; consecutivePreOpenFailures?: number; nativeOnly?: boolean }
  | { kind: "auth_rejected"; errorCode: string };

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
  onTelemetry?: (event: WsControlTelemetryEvent) => void;
  /** Pre-WakeCoordinator wake interceptor (e.g. Owner DM sidechat). Return true when fully handled. */
  onInterceptWake?: (cmd: Extract<HostCommand, { type: "agent:wake" }>) => boolean | Promise<boolean>;
  ownerIngress?: DaemonGateway;
  /** True when daemon runs from a Minisign-verified managed-slot binary (allows unsigned `machine:update`). */
  managedSlotUpdate?: boolean;
  onOwnerIngressRejected?: (cmd: HostCommand, rejection: { code: OwnerAuthErrorCode; error: string }) => void;
  now?: () => number;
  /** Defaults to `createLogger({ header: "@alook/daemon:ws" })`. */
  logger?: Logger;
}

/** Outbound (host → server) control frames. `ready` is spread flat to match `HostReadyMessageSchema`. */
export type AgentCommandAckStatus = "ok" | "error";
export type AgentCommandAckError = { code: string; message: string };

export type OutboundFrame =
  | EmailConnectResultFrame
  | EmailApproveSendResultFrame
  | LocalTriggerResultFrame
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
  | ({ type: "agent_session_report" } & AgentSessionReport)
  | ({ type: "session.error" } & SessionErrorFrame)
  | { type: "machine_heartbeat_ack"; nonce: string }
  | { type: "diagnostics_ack"; reportId: string }
  | HostBotAuditEventFrame
  | HostRuntimeModelsFrame
  | PiiResultFrame
  | ImStatusFrame
  | MachineTunnelResFrame
  | MachineUpdateStatusFrame
  | OwnerSecurityBlockFrame
  | OwnerBotCertMachineFrame
  | { type: "ping" };

export const HEARTBEAT_TIMER_JUMP_SLACK_MS = 10_000;
export const DEFAULT_RECONNECT_BASE_MS = 500;
export const DEFAULT_RECONNECT_MAX_MS = 30_000;
export const DEFAULT_AUDIT_ACK_RETRY_MS = 5_000;

export type ResyncProvider = () => {
  ready: HostReady;
  sessions: AgentSessionReport[];
  activities?: HostAgentActivity[] | Promise<HostAgentActivity[]>;
  onActivitySent?: (activity: HostAgentActivity) => void;
};

export function describeErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
