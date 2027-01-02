import * as path from "node:path";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { makeRuntimeConfig, resolveModelConfig } from "@alook/shared";
import { formatHandle } from "@alook/shared/lib/discriminator";
import { hasCustomEndpointProvider } from "../accounts/account-env.js";
import type { ResolveAccountEnvFn } from "../accounts/account-store.js";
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
import type { MemoryTokenTelemetryEvent } from "../memory/size-reminder.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { runtimeModelName, type RuntimeConfig } from "../runtime-config.js";
import { assertBackendAvailable, type CloneMachineRuntimeReader } from "./clone-validation.js";
import { LocalCloneRuntime } from "./runtime.js";
import { DEFAULT_SOFT_DELETE_GC_INTERVAL_MS } from "./soft-delete.js";
import { buildBotHostConfig } from "./workspace.js";

export interface CreateDaemonLocalClonesRuntimeDeps {
  stateRootDir: string;
  broker: CredentialBroker;
  machineService?: CloneMachineRuntimeReader;
  capabilities: string[];
  agentCliPath: string | undefined | (() => string | undefined);
  onAgentCliPathHealed?: (nextPath: string) => void;
  workdirFor: (agentId: string) => string;
  daemonSessionFactory: SessionFactory;
  sessionSupportsBatchPreparation?: boolean;
  getBot: (agentId: string) => Omit<DaemonBot, "id"> | undefined;
  ensureBotRuntime?: (agentId: string) => Promise<void>;
  isStopping?: () => boolean;
  getEnrolledKey: (agentId: string) => string | undefined;
  deliverLocalMessage: (agentId: string, message: AgentMsg) => Promise<boolean>;
  getManager: () => AgentProcessManager | null;
  onClonesChanged?: (agentId: string) => void;
  onCloneMemoryTokenTelemetry?: (event: MemoryTokenTelemetryEvent) => void;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  activeAccountIdFor?: (backendId: BuiltinBackendId, options?: { hasCustomEndpoint?: boolean }) => string | null;
  resolveAccountEnv?: ResolveAccountEnvFn;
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
  runtime: Pick<LocalCloneRuntime, "hibernateAgentClones" | "wipeAgent">
    & Partial<Pick<LocalCloneRuntime, "onMainSessionTeardown">>,
  agentId: string,
  reason: CloneLifecycleTeardownReason,
): Promise<void> {
  if (reason === "removed") {
    await runtime.wipeAgent(agentId);
    return;
  }
  runtime.onMainSessionTeardown?.(agentId, reason);
  if (reason === "stop") await runtime.hibernateAgentClones(agentId, { clearRecovery: true });
  else if (reason === "model_switch") await runtime.hibernateAgentClones(agentId, { skipPinned: true });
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

  const resolveParentState = (agentId: string) => {
    const botMeta = deps.getBot(agentId);
    const runnerKey = deps.getEnrolledKey(agentId);
    const manager = deps.getManager();
    const hasLiveMain = hasLiveOrStartingSession(manager, agentId);
    const managerRuntimeConfig = pickManagerRuntimeConfig(manager, agentId, botMeta, hasLiveMain);
    const fallbackBackend = hasLiveMain ? manager?.agentBackendId(agentId) : null;
    const activeBackend = managerRuntimeConfig?.runtime ?? fallbackBackend ?? botMeta?.runtime;
    return { botMeta, runnerKey, manager, hasLiveMain, managerRuntimeConfig, fallbackBackend, activeBackend };
  };

  const runtime = new LocalCloneRuntime({
    stateDir,
    broker: deps.broker,
    getSupervisor: deps.getManager,
    ...(deps.machineService ? { machineService: deps.machineService } : {}),
    ...(deps.idleTimeoutMs !== undefined ? { idleTimeoutMs: deps.idleTimeoutMs } : {}),
    ...(deps.inactivityDeleteMs !== undefined ? { inactivityDeleteMs: deps.inactivityDeleteMs } : {}),
    ...(deps.maxLifetimeMs !== undefined ? { maxLifetimeMs: deps.maxLifetimeMs } : {}),
    ...(deps.softDeleteTtlMs !== undefined ? { softDeleteTtlMs: deps.softDeleteTtlMs } : {}),
    softDeleteGcIntervalMs: deps.softDeleteGcIntervalMs ?? DEFAULT_SOFT_DELETE_GC_INTERVAL_MS,
    resolveMainAgent: (agentId) => {
      const { botMeta, runnerKey, manager, hasLiveMain, managerRuntimeConfig, fallbackBackend, activeBackend } =
        resolveParentState(agentId);
      if (!botMeta || !runnerKey) return null;
      const agentState = hasLiveMain ? manager?.snapshot().agents[agentId] : undefined;
      const working = agentState ? isActivelyWorking(agentState) : false;
      const idle =
        Boolean(agentState) && !agentState!.resetting && agentState!.status === "running" && !working;
      const activeModel =
        (hasLiveMain ? manager?.agentCurrentModel(agentId) : null)
        ?? runtimeModelName(managerRuntimeConfig ?? undefined)
        ?? botMeta.modelName
        ?? null;
      const runtimeConfig = managerRuntimeConfig
        ?? (botMeta.runtime
          ? buildBotRuntimeConfig({ ...botMeta, runtime: botMeta.runtime })
          : fallbackBackend
            ? makeRuntimeConfig({ runtime: fallbackBackend, model: resolveModelConfig(activeModel) })
            : undefined);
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
        ...(hasCustomEndpointProvider(runtimeConfig) ? { hasCustomEndpoint: true } : {}),
        ...(runtimeConfig?.envVars ? { envVars: runtimeConfig.envVars } : {}),
        ...(runtimeConfig ? { runtimeConfig } : {}),
        ...(!hasLiveMain && !botMeta.runtime ? { runtimeHydrationPending: true } : {}),
        model: activeModel,
        hostConfig: buildBotHostConfig(botMeta),
        agentCliPath: typeof deps.agentCliPath === "function" ? deps.agentCliPath() : deps.agentCliPath,
        onAgentCliPathHealed: deps.onAgentCliPathHealed,
      };
    },
    ...(deps.isStopping ? { isStopping: deps.isStopping } : {}),
    ...(deps.ensureBotRuntime
      ? {
          ensureMainRuntime: async (agentId: string) => {
            try {
              await deps.ensureBotRuntime!(agentId);
            } catch (err) {
              if (!deps.getManager()?.agentRuntimeConfig(agentId)) throw err;
            }
            if (deps.isStopping?.()) throw new Error(`daemon stopping while opening local clone for ${agentId}`);
            const { runnerKey, activeBackend } = resolveParentState(agentId);
            if (!activeBackend || !runnerKey) throw new Error(`runtime unavailable for local clone (${agentId})`);
          },
        }
      : {}),
    openSession: async ({
      agentId,
      clone,
      voucher,
      workingDirectory,
      standingPrompt,
      runtimeConfig,
      resumeSessionId,
      resolveAccountEnv: pinnedResolveAccountEnv,
      prepareDeliveryBatch,
      agentCliPath, onAgentCliPathHealed,
    }) => {
      const { botMeta, runnerKey, activeBackend: parentBackend } = resolveParentState(agentId);
      if (!runtimeConfig || !runnerKey || (!parentBackend && !clone.override)) {
        throw new Error(`runtime unavailable for local clone ${clone.handle}`);
      }
      if (deps.machineService) {
        assertBackendAvailable(deps.machineService, runtimeConfig.runtime, {
          allowRetired: !clone.override || clone.override.backendId === parentBackend,
        });
      }
      const resolveAccountEnv = pinnedResolveAccountEnv ?? deps.resolveAccountEnv;
      return deps.daemonSessionFactory({
        agentId,
        runtimeConfig,
        ...(prepareDeliveryBatch ? { prepareDeliveryBatch } : {}),
        ctx: {
          agentId, launchId: voucher.launchId, workingDirectory, standingPrompt, prompt: "",
          agentCliPath, onAgentCliPathHealed,
          ...(resolveAccountEnv ? { resolveAccountEnv } : {}),
          credentialProxy: {
            broker: deps.broker, proxyUrl: proxyUrlRef, runnerKey,
            capabilities: voucher.capabilities, preMintedVoucher: voucher,
          },
          config: {
            ...buildBotHostConfig(botMeta, `@${clone.handle}`),
            runtimeConfig,
            ...(resumeSessionId ? { sessionId: resumeSessionId } : {}),
          },
        } satisfies HostLaunchContext,
      });
    },
    deliverToMain: (agentId, message) => deliverLocalPromptToMain(agentId, message),
    onClonesChanged: deps.onClonesChanged,
    onMemoryTokenTelemetry: deps.onCloneMemoryTokenTelemetry,
    onOpTelemetry: deps.onOpTelemetry,
    ...(deps.activeAccountIdFor ? { activeAccountIdFor: deps.activeAccountIdFor } : {}),
    ...(deps.resolveAccountEnv
      ? {
          resolveAccountEnv: deps.resolveAccountEnv,
          activeSessionScopeFor: (backendId, options) => deps.resolveAccountEnv!(backendId, options).sessionScope,
        }
      : {}),
    ...(deps.sessionSupportsBatchPreparation !== undefined
      ? { sessionSupportsBatchPreparation: deps.sessionSupportsBatchPreparation }
      : {}),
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
