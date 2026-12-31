import { mkdirSync } from "node:fs";
import type {
  AgentMessage,
  BackendId,
  ConfigOf,
  HostCleanupResult,
  PreparedExecutionResource,
} from "../contract.js";
import type {
  AdapterEvent,
  AdapterLaunchContext,
  LaneAdmission,
  RuntimeLane,
} from "../internal/adapter.js";
import { writeAgentFile } from "../internal/agent-file.js";
import { scrubDriverErrorMessage } from "../internal/errors.js";
import {
  driverError,
  inputReferences,
  SpawnStartFailureError,
  StructuredLaneAdmissionError,
  TransientStartFailureError,
} from "./logical-session-types.js";
import type { LaneStopSettlement, LogicalSessionContext } from "./logical-session-types.js";
import { emitSessionEvent } from "./logical-session-events.js";

const DEFAULT_TRANSIENT_START_RETRY_DELAYS_MS: readonly number[] = [500, 1_500];
const DEFINITIVE_OS_ERROR_CODES = new Set(["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR"]);
const TRANSIENT_START_ERROR_RE = /\b(?:EOF|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND)\b|socket hang up|fetch failed|connection reset|unexpected eof/i;

function isTransientStartError(error: unknown): boolean {
  if (error instanceof TransientStartFailureError) return true;
  if (error instanceof StructuredLaneAdmissionError) return false;
  if (error instanceof SpawnStartFailureError) {
    return error.retryable && TRANSIENT_START_ERROR_RE.test(error.message);
  }
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === "string" && DEFINITIVE_OS_ERROR_CODES.has(code)) return false;
  if (typeof code === "string" && TRANSIENT_START_ERROR_RE.test(code)) return true;
  return TRANSIENT_START_ERROR_RE.test(error.message);
}

function waitStartRetryDelay<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  delayMs: number,
  generation: number,
): Promise<void> {
  if (delayMs <= 0 || !isOpenCurrent(ctx, generation)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      if (ctx.cancelStartRetry === finish) ctx.cancelStartRetry = undefined;
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    timer.unref?.();
    ctx.cancelStartRetry = finish;
  });
}

export function enterStopping<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): string {
  const openAbort = ctx.openAbort;
  ctx.openAbort = undefined;
  openAbort?.abort();
  const cancelStartRetry = ctx.cancelStartRetry;
  ctx.cancelStartRetry = undefined;
  cancelStartRetry?.();
  if (ctx.state !== "stopping") {
    ctx.state = "stopping";
    ctx.lifecycleGeneration += 1;
    ctx.closedLaneTombstone = undefined;
  }
  ctx.stopRequestId ??= ctx.host.createId();
  return ctx.stopRequestId;
}

function isOpenCurrent<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  generation: number,
): boolean {
  return generation === ctx.lifecycleGeneration
    && ctx.state === "starting"
    && !ctx.finishing
    && !ctx.terminalResult;
}

export function isStartCurrent<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  generation: number,
  turnId: string,
): boolean {
  return isOpenCurrent(ctx, generation) && ctx.activeTurn?.turnId === turnId;
}

function buildInternalContext<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  prompt: string,
  abortSignal?: AbortSignal,
): AdapterLaunchContext<Id, ConfigOf<Specs, Id>> {
  return {
    backend: ctx.backend,
    agentId: ctx.launch.launchId,
    launchId: ctx.launch.launchId,
    workingDirectory: ctx.launch.workingDirectory,
    standingPrompt: ctx.launch.instructions,
    instructionDelivery: ctx.launch.instructionDelivery,
    interactivePermissions: ctx.launch.interactivePermissions,
    prompt,
    inputs: inputReferences(ctx.turnAdmission?.messages ?? []),
    prepared: ctx.prepared,
    ...(abortSignal ? { abortSignal } : {}),
    config: {
      sessionId: ctx.backendSessionId ?? ctx.launch.resumeSessionId,
      runtimeConfig: ctx.config,
    },
  };
}

