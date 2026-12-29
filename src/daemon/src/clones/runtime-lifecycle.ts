import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { MAX_CHANNEL_NAME_LENGTH, MAX_THREAD_NAME_LENGTH, truncateChannelTitle }
  from "@alook/shared/constants/community";
import { clearTimerMapByPrefix, computeCloneExpiryAt } from "./clone-snapshots.js";
import type { CredentialBroker, VoucherRegistration } from "../credentials/credential-broker.js";
import { buildCloneSystemPrompt } from "./prompt.js";
import {
  armEntryIdleTimer,
  clearAgentCloneEventMaps,
  clearCloneTokenCounter,
  clearEntryTimers,
  consumeCloneRateLimitRecovery,
  emitCloneTurnEnd,
  handleCloneSessionEvent,
  isCloneEntryWorking,
  type ActiveCloneEntry,
  type CloneEventHost,
} from "./runtime-events.js";
import { tryActiveAccountId, usesManagedAccountPool } from "../accounts/account-env.js";
import { isCloneAccountMismatch } from "./jsonl-log.js";
import { LocalClonesError, type LocalCloneRecord, type LocalClonesStore } from "./store.js";
import {
  cleanupCloneWorkspace,
  cloneAgentWorkspaceDir,
  cloneWorkspaceDir,
  isResetRequiredError,
  prepareCloneWorkspace,
  type CloneActivityChangeEvent,
  type CloneManagedSession,
} from "./workspace.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import { clampTimeoutMs, MAX_TIMEOUT_MS } from "../util/security.js";

export interface OpenCloneSessionInput {
  agentId: string;
  clone: LocalCloneRecord;
  voucher: VoucherRegistration;
  parentHandle: string;
  workingDirectory: string;
  standingPrompt: string;
  resumeSessionId?: string;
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
  model?: string | null;
  hostConfig?: HostLaunchContext["config"];
}

const OWNER_DM_HTTP_TIMEOUT_MS = 10_000;
const OWNER_DM_HTTP_RETRY_DELAYS_MS: readonly number[] = [250, 750];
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

export interface InFlightCloneStart {
  readonly pinned: boolean;
  cancelled: boolean;
  pendingWake: boolean;
  rewakeAfterCancel: boolean;
  done: Promise<void>;
}

