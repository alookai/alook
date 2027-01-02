import type { EventEmitter } from "node:events";
import type { JsonRecord } from "../../internal/acp-lane-base.js";
import type { AdapterEvent, LaneAdmission, LaneInterruptInput, LaneStopInput } from "../../internal/adapter.js";
import {
  isProtocolOrClientHttpError,
  OpenCodeHttpError,
  OpenCodeProtocolError,
  record,
  safeLabel,
  type ActiveRoot,
  type ServiceIdentity,
} from "./service-protocol.js";

export interface TurnCoordinatorState {
  durableBootstrapAdmissionUsed: boolean;
  admissionTail: Promise<void>;
  reevaluate: boolean;
  reevaluateDelayMs: number | undefined;
}

export function createTurnCoordinatorState(): TurnCoordinatorState {
  return {
    durableBootstrapAdmissionUsed: false,
    admissionTail: Promise.resolve(),
    reevaluate: false,
    reevaluateDelayMs: undefined,
  };
}

export interface TurnCoordinatorHost {
  readonly events: EventEmitter;
  readonly turnState: TurnCoordinatorState;
  readonly activePollMs: number;
  isReady(): boolean;
  isStopping(): boolean;
  getSessionId(): string | null;
  getIdentity(): ServiceIdentity | null;
  identityMatches(): boolean;
  isIdentity(identity: ServiceIdentity): boolean;
  getActiveRoot(): ActiveRoot | null;
  setActiveRoot(root: ActiveRoot | null): void;
  getDurableGap(): boolean;
  getLastDurableSeq(): number;
  getEvaluating(): boolean;
  setEvaluating(evaluating: boolean): void;
  getEvaluationTimer(): ReturnType<typeof setTimeout> | undefined;
  setEvaluationTimer(timer: ReturnType<typeof setTimeout> | undefined): void;
  clearToolNames(): void;
  waitForLiveStream(): Promise<void>;
  waitForStreams(): Promise<void>;
  catchUpHistory(project: boolean): Promise<void>;
  fetchJsonWithTimeout(
    path: string,
    init: RequestInit,
    operation: string,
  ): Promise<{ response: Response; body: unknown }>;
  requestNoContent(
    path: string,
    method: "POST",
    body: JsonRecord | undefined,
    operation: string,
  ): Promise<void>;
  barrierStillCurrent(root: ActiveRoot, identity: ServiceIdentity, generation: number): boolean;
  scheduleEvaluation(delayMs?: number): void;
  evaluateTerminal(): Promise<void>;
  stop(input?: LaneStopInput): Promise<void>;
  diagnostic(severity: "warning" | "error", message: string): void;
  protocolFailure(message: string, cause?: unknown): void;
}

export function createActiveRoot(receipt: string, baselineSeq: number): ActiveRoot {
  return {
    receipt,
    baselineSeq,
    frontier: new Map(),
    durableAdmissions: new Map(),
    observedAdmissions: new Set(),
    outcomes: [],
    generation: 0,
    pendingAdmissions: 0,
    interrupted: false,
    interruptPending: false,
  };
}

export async function interruptActiveRoot(
  host: TurnCoordinatorHost,
  input: LaneInterruptInput,
): Promise<boolean> {
  const root = host.getActiveRoot();
  const sessionId = host.getSessionId();
  if (!host.isReady() || !root || !sessionId || host.isStopping() || !host.identityMatches()) return false;
  root.generation += 1;
  root.interrupted = true;
  root.interruptPending = true;
  try {
    await host.requestNoContent(
      `/api/session/${encodeURIComponent(sessionId)}/interrupt`,
      "POST",
      undefined,
      "session interrupt",
    );
    root.interruptPending = false;
    setTimeout(() => host.scheduleEvaluation(), 0).unref?.();
    return true;
  } catch (error) {
    root.interruptPending = false;
    host.events.emit("runtime_event", {
      kind: "runtime_diagnostic",
      severity: "error",
      source: "opencode.v2",
      message: `OpenCode interrupt failed (${safeLabel(input.requestId)})`,
    } satisfies AdapterEvent);
    void host.stop({ reason: "interrupt_timeout", forceAfterMs: 0 }).catch(() => {});
    throw error;
  }
}

