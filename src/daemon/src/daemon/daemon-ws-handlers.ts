import { randomUUID } from "node:crypto";
import {
  assertNever,
  type DaemonImTriggerConfig,
  type LocalTriggerOperation,
  type LocalTriggerRpcResult,
} from "@alook/shared";
import type { MachineAccountsService } from "../accounts/account-service.js";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import type { BotPairCodeResult } from "../auth/owner-bot-cert-renew.js";
import { createScheduleSeedController } from "../auth/owner-schedule-ledger.js";
import { applyImDeltaToCeiling, pickImCeilingFields, type ImPolicyDelta } from "../auth/owner-trust-store.js";
import { classifyImError } from "../telemetry/native-analytics.js";
import { emitOpError, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { PiiError } from "../pii/evaluator.js";
import type { DaemonLocalClonesRuntime } from "../clones/daemon-runtime.js";
import type { MachineE2eeKeyPair } from "../clones/e2ee.js";
import type { PeerKeyPinStore, TunnelReplayGuard } from "../clones/e2ee-trust.js";
import type { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import {
  createLazyComputerDriverController,
  handleRemoteComputerTunnelReq,
  type ComputerProxyController,
} from "../credentials/proxy-local-computer.js";
import type { TransferProtectedDirs } from "../credentials/remote-transfer.js";
import { ImConnectorManager } from "../im/im-connector-manager.js";
import { requestWithSystemProxy } from "../im/email/gmail-rest-client.js";
import type { Logger } from "../logger.js";
import type { AgentProcessManager, AgentRouter } from "../manager/index.js";
import { UnknownBotError } from "../manager/agent-router.js";
import { AUDIT_ERROR_MESSAGE_MAX_LEN, scrubAuditSecrets } from "../manager/tool-audit-extractor.js";
import type { RuntimeConfig } from "../runtime-config.js";
import { isValidBotPiiId, type PiiStore } from "../pii/store.js";
import type { LocalTriggerManager } from "../triggers/manager.js";
import { LocalTriggerError } from "../triggers/types.js";
import { WS_CONTROL_COMMAND_CONSUMED, type WsControlChannel } from "../server/ws-control-channel.js";
import type { ChannelFollowWatchdog } from "./channel-follow-watchdog.js";
import type { DaemonBotSyncController } from "./daemon-bot-sync.js";
import type { DaemonRecoveryController } from "./daemon-recovery.js";
import { createStateReconciler, DaemonHttpError, fetchDaemonJson } from "./state-reconciler.js";
import type { DaemonSelfSleepScheduler } from "./daemon-self-sleep.js";
import type { RunningLivenessReminder } from "./running-liveness-reminder.js";
import {
  hasLiveOrStartingSession,
  registerInactiveBotForDelivery,
  type CreateDaemonOptions,
} from "./daemon-types.js";
import type { RuntimeUpdater } from "./runtime-updater.js";
import { createDiagnosticsCommandListener } from "./diagnostics-command.js";
import { createMachineStopCommandListener } from "./machine-stop-command.js";
import { createSelfUpdateCommandListener } from "./self-update-command.js";

export interface DaemonImConnectorDeps {
  stateRootDir: string;
  serverUrl: string;
  machineKey: string;
  stopSignal: AbortSignal;
  log: Logger;
  isStopping: () => boolean;
  getChannel: () => WsControlChannel | null;
  getManager: () => AgentProcessManager | null;
  getRouter: () => AgentRouter | null;
  getBotSync: () => DaemonBotSyncController;
  canDeliverEmailInbound?: (botId: string) => boolean;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
}

export function createDaemonImConnectorManager(deps: DaemonImConnectorDeps): ImConnectorManager {
  let baseUrl = deps.serverUrl;
  while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);
  return new ImConnectorManager({
    stateRootDir: deps.stateRootDir,
    ...(deps.canDeliverEmailInbound ? { canDeliverEmailInbound: deps.canDeliverEmailInbound } : {}),
    onOpTelemetry: deps.onOpTelemetry,
    logger: deps.log.child("im"),
    refreshGmailOAuth: async ({ botId, triggerId, refreshToken }) => {
      try {
        const res = await requestWithSystemProxy({
          url: `${baseUrl}/api/community/email/oauth/refresh`, method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${deps.machineKey}` },
          body: JSON.stringify({ botId, triggerId, refreshToken }),
          maxBytes: 64 * 1024, timeoutMs: 15_000, signal: deps.stopSignal,
        });
        const body = res.body.byteLength > 0
          ? (JSON.parse(res.body.toString("utf8")) as Record<string, unknown>)
          : null;
        if (res.status >= 200 && res.status < 300 && body?.ok && typeof body.accessToken === "string"
          && typeof body.expiresAtMs === "number") {
          return { ok: true, accessToken: body.accessToken, expiresAtMs: body.expiresAtMs };
        }
        const expired = body?.code === "token_expired";
        const bodyCode = !expired && typeof body?.code === "string" && body.code
          ? body.code
          : undefined;
        const errText = typeof body?.error === "string" && body.error ? body.error : undefined;
        return {
          ok: false, code: expired ? "token_expired" : "connection_failed",
          error: errText ?? (expired ? "Gmail sign-in expired." : `Token refresh failed (HTTP ${res.status})`),
          httpStatus: res.status,
          ...(bodyCode ? { errorCode: bodyCode } : {}),
          ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
        };
      } catch (err) {
        const rawCode = (err as { code?: unknown } | null)?.code;
        return {
          ok: false, code: "connection_failed",
          error: err instanceof Error ? err.message : "Refresh failed",
          ...(typeof rawCode === "string" && rawCode ? { errorCode: rawCode } : {}),
        };
      }
    },
    onStatus: (frame) => {
      deps.getChannel()?.reportImStatus?.(frame);
    },
    onEmailConnectResult: (frame) => {
      deps.getChannel()?.reportEmailConnectResult?.(frame);
    },
    onEmailApproveSendResult: (frame) => {
      deps.getChannel()?.reportEmailApproveSendResult?.(frame);
    },
    onDeliverImEvent: async (botId, promptLine) => {
      const manager = deps.getManager();
      if (!manager) {
        throw new Error("Daemon manager not ready for external IM delivery");
      }
      const botSync = deps.getBotSync();
      const fence = botSync.writeFence?.capture(botId);
      const checkImFence = (): void => {
        if (deps.isStopping()) throw new Error(`Bot ${botId} is not bound to this machine`);
        if (fence && botSync.writeFence) {
          const status = botSync.writeFence.check(fence);
          if (status === "removed") throw new Error(`Bot ${botId} is not bound to this machine`);
          if (status === "stopped") throw new Error(`Bot ${botId} was stopped before IM delivery`);
        }
      };
      const skipHydration = Boolean(botSync.getBot(botId)) && hasLiveOrStartingSession(manager, botId);
      if (!skipHydration) {
        try {
          await botSync.ensureBotRuntime(botId);
        } catch (err) {
          if (!botSync.getBot(botId) || !manager.agentRuntimeConfig?.(botId)) throw err;
        }
      }
      checkImFence();
      if (!botSync.getBot(botId)) {
        throw new Error(`Bot ${botId} is not bound to this machine`);
      }
      await botSync.enrollAgent(botId);
      checkImFence();
      const botMeta = botSync.getBot(botId);
      if (!botMeta) {
        throw new Error(`Bot ${botId} is not bound to this machine`);
      }
      botSync.clearBotStopped?.(botId);
      if (
        registerInactiveBotForDelivery(
          manager,
          botId,
          botMeta,
          `im_${randomUUID()}`,
          `Bot ${botId} runtime unavailable for external IM delivery`,
        )
      ) {
        deps.getRouter()?.markLocallyStarted(botId);
      }
      manager.deliver(botId, {
        id: `${botId}:im:${randomUUID()}`,
        text: promptLine,
      });
    },
    onReportDelivery: async (report) => {
      if (deps.isStopping()) return;
      await fetch(`${deps.serverUrl}/api/community/daemon/im-deliveries`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${deps.machineKey}`,
        },
        body: JSON.stringify(report),
        signal: AbortSignal.any([deps.stopSignal, AbortSignal.timeout(10_000)]),
      });
    },
  });
}

export interface RegisterDaemonWsHandlersDeps {
  opts: Pick<
    CreateDaemonOptions,
    | "serverUrl"
    | "machineKey"
    | "handleRefresh"
    | "handleSelfUpdate"
    | "handleRuntimeUpdate"
    | "onStopRequested"
    | "handleDiagnosticCommand"
    | "reportDiagnosticFailure"
  >;
  channel: WsControlChannel;
  imConnectorManager: ImConnectorManager;
  runtimeUpdater?: Pick<RuntimeUpdater, "handleCommand">;
  accountsService?: Pick<MachineAccountsService, "handleManage" | "buildSnapshot" | "shouldPushInitialSnapshot">
    & Partial<Pick<MachineAccountsService, "recordEmittedSnapshot">>;
  localPiiStore: PiiStore;
  localTriggers?: Pick<LocalTriggerManager, "status" | "start" | "stop" | "runNow" | "delete">;
  inboxAckBeacons: InboxAckBeaconStore;
  selfMachineId?: string;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  replayGuard?: TunnelReplayGuard;
  ownerIngress?: DaemonGateway;
  protectedTransferDirs?: TransferProtectedDirs;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  recordPiiTelemetry?: (event: { outcome: "blocked" | "timeout" | "error"; code?: string }) => void;
  onRpcStart?: () => void;
  onRpcEnd?: () => void;
  onActivity?: () => void;
  revocationSyncRetryDelaysMs?: readonly number[];
  revocationRefreshIntervalMs?: number;
  botCertRenewIntervalMs?: number;
  hostname?: string;
  onBotCertInstalled?: () => void;
  computerController?: ComputerProxyController;
  selfSleepScheduler: DaemonSelfSleepScheduler | null;
  botSync: DaemonBotSyncController;
  recovery: DaemonRecoveryController;
  stopSignal: AbortSignal;
  log: Logger;
  isStopping: () => boolean;
  getFollowWatchdog: () => ChannelFollowWatchdog | null;
  getLivenessReminder?: () => Pick<RunningLivenessReminder, "clearAgent"> | null;
  getManager?: () => AgentProcessManager | null;
  getLocalClones?: () => DaemonLocalClonesRuntime | null;
  onBotStopped?: (agentId: string) => void;
  onBotReset?: (agentId: string) => void;
  onBotRemoved?: (agentId: string, reason?: "deleted") => void;
  onBotAdded?: (agentId: string) => void;
  onChannelClose?: () => void;
  invalidateAgentUnreadBoundary: (agentId: string, preservePending?: boolean, dropLaunchId?: string) => void;
  refreshMachineQuotas: () => void;
  imTriggerSyncRetryDelaysMs?: readonly number[];
}

const DEFAULT_IM_TRIGGER_SYNC_RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 30_000] as const;

