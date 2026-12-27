import { randomUUID } from "node:crypto";
import type { RuntimeSettingsUpdateResult } from "@alook/agent-driver";
import type { AgentState } from "./manager-policy.js";
import type { ManagerRuntimeHost } from "./manager-context.js";
import {
  SESSION_STOP_GRACE_MS,
  type DaemonAgentSession,
  type ManagedSessionLifecycle,
  type RuntimeConfigUpdateResult,
} from "./manager-trace-types.js";
import { sanitizeRemoteRuntimeConfig, type RuntimeConfig } from "../runtime-config.js";

export function canConvergeRuntimeConfigNow(agent: AgentState | undefined): boolean {
  if (!agent || agent.status !== "running" || agent.resetting) return false;
  return !agent.turnActive
    && agent.sessionActivity?.status !== "running"
    && agent.execution.lease.state !== "active"
    && agent.execution.lease.state !== "suspect_active"
    && agent.pendingAdmissions.length === 0;
}

export async function updateRuntimeConfig(
  host: ManagerRuntimeHost,
  agentId: string,
  rawConfig: RuntimeConfig,
): Promise<RuntimeConfigUpdateResult> {
  if (host.shuttingDown) throw new Error("Agent manager is shutting down");
  const config = sanitizeRemoteRuntimeConfig(rawConfig);
  const accepted = acceptRuntimeConfig(host, agentId, config);
  if (accepted === "stale" || accepted === "idempotent") return accepted;
  const session = host.sessions.get(agentId);
  if (!session) {
    if (host.activeSpawnState.has(agentId)) return "deferred";
    host.pendingRuntimeConfigUpdates.delete(agentId);
    return "saved_for_start";
  }
  const agent = host.state.agents[agentId];
  if (!canConvergeRuntimeConfigNow(agent)) return "deferred";
  return host.convergeRuntimeConfig(agentId);
}

export function acceptRuntimeConfig(
  host: ManagerRuntimeHost,
  agentId: string,
  config: RuntimeConfig,
): "accepted" | "stale" | "idempotent" {
  const desired = host.runtimeConfigs.get(agentId);
  const revision = config.runtimeConfigRevision ?? 0;
  const desiredRevision = desired?.runtimeConfigRevision ?? 0;
  if (desired && revision < desiredRevision) return "stale";
  if (desired && revision === desiredRevision) {
    if (runtimeConfigTuple(desired) !== runtimeConfigTuple(config)) {
      throw new Error(`Conflicting runtime config for ${agentId} at revision ${revision}`);
    }
    host.runtimeConfigs.set(agentId, config);
    return "idempotent";
  }
  host.runtimeConfigs.set(agentId, config);
  host.pendingRuntimeConfigUpdates.set(agentId, config);
  return "accepted";
}

function runtimeConfigTuple(config: RuntimeConfig): string {
  return JSON.stringify({
    version: config.version,
    runtime: config.runtime,
    model: config.model,
    mode: config.mode,
    reasoningEffort: config.reasoningEffort ?? null,
    provider: config.provider ?? null,
    command: config.command ?? null,
    disallowedTools: config.disallowedTools ?? null,
    envVars: config.envVars ?? null,
  });
}

function runtimeLaunchTuple(config: RuntimeConfig): string {
  return JSON.stringify({
    version: config.version,
    runtime: config.runtime,
    model: config.model,
    mode: config.mode,
    provider: config.provider ?? null,
    command: config.command ?? null,
    disallowedTools: config.disallowedTools ?? null,
    envVars: config.envVars ?? null,
  });
}

