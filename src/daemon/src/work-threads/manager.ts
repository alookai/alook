import { randomUUID } from "node:crypto";
import {
  BUILTIN_BACKEND_IDS, getBuiltinBackendCapabilities, type AgentEvent, type AgentSession,
  type BuiltinBackendId, type BuiltinBackendSpecs, type OpenSessionInput, type OpenSessionResult,
} from "@alook/agent-driver";
import { createBuiltinAgentDriverSdk, createDefaultAgentDriverHost, type AgentDriverHost } from "@alook/agent-driver/host";
import { makeRuntimeConfig, resolveModelConfig } from "@alook/shared";
import {
  WORK_ERROR_MAX_LENGTH, buildWorkThreadSystemPromptAppend, truncateUtf8,
  type WorkAttachmentRef, type WorkHostCommand, type WorkTurnTerminalStatus, type WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";
import type { CredentialBroker } from "../credentials/index.js";
import type { Logger } from "../logger.js";
import { withoutNpmExecPackage } from "../npm-environment.js";
import { toAgentBackendSelection } from "../runtime-config.js";
import { checkWorkCwd, resolveScratchDir } from "./cwd-check.js";
import { TurnStreamBridge } from "./turn-bridge.js";

const FORCE_STOP_MS = 3_000;

export type WorkSession = AgentSession<BuiltinBackendSpecs, BuiltinBackendId>;
export type OpenWorkSessionFn = (input: OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId>) => Promise<OpenSessionResult<BuiltinBackendSpecs, BuiltinBackendId>>;
export interface WorkThreadCliCredential { broker: CredentialBroker; proxyUrl: string; machineKey: string; agentCliPath?: string }

interface SessionSpec { runtime: BuiltinBackendId; cwd: string; model: string | null; effort: string | null; systemPromptAppend: string }
interface ActiveTurn {
  turnId: string; bridge: TurnStreamBridge; admitting: boolean; stopRequested: boolean; settled: boolean;
  pendingSettlement: { status: WorkTurnTerminalStatus; error?: string } | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
}
interface ManagedThread {
  readonly channelId: string; readonly session: WorkSession; spec: SessionSpec; started: boolean; closing: boolean;
  externalSessionId: string | null; resolvedModel: string | null; gitBranch: string | null;
  activeTurn: ActiveTurn | null; lastActivityAt: number; idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface WorkThreadManagerOpts {
  sendFrame: (frame: WorkUplinkFrame) => void;
  scratchRootDir?: string; cliCredential?: WorkThreadCliCredential;
  isRuntimeHealthy?: (backend: BuiltinBackendId) => boolean; openSession?: OpenWorkSessionFn;
  onActivityChange?: (channelId: string, active: boolean) => void;
  maxSessions?: number; idleTimeoutMs?: number; stopGraceMs?: number; streamFlushMs?: number;
  now?: () => number; logger?: Logger;
}

const isBuiltinBackendId = (v: string): v is BuiltinBackendId => (BUILTIN_BACKEND_IDS as readonly string[]).includes(v);
const normalizeEffort = (b: BuiltinBackendId, raw: string | null): string | null =>
  raw?.trim() && getBuiltinBackendCapabilities(b).reasoningEffort ? raw.trim().slice(0, 32) : null;
const clampModelId = (raw: string | null | undefined): string | null => raw?.trim().slice(0, 128) || null;
const validSessionId = (raw: string | null | undefined): string | null => {
  const t = raw?.trim();
  return t && t.length <= 256 ? t : null;
};

function formatPrompt(prompt: string, attachments?: readonly WorkAttachmentRef[]): string {
  if (!attachments?.length) return prompt;
  const block = `[Attached files]\n${attachments.map((a) => `- id=${a.id} filename=${JSON.stringify(a.filename)} (${a.contentType}, ${a.size} bytes) — download: \`$ALOOK_CLI message attachment download --id ${a.id} --out <path>\``).join("\n")}`;
  return prompt.trim() ? `${prompt}\n\n${block}` : block;
}

function createDriverHost(channelId: string, cli?: WorkThreadCliCredential): AgentDriverHost {
  const baseEnv = withoutNpmExecPackage(process.env);
  if (!cli) return createDefaultAgentDriverHost({ environment: baseEnv });
  return {
    async prepareExecution() {
      const reg = cli.broker.mintWorkThread(channelId, cli.machineKey);
      return {
        ok: true,
        resource: {
          ...(cli.agentCliPath ? { executablePath: cli.agentCliPath } : {}),
          environmentLayers: {
            base: baseEnv, hostStatic: {}, identityProtected: {}, runtimeProtected: {},
            platformProtected: { ...(cli.agentCliPath ? { ALOOK_CLI: cli.agentCliPath } : {}), ALOOK_WORK_THREAD_ID: channelId },
            networkProtected: { NO_PROXY: ["127.0.0.1", "localhost", process.env.NO_PROXY].filter(Boolean).join(","), PATH: process.env.PATH },
            credentialSensitive: { ALOOK_PROXY_URL: cli.proxyUrl, ALOOK_PROXY_TOKEN_FILE: reg.voucherFile },
          },
          async release() { cli.broker.revoke(reg.voucher); },
        },
      };
    },
    onRawOutput() {}, now: () => Date.now(), createId: () => randomUUID(),
  };
}

function addMapSet(map: Map<string, Set<string>>, key: string, val: string): void {
  let set = map.get(key);
  if (!set) { set = new Set(); map.set(key, set); }
  set.add(val);
}

function deleteMapSet(map: Map<string, Set<string>>, key: string, val: string): boolean {
  const set = map.get(key);
  if (!set) return false;
  const removed = set.delete(val);
  if (set.size === 0) map.delete(key);
  return removed;
}

export class WorkThreadManager {
  private readonly isRuntimeHealthy: (backend: BuiltinBackendId) => boolean;
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly stopGraceMs: number;
  private readonly now: () => number;
  private readonly sessions = new Map<string, ManagedThread>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly pendingStartTurns = new Map<string, Set<string>>();
  private readonly pendingStops = new Map<string, Set<string>>();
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
  }

  async handleCommand(cmd: WorkHostCommand): Promise<void> {
    if (this.closing) return;
    if (cmd.type === "work:check_cwd") {
      const r = checkWorkCwd(cmd.cwd);
      this.opts.sendFrame({ type: "work:check_cwd_result", requestId: cmd.requestId, ok: r.ok, exists: r.exists, isGitRepo: r.isGitRepo, gitBranch: r.gitBranch, ...(r.error ? { error: r.error } : {}) });
      return;
    }
    if (cmd.type === "work:session_close") return this.serialize(cmd.channelId, () => this.closeSession(cmd.channelId, "owner_request"));
    if (cmd.type === "work:stop") return this.handleStop(cmd.channelId, cmd.turnId);
    addMapSet(this.pendingStartTurns, cmd.channelId, cmd.turnId);
    try {
      await this.serialize(cmd.channelId, () => this.handleSend(cmd));
    } finally {
      deleteMapSet(this.pendingStartTurns, cmd.channelId, cmd.turnId);
      deleteMapSet(this.pendingStops, cmd.channelId, cmd.turnId);
    }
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

  private sendEmptyDone(channelId: string, turnId: string, status: WorkTurnTerminalStatus, extra?: { error?: string; entry?: ManagedThread }): void {
    const e = extra?.entry;
    const sid = validSessionId(e?.externalSessionId);
    const model = clampModelId(e?.resolvedModel);
    const effort = e?.spec.effort?.slice(0, 32) || null;
    this.opts.sendFrame({
      type: "work:turn_done", channelId, turnId, status, blocks: [], finalText: "",
      ...(sid ? { externalSessionId: sid } : {}),
      ...(model ? { resolvedModel: model } : {}),
      ...(effort ? { resolvedEffort: effort } : {}),
      ...(e ? { gitBranch: e.gitBranch } : {}),
      ...(extra?.error ? { error: truncateUtf8(extra.error, WORK_ERROR_MAX_LENGTH) } : {}),
    });
  }

  private async handleSend(cmd: Extract<WorkHostCommand, { type: "work:send" }>): Promise<void> {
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
    const spec: SessionSpec = {
      runtime: cmd.runtime, cwd: resolvedCwd, model: clampModelId(cmd.model),
      effort: normalizeEffort(cmd.runtime, cmd.effort), systemPromptAppend: cmd.systemPromptAppend?.trim() || buildWorkThreadSystemPromptAppend(),
    };
    await this.stoppingSessions.get(cmd.channelId)?.catch(() => {});
    if (this.closing) return;
    let entry = this.sessions.get(cmd.channelId);
    if (entry?.activeTurn && !entry.activeTurn.settled) return entry.activeTurn.turnId === cmd.turnId ? undefined : fail("Thread already has an active turn");
    if (entry) this.clearIdleTimer(entry);
    let resumeSessionId = cmd.externalSessionId?.trim() || undefined;
    if (entry) {
      const sameModel = entry.spec.model === spec.model || (spec.model !== null && entry.resolvedModel === spec.model);
      const sameBase = entry.spec.runtime === spec.runtime && entry.spec.cwd === spec.cwd && sameModel && entry.spec.systemPromptAppend === spec.systemPromptAppend;
      if (sameBase && entry.spec.model !== spec.model) entry.spec = { ...entry.spec, model: spec.model };
      if (sameBase && entry.spec.effort !== spec.effort) {
        const res = await entry.session.updateSettings?.({ reasoningEffort: spec.effort }).catch(() => null);
        if (this.closing) return;
        if (this.sessions.get(cmd.channelId) !== entry) {
          resumeSessionId = entry.externalSessionId ?? resumeSessionId;
          entry = undefined;
        } else if (res && (res.status === "applied" || res.status === "acknowledged")) {
          entry.spec = spec;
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
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!entry) {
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
        this.scheduleIdleClose(entry);
        return;
      }
      const activeTurn: ActiveTurn = {
        turnId: cmd.turnId, admitting: true, pendingSettlement: null, stopRequested: false, stopTimer: null, settled: false,
        bridge: new TurnStreamBridge({ channelId: cmd.channelId, turnId: cmd.turnId, runtime: spec.runtime, cwd: resolvedCwd, emitStream: (f) => this.opts.sendFrame(f), flushIntervalMs: this.opts.streamFlushMs, now: this.now }),
      };
      entry.activeTurn = activeTurn;
      this.opts.onActivityChange?.(cmd.channelId, true);
      this.emitSessionMeta(entry, cmd.turnId);
      const msg = { id: cmd.turnId, kind: "user" as const, text: formatPrompt(cmd.prompt, cmd.attachments) };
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
          this.clearTurn(entry, activeTurn, true);
          await this.closeSession(cmd.channelId, "reset");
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
      }
      return;
    }
  }

  private async handleStop(channelId: string, turnId: string): Promise<void> {
    const entry = this.sessions.get(channelId);
    const activeTurn = entry?.activeTurn;
    if (!entry || !activeTurn || activeTurn.settled) {
      if (this.pendingStartTurns.get(channelId)?.has(turnId)) { addMapSet(this.pendingStops, channelId, turnId); return; }
      this.sendEmptyDone(channelId, turnId, "interrupted", entry ? { entry } : undefined);
      return;
    }
    if (activeTurn.turnId !== turnId || activeTurn.stopRequested) return;
    activeTurn.stopRequested = true;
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

  private async openSession(channelId: string, spec: SessionSpec, gitBranch: string | null, resumeSessionId?: string): Promise<{ ok: true; entry: ManagedThread } | { ok: false; error: string }> {
    const selected = toAgentBackendSelection(makeRuntimeConfig({
      runtime: spec.runtime, model: resolveModelConfig(spec.model), reasoningEffort: spec.effort ?? undefined,
      ...(spec.runtime === "claude" ? { disallowedTools: "" } : {}),
    }));
    const openInput: OpenSessionInput<BuiltinBackendSpecs, BuiltinBackendId> = {
      backend: selected.backend,
      launch: { workingDirectory: spec.cwd, instructions: { format: "markdown", content: spec.systemPromptAppend, delivery: "append_only" }, resumeSessionId, launchId: `work_${channelId}_${randomUUID().slice(0, 8)}`, streamDeltas: true },
      config: selected.config as never,
    };
    try {
      const opened = this.opts.openSession
        ? await this.opts.openSession(openInput)
        : (await createBuiltinAgentDriverSdk({ host: createDriverHost(channelId, this.opts.cliCredential) }).open(openInput as never)) as OpenSessionResult<BuiltinBackendSpecs, BuiltinBackendId>;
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
        if (sid && sid !== entry.externalSessionId) { entry.externalSessionId = sid; if (entry.activeTurn) this.emitSessionMeta(entry, entry.activeTurn.turnId); }
        return;
      }
      case "model_observed": {
        if (event.attribution.scope !== "root") return;
        const m = clampModelId(event.observation.model);
        if (m && m !== entry.resolvedModel) { entry.resolvedModel = m; if (entry.activeTurn) this.emitSessionMeta(entry, entry.activeTurn.turnId); }
        return;
      }
      case "assistant_reasoning_delta": entry.activeTurn?.bridge.onReasoningDelta(event.text); return;
      case "assistant_reasoning_completed": entry.activeTurn?.bridge.onReasoningCompleted(event.text); return;
      case "assistant_message_delta": entry.activeTurn?.bridge.onMessageDelta(event.text); return;
      case "assistant_message_completed": entry.activeTurn?.bridge.onMessageCompleted(event.text); return;
      case "tool_started": entry.activeTurn?.bridge.onToolStarted({ callId: event.callId, name: event.name, input: event.input }); return;
      case "tool_finished": entry.activeTurn?.bridge.onToolFinished({ callId: event.callId, name: event.name, outcome: event.outcome, output: event.output }); return;
      case "turn_completed": {
        const turn = entry.activeTurn;
        if (!turn || turn.settled) return;
        const sid = validSessionId(event.result.backendSessionId);
        if (sid) entry.externalSessionId = sid;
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

  private emitSessionMeta(entry: ManagedThread, turnId: string): void {
    const sid = validSessionId(entry.externalSessionId);
    const model = clampModelId(entry.resolvedModel);
    const effort = entry.spec.effort?.slice(0, 32) || null;
    if (!sid && !model && !effort && entry.gitBranch === null) return;
    this.opts.sendFrame({
      type: "work:session", channelId: entry.channelId, turnId, gitBranch: entry.gitBranch,
      ...(sid ? { externalSessionId: sid } : {}),
      ...(model ? { resolvedModel: model } : {}),
      ...(effort ? { resolvedEffort: effort } : {}),
    });
  }

  private settleOrDefer(entry: ManagedThread, turn: ActiveTurn, status: WorkTurnTerminalStatus, error?: string): void {
    if (turn.settled) return;
    if (turn.admitting) { turn.pendingSettlement ??= { status, error }; return; }
    this.settleTurn(entry, turn, status, error);
  }

  private clearTurn(entry: ManagedThread, turn: ActiveTurn, disposeBridge: boolean): void {
    turn.admitting = false; turn.settled = true; turn.pendingSettlement = null;
    if (turn.stopTimer) { clearTimeout(turn.stopTimer); turn.stopTimer = null; }
    if (disposeBridge) turn.bridge.dispose();
    if (entry.activeTurn === turn) { entry.activeTurn = null; this.opts.onActivityChange?.(entry.channelId, false); }
  }

  private settleTurn(entry: ManagedThread, turn: ActiveTurn, status: WorkTurnTerminalStatus, error?: string): void {
    if (turn.settled) return;
    const done = turn.bridge.buildDoneFrame({ status, resolvedModel: entry.resolvedModel, resolvedEffort: entry.spec.effort, gitBranch: entry.gitBranch, externalSessionId: entry.externalSessionId, error });
    this.clearTurn(entry, turn, false);
    deleteMapSet(this.pendingStartTurns, entry.channelId, turn.turnId);
    deleteMapSet(this.pendingStops, entry.channelId, turn.turnId);
    this.opts.sendFrame(done);
  }

  private async closeSession(channelId: string, reason: "owner_request" | "idle_timeout" | "reset"): Promise<void> {
    const entry = this.sessions.get(channelId);
    if (!entry) return;
    this.sessions.delete(channelId); this.clearIdleTimer(entry); entry.closing = true;
    if (entry.activeTurn && !entry.activeTurn.settled && !entry.activeTurn.admitting) this.settleTurn(entry, entry.activeTurn, "interrupted");
    const stopTask = entry.session.stop({ reason, forceAfterMs: FORCE_STOP_MS }).then(() => undefined, (err) => {
      this.opts.logger?.warn("work thread stop failed", { channelId, error: err instanceof Error ? err.message : String(err) });
    });
    this.trackStopping(channelId, stopTask);
    await stopTask;
  }

  private async evictIdleIfAtCapacity(excludeChannelId: string): Promise<void> {
    if (this.sessions.size < this.maxSessions) return;
    let oldest: ManagedThread | null = null;
    for (const c of this.sessions.values()) {
      if (c.channelId !== excludeChannelId && !this.locks.has(c.channelId) && (!c.activeTurn || c.activeTurn.settled) && (!oldest || c.lastActivityAt < oldest.lastActivityAt)) oldest = c;
    }
    if (oldest) {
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