function isRuntimeConfigChange(
  current: RuntimeConfig | null | undefined,
  next: RuntimeConfig,
): boolean {
  if (!current) return true;
  const nextRev = next.runtimeConfigRevision ?? 0;
  const curRev = current.runtimeConfigRevision ?? 0;
  if (nextRev < curRev) return false;
  if (nextRev > curRev) return true;
  const curModel = current.model.kind === "default" ? null : current.model.name;
  const nextModel = next.model.kind === "default" ? null : next.model.name;
  return (
    next.runtime !== current.runtime
    || next.model.kind !== current.model.kind
    || nextModel !== curModel
    || next.mode.kind !== current.mode.kind
    || (next.reasoningEffort ?? null) !== (current.reasoningEffort ?? null)
  );
}

function clampText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function sanitizeLocalTriggerSummary(
  trigger: Extract<LocalTriggerRpcResult, { status: "complete" }>["triggers"][number],
) {
  return {
    ...trigger,
    name: clampText(trigger.name, 80),
    ...(trigger.description !== undefined ? { description: clampText(trigger.description, 400) } : {}),
    lastError: trigger.lastError !== null ? clampText(scrubAuditSecrets(trigger.lastError), 1_024) : null,
    lastSummary: trigger.lastSummary !== null ? clampText(scrubAuditSecrets(trigger.lastSummary), 1_024) : null,
  };
}

