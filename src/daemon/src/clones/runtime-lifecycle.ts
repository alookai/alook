import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { makeRuntimeConfig, resolveModelConfig } from "@alook/shared";
import { MAX_CHANNEL_NAME_LENGTH, MAX_THREAD_NAME_LENGTH, truncateChannelTitle }
  from "@alook/shared/constants/community";
import { usesManagedAccountPool } from "../accounts/account-env.js";
import type { ResolveAccountEnvFn } from "../accounts/account-store.js";
import type { TokenMilestoneCounter } from "../memory/size-reminder.js";
import type { AgentProcessManager } from "../manager/manager-runtime.js";
import type { LocalCloneRuntimeOptions } from "./runtime.js";
import type { RuntimeConfig } from "../runtime-config.js";
import { clearTimerMapByPrefix, computeCloneExpiryAt } from "./clone-snapshots.js";
import type { CredentialBroker, VoucherRegistration } from "../credentials/credential-broker.js";
import { canonicalChannelRef } from "../credentials/proxy-local-clones.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import type { DeliveryBatchPreparer } from "../manager/manager-trace-types.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import { formatLocalUnreadPrompt } from "../manager/unread-delivery.js";
import { LOCAL_CLONES_REF } from "../server/contract.js";
import { LocalClonesError, normalizeHandle, type LocalCloneRecord, type LocalClonesStore } from "./store.js";
import {
  cleanupCloneWorkspace,
  cloneAgentWorkspaceDir,
  cloneWorkspaceDir,
} from "./workspace.js";
import { clampTimeoutMs, MAX_TIMEOUT_MS } from "../util/security.js";

export interface OpenCloneSessionInput {
  agentId: string;
  clone: LocalCloneRecord;
  voucher: VoucherRegistration;
  parentHandle: string;
  workingDirectory: string;
  standingPrompt: string;
  runtimeConfig?: RuntimeConfig;
  resumeSessionId?: string;
  resolveAccountEnv?: ResolveAccountEnvFn;
  prepareDeliveryBatch?: DeliveryBatchPreparer;
  agentCliPath?: string; onAgentCliPathHealed?: (nextPath: string) => void;
}

export interface MainAgentCloneContext {
  handle: string;
  name: string;
  runnerKey?: string;
  capabilities?: readonly string[];
  online: boolean;
  idle?: boolean;
  status?: { emoji?: string; text?: string };
  workingDirectory: string;
  backendId?: string;
  hasCustomEndpoint?: boolean;
  envVars?: Readonly<Record<string, string>>;
  runtimeConfig?: RuntimeConfig;
  runtimeHydrationPending?: boolean;
  model?: string | null;
  hostConfig?: HostLaunchContext["config"];
  agentCliPath?: string; onAgentCliPathHealed?: (nextPath: string) => void;
}

const OWNER_DM_HTTP_TIMEOUT_MS = 10_000;
const OWNER_DM_HTTP_RETRY_DELAYS_MS: readonly number[] = [250, 750];
const DEFAULT_MAIN_WAKE_RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 3_000, 10_000];
const MAX_RETRY_AFTER_MS = 1_000;
const DEFAULT_SIDECHAT_TITLE_RE = /^(new chat|sidechat)$/i;
const LEGACY_NAME_LEN_RE = new RegExp(`name must be 1-${MAX_CHANNEL_NAME_LENGTH} characters`, "i");

export interface OwnerDmHttpOptions {
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
  fetchImpl?: typeof fetch;
}

export type OwnerDmDeleteOutcome = "deleted" | "permanent" | "transient";

const isTransientHttpStatus = (status: number) => status >= 500 || status === 408 || status === 429;
const isPermanentDeleteHttpStatus = (status: number) =>
  status >= 400 && status < 500 && status !== 401 && status !== 404 && status !== 408 && status !== 429;
const parseRetryAfterMs = (header: string | null): number | null => {
  if (header === null) return null;
  const secs = Number(header.trim());
  return Number.isFinite(secs) && secs >= 0 ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(secs * 1_000)) : 250;
};
const sleepMs = (ms: number) =>
  (ms > 0 ? new Promise<void>((r) => setTimeout(r, clampTimeoutMs(ms))) : Promise.resolve());

export const cloneEntryKey = (agentId: string, handle: string) =>
  `${agentId}::${normalizeHandle(handle).toLowerCase()}`;
export const cloneWorkloadId = (agentId: string, handle: string) =>
  `clone:${agentId}:${normalizeHandle(handle).toLowerCase()}`;

export function clearCloneStateMapsInHost(host: CloneLifecycleHost, agentId: string, handle?: string): void {
  const keyMaps = [host.tokenCounters, host.rateLimitRecovery];
  const keySets = [host.hibernationContinuation];
  const widSets = [
    host.deferredPreHandshakeSteers, host.inFlightSteerBatches, host.pendingCoalescedSteers, host.failedTurnWorkloads,
  ];
  if (handle !== undefined) {
    const key = cloneEntryKey(agentId, handle);
    const wid = cloneWorkloadId(agentId, handle);
    clearRewakeTimerInHost(host, key);
    for (const c of keyMaps) c.delete(key);
    for (const s of keySets) s.delete(key);
    for (const s of widSets) s.delete(wid);
    return;
  }
  clearTimerMapByPrefix(host.rewakeTimers, `${agentId}::`);
  for (const c of keyMaps) {
    for (const k of [...c.keys()]) if (k.startsWith(`${agentId}::`)) c.delete(k);
  }
  for (const s of keySets) {
    for (const k of [...s]) if (k.startsWith(`${agentId}::`)) s.delete(k);
  }
  for (const s of widSets) {
    for (const w of [...s]) if (w.startsWith(`clone:${agentId}:`)) s.delete(w);
  }
}

