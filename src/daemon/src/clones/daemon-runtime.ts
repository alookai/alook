import * as path from "node:path";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { makeRuntimeConfig, resolveModelConfig } from "@alook/shared";
import { formatHandle } from "@alook/shared/lib/discriminator";
import {
  hasCustomEndpointProvider,
  isSessionAccountMismatch,
  pinLaunchAccountEnv,
} from "../accounts/account-env.js";
import type { ResolveAccountEnvFn } from "../accounts/account-store.js";
import type { MemoryTokenTelemetryEvent } from "../memory/size-reminder.js";
import type { CredentialBroker } from "../credentials/credential-broker.js";
import {
  buildBotRuntimeConfig,
  deliverToRegisteredAgent,
  hasLiveOrStartingSession,
  shouldKeepExistingRuntimeConfig,
  type DaemonBot,
} from "../daemon/daemon-types.js";
import type { Logger } from "../logger.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import { isActivelyWorking, type AgentProcessManager, type SessionFactory } from "../manager/index.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import { runtimeModelName, type RuntimeConfig } from "../runtime-config.js";
import {
  assertBackendAvailable,
  type CloneMachineRuntimeReader,
} from "./clone-validation.js";
import {
  LocalCloneRuntime,
  type CloneActivityChangeEvent,
  type CloneProviderQuotaEvent,
  type CloneTokenUsageEvent,
  type CloneTurnEndedEvent,
  type LocalCloneRuntimeOptions,
} from "./runtime.js";
import { DEFAULT_SOFT_DELETE_GC_INTERVAL_MS } from "./soft-delete.js";
import { adaptDaemonSessionForClone, buildBotHostConfig } from "./workspace.js";

