import type { LocalCloneRuntime } from "../clones/runtime.js";
import { executeEmailApproveSendCommand } from "../credentials/proxy-local-mail.js";
import { stripTrailingSlashes } from "../credentials/credential-broker.js";
import type {
  CredentialProxyOptions,
  startCredentialProxy,
} from "../credentials/index.js";
import type { ComputerProxyController } from "../credentials/proxy-local-computer.js";
import type { MachineE2eeKeyPair } from "../clones/e2ee.js";
import type { PeerKeyPinStore } from "../clones/e2ee-trust.js";
import {
  accumulateMaxSeq,
  createMaxSeqIndex,
  lookupMaxSeq,
  mergeCursorsMaxSeq,
  normalizeChannelKey,
  parsePositiveSeq,
  type InboxAckBeaconStore,
} from "../credentials/inbox-ack-beacon-store.js";
import type { ImConnectorManager } from "../im/im-connector-manager.js";
import type { Logger } from "../logger.js";
import {
  type AgentProcessManager,
  type AgentRouter,
  type PreparedUnreadDelivery,
  type UnreadDeliveryContext,
} from "../manager/index.js";
import { AUDIT_ERROR_MESSAGE_MAX_LEN, scrubAuditSecrets } from "../manager/tool-audit-extractor.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import {
  formatInlinedUnreadWakePrompt,
  JIT_INBOX_PULL_TIMEOUT_MS,
  MAX_INLINE_UNREAD_BYTES,
  MAX_INLINE_UNREAD_MESSAGES,
} from "../manager/unread-delivery.js";
import { appendMemoryCommit } from "../memory/commit.js";
import type { MemoryTurnTracker } from "../memory/turn-diff.js";
import type { PiiStore } from "../pii/store.js";
import type { Cursor, InboxPullResponse, Message } from "../server/contract.js";
import type { WsControlChannel } from "../server/ws-control-channel.js";
import type { createTimelineRecorder } from "../timeline/index.js";
import type { ChannelFollowWatchdog } from "./channel-follow-watchdog.js";
import type { BotWriteFence } from "./daemon-bot-sync.js";
import type { DaemonInstallSource } from "../cli/daemon-install-source.js";
import type { EmitBotAuditEventFn } from "./daemon-types.js";
import type { LocalMachineService } from "./local-machine-service.js";
import type { LocalSelfUploadCache } from "./local-self-upload-cache.js";
import type { DaemonLocalServices, LocalChannelFollowService } from "./local-services.js";
import type { RuntimeReprobeResult } from "./runtime-self-heal.js";
import type { LocalTriggerManager } from "../triggers/manager.js";

type RunningCredentialProxy = Awaited<ReturnType<typeof startCredentialProxy>>;

export interface DaemonLocalServicesDeps {
  machineId?: string;
  machineApiKey?: string;
  hostFingerprint?: string;
  ownerUserId?: string;
  installSource?: DaemonInstallSource;
  localMachineService: LocalMachineService;
  localClones?: LocalCloneRuntime;
  localTriggers?: LocalTriggerManager;
  botWriteFence?: BotWriteFence;
  localPiiStore: PiiStore;
  imConnectorManager: ImConnectorManager;
  localFollowService: LocalChannelFollowService;
  localSelfUploadCache: LocalSelfUploadCache;
  inboxAckBeacons: InboxAckBeaconStore;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  timeline: ReturnType<typeof createTimelineRecorder>;
  memoryTurnTracker?: MemoryTurnTracker;
  workdirFor: (agentId: string) => string;
  log: Logger;
  hasBot: (agentId: string) => boolean;
  isBotCacheReady?: () => boolean;
  getManager: () => AgentProcessManager | null;
  getRouter: () => AgentRouter | null;
  getChannel: () => WsControlChannel | null;
  reprobeRuntimes?: () => Promise<RuntimeReprobeResult>;
  emitBotAuditEvent: EmitBotAuditEventFn;
}