export function clearRewakeTimerInHost(host: CloneLifecycleHost, key: string): void {
  const timer = host.rewakeTimers.get(key);
  if (!timer) return;
  clearTimeout(timer);
  host.rewakeTimers.delete(key);
}

export function scheduleCloneRewakeInHost(host: CloneLifecycleHost, agentId: string, handle: string): void {
  if (host.isClosing()) return;
  const key = cloneEntryKey(agentId, handle);
  clearRewakeTimerInHost(host, key);
  const timer = setTimeout(() => {
    host.rewakeTimers.delete(key);
    if (!host.isClosing() && host.store.getClone(agentId, handle)) {
      host.wakeClone(agentId, handle);
    }
  }, 0);
  timer.unref?.();
  host.rewakeTimers.set(key, timer);
}

function bumpMainWakeEpoch(host: CloneLifecycleHost, agentId: string, halted: boolean): void {
  host.mainWakeEpochs.set(agentId, (host.mainWakeEpochs.get(agentId) ?? 0) + 1);
  if (halted) host.mainWakeHalted.add(agentId);
  else host.mainWakeHalted.delete(agentId);
}

function clearMainWakeRetryInHost(host: CloneLifecycleHost, agentId: string, resetAttempts = true): void {
  const timer = host.mainWakeRetryTimers.get(agentId);
  if (timer) {
    clearTimeout(timer);
    host.mainWakeRetryTimers.delete(agentId);
  }
  if (resetAttempts) host.mainWakeRetryAttempts.delete(agentId);
}

function scheduleMainWakeRetryInHost(
  host: CloneLifecycleHost,
  agentId: string,
  mainHandle: string,
): void {
  if (host.isClosing() || host.mainWakeHalted.has(agentId)) return;
  const delays = host.opts.mainWakeRetryDelaysMs ?? DEFAULT_MAIN_WAKE_RETRY_DELAYS_MS;
  const attempt = host.mainWakeRetryAttempts.get(agentId) ?? 0;
  if (attempt >= delays.length) return;
  clearMainWakeRetryInHost(host, agentId, false);
  host.mainWakeRetryAttempts.set(agentId, attempt + 1);
  const timer = setTimeout(() => {
    host.mainWakeRetryTimers.delete(agentId);
    if (host.isClosing()) return;
    const main = host.resolveMainAgent(agentId);
    if (!main) return;
    wakeMainBotInHost(host, agentId, main.handle || mainHandle, true);
  }, clampTimeoutMs(delays[attempt]!));
  timer.unref?.();
  host.mainWakeRetryTimers.set(agentId, timer);
}

export function clearAgentRecoveryInHost(host: CloneLifecycleHost, agentId: string): void {
  bumpMainWakeEpoch(host, agentId, true);
  host.mainWakeDirty.delete(agentId);
  clearMainWakeRetryInHost(host, agentId);
  host.pendingRewakeOnNextHibernate.delete(agentId);
  const keyPrefix = `${agentId}::`;
  clearTimerMapByPrefix(host.rewakeTimers, keyPrefix);
  for (const key of [...host.rateLimitRecovery.keys()]) {
    if (key.startsWith(keyPrefix)) host.rateLimitRecovery.delete(key);
  }
  for (const key of [...host.hibernationContinuation]) {
    if (key.startsWith(keyPrefix)) host.hibernationContinuation.delete(key);
  }
  const widPrefix = `clone:${agentId}:`;
  for (const [wid, slot] of host.hibernatingWorkloads) {
    if (wid.startsWith(widPrefix)) slot.rewake = false;
  }
}

