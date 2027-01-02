import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterEvent, SpawnedProcessHandle } from "../../internal/adapter.js";
import {
  computeReconnectDelayMs,
  delay,
  OpenCodeHttpError,
  RECONNECT_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
  RECONNECT_RESET_AFTER_MS,
  type ServiceIdentity,
} from "./service-protocol.js";
import {
  abortServiceStreams,
  createServiceStreamState,
  runDurableStreamLoop,
  runLiveStreamLoop,
  type StreamLoopHost,
} from "./service-streams.js";
import { openSseStream, type ServiceTransportConfig } from "./service-transport.js";

function makeIdentity(): ServiceIdentity {
  const proc = Object.assign(new EventEmitter(), {
    pid: 12_345,
    stdout: null,
    stderr: null,
    stdin: null,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  }) as unknown as SpawnedProcessHandle;
  return { generation: 1, process: proc, pid: 12_345 };
}

function makeHost(overrides: Partial<StreamLoopHost> = {}): {
  host: StreamLoopHost;
  diagnostics: Array<{ severity: "warning" | "error"; message: string }>;
  metrics: AdapterEvent[];
  protocolFailures: string[];
  setStopping: (value: boolean) => void;
  setIdentityMatch: (value: boolean) => void;
} {
  let stopping = false;
  let identityMatches = true;
  const events = new EventEmitter();
  const metrics: AdapterEvent[] = [];
  events.on("runtime_event", (event: AdapterEvent) => {
    if (event.kind === "runtime_metric") metrics.push(event);
  });
  const diagnostics: Array<{ severity: "warning" | "error"; message: string }> = [];
  const protocolFailures: string[] = [];
  const host: StreamLoopHost = {
    events,
    streamState: createServiceStreamState(),
    reconnectDelayMs: RECONNECT_DELAY_MS,
    isStopping: () => stopping,
    isIdentity: () => identityMatches,
    getSessionId: () => "ses_test",
    getLastDurableSeq: () => 0,
    setDurableGap: () => {},
    getPermissionEventType: () => "permission.v2.asked",
    getPermissionReply: () => ({ reply: "once" }),
    openStream: async () => new Response(new ReadableStream(), { status: 200 }),
    catchUpHistory: async () => {},
    consumeSse: async () => {},
    handleDurableEvent: async () => 0,
    recoverPendingPermissions: async () => {},
    handleLiveEvent: async () => {},
    fetchJsonWithTimeout: async () => ({ response: new Response(null, { status: 200 }), body: {} }),
    requestNoContent: async () => {},
    replyPermission: async () => {},
    scheduleEvaluation: () => {},
    diagnostic: (severity, message) => diagnostics.push({ severity, message }),
    protocolFailure: (message) => protocolFailures.push(message),
    ...overrides,
  };
  return {
    host,
    diagnostics,
    metrics,
    protocolFailures,
    setStopping: (value) => { stopping = value; },
    setIdentityMatch: (value) => { identityMatches = value; },
  };
}