export function createDaemonLocalServices(deps: DaemonLocalServicesDeps): DaemonLocalServices {
  const piiLog = typeof deps.log.child === "function" ? deps.log.child("pii") : deps.log;
  deps.imConnectorManager?.setEmailApproveSendExecutor?.((command) => {
    const fence = deps.botWriteFence?.capture(command.botId);
    const checkWriteAlive = () => (
      fence && deps.botWriteFence
        ? deps.botWriteFence.check(fence, {
            requireCached: deps.isBotCacheReady?.() ?? false,
            requireNotStopped: true,
          })
        : "ok"
    );
    return executeEmailApproveSendCommand(
      deps.imConnectorManager,
      deps.localPiiStore,
      command,
      undefined,
      { log: piiLog, checkWriteAlive },
    );
  });
  return {
    ...(deps.machineId ? { machineId: deps.machineId } : {}),
    ...(deps.machineApiKey ? { machineApiKey: deps.machineApiKey } : {}),
    ...(deps.hostFingerprint ? { hostFingerprint: deps.hostFingerprint } : {}),
    ...(deps.ownerUserId ? { ownerUserId: deps.ownerUserId } : {}),
    ...(deps.installSource ? { installSource: deps.installSource } : {}),
    machine: deps.localMachineService,
    ...(deps.localClones ? { clones: deps.localClones } : {}),
    ...(deps.localTriggers ? { localTriggers: deps.localTriggers } : {}),
    ...(deps.botWriteFence ? { botWriteFence: deps.botWriteFence } : {}),
    pii: deps.localPiiStore,
    im: {
      sendExternalReply: ({ agentId, externalRef, text, attachments }, opts) =>
        deps.imConnectorManager.sendExternalReply(agentId, externalRef, text, attachments, opts),
    },
    imConnectorManager: deps.imConnectorManager,
    follow: deps.localFollowService,
    memory: {
      commit: ({ agentId, launchId }, input) => {
        const manager = deps.getManager();
        if (!deps.hasBot(agentId) || !manager) throw new Error("commit: unknown or unavailable bot");
        const resetSession = manager.prepareLocalReset(agentId, launchId);
        const entry = appendMemoryCommit(deps.workdirFor(agentId), input);
        if (!deps.timeline.recordCommit(agentId, entry.no)) {
          throw new Error(`commit: record ${entry.no} saved, but timeline write failed; session not reset`);
        }
        manager.notifyMemoryCommitted(agentId);
        return {
          no: entry.no,
          reset: entry.reset,
          ...(entry.reset
            ? {
                resetSession: async () => {
                  await deps.memoryTurnTracker?.finishTurn(agentId, {
                    ...manager.auditContext(agentId),
                    sessionClosing: true,
                  });
                  await resetSession();
                  if (deps.getManager()?.snapshot().agents[agentId]?.status === "idle") {
                    deps.getRouter()?.markLocallyStopped(agentId);
                  }
                },
              }
            : {}),
        };
      },
      onResetError: (agentId, error) => {
        const raw = error instanceof Error ? error.message : String(error);
        const message = scrubAuditSecrets(raw).slice(0, AUDIT_ERROR_MESSAGE_MAX_LEN);
        deps.log.error("memory commit saved but reset failed", { agentId, error: message });
        deps.emitBotAuditEvent(
          agentId,
          { kind: "error", payload: { scope: "reset", code: "commit_reset_failed", message, model: null } },
          deps.getManager()?.auditContext(agentId),
        );
      },
    },
    selfUploads: deps.localSelfUploadCache,
    ackBeacons: deps.inboxAckBeacons,
    ...(deps.e2eeKey ? { e2eeKey: deps.e2eeKey } : {}),
    ...(deps.peerKeyPinStore ? { peerKeyPinStore: deps.peerKeyPinStore } : {}),
    wakeIngress: (frame) => {
      const channel = deps.getChannel();
      return channel ? channel.ingestLocalWake(frame) : Promise.resolve("rejected");
    },
    ...(deps.reprobeRuntimes ? { reprobeRuntimes: deps.reprobeRuntimes } : {}),
    getWakeCounters: () => deps.getChannel()?.getLocalWakeCounters() ?? { localWin: 0, wsWin: 0, localErr: 0 },
    recordLocalWakeError: () => deps.getChannel()?.recordLocalWakeError(),
  };
}