export function scheduleTurnEvaluation(host: TurnCoordinatorHost, delayMs = 0): void {
  if (!host.getActiveRoot() || host.isStopping()) return;
  if (host.getEvaluating()) {
    host.turnState.reevaluate = true;
    host.turnState.reevaluateDelayMs = host.turnState.reevaluateDelayMs === undefined
      ? delayMs
      : Math.min(host.turnState.reevaluateDelayMs, delayMs);
    return;
  }
  if (host.getEvaluationTimer()) return;
  const timer = setTimeout(() => {
    host.setEvaluationTimer(undefined);
    void host.evaluateTerminal();
  }, delayMs);
  timer.unref?.();
  host.setEvaluationTimer(timer);
}

export function enqueuePromptAdmission(
  host: TurnCoordinatorHost,
  text: string,
  delivery: "queue" | "steer",
  messageId: string,
): Promise<LaneAdmission> {
  const root = host.getActiveRoot();
  if (!root) return Promise.resolve({ ok: false, reason: "not_ready" });
  root.generation += 1;
  root.pendingAdmissions += 1;
  const run = host.turnState.admissionTail.then(async (): Promise<LaneAdmission> => {
    const sessionId = host.getSessionId();
    if (!host.isReady() || host.isStopping() || host.getActiveRoot() !== root || !sessionId || !host.identityMatches()) {
      return { ok: false, reason: "closed" };
    }
    await host.waitForLiveStream();
    // OpenCode 1.17.20 does not flush the durable SSE response headers until
    // the first durable event. The first prompt admission creates that event,
    // so waiting for the durable fetch here deadlocks startup. History closes
    // the pre-admission gap; after this POST releases the stream, the normal
    // durable cursor/frontier barrier remains the sole terminal authority.
    if (host.getDurableGap() && host.turnState.durableBootstrapAdmissionUsed) await host.waitForStreams();
    host.turnState.durableBootstrapAdmissionUsed = true;
    if (host.getDurableGap()) await host.catchUpHistory(true);
    const { response, body: responseBody } = await host.fetchJsonWithTimeout(
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: messageId, prompt: { text }, delivery, resume: true }),
      },
      "prompt admission",
    );
    if (!response.ok) throw new OpenCodeHttpError(response.status, "prompt admission");
    const body = record(responseBody);
    const admitted = record(body?.data);
    if (
      admitted?.id !== messageId
      || admitted.sessionID !== sessionId
      || admitted.delivery !== delivery
      || !Number.isInteger(admitted.admittedSeq)
      || Number(admitted.admittedSeq) < 0
    ) {
      throw new OpenCodeProtocolError("OpenCode prompt admission returned an invalid receipt");
    }
    root.frontier.set(messageId, Number(admitted.admittedSeq));
    const durableSeq = root.durableAdmissions.get(messageId);
    if (durableSeq !== undefined) {
      if (durableSeq !== Number(admitted.admittedSeq)) {
        throw new OpenCodeProtocolError("OpenCode durable prompt admission sequence did not match its receipt");
      }
      root.observedAdmissions.add(messageId);
    } else {
      void host.catchUpHistory(true).catch((error) => {
        if (!host.isStopping() && host.getActiveRoot() === root) {
          if (isProtocolOrClientHttpError(error)) {
            host.protocolFailure("OpenCode session history violated the v2 protocol", error);
            return;
          }
          host.diagnostic("warning", "OpenCode durable admission catch-up failed; waiting for SSE replay");
        }
      });
    }
    return { ok: true, acceptedAs: delivery === "steer" ? "steer" : "prompt", receipt: messageId };
  }).catch((error) => {
    if (!host.isStopping() && host.getActiveRoot() === root) {
      host.protocolFailure("OpenCode prompt admission did not produce a valid durable receipt", error);
    }
    throw error;
  }).finally(() => {
    root.pendingAdmissions -= 1;
    host.scheduleEvaluation();
  });
  host.turnState.admissionTail = run.then(() => {}, () => {});
  return run;
}