export async function openPhysicalLane<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  prompt: string,
  generation: number,
): Promise<LaneAdmission | null> {
  if (!ctx.instructionsMaterialized) {
    if (ctx.launch.instructionDelivery !== "append_only") {
      mkdirSync(ctx.launch.workingDirectory, { recursive: true });
      const strategy = ctx.adapter.instructionDelivery;
      if (strategy.kind === "workspace_file" && ctx.launch.instructions) {
        writeAgentFile(ctx.launch.workingDirectory, ctx.launch.instructions, strategy);
      }
    }
    ctx.instructionsMaterialized = true;
  }
  const effectivePrompt =
    ctx.launch.instructionDelivery === "append_only"
    && ctx.launch.instructions.trim().length > 0
    && ctx.adapter.instructionDelivery.kind !== "native"
    && !ctx.adapter.nativeAppendPrompt
    && !(ctx.backendSessionId ?? ctx.launch.resumeSessionId)
      ? `<alook_context>\n${ctx.launch.instructions.trim()}\n</alook_context>\n\n${prompt}`
      : prompt;
  const retryDelays = ctx.transientStartRetryDelaysMs ?? DEFAULT_TRANSIENT_START_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await openPhysicalLaneOnce(ctx, effectivePrompt, generation);
    } catch (error) {
      const sawSessionInit = ctx.turnAdmission?.pendingEvents.some((entry) => entry.event.kind === "session_init") ?? false;
      if (!isOpenCurrent(ctx, generation) || sawSessionInit || attempt >= retryDelays.length || !isTransientStartError(error)) {
        throw error;
      }
      const failedLane = ctx.lane;
      if (failedLane) {
        ctx.lane = null;
        await settleLaneStop(ctx, failedLane, "failed_start", 0);
      }
      if (ctx.turnAdmission) ctx.turnAdmission.pendingEvents.length = 0;
      ctx.turnError = undefined;
      if (!isOpenCurrent(ctx, generation)) return null;
      await waitStartRetryDelay(ctx, retryDelays[attempt]!, generation);
      if (!isOpenCurrent(ctx, generation)) return null;
    }
  }
}

async function openPhysicalLaneOnce<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  effectivePrompt: string,
  generation: number,
): Promise<LaneAdmission | null> {
  const openAbort = new AbortController();
  ctx.openAbort = openAbort;
  const launchCtx = buildInternalContext(ctx, effectivePrompt, openAbort.signal);
  let lane: RuntimeLane;
  try {
    lane = await ctx.adapter.openLane(launchCtx, {
      onRawStdoutLine: (text) => ctx.host.onRawOutput({
        backend: ctx.backend,
        launchId: ctx.launch.launchId,
        stream: "stdout",
        text,
      }),
    });
  } catch (error) {
    if (ctx.openAbort === openAbort) ctx.openAbort = undefined;
    if (!isOpenCurrent(ctx, generation)) return null;
    throw error;
  }
  if (ctx.openAbort === openAbort) ctx.openAbort = undefined;
  ctx.physicalOpenCount += 1;
  ctx.lane = lane;
  attachPhysicalLane(ctx, lane, generation);
  if (!isOpenCurrent(ctx, generation)) {
    await settleLaneStop(ctx, lane, "stale_open", 0);
    if (ctx.lane === lane) ctx.lane = null;
    return null;
  }
  let admission: LaneAdmission;
  try {
    admission = await lane.start({
      text: effectivePrompt,
      sessionId: launchCtx.config.sessionId,
      terminalOwner: ctx.activeTurn?.terminalOwner,
      inputs: inputReferences(ctx.turnAdmission?.messages ?? []),
    });
  } catch (error) {
    if (isOpenCurrent(ctx, generation)) throw error;
    await settleLaneStop(ctx, lane, "stale_open", 0);
    if (ctx.lane === lane) ctx.lane = null;
    return null;
  }
  if (!isOpenCurrent(ctx, generation)) {
    await settleLaneStop(ctx, lane, "stale_open", 0);
    if (ctx.lane === lane) ctx.lane = null;
    return null;
  }
  if (!admission.ok) {
    if (admission.reason === "reset_required" || admission.reason === "incompatible_configuration") {
      throw new StructuredLaneAdmissionError(admission.reason, admission.error ?? admission.reason);
    }
    if (admission.reason === "authentication") {
      throw new StructuredLaneAdmissionError("authentication_required", admission.error ?? admission.reason);
    }
    if (admission.reason === "transient_start_failure") {
      throw new TransientStartFailureError(admission.error ?? admission.reason);
    }
    if (admission.details) {
      throw new SpawnStartFailureError(
        admission.error ?? admission.reason,
        admission.details,
        admission.retryable ?? true,
      );
    }
    throw new Error(admission.error ?? admission.reason);
  }
  return admission;
}