export interface DaemonCredentialProxyCallbacksDeps {
  localServices: DaemonLocalServices;
  timeline: ReturnType<typeof createTimelineRecorder>;
  inboxAckBeacons: InboxAckBeaconStore;
  memoryTurnTracker?: MemoryTurnTracker;
  log: Logger;
  getManager: () => AgentProcessManager | null;
  getChannel: () => WsControlChannel | null;
  resolveOwnerHandle?: (agentId: string) => string | undefined;
  computerController?: ComputerProxyController;
  emitBotAuditEvent: EmitBotAuditEventFn;
  onOutboundMessageSent?: (agentId: string) => void;
  onOpTelemetry?: CredentialProxyOptions["onOpTelemetry"];
}

export function createDaemonCredentialProxyOptions(
  deps: DaemonCredentialProxyCallbacksDeps,
): CredentialProxyOptions {
  return {
    localServices: deps.localServices,
    log: typeof deps.log.child === "function" ? deps.log.child("pii") : deps.log,
    ...(deps.resolveOwnerHandle ? { resolveOwnerHandle: deps.resolveOwnerHandle } : {}),
    ...(deps.computerController ? { computerController: deps.computerController } : {}),
    ...(deps.onOutboundMessageSent ? { onOutboundMessageSent: deps.onOutboundMessageSent } : {}),
    ...(deps.onOpTelemetry ? { onOpTelemetry: deps.onOpTelemetry } : {}),
    onInboxPullStart: (agentId) => ({
      owner: deps.getManager()?.timelineTurnOwner(agentId) ?? null,
      pullToken: deps.getChannel()?.beginInboxPull(agentId) ?? null,
    }),
    onInboxPullResponse: (agentId, messages, observationToken) => {
      const token = observationToken && typeof observationToken === "object"
        ? observationToken as {
            owner?: ReturnType<AgentProcessManager["timelineTurnOwner"]>;
          }
        : null;
      deps.timeline.recordInboxPull(agentId, token?.owner ?? null, messages);
    },
    onInboxPullSettled: (agentId, observationToken, { hasMore, emptyPull, drained }) => {
      const pullToken = observationToken && typeof observationToken === "object"
        ? (observationToken as { pullToken?: { epoch: number; dirtyVersion: number; acceptVersion: number } | null }).pullToken
        : null;
      const channel = deps.getChannel();
      if (emptyPull && (!pullToken || !channel || channel.isPullTokenCurrent(agentId, pullToken))) {
        deps.inboxAckBeacons.clearActiveTurn(agentId);
      }
      if (pullToken) channel?.recordPullSettled(agentId, pullToken, { hasMore, drained });
    },
    onInboxPullObservationError: ({ agentId, reason, contentEncoding }) => {
      deps.log.warn("inbox pull timeline observation failed", { agentId, reason, contentEncoding });
    },
    // Bot audit log — Producer B (authoritative for `alook <sub>`). Fires
    // ONLY on `verdict.ok === true`, before the upstream request is written.
    onProxyRequest: (agentId, _method, _pathname, metadata, subcommand) => {
      if (!subcommand) return;

      const context = deps.getManager()?.auditContext(agentId);
      deps.emitBotAuditEvent(agentId, {
        kind: "cli_invocation",
        payload: { subcommand, ...(metadata ? { propertyType: metadata.propertyType } : {}) },
      }, context);
      if (subcommand === "send") {
        setImmediate(() => {
          void deps.memoryTurnTracker?.checkpointTurn(agentId, context);
        });
      }
    },
  };
}

export interface DaemonUnreadDeliveryDeps {
  serverUrl: string;
  useProxyUpstreamPool?: boolean;
  stopSignal: AbortSignal;
  proxy: Pick<RunningCredentialProxy, "fetchUpstream">;
  inboxAckBeacons: InboxAckBeaconStore;
  log: Logger;
  isStopping: () => boolean;
  getEnrolledKey: (agentId: string) => string | undefined;
  getChannel: () => WsControlChannel | null;
  getFollowWatchdog: () => ChannelFollowWatchdog | null;
  listExcludeChannelIds?: (agentId: string) => string[];
}

interface AckCursorEntry { channel: string; channelId: string; seq: number }
interface StashedServerAckedBatch { messages: Message[]; ackCursors: AckCursorEntry[]; ackApplied: Cursor[] }

const MAX_STASHED_SERVER_ACKED_MESSAGES = 64;