function settleActiveRoot(
  host: TurnCoordinatorHost,
  root: ActiveRoot,
  success: boolean,
  message?: string,
  code = "opencode.turn_failed",
): void {
  if (host.getActiveRoot() !== root) return;
  host.setActiveRoot(null);
  host.clearToolNames();
  if (!success) {
    host.events.emit("runtime_event", {
      kind: "error",
      code,
      message: message ?? "OpenCode turn failed",
    } satisfies AdapterEvent);
  }
  host.events.emit("runtime_event", {
    kind: "turn_end",
    sessionId: host.getSessionId() ?? undefined,
    turnOwner: root.receipt,
    outcome: success ? "success" : "failed",
  } satisfies AdapterEvent);
}

export async function evaluateActiveBarrier(host: TurnCoordinatorHost): Promise<void> {
  const root = host.getActiveRoot();
  const identity = host.getIdentity();
  if (!root || !identity || host.isStopping() || host.getEvaluating()) return;
  if (
    root.pendingAdmissions > 0
    || root.interruptPending
    || host.getDurableGap()
    || root.frontier.size === 0
    || root.observedAdmissions.size !== root.frontier.size
  ) return;
  const maxAdmission = Math.max(...root.frontier.values());
  if (host.getLastDurableSeq() < maxAdmission) return;
  host.setEvaluating(true);
  const generation = root.generation;
  try {
    const { response, body: responseBody } = await host.fetchJsonWithTimeout(
      "/api/session/active",
      { method: "GET" },
      "active session query",
    );
    if (!response.ok) throw new OpenCodeHttpError(response.status, "active session query");
    const body = record(responseBody);
    const active = record(body?.data);
    if (!active) throw new OpenCodeProtocolError("OpenCode active session query returned invalid data");
    if (!host.barrierStillCurrent(root, identity, generation)) return;
    if (active[host.getSessionId()!] !== undefined) {
      host.scheduleEvaluation(host.activePollMs);
      return;
    }
    await host.catchUpHistory(true);
    if (!host.barrierStillCurrent(root, identity, generation) || host.getDurableGap()) return;
    if (
      root.observedAdmissions.size !== root.frontier.size
      || host.getLastDurableSeq() < maxAdmission
    ) return;
    const outcome = root.outcomes
      .filter((item) => item.seq > maxAdmission)
      .sort((left, right) => left.seq - right.seq)
      .at(-1);
    if (!root.interrupted && !outcome) {
      settleActiveRoot(
        host,
        root,
        false,
        "OpenCode drain settled without a durable turn outcome",
        "opencode.missing_outcome",
      );
      return;
    }
    if (outcome && !outcome.ok) {
      settleActiveRoot(
        host,
        root,
        false,
        outcome.message ?? "OpenCode turn failed",
        outcome.code ?? "opencode.turn_failed",
      );
      return;
    }
    settleActiveRoot(host, root, true);
  } catch (error) {
    if (isProtocolOrClientHttpError(error)) {
      host.protocolFailure("OpenCode active barrier violated the v2 protocol", error);
      return;
    }
    if (!host.isStopping() && host.getActiveRoot() === root && host.isIdentity(identity)) {
      host.diagnostic("warning", "OpenCode active barrier query failed; retrying without settling the turn");
      host.scheduleEvaluation(host.activePollMs);
    }
  } finally {
    host.setEvaluating(false);
    if (host.turnState.reevaluate) {
      host.turnState.reevaluate = false;
      const delayMs = host.turnState.reevaluateDelayMs ?? 0;
      host.turnState.reevaluateDelayMs = undefined;
      host.scheduleEvaluation(delayMs);
    }
  }
}