export async function convergeRuntimeConfig(
  host: ManagerRuntimeHost,
  agentId: string,
  restartOnFailure = true,
): Promise<RuntimeConfigUpdateResult> {
  if (host.runtimeConfigApplyRunning.has(agentId)) return "deferred";
  const session = host.sessions.get(agentId);
  if (!session) return "saved_for_start";
  host.runtimeConfigApplyRunning.add(agentId);
  try {
    while (!host.shuttingDown && host.sessions.get(agentId) === session) {
      if (host.pendingAccountRollover.has(agentId)) {
        if (restartOnFailure) {
          host.pendingAccountRollover.delete(agentId);
          await host.restartForRuntimeConfig(agentId, session, { forgetSession: true });
        }
        return "saved_for_start";
      }
      const desired = host.pendingRuntimeConfigUpdates.get(agentId) ?? host.runtimeConfigs.get(agentId);
      if (!desired) return "idempotent";
      const desiredRevision = desired.runtimeConfigRevision ?? 0;
      const applied = host.appliedRuntimeConfigs.get(agentId);
      const appliedRevision = applied?.runtimeConfigRevision ?? -1;
      if (applied && desiredRevision <= appliedRevision) {
        host.pendingRuntimeConfigUpdates.delete(agentId);
        return desiredRevision === appliedRevision ? "idempotent" : "stale";
      }
      const canApplyNatively = applied
        && runtimeLaunchTuple(applied) === runtimeLaunchTuple(desired)
        && typeof session.updateSettings === "function";
      const restartIfAllowed = async () => {
        if (!restartOnFailure) return;
        const forgetSession = host.pendingAccountRollover.delete(agentId);
        await host.restartForRuntimeConfig(
          agentId,
          session,
          forgetSession ? { forgetSession: true } : undefined,
        );
      };
      let result: RuntimeSettingsUpdateResult = { status: "unsupported" };
      if (canApplyNatively) {
        try {
          result = await session.updateSettings!({
            reasoningEffort: desired.reasoningEffort ?? null,
          });
          if (host.shuttingDown || host.sessions.get(agentId) !== session || host.state.agents[agentId]?.resetting) {
            return "saved_for_start";
          }
        } catch (error) {
          if (host.shuttingDown || host.sessions.get(agentId) !== session || host.state.agents[agentId]?.resetting) {
            return "saved_for_start";
          }
          host.log.warn("runtime config live apply threw; restarting at safe boundary", {
            agentId,
            revision: desiredRevision,
            error: String(error),
          });
          await restartIfAllowed();
          return "saved_for_start";
        }
      }
      if (result.status !== "applied" && result.status !== "acknowledged") {
        host.log.warn("runtime config live apply unavailable; restarting at safe boundary", {
          agentId,
          revision: desiredRevision,
          status: result.status,
          code: result.error?.code,
        });
        await restartIfAllowed();
        return "saved_for_start";
      }
      host.appliedRuntimeConfigs.set(agentId, desired);
      if ((host.pendingRuntimeConfigUpdates.get(agentId)?.runtimeConfigRevision ?? -1) === desiredRevision) {
        host.pendingRuntimeConfigUpdates.delete(agentId);
      }
      if (host.pendingAccountRollover.has(agentId)) continue;
      const latestRevision = host.runtimeConfigs.get(agentId)?.runtimeConfigRevision ?? 0;
      if (latestRevision <= desiredRevision) {
        host.dispatch({ type: "runtime_config_applied", agentId });
        return result.status;
      }
    }
    return "saved_for_start";
  } finally {
    host.runtimeConfigApplyRunning.delete(agentId);
  }
}

export function isSessionAccountMismatch(
  recordedAccountId: string | null | undefined,
  activeAccountId: string | null,
): boolean {
  return recordedAccountId !== undefined
    ? recordedAccountId !== activeAccountId
    : activeAccountId !== null;
}

export function forgetAgentSessionForRollover(host: ManagerRuntimeHost, agentId: string): void {
  if (host.forgetSession(agentId, "reset_session")) return;
  if (host.state.agents[agentId] || host.resumeSessions.has(agentId) || host.liveSessions.has(agentId)) {
    host.log.warn("account rollover failed to persist resume barrier; clearing in-memory session state", {
      agentId,
    });
  }
  host.resumeSessions.delete(agentId);
  host.liveSessions.delete(agentId);
  host.opts.timeline?.fenceSession(agentId);
  host.dispatch({ type: "reset_session", agentId });
}

export function consumePendingAccountRollover(host: ManagerRuntimeHost, agentId: string): void {
  if (!host.pendingAccountRollover.delete(agentId)) return;
  forgetAgentSessionForRollover(host, agentId);
  host.opts.onSessionBoundaryReset?.(agentId, { preservePending: true, sessionForgotten: true });
}

export async function restartForRuntimeConfig(
  host: ManagerRuntimeHost,
  agentId: string,
  session: DaemonAgentSession,
  options?: { forgetSession?: boolean },
): Promise<void> {
  if (host.sessions.get(agentId) !== session) return;
  host.markResetting(agentId);
  if (options?.forgetSession) {
    const owner = host.activeSpawnState.get(agentId);
    if (owner) owner.discardEvents = true;
    forgetAgentSessionForRollover(host, agentId);
  } else {
    host.opts.timeline?.fenceSession(agentId);
  }
  host.opts.onSessionBoundaryReset?.(agentId, {
    preservePending: true,
    ...(options?.forgetSession ? { sessionForgotten: true } : {}),
  });
  await Promise.resolve(host.opts.onAgentTeardown?.(agentId, "runtime_config")).catch(() => {});
  await host.stop(agentId, { expectedSession: session, skipTeardown: true });
}

