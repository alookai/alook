import type * as http from "node:http";
import * as path from "node:path";
import type {
  OwnerSecurityBlockCategory, OwnerSecurityBlockEvent, OwnerSecurityBlockRingState,
} from "@alook/shared/owner-security-blocks";
import type {
  DaemonImTriggerConfig, DiagnosticCollectCommand, EmailApproveSendCommand, EmailConnectCommand,
  HostCommand, ImConfigSyncCommand, ImQrStartCommand, LocalClonesTeardownRemoteCommand,
  LocalTriggerCommand, MachineAccountsManageCommand, MachineUpdateRuntimeCommand, PiiCommand,
} from "@alook/shared";
import {
  OWNER_BOT_CERT_CAPABILITY, OWNER_MSG_SIG_CAPABILITY, OWNER_SIG_ENFORCED_CAPABILITY, OWNER_SIG_VERIFY_CAPABILITY,
  buildBotAddedPayloadCandidates, normalizeOwnerHandle, normalizeOwnerSignedPayload,
  type OwnerAuthErrorCode, type OwnerAuthScope,
} from "@alook/shared/owner-auth";
import type { MachineE2eeKeyPair } from "../clones/e2ee.js";
import {
  E2EE_KEY_MISMATCH_ACTIONABLE_ERROR, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_PIN_STORE_CORRUPT_ERROR, E2eeTrustStoreError, tunnelErrFrame,
  type PeerKeyPinStore, type TunnelReplayGuard,
} from "../clones/e2ee-trust.js";
import { parsePositiveSeq } from "../credentials/inbox-ack-beacon-store.js";
import {
  isValidLocalMachineId, sanitizePinnedUnreadNotice,
  type MachineTunnelReqFrame, type MachineTunnelResFrame, type Message,
} from "../server/contract.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import {
  OwnerMessageTrust, sanitizeHistoryJsonBody, signOutboundBotMessageBuffer,
  tagPinnedServerFields, tagServerText, type OwnerMessageVerifyOpts,
} from "./owner-message-trust.js";
import {
  verifyDurableBotProfileProof, verifyLiveBotUpdatedCommand, type DurableBotProfileSyncOutcome,
} from "./owner-profile-proof.js";
import { fetchSchedulesForSeed, type SchedulePinPatch } from "./owner-schedule-ledger.js";
import {
  KNOWN_LOCAL_TRUST_PATHS, LOCAL_BRIDGE_NATIVE_REBIND_HEADER, LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV,
  createOwnerRevocationSyncController, emitLocalTrustBridgeReject, isNativeRebindAuthorized,
  timingSafeEqualUtf8, watchOwnerTrustFile, type RevocationSyncControllerOpts,
} from "./owner-revocation-sync.js";
import {
  createOwnerBotCertController, verifyBotCertInstallWsCommand,
  type OwnerBotCertController, type OwnerBotCertControllerOpts,
} from "./owner-bot-cert-renew.js";
import { classifyWsCommandBlockCategory, OwnerSecurityBlockLog } from "./owner-security-block-log.js";
import {
  OwnerTrustStore, REPLY_MODE_RANK, pickImCeilingFields, stripPrivateMachineAuth, toMachineBotWireFields,
  type ImPolicyDelta, type OwnerBotProfilePin, type OwnerImPolicyCeiling,
  type OwnerTrustMutationResult, type OwnerVerifyCommandResult,
} from "./owner-trust-store.js";

export { emitLocalTrustBridgeReject, LOCAL_BRIDGE_NATIVE_REBIND_HEADER, LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV };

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
  "owner:bot_cert_challenge": "owner_signed_control",
  "owner:bot_cert_install": "owner_signed_control",
  "owner:bot_cert_reject": "owner_signed_control",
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
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  replayGuard?: TunnelReplayGuard;
  logWarn?: (msg: string, fields?: Record<string, unknown>) => void;
}

