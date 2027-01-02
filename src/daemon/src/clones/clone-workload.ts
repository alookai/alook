import { randomUUID } from "node:crypto";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics";
import { isPoolRateLimitError } from "../accounts/account-autoswitch.js";
import { AgentProcessManager } from "../manager/manager-runtime.js";
import type {
  PreparedUnreadDelivery, UnreadDeliveryContext, WorkloadLiveSnapshot, WorkloadSpec,
} from "../manager/manager-trace-types.js";
import { formatLocalUnreadPrompt } from "../manager/unread-delivery.js";
import { buildCloneMemoryTokenReminderPrompt, TokenMilestoneCounter } from "../memory/size-reminder.js";
import type { RuntimeConfig } from "../runtime-config.js";
import { buildCloneSystemPrompt } from "./prompt.js";
import type { LocalCloneRuntimeOptions } from "./runtime.js";
import {
  armCloneGcTimer,
  clearGcTimerInHost,
  clearRewakeTimerInHost,
  cloneEntryKey,
  cloneWorkloadId,
  computeCloneRuntimeConfig,
  ensureMainRuntimeInHost,
  scheduleCloneRewakeInHost,
  type CloneLifecycleHost,
  type WorkloadConfigMeta,
} from "./runtime-lifecycle.js";
import { LocalClonesError, type LocalCloneRecord } from "./store.js";
import {
  cleanupCloneWorkspace,
  cloneWorkspaceDir,
  prefixCloneUsageIdentity,
  prepareCloneWorkspace,
} from "./workspace.js";

const RATE_LIMIT_PROMPT =
  "[System Recovery] Account switched after a rate-limit error. Check your prior work and continue your task.";
const HIBERNATION_CONTINUATION_PROMPT =
  "[System Recovery] Session restarted after a parent lifecycle or configuration change. "
  + "Check your prior work and continue your task.";
const DEFAULT_STUCK_TURN_MS = 60 * 60_000;
const fmtDuration = (ms: number): string =>
  ms % 3_600_000 === 0 ? `${ms / 3_600_000}h`
    : ms % 60_000 === 0 ? `${ms / 60_000}m` : ms % 1_000 === 0 ? `${ms / 1_000}s` : `${ms}ms`;

export function createOwnedCloneSupervisor(opts: LocalCloneRuntimeOptions, idleTimeoutMs: number): AgentProcessManager {
  const tickMs = opts.stuckTurnTimeoutMs && opts.stuckTurnTimeoutMs > 0
    ? Math.min(25, Math.max(5, Math.floor(opts.stuckTurnTimeoutMs / 4)))
    : idleTimeoutMs > 0 && idleTimeoutMs < 5_000 ? Math.max(5, Math.floor(idleTimeoutMs / 4)) : 1_000;
  return new AgentProcessManager({
    driverFor: (_id, cfg) => ({ id: (cfg?.runtime ?? "codex-cli") as BuiltinBackendId }),
    baseContextFor: () => {
      throw new Error("LocalCloneRuntime internal supervisor only runs clone workloads");
    },
    idleTimeoutMs, idleResetTimeoutMs: 0, tickIntervalMs: tickMs,
    ...(opts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: opts.handshakeTimeoutMs } : {}),
    ...(opts.accountRolloverGraceMs !== undefined ? { accountRolloverGraceMs: opts.accountRolloverGraceMs } : {}),
    activeAccountIdFor: opts.activeAccountIdFor, activeSessionScopeFor: opts.activeSessionScopeFor,
    onRuntimeSpawnFailed: opts.onRuntimeSpawnFailed, onRuntimeSessionEstablished: opts.onRuntimeSessionEstablished,
    onRuntimeError: opts.onRuntimeError, onOpTelemetry: opts.onOpTelemetry,
    onTokenUsage: (i) => {
      if (i.cloneHandle) opts.onCloneTokenUsage?.({ ...i, cloneHandle: i.cloneHandle });
    },
    onProviderQuota: (i) => {
      if (i.cloneHandle) opts.onCloneProviderQuota?.({ ...i, cloneHandle: i.cloneHandle });
    },
    onTurnEnded: (i) => {
      if (!i.cloneHandle) return;
      opts.onCloneTurnEnded?.({
        agentId: i.agentId, cloneHandle: i.cloneHandle, backendId: i.backendId ?? null,
        endReason: i.endReason, ...(i.errorCode ? { errorCode: i.errorCode } : {}), durationMs: i.durationMs ?? 0,
      });
    },
    sessionSupportsBatchPreparation: opts.sessionSupportsBatchPreparation ?? false, stampWakePromptTime: false,
  });
}

