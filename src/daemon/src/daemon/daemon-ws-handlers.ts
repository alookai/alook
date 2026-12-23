import { randomUUID } from "node:crypto";
import type { DaemonImTriggerConfig } from "@alook/shared";
import type { MachineAccountsService } from "../accounts/account-service.js";
import type { DaemonLocalClonesRuntime } from "../clones/daemon-runtime.js";
import { openAndSealTunnel, type MachineE2eeKeyPair } from "../clones/e2ee.js";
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
import {
  tunnelIdempotencyKey,
  type TunnelIdempotencyStore,
  type TunnelOutbox,
} from "../clones/tunnel-durability.js";
import { CLONE_HANDLE_RE } from "../clones/jsonl-log.js";
import { formatLocalUnreadPrompt } from "../clones/prompt.js";
import type { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { ImConnectorManager } from "../im/im-connector-manager.js";
import type { Logger } from "../logger.js";
import type { AgentProcessManager, AgentRouter } from "../manager/index.js";
import { AUDIT_ERROR_MESSAGE_MAX_LEN, scrubAuditSecrets } from "../manager/tool-audit-extractor.js";
import type { PiiStore } from "../pii/store.js";
import {
  parseLocalClonesTarget,
  parseRemoteBeacon,
  REMOTE_REQUEST_ID_RE,
  RemoteLocalCloneWireMessageSchema,
  type Message,
} from "../server/contract.js";
import { WS_CONTROL_COMMAND_CONSUMED, type WsControlChannel } from "../server/ws-control-channel.js";
import type { WorkThreadManager } from "../work-threads/index.js";
import type { ChannelFollowWatchdog } from "./channel-follow-watchdog.js";
import type { DaemonBotSyncController } from "./daemon-bot-sync.js";
import type { DaemonRecoveryController } from "./daemon-recovery.js";
import type { DaemonSelfSleepScheduler } from "./daemon-self-sleep.js";
import {
  buildBotRuntimeConfig,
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
      if (!botSync.hasBot(botId)) {
        const bots = await botSync.listMyBotsHttp();
        botSync.replaceBotCache(bots);
      }
      const botMeta = botSync.getBot(botId);
      if (!botMeta) {
        throw new Error(`Bot ${botId} is not bound to this machine`);
      }
      await botSync.enrollAgent(botId);
      const existing = manager.snapshot().agents[botId];
      if (!existing) {
        if (!botMeta.runtime) {
          throw new Error(`Bot ${botId} runtime unavailable for external IM delivery`);
        }
        manager.register(botId, {
          runtimeConfig: buildBotRuntimeConfig({ ...botMeta, runtime: botMeta.runtime }),
          launchId: `im_${randomUUID()}`,
        });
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
  workThreads: WorkThreadManager;
  runtimeUpdater?: Pick<RuntimeUpdater, "handleCommand">;
  accountsService?: Pick<MachineAccountsService, "handleManage" | "buildSnapshot" | "shouldPushInitialSnapshot">;
  localPiiStore: PiiStore;
  inboxAckBeacons: InboxAckBeaconStore;
  selfMachineId?: string;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  replayGuard?: TunnelReplayGuard;
  tunnelOutbox?: TunnelOutbox;
  tunnelIdempotency?: TunnelIdempotencyStore;
  selfSleepScheduler: DaemonSelfSleepScheduler | null;
  botSync: DaemonBotSyncController;
  recovery: DaemonRecoveryController;
  stopSignal: AbortSignal;
  log: Logger;
  isStopping: () => boolean;
  getFollowWatchdog: () => ChannelFollowWatchdog | null;
  getManager?: () => AgentProcessManager | null;
  getLocalClones?: () => DaemonLocalClonesRuntime | null;
  onBotRemoved?: (agentId: string) => void;
  invalidateAgentUnreadBoundary: (agentId: string, preservePending?: boolean, dropLaunchId?: string) => void;
  refreshMachineQuotas: () => void;
  onWorkThreadUsageResync?: () => void;
}

export function registerDaemonWsHandlers(deps: RegisterDaemonWsHandlersDeps): void {
  const {
    opts,
    channel,
    imConnectorManager,
    workThreads,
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
  const resolvePinStore = (): PeerKeyPinStore | undefined =>
    deps.peerKeyPinStore ?? deps.getLocalClones?.()?.peerKeyPinStore;
  const resolveReplayGuard = (): TunnelReplayGuard | undefined =>
    deps.replayGuard ?? deps.getLocalClones?.()?.replayGuard;
  const resolveOutbox = (): TunnelOutbox | undefined =>
    deps.tunnelOutbox ?? deps.getLocalClones?.()?.tunnelOutbox;
  const resolveIdempotency = (): TunnelIdempotencyStore | undefined =>
    deps.tunnelIdempotency ?? deps.getLocalClones?.()?.tunnelIdempotency;
  // Machine lifecycle commands are claimed before diagnostics, bot observers,
  // and AgentRouter; updates never enter agent lifecycle routing.
  channel.onCommand((command) => {
    if (
      command.type !== "work:send"
      && command.type !== "work:stop"
      && command.type !== "work:check_cwd"
      && command.type !== "work:list_dirs"
      && command.type !== "work:session_close"
      && command.type !== "work:steer"
      && command.type !== "work:respond"
    ) {
      return;
    }
    void workThreads.handleCommand(command).catch((err) => {
      log.warn("work thread command failed", {
        type: command.type,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  const isAllowedRemoteSender = (sender: string, mainHandle: string): boolean => {
    const trimmed = sender.trim();
    const lower = trimmed.toLowerCase();
    if (lower === "@system") return true;
    const mainLower = `@${mainHandle.toLowerCase()}`;
    if (lower === mainLower) return true;
    return (
      trimmed.startsWith("@")
      && CLONE_HANDLE_RE.test(trimmed.slice(1))
      && lower.startsWith(`${mainLower}#`)
    );
  };

  channel.onCommand((command) => {
    if (command.type === "local_clones:teardown_remote") {
      const lc = deps.getLocalClones?.();
      if (lc) {
        void lc.teardownRemoteAgent(command.agentId, command.issuedAt).catch((err) => {
          log.warn("remote local clones teardown failed", { agentId: command.agentId, error: String(err) });
        });
      } else {
        try { resolvePinStore()?.clear(command.agentId); } catch {}
        try { resolveOutbox()?.purgeAgent(command.agentId); } catch {}
        try { resolveIdempotency()?.purgeAgent(command.agentId); } catch {}
      }
      return WS_CONTROL_COMMAND_CONSUMED;
    }
    if (command.type !== "machine:tunnel_req") return;
    if (command.kind === "rpc") {
      const lc = deps.getLocalClones?.();
      if (!lc) {
        channel.reportMachineTunnelRes({
          type: "machine:tunnel_res",
          requestId: command.requestId,
          status: 503,
          error: "local clones service unavailable",
          code: "clones_unavailable",
        });
        return WS_CONTROL_COMMAND_CONSUMED;
      }
      void lc.handleTunnelReq(command).then(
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
    }

    void (async () => {
      const localBot = botSync.getBot(command.agentId);
      if (!localBot) {
        channel.reportMachineTunnelRes({
          type: "machine:tunnel_res",
          requestId: command.requestId,
          status: 404,
          error: "bot is not bound to this machine",
          code: "BOT_NOT_FOUND",
        });
        return;
      }
      const pinStore = resolvePinStore();
      const replayGuard = resolveReplayGuard();
      if (!pinStore || !replayGuard) {
        channel.reportMachineTunnelRes(tunnelErrFrame(command.requestId, 503, "clones_unavailable", "remote E2EE trust store unavailable"));
        return;
      }
      try {
        const pinCheck = pinStore.check(command.agentId, command.sourceMachineId, command.sourcePubKey);
        if (!pinCheck.ok || !pinCheck.pinned) {
          log.warn("rejected remote clone wake due to unpinned or mismatched peer E2EE key", {
            agentId: command.agentId,
            sourceMachineId: command.sourceMachineId,
          });
          channel.reportMachineTunnelRes(tunnelErrFrame(command.requestId, 403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_MISMATCH_ACTIONABLE_ERROR));
          return;
        }
      } catch (err) {
        log.warn("rejected remote clone wake due to unreadable E2EE pin store", {
          agentId: command.agentId,
          sourceMachineId: command.sourceMachineId,
          error: String(err),
        });
        channel.reportMachineTunnelRes(tunnelErrFrame(
          command.requestId,
          503,
          err instanceof E2eeTrustStoreError ? err.code : E2EE_PIN_STORE_CORRUPT_CODE,
          err instanceof E2eeTrustStoreError ? err.message : E2EE_PIN_STORE_CORRUPT_ERROR,
        ));
        return;
      }
      const resFrame = await openAndSealTunnel<
        { channel?: unknown; messages?: unknown; hasMore?: unknown; ackBeaconId?: unknown; requestId?: unknown },
        { delivered: boolean; permanent?: boolean }
      >({
        cmd: command,
        selfMachineId,
        e2eeKey,
        replayGuard,
        handle: async (payload) => {
          try {
            const mainHandle = `${localBot.name}#${localBot.discriminator}`;
            const parsedChannel =
              typeof payload.channel === "string" ? parseLocalClonesTarget(payload.channel) : null;
            const parsedBeacon =
              typeof payload.ackBeaconId === "string" ? parseRemoteBeacon(payload.ackBeaconId) : null;
            const ackBeaconValid =
              payload.ackBeaconId === null
              || payload.ackBeaconId === undefined
              || parsedBeacon?.machineId === command.sourceMachineId;
            const rawMsgs = Array.isArray(payload.messages) ? payload.messages : [];
            if (
              parsedChannel?.machineId !== command.sourceMachineId
              || parsedChannel.seq !== null
              || !ackBeaconValid
              || rawMsgs.length < 1
              || rawMsgs.length > 20
            ) {
              return { delivered: false, permanent: true };
            }
            const validMsgs: Message[] = [];
            for (const raw of rawMsgs) {
              const parsedMsg = RemoteLocalCloneWireMessageSchema.safeParse(raw);
              if (!parsedMsg.success) return { delivered: false, permanent: true };
              const msgTarget = parseLocalClonesTarget(parsedMsg.data.channel);
              const replyToSender = parsedMsg.data.content.replyTo?.sender;
              if (
                msgTarget?.machineId !== command.sourceMachineId
                || msgTarget.seq !== null
                || !isAllowedRemoteSender(parsedMsg.data.sender, mainHandle)
                || (replyToSender !== undefined && !isAllowedRemoteSender(replyToSender, mainHandle))
              ) {
                return { delivered: false, permanent: true };
              }
              validMsgs.push(parsedMsg.data as unknown as Message);
            }
            const canonicalBeacon = parsedBeacon
              ? `${parsedBeacon.machineId}:${parsedBeacon.shortId}`
              : null;
            const innerReqId =
              typeof payload.requestId === "string" && REMOTE_REQUEST_ID_RE.test(payload.requestId)
                ? payload.requestId
                : null;
            const msg = {
              id: `${command.agentId}:remote-local-clones:${innerReqId ?? command.requestId}`,
              text: formatLocalUnreadPrompt(validMsgs, payload.hasMore === true, canonicalBeacon),
              includeWakeFooter: false,
            };
            const deliver = async (): Promise<{ delivered: boolean }> => {
              const lc = deps.getLocalClones?.();
              const delivered = lc
                ? await lc.deliverLocalPromptToMain(command.agentId, msg)
                : await recovery.deliverLocalMessage(command.agentId, msg);
              return { delivered };
            };
            const idempotencyStore = resolveIdempotency();
            if (innerReqId && idempotencyStore) {
              return await idempotencyStore.runOnce(
                tunnelIdempotencyKey({
                  kind: "wake",
                  agentId: command.agentId,
                  sourceMachineId: command.sourceMachineId,
                  scope: "wake",
                  requestId: innerReqId,
                }),
                command.agentId,
                deliver,
                (res) => res.delivered === true,
              );
            }
            return await deliver();
          } catch (err) {
            log.warn("remote local clones wake delivery failed", {
              agentId: command.agentId,
              error: String(err),
            });
            return { delivered: false };
          }
        },
      });
      channel.reportMachineTunnelRes(resFrame);
    })();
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
    imCommandGeneration += 1;
    void imConnectorManager.handleCommand(command).catch(() => {
      log.warn("im command failed", { type: command.type });
    });
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "accounts:manage") return;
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
        channel.reportAccountsResult(frame);
      } catch (err) {
        log.warn("accounts:manage failed", {
          requestId: command.requestId,
          error: err instanceof Error ? err.message : String(err),
        });
        channel.reportAccountsResult({
          type: "accounts_result",
          requestId: command.requestId,
          snapshot: deps.accountsService.buildSnapshot(),
          error: { code: "ACCOUNTS_UNAVAILABLE", message: "Account operation failed" },
        });
      }
    })();
    return WS_CONTROL_COMMAND_CONSUMED;
  });
  channel.onCommand((command) => {
    if (command.type !== "pii:manage") return;
    void (async () => {
      try {
        const bots = await botSync.listMyBotsHttp(true);
        const bound = bots.some((bot) => bot.id === command.botId);
        channel.reportPiiResult({
          type: "pii_result",
          botId: command.botId,
          requestId: command.requestId,
          result: bound
            ? await localPiiStore.manage(command.botId, command.operation)
            : { status: "error", code: "PII_BOT_NOT_FOUND" },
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
        inboxAckBeacons.clearAgent(reset.agentId);
      }
      return;
    }
    if (cmd.type === "agent:reset") {
      inboxAckBeacons.clearAgent(cmd.agentId);
      recovery.bumpServerWakeEpoch(cmd.agentId);
      return;
    }
    if (cmd.type === "agent:model_switch") {
      deps.invalidateAgentUnreadBoundary(cmd.agentId, true);
      recovery.bumpServerWakeEpoch(cmd.agentId);
      void deps.getLocalClones?.()?.onBotCommand(cmd.agentId, "model_switch");
      return;
    }
    if (cmd.type === "agent:runtime_config_update") {
      const current = deps.getManager?.()?.agentRuntimeConfig(cmd.agentId);
      const nextRev = cmd.config.runtimeConfigRevision ?? 0;
      const curRev = current?.runtimeConfigRevision ?? 0;
      if (!current || nextRev > curRev) {
        void deps.getLocalClones?.()?.onBotCommand(cmd.agentId, "model_switch");
      }
      return;
    }
    if (cmd.type === "agent:wake" || cmd.type === "agent:event") {
      recovery.bumpServerWakeEpoch(cmd.agentId);
      return;
    }
    if (cmd.type !== "agent:stop" && cmd.type !== "bot:removed") return;
    const agentId = cmd.type === "agent:stop" ? cmd.agentId : cmd.botId;
    if (cmd.type === "agent:stop") {
      void deps.getLocalClones?.()?.onBotCommand(agentId, "stop");
    } else {
      try {
        resolvePinStore()?.clear(agentId);
      } catch (err) {
        log.warn("failed to clear peer E2EE pins on bot removal", { agentId, error: String(err) });
      }
      try { resolveOutbox()?.purgeAgent(agentId); } catch (err) {
        log.warn("failed to purge tunnel outbox on bot removal", { agentId, error: String(err) });
      }
      try { resolveIdempotency()?.purgeAgent(agentId); } catch (err) {
        log.warn("failed to purge tunnel idempotency on bot removal", { agentId, error: String(err) });
      }
      deps.onBotRemoved?.(agentId);
    }
    inboxAckBeacons.clearAgent(agentId);
    recovery.bumpLocalMessageEpoch(agentId);
    recovery.clearInterruptedTurnBestEffort(agentId);
    deps.getFollowWatchdog()?.clearAgent(agentId);
  });
  channel.onCommand((cmd) => {
    botSync.handleBotFrame(cmd);
  });

  const syncImTriggers = async (): Promise<void> => {
    if (deps.isStopping()) return;
    const startGeneration = imCommandGeneration;
    try {
      const res = await fetch(`${opts.serverUrl}/api/community/daemon/im-triggers`, {
        method: "GET",
        headers: { authorization: `Bearer ${opts.machineKey}` },
        signal: deps.stopSignal,
      });
      if (!res.ok || deps.isStopping()) {
        if (!deps.isStopping()) {
          log.warn("im trigger sync returned non-ok status", { status: res.status });
        }
        return;
      }
      const data = (await res.json()) as { triggers?: DaemonImTriggerConfig[] };
      if (!deps.isStopping() && Array.isArray(data.triggers)) {
        // Never let a stale in-flight GET /im-triggers wipe an adapter added by a
        // newer im:config_sync / im:qr_start that arrived while the fetch was pending.
        if (imCommandGeneration !== startGeneration) return;
        imConnectorManager.syncTriggers(data.triggers);
      }
    } catch (error) {
      if (!deps.isStopping()) {
        log.warn("im trigger sync failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  channel.onOpen(() => {
    if (deps.isStopping()) return;
    void recovery.restoreLocalWork()
      .then(() => {
        if (!deps.isStopping()) void resolveOutbox()?.kick();
      })
      .catch((error) => log.warn("local work restore failed", { error: String(error) }));
    void recovery.resyncPendingDiagnostics();
    void syncImTriggers();
    if (deps.accountsService?.shouldPushInitialSnapshot()) {
      channel.reportAccountsResult({
        type: "accounts_result",
        snapshot: deps.accountsService.buildSnapshot(),
      });
    }
    deps.refreshMachineQuotas();
    deps.onWorkThreadUsageResync?.();
  });
}
