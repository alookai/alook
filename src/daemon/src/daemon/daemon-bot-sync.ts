import type { DaemonLocalClonesRuntime } from "../clones/daemon-runtime.js";
import type { CredentialBroker } from "../credentials/index.js";
import type { Logger } from "../logger.js";
import type { AgentProcessManager } from "../manager/index.js";
import { BotEnrollFailedError, UnknownBotError } from "../manager/agent-router.js";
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
  onBotRemovedTeardown?: (botId: string, deleted: boolean) => Promise<void>;
  onBotsReady?: (botIds: readonly string[]) => void;
  onSchedulesStatus?: (hasActiveSchedules: boolean) => void;
}

export interface DaemonBotSyncController {
  hasBot: (agentId: string) => boolean;
  getBot: (agentId: string) => Omit<DaemonBot, "id"> | undefined;
  listBotIds: () => string[];
  botCount: () => number;
  isBotCacheReady: () => boolean;
  isAllowedRemoteBot: (agentId: string) => Promise<boolean>;
  isAllowedPeerMachine?: (machineId: string) => Promise<boolean>;
  revokeRemoteBot: (agentId: string) => void;
  getEnrolledKey: (agentId: string) => string | undefined;
  listMyBotsHttp: (includeInactive?: boolean) => Promise<DaemonBot[]>;
  replaceBotCache: (bots: DaemonBot[]) => void;
  coldStartWarmup: () => Promise<boolean>;
  enrollAgent: (agentId: string) => Promise<string>;
  ensureBotEnrolled: (agentId: string) => Promise<void>;
  handleBotFrame: (cmd: HostCommand) => void;
}