export interface CloneLifecycleHost {
  readonly store: LocalClonesStore;
  readonly broker: CredentialBroker;
  readonly workspaceRootDir: string;
  readonly entries: Map<string, ActiveCloneEntry>;
  readonly inFlightStarts: Map<string, InFlightCloneStart>;
  readonly inFlightHibernations: Map<string, Promise<void>>;
  readonly inFlightStops: Map<string, Set<Promise<void>>>;
  readonly gcTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly clearEpochs: Map<string, number>;
  readonly inactivityDeleteMs: number;
  readonly maxLifetimeMs: number;
  readonly eventHost: CloneEventHost;
  isClosing: () => boolean;
  entryKey: (agentId: string, handle: string) => string;
  resolveMainAgent: (agentId: string) => MainAgentCloneContext | null;
  openSession: (input: OpenCloneSessionInput) => Promise<CloneManagedSession>;
  activeAccountIdFor?: (backendId: BuiltinBackendId, options?: { hasCustomEndpoint?: boolean }) => string | null;
  onCloneActivityChange?: (clone: CloneActivityChangeEvent, working: boolean) => void;
  onClonesChanged?: (agentId: string) => void;
  onError?: (agentId: string, cloneHandle: string, error: unknown) => void;
  clearGcTimer: (key: string) => void;
  wakeMainBot: (agentId: string, mainHandle: string) => void;
  postCloneNoticeAndWake: (agentId: string, handle: string, mainHandle: string, reasonText: string) => Promise<void>;
  wakeClone: (agentId: string, cloneHandle: string) => void;
  recoverClone: (agentId: string, handle: string) => Promise<{ handle: string }>;
  deleteClone: (agentId: string, handleRaw: string, options?: { preserveOwnerDm?: boolean }) => Promise<unknown>;
  hardDeleteClone: (agentId: string, handleRaw: string) => Promise<{ deleted: true; handle: string }>;
  drainPendingOwnerDmDeletes?: (agentId: string) => Promise<void>;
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

function refreshCloneAgentsMd(
  host: CloneLifecycleHost,
  agentId: string,
  handle: string,
  main: MainAgentCloneContext,
): void {
  const updated = host.store.getClone(agentId, handle);
  const cloneDir = cloneWorkspaceDir(host.workspaceRootDir, agentId, handle);
  if (!updated || !fs.existsSync(cloneDir)) return;
  const refreshed = buildCloneSystemPrompt({
    cloneHandle: updated.handle,
    parentHandle: main.handle,
    purpose: updated.purpose,
    ...(updated.ownerDmRef ? { ownerDmRef: updated.ownerDmRef } : {}),
    hostConfig: { ...main.hostConfig, agentHandle: `@${updated.handle}` },
  });
  const dest = path.join(cloneDir, "AGENTS.md");
  const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, refreshed, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, dest);
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

export function syncOwnerDmThreadTitleInHost(
  host: CloneLifecycleHost,
  agentId: string,
  channelId: string,
  title: string,
): boolean {
  if (host.isClosing() || !channelId) return false;
  const found = host.store.findByOwnerDmChannelId(agentId, channelId);
  if (!found || found.deleted) return false;
  if (!host.store.setClonePurpose(agentId, found.record.handle, title)) return false;
  const main = host.resolveMainAgent(agentId);
  if (main) refreshCloneAgentsMd(host, agentId, found.record.handle, main);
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
  const main = !host.isClosing() && p.channelId ? host.resolveMainAgent(p.agentId) : null;
  if (!main) return false;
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
    if (refChanged || purposeChanged) refreshCloneAgentsMd(host, p.agentId, handle, main);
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
  await launchCloneSession(host, { agentId: p.agentId, record, isCreate: true, initialPendingWake: true });
  host.onClonesChanged?.(p.agentId);
  void host.postCloneNoticeAndWake(
    p.agentId,
    record.handle,
    main.handle,
    `Started handling ${nextRef} (${purpose}) — let that clone own this thread without double-replying.`,
  );
  return true;
}

export async function launchCloneSession(
  host: CloneLifecycleHost,
  params: {
    agentId: string;
    record: LocalCloneRecord;
    isCreate: boolean;
    initialPendingWake: boolean;
  },
): Promise<void> {
  const { agentId, isCreate, initialPendingWake } = params;
  let record = params.record;
  const key = host.entryKey(agentId, record.handle);
  host.clearGcTimer(key);
  const startEpoch = host.clearEpochs.get(agentId) ?? 0;
  let voucher: VoucherRegistration | null = null;
  let ephemeralWorkDir: string | null = null;

  let resolveDone!: () => void;
  const inFlight: InFlightCloneStart = {
    pinned: Boolean(record.override),
    cancelled: false,
    pendingWake: initialPendingWake,
    rewakeAfterCancel: false,
    done: new Promise<void>((r) => { resolveDone = r; }),
  };
  host.inFlightStarts.set(key, inFlight);

  try {
    if (!isCreate) {
      while (host.inFlightHibernations.has(key)) {
        await host.inFlightHibernations.get(key)!.catch(() => {});
      }
      if (inFlight.cancelled || host.isClosing() || (host.clearEpochs.get(agentId) ?? 0) !== startEpoch) return;
      const latestRecord = host.store.getClone(agentId, record.handle);
      if (!latestRecord) return;
      record = latestRecord;
    }

    const main = host.resolveMainAgent(agentId);
    if (!main) {
      if (isCreate) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
      return;
    }

    const standingPrompt = buildCloneSystemPrompt({
      cloneHandle: record.handle,
      parentHandle: main.handle,
      purpose: record.purpose,
      ...(record.ownerDmRef ? { ownerDmRef: record.ownerDmRef } : {}),
      hostConfig: {
        ...main.hostConfig,
        agentHandle: `@${record.handle}`,
      },
    });

    const effectiveBackendId = record.override?.backendId ?? main.backendId;
    const effectiveHasCustomEndpoint = Boolean(
      main.hasCustomEndpoint && (!record.override || record.override.backendId === main.backendId),
    );
    const preLaunchAccountId = effectiveBackendId
      ? tryActiveAccountId(
          host.activeAccountIdFor,
          effectiveBackendId as BuiltinBackendId,
          effectiveHasCustomEndpoint,
        )
      : undefined;
    let resumeSessionId = !isCreate ? record.externalSessionId : undefined;
    if (
      resumeSessionId
      && effectiveBackendId
      && (
        record.backendId !== effectiveBackendId
        || (preLaunchAccountId !== undefined && isCloneAccountMismatch(record.accountId, preLaunchAccountId))
      )
    ) {
      host.store.setCloneExternalSessionId(agentId, record.handle, null);
      record = host.store.getClone(agentId, record.handle)!;
      resumeSessionId = undefined;
    }
    if (!resumeSessionId) clearCloneTokenCounter(host.eventHost, agentId, record.handle);

    let session!: CloneManagedSession;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      voucher = host.broker.mintClone(
        agentId,
        record.handle,
        main.runnerKey ?? "",
        main.capabilities,
        record.ownerDmChannelId ? { channelId: record.ownerDmChannelId, ref: record.ownerDmRef } : undefined,
      );
      ephemeralWorkDir = prepareCloneWorkspace(
        host.workspaceRootDir,
        agentId,
        record.handle,
        main.workingDirectory,
      );
      try {
        session = await host.openSession({
          agentId,
          clone: record,
          voucher,
          parentHandle: main.handle,
          workingDirectory: ephemeralWorkDir,
          standingPrompt,
          ...(resumeSessionId ? { resumeSessionId } : {}),
        });
        break;
      } catch (openErr) {
        if (voucher) { host.broker.revoke(voucher.voucher); voucher = null; }
        if (isCreate && !(inFlight.cancelled && host.store.hasAnyPersistedClone(agentId, record.handle))) {
          cleanupCloneWorkspace(ephemeralWorkDir);
        }
        ephemeralWorkDir = null;
        if (
          !isCreate
          && attempt === 0
          && resumeSessionId
          && !inFlight.cancelled
          && !host.isClosing()
          && (host.clearEpochs.get(agentId) ?? 0) === startEpoch
          && isResetRequiredError(openErr)
        ) {
          host.store.setCloneExternalSessionId(agentId, record.handle, null);
          clearCloneTokenCounter(host.eventHost, agentId, record.handle);
          record = host.store.getClone(agentId, record.handle)
            ?? { ...record, externalSessionId: undefined, backendId: undefined };
          resumeSessionId = undefined;
          continue;
        }
        throw openErr;
      }
    }

    if (
      inFlight.cancelled
      || host.isClosing()
      || (host.clearEpochs.get(agentId) ?? 0) !== startEpoch
      || !host.store.getClone(agentId, record.handle)
    ) {
      await session.close().catch(() => {});
      if (isCreate) {
        throw new LocalClonesError(409, "clone_cancelled", `local clone ${record.handle} was cancelled`);
      }
      if (voucher) { host.broker.revoke(voucher.voucher); voucher = null; }
      if (!host.isClosing() && !host.store.hasAnyPersistedClone(agentId, record.handle)) {
        cleanupCloneWorkspace(ephemeralWorkDir);
      }
      ephemeralWorkDir = null;
      return;
    }

    const resolvedBackendId = session.backendId ?? null;
    const entryHasCustomEndpoint = session.hasCustomEndpoint ?? effectiveHasCustomEndpoint;
    const postOpenAccountId = resolvedBackendId
      ? tryActiveAccountId(host.activeAccountIdFor, resolvedBackendId, entryHasCustomEndpoint)
      : undefined;
    const entryAccountId = session.accountId !== undefined
      ? session.accountId
      : effectiveBackendId
        ? (preLaunchAccountId ?? null)
        : (postOpenAccountId ?? null);
    const switchedDuringOpen = Boolean(
      resolvedBackendId && postOpenAccountId !== undefined && postOpenAccountId !== entryAccountId,
    );
    const entry: ActiveCloneEntry = {
      agentId,
      handle: record.handle,
      pinned: Boolean(record.override),
      voucher: voucher!.voucher,
      session,
      backendId: resolvedBackendId,
      accountId: entryAccountId,
      ...(entryHasCustomEndpoint ? { hasCustomEndpoint: true } : {}),
      ...(switchedDuringOpen ? { pendingAccountRollover: true } : {}),
      configuredModel: session.configuredModel ?? null,
      observedModel: null,
      ephemeralWorkDir: ephemeralWorkDir!,
      resumedFromSessionId: resumeSessionId ?? null,
      sessionEstablished: false,
      unsubscribe: () => {},
      busy: false,
      sessionActivity: null,
      steeringInFlight: false,
      steerReturnedWhileInFlight: false,
      inFlightReturnedSteerIds: new Set(),
      committedSteerReverts: [],
      workingReported: false,
      workingSince: null,
      turnStartedForCurrentSend: false,
      dirty: false,
      stopping: false,
      flushGen: 0,
      consecutiveSendFailures: 0,
      retryTimer: null,
      idleTimer: null,
      stuckTurnTimer: null,
      pendingCommit: null,
    };
    host.entries.set(key, entry);
    if (host.inFlightStarts.get(key) === inFlight) host.inFlightStarts.delete(key);
    entry.unsubscribe = session.onEvent((event) => handleCloneSessionEvent(host.eventHost, entry, event));
    armEntryIdleTimer(host.eventHost, entry);

    if (switchedDuringOpen) {
      if (inFlight.pendingWake) entry.dirty = true;
      host.eventHost.onCloneIdle(entry);
    } else if (inFlight.pendingWake) {
      host.wakeClone(agentId, record.handle);
    } else {
      armCloneGcTimer(host, agentId, record.handle);
    }
  } catch (err) {
    if (voucher && host.entries.get(key)?.voucher === voucher.voucher) host.entries.delete(key);
    if (voucher) host.broker.revoke(voucher.voucher);
    if (isCreate) {
      if (!(inFlight.cancelled && host.store.hasAnyPersistedClone(agentId, record.handle))) {
        host.store.deleteClone(agentId, record.handle);
        cleanupCloneWorkspace(ephemeralWorkDir);
      }
      throw err;
    }
    if (!host.isClosing() && !host.store.hasAnyPersistedClone(agentId, record.handle)) {
      cleanupCloneWorkspace(ephemeralWorkDir);
    }
    host.onError?.(agentId, record.handle, err);
    if (
      !inFlight.cancelled
      && !host.isClosing()
      && (host.clearEpochs.get(agentId) ?? 0) === startEpoch
      && host.store.getClone(agentId, record.handle)
    ) {
      const main = host.resolveMainAgent(agentId);
      if (main) {
        const msg = err instanceof Error ? err.message : String(err);
        await host.postCloneNoticeAndWake(
          agentId,
          record.handle,
          main.handle,
          `Local clone @${record.handle} failed to resume (${msg}).`,
        );
      }
    }
  } finally {
    if (host.inFlightStarts.get(key) === inFlight) host.inFlightStarts.delete(key);
    resolveDone();
    const shouldRewake = inFlight.rewakeAfterCancel
      && !host.isClosing()
      && !host.entries.has(key)
      && !host.inFlightStarts.has(key)
      && Boolean(host.store.getClone(agentId, record.handle));
    if (shouldRewake) {
      host.wakeClone(agentId, record.handle);
    } else if (
      !host.isClosing()
      && !host.entries.has(key)
      && !host.inFlightStarts.has(key)
      && !host.inFlightHibernations.has(key)
      && host.store.getClone(agentId, record.handle)
    ) {
      armCloneGcTimer(host, agentId, record.handle);
    }
  }
}

