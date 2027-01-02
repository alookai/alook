import { OWNER_AUTH_CAPABILITY_HEADER } from "@alook/shared/owner-auth";
import type { LocalCloneRuntime } from "../clones/runtime.js";

async function readBoundedFetchJson(
  res: {
    body?: ReadableStream<Uint8Array> | null;
    bytes?: () => Promise<Uint8Array>;
    text?: () => Promise<string>;
    json: () => Promise<unknown>;
  },
  maxBytes: number,
): Promise<unknown | null> {
  const bodyStream = "body" in res ? res.body : null;
  if (bodyStream && typeof bodyStream.getReader === "function") {
    const reader = bodyStream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks, total).toString("utf8")) as unknown;
  }
  const compat = res as { bytes?: () => Promise<Uint8Array>; text?: () => Promise<string> };
  if (typeof compat.bytes === "function") {
    const raw = await compat.bytes();
    return raw.byteLength > maxBytes ? null : (JSON.parse(Buffer.from(raw).toString("utf8")) as unknown);
  }
  if (typeof compat.text === "function") {
    const text = await compat.text();
    return Buffer.byteLength(text, "utf8") > maxBytes ? null : (JSON.parse(text) as unknown);
  }
  return res.json();
}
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
import { sleepWithSignal } from "../im/wechat-ilink-protocol.js";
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
import type { Cursor, DaemonImTriggerConfig, InboxPullResponse, Message } from "../server/contract.js";
import type { WsControlChannel } from "../server/ws-control-channel.js";
import type { createTimelineRecorder } from "../timeline/index.js";
import type { ChannelFollowWatchdog } from "./channel-follow-watchdog.js";
import { extractReplyToSenders, replyToSenderKey, type ReplyDelayReminder } from "./reply-delay-reminder.js";
import type { BotWriteFence } from "./daemon-bot-sync.js";
import type { DaemonInstallSource } from "../cli/daemon-install-source.js";
import type { EmitBotAuditEventFn } from "./daemon-types.js";
import type { LocalMachineService } from "./local-machine-service.js";
import type { LocalSelfUploadCache } from "./local-self-upload-cache.js";
import type { DaemonLocalServices, LocalChannelFollowService } from "./local-services.js";
import type { RuntimeReprobeResult } from "./runtime-self-heal.js";
import type { LocalTriggerManager } from "../triggers/manager.js";
import type { OwnerBotProfilePin } from "../auth/owner-trust-store.js";
import { tagServerText } from "../auth/owner-message-trust.js";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import { OWNER_VERIFY_MAX_BUFFER_BYTES } from "../credentials/json-response-pipeline.js";

const JIT_PULL_503_RETRY_DELAYS_MS = [150, 300] as const;
const MAX_STASH_PRE_ESTABLISH_RETRIES = 2;