function messageDedupeKey(message: Pick<Message, "channel" | "seq">): string {
  const seq = parsePositiveSeq(message.seq);
  return `${normalizeChannelKey(message.channel)}::${seq ?? message.seq}`;
}

function dedupeMessages(a: readonly Message[], b: readonly Message[]): Message[] {
  const seen = new Set<string>();
  const out: Message[] = [];
  for (const msg of [...a, ...b]) {
    const k = messageDedupeKey(msg);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(msg);
  }
  return out;
}

function mergeAckCursorLists(a: readonly AckCursorEntry[], b: readonly AckCursorEntry[]): AckCursorEntry[] {
  const byKey = new Map<string, AckCursorEntry>();
  for (const item of [...a, ...b]) {
    const key = normalizeChannelKey(item.channel);
    const prev = byKey.get(key);
    if (!prev || item.seq > prev.seq || (!prev.channelId && item.channelId)) {
      byKey.set(key, {
        channel: prev && prev.seq > item.seq ? prev.channel : item.channel,
        channelId: item.channelId || prev?.channelId || "",
        seq: Math.max(item.seq, prev?.seq ?? 0),
      });
    }
  }
  return [...byKey.values()];
}

export interface PrepareUnreadDeliveryController {
  (agentId: string, message: AgentMsg, context?: UnreadDeliveryContext): Promise<PreparedUnreadDelivery>;
  clearAgent(agentId: string): void;
  hasStashed(agentId: string): boolean;
}

