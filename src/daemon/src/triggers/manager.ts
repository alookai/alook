import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { emitOpError, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { MAX_TIMEOUT_MS } from "../util/security.js";
import { compileTriggerSource, executeTriggerScript, type ValidatedTriggerOutcome } from "./runner.js";
import { LocalTriggerStore, sha256Hex } from "./store.js";
import {
  EMPTY_TRIGGER_STATS, formatLocalTriggerWakePrompt, LOCAL_TRIGGER_LIMITS as L, LocalTriggerError,
  validateIntRange, validateTextField, type LocalTriggerDetail, type LocalTriggerRecord,
  type LocalTriggerSummary, type LocalTriggerTestOutput,
} from "./types.js";

export interface LocalTriggerManagerOptions {
  stateRootDir: string;
  workdirFor: (agentId: string) => string;
  canDeliverScheduledWake?: (agentId: string) => boolean;
  deliverWake: (agentId: string, message: { id: string; text: string }) => boolean | Promise<boolean>;
  onActiveCountChange?: (activeCount: number) => void;
  onActivity?: () => void;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  log?: { info(m: string, f?: Record<string, unknown>): void; warn(m: string, f?: Record<string, unknown>): void };
  now?: () => number;
  maxConcurrentRuns?: number;
  maxConsecutiveFailures?: number;
  scheduleDelayMsForTest?: (intervalSec: number) => number;
  timeoutMsOverrideForTest?: number;
  maxTimerDelayMsForTest?: number;
}

interface Slot {
  running: boolean;
  pendingImmediate: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  nextRunAt: string | null;
  inFlight: Promise<void> | null;
  generation: number;
  stateEpoch: number;
}

interface ActiveRun {
  agentId: string;
  triggerId: string | null;
  kind: "scheduled" | "test";
  abortController: AbortController;
  promise: Promise<unknown>;
}

const INTERVAL_HINT = `Pass --interval 1m (${L.minIntervalSec}s) or larger.`;
const TIMEOUT_HINT = `Use ${L.minTimeoutSec}s..${L.maxTimeoutSec}s.`;
const validName = (v: unknown) => validateTextField(v, "Trigger name", L.nameMaxChars, true, true);
const validDesc = (v: unknown) => validateTextField(v, "Trigger description", L.descriptionMaxChars);
const validInterval = (v: unknown) =>
  validateIntRange(v, "intervalSec", L.minIntervalSec, L.maxIntervalSec, INTERVAL_HINT);
const validTimeout = (v: unknown) =>
  v === undefined
    ? L.defaultTimeoutSec
    : validateIntRange(v, "timeoutSec", L.minTimeoutSec, L.maxTimeoutSec, TIMEOUT_HINT);
const compileInput = (v: unknown) => {
  if (typeof v !== "string") throw new LocalTriggerError("invalid_source", 400, "Trigger source must be a string");
  return { source: v, compiled: compileTriggerSource(v) };
};
const clearTimer = (slot: Slot) => {
  if (slot.timer !== null) clearTimeout(slot.timer);
  slot.timer = null;
  slot.nextRunAt = null;
};
const SHUTDOWN_ERR = () => new LocalTriggerError("trigger_unavailable", 503, "Daemon is shutting down");
const notFoundErr = (id: string) =>
  new LocalTriggerError("not_found", 404, `Local trigger "${id}" not found`, "Run `platform trigger local status`.");

export class LocalTriggerManager {
  private readonly store: LocalTriggerStore;
  private readonly recordsByAgent = new Map<string, Map<string, LocalTriggerRecord>>();
  private readonly slots = new Map<string, Slot>();
  private readonly activeRuns = new Set<ActiveRun>();
  private readonly runWaiters: Array<() => void> = [];
  private readonly stopAbort = new AbortController();
  private runningSlots = 0;
  private lastReportedActive = 0;
  private activeConcurrency = 0;
  private stopping = false;

  constructor(private readonly options: LocalTriggerManagerOptions) {
    this.store = new LocalTriggerStore(options.stateRootDir);
  }

  private nowMs = () => (this.options.now ?? Date.now)();
  private nowIso = () => new Date(this.nowMs()).toISOString();
  private maxConcurrent = () => Math.max(1, this.options.maxConcurrentRuns ?? L.maxConcurrentRuns);
  private maxFailures = () => Math.max(1, this.options.maxConsecutiveFailures ?? L.maxConsecutiveFailures);
  private maxTimerDelayMs = () => Math.max(1, this.options.maxTimerDelayMsForTest ?? MAX_TIMEOUT_MS);
  private slotKey = (agentId: string, id: string) => `${agentId}\0${id}`;
  private persistAgent = (agentId: string) =>
    this.store.saveRegistry(agentId, [...this.ensureLoaded(agentId).values()]);
  private computeDelayMs = (sec: number) =>
    this.options.scheduleDelayMsForTest ? this.options.scheduleDelayMsForTest(sec) : sec * 1000;

  activeTriggerCount(): number {
    return this.runningSlots;
  }

  private setSlotRunning(slot: Slot, next: boolean): void {
    if (slot.running === next) return;
    slot.running = next;
    this.runningSlots += next ? 1 : -1;
    if (this.runningSlots !== this.lastReportedActive) {
      this.lastReportedActive = this.runningSlots;
      this.options.onActiveCountChange?.(this.runningSlots);
    }
  }

  private ensureWorkdir(agentId: string): string {
    const cwd = this.options.workdirFor(agentId);
    mkdirSync(cwd, { recursive: true });
    return cwd;
  }

  private ensureLoaded(agentId: string): Map<string, LocalTriggerRecord> {
    let map = this.recordsByAgent.get(agentId);
    if (!map) {
      map = new Map(this.store.loadRegistry(agentId).map((r) => [r.id, r]));
      this.recordsByAgent.set(agentId, map);
    }
    return map;
  }

  private getSlot(agentId: string, id: string): Slot {
    const key = this.slotKey(agentId, id);
    let slot = this.slots.get(key);
    if (!slot) {
      slot = {
        running: false,
        pendingImmediate: false,
        timer: null,
        nextRunAt: null,
        inFlight: null,
        generation: 0,
        stateEpoch: 0,
      };
      this.slots.set(key, slot);
    }
    return slot;
  }

  private requireRecord(agentId: string, id: string): LocalTriggerRecord {
    const record = this.ensureLoaded(agentId).get(id);
    if (!record) throw notFoundErr(id);
    return record;
  }

  private slotFields(agentId: string, id: string) {
    const slot = this.slots.get(this.slotKey(agentId, id));
    return {
      running: slot?.running === true,
      inFlight: Boolean(slot?.inFlight),
      nextRunAt: slot?.running ? slot.nextRunAt : null,
    };
  }

  private toSummary(agentId: string, record: LocalTriggerRecord): LocalTriggerSummary {
    const { sourceSha256: _s, sourceBytes: _b, lastFiredDedupeKey: _d, ...rest } = record;
    return { ...rest, ...this.slotFields(agentId, record.id) };
  }

  private haltSlot(slot: Slot): void {
    this.setSlotRunning(slot, false);
    slot.pendingImmediate = false;
    slot.generation += 1;
    clearTimer(slot);
  }

  private async haltRuns(predicate: (run: ActiveRun) => boolean): Promise<void> {
    const waits: Promise<unknown>[] = [];
    for (const run of this.activeRuns) {
      if (!predicate(run)) continue;
      run.abortController.abort();
      waits.push(run.promise);
    }
    if (waits.length > 0) await Promise.allSettled(waits);
  }

  private hasRecord(agentId: string, triggerId: string): boolean {
    return this.recordsByAgent.get(agentId)?.has(triggerId) === true;
  }

  private persistRecordOrRollback(agentId: string, record: LocalTriggerRecord, prev: LocalTriggerRecord): void {
    try {
      this.persistAgent(agentId);
    } catch (err) {
      Object.assign(record, prev);
      if (prev.description === undefined) delete record.description;
      throw err;
    }
  }

  private recordTriggerError(
    outcome: "error" | "timeout",
    errorCode: "paused_failures" | "script_timeout" | "script_error" | "wake_deliver_failed" | "persist_failed",
  ): void {
    emitOpError(this.options.onOpTelemetry, "daemon.local_trigger", "scheduler", "tick", errorCode, outcome);
  }

  private safePersistAgent(agentId: string, triggerId: string): void {
    try {
      this.persistAgent(agentId);
    } catch (err) {
      this.recordTriggerError("error", "persist_failed");
      this.options.log?.warn("local_trigger_persist_failed", {
        agentId, triggerId, error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private armTargetAt(agentId: string, record: LocalTriggerRecord, slot: Slot, targetAtMs: number): void {
    clearTimer(slot);
    if (!slot.running || this.stopping) return;
    const token = slot.generation;
    slot.nextRunAt = new Date(targetAtMs).toISOString();
    const remaining = Math.max(0, Math.floor(targetAtMs - this.nowMs()));
    const chunk = Math.min(remaining, this.maxTimerDelayMs());
    const isChunked = remaining > chunk;
    slot.timer = setTimeout(() => {
      if (!slot.running || slot.generation !== token || this.stopping) return;
      clearTimer(slot);
      if (isChunked && this.nowMs() < targetAtMs) {
        this.armTargetAt(agentId, record, slot, targetAtMs);
        return;
      }
      void this.runScheduledTick(agentId, record.id, token).catch((err) => {
        this.options.log?.warn("local_trigger_tick_failed", {
          agentId, triggerId: record.id, error: err instanceof Error ? err.message : String(err),
        });
      });
    }, chunk);
    slot.timer.unref?.();
  }

  private acquireSlot(signal?: AbortSignal): Promise<boolean> {
    if (this.stopping || signal?.aborted) return Promise.resolve(false);
    if (this.activeConcurrency < this.maxConcurrent()) {
      this.activeConcurrency += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        if (this.stopping || signal?.aborted) return resolve(false);
        this.activeConcurrency += 1;
        resolve(true);
      };
      const onAbort = () => {
        const idx = this.runWaiters.indexOf(wake);
        if (idx >= 0) this.runWaiters.splice(idx, 1);
        resolve(false);
      };
      this.runWaiters.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private releaseSlot(): void {
    this.activeConcurrency = Math.max(0, this.activeConcurrency - 1);
    while (this.activeConcurrency < this.maxConcurrent() && this.runWaiters.length > 0) this.runWaiters.shift()!();
  }

  private async deliverWakePrompt(
    agentId: string, prefix: string, triggerId: string, name: string, firedAt: string, outcome: ValidatedTriggerOutcome,
  ): Promise<boolean> {
    const text = formatLocalTriggerWakePrompt({
      triggerId,
      name,
      firedAt,
      prompt: outcome.prompt!,
      ...(outcome.payload !== undefined ? { payload: outcome.payload } : {}),
      ...(outcome.summary !== undefined ? { summary: outcome.summary } : {}),
    });
    try {
      return Boolean(await this.options.deliverWake(agentId, {
        id: `${agentId}:${prefix}:${triggerId}:${randomUUID()}`,
        text,
      }));
    } catch (err) {
      this.options.log?.warn("local trigger wake delivery failed", {
        agentId, triggerId, error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private finishOk(agentId: string, r: LocalTriggerRecord, status: "silent" | "deduped" | "fired", summary?: string) {
    Object.assign(r, { consecutiveFailures: 0, lastError: null, lastSummary: summary ?? null, lastStatus: status });
    this.safePersistAgent(agentId, r.id);
  }

  private finishErr(
    agentId: string,
    r: LocalTriggerRecord,
    slot: Slot,
    kind: "timeout" | "error",
    error: string,
    oneShot = false,
    telemetryCode?: "script_timeout" | "script_error" | "wake_deliver_failed",
  ) {
    r.consecutiveFailures += 1;
    r.lastError = error;
    r.lastSummary = null;
    this.recordTriggerError(kind, telemetryCode ?? (kind === "timeout" ? "script_timeout" : "script_error"));
    if (!oneShot && r.consecutiveFailures >= this.maxFailures()) {
      r.lastStatus = "paused_failures";
      r.enabled = false;
      r.nextDueAt = null;
      this.setSlotRunning(slot, false);
      slot.pendingImmediate = false;
      clearTimer(slot);
      this.recordTriggerError("error", "paused_failures");
      this.options.log?.warn("local trigger auto-paused after consecutive failures", {
        agentId, triggerId: r.id, consecutiveFailures: r.consecutiveFailures, error,
      });
    } else {
      r.lastStatus = kind;
    }
    this.safePersistAgent(agentId, r.id);
  }

  async runScheduledTick(
    agentId: string,
    triggerId: string,
    expectedGeneration?: number,
    opts?: { oneShot?: boolean; manual?: boolean },
  ): Promise<void> {
    const oneShot = opts?.oneShot === true;
    const manual = opts?.manual === true;
    if (this.stopping) return;
    const record = this.ensureLoaded(agentId).get(triggerId);
    const slot = this.slots.get(this.slotKey(agentId, triggerId));
    if (!record || !slot || (!oneShot && !slot.running)) return;
    if (expectedGeneration !== undefined && slot.generation !== expectedGeneration) return;
    const token = slot.generation;
    if (slot.inFlight !== null) {
      record.skippedOverlaps += 1;
      return this.safePersistAgent(agentId, triggerId);
    }

    const ac = new AbortController();
    const isStale = () =>
      this.stopping
      || (!oneShot && !slot.running)
      || slot.generation !== token
      || !this.hasRecord(agentId, triggerId);

    const runPromise = (async () => {
      if (!manual && this.options.canDeliverScheduledWake && !this.options.canDeliverScheduledWake(agentId)) {
        return;
      }
      if (!(await this.acquireSlot(ac.signal))) return;
      try {
        if (isStale()) return;
        const res = await executeTriggerScript({
          triggerId: record.id,
          name: record.name,
          cwd: this.ensureWorkdir(agentId),
          manual: oneShot,
          compiledScriptPath: this.store.ensureCompiledScriptPath(agentId, triggerId),
          state: this.store.readState(agentId, triggerId),
          timeoutMs: this.options.timeoutMsOverrideForTest ?? record.timeoutSec * 1000,
          nowIso: this.nowIso(),
          signal: ac.signal,
        });
        if (isStale() || (!res.ok && res.kind === "aborted")) return;
        const firedAt = this.nowIso();
        const markRun = () => {
          record.lastRunAt = firedAt;
          record.lastDurationMs = res.durationMs;
          record.runCount += 1;
        };
        if (!res.ok) {
          markRun();
          return this.finishErr(
            agentId,
            record,
            slot,
            res.kind === "timeout" ? "timeout" : "error",
            res.error,
            oneShot,
          );
        }
        const { outcome } = res;
        const isDeduped = outcome.fire && Boolean(outcome.dedupeKey && outcome.dedupeKey === record.lastFiredDedupeKey);
        if (!outcome.fire || isDeduped) {
          markRun();
          if (outcome.hasState && outcome.state) this.store.writeState(agentId, triggerId, outcome.state);
          return this.finishOk(agentId, record, isDeduped ? "deduped" : "silent", outcome.summary);
        }
        const ok = await this.deliverWakePrompt(agentId, "local-trigger", record.id, record.name, firedAt, outcome);
        if (isStale()) return;
        markRun();
        if (!ok) {
          return this.finishErr(agentId, record, slot, "error", "wake delivery failed", oneShot, "wake_deliver_failed");
        }
        if (outcome.hasState && outcome.state) this.store.writeState(agentId, triggerId, outcome.state);
        record.lastFiredAt = firedAt;
        record.lastFiredDedupeKey = outcome.dedupeKey ?? null;
        record.fireCount += 1;
        this.finishOk(agentId, record, "fired", outcome.summary);
      } catch (err) {
        if (isStale()) return;
        record.lastRunAt = this.nowIso();
        record.runCount += 1;
        this.finishErr(agentId, record, slot, "error", err instanceof Error ? err.message : String(err), oneShot);
      } finally {
        this.releaseSlot();
      }
    })();

    const activeRun: ActiveRun = {
      agentId, triggerId, kind: "scheduled", abortController: ac, promise: runPromise,
    };
    this.activeRuns.add(activeRun);
    this.options.onActivity?.();
    slot.inFlight = runPromise;
    try {
      await runPromise;
    } finally {
      this.activeRuns.delete(activeRun);
      this.options.onActivity?.();
      if (slot.inFlight === runPromise) slot.inFlight = null;
      if (slot.running && !slot.timer && !this.stopping && this.hasRecord(agentId, triggerId)) {
        const delayMs = slot.pendingImmediate ? 0 : this.computeDelayMs(record.intervalSec);
        slot.pendingImmediate = false;
        const targetAtMs = this.nowMs() + delayMs;
        record.nextDueAt = new Date(targetAtMs).toISOString();
        this.safePersistAgent(agentId, triggerId);
        this.armTargetAt(agentId, record, slot, targetAtMs);
      }
    }
  }

  add(agentId: string, input: {
    name: string;
    description?: string;
    intervalSec: number;
    timeoutSec?: number;
    source: string;
    start?: boolean;
  }): LocalTriggerSummary {
    if (this.stopping) throw SHUTDOWN_ERR();
    const records = this.ensureLoaded(agentId);
    if (records.size >= L.maxPerBot) {
      throw new LocalTriggerError("limit_exceeded", 409, `Maximum of ${L.maxPerBot} local triggers per bot reached`);
    }
    const name = validName(input.name);
    const description = validDesc(input.description);
    const { source, compiled } = compileInput(input.source);
    const id = `lt_${randomBytes(6).toString("hex")}`;
    const ts = this.nowIso();
    const record: LocalTriggerRecord = {
      ...EMPTY_TRIGGER_STATS,
      id,
      name,
      ...(description ? { description } : {}),
      intervalSec: validInterval(input.intervalSec),
      timeoutSec: validTimeout(input.timeoutSec),
      sourceSha256: sha256Hex(source),
      sourceBytes: Buffer.byteLength(source, "utf8"),
      createdAt: ts,
      updatedAt: ts,
    };
    this.store.writeScript(agentId, id, source, compiled);
    records.set(id, record);
    try {
      this.persistAgent(agentId);
    } catch (err) {
      records.delete(id);
      this.store.deleteTriggerFiles(agentId, id);
      throw err;
    }
    return input.start === true ? this.start(agentId, id) : this.toSummary(agentId, record);
  }

  update(agentId: string, triggerId: string, patch: {
    name?: string;
    description?: string;
    intervalSec?: number;
    timeoutSec?: number;
    source?: string;
    resetState?: boolean;
  }): LocalTriggerSummary {
    if (this.stopping) throw SHUTDOWN_ERR();
    const record = this.requireRecord(agentId, triggerId);
    const { name, description, intervalSec, timeoutSec, source, resetState } = patch;
    if ([name, description, intervalSec, timeoutSec, source].every((v) => v === undefined) && resetState !== true) {
      throw new LocalTriggerError("invalid_argument", 400, "Provide at least one field to update");
    }
    const nextName = name !== undefined ? validName(name) : record.name;
    const nextDesc = description !== undefined ? validDesc(description) : record.description;
    const nextInterval = intervalSec !== undefined ? validInterval(intervalSec) : record.intervalSec;
    const nextTimeout = timeoutSec !== undefined ? validTimeout(timeoutSec) : record.timeoutSec;
    const compiledSrc = source !== undefined ? compileInput(source) : undefined;
    const prevRecord = { ...record };
    const slot = this.getSlot(agentId, triggerId);
    const intervalChanged = record.intervalSec !== nextInterval;
    const invalidate = compiledSrc !== undefined || resetState === true;
    const nextDelayMs = this.computeDelayMs(nextInterval);
    let recalcTargetMs: number | null = null;
    if (record.enabled && (intervalChanged || invalidate)) {
      const parsedLast = intervalChanged && record.lastRunAt ? Date.parse(record.lastRunAt) : Number.NaN;
      recalcTargetMs = Number.isFinite(parsedLast) ? parsedLast + nextDelayMs : this.nowMs() + nextDelayMs;
    }
    if (compiledSrc) {
      this.store.writeScript(agentId, triggerId, compiledSrc.source, compiledSrc.compiled);
      record.sourceSha256 = sha256Hex(compiledSrc.source);
      record.sourceBytes = Buffer.byteLength(compiledSrc.source, "utf8");
      record.consecutiveFailures = 0;
    }
    if (resetState === true) {
      this.store.deleteState(agentId, triggerId);
      record.lastFiredDedupeKey = null;
      slot.stateEpoch += 1;
    }
    Object.assign(record, {
      name: nextName,
      intervalSec: nextInterval,
      timeoutSec: nextTimeout,
      updatedAt: this.nowIso(),
      ...(recalcTargetMs !== null ? { nextDueAt: new Date(recalcTargetMs).toISOString() } : {}),
    });
    if (nextDesc !== undefined) record.description = nextDesc;
    else delete record.description;
    this.persistRecordOrRollback(agentId, record, prevRecord);
    if (invalidate) {
      slot.generation += 1;
      for (const run of this.activeRuns) {
        if (run.agentId === agentId && run.triggerId === triggerId && run.kind === "scheduled") {
          run.abortController.abort();
        }
      }
    }
    if (slot.running && slot.inFlight === null && (intervalChanged || invalidate)) {
      if (!invalidate) slot.generation += 1;
      this.armTargetAt(agentId, record, slot, recalcTargetMs ?? this.nowMs() + nextDelayMs);
    }
    return this.toSummary(agentId, record);
  }

  start(agentId: string, triggerId: string, opts?: { immediate?: boolean }): LocalTriggerSummary {
    if (this.stopping) throw SHUTDOWN_ERR();
    const record = this.requireRecord(agentId, triggerId);
    this.store.ensureCompiledScriptPath(agentId, triggerId);
    const slot = this.getSlot(agentId, triggerId);
    const prev = { ...record };
    if (slot.running) {
      if (opts?.immediate === true) {
        const targetAtMs = this.nowMs();
        record.nextDueAt = new Date(targetAtMs).toISOString();
        this.persistRecordOrRollback(agentId, record, prev);
        if (slot.inFlight !== null) {
          slot.pendingImmediate = true;
        } else {
          slot.generation += 1;
          this.armTargetAt(agentId, record, slot, targetAtMs);
        }
      }
      return this.toSummary(agentId, record);
    }
    if (record.lastStatus === "paused_failures") {
      record.consecutiveFailures = 0;
      record.lastStatus = "never";
    }
    const targetAtMs = this.nowMs() + (opts?.immediate === true ? 0 : this.computeDelayMs(record.intervalSec));
    record.enabled = true;
    record.nextDueAt = new Date(targetAtMs).toISOString();
    this.persistRecordOrRollback(agentId, record, prev);
    this.setSlotRunning(slot, true);
    if (slot.inFlight !== null) {
      slot.pendingImmediate = opts?.immediate === true;
    } else {
      slot.generation += 1;
      slot.pendingImmediate = false;
      this.armTargetAt(agentId, record, slot, targetAtMs);
    }
    return this.toSummary(agentId, record);
  }

  runNow(agentId: string, triggerId: string): LocalTriggerSummary {
    if (this.stopping) throw SHUTDOWN_ERR();
    const record = this.requireRecord(agentId, triggerId);
    this.store.ensureCompiledScriptPath(agentId, triggerId);
    const slot = this.getSlot(agentId, triggerId);
    if (slot.inFlight !== null) {
      if (slot.running) slot.pendingImmediate = true;
      return this.toSummary(agentId, record);
    }
    clearTimer(slot);
    slot.generation += 1;
    void this.runScheduledTick(agentId, triggerId, slot.generation, { oneShot: !slot.running, manual: true });
    return this.toSummary(agentId, record);
  }

  async stop(agentId: string, triggerId: string): Promise<LocalTriggerSummary> {
    const record = this.requireRecord(agentId, triggerId);
    const prev = { ...record };
    record.enabled = false;
    record.nextDueAt = null;
    this.persistRecordOrRollback(agentId, record, prev);
    const slot = this.slots.get(this.slotKey(agentId, triggerId));
    if (slot) this.haltSlot(slot);
    await this.haltRuns((r) => r.agentId === agentId && r.triggerId === triggerId && r.kind === "scheduled");
    return this.toSummary(agentId, record);
  }

  resumeAgent(agentId: string): number {
    if (this.stopping) return 0;
    const records = this.ensureLoaded(agentId);
    let resumed = 0;
    for (const record of records.values()) {
      if (!record.enabled) continue;
      const slot = this.getSlot(agentId, record.id);
      if (slot.running) continue;
      try {
        this.store.ensureCompiledScriptPath(agentId, record.id);
      } catch (err) {
        this.options.log?.warn("failed to resume local trigger on startup", {
          agentId, triggerId: record.id, error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      const parsedDue = record.nextDueAt ? Date.parse(record.nextDueAt) : Number.NaN;
      const targetAtMs = Number.isFinite(parsedDue)
        ? parsedDue
        : this.nowMs() + this.computeDelayMs(record.intervalSec);
      if (!Number.isFinite(parsedDue)) {
        record.nextDueAt = new Date(targetAtMs).toISOString();
        this.safePersistAgent(agentId, record.id);
      }
      this.setSlotRunning(slot, true);
      slot.generation += 1;
      this.armTargetAt(agentId, record, slot, targetAtMs);
      resumed += 1;
    }
    return resumed;
  }

  resumePersistedAgents(agentIds: readonly string[]): number {
    let total = 0;
    for (const agentId of agentIds) {
      try {
        total += this.resumeAgent(agentId);
      } catch (err) {
        this.options.log?.warn("failed to resume persisted local triggers for agent", {
          agentId, error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return total;
  }

  async delete(agentId: string, triggerId: string): Promise<{ deleted: true; id: string }> {
    const records = this.ensureLoaded(agentId);
    const prev = records.get(triggerId);
    if (!prev) throw notFoundErr(triggerId);
    records.delete(triggerId);
    try {
      this.persistAgent(agentId);
    } catch (err) {
      records.set(triggerId, prev);
      throw err;
    }
    const key = this.slotKey(agentId, triggerId);
    const slot = this.slots.get(key);
    if (slot) this.haltSlot(slot);
    await this.haltRuns((r) => r.agentId === agentId && r.triggerId === triggerId);
    this.slots.delete(key);
    this.store.deleteTriggerFiles(agentId, triggerId);
    return { deleted: true, id: triggerId };
  }

  status(agentId: string, triggerId?: string, opts?: { includeSource?: boolean }):
    | { triggers: LocalTriggerSummary[] }
    | { trigger: LocalTriggerDetail } {
    if (triggerId === undefined) {
      return { triggers: [...this.ensureLoaded(agentId).values()].map((r) => this.toSummary(agentId, r)) };
    }
    const record = this.requireRecord(agentId, triggerId);
    const source = opts?.includeSource ? this.store.readSource(agentId, record.id) ?? undefined : undefined;
    return {
      trigger: {
        ...record,
        ...this.slotFields(agentId, record.id),
        state: this.store.readState(agentId, record.id),
        ...(source !== undefined ? { source } : {}),
      },
    };
  }

  async test(agentId: string, input: {
    id?: string;
    source?: string;
    name?: string;
    timeoutSec?: number;
    timeoutMs?: number;
    deliver?: boolean;
    commitState?: boolean;
    signal?: AbortSignal;
  }): Promise<LocalTriggerTestOutput> {
    if (this.stopping) throw SHUTDOWN_ERR();
    this.store.assertAgentId(agentId);
    const hasId = input.id !== undefined;
    if (hasId === (input.source !== undefined)) {
      throw new LocalTriggerError("invalid_argument", 400, "Pass either a trigger id or source to test, not both");
    }
    if (!hasId && input.commitState === true) {
      throw new LocalTriggerError("invalid_argument", 400, "--commit-state requires a registered trigger id");
    }
    const record = hasId ? this.requireRecord(agentId, input.id!) : undefined;
    const triggerId = record?.id ?? "lt_draft_test";
    const name = record?.name ?? (input.name !== undefined ? validName(input.name) : "draft-test");
    const scriptOpt = record
      ? { compiledScriptPath: this.store.ensureCompiledScriptPath(agentId, record.id) }
      : { compiledSource: compileTriggerSource(input.source!) };
    const timeoutSec = input.timeoutSec !== undefined
      ? validTimeout(input.timeoutSec)
      : (record?.timeoutSec ?? L.defaultTimeoutSec);
    const timeoutMs = input.timeoutMs ?? this.options.timeoutMsOverrideForTest ?? timeoutSec * 1000;
    const startEpoch = record ? (this.slots.get(this.slotKey(agentId, record.id))?.stateEpoch ?? 0) : 0;

    const ac = new AbortController();
    const testSignal = AbortSignal.any([this.stopAbort.signal, ac.signal, ...(input.signal ? [input.signal] : [])]);
    const failOutput = (
      error: string,
      errorCode: NonNullable<LocalTriggerTestOutput["errorCode"]>,
      extra: { durationMs?: number; stdout?: string; stderr?: string } = {},
    ): LocalTriggerTestOutput => ({
      ...(hasId ? { triggerId } : {}),
      name,
      manual: true,
      durationMs: extra.durationMs ?? 0,
      ...(extra.stdout ? { stdout: extra.stdout } : {}),
      ...(extra.stderr ? { stderr: extra.stderr } : {}),
      ok: false,
      fire: false,
      stateCommitted: false,
      delivered: false,
      error,
      errorCode,
    });

    const runPromise = (async (): Promise<LocalTriggerTestOutput> => {
      if (!(await this.acquireSlot(testSignal))) {
        if (this.stopping) throw SHUTDOWN_ERR();
        return failOutput("Trigger execution cancelled", "aborted");
      }
      try {
        const isAlive = () => !testSignal.aborted && (!hasId || this.hasRecord(agentId, triggerId));
        if (!isAlive()) return failOutput("Trigger execution cancelled", "aborted");
        const nowIso = this.nowIso();
        const res = await executeTriggerScript({
          triggerId,
          name,
          ...scriptOpt,
          cwd: this.ensureWorkdir(agentId),
          manual: true,
          nowIso,
          timeoutMs,
          state: record ? this.store.readState(agentId, record.id) : {},
          signal: testSignal,
        });
        if (!res.ok) return failOutput(res.error, res.kind, res);
        const { outcome } = res;
        const alive = isAlive();
        const curEpoch = hasId ? (this.slots.get(this.slotKey(agentId, triggerId))?.stateEpoch ?? 0) : 0;
        const stateCommitted = Boolean(
          hasId && alive && curEpoch === startEpoch && input.commitState === true && outcome.hasState && outcome.state,
        );
        if (stateCommitted) this.store.writeState(agentId, triggerId, outcome.state!);
        const delivered = alive && input.deliver === true && outcome.fire && outcome.prompt
          ? await this.deliverWakePrompt(agentId, "local-trigger-test", triggerId, name, nowIso, outcome)
          : false;
        const { fire, prompt, payload, dedupeKey, summary, hasState, state: nextState } = outcome;
        return {
          ...(hasId ? { triggerId } : {}),
          name,
          manual: true,
          durationMs: res.durationMs,
          ...(res.stdout ? { stdout: res.stdout } : {}),
          ...(res.stderr ? { stderr: res.stderr } : {}),
          ok: true,
          fire,
          stateCommitted,
          delivered,
          ...(prompt !== undefined ? { prompt } : {}),
          ...(payload !== undefined ? { payload } : {}),
          ...(dedupeKey !== undefined ? { dedupeKey } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(hasState ? { nextState } : {}),
        };
      } finally {
        this.releaseSlot();
      }
    })();

    const activeRun: ActiveRun = {
      agentId,
      triggerId: hasId ? triggerId : null,
      kind: "test",
      abortController: ac,
      promise: runPromise,
    };
    this.activeRuns.add(activeRun);
    this.options.onActivity?.();
    try {
      return await runPromise;
    } finally {
      this.activeRuns.delete(activeRun);
      this.options.onActivity?.();
    }
  }

  inFlightRunCount(): number {
    return this.activeRuns.size;
  }

  async stopForAgent(agentId: string): Promise<void> {
    const prefix = `${agentId}\0`;
    for (const [key, slot] of this.slots.entries()) {
      if (key.startsWith(prefix)) this.haltSlot(slot);
    }
    await this.haltRuns((r) => r.agentId === agentId);
  }

  async purgeAgent(agentId: string): Promise<void> {
    this.recordsByAgent.delete(agentId);
    await this.stopForAgent(agentId);
    const prefix = `${agentId}\0`;
    for (const key of [...this.slots.keys()]) if (key.startsWith(prefix)) this.slots.delete(key);
    this.recordsByAgent.delete(agentId);
    this.store.purgeAgentDir(agentId);
  }

  async stopAll(): Promise<void> {
    this.stopping = true;
    this.stopAbort.abort();
    while (this.runWaiters.length > 0) this.runWaiters.shift()!();
    for (const slot of this.slots.values()) this.haltSlot(slot);
    await this.haltRuns(() => true);
    this.slots.clear();
  }
}