async function executeLocalTriggersOperation(
  localTriggers: Pick<LocalTriggerManager, "status" | "start" | "stop" | "runNow" | "delete">,
  botId: string,
  operation: LocalTriggerOperation,
): Promise<LocalTriggerRpcResult> {
  const listNow = () => {
    const snap = localTriggers.status(botId);
    return ("triggers" in snap ? snap.triggers : []).map(sanitizeLocalTriggerSummary);
  };
  try {
    switch (operation.action) {
      case "list":
        return { status: "complete", triggers: listNow() };
      case "setEnabled":
        if (operation.enabled) {
          localTriggers.start(botId, operation.triggerId);
        } else {
          await localTriggers.stop(botId, operation.triggerId);
        }
        return { status: "complete", triggers: listNow() };
      case "runNow":
        localTriggers.runNow(botId, operation.triggerId);
        return { status: "complete", triggers: listNow() };
      case "delete":
        await localTriggers.delete(botId, operation.triggerId);
        return { status: "complete", triggers: listNow() };
      default:
        return assertNever(operation);
    }
  } catch (err) {
    if (err instanceof LocalTriggerError && err.code === "not_found") {
      return { status: "error", code: "TRIGGER_NOT_FOUND", triggers: listNow() };
    }
    return { status: "error", code: "TRIGGER_UNAVAILABLE" };
  }
}