export function createPrepareUnreadDelivery(deps: DaemonUnreadDeliveryDeps): PrepareUnreadDeliveryController {
  const unacceptedServerAckedByAgent = new Map<string, StashedServerAckedBatch>();

  const stashServerAcked = (
    agentId: string,
    messages: readonly Message[],
    ackCursors: readonly AckCursorEntry[],
    ackApplied: readonly Cursor[],
  ): void => {
    const prev = unacceptedServerAckedByAgent.get(agentId);
    const combined = dedupeMessages(prev?.messages ?? [], messages);
    unacceptedServerAckedByAgent.set(agentId, {
      messages: combined.length > MAX_STASHED_SERVER_ACKED_MESSAGES
        ? combined.slice(-MAX_STASHED_SERVER_ACKED_MESSAGES)
        : combined,
      ackCursors: mergeAckCursorLists(prev?.ackCursors ?? [], ackCursors),
      ackApplied: mergeCursorsMaxSeq(prev?.ackApplied ?? [], ackApplied),
    });
  };

  const clearStashedMessages = (agentId: string, delivered: readonly Message[]): boolean => {
    const prev = unacceptedServerAckedByAgent.get(agentId);
    if (!prev) return false;
    const deliveredKeys = new Set(delivered.map(messageDedupeKey));
    const remaining = prev.messages.filter((m) => !deliveredKeys.has(messageDedupeKey(m)));
    if (remaining.length === 0) {
      unacceptedServerAckedByAgent.delete(agentId);
      return false;
    }
    unacceptedServerAckedByAgent.set(agentId, { ...prev, messages: remaining });
    return true;
  };

  const pullAgentInboxForDelivery = async (
    agentId: string,
    autoAck: boolean,
  ): Promise<InboxPullResponse | null> => {
    const runnerKey = deps.getEnrolledKey(agentId);
    if (!runnerKey || deps.isStopping()) return null;
    try {
      const excludeChannelIds = deps.listExcludeChannelIds?.(agentId) ?? [];
      const scopeFields = {
        excludeDmChildThreads: true,
        ...(excludeChannelIds.length > 0 ? { excludeChannelIds } : {}),
      };
      const init = {
        method: "POST",
        headers: {
          authorization: `Bearer ${runnerKey}`,
          "content-type": "application/json",
          "x-agent-id": agentId,
          "x-client": "daemon",
        },
        body: JSON.stringify(
          autoAck
            ? { max: MAX_INLINE_UNREAD_MESSAGES, maxBytes: MAX_INLINE_UNREAD_BYTES, ackPulled: true, ...scopeFields }
            : { max: MAX_INLINE_UNREAD_MESSAGES + 1, ...scopeFields },
        ),
        signal: AbortSignal.any([deps.stopSignal, AbortSignal.timeout(JIT_INBOX_PULL_TIMEOUT_MS)]),
      };
      const serverBase = stripTrailingSlashes(deps.serverUrl);
      const res = deps.useProxyUpstreamPool
        ? await deps.proxy.fetchUpstream("/api/community/users/me/inbox/pull", init)
        : await fetch(`${serverBase}/api/community/users/me/inbox/pull`, init);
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
        ...(Array.isArray(data.ackApplied) ? { ackApplied: data.ackApplied } : {}),
        ...(Array.isArray(data.ackFailed) ? { ackFailed: data.ackFailed } : {}),
      };
    } catch (err) {
      deps.log.warn("jit inbox pull failed; falling back to wake notice", {
        agentId,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  };

  const prepare = async (
    agentId: string,
    message: AgentMsg,
    context?: UnreadDeliveryContext,
  ): Promise<PreparedUnreadDelivery> => {
    const channel = deps.getChannel();
    const epoch = channel?.modelSeenGeneration(agentId) ?? 0;
    const launchId = message.unreadLaunchId;
    const autoAck = context?.delivery === "prompt";
    const isCurrentEpoch = () => !deps.isStopping() && (deps.getChannel()?.modelSeenGeneration(agentId) ?? 0) === epoch;
    const onUnacceptedDrop = (retryable: boolean) => {
      if (!isCurrentEpoch()) return;
      deps.getChannel()?.recordReturned(agentId, epoch, { retryable, launchId });
    };
    const fallbackResult = (text: string): PreparedUnreadDelivery => ({
      kind: "deliver" as const,
      text,
      includeWakeFooter: true,
      onAccepted: () => {
        if (!isCurrentEpoch()) return;
        deps.getChannel()?.recordAccepted(agentId, epoch, { fallback: true, launchId });
      },
      onReturned: onUnacceptedDrop,
      onRejected: onUnacceptedDrop,
    });
    try {
      if (autoAck) deps.inboxAckBeacons.clearActiveTurn(agentId);
      const pullToken = deps.getChannel()?.beginInboxPull(agentId);
      // Never request a second server-side ackPulled batch while an unaccepted
      // server-acked batch is still stashed; keeps stashed size <= 20 on retries.
      const hasStashedBeforePull = (unacceptedServerAckedByAgent.get(agentId)?.messages.length ?? 0) > 0;
      const requestAutoAck = autoAck && !hasStashedBeforePull;
      const pull = await pullAgentInboxForDelivery(agentId, requestAutoAck);
      if (autoAck) deps.inboxAckBeacons.clearActiveTurn(agentId);
      const stashed = unacceptedServerAckedByAgent.get(agentId);
      if (!pull && !stashed) return fallbackResult(message.text);

      const effectivePull: InboxPullResponse = pull ?? { messages: [], hasMore: true, markedCount: 0 };
      const newlyAckedCursors = requestAutoAck && Array.isArray(effectivePull.ackApplied) && effectivePull.ackApplied.length > 0
        ? effectivePull.ackApplied
        : [];
      if (newlyAckedCursors.length > 0 && effectivePull.messages.length > 0) {
        const appliedIdx = createMaxSeqIndex();
        accumulateMaxSeq(appliedIdx, newlyAckedCursors);
        const idByChannel = new Map((effectivePull.ackCursors ?? []).map((c) => [normalizeChannelKey(c.channel), c.channelId]));
        const newlyAcked = effectivePull.messages.filter((msg) => {
          const seq = parsePositiveSeq(msg.seq);
          if (seq === null) return false;
          const k = normalizeChannelKey(msg.channel);
          return lookupMaxSeq(appliedIdx, k, idByChannel.get(k)) >= seq;
        });
        if (newlyAcked.length > 0) {
          stashServerAcked(agentId, newlyAcked, effectivePull.ackCursors ?? [], newlyAckedCursors);
        }
      }

      const activeStash = unacceptedServerAckedByAgent.get(agentId);
      const stashedKeySet = new Set((activeStash?.messages ?? []).map(messageDedupeKey));
      const mergedMessages = dedupeMessages(activeStash?.messages ?? [], effectivePull.messages);
      const mergedAckCursors = mergeAckCursorLists(activeStash?.ackCursors ?? [], effectivePull.ackCursors ?? []);
      const alreadyAckedCursors = mergeCursorsMaxSeq(activeStash?.ackApplied ?? [], newlyAckedCursors);

      // Fresh prompt turns never deduplicate against prior-turn inCurrentTurn beacons,
      // eliminating any race with late-draining command_accepted events during the HTTP await.
      const filteredMessages = autoAck
        ? mergedMessages
        : deps.inboxAckBeacons.filterUndeliveredMessages(agentId, mergedMessages, mergedAckCursors);
      const formatted = formatInlinedUnreadWakePrompt(
        {
          ...effectivePull,
          messages: filteredMessages,
          ...(mergedAckCursors.length > 0 ? { ackCursors: mergedAckCursors } : {}),
        },
        {
          fallbackText: message.text,
          ...(alreadyAckedCursors.length > 0 ? { alreadyAckedCursors } : {}),
          issueAckBeacon: () => deps.inboxAckBeacons.allocateId(agentId),
        },
      );
      const freshWatchdogCursors = formatted.kind === "inlined"
        ? formatted.ackCursors.filter(
            (cursor) => !deps.inboxAckBeacons.hasPendingCursor(agentId, cursor.channel, cursor.seq, cursor.channelId),
          )
        : [];
      if (newlyAckedCursors.length > 0) {
        deps.inboxAckBeacons.consumeAcknowledgedCursors(agentId, newlyAckedCursors);
      }
      if (formatted.kind === "empty") {
        return {
          kind: "skip",
          onSkipped: () => {
            if (isCurrentEpoch()) deps.getChannel()?.recordSkipped(agentId, epoch, launchId, pullToken?.dirtyVersion);
          },
        };
      }
      if (formatted.kind === "fallback") return fallbackResult(formatted.text);
      const deliveredServerAcked = stashedKeySet.size > 0
        ? formatted.inlinedMessages.filter((m) => stashedKeySet.has(messageDedupeKey(m)))
        : [];
      return {
        kind: "deliver",
        text: formatted.text,
        includeWakeFooter: false,
        inlinedMessages: formatted.inlinedMessages,
        onAccepted: () => {
          if (!isCurrentEpoch()) return;
          const hasRemainingStash = clearStashedMessages(agentId, formatted.inlinedMessages);
          const followWatchdog = deps.getFollowWatchdog();
          for (const cursor of freshWatchdogCursors) {
            followWatchdog?.observeIncomingChannelMessage(agentId, cursor.channel, cursor.channelId);
          }
          if (formatted.ackBeaconId && formatted.unackedCursors.length > 0) {
            deps.inboxAckBeacons.commitAccepted(agentId, formatted.ackBeaconId, formatted.unackedCursors);
          }
          deps.getChannel()?.recordAccepted(agentId, epoch, {
            truncated: formatted.truncated && !hasRemainingStash,
            launchId,
            dirtyVersion: pullToken?.dirtyVersion,
          });
          if (hasRemainingStash) {
            deps.getChannel()?.recordReturned(agentId, epoch, { retryable: true, launchId });
          }
        },
        onReturned: (retryable) => {
          // Re-stash server-acked messages even if an epoch bump raced this retryable return,
          // as long as the daemon is not stopping and the bot has not been removed.
          if (retryable && deliveredServerAcked.length > 0 && !deps.isStopping() && deps.getEnrolledKey(agentId)) {
            stashServerAcked(agentId, deliveredServerAcked, mergedAckCursors, alreadyAckedCursors);
          }
          if (!isCurrentEpoch()) return;
          if (formatted.ackBeaconId) deps.inboxAckBeacons.rollbackBeacon(agentId, formatted.ackBeaconId);
          deps.getChannel()?.recordReturned(agentId, epoch, { retryable, launchId });
        },
        onRejected: onUnacceptedDrop,
      };
    } catch {
      return fallbackResult(message.text);
    }
  };
  return Object.assign(prepare, {
    clearAgent(agentId: string) { unacceptedServerAckedByAgent.delete(agentId); },
    hasStashed(agentId: string) { return (unacceptedServerAckedByAgent.get(agentId)?.messages.length ?? 0) > 0; },
  });
}