function prepareCloneUnreadDelivery(
  host: CloneLifecycleHost, agentId: string, handle: string, wid: string, key: string, context?: UnreadDeliveryContext,
): PreparedUnreadDelivery {
  const isSteer = context?.delivery === "steer";
  if (isSteer && host.supervisor().workloadSnapshot(wid)?.pendingResumeHandshake) {
    host.deferredPreHandshakeSteers.add(wid);
    return { kind: "skip" };
  }
  if (isSteer && host.inFlightSteerBatches.has(wid)) {
    host.pendingCoalescedSteers.add(wid);
    return { kind: "skip" };
  }
  const pulled = host.store.issueUnreadBatch(agentId, handle, { isMain: false, max: 20, autoAck: !isSteer });
  const recovery = host.rateLimitRecovery.get(key);
  const hasRecovery = !isSteer && recovery?.phase === "pending_prompt";
  const hasHibContinuation = !isSteer && host.hibernationContinuation.has(key);
  const counter = host.tokenCounters.get(key);
  const milestone = !isSteer ? (counter?.peek() ?? null) : null;
  if (!pulled.messages.length && !hasRecovery && !hasHibContinuation) return { kind: "skip" };
  if (isSteer) host.inFlightSteerBatches.add(wid);
  const body = pulled.messages.length > 0
    ? formatLocalUnreadPrompt(pulled.messages, pulled.hasMore, pulled.ackBeaconId)
    : hasRecovery
      ? RATE_LIMIT_PROMPT
      : HIBERNATION_CONTINUATION_PROMPT;
  const reminder = milestone !== null ? buildCloneMemoryTokenReminderPrompt(milestone) : "";
  const wakeAlive = () => {
    if (!host.isClosing() && host.store.getClone(agentId, handle)) {
      queueMicrotask(() => host.wakeClone(agentId, handle));
    }
  };
  const onFail = (retryable: boolean) => {
    if (isSteer) host.inFlightSteerBatches.delete(wid);
    if (pulled.messages.length > 0) pulled.revertDelivery();
    if (counter && milestone !== null) counter.revert(milestone);
    if ((retryable && !host.supervisor().workloadSnapshot(wid)?.working) || host.pendingCoalescedSteers.delete(wid)) {
      wakeAlive();
    }
  };
  return {
    kind: "deliver", text: reminder ? `${reminder}\n\n${body}` : body, includeWakeFooter: false,
    onAccepted: () => {
      host.failedTurnWorkloads.delete(wid);
      if (isSteer) host.inFlightSteerBatches.delete(wid);
      if (pulled.messages.length > 0) {
        pulled.commitDelivery();
        host.rateLimitRecovery.delete(key);
        host.hibernationContinuation.delete(key);
      } else if (hasRecovery && recovery) {
        recovery.phase = "attempted";
      } else if (hasHibContinuation) {
        host.hibernationContinuation.delete(key);
      }
      if (counter && milestone !== null) {
        counter.commit(milestone);
        try {
          host.opts.onMemoryTokenTelemetry?.({
            surface: "clone", target: "prepend", outcome: "ok",
            value: Math.min(Math.max(1, Math.round(milestone / 1_000)), ANALYTICS_PUBLIC_MAX_VALUE),
          });
        } catch {}
      }
      if (host.pendingCoalescedSteers.delete(wid)) wakeAlive();
    },
    onReturned: onFail, onRejected: onFail,
  };
}