export function wakeMainBotInHost(
  host: CloneLifecycleHost,
  agentId: string,
  mainHandle: string,
  isRetry = false,
): void {
  if (host.isClosing()) return;
  if (!isRetry) {
    host.mainWakeRetryAttempts.delete(agentId);
    host.mainWakeHalted.delete(agentId);
  }
  if (host.mainWakeInFlight.has(agentId)) {
    host.mainWakeDirty.set(agentId, mainHandle);
    return;
  }
  clearMainWakeRetryInHost(host, agentId, false);
  const batch = host.store.issueUnreadBatch(agentId, mainHandle, { isMain: true, max: 20, autoAck: false });
  if (batch.messages.length === 0) {
    clearMainWakeRetryInHost(host, agentId);
    return;
  }
  const wakeEpoch = host.mainWakeEpochs.get(agentId) ?? 0;
  const msg: AgentMsg = {
    id: `${agentId}:local-clones:${randomUUID()}`,
    text: formatLocalUnreadPrompt(batch.messages, batch.hasMore, batch.ackBeaconId),
    includeWakeFooter: false,
  };
  const batchMeta = {
    channel: LOCAL_CLONES_REF,
    messages: batch.messages,
    hasMore: batch.hasMore,
    ackBeaconId: batch.ackBeaconId,
  };
  let res: boolean | void | Promise<boolean | void>;
  try {
    res = host.opts.deliverToMain(agentId, msg, batchMeta);
  } catch (err) {
    host.onError?.(agentId, mainHandle, err);
    scheduleMainWakeRetryInHost(host, agentId, mainHandle);
    return;
  }
  if (res && typeof (res as Promise<unknown>).then === "function") {
    host.mainWakeInFlight.add(agentId);
    void (res as Promise<boolean | void>).then((ok) => {
      const epochChanged = (host.mainWakeEpochs.get(agentId) ?? 0) !== wakeEpoch;
      if (!epochChanged && ok !== false) {
        batch.commitDelivery();
        clearMainWakeRetryInHost(host, agentId);
      } else if (!host.mainWakeDirty.has(agentId) && !host.mainWakeRetryTimers.has(agentId)) {
        scheduleMainWakeRetryInHost(host, agentId, mainHandle);
      }
    }).catch((err) => {
      host.onError?.(agentId, mainHandle, err);
      if (!host.mainWakeDirty.has(agentId) && !host.mainWakeRetryTimers.has(agentId)) {
        scheduleMainWakeRetryInHost(host, agentId, mainHandle);
      }
    }).finally(() => {
      host.mainWakeInFlight.delete(agentId);
      const queuedHandle = host.mainWakeDirty.get(agentId);
      if (queuedHandle !== undefined) {
        host.mainWakeDirty.delete(agentId);
        if (!host.isClosing() && !host.mainWakeHalted.has(agentId) && host.resolveMainAgent(agentId)) {
          wakeMainBotInHost(host, agentId, queuedHandle);
        }
      }
    });
  } else if (res !== false && (host.mainWakeEpochs.get(agentId) ?? 0) === wakeEpoch) {
    batch.commitDelivery();
    clearMainWakeRetryInHost(host, agentId);
  } else {
    scheduleMainWakeRetryInHost(host, agentId, mainHandle);
  }
}

export function handleMainSessionTeardownInHost(host: CloneLifecycleHost, agentId: string, reason: string): void {
  const reverted = host.store.revertMainDeliveredToCursors(agentId);
  if (reason === "stop") {
    bumpMainWakeEpoch(host, agentId, true);
    host.mainWakeDirty.delete(agentId);
    host.pendingRewakeOnNextHibernate.delete(agentId);
    clearMainWakeRetryInHost(host, agentId);
    return;
  }
  bumpMainWakeEpoch(host, agentId, false);
  if (reason === "crash" || reason === "stalled" || reason === "force_exit") {
    host.pendingRewakeOnNextHibernate.add(agentId);
  }
  const recoverable = reason === "crash" || reason === "stalled" || reason === "force_exit"
    || reason === "reset" || reason === "model_switch" || reason === "runtime_config";
  if (recoverable && !host.isClosing()) {
    const main = host.resolveMainAgent(agentId);
    if (main && (reverted || host.store.hasUnreadForMember(agentId, main.handle, true))) {
      host.mainWakeRetryAttempts.delete(agentId);
      scheduleMainWakeRetryInHost(host, agentId, main.handle);
    }
  }
}

export function clearGcTimerInHost(host: CloneLifecycleHost, key: string): void {
  const timer = host.gcTimers.get(key);
  if (!timer) return;
  clearTimeout(timer);
  host.gcTimers.delete(key);
}

export interface WorkloadConfigMeta {
  agentId: string;
  handle: string;
  pinned: boolean;
  revision: number;
  configKey: string;
}

function hasCloneWorkloadInFlight(host: CloneLifecycleHost, wid: string, mode: "active" | "busy"): boolean {
  const snap = host.supervisor().workloadSnapshot(wid);
  return Boolean(
    host.inFlightPreopens.has(wid)
    || (mode === "active" ? snap?.live : (snap?.working || host.pendingHydrationWakes.has(wid)))
    || snap?.hasPendingLifecycle
    || snap?.status === "starting"
    || snap?.status === "stopping",
  );
}

export const isCloneWorkloadActiveInHost = (host: CloneLifecycleHost, wid: string): boolean =>
  hasCloneWorkloadInFlight(host, wid, "active");

export const isCloneBusyOrTransitioningInHost = (
  host: CloneLifecycleHost,
  agentId: string,
  handle: string,
): boolean => hasCloneWorkloadInFlight(host, cloneWorkloadId(agentId, handle), "busy");

