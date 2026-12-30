import type { DaemonLocalClonesRuntime } from "../clones/daemon-runtime.js";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import type { CredentialBroker } from "../credentials/index.js";
import type { Logger } from "../logger.js";
import type { AgentProcessManager } from "../manager/index.js";
import { BotEnrollFailedError, UnknownBotError } from "../manager/agent-router.js";
import { isValidBotPiiId } from "../pii/store.js";
import { runtimeModelName, type RuntimeConfig } from "../runtime-config.js";
import type { HostCommand } from "../server/contract.js";
import type { WsControlChannel } from "../server/ws-control-channel.js";
import type { createTimelineRecorder } from "../timeline/index.js";
import type { DaemonBot } from "./daemon-types.js";

// Cold-start warmup backoff schedule (ms).
const WARMUP_BACKOFF_MS = [250, 500, 1000, 2000, 4000] as const;
const WARMUP_CEILING_MS = 30_000;
const REMOTE_BOT_REFRESH_COOLDOWN_MS = 5_000;
const REMOTE_BOT_CACHE_TTL_MS = 60_000;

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
  seedBotMemory?: (botId: string, seedMemoryMd: string) => void;
  onSchedulesStatus?: (hasActiveSchedules: boolean) => void;
  ownerIngress?: Pick<
    DaemonGateway,
    | "isPinned"
    | "getPinnedOwnerHandle"
    | "filterSyncedBots"
    | "getAuthorizedBotProfile"
    | "recordSyncedBot"
    | "removeSyncedBot"
  >;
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

  // ── Bot cache ──────────────────────────────────────────────────────────
  // `botsById` holds the minimum info the daemon needs to assemble system
  // prompts + gate `agent:*` commands. Maintained by:
  //   1. Cold-start warmup on WS `ready` (HTTP fetch, retried with backoff).
  //   2. Steady-state server pushes: bot:added / bot:updated / bot:removed.
  //   3. Reconnect: warmup re-runs; server's snapshot wins.
  //
  // Note: `cmk_`-rotation-implies-re-pair is documented as an assumption;
  // runtime code doesn't handle rotation.
  const botsById = new Map<string, Omit<DaemonBot, "id">>();
  const allowedRemoteBotIds = new Set<string>();
  const allowedPeerMachineIds = new Set<string>();
  let botCacheReady = false;
  let remoteBotAuthReady = false;
  let peerMachineAuthReady = false;
  let remoteAuthEpoch = 0;
  let lastRemoteBotSyncMs = 0;
  let lastRemoteBotRefreshMs = 0;
  let inFlightRemoteBotRefresh: Promise<void> | null = null;
  let inFlightBotCacheRefresh: Promise<boolean> | null = null;
  let warmupEpoch = 0;
  let cancelWarmupBackoff: (() => void) | null = null;
  let nextSnapshotSeq = 0;
  let latestAppliedSnapshotSeq = 0;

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
    if (botIds !== undefined || peerMachineIds !== undefined) {
      lastRemoteBotSyncMs = Date.now();
    }
  }

  function revokeRemoteBot(agentId: string): void {
    remoteAuthEpoch += 1;
    allowedRemoteBotIds.delete(agentId);
    lastRemoteBotRefreshMs = Date.now();
  }

  async function fetchMyBotsPayload(
    includeInactive = false,
  ): Promise<{
    bots: DaemonBot[];
    allowedRemoteBotIds?: string[];
    allowedPeerMachineIds?: string[];
    hasActiveSchedules?: boolean;
  }> {
    const query = includeInactive ? "?includeInactive=true" : "";
    const res = await fetch(`${deps.serverUrl}/api/community/daemon/bots${query}`, {
      method: "GET",
      headers: { authorization: `Bearer ${deps.machineKey}` },
      signal: AbortSignal.any([deps.stopSignal, AbortSignal.timeout(10_000)]),
    });
    if (!res.ok) throw new Error(`listMyBots ${res.status}`);
    const json = (await res.json()) as {
      bots?: DaemonBot[];
      allowedRemoteBotIds?: unknown;
      allowedPeerMachineIds?: unknown;
      hasActiveSchedules?: unknown;
    };
    const bots = Array.isArray(json.bots)
      ? json.bots.filter((bot) => typeof bot?.id === "string" && isValidBotPiiId(bot.id))
      : [];
    const fetchedRemoteBotIds = Array.isArray(json.allowedRemoteBotIds)
      ? json.allowedRemoteBotIds.filter((id): id is string => typeof id === "string" && isValidBotPiiId(id))
      : undefined;
    const fetchedPeerMachineIds = Array.isArray(json.allowedPeerMachineIds)
      ? json.allowedPeerMachineIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : undefined;
    const hasActiveSchedules =
      typeof json.hasActiveSchedules === "boolean" ? json.hasActiveSchedules : undefined;
    return {
      bots,
      ...(fetchedRemoteBotIds !== undefined ? { allowedRemoteBotIds: fetchedRemoteBotIds } : {}),
      ...(fetchedPeerMachineIds !== undefined ? { allowedPeerMachineIds: fetchedPeerMachineIds } : {}),
      ...(hasActiveSchedules !== undefined ? { hasActiveSchedules } : {}),
    };
  }

  async function refreshRemoteBotAuth(): Promise<void> {
    if (deps.isStopping()) return;
    if (inFlightRemoteBotRefresh) {
      await inFlightRemoteBotRefresh;
      return;
    }
    const now = Date.now();
    if (now - lastRemoteBotRefreshMs < REMOTE_BOT_REFRESH_COOLDOWN_MS) return;
    lastRemoteBotRefreshMs = now;
    const epoch = remoteAuthEpoch;
    const promise = (async () => {
      try {
        const { allowedRemoteBotIds: fetchedBots, allowedPeerMachineIds: fetchedPeers } = await fetchMyBotsPayload();
        if (!deps.isStopping() && remoteAuthEpoch === epoch) {
          replaceAllowedRemoteAuth(fetchedBots, fetchedPeers);
        }
      } catch {
        // Fail closed until a subsequent refresh succeeds.
      }
    })();
    inFlightRemoteBotRefresh = promise;
    try {
      await promise;
    } finally {
      if (inFlightRemoteBotRefresh === promise) inFlightRemoteBotRefresh = null;
    }
  }

  async function isAllowedRemoteBot(agentId: string): Promise<boolean> {
    if (!isValidBotPiiId(agentId)) return false;
    if (
      remoteBotAuthReady
      && allowedRemoteBotIds.has(agentId)
      && Date.now() - lastRemoteBotSyncMs < REMOTE_BOT_CACHE_TTL_MS
    ) {
      return true;
    }
    await refreshRemoteBotAuth();
    return remoteBotAuthReady && allowedRemoteBotIds.has(agentId);
  }

  async function isAllowedPeerMachine(machineId: string): Promise<boolean> {
    if (!machineId) return false;
    if (
      peerMachineAuthReady
      && allowedPeerMachineIds.has(machineId)
      && Date.now() - lastRemoteBotSyncMs < REMOTE_BOT_CACHE_TTL_MS
    ) {
      return true;
    }
    await refreshRemoteBotAuth();
    return peerMachineAuthReady && allowedPeerMachineIds.has(machineId);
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
    const ids = new Set<string>(botsById.keys());
    for (const id of enrolledKeys.keys()) ids.add(id);
    for (const id of inFlightEnrollments.keys()) ids.add(id);
    const manager = deps.getManager();
    if (manager) {
      for (const id of Object.keys(manager.snapshot().agents)) ids.add(id);
    }
    const localClones = deps.getLocalClones?.();
    if (localClones) {
      for (const id of localClones.runtime.loadedCloneAgentIds()) ids.add(id);
    }
    return ids;
  }

  function teardownRemovedBot(
    botId: string,
    opts: { deleted: boolean; fromCacheSync: boolean },
  ): void {
    const manager = deps.getManager();
    botsById.delete(botId);
    stoppedBots.delete(botId);
    botLifecycleEpochs.set(botId, (botLifecycleEpochs.get(botId) ?? 0) + 1);
    if (opts.deleted) {
      botDeletedEpochs.set(botId, (botDeletedEpochs.get(botId) ?? 0) + 1);
    }
    const clonesWipe = Promise.resolve(
      deps.getLocalClones?.()?.onBotCommand(
        botId,
        opts.deleted || !deps.ownerIngress?.isPinned() ? "removed" : "stop",
      ),
    );
    revokeRemoteBot(botId);
    enrolledKeys.delete(botId);
    inFlightEnrollments.delete(botId);
    const removedEpoch = (enrollEpochs.get(botId) ?? 0) + 1;
    enrollEpochs.set(botId, removedEpoch);
    deps.getBroker()?.revokeAgent(botId);
    if (opts.fromCacheSync) {
      deps.onBotCacheRemoved?.(botId);
    }
    const deleteManagedDir = opts.deleted && Boolean(deps.removeManagedBotDirectory);
    const stopWork = Promise.resolve(
      manager?.stop(
        botId,
        {
          awaitPendingSpawn: true,
          clearAgentConfig: true,
          ...(deleteManagedDir ? { throwOnStopFailure: true } : {}),
        },
      ),
    );
    const isStillRemoved = () => !botsById.has(botId) && enrollEpochs.get(botId) === removedEpoch;
    void stopWork.then(
      () => {
        if (!isStillRemoved()) return;
        deps.getBroker()?.revokeAgent(botId);
        manager?.forgetAgent?.(botId);
      },
      () => {
        if (!isStillRemoved()) return;
        deps.getBroker()?.revokeAgent(botId);
      },
    );
    const extraTeardown = Promise.resolve(deps.onBotRemovedTeardown?.(botId, opts.deleted));
    if (deleteManagedDir) {
      void Promise.all([stopWork, clonesWipe, extraTeardown]).then(
        () => {
          if (deps.isStopping() || !isStillRemoved()) {
            return;
          }
          deps.removeManagedBotDirectory!(botId);
        },
        (error) => {
          log.warn("skipped removing deleted bot directory after teardown failure", {
            botId,
            error: error instanceof Error ? error.message : String(error),
          });
        },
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

  function applyBotCacheSnapshot(
    bots: DaemonBot[],
    options?: {
      knownBotIds?: ReadonlySet<string>;
      mutationEpochSnapshot?: ReadonlyMap<string, number>;
    },
  ): void {
    const priorBotIds = new Set<string>(options?.knownBotIds ?? sampleKnownBotIds());
    const epochSnapshot = options?.mutationEpochSnapshot;
    const isFreshLiveMutation = (id: string): boolean =>
      epochSnapshot !== undefined
      && (botMutationEpochs.get(id) ?? 0) !== (epochSnapshot.get(id) ?? 0);

    const preservedLiveBots = new Map<string, Omit<DaemonBot, "id">>();
    if (epochSnapshot) {
      for (const [id, entry] of botsById) {
        if (isFreshLiveMutation(id)) preservedLiveBots.set(id, entry);
      }
    }

    botsById.clear();
    const filteredBots = deps.ownerIngress ? deps.ownerIngress.filterSyncedBots(bots) : bots;
    for (const b of filteredBots) {
      if (isFreshLiveMutation(b.id) && !preservedLiveBots.has(b.id)) continue;
      const liveEntry = preservedLiveBots.get(b.id);
      const useFetchedRuntime = Boolean(
        b.runtime
        && (
          !liveEntry?.runtime
          || (b.runtimeConfigRevision ?? 0) >= (liveEntry.runtimeConfigRevision ?? 0)
        ),
      );
      const pinnedProfile = deps.ownerIngress?.getAuthorizedBotProfile(b.id);
      const ownerParts = resolvePinnedOwnerParts(
        liveEntry ? liveEntry.ownerName : b.ownerName,
        liveEntry ? liveEntry.ownerDiscriminator : b.ownerDiscriminator,
      );
      botsById.set(b.id, {
        runtime: useFetchedRuntime ? b.runtime : (liveEntry?.runtime ?? b.runtime),
        modelName: useFetchedRuntime ? b.modelName : (liveEntry?.modelName ?? b.modelName),
        reasoningEffort: useFetchedRuntime
          ? b.reasoningEffort
          : (liveEntry?.reasoningEffort ?? b.reasoningEffort),
        runtimeConfigRevision: useFetchedRuntime
          ? b.runtimeConfigRevision
          : (liveEntry?.runtimeConfigRevision ?? b.runtimeConfigRevision),
        name: pinnedProfile?.name ?? (liveEntry ? liveEntry.name : b.name),
        discriminator: pinnedProfile?.discriminator ?? (liveEntry ? liveEntry.discriminator : b.discriminator),
        description: pinnedProfile ? pinnedProfile.description : (liveEntry ? liveEntry.description : b.description),
        ownerName: ownerParts.ownerName,
        ownerDiscriminator: ownerParts.ownerDiscriminator,
      });
      restorePendingIdleResetEvents(b.id);
    }
    for (const [id, entry] of preservedLiveBots) {
      if (!botsById.has(id)) {
        botsById.set(id, entry);
      }
    }
    for (const priorId of priorBotIds) {
      if (botsById.has(priorId) || isFreshLiveMutation(priorId)) continue;
      log.debug("bot removed while offline; tearing down", { botId: priorId });
      teardownRemovedBot(priorId, { deleted: false, fromCacheSync: true });
    }
    botCacheReady = true;
    deps.onBotsReady?.([...botsById.keys()].filter((id) => !stoppedBots.has(id)));
  }

  async function fetchAndApplyBotSnapshot(expectedWarmupEpoch?: number): Promise<boolean> {
    const seq = ++nextSnapshotSeq;
    const authEpoch = remoteAuthEpoch;
    const knownBotIds = sampleKnownBotIds();
    const mutationEpochSnapshot = new Map(botMutationEpochs);
    const {
      bots,
      allowedRemoteBotIds: fetchedRemoteBotIds,
      allowedPeerMachineIds: fetchedPeerMachineIds,
      hasActiveSchedules,
    } = await fetchMyBotsPayload();
    if (deps.isStopping() || deps.stopSignal.aborted) return false;
    if (expectedWarmupEpoch !== undefined && expectedWarmupEpoch !== warmupEpoch) return false;
    if (seq <= latestAppliedSnapshotSeq) return false;
    latestAppliedSnapshotSeq = seq;
    if (remoteAuthEpoch === authEpoch) {
      replaceAllowedRemoteAuth(fetchedRemoteBotIds, fetchedPeerMachineIds);
      if (fetchedRemoteBotIds !== undefined || fetchedPeerMachineIds !== undefined) {
        lastRemoteBotRefreshMs = Date.now();
      }
    }
    applyBotCacheSnapshot(bots, { knownBotIds, mutationEpochSnapshot });
    if (hasActiveSchedules !== undefined) {
      deps.onSchedulesStatus?.(hasActiveSchedules);
    }
    return true;
  }

  async function refreshBotCache(): Promise<void> {
    const appliedBefore = latestAppliedSnapshotSeq;
    while (inFlightBotCacheRefresh !== null) {
      const joined = inFlightBotCacheRefresh;
      try {
        await joined;
      } catch (err) {
        if (latestAppliedSnapshotSeq > appliedBefore) return;
        if (inFlightBotCacheRefresh === null || inFlightBotCacheRefresh === joined) {
          throw err;
        }
        continue;
      }
      if (inFlightBotCacheRefresh === null || inFlightBotCacheRefresh === joined) {
        break;
      }
    }
    if (
      latestAppliedSnapshotSeq > appliedBefore
      || deps.isStopping()
      || deps.stopSignal.aborted
    ) {
      return;
    }
    const promise = fetchAndApplyBotSnapshot();
    inFlightBotCacheRefresh = promise;
    try {
      await promise;
    } finally {
      if (inFlightBotCacheRefresh === promise) inFlightBotCacheRefresh = null;
    }
  }

  async function hydrateAddedBot(botId: string, addedEpoch: number): Promise<void> {
    if (inFlightBotCacheRefresh) {
      await inFlightBotCacheRefresh.catch(() => {});
    }
    if (
      deps.isStopping()
      || botMutationEpochs.get(botId) !== addedEpoch
      || Boolean(botsById.get(botId)?.runtime)
    ) {
      return;
    }
    const bots = await listMyBotsHttp();
    if (deps.isStopping() || botMutationEpochs.get(botId) !== addedEpoch) return;
    const matched = bots.find((bot) => bot.id === botId);
    const current = botsById.get(botId);
    if (!matched || !current || current.runtime) return;
    botsById.set(botId, {
      ...current,
      runtime: matched.runtime,
      modelName: matched.modelName,
      reasoningEffort: matched.reasoningEffort,
      runtimeConfigRevision: matched.runtimeConfigRevision,
    });
  }

  async function ensureBotRuntime(agentId: string): Promise<void> {
    if (botsById.get(agentId)?.runtime) return;
    const hadBotBefore = botsById.has(agentId);
    const epochBefore = botMutationEpochs.get(agentId) ?? 0;
    const joinedInFlight = inFlightBotCacheRefresh !== null;
    await refreshBotCache();
    const removedDuringRefresh =
      (hadBotBefore || (botMutationEpochs.get(agentId) ?? 0) !== epochBefore)
      && !botsById.has(agentId);
    if (
      !removedDuringRefresh
      && !botsById.get(agentId)?.runtime
      && joinedInFlight
      && !deps.isStopping()
    ) {
      await refreshBotCache();
    }
  }

  function seedBotRuntimeFallback(agentId: string, config: RuntimeConfig): void {
    const current = botsById.get(agentId);
    if (!current || current.runtime || !config.runtime) return;
    const modelName = runtimeModelName(config);
    botsById.set(agentId, {
      ...current,
      runtime: config.runtime,
      ...(modelName !== undefined ? { modelName } : {}),
      ...(config.reasoningEffort !== undefined ? { reasoningEffort: config.reasoningEffort } : {}),
      ...(config.runtimeConfigRevision !== undefined
        ? { runtimeConfigRevision: config.runtimeConfigRevision }
        : {}),
    });
  }

  function waitWarmupBackoff(delayMs: number, epoch: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        deps.stopSignal.removeEventListener("abort", onCancel);
        if (cancelWarmupBackoff === onCancel) cancelWarmupBackoff = null;
        resolve(ok);
      };
      const onCancel = () => finish(false);
      const timer = setTimeout(() => {
        finish(!deps.isStopping() && !deps.stopSignal.aborted && warmupEpoch === epoch);
      }, delayMs);
      timer.unref?.();
      cancelWarmupBackoff = onCancel;
      deps.stopSignal.addEventListener("abort", onCancel, { once: true });
    });
  }

  async function coldStartWarmup(): Promise<boolean> {
    const myEpoch = ++warmupEpoch;
    cancelWarmupBackoff?.();
    const start = Date.now();
    let attempt = 0;
    while (
      !deps.isStopping()
      && !deps.stopSignal.aborted
      && myEpoch === warmupEpoch
      && Date.now() - start < WARMUP_CEILING_MS
    ) {
      try {
        const promise = fetchAndApplyBotSnapshot(myEpoch);
        inFlightBotCacheRefresh = promise;
        let applied: boolean;
        try {
          applied = await promise;
        } finally {
          if (inFlightBotCacheRefresh === promise) inFlightBotCacheRefresh = null;
        }
        if (deps.isStopping() || deps.stopSignal.aborted || myEpoch !== warmupEpoch) {
          return false;
        }
        if (applied) {
          log.info("cold-start bot-cache warmup succeeded", { bots: botsById.size, attempt });
        }
        return true;
      } catch {
        if (deps.isStopping() || deps.stopSignal.aborted || myEpoch !== warmupEpoch) {
          return false;
        }
        const delay = WARMUP_BACKOFF_MS[Math.min(attempt, WARMUP_BACKOFF_MS.length - 1)]!;
        if (!(await waitWarmupBackoff(delay, myEpoch))) return false;
        attempt++;
      }
    }

    if (deps.isStopping() || deps.stopSignal.aborted || myEpoch !== warmupEpoch) {
      return false;
    }
    log.warn("cold-start bot-cache warmup exhausted its ceiling", {
      ceilingMs: WARMUP_CEILING_MS,
      attempts: attempt,
    });
    return false;
  }

  const enrollAgent = (agentId: string): Promise<string> => {
    if (!isValidBotPiiId(agentId)) {
      return Promise.reject(new UnknownBotError(agentId));
    }
    const existing = enrolledKeys.get(agentId);
    if (existing) return Promise.resolve(existing);
    if (deps.isStopping() || deps.stopSignal.aborted) {
      return Promise.reject(new BotEnrollFailedError(agentId, new Error("daemon is stopping")));
    }
    const inFlight = inFlightEnrollments.get(agentId);
    if (inFlight) return inFlight;

    const epoch = enrollEpochs.get(agentId) ?? 0;
    // Bot-scoped cache-invalidation: if this agent isn't in `botsById` we
    // don't have authoritative confirmation the server thinks it exists;
    // proceed anyway (the server-side enroll route is the source of truth
    // and will 404 if the bot is unknown/cross-owner).
    const promise = (async () => {
      try {
        const res = await fetch(`${deps.serverUrl}/api/community/daemon/enroll-agent`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${deps.machineKey}` },
          body: JSON.stringify({ agentId }),
          signal: AbortSignal.any([deps.stopSignal, AbortSignal.timeout(10_000)]),
        });
        const text = await res.text();
        let json: { runnerKey?: string; error?: string } = {};
        if (text) {
          try {
            json = JSON.parse(text) as { runnerKey?: string; error?: string };
          } catch {
            json = {};
          }
        }
        if (!res.ok || !json.runnerKey) {
          if (res.status === 404) {
            throw new UnknownBotError(agentId);
          }
          throw new BotEnrollFailedError(
            agentId,
            new Error(json.error ?? `enroll failed (${res.status})${text ? `: ${text.slice(0, 512)}` : ""}`),
          );
        }
        if (deps.isStopping() || deps.stopSignal.aborted) {
          throw new BotEnrollFailedError(agentId, new Error("daemon is stopping"));
        }
        if ((enrollEpochs.get(agentId) ?? 0) !== epoch) {
          throw new UnknownBotError(agentId);
        }
        enrolledKeys.set(agentId, json.runnerKey);
        deps.getBroker()?.updateRunnerKey(agentId, json.runnerKey);
        void deps.getLocalClones?.()?.runtime.drainPendingOwnerDmDeletes(agentId);
        return json.runnerKey;
      } catch (err) {
        if (err instanceof UnknownBotError || err instanceof BotEnrollFailedError) {
          log.warn("agent enroll failed", { agentId, err: err.message });
          throw err;
        }
        const wrapped = new BotEnrollFailedError(agentId, err);
        log.warn("agent enroll failed", { agentId, err: wrapped.message });
        throw wrapped;
      }
    })();

    inFlightEnrollments.set(agentId, promise);
    const clearInFlight = () => {
      if (inFlightEnrollments.get(agentId) === promise) {
        inFlightEnrollments.delete(agentId);
      }
    };
    promise.then(clearInFlight, clearInFlight);
    return promise;
  };

  // Cache-side handler for bot:* frames. Runs BEFORE AgentRouter sees them.
  function handleBotFrame(cmd: HostCommand): boolean {
    if (cmd.type !== "bot:added" && cmd.type !== "bot:updated" && cmd.type !== "bot:removed") {
      return false;
    }
    if (!isValidBotPiiId(cmd.botId)) {
      log.warn("ignored bot frame with invalid or reserved botId", {
        type: cmd.type,
        botId: cmd.botId,
      });
      return false;
    }
    const manager = deps.getManager();
    const channel = deps.getChannel();
    switch (cmd.type) {
      case "bot:added": {
        deps.ownerIngress?.recordSyncedBot(cmd.botId, {
          name: cmd.name,
          description: cmd.description,
          discriminator: cmd.discriminator,
        });
        const ownerParts = resolvePinnedOwnerParts(cmd.ownerName, cmd.ownerDiscriminator);
        const addedEpoch = (botMutationEpochs.get(cmd.botId) ?? 0) + 1;
        botMutationEpochs.set(cmd.botId, addedEpoch);
        stoppedBots.delete(cmd.botId);
        botsById.set(cmd.botId, {
          name: cmd.name,
          discriminator: cmd.discriminator,
          description: cmd.description,
          ownerName: ownerParts.ownerName,
          ownerDiscriminator: ownerParts.ownerDiscriminator,
        });
        restorePendingIdleResetEvents(cmd.botId);
        if (cmd.seedMemoryMd !== undefined) {
          deps.seedBotMemory?.(cmd.botId, cmd.seedMemoryMd);
        }
        deps.onBotsReady?.([cmd.botId]);
        log.debug("bot:added", { botId: cmd.botId, name: cmd.name });
        void hydrateAddedBot(cmd.botId, addedEpoch).catch(() => {});
        break;
      }
      case "bot:updated": {
        const updatedEpoch = (botMutationEpochs.get(cmd.botId) ?? 0) + 1;
        botMutationEpochs.set(cmd.botId, updatedEpoch);
        const prev = botsById.get(cmd.botId);
        if (cmd.ownerAuth !== undefined) {
          deps.ownerIngress?.recordSyncedBot(cmd.botId, {
            name: cmd.name,
            description: cmd.description,
            discriminator: cmd.discriminator,
          });
        }
        const pinnedProfile = deps.ownerIngress?.getAuthorizedBotProfile(cmd.botId);
        const effectiveName = pinnedProfile?.name ?? cmd.name;
        const effectiveDisc = pinnedProfile?.discriminator ?? cmd.discriminator;
        const effectiveDesc = pinnedProfile ? pinnedProfile.description : cmd.description;
        const ownerParts = resolvePinnedOwnerParts(cmd.ownerName, cmd.ownerDiscriminator);
        botsById.set(cmd.botId, {
          ...(prev?.runtime ? { runtime: prev.runtime } : {}),
          ...(prev?.modelName !== undefined ? { modelName: prev.modelName } : {}),
          ...(prev?.reasoningEffort !== undefined ? { reasoningEffort: prev.reasoningEffort } : {}),
          ...(prev?.runtimeConfigRevision !== undefined
            ? { runtimeConfigRevision: prev.runtimeConfigRevision }
            : {}),
          name: effectiveName,
          discriminator: effectiveDisc,
          description: effectiveDesc,
          ownerName: ownerParts.ownerName,
          ownerDiscriminator: ownerParts.ownerDiscriminator,
        });
        const nameChanged = prev && prev.name !== effectiveName;
        const discriminatorChanged = prev && prev.discriminator !== effectiveDisc;
        const descChanged = prev && (prev.description ?? "") !== (effectiveDesc ?? "");
        log.debug("bot:updated", { botId: cmd.botId, name: cmd.name });
        if (!prev?.runtime) {
          void hydrateAddedBot(cmd.botId, updatedEpoch).catch(() => {});
        }
        if ((nameChanged || discriminatorChanged || descChanged) && manager) {
          deps.invalidateAgentUnreadBoundary(cmd.botId, true);
          void manager.stop(cmd.botId).then(() => {
            const activity = manager.agentActivity(cmd.botId);
            if (!deps.isStopping() && (!activity || activity === "idle")) {
              channel?.recordAgentActivity(cmd.botId, "idle");
            }
          });
        }
        break;
      }
      case "bot:removed": {
        // When pinned, only verified owner-signed bot:delete retains reason="deleted" past DaemonGateway.
        deps.ownerIngress?.removeSyncedBot(cmd.botId, { deleted: cmd.reason === "deleted" });
        botMutationEpochs.set(cmd.botId, (botMutationEpochs.get(cmd.botId) ?? 0) + 1);
        log.debug("bot:removed", {
          botId: cmd.botId,
          ...(cmd.reason ? { reason: cmd.reason } : {}),
        });
        teardownRemovedBot(cmd.botId, {
          deleted: cmd.reason === "deleted",
          fromCacheSync: false,
        });
        break;
      }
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
        const currentModelSeenGen = deps.getChannel()?.modelSeenGeneration?.(token.botId);
        if (currentModelSeenGen !== undefined && currentModelSeenGen !== token.modelSeenGen) {
          return "stopped";
        }
      }
      return "ok";
    },
    wasDeletedSince: (token) =>
      token.deletedEpoch !== undefined && (botDeletedEpochs.get(token.botId) ?? 0) !== token.deletedEpoch,
  };

  return {
    hasBot: (agentId) => botsById.has(agentId),
    getBot: (agentId) => botsById.get(agentId),
    listBotIds: () => [...botsById.keys()],
    botCount: () => botsById.size,
    isBotCacheReady: () => botCacheReady,
    writeFence,
    markBotStopped: (agentId) => {
      stoppedBots.add(agentId);
      botLifecycleEpochs.set(agentId, (botLifecycleEpochs.get(agentId) ?? 0) + 1);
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
    coldStartWarmup,
    enrollAgent,
    ensureBotEnrolled: async (agentId) => {
      if (!isValidBotPiiId(agentId)) {
        throw new UnknownBotError(agentId);
      }
      const refreshBotCacheOnce = async () => {
        try {
          await refreshBotCache();
        } catch {
          // Best effort deferred warmup; unknown bot error thrown below if still missing.
        }
      };
      if (!botsById.has(agentId)) {
        const joinedInFlight = inFlightBotCacheRefresh !== null;
        await refreshBotCacheOnce();
        if (!botsById.has(agentId) && joinedInFlight) {
          await refreshBotCacheOnce();
        }
      }
      if (!botsById.has(agentId)) {
        throw new UnknownBotError(agentId);
      }
      await enrollAgent(agentId);
    },
    handleBotFrame,
  };
}