function filterServerAckedMessages(
  messages: readonly Message[],
  ackCursors: readonly Cursor[],
  appliedCursors: readonly Cursor[],
): Message[] {
  if (appliedCursors.length === 0 || messages.length === 0) return [];
  const appliedIdx = createMaxSeqIndex();
  accumulateMaxSeq(appliedIdx, appliedCursors);
  const idByChannel = new Map(ackCursors.map((c) => [normalizeChannelKey(c.channel), c.channelId]));
  return messages.filter((msg) => {
    const seq = parsePositiveSeq(msg.seq);
    const k = normalizeChannelKey(msg.channel);
    return seq !== null && lookupMaxSeq(appliedIdx, k, idByChannel.get(k)) >= seq;
  });
}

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
  ownerIngress?: DaemonGateway;
  protectedTransferDirs?: DaemonLocalServices["protectedTransferDirs"];
  onOwnerTrustChanged?: (change?: { readyChanged?: boolean; trustRootChanged?: boolean }) => void;
  getOwnerTrustSeeds?: () => {
    seedBotIds: string[];
    seedBotProfiles?: Record<string, OwnerBotProfilePin>;
    seedImTriggers: DaemonImTriggerConfig[];
  };
  timeline: ReturnType<typeof createTimelineRecorder>;
  memoryTurnTracker?: MemoryTurnTracker;
  replyDelayReminder?: Pick<ReplyDelayReminder, "clearAgent">;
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
                  deps.replyDelayReminder?.clearAgent(agentId);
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
    ...(deps.ownerIngress ? { ownerIngress: deps.ownerIngress } : {}),
    ...(deps.protectedTransferDirs ? { protectedTransferDirs: deps.protectedTransferDirs } : {}),
    ...(deps.onOwnerTrustChanged ? { onOwnerTrustChanged: deps.onOwnerTrustChanged } : {}),
    ...(deps.getOwnerTrustSeeds ? { getOwnerTrustSeeds: deps.getOwnerTrustSeeds } : {}),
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
  inboxAckBeacons?: InboxAckBeaconStore;
  memoryTurnTracker?: MemoryTurnTracker;
  log: Logger;
  getManager: () => AgentProcessManager | null;
  getChannel: () => WsControlChannel | null;
  resolveOwnerHandle?: (agentId: string) => string | undefined;
  resolveBotHandle?: (agentId: string) => string | undefined;
  computerController?: ComputerProxyController;
  emitBotAuditEvent: EmitBotAuditEventFn;
  onOutboundMessageSent?: (agentId: string) => void;
  replyDelayReminder?: Pick<ReplyDelayReminder, "observeMessages" | "observeChannelReply">;
  onOpTelemetry?: CredentialProxyOptions["onOpTelemetry"];
}