function buildCloneWorkloadSpec(
  host: CloneLifecycleHost, agentId: string, record: LocalCloneRecord,
  wid: string, key: string, runtimeConfig: RuntimeConfig,
): WorkloadSpec {
  const effectiveBackend = runtimeConfig.runtime as BuiltinBackendId;
  const rawStuck = host.opts.stuckTurnTimeoutMs ?? DEFAULT_STUCK_TURN_MS;
  const stuckBudget = rawStuck <= 0 ? Number.POSITIVE_INFINITY : rawStuck;
  const handle = record.handle;
  const emitAct = (working: boolean, backendId: BuiltinBackendId | null, model: string | null) =>
    host.opts.onCloneActivityChange?.({
      agentId, cloneHandle: handle, cloneKey: `clone:${agentId}:${handle}`,
      ...(backendId ? { backendId } : {}), ...(model !== null ? { model } : {}),
    }, working);
  const notifyMain = (notice: string) => {
    const main = host.resolveMainAgent(agentId);
    if (main) void host.postCloneNoticeAndWake(agentId, handle, main.handle, notice);
  };
  const requireLive = () => {
    const liveMain = host.resolveMainAgent(agentId);
    if (!liveMain) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
    return { liveMain, latest: host.store.getClone(agentId, handle) ?? record };
  };
  const clearSteerAndSync = () => {
    host.deferredPreHandshakeSteers.delete(wid);
    host.inFlightSteerBatches.delete(wid);
    host.failedTurnWorkloads.delete(wid);
    host.syncOwnedTickTimer();
  };
  const resetTokens = () => {
    host.tokenCounters.delete(key);
  };
  const wakeIfAlive = () => {
    if (!host.isClosing() && host.store.getClone(agentId, handle)) host.wakeClone(agentId, handle);
  };
  return {
    kind: "clone", workloadId: wid, ownerAgentId: agentId, cloneHandle: handle,
    formatUsageIdentity: (id) => prefixCloneUsageIdentity(handle, id),
    idleTimeoutMs: host.idleTimeoutMs, dailyMemoryReset: false,
    turnSilenceOverride: {
      nativeIdleTimeoutMs: stuckBudget, daemonGraceMs: 0, recoveryGraceMs: 0,
      maxRecoveryExtensions: 0, normalBudgetMs: stuckBudget,
    },
    sessionSupportsBatchPreparation: host.opts.sessionSupportsBatchPreparation ?? false,
    driverFor: (cfg) => ({ id: (cfg?.runtime ?? effectiveBackend) as BuiltinBackendId }),
    resolveResumeSession: (provider) => {
      const latest = host.store.getClone(agentId, handle);
      if (!latest?.externalSessionId || (provider && latest.backendId && latest.backendId !== provider)) {
        return { sessionId: null };
      }
      return {
        sessionId: latest.externalSessionId, accountId: latest.accountId ?? null,
        ...(latest.sessionScope !== undefined ? { sessionScope: latest.sessionScope } : {}),
      };
    },
    clearResumeSession: () => {
      host.store.setCloneExternalSessionId(agentId, handle, null);
      resetTokens();
    },
    hasPendingUnread: () => host.store.hasUndeliveredForClone(agentId, handle) || host.hibernationContinuation.has(key),
    baseContextFor: () => {
      const { liveMain, latest } = requireLive();
      const dm = latest.ownerDmChannelId ? { channelId: latest.ownerDmChannelId, ref: latest.ownerDmRef } : undefined;
      const workingDirectory = prepareCloneWorkspace(
        host.workspaceRootDir, agentId, latest.handle, liveMain.workingDirectory,
      );
      const voucher = host.broker.mintClone(
        agentId, latest.handle, liveMain.runnerKey ?? "", liveMain.capabilities, dm,
      );
      const config = { ...liveMain.hostConfig, agentHandle: `@${latest.handle}` };
      return {
        agentId, launchId: voucher.launchId, workingDirectory, config,
        standingPrompt: buildCloneSystemPrompt({
          cloneHandle: latest.handle, parentHandle: liveMain.handle, purpose: latest.purpose,
          ...(latest.ownerDmRef ? { ownerDmRef: latest.ownerDmRef } : {}), hostConfig: config,
        }),
        ...(host.opts.resolveAccountEnv ? { resolveAccountEnv: host.opts.resolveAccountEnv } : {}),
        agentCliPath: liveMain.agentCliPath, onAgentCliPathHealed: liveMain.onAgentCliPathHealed,
        credentialProxy: {
          broker: host.broker, proxyUrl: "", runnerKey: liveMain.runnerKey ?? "",
          capabilities: voucher.capabilities, preMintedVoucher: voucher,
        },
      };
    },
    sessionFactory: async ({ ctx, runtimeConfig: sessionRuntimeConfig, prepareDeliveryBatch }) => {
      const { liveMain, latest } = requireLive();
      const voucher = ctx.credentialProxy?.preMintedVoucher;
      if (!voucher) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
      return host.opts.openSession({
        agentId, clone: latest, voucher, parentHandle: liveMain.handle,
        workingDirectory: ctx.workingDirectory, standingPrompt: ctx.standingPrompt,
        runtimeConfig: sessionRuntimeConfig,
        ...(ctx.config.sessionId ? { resumeSessionId: ctx.config.sessionId } : {}),
        ...(ctx.resolveAccountEnv ? { resolveAccountEnv: ctx.resolveAccountEnv } : {}),
        agentCliPath: ctx.agentCliPath, onAgentCliPathHealed: ctx.onAgentCliPathHealed,
        ...(prepareDeliveryBatch ? { prepareDeliveryBatch } : {}),
      });
    },
    prepareUnreadDelivery: async (_msg, ctx) => prepareCloneUnreadDelivery(host, agentId, handle, wid, key, ctx),
    callbacks: {
      onActivityChange: (working, info) => {
        if (working) clearGcTimerInHost(host, key);
        host.syncOwnedTickTimer();
        host.store.setCloneStatus(agentId, handle, working ? "working" : "idle");
        emitAct(working, info.backendId, info.model);
        if (!working && !host.isClosing()) armCloneGcTimer(host, agentId, handle);
      },
      onModelObserved: (model) => {
        const snap = host.supervisor().workloadSnapshot(wid);
        if (snap?.live && snap.working) emitAct(true, snap.backendId, model);
      },
      onSessionStarted: ({ sessionId, backendId: bid, accountId, sessionScope }) => {
        const prev = host.store.getClone(agentId, handle)?.externalSessionId;
        if (prev && prev !== sessionId) resetTokens();
        host.store.setCloneExternalSessionId(agentId, handle, sessionId, bid, accountId, sessionScope);
        if (host.deferredPreHandshakeSteers.delete(wid) && host.store.hasUndeliveredForClone(agentId, handle)) {
          wakeIfAlive();
        }
      },
      onTokenMilestone: (usage, identity) => {
        const counter = host.tokenCounters.get(key) ?? new TokenMilestoneCounter();
        host.tokenCounters.set(key, counter);
        counter.observe(usage, identity);
      },
      onTurnFailed: (info) => {
        host.failedTurnWorkloads.add(wid);
        host.store.settleCloudUnread(agentId, handle, "rollback");
        if (info.backendId && !info.hasCustomEndpoint && isPoolRateLimitError(info.backendId, info.code, info.reason)
          && host.rateLimitRecovery.get(key)?.phase !== "attempted") {
          host.rateLimitRecovery.set(key, {
            agentId, handle, backendId: info.backendId,
            hasCustomEndpoint: false, reason: "rate_limit", phase: "pending_switch",
          });
        }
        host.onError?.(agentId, handle, new Error(info.reason));
        if (!info.beforeStart && !host.isClosing()) {
          notifyMain(`Local clone @${handle} hit a mid-turn error (${info.reason}) and is now idle.`);
        }
      },
      onSpawnFailed: (reason, message) => {
        clearSteerAndSync();
        host.store.settleCloudUnread(agentId, handle, "rollback");
        if (host.isClosing()) return;
        queueMicrotask(() => {
          if (host.store.getClone(agentId, handle)) armCloneGcTimer(host, agentId, handle);
        });
        notifyMain(`Local clone @${handle} failed to resume (${message || reason}).`);
      },
      onSessionClosed: (info) => {
        clearSteerAndSync();
        host.store.setCloneStatus(agentId, handle, "idle");
        const current = !host.isClosing() ? host.store.getClone(agentId, handle) : null;
        if (!current) return;
        if (info.stalled || info.commandFailed || (info.abnormal && !info.requested)) {
          host.store.settleCloudUnread(agentId, handle, "rollback");
        }
        if (host.rateLimitRecovery.get(key)?.phase === "pending_switch") {
          armCloneGcTimer(host, agentId, handle);
          return;
        }
        const dur = rawStuck > 0 ? ` after ${fmtDuration(rawStuck)}` : "";
        const notice = info.stalled ? `Local clone @${handle} timed out during a turn${dur} and was stopped.`
          : info.commandFailed ? `Local clone @${handle} failed repeatedly (${info.reason}) and was stopped.`
          : (info.abnormal && !info.requested) ? `Local clone @${handle} exited unexpectedly (${info.reason}).` : null;
        if (!notice) {
          armCloneGcTimer(host, agentId, handle);
        } else if (current.ownerDmChannelId) {
          notifyMain(notice);
          armCloneGcTimer(host, agentId, handle);
        } else {
          void host.terminateCloneWithNotice(agentId, handle, notice);
        }
        const snap = host.supervisor().workloadSnapshot(wid);
        if (
          !notice
          && !host.inFlightPreopens.has(wid)
          && !snap?.live
          && snap?.status !== "starting"
          && (host.rateLimitRecovery.get(key)?.phase === "pending_prompt" || host.pendingCoalescedSteers.delete(wid))
        ) {
          queueMicrotask(wakeIfAlive);
        }
      },
      onIdleSettled: () => {
        const current = host.store.getClone(agentId, handle);
        if (!current || host.expireCloneIfDue(agentId, current)) return;
        const waitingRateLimitSwitch = host.rateLimitRecovery.get(key)?.phase === "pending_switch";
        if (host.failedTurnWorkloads.delete(wid) || waitingRateLimitSwitch) {
          if (host.store.hasUndeliveredForClone(agentId, handle, false) || host.pendingCoalescedSteers.delete(wid)) {
            host.wakeClone(agentId, handle);
          } else {
            armCloneGcTimer(host, agentId, current.handle);
          }
          return;
        }
        host.store.settleCloudUnread(agentId, handle, "confirm");
        if (host.store.hasUndeliveredForClone(agentId, handle) || host.pendingCoalescedSteers.delete(wid)) {
          host.wakeClone(agentId, handle);
        } else {
          armCloneGcTimer(host, agentId, current.handle);
        }
      },
    },
  };
}