export function createDaemonBotSync(deps: DaemonBotSyncDeps): DaemonBotSyncController {
  const { log, timeline } = deps;
  const enrolledKeys = new Map<string, string>();
  const inFlightEnrollments = new Map<string, Promise<string>>();
  const enrollEpochs = new Map<string, number>();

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
  let inFlightBotCacheRefresh: Promise<void> | null = null;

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
    const fetchedRemoteBotIds = Array.isArray(json.allowedRemoteBotIds)
      ? json.allowedRemoteBotIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : undefined;
    const fetchedPeerMachineIds = Array.isArray(json.allowedPeerMachineIds)
      ? json.allowedPeerMachineIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : undefined;
    const hasActiveSchedules =
      typeof json.hasActiveSchedules === "boolean" ? json.hasActiveSchedules : undefined;
    return {
      bots: json.bots ?? [],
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
    if (!agentId) return false;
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

  function replaceBotCache(bots: DaemonBot[]): void {
    botsById.clear();
    for (const b of bots) {
      botsById.set(b.id, {
        runtime: b.runtime,
        modelName: b.modelName,
        reasoningEffort: b.reasoningEffort,
        runtimeConfigRevision: b.runtimeConfigRevision,
        name: b.name,
        discriminator: b.discriminator,
        description: b.description,
        ownerName: b.ownerName,
        ownerDiscriminator: b.ownerDiscriminator,
      });
      restorePendingIdleResetEvents(b.id);
    }
    botCacheReady = true;
    deps.onBotsReady?.([...botsById.keys()]);
  }

  async function coldStartWarmup(): Promise<boolean> {
    const start = Date.now();
    let attempt = 0;
    while (!deps.isStopping() && Date.now() - start < WARMUP_CEILING_MS) {
      try {
        const epoch = remoteAuthEpoch;
        const {
          bots,
          allowedRemoteBotIds: fetchedRemoteBotIds,
          allowedPeerMachineIds: fetchedPeerMachineIds,
          hasActiveSchedules,
        } = await fetchMyBotsPayload();
        if (deps.isStopping()) return false;

        replaceBotCache(bots);
        if (remoteAuthEpoch === epoch) {
          replaceAllowedRemoteAuth(fetchedRemoteBotIds, fetchedPeerMachineIds);
          if (fetchedRemoteBotIds !== undefined || fetchedPeerMachineIds !== undefined) {
            lastRemoteBotRefreshMs = Date.now();
          }
        }
        if (hasActiveSchedules !== undefined) {
          deps.onSchedulesStatus?.(hasActiveSchedules);
        }
        log.info("cold-start bot-cache warmup succeeded", { bots: bots.length, attempt });
        return true;
      } catch {
        const delay = WARMUP_BACKOFF_MS[Math.min(attempt, WARMUP_BACKOFF_MS.length - 1)];
        await new Promise((r) => setTimeout(r, delay));
        attempt++;
      }
    }

    log.warn("cold-start bot-cache warmup exhausted its ceiling", { ceilingMs: WARMUP_CEILING_MS, attempts: attempt });
    return false;
  }

  const enrollAgent = (agentId: string): Promise<string> => {
    const existing = enrolledKeys.get(agentId);
    if (existing) return Promise.resolve(existing);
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
  function handleBotFrame(cmd: HostCommand): void {
    const manager = deps.getManager();
    const channel = deps.getChannel();
    switch (cmd.type) {
      case "bot:added":
        botsById.set(cmd.botId, {
          name: cmd.name,
          discriminator: cmd.discriminator,
          description: cmd.description,
          ownerName: cmd.ownerName,
          ownerDiscriminator: cmd.ownerDiscriminator,
        });
        restorePendingIdleResetEvents(cmd.botId);
        deps.onBotsReady?.([cmd.botId]);
        log.debug("bot:added", { botId: cmd.botId, name: cmd.name });
        break;
      case "bot:updated": {
        const prev = botsById.get(cmd.botId);
        botsById.set(cmd.botId, {
          ...(prev?.runtime ? { runtime: prev.runtime } : {}),
          ...(prev?.modelName !== undefined ? { modelName: prev.modelName } : {}),
          ...(prev?.reasoningEffort !== undefined ? { reasoningEffort: prev.reasoningEffort } : {}),
          ...(prev?.runtimeConfigRevision !== undefined ? { runtimeConfigRevision: prev.runtimeConfigRevision } : {}),
          name: cmd.name,
          discriminator: cmd.discriminator,
          description: cmd.description,
          ownerName: cmd.ownerName,
          ownerDiscriminator: cmd.ownerDiscriminator,
        });
        const nameChanged = prev && prev.name !== cmd.name;
        const discriminatorChanged = prev && prev.discriminator !== cmd.discriminator;
        const descChanged = prev && (prev.description ?? "") !== (cmd.description ?? "");
        log.debug("bot:updated", { botId: cmd.botId, name: cmd.name });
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
        const clonesWipe = Promise.resolve(deps.getLocalClones?.()?.onBotCommand(cmd.botId, "removed"));
        botsById.delete(cmd.botId);
        revokeRemoteBot(cmd.botId);
        enrolledKeys.delete(cmd.botId);
        inFlightEnrollments.delete(cmd.botId);
        const removedEpoch = (enrollEpochs.get(cmd.botId) ?? 0) + 1;
        enrollEpochs.set(cmd.botId, removedEpoch);
        log.debug("bot:removed", { botId: cmd.botId, ...(cmd.reason ? { reason: cmd.reason } : {}) });
        const deleteManagedDir = cmd.reason === "deleted" && Boolean(deps.removeManagedBotDirectory);
        const stopWork = Promise.resolve(
          manager?.stop(cmd.botId, deleteManagedDir ? { awaitPendingSpawn: true, throwOnStopFailure: true } : undefined),
        );
        const extraTeardown = Promise.resolve(deps.onBotRemovedTeardown?.(cmd.botId, cmd.reason === "deleted"));
        if (deleteManagedDir) {
          void Promise.all([stopWork, clonesWipe, extraTeardown]).then(
            () => {
              if (deps.isStopping() || botsById.has(cmd.botId) || enrollEpochs.get(cmd.botId) !== removedEpoch) return;
              deps.removeManagedBotDirectory!(cmd.botId);
            },
            (error) => {
              log.warn("skipped removing deleted bot directory after teardown failure", {
                botId: cmd.botId,
                error: error instanceof Error ? error.message : String(error),
              });
            },
          );
        } else {
          void stopWork.catch(() => {});
          void clonesWipe.catch(() => {});
          void extraTeardown.catch(() => {});
        }
        break;
      }
      default:
        break;
    }
  }

  return {
    hasBot: (agentId) => botsById.has(agentId),
    getBot: (agentId) => botsById.get(agentId),
    listBotIds: () => [...botsById.keys()],
    botCount: () => botsById.size,
    isBotCacheReady: () => botCacheReady,
    isAllowedRemoteBot,
    isAllowedPeerMachine,
    revokeRemoteBot,
    getEnrolledKey: (agentId) => enrolledKeys.get(agentId),
    listMyBotsHttp,
    replaceBotCache,
    coldStartWarmup,
    enrollAgent,
    ensureBotEnrolled: async (agentId) => {
      const refreshBotCacheOnce = async () => {
        if (inFlightBotCacheRefresh) {
          await inFlightBotCacheRefresh;
          return;
        }
        const promise = (async () => {
          try {
            const bots = await listMyBotsHttp();
            replaceBotCache(bots);
          } catch {
            // Best effort deferred warmup; unknown bot error thrown below if still missing.
          }
        })();
        inFlightBotCacheRefresh = promise;
        try {
          await promise;
        } finally {
          if (inFlightBotCacheRefresh === promise) inFlightBotCacheRefresh = null;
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
