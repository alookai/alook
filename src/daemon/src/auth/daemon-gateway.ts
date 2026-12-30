import * as crypto from "node:crypto";
import type * as http from "node:http";
import type {
  DaemonImTriggerConfig,
  DiagnosticCollectCommand,
  EmailApproveSendCommand,
  EmailConnectCommand,
  HostCommand,
  ImConfigSyncCommand,
  ImQrStartCommand,
  LocalClonesTeardownRemoteCommand,
  LocalTriggerCommand,
  MachineAccountsManageCommand,
  MachineUpdateRuntimeCommand,
  PiiCommand,
} from "@alook/shared";
import { formatHandle } from "@alook/shared/lib/discriminator";
import {
  OWNER_MSG_SIG_CAPABILITY,
  OWNER_SIG_ENFORCED_CAPABILITY,
  OWNER_SIG_VERIFY_CAPABILITY,
  normalizeOwnerSignedPayload,
  type OwnerAuthErrorCode,
  type OwnerAuthScope,
} from "@alook/shared/owner-auth";
import type { MachineE2eeKeyPair } from "../clones/e2ee.js";
import {
  E2EE_KEY_MISMATCH_ACTIONABLE_ERROR,
  E2EE_KEY_PIN_MISMATCH_CODE,
  E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_PIN_STORE_CORRUPT_ERROR,
  E2eeTrustStoreError,
  tunnelErrFrame,
  type PeerKeyPinStore,
  type TunnelReplayGuard,
} from "../clones/e2ee-trust.js";
import { isValidBotPiiId } from "../pii/store.js";
import {
  isValidLocalMachineId,
  type MachineTunnelReqFrame,
  type MachineTunnelResFrame,
  type Message,
} from "../server/contract.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import {
  OwnerMessageTrust,
  sanitizeHistoryJsonBody,
  signOutboundBotMessageBuffer,
  tagPinnedServerFields,
  tagServerText,
  type OwnerMessageVerifyOpts,
} from "./owner-message-trust.js";
import { fetchSchedulesForSeed, type SchedulePinPatch } from "./owner-schedule-ledger.js";
import {
  createOwnerRevocationSyncController,
  type RevocationSyncControllerOpts,
} from "./owner-revocation-sync.js";
import {
  OwnerTrustStore,
  stripPrivateMachineAuth,
  type OwnerBotProfilePin,
  type OwnerImPolicyCeiling,
  type OwnerTrustMutationResult,
  type OwnerVerifyCommandResult,
} from "./owner-trust-store.js";

export const LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV = "ALOOK_DESKTOP_NATIVE_REBIND_SECRET";
export const LOCAL_BRIDGE_NATIVE_REBIND_HEADER = "x-alook-native-rebind-secret";
const MIN_NATIVE_REBIND_SECRET_LEN = 32;