function ensureWorkloadRegisteredInHost(host: CloneLifecycleHost, agentId: string, record: LocalCloneRecord): void {
  const main = host.resolveMainAgent(agentId);
  if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
  const wid = cloneWorkloadId(agentId, record.handle);
  const runtimeConfig = computeCloneRuntimeConfig(record, main);
  const baseRevision = runtimeConfig.runtimeConfigRevision ?? 0;
  const configKey = JSON.stringify({ ...runtimeConfig, runtimeConfigRevision: 0 });
  const prev = host.workloadConfigs.get(wid);
  const sup = host.supervisor();
  if (prev && prev.configKey === configKey && sup.workloadSnapshot(wid)?.status !== undefined) return;
  const revision = prev
    ? (prev.configKey === configKey ? prev.revision : Math.max(prev.revision + 1, baseRevision))
    : baseRevision;
  const revConfig: RuntimeConfig = { ...runtimeConfig, runtimeConfigRevision: revision };
  const spec = buildCloneWorkloadSpec(host, agentId, record, wid, cloneEntryKey(agentId, record.handle), revConfig);
  host.workloadConfigs.set(wid, {
    agentId, handle: record.handle, pinned: Boolean(record.override), revision, configKey,
  });
  sup.registerWorkload(spec, { runtimeConfig: revConfig });
}