export function ensureMainRuntimeInHost(
  host: CloneLifecycleHost,
  agentId: string,
  hasOverride = false,
): Promise<void> | null {
  if (!host.opts.ensureMainRuntime || hasOverride) return null;
  const main = host.resolveMainAgent(agentId);
  if (!main || (main.runtimeConfig && !main.runtimeHydrationPending)) return null;
  const existing = host.inFlightRuntimeHydrations.get(agentId);
  if (existing) return existing;
  const run = Promise.resolve()
    .then(() => host.opts.ensureMainRuntime!(agentId))
    .finally(() => {
      if (host.inFlightRuntimeHydrations.get(agentId) === run) {
        host.inFlightRuntimeHydrations.delete(agentId);
      }
    });
  host.inFlightRuntimeHydrations.set(agentId, run);
  return run;
}

function hasLiveCloneEntriesInHost(host: CloneLifecycleHost, agentId: string): boolean {
  for (const [wid, meta] of host.workloadConfigs) {
    const snap = host.supervisor().workloadSnapshot(wid);
    if (meta.agentId === agentId && (snap?.live || snap?.hasPendingLifecycle)) return true;
  }
  return false;
}

export interface CloneRateLimitRecoveryState {
  agentId: string;
  handle: string;
  backendId: BuiltinBackendId;
  hasCustomEndpoint?: boolean;
  reason: "rate_limit";
  phase: "pending_switch" | "pending_prompt" | "attempted";
}

export interface CloneLifecycleHost {
  readonly opts: LocalCloneRuntimeOptions;
  readonly store: LocalClonesStore;
  readonly broker: CredentialBroker;
  readonly workspaceRootDir: string;
  readonly gcTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly clearEpochs: Map<string, number>;
  readonly workloadConfigs: Map<string, WorkloadConfigMeta>;
  readonly cloneDeleteEpochs: Map<string, number>;
  readonly inFlightPreopens: Map<string, Promise<void>>;
  readonly inFlightRuntimeHydrations: Map<string, Promise<void>>;
  readonly pendingHydrationWakes: Map<string, { deleteEpoch: number; clearEpoch: number }>;
  readonly hibernatingWorkloads: Map<string, { rewake: boolean }>;
  readonly rewakeTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly rateLimitRecovery: Map<string, CloneRateLimitRecoveryState>;
  readonly tokenCounters: Map<string, TokenMilestoneCounter>;
  readonly deferredPreHandshakeSteers: Set<string>;
  readonly inFlightSteerBatches: Set<string>;
  readonly pendingCoalescedSteers: Set<string>;
  readonly failedTurnWorkloads: Set<string>;
  readonly hibernationContinuation: Set<string>;
  readonly pendingRewakeOnNextHibernate: Set<string>;
  readonly mainWakeInFlight: Set<string>;
  readonly mainWakeDirty: Map<string, string>;
  readonly mainWakeEpochs: Map<string, number>;
  readonly mainWakeHalted: Set<string>;
  readonly mainWakeRetryTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly mainWakeRetryAttempts: Map<string, number>;
  readonly idleTimeoutMs: number;
  readonly inactivityDeleteMs: number;
  readonly maxLifetimeMs: number;
  isClosing: () => boolean;
  resolveMainAgent: (agentId: string) => MainAgentCloneContext | null;
  supervisor: () => AgentProcessManager;
  syncOwnedTickTimer: () => void;
  onClonesChanged?: (agentId: string) => void;
  onError?: (agentId: string, cloneHandle: string, error: unknown) => void;
  postCloneNoticeAndWake: (agentId: string, handle: string, mainHandle: string, reasonText: string) => Promise<void>;
  wakeClone: (agentId: string, cloneHandle: string) => void;
  preopenAndWakeClone: (agentId: string, record: LocalCloneRecord) => Promise<void>;
  stopAgentCloneWorkloads: (agentId: string, mode: "hibernate" | "hard_delete") => Promise<void>;
  recoverClone: (agentId: string, handle: string) => Promise<{ handle: string }>;
  deleteClone: (agentId: string, handleRaw: string, options?: { preserveOwnerDm?: boolean }) => Promise<unknown>;
  hardDeleteClone: (agentId: string, handleRaw: string) => Promise<unknown>;
  drainPendingOwnerDmDeletes?: (agentId: string) => Promise<void>;
  expireCloneIfDue: (agentId: string, clone: LocalCloneRecord) => boolean;
  terminateCloneWithNotice: (agentId: string, handle: string, reasonText: string) => Promise<void>;
  ownerDmHttp?: OwnerDmHttpOptions;
}

