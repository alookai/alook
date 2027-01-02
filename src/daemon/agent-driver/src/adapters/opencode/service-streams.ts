import type { EventEmitter } from "node:events";
import type { JsonRecord } from "../../internal/acp-lane-base.js";
import type { AdapterEvent } from "../../internal/adapter.js";
import {
  computeReconnectDelayMs,
  delay,
  isProtocolOrClientHttpError,
  makeGate,
  OpenCodeHttpError,
  OpenCodeProtocolError,
  RECONNECT_MAX_DELAY_MS,
  RECONNECT_RESET_AFTER_MS,
  record,
  type ServiceIdentity,
  type StreamGate,
} from "./service-protocol.js";

export interface ServiceStreamState {
  durableAbort?: AbortController;
  liveAbort?: AbortController;
  durableTask?: Promise<void>;
  durableGate: StreamGate;
  liveGate: StreamGate;
  readonly handledPermissions: Set<string>;
  readonly permissionFlights: Map<string, Promise<void>>;
}

export function createServiceStreamState(): ServiceStreamState {
  return {
    durableGate: makeGate(),
    liveGate: makeGate(),
    handledPermissions: new Set<string>(),
    permissionFlights: new Map<string, Promise<void>>(),
  };
}

export function abortServiceStreams(state: ServiceStreamState, error: Error): void {
  state.durableAbort?.abort();
  state.liveAbort?.abort();
  state.durableGate.reject(error);
  state.liveGate.reject(error);
}

export interface StreamLoopHost {
  readonly events: EventEmitter;
  readonly streamState: ServiceStreamState;
  readonly reconnectDelayMs: number;
  readonly reconnectMaxDelayMs?: number;
  readonly reconnectResetAfterMs?: number;
  readonly now?: () => number;
  readonly random?: () => number;
  isStopping(): boolean;
  isIdentity(identity: ServiceIdentity): boolean;
  getSessionId(): string | null;
  getLastDurableSeq(): number;
  setDurableGap(gap: boolean): void;
  getPermissionEventType(): string;
  getPermissionReply(): JsonRecord;
  openStream(path: string, lifecycle: AbortController, operation: string): Promise<Response>;
  catchUpHistory(project: boolean): Promise<void>;
  consumeSse(response: Response, consume: (value: unknown) => Promise<void>): Promise<void>;
  handleDurableEvent(value: unknown, project: boolean): Promise<number>;
  recoverPendingPermissions(): Promise<void>;
  handleLiveEvent(value: unknown): Promise<void>;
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
  replyPermission(requestId: string): Promise<void>;
  scheduleEvaluation(): void;
  diagnostic(severity: "warning" | "error", message: string): void;
  protocolFailure(message: string, cause?: unknown): void;
}

interface ReconnectSchedule {
  now(): number;
  next(establishedAt: number | null): { attempt: number; waitMs: number };
}

function createReconnectSchedule(host: StreamLoopHost): ReconnectSchedule {
  const now = host.now ?? Date.now;
  const random = host.random ?? Math.random;
  const maxDelayMs = host.reconnectMaxDelayMs ?? Math.max(host.reconnectDelayMs, RECONNECT_MAX_DELAY_MS);
  const resetAfterMs = host.reconnectResetAfterMs ?? RECONNECT_RESET_AFTER_MS;
  let attempt = 0;
  return {
    now,
    next(establishedAt) {
      if (establishedAt !== null && now() - establishedAt >= resetAfterMs) {
        attempt = 0;
      }
      attempt += 1;
      return {
        attempt,
        waitMs: computeReconnectDelayMs(attempt, host.reconnectDelayMs, maxDelayMs, random),
      };
    },
  };
}

function isLoopStopped(
  host: StreamLoopHost,
  identity: ServiceIdentity,
  signal: AbortSignal,
): boolean {
  return host.isStopping() || !host.isIdentity(identity) || signal.aborted;
}

export async function runDurableStreamLoop(
  host: StreamLoopHost,
  identity: ServiceIdentity,
): Promise<void> {
  const state = host.streamState;
  const reconnect = createReconnectSchedule(host);
  while (!host.isStopping() && host.isIdentity(identity)) {
    host.setDurableGap(true);
    const gate = state.durableGate;
    const controller = new AbortController();
    state.durableAbort = controller;
    let establishedAt: number | null = null;
    let transportFailure = false;
    try {
      const path = `/api/session/${encodeURIComponent(host.getSessionId()!)}/event?after=${host.getLastDurableSeq()}`;
      const response = await host.openStream(path, controller, "durable event stream");
      await host.catchUpHistory(true);
      if (!host.isIdentity(identity)) return;
      establishedAt = reconnect.now();
      host.setDurableGap(false);
      gate.resolve();
      host.scheduleEvaluation();
      await host.consumeSse(response, async (value) => { await host.handleDurableEvent(value, true); });
    } catch (error) {
      if (isLoopStopped(host, identity, controller.signal)) return;
      if (isProtocolOrClientHttpError(error)) {
        host.protocolFailure("OpenCode durable event stream violated the v2 protocol", error);
        return;
      }
      transportFailure = true;
    }
    if (isLoopStopped(host, identity, controller.signal)) return;
    host.setDurableGap(true);
    if (state.durableGate === gate) {
      state.durableGate = makeGate();
      // A pre-open failure leaves the old gate unresolved. Wake its waiters
      // so they can observe the generation change and bind to the retry.
      gate.resolve();
    }
    const { attempt, waitMs } = reconnect.next(establishedAt);
    const detail = `(attempt=${attempt}, backoffMs=${waitMs})`;
    host.diagnostic(
      "warning",
      transportFailure
        ? `OpenCode durable event stream reconnecting after transport failure ${detail}`
        : `OpenCode durable event stream disconnected; replaying from its cursor ${detail}`,
    );
    host.events.emit("runtime_event", {
      kind: "runtime_metric",
      name: "sse_reconnect",
      increment: 1,
    } satisfies AdapterEvent);
    await delay(waitMs, controller.signal);
    if (isLoopStopped(host, identity, controller.signal)) return;
  }
}

