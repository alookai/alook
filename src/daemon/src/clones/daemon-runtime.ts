import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BuiltinBackendId } from "@alook/agent-driver";
import {
  makeRuntimeConfig,
  RemoteLocalClonesMainBotIdentitySchema,
  RemoteLocalClonesMainBotSchema,
  resolveModelConfig,
} from "@alook/shared";
import { formatHandle } from "@alook/shared/lib/discriminator";
import { writePrivateJsonAtomic } from "../cli/private-json-file.js";
import type { CredentialBroker } from "../credentials/credential-broker.js";
import {
  executeLocalClonesRequest,
  type LocalClonesInnerRequest,
} from "../credentials/proxy-local-clones.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import type { DaemonBot } from "../daemon/daemon-types.js";
import type { Logger } from "../logger.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import { isActivelyWorking, type AgentProcessManager, type SessionFactory } from "../manager/index.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import type { PiiProxy } from "../pii/proxy.js";
import { WORK_THREADS_PII_ID } from "../pii/store.js";
import { runtimeModelName } from "../runtime-config.js";
import {
  formatLocalClonesBase,
  REMOTE_REQUEST_ID_RE,
  type MachineTunnelReqFrame,
  type MachineTunnelResFrame,
  type RemoteLocalClonesMainBot,
} from "../server/contract.js";
import {
  assertBackendAvailable,
  pickDefaultRemoteBackend,
  type CloneMachineRuntimeReader,
} from "./clone-validation.js";
import {
  E2eeEnvelopeError,
  openAndSealTunnel,
  openTunnelRes,
  sealTunnelReq,
  type MachineE2eeKeyPair,
} from "./e2ee.js";
import {
  E2EE_KEY_MISMATCH_ACTIONABLE_ERROR,
  E2EE_KEY_PIN_MISMATCH_CODE,
  E2EE_MAX_CLOCK_SKEW_MS,
  E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_PIN_STORE_CORRUPT_ERROR,
  E2EE_UPGRADE_REQUIRED_CODE,
  E2EE_UPGRADE_REQUIRED_ERROR,
  E2eeTrustStoreError,
  PeerKeyPinStore,
  TunnelReplayGuard,
  tunnelErrFrame,
} from "./e2ee-trust.js";
import {
  TunnelIdempotencyStore,
  TunnelOutbox,
  classifyTunnelFailure,
  tunnelIdempotencyKey,
  type OutboxDeliveryResult,
} from "./tunnel-durability.js";
import { sanitizeAgentId } from "./jsonl-log.js";
import {
  LocalCloneRuntime,
  type CloneActivityChangeEvent,
  type CloneProviderQuotaEvent,
  type CloneTokenUsageEvent,
  type LocalCloneRuntimeOptions,
} from "./runtime.js";
import { DEFAULT_SOFT_DELETE_GC_INTERVAL_MS } from "./soft-delete.js";
import { adaptDaemonSessionForClone, buildBotHostConfig } from "./workspace.js";

interface PersistedRemoteMainBotMeta extends RemoteLocalClonesMainBot {
  sourceMachineId: string;
  channelBase: string;
}

export interface CreateDaemonLocalClonesRuntimeDeps {
  stateRootDir: string;
  selfMachineId?: string;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  replayGuard?: TunnelReplayGuard;
  tunnelOutbox?: TunnelOutbox;
  tunnelIdempotency?: TunnelIdempotencyStore;
  selfUploads?: DaemonLocalServices["selfUploads"];
  piiProxy?: PiiProxy;
  broker: CredentialBroker;
  machineService?: CloneMachineRuntimeReader;
  capabilities: string[];
  agentCliPath: string | undefined;
  workdirFor: (agentId: string) => string;
  daemonSessionFactory: SessionFactory;
  getBot: (agentId: string) => Omit<DaemonBot, "id"> | undefined;
  getEnrolledKey: (agentId: string) => string | undefined;
  deliverLocalMessage: (agentId: string, message: AgentMsg) => Promise<boolean>;
  sendMachineTunnelReq?: (frame: MachineTunnelReqFrame) => Promise<MachineTunnelResFrame | null>;
  getManager: () => AgentProcessManager | null;
  onCloneActivityChange?: (clone: CloneActivityChangeEvent, working: boolean) => void;
  onClonesChanged?: (agentId: string) => void;
  onCloneTokenUsage?: (info: CloneTokenUsageEvent) => void;
  onCloneProviderQuota?: (info: CloneProviderQuotaEvent) => void;
  activeAccountIdFor?: (backendId: BuiltinBackendId) => string | null;
  onRuntimeSpawnFailed?: (runtimeId: string, reason: string) => void;
  onRuntimeSessionEstablished?: (runtimeId: string) => void;
  onRuntimeError?: LocalCloneRuntimeOptions["onRuntimeError"];
  idleTimeoutMs?: number;
  inactivityDeleteMs?: number;
  maxLifetimeMs?: number;
  softDeleteTtlMs?: number;
  softDeleteGcIntervalMs?: number;
  log: Logger;
}

