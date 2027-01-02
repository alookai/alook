import type { DaemonLocalClonesRuntime } from "../clones/daemon-runtime.js";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import type { CredentialBroker } from "../credentials/index.js";
import type { Logger } from "../logger.js";
import type { AgentProcessManager } from "../manager/index.js";
import { BotEnrollFailedError, UnknownBotError } from "../manager/agent-router.js";
import { isValidBotPiiId } from "../pii/store.js";
import { sleepWithSignal } from "../im/wechat-ilink-protocol.js";
import { runtimeModelName, type RuntimeConfig } from "../runtime-config.js";
import type { HostCommand } from "../server/contract.js";
import type { WsControlChannel } from "../server/ws-control-channel.js";
import type { createTimelineRecorder } from "../timeline/index.js";
import type { DaemonBot } from "./daemon-types.js";
import { createStateReconciler, DaemonHttpError, fetchDaemonJson } from "./state-reconciler.js";

const BOT_SYNC_BACKOFF_MS = [250, 500, 1_000, 2_000, 4_000, 15_000, 30_000] as const;
const ENROLL_TRANSIENT_RETRY_DELAYS_MS = [150, 300] as const;
const ENROLL_RETRYABLE_STATUSES = new Set([502, 503]);
const REMOTE_BOT_REFRESH_COOLDOWN_MS = 5_000;
const REMOTE_BOT_CACHE_TTL_MS = 60_000;
const NON_AUTHORITATIVE_REASONS = new Set(["bot:added", "bot:updated", "remote_auth"]);

export interface DaemonBotSyncDeps {
  serverUrl: string;
  machineKey: string;
  stopSignal: AbortSignal;
  log: Logger;
  timeline: ReturnType<typeof createTimelineRecorder>;
  isStopping: () => boolean;
  getBroker: () => CredentialBroker | null;
  getLocalClones?: () => DaemonLocalClonesRuntime | null;
  getManager: () => AgentProcessManager | null;
  getChannel: () => WsControlChannel | null;
  invalidateAgentUnreadBoundary: (agentId: string, preservePending?: boolean, dropLaunchId?: string) => void;
  removeManagedBotDirectory?: (botId: string) => void;
  onBotCacheRemoved?: (botId: string) => void;
  onBotRemovedTeardown?: (botId: string, deleted: boolean) => Promise<void>;
  onBotsReady?: (botIds: readonly string[]) => void;
  onBotsAdded?: (botIds: readonly string[]) => void;
  seedBotMemory?: (botId: string, seedMemoryMd: string) => void;
  onSchedulesStatus?: (hasActiveSchedules: boolean) => void;
  botSyncBackoffMs?: readonly number[];
  ownerIngress?: Pick<
    DaemonGateway,
    | "isPinned"
    | "getPinnedOwnerHandle"
    | "filterSyncedBots"
    | "getAuthorizedBotProfile"
    | "recordSyncedBot"
    | "removeSyncedBot"
  > & Partial<Pick<DaemonGateway, "syncDurableBotProfile">>;
}

export interface BotWriteFenceToken {
  readonly botId: string;
  readonly lifecycleEpoch: number;
  readonly deletedEpoch?: number;
  readonly modelSeenGen?: number;
}

export type BotWriteFenceStatus = "ok" | "stopped" | "removed";

interface BotWriteFenceCheckOptions {
  readonly requireCached?: boolean;
  readonly requireNotStopped?: boolean;
  readonly checkModelSeen?: boolean;
}

export interface BotWriteFence {
  capture: (botId: string) => BotWriteFenceToken;
  check: (token: BotWriteFenceToken, opts?: BotWriteFenceCheckOptions) => BotWriteFenceStatus;
  wasDeletedSince?: (token: BotWriteFenceToken) => boolean;
}