export async function runLiveStreamLoop(
  host: StreamLoopHost,
  identity: ServiceIdentity,
): Promise<void> {
  const state = host.streamState;
  const reconnect = createReconnectSchedule(host);
  while (!host.isStopping() && host.isIdentity(identity)) {
    const gate = state.liveGate;
    const controller = new AbortController();
    state.liveAbort = controller;
    let establishedAt: number | null = null;
    let transportFailure = false;
    try {
      const response = await host.openStream("/api/event", controller, "live event stream");
      await host.recoverPendingPermissions();
      if (!host.isIdentity(identity)) return;
      establishedAt = reconnect.now();
      gate.resolve();
      await host.consumeSse(response, (value) => host.handleLiveEvent(value));
    } catch (error) {
      if (isLoopStopped(host, identity, controller.signal)) return;
      if (isProtocolOrClientHttpError(error)) {
        host.protocolFailure("OpenCode live event stream violated the v2 protocol", error);
        return;
      }
      transportFailure = true;
    }
    if (isLoopStopped(host, identity, controller.signal)) return;
    if (state.liveGate === gate) {
      state.liveGate = makeGate();
      gate.resolve();
    }
    const { attempt, waitMs } = reconnect.next(establishedAt);
    const detail = `(attempt=${attempt}, backoffMs=${waitMs})`;
    host.diagnostic(
      "warning",
      transportFailure
        ? `OpenCode live event stream reconnecting after transport failure ${detail}`
        : `OpenCode live event stream disconnected; reconnecting ${detail}`,
    );
    host.events.emit("runtime_event", {
      kind: "runtime_metric",
      name: "sse_reconnect",
      increment: 1,
    } satisfies AdapterEvent);
    await delay(waitMs, controller.signal);
    if (isLoopStopped(host, identity, controller.signal)) return;
  }
}

export async function handleLivePermissionEvent(
  host: StreamLoopHost,
  value: unknown,
): Promise<void> {
  const event = record(value);
  const data = record(event?.data);
  if (event?.type !== host.getPermissionEventType() || data?.sessionID !== host.getSessionId()) return;
  if (typeof data.id !== "string" || !/^per/.test(data.id)) {
    throw new OpenCodeProtocolError("OpenCode emitted a malformed permission request");
  }
  await host.replyPermission(data.id);
}

export async function recoverSessionPermissions(host: StreamLoopHost): Promise<void> {
  const sessionId = host.getSessionId();
  if (!sessionId) return;
  const { response, body: responseBody } = await host.fetchJsonWithTimeout(
    `/api/session/${encodeURIComponent(sessionId)}/permission`,
    { method: "GET" },
    "permission list",
  );
  if (!response.ok) throw new OpenCodeHttpError(response.status, "permission list");
  const body = record(responseBody);
  if (!Array.isArray(body?.data)) {
    throw new OpenCodeProtocolError("OpenCode permission list returned invalid data");
  }
  for (const item of body.data) {
    const permission = record(item);
    if (permission?.sessionID === sessionId && typeof permission.id === "string") {
      await host.replyPermission(permission.id);
    }
  }
}

export async function replySessionPermission(
  host: StreamLoopHost,
  requestId: string,
): Promise<void> {
  const { handledPermissions, permissionFlights } = host.streamState;
  if (handledPermissions.has(requestId)) return;
  const existing = permissionFlights.get(requestId);
  if (existing) return existing;
  const flight = host.requestNoContent(
    `/api/session/${encodeURIComponent(host.getSessionId()!)}/permission/${encodeURIComponent(requestId)}/reply`,
    "POST",
    host.getPermissionReply(),
    "permission reply",
  )
    .catch((error) => {
      if (!(error instanceof OpenCodeHttpError) || error.status !== 404) throw error;
    })
    .then(() => { handledPermissions.add(requestId); })
    .finally(() => { permissionFlights.delete(requestId); });
  permissionFlights.set(requestId, flight);
  return flight;
}

export async function waitForLiveStreamReady(
  state: ServiceStreamState,
  isStopping: () => boolean,
): Promise<void> {
  while (!isStopping()) {
    const live = state.liveGate;
    await live.promise;
    if (live === state.liveGate) return;
  }
  throw new Error("OpenCode service lane stopped before stream recovery");
}

export async function waitForAllStreamsReady(
  state: ServiceStreamState,
  isStopping: () => boolean,
  getDurableGap: () => boolean,
): Promise<void> {
  while (!isStopping()) {
    const durable = state.durableGate;
    const live = state.liveGate;
    await Promise.all([durable.promise, live.promise]);
    if (!getDurableGap() && durable === state.durableGate && live === state.liveGate) return;
  }
  throw new Error("OpenCode service lane stopped before stream recovery");
}
