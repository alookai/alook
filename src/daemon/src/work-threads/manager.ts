import * as os from "node:os";
import * as path from "node:path";
import {
  type AgentEvent,
  type BuiltinBackendId, type BuiltinBackendSpecs, type OpenSessionInput, type OpenSessionResult,
} from "@alook/agent-driver";
import {
  buildWorkThreadSystemPromptAppend,
  formatCanonicalRef,
  type LocalBridgeWorkFrame, type LocalBridgeWorkRespondRequest, type LocalBridgeWorkSendRequest,
  type LocalBridgeWorkSnapshotResponse, type LocalBridgeWorkSteerRequest, type LocalBridgeWorkStopRequest,
  type WorkHostCommand, type WorkReconcileActiveTurn,
  type WorkTurnTerminalStatus, type WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";
import type { ResolveAccountEnvFn } from "../accounts/account-store.js";
import { syncWorkThreadGuide, syncWorkThreadInlineHtmlGuide } from "../drivers/workspace-guides.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import type { Logger } from "../logger.js";
import { checkWorkCwd, listWorkDirs, removeScratchDir, resolveScratchDir, type WorkCwdCheckResult, type WorkListDirsResult } from "./cwd-check.js";
import { LocalWinCoordinator } from "./local-win-coordinator.js";
import {
  buildLocalWorkSnapshot, executeCancelUnsyncedLocalTurn, executeLocalWorkRespond,
  executeLocalWorkSend, executeLocalWorkSteer, executeLocalWorkStop, type LocalWinWorkHost,
} from "./local-win-handlers.js";
import {
  dispatchWorkRespond,
  dispatchWorkSteer,
  drainWorkPendingSteers,
  handleWorkSessionEvent,
  handleWorkStop,
  interruptOrEscalateWorkTurn,
  type ManagedWorkTurn,
  type ManagedThread,
  type WorkSession,
  type WorkTurnControlHost,
} from "./manager-turn-control.js";
import {
  addMapSet, buildEmptyWorkDoneFrame, buildWorkLiveSnapshot, buildWorkPendingSnapshot,
  buildWorkSessionMetaFrame, cancelAllWorkPendingInputs, clampModelId, deleteMapSet,
  enqueueWorkPendingInput, formatWorkPrompt, isBuiltinBackendId, normalizeEffort,
  openWorkDriverSession, removeWorkPendingInput,
  type PendingWorkInputState, type PendingWorkStartMeta, type WorkSessionSpec, type WorkThreadCliCredential,
} from "./session-helpers.js";
import { TurnStreamBridge } from "./turn-bridge.js";
import {
  SubagentTracker,
  shrinkReconcileFrame,
  type WorkThreadRuntimeAttribution,
  type WorkThreadTokenUsageEvent,
} from "./turn-telemetry.js";

const FORCE_STOP_MS = 3_000;
const SUBAGENT_DETAIL_FLUSH_MS = 500;
const AUTHORIZED_THREAD_TTL_MS = 5 * 60_000;

export type WorkThreadAuthResult =
  | { status: "authorized"; cwd: string | null }
  | { status: "unauthorized" }
  | { status: "unavailable" };

export type { WorkSession };
export type OpenWorkSessionFn = (input: OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId>) => Promise<OpenSessionResult<BuiltinBackendSpecs, BuiltinBackendId>>;
export type { WorkThreadCliCredential } from "./session-helpers.js";

export interface WorkThreadManagerOpts {
  sendFrame: (frame: WorkUplinkFrame) => void;
  scratchRootDir?: string; guidesDir?: string; cliCredential?: WorkThreadCliCredential;
  resolveAccountEnv?: ResolveAccountEnvFn;
  isRuntimeHealthy?: (backend: BuiltinBackendId) => boolean;
  ensureRuntimeHealthy?: (backend: BuiltinBackendId) => Promise<boolean>;
  openSession?: OpenWorkSessionFn;
  verifyWorkThread?: (channelId: string) => Promise<WorkThreadAuthResult>;
  onActivityChange?: (channelId: string, active: boolean, attribution?: WorkThreadRuntimeAttribution) => void;
  onTokenUsage?: (info: WorkThreadTokenUsageEvent) => void;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  onRuntimeError?: (info: {
    channelId: string;
    backendId: BuiltinBackendId;
    code: string;
    message: string;
    accountId: string | null;
  }) => void;
  maxSessions?: number; idleTimeoutMs?: number; stopGraceMs?: number; streamFlushMs?: number;
  cloudSyncFallbackMs?: number; terminalCacheTtlMs?: number;
  now?: () => number; logger?: Logger;
}

export class WorkThreadManager {
  private readonly isRuntimeHealthy: (backend: BuiltinBackendId) => boolean;
  private readonly guidesDir: string;
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly stopGraceMs: number;
  private readonly now: () => number;
  private readonly localWin: LocalWinCoordinator;
  private readonly turnControlHost: WorkTurnControlHost;
  private readonly sessions = new Map<string, ManagedThread>();
  private readonly authorizedThreads = new Map<string, { cwd: string | null; verifiedAt: number }>();
  private readonly ownerHandles = new Map<string, string>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly pendingStartTurns = new Map<string, Set<string>>();
  private readonly pendingStartMeta = new Map<string, PendingWorkStartMeta[]>();
  private readonly pendingStops = new Map<string, Set<string>>();
  private readonly pendingSteers = new Map<string, Array<Extract<WorkHostCommand, { type: "work:steer" }>>>();
  private readonly pendingAccountRollover = new Set<string>();
  private readonly inFlightOpens = new Set<Promise<void>>();
  private readonly stoppingSessions = new Map<string, Promise<void>>();
  private closing = false;
  private shutdownEntries: ManagedThread[] | null = null;

  constructor(private readonly opts: WorkThreadManagerOpts) {
    this.isRuntimeHealthy = opts.isRuntimeHealthy ?? (() => true);
    this.guidesDir = opts.guidesDir ?? path.join(os.homedir(), ".alook", "guides");
    this.maxSessions = opts.maxSessions ?? 32;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 30 * 60_000;
    this.stopGraceMs = opts.stopGraceMs ?? 5_000;
    this.now = opts.now ?? (() => Date.now());
    this.localWin = new LocalWinCoordinator({
      sendCloudFrame: opts.sendFrame,
      cloudSyncFallbackMs: opts.cloudSyncFallbackMs,
      terminalCacheTtlMs: opts.terminalCacheTtlMs,
      now: this.now,
    });
    this.turnControlHost = {
      sessions: this.sessions,
      pendingStartTurns: this.pendingStartTurns,
      pendingStops: this.pendingStops,
      pendingSteers: this.pendingSteers,
      localWin: this.localWin,
      stopGraceMs: this.stopGraceMs,
      logger: opts.logger,
      onTokenUsage: opts.onTokenUsage,
      onRuntimeError: opts.onRuntimeError,
      isClosing: () => this.closing,
      now: () => this.now(),
      sendEmptyDone: (channelId, turnId, status, extra) => this.sendEmptyDone(channelId, turnId, status, extra),
      enqueuePendingInput: (entry, turn, item) => this.enqueuePendingInput(entry, turn, item),
      removePendingInput: (entry, turn, predicate, emitFrame) => this.removePendingInput(entry, turn, predicate, emitFrame),
      cancelAllPendingInputs: (entry, turn, emitClear) => this.cancelAllPendingInputs(entry, turn, emitClear),
      emitSubagents: (entry, turn, immediate) => this.emitSubagents(entry, turn, immediate),
      emitSessionMeta: (entry, turnId) => this.emitSessionMeta(entry, turnId),
      settleOrDefer: (entry, turn, status, error) => this.settleOrDefer(entry, turn, status, error),
      settleTurn: (entry, turn, status, error) => this.settleTurn(entry, turn, status, error),
      scheduleIdleClose: (entry) => this.scheduleIdleClose(entry),
      clearIdleTimer: (entry) => this.clearIdleTimer(entry),
      trackStopping: (channelId, promise) => this.trackStopping(channelId, promise),
    };
  }

  subscribeLocalEvents(listener: (frame: LocalBridgeWorkFrame) => void): () => void {
    return this.localWin.subscribe(listener);
  }

  checkCwd(cwd: string): Promise<WorkCwdCheckResult> { return checkWorkCwd(cwd); }

  listDirs(prefix: string): Promise<WorkListDirsResult> { return listWorkDirs(prefix); }

  async authorizeLocalSend(
    channelId: string,
    requestedCwd: string | null | undefined,
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    if (this.closing) return { ok: false, status: 503, error: "Alook on this machine is shutting down." };
    const normalizedRequested = requestedCwd?.trim() || null;
    const cached = this.authorizedThreads.get(channelId);
    if (
      cached
      && this.now() - cached.verifiedAt < AUTHORIZED_THREAD_TTL_MS
      && cached.cwd === normalizedRequested
    ) {
      return { ok: true };
    }
    if (!this.opts.verifyWorkThread) {
      return { ok: false, status: 403, error: "Work thread is not authorized on this machine" };
    }
    let verified: WorkThreadAuthResult;
    try {
      verified = await this.opts.verifyWorkThread(channelId);
    } catch {
      return { ok: false, status: 503, error: "Unable to verify work thread authorization" };
    }
    if (verified.status === "unauthorized") {
      this.authorizedThreads.delete(channelId);
      return { ok: false, status: 403, error: "Work thread is not authorized on this machine" };
    }
    if (verified.status === "unavailable") {
      return { ok: false, status: 503, error: "Unable to verify work thread authorization" };
    }
    const serverCwd = verified.cwd?.trim() || null;
    this.authorizedThreads.set(channelId, { cwd: serverCwd, verifiedAt: this.now() });
    if (normalizedRequested !== serverCwd) {
      return { ok: false, status: 403, error: "Work thread directory mismatch" };
    }
    return { ok: true };
  }

  handleLocalSend(req: LocalBridgeWorkSendRequest) {
    return executeLocalWorkSend(this.localHost(), this.localWin, req);
  }

  async ensureRuntimeHealthy(backend: string): Promise<boolean> {
    if (!isBuiltinBackendId(backend)) return false;
    if (this.isRuntimeHealthy(backend)) return true;
    return this.opts.ensureRuntimeHealthy ? await this.opts.ensureRuntimeHealthy(backend) : false;
  }

  handleLocalSteer(req: LocalBridgeWorkSteerRequest) {
    return executeLocalWorkSteer(this.localHost(), this.localWin, req);
  }

  handleLocalRespond(req: LocalBridgeWorkRespondRequest) {
    return executeLocalWorkRespond(this.localHost(), this.localWin, req);
  }

  handleLocalStop(req: LocalBridgeWorkStopRequest) {
    return executeLocalWorkStop(this.localHost(), req);
  }

  ackLocalTurnSync(channelId: string, turnId: string): boolean {
    return this.localWin.ackSync(channelId, turnId);
  }

  cancelUnsyncedLocalTurn(channelId: string, turnId: string): boolean {
    return executeCancelUnsyncedLocalTurn(this.localHost(), this.localWin, channelId, turnId);
  }

  getLocalSnapshot(channelId: string): LocalBridgeWorkSnapshotResponse {
    return buildLocalWorkSnapshot(this.localHost(), this.localWin, channelId);
  }

  getThreadRuntimeAttribution(channelId: string): WorkThreadRuntimeAttribution | null {
    const entry = this.sessions.get(channelId);
    return entry ? { backendId: entry.spec.runtime, model: entry.resolvedModel ?? entry.spec.model } : null;
  }

  recordTurnAttachment(channelId: string, attachmentId: string): void {
    const turn = this.sessions.get(channelId)?.activeTurn;
    if (!turn || turn.settled) return;
    const id = attachmentId.trim();
    if (!id || turn.attachmentIds.includes(id) || turn.attachmentIds.length >= 10) return;
    turn.attachmentIds.push(id);
  }

  consumeTurnAttachments(channelId: string, attachmentIds: readonly string[]): void {
    const turn = this.sessions.get(channelId)?.activeTurn;
    if (!turn || turn.settled || turn.attachmentIds.length === 0 || attachmentIds.length === 0) return;
    const consumed = new Set(attachmentIds.map((id) => id.trim()).filter(Boolean));
    if (consumed.size === 0) return;
    turn.attachmentIds = turn.attachmentIds.filter((id) => !consumed.has(id));
  }

  private localHost(): LocalWinWorkHost {
    return {
      isClosing: () => this.closing,
      isRuntimeHealthy: (backend) => this.isRuntimeHealthy(backend),
      now: () => this.now(),
      getActiveTurnState: (channelId) => {
        const turn = this.sessions.get(channelId)?.activeTurn;
        return turn ? { turnId: turn.turnId, settled: turn.settled, stopRequested: turn.stopRequested, hasPendingInput: (id) => turn.pendingInputs.some((i) => i.payload.requestId === id) } : null;
      },
      getPendingStartTurnIds: (channelId) => this.pendingStartTurns.get(channelId),
      hasPendingStop: (channelId, turnId) => Boolean(this.pendingStops.get(channelId)?.has(turnId)),
      getLiveSnapshot: (channelId) => {
        const entry = this.sessions.get(channelId);
        const turn = entry?.activeTurn;
        if (entry && turn && !turn.settled && !this.localWin.isCancelledUnsynced(channelId, turn.turnId)) return buildWorkLiveSnapshot(entry, turn);
        const meta = this.pendingStartMeta.get(channelId)?.find((m) => !this.localWin.isCancelledUnsynced(channelId, m.turnId));
        if (meta) return buildWorkPendingSnapshot(channelId, meta);
        return null;
      },
      startLocalSend: (cmd) => {
        const startMeta = this.registerPendingStart(cmd);
        void this.runPendingSend(cmd, startMeta).catch((err) => {
          this.opts.logger?.warn("local work send failed", { channelId: cmd.channelId, turnId: cmd.turnId, error: err instanceof Error ? err.message : String(err) });
        });
      },
      dispatchLocalSteer: (cmd) => { void dispatchWorkSteer(this.turnControlHost, cmd); },
      dispatchLocalRespond: (cmd) => { void dispatchWorkRespond(this.turnControlHost, cmd); },
      dispatchStop: (channelId, turnId) => { void handleWorkStop(this.turnControlHost, channelId, turnId); },
    };
  }

  async handleCommand(cmd: WorkHostCommand): Promise<void> {
    if (this.closing) return;
    if (cmd.type === "work:check_cwd") {
      const r = await checkWorkCwd(cmd.cwd);
      if (this.closing) return;
      this.opts.sendFrame({ type: "work:check_cwd_result", requestId: cmd.requestId, ok: r.ok, exists: r.exists, isGitRepo: r.isGitRepo, gitBranch: r.gitBranch, ...(r.error ? { error: r.error } : {}) });
      return;
    }
    if (cmd.type === "work:list_dirs") {
      const r = await listWorkDirs(cmd.prefix);
      if (this.closing) return;
      this.opts.sendFrame({ type: "work:list_dirs_result", requestId: cmd.requestId, ok: r.ok, baseDir: r.baseDir, entries: r.entries, ...(r.error ? { error: r.error } : {}) });
      return;
    }
    if (cmd.type === "work:session_close") {
      if (cmd.cleanupScratch === true) {
        this.authorizedThreads.delete(cmd.channelId);
      }
      return this.serialize(cmd.channelId, () =>
        this.closeSession(cmd.channelId, "owner_request", { cleanupScratch: cmd.cleanupScratch === true }),
      );
    }
    if (cmd.type === "work:stop") return handleWorkStop(this.turnControlHost, cmd.channelId, cmd.turnId);
    if (cmd.type === "work:steer") return this.handleSteer(cmd);
    if (cmd.type === "work:respond") return this.handleRespond(cmd);
    this.authorizedThreads.set(cmd.channelId, {
      cwd: cmd.cwd?.trim() || null,
      verifiedAt: this.now(),
    });
    if (this.localWin.isKnownLocalTurn(cmd.channelId, cmd.turnId)) {
      this.localWin.ackSync(cmd.channelId, cmd.turnId);
      return;
    }
    this.localWin.clearTerminalForChannel(cmd.channelId);
    const startMeta = this.registerPendingStart(cmd);
    await this.runPendingSend(cmd, startMeta);
  }

  private registerPendingStart(cmd: Extract<WorkHostCommand, { type: "work:send" }>): PendingWorkStartMeta {
    const startedAtMs = this.now();
    const startMeta: PendingWorkStartMeta = {
      turnId: cmd.turnId,
      runtime: cmd.runtime,
      model: clampModelId(cmd.model),
      effort: isBuiltinBackendId(cmd.runtime) ? normalizeEffort(cmd.runtime, cmd.effort) : null,
      startedAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
    };
    addMapSet(this.pendingStartTurns, cmd.channelId, cmd.turnId);
    this.pushPendingStartMeta(cmd.channelId, startMeta);
    return startMeta;
  }

  private async runPendingSend(cmd: Extract<WorkHostCommand, { type: "work:send" }>, startMeta: PendingWorkStartMeta): Promise<void> {
    try {
      await this.serialize(cmd.channelId, () => this.handleSend(cmd, startMeta));
    } finally {
      this.removePendingStartMeta(cmd.channelId, startMeta);
      deleteMapSet(this.pendingStartTurns, cmd.channelId, cmd.turnId);
      deleteMapSet(this.pendingStops, cmd.channelId, cmd.turnId);
      const active = this.sessions.get(cmd.channelId)?.activeTurn;
      if (!active || active.turnId !== cmd.turnId || active.settled) {
        this.pendingSteers.delete(`${cmd.channelId}:${cmd.turnId}`);
      }
    }
  }

  private emitWorkFrame(frame: LocalBridgeWorkFrame): void {
    this.localWin.emitFrame(frame);
  }

  private pushPendingStartMeta(channelId: string, meta: PendingWorkStartMeta, toFront = false): void {
    const queue = this.pendingStartMeta.get(channelId) ?? [];
    if (queue.includes(meta)) return;
    if (toFront) queue.unshift(meta);
    else queue.push(meta);
    this.pendingStartMeta.set(channelId, queue);
  }

  private removePendingStartMeta(channelId: string, meta: PendingWorkStartMeta): void {
    const queue = this.pendingStartMeta.get(channelId);
    if (!queue) return;
    const idx = queue.indexOf(meta);
    if (idx >= 0) queue.splice(idx, 1);
    if (queue.length === 0) this.pendingStartMeta.delete(channelId);
  }

  buildReconcileFrame(): Extract<WorkUplinkFrame, { type: "work:reconcile" }> {
    const activeTurns: WorkReconcileActiveTurn[] = [];
    const warmChannelIds: string[] = [];
    const coveredChannels = new Set<string>();
    const pendingDoneTurns = this.localWin.getPendingDoneTurns();
    const pendingDoneChannels = new Set(pendingDoneTurns.map((t) => t.channelId));
    for (const entry of this.sessions.values()) {
      const turn = entry.activeTurn;
      if (turn && !turn.settled) {
        if (!this.localWin.isCancelledUnsynced(entry.channelId, turn.turnId)) {
          coveredChannels.add(entry.channelId);
          if (activeTurns.length < 64) {
            activeTurns.push(buildWorkLiveSnapshot(entry, turn));
          }
        }
      } else if (!entry.closing && entry.started && !this.pendingStartMeta.has(entry.channelId) && !pendingDoneChannels.has(entry.channelId) && warmChannelIds.length < 64) {
        warmChannelIds.push(entry.channelId.slice(0, 128));
      }
    }
    for (const [channelId, queue] of this.pendingStartMeta) {
      const meta = queue.find((m) => !this.localWin.isCancelledUnsynced(channelId, m.turnId));
      if (!meta || coveredChannels.has(channelId) || activeTurns.length >= 64) continue;
      coveredChannels.add(channelId);
      activeTurns.push(buildWorkPendingSnapshot(channelId, meta));
    }
    for (const pending of pendingDoneTurns) {
      if (coveredChannels.has(pending.channelId) || activeTurns.length >= 64) continue;
      coveredChannels.add(pending.channelId);
      activeTurns.push(pending);
    }
    return shrinkReconcileFrame({
      type: "work:reconcile",
      activeTurns,
      ...(warmChannelIds.length > 0 ? { warmChannelIds } : {}),
    });
  }

  beginShutdown(): void {
    if (this.closing) return;
    this.closing = true;
    this.shutdownEntries = [...this.sessions.values()];
    this.sessions.clear();
    const settledTurns = new Set<string>();
    for (const entry of this.shutdownEntries) {
      this.clearIdleTimer(entry);
      if (entry.activeTurn && !entry.activeTurn.settled) {
        settledTurns.add(`${entry.channelId}:${entry.activeTurn.turnId}`);
        this.settleTurn(entry, entry.activeTurn, "interrupted");
      }
    }
    for (const [channelId, turnIds] of this.pendingStartTurns) {
      for (const turnId of turnIds) {
        if (!settledTurns.has(`${channelId}:${turnId}`)) this.sendEmptyDone(channelId, turnId, "interrupted");
      }
    }
    this.pendingStartTurns.clear();
    this.pendingStartMeta.clear();
    this.pendingSteers.clear();
    this.ownerHandles.clear();
    this.localWin.clearOnShutdown();
  }

  rolloverIdleSessions(backends: readonly BuiltinBackendId[]): void {
    if (this.closing || backends.length === 0) return;
    const targets = new Set<BuiltinBackendId>(backends);
    this.localWin.forgetExternalSessionsByRuntime(targets);
    for (const [channelId, entry] of this.sessions) {
      if (!targets.has(entry.spec.runtime)) continue;
      if (entry.activeTurn && !entry.activeTurn.settled) {
        this.pendingAccountRollover.add(channelId);
        continue;
      }
      this.pendingAccountRollover.delete(channelId);
      void this.serialize(channelId, async () => {
        const current = this.sessions.get(channelId);
        if (current === entry && (!current.activeTurn || current.activeTurn.settled)) {
          await this.closeSession(channelId, "reset");
        }
      });
    }
  }

  async closeAll(): Promise<void> {
    this.beginShutdown();
    const entries = this.shutdownEntries ?? [];
    this.shutdownEntries = null;
    const drain = async () => {
      await Promise.allSettled([...entries.map((e) => e.session.stop({ reason: "shutdown", forceAfterMs: FORCE_STOP_MS })), ...this.inFlightOpens, ...this.stoppingSessions.values()]);
      await Promise.allSettled([...this.stoppingSessions.values()]);
    };
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      drain(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, FORCE_STOP_MS + 2_000); timer.unref?.(); }),
    ]);
    if (timer) clearTimeout(timer);
  }

  private sendEmptyDone(channelId: string, turnId: string, status: WorkTurnTerminalStatus, extra?: { error?: string; entry?: ManagedThread; durationMs?: number }): void {
    this.emitWorkFrame(buildEmptyWorkDoneFrame(channelId, turnId, status, extra));
  }

  private rememberOwnerHandle(channelId: string, handle: string): void {
    this.ownerHandles.delete(channelId);
    while (this.ownerHandles.size >= 64) {
      const oldest = this.ownerHandles.keys().next().value;
      if (oldest === undefined) break;
      this.ownerHandles.delete(oldest);
    }
    this.ownerHandles.set(channelId, handle);
  }

  private resolveGuidePath(sync: (guidesDir: string) => string, label: string): string | null {
    try {
      return sync(this.guidesDir);
    } catch (err) {
      this.opts.logger?.warn(`failed to sync work thread ${label} guide`, {
        guidesDir: this.guidesDir,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  private async handleSend(cmd: Extract<WorkHostCommand, { type: "work:send" }>, startMeta: PendingWorkStartMeta): Promise<void> {
    if (this.closing) return;
    const fail = (error: string) => this.sendEmptyDone(cmd.channelId, cmd.turnId, "failed", { error });
    if (!isBuiltinBackendId(cmd.runtime)) return fail(`Runtime "${cmd.runtime}" is not available on this machine`);
    if (!this.isRuntimeHealthy(cmd.runtime)) {
      const healed = await this.ensureRuntimeHealthy(cmd.runtime);
      if (this.closing) return;
      if (!healed && !this.isRuntimeHealthy(cmd.runtime)) {
        return fail(`Runtime "${cmd.runtime}" is not available on this machine`);
      }
    }
    let resolvedCwd: string; let gitBranch: string | null = null;
    if (cmd.cwd?.trim()) {
      const checked = await checkWorkCwd(cmd.cwd);
      if (!checked.ok || !checked.resolvedPath) return fail(checked.error ?? `Directory not found: ${cmd.cwd}`);
      resolvedCwd = checked.resolvedPath; gitBranch = checked.gitBranch;
    } else {
      try { resolvedCwd = resolveScratchDir(cmd.channelId, this.opts.scratchRootDir); }
      catch (err) { return fail(err instanceof Error ? err.message : "Failed to prepare scratch directory"); }
    }
    const inlineHtmlGuidePath = this.resolveGuidePath(syncWorkThreadInlineHtmlGuide, "inline HTML");
    const workThreadGuidePath = this.resolveGuidePath(syncWorkThreadGuide, "CLI");
    const ownerHandle = cmd.ownerHandle?.trim();
    if (ownerHandle) this.rememberOwnerHandle(cmd.channelId, ownerHandle);
    const effectiveOwnerHandle = ownerHandle || this.ownerHandles.get(cmd.channelId) || null;
    const workThreadRef = formatCanonicalRef({ type: "work_thread", workThreadId: cmd.channelId }) ?? undefined;
    const customSystemPrompt = cmd.systemPromptAppend?.trim() || null;
    const spec: WorkSessionSpec = {
      runtime: cmd.runtime, cwd: resolvedCwd, model: clampModelId(cmd.model),
      effort: normalizeEffort(cmd.runtime, cmd.effort),
      customSystemPrompt,
      systemPromptAppend: customSystemPrompt
        || buildWorkThreadSystemPromptAppend({
          ...(inlineHtmlGuidePath ? { inlineHtmlGuidePath } : {}),
          ...(workThreadGuidePath ? { workThreadGuidePath } : {}),
          ...(workThreadRef ? { workThreadRef } : {}),
          ...(effectiveOwnerHandle ? { ownerHandle: effectiveOwnerHandle } : {}),
          ...(cmd.runtime ? { runtime: cmd.runtime } : {}),
        }),
    };
    await this.stoppingSessions.get(cmd.channelId)?.catch(() => {});
    if (this.closing) return;
    let entry = this.sessions.get(cmd.channelId);
    if (entry?.activeTurn && !entry.activeTurn.settled) return entry.activeTurn.turnId === cmd.turnId ? undefined : fail("Thread already has an active turn");
    if (entry) this.clearIdleTimer(entry);
    let resumeSessionId = cmd.externalSessionId?.trim() || undefined;
    if (!entry && !resumeSessionId) {
      resumeSessionId = this.localWin.getCachedExternalSession(cmd.channelId, spec.runtime, spec.cwd) ?? undefined;
    }
    if (entry) {
      const sameModel = entry.spec.model === spec.model || (spec.model !== null && entry.resolvedModel === spec.model);
      const samePromptBase = entry.spec.customSystemPrompt === spec.customSystemPrompt;
      const sameBase = entry.spec.runtime === spec.runtime && entry.spec.cwd === spec.cwd && sameModel && samePromptBase;
      if (sameBase && entry.spec.effort !== spec.effort) {
        const res = await entry.session.updateSettings?.({ reasoningEffort: spec.effort }).catch(() => null);
        if (this.closing) return;
        if (this.sessions.get(cmd.channelId) !== entry) {
          resumeSessionId = entry.externalSessionId ?? resumeSessionId;
          entry = undefined;
        } else if (res && (res.status === "applied" || res.status === "acknowledged")) {
          entry.spec = { ...entry.spec, effort: spec.effort };
        } else {
          resumeSessionId = entry.externalSessionId ?? resumeSessionId;
          await this.closeSession(cmd.channelId, "reset");
          entry = undefined;
        }
      } else if (!sameBase) {
        const canResume = entry.spec.runtime === spec.runtime && entry.spec.cwd === spec.cwd && samePromptBase;
        resumeSessionId = canResume ? (entry.externalSessionId ?? resumeSessionId) : undefined;
        await this.closeSession(cmd.channelId, "reset"); entry = undefined;
      }
      if (this.closing) return;
    }
    const { startedAt, startedAtMs } = startMeta;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (this.closing) return;
        if (!entry) {
          this.emitWorkFrame({
            type: "work:session",
            channelId: cmd.channelId.slice(0, 128),
            turnId: cmd.turnId.slice(0, 128),
            ...(gitBranch !== null ? { gitBranch } : {}),
            sessionPhase: "starting",
          });
          await this.evictIdleIfAtCapacity(cmd.channelId);
          if (this.closing) return;
          const openPromise = this.openSession(cmd.channelId, spec, gitBranch, resumeSessionId);
          const tracked = openPromise.then(async (res) => {
            if (this.closing && res.ok) {
              const stopTask = res.entry.session.stop({ reason: "shutdown", forceAfterMs: FORCE_STOP_MS }).then(() => undefined, () => undefined);
              this.trackStopping(cmd.channelId, stopTask);
              await stopTask;
            }
          }, () => undefined);
          this.inFlightOpens.add(tracked);
          let opened: Awaited<typeof openPromise>;
          try { opened = await openPromise; } finally { void tracked.finally(() => this.inFlightOpens.delete(tracked)); }
          if (this.closing) return;
          if (!opened.ok) return fail(opened.error);
          entry = opened.entry;
          this.sessions.set(cmd.channelId, entry);
          this.pumpEvents(entry);
        } else {
          entry.gitBranch = gitBranch;
        }
        this.clearIdleTimer(entry);
        entry.lastActivityAt = this.now();
        if (deleteMapSet(this.pendingStops, cmd.channelId, cmd.turnId)) {
          this.sendEmptyDone(cmd.channelId, cmd.turnId, "interrupted", { entry });
          if (!entry.started) await this.closeSession(cmd.channelId, "owner_request");
          else this.scheduleIdleClose(entry);
          return;
        }
        const activeTurn: ManagedWorkTurn = {
          turnId: cmd.turnId, startedAt, startedAtMs, firstOutputAtMs: null, admitting: true, drainingSteers: false, pendingSettlement: null, stopRequested: false, stopTimer: null, settled: false,
          sessionPhase: entry.started ? "running" : "starting", compacting: false, pendingInputs: [], usage: null, attachmentIds: [],
          subagents: new SubagentTracker(), subagentTimer: null,
          bridge: new TurnStreamBridge({ channelId: cmd.channelId, turnId: cmd.turnId, runtime: spec.runtime, cwd: resolvedCwd, emitStream: (f) => this.emitWorkFrame(f), flushIntervalMs: this.opts.streamFlushMs, now: this.now }),
        };
        entry.activeTurn = activeTurn;
        this.removePendingStartMeta(cmd.channelId, startMeta);
        this.opts.onActivityChange?.(cmd.channelId, true, { backendId: entry.spec.runtime, model: entry.resolvedModel ?? entry.spec.model });
        this.emitSessionMeta(entry, cmd.turnId);
        const msg = {
          id: cmd.turnId,
          kind: "user" as const,
          text: formatWorkPrompt(cmd.prompt, cmd.attachments, cmd.sender),
        };
        let receipt: Awaited<ReturnType<WorkSession["start"]>>;
        try { receipt = entry.started ? await entry.session.send(msg) : await entry.session.start(msg); }
        catch (err) {
          if (!activeTurn.settled) {
            if (activeTurn.stopRequested) this.settleTurn(entry, activeTurn, "interrupted");
            else { this.clearTurn(entry, activeTurn, true); if (!this.closing) fail(err instanceof Error ? err.message : "Turn start failed"); }
          }
          if (!entry.started) await this.closeSession(cmd.channelId, "owner_request"); else this.scheduleIdleClose(entry);
          return;
        }
        if (activeTurn.settled) return;
        if (this.closing) { this.clearTurn(entry, activeTurn, true); return; }
        if (receipt.status !== "accepted" && receipt.status !== "queued") {
          const errCode = "error" in receipt && receipt.error ? receipt.error.code : undefined;
          if (attempt === 0 && !entry.started && resumeSessionId && errCode === "reset_required" && !activeTurn.stopRequested) {
            this.localWin.forgetExternalSession(cmd.channelId);
            this.pushPendingStartMeta(cmd.channelId, startMeta, true);
            this.clearTurn(entry, activeTurn, true, true);
            await this.closeSession(cmd.channelId, "reset");
            if (this.closing) return;
            entry = undefined; resumeSessionId = undefined;
            continue;
          }
          if (activeTurn.stopRequested) this.settleTurn(entry, activeTurn, "interrupted");
          else {
            this.clearTurn(entry, activeTurn, true);
            const reason = "reason" in receipt && receipt.reason ? receipt.reason : receipt.status;
            fail("error" in receipt && receipt.error ? receipt.error.message : `Turn rejected (${reason})`);
          }
          if (!entry.started) await this.closeSession(cmd.channelId, "owner_request"); else this.scheduleIdleClose(entry);
          return;
        }
        entry.started = true;
        activeTurn.admitting = false;
        if (activeTurn.pendingSettlement) {
          const d = activeTurn.pendingSettlement;
          this.settleTurn(entry, activeTurn, d.status, d.error);
          if (this.sessions.get(cmd.channelId) === entry) this.scheduleIdleClose(entry);
        } else if (activeTurn.stopRequested) {
          await interruptOrEscalateWorkTurn(this.turnControlHost, entry, activeTurn);
        } else {
          if (activeTurn.sessionPhase === "starting") {
            activeTurn.sessionPhase = activeTurn.pendingInputs.length > 0 ? "waiting_input" : activeTurn.compacting ? "compacting" : "running";
            this.emitSessionMeta(entry, activeTurn.turnId);
          }
          void drainWorkPendingSteers(this.turnControlHost, entry, activeTurn);
        }
        return;
      }
    } finally {
      this.removePendingStartMeta(cmd.channelId, startMeta);
    }
  }

  private async handleSteer(cmd: Extract<WorkHostCommand, { type: "work:steer" }>): Promise<void> {
    if (this.closing) return;
    if (!formatWorkPrompt(cmd.prompt, cmd.attachments).trim()) return;
    if (!this.localWin.markSteerFirstSeen(cmd.channelId, cmd.turnId, cmd.steerId)) return;
    await dispatchWorkSteer(this.turnControlHost, cmd);
  }

  private async handleRespond(cmd: Extract<WorkHostCommand, { type: "work:respond" }>): Promise<void> {
    if (this.closing || this.localWin.hasSeenRespond(cmd.channelId, cmd.turnId, cmd.requestId)) return;
    await dispatchWorkRespond(this.turnControlHost, cmd);
  }

  private trackStopping(channelId: string, promise: Promise<void>): void {
    const prev = this.stoppingSessions.get(channelId);
    const combined = prev ? prev.then(() => promise) : promise;
    this.stoppingSessions.set(channelId, combined);
    void combined.finally(() => { if (this.stoppingSessions.get(channelId) === combined) this.stoppingSessions.delete(channelId); });
  }

  private async openSession(channelId: string, spec: WorkSessionSpec, gitBranch: string | null, resumeSessionId?: string): Promise<{ ok: true; entry: ManagedThread } | { ok: false; error: string }> {
    try {
      let accountId: string | null = null;
      const opened = await openWorkDriverSession({
        channelId,
        spec,
        resumeSessionId,
        cliCredential: this.opts.cliCredential,
        resolveAccountEnv: this.opts.resolveAccountEnv,
        onAccountResolved: (id) => { accountId = id; },
        openSession: this.opts.openSession,
      });
      if (!opened.ok) return { ok: false, error: opened.error.message };
      return { ok: true, entry: { channelId, session: opened.session, spec, accountId, started: false, externalSessionId: resumeSessionId ?? null, resolvedModel: spec.model, gitBranch, activeTurn: null, lastActivityAt: this.now(), idleTimer: null, closing: false } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Failed to open session" };
    }
  }

  private pumpEvents(entry: ManagedThread): void {
    void (async () => {
      try {
        for await (const event of entry.session.events as AsyncIterable<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>>) {
          if (this.sessions.get(entry.channelId) !== entry) break;
          handleWorkSessionEvent(this.turnControlHost, entry, event);
        }
      } catch (err) {
        if (this.sessions.get(entry.channelId) === entry && entry.activeTurn && !entry.activeTurn.settled) {
          this.settleOrDefer(entry, entry.activeTurn, entry.activeTurn.stopRequested ? "interrupted" : "failed", err instanceof Error ? err.message : "Event stream failed");
        }
      } finally {
        if (this.sessions.get(entry.channelId) === entry) {
          if (entry.activeTurn && !entry.activeTurn.settled) this.settleOrDefer(entry, entry.activeTurn, entry.activeTurn.stopRequested ? "interrupted" : "failed", "Runtime closed before turn completed");
          this.clearIdleTimer(entry);
          this.sessions.delete(entry.channelId);
          this.ownerHandles.delete(entry.channelId);
        }
      }
    })();
  }

  private enqueuePendingInput(entry: ManagedThread, turn: ManagedWorkTurn, item: PendingWorkInputState): void {
    enqueueWorkPendingInput(entry, turn, item, (frame) => this.emitWorkFrame(frame));
  }

  private removePendingInput(
    entry: ManagedThread,
    turn: ManagedWorkTurn,
    predicate: (item: PendingWorkInputState) => boolean,
    emitFrame: boolean,
  ): PendingWorkInputState | null {
    return removeWorkPendingInput(entry, turn, predicate, emitFrame, (frame) => this.emitWorkFrame(frame), () => this.emitSessionMeta(entry, turn.turnId));
  }

  private cancelAllPendingInputs(entry: ManagedThread, turn: ManagedWorkTurn, emitClear: boolean): void {
    cancelAllWorkPendingInputs(entry, turn, emitClear, (frame) => this.emitWorkFrame(frame));
  }

  private emitSubagents(entry: ManagedThread, turn: ManagedWorkTurn, immediate: boolean): void {
    if (immediate || (this.opts.streamFlushMs ?? 60) <= 0) {
      if (turn.subagentTimer) { clearTimeout(turn.subagentTimer); turn.subagentTimer = null; }
      this.emitSessionMeta(entry, turn.turnId);
      return;
    }
    if (turn.subagentTimer) return;
    turn.subagentTimer = setTimeout(() => {
      turn.subagentTimer = null;
      if (!turn.settled && entry.activeTurn === turn) this.emitSessionMeta(entry, turn.turnId);
    }, SUBAGENT_DETAIL_FLUSH_MS);
    turn.subagentTimer.unref?.();
  }

  private emitSessionMeta(entry: ManagedThread, turnId: string): void {
    const frame = buildWorkSessionMetaFrame(entry, turnId);
    if (frame) this.emitWorkFrame(frame);
  }

  private settleOrDefer(entry: ManagedThread, turn: ManagedWorkTurn, status: WorkTurnTerminalStatus, error?: string): void {
    if (turn.settled) return;
    if (turn.admitting) { turn.pendingSettlement ??= { status, error }; return; }
    this.settleTurn(entry, turn, status, error);
  }

  private clearTurn(entry: ManagedThread, turn: ManagedWorkTurn, disposeBridge: boolean, preservePendingSteers = false): void {
    this.cancelAllPendingInputs(entry, turn, false);
    turn.attachmentIds.length = 0;
    turn.admitting = false; turn.settled = true; turn.pendingSettlement = null;
    if (turn.stopTimer) { clearTimeout(turn.stopTimer); turn.stopTimer = null; }
    if (turn.subagentTimer) { clearTimeout(turn.subagentTimer); turn.subagentTimer = null; }
    if (!preservePendingSteers) this.pendingSteers.delete(`${entry.channelId}:${turn.turnId}`);
    if (disposeBridge) turn.bridge.dispose();
    if (entry.activeTurn === turn) { entry.activeTurn = null; this.opts.onActivityChange?.(entry.channelId, false, { backendId: entry.spec.runtime, model: entry.resolvedModel ?? entry.spec.model }); }
  }

  private settleTurn(entry: ManagedThread, turn: ManagedWorkTurn, status: WorkTurnTerminalStatus, error?: string): void {
    if (turn.settled) return;
    const durationMs = Math.max(0, Math.round(this.now() - turn.startedAtMs));
    const ttftMs = turn.firstOutputAtMs !== null ? Math.max(0, Math.round(turn.firstOutputAtMs - turn.startedAtMs)) : undefined;
    try { this.opts.onOpTelemetry?.({ kind: "operation", name: "daemon.work_ttft", surface: entry.spec.runtime, target: this.localWin.isKnownLocalTurn(entry.channelId, turn.turnId) ? "local" : "cloud", outcome: status === "completed" ? "ok" : status === "interrupted" ? "cancelled" : "error", ...(ttftMs !== undefined ? { durationMs: ttftMs } : {}) }); } catch {}
    const done = turn.bridge.buildDoneFrame({
      status, resolvedModel: entry.resolvedModel, resolvedEffort: entry.spec.effort,
      gitBranch: entry.gitBranch, externalSessionId: entry.externalSessionId,
      ...(turn.usage ? { usage: turn.usage } : {}),
      ...(turn.attachmentIds.length > 0 ? { attachmentIds: turn.attachmentIds.slice() } : {}),
      durationMs,
      error,
    });
    this.clearTurn(entry, turn, false);
    deleteMapSet(this.pendingStartTurns, entry.channelId, turn.turnId);
    deleteMapSet(this.pendingStops, entry.channelId, turn.turnId);
    this.emitWorkFrame(done);
    if (this.pendingAccountRollover.delete(entry.channelId) && !this.closing) {
      void this.serialize(entry.channelId, async () => {
        const current = this.sessions.get(entry.channelId);
        if (current === entry && (!current.activeTurn || current.activeTurn.settled)) {
          await this.closeSession(entry.channelId, "reset");
        }
      });
    }
  }

  private async closeSession(
    channelId: string,
    reason: "owner_request" | "idle_timeout" | "reset",
    options?: { cleanupScratch?: boolean },
  ): Promise<void> {
    const entry = this.sessions.get(channelId);
    if (!entry) {
      if (reason === "owner_request" || reason === "reset") this.localWin.forgetExternalSession(channelId);
      if (reason === "owner_request") {
        this.ownerHandles.delete(channelId);
        this.opts.cliCredential?.broker.revokeWorkThread(channelId);
        if (options?.cleanupScratch) removeScratchDir(channelId, this.opts.scratchRootDir);
      }
      return;
    }
    if (reason === "owner_request" || reason === "reset") {
      this.localWin.forgetExternalSession(channelId);
    } else if (entry.externalSessionId) {
      this.localWin.rememberExternalSession(channelId, entry.spec.runtime, entry.spec.cwd, entry.externalSessionId);
    }
    this.sessions.delete(channelId); this.clearIdleTimer(entry); entry.closing = true;
    if (reason === "owner_request" || reason === "idle_timeout") {
      this.ownerHandles.delete(channelId);
    }
    if (reason === "owner_request") {
      this.opts.cliCredential?.broker.revokeWorkThread(channelId);
    }
    if (entry.activeTurn && !entry.activeTurn.settled && !entry.activeTurn.admitting) this.settleTurn(entry, entry.activeTurn, "interrupted");
    else if (entry.activeTurn && !entry.activeTurn.settled) this.cancelAllPendingInputs(entry, entry.activeTurn, false);
    const stopTask = entry.session.stop({ reason, forceAfterMs: FORCE_STOP_MS }).then(() => undefined, (err) => {
      this.opts.logger?.warn("work thread stop failed", { channelId, error: err instanceof Error ? err.message : String(err) });
    });
    this.trackStopping(channelId, stopTask);
    await stopTask;
    if (reason === "owner_request" && options?.cleanupScratch) {
      removeScratchDir(channelId, this.opts.scratchRootDir);
    }
  }

  private async evictIdleIfAtCapacity(excludeChannelId: string): Promise<void> {
    while (!this.closing && this.sessions.size >= this.maxSessions) {
      let oldest: ManagedThread | null = null;
      for (const c of this.sessions.values()) {
        if (c.channelId !== excludeChannelId && !this.locks.has(c.channelId) && (!c.activeTurn || c.activeTurn.settled) && (!oldest || c.lastActivityAt < oldest.lastActivityAt)) oldest = c;
      }
      if (!oldest) break;
      const target = oldest;
      await this.serialize(target.channelId, async () => {
        if (this.sessions.get(target.channelId) === target && (!target.activeTurn || target.activeTurn.settled)) {
          await this.closeSession(target.channelId, "idle_timeout");
        }
      });
    }
  }

  private scheduleIdleClose(entry: ManagedThread): void {
    this.clearIdleTimer(entry);
    if (this.closing || entry.closing || this.idleTimeoutMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (this.sessions.get(entry.channelId) === entry && (!entry.activeTurn || entry.activeTurn.settled)) {
        void this.serialize(entry.channelId, async () => {
          if (this.sessions.get(entry.channelId) === entry && (!entry.activeTurn || entry.activeTurn.settled)) {
            await this.closeSession(entry.channelId, "idle_timeout");
          }
        });
      }
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private clearIdleTimer(entry: ManagedThread): void {
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
  }

  private async serialize(channelId: string, fn: () => Promise<void>): Promise<void> {
    const prev = this.locks.get(channelId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((r) => { release = r; });
    const tail = prev.catch(() => {}).then(() => current);
    this.locks.set(channelId, tail);
    await prev.catch(() => {});
    try { await fn(); } finally { release(); if (this.locks.get(channelId) === tail) this.locks.delete(channelId); }
  }
}