export async function gateRemoteTunnelIngress(
  cmd: MachineTunnelReqFrame,
  deps: TunnelIngressCheckDeps,
): Promise<MachineTunnelResFrame | null> {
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

const normSender = (s: string): string => normalizeOwnerHandle(s) ?? "";

function isImConfigSyncWidening(
  prev: Pick<
    DaemonImTriggerConfig,
    "provider" | "enabled" | "name" | "accessPolicy" | "allowedSenders" | "instruction"
    | "accountEmail" | "folderOrLabel" | "outboundPolicy" | "replyMode" | "readScope"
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
  if (REPLY_MODE_RANK[cmd.replyMode ?? "ask_first"] > REPLY_MODE_RANK[prev.replyMode ?? "ask_first"]) return true;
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
const ctrl = (
  scope: OwnerAuthScope,
  payload: unknown,
  extra?: Pick<GuardSpec, "alts" | "requireMachineId">,
): GuardSpec => ({ scope, payload, ...extra });

const CONTROL_SPECS: Readonly<
  Record<string, (store: OwnerTrustStore, cmd: HostCommand, prevIm?: DaemonImTriggerConfig) => GuardSpec | null>
> = {
  "pii:manage": (_s, raw) => {
    const c = raw as PiiCommand;
    return c.operation.action === "remove" || (c.operation.action === "setEnabled" && !c.operation.enabled)
      ? ctrl("pii:manage", { type: "pii:manage", botId: c.botId, operation: c.operation })
      : null;
  },
  "local_triggers:manage": (_s, raw) => {
    const c = raw as LocalTriggerCommand;
    return c.operation.action === "list"
      ? null
      : ctrl("local_triggers:manage", { type: "local_triggers:manage", botId: c.botId, operation: c.operation });
  },
  "accounts:manage": (_s, raw) => {
    const c = raw as MachineAccountsManageCommand;
    return c.operation.type === "list"
      ? null
      : ctrl("accounts:manage", { type: "accounts:manage", operation: c.operation });
  },
  "email:approve_send": (_s, raw) => {
    const { botId, approvalId, decision, digest } = raw as EmailApproveSendCommand;
    return ctrl("email:approve_send", { type: "email:approve_send", botId, approvalId, decision, digest });
  },
  "email:connect": (_s, raw) => {
    const { botId, triggerId, provider, accountEmail } = raw as EmailConnectCommand;
    return ctrl("email:connect", { type: "email:connect", botId, triggerId, provider, accountEmail });
  },
  "im:qr_start": (_s, raw) => {
    const { botId, triggerId, provider } = raw as ImQrStartCommand;
    return ctrl("im:qr_start", { type: "im:qr_start", botId, triggerId, provider });
  },
  "local_clones:teardown_remote": (_s, raw) => ctrl(
    "local_clones:teardown_remote",
    { type: "local_clones:teardown_remote", agentId: (raw as LocalClonesTeardownRemoteCommand).agentId },
    { requireMachineId: false },
  ),
  "diagnostics:collect": (_s, raw) => {
    const { agentId, reportId, clientNonce } = raw as DiagnosticCollectCommand;
    return clientNonce
      ? ctrl("diagnostics:collect", { type: "diagnostics:collect", agentId, clientNonce }, {
          alts: [{ type: "diagnostics:collect", reportId, agentId }],
        })
      : ctrl("diagnostics:collect", { type: "diagnostics:collect", reportId, agentId });
  },
  "machine:update": (store) => ctrl("machine:update", { type: "machine:update", machineId: store.machineId }),
  "machine:update_runtime": (store, raw) => ctrl("machine:update", {
    type: "machine:update_runtime",
    machineId: store.machineId,
    runtimeId: (raw as MachineUpdateRuntimeCommand).runtimeId,
  }),
  "bot:added": (_s, raw) => {
    const c = raw as Extract<HostCommand, { type: "bot:added" }>;
    const candidates = buildBotAddedPayloadCandidates({
      botId: c.botId,
      name: c.name ?? "",
      description: c.description,
      seedMemoryMd: c.seedMemoryMd,
    });
    return ctrl("bot:bind", candidates[0]!, candidates.length > 1 ? { alts: candidates.slice(1) } : undefined);
  },
  "im:config_sync": (store, raw, prevIm) => {
    const c = raw as ImConfigSyncCommand;
    const prev = store.isPinned() ? store.getAuthorizedImPolicy(c.botId, c.triggerId) : prevIm;
    if (!isImConfigSyncWidening(prev, c)) return null;
    if (c.action === "allow_sender" || c.action === "set_enabled" || c.action === "delete") {
      const { ownerAuth: _o, ...rest } = c;
      return ctrl("im:policy", rest);
    }
    const { type: _t, triggerId, ownerAuth: _o, name, ...base } = c;
    const withName = name !== undefined ? { ...base, name } : base;
    const normSync = (obj: Record<string, unknown>) =>
      normalizeOwnerSignedPayload({ type: "im:config_sync", ...obj } as ImConfigSyncCommand);
    const alts = [
      ...(name !== undefined ? [normSync({ ...base, triggerId })] : []),
      ...(!prev ? [normSync(withName), ...(name !== undefined ? [normSync(base)] : [])] : []),
    ];
    return ctrl("im:policy", normSync({ ...withName, triggerId }), alts.length > 0 ? { alts } : undefined);
  },
};

/** Single unified 4-boundary + egress security gateway for a daemon process. */
export class DaemonGateway {
  private readonly msgTrust?: OwnerMessageTrust;
  private readonly getPrevImConfig?: (botId: string, triggerId: string) => DaemonImTriggerConfig | undefined;
  private readonly nativeRebindSecret?: string;
  private readonly onTelemetry?: (event: DaemonOpEvent) => void;
  private readonly onMachineAuthRotated?: () => void;
  private readonly nowFn: () => number;
  private readonly blockLog?: OwnerSecurityBlockLog;
  private readonly reportedUnsignedDrift = new Map<string, string>();

  constructor(
    private readonly store?: OwnerTrustStore,
    opts?: {
      getPrevImConfig?: (botId: string, triggerId: string) => DaemonImTriggerConfig | undefined;
      nativeRebindSecret?: string;
      onTelemetry?: (event: DaemonOpEvent) => void;
      onMachineAuthRotated?: () => void;
      now?: () => number;
      machineLabel?: string;
      onSecurityBlock?: (item: OwnerSecurityBlockEvent) => void;
    },
  ) {
    this.msgTrust = store ? new OwnerMessageTrust(store, opts?.now ? { now: opts.now } : undefined) : undefined;
    this.getPrevImConfig = opts?.getPrevImConfig;
    this.nativeRebindSecret = opts?.nativeRebindSecret;
    this.onTelemetry = opts?.onTelemetry;
    this.onMachineAuthRotated = opts?.onMachineAuthRotated;
    this.nowFn = opts?.now ?? Date.now;
    if (store?.trustFilePath && store.machineId) {
      this.blockLog = new OwnerSecurityBlockLog({
        daemonDir: path.dirname(store.trustFilePath), machineId: store.machineId,
        machineLabel: opts?.machineLabel, now: this.nowFn, onEmit: opts?.onSecurityBlock,
      });
    }
  }

  setSecurityBlockEmitter(fn: ((item: OwnerSecurityBlockEvent) => void) | undefined): void {
    this.blockLog?.setOnEmit(fn);
  }
  listSecurityBlocks(): OwnerSecurityBlockRingState { return this.blockLog?.list() ?? { items: [], clearedBefore: 0 }; }
  clearSecurityBlocks(): { clearedBefore: number } { return this.blockLog?.clear() ?? { clearedBefore: this.nowFn() }; }

  private emitReject(
    name: string, target: string, errorCode: string,
    block?: { category: OwnerSecurityBlockCategory; targetLabel?: string; channelRef?: string; messageSeq?: number },
  ): void {
    try { this.onTelemetry?.({ kind: "operation", name, target, outcome: "error", errorCode }); } catch {}
    if (block && this.isPinned()) this.blockLog?.record({ ...block, errorCode });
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
  tagPinnedServerFields(body: Record<string, unknown>, kind: "properties" | "channels" | "schedules"): boolean {
    return this.isPinned() ? tagPinnedServerFields(body, kind) : false;
  }
  getPinnedOwnerHandle(): string | undefined {
    const st = this.store?.getStatus();
    return st?.pinned && !("corrupt" in st) ? st.trust.ownerHandle : undefined;
  }

  watchTrustFile(onChange: () => void, signal?: AbortSignal): () => void {
    return this.store ? watchOwnerTrustFile(this.store, onChange, signal) : () => {};
  }
  getReadySecurityFields(): {
    capabilities: string[];
    pinnedRootKeyId?: string;
    machineBotKeyId?: string;
    machineBotPubKey?: string;
    machineBotCertExpiresAt?: number;
  } {
    const capabilities: string[] = [OWNER_SIG_VERIFY_CAPABILITY, OWNER_MSG_SIG_CAPABILITY];
    const st = this.store?.getStatus();
    if (st?.pinned) {
      capabilities.push(OWNER_SIG_ENFORCED_CAPABILITY);
      if (!("corrupt" in st)) capabilities.push(OWNER_BOT_CERT_CAPABILITY);
    }
    const pinnedRootKeyId = st?.pinned && !("corrupt" in st) ? st.trust.rootKeyId : undefined;
    const ma = this.store?.ensureMachineAuthKey() ?? this.store?.getMachineAuthPublicInfo();
    return {
      capabilities,
      ...(pinnedRootKeyId ? { pinnedRootKeyId } : {}),
      ...toMachineBotWireFields(ma),
    };
  }

  // ── Boundary 2: Cloud Background Sync ──
  filterSyncedBots<T extends { id: string }>(bots: readonly T[]): T[] {
    return this.store?.isPinned() ? bots.filter((b) => this.store!.isBotAuthorized(b.id)) : [...bots];
  }
  getAuthorizedBotProfile(botId: string): OwnerBotProfilePin | undefined {
    return this.store?.isPinned() ? this.store.getAuthorizedBotProfile(botId) : undefined;
  }
  recordSyncedBot(
    botId: string,
    profile?: { name?: string; description?: string; discriminator?: string; profileSignedAt?: number },
  ): void {
    if (this.store?.isPinned()) this.store.recordAuthorizedBot(botId, profile);
  }
  syncDurableBotProfile(bot: {
    id: string;
    name: string;
    discriminator?: string;
    description?: string;
    seedMemoryMd?: string;
    profileOwnerAuth?: unknown;
  }): DurableBotProfileSyncOutcome {
    if (!this.store?.isPinned()) return { kind: "unpinned" };
    const t0 = performance.now();
    const outcome = verifyDurableBotProfileProof(this.store, bot, this.nowFn());
    const botLabel = () => this.store?.getAuthorizedBotProfile(bot.id)?.name;
    if (outcome.kind === "applied") {
      this.reportedUnsignedDrift.delete(bot.id);
      this.emitOk("owner_auth.bot_profile_sync", "pull_sync", performance.now() - t0);
    } else if (outcome.kind === "rejected") {
      this.emitReject("owner_auth.bot_profile_sync", "pull_sync", outcome.code, {
        category: "bot_settings", targetLabel: botLabel(),
      });
    } else if (outcome.kind === "unsigned_drift") {
      const sig = `${bot.name.trim()}\0${(bot.description ?? "").trim()}`;
      if (this.reportedUnsignedDrift.get(bot.id) !== sig) {
        this.reportedUnsignedDrift.set(bot.id, sig);
        this.emitReject("owner_auth.bot_profile_sync", "pull_sync_unsigned_drift", "OWNER_SIG_REQUIRED", {
          category: "bot_settings", targetLabel: botLabel(),
        });
      }
    } else if (outcome.kind === "unchanged") {
      this.reportedUnsignedDrift.delete(bot.id);
    }
    return outcome;
  }
  removeSyncedBot(botId: string, opts?: { deleted?: boolean; deletedAtMs?: number }): void {
    if (!this.store?.isPinned() || opts?.deleted) {
      const deletedAtMs = opts?.deleted ? Math.max(opts.deletedAtMs ?? 0, this.nowFn()) : undefined;
      this.store?.removeAuthorizedBot(botId, deletedAtMs);
    }
  }

  createRevocationSyncController(
    opts: RevocationSyncControllerOpts,
  ): { start: (fromLocalBootstrap?: boolean) => void; clear: () => void } {
    return createOwnerRevocationSyncController(this.store, this.onTelemetry, {
      onMachineAuthRotated: this.onMachineAuthRotated,
      ...opts,
    });
  }
  createBotCertController(opts: Omit<OwnerBotCertControllerOpts, "store">): OwnerBotCertController | undefined {
    return this.store
      ? createOwnerBotCertController({ store: this.store, now: this.nowFn, onOpTelemetry: this.onTelemetry, ...opts })
      : undefined;
  }
  clampImTriggers(triggers: readonly DaemonImTriggerConfig[]): DaemonImTriggerConfig[] {
    return this.store ? this.store.clampImTriggersForPullSync(triggers) : [...triggers];
  }
  applyAuthorizedImDelta(botId: string, triggerId: string, delta: ImPolicyDelta): OwnerImPolicyCeiling | null {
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
  consumeOneTimeSchedule(botId: string, scheduleId: string): void {
    this.store?.consumeOneTimeSchedule(botId, scheduleId);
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
      this.store.seedAuthorizedSchedules([]);
      return true;
    }
    const { items, allOk } = await fetchSchedulesForSeed(apiBaseUrl, botIds, getRunnerKey);
    const canMark = allOk && shouldMarkSeeded();
    if (canMark) this.store.seedAuthorizedSchedules(items);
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
        this.emitReject("owner_auth.inbox_drop", info.kind, info.code, {
          category: "message", channelRef: info.channelRef, messageSeq: info.messageSeq,
        });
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
  recordDeliveredOwnerCursors(actorKey: string, messages: readonly Message[]): void {
    if (!this.store?.isPinned()) return;
    const cursors: Array<{ channel: string; seq: number }> = [];
    for (const m of messages) {
      if (!m || typeof m !== "object" || typeof m.channel !== "string" || typeof m.seq !== "string") continue;
      if (m.relation !== "owner" && m.relation !== "household_bot") continue;
      const seq = parsePositiveSeq(m.seq);
      if (seq !== null) cursors.push({ channel: m.channel, seq });
    }
    if (cursors.length > 0) this.recordInboxAckedCursors(actorKey, cursors);
  }
  sanitizeHistoryJsonBody(
    body: Record<string, unknown>,
  ): { ok: true; changed: boolean } | { ok: false; error: string } {
    return sanitizeHistoryJsonBody(body, this.isPinned());
  }

  recordTunnelIngressReject(code: string): void {
    this.emitReject("owner_auth.tunnel_reject", "ingress", code, { category: "remote_machine" });
  }

  async gateTunnelIngress(
    cmd: MachineTunnelReqFrame,
    deps: TunnelIngressCheckDeps,
  ): Promise<MachineTunnelResFrame | null> {
    const err = await gateRemoteTunnelIngress(cmd, deps);
    if (err) {
      this.emitReject("owner_auth.tunnel_reject", "ingress", err.code ?? "INVALID_TUNNEL", {
        category: "remote_machine",
      });
    }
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
      this.emitReject("owner_auth.tunnel_reject", "egress", "OWNER_SIG_REQUIRED", { category: "remote_machine" });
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
        ...pickImCeilingFields({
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
          ...(w.replyMode === "ask_first" || w.replyMode === "draft_only" || w.replyMode === "read_only"
            ? { replyMode: w.replyMode } : {}),
          ...(w.readScope === "folder" || w.readScope === "allowed_senders" ? { readScope: w.readScope } : {}),
        }),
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
    machineId?: string;
    daemonOwnerUserId?: string;
    getSeeds?: () => {
      seedBotIds: string[];
      seedBotProfiles?: Record<string, OwnerBotProfilePin>;
      seedImTriggers: DaemonImTriggerConfig[];
    };
  }): LocalTrustRequestOutcome {
    const store = this.store;
    if (!store || !KNOWN_LOCAL_TRUST_PATHS.has(args.pathname)) {
      emitLocalTrustBridgeReject(this.onTelemetry, args.pathname, store ? "unknown_route" : "store_unavailable");
      return { status: 404, body: { error: store ? "not found" : "owner trust store unavailable" } };
    }
    if (args.pathname === "/v1/owner-trust/status") {
      if (args.method !== "GET") {
        this.emitReject("owner_auth.bridge_reject", args.pathname, "invalid_method");
        return { status: 404, body: { error: "not found" } };
      }
      const st = store.getStatus();
      const safeStatus = st.pinned && !("corrupt" in st) ? { ...st, trust: stripPrivateMachineAuth(st.trust) } : st;
      const machineAuth = st.pinned && !("corrupt" in st)
        ? store.ensureMachineAuthKey()
        : store.getMachineAuthPublicInfo();
      return {
        status: 200,
        body: { ...safeStatus, machineAuth, ...(args.machineId ? { machineId: args.machineId } : {}) },
      };
    }
    if (args.method !== "POST" || !args.record) {
      const code = args.method !== "POST" ? "invalid_method" : "invalid_body";
      this.emitReject("owner_auth.bridge_reject", args.pathname, code);
      return { status: 404, body: { error: "not found" } };
    }
    const t0 = performance.now();
    const { record } = args;
    const str = (k: string): string => (typeof record[k] === "string" ? (record[k] as string).trim() : "");
    const daemonOwner = args.daemonOwnerUserId?.trim() ?? "";
    const bodyOwner = str("ownerUserId");
    const ownerUserId = bodyOwner || daemonOwner;
    let outcome: OwnerTrustMutationResult;
    let readyChanged = false;
    let trustRootChanged = false;
    if (args.pathname === "/v1/owner-trust/bootstrap" || args.pathname === "/v1/owner-trust/rebind") {
      if (bodyOwner && daemonOwner && !timingSafeEqualUtf8(bodyOwner, daemonOwner)) {
        this.emitReject("owner_auth.bridge_reject", args.pathname, "OWNER_USER_MISMATCH", {
          category: "security_sync",
        });
        return { status: 403, body: { ok: false, code: "OWNER_USER_MISMATCH", error: "ownerUserId mismatch" } };
      }
      const seeds = args.getSeeds?.();
      const ownerHandle = str("ownerHandle");
      const common = {
        ownerUserId,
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
      outcome = args.pathname === "/v1/owner-trust/bootstrap"
        ? store.bootstrap({ ...common, ownerRootPubKey: str("ownerRootPubKey") })
        : store.rebind({
            ...common,
            newOwnerRootPubKey: str("newOwnerRootPubKey"),
            oldRootAuth: record.ownerAuth,
            nativeConfirmed: isNativeRebindAuthorized(args.req, this.nativeRebindSecret ?? process.env),
          });
      readyChanged = outcome.ok;
      trustRootChanged = outcome.ok;
      if (outcome.ok) store.ensureMachineAuthKey();
    } else if (args.pathname === "/v1/owner-trust/machine-cert") {
      outcome = store.installMachineBotCert("cert" in record ? record.cert : record);
      readyChanged = outcome.ok;
    } else {
      outcome = store.applyRevocationList("revocationList" in record ? record.revocationList : record);
      readyChanged = outcome.ok && outcome.machineAuthRotated === true;
    }
    if (!outcome.ok) {
      if (args.pathname === "/v1/owner-trust/bootstrap" && outcome.code === "OWNER_TRUST_ALREADY_PINNED") {
        const current = store.getStatus();
        const sameRoot = current.trust !== null
          && timingSafeEqualUtf8(current.trust.ownerUserId, ownerUserId)
          && timingSafeEqualUtf8(current.trust.ownerRootPubKey, str("ownerRootPubKey"));
        if (sameRoot) {
          this.emitOk("owner_auth.bridge_sync", args.pathname, performance.now() - t0);
        } else {
          this.emitReject("owner_auth.bridge_reject", args.pathname, outcome.code, { category: "security_sync" });
        }
        return {
          status: outcome.status,
          body: { ok: false, code: outcome.code, error: outcome.error, alreadyPinnedSameRoot: sameRoot },
        };
      }
      this.emitReject("owner_auth.bridge_reject", args.pathname, outcome.code, { category: "security_sync" });
      return { status: outcome.status, body: { ok: false, code: outcome.code, error: outcome.error } };
    }
    this.emitOk("owner_auth.bridge_sync", args.pathname, performance.now() - t0);
    const latest = store.getStatus();
    const trust = latest.pinned && !("corrupt" in latest)
      ? stripPrivateMachineAuth(latest.trust) : stripPrivateMachineAuth(outcome.trust);
    return {
      status: 200,
      body: {
        ok: true,
        trust,
        machineAuth: store.getMachineAuthPublicInfo(),
        ...(args.machineId ? { machineId: args.machineId } : {}),
      },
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
      const rawBotId = (command as { botId?: unknown; agentId?: unknown })?.botId
        ?? (command as { agentId?: unknown })?.agentId;
      const targetLabel = typeof rawBotId === "string"
        ? this.store?.getAuthorizedBotProfile?.(rawBotId)?.name
        : undefined;
      this.emitReject("owner_auth.ws_reject", target, code, {
        category: classifyWsCommandBlockCategory(target), ...(targetLabel ? { targetLabel } : {}),
      });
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
      if (command.type === "agent:wake" && pinned) {
        const unreadNotice = sanitizePinnedUnreadNotice(command.unreadNotice);
        if (unreadNotice !== command.unreadNotice) {
          return { ok: true, policy, mode: "enforced", command: { ...command, unreadNotice } };
        }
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
    const verifyControl = (
      spec: GuardSpec,
      envelope: unknown,
      extra?: { destructiveAllowed?: boolean },
    ): DaemonWsIngressGateResult<T> => {
      const t0 = pinned ? performance.now() : 0;
      const v: OwnerVerifyCommandResult = this.store!.verifyCommand({
        envelope,
        expectedScope: spec.scope,
        expectedPayload: spec.payload,
        ...(spec.alts ? { alternateExpectedPayloads: spec.alts } : {}),
        requireMachineId: spec.requireMachineId ?? true,
      });
      if (!v.ok) return reject(policy, v.code, v.error, cmdType);
      if (v.mode === "enforced") this.emitOk("owner_auth.ws_control", cmdType, performance.now() - t0);
      return { ok: true, policy, command, mode: v.mode, ...extra };
    };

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
          const verified = verifyLiveBotUpdatedCommand(this.store, command, this.nowFn());
          if (!verified.ok) return reject(policy, verified.code, verified.error, cmdType);
          this.emitOk("owner_auth.ws_control", cmdType, performance.now() - t0);
          return { ok: true, policy, command: verified.command as T, mode: "enforced" };
        }
        const prof = this.store.getAuthorizedBotProfile(command.botId);
        if (
          prof
          && ((command.name !== undefined && command.name.trim() !== prof.name)
            || (command.description !== undefined && command.description.trim() !== (prof.description ?? "").trim()))
        ) {
          this.emitReject("owner_auth.bot_profile_sync", "ws_unsigned_clamp", "OWNER_SIG_REQUIRED", {
            category: "bot_settings", targetLabel: prof.name,
          });
        }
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
          const verdict = verifyControl(
            ctrl("bot:delete", { type: "bot:delete", botId: command.botId }),
            command.ownerAuth,
            { destructiveAllowed: true },
          );
          if (verdict.ok && verdict.mode === "enforced") {
            const envIat = typeof command.ownerAuth.iat === "number" ? command.ownerAuth.iat : 0;
            this.store.removeAuthorizedBot(command.botId, Math.max(envIat, this.nowFn()));
          }
          return verdict;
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
      if (!pinned) return { ok: true, policy, command, mode: "unpinned" };
      const t0 = performance.now();
      const res = this.store.applyRevocationList(command.revocationList);
      if (!res.ok) return reject(policy, res.code, res.error, cmdType);
      this.emitOk("owner_auth.ws_control", cmdType, performance.now() - t0);
      if (res.machineAuthRotated) this.onMachineAuthRotated?.();
      return { ok: true, policy, command, mode: "enforced" };
    }
    if (command.type === "owner:bot_cert_challenge" || command.type === "owner:bot_cert_reject") {
      return { ok: true, policy, command, mode: pinned ? "enforced" : "unpinned" };
    }
    if (command.type === "owner:bot_cert_install") {
      if (!pinned) return { ok: true, policy, command, mode: "unpinned" };
      const v = verifyBotCertInstallWsCommand(this.store, command.cert, this.nowFn());
      return v.ok ? { ok: true, policy, command, mode: "enforced" } : reject(policy, v.code, v.error, cmdType);
    }
    if (command.type === "machine:update" && opts?.managedSlotUpdate === true) {
      return { ok: true, policy, command, mode: pinned ? "enforced" : "unpinned" };
    }
    if (command.type === "bot:added" && pinned) {
      const deletedAt = this.store.getDeletedBotTombstone(command.botId);
      const envIat = typeof command.ownerAuth?.iat === "number" ? command.ownerAuth.iat : undefined;
      if (deletedAt !== undefined && envIat !== undefined && envIat <= deletedAt) {
        return reject(policy, "OWNER_SIG_REPLAYED", "bot:added predates verified bot:delete tombstone.", cmdType);
      }
    }
    const specBuilder = CONTROL_SPECS[command.type];
    if (!specBuilder) return reject(policy, "OWNER_SIG_REQUIRED", "Unhandled owner_signed_control command.", cmdType);
    const prevIm = opts?.prevImConfig ?? (
      command.type === "im:config_sync" ? this.getPrevImConfig?.(command.botId, command.triggerId) : undefined
    );
    const spec = specBuilder(this.store, command, prevIm);
    if (!spec) return { ok: true, policy, command, mode: "unpinned" };
    return verifyControl(spec, (command as { ownerAuth?: unknown }).ownerAuth);
  }
}

export { buildOwnerTrustSeeds, resolveOwnerHandleForAgent } from "./owner-revocation-sync.js";

export function createDaemonOwnerGateway(opts: {
  ownerTrustStore?: OwnerTrustStore;
  daemonDir: string;
  machineId?: string;
  machineLabel?: string;
  clockNow?: () => number;
  nativeRebindSecret?: string;
  getPrevImConfig: (botId: string, triggerId: string) => DaemonImTriggerConfig | undefined;
  onTelemetry: (event: DaemonOpEvent) => void;
  onMachineAuthRotated?: () => void;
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
    ...(opts.machineLabel ? { machineLabel: opts.machineLabel } : {}),
    onTelemetry: opts.onTelemetry,
    ...(opts.onMachineAuthRotated ? { onMachineAuthRotated: opts.onMachineAuthRotated } : {}),
    ...(opts.clockNow ? { now: opts.clockNow } : {}),
  });
}