function isNativeRebindAuthorized(
  req: Pick<http.IncomingMessage, "headers">,
  secretOrEnv: string | Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const expected = (typeof secretOrEnv === "string" ? secretOrEnv : secretOrEnv[LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV])
    ?.trim();
  if (!expected || expected.length < MIN_NATIVE_REBIND_SECRET_LEN) return false;
  const raw = req.headers[LOCAL_BRIDGE_NATIVE_REBIND_HEADER];
  const supplied = Array.isArray(raw) ? raw[0] : raw;
  if (typeof supplied !== "string" || !supplied) return false;
  const a = Buffer.from(supplied, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.byteLength === b.byteLength && crypto.timingSafeEqual(a, b);
}

export type DaemonWsIngressPolicy =
  | "owner_signed_control"
  | "owner_clamped_or_filtered"
  | "peer_e2ee_tunnel"
  | "untrusted_server_event"
  | "bodiless_wake_or_lifecycle";

export const PROXY_OWNER_INGRESS_POLICIES = [
  "owner_signed_messages_inbox",
  "owner_sanitized_history",
  "owner_clamped_sync",
  "public_or_self_state",
] as const;
export type ProxyOwnerIngressPolicy = (typeof PROXY_OWNER_INGRESS_POLICIES)[number];
const VALID_PROXY_INGRESS_SET = new Set<string>(PROXY_OWNER_INGRESS_POLICIES);

/** Compile-time exhaustive ingress classification covering EVERY `HostCommand["type"]`. */
export const HOST_COMMAND_INGRESS_POLICY = {
  "pii:manage": "owner_signed_control",
  "accounts:manage": "owner_signed_control",
  "im:config_sync": "owner_signed_control",
  "im:qr_start": "owner_signed_control",
  "email:connect": "owner_signed_control",
  "email:approve_send": "owner_signed_control",
  "bot:added": "owner_signed_control",
  "local_clones:teardown_remote": "owner_signed_control",
  "local_triggers:manage": "owner_signed_control",
  "owner:revocation_list": "owner_signed_control",
  "diagnostics:collect": "owner_signed_control",
  "machine:update": "owner_signed_control",
  "machine:update_runtime": "owner_signed_control",
  "machine:tunnel_req": "peer_e2ee_tunnel",
  "bot:updated": "owner_clamped_or_filtered",
  "bot:removed": "owner_clamped_or_filtered",
  "sidechat:renamed": "owner_clamped_or_filtered",
  "agent:event": "untrusted_server_event",
  "machine:heartbeat": "bodiless_wake_or_lifecycle",
  "runtime:discover_models": "bodiless_wake_or_lifecycle",
  "agent:wake": "bodiless_wake_or_lifecycle",
  "agent:stop": "bodiless_wake_or_lifecycle",
  "agent:interrupt": "bodiless_wake_or_lifecycle",
  "agent:reset": "bodiless_wake_or_lifecycle",
  "agent:nap": "bodiless_wake_or_lifecycle",
  "agent:model_switch": "bodiless_wake_or_lifecycle",
  "agent:runtime_config_update": "bodiless_wake_or_lifecycle",
  "machine:reset_all": "bodiless_wake_or_lifecycle",
  "machine:refresh": "bodiless_wake_or_lifecycle",
  "machine:stop": "bodiless_wake_or_lifecycle",
  "sidechat:deleted": "bodiless_wake_or_lifecycle",
} as const satisfies Record<HostCommand["type"], DaemonWsIngressPolicy>;

export type DaemonWsIngressGateResult<T extends HostCommand = HostCommand> =
  | {
    ok: true;
    policy: DaemonWsIngressPolicy;
    command: T;
    mode?: "unpinned" | "enforced";
    destructiveAllowed?: boolean;
  }
  | { ok: false; policy: DaemonWsIngressPolicy | "unknown_denied"; code: OwnerAuthErrorCode; error: string };

export type DaemonHttpIngressGateResult =
  | { ok: true; policy: ProxyOwnerIngressPolicy }
  | { ok: false; code: "OWNER_SIG_REQUIRED"; error: string };

export interface LocalTrustRequestOutcome {
  status: number;
  body: Record<string, unknown>;
  readyChanged?: boolean;
  trustRootChanged?: boolean;
}

export interface TunnelIngressCheckDeps {
  selfMachineId?: string;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  replayGuard?: TunnelReplayGuard;
  hasLocalBot: (agentId: string) => boolean;
  isAllowedRemoteBot?: (agentId: string) => boolean | Promise<boolean>;
  isAllowedPeerMachine?: (machineId: string) => boolean | Promise<boolean>;
  authPrechecked?: boolean;
  logWarn?: (msg: string, fields?: Record<string, unknown>) => void;
}

export async function gateRemoteTunnelIngress(
  cmd: MachineTunnelReqFrame,
  deps: TunnelIngressCheckDeps,
): Promise<MachineTunnelResFrame | null> {
  if (!deps.authPrechecked) {
    if (cmd.kind !== "rpc") return tunnelErrFrame(cmd.requestId, 400, "INVALID_TUNNEL", "invalid tunnel rpc frame");
    if (deps.hasLocalBot(cmd.agentId) || (deps.selfMachineId && cmd.sourceMachineId === deps.selfMachineId)) {
      return tunnelErrFrame(cmd.requestId, 400, "SELF_MACHINE_FORBIDDEN", "cannot tunnel to bot's own machine");
    }
    if (!isValidLocalMachineId(cmd.sourceMachineId)) {
      return tunnelErrFrame(cmd.requestId, 400, "INVALID_TUNNEL", "invalid source machine id");
    }
    const botAllowed = isValidBotPiiId(cmd.agentId)
      && (deps.isAllowedRemoteBot ? await deps.isAllowedRemoteBot(cmd.agentId) : false);
    if (!botAllowed) {
      deps.logWarn?.("rejected unauthorized remote computer tunnel RPC", {
        agentId: cmd.agentId, sourceMachineId: cmd.sourceMachineId,
      });
      return tunnelErrFrame(
        cmd.requestId,
        403,
        "REMOTE_BOT_FORBIDDEN",
        "Remote machine access is not enabled for this bot on this machine.",
      );
    }
    if (deps.isAllowedPeerMachine && !(await deps.isAllowedPeerMachine(cmd.sourceMachineId))) {
      deps.logWarn?.("rejected unauthorized peer machine remote computer tunnel RPC", {
        agentId: cmd.agentId, sourceMachineId: cmd.sourceMachineId,
      });
      return tunnelErrFrame(
        cmd.requestId, 403, "REMOTE_MACHINE_FORBIDDEN", "Source machine is not authorized for remote execution.",
      );
    }
  }
  if (!deps.peerKeyPinStore || !deps.replayGuard || !deps.e2eeKey) {
    return tunnelErrFrame(cmd.requestId, 503, "tunnel_unavailable", "remote E2EE trust store unavailable");
  }
  try {
    if (!deps.peerKeyPinStore.check(cmd.agentId, cmd.sourceMachineId, cmd.sourcePubKey, true).ok) {
      deps.logWarn?.("rejected remote computer tunnel RPC due to E2EE key pin mismatch", {
        agentId: cmd.agentId, sourceMachineId: cmd.sourceMachineId,
      });
      return tunnelErrFrame(cmd.requestId, 403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_MISMATCH_ACTIONABLE_ERROR);
    }
  } catch (err) {
    deps.logWarn?.("rejected remote computer tunnel RPC due to unreadable E2EE pin store", {
      agentId: cmd.agentId, sourceMachineId: cmd.sourceMachineId, error: String(err),
    });
    return err instanceof E2eeTrustStoreError
      ? tunnelErrFrame(cmd.requestId, 503, err.code, err.message)
      : tunnelErrFrame(cmd.requestId, 503, E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR);
  }
  return null;
}

const normSender = (s: string): string => s.trim().replace(/^@/, "").toLowerCase();

function isImConfigSyncWidening(
  prev: Pick<
    DaemonImTriggerConfig,
    "provider" | "enabled" | "name" | "accessPolicy" | "allowedSenders" | "instruction"
    | "accountEmail" | "folderOrLabel" | "outboundPolicy" | "readScope"
  > | undefined,
  cmd: ImConfigSyncCommand,
): boolean {
  if (cmd.action === "delete" || cmd.action === "allow_sender") return true;
  if (cmd.action === "set_enabled") return cmd.enabled === true && !prev?.enabled;
  if (!prev || cmd.provider !== prev.provider) return true;
  if ((cmd.enabled ?? prev.enabled) && !prev.enabled) return true;
  if (cmd.name !== undefined && cmd.name !== prev.name) return true;
  if (cmd.accessPolicy === "anyone" && prev.accessPolicy !== "anyone") return true;
  if (cmd.outboundPolicy === "auto_send" && prev.outboundPolicy !== "auto_send") return true;
  if (cmd.readScope === "folder" && prev.readScope !== "folder") return true;
  if (cmd.accountEmail !== undefined && cmd.accountEmail !== (prev.accountEmail ?? null)) return true;
  if (cmd.allowedSenders !== undefined) {
    const prevSet = new Set(prev.allowedSenders.map(normSender));
    if (cmd.allowedSenders.some((s) => !prevSet.has(normSender(s)))) return true;
  }
  if (cmd.folderOrLabel !== undefined && (cmd.readScope ?? prev.readScope) === "folder"
    && cmd.folderOrLabel !== prev.folderOrLabel) return true;
  return cmd.instruction !== undefined && cmd.instruction !== prev.instruction;
}

type GuardSpec = { scope: OwnerAuthScope; payload: unknown; alts?: unknown[]; requireMachineId?: boolean };
const CONTROL_SPECS: Readonly<
  Record<string, (store: OwnerTrustStore, cmd: HostCommand, prevIm?: DaemonImTriggerConfig) => GuardSpec | null>
> = {
  "pii:manage": (_s, raw) => {
    const c = raw as PiiCommand;
    return c.operation.action === "remove" || (c.operation.action === "setEnabled" && !c.operation.enabled)
      ? { scope: "pii:manage", payload: { type: "pii:manage", botId: c.botId, operation: c.operation } } : null;
  },
  "local_triggers:manage": (_s, raw) => {
    const c = raw as LocalTriggerCommand;
    return c.operation.action === "list"
      ? null
      : {
          scope: "local_triggers:manage",
          payload: { type: "local_triggers:manage", botId: c.botId, operation: c.operation },
        };
  },
  "accounts:manage": (_s, raw) => {
    const c = raw as MachineAccountsManageCommand;
    return c.operation.type === "list"
      ? null
      : { scope: "accounts:manage", payload: { type: "accounts:manage", operation: c.operation } };
  },
  "email:approve_send": (_s, raw) => {
    const { botId, approvalId, decision, digest } = raw as EmailApproveSendCommand;
    return {
      scope: "email:approve_send",
      payload: { type: "email:approve_send", botId, approvalId, decision, digest },
    };
  },
  "email:connect": (_s, raw) => {
    const { botId, triggerId, provider, accountEmail } = raw as EmailConnectCommand;
    return { scope: "email:connect", payload: { type: "email:connect", botId, triggerId, provider, accountEmail } };
  },
  "im:qr_start": (_s, raw) => {
    const { botId, triggerId, provider } = raw as ImQrStartCommand;
    return { scope: "im:qr_start", payload: { type: "im:qr_start", botId, triggerId, provider } };
  },
  "local_clones:teardown_remote": (_s, raw) => ({
    scope: "local_clones:teardown_remote",
    payload: { type: "local_clones:teardown_remote", agentId: (raw as LocalClonesTeardownRemoteCommand).agentId },
    requireMachineId: false,
  }),
  "diagnostics:collect": (_s, raw) => {
    const { agentId, reportId, clientNonce } = raw as DiagnosticCollectCommand;
    return clientNonce
      ? {
          scope: "diagnostics:collect",
          payload: { type: "diagnostics:collect", agentId, clientNonce },
          alts: [{ type: "diagnostics:collect", reportId, agentId }],
        }
      : { scope: "diagnostics:collect", payload: { type: "diagnostics:collect", reportId, agentId } };
  },
  "machine:update": (store) => ({
    scope: "machine:update",
    payload: { type: "machine:update", machineId: store.machineId },
  }),
  "machine:update_runtime": (store, raw) => ({
    scope: "machine:update",
    payload: {
      type: "machine:update_runtime",
      machineId: store.machineId,
      runtimeId: (raw as MachineUpdateRuntimeCommand).runtimeId,
    },
  }),
  "bot:added": (_s, raw) => {
    const c = raw as Extract<HostCommand, { type: "bot:added" }>;
    return {
      scope: "bot:bind",
      payload: {
        type: "bot:added", botId: c.botId, name: c.name ?? "",
        ...(c.description !== undefined ? { description: c.description } : {}),
        ...(c.seedMemoryMd !== undefined ? { seedMemoryMd: c.seedMemoryMd } : {}),
      },
    };
  },
  "im:config_sync": (store, raw, prevIm) => {
    const c = raw as ImConfigSyncCommand;
    const prev = store.isPinned() ? store.getAuthorizedImPolicy(c.botId, c.triggerId) : prevIm;
    if (!isImConfigSyncWidening(prev, c)) return null;
    if (c.action === "allow_sender" || c.action === "set_enabled" || c.action === "delete") {
      const { ownerAuth: _o, ...rest } = c;
      return { scope: "im:policy", payload: rest };
    }
    const { type: _t, triggerId, ownerAuth: _o, name, ...base } = c;
    const withName = name !== undefined ? { ...base, name } : base;
    const alts = [
      ...(name !== undefined ? [normalizeOwnerSignedPayload({ type: "im:config_sync", ...base, triggerId })] : []),
      ...(!prev
        ? [
            normalizeOwnerSignedPayload({ type: "im:config_sync", ...withName }),
            ...(name !== undefined ? [normalizeOwnerSignedPayload({ type: "im:config_sync", ...base })] : []),
          ]
        : []),
    ];
    return {
      scope: "im:policy",
      payload: normalizeOwnerSignedPayload({ type: "im:config_sync", ...withName, triggerId }),
      ...(alts.length > 0 ? { alts } : {}),
    };
  },
};

/** Single unified 4-boundary + egress security gateway for a daemon process. */
export class DaemonGateway {
  private readonly msgTrust?: OwnerMessageTrust;
  private readonly getPrevImConfig?: (botId: string, triggerId: string) => DaemonImTriggerConfig | undefined;
  private readonly nativeRebindSecret?: string;
  private readonly onTelemetry?: (event: DaemonOpEvent) => void;

  constructor(
    private readonly store?: OwnerTrustStore,
    opts?: {
      getPrevImConfig?: (botId: string, triggerId: string) => DaemonImTriggerConfig | undefined;
      nativeRebindSecret?: string;
      onTelemetry?: (event: DaemonOpEvent) => void;
      now?: () => number;
    },
  ) {
    this.msgTrust = store ? new OwnerMessageTrust(store, opts?.now ? { now: opts.now } : undefined) : undefined;
    this.getPrevImConfig = opts?.getPrevImConfig;
    this.nativeRebindSecret = opts?.nativeRebindSecret;
    this.onTelemetry = opts?.onTelemetry;
  }

  private emitReject(name: string, target: string, errorCode: string): void {
    try { this.onTelemetry?.({ kind: "operation", name, target, outcome: "error", errorCode }); } catch {}
  }

  private emitOk(name: string, target?: string, durationMs?: number, value?: number): void {
    try {
      this.onTelemetry?.({
        kind: "operation",
        name,
        ...(target ? { target } : {}),
        outcome: "ok",
        ...(durationMs !== undefined ? { durationMs: Math.max(0, Math.round(durationMs)) } : {}),
        ...(value !== undefined ? { value } : {}),
      });
    } catch {}
  }

  isPinned(): boolean { return this.store?.isPinned() === true; }
  hasValidLocalRevocationList(nowMs?: number): boolean {
    return this.store?.hasValidLocalRevocationList(nowMs) === true;
  }
  tagPinnedServerFields(body: Record<string, unknown>, kind: "properties" | "channels"): boolean {
    return this.isPinned() ? tagPinnedServerFields(body, kind) : false;
  }
  getPinnedOwnerHandle(): string | undefined {
    const st = this.store?.getStatus();
    return st?.pinned && !("corrupt" in st) ? st.trust.ownerHandle : undefined;
  }

  getReadySecurityFields(): {
    capabilities: string[];
    machineBotKeyId?: string;
    machineBotPubKey?: string;
    machineBotCertExpiresAt?: number;
  } {
    const capabilities: string[] = [OWNER_SIG_VERIFY_CAPABILITY, OWNER_MSG_SIG_CAPABILITY];
    if (this.store?.isPinned()) capabilities.push(OWNER_SIG_ENFORCED_CAPABILITY);
    const ma = this.store?.ensureMachineAuthKey() ?? this.store?.getMachineAuthPublicInfo();
    return {
      capabilities,
      ...(ma
        ? {
            machineBotKeyId: ma.keyId,
            machineBotPubKey: ma.pubKey,
            ...(ma.certExpiresAt !== undefined ? { machineBotCertExpiresAt: ma.certExpiresAt } : {}),
          }
        : {}),
    };
  }

  // ── Boundary 2: Cloud Background Sync ──
  filterSyncedBots<T extends { id: string }>(bots: readonly T[]): T[] {
    return this.store?.isPinned() ? bots.filter((b) => this.store!.isBotAuthorized(b.id)) : [...bots];
  }
  getAuthorizedBotProfile(botId: string): OwnerBotProfilePin | undefined {
    return this.store?.isPinned() ? this.store.getAuthorizedBotProfile(botId) : undefined;
  }
  recordSyncedBot(botId: string, profile?: { name?: string; description?: string; discriminator?: string }): void {
    if (this.store?.isPinned()) this.store.recordAuthorizedBot(botId, profile);
  }
  removeSyncedBot(botId: string, opts?: { deleted?: boolean }): void {
    if (!this.store?.isPinned() || opts?.deleted) this.store?.removeAuthorizedBot(botId);
  }
  applyRevocationSync(rawList: unknown): OwnerTrustMutationResult | null {
    return this.store ? this.store.applyRevocationList(rawList) : null;
  }

  createRevocationSyncController(
    opts: RevocationSyncControllerOpts,
  ): { start: (fromLocalBootstrap?: boolean) => void; clear: () => void } {
    return createOwnerRevocationSyncController(this.store, this.onTelemetry, opts);
  }
  clampImTriggers(triggers: readonly DaemonImTriggerConfig[]): DaemonImTriggerConfig[] {
    return this.store ? this.store.clampImTriggersForPullSync(triggers) : [...triggers];
  }
  applyAuthorizedImDelta(
    botId: string,
    triggerId: string,
    delta: { action: "allow_sender"; senderId: string } | { action: "set_enabled"; enabled: boolean },
  ): OwnerImPolicyCeiling | null {
    return this.store?.applyAuthorizedImDelta(botId, triggerId, delta) ?? null;
  }
  recordAuthorizedImPolicy(trigger: DaemonImTriggerConfig): void {
    if (this.store?.isPinned()) this.store.recordAuthorizedImPolicy(trigger);
  }
  removeAuthorizedImPolicy(botId: string, triggerId: string): void {
    this.store?.removeAuthorizedImPolicy(botId, triggerId);
  }
  needsScheduleSeed(): boolean {
    return this.store?.needsScheduleSeed() === true;
  }
  recordAuthorizedSchedule(botId: string, scheduleId: string, patch: SchedulePinPatch, isCreate: boolean): void {
    if (this.store?.isPinned()) this.store.recordAuthorizedSchedule(botId, scheduleId, patch, isCreate);
  }
  removeAuthorizedSchedule(botId: string, scheduleId: string): void {
    this.store?.removeAuthorizedSchedule(botId, scheduleId);
  }
  async seedExistingSchedulesFromCloud(
    apiBaseUrl: string,
    botIds: readonly string[],
    getRunnerKey: (botId: string) => string | undefined,
    shouldMarkSeeded: () => boolean = () => true,
  ): Promise<boolean> {
    if (!this.store?.needsScheduleSeed()) return true;
    if (botIds.length === 0) {
      if (!shouldMarkSeeded()) return false;
      this.store.seedAuthorizedSchedules([], true);
      return true;
    }
    const { items, allOk } = await fetchSchedulesForSeed(apiBaseUrl, botIds, getRunnerKey);
    const canMark = allOk && shouldMarkSeeded();
    if (items.length > 0 || canMark) this.store.seedAuthorizedSchedules(items, canMark);
    return canMark;
  }

  // ── Boundary 3: Bot HTTP & Cross-Machine Tunnel Ingress / Egress ──
  verifyInboxMessages(messages: readonly Message[], opts?: Omit<OwnerMessageVerifyOpts, "deferFlush">): Message[] {
    if (!this.msgTrust) return [...messages];
    const pinned = this.isPinned();
    const t0 = pinned ? performance.now() : 0;
    const out = this.msgTrust.verifyInboxMessages(messages, {
      ...opts,
      onDrop: (info) => {
        this.emitReject("owner_auth.inbox_drop", info.kind, info.code);
        opts?.onDrop?.(info);
      },
    });
    if (pinned) {
      const verifiedCount = out.filter((m) => m.relation === "owner" || m.relation === "household_bot").length;
      if (verifiedCount > 0) {
        this.emitOk("owner_auth.inbox_verify", "inbox_pull", performance.now() - t0, verifiedCount);
      }
    }
    return out;
  }
  recordInboxAckedCursors(agentId: string, cursors: ReadonlyArray<{ channel: string; seq: number }>): void {
    this.store?.recordInboxAckedCursors(agentId, cursors);
  }
  sanitizeHistoryJsonBody(
    body: Record<string, unknown>,
  ): { ok: true; changed: boolean } | { ok: false; error: string } {
    return sanitizeHistoryJsonBody(body, this.isPinned());
  }

  recordTunnelIngressReject(code: string): void {
    this.emitReject("owner_auth.tunnel_reject", "ingress", code);
  }

  async gateTunnelIngress(
    cmd: MachineTunnelReqFrame,
    deps: TunnelIngressCheckDeps,
  ): Promise<MachineTunnelResFrame | null> {
    const err = await gateRemoteTunnelIngress(cmd, deps);
    if (err) this.emitReject("owner_auth.tunnel_reject", "ingress", err.code ?? "INVALID_TUNNEL");
    return err;
  }

  gateTunnelEgress(args: {
    agentId: string;
    targetMachineId: string;
    selfMachineId?: string;
  }): { ok: true } | { ok: false; status: number; code: string; error: string } {
    if (!isValidLocalMachineId(args.targetMachineId)) {
      this.emitReject("owner_auth.tunnel_reject", "egress", "INVALID_TUNNEL");
      return { ok: false, status: 400, code: "INVALID_TUNNEL", error: "invalid target machine id" };
    }
    if (args.selfMachineId && args.targetMachineId === args.selfMachineId) {
      this.emitReject("owner_auth.tunnel_reject", "egress", "SELF_MACHINE_FORBIDDEN");
      return { ok: false, status: 400, code: "SELF_MACHINE_FORBIDDEN", error: "cannot tunnel to bot's own machine" };
    }
    if (this.store?.isPinned() && !this.store.isBotAuthorized(args.agentId)) {
      this.emitReject("owner_auth.tunnel_reject", "egress", "OWNER_SIG_REQUIRED");
      return { ok: false, status: 403, code: "OWNER_SIG_REQUIRED", error: "bot is not authorized on pinned daemon" };
    }
    return { ok: true };
  }

  clampWebhooksList(webhooks: readonly unknown[], defaultBotId: string): { webhooks: unknown[]; modified: boolean } {
    if (!this.store?.isPinned()) return { webhooks: [...webhooks], modified: false };
    const nextWebhooks: unknown[] = [];
    let modified = false;
    for (const item of webhooks) {
      const w = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
      if (!w || (w.provider !== "wechat" && w.provider !== "gmail") || typeof w.id !== "string") {
        nextWebhooks.push(item);
        continue;
      }
      const [clamped] = this.store.clampImTriggersForPullSync([{
        triggerId: w.id,
        botId: typeof w.botId === "string" ? w.botId : defaultBotId,
        provider: w.provider,
        name: typeof w.name === "string" ? w.name : "",
        enabled: w.enabled === true,
        accessPolicy: w.accessPolicy === "anyone" ? "anyone" : "allowlist",
        allowedSenders: Array.isArray(w.allowedSenders)
          ? w.allowedSenders.filter((s): s is string => typeof s === "string") : [],
        instruction: typeof w.instruction === "string" ? w.instruction : "",
        ...(w.accountEmail !== undefined ? { accountEmail: w.accountEmail as string | null } : {}),
        ...(typeof w.folderOrLabel === "string" ? { folderOrLabel: w.folderOrLabel } : {}),
        ...(w.outboundPolicy === "auto_send" || w.outboundPolicy === "approval_required"
          ? { outboundPolicy: w.outboundPolicy } : {}),
        ...(w.readScope === "folder" || w.readScope === "allowed_senders" ? { readScope: w.readScope } : {}),
      }]);
      modified = true;
      if (!clamped) continue;
      const { triggerId: _tid, botId: _bid, provider: _p, ...fields } = clamped;
      nextWebhooks.push({ ...w, ...fields });
    }
    return { webhooks: nextWebhooks, modified };
  }

  signOutboundBotMessage(params: {
    body: Buffer;
    botSelfHandle?: string;
    isForward?: boolean;
    nowMs?: number;
  }): Buffer {
    return signOutboundBotMessageBuffer({ ...params, ownerTrustStore: this.store });
  }

  gateHttpIngress(route: { ownerIngress?: unknown } | null | undefined): DaemonHttpIngressGateResult {
    const policy = route?.ownerIngress;
    if (typeof policy !== "string" || !VALID_PROXY_INGRESS_SET.has(policy)) {
      this.emitReject("owner_auth.http_reject", "unclassified_route", "OWNER_SIG_REQUIRED");
      return {
        ok: false,
        code: "OWNER_SIG_REQUIRED",
        error: "Unclassified proxy route rejected by default-deny HTTP ingress.",
      };
    }
    return { ok: true, policy: policy as ProxyOwnerIngressPolicy };
  }

  // ── Boundary 4: Local Bridge Trust Management ──
  handleLocalTrustRequest(args: {
    method: string;
    pathname: string;
    req: Pick<http.IncomingMessage, "headers">;
    record?: Record<string, unknown>;
    daemonOwnerUserId?: string;
    getSeeds?: () => {
      seedBotIds: string[];
      seedBotProfiles?: Record<string, OwnerBotProfilePin>;
      seedImTriggers: DaemonImTriggerConfig[];
    };
  }): LocalTrustRequestOutcome {
    const store = this.store;
    if (!store) return { status: 404, body: { error: "owner trust store unavailable" } };
    if (args.method === "GET" && args.pathname === "/v1/owner-trust/status") {
      const st = store.getStatus();
      const safeStatus = st.pinned && !("corrupt" in st) ? { ...st, trust: stripPrivateMachineAuth(st.trust) } : st;
      return { status: 200, body: { ...safeStatus, machineAuth: store.getMachineAuthPublicInfo() } };
    }
    if (args.method !== "POST" || !args.record) return { status: 404, body: { error: "not found" } };
    const t0 = performance.now();
    const { record } = args;
    const daemonOwner = args.daemonOwnerUserId?.trim() ?? "";
    const bodyOwner = typeof record.ownerUserId === "string" ? record.ownerUserId.trim() : "";
    let outcome: OwnerTrustMutationResult;
    let readyChanged = false;
    let trustRootChanged = false;
    if (args.pathname === "/v1/owner-trust/bootstrap" || args.pathname === "/v1/owner-trust/rebind") {
      if (bodyOwner && daemonOwner) {
        const a = Buffer.from(bodyOwner, "utf8");
        const b = Buffer.from(daemonOwner, "utf8");
        if (a.byteLength !== b.byteLength || !crypto.timingSafeEqual(a, b)) {
          this.emitReject("owner_auth.bridge_reject", args.pathname, "OWNER_USER_MISMATCH");
          return { status: 403, body: { ok: false, code: "OWNER_USER_MISMATCH", error: "ownerUserId mismatch" } };
        }
      }
      const seeds = args.getSeeds?.();
      const ownerHandle = typeof record.ownerHandle === "string" ? record.ownerHandle.trim() : "";
      const common = {
        ownerUserId: bodyOwner || daemonOwner,
        ...(ownerHandle ? { ownerHandle } : {}),
        ...(record.revocationList !== undefined ? { revocationList: record.revocationList } : {}),
        ...(seeds
          ? {
              seedBotIds: seeds.seedBotIds,
              seedImTriggers: seeds.seedImTriggers,
              ...(seeds.seedBotProfiles ? { seedBotProfiles: seeds.seedBotProfiles } : {}),
            }
          : {}),
      };
      const rawPub = typeof record.ownerRootPubKey === "string" ? record.ownerRootPubKey.trim() : "";
      const rawNewPub = typeof record.newOwnerRootPubKey === "string" ? record.newOwnerRootPubKey.trim() : "";
      outcome = args.pathname === "/v1/owner-trust/bootstrap"
        ? store.bootstrap({ ...common, ownerRootPubKey: rawPub })
        : store.rebind({
            ...common,
            newOwnerRootPubKey: rawNewPub,
            oldRootAuth: record.ownerAuth,
            nativeConfirmed: isNativeRebindAuthorized(args.req, this.nativeRebindSecret ?? process.env),
          });
      readyChanged = outcome.ok;
      trustRootChanged = outcome.ok;
      if (outcome.ok) store.ensureMachineAuthKey();
    } else if (args.pathname === "/v1/owner-trust/machine-cert") {
      outcome = store.installMachineBotCert("cert" in record ? record.cert : record);
      readyChanged = outcome.ok;
    } else if (args.pathname === "/v1/owner-trust/revoke") {
      outcome = store.applyRevocationList("revocationList" in record ? record.revocationList : record);
    } else {
      return { status: 404, body: { error: "not found" } };
    }
    if (!outcome.ok) {
      this.emitReject("owner_auth.bridge_reject", args.pathname, outcome.code);
      return { status: outcome.status, body: { ok: false, code: outcome.code, error: outcome.error } };
    }
    this.emitOk("owner_auth.bridge_sync", args.pathname, performance.now() - t0);
    const latest = store.getStatus();
    const trust = latest.pinned && !("corrupt" in latest)
      ? stripPrivateMachineAuth(latest.trust) : stripPrivateMachineAuth(outcome.trust);
    return {
      status: 200,
      body: { ok: true, trust, machineAuth: store.getMachineAuthPublicInfo() },
      readyChanged,
      trustRootChanged,
    };
  }

  // ── Boundary 1: Cloud Machine WS Ingress ──
  gateWsCommand<T extends HostCommand>(
    command: T,
    opts?: { prevImConfig?: DaemonImTriggerConfig; managedSlotUpdate?: boolean },
  ): DaemonWsIngressGateResult<T> {
    const reject = (
      policy: DaemonWsIngressPolicy | "unknown_denied",
      code: OwnerAuthErrorCode,
      error: string,
      target: string,
    ): DaemonWsIngressGateResult<T> => {
      this.emitReject("owner_auth.ws_reject", target, code);
      return { ok: false, policy, code, error };
    };
    const cmdType = (command as { type?: unknown })?.type;
    if (typeof cmdType !== "string" || !Object.hasOwn(HOST_COMMAND_INGRESS_POLICY, cmdType)) {
      return reject(
        "unknown_denied",
        "OWNER_SIG_REQUIRED",
        `Unclassified HostCommand '${String(cmdType)}' rejected.`,
        "unknown_command",
      );
    }
    const policy = HOST_COMMAND_INGRESS_POLICY[cmdType as HostCommand["type"]];
    if (!this.store) return { ok: true, policy, command, mode: "unpinned", destructiveAllowed: true };
    const pinned = this.store.isPinned();

    if (policy === "bodiless_wake_or_lifecycle") {
      if (command.type === "agent:wake" && pinned && command.unreadNotice.channelName !== undefined) {
        return {
          ok: true, policy, mode: "enforced",
          command: { ...command, unreadNotice: { ...command.unreadNotice, channelName: "Owner DM thread" } },
        };
      }
      return { ok: true, policy, command, mode: pinned ? "enforced" : "unpinned" };
    }
    if (policy === "peer_e2ee_tunnel") return { ok: true, policy, command, mode: pinned ? "enforced" : "unpinned" };
    if (policy === "untrusted_server_event") {
      if (command.type === "agent:event" && pinned) {
        const isSchedule = command.launchId.startsWith("schrun_")
          || /^\[\s*scheduled\s+task/i.test(command.prompt.trimStart());
        if (isSchedule) {
          const t0 = performance.now();
          if (!this.store.verifyScheduledEvent(command.agentId, command.prompt)) {
            return reject(
              policy,
              "OWNER_SIG_REQUIRED",
              "Rejected untrusted or tampered scheduled task event.",
              cmdType,
            );
          }
          this.emitOk("owner_auth.ws_control", "schedule_event", performance.now() - t0);
          return {
            ok: true,
            policy,
            mode: "enforced",
            command: { ...command, seedMemoryMd: undefined, includeRecentContext: false },
          };
        }
        return {
          ok: true,
          policy,
          mode: "enforced",
          command: {
            ...command,
            prompt: tagServerText(command.prompt),
            seedMemoryMd: undefined,
            includeRecentContext: false,
          },
        };
      }
      return { ok: true, policy, command, mode: "unpinned" };
    }
    if (policy === "owner_clamped_or_filtered") {
      if (!pinned) return { ok: true, policy, command, mode: "unpinned", destructiveAllowed: true };
      if (command.type === "sidechat:renamed") {
        return reject(policy, "OWNER_SIG_REQUIRED", "Dropped unsigned sidechat:renamed while pinned.", cmdType);
      }
      if (command.type === "bot:updated") {
        if (!this.store.isBotAuthorized(command.botId)) {
          return reject(policy, "OWNER_SIG_REQUIRED", "Rejected bot:updated for unauthorized botId.", cmdType);
        }
        if (command.ownerAuth !== undefined) {
          const t0 = performance.now();
          const v = this.store.verifyCommand({
            envelope: command.ownerAuth,
            expectedScope: "bot:bind",
            expectedPayload: {
              type: "bot:updated", botId: command.botId,
              ...(command.name !== undefined ? { name: command.name } : {}),
              ...(command.description !== undefined ? { description: command.description } : {}),
            },
            requireMachineId: true,
          });
          if (!v.ok) return reject(policy, v.code, v.error, cmdType);
          this.emitOk("owner_auth.ws_control", cmdType, performance.now() - t0);
          return { ok: true, policy, command, mode: "enforced" };
        }
        const prof = this.store.getAuthorizedBotProfile(command.botId);
        return {
          ok: true,
          policy,
          mode: "enforced",
          command: prof
            ? {
                ...command,
                name: prof.name,
                description: prof.description,
                ...(prof.discriminator !== undefined ? { discriminator: prof.discriminator } : {}),
              }
            : command,
        };
      }
      if (command.type === "bot:removed") {
        if (command.reason !== "deleted") {
          return { ok: true, policy, command, mode: "enforced", destructiveAllowed: false };
        }
        if (command.ownerAuth !== undefined) {
          const t0 = performance.now();
          const v = this.store.verifyCommand({
            envelope: command.ownerAuth, expectedScope: "bot:delete",
            expectedPayload: { type: "bot:delete", botId: command.botId }, requireMachineId: true,
          });
          if (!v.ok) return reject(policy, v.code, v.error, cmdType);
          this.emitOk("owner_auth.ws_control", cmdType, performance.now() - t0);
          return { ok: true, policy, command, mode: "enforced", destructiveAllowed: true };
        }
        return {
          ok: true,
          policy,
          command: { ...command, reason: undefined },
          mode: "enforced",
          destructiveAllowed: false,
        };
      }
      return { ok: true, policy, command };
    }
    if (command.type === "owner:revocation_list") {
      const t0 = performance.now();
      const res = this.store.applyRevocationList(command.revocationList);
      if (!res.ok) return reject(policy, res.code, res.error, cmdType);
      this.emitOk("owner_auth.ws_control", cmdType, performance.now() - t0);
      return { ok: true, policy, command, mode: "enforced" };
    }
    if (command.type === "machine:update" && opts?.managedSlotUpdate === true) {
      return { ok: true, policy, command, mode: pinned ? "enforced" : "unpinned" };
    }
    const specBuilder = CONTROL_SPECS[command.type];
    if (!specBuilder) return reject(policy, "OWNER_SIG_REQUIRED", "Unhandled owner_signed_control command.", cmdType);
    const prevIm = opts?.prevImConfig ?? (
      command.type === "im:config_sync" ? this.getPrevImConfig?.(command.botId, command.triggerId) : undefined
    );
    const spec = specBuilder(this.store, command, prevIm);
    if (!spec) return { ok: true, policy, command, mode: "unpinned" };
    const t0 = pinned ? performance.now() : 0;
    const verdict: OwnerVerifyCommandResult = this.store.verifyCommand({
      envelope: (command as { ownerAuth?: unknown }).ownerAuth,
      expectedScope: spec.scope,
      expectedPayload: spec.payload,
      ...(spec.alts ? { alternateExpectedPayloads: spec.alts } : {}),
      requireMachineId: spec.requireMachineId ?? true,
    });
    if (!verdict.ok) return reject(policy, verdict.code, verdict.error, cmdType);
    if (verdict.mode === "enforced") this.emitOk("owner_auth.ws_control", cmdType, performance.now() - t0);
    return { ok: true, policy, command, mode: verdict.mode };
  }
}

export function buildOwnerTrustSeeds(
  botSync: {
    listBotIds(): string[];
    getBot(id: string): { name?: string; description?: string; discriminator?: string } | undefined;
  },
  listTriggerConfigs: () => DaemonImTriggerConfig[],
): {
  seedBotIds: string[];
  seedBotProfiles: Record<string, OwnerBotProfilePin>;
  seedImTriggers: DaemonImTriggerConfig[];
} {
  const seedBotIds = botSync.listBotIds();
  const seedBotProfiles: Record<string, OwnerBotProfilePin> = {};
  for (const id of seedBotIds) {
    const b = botSync.getBot(id);
    if (b?.name) {
      seedBotProfiles[id] = {
        name: b.name,
        ...(b.description !== undefined ? { description: b.description } : {}),
        ...(b.discriminator !== undefined ? { discriminator: b.discriminator } : {}),
      };
    }
  }
  return { seedBotIds, seedBotProfiles, seedImTriggers: listTriggerConfigs() };
}

export function resolveOwnerHandleForAgent(
  botSync: { getBot(id: string): { ownerName?: string; ownerDiscriminator?: string } | undefined },
  ownerGateway: Pick<DaemonGateway, "getPinnedOwnerHandle" | "isPinned"> | undefined,
  agentId: string,
): string | undefined {
  const bot = botSync.getBot(agentId);
  const synced = bot?.ownerName && bot?.ownerDiscriminator
    ? formatHandle(bot.ownerName, bot.ownerDiscriminator)
    : undefined;
  return synced ?? ownerGateway?.getPinnedOwnerHandle();
}

export function createDaemonOwnerGateway(opts: {
  ownerTrustStore?: OwnerTrustStore;
  daemonDir: string;
  machineId?: string;
  clockNow?: () => number;
  nativeRebindSecret?: string;
  getPrevImConfig: (botId: string, triggerId: string) => DaemonImTriggerConfig | undefined;
  onTelemetry: (event: DaemonOpEvent) => void;
}): DaemonGateway | undefined {
  const store = opts.ownerTrustStore ?? (opts.machineId
    ? new OwnerTrustStore({
      daemonDir: opts.daemonDir,
      machineId: opts.machineId,
      ...(opts.clockNow ? { now: opts.clockNow } : {}),
    })
    : undefined);
  if (!store) return undefined;
  return new DaemonGateway(store, {
    getPrevImConfig: opts.getPrevImConfig,
    ...(opts.nativeRebindSecret ? { nativeRebindSecret: opts.nativeRebindSecret } : {}),
    onTelemetry: opts.onTelemetry,
    ...(opts.clockNow ? { now: opts.clockNow } : {}),
  });
}