function parseBackoffDiagnostics(
  diagnostics: readonly { severity: string; message: string }[],
): Array<{ attempt: number; backoffMs: number }> {
  return diagnostics.map((entry) => {
    const match = /\(attempt=(\d+), backoffMs=(\d+)\)$/.exec(entry.message);
    if (!match) throw new Error(`Missing backoff metadata in diagnostic: ${entry.message}`);
    return { attempt: Number(match[1]), backoffMs: Number(match[2]) };
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("OpenCode SSE reconnect backoff helpers", () => {
  it("computes bounded exponential backoff with equal jitter [0.5x, 1.0x] and overflow safety", () => {
    const maxCurve = Array.from({ length: 9 }, (_, index) =>
      computeReconnectDelayMs(index + 1, RECONNECT_DELAY_MS, RECONNECT_MAX_DELAY_MS, () => 1));
    expect(maxCurve).toEqual([100, 200, 400, 800, 1_600, 3_200, 6_400, 10_000, 10_000]);

    const minCurve = Array.from({ length: 9 }, (_, index) =>
      computeReconnectDelayMs(index + 1, RECONNECT_DELAY_MS, RECONNECT_MAX_DELAY_MS, () => 0));
    expect(minCurve).toEqual([50, 100, 200, 400, 800, 1_600, 3_200, 5_000, 5_000]);

    const midCurve = Array.from({ length: 9 }, (_, index) =>
      computeReconnectDelayMs(index + 1, RECONNECT_DELAY_MS, RECONNECT_MAX_DELAY_MS, () => 0.5));
    expect(midCurve).toEqual([75, 150, 300, 600, 1_200, 2_400, 4_800, 7_500, 7_500]);

    expect(computeReconnectDelayMs(1, 100, 10_000, () => Number.NaN)).toBe(75);
    expect(computeReconnectDelayMs(1, 100, 10_000, () => -5)).toBe(50);
    expect(computeReconnectDelayMs(1, 100, 10_000, () => 99)).toBe(100);
    expect(computeReconnectDelayMs(1_000, 100, 10_000, () => 0)).toBe(5_000);
    expect(computeReconnectDelayMs(1_000, 100, 10_000, () => 1)).toBe(10_000);
    expect(computeReconnectDelayMs(0, 100, 10_000, () => 1)).toBe(100);
    expect(computeReconnectDelayMs(-3, 100, 10_000, () => 0)).toBe(50);
    expect(computeReconnectDelayMs(1, 0, 10_000, () => 1)).toBe(0);
    expect(computeReconnectDelayMs(1, Number.NaN, 10_000, () => 1)).toBe(0);
    expect(computeReconnectDelayMs(1, 20_000, 10_000, () => 1)).toBe(20_000);
    expect(computeReconnectDelayMs(1, 20_000, Number.NaN, () => 0)).toBe(10_000);

    const sampled = computeReconnectDelayMs(1, RECONNECT_DELAY_MS, RECONNECT_MAX_DELAY_MS);
    expect(sampled).toBeGreaterThanOrEqual(50);
    expect(sampled).toBeLessThanOrEqual(100);
  });

  it("aborts delay immediately on AbortSignal and cleans up listeners on normal completion", async () => {
    vi.useFakeTimers();

    const preAborted = new AbortController();
    preAborted.abort();
    await delay(10_000, preAborted.signal);
    expect(vi.getTimerCount()).toBe(0);

    await delay(0);
    expect(vi.getTimerCount()).toBe(0);

    const normalController = new AbortController();
    const removeSpy = vi.spyOn(normalController.signal, "removeEventListener");
    let normalDone = false;
    const normalPromise = delay(250, normalController.signal).then(() => { normalDone = true; });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    await normalPromise;
    expect(normalDone).toBe(true);
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

    const abortController = new AbortController();
    let abortedDone = false;
    const abortPromise = delay(10_000, abortController.signal).then(() => { abortedDone = true; });
    expect(vi.getTimerCount()).toBe(1);
    abortController.abort();
    await abortPromise;
    expect(abortedDone).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels response.body on non-2xx SSE opens without leaking unhandled rejections", async () => {
    const cancelOk = vi.fn(async () => {});
    const bodyOk = { cancel: cancelOk } as unknown as ReadableStream<Uint8Array>;
    const transportOk: ServiceTransportConfig = {
      fetchFn: async () => ({ ok: false, status: 503, body: bodyOk } as unknown as Response),
      password: "secret",
      requestControllers: new Set(),
      defaultTimeoutMs: 1_000,
      getBaseUrl: () => "http://127.0.0.1:43123",
      isStopping: () => false,
    };
    await expect(openSseStream(transportOk, "/api/event", new AbortController(), "live event stream"))
      .rejects.toThrow(OpenCodeHttpError);
    expect(cancelOk).toHaveBeenCalledTimes(1);

    const cancelReject = vi.fn(async () => { throw new Error("cancel failed"); });
    const bodyReject = { cancel: cancelReject } as unknown as ReadableStream<Uint8Array>;
    const transportReject: ServiceTransportConfig = {
      ...transportOk,
      fetchFn: async () => ({ ok: false, status: 502, body: bodyReject } as unknown as Response),
    };
    await expect(openSseStream(transportReject, "/api/event", new AbortController(), "live event stream"))
      .rejects.toThrow(OpenCodeHttpError);
    expect(cancelReject).toHaveBeenCalledTimes(1);

    const transportNoBody: ServiceTransportConfig = {
      ...transportOk,
      fetchFn: async () => ({ ok: true, status: 200, body: null } as unknown as Response),
    };
    await expect(openSseStream(transportNoBody, "/api/event", new AbortController(), "live event stream"))
      .rejects.toThrow(OpenCodeHttpError);
  });
});

describe.each(["durable", "live"] as const)("OpenCode %s SSE stream reconnect backoff", (kind) => {
  const runLoop = kind === "durable" ? runDurableStreamLoop : runLiveStreamLoop;

  it("escalates backoff across failures and short server.connected flaps, then resets when healthy", async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    let opens = 0;
    const identity = makeIdentity();

    const { host, diagnostics, metrics, setStopping } = makeHost({
      reconnectDelayMs: 100,
      reconnectMaxDelayMs: 10_000,
      reconnectResetAfterMs: RECONNECT_RESET_AFTER_MS,
      now: () => nowMs,
      random: () => 1,
      openStream: async () => {
        opens += 1;
        if (opens === 1) throw new OpenCodeHttpError(503, `${kind} event stream`);
        return new Response(new ReadableStream(), { status: 200 });
      },
      catchUpHistory: async () => {
        if (kind === "durable" && opens === 2) throw new OpenCodeHttpError(503, "session history");
      },
      recoverPendingPermissions: async () => {
        if (kind === "live" && opens === 2) throw new OpenCodeHttpError(503, "permission list");
      },
      consumeSse: async (_response, consume) => {
        if (opens === 3 || opens === 4) {
          await consume({ type: "server.connected", data: {} });
          await consume({ type: "server.heartbeat", data: {} });
          nowMs += 500;
          return;
        }
        if (opens === 5) {
          nowMs += RECONNECT_RESET_AFTER_MS;
          return;
        }
        setStopping(true);
      },
    });

    const loop = runLoop(host, identity);
    await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(200);
    await vi.advanceTimersByTimeAsync(400);
    await vi.advanceTimersByTimeAsync(800);
    await vi.advanceTimersByTimeAsync(100);
    await loop;

    expect(opens).toBe(6);
    expect(parseBackoffDiagnostics(diagnostics)).toEqual([
      { attempt: 1, backoffMs: 100 },
      { attempt: 2, backoffMs: 200 },
      { attempt: 3, backoffMs: 400 },
      { attempt: 4, backoffMs: 800 },
      { attempt: 1, backoffMs: 100 },
    ]);
    expect(metrics).toEqual(Array.from({ length: 5 }, () => ({
      kind: "runtime_metric",
      name: "sse_reconnect",
      increment: 1,
    })));
  });

  it("wakes immediately on abortServiceStreams during a 10s backoff sleep with zero phantom metrics", async () => {
    vi.useFakeTimers();
    let opens = 0;
    const identity = makeIdentity();

    const { host, diagnostics, metrics, setStopping } = makeHost({
      reconnectDelayMs: 10_000,
      reconnectMaxDelayMs: 10_000,
      now: () => 0,
      random: () => 1,
      openStream: async () => {
        opens += 1;
        throw new OpenCodeHttpError(503, `${kind} event stream`);
      },
    });

    const loop = runLoop(host, identity);
    await vi.waitFor(() => expect(metrics).toHaveLength(1));
    expect(parseBackoffDiagnostics(diagnostics)).toEqual([{ attempt: 1, backoffMs: 10_000 }]);
    expect(vi.getTimerCount()).toBe(1);

    setStopping(true);
    abortServiceStreams(host.streamState, new Error("stopped"));
    await loop;

    expect(opens).toBe(1);
    expect(metrics).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("exits immediately if abortServiceStreams aborts mid-sleep even before isStopping flips", async () => {
    vi.useFakeTimers();
    const identity = makeIdentity();
    const { host, metrics } = makeHost({
      reconnectDelayMs: 10_000,
      reconnectMaxDelayMs: 10_000,
      now: () => 0,
      random: () => 1,
      openStream: async () => {
        throw new OpenCodeHttpError(503, `${kind} event stream`);
      },
    });

    const loop = runLoop(host, identity);
    await vi.waitFor(() => expect(metrics).toHaveLength(1));
    abortServiceStreams(host.streamState, new Error("aborted"));
    await loop;

    expect(metrics).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("suppresses phantom sse_reconnect and gate mutation when consumeSse returns cleanly after stop", async () => {
    const identity = makeIdentity();
    let originalGate: unknown;
    const { host, diagnostics, metrics, setStopping } = makeHost({
      consumeSse: async () => {
        originalGate = kind === "durable" ? host.streamState.durableGate : host.streamState.liveGate;
        setStopping(true);
      },
    });

    await runLoop(host, identity);

    expect(metrics).toHaveLength(0);
    expect(diagnostics).toHaveLength(0);
    const finalGate = kind === "durable" ? host.streamState.durableGate : host.streamState.liveGate;
    expect(finalGate).toBe(originalGate);
  });
});