export async function createOwnerDmThread(
  baseUrl: string,
  agentId: string,
  runnerKey: string,
  name: string,
  opts?: OwnerDmHttpOptions,
): Promise<{ channelId: string; ref: string } | undefined> {
  if (!baseUrl || !runnerKey) return undefined;
  const trimmed = name.trim();
  let candidateName = truncateChannelTitle(trimmed, MAX_THREAD_NAME_LENGTH);
  let idempotencyKey = randomUUID();
  const timeoutMs = opts?.timeoutMs ?? OWNER_DM_HTTP_TIMEOUT_MS;
  const retryDelays = opts?.retryDelaysMs ?? OWNER_DM_HTTP_RETRY_DELAYS_MS;
  const fetchFn = opts?.fetchImpl ?? fetch;
  let body = JSON.stringify({ type: "thread", botId: agentId, name: candidateName });
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    let delayOverrideMs: number | null = null;
    try {
      const res = await fetchFn(`${baseUrl}/api/community/channels`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${runnerKey}`,
          "content-type": "application/json",
          "idempotency-key": idempotencyKey,
          "x-agent-id": agentId,
          "x-client": "daemon",
        },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const raw = (await res.json()) as { id?: unknown; ref?: unknown };
        if (typeof raw?.id === "string" && raw.id.trim() && typeof raw?.ref === "string" && raw.ref.trim()) {
          return { channelId: raw.id.trim(), ref: raw.ref.trim() };
        }
        return undefined;
      }
      if (res.status === 409) {
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
        if (retryAfterMs === null) return undefined;
        delayOverrideMs = retryAfterMs;
      } else if (res.status === 400 && candidateName.length > MAX_CHANNEL_NAME_LENGTH) {
        if (!LEGACY_NAME_LEN_RE.test(await res.text())) return undefined;
        candidateName = truncateChannelTitle(trimmed, MAX_CHANNEL_NAME_LENGTH);
        idempotencyKey = randomUUID();
        body = JSON.stringify({ type: "thread", botId: agentId, name: candidateName });
        attempt = -1;
        continue;
      } else if (!isTransientHttpStatus(res.status)) {
        return undefined;
      }
    } catch {
      // Transient timeout / network failure — retry with identical Idempotency-Key.
    }
    if (attempt < retryDelays.length) {
      const baseDelay = retryDelays[attempt]!;
      const waitMs = delayOverrideMs !== null
        ? (opts?.retryDelaysMs !== undefined ? Math.min(baseDelay, delayOverrideMs) : delayOverrideMs)
        : baseDelay;
      await sleepMs(waitMs);
    }
  }
  return undefined;
}

export async function deleteOwnerDmThread(
  baseUrl: string,
  agentId: string,
  runnerKey: string,
  channelId: string,
  opts?: OwnerDmHttpOptions,
): Promise<OwnerDmDeleteOutcome> {
  if (!baseUrl || !runnerKey || !channelId) return "transient";
  const timeoutMs = opts?.timeoutMs ?? OWNER_DM_HTTP_TIMEOUT_MS;
  const retryDelays = opts?.retryDelaysMs ?? OWNER_DM_HTTP_RETRY_DELAYS_MS;
  const fetchFn = opts?.fetchImpl ?? fetch;
  const url = `${baseUrl}/api/community/channels/${encodeURIComponent(channelId)}`;
  for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
    try {
      const res = await fetchFn(url, {
        method: "DELETE",
        headers: { authorization: `Bearer ${runnerKey}`, "x-agent-id": agentId, "x-client": "daemon" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok || res.status === 404) return "deleted";
      if (isPermanentDeleteHttpStatus(res.status)) return "permanent";
    } catch {
      // Transient timeout / network failure — retry DELETE idempotently.
    }
    if (attempt < retryDelays.length) await sleepMs(retryDelays[attempt]!);
  }
  return "transient";
}

export async function deleteSinglePendingOwnerDmInHost(
  host: CloneLifecycleHost,
  agentId: string,
  channelId: string,
): Promise<void> {
  if (!channelId) return;
  if (host.store.findByOwnerDmChannelId(agentId, channelId)) {
    host.store.removePendingOwnerDmDelete(agentId, channelId);
    return;
  }
  const baseUrl = host.broker.upstreamBaseUrl;
  const runnerKey = host.resolveMainAgent(agentId)?.runnerKey ?? "";
  if (!baseUrl || !runnerKey) return;
  const outcome = await deleteOwnerDmThread(baseUrl, agentId, runnerKey, channelId, host.ownerDmHttp);
  if (outcome === "deleted") {
    host.store.removePendingOwnerDmDelete(agentId, channelId);
  } else if (outcome === "permanent") {
    host.store.removePendingOwnerDmDelete(agentId, channelId);
    host.onError?.(agentId, channelId, new Error(`permanently failed to delete owner DM thread ${channelId}`));
  } else {
    host.onError?.(agentId, channelId, new Error(`failed to delete owner DM thread ${channelId}`));
  }
}

export function drainPendingOwnerDmDeletesInHost(
  host: CloneLifecycleHost,
  agentId: string,
  inFlightAgents: Map<string, Promise<void>>,
  skipChannelId?: string,
): Promise<void> {
  const existing = inFlightAgents.get(agentId);
  if (existing) return existing;
  if (host.isClosing()) return Promise.resolve();
  const baseUrl = host.broker.upstreamBaseUrl;
  const runnerKey = host.resolveMainAgent(agentId)?.runnerKey ?? "";
  if (!baseUrl || !runnerKey) return Promise.resolve();
  const attempted = new Set<string>(skipChannelId ? [skipChannelId] : []);
  if (!host.store.listPendingOwnerDmDeletes(agentId).some((id) => !attempted.has(id))) {
    return Promise.resolve();
  }
  const run = (async () => {
    while (!host.isClosing()) {
      const nextBatch = host.store.listPendingOwnerDmDeletes(agentId).filter((id) => !attempted.has(id));
      if (nextBatch.length === 0) break;
      for (const channelId of nextBatch) {
        if (host.isClosing()) break;
        attempted.add(channelId);
        await deleteSinglePendingOwnerDmInHost(host, agentId, channelId);
      }
    }
  })().finally(() => {
    inFlightAgents.delete(agentId);
  });
  inFlightAgents.set(agentId, run);
  return run;
}

export function drainAllPendingOwnerDmDeletesInHost(
  host: CloneLifecycleHost,
  inFlightAgents: Map<string, Promise<void>>,
): void {
  if (host.isClosing()) return;
  for (const agentId of host.store.listPendingOwnerDmDeleteAgents()) {
    void drainPendingOwnerDmDeletesInHost(host, agentId, inFlightAgents).catch(() => {});
  }
}

export function syncOwnerDmThreadTitleInHost(
  host: CloneLifecycleHost,
  agentId: string,
  channelId: string,
  title: string,
  expectedOwnerDmRef?: string,
): boolean {
  if (host.isClosing() || !channelId) return false;
  const found = host.store.findByOwnerDmChannelId(agentId, channelId);
  if (!found || found.deleted) return false;
  if (expectedOwnerDmRef !== undefined) {
    const boundRef = found.record.ownerDmRef ? canonicalChannelRef(found.record.ownerDmRef) : null;
    if (!boundRef || canonicalChannelRef(expectedOwnerDmRef) !== boundRef) return false;
  }
  if (!host.store.setClonePurpose(agentId, found.record.handle, title)) return false;
  host.onClonesChanged?.(agentId);
  return true;
}

export async function recoverCloneInHost(
  host: CloneLifecycleHost,
  agentId: string,
  cleanHandle: string,
  runnerKey: string,
  deleted: LocalCloneRecord | null,
): Promise<LocalCloneRecord> {
  const startEpoch = host.clearEpochs.get(agentId) ?? 0;
  let freshDm: { channelId: string; ref: string } | undefined;
  if (deleted && !host.store.getClone(agentId, cleanHandle) && !deleted.ownerDmChannelId && runnerKey) {
    freshDm = await createOwnerDmThread(
      host.broker.upstreamBaseUrl, agentId, runnerKey, deleted.purpose, host.ownerDmHttp,
    );
    const hasMainAfter = Boolean(host.resolveMainAgent(agentId));
    if (host.isClosing() || (host.clearEpochs.get(agentId) ?? 0) !== startEpoch || !hasMainAfter) {
      if (freshDm && (host.isClosing() || hasMainAfter)) {
        host.store.addPendingOwnerDmDelete(agentId, freshDm.channelId);
        if (!host.isClosing()) void host.drainPendingOwnerDmDeletes?.(agentId);
      }
      throw host.isClosing()
        ? new LocalClonesError(503, "daemon_stopping", "daemon is shutting down")
        : new LocalClonesError(409, "clone_cancelled", `main bot ${agentId} was stopped or removed`);
    }
  }
  let record: LocalCloneRecord;
  try {
    record = host.store.recoverClone(agentId, cleanHandle, Date.now());
  } catch (err) {
    if (freshDm) {
      host.store.addPendingOwnerDmDelete(agentId, freshDm.channelId);
      void host.drainPendingOwnerDmDeletes?.(agentId);
    }
    throw err;
  }
  if (freshDm) {
    const bound = host.store.setCloneOwnerDm(agentId, record.handle, freshDm);
    if (bound) {
      record.ownerDmChannelId = bound.ownerDmChannelId;
      record.ownerDmRef = bound.ownerDmRef;
    }
  }
  return record;
}

export async function wakeOrCreateSidechatCloneInHost(
  host: CloneLifecycleHost,
  p: { agentId: string; channelId: string; channelRef: string; latestSeq: number; title?: string },
): Promise<boolean> {
  let main = !host.isClosing() && p.channelId ? host.resolveMainAgent(p.agentId) : null;
  if (!main) return false;
  const preFound = host.store.findByOwnerDmChannelId(p.agentId, p.channelId);
  const hydration = ensureMainRuntimeInHost(host, p.agentId, Boolean(preFound?.record.override));
  if (hydration) {
    await hydration;
    main = !host.isClosing() ? host.resolveMainAgent(p.agentId) : null;
    if (!main) return false;
  }
  expireInactiveAgentClones(host, p.agentId);
  host.store.removePendingOwnerDmDelete(p.agentId, p.channelId);
  void host.drainPendingOwnerDmDeletes?.(p.agentId);
  const nextRef = p.channelRef.trim();
  const nextTitle = p.title?.trim() || "";
  const notice = { channelId: p.channelId, channel: nextRef, latestSeq: p.latestSeq };
  const found = host.store.findByOwnerDmChannelId(p.agentId, p.channelId);
  if (found) {
    const handle = found.deleted
      ? (await host.recoverClone(p.agentId, found.record.handle)).handle
      : found.record.handle;
    const refChanged = Boolean(nextRef && found.record.ownerDmRef !== nextRef);
    if (refChanged) host.broker.updateCloneOwnerDmRef(p.agentId, handle, nextRef);
    const prevSeq = host.store.getCloudUnreadSeq(p.agentId, handle, p.channelId);
    const seqAdvanced = prevSeq === null || p.latestSeq > prevSeq;
    const shouldWake = host.store.recordCloudUnread(p.agentId, handle, notice);
    const allowTitleSync = Boolean(
      nextTitle
      && seqAdvanced
      && !(DEFAULT_SIDECHAT_TITLE_RE.test(nextTitle) && !DEFAULT_SIDECHAT_TITLE_RE.test(found.record.purpose.trim())),
    );
    const purposeChanged = allowTitleSync && host.store.setClonePurpose(p.agentId, handle, nextTitle);
    if (purposeChanged) host.onClonesChanged?.(p.agentId);
    if (shouldWake) host.wakeClone(p.agentId, handle);
    return true;
  }
  const purpose = (nextTitle || "New chat").slice(0, 500);
  const record = host.store.createClone(
    p.agentId,
    main.handle,
    purpose,
    undefined,
    { channelId: p.channelId, ref: nextRef },
  );
  host.store.recordCloudUnread(p.agentId, record.handle, notice);
  await host.preopenAndWakeClone(p.agentId, record);
  host.onClonesChanged?.(p.agentId);
  void host.postCloneNoticeAndWake(
    p.agentId,
    record.handle,
    main.handle,
    `Started handling ${nextRef} (${purpose}) — let that clone own this thread without double-replying.`,
  );
  return true;
}

function resolveCloneEffectiveBackend(
  clone: LocalCloneRecord,
  main: MainAgentCloneContext,
): {
  backendId: string | undefined;
  hasCustomEndpoint: boolean;
  userEnv?: Readonly<Record<string, string>>;
} {
  const mainBackend = main.runtimeConfig?.runtime ?? main.backendId;
  const sameAsMain = !clone.override || clone.override.backendId === mainBackend;
  const mainEnv = main.runtimeConfig?.envVars ?? main.envVars;
  return {
    backendId: clone.override?.backendId ?? mainBackend,
    hasCustomEndpoint: Boolean(main.hasCustomEndpoint && sameAsMain),
    ...(sameAsMain && mainEnv ? { userEnv: mainEnv } : {}),
  };
}

export function computeCloneRuntimeConfig(record: LocalCloneRecord, main: MainAgentCloneContext): RuntimeConfig {
  const parentCfg = main.runtimeConfig;
  if (parentCfg) {
    if (!record.override) {
      return makeRuntimeConfig({ ...parentCfg });
    }
    const sameBackend = record.override.backendId === parentCfg.runtime;
    return makeRuntimeConfig({
      runtime: record.override.backendId,
      model: resolveModelConfig(record.override.model ?? null),
      ...(sameBackend
        ? {
            mode: parentCfg.mode,
            ...(parentCfg.provider ? { provider: parentCfg.provider } : {}),
            ...(parentCfg.envVars ? { envVars: { ...parentCfg.envVars } } : {}),
          }
        : {}),
    });
  }
  const { backendId, hasCustomEndpoint, userEnv } = resolveCloneEffectiveBackend(record, main);
  const modelName = record.override?.model ?? (!record.override ? (main.model ?? null) : null);
  return makeRuntimeConfig({
    runtime: (backendId ?? "codex-cli") as BuiltinBackendId,
    model: resolveModelConfig(modelName),
    ...(hasCustomEndpoint ? { provider: { kind: "custom" } as never } : {}),
    ...(userEnv ? { envVars: { ...userEnv } } : {}),
  });
}

export function armCloneGcTimer(host: CloneLifecycleHost, agentId: string, handle: string): void {
  if (host.isClosing()) return;
  const key = cloneEntryKey(agentId, handle);
  clearGcTimerInHost(host, key);
  if (isCloneBusyOrTransitioningInHost(host, agentId, handle)) return;
  const current = host.store.getClone(agentId, handle);
  if (!current) return;
  const expiryAt = computeCloneExpiryAt(current, host.inactivityDeleteMs, host.maxLifetimeMs);
  if (expiryAt === null) return;
  const delayMs = Math.max(0, expiryAt - Date.now());
  const safeDelayMs = Math.min(delayMs, MAX_TIMEOUT_MS);
  const timer = setTimeout(() => {
    host.gcTimers.delete(key);
    if (host.isClosing() || isCloneBusyOrTransitioningInHost(host, agentId, handle)) return;
    const latest = host.store.getClone(agentId, handle);
    if (!latest) return;
    const latestExpiry = computeCloneExpiryAt(latest, host.inactivityDeleteMs, host.maxLifetimeMs);
    if (latestExpiry === null) return;
    if (latestExpiry - Date.now() > 0) {
      armCloneGcTimer(host, agentId, latest.handle);
      return;
    }
    const expire = latest.ownerDmChannelId
      ? (id: string, h: string) => host.deleteClone(id, h, { preserveOwnerDm: true })
      : host.hardDeleteClone;
    void expire(agentId, latest.handle).catch(() => {});
  }, safeDelayMs);
  timer.unref?.();
  host.gcTimers.set(key, timer);
}

export function expireInactiveAgentClones(host: CloneLifecycleHost, agentId: string): void {
  if (host.isClosing() || (host.inactivityDeleteMs <= 0 && host.maxLifetimeMs <= 0)) return;
  const clones = host.store.listClones(agentId);
  if (clones.length === 0) return;
  const now = Date.now();
  let expiredAny = false;
  for (const clone of clones) {
    const key = cloneEntryKey(agentId, clone.handle);
    if (isCloneBusyOrTransitioningInHost(host, agentId, clone.handle)) continue;
    const expiryAt = computeCloneExpiryAt(clone, host.inactivityDeleteMs, host.maxLifetimeMs);
    if (expiryAt === null || now < expiryAt) continue;
    clearGcTimerInHost(host, key);
    if (clone.ownerDmChannelId) {
      void host.deleteClone(agentId, clone.handle, { preserveOwnerDm: true }).catch(() => {});
    } else {
      void host.hardDeleteClone(agentId, clone.handle).catch(() => {});
    }
    expiredAny = true;
  }
  if (expiredAny) {
    if (host.store.listPreservedCloneHandles(agentId).length === 0) {
      try { fs.rmdirSync(cloneAgentWorkspaceDir(host.workspaceRootDir, agentId)); } catch { /* ignore */ }
    }
    host.onClonesChanged?.(agentId);
  }
}

export async function wipeAgentInHost(
  host: CloneLifecycleHost,
  agentId: string,
  mainWakeDirty: Map<string, string>,
): Promise<void> {
  const hadMainAtStart = Boolean(host.resolveMainAgent(agentId));
  const wipeEpoch = (host.clearEpochs.get(agentId) ?? 0) + 1;
  host.clearEpochs.set(agentId, wipeEpoch);
  mainWakeDirty.delete(agentId);
  bumpMainWakeEpoch(host, agentId, true);
  host.pendingRewakeOnNextHibernate.delete(agentId);
  clearMainWakeRetryInHost(host, agentId);
  const keyPrefix = `${agentId}::`;
  const preservedHandles = host.store.listPreservedCloneHandles(agentId);
  const hadClones = host.store.listClones(agentId).length > 0 || hasLiveCloneEntriesInHost(host, agentId);
  const stopWork = host.stopAgentCloneWorkloads(agentId, "hard_delete");
  host.broker.revokeAllClones(agentId);
  host.store.wipeAgent(agentId);
  clearTimerMapByPrefix(host.gcTimers, keyPrefix);
  clearCloneStateMapsInHost(host, agentId);
  await stopWork.catch(() => {});
  const reboundDuringWipe = !hadMainAtStart && Boolean(host.resolveMainAgent(agentId));
  const hasNewEntries = hasLiveCloneEntriesInHost(host, agentId);
  const hasNewPersistedClones = host.store.listPreservedCloneHandles(agentId).length > 0;
  const superseded =
    host.clearEpochs.get(agentId) !== wipeEpoch
    || reboundDuringWipe
    || hasNewEntries
    || hasNewPersistedClones;
  if (!superseded) {
    clearTimerMapByPrefix(host.gcTimers, keyPrefix);
    host.store.wipeAgent(agentId);
    clearCloneStateMapsInHost(host, agentId);
    cleanupCloneWorkspace(cloneAgentWorkspaceDir(host.workspaceRootDir, agentId));
  } else {
    for (const handle of preservedHandles) {
      if (!host.store.hasAnyPersistedClone(agentId, handle)) {
        cleanupCloneWorkspace(cloneWorkspaceDir(host.workspaceRootDir, agentId, handle));
      }
    }
  }
  if (hadClones && !host.isClosing()) {
    host.onClonesChanged?.(agentId);
  }
}

export function recoverPendingRateLimitClonesInHost(
  host: CloneLifecycleHost, backends: readonly BuiltinBackendId[],
): number {
  if (host.isClosing() || backends.length === 0) return 0;
  const targets = new Set<string>(backends);
  const now = Date.now();
  let recovered = 0;
  for (const [key, rec] of [...host.rateLimitRecovery.entries()]) {
    if (rec.phase !== "pending_switch") continue;
    const clone = host.store.getClone(rec.agentId, rec.handle);
    const main = clone ? host.resolveMainAgent(rec.agentId) : null;
    const expiryAt = clone ? computeCloneExpiryAt(clone, host.inactivityDeleteMs, host.maxLifetimeMs) : null;
    const eff = clone && main ? resolveCloneEffectiveBackend(clone, main) : null;
    const effBackend = eff?.backendId ?? rec.backendId;
    if (!clone || !main || (expiryAt !== null && now >= expiryAt)
      || effBackend !== rec.backendId || eff!.hasCustomEndpoint !== Boolean(rec.hasCustomEndpoint)) {
      host.rateLimitRecovery.delete(key);
      continue;
    }
    if (!usesManagedAccountPool(effBackend, targets, null, eff!.hasCustomEndpoint)) continue;
    rec.phase = "pending_prompt";
    host.store.settleCloudUnread(rec.agentId, rec.handle, "rollback");
    host.store.setCloneExternalSessionId(rec.agentId, rec.handle, null);
    host.tokenCounters.delete(key);
    host.wakeClone(rec.agentId, rec.handle);
    recovered += 1;
  }
  return recovered;
}