export interface DaemonBotSyncController {
  hasBot: (agentId: string) => boolean;
  getBot: (agentId: string) => Omit<DaemonBot, "id"> | undefined;
  listBotIds: () => string[];
  botCount: () => number;
  isBotCacheReady: () => boolean;
  writeFence: BotWriteFence;
  markBotStopped: (agentId: string) => void;
  clearBotStopped: (agentId: string) => void;
  isAllowedRemoteBot: (agentId: string) => Promise<boolean>;
  isAllowedPeerMachine?: (machineId: string) => Promise<boolean>;
  revokeRemoteBot: (agentId: string) => void;
  getEnrolledKey: (agentId: string) => string | undefined;
  listMyBotsHttp: (includeInactive?: boolean) => Promise<DaemonBot[]>;
  refreshBotCache: () => Promise<void>;
  ensureBotRuntime: (agentId: string) => Promise<void>;
  seedBotRuntimeFallback: (agentId: string, config: RuntimeConfig) => void;
  coldStartWarmup: () => Promise<boolean>;
  enrollAgent: (agentId: string) => Promise<string>;
  ensureBotEnrolled: (agentId: string) => Promise<void>;
  handleBotFrame: (cmd: HostCommand) => boolean;
  pause?: () => void;
}

export function createDaemonBotSync(deps: DaemonBotSyncDeps): DaemonBotSyncController {
  const { log, timeline } = deps;
  const enrolledKeys = new Map<string, string>();
  const inFlightEnrollments = new Map<string, Promise<string>>();
  const enrollEpochs = new Map<string, number>();
  const botMutationEpochs = new Map<string, number>();
  const botLifecycleEpochs = new Map<string, number>();
  const botDeletedEpochs = new Map<string, number>();
  const stoppedBots = new Set<string>();
  const botsById = new Map<string, Omit<DaemonBot, "id">>();
  const allowedRemoteBotIds = new Set<string>();
  const allowedPeerMachineIds = new Set<string>();
  let botCacheReady = false;
  let remoteBotAuthReady = false;
  let peerMachineAuthReady = false;
  let remoteAuthEpoch = 0;
  let lastRemoteBotSyncMs = 0;
  let lastRemoteBotRefreshMs = 0;
  let currentRunAuthoritative = false;

  const bump = (map: Map<string, number>, key: string): number => {
    const next = (map.get(key) ?? 0) + 1;
    map.set(key, next);
    return next;
  };

  function replaceAllowedRemoteAuth(
    botIds: readonly string[] | undefined,
    peerMachineIds: readonly string[] | undefined,
  ): void {
    if (botIds !== undefined) {
      allowedRemoteBotIds.clear();
      for (const id of botIds) allowedRemoteBotIds.add(id);
      remoteBotAuthReady = true;
    }
    if (peerMachineIds !== undefined) {
      allowedPeerMachineIds.clear();
      for (const id of peerMachineIds) allowedPeerMachineIds.add(id);
      peerMachineAuthReady = true;
    }
    if (botIds !== undefined || peerMachineIds !== undefined) lastRemoteBotSyncMs = Date.now();
  }

  function revokeRemoteBot(agentId: string): void {
    remoteAuthEpoch += 1;
    allowedRemoteBotIds.delete(agentId);
    lastRemoteBotRefreshMs = Date.now();
  }

  async function fetchMyBotsPayload(includeInactive = false, signal?: AbortSignal) {
    const query = includeInactive ? "?includeInactive=true" : "";
    const json = await fetchDaemonJson<{
      bots?: DaemonBot[];
      allowedRemoteBotIds?: unknown;
      allowedPeerMachineIds?: unknown;
      hasActiveSchedules?: unknown;
    }>({
      serverUrl: deps.serverUrl,
      path: `/api/community/daemon/bots${query}`,
      machineKey: deps.machineKey,
      signal: signal ?? deps.stopSignal,
      timeoutMs: signal ? 0 : 10_000,
      label: "listMyBots",
    });
    const bots = Array.isArray(json.bots)
      ? json.bots.filter((b) => typeof b?.id === "string" && isValidBotPiiId(b.id))
      : [];
    const fetchedRemote = Array.isArray(json.allowedRemoteBotIds)
      ? json.allowedRemoteBotIds.filter((id): id is string => typeof id === "string" && isValidBotPiiId(id))
      : undefined;
    const fetchedPeers = Array.isArray(json.allowedPeerMachineIds)
      ? json.allowedPeerMachineIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : undefined;
    const hasActiveSchedules = typeof json.hasActiveSchedules === "boolean" ? json.hasActiveSchedules : undefined;
    return {
      bots,
      ...(fetchedRemote !== undefined ? { allowedRemoteBotIds: fetchedRemote } : {}),
      ...(fetchedPeers !== undefined ? { allowedPeerMachineIds: fetchedPeers } : {}),
      ...(hasActiveSchedules !== undefined ? { hasActiveSchedules } : {}),
    };
  }

  const listMyBotsHttp = async (includeInactive = false): Promise<DaemonBot[]> =>
    (await fetchMyBotsPayload(includeInactive)).bots;

  function restorePendingIdleResetEvents(agentId: string): void {
    const channel = deps.getChannel();
    if (!channel) return;
    for (const pending of timeline.pendingIdleResetEvents(agentId)) {
      channel.restorePendingBotAuditEvent({
        type: "bot_audit_event",
        eventId: pending.eventId,
        occurredAt: pending.occurredAt,
        agentId,
        sessionId: null,
        launchId: null,
        event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
      });
    }
  }

  function sampleKnownBotIds(): Set<string> {
    const ids = new Set<string>([...botsById.keys(), ...enrolledKeys.keys(), ...inFlightEnrollments.keys()]);
    const manager = deps.getManager();
    if (manager) {
      for (const id of Object.keys(manager.snapshot().agents)) {
        if (!manager.isCloneWorkload?.(id)) ids.add(id);
      }
    }
    for (const id of deps.getLocalClones?.()?.runtime.loadedCloneAgentIds() ?? []) ids.add(id);
    return ids;
  }

  function teardownRemovedBot(botId: string, opts: { deleted: boolean; fromCacheSync: boolean }): void {
    const manager = deps.getManager();
    botsById.delete(botId);
    stoppedBots.delete(botId);
    bump(botLifecycleEpochs, botId);
    if (opts.deleted) bump(botDeletedEpochs, botId);
    const clonesWipe = Promise.resolve(deps.getLocalClones?.()?.onBotCommand(botId, opts.deleted ? "removed" : "stop"));
    revokeRemoteBot(botId);
    enrolledKeys.delete(botId);
    inFlightEnrollments.delete(botId);
    const removedEpoch = bump(enrollEpochs, botId);
    deps.getBroker()?.revokeAgent(botId);
    if (opts.fromCacheSync) deps.onBotCacheRemoved?.(botId);
    const deleteDir = opts.deleted && Boolean(deps.removeManagedBotDirectory);
    const stopWork = Promise.resolve(manager?.stop(botId, {
      awaitPendingSpawn: true,
      clearAgentConfig: true,
      ...(deleteDir ? { throwOnStopFailure: true } : {}),
    }));
    const isStillRemoved = () => !botsById.has(botId) && enrollEpochs.get(botId) === removedEpoch;
    void stopWork.then(
      () => {
        if (!isStillRemoved()) return;
        deps.getBroker()?.revokeAgent(botId);
        manager?.forgetAgent?.(botId);
      },
      () => { if (isStillRemoved()) deps.getBroker()?.revokeAgent(botId); },
    );
    const extraTeardown = Promise.resolve(deps.onBotRemovedTeardown?.(botId, opts.deleted));
    if (deleteDir) {
      void Promise.all([stopWork, clonesWipe, extraTeardown]).then(
        () => { if (!deps.isStopping() && isStillRemoved()) deps.removeManagedBotDirectory!(botId); },
        (error) => log.warn("skipped removing deleted bot directory after teardown failure", {
          botId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } else {
      void clonesWipe.catch(() => {});
      void extraTeardown.catch(() => {});
    }
  }

  function resolvePinnedOwnerParts(
    fallbackName: string | undefined,
    fallbackDiscriminator: string | undefined,
  ): { ownerName: string | undefined; ownerDiscriminator: string | undefined } {
    const handle = deps.ownerIngress?.getPinnedOwnerHandle();
    if (handle) {
      const clean = handle.trim().replace(/^@+/, "");
      const hashIdx = clean.lastIndexOf("#");
      if (hashIdx > 0 && hashIdx < clean.length - 1) {
        return { ownerName: clean.slice(0, hashIdx), ownerDiscriminator: clean.slice(hashIdx + 1) };
      }
    }
    return { ownerName: fallbackName, ownerDiscriminator: fallbackDiscriminator };
  }

  function resolveEffectiveBotIdentity(
    botId: string,
    incoming: Pick<DaemonBot, "name" | "discriminator" | "description" | "ownerName" | "ownerDiscriminator">,
    fallback?: Omit<DaemonBot, "id">,
  ) {
    const pinnedProfile = deps.ownerIngress?.getAuthorizedBotProfile(botId);
    const src = fallback ?? incoming;
    return {
      name: pinnedProfile?.name ?? src.name,
      discriminator: pinnedProfile?.discriminator ?? src.discriminator,
      description: pinnedProfile ? pinnedProfile.description : src.description,
      ...resolvePinnedOwnerParts(src.ownerName, src.ownerDiscriminator),
    };
  }

  function stopBotForIdentityChange(botId: string, updatedEpoch: number): void {
    const manager = deps.getManager();
    const channel = deps.getChannel();
    if (!manager) return;
    deps.invalidateAgentUnreadBoundary(botId, true);
    void manager.stop(botId).then(() => {
      if (
        deps.isStopping()
        || !botsById.has(botId)
        || botMutationEpochs.get(botId) !== updatedEpoch
      ) {
        return;
      }
      const activity = manager.agentActivity(botId);
      if (!activity || activity === "idle") channel?.recordAgentActivity(botId, "idle");
    });
  }

  function applyBotCacheSnapshot(
    bots: DaemonBot[],
    options: { knownBotIds: ReadonlySet<string>; mutationEpochSnapshot: ReadonlyMap<string, number> },
  ): void {
    const priorBotIds = botCacheReady ? new Set(botsById.keys()) : null;
    const priorBots = new Map(botsById);
    const isFresh = (id: string) => (botMutationEpochs.get(id) ?? 0) !== (options.mutationEpochSnapshot.get(id) ?? 0);
    const preserved = new Map<string, Omit<DaemonBot, "id">>();
    for (const [id, entry] of botsById) if (isFresh(id)) preserved.set(id, entry);

    if (deps.ownerIngress?.isPinned() && deps.ownerIngress.syncDurableBotProfile) {
      for (const b of bots) {
        if (isFresh(b.id)) continue;
        const outcome = deps.ownerIngress.syncDurableBotProfile(b);
        if (outcome.kind === "applied" && outcome.mode === "bot:added" && b.seedMemoryMd !== undefined) {
          deps.seedBotMemory?.(b.id, b.seedMemoryMd);
        }
      }
    }

    botsById.clear();
    const filteredBots = deps.ownerIngress ? deps.ownerIngress.filterSyncedBots(bots) : bots;
    const identityChangedBotIds: string[] = [];
    for (const b of filteredBots) {
      if (isFresh(b.id) && !preserved.has(b.id)) continue;
      const live = preserved.get(b.id);
      const useFetched = Boolean(
        b.runtime && (!live?.runtime || (b.runtimeConfigRevision ?? 0) >= (live.runtimeConfigRevision ?? 0)),
      );
      const nextEntry = {
        runtime: useFetched ? b.runtime : (live?.runtime ?? b.runtime),
        modelName: useFetched ? b.modelName : (live?.modelName ?? b.modelName),
        reasoningEffort: useFetched ? b.reasoningEffort : (live?.reasoningEffort ?? b.reasoningEffort),
        runtimeConfigRevision: useFetched
          ? b.runtimeConfigRevision
          : (live?.runtimeConfigRevision ?? b.runtimeConfigRevision),
        ...resolveEffectiveBotIdentity(b.id, b, live),
      };
      botsById.set(b.id, nextEntry);
      const prior = priorBots.get(b.id);
      if (
        !live
        && prior
        && (prior.name !== nextEntry.name
          || prior.discriminator !== nextEntry.discriminator
          || (prior.description ?? "") !== (nextEntry.description ?? ""))
      ) {
        identityChangedBotIds.push(b.id);
      }
      restorePendingIdleResetEvents(b.id);
    }
    for (const [id, entry] of preserved) if (!botsById.has(id)) botsById.set(id, entry);
    for (const changedId of identityChangedBotIds) {
      const updatedEpoch = bump(botMutationEpochs, changedId);
      stopBotForIdentityChange(changedId, updatedEpoch);
    }
    for (const priorId of options.knownBotIds) {
      if (botsById.has(priorId) || isFresh(priorId)) continue;
      log.debug("bot removed while offline; tearing down", { botId: priorId });
      teardownRemovedBot(priorId, { deleted: false, fromCacheSync: true });
    }
    botCacheReady = true;
    deps.onBotsReady?.([...botsById.keys()].filter((id) => !stoppedBots.has(id)));
    if (priorBotIds) {
      const addedIds = [...botsById.keys()].filter((id) => !priorBotIds.has(id));
      if (addedIds.length > 0) deps.onBotsAdded?.(addedIds);
    }
  }

  const botReconciler = createStateReconciler({
    stopSignal: deps.stopSignal,
    backoffMs: deps.botSyncBackoffMs ?? BOT_SYNC_BACKOFF_MS,
    reconcile: async (ctx) => {
      const authoritative = [...ctx.reasons].some((r) => !NON_AUTHORITATIVE_REASONS.has(r));
      currentRunAuthoritative = authoritative;
      const authEpoch = remoteAuthEpoch;
      const knownBotIds = sampleKnownBotIds();
      const mutationEpochSnapshot = new Map(botMutationEpochs);
      try {
        const payload = await fetchMyBotsPayload(false, ctx.signal);
        if (deps.isStopping() || deps.stopSignal.aborted) return;
        if (remoteAuthEpoch === authEpoch) {
          replaceAllowedRemoteAuth(payload.allowedRemoteBotIds, payload.allowedPeerMachineIds);
          if (payload.allowedRemoteBotIds !== undefined || payload.allowedPeerMachineIds !== undefined) {
            lastRemoteBotRefreshMs = Date.now();
          }
        }
        if (authoritative) {
          applyBotCacheSnapshot(payload.bots, { knownBotIds, mutationEpochSnapshot });
        } else if (ctx.reasons.has("bot:added") || ctx.reasons.has("bot:updated")) {
          for (const matched of payload.bots) {
            if ((botMutationEpochs.get(matched.id) ?? 0) !== (mutationEpochSnapshot.get(matched.id) ?? 0)) continue;
            const cur = botsById.get(matched.id);
            if (!cur || cur.runtime || !matched.runtime) continue;
            botsById.set(matched.id, {
              ...cur,
              runtime: matched.runtime,
              modelName: matched.modelName,
              reasoningEffort: matched.reasoningEffort,
              runtimeConfigRevision: matched.runtimeConfigRevision,
            });
          }
        }
        if (payload.hasActiveSchedules !== undefined) deps.onSchedulesStatus?.(payload.hasActiveSchedules);
        if (ctx.reasons.has("ws_open")) {
          log.info("cold-start bot-cache warmup succeeded", { bots: botsById.size, attempt: ctx.attempt });
        }
      } finally {
        currentRunAuthoritative = false;
      }
    },
    onError: (err, attempt, nextDelayMs) => {
      if (deps.isStopping()) return;
      log.warn("bot cache sync failed", {
        ...(err instanceof DaemonHttpError
          ? { status: err.status }
          : { err: err instanceof Error ? err.message : String(err) }),
        attempt,
        nextDelayMs,
      });
    },
  });

  async function checkRemoteAllowlist(id: string, isReady: () => boolean, set: ReadonlySet<string>): Promise<boolean> {
    if (isReady() && set.has(id) && Date.now() - lastRemoteBotSyncMs < REMOTE_BOT_CACHE_TTL_MS) return true;
    if (!deps.isStopping()) {
      if (!botReconciler.isRunning()) {
        const now = Date.now();
        if (now - lastRemoteBotRefreshMs < REMOTE_BOT_REFRESH_COOLDOWN_MS) return isReady() && set.has(id);
        lastRemoteBotRefreshMs = now;
      }
      await botReconciler.syncOnce("remote_auth").catch(() => {});
    }
    return isReady() && set.has(id);
  }

  async function refreshBotCache(): Promise<void> {
    if (!deps.isStopping() && !deps.stopSignal.aborted) {
      await botReconciler.syncOnce("refresh", { requireFresh: !currentRunAuthoritative });
    }
  }

  async function ensureBotRuntime(agentId: string): Promise<void> {
    if (botsById.get(agentId)?.runtime) return;
    const hadBotBefore = botsById.has(agentId);
    const epochBefore = botMutationEpochs.get(agentId) ?? 0;
    const joinedInFlight = botReconciler.isRunning();
    if (!deps.isStopping() && !deps.stopSignal.aborted) await botReconciler.syncOnce("refresh");
    const removed = (hadBotBefore || (botMutationEpochs.get(agentId) ?? 0) !== epochBefore) && !botsById.has(agentId);
    if (!removed && !botsById.get(agentId)?.runtime && joinedInFlight && !deps.isStopping()) {
      await refreshBotCache();
    }
  }

  function seedBotRuntimeFallback(agentId: string, config: RuntimeConfig): void {
    const cur = botsById.get(agentId);
    if (!cur || cur.runtime || !config.runtime) return;
    const modelName = runtimeModelName(config);
    botsById.set(agentId, {
      ...cur,
      runtime: config.runtime,
      ...(modelName !== undefined ? { modelName } : {}),
      ...(config.reasoningEffort !== undefined ? { reasoningEffort: config.reasoningEffort } : {}),
      ...(config.runtimeConfigRevision !== undefined ? { runtimeConfigRevision: config.runtimeConfigRevision } : {}),
    });
  }

  const enrollAgent = (agentId: string): Promise<string> => {
    if (!isValidBotPiiId(agentId)) return Promise.reject(new UnknownBotError(agentId));
    const existing = enrolledKeys.get(agentId);
    if (existing) return Promise.resolve(existing);
    if (deps.isStopping() || deps.stopSignal.aborted) {
      return Promise.reject(new BotEnrollFailedError(agentId, new Error("daemon is stopping")));
    }
    const inFlight = inFlightEnrollments.get(agentId);
    if (inFlight) return inFlight;

    const epoch = enrollEpochs.get(agentId) ?? 0;
    const promise = (async () => {
      const signal = AbortSignal.any([deps.stopSignal, AbortSignal.timeout(10_000)]);
      try {
        for (let attempt = 0; ; attempt += 1) {
          if (deps.isStopping() || deps.stopSignal.aborted) {
            throw new BotEnrollFailedError(agentId, new Error("daemon is stopping"));
          }
          if ((enrollEpochs.get(agentId) ?? 0) !== epoch) throw new UnknownBotError(agentId);
          if (signal.aborted) {
            throw new BotEnrollFailedError(agentId, signal.reason ?? new Error("enroll timed out"));
          }
          const res = await fetch(`${deps.serverUrl}/api/community/daemon/enroll-agent`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${deps.machineKey}` },
            body: JSON.stringify({ agentId }),
            signal,
          });
          if (
            !res.ok
            && ENROLL_RETRYABLE_STATUSES.has(res.status)
            && attempt < ENROLL_TRANSIENT_RETRY_DELAYS_MS.length
          ) {
            void res.body?.cancel?.().catch(() => {});
            await sleepWithSignal(ENROLL_TRANSIENT_RETRY_DELAYS_MS[attempt]!, signal);
            continue;
          }
          const text = await res.text();
          let json: { runnerKey?: string; error?: string } = {};
          try { json = text ? (JSON.parse(text) as { runnerKey?: string; error?: string }) : {}; } catch {}
          if (!res.ok || !json.runnerKey) {
            if (res.status === 404) throw new UnknownBotError(agentId);
            throw new BotEnrollFailedError(
              agentId,
              new Error(json.error ?? `enroll failed (${res.status})${text ? `: ${text.slice(0, 512)}` : ""}`),
            );
          }
          if (deps.isStopping() || deps.stopSignal.aborted) {
            throw new BotEnrollFailedError(agentId, new Error("daemon is stopping"));
          }
          if ((enrollEpochs.get(agentId) ?? 0) !== epoch) throw new UnknownBotError(agentId);
          enrolledKeys.set(agentId, json.runnerKey);
          deps.getBroker()?.updateRunnerKey(agentId, json.runnerKey);
          void deps.getLocalClones?.()?.runtime.drainPendingOwnerDmDeletes(agentId);
          return json.runnerKey;
        }
      } catch (err) {
        const out = err instanceof UnknownBotError || err instanceof BotEnrollFailedError
          ? err
          : new BotEnrollFailedError(agentId, err);
        log.warn("agent enroll failed", { agentId, err: out.message });
        throw out;
      }
    })();

    inFlightEnrollments.set(agentId, promise);
    const clearInFlight = () => {
      if (inFlightEnrollments.get(agentId) === promise) inFlightEnrollments.delete(agentId);
    };
    promise.then(clearInFlight, clearInFlight);
    return promise;
  };

  function handleBotFrame(cmd: HostCommand): boolean {
    if (cmd.type !== "bot:added" && cmd.type !== "bot:updated" && cmd.type !== "bot:removed") return false;
    if (!isValidBotPiiId(cmd.botId)) {
      log.warn("ignored bot frame with invalid or reserved botId", { type: cmd.type, botId: cmd.botId });
      return false;
    }
    if (cmd.type === "bot:added") {
      deps.ownerIngress?.recordSyncedBot(cmd.botId, {
        name: cmd.name,
        description: cmd.description,
        discriminator: cmd.discriminator,
        ...(cmd.ownerAuth ? { profileSignedAt: cmd.ownerAuth.iat } : {}),
      });
      bump(botMutationEpochs, cmd.botId);
      stoppedBots.delete(cmd.botId);
      botsById.set(cmd.botId, {
        name: cmd.name,
        discriminator: cmd.discriminator,
        description: cmd.description,
        ...resolvePinnedOwnerParts(cmd.ownerName, cmd.ownerDiscriminator),
      });
      restorePendingIdleResetEvents(cmd.botId);
      if (cmd.seedMemoryMd !== undefined) deps.seedBotMemory?.(cmd.botId, cmd.seedMemoryMd);
      deps.onBotsReady?.([cmd.botId]);
      log.debug("bot:added", { botId: cmd.botId, name: cmd.name });
      botReconciler.request("bot:added");
    } else if (cmd.type === "bot:updated") {
      const updatedEpoch = bump(botMutationEpochs, cmd.botId);
      const prev = botsById.get(cmd.botId);
      if (cmd.ownerAuth !== undefined) {
        deps.ownerIngress?.recordSyncedBot(cmd.botId, {
          name: cmd.name,
          ...(cmd.description !== undefined ? { description: cmd.description } : {}),
          discriminator: cmd.discriminator,
          profileSignedAt: cmd.ownerAuth.iat,
        });
      }
      const eff = resolveEffectiveBotIdentity(cmd.botId, cmd);
      botsById.set(cmd.botId, {
        ...(prev?.runtime ? { runtime: prev.runtime } : {}),
        ...(prev?.modelName !== undefined ? { modelName: prev.modelName } : {}),
        ...(prev?.reasoningEffort !== undefined ? { reasoningEffort: prev.reasoningEffort } : {}),
        ...(prev?.runtimeConfigRevision !== undefined ? { runtimeConfigRevision: prev.runtimeConfigRevision } : {}),
        ...eff,
      });
      const changed = Boolean(
        prev && (prev.name !== eff.name || prev.discriminator !== eff.discriminator
          || (prev.description ?? "") !== (eff.description ?? "")),
      );
      log.debug("bot:updated", { botId: cmd.botId, name: cmd.name });
      if (!prev?.runtime) botReconciler.request("bot:updated");
      if (changed) stopBotForIdentityChange(cmd.botId, updatedEpoch);
    } else {
      const deleted = cmd.reason === "deleted";
      const deletedAtMs = deleted && typeof cmd.ownerAuth?.iat === "number" ? cmd.ownerAuth.iat : undefined;
      deps.ownerIngress?.removeSyncedBot(cmd.botId, {
        deleted,
        ...(deletedAtMs !== undefined ? { deletedAtMs } : {}),
      });
      bump(botMutationEpochs, cmd.botId);
      log.debug("bot:removed", { botId: cmd.botId, ...(cmd.reason ? { reason: cmd.reason } : {}) });
      teardownRemovedBot(cmd.botId, { deleted: cmd.reason === "deleted", fromCacheSync: false });
    }
    return true;
  }

  const writeFence: BotWriteFence = {
    capture: (botId) => {
      const modelSeenGen = deps.getChannel()?.modelSeenGeneration?.(botId);
      return {
        botId,
        lifecycleEpoch: botLifecycleEpochs.get(botId) ?? 0,
        deletedEpoch: botDeletedEpochs.get(botId) ?? 0,
        ...(modelSeenGen !== undefined ? { modelSeenGen } : {}),
      };
    },
    check: (token, opts) => {
      if (deps.isStopping() || deps.stopSignal.aborted) return "stopped";
      if (token.deletedEpoch !== undefined && (botDeletedEpochs.get(token.botId) ?? 0) !== token.deletedEpoch) {
        return "removed";
      }
      if (opts?.requireCached !== false && !botsById.has(token.botId)) return "removed";
      if ((botLifecycleEpochs.get(token.botId) ?? 0) !== token.lifecycleEpoch) {
        return botsById.has(token.botId) ? "stopped" : "removed";
      }
      if (opts?.requireNotStopped && stoppedBots.has(token.botId)) return "stopped";
      if (opts?.checkModelSeen && token.modelSeenGen !== undefined) {
        const curGen = deps.getChannel()?.modelSeenGeneration?.(token.botId);
        if (curGen !== undefined && curGen !== token.modelSeenGen) return "stopped";
      }
      return "ok";
    },
    wasDeletedSince: (token) =>
      token.deletedEpoch !== undefined && (botDeletedEpochs.get(token.botId) ?? 0) !== token.deletedEpoch,
  };

  const isAllowedRemoteBot = (id: string): Promise<boolean> => (
    isValidBotPiiId(id)
      ? checkRemoteAllowlist(id, () => remoteBotAuthReady, allowedRemoteBotIds)
      : Promise.resolve(false)
  );
  const isAllowedPeerMachine = (id: string): Promise<boolean> => (
    id ? checkRemoteAllowlist(id, () => peerMachineAuthReady, allowedPeerMachineIds) : Promise.resolve(false)
  );

  return {
    hasBot: (agentId) => botsById.has(agentId),
    getBot: (agentId) => botsById.get(agentId),
    listBotIds: () => [...botsById.keys()],
    botCount: () => botsById.size,
    isBotCacheReady: () => botCacheReady,
    writeFence,
    markBotStopped: (agentId) => {
      stoppedBots.add(agentId);
      bump(botLifecycleEpochs, agentId);
    },
    clearBotStopped: (agentId) => {
      stoppedBots.delete(agentId);
    },
    isAllowedRemoteBot,
    isAllowedPeerMachine,
    revokeRemoteBot,
    getEnrolledKey: (agentId) => enrolledKeys.get(agentId),
    listMyBotsHttp,
    refreshBotCache,
    ensureBotRuntime,
    seedBotRuntimeFallback,
    coldStartWarmup: async () => {
      if (deps.isStopping() || deps.stopSignal.aborted) return false;
      return botReconciler.ensureConverged("ws_open", {
        resume: true,
        fresh: botReconciler.isRunning() && !currentRunAuthoritative,
      });
    },
    enrollAgent,
    ensureBotEnrolled: async (agentId) => {
      if (!isValidBotPiiId(agentId)) throw new UnknownBotError(agentId);
      const refreshOnce = async () => { try { await refreshBotCache(); } catch {} };
      if (!botsById.has(agentId)) {
        const joinedInFlight = botReconciler.isRunning();
        await refreshOnce();
        if (!botsById.has(agentId) && joinedInFlight) await refreshOnce();
      }
      if (!botsById.has(agentId)) throw new UnknownBotError(agentId);
      await enrollAgent(agentId);
    },
    handleBotFrame,
    pause: () => botReconciler.pause(),
  };
}