export function teardownCloneEntry(
  host: CloneLifecycleHost,
  entry: ActiveCloneEntry,
  opts: { mode: "hibernate" | "soft_delete" | "hard_delete" },
): Promise<void> {
  const key = host.entryKey(entry.agentId, entry.handle);
  const wasBusy = entry.busy;
  const wasReportedWorking = entry.workingReported;
  const isHardDelete = opts.mode === "hard_delete";
  const isHibernate = opts.mode === "hibernate";
  if (wasBusy && !entry.turnEndRecorded) {
    emitCloneTurnEnd(host.eventHost, entry, "lifecycle_reset");
  }
  entry.stopping = true;
  entry.busy = false;
  entry.sessionActivity = null;
  entry.steeringInFlight = false;
  entry.steerReturnedWhileInFlight = false;
  entry.inFlightReturnedSteerIds.clear();
  entry.committedSteerReverts.length = 0;
  entry.workingReported = false;
  entry.workingSince = null;
  entry.flushGen += 1;
  entry.pendingCommit = null;
  clearEntryTimers(entry);
  if (host.entries.get(key) === entry) host.entries.delete(key);
  if (isHardDelete) {
    entry.discardTokenReminder = true;
    host.store.deleteClone(entry.agentId, entry.handle);
    host.broker.revokeClone(entry.agentId, entry.handle);
    clearCloneTokenCounter(host.eventHost, entry.agentId, entry.handle);
  } else if (opts.mode === "soft_delete") {
    host.broker.revokeClone(entry.agentId, entry.handle);
  } else {
    host.store.setCloneStatus(entry.agentId, entry.handle, "idle");
    host.broker.revoke(entry.voucher);
  }
  if (wasReportedWorking) {
    host.onCloneActivityChange?.(
      {
        agentId: entry.agentId,
        cloneHandle: entry.handle,
        cloneKey: `clone:${entry.agentId}:${entry.handle}`,
        ...(entry.backendId ? { backendId: entry.backendId } : {}),
      },
      false,
    );
  } else if (isHibernate && !host.isClosing()) {
    host.onClonesChanged?.(entry.agentId);
  }
  const stopPromise: Promise<void> = Promise.resolve().then(async () => {
    try {
      await entry.session.close();
    } catch {
      // ignore close errors
    } finally {
      try { entry.unsubscribe(); } catch { /* ignore */ }
      if (isHardDelete) {
        const live = host.entries.get(key);
        if (
          (!live || live === entry)
          && !host.inFlightStarts.has(key)
          && !host.store.hasAnyPersistedClone(entry.agentId, entry.handle)
        ) {
          cleanupCloneWorkspace(entry.ephemeralWorkDir);
        }
      } else if (host.inFlightHibernations.get(key) === stopPromise) {
        host.inFlightHibernations.delete(key);
        if (!host.isClosing()) armCloneGcTimer(host, entry.agentId, entry.handle);
      }
      const set = host.inFlightStops.get(entry.agentId);
      if (set) {
        set.delete(stopPromise);
        if (set.size === 0) host.inFlightStops.delete(entry.agentId);
      }
    }
  });
  if (!isHardDelete) {
    host.inFlightHibernations.set(key, stopPromise);
  }
  let agentStops = host.inFlightStops.get(entry.agentId);
  if (!agentStops) {
    agentStops = new Set();
    host.inFlightStops.set(entry.agentId, agentStops);
  }
  agentStops.add(stopPromise);
  return stopPromise;
}