export function stopCloneWorkloadInHost(
  host: CloneLifecycleHost,
  wid: string,
  opts: { clearAgentConfig?: boolean; throwOnStopFailure?: boolean } = {},
): Promise<void> {
  return host.supervisor().stop(wid, {
    awaitPendingSpawn: true, skipTeardown: true, terminationSemantics: "lifecycle_reset", ...opts,
  });
}

const isCloneBusyForHibernation = (snap: WorkloadLiveSnapshot | null | undefined): boolean =>
  Boolean(snap?.working || snap?.status === "starting");

async function tryDeferWorkingCloneConfig(
  host: CloneLifecycleHost,
  agentId: string,
  wid: string,
  meta: WorkloadConfigMeta,
  startEpoch: number,
  startDeleteEpoch: number,
): Promise<boolean> {
  const key = cloneEntryKey(agentId, meta.handle);
  const resolveNext = () => {
    const main = host.resolveMainAgent(agentId);
    const record = host.store.getClone(agentId, meta.handle);
    if (!main || !record || record.override) return null;
    const runtimeConfig = computeCloneRuntimeConfig(record, main);
    const configKey = JSON.stringify({ ...runtimeConfig, runtimeConfigRevision: 0 });
    return { runtimeConfig, configKey };
  };
  const isStale = () =>
    host.isClosing()
    || (host.clearEpochs.get(agentId) ?? 0) !== startEpoch
    || (host.cloneDeleteEpochs.get(key) ?? 0) !== startDeleteEpoch
    || !host.workloadConfigs.has(wid)
    || !host.store.getClone(agentId, meta.handle);
  const needsUpdate = (
    cur: WorkloadConfigMeta,
    nxt: { runtimeConfig: RuntimeConfig; configKey: string } | null,
  ): boolean =>
    Boolean(nxt && (nxt.configKey !== cur.configKey || (nxt.runtimeConfig.runtimeConfigRevision ?? 0) > cur.revision));
  let current = host.workloadConfigs.get(wid) ?? meta;
  let next = resolveNext();
  if (next && !needsUpdate(current, next)) {
    await Promise.resolve();
    if (isStale()) return false;
    current = host.workloadConfigs.get(wid)!;
    next = resolveNext();
  }
  const sup = host.supervisor();
  for (let pass = 0; pass < 4; pass += 1) {
    if (!next || !needsUpdate(current, next) || !isCloneBusyForHibernation(sup.workloadSnapshot(wid))) {
      return pass > 0;
    }
    const revision = Math.max(current.revision + 1, next.runtimeConfig.runtimeConfigRevision ?? 0);
    const revConfig: RuntimeConfig = { ...next.runtimeConfig, runtimeConfigRevision: revision };
    const res = await sup.updateRuntimeConfig(wid, revConfig).catch(() => null);
    if (isStale()) return false;
    const accepted = res === "deferred" || res === "applied" || res === "acknowledged" || res === "saved_for_start";
    if (!accepted && res !== "stale" && res !== "idempotent") return false;
    const live = host.workloadConfigs.get(wid)!;
    if (accepted && revision >= live.revision) {
      host.workloadConfigs.set(wid, { ...live, revision, configKey: next.configKey });
    }
    current = host.workloadConfigs.get(wid)!;
    next = resolveNext();
    if (!next || !needsUpdate(current, next)) return true;
  }
  return false;
}