export type BotCloneCommand = "stop" | "model_switch" | "removed";

export interface DaemonLocalClonesRuntime {
  readonly runtime: LocalCloneRuntime;
  readonly peerKeyPinStore: PeerKeyPinStore;
  readonly replayGuard: TunnelReplayGuard;
  readonly tunnelOutbox: TunnelOutbox;
  readonly tunnelIdempotency: TunnelIdempotencyStore;
  setProxyUrl(url: string): void;
  deliverLocalPromptToMain(agentId: string, message: AgentMsg): Promise<boolean>;
  handleTunnelReq(cmd: MachineTunnelReqFrame): Promise<MachineTunnelResFrame>;
  listRemoteAgentIds(): string[];
  teardownRemoteAgent(agentId: string, issuedAt?: number): Promise<boolean>;
  onBotCommand(agentId: string, command: BotCloneCommand): Promise<void>;
}

export function createDaemonLocalCloneRuntime(
  deps: CreateDaemonLocalClonesRuntimeDeps,
): DaemonLocalClonesRuntime {
  let proxyUrlRef = "";
  const stateDir = path.join(deps.stateRootDir, "local-clones");
  const peerKeyPinStore =
    deps.peerKeyPinStore ?? new PeerKeyPinStore(path.join(stateDir, "peer-key-pins.json"));
  const replayGuard = deps.replayGuard ?? new TunnelReplayGuard();
  const tunnelOutbox =
    deps.tunnelOutbox
    ?? new TunnelOutbox(path.join(stateDir, "tunnel-outbox.json"), {
      onWarn: (msg) => deps.log.warn(msg),
    });
  const tunnelIdempotency =
    deps.tunnelIdempotency
    ?? new TunnelIdempotencyStore(path.join(stateDir, "tunnel-idempotency.json"), {
      onWarn: (msg) => deps.log.warn(msg),
    });
  const metaCache = new Map<string, PersistedRemoteMainBotMeta>();
  const agentQueues = new Map<string, Promise<void>>();

  const metaPath = (agentId: string): string =>
    path.join(stateDir, `${sanitizeAgentId(agentId)}.remote.json`);

  const enqueueForAgent = <T>(agentId: string, fn: () => Promise<T>): Promise<T> => {
    const res = (agentQueues.get(agentId) ?? Promise.resolve()).then(fn, fn);
    const tail = res.then(
      () => undefined,
      () => undefined,
    );
    agentQueues.set(agentId, tail);
    void tail.finally(() => {
      if (agentQueues.get(agentId) === tail) agentQueues.delete(agentId);
    });
    return res;
  };

  const getRemoteMainBot = (agentId: string): PersistedRemoteMainBotMeta | null => {
    const cached = metaCache.get(agentId);
    if (cached) return cached;
    try {
      const raw = JSON.parse(fs.readFileSync(metaPath(agentId), "utf8")) as Partial<PersistedRemoteMainBotMeta> | null;
      if (!raw?.botId || !raw.handle || !raw.name || !raw.sourceMachineId || !raw.channelBase) {
        return null;
      }
      const meta: PersistedRemoteMainBotMeta = {
        botId: raw.botId,
        handle: raw.handle,
        name: raw.name,
        sourceMachineId: raw.sourceMachineId,
        channelBase: raw.channelBase,
        authorizedAt: typeof raw.authorizedAt === "number" ? raw.authorizedAt : 0,
        ...(typeof raw.ownerHandle === "string" && raw.ownerHandle.trim()
          ? { ownerHandle: raw.ownerHandle }
          : {}),
      };
      metaCache.set(agentId, meta);
      return meta;
    } catch {
      return null;
    }
  };

  const clampAuthorizedAt = (value: number, nowMs: number): number => Math.min(value, nowMs);

  const upsertRemoteMainBot = (
    mainBot: RemoteLocalClonesMainBot,
    sourceMachineId: string,
    authenticated: boolean,
  ): void => {
    const prev = getRemoteMainBot(mainBot.botId);
    const nowMs = Date.now();
    const boundedPrevAuthAt = prev ? clampAuthorizedAt(prev.authorizedAt, nowMs) : 0;
    const boundedIncomingAuthAt = clampAuthorizedAt(mainBot.authorizedAt, nowMs);
    const authorizedAt = Math.max(boundedPrevAuthAt, boundedIncomingAuthAt);
    const identity = !authenticated && prev
      ? {
          botId: prev.botId,
          handle: prev.handle,
          name: prev.name,
          ...(prev.ownerHandle ? { ownerHandle: prev.ownerHandle } : {}),
        }
      : {
          botId: mainBot.botId,
          handle: mainBot.handle,
          name: mainBot.name,
          ...(mainBot.ownerHandle ? { ownerHandle: mainBot.ownerHandle } : {}),
        };
    const next: PersistedRemoteMainBotMeta = {
      ...identity,
      sourceMachineId,
      channelBase: formatLocalClonesBase(deps.selfMachineId),
      authorizedAt,
    };
    metaCache.set(mainBot.botId, next);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) {
      writePrivateJsonAtomic(metaPath(mainBot.botId), next);
    }
  };

  const purgeAgentDurability = (agentId: string): boolean => {
    let purged = false;
    try { purged = tunnelOutbox.purgeAgent(agentId) || purged; } catch (err) {
      deps.log.warn("failed to purge tunnel outbox for agent", { agentId, error: String(err) });
    }
    try { purged = tunnelIdempotency.purgeAgent(agentId) || purged; } catch (err) {
      deps.log.warn("failed to purge tunnel idempotency for agent", { agentId, error: String(err) });
    }
    return purged;
  };

  const deleteRemoteMainBot = (agentId: string): void => {
    metaCache.delete(agentId);
    peerKeyPinStore.clear(agentId);
    purgeAgentDurability(agentId);
    try {
      fs.rmSync(metaPath(agentId), { force: true });
    } catch {}
  };

  const listRemoteAgentIds = (): string[] => {
    const ids = new Set<string>(metaCache.keys());
    try {
      for (const file of fs.readdirSync(stateDir)) {
        if (!file.endsWith(".remote.json")) continue;
        const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, file), "utf8")) as { botId?: unknown } | null;
        if (typeof parsed?.botId === "string" && parsed.botId.trim().length > 0) {
          ids.add(parsed.botId.trim());
        }
      }
    } catch {}
    return [...ids];
  };

  const remoteHostConfig = (
    meta: { name: string; handle: string; ownerHandle?: string },
    handle: string,
  ): HostLaunchContext["config"] => ({
    agentName: meta.name,
    agentHandle: handle,
    ...(meta.ownerHandle
      ? { ownerHandle: meta.ownerHandle.startsWith("@") ? meta.ownerHandle : `@${meta.ownerHandle}` }
      : {}),
  });

  const deliverLocalPromptToMain = async (agentId: string, message: AgentMsg): Promise<boolean> => {
    const manager = deps.getManager();
    if (manager?.snapshot().agents[agentId]) {
      try {
        return (
          manager.deliver(agentId, message)
          || Boolean(manager.snapshot().agents[agentId]?.inbox.some((m) => m.id === message.id))
        );
      } catch (err) {
        deps.log.warn("local clone main wake delivery failed", { agentId, error: String(err) });
        return false;
      }
    }
    return deps.deliverLocalMessage(agentId, message).then(
      (delivered) => delivered === true,
      (err) => {
        deps.log.warn("local clone main wake delivery failed", { agentId, error: String(err) });
        return false;
      },
    );
  };

  const sendRemoteWakeAttempt = async (
    agentId: string,
    remoteMeta: PersistedRemoteMainBotMeta,
    payload: { channel: string; messages: unknown[]; hasMore: boolean; ackBeaconId: string | null },
    logicalRequestId: string,
  ): Promise<OutboxDeliveryResult> => {
    if (!deps.sendMachineTunnelReq || !deps.e2eeKey || !deps.selfMachineId) {
      return { outcome: "retryable", status: 503, code: "clones_unavailable" };
    }
    let targetPubKey: string | undefined;
    try {
      targetPubKey = peerKeyPinStore.get(agentId, remoteMeta.sourceMachineId);
    } catch (err) {
      deps.log.warn(E2EE_PIN_STORE_CORRUPT_ERROR, { agentId, targetMachineId: remoteMeta.sourceMachineId, error: String(err) });
      return { outcome: "terminal", status: 503, code: E2EE_PIN_STORE_CORRUPT_CODE, error: E2EE_PIN_STORE_CORRUPT_ERROR };
    }
    if (!targetPubKey) {
      return { outcome: "terminal", status: 403, code: E2EE_KEY_PIN_MISMATCH_CODE, error: "peer E2EE key not pinned", purgeAgent: true };
    }
    const attemptId = randomUUID();
    const aadCtx = { src: deps.selfMachineId, dst: remoteMeta.sourceMachineId, agentId, requestId: attemptId, kind: "wake" as const };
    const { envelope, resKey } = sealTunnelReq(
      deps.e2eeKey,
      targetPubKey,
      aadCtx,
      { ...payload, requestId: logicalRequestId },
    );
    const res = await deps.sendMachineTunnelReq({
      type: "machine:tunnel_req",
      requestId: attemptId,
      kind: "wake",
      agentId,
      sourceMachineId: deps.selfMachineId,
      sourcePubKey: deps.e2eeKey.pubKeyB64Url,
      envelope,
    });
    if (!res) return { outcome: "retryable", status: 503, code: "MACHINE_OFFLINE" };
    if (res.status === 426 && res.code === E2EE_UPGRADE_REQUIRED_CODE) {
      deps.log.warn(E2EE_UPGRADE_REQUIRED_ERROR, { agentId, targetMachineId: remoteMeta.sourceMachineId });
      return { outcome: "terminal", status: 426, code: res.code, error: E2EE_UPGRADE_REQUIRED_ERROR };
    }
    if ((res.status === 409 && res.code === "E2EE_KEY_MISMATCH") || (res.status === 403 && res.code === E2EE_KEY_PIN_MISMATCH_CODE)) {
      deps.log.warn(E2EE_KEY_MISMATCH_ACTIONABLE_ERROR, { agentId, targetMachineId: remoteMeta.sourceMachineId, status: res.status, code: res.code });
      return { outcome: "terminal", status: res.status, code: res.code, error: E2EE_KEY_MISMATCH_ACTIONABLE_ERROR };
    }
    if (res.status !== 200 || !res.envelope) {
      const cls = classifyTunnelFailure(res.status, res.code);
      return cls.retryable
        ? { outcome: "retryable", status: res.status, code: res.code, error: res.error }
        : {
            outcome: "terminal",
            status: res.status,
            code: res.code,
            error: res.error,
            ...(cls.purgeAgent ? { purgeAgent: true } : {}),
            ...(cls.purgeTarget ? { purgeTarget: true } : {}),
          };
    }
    try {
      const opened = openTunnelRes<{ delivered?: boolean; permanent?: boolean }>(resKey, aadCtx, res.envelope);
      if (opened.delivered === true) return { outcome: "delivered" };
      if (opened.permanent === true) return { outcome: "terminal", error: "peer rejected wake payload" };
      return { outcome: "retryable", error: "peer deferred wake delivery" };
    } catch (err) {
      if (err instanceof E2eeEnvelopeError && err.code === E2EE_UPGRADE_REQUIRED_CODE) {
        deps.log.warn(E2EE_UPGRADE_REQUIRED_ERROR, { agentId, targetMachineId: remoteMeta.sourceMachineId });
        return { outcome: "terminal", status: 426, code: E2EE_UPGRADE_REQUIRED_CODE, error: E2EE_UPGRADE_REQUIRED_ERROR };
      }
      if (err instanceof E2eeEnvelopeError) {
        return { outcome: "terminal", status: 409, code: err.code, error: err.message };
      }
      throw err;
    }
  };

  tunnelOutbox.setHandler("wake", async (entry) => {
    const remoteMeta = !deps.getBot(entry.agentId) ? getRemoteMainBot(entry.agentId) : null;
    if (!remoteMeta) return { outcome: "terminal", purgeAgent: true };
    const p = entry.payload as { channel: string; messages: unknown[]; hasMore: boolean; ackBeaconId: string | null };
    return sendRemoteWakeAttempt(entry.agentId, remoteMeta, p, entry.requestId);
  });

  const runtime: LocalCloneRuntime = new LocalCloneRuntime({
    stateDir,
    broker: deps.broker,
    ...(deps.machineService ? { machineService: deps.machineService } : {}),
    ...(deps.idleTimeoutMs !== undefined ? { idleTimeoutMs: deps.idleTimeoutMs } : {}),
    ...(deps.inactivityDeleteMs !== undefined ? { inactivityDeleteMs: deps.inactivityDeleteMs } : {}),
    ...(deps.maxLifetimeMs !== undefined ? { maxLifetimeMs: deps.maxLifetimeMs } : {}),
    ...(deps.softDeleteTtlMs !== undefined ? { softDeleteTtlMs: deps.softDeleteTtlMs } : {}),
    softDeleteGcIntervalMs: deps.softDeleteGcIntervalMs ?? DEFAULT_SOFT_DELETE_GC_INTERVAL_MS,
    resolveMainAgent: (agentId) => {
      const botMeta = deps.getBot(agentId);
      const runnerKey = deps.getEnrolledKey(agentId);
      if (!botMeta || !runnerKey) {
        const remoteMeta = getRemoteMainBot(agentId);
        if (!remoteMeta) return null;
        const defaultRemoteBackend = deps.machineService
          ? pickDefaultRemoteBackend(deps.machineService)
          : undefined;
        return {
          handle: remoteMeta.handle,
          name: remoteMeta.name,
          runnerKey: "",
          remoteLocalOnly: true,
          channelBase: remoteMeta.channelBase,
          capabilities: deps.capabilities,
          online: true,
          idle: false,
          status: { emoji: "🌐", text: "Remote Main" },
          workingDirectory: "",
          ...(defaultRemoteBackend ? { backendId: defaultRemoteBackend } : {}),
          model: null,
          hostConfig: remoteHostConfig(remoteMeta, `@${remoteMeta.handle}`),
        };
      }
      const manager = deps.getManager();
      const agentState = manager?.snapshot().agents[agentId];
      const working = agentState ? isActivelyWorking(agentState) : false;
      const idle =
        Boolean(agentState) && !agentState!.resetting && agentState!.status === "running" && !working;
      const activeBackend =
        manager?.agentRuntimeConfig(agentId)?.runtime
        ?? manager?.agentBackendId(agentId)
        ?? botMeta.runtime;
      const activeModel =
        manager?.agentCurrentModel(agentId)
        ?? runtimeModelName(manager?.agentRuntimeConfig(agentId) ?? undefined)
        ?? botMeta.modelName
        ?? null;
      return {
        handle: formatHandle(botMeta.name, botMeta.discriminator),
        name: botMeta.name,
        runnerKey,
        capabilities: deps.capabilities,
        online: true,
        idle,
        status: working ? { emoji: "🛠️", text: "Working" } : { emoji: "🧠", text: "Main" },
        workingDirectory: deps.workdirFor(agentId),
        ...(activeBackend ? { backendId: activeBackend } : {}),
        model: activeModel,
        hostConfig: buildBotHostConfig(botMeta),
      };
    },
    openSession: async ({ agentId, clone, voucher, workingDirectory, standingPrompt, resumeSessionId }) => {
      const botMeta = deps.getBot(agentId);
      const runnerKey = deps.getEnrolledKey(agentId);
      const remoteMeta = !botMeta || !runnerKey ? getRemoteMainBot(agentId) : null;
      const isRemoteLocalOnly = Boolean(remoteMeta && voucher.clone?.remoteLocalOnly);
      const manager = deps.getManager();
      const liveRuntimeConfig = isRemoteLocalOnly ? undefined : manager?.agentRuntimeConfig(agentId);
      const fallbackBackend = isRemoteLocalOnly
        ? (deps.machineService ? pickDefaultRemoteBackend(deps.machineService) : undefined)
        : manager?.agentBackendId(agentId);
      const parentRuntime =
        liveRuntimeConfig
        ?? (fallbackBackend
          ? makeRuntimeConfig({
              runtime: fallbackBackend,
              model: resolveModelConfig(
                isRemoteLocalOnly ? null : (manager?.agentCurrentModel(agentId) ?? null),
              ),
            })
          : botMeta?.runtime
            ? makeRuntimeConfig({
                runtime: botMeta.runtime,
                model: resolveModelConfig(botMeta.modelName ?? null),
                reasoningEffort: botMeta.reasoningEffort ?? undefined,
                runtimeConfigRevision: botMeta.runtimeConfigRevision,
              })
            : undefined);
      const activeRuntime = clone.override
        ? (() => {
            const overrideModel = resolveModelConfig(clone.override.model ?? null);
            if (parentRuntime && clone.override.backendId === parentRuntime.runtime) {
              return makeRuntimeConfig({
                runtime: clone.override.backendId,
                model: overrideModel,
                mode: parentRuntime.mode,
                ...(parentRuntime.provider ? { provider: parentRuntime.provider } : {}),
              });
            }
            return makeRuntimeConfig({
              runtime: clone.override.backendId,
              model: overrideModel,
            });
          })()
        : parentRuntime;
      if (!activeRuntime || (!isRemoteLocalOnly && !runnerKey)) {
        throw new Error(`runtime unavailable for local clone ${clone.handle}`);
      }
      if (deps.machineService) {
        assertBackendAvailable(deps.machineService, activeRuntime.runtime, {
          allowRetired: !clone.override || clone.override.backendId === parentRuntime?.runtime,
        });
      }
      const effectiveResumeSessionId =
        resumeSessionId && clone.backendId === activeRuntime.runtime ? resumeSessionId : undefined;
      const hostConfigBase =
        isRemoteLocalOnly && remoteMeta
          ? remoteHostConfig(remoteMeta, `@${clone.handle}`)
          : buildBotHostConfig(botMeta, `@${clone.handle}`);
      const ctx: HostLaunchContext = {
        agentId,
        launchId: voucher.launchId,
        workingDirectory,
        standingPrompt,
        prompt: "",
        agentCliPath: deps.agentCliPath,
        credentialProxy: {
          broker: deps.broker,
          proxyUrl: proxyUrlRef,
          runnerKey: isRemoteLocalOnly ? "" : (runnerKey ?? ""),
          capabilities: voucher.capabilities,
          preMintedVoucher: voucher,
        },
        config: {
          ...hostConfigBase,
          runtimeConfig: activeRuntime,
          ...(effectiveResumeSessionId ? { sessionId: effectiveResumeSessionId } : {}),
        },
      };
      let session: Awaited<ReturnType<SessionFactory>>;
      try {
        session = await deps.daemonSessionFactory({ agentId, ctx, runtimeConfig: activeRuntime });
      } catch (err) {
        const code = (err as { code?: unknown } | undefined)?.code;
        if (typeof code === "string") deps.onRuntimeSpawnFailed?.(activeRuntime.runtime, code);
        throw err;
      }
      const backendId = activeRuntime.runtime as BuiltinBackendId;
      const configuredModel = clone.override
        ? (runtimeModelName(activeRuntime) ?? null)
        : (runtimeModelName(activeRuntime)
          ?? (isRemoteLocalOnly ? null : (manager?.agentCurrentModel(agentId) ?? botMeta?.modelName ?? null)));
      return adaptDaemonSessionForClone(session, { backendId, configuredModel });
    },
    deliverToMain: (agentId, message, batchMeta) => {
      const remoteMeta = !deps.getBot(agentId) ? getRemoteMainBot(agentId) : null;
      if (remoteMeta) {
        if (!deps.sendMachineTunnelReq || !deps.e2eeKey || !deps.selfMachineId || !batchMeta?.messages.length) {
          return false;
        }
        const payload = {
          channel: batchMeta.channel,
          messages: batchMeta.messages,
          hasMore: batchMeta.hasMore,
          ackBeaconId: batchMeta.ackBeaconId,
        };
        const logicalRequestId = randomUUID();
        const enqueueWake = (): boolean => {
          try {
            tunnelOutbox.enqueue({
              requestId: logicalRequestId,
              kind: "wake",
              agentId,
              targetMachineId: remoteMeta.sourceMachineId,
              payload: payload as unknown as Record<string, unknown>,
            });
            return true;
          } catch (err) {
            deps.log.warn("failed to enqueue remote wake in tunnel outbox", { agentId, error: String(err) });
            return false;
          }
        };
        return sendRemoteWakeAttempt(agentId, remoteMeta, payload, logicalRequestId)
          .then((outcome) => {
            if (outcome.outcome === "delivered") return true;
            if (outcome.outcome === "terminal") {
              if (outcome.purgeAgent) purgeAgentDurability(agentId);
              return false;
            }
            return enqueueWake();
          })
          .catch((err) => {
            deps.log.warn("remote local clone E2EE wake failed", { agentId, error: String(err) });
            return enqueueWake();
          });
      }
      return deliverLocalPromptToMain(agentId, message);
    },
    scrubNoticeText: async (agentId, handle, text) => {
      if (!deps.piiProxy) return text;
      const subjectId = deps.getBot(agentId) ? agentId : WORK_THREADS_PII_ID;
      const filtered = await deps.piiProxy.filterWithResult(subjectId, text);
      if (filtered.triggeredFilters.length > 0) {
        return `Local clone @${handle} encountered an error (details redacted by local PII filter).`;
      }
      return text;
    },
    onCloneActivityChange: deps.onCloneActivityChange,
    onClonesChanged: deps.onClonesChanged,
    onAllClonesPurged: (agentId) => {
      if (!deps.getBot(agentId)) deleteRemoteMainBot(agentId);
    },
    onCloneTokenUsage: deps.onCloneTokenUsage,
    onCloneProviderQuota: deps.onCloneProviderQuota,
    activeAccountIdFor: deps.activeAccountIdFor,
    onRuntimeSpawnFailed: deps.onRuntimeSpawnFailed,
    onRuntimeSessionEstablished: deps.onRuntimeSessionEstablished,
    onRuntimeError: deps.onRuntimeError,
    onError: (agentId, cloneHandle, error) => {
      deps.log.warn("local clone error", {
        agentId,
        cloneHandle,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const checkInboundRpcPin = (cmd: MachineTunnelReqFrame): MachineTunnelResFrame | null => {
    try {
      if (!peerKeyPinStore.check(cmd.agentId, cmd.sourceMachineId, cmd.sourcePubKey, true).ok) {
        deps.log.warn("rejected remote clone tunnel RPC due to E2EE key pin mismatch", {
          agentId: cmd.agentId,
          sourceMachineId: cmd.sourceMachineId,
        });
        return tunnelErrFrame(cmd.requestId, 403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_MISMATCH_ACTIONABLE_ERROR);
      }
    } catch (err) {
      deps.log.warn("rejected remote clone tunnel RPC due to unreadable E2EE pin store", {
        agentId: cmd.agentId,
        sourceMachineId: cmd.sourceMachineId,
        error: String(err),
      });
      return err instanceof E2eeTrustStoreError
        ? tunnelErrFrame(cmd.requestId, 503, err.code, err.message)
        : tunnelErrFrame(cmd.requestId, 503, E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR);
    }
    return null;
  };

  const origCloseAll = runtime.closeAll.bind(runtime);
  runtime.closeAll = async () => {
    tunnelOutbox.close();
    await origCloseAll();
  };

  return {
    runtime,
    peerKeyPinStore,
    replayGuard,
    tunnelOutbox,
    tunnelIdempotency,
    setProxyUrl: (url: string) => {
      proxyUrlRef = url;
    },
    deliverLocalPromptToMain,
    listRemoteAgentIds,
    async teardownRemoteAgent(agentId: string, issuedAt?: number): Promise<boolean> {
      return enqueueForAgent(agentId, async () => {
        if (deps.getBot(agentId)) {
          const purged = purgeAgentDurability(agentId);
          return peerKeyPinStore.clear(agentId) || purged;
        }
        const meta = getRemoteMainBot(agentId);
        const nowMs = Date.now();
        const isTrustedAuthAt = meta && meta.authorizedAt <= nowMs + E2EE_MAX_CLOCK_SKEW_MS;
        if (issuedAt !== undefined && isTrustedAuthAt && issuedAt < meta.authorizedAt) return false;
        await runtime.wipeAgent(agentId);
        deleteRemoteMainBot(agentId);
        return true;
      });
    },
    async handleTunnelReq(cmd: MachineTunnelReqFrame): Promise<MachineTunnelResFrame> {
      if (cmd.kind !== "rpc") {
        return tunnelErrFrame(cmd.requestId, 400, "INVALID_TUNNEL", "invalid tunnel rpc frame");
      }
      if (deps.getBot(cmd.agentId)) {
        return tunnelErrFrame(cmd.requestId, 400, "SELF_MACHINE_FORBIDDEN", "cannot tunnel to bot's own machine");
      }
      const pinViolation = checkInboundRpcPin(cmd);
      if (pinViolation) return pinViolation;
      return openAndSealTunnel<LocalClonesInnerRequest, { status: number; body: unknown }>({
        cmd,
        selfMachineId: deps.selfMachineId,
        e2eeKey: deps.e2eeKey,
        replayGuard,
        handle: (inner, envelopeIssuedAt) =>
          enqueueForAgent(cmd.agentId, async () => {
            if (deps.getBot(cmd.agentId)) {
              return {
                status: 400,
                body: { error: "cannot tunnel to bot's own machine", code: "SELF_MACHINE_FORBIDDEN" },
              };
            }
            let resolvedMainBot: RemoteLocalClonesMainBot;
            let mainBotAuthenticated: boolean;
            if (inner.mainBot !== undefined) {
              const parsedInner = RemoteLocalClonesMainBotIdentitySchema.safeParse(inner.mainBot);
              if (!parsedInner.success || parsedInner.data.botId !== cmd.agentId) {
                return {
                  status: 400,
                  body: { error: "invalid tunnel mainBot identity", code: "INVALID_TUNNEL" },
                };
              }
              resolvedMainBot = { ...parsedInner.data, authorizedAt: envelopeIssuedAt };
              mainBotAuthenticated = true;
            } else {
              const parsedOuter = RemoteLocalClonesMainBotSchema.safeParse(cmd.mainBot);
              if (!parsedOuter.success || parsedOuter.data.botId !== cmd.agentId) {
                return {
                  status: 400,
                  body: { error: "invalid tunnel rpc frame", code: "INVALID_TUNNEL" },
                };
              }
              resolvedMainBot = parsedOuter.data;
              mainBotAuthenticated = false;
            }
            peerKeyPinStore.pin(cmd.agentId, cmd.sourceMachineId, cmd.sourcePubKey, true);
            upsertRemoteMainBot(resolvedMainBot, cmd.sourceMachineId, mainBotAuthenticated);
            const isMutatingRpc =
              inner.method !== "GET" && inner.pathname !== "/api/community/users/me/inbox/pull";
            const rawReqId =
              typeof inner.requestId === "string" && REMOTE_REQUEST_ID_RE.test(inner.requestId)
                ? inner.requestId
                : typeof inner?.body?.nonce === "string" && REMOTE_REQUEST_ID_RE.test(inner.body.nonce)
                  ? inner.body.nonce
                  : null;
            const runExec = () =>
              executeLocalClonesRequest(inner, {
                agentId: cmd.agentId,
                sender: { isMain: true },
                selfMachineId: deps.selfMachineId,
                remoteLocalOnly: true,
                allowPreResolvedAttachments: true,
                clonesService: runtime,
                selfUploads: deps.selfUploads,
              });
            const out = isMutatingRpc && rawReqId
              ? await tunnelIdempotency.runOnce(
                  tunnelIdempotencyKey({
                    kind: "rpc",
                    agentId: cmd.agentId,
                    sourceMachineId: cmd.sourceMachineId,
                    scope: `${inner.method} ${inner.pathname}`,
                    requestId: rawReqId,
                  }),
                  cmd.agentId,
                  runExec,
                  (res) => res.status >= 200 && res.status < 300,
                )
              : await runExec();
            if (inner.pathname === "/api/community/users/me/inbox/pull" && out.status >= 200 && out.status < 300) {
              if (!runtime.hasUnreadForMain(cmd.agentId)) {
                try { tunnelOutbox.pruneWakes(cmd.agentId, () => true); } catch {}
              }
            }
            if (out.status >= 200 && out.status < 300) {
              queueMicrotask(() => { void tunnelOutbox.kick(cmd.sourceMachineId); });
            }
            return out;
          }),
      });
    },
    async onBotCommand(agentId: string, command: BotCloneCommand): Promise<void> {
      switch (command) {
        case "stop":
          await runtime.hibernateAgentClones(agentId);
          return;
        case "model_switch":
          await runtime.hibernateAgentClones(agentId, { skipPinned: true });
          return;
        case "removed":
          await runtime.wipeAgent(agentId);
          deleteRemoteMainBot(agentId);
          return;
        default: {
          const exhaustive: never = command;
          throw new Error(`Unhandled bot clone command: ${String(exhaustive)}`);
        }
      }
    },
  };
}
