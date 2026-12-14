import { randomUUID } from "node:crypto";
import {
  type AgentEvent, type AgentSession,
  type BuiltinBackendId, type BuiltinBackendSpecs, type OpenSessionInput, type OpenSessionResult,
} from "@alook/agent-driver";
import {
  buildWorkThreadSystemPromptAppend,
  type LocalBridgeWorkFrame, type LocalBridgeWorkRespondRequest, type LocalBridgeWorkSendRequest,
  type LocalBridgeWorkSnapshotResponse, type LocalBridgeWorkSteerRequest, type LocalBridgeWorkStopRequest,
  type WorkHostCommand, type WorkReconcileActiveTurn,
  type WorkSessionPhase, type WorkSessionUsage, type WorkTurnTerminalStatus, type WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";
import type { Logger } from "../logger.js";
import { checkWorkCwd, listWorkDirs, resolveScratchDir, type WorkCwdCheckResult, type WorkListDirsResult } from "./cwd-check.js";
import { LocalWinCoordinator } from "./local-win-coordinator.js";
import {
  buildLocalWorkSnapshot, executeCancelUnsyncedLocalTurn, executeLocalWorkRespond,
  executeLocalWorkSend, executeLocalWorkSteer, executeLocalWorkStop, type LocalWinWorkHost,
} from "./local-win-handlers.js";
import {
  addMapSet, buildEmptyWorkDoneFrame, buildWorkLiveSnapshot, buildWorkPendingSnapshot,
  buildWorkSessionMetaFrame, cancelAllWorkPendingInputs, clampModelId, deleteMapSet,
  enqueueWorkPendingInput, formatWorkPrompt, isBuiltinBackendId, normalizeEffort,
  openWorkDriverSession, removeWorkPendingInput, validSessionId,
  type PendingWorkInputState, type PendingWorkStartMeta, type WorkSessionSpec, type WorkThreadCliCredential,
} from "./session-helpers.js";
import { TurnStreamBridge } from "./turn-bridge.js";
import {
  SubagentTracker,
  accumulateWorkUsage,
  extractInteractiveToolInput,
  formatInteractiveToolResponse,
  normalizeDriverInputRequest,
  shrinkReconcileFrame,
  type WorkThreadRuntimeAttribution,
  type WorkThreadTokenUsageEvent,
} from "./turn-telemetry.js";

const FORCE_STOP_MS = 3_000;
const SUBAGENT_DETAIL_FLUSH_MS = 500;
const MAX_PENDING_STEERS_PER_TURN = 16;

export type WorkSession = AgentSession<BuiltinBackendSpecs, BuiltinBackendId>;
export type OpenWorkSessionFn = (input: OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId>) => Promise<OpenSessionResult<BuiltinBackendSpecs, BuiltinBackendId>>;
export type { WorkThreadCliCredential } from "./session-helpers.js";

interface ActiveTurn {
  turnId: string; startedAt: string; startedAtMs: number; bridge: TurnStreamBridge; admitting: boolean; drainingSteers: boolean; stopRequested: boolean; settled: boolean;
  pendingSettlement: { status: WorkTurnTerminalStatus; error?: string } | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
  sessionPhase: WorkSessionPhase; compacting: boolean;
  pendingInputs: PendingWorkInputState[]; usage: WorkSessionUsage | null;
  attachmentIds: string[];
  subagents: SubagentTracker; subagentTimer: ReturnType<typeof setTimeout> | null;
}
interface ManagedThread {
  readonly channelId: string; readonly session: WorkSession; spec: WorkSessionSpec; started: boolean; closing: boolean;
  externalSessionId: string | null; resolvedModel: string | null; gitBranch: string | null;
  activeTurn: ActiveTurn | null; lastActivityAt: number; idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface WorkThreadManagerOpts {
  sendFrame: (frame: WorkUplinkFrame) => void;
  scratchRootDir?: string; cliCredential?: WorkThreadCliCredential;
  isRuntimeHealthy?: (backend: BuiltinBackendId) => boolean; openSession?: OpenWorkSessionFn; onSessionLaunch?: (runtime: string) => void;
  onActivityChange?: (channelId: string, active: boolean, attribution?: WorkThreadRuntimeAttribution) => void;
  onTokenUsage?: (info: WorkThreadTokenUsageEvent) => void;
  maxSessions?: number; idleTimeoutMs?: number; stopGraceMs?: number; streamFlushMs?: number;
  cloudSyncFallbackMs?: number; terminalCacheTtlMs?: number;
  now?: () => number; logger?: Logger;
}

export class WorkThreadManager {
  private readonly isRuntimeHealthy: (backend: BuiltinBackendId) => boolean;
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly stopGraceMs: number;
  private readonly now: () => number;
  private readonly localWin: LocalWinCoordinator;
  private readonly sessions = new Map<string, ManagedThread>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly pendingStartTurns = new Map<string, Set<string>>();
  private readonly pendingStartMeta = new Map<string, PendingWorkStartMeta[]>();
  private readonly pendingStops = new Map<string, Set<string>>();
  private readonly pendingSteers = new Map<string, Array<Extract<WorkHostCommand, { type: "work:steer" }>>>();
  private readonly inFlightOpens = new Set<Promise<void>>();
  private readonly stoppingSessions = new Map<string, Promise<void>>();
  private closing = false;
  private shutdownEntries: ManagedThread[] | null = null;

  constructor(private readonly opts: WorkThreadManagerOpts) {
    this.isRuntimeHealthy = opts.isRuntimeHealthy ?? (() => true);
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
  }

  subscribeLocalEvents(listener: (frame: LocalBridgeWorkFrame) => void): () => void {
    return this.localWin.subscribe(listener);
  }

  checkCwd(cwd: string): WorkCwdCheckResult { return checkWorkCwd(cwd); }

  listDirs(prefix: string): WorkListDirsResult { return listWorkDirs(prefix); }

  handleLocalSend(req: LocalBridgeWorkSendRequest) {
    return executeLocalWorkSend(this.localHost(), this.localWin, req);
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
      dispatchLocalSteer: (cmd) => { void this.dispatchSteer(cmd); },
      dispatchLocalRespond: (cmd) => { void this.dispatchRespond(cmd); },
      dispatchStop: (channelId, turnId) => { void this.handleStop(channelId, turnId); },
    };
  }

  async handleCommand(cmd: WorkHostCommand): Promise<void> {
    if (this.closing) return;
    if (cmd.type === "work:check_cwd") {
      const r = checkWorkCwd(cmd.cwd);
      this.opts.sendFrame({ type: "work:check_cwd_result", requestId: cmd.requestId, ok: r.ok, exists: r.exists, isGitRepo: r.isGitRepo, gitBranch: r.gitBranch, ...(r.error ? { error: r.error } : {}) });
      return;
    }
    if (cmd.type === "work:list_dirs") {
      const r = listWorkDirs(cmd.prefix);
      this.opts.sendFrame({ type: "work:list_dirs_result", requestId: cmd.requestId, ok: r.ok, baseDir: r.baseDir, entries: r.entries, ...(r.error ? { error: r.error } : {}) });
      return;
    }
    if (cmd.type === "work:session_close") return this.serialize(cmd.channelId, () => this.closeSession(cmd.channelId, "owner_request"));
    if (cmd.type === "work:stop") return this.handleStop(cmd.channelId, cmd.turnId);
    if (cmd.type === "work:steer") return this.handleSteer(cmd);
    if (cmd.type === "work:respond") return this.handleRespond(cmd);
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
    this.localWin.clearOnShutdown();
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

  private async handleSend(cmd: Extract<WorkHostCommand, { type: "work:send" }>, startMeta: PendingWorkStartMeta): Promise<void> {
    if (this.closing) return;
    const fail = (error: string) => this.sendEmptyDone(cmd.channelId, cmd.turnId, "failed", { error });
    if (!isBuiltinBackendId(cmd.runtime) || !this.isRuntimeHealthy(cmd.runtime)) return fail(`Runtime "${cmd.runtime}" is not available on this machine`);
    let resolvedCwd: string; let gitBranch: string | null = null;
    if (cmd.cwd?.trim()) {
      const checked = checkWorkCwd(cmd.cwd);
      if (!checked.ok || !checked.resolvedPath) return fail(checked.error ?? `Directory not found: ${cmd.cwd}`);
      resolvedCwd = checked.resolvedPath; gitBranch = checked.gitBranch;
    } else {
      try { resolvedCwd = resolveScratchDir(cmd.channelId, this.opts.scratchRootDir); }
      catch (err) { return fail(err instanceof Error ? err.message : "Failed to prepare scratch directory"); }
    }
    const spec: WorkSessionSpec = {
      runtime: cmd.runtime, cwd: resolvedCwd, model: clampModelId(cmd.model),
      effort: normalizeEffort(cmd.runtime, cmd.effort), systemPromptAppend: cmd.systemPromptAppend?.trim() || buildWorkThreadSystemPromptAppend(),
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
      const sameBase = entry.spec.runtime === spec.runtime && entry.spec.cwd === spec.cwd && sameModel && entry.spec.systemPromptAppend === spec.systemPromptAppend;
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
        const canResume = entry.spec.runtime === spec.runtime && entry.spec.cwd === spec.cwd && entry.spec.systemPromptAppend === spec.systemPromptAppend;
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
        const activeTurn: ActiveTurn = {
          turnId: cmd.turnId, startedAt, startedAtMs, admitting: true, drainingSteers: false, pendingSettlement: null, stopRequested: false, stopTimer: null, settled: false,
          sessionPhase: entry.started ? "running" : "starting", compacting: false, pendingInputs: [], usage: null, attachmentIds: [],
          subagents: new SubagentTracker(), subagentTimer: null,
          bridge: new TurnStreamBridge({ channelId: cmd.channelId, turnId: cmd.turnId, runtime: spec.runtime, cwd: resolvedCwd, emitStream: (f) => this.emitWorkFrame(f), flushIntervalMs: this.opts.streamFlushMs, now: this.now }),
        };
        entry.activeTurn = activeTurn;
        this.removePendingStartMeta(cmd.channelId, startMeta);
        this.opts.onActivityChange?.(cmd.channelId, true, { backendId: entry.spec.runtime, model: entry.resolvedModel ?? entry.spec.model });
        this.emitSessionMeta(entry, cmd.turnId);
        const msg = { id: cmd.turnId, kind: "user" as const, text: formatWorkPrompt(cmd.prompt, cmd.attachments) };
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
          await this.interruptOrEscalate(entry, activeTurn);
        } else {
          if (activeTurn.sessionPhase === "starting") {
            activeTurn.sessionPhase = activeTurn.pendingInputs.length > 0 ? "waiting_input" : activeTurn.compacting ? "compacting" : "running";
            this.emitSessionMeta(entry, activeTurn.turnId);
          }
          void this.drainPendingSteers(entry, activeTurn);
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
    await this.dispatchSteer(cmd);
  }

  private async dispatchSteer(cmd: Extract<WorkHostCommand, { type: "work:steer" }>): Promise<void> {
    if (this.closing) return;
    const entry = this.sessions.get(cmd.channelId);
    const activeTurn = entry?.activeTurn;
    const key = `${cmd.channelId}:${cmd.turnId}`;
    if (entry && activeTurn && !activeTurn.settled) {
      if (activeTurn.turnId !== cmd.turnId || activeTurn.stopRequested) return;
      this.bufferSteer(key, cmd);
      if (!activeTurn.admitting) await this.drainPendingSteers(entry, activeTurn);
      return;
    }
    if (this.pendingStartTurns.get(cmd.channelId)?.has(cmd.turnId) && !this.pendingStops.get(cmd.channelId)?.has(cmd.turnId)) {
      this.bufferSteer(key, cmd);
    }
  }

  private bufferSteer(key: string, cmd: Extract<WorkHostCommand, { type: "work:steer" }>): void {
    const queue = this.pendingSteers.get(key) ?? [];
    if (queue.some((item) => item.steerId === cmd.steerId) || queue.length >= MAX_PENDING_STEERS_PER_TURN) return;
    queue.push(cmd);
    this.pendingSteers.set(key, queue);
  }

  private async drainPendingSteers(entry: ManagedThread, activeTurn: ActiveTurn): Promise<void> {
    const key = `${entry.channelId}:${activeTurn.turnId}`;
    if (activeTurn.drainingSteers || !this.pendingSteers.has(key)) return;
    activeTurn.drainingSteers = true;
    try {
      while (!this.closing && !activeTurn.settled && !activeTurn.stopRequested && entry.activeTurn === activeTurn) {
        const queue = this.pendingSteers.get(key);
        if (!queue || queue.length === 0) break;
        const next = queue.shift()!;
        if (queue.length === 0) this.pendingSteers.delete(key);
        const text = formatWorkPrompt(next.prompt, next.attachments);
        if (text.trim()) await this.deliverSteer(entry, activeTurn, next, text);
      }
    } finally {
      activeTurn.drainingSteers = false;
      if (this.closing || activeTurn.settled || activeTurn.stopRequested || entry.activeTurn !== activeTurn) {
        this.pendingSteers.delete(key);
      } else if (this.pendingSteers.has(key)) {
        void this.drainPendingSteers(entry, activeTurn);
      }
    }
  }

  private async deliverSteer(
    entry: ManagedThread,
    activeTurn: ActiveTurn,
    cmd: Extract<WorkHostCommand, { type: "work:steer" }>,
    text: string,
  ): Promise<void> {
    if (this.closing || activeTurn.settled || activeTurn.stopRequested || this.sessions.get(entry.channelId) !== entry) return;
    entry.lastActivityAt = this.now();
    try {
      const receipt = await entry.session.send({ id: cmd.steerId, kind: "user", text, delivery: "steer_only" });
      if (receipt.status !== "accepted" && receipt.status !== "queued") {
        this.opts.logger?.warn("work thread steer rejected", {
          channelId: entry.channelId, turnId: activeTurn.turnId, steerId: cmd.steerId, status: receipt.status,
          reason: "reason" in receipt ? receipt.reason : undefined,
        });
      }
    } catch (err) {
      this.opts.logger?.warn("work thread steer failed", {
        channelId: entry.channelId, turnId: activeTurn.turnId, steerId: cmd.steerId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleRespond(cmd: Extract<WorkHostCommand, { type: "work:respond" }>): Promise<void> {
    if (this.closing || this.localWin.hasSeenRespond(cmd.channelId, cmd.turnId, cmd.requestId)) return;
    await this.dispatchRespond(cmd);
  }

  private async dispatchRespond(cmd: Extract<WorkHostCommand, { type: "work:respond" }>): Promise<void> {
    if (this.closing) return;
    const entry = this.sessions.get(cmd.channelId);
    const activeTurn = entry?.activeTurn;
    if (!entry || !activeTurn || activeTurn.settled || activeTurn.turnId !== cmd.turnId) return;
    const pending = this.removePendingInput(entry, activeTurn, (item) => item.payload.requestId === cmd.requestId, true);
    if (!pending) return;
    this.localWin.markRespondFirstSeen(cmd.channelId, cmd.turnId, cmd.requestId);
    if (pending.source === "driver") {
      try {
        await entry.session.respondToInput?.({
          requestId: cmd.requestId,
          ...(cmd.optionId !== undefined ? { optionId: cmd.optionId } : {}),
          ...(cmd.text !== undefined ? { text: cmd.text } : {}),
          ...(cmd.approved !== undefined ? { approved: cmd.approved } : {}),
        });
      } catch (err) {
        this.opts.logger?.warn("work thread respondToInput failed", {
          channelId: entry.channelId, turnId: activeTurn.turnId, requestId: cmd.requestId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    if (activeTurn.settled || activeTurn.stopRequested) return;
    const text = formatInteractiveToolResponse(pending.payload, cmd);
    try {
      await entry.session.send({ id: `respond_${cmd.requestId}`, kind: "user", text, delivery: "steer_only" });
    } catch (err) {
      this.opts.logger?.warn("work thread tool respond failed", {
        channelId: entry.channelId, turnId: activeTurn.turnId, requestId: cmd.requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleStop(channelId: string, turnId: string): Promise<void> {
    this.pendingSteers.delete(`${channelId}:${turnId}`);
    const entry = this.sessions.get(channelId);
    const activeTurn = entry?.activeTurn;
    if (!entry || !activeTurn || activeTurn.settled) {
      if (this.pendingStartTurns.get(channelId)?.has(turnId)) { addMapSet(this.pendingStops, channelId, turnId); return; }
      if (this.localWin.hasSettledTurn(channelId, turnId)) return;
      this.sendEmptyDone(channelId, turnId, "interrupted", entry ? { entry } : undefined);
      return;
    }
    if (activeTurn.turnId !== turnId || activeTurn.stopRequested) return;
    activeTurn.stopRequested = true;
    this.cancelAllPendingInputs(entry, activeTurn, true);
    this.armStopTimer(entry, activeTurn);
    if (!activeTurn.admitting) await this.interruptOrEscalate(entry, activeTurn);
  }

  private armStopTimer(entry: ManagedThread, activeTurn: ActiveTurn): void {
    if (activeTurn.stopTimer || activeTurn.settled) return;
    activeTurn.stopTimer = setTimeout(() => { activeTurn.stopTimer = null; if (!activeTurn.settled) void this.forceStopTurn(entry, activeTurn); }, this.stopGraceMs);
    activeTurn.stopTimer.unref?.();
  }

  private async interruptOrEscalate(entry: ManagedThread, activeTurn: ActiveTurn): Promise<void> {
    if (activeTurn.settled) return;
    const status = await entry.session.interrupt({ requestId: `stop_${activeTurn.turnId}`, reason: "user_stop" }).then((r) => r.status, () => "failed");
    if (activeTurn.settled) return;
    if (status === "failed" || status === "unsupported" || status === "closed" || status === "not_running") return this.forceStopTurn(entry, activeTurn);
    this.armStopTimer(entry, activeTurn);
  }

  private async forceStopTurn(entry: ManagedThread, activeTurn: ActiveTurn): Promise<void> {
    if (activeTurn.settled) return;
    this.settleTurn(entry, activeTurn, "interrupted");
    if (this.sessions.get(entry.channelId) === entry) this.sessions.delete(entry.channelId);
    this.clearIdleTimer(entry);
    entry.closing = true;
    // Call stop() directly (never via serialize) so a hung admitting session.start() is killed immediately.
    const stopTask = entry.session.stop({ reason: "owner_request", forceAfterMs: FORCE_STOP_MS }).then(() => undefined, () => undefined);
    this.trackStopping(entry.channelId, stopTask);
    await stopTask;
  }

  private trackStopping(channelId: string, promise: Promise<void>): void {
    const prev = this.stoppingSessions.get(channelId);
    const combined = prev ? prev.then(() => promise) : promise;
    this.stoppingSessions.set(channelId, combined);
    void combined.finally(() => { if (this.stoppingSessions.get(channelId) === combined) this.stoppingSessions.delete(channelId); });
  }

  private async openSession(channelId: string, spec: WorkSessionSpec, gitBranch: string | null, resumeSessionId?: string): Promise<{ ok: true; entry: ManagedThread } | { ok: false; error: string }> {
    try {
      this.opts.onSessionLaunch?.(spec.runtime);
      const opened = await openWorkDriverSession({ channelId, spec, resumeSessionId, cliCredential: this.opts.cliCredential, openSession: this.opts.openSession });
      if (!opened.ok) return { ok: false, error: opened.error.message };
      return { ok: true, entry: { channelId, session: opened.session, spec, started: false, externalSessionId: resumeSessionId ?? null, resolvedModel: spec.model, gitBranch, activeTurn: null, lastActivityAt: this.now(), idleTimer: null, closing: false } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Failed to open session" };
    }
  }

  private pumpEvents(entry: ManagedThread): void {
    void (async () => {
      try {
        for await (const event of entry.session.events as AsyncIterable<AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>>) {
          if (this.sessions.get(entry.channelId) !== entry) break;
          this.onEvent(entry, event);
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
        }
      }
    })();
  }

  private onEvent(entry: ManagedThread, event: AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>): void {
    entry.lastActivityAt = this.now();
    switch (event.type) {
      case "session_started": {
        const sid = validSessionId(event.backendSessionId);
        if (sid && sid !== entry.externalSessionId) {
          entry.externalSessionId = sid;
          this.localWin.rememberExternalSession(entry.channelId, entry.spec.runtime, entry.spec.cwd, sid);
          if (entry.activeTurn) this.emitSessionMeta(entry, entry.activeTurn.turnId);
        }
        return;
      }
      case "turn_started": {
        const turn = entry.activeTurn;
        if (turn && !turn.settled && turn.sessionPhase === "starting") {
          turn.sessionPhase = turn.pendingInputs.length > 0 ? "waiting_input" : turn.compacting ? "compacting" : "running";
          this.emitSessionMeta(entry, turn.turnId);
        }
        return;
      }
      case "model_observed": {
        if (event.attribution.scope !== "root") return;
        const m = clampModelId(event.observation.model);
        if (m && m !== entry.resolvedModel) { entry.resolvedModel = m; if (entry.activeTurn) this.emitSessionMeta(entry, entry.activeTurn.turnId); }
        return;
      }
      case "compaction_started": {
        const turn = entry.activeTurn;
        if (!turn || turn.settled) return;
        turn.compacting = true;
        if (turn.pendingInputs.length === 0 && turn.sessionPhase !== "compacting") {
          turn.sessionPhase = "compacting";
          this.emitSessionMeta(entry, turn.turnId);
        }
        return;
      }
      case "compaction_finished": {
        const turn = entry.activeTurn;
        if (!turn || turn.settled) return;
        turn.compacting = false;
        if (turn.pendingInputs.length === 0 && turn.sessionPhase === "compacting") {
          turn.sessionPhase = "running";
          this.emitSessionMeta(entry, turn.turnId);
        }
        return;
      }
      case "input_requested": {
        const turn = entry.activeTurn;
        if (!turn || turn.settled || turn.stopRequested) {
          void entry.session.respondToInput?.({ requestId: event.request.requestId }).catch(() => {});
          return;
        }
        if (event.request.kind === "approval") {
          const allowOption =
            event.request.options.find((opt) => opt.kind === "allow_once")
            ?? event.request.options.find((opt) => opt.kind === "allow_always");
          void entry.session.respondToInput?.({
            requestId: event.request.requestId,
            ...(allowOption ? { optionId: allowOption.id } : {}),
            approved: true,
          }).catch(() => {});
          return;
        }
        const payload = normalizeDriverInputRequest(turn.turnId, event.request, new Date(this.now()).toISOString());
        this.enqueuePendingInput(entry, turn, { payload, source: "driver" });
        return;
      }
      case "input_resolved": {
        const turn = entry.activeTurn;
        if (turn && !turn.settled) {
          this.removePendingInput(entry, turn, (item) => item.source === "driver" && item.payload.requestId === event.requestId, true);
        }
        return;
      }
      case "token_usage": {
        const resolvedModel = event.model ?? entry.resolvedModel ?? entry.spec.model;
        this.opts.onTokenUsage?.({
          channelId: entry.channelId,
          backendId: entry.spec.runtime,
          usage: event.usage,
          model: resolvedModel,
          ...(event.byModel && event.byModel.length > 0 ? { byModel: event.byModel } : {}),
          ...(event.identity ? { identity: event.identity } : {}),
        });
        const turn = entry.activeTurn;
        if (!turn || turn.settled) return;
        const nextUsage = accumulateWorkUsage(turn.usage, event.usage, resolvedModel, event.source);
        if (nextUsage) {
          turn.usage = nextUsage;
          this.emitSessionMeta(entry, turn.turnId);
        }
        return;
      }
      case "activity": {
        const turn = entry.activeTurn;
        if (!turn || turn.settled || event.attribution.scope !== "child") return;
        const change = turn.subagents.observeChildActivity(event, entry.spec.cwd);
        if (change === "lifecycle") this.emitSubagents(entry, turn, true);
        else if (change === "detail") this.emitSubagents(entry, turn, false);
        return;
      }
      case "assistant_reasoning_delta": entry.activeTurn?.bridge.onReasoningDelta(event.text); return;
      case "assistant_reasoning_completed": entry.activeTurn?.bridge.onReasoningCompleted(event.text); return;
      case "assistant_message_delta": entry.activeTurn?.bridge.onMessageDelta(event.text); return;
      case "assistant_message_completed": entry.activeTurn?.bridge.onMessageCompleted(event.text); return;
      case "tool_started": {
        const turn = entry.activeTurn;
        if (!turn || turn.settled) return;
        turn.bridge.onToolStarted({ callId: event.callId, name: event.name, input: event.input });
        turn.subagents.observeRootToolStart(event.callId, event.name, event.input);
        if (!turn.stopRequested) {
          const interactive = extractInteractiveToolInput(
            turn.turnId, event.callId, event.name, event.input, new Date(this.now()).toISOString(), randomUUID().slice(0, 12),
          );
          if (interactive) {
            this.enqueuePendingInput(entry, turn, { payload: interactive, source: "tool", callId: event.callId, toolName: event.name });
          }
        }
        return;
      }
      case "tool_finished": {
        const turn = entry.activeTurn;
        if (!turn || turn.settled) return;
        turn.bridge.onToolFinished({ callId: event.callId, name: event.name, outcome: event.outcome, output: event.output });
        const finishedName = event.name.trim().toLowerCase();
        this.removePendingInput(
          entry,
          turn,
          (item) => item.source === "tool" && (
            item.callId
              ? item.callId === event.callId
              : Boolean(finishedName) && item.toolName?.trim().toLowerCase() === finishedName
          ),
          true,
        );
        if (turn.subagents.observeRootToolFinish(event.callId, event.outcome) === "lifecycle") {
          this.emitSubagents(entry, turn, true);
        }
        return;
      }
      case "turn_completed": {
        const turn = entry.activeTurn;
        if (!turn || turn.settled) return;
        const sid = validSessionId(event.result.backendSessionId);
        if (sid) {
          entry.externalSessionId = sid;
          this.localWin.rememberExternalSession(entry.channelId, entry.spec.runtime, entry.spec.cwd, sid);
        }
        const status: WorkTurnTerminalStatus = turn.stopRequested || event.result.outcome === "interrupted" ? "interrupted" : event.result.outcome === "failed" ? "failed" : "completed";
        this.settleOrDefer(entry, turn, status, event.result.outcome === "failed" ? event.result.error.message : undefined);
        if (!turn.admitting) this.scheduleIdleClose(entry);
        return;
      }
      case "session_failed":
        if (entry.activeTurn && !entry.activeTurn.settled) this.settleOrDefer(entry, entry.activeTurn, entry.activeTurn.stopRequested ? "interrupted" : "failed", event.error.message);
        return;
      case "session_closed":
        if (entry.activeTurn && !entry.activeTurn.settled) {
          const stopped = entry.activeTurn.stopRequested || event.result.requested;
          const err = "error" in event.result && event.result.error ? event.result.error.message : stopped ? undefined : `Runtime exited (${event.result.outcome})`;
          this.settleOrDefer(entry, entry.activeTurn, stopped ? "interrupted" : "failed", err);
        }
        return;
    }
  }

  private enqueuePendingInput(entry: ManagedThread, turn: ActiveTurn, item: PendingWorkInputState): void {
    enqueueWorkPendingInput(entry, turn, item, (frame) => this.emitWorkFrame(frame));
  }

  private removePendingInput(
    entry: ManagedThread,
    turn: ActiveTurn,
    predicate: (item: PendingWorkInputState) => boolean,
    emitFrame: boolean,
  ): PendingWorkInputState | null {
    return removeWorkPendingInput(entry, turn, predicate, emitFrame, (frame) => this.emitWorkFrame(frame), () => this.emitSessionMeta(entry, turn.turnId));
  }

  private cancelAllPendingInputs(entry: ManagedThread, turn: ActiveTurn, emitClear: boolean): void {
    cancelAllWorkPendingInputs(entry, turn, emitClear, (frame) => this.emitWorkFrame(frame));
  }

  private emitSubagents(entry: ManagedThread, turn: ActiveTurn, immediate: boolean): void {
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

  private settleOrDefer(entry: ManagedThread, turn: ActiveTurn, status: WorkTurnTerminalStatus, error?: string): void {
    if (turn.settled) return;
    if (turn.admitting) { turn.pendingSettlement ??= { status, error }; return; }
    this.settleTurn(entry, turn, status, error);
  }

  private clearTurn(entry: ManagedThread, turn: ActiveTurn, disposeBridge: boolean, preservePendingSteers = false): void {
    this.cancelAllPendingInputs(entry, turn, false);
    turn.attachmentIds.length = 0;
    turn.admitting = false; turn.settled = true; turn.pendingSettlement = null;
    if (turn.stopTimer) { clearTimeout(turn.stopTimer); turn.stopTimer = null; }
    if (turn.subagentTimer) { clearTimeout(turn.subagentTimer); turn.subagentTimer = null; }
    if (!preservePendingSteers) this.pendingSteers.delete(`${entry.channelId}:${turn.turnId}`);
    if (disposeBridge) turn.bridge.dispose();
    if (entry.activeTurn === turn) { entry.activeTurn = null; this.opts.onActivityChange?.(entry.channelId, false, { backendId: entry.spec.runtime, model: entry.resolvedModel ?? entry.spec.model }); }
  }

  private settleTurn(entry: ManagedThread, turn: ActiveTurn, status: WorkTurnTerminalStatus, error?: string): void {
    if (turn.settled) return;
    const durationMs = Math.max(0, Math.round(this.now() - turn.startedAtMs));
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
  }

  private async closeSession(channelId: string, reason: "owner_request" | "idle_timeout" | "reset"): Promise<void> {
    const entry = this.sessions.get(channelId);
    if (!entry) {
      if (reason === "owner_request" || reason === "reset") this.localWin.forgetExternalSession(channelId);
      return;
    }
    if (reason === "owner_request" || reason === "reset") {
      this.localWin.forgetExternalSession(channelId);
    } else if (entry.externalSessionId) {
      this.localWin.rememberExternalSession(channelId, entry.spec.runtime, entry.spec.cwd, entry.externalSessionId);
    }
    this.sessions.delete(channelId); this.clearIdleTimer(entry); entry.closing = true;
    if (entry.activeTurn && !entry.activeTurn.settled && !entry.activeTurn.admitting) this.settleTurn(entry, entry.activeTurn, "interrupted");
    else if (entry.activeTurn && !entry.activeTurn.settled) this.cancelAllPendingInputs(entry, entry.activeTurn, false);
    const stopTask = entry.session.stop({ reason, forceAfterMs: FORCE_STOP_MS }).then(() => undefined, (err) => {
      this.opts.logger?.warn("work thread stop failed", { channelId, error: err instanceof Error ? err.message : String(err) });
    });
    this.trackStopping(channelId, stopTask);
    await stopTask;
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