export function armCloneGcTimer(host: CloneLifecycleHost, agentId: string, handle: string): void {
  if (host.isClosing()) return;
  const key = host.entryKey(agentId, handle);
  host.clearGcTimer(key);
  const entry = host.entries.get(key);
  if (
    (entry && isCloneEntryWorking(entry))
    || host.inFlightStarts.has(key)
    || host.inFlightHibernations.has(key)
  ) return;
  const current = host.store.getClone(agentId, handle);
  if (!current) return;
  const expiryAt = computeCloneExpiryAt(current, host.inactivityDeleteMs, host.maxLifetimeMs);
  if (expiryAt === null) return;
  const delayMs = Math.max(0, expiryAt - Date.now());
  const safeDelayMs = Math.min(delayMs, MAX_TIMEOUT_MS);
  const timer = setTimeout(() => {
    host.gcTimers.delete(key);
    const live = host.entries.get(key);
    if (
      host.isClosing()
      || (live && isCloneEntryWorking(live))
      || host.inFlightStarts.has(key)
      || host.inFlightHibernations.has(key)
    ) {
      return;
    }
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
    const key = host.entryKey(agentId, clone.handle);
    const entry = host.entries.get(key);
    if (
      (entry && isCloneEntryWorking(entry))
      || host.inFlightStarts.has(key)
      || host.inFlightHibernations.has(key)
    ) continue;
    const expiryAt = computeCloneExpiryAt(clone, host.inactivityDeleteMs, host.maxLifetimeMs);
    if (expiryAt === null || now < expiryAt) continue;
    host.clearGcTimer(key);
    if (clone.ownerDmChannelId) {
      void host.deleteClone(agentId, clone.handle, { preserveOwnerDm: true }).catch(() => {});
    } else if (entry) {
      void host.hardDeleteClone(agentId, clone.handle).catch(() => {});
    } else {
      host.store.deleteClone(agentId, clone.handle);
      host.broker.revokeClone(agentId, clone.handle);
      clearCloneTokenCounter(host.eventHost, agentId, clone.handle);
      cleanupCloneWorkspace(cloneWorkspaceDir(host.workspaceRootDir, agentId, clone.handle));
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

export interface CloneRolloverResult {
  rolledOver: number;
  deferred: number;
  recovered: number;
}

function hibernateEntryForRollover(
  host: CloneLifecycleHost,
  entry: ActiveCloneEntry,
  hibernateEntry: (entry: ActiveCloneEntry) => Promise<void>,
  forceRewake = false,
): void {
  entry.pendingAccountRollover = false;
  entry.discardTokenReminder = true;
  const shouldRewake = entry.dirty || forceRewake;
  host.store.setCloneExternalSessionId(entry.agentId, entry.handle, null);
  clearCloneTokenCounter(host.eventHost, entry.agentId, entry.handle);
  void hibernateEntry(entry).then(() => {
    if (shouldRewake && !host.isClosing() && host.store.getClone(entry.agentId, entry.handle)) {
      host.wakeClone(entry.agentId, entry.handle);
    }
  });
}

export function rolloverIdleCloneSessions(
  host: CloneLifecycleHost,
  backends: readonly BuiltinBackendId[],
  hibernateEntry: (entry: ActiveCloneEntry) => Promise<void>,
): CloneRolloverResult {
  if (host.isClosing() || backends.length === 0) return { rolledOver: 0, deferred: 0, recovered: 0 };
  const targets = new Set<string>(backends);
  let rolledOver = 0;
  let deferred = 0;
  let recovered = 0;
  for (const entry of [...host.entries.values()]) {
    const bid = entry.backendId ?? undefined;
    if (entry.stopping || !usesManagedAccountPool(bid, targets, null, entry.hasCustomEndpoint)) continue;
    if (entry.steeringInFlight || isCloneEntryWorking(entry)) {
      entry.pendingAccountRollover = true;
      deferred += 1;
      continue;
    }
    const recover = consumeCloneRateLimitRecovery(host.eventHost, entry.agentId, entry.handle);
    if (recover) recovered += 1;
    hibernateEntryForRollover(host, entry, hibernateEntry, recover);
    rolledOver += 1;
  }
  const now = Date.now();
  for (const [key, rec] of [...(host.eventHost.rateLimitRecovery?.entries() ?? [])]) {
    if (rec.phase !== "pending_switch" || host.entries.has(key)) continue;
    if (!usesManagedAccountPool(rec.backendId, targets, null, rec.hasCustomEndpoint)) continue;
    const clone = host.store.getClone(rec.agentId, rec.handle);
    const expiryAt = clone ? computeCloneExpiryAt(clone, host.inactivityDeleteMs, host.maxLifetimeMs) : null;
    if (!clone || !host.resolveMainAgent(rec.agentId) || (expiryAt !== null && now >= expiryAt)) {
      host.eventHost.rateLimitRecovery?.delete(key);
      continue;
    }
    rec.phase = "pending_prompt";
    host.store.setCloneExternalSessionId(rec.agentId, rec.handle, null);
    clearCloneTokenCounter(host.eventHost, rec.agentId, rec.handle);
    host.wakeClone(rec.agentId, rec.handle);
    recovered += 1;
  }
  return { rolledOver, deferred, recovered };
}

export function handleCloneIdleRollover(
  host: CloneLifecycleHost,
  entry: ActiveCloneEntry,
  hibernateEntry: (entry: ActiveCloneEntry) => Promise<void>,
): boolean {
  if (!entry.pendingAccountRollover) return false;
  const recover = consumeCloneRateLimitRecovery(host.eventHost, entry.agentId, entry.handle);
  hibernateEntryForRollover(host, entry, hibernateEntry, recover);
  return true;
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
  const keyPrefix = `${agentId}::`;
  const pendingStarts: Promise<void>[] = [];
  for (const [key, inFlight] of host.inFlightStarts) {
    if (key.startsWith(keyPrefix)) {
      inFlight.cancelled = true;
      inFlight.rewakeAfterCancel = false;
      pendingStarts.push(inFlight.done.catch(() => {}));
    }
  }
  const active = [...host.entries.values()].filter((e) => e.agentId === agentId);
  const existingStops = [...(host.inFlightStops.get(agentId) ?? [])];
  const preservedHandles = host.store.listPreservedCloneHandles(agentId);
  const hadClones = host.store.listClones(agentId).length > 0 || active.length > 0;
  const stopPromises = active.map((entry) =>
    teardownCloneEntry(host, entry, { mode: "hard_delete" }),
  );
  host.broker.revokeAllClones(agentId);
  host.store.wipeAgent(agentId);
  clearTimerMapByPrefix(host.gcTimers, keyPrefix);
  clearAgentCloneEventMaps(host.eventHost, keyPrefix);
  await Promise.allSettled([...pendingStarts, ...stopPromises, ...existingStops]);
  const reboundDuringWipe = !hadMainAtStart && Boolean(host.resolveMainAgent(agentId));
  const hasNewEntries = [...host.entries.keys()].some((k) => k.startsWith(keyPrefix));
  const hasNewStarts = [...host.inFlightStarts.keys()].some((k) => k.startsWith(keyPrefix));
  const hasNewPersistedClones = host.store.listPreservedCloneHandles(agentId).length > 0;
  const superseded =
    host.clearEpochs.get(agentId) !== wipeEpoch
    || reboundDuringWipe
    || hasNewEntries
    || hasNewStarts
    || hasNewPersistedClones;
  if (!superseded) {
    clearTimerMapByPrefix(host.gcTimers, keyPrefix);
    host.store.wipeAgent(agentId);
    clearAgentCloneEventMaps(host.eventHost, keyPrefix);
    cleanupCloneWorkspace(cloneAgentWorkspaceDir(host.workspaceRootDir, agentId));
  } else {
    for (const handle of preservedHandles) {
      const key = host.entryKey(agentId, handle);
      if (
        !host.entries.has(key)
        && !host.inFlightStarts.has(key)
        && !host.store.hasAnyPersistedClone(agentId, handle)
      ) {
        cleanupCloneWorkspace(cloneWorkspaceDir(host.workspaceRootDir, agentId, handle));
      }
    }
  }
  if (hadClones && !host.isClosing()) {
    host.onClonesChanged?.(agentId);
  }
}