export async function stopAgentCloneWorkloadsInHost(
  host: CloneLifecycleHost,
  agentId: string,
  mode: "hibernate" | "hard_delete",
  options?: { skipPinned?: boolean; rewakeWorking?: boolean },
): Promise<void> {
  const sup = host.supervisor();
  const skipPinned = options?.skipPinned === true;
  const rewakeWorking = mode === "hibernate" && options?.rewakeWorking === true;
  const startEpoch = host.clearEpochs.get(agentId) ?? 0;
  const stops: Promise<void>[] = [];
  const ownedHibSlots: Array<{ wid: string; handle: string; wasBusy: boolean; slot: { rewake: boolean } }> = [];
  const widPrefix = `clone:${agentId}:`;
  const matchedWids = new Set<string>();
  const stopOne = (wid: string, meta: WorkloadConfigMeta): Promise<void> => {
    const pendingPreopen = host.inFlightPreopens.get(wid);
    const wasBusy = isCloneBusyForHibernation(sup.workloadSnapshot(wid));
    if (mode === "hibernate") {
      const hibSlot = { rewake: wasBusy && rewakeWorking && !host.isClosing() };
      host.hibernatingWorkloads.set(wid, hibSlot);
      ownedHibSlots.push({ wid, handle: meta.handle, wasBusy, slot: hibSlot });
    }
    return stopCloneWorkloadInHost(host, wid, { clearAgentConfig: mode === "hard_delete" })
      .catch(() => {})
      .then(() => pendingPreopen?.catch(() => {}))
      .finally(() => {
        host.deferredPreHandshakeSteers.delete(wid);
        host.inFlightSteerBatches.delete(wid);
        host.pendingCoalescedSteers.delete(wid);
        if (mode === "hard_delete") {
          host.workloadConfigs.delete(wid);
          sup.unregisterWorkload(wid);
        } else {
          host.store.settleCloudUnread(agentId, meta.handle, "rollback");
        }
        host.syncOwnedTickTimer();
      });
  };
  try {
    for (const [wid, meta] of [...host.workloadConfigs]) {
      if (meta.agentId !== agentId || (skipPinned && meta.pinned)) continue;
      matchedWids.add(wid);
      if (mode === "hibernate" && skipPinned && rewakeWorking && isCloneBusyForHibernation(sup.workloadSnapshot(wid))) {
        const key = cloneEntryKey(agentId, meta.handle);
        const startDeleteEpoch = host.cloneDeleteEpochs.get(key) ?? 0;
        stops.push((async () => {
          if (await tryDeferWorkingCloneConfig(host, agentId, wid, meta, startEpoch, startDeleteEpoch)) return;
          if (
            (host.clearEpochs.get(agentId) ?? 0) !== startEpoch
            || (host.cloneDeleteEpochs.get(key) ?? 0) !== startDeleteEpoch
            || host.isClosing()
            || !host.workloadConfigs.has(wid)
            || !host.store.getClone(agentId, meta.handle)
          ) {
            return;
          }
          await stopOne(wid, meta);
        })());
        continue;
      }
      stops.push(stopOne(wid, meta));
    }
    for (const [wid, pendingPreopen] of [...host.inFlightPreopens]) {
      if (!wid.startsWith(widPrefix) || matchedWids.has(wid)) continue;
      if (skipPinned && host.store.getClone(agentId, wid.slice(widPrefix.length))?.override) continue;
      stops.push(pendingPreopen.catch(() => {}));
    }
    await Promise.allSettled(stops);
  } finally {
    for (const { wid, slot } of ownedHibSlots) {
      if (host.hibernatingWorkloads.get(wid) === slot) host.hibernatingWorkloads.delete(wid);
    }
    const allowRewake = mode === "hibernate"
      && !host.isClosing()
      && (host.clearEpochs.get(agentId) ?? 0) === startEpoch;
    if (allowRewake) {
      for (const { handle, wasBusy, slot } of ownedHibSlots) {
        if (!slot.rewake || !host.store.getClone(agentId, handle)) continue;
        if (wasBusy && rewakeWorking) host.hibernationContinuation.add(cloneEntryKey(agentId, handle));
        scheduleCloneRewakeInHost(host, agentId, handle);
      }
    }
    host.syncOwnedTickTimer();
  }
}