export function createDaemonCredentialProxyOptions(
  deps: DaemonCredentialProxyCallbacksDeps,
): CredentialProxyOptions {
  return {
    localServices: deps.localServices,
    log: typeof deps.log.child === "function" ? deps.log.child("pii") : deps.log,
    ...(deps.resolveOwnerHandle ? { resolveOwnerHandle: deps.resolveOwnerHandle } : {}),
    ...(deps.resolveBotHandle ? { resolveBotHandle: deps.resolveBotHandle } : {}),
    ...(deps.computerController ? { computerController: deps.computerController } : {}),
    ...(deps.onOutboundMessageSent ? { onOutboundMessageSent: deps.onOutboundMessageSent } : {}),
    ...(deps.replyDelayReminder
      ? {
          onChannelResponded: (agentId, target) =>
            deps.replyDelayReminder!.observeChannelReply(agentId, target),
        }
      : {}),
    ...(deps.onOpTelemetry ? { onOpTelemetry: deps.onOpTelemetry } : {}),
    onInboxPullStart: (agentId) => ({
      owner: deps.getManager()?.timelineTurnOwner(agentId) ?? null,
      pullToken: deps.getChannel()?.beginInboxPull(agentId) ?? null,
    }),
    onInboxPullResponse: (agentId, messages, observationToken, replyToSenders) => {
      const token = observationToken && typeof observationToken === "object"
        ? observationToken as {
            owner?: ReturnType<AgentProcessManager["timelineTurnOwner"]>;
          }
        : null;
      deps.timeline.recordInboxPull(agentId, token?.owner ?? null, messages);
      deps.replyDelayReminder?.observeMessages(
        agentId,
        messages,
        deps.resolveBotHandle?.(agentId),
        replyToSenders,
      );
    },
    onInboxPullSettled: (agentId, observationToken, { hasMore, emptyPull, drained }) => {
      const pullToken = observationToken && typeof observationToken === "object"
        ? (observationToken as { pullToken?: { epoch: number; dirtyVersion: number; acceptVersion: number } | null }).pullToken
        : null;
      const channel = deps.getChannel();
      if (emptyPull && (!pullToken || !channel || channel.isPullTokenCurrent(agentId, pullToken))) {
        (deps.inboxAckBeacons ?? deps.localServices.ackBeacons)?.clearActiveTurn(agentId);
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
  replyDelayReminder?: Pick<ReplyDelayReminder, "observeMessages">;
  listExcludeChannelIds?: (agentId: string) => string[];
  ownerIngress?: DaemonGateway;
  resolveOwnerHandle?: (agentId: string) => string | undefined;
  resolveBotHandle?: (agentId: string) => string | undefined;
}

interface AckCursorEntry { channel: string; channelId: string; seq: number }
interface StashedServerAckedBatch {
  messages: Message[];
  ackCursors: AckCursorEntry[];
  ackApplied: Cursor[];
  replyToSenders?: Map<string, string>;
}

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

function computeSafeDroppedCursors(
  rawMessages: readonly Message[],
  deliveredMessages: readonly Message[],
  serverAckCursors?: ReadonlyArray<{ channel: string; channelId: string; seq: number }>,
): Cursor[] {
  if (rawMessages.length <= deliveredMessages.length) return [];
  const deliveredKeys = new Set(deliveredMessages.map(messageDedupeKey));
  const minSurvivingSeqByChannel = new Map<string, number>();
  for (const m of deliveredMessages) {
    const seq = parsePositiveSeq(m.seq);
    if (seq === null || !m.channel) continue;
    const k = normalizeChannelKey(m.channel);
    const prev = minSurvivingSeqByChannel.get(k);
    if (prev === undefined || seq < prev) minSurvivingSeqByChannel.set(k, seq);
  }
  const channelIdByKey = new Map(
    (serverAckCursors ?? []).map((c) => [normalizeChannelKey(c.channel), c.channelId]),
  );
  const safeByChannel = new Map<string, Cursor>();
  for (const m of rawMessages) {
    if (deliveredKeys.has(messageDedupeKey(m)) || !m.channel) continue;
    const seq = parsePositiveSeq(m.seq);
    if (seq === null) continue;
    const k = normalizeChannelKey(m.channel);
    const minSurviving = minSurvivingSeqByChannel.get(k);
    if (minSurviving !== undefined && seq >= minSurviving) continue;
    const prev = safeByChannel.get(k);
    if (!prev || seq > prev.seq) {
      const channelId = channelIdByKey.get(k);
      safeByChannel.set(k, { channel: m.channel, ...(channelId ? { channelId } : {}), seq });
    }
  }
  return [...safeByChannel.values()];
}

export interface PrepareUnreadDeliveryController {
  (agentId: string, message: AgentMsg, context?: UnreadDeliveryContext): Promise<PreparedUnreadDelivery>;
  clearAgent(agentId: string): void;
  hasStashed(agentId: string): boolean;
  consumeStashPreEstablishRetry(agentId: string): boolean;
}

export function createPrepareUnreadDelivery(deps: DaemonUnreadDeliveryDeps): PrepareUnreadDeliveryController {
  const unacceptedServerAckedByAgent = new Map<string, StashedServerAckedBatch>();
  const stashPreEstablishRetriesByAgent = new Map<string, number>();
  const pullTailByAgent = new Map<string, Promise<void>>();

  const withAgentPullLock = async <T>(agentId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = pullTailByAgent.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const tail = prev.then(() => next);
    pullTailByAgent.set(agentId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (pullTailByAgent.get(agentId) === tail) pullTailByAgent.delete(agentId);
    }
  };

  const consumeStashPreEstablishRetry = (agentId: string): boolean => {
    if ((unacceptedServerAckedByAgent.get(agentId)?.messages.length ?? 0) === 0) return false;
    const count = stashPreEstablishRetriesByAgent.get(agentId) ?? 0;
    if (count >= MAX_STASH_PRE_ESTABLISH_RETRIES) return false;
    stashPreEstablishRetriesByAgent.set(agentId, count + 1);
    return true;
  };

  const stashServerAcked = (
    agentId: string,
    messages: readonly Message[],
    ackCursors: readonly AckCursorEntry[],
    ackApplied: readonly Cursor[],
    replyToSenders?: ReadonlyMap<string, string>,
  ): void => {
    const prev = unacceptedServerAckedByAgent.get(agentId);
    const combined = dedupeMessages(prev?.messages ?? [], messages);
    const kept = combined.length > MAX_STASHED_SERVER_ACKED_MESSAGES
      ? combined.slice(-MAX_STASHED_SERVER_ACKED_MESSAGES)
      : combined;
    let boundedSenders: Map<string, string> | undefined;
    if (prev?.replyToSenders || replyToSenders) {
      for (const msg of kept) {
        const seq = typeof msg.seq === "string" ? parsePositiveSeq(msg.seq.trim()) : null;
        const replySeq = typeof msg.content?.replyTo?.seq === "string"
          ? parsePositiveSeq(msg.content.replyTo.seq.trim())
          : null;
        if (seq === null || replySeq === null) continue;
        const key = replyToSenderKey(msg.channel, seq, replySeq);
        const sender = replyToSenders?.get(key) ?? prev?.replyToSenders?.get(key);
        if (sender) (boundedSenders ??= new Map()).set(key, sender);
      }
    }
    unacceptedServerAckedByAgent.set(agentId, {
      messages: kept,
      ackCursors: mergeAckCursorLists(prev?.ackCursors ?? [], ackCursors),
      ackApplied: mergeCursorsMaxSeq(prev?.ackApplied ?? [], ackApplied),
      ...(boundedSenders ? { replyToSenders: boundedSenders } : {}),
    });
  };

  const clearStashedMessages = (agentId: string, delivered: readonly Message[]): boolean => {
    const prev = unacceptedServerAckedByAgent.get(agentId);
    if (!prev) return false;
    const deliveredKeys = new Set(delivered.map(messageDedupeKey));
    const remaining = prev.messages.filter((m) => !deliveredKeys.has(messageDedupeKey(m)));
    if (remaining.length === 0) {
      unacceptedServerAckedByAgent.delete(agentId);
      stashPreEstablishRetriesByAgent.delete(agentId);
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
      const signal = AbortSignal.any([deps.stopSignal, AbortSignal.timeout(JIT_INBOX_PULL_TIMEOUT_MS)]);
      const init = {
        method: "POST",
        headers: {
          authorization: `Bearer ${runnerKey}`,
          "content-type": "application/json",
          "accept-encoding": "identity",
          "x-agent-id": agentId,
          "x-client": "daemon",
          [OWNER_AUTH_CAPABILITY_HEADER]: "1",
        },
        body: JSON.stringify(
          autoAck
            ? { max: MAX_INLINE_UNREAD_MESSAGES, maxBytes: MAX_INLINE_UNREAD_BYTES, ackPulled: true, ...scopeFields }
            : { max: MAX_INLINE_UNREAD_MESSAGES + 1, ...scopeFields },
        ),
        signal,
      };
      const serverBase = stripTrailingSlashes(deps.serverUrl);
      let res: Response | Awaited<ReturnType<typeof deps.proxy.fetchUpstream>>;
      for (let attempt = 0; ; attempt += 1) {
        if (deps.isStopping() || signal.aborted) return null;
        const candidate = deps.useProxyUpstreamPool
          ? await deps.proxy.fetchUpstream("/api/community/users/me/inbox/pull", init)
          : await fetch(`${serverBase}/api/community/users/me/inbox/pull`, init);
        if (candidate.status === 503 && attempt < JIT_PULL_503_RETRY_DELAYS_MS.length) {
          void (candidate as { body?: { cancel?: () => Promise<void> } }).body?.cancel?.().catch(() => {});
          await sleepWithSignal(JIT_PULL_503_RETRY_DELAYS_MS[attempt]!, signal);
          continue;
        }
        res = candidate;
        break;
      }
      if (!res.ok) {
        void (res as { body?: { cancel?: () => Promise<void> } }).body?.cancel?.().catch(() => {});
        return null;
      }
      const rawEnc = (res.headers?.get?.("content-encoding") ?? "").trim().toLowerCase();
      if (deps.ownerIngress?.isPinned() && rawEnc && rawEnc !== "identity") return null;
      const parsed = await readBoundedFetchJson(res, OWNER_VERIFY_MAX_BUFFER_BYTES);
      if (
        !parsed
        || typeof parsed !== "object"
        || Array.isArray(parsed)
        || !Array.isArray((parsed as { messages?: unknown }).messages)
        || !(parsed as { messages: unknown[] }).messages.every(
          (item) => Boolean(item && typeof item === "object" && !Array.isArray(item)),
        )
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

  const ackDroppedInboxCursors = (agentId: string, cursors: readonly Cursor[]): void => {
    const runnerKey = deps.getEnrolledKey(agentId);
    if (!runnerKey || deps.isStopping() || cursors.length === 0) return;
    const init = {
      method: "POST",
      headers: {
        authorization: `Bearer ${runnerKey}`,
        "content-type": "application/json",
        "x-agent-id": agentId,
        "x-client": "daemon",
      },
      body: JSON.stringify({ cursors }),
      signal: AbortSignal.any([deps.stopSignal, AbortSignal.timeout(JIT_INBOX_PULL_TIMEOUT_MS)]),
    };
    const serverBase = stripTrailingSlashes(deps.serverUrl);
    const req = deps.useProxyUpstreamPool
      ? deps.proxy.fetchUpstream("/api/community/users/me/inbox/ack", init)
      : fetch(`${serverBase}/api/community/users/me/inbox/ack`, init);
    void req.catch((err) => {
      deps.log.warn("best-effort ack of dropped spoofed inbox cursors failed", {
        agentId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
  };

  const prepare = async (
    agentId: string,
    message: AgentMsg,
    context?: UnreadDeliveryContext,
  ): Promise<PreparedUnreadDelivery> => {
    const channel = deps.getChannel();
    const epoch = channel?.modelSeenGeneration(agentId) ?? 0;
    const launchId = message.unreadLaunchId;
    const autoAck = context?.delivery === "prompt" && !context?.preSpawn;
    const isCurrentEpoch = () => !deps.isStopping() && (deps.getChannel()?.modelSeenGeneration(agentId) ?? 0) === epoch;
    const onUnacceptedDrop = (retryable: boolean) => {
      if (isCurrentEpoch()) {
        deps.getChannel()?.recordReturned(agentId, epoch, { retryable, launchId });
        return;
      }
      if (
        retryable
        && !deps.isStopping()
        && deps.getEnrolledKey(agentId)
        && consumeStashPreEstablishRetry(agentId)
      ) {
        const ch = deps.getChannel();
        if (ch) ch.recordReturned(agentId, ch.modelSeenGeneration(agentId), { retryable: true, launchId });
      }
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
      const locked = await withAgentPullLock(agentId, async () => {
        if (autoAck) deps.inboxAckBeacons.clearActiveTurn(agentId);
        const pullToken = deps.getChannel()?.beginInboxPull(agentId, launchId);
        // Never request a second server-side ackPulled batch while an unaccepted
        // server-acked batch is still stashed; keeps stashed size <= 20 on retries.
        const hasStashedBeforePull = (unacceptedServerAckedByAgent.get(agentId)?.messages.length ?? 0) > 0;
        const requestAutoAck = autoAck && !hasStashedBeforePull;
        const pull = await pullAgentInboxForDelivery(agentId, requestAutoAck);
        let preVerifyReplySenders: Map<string, string> | undefined;
        if (pull && deps.ownerIngress) {
          const rawMessages = pull.messages;
          preVerifyReplySenders = extractReplyToSenders(rawMessages);
          pull.messages = deps.ownerIngress.verifyInboxMessages(rawMessages, {
            actorKey: agentId,
            botSelfUserId: agentId,
            botSelfHandle: deps.resolveBotHandle?.(agentId),
            fallbackOwnerHandle: deps.resolveOwnerHandle?.(agentId),
          });
          if (!requestAutoAck && pull.messages.length < rawMessages.length) {
            const safeDropped = computeSafeDroppedCursors(rawMessages, pull.messages, pull.ackCursors);
            if (safeDropped.length > 0) ackDroppedInboxCursors(agentId, safeDropped);
          }
        }
        if (autoAck) deps.inboxAckBeacons.clearActiveTurn(agentId);
        const stashed = unacceptedServerAckedByAgent.get(agentId);
        if (!pull && !stashed) return null;

        const effectivePull: InboxPullResponse = pull ?? { messages: [], hasMore: true, markedCount: 0 };
        const newlyAckedCursors =
          requestAutoAck && Array.isArray(effectivePull.ackApplied) && effectivePull.ackApplied.length > 0
            ? effectivePull.ackApplied
            : [];
        const newlyAcked = filterServerAckedMessages(
          effectivePull.messages,
          effectivePull.ackCursors ?? [],
          newlyAckedCursors,
        );
        if (newlyAcked.length > 0 && !deps.isStopping() && deps.getEnrolledKey(agentId)) {
          stashServerAcked(
            agentId,
            newlyAcked,
            effectivePull.ackCursors ?? [],
            newlyAckedCursors,
            preVerifyReplySenders,
          );
        }
        return { pullToken, effectivePull, newlyAckedCursors, preVerifyReplySenders };
      });
      if (!locked) return fallbackResult(message.text);
      const { pullToken, effectivePull, newlyAckedCursors, preVerifyReplySenders } = locked;

      const activeStash = unacceptedServerAckedByAgent.get(agentId);
      const replyToSenders = activeStash?.replyToSenders || preVerifyReplySenders
        ? new Map([...(activeStash?.replyToSenders ?? []), ...(preVerifyReplySenders ?? [])])
        : undefined;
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
      const systemNotice = message.systemNotice
        ? (deps.ownerIngress?.isPinned() ? tagServerText(message.systemNotice) : message.systemNotice)
        : undefined;
      if (formatted.kind === "empty") {
        if (systemNotice) {
          return {
            kind: "deliver",
            text: systemNotice,
            includeWakeFooter: false,
            onAccepted: () => {
              if (isCurrentEpoch()) {
                deps.getChannel()?.recordAccepted(agentId, epoch, {
                  truncated: false,
                  launchId,
                  dirtyVersion: pullToken?.dirtyVersion,
                });
              }
            },
            onReturned: onUnacceptedDrop,
            onRejected: onUnacceptedDrop,
          };
        }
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
        text: systemNotice ? `${formatted.text}\n\n${systemNotice}` : formatted.text,
        includeWakeFooter: false,
        inlinedMessages: formatted.inlinedMessages,
        onAccepted: () => {
          if (!isCurrentEpoch()) return;
          stashPreEstablishRetriesByAgent.delete(agentId);
          const confirmedDelivered = filterServerAckedMessages(
            formatted.inlinedMessages,
            mergedAckCursors,
            alreadyAckedCursors,
          );
          if (confirmedDelivered.length > 0) {
            deps.ownerIngress?.recordDeliveredOwnerCursors(agentId, confirmedDelivered);
          }
          const hasRemainingStash = clearStashedMessages(agentId, formatted.inlinedMessages);
          const followWatchdog = deps.getFollowWatchdog();
          for (const cursor of freshWatchdogCursors) {
            followWatchdog?.observeIncomingChannelMessage(agentId, cursor.channel, cursor.channelId);
          }
          deps.replyDelayReminder?.observeMessages(
            agentId,
            formatted.inlinedMessages,
            deps.resolveBotHandle?.(agentId),
            replyToSenders,
          );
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
            stashServerAcked(agentId, deliveredServerAcked, mergedAckCursors, alreadyAckedCursors, replyToSenders);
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
    clearAgent(agentId: string) {
      unacceptedServerAckedByAgent.delete(agentId);
      stashPreEstablishRetriesByAgent.delete(agentId);
    },
    hasStashed(agentId: string) {
      return (unacceptedServerAckedByAgent.get(agentId)?.messages.length ?? 0) > 0;
    },
    consumeStashPreEstablishRetry,
  });
}