export async function resetSession(
  host: ManagerRuntimeHost,
  agentId: string,
  opts: {
    runtimeConfig: RuntimeConfig;
    launchId: string;
    rewakePrompt?: string;
    barrierType?: "reset_session" | "nap";
    onResetPersisted?: () => void;
  },
): Promise<void> {
  await restartAgent(host, agentId, {
    runtimeConfig: opts.runtimeConfig,
    launchId: opts.launchId,
    rewakePrompt: opts.rewakePrompt,
    forgetSession: true,
    onResetPersisted: opts.onResetPersisted,
    barrierType: opts.barrierType ?? "reset_session",
    abortCause: opts.barrierType === "nap" ? "nap" : "reset",
    opName: "reset",
  });
}

export function prepareLocalReset(
  host: ManagerRuntimeHost,
  agentId: string,
  launchId: string,
  onResetPersisted?: () => void,
): () => Promise<void> {
  const owner = host.activeSpawnState.get(agentId);
  if (!owner || !host.runtimeConfigs.has(agentId) || owner.launchIdSnapshot !== launchId || owner.superseded || host.shuttingDown) {
    throw new Error("commit: the calling session is no longer current");
  }
  return async () => {
    if (host.activeSpawnState.get(agentId) !== owner || owner.launchIdSnapshot !== launchId || owner.superseded || host.shuttingDown) {
      throw new Error("commit: the calling session was replaced; reset skipped");
    }
    const runtimeConfig = host.runtimeConfigs.get(agentId);
    if (!runtimeConfig) throw new Error("commit: runtime is no longer available");
    await host.resetSession(agentId, { runtimeConfig, launchId: randomUUID(), ...(onResetPersisted ? { onResetPersisted } : {}) });
  };
}

async function restartAgent(
  host: ManagerRuntimeHost,
  agentId: string,
  opts: {
    runtimeConfig: RuntimeConfig;
    launchId: string;
    rewakePrompt?: string;
    forgetSession: boolean;
    onResetPersisted?: () => void;
    barrierType?: "reset_session" | "nap";
    abortCause: "reset" | "nap" | "model_switch";
    opName: string;
  },
): Promise<void> {
  if (host.shuttingDown) throw new Error("Agent manager is shutting down");
  if (opts.forgetSession && !host.forgetSession(agentId, opts.barrierType ?? "reset_session")) {
    host.log.error("resume control transition failed; reset aborted", { agentId, barrierType: opts.barrierType });
    host.emitErrorAudit(agentId, "reset", "resume_control_update_failed", "Reset aborted because resume control could not be persisted");
    throw new Error("Reset aborted because resume control could not be persisted");
  }
  if (opts.forgetSession) opts.onResetPersisted?.();
  if (host.opts.onAgentTeardown) {
    await Promise.resolve(host.opts.onAgentTeardown(agentId, opts.abortCause)).catch(() => {});
  }
  host.opts.onSessionBoundaryReset?.(agentId, {
    preservePending: !opts.forgetSession || opts.rewakePrompt === undefined,
    ...(opts.forgetSession ? { sessionForgotten: true } : {}),
  });
  host.register(agentId, {
    runtimeConfig: opts.runtimeConfig,
    launchId: opts.launchId,
    applyRuntimeConfig: false,
  });
  if (!opts.forgetSession) host.opts.timeline?.fenceSession(agentId);
  host.abortCurrentTurn(agentId, opts.abortCause);
  host.markResetting(agentId);
  const previousOwner = host.activeSpawnState.get(agentId);
  if (opts.forgetSession && previousOwner) previousOwner.discardEvents = true;
  const status = host.state.agents[agentId]?.status;
  if (status === "idle") {
    if (opts.rewakePrompt === undefined) {
      host.dispatch({ type: "exit", agentId });
      return;
    }
    try {
      host.deliver(agentId, {
        id: `${opts.launchId}:${opts.abortCause}:rewake`,
        text: opts.rewakePrompt,
      });
    } catch (err) {
      host.log.error(`agent ${opts.opName} idle-branch spawn threw synchronously`, {
        agentId,
        err: err instanceof Error ? err.message : String(err),
      });
      host.dispatch({ type: "exit", agentId });
      throw err;
    }
    return;
  }
  if (opts.rewakePrompt !== undefined) {
    host.enqueueRewake(agentId, {
      id: `${opts.launchId}:${opts.abortCause}:rewake`,
      text: opts.rewakePrompt,
    });
  }
  const previousSession = previousOwner?.session ?? host.sessions.get(agentId);
  const previousLifecycle = previousSession ? host.sessionLifecycles.get(previousSession) : undefined;
  await host.stop(agentId);
  if (opts.rewakePrompt === undefined && previousSession) {
    await (previousLifecycle?.done ?? previousSession.closed).catch(() => {});
  }
}

export async function switchModel(
  host: ManagerRuntimeHost,
  agentId: string,
  opts: { runtimeConfig: RuntimeConfig; launchId: string; rewakePrompt: string },
): Promise<void> {
  await restartAgent(host, agentId, {
    runtimeConfig: opts.runtimeConfig,
    launchId: opts.launchId,
    rewakePrompt: opts.rewakePrompt,
    forgetSession: false,
    abortCause: "model_switch",
    opName: "model switch",
  });
}