export function registerDaemonWsHandlers(
  deps: RegisterDaemonWsHandlersDeps,
): {
  onOwnerTrustChanged: () => void;
  onBotsCacheAdded: () => void;
  completeRemoteBotPair?: (code: string) => Promise<BotPairCodeResult>;
} {
  const {
    opts,
    channel,
    imConnectorManager,
    localPiiStore,
    inboxAckBeacons,
    selfMachineId,
    e2eeKey,
    selfSleepScheduler,
    botSync,
    recovery,
    log,
  } = deps;

  let imCommandGeneration = 0;
  let needsAuthoritativeImResync = false;
  const trackRpcOp = <T>(fn: () => Promise<T> | T): Promise<T> => {
    deps.onActivity?.();
    deps.onRpcStart?.();
    try {
      return Promise.resolve(fn()).finally(() => {
        deps.onRpcEnd?.();
        deps.onActivity?.();
      });
    } catch (err) {
      deps.onRpcEnd?.();
      deps.onActivity?.();
      return Promise.reject(err);
    }
  };

  const imTriggersReconciler = createStateReconciler({
    stopSignal: deps.stopSignal,
    backoffMs: deps.imTriggerSyncRetryDelaysMs ?? DEFAULT_IM_TRIGGER_SYNC_RETRY_DELAYS_MS,
    reconcile: async (ctx) => {
      const startGen = imCommandGeneration;
      const data = await fetchDaemonJson<{ triggers?: DaemonImTriggerConfig[] }>({
        serverUrl: opts.serverUrl, path: "/api/community/daemon/im-triggers",
        machineKey: opts.machineKey, signal: ctx.signal, timeoutMs: 0, label: "im-triggers",
      });
      if (deps.isStopping() || !Array.isArray(data.triggers)) return;
      if (imCommandGeneration !== startGen) {
        if (needsAuthoritativeImResync) imTriggersReconciler.request("mutation_race");
        return;
      }
      const cacheReady = botSync.isBotCacheReady?.() ?? false;
      const validTriggers = data.triggers.filter(
        (t) => typeof t?.botId === "string" && isValidBotPiiId(t.botId)
          && (!cacheReady || !botSync.hasBot || botSync.hasBot(t.botId)),
      );
      const clamped = deps.ownerIngress ? deps.ownerIngress.clampImTriggers(validTriggers) : validTriggers;
      imConnectorManager.syncTriggers(clamped);
      needsAuthoritativeImResync = false;
    },
    onError: (error) => {
      if (deps.isStopping()) return;
      if (error instanceof DaemonHttpError) {
        const { outcome, errorCode } = classifyImError(null, { httpStatus: error.status });
        emitOpError(deps.onOpTelemetry, "daemon.im", "im_sync", "sync", errorCode, outcome);
        log.warn("im trigger sync returned non-ok status", { status: error.status });
      } else {
        const { outcome, errorCode } = classifyImError(error);
        emitOpError(deps.onOpTelemetry, "daemon.im", "im_sync", "sync", errorCode, outcome);
        log.warn("im trigger sync failed", { error: error instanceof Error ? error.message : String(error) });
      }
    },
  });

  const requestAuthoritativeImSync = (reason: string): void => {
    needsAuthoritativeImResync = true;
    imTriggersReconciler.request(reason);
  };

  let tunnelAbort = new AbortController();
  const abortRemoteTunnels = () => {
    tunnelAbort.abort();
    tunnelAbort = new AbortController();
  };
  deps.stopSignal.addEventListener("abort", () => {
    tunnelAbort.abort();
  }, { once: true });
  channel.onClose?.(() => {
    imTriggersReconciler.pause();
    needsAuthoritativeImResync = false;
    botSync.pause?.();
    recovery.pause?.();
    deps.onChannelClose?.();
    abortRemoteTunnels();
  });
  const resolvePinStore = (): PeerKeyPinStore | undefined => deps.peerKeyPinStore;
  const resolveReplayGuard = (): TunnelReplayGuard | undefined => deps.replayGuard;
  const remoteComputerController = deps.computerController ?? createLazyComputerDriverController();
  const revocationSync = deps.ownerIngress?.createRevocationSyncController({
    serverUrl: opts.serverUrl,
    machineKey: opts.machineKey,
    stopSignal: deps.stopSignal,
    isStopping: deps.isStopping,
    retryDelaysMs: deps.revocationSyncRetryDelaysMs,
    refreshIntervalMs: deps.revocationRefreshIntervalMs,
    log,
    onOpTelemetry: deps.onOpTelemetry,
    ...(deps.onBotCertInstalled ? { onMachineAuthRotated: () => deps.onBotCertInstalled?.() } : {}),
  });
  let channelOpen = false;
  const botCertCtrl = deps.ownerIngress?.createBotCertController({
    sendFrame: (frame) => channel.reportOwnerBotCertFrame(frame), onCertInstalled: () => deps.onBotCertInstalled?.(),
    isStopping: deps.isStopping, hostname: deps.hostname, refreshIntervalMs: deps.botCertRenewIntervalMs,
    onOpTelemetry: deps.onOpTelemetry, log,
  });
  const clearRevocationTimers = () => {
    revocationSync?.clear();
    botCertCtrl?.clear();
  };
  const startRevocationSyncAndRefresh = (fromLocalBootstrap = false) => {
    revocationSync?.start(fromLocalBootstrap);
    botCertCtrl?.start();
  };
  deps.stopSignal.addEventListener("abort", clearRevocationTimers, { once: true });
  channel.onClose?.(() => {
    channelOpen = false;
    clearRevocationTimers();
  });
  type PiiResult = Parameters<WsControlChannel["reportPiiResult"]>[0]["result"];
  const replyPii = (botId: string, requestId: string, result: PiiResult) =>
    channel.reportPiiResult({ type: "pii_result", botId, requestId, result });
  const replyTriggers = (botId: string, requestId: string, result: LocalTriggerRpcResult) =>
    channel.reportLocalTriggersResult({ type: "local_triggers_result", botId, requestId, result });
  const replyAccounts = (
    requestId: string,
    snapshot: ReturnType<NonNullable<RegisterDaemonWsHandlersDeps["accountsService"]>["buildSnapshot"]>,
    error: { code: string; message: string },
  ) => channel.reportAccountsResult({ type: "accounts_result", requestId, snapshot, error });

  channel.setOwnerIngressRejectionHandler?.((cmd, err) => {
    switch (cmd.type) {
      case "owner:bot_cert_install":
        botCertCtrl?.handleReject({ type: "owner:bot_cert_reject", requestId: cmd.requestId, reason: "invalid" });
        return;
      case "local_clones:teardown_remote":
        botSync.revokeRemoteBot?.(cmd.agentId);
        return;
      case "pii:manage":
        log.warn("rejected pii:manage at owner gateway", {
          botId: cmd.botId, requestId: cmd.requestId, code: err.code,
        });
        replyPii(cmd.botId, cmd.requestId, { status: "error", code: "PII_INVALID_REQUEST" });
        return;
      case "local_triggers:manage":
        replyTriggers(cmd.botId, cmd.requestId, { status: "error", code: err.code });
        return;
      case "accounts:manage":
        replyAccounts(
          cmd.requestId,
          deps.accountsService?.buildSnapshot() ?? { revision: 0, pools: [] },
          { code: err.code, message: err.error },
        );
        return;
      case "email:approve_send":
        channel.reportEmailApproveSendResult({
          type: "email:approve_send_result", requestId: cmd.requestId, botId: cmd.botId,
          approvalId: cmd.approvalId, ok: false, code: "invalid_request", error: err.error,
        });
        return;
      case "email:connect":
        channel.reportEmailConnectResult({
          type: "email:connect_result", requestId: cmd.requestId, botId: cmd.botId,
          triggerId: cmd.triggerId, provider: cmd.provider, ok: false, code: "invalid_request", error: err.error,
        });
        return;
      case "im:qr_start":
        channel.reportImStatus({
          type: "im_status", requestId: cmd.requestId, botId: cmd.botId,
          triggerId: cmd.triggerId, provider: cmd.provider, status: "error", error: err.error,
        });
        return;
      default:
        return;
    }
  });
  // Machine lifecycle commands are claimed before diagnostics, bot observers,
  // and AgentRouter; updates never enter agent lifecycle routing.
  channel.onCommand((command) => {
    if (command.type === "owner:revocation_list") return WS_CONTROL_COMMAND_CONSUMED;
    if (command.type === "owner:bot_cert_challenge") {
      botCertCtrl?.handleChallenge(command);
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    if (command.type === "owner:bot_cert_install") {
      void botCertCtrl?.handleInstall(command).catch((e) => log.warn("bot cert install failed", { error: String(e) }));
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    if (command.type === "owner:bot_cert_reject") {
      botCertCtrl?.handleReject(command);
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    if (command.type === "local_clones:teardown_remote") {
      botSync.revokeRemoteBot?.(command.agentId);
      try { resolvePinStore()?.clear(command.agentId); } catch (err) {
        log.warn("failed to clear peer E2EE pins on remote teardown", { agentId: command.agentId, error: String(err) });
      }
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    if (command.type !== "machine:tunnel_req") return;
    const reqSignal = deps.stopSignal.aborted ? deps.stopSignal : tunnelAbort.signal;
    void trackRpcOp(() => handleRemoteComputerTunnelReq(command, {
      selfMachineId, e2eeKey, peerKeyPinStore: resolvePinStore(), replayGuard: resolveReplayGuard(),
      computerController: remoteComputerController, piiProxy: localPiiStore, serverBaseUrl: opts.serverUrl,
      hasLocalBot: botSync.hasBot, isAllowedRemoteBot: (id) => botSync.isAllowedRemoteBot(id),
      ...(botSync.isAllowedPeerMachine
        ? { isAllowedPeerMachine: (id: string) => botSync.isAllowedPeerMachine!(id) }
        : {}),
      ownerIngress: deps.ownerIngress,
      onOpTelemetry: deps.onOpTelemetry,
      ...(deps.recordPiiTelemetry
        ? {
            onPiiError: (err: unknown) => {
              const code = err instanceof PiiError ? err.code : undefined;
              const outcome = code === "PII_BLOCKED" ? "blocked" : code === "PII_PLUGIN_TIMEOUT" ? "timeout" : "error";
              deps.recordPiiTelemetry?.({ outcome, ...(code && code !== "PII_BLOCKED" ? { code } : {}) });
            },
          }
        : {}),
      signal: reqSignal,
      protectedDirs: deps.protectedTransferDirs,
      logWarn: (msg, fields) => log.warn(msg, fields),
    })).then(
      (res) => channel.reportMachineTunnelRes(res),
      (err) => {
        log.warn("machine tunnel rpc failed", {
          requestId: command.requestId,
          error: scrubAuditSecrets(err instanceof Error ? err.message : String(err)).slice(0, AUDIT_ERROR_MESSAGE_MAX_LEN),
        });
        channel.reportMachineTunnelRes({
          type: "machine:tunnel_res",
          requestId: command.requestId,
          status: 500,
          error: "internal error",
          code: "internal_error",
        });
      },
    );
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (
      command.type !== "im:qr_start"
      && command.type !== "im:config_sync"
      && command.type !== "email:connect"
      && command.type !== "email:approve_send"
    ) {
      return;
    }
    const reportImFenced = (status: "stopped" | "removed"): void => {
      if (command.type === "email:connect") {
        channel.reportEmailConnectResult({
          type: "email:connect_result", requestId: command.requestId, botId: command.botId,
          triggerId: command.triggerId, provider: command.provider, ok: false, code: "machine_offline",
          error: status === "removed" ? "Bot is no longer bound to this computer." : "Computer daemon is stopping.",
          ...(command.authType === "oauth" ? { authType: "oauth" as const } : {}),
        });
      } else if (command.type === "email:approve_send") {
        channel.reportEmailApproveSendResult({
          type: "email:approve_send_result", requestId: command.requestId, botId: command.botId,
          approvalId: command.approvalId, ok: false,
          code: status === "removed" ? "not_found" : deps.isStopping() ? "machine_offline" : "trigger_paused",
          error: status === "removed"
            ? "Bot is no longer bound to this computer."
            : "Bot or computer daemon is stopped.",
        });
      }
    };
    if (!isValidBotPiiId(command.botId)) {
      reportImFenced("removed");
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    if (deps.isStopping()) {
      reportImFenced("stopped");
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    const isDeleteConfig = command.type === "im:config_sync" && command.action === "delete";
    const fence = !isDeleteConfig ? botSync.writeFence?.capture(command.botId) : undefined;
    if (fence) {
      const cacheReady = botSync.isBotCacheReady?.() ?? false;
      const status = botSync.writeFence.check(fence, {
        requireCached: cacheReady,
        requireNotStopped: command.type === "email:approve_send",
      });
      if (status !== "ok") {
        reportImFenced(status);
        return WS_CONTROL_COMMAND_CONSUMED;
      }
    }
    const needsAuthoritativeSync =
      (command.type === "im:qr_start" || command.type === "email:connect")
      && !imConnectorManager.hasTrigger?.(command.botId, command.triggerId);
    imCommandGeneration += 1;
    if (command.type === "im:config_sync" && (command.action === "allow_sender" || command.action === "set_enabled")) {
      const delta: ImPolicyDelta | null = command.action === "allow_sender" && command.senderId
        ? { action: "allow_sender", senderId: command.senderId }
        : command.action === "set_enabled" && typeof command.enabled === "boolean"
          ? { action: "set_enabled", enabled: command.enabled }
          : null;
      const merged = delta ? deps.ownerIngress?.applyAuthorizedImDelta(command.botId, command.triggerId, delta) : null;
      const base = merged ?? imConnectorManager.getTriggerConfig?.(command.botId, command.triggerId);
      if (base) {
        const baseCeiling = pickImCeilingFields(base);
        const ceiling = merged ?? (delta ? applyImDeltaToCeiling(baseCeiling, delta) : baseCeiling);
        const nextConfig = { botId: command.botId, triggerId: command.triggerId, ...ceiling };
        const upsertCmd = { type: "im:config_sync" as const, action: "upsert" as const, ...nextConfig };
        void trackRpcOp(() => imConnectorManager.handleCommand(upsertCmd))
          .then(() => {
            if (!merged && deps.ownerIngress?.isPinned()) deps.ownerIngress.recordAuthorizedImPolicy(nextConfig);
          })
          .catch(() => { log.warn("im delta command failed", { action: command.action }); });
      }
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    void trackRpcOp(() => imConnectorManager.handleCommand(command)).then(() => {
      if (command.type !== "im:config_sync") return;
      if (command.action === "delete") {
        deps.ownerIngress?.removeAuthorizedImPolicy(command.botId, command.triggerId);
      } else if (deps.ownerIngress?.isPinned()) {
        const updated = imConnectorManager.getTriggerConfig?.(command.botId, command.triggerId);
        if (updated) deps.ownerIngress.recordAuthorizedImPolicy(updated);
      }
    }).catch(() => {
      log.warn("im command failed", { type: command.type });
    });
    if (needsAuthoritativeSync) {
      requestAuthoritativeImSync("im_fallback");
    }
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "accounts:manage") return;
    if (deps.isStopping()) return WS_CONTROL_COMMAND_CONSUMED;
    void trackRpcOp(async () => {
      if (!deps.accountsService) {
        replyAccounts(command.requestId, { revision: 0, pools: [] }, {
          code: "ACCOUNTS_UNAVAILABLE", message: "Account management is unavailable on this daemon",
        });
        return;
      }
      try {
        const frame = await deps.accountsService.handleManage(command);
        if (!deps.isStopping()) channel.reportAccountsResult(frame);
      } catch (err) {
        log.warn("accounts:manage failed", {
          requestId: command.requestId, error: err instanceof Error ? err.message : String(err),
        });
        if (!deps.isStopping()) {
          replyAccounts(command.requestId, deps.accountsService.buildSnapshot(), {
            code: "ACCOUNTS_UNAVAILABLE", message: "Account operation failed",
          });
        }
      }
    });
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "pii:manage") return;
    if (!isValidBotPiiId(command.botId)) {
      replyPii(command.botId, command.requestId, { status: "error", code: "PII_BOT_NOT_FOUND" });
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    void trackRpcOp(async () => {
      try {
        const fence = botSync.writeFence?.capture(command.botId);
        const bots = await botSync.listMyBotsHttp(true);
        const bound = bots.some((bot) => bot.id === command.botId);
        const fenceStatus = fence
          ? botSync.writeFence.check(fence, { requireCached: false })
          : "ok";
        const result = !bound || fenceStatus === "removed"
          ? { status: "error" as const, code: "PII_BOT_NOT_FOUND" as const }
          : deps.isStopping() || fenceStatus === "stopped"
            ? { status: "error" as const, code: "PII_UNAVAILABLE" as const }
            : await localPiiStore.manage(command.botId, command.operation);
        replyPii(command.botId, command.requestId, result);
      } catch {
        replyPii(command.botId, command.requestId, { status: "error", code: "PII_UNAVAILABLE" });
      }
    });
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "local_triggers:manage") return;
    if (!isValidBotPiiId(command.botId)) {
      replyTriggers(command.botId, command.requestId, { status: "error", code: "BOT_NOT_FOUND" });
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    void trackRpcOp(async () => {
      try {
        if (!deps.localTriggers) {
          replyTriggers(command.botId, command.requestId, { status: "error", code: "TRIGGER_UNAVAILABLE" });
          return;
        }
        const requiresActive =
          command.operation.action === "runNow"
          || (command.operation.action === "setEnabled" && command.operation.enabled);
        const fence = botSync.writeFence?.capture(command.botId);
        const bots = await botSync.listMyBotsHttp(true);
        const matched = bots.find((bot) => bot.id === command.botId);
        const deletedMidAwait = Boolean(fence && botSync.writeFence?.wasDeletedSince?.(fence));
        const cacheReady = botSync.isBotCacheReady?.() ?? false;
        const fenceStatus = fence ? botSync.writeFence.check(fence, { requireCached: cacheReady }) : "ok";
        const isInactive = matched?.isActive === false
          || (matched?.isActive === undefined && !botSync.hasBot(command.botId))
          || fenceStatus !== "ok";
        const result: LocalTriggerRpcResult = !matched || deletedMidAwait
          ? { status: "error", code: "BOT_NOT_FOUND" }
          : deps.isStopping()
            ? { status: "error", code: "TRIGGER_UNAVAILABLE" }
            : requiresActive && isInactive
              ? { status: "error", code: "BOT_INACTIVE" }
              : await executeLocalTriggersOperation(deps.localTriggers, command.botId, command.operation);
        if (
          requiresActive && result.status === "complete"
          && (!fence || botSync.writeFence.check(fence, { requireCached: cacheReady }) === "ok")
        ) {
          botSync.clearBotStopped?.(command.botId);
        }
        replyTriggers(command.botId, command.requestId, result);
      } catch {
        replyTriggers(command.botId, command.requestId, { status: "error", code: "TRIGGER_UNAVAILABLE" });
      }
    });
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    switch (command.type) {
      case "sidechat:deleted": {
        const localClones = deps.getLocalClones?.();
        localClones?.runtime.store.removePendingOwnerDmDelete?.(command.botId, command.channelId);
        const found = localClones?.runtime.store.findByOwnerDmChannelId(command.botId, command.channelId);
        if (found && !found.deleted) {
          const delOpts = { preserveOwnerDm: true, clearOwnerDm: true };
          const handle = found.record.handle;
          void trackRpcOp(() => localClones!.runtime.deleteClone(command.botId, handle, delOpts)).catch((err) => {
            log.warn("failed to soft-delete clone on sidechat deletion", {
              botId: command.botId, channelId: command.channelId, handle: found.record.handle,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        return WS_CONTROL_COMMAND_CONSUMED;
      }
      case "sidechat:renamed":
        deps.getLocalClones?.()?.runtime.syncOwnerDmThreadTitle?.(command.botId, command.channelId, command.name);
        return WS_CONTROL_COMMAND_CONSUMED;
      case "machine:refresh":
        void trackRpcOp(() => Promise.resolve(opts.handleRefresh?.())).catch(() => {
          log.warn("machine refresh failed");
        });
        return WS_CONTROL_COMMAND_CONSUMED;
      case "machine:update_runtime": {
        const handler = opts.handleRuntimeUpdate
          ? () => opts.handleRuntimeUpdate!(command)
          : deps.runtimeUpdater ? () => deps.runtimeUpdater!.handleCommand(command) : null;
        if (handler) {
          void trackRpcOp(() => Promise.resolve(handler())).catch((err) => {
            log.warn("runtime update command failed", {
              runtimeId: command.runtimeId, error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        return WS_CONTROL_COMMAND_CONSUMED;
      }
      default:
        return;
    }
  });
  channel.onCommand(createSelfUpdateCommandListener(opts.handleSelfUpdate));
  channel.onCommand(createMachineStopCommandListener(opts.onStopRequested));
  // Diagnostics likewise claims its machine-level command before bot/router.
  channel.onCommand(createDiagnosticsCommandListener({
    handleDiagnosticCommand: opts.handleDiagnosticCommand
      ? (command) => trackRpcOp(() => opts.handleDiagnosticCommand!(command))
      : undefined,
    reportDiagnosticFailure: opts.reportDiagnosticFailure,
  }));
  // Local reminder bookkeeping observes real desired-watermark advances even
  // when an active agent coalesces the wake before AgentRouter. Replayed/old
  // wakes do not create a second observation or enter agent routing.
  channel.onWakeDesiredAdvance((cmd) => {
    recovery.bumpServerWakeEpoch(cmd.agentId);
    selfSleepScheduler?.observeMessage();
    deps.onActivity?.();
    deps.getFollowWatchdog()?.observeIncomingChannelMessage(cmd.agentId, cmd.unreadNotice.channel);
  });
  channel.onCommand((cmd) => {
    if (cmd.type === "machine:reset_all") {
      for (const reset of cmd.resets) {
        botSync.clearBotStopped?.(reset.agentId);
        inboxAckBeacons.clearAgent(reset.agentId);
        deps.onBotReset?.(reset.agentId);
        void deps.getLocalClones?.()?.onBotCommand(reset.agentId, "model_switch");
      }
      return;
    }
    if (cmd.type === "agent:reset") {
      botSync.clearBotStopped?.(cmd.agentId);
      inboxAckBeacons.clearAgent(cmd.agentId);
      deps.onBotReset?.(cmd.agentId);
      recovery.bumpServerWakeEpoch(cmd.agentId);
      const current = deps.getManager?.()?.agentRuntimeConfig(cmd.agentId);
      if (isRuntimeConfigChange(current, cmd.config)) {
        void deps.getLocalClones?.()?.onBotCommand(cmd.agentId, "model_switch");
      }
      return;
    }
    if (cmd.type === "agent:model_switch") {
      botSync.clearBotStopped?.(cmd.agentId);
      deps.invalidateAgentUnreadBoundary(cmd.agentId, true);
      recovery.bumpServerWakeEpoch(cmd.agentId);
      return;
    }
    if (cmd.type === "agent:runtime_config_update") {
      const current = deps.getManager?.()?.agentRuntimeConfig(cmd.agentId);
      if (isRuntimeConfigChange(current, cmd.config)) {
        void deps.getLocalClones?.()?.onBotCommand(cmd.agentId, "model_switch");
      }
      return;
    }
    if (cmd.type === "agent:wake" || cmd.type === "agent:event") {
      botSync.clearBotStopped?.(cmd.agentId);
      recovery.bumpServerWakeEpoch(cmd.agentId);
      return;
    }
    if (cmd.type === "bot:added") {
      return;
    }
    if (cmd.type !== "agent:stop" && cmd.type !== "bot:removed") return;
    if (cmd.type === "bot:removed" && !isValidBotPiiId(cmd.botId)) return;
    const agentId = cmd.type === "agent:stop" ? cmd.agentId : cmd.botId;
    if (cmd.type === "agent:stop") {
      botSync.markBotStopped?.(agentId);
      deps.getLivenessReminder?.()?.clearAgent(agentId);
      deps.onBotStopped?.(agentId);
      deps.getFollowWatchdog()?.clearAgent(agentId);
    } else {
      imCommandGeneration += 1;
      if (cmd.reason !== undefined) {
        deps.onBotRemoved?.(agentId, cmd.reason);
      } else {
        deps.onBotRemoved?.(agentId);
      }
    }
    inboxAckBeacons.clearAgent(agentId);
    recovery.bumpLocalMessageEpoch(agentId);
    recovery.clearInterruptedTurnBestEffort(agentId);
  });
  const scheduleSeed = createScheduleSeedController({
    serverUrl: opts.serverUrl,
    stopSignal: deps.stopSignal,
    isStopping: deps.isStopping,
    needsScheduleSeed: () => Boolean(deps.ownerIngress?.needsScheduleSeed()),
    seedExistingSchedulesFromCloud: (url, ids, getKey, canMark) =>
      deps.ownerIngress!.seedExistingSchedulesFromCloud(url, ids, getKey, canMark),
    isBotCacheReady: () => botSync.isBotCacheReady(),
    listBotIds: () => botSync.listBotIds(),
    getEnrolledKey: (id) => botSync.getEnrolledKey(id),
    enrollAgent: (id) => botSync.enrollAgent(id),
    isUnknownBotError: (err) => err instanceof UnknownBotError,
  });
  deps.stopSignal.addEventListener("abort", scheduleSeed.clearTimer, { once: true });
  channel.onClose?.(scheduleSeed.clearTimer);
  const triggerScheduleSeed = scheduleSeed.trigger;

  channel.onCommand((cmd) => {
    const accepted = botSync.handleBotFrame(cmd);
    if (cmd.type === "bot:added" && isValidBotPiiId(cmd.botId) && accepted !== false) {
      imCommandGeneration += 1;
      requestAuthoritativeImSync("bot:added");
      deps.onBotAdded?.(cmd.botId);
      triggerScheduleSeed(0);
    }
  });

  channel.onOpen((openInfo) => {
    if (deps.isStopping()) return;
    channelOpen = true;
    startRevocationSyncAndRefresh();
    triggerScheduleSeed(0);
    void recovery.restoreLocalWork(openInfo)
      .catch((error) => log.warn("local work restore failed", { error: String(error) }));
    void recovery.resyncPendingDiagnostics();
    needsAuthoritativeImResync = false;
    imTriggersReconciler.resume({ triggerReason: "ws_open" });
    if (deps.accountsService?.shouldPushInitialSnapshot()) {
      const snapshot = deps.accountsService.buildSnapshot();
      channel.reportAccountsResult({
        type: "accounts_result",
        snapshot,
      });
      deps.accountsService.recordEmittedSnapshot?.(snapshot);
    }
    deps.refreshMachineQuotas();
  });

  return {
    onOwnerTrustChanged: () => {
      if ((channelOpen || channel.status === "open") && deps.ownerIngress?.isPinned()) {
        startRevocationSyncAndRefresh(true);
        triggerScheduleSeed(0);
      }
    },
    onBotsCacheAdded: () => {
      if (!deps.isStopping()) requestAuthoritativeImSync("bot_cache_updated");
    },
    ...(botCertCtrl ? { completeRemoteBotPair: (code: string) => botCertCtrl.completePairingWithCode(code) } : {}),
  };
}