export function launchCloneSession(
  host: CloneLifecycleHost, agentId: string, record: LocalCloneRecord, startEpoch: number,
): Promise<void> {
  const wid = cloneWorkloadId(agentId, record.handle);
  const createKey = cloneEntryKey(agentId, record.handle);
  const startDeleteEpoch = host.cloneDeleteEpochs.get(createKey) ?? 0;
  const slot: { promise?: Promise<void> } = {};
  let settled = false;
  const run: Promise<void> = (async () => {
    try {
      ensureWorkloadRegisteredInHost(host, agentId, record);
      await host.supervisor().preopenWorkload(wid);
      host.syncOwnedTickTimer();
      const deletedDuringOpen = (host.cloneDeleteEpochs.get(createKey) ?? 0) !== startDeleteEpoch;
      const stillActive = !deletedDuringOpen && Boolean(host.store.getClone(agentId, record.handle));
      if (host.isClosing() || (host.clearEpochs.get(agentId) ?? 0) !== startEpoch
        || !host.resolveMainAgent(agentId) || !stillActive) {
        if (!deletedDuringOpen) await stopCloneWorkloadInHost(host, wid, { clearAgentConfig: true }).catch(() => {});
        host.syncOwnedTickTimer();
        throw host.isClosing()
          ? new LocalClonesError(503, "daemon_stopping", "daemon is shutting down")
          : new LocalClonesError(409, "clone_cancelled", `main bot ${agentId} was stopped or removed`);
      }
    } catch (openErr) {
      const deletedDuringOpen = (host.cloneDeleteEpochs.get(createKey) ?? 0) !== startDeleteEpoch;
      const current = host.store.getClone(agentId, record.handle);
      if (!deletedDuringOpen || !current) {
        host.workloadConfigs.delete(wid);
        host.supervisor().unregisterWorkload(wid);
      }
      host.syncOwnedTickTimer();
      if (!deletedDuringOpen && current) {
        host.store.deleteClone(agentId, record.handle);
        cleanupCloneWorkspace(cloneWorkspaceDir(host.workspaceRootDir, agentId, record.handle));
        if (!host.isClosing()) host.onClonesChanged?.(agentId);
      }
      throw openErr;
    } finally {
      settled = true;
      if (slot.promise && host.inFlightPreopens.get(wid) === slot.promise) host.inFlightPreopens.delete(wid);
    }
  })();
  slot.promise = run;
  if (!settled) host.inFlightPreopens.set(wid, run);
  return run;
}

