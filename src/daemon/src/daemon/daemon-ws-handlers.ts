import { randomUUID } from "node:crypto";
import {
  assertNever,
  type DaemonImTriggerConfig,
  type LocalTriggerOperation,
  type LocalTriggerRpcResult,
} from "@alook/shared";
import type { MachineAccountsService } from "../accounts/account-service.js";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { DaemonLocalClonesRuntime } from "../clones/daemon-runtime.js";
import type { MachineE2eeKeyPair } from "../clones/e2ee.js";
import type { PeerKeyPinStore, TunnelReplayGuard } from "../clones/e2ee-trust.js";
import type { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import {
  createLazyComputerDriverController,
  handleRemoteComputerTunnelReq,
  type ComputerProxyController,
} from "../credentials/proxy-local-computer.js";
import { ImConnectorManager } from "../im/im-connector-manager.js";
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
}

export function createDaemonImConnectorManager(deps: DaemonImConnectorDeps): ImConnectorManager {
  return new ImConnectorManager({
    stateRootDir: deps.stateRootDir,
    logger: deps.log.child("im"),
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
        signal: deps.stopSignal,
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
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  revocationSyncRetryDelaysMs?: readonly number[];
  revocationRefreshIntervalMs?: number;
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
  onBotRemoved?: (agentId: string, reason?: "deleted") => void;
  invalidateAgentUnreadBoundary: (agentId: string, preservePending?: boolean, dropLaunchId?: string) => void;
  refreshMachineQuotas: () => void;
  imTriggerSyncRetryDelaysMs?: readonly number[];
}

const DEFAULT_IM_TRIGGER_SYNC_RETRY_DELAYS_MS = [1_000, 3_000, 10_000] as const;
const IM_TRIGGER_SYNC_MAX_GEN_RETRIES = 2;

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
): { onOwnerTrustChanged: () => void } {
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
  let imTriggerSyncEpoch = 0;
  let imTriggerSyncInFlightCount = 0;
  let pendingAuthoritativeImSync = false;
  let imTriggerRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const imTriggerSyncRetryDelaysMs = deps.imTriggerSyncRetryDelaysMs ?? DEFAULT_IM_TRIGGER_SYNC_RETRY_DELAYS_MS;

  const clearImTriggerRetry = (preservePendingSync = false): void => {
    imTriggerSyncEpoch += 1;
    if (!preservePendingSync) {
      pendingAuthoritativeImSync = false;
    }
    if (imTriggerRetryTimer !== null) {
      clearTimeout(imTriggerRetryTimer);
      imTriggerRetryTimer = null;
    }
  };

  const requestAuthoritativeImSync = (): void => {
    pendingAuthoritativeImSync = true;
    if (imTriggerSyncInFlightCount === 0) {
      clearImTriggerRetry(true);
      void syncImTriggers(imTriggerSyncEpoch);
    }
  };

  const scheduleImTriggerRetry = (epoch: number, errorAttempt: number, genRetry: number): void => {
    if (deps.isStopping() || imTriggerSyncEpoch !== epoch) return;
    if (errorAttempt > imTriggerSyncRetryDelaysMs.length) return;
    if (imTriggerRetryTimer !== null) clearTimeout(imTriggerRetryTimer);
    const delayMs = imTriggerSyncRetryDelaysMs[errorAttempt - 1]!;
    imTriggerRetryTimer = setTimeout(() => {
      imTriggerRetryTimer = null;
      if (deps.isStopping() || imTriggerSyncEpoch !== epoch) return;
      void syncImTriggers(epoch, errorAttempt, genRetry);
    }, delayMs);
    imTriggerRetryTimer.unref?.();
  };

  const syncImTriggers = async (
    epoch = imTriggerSyncEpoch,
    errorAttempt = 0,
    genRetry = 0,
  ): Promise<void> => {
    if (deps.isStopping() || imTriggerSyncEpoch !== epoch) return;
    const startGeneration = imCommandGeneration;
    imTriggerSyncInFlightCount += 1;
    try {
      const res = await fetch(`${opts.serverUrl}/api/community/daemon/im-triggers`, {
        method: "GET",
        headers: { authorization: `Bearer ${opts.machineKey}` },
        signal: deps.stopSignal,
      });
      if (!res.ok || deps.isStopping() || imTriggerSyncEpoch !== epoch) {
        if (!deps.isStopping() && imTriggerSyncEpoch === epoch) {
          log.warn("im trigger sync returned non-ok status", { status: res.status });
          if (res.status >= 500 || res.status === 429) {
            scheduleImTriggerRetry(epoch, errorAttempt + 1, genRetry);
          }
        }
        return;
      }
      const data = (await res.json()) as { triggers?: DaemonImTriggerConfig[] };
      if (!deps.isStopping() && imTriggerSyncEpoch === epoch && Array.isArray(data.triggers)) {
        // Never let a stale in-flight GET /im-triggers wipe an adapter added by a
        // newer im:config_sync / im:qr_start; re-sync (bounded) only when an unsynced
        // fail-closed fallback connector or re-added bot needs authoritative policy.
        if (imCommandGeneration !== startGeneration) {
          if (pendingAuthoritativeImSync && genRetry < IM_TRIGGER_SYNC_MAX_GEN_RETRIES) {
            void syncImTriggers(epoch, errorAttempt, genRetry + 1);
          }
          return;
        }
        const validTriggers = data.triggers.filter((t) => typeof t?.botId === "string" && isValidBotPiiId(t.botId));
        imConnectorManager.syncTriggers(
          deps.ownerIngress ? deps.ownerIngress.clampImTriggers(validTriggers) : validTriggers,
        );
        pendingAuthoritativeImSync = false;
      }
    } catch (error) {
      if (!deps.isStopping() && imTriggerSyncEpoch === epoch) {
        log.warn("im trigger sync failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        scheduleImTriggerRetry(epoch, errorAttempt + 1, genRetry);
      }
    } finally {
      imTriggerSyncInFlightCount -= 1;
    }
  };

  let tunnelAbort = new AbortController();
  const abortRemoteTunnels = () => {
    tunnelAbort.abort();
    tunnelAbort = new AbortController();
  };
  deps.stopSignal.addEventListener("abort", () => {
    clearImTriggerRetry();
    tunnelAbort.abort();
  }, { once: true });
  channel.onClose?.(() => {
    clearImTriggerRetry();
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
  });
  let channelOpen = false;
  const clearRevocationTimers = () => revocationSync?.clear();
  const startRevocationSyncAndRefresh = (fromLocalBootstrap = false) => revocationSync?.start(fromLocalBootstrap);
  deps.stopSignal.addEventListener("abort", clearRevocationTimers, { once: true });
  channel.onClose?.(() => {
    channelOpen = false;
    clearRevocationTimers();
  });
  channel.setOwnerIngressRejectionHandler?.((cmd, err) => {
    switch (cmd.type) {
      case "local_clones:teardown_remote":
        botSync.revokeRemoteBot?.(cmd.agentId);
        return;
      case "pii:manage":
        channel.reportPiiResult({
          type: "pii_result", botId: cmd.botId, requestId: cmd.requestId,
          result: { status: "error", code: "PII_INVALID_REQUEST" },
        });
        return;
      case "local_triggers:manage":
        channel.reportLocalTriggersResult({
          type: "local_triggers_result", botId: cmd.botId, requestId: cmd.requestId,
          result: { status: "error", code: err.code },
        });
        return;
      case "accounts:manage":
        channel.reportAccountsResult({
          type: "accounts_result", requestId: cmd.requestId,
          snapshot: deps.accountsService?.buildSnapshot() ?? { revision: 0, pools: [] },
          error: { code: err.code, message: err.error },
        });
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
    if (command.type === "local_clones:teardown_remote") {
      botSync.revokeRemoteBot?.(command.agentId);
      try {
        resolvePinStore()?.clear(command.agentId);
      } catch (err) {
        log.warn("failed to clear peer E2EE pins on remote teardown", {
          agentId: command.agentId,
          error: String(err),
        });
      }
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    if (command.type !== "machine:tunnel_req") return;
    const reqSignal = deps.stopSignal.aborted ? deps.stopSignal : tunnelAbort.signal;
    void handleRemoteComputerTunnelReq(command, {
      selfMachineId,
      e2eeKey,
      peerKeyPinStore: resolvePinStore(),
      replayGuard: resolveReplayGuard(),
      computerController: remoteComputerController,
      piiProxy: localPiiStore,
      serverBaseUrl: opts.serverUrl,
      hasLocalBot: botSync.hasBot,
      isAllowedRemoteBot: (agentId) => botSync.isAllowedRemoteBot(agentId),
      ...(botSync.isAllowedPeerMachine
        ? { isAllowedPeerMachine: (machineId: string) => botSync.isAllowedPeerMachine!(machineId) }
        : {}),
      ownerIngress: deps.ownerIngress,
      signal: reqSignal,
      logWarn: (msg, fields) => log.warn(msg, fields),
    }).then(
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
          type: "email:connect_result",
          requestId: command.requestId,
          botId: command.botId,
          triggerId: command.triggerId,
          provider: command.provider,
          ok: false,
          code: "machine_offline",
          error: status === "removed"
            ? "Bot is no longer bound to this computer."
            : "Computer daemon is stopping.",
        });
      } else if (command.type === "email:approve_send") {
        channel.reportEmailApproveSendResult({
          type: "email:approve_send_result",
          requestId: command.requestId,
          botId: command.botId,
          approvalId: command.approvalId,
          ok: false,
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
      const merged = command.action === "allow_sender" && command.senderId
        ? deps.ownerIngress?.applyAuthorizedImDelta(command.botId, command.triggerId, {
          action: "allow_sender",
          senderId: command.senderId,
        })
        : command.action === "set_enabled" && typeof command.enabled === "boolean"
          ? deps.ownerIngress?.applyAuthorizedImDelta(command.botId, command.triggerId, {
            action: "set_enabled",
            enabled: command.enabled,
          })
          : null;
      const base = merged ?? imConnectorManager.getTriggerConfig?.(command.botId, command.triggerId);
      if (base) {
        const nextAllowed = command.action === "allow_sender" && command.senderId && !merged
          ? [...new Set([...base.allowedSenders, command.senderId])]
          : base.allowedSenders;
        const nextEnabled = command.action === "set_enabled" && typeof command.enabled === "boolean"
          ? command.enabled
          : base.enabled;
        const nextConfig = {
          botId: command.botId,
          triggerId: command.triggerId,
          provider: base.provider,
          enabled: nextEnabled,
          name: base.name,
          accessPolicy: base.accessPolicy,
          allowedSenders: nextAllowed,
          instruction: base.instruction,
          ...(base.accountEmail !== undefined ? { accountEmail: base.accountEmail } : {}),
          ...(base.folderOrLabel !== undefined ? { folderOrLabel: base.folderOrLabel } : {}),
          ...(base.outboundPolicy !== undefined ? { outboundPolicy: base.outboundPolicy } : {}),
          ...(base.readScope !== undefined ? { readScope: base.readScope } : {}),
        };
        void imConnectorManager.handleCommand({ type: "im:config_sync", action: "upsert", ...nextConfig })
          .then(() => {
            if (!merged && deps.ownerIngress?.isPinned()) deps.ownerIngress.recordAuthorizedImPolicy(nextConfig);
          })
          .catch(() => { log.warn("im delta command failed", { action: command.action }); });
      }
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    void imConnectorManager.handleCommand(command).then(() => {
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
      requestAuthoritativeImSync();
    }
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "accounts:manage") return;
    if (deps.isStopping()) return WS_CONTROL_COMMAND_CONSUMED;
    void (async () => {
      if (!deps.accountsService) {
        channel.reportAccountsResult({
          type: "accounts_result",
          requestId: command.requestId,
          snapshot: { revision: 0, pools: [] },
          error: { code: "ACCOUNTS_UNAVAILABLE", message: "Account management is unavailable on this daemon" },
        });
        return;
      }
      try {
        const frame = await deps.accountsService.handleManage(command);
        if (!deps.isStopping()) channel.reportAccountsResult(frame);
      } catch (err) {
        log.warn("accounts:manage failed", {
          requestId: command.requestId,
          error: err instanceof Error ? err.message : String(err),
        });
        if (!deps.isStopping()) {
          channel.reportAccountsResult({
            type: "accounts_result",
            requestId: command.requestId,
            snapshot: deps.accountsService.buildSnapshot(),
            error: { code: "ACCOUNTS_UNAVAILABLE", message: "Account operation failed" },
          });
        }
      }
    })();
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "pii:manage") return;
    if (!isValidBotPiiId(command.botId)) {
      channel.reportPiiResult({
        type: "pii_result",
        botId: command.botId,
        requestId: command.requestId,
        result: { status: "error", code: "PII_BOT_NOT_FOUND" },
      });
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    void (async () => {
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
        channel.reportPiiResult({
          type: "pii_result",
          botId: command.botId,
          requestId: command.requestId,
          result,
        });
      } catch {
        channel.reportPiiResult({
          type: "pii_result",
          botId: command.botId,
          requestId: command.requestId,
          result: { status: "error", code: "PII_UNAVAILABLE" },
        });
      }
    })();
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "local_triggers:manage") return;
    if (!isValidBotPiiId(command.botId)) {
      channel.reportLocalTriggersResult({
        type: "local_triggers_result",
        botId: command.botId,
        requestId: command.requestId,
        result: { status: "error", code: "BOT_NOT_FOUND" },
      });
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    void (async () => {
      try {
        if (!deps.localTriggers) {
          channel.reportLocalTriggersResult({
            type: "local_triggers_result",
            botId: command.botId,
            requestId: command.requestId,
            result: { status: "error", code: "TRIGGER_UNAVAILABLE" },
          });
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
        const fenceStatus = fence
          ? botSync.writeFence.check(fence, { requireCached: cacheReady })
          : "ok";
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
          requiresActive
          && result.status === "complete"
          && (!fence || botSync.writeFence.check(fence, { requireCached: cacheReady }) === "ok")
        ) {
          botSync.clearBotStopped?.(command.botId);
        }
        channel.reportLocalTriggersResult({
          type: "local_triggers_result",
          botId: command.botId,
          requestId: command.requestId,
          result,
        });
      } catch {
        channel.reportLocalTriggersResult({
          type: "local_triggers_result",
          botId: command.botId,
          requestId: command.requestId,
          result: { status: "error", code: "TRIGGER_UNAVAILABLE" },
        });
      }
    })();
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "sidechat:deleted") return;
    const localClones = deps.getLocalClones?.();
    localClones?.runtime.store.removePendingOwnerDmDelete?.(command.botId, command.channelId);
    const found = localClones?.runtime.store.findByOwnerDmChannelId(command.botId, command.channelId);
    if (found && !found.deleted) {
      const delOpts = { preserveOwnerDm: true, clearOwnerDm: true };
      void localClones!.runtime.deleteClone(command.botId, found.record.handle, delOpts).catch((err) => {
        log.warn("failed to soft-delete clone on sidechat deletion", {
          botId: command.botId,
          channelId: command.channelId,
          handle: found.record.handle,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "sidechat:renamed") return;
    deps.getLocalClones?.()?.runtime.syncOwnerDmThreadTitle?.(
      command.botId,
      command.channelId,
      command.name,
    );
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "machine:refresh") return;
    void opts.handleRefresh?.().catch(() => { log.warn("machine refresh failed"); });
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "machine:update_runtime") return;
    const handler = opts.handleRuntimeUpdate
      ? () => opts.handleRuntimeUpdate!(command)
      : deps.runtimeUpdater
        ? () => deps.runtimeUpdater!.handleCommand(command)
        : null;
    if (handler) {
      void Promise.resolve(handler()).catch((err) => {
        log.warn("runtime update command failed", {
          runtimeId: command.runtimeId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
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
    recovery.bumpServerWakeEpoch(cmd.agentId);
    selfSleepScheduler?.observeMessage();
    deps.getFollowWatchdog()?.observeIncomingChannelMessage(cmd.agentId, cmd.unreadNotice.channel);
  });
  channel.onCommand((cmd) => {
    if (cmd.type === "machine:reset_all") {
      for (const reset of cmd.resets) {
        botSync.clearBotStopped?.(reset.agentId);
        inboxAckBeacons.clearAgent(reset.agentId);
        void deps.getLocalClones?.()?.onBotCommand(reset.agentId, "model_switch");
      }
      return;
    }
    if (cmd.type === "agent:reset") {
      botSync.clearBotStopped?.(cmd.agentId);
      inboxAckBeacons.clearAgent(cmd.agentId);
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
      void deps.getLocalClones?.()?.onBotCommand(cmd.agentId, "model_switch");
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
      void deps.getLocalClones?.()?.onBotCommand(agentId, "stop");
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
  let scheduleSeedInFlight = false;
  let scheduleSeedRestartRequested = false;
  let scheduleSeedTimer: ReturnType<typeof setTimeout> | null = null;
  const SCHEDULE_SEED_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 15_000] as const;
  const clearScheduleSeedTimer = () => {
    if (scheduleSeedTimer) {
      clearTimeout(scheduleSeedTimer);
      scheduleSeedTimer = null;
    }
  };
  deps.stopSignal.addEventListener("abort", clearScheduleSeedTimer, { once: true });
  channel.onClose?.(clearScheduleSeedTimer);
  const scheduleSeedRetry = (nextAttempt: number) => {
    if (nextAttempt >= SCHEDULE_SEED_RETRY_DELAYS_MS.length || deps.isStopping() || deps.stopSignal.aborted) return;
    scheduleSeedTimer = setTimeout(
      () => triggerScheduleSeed(nextAttempt + 1),
      SCHEDULE_SEED_RETRY_DELAYS_MS[nextAttempt]!,
    );
    scheduleSeedTimer.unref?.();
  };
  const triggerScheduleSeed = (attempt = 0) => {
    const oi = deps.ownerIngress;
    if (!oi?.needsScheduleSeed() || deps.isStopping() || deps.stopSignal.aborted) return;
    if (scheduleSeedInFlight) {
      if (attempt === 0) scheduleSeedRestartRequested = true;
      return;
    }
    clearScheduleSeedTimer();
    if (!botSync.isBotCacheReady()) {
      scheduleSeedRetry(attempt);
      return;
    }
    const botIds = botSync.listBotIds();
    const seededBotIds = new Set(botIds);
    scheduleSeedInFlight = true;
    void (async () => {
      let enrollFailed = false;
      const seedableIds: string[] = [];
      for (const id of botIds) {
        if (deps.isStopping() || deps.stopSignal.aborted) return false;
        if (!botSync.getEnrolledKey(id)) {
          try {
            await botSync.enrollAgent(id);
          } catch (err) {
            if (err instanceof UnknownBotError) continue;
            enrollFailed = true;
            continue;
          }
        }
        seedableIds.push(id);
      }
      if (deps.isStopping() || deps.stopSignal.aborted) return false;
      return oi.seedExistingSchedulesFromCloud(
        opts.serverUrl,
        seedableIds,
        (id) => botSync.getEnrolledKey(id),
        () => !enrollFailed && botSync.listBotIds().every((id) => seededBotIds.has(id)),
      );
    })()
      .then((ok) => {
        scheduleSeedInFlight = false;
        const restart = scheduleSeedRestartRequested;
        scheduleSeedRestartRequested = false;
        if (deps.isStopping() || deps.stopSignal.aborted || !oi.needsScheduleSeed()) return;
        const gainedNewBots = botSync.listBotIds().some((id) => !seededBotIds.has(id));
        if (restart || gainedNewBots) triggerScheduleSeed(0);
        else if (!ok) scheduleSeedRetry(attempt);
      })
      .catch(() => {
        scheduleSeedInFlight = false;
        const restart = scheduleSeedRestartRequested;
        scheduleSeedRestartRequested = false;
        if (restart) triggerScheduleSeed(0);
        else if (oi.needsScheduleSeed()) scheduleSeedRetry(attempt);
      });
  };

  channel.onCommand((cmd) => {
    const accepted = botSync.handleBotFrame(cmd);
    if (cmd.type === "bot:added" && isValidBotPiiId(cmd.botId) && accepted !== false) {
      imCommandGeneration += 1;
      requestAuthoritativeImSync();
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
    clearImTriggerRetry();
    void syncImTriggers(imTriggerSyncEpoch);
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
  };
}
