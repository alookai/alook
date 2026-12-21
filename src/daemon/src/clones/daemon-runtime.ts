import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { makeRuntimeConfig, resolveModelConfig } from "@alook/shared";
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
import { runtimeModelName } from "../runtime-config.js";
import {
  formatLocalClonesBase,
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
  E2EE_KEY_PIN_MISMATCH_ERROR,
  E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_PIN_STORE_CORRUPT_ERROR,
  E2EE_UPGRADE_REQUIRED_CODE,
  E2EE_UPGRADE_REQUIRED_ERROR,
  E2eeTrustStoreError,
  PeerKeyPinStore,
  TunnelReplayGuard,
} from "./e2ee-trust.js";
import { sanitizeAgentId } from "./jsonl-log.js";
import {
  LocalCloneRuntime,
  type CloneActivityChangeEvent,
  type CloneProviderQuotaEvent,
  type CloneTokenUsageEvent,
} from "./runtime.js";
import { DEFAULT_SOFT_DELETE_GC_INTERVAL_MS } from "./soft-delete.js";
import { adaptDaemonSessionForClone, buildBotHostConfig } from "./workspace.js";

interface PersistedRemoteMainBotMeta extends RemoteLocalClonesMainBot {
  sourceMachineId: string;
  channelBase: string;
}

const NONCE_TTL_MS = 5 * 60_000;
const MAX_NONCE_ENTRIES = 256;

export interface CreateDaemonLocalClonesRuntimeDeps {
  stateRootDir: string;
  selfMachineId?: string;
  e2eeKey?: MachineE2eeKeyPair;
  peerKeyPinStore?: PeerKeyPinStore;
  replayGuard?: TunnelReplayGuard;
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
  onRuntimeSpawnFailed?: (runtimeId: string, reason: string) => void;
  onRuntimeSessionEstablished?: (runtimeId: string) => void;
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
  const replayGuard =
    deps.replayGuard ?? new TunnelReplayGuard(path.join(stateDir, "tunnel-replay-cache.json"));
  const metaCache = new Map<string, PersistedRemoteMainBotMeta>();
  const agentQueues = new Map<string, Promise<void>>();
  const nonceCache = new Map<string, { value: { status: number; body: unknown }; expiresAt: number }>();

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