export interface CreateDaemonLocalClonesRuntimeDeps {
  stateRootDir: string;
  broker: CredentialBroker;
  machineService?: CloneMachineRuntimeReader;
  capabilities: string[];
  agentCliPath: string | undefined;
  workdirFor: (agentId: string) => string;
  daemonSessionFactory: SessionFactory;
  getBot: (agentId: string) => Omit<DaemonBot, "id"> | undefined;
  ensureBotRuntime?: (agentId: string) => Promise<void>;
  isStopping?: () => boolean;
  getEnrolledKey: (agentId: string) => string | undefined;
  deliverLocalMessage: (agentId: string, message: AgentMsg) => Promise<boolean>;
  getManager: () => AgentProcessManager | null;
  onCloneActivityChange?: (clone: CloneActivityChangeEvent, working: boolean) => void;
  onClonesChanged?: (agentId: string) => void;
  onCloneTokenUsage?: (info: CloneTokenUsageEvent) => void;
  onCloneProviderQuota?: (info: CloneProviderQuotaEvent) => void;
  onCloneTurnEnded?: (info: CloneTurnEndedEvent) => void;
  onCloneMemoryTokenTelemetry?: (event: MemoryTokenTelemetryEvent) => void;
  onOpTelemetry?: LocalCloneRuntimeOptions["onOpTelemetry"];
  activeAccountIdFor?: (backendId: BuiltinBackendId, options?: { hasCustomEndpoint?: boolean }) => string | null;
  resolveAccountEnv?: ResolveAccountEnvFn;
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

type BotCloneCommand = "stop" | "model_switch" | "removed";

export type CloneLifecycleTeardownReason =
  | BotCloneCommand
  | "stalled"
  | "force_exit"
  | "crash"
  | "reset"
  | "nap"
  | "runtime_config"
  | "idle_stop";

export async function applyCloneLifecycleTeardown(
  runtime: Pick<LocalCloneRuntime, "hibernateAgentClones" | "wipeAgent">,
  agentId: string,
  reason: CloneLifecycleTeardownReason,
): Promise<void> {
  if (reason === "stop") await runtime.hibernateAgentClones(agentId, { clearRecovery: true });
  else if (reason === "model_switch") await runtime.hibernateAgentClones(agentId, { skipPinned: true });
  else if (reason === "removed") await runtime.wipeAgent(agentId);
  else if (reason === "stalled" || reason === "force_exit" || reason === "crash") {
    await runtime.hibernateAgentClones(agentId);
  }
}

export interface DaemonLocalClonesRuntime {
  readonly runtime: LocalCloneRuntime;
  setProxyUrl(url: string): void;
  deliverLocalPromptToMain(agentId: string, message: AgentMsg): Promise<boolean>;
  onBotCommand(agentId: string, command: BotCloneCommand): Promise<void>;
}

export function createDaemonLocalCloneRuntime(
  deps: CreateDaemonLocalClonesRuntimeDeps,
): DaemonLocalClonesRuntime {
  let proxyUrlRef = "";
  const stateDir = path.join(deps.stateRootDir, "local-clones");

  const deliverLocalPromptToMain = async (agentId: string, message: AgentMsg): Promise<boolean> => {
    const manager = deps.getManager();
    if (manager && hasLiveOrStartingSession(manager, agentId)) {
      try {
        return deliverToRegisteredAgent(manager, agentId, message);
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

  const pickManagerRuntimeConfig = (
    manager: AgentProcessManager | null,
    agentId: string,
    botMeta: Omit<DaemonBot, "id"> | undefined,
    hasLiveMain: boolean,
  ): RuntimeConfig | null => {
    const cfg = manager?.agentRuntimeConfig(agentId) ?? null;
    if (!cfg) return null;
    if (hasLiveMain) return cfg;
    if (!botMeta) return null;
    if (!botMeta.runtime) return cfg;
    return shouldKeepExistingRuntimeConfig(
      cfg,
      buildBotRuntimeConfig({ ...botMeta, runtime: botMeta.runtime }),
    )
      ? cfg
      : null;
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
      if (!botMeta || !runnerKey) return null;
      const manager = deps.getManager();
      const hasLiveMain = hasLiveOrStartingSession(manager, agentId);
      const agentState = hasLiveMain ? manager?.snapshot().agents[agentId] : undefined;
      const working = agentState ? isActivelyWorking(agentState) : false;
      const idle =
        Boolean(agentState) && !agentState!.resetting && agentState!.status === "running" && !working;
      const managerRuntimeConfig = pickManagerRuntimeConfig(manager, agentId, botMeta, hasLiveMain);
      const activeBackend =
        managerRuntimeConfig?.runtime
        ?? (hasLiveMain ? manager?.agentBackendId(agentId) : null)
        ?? botMeta.runtime;
      const activeModel =
        (hasLiveMain ? manager?.agentCurrentModel(agentId) : null)
        ?? runtimeModelName(managerRuntimeConfig ?? undefined)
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
        ...(hasCustomEndpointProvider(managerRuntimeConfig ?? undefined)
          ? { hasCustomEndpoint: true }
          : {}),
        ...(managerRuntimeConfig?.envVars ? { envVars: managerRuntimeConfig.envVars } : {}),
        model: activeModel,
        hostConfig: buildBotHostConfig(botMeta),
      };
    },
    openSession: async ({ agentId, clone, voucher, workingDirectory, standingPrompt, resumeSessionId }) => {
      let botMeta = deps.getBot(agentId);
      let runnerKey = deps.getEnrolledKey(agentId);
      let manager = deps.getManager();
      let hasLiveMain = hasLiveOrStartingSession(manager, agentId);
      if (
        !hasLiveMain
        && !botMeta?.runtime
        && !clone.override
        && deps.ensureBotRuntime
      ) {
        try {
          await deps.ensureBotRuntime(agentId);
        } catch (err) {
          if (!deps.getManager()?.agentRuntimeConfig(agentId)) throw err;
        }
        if (deps.isStopping?.()) {
          throw new Error(`daemon stopping while opening local clone ${clone.handle}`);
        }
        botMeta = deps.getBot(agentId);
        runnerKey = deps.getEnrolledKey(agentId);
        manager = deps.getManager();
        hasLiveMain = hasLiveOrStartingSession(manager, agentId);
      }
      const liveRuntimeConfig = pickManagerRuntimeConfig(manager, agentId, botMeta, hasLiveMain);
      const fallbackBackend = hasLiveMain ? manager?.agentBackendId(agentId) : null;
      const parentRuntime =
        liveRuntimeConfig
        ?? (fallbackBackend
          ? makeRuntimeConfig({
              runtime: fallbackBackend,
              model: resolveModelConfig(manager?.agentCurrentModel(agentId) ?? null),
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
                ...(parentRuntime.envVars ? { envVars: parentRuntime.envVars } : {}),
              });
            }
            return makeRuntimeConfig({
              runtime: clone.override.backendId,
              model: overrideModel,
            });
          })()
        : parentRuntime;
      if (!activeRuntime || !runnerKey) {
        throw new Error(`runtime unavailable for local clone ${clone.handle}`);
      }
      if (deps.machineService) {
        assertBackendAvailable(deps.machineService, activeRuntime.runtime, {
          allowRetired: !clone.override || clone.override.backendId === parentRuntime?.runtime,
        });
      }
      const backendId = activeRuntime.runtime as BuiltinBackendId;
      const hasCustomEndpoint = hasCustomEndpointProvider(activeRuntime);
      const pinned = pinLaunchAccountEnv({
        backendId,
        hasCustomEndpoint,
        ...(activeRuntime.envVars ? { userEnv: activeRuntime.envVars } : {}),
        resolveAccountEnv: deps.resolveAccountEnv,
        activeAccountIdFor: deps.activeAccountIdFor,
      });
      const effectiveResumeSessionId =
        resumeSessionId
        && clone.backendId === activeRuntime.runtime
        && !pinned.hasError
        && !isSessionAccountMismatch(clone, resumeSessionId, pinned.accountId, pinned.sessionScope)
          ? resumeSessionId
          : undefined;
      const ctx: HostLaunchContext = {
        agentId,
        launchId: voucher.launchId,
        workingDirectory,
        standingPrompt,
        prompt: "",
        agentCliPath: deps.agentCliPath,
        ...(pinned.resolveAccountEnv ? { resolveAccountEnv: pinned.resolveAccountEnv } : {}),
        credentialProxy: {
          broker: deps.broker,
          proxyUrl: proxyUrlRef,
          runnerKey,
          capabilities: voucher.capabilities,
          preMintedVoucher: voucher,
        },
        config: {
          ...buildBotHostConfig(botMeta, `@${clone.handle}`),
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
      const configuredModel = clone.override
        ? (runtimeModelName(activeRuntime) ?? null)
        : (runtimeModelName(activeRuntime)
          ?? ((hasLiveMain ? manager?.agentCurrentModel(agentId) : null) ?? botMeta?.modelName ?? null));
      return adaptDaemonSessionForClone(session, {
        backendId,
        configuredModel,
        ...(pinned.hasError ? {} : { accountId: pinned.accountId }),
        ...(!pinned.hasError && pinned.sessionScope !== undefined ? { sessionScope: pinned.sessionScope } : {}),
        hasCustomEndpoint,
      });
    },
    deliverToMain: (agentId, message) => deliverLocalPromptToMain(agentId, message),
    onCloneActivityChange: deps.onCloneActivityChange,
    onClonesChanged: deps.onClonesChanged,
    onCloneTokenUsage: deps.onCloneTokenUsage,
    onCloneProviderQuota: deps.onCloneProviderQuota,
    onCloneTurnEnded: deps.onCloneTurnEnded,
    onMemoryTokenTelemetry: deps.onCloneMemoryTokenTelemetry,
    onOpTelemetry: deps.onOpTelemetry,
    activeAccountIdFor: deps.activeAccountIdFor,
    ...(deps.resolveAccountEnv
      ? {
          activeSessionScopeFor: (backendId, options) => deps.resolveAccountEnv!(backendId, options).sessionScope,
        }
      : {}),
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

  return {
    runtime,
    setProxyUrl: (url: string) => {
      proxyUrlRef = url;
    },
    deliverLocalPromptToMain,
    onBotCommand: (agentId: string, command: BotCloneCommand) =>
      applyCloneLifecycleTeardown(runtime, agentId, command),
  };
}