export async function stopAgent(
  host: ManagerRuntimeHost,
  agentId: string,
  opts?: {
    awaitPendingSpawn?: boolean;
    throwOnStopFailure?: boolean;
    expectedSession?: DaemonAgentSession;
    skipTeardown?: boolean;
  },
): Promise<void> {
  if (opts?.expectedSession && host.sessions.get(agentId) !== opts.expectedSession) return;
  if (!opts?.skipTeardown && host.opts.onAgentTeardown) {
    await Promise.resolve(host.opts.onAgentTeardown(agentId, "stop")).catch(() => {});
  }
  if (opts?.expectedSession && host.sessions.get(agentId) !== opts.expectedSession) return;
  const session = host.sessions.get(agentId);
  const owner = host.activeSpawnState.get(agentId);
  if (!session) {
    if (owner && !owner.session && !owner.torndown) {
      owner.superseded = true;
      owner.torndown = true;
      owner.terminationSemantics = "owner_request";
      const strippedInboxUnread = (host.state.agents[agentId]?.inbox ?? [])
        .filter((m) => m.includeWakeFooter && m.unreadLaunchId)
        .map((m) => m.unreadLaunchId!);
      host.activeSpawnState.delete(agentId);
      consumePendingAccountRollover(host, agentId);
      try {
        host.dispatch({ type: "exit", agentId, terminationSemantics: "owner_request", stripInboxUnread: true }, owner);
      } finally {
        for (const launchId of strippedInboxUnread) host.notifyUnreadDropped(agentId, launchId, true);
      }
      if (opts?.awaitPendingSpawn && owner.pendingFactory) await owner.pendingFactory;
    }
    return;
  }
  if (owner) owner.terminationSemantics = "owner_request";
  host.abortCurrentTurn(agentId, "requested_stop");
  const receipt = await session.stop({ reason: "owner_request", forceAfterMs: SESSION_STOP_GRACE_MS });
  if (opts?.throwOnStopFailure && receipt?.status === "failed") {
    throw new Error("Agent session stop failed", { cause: receipt.error });
  }
  if (host.sessions.get(agentId) === session) host.sessions.delete(agentId);
}

export async function interruptAgent(host: ManagerRuntimeHost, agentId: string): Promise<void> {
  const session = host.sessions.get(agentId);
  if (!session) return;
  const result = await session.interrupt({ requestId: randomUUID(), reason: "owner_request" });
  if (result.status !== "accepted") return;
  host.log.info("agent turn interrupt accepted", {
    agentId,
    sessionInstanceId: session.sessionInstanceId,
    turnId: result.turnId,
  });
  try {
    host.opts.onBotAuditEvent?.(
      agentId,
      { kind: "turn_interrupt", payload: { status: "accepted" } },
      {
        sessionId: host.liveSessions.get(agentId) ?? null,
        launchId: host.launchIds.get(agentId) ?? null,
      },
    );
  } catch (err) {
    host.log.debug("audit emit failed (turn interrupt)", { agentId, err: String(err) });
  }
}

export function runStopAllAgents(host: ManagerRuntimeHost): Promise<void> {
  return Promise.resolve().then(async () => {
    const failures: unknown[] = [];
    for (const agentId of host.activeSpawnState.keys()) {
      try { host.abortCurrentTurn(agentId, "shutdown"); } catch (error) { failures.push(error); }
    }
    for (const lifecycle of host.sessionLifecycles.values()) void host.stopManagedSession(lifecycle);
    // The synchronous business fence makes this factory set stable. Late
    // results attach a consumer and stop, without ever starting a prompt.
    const factories = await Promise.allSettled([...host.sessionFactories]);
    const lifecycles = [...host.sessionLifecycles.values()];
    const completed = await Promise.allSettled(lifecycles.flatMap((lifecycle) => [
      host.stopManagedSession(lifecycle),
      lifecycle.done,
    ]));
    host.sessions.clear();
    host.sessionLifecycles.clear();
    failures.push(...[...factories, ...completed]
      .filter((result): result is PromiseRejectedResult => result.status === "rejected")
      .map((result) => result.reason));
    if (failures.length) throw new AggregateError(failures, "Agent shutdown did not complete cleanly");
  });
}

export function stopManagedSession(lifecycle: ManagedSessionLifecycle): Promise<void> {
  if (!lifecycle.stopping) {
    lifecycle.stopping = Promise.resolve().then(async () => {
      const receipt = await lifecycle.session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
      if (receipt.status === "failed") throw new Error("Agent session stop failed", { cause: receipt.error });
    });
    void lifecycle.stopping.catch(() => {});
  }
  return lifecycle.stopping;
}