function attachPhysicalLane<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  lane: RuntimeLane,
  generation: number,
): void {
  const current = () => ctx.lane === lane && ctx.lifecycleGeneration === generation;
  lane.on("runtime_event", (event: unknown) => {
    if (!current()) return;
    const admission = ctx.turnAdmission;
    if (admission && !admission.finalized && admission.turnId === ctx.activeTurn?.turnId) {
      admission.pendingEvents.push({ event: event as AdapterEvent, physicalOwner: lane, generation });
      return;
    }
    ctx.ops.onAdapterEvent(event as AdapterEvent, lane, generation);
  });
  lane.on("stderr", (value: unknown) => {
    if (!current()) return;
    const text = String(value);
    ctx.host.onRawOutput({
      backend: ctx.backend,
      launchId: ctx.launch.launchId,
      stream: "stderr",
      text,
    });
    emitSessionEvent(ctx, {
      type: "diagnostic",
      severity: "warning",
      source: ctx.backend,
      message: scrubDriverErrorMessage(text, "Runtime emitted a warning"),
    });
  });
  lane.on("error", (error: unknown) => {
    if (current()) handleLaneError(ctx, error, lane, generation);
  });
  lane.on("exit", (info: unknown) => {
    if (current()) void handleLaneExit(ctx, lane, info);
  });
}

export function sendPhysicalLane<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  text: string,
  mode: "busy" | "idle",
  messages: readonly AgentMessage[] = [],
): Promise<LaneAdmission> {
  if (!ctx.lane) return Promise.reject(new Error("runtime lane is not open"));
  return ctx.lane.send({
    text,
    mode,
    sessionId: ctx.backendSessionId ?? ctx.launch.resumeSessionId,
    terminalOwner: mode === "idle" ? ctx.activeTurn?.terminalOwner : undefined,
    inputs: inputReferences(messages),
  })
    .then((result) => {
      if (!result.ok) {
        if (result.reason === "runtime_busy") {
          throw new StructuredLaneAdmissionError("runtime_busy", result.error ?? result.reason);
        }
        throw new Error(result.error ?? result.reason);
      }
      return result;
    });
}

function handleLaneError<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  error: unknown,
  physicalOwner: RuntimeLane,
  generation: number,
): void {
  const message = error instanceof Error ? error.message : String(error);
  ctx.ops.onAdapterEvent({ kind: "error", message }, physicalOwner, generation);
}

async function handleLaneExit<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  lane: RuntimeLane,
  info: unknown,
): Promise<void> {
  if (ctx.lane !== lane || ctx.state === "closed" || ctx.retiringLane === lane) return;
  ctx.retiringLane = lane;
  const stoppingBeforeExit = ctx.state === "stopping" || ctx.finishing;
  const expectedTurnExit = ctx.adapter.execution.lifetime === "turn" && ctx.processTurnEnded;
  if (!stoppingBeforeExit && !expectedTurnExit) enterStopping(ctx);
  const settlement = await settleLaneStop(ctx, lane, "runtime_exit", 0);
  if (ctx.lane === lane) ctx.lane = null;
  if (ctx.retiringLane === lane) ctx.retiringLane = null;
  if (ctx.terminalResult || stoppingBeforeExit) return;
  if (expectedTurnExit && settlement.status === "stopped") {
    ctx.processTurnEnded = false;
    await ctx.ops.startNextQueued();
    return;
  }
  const facts = info as { code?: number | null; signal?: string | null } | undefined;
  const error = settlement.status === "stopped"
    ? driverError("process", "runtime_exit", "Runtime exited unexpectedly", true)
    : settlement.error;
  emitSessionEvent(ctx, { type: "session_failed", error });
  await ctx.ops.finish(
    (cleanup) => ({
      outcome: "crashed",
      requested: false,
      backendSessionId: ctx.backendSessionId,
      exitCode: facts?.code ?? null,
      signal: facts?.signal ?? null,
      error,
      cleanup,
    }),
    "crash",
  );
}