export function wakeCloneInHost(
  host: CloneLifecycleHost, agentId: string, cloneHandle: string, skipHydration = false,
): void {
  if (host.isClosing()) return;
  const persisted = host.store.getClone(agentId, cloneHandle);
  if (!persisted || host.expireCloneIfDue(agentId, persisted)) return;
  const wid = cloneWorkloadId(agentId, persisted.handle);
  const pendingPreopen = host.inFlightPreopens.get(wid);
  if (pendingPreopen) {
    const retry = () => {
      if (!host.isClosing() && host.store.getClone(agentId, persisted.handle)) {
        host.wakeClone(agentId, persisted.handle);
      }
    };
    void pendingPreopen.then(retry, retry);
    return;
  }
  const hibSlot = host.hibernatingWorkloads.get(wid);
  if (hibSlot) {
    hibSlot.rewake = true;
    return;
  }
  const key = cloneEntryKey(agentId, persisted.handle);
  clearRewakeTimerInHost(host, key);
  if (!host.resolveMainAgent(agentId)) {
    armCloneGcTimer(host, agentId, persisted.handle);
    return;
  }
  const hydration = skipHydration ? null : ensureMainRuntimeInHost(host, agentId, Boolean(persisted.override));
  if (hydration) {
    const epochs = {
      deleteEpoch: host.cloneDeleteEpochs.get(key) ?? 0,
      clearEpoch: host.clearEpochs.get(agentId) ?? 0,
    };
    const alreadyPending = host.pendingHydrationWakes.has(wid);
    host.pendingHydrationWakes.set(wid, epochs);
    clearGcTimerInHost(host, key);
    if (alreadyPending) return;
    void hydration.then(
      () => {
        const latestEpochs = host.pendingHydrationWakes.get(wid);
        host.pendingHydrationWakes.delete(wid);
        if (host.isClosing() || !latestEpochs) return;
        if (
          (host.cloneDeleteEpochs.get(key) ?? 0) !== latestEpochs.deleteEpoch
          || (host.clearEpochs.get(agentId) ?? 0) !== latestEpochs.clearEpoch
        ) {
          if (host.store.getClone(agentId, persisted.handle)) armCloneGcTimer(host, agentId, persisted.handle);
          return;
        }
        wakeCloneInHost(host, agentId, persisted.handle, true);
      },
      (err) => {
        host.pendingHydrationWakes.delete(wid);
        host.onError?.(agentId, persisted.handle, err);
        if (!host.isClosing() && host.store.getClone(agentId, persisted.handle)) {
          armCloneGcTimer(host, agentId, persisted.handle);
        }
      },
    );
    return;
  }
  clearGcTimerInHost(host, key);
  ensureWorkloadRegisteredInHost(host, agentId, persisted);
  host.supervisor().deliver(wid, {
    id: `${wid}:wake:${randomUUID()}`, text: "You have unread messages.", includeWakeFooter: true,
  });
  host.syncOwnedTickTimer();
}