  const upsertRemoteMainBot = (
    mainBot: RemoteLocalClonesMainBot,
    sourceMachineId: string,
  ): void => {
    const prev = getRemoteMainBot(mainBot.botId);
    const next: PersistedRemoteMainBotMeta = {
      ...mainBot,
      sourceMachineId,
      channelBase: formatLocalClonesBase(deps.selfMachineId),
      authorizedAt: Math.max(prev?.authorizedAt ?? 0, mainBot.authorizedAt),
    };
    metaCache.set(mainBot.botId, next);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) {
      writePrivateJsonAtomic(metaPath(mainBot.botId), next);
    }
  };

  const deleteRemoteMainBot = (agentId: string): void => {
    metaCache.delete(agentId);
    peerKeyPinStore.clear(agentId);
    deps.piiProxy?.clearSyncedPipeline?.(agentId);
    for (const key of [...nonceCache.keys()]) {
      if (key.startsWith(`${agentId}::`)) nonceCache.delete(key);
    }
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

  const sendRemoteWakeOnce = async (
    agentId: string,
    remoteMeta: PersistedRemoteMainBotMeta,
    payload: {
      channel: string;
      messages: unknown[];
      hasMore: boolean;
      ackBeaconId: string | null;
    },
  ): Promise<boolean> => {
    if (!deps.sendMachineTunnelReq || !deps.e2eeKey || !deps.selfMachineId) {
      return false;
    }
    let targetPubKey: string | undefined;
    try {
      targetPubKey = peerKeyPinStore.get(agentId, remoteMeta.sourceMachineId);
    } catch (err) {
      deps.log.warn(E2EE_PIN_STORE_CORRUPT_ERROR, {
        agentId,
        targetMachineId: remoteMeta.sourceMachineId,
        error: String(err),
      });
      return false;
    }
    if (!targetPubKey) {
      deps.log.warn("skipped remote wake because peer E2EE key is not pinned", {
        agentId,
        targetMachineId: remoteMeta.sourceMachineId,
      });
      return false;
    }
    const requestId = randomUUID();
    const aadCtx = {
      src: deps.selfMachineId,
      dst: remoteMeta.sourceMachineId,
      agentId,
      requestId,
      kind: "wake" as const,
    };
    const { envelope, resKey } = sealTunnelReq(deps.e2eeKey, targetPubKey, aadCtx, payload);
    const res = await deps.sendMachineTunnelReq({
      type: "machine:tunnel_req",
      requestId,
      kind: "wake",
      agentId,
      sourceMachineId: deps.selfMachineId,
      sourcePubKey: deps.e2eeKey.pubKeyB64Url,
      envelope,
    });
    if (res && res.status === 426 && res.code === E2EE_UPGRADE_REQUIRED_CODE) {
      deps.log.warn(E2EE_UPGRADE_REQUIRED_ERROR, {
        agentId,
        targetMachineId: remoteMeta.sourceMachineId,
        status: res.status,
        code: res.code,
      });
      return false;
    }
    if (
      res
      && (
        (res.status === 409 && res.code === "E2EE_KEY_MISMATCH")
        || (res.status === 403 && res.code === E2EE_KEY_PIN_MISMATCH_CODE)
      )
    ) {
      deps.log.warn(E2EE_KEY_MISMATCH_ACTIONABLE_ERROR, {
        agentId,
        targetMachineId: remoteMeta.sourceMachineId,
        status: res.status,
        code: res.code,
      });
      return false;
    }
    if (!res || res.status !== 200 || !res.envelope) {
      return false;
    }
    try {
      const opened = openTunnelRes<{ delivered?: boolean }>(resKey, aadCtx, res.envelope);
      return opened.delivered === true;
    } catch (err) {
      if (err instanceof E2eeEnvelopeError && err.code === E2EE_UPGRADE_REQUIRED_CODE) {
        deps.log.warn(E2EE_UPGRADE_REQUIRED_ERROR, {
          agentId,
          targetMachineId: remoteMeta.sourceMachineId,
          code: err.code,
        });
        return false;
      }
      throw err;
    }
  };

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
        return sendRemoteWakeOnce(agentId, remoteMeta, payload)
          .catch((err) => {
            deps.log.warn("remote local clone E2EE wake failed", { agentId, error: String(err) });
            return false;
          });
      }
      return deliverLocalPromptToMain(agentId, message);
    },
    scrubNoticeText: async (agentId, handle, text) => {
      if (!deps.piiProxy) {
        if (!deps.getBot(agentId)) {
          return `Local clone @${handle} encountered an error (details redacted by local PII filter).`;
        }
        return text;
      }
      if (!deps.getBot(agentId) && !deps.piiProxy.hasSyncedPipeline?.(agentId)) {
        return `Local clone @${handle} encountered an error (details redacted by local PII filter).`;
      }
      const filtered = await deps.piiProxy.filterWithResult(agentId, text);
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
    onRuntimeSpawnFailed: deps.onRuntimeSpawnFailed,
    onRuntimeSessionEstablished: deps.onRuntimeSessionEstablished,
    onError: (agentId, cloneHandle, error) => {
      deps.log.warn("local clone error", {
        agentId,
        cloneHandle,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });

  const tunnelErr = (
    requestId: string,
    status: number,
    code: string,
    error: string,
  ): MachineTunnelResFrame => ({ type: "machine:tunnel_res", requestId, status, error, code });

  const checkInboundRpcPin = (cmd: MachineTunnelReqFrame): MachineTunnelResFrame | null => {
    try {
      if (peerKeyPinStore.hasOtherMachinePin(cmd.agentId, cmd.sourceMachineId)) {
        deps.log.warn("rejected remote clone tunnel RPC from non-pinned host machine", {
          agentId: cmd.agentId,
          sourceMachineId: cmd.sourceMachineId,
        });
        return tunnelErr(cmd.requestId, 403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_PIN_MISMATCH_ERROR);
      }
      const pinCheck = peerKeyPinStore.check(cmd.agentId, cmd.sourceMachineId, cmd.sourcePubKey);
      if (!pinCheck.ok) {
        deps.log.warn("rejected remote clone tunnel RPC due to persisted E2EE key pin mismatch", {
          agentId: cmd.agentId,
          sourceMachineId: cmd.sourceMachineId,
        });
        return tunnelErr(cmd.requestId, 403, E2EE_KEY_PIN_MISMATCH_CODE, E2EE_KEY_PIN_MISMATCH_ERROR);
      }
    } catch (err) {
      deps.log.warn("rejected remote clone tunnel RPC due to unreadable E2EE pin store", {
        agentId: cmd.agentId,
        sourceMachineId: cmd.sourceMachineId,
        error: String(err),
      });
      return err instanceof E2eeTrustStoreError
        ? tunnelErr(cmd.requestId, 503, err.code, err.message)
        : tunnelErr(cmd.requestId, 503, E2EE_PIN_STORE_CORRUPT_CODE, E2EE_PIN_STORE_CORRUPT_ERROR);
    }
    return null;
  };

  return {
    runtime,
    peerKeyPinStore,
    replayGuard,
    setProxyUrl: (url: string) => {
      proxyUrlRef = url;
    },
    deliverLocalPromptToMain,
    listRemoteAgentIds,
    async teardownRemoteAgent(agentId: string, issuedAt?: number): Promise<boolean> {
      return enqueueForAgent(agentId, async () => {
        if (deps.getBot(agentId)) {
          return peerKeyPinStore.clear(agentId);
        }
        const meta = getRemoteMainBot(agentId);
        if (issuedAt !== undefined && meta && issuedAt < meta.authorizedAt) return false;
        await runtime.wipeAgent(agentId);
        deleteRemoteMainBot(agentId);
        return true;
      });
    },
    async handleTunnelReq(cmd: MachineTunnelReqFrame): Promise<MachineTunnelResFrame> {
      if (cmd.kind !== "rpc" || !cmd.mainBot || cmd.mainBot.botId !== cmd.agentId) {
        return tunnelErr(cmd.requestId, 400, "INVALID_TUNNEL", "invalid tunnel rpc frame");
      }
      if (deps.getBot(cmd.agentId)) {
        return tunnelErr(cmd.requestId, 400, "SELF_MACHINE_FORBIDDEN", "cannot tunnel to bot's own machine");
      }
      const pinViolation = checkInboundRpcPin(cmd);
      if (pinViolation) return pinViolation;
      return openAndSealTunnel<LocalClonesInnerRequest, { status: number; body: unknown }>({
        cmd,
        selfMachineId: deps.selfMachineId,
        e2eeKey: deps.e2eeKey,
        replayGuard,
        handle: (inner) =>
          enqueueForAgent(cmd.agentId, async () => {
            if (deps.getBot(cmd.agentId)) {
              return {
                status: 400,
                body: { error: "cannot tunnel to bot's own machine", code: "SELF_MACHINE_FORBIDDEN" },
              };
            }
            const lockedPinViolation = checkInboundRpcPin(cmd);
            if (lockedPinViolation) {
              return {
                status: lockedPinViolation.status,
                body: { error: lockedPinViolation.error, code: lockedPinViolation.code },
              };
            }
            peerKeyPinStore.pin(cmd.agentId, cmd.sourceMachineId, cmd.sourcePubKey);
            upsertRemoteMainBot(cmd.mainBot!, cmd.sourceMachineId);
            if (inner?.piiSync !== undefined) {
              if (deps.piiProxy?.applySyncedPipeline) {
                try {
                  deps.piiProxy.applySyncedPipeline(cmd.agentId, inner.piiSync);
                } catch (err) {
                  deps.log.warn("failed to apply synced PII rules from remote host machine", {
                    agentId: cmd.agentId,
                    error: String(err),
                  });
                  return {
                    status: 422,
                    body: {
                      error: "invalid synced PII configuration",
                      code: "PII_CONFIG_UNAVAILABLE",
                    },
                  };
                }
              }
            } else if (deps.piiProxy?.applySyncedPipeline) {
              const syncedRev = deps.piiProxy.getSyncedRevision
                ? deps.piiProxy.getSyncedRevision(cmd.agentId)
                : deps.piiProxy.hasSyncedPipeline?.(cmd.agentId) ? 0 : null;
              const requiredRev =
                typeof inner?.piiSyncRevision === "number" && Number.isSafeInteger(inner.piiSyncRevision)
                  ? inner.piiSyncRevision
                  : null;
              if (syncedRev === null || (requiredRev !== null && syncedRev < requiredRev)) {
                return {
                  status: 422,
                  body: {
                    error: "remote PII policy sync required",
                    code: "PII_SYNC_REQUIRED",
                  },
                };
              }
            }
            const now = Date.now();
            for (const [k, v] of nonceCache) {
              if (v.expiresAt <= now) nonceCache.delete(k);
            }
            const nonce = typeof inner?.body?.nonce === "string" ? inner.body.nonce : null;
            const key = nonce
              ? `${cmd.agentId}::${inner.method}::${inner.pathname}::${nonce}`
              : null;
            if (key && (nonceCache.get(key)?.expiresAt ?? 0) > now) {
              return nonceCache.get(key)!.value;
            }
            const out = await executeLocalClonesRequest(inner, {
              agentId: cmd.agentId,
              sender: { isMain: true },
              selfMachineId: deps.selfMachineId,
              remoteLocalOnly: true,
              allowPreResolvedAttachments: true,
              clonesService: runtime,
              selfUploads: deps.selfUploads,
            });
            if (key && out.status >= 200 && out.status < 300) {
              nonceCache.set(key, { value: out, expiresAt: now + NONCE_TTL_MS });
              while (nonceCache.size > MAX_NONCE_ENTRIES) {
                const oldest = nonceCache.keys().next().value;
                if (oldest === undefined) break;
                nonceCache.delete(oldest);
              }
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