function recordLaneStop<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  settlement: LaneStopSettlement,
): LaneStopSettlement {
  if (settlement.status === "stopped") return settlement;
  const cleanup = { status: settlement.status, error: settlement.error };
  if (ctx.terminalResult) {
    try {
      ctx.host.onRawOutput({
        backend: ctx.backend,
        launchId: ctx.launch.launchId,
        stream: "stderr",
        text: `${settlement.error.code}: ${settlement.error.message}`,
      });
    } catch { /* Observation cannot reopen or change a sealed session result. */ }
  } else {
    ctx.laneCleanupFailure ??= cleanup;
    emitSessionEvent(ctx, { type: "diagnostic", severity: "error", source: ctx.backend, message: settlement.error.message });
  }
  return settlement;
}

/** The force deadline is separate from the bounded wait for physical teardown. */
export async function settleLaneStop<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  lane: RuntimeLane,
  reason: string,
  forceAfterMs: number,
): Promise<LaneStopSettlement> {
  type StopResult = { kind: "stopped" } | { kind: "failed"; error: unknown };
  const stopped: Promise<StopResult> = Promise.resolve()
    .then(() => lane.stop({ reason, forceAfterMs }))
    .then(
      () => ({ kind: "stopped" }),
      (error: unknown) => ({ kind: "failed", error }),
    );
  const failure = (error: unknown, forced: boolean) => recordLaneStop(ctx, {
    status: "failed",
    forced,
    error: driverError("process", "stop_failed", String(error), true),
  });
  let outerTimer: ReturnType<typeof setTimeout> | undefined;
  const outerDeadlineMs = forceAfterMs >= 1_000 ? forceAfterMs + 1_000 : forceAfterMs;
  const outerDeadline = new Promise<{ kind: "outer_deadline" }>((resolve) => {
    outerTimer = setTimeout(() => resolve({ kind: "outer_deadline" }), outerDeadlineMs);
    outerTimer.unref?.();
  });
  const first = await Promise.race([stopped, outerDeadline]);
  if (outerTimer) clearTimeout(outerTimer);
  if (first.kind === "stopped") return { status: "stopped", forced: false };
  if (first.kind === "failed") return failure(first.error, false);

  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  const cleanupDeadline = new Promise<{ kind: "cleanup_deadline" }>((resolve) => {
    cleanupTimer = setTimeout(() => resolve({ kind: "cleanup_deadline" }), ctx.hostReleaseTimeoutMs);
    cleanupTimer.unref?.();
  });
  const final = await Promise.race([stopped, cleanupDeadline]);
  if (cleanupTimer) clearTimeout(cleanupTimer);
  if (final.kind === "failed") return failure(final.error, true);
  if (final.kind === "stopped") return { status: "stopped", forced: true };
  return recordLaneStop(ctx, {
    status: "timed_out",
    forced: true,
    error: driverError("timeout", "lane_stop_timeout", "Runtime physical teardown did not settle before its cleanup deadline"),
  });
}

export async function cleanupHostResource<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  reason: Parameters<PreparedExecutionResource["release"]>[0]["reason"],
): Promise<HostCleanupResult> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutError = driverError("timeout", "host_release_timeout", "Host resource release timed out");
  try {
    const timeout = new Promise<HostCleanupResult>((resolve) => {
      timer = setTimeout(() => {
        abort.abort();
        resolve({ status: "timed_out", error: timeoutError });
      }, ctx.hostReleaseTimeoutMs);
      timer.unref?.();
    });
    const release = Promise.resolve()
      .then(() => ctx.prepared.release({
        reason,
        signal: abort.signal,
        deadlineAt: ctx.host.now() + ctx.hostReleaseTimeoutMs,
      }))
      .then((): HostCleanupResult => ({ status: "released" }))
      .catch((error): HostCleanupResult => ({
        status: "failed",
        error: driverError("internal", "host_release_failed", String(error)),
      }));
    const result = await Promise.race([release, timeout]);
    release.catch(() => {});
    if (result.status === "failed" || result.status === "timed_out") {
      emitSessionEvent(ctx, {
        type: "diagnostic",
        severity: "error",
        source: "host",
        message: result.error.message,
      });
    }
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
