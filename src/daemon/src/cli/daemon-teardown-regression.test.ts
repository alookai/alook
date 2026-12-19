import * as http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { CredentialBroker, startCredentialProxy } from "../credentials/index.js";
import { safeDaemonError } from "./daemon-runner.js";
import { AgentProcessManager } from "../manager/index.js";
import type { AgentSessionResult, DaemonAgentSession } from "../manager/manager-trace-types.js";
import { setTimeout as delay } from "node:timers/promises";

function createRejectedSession(error: Error): DaemonAgentSession {
  const closed = Promise.reject(error);
  void closed.catch(() => {});
  return {
    sessionInstanceId: "failed-prior-session",
    events: {
      maxBufferedBytes: 1024,
      async *[Symbol.asyncIterator]() {},
    },
    closed,
    start: async () => ({ status: "accepted", requestId: "req-1" }),
    send: async () => ({ status: "accepted", requestId: "req-2" }),
    interrupt: async () => ({ status: "accepted", requestId: "req-3" }),
    stop: async (): Promise<{ status: "stopped"; requestId: string }> => ({ status: "stopped", requestId: "req-4" }),
    snapshot: () => ({
      backend: "codex",
      state: "closed",
      sessionInstanceId: "failed-prior-session",
      backendSessionId: null,
      launchId: "launch-1",
    }),
  } as unknown as DaemonAgentSession;
}

describe("daemon teardown reliability regressions (D-P1-4)", () => {
  it("evicts sessions that failed before shutdown so subsequent stopAll() succeeds cleanly", async () => {
    const failed = createRejectedSession(new Error("earlier crash"));
    const mgr = new AgentProcessManager({
      driverFor: () => ({ id: "codex" } as never),
      baseContextFor: (agentId) => ({
        agentId,
        workingDirectory: "/tmp",
        standingPrompt: "test",
        config: {},
      }),
      sessionFactory: () => failed,
      now: Date.now,
    });
    mgr.start();
    mgr.register("a1");
    mgr.deliver("a1", { text: "hello" });

    // Let the failed session settle completely BEFORE shutdown begins.
    await delay(20);
    await expect(mgr.stopAll()).resolves.toBeUndefined();
  });

  it("closes credential proxy immediately even when an HTTP keep-alive socket is open", async () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const proxy = await startCredentialProxy(broker, {});
    const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000 });
    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.get(`${proxy.url}/health`, { agent }, (res) => {
          res.resume();
          res.once("end", resolve);
        });
        req.once("error", reject);
      });

      const startedAt = Date.now();
      await proxy.close();
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      agent.destroy();
    }
  });

  it("scrubs up to 3 inner AggregateError causes in safeDaemonError without leaking tokens", () => {
    const agg = new AggregateError([
      new Error("first failure cmk_SECRET_TOKEN_1"),
      new TypeError("second failure cmt_SECRET_TOKEN_2"),
      new Error("third failure"),
      new Error("fourth should be omitted"),
    ], "Daemon shutdown did not complete cleanly");

    const safe = safeDaemonError(agg);
    expect(safe.errorClass).toBe("AggregateError");
    expect(safe.causes).toHaveLength(3);
    expect(safe.causes?.[0]).toContain("[redacted-token]");
    expect(safe.causes?.[0]).not.toContain("cmk_SECRET_TOKEN_1");
    expect(safe.causes?.[1]).toContain("[redacted-token]");
    expect(safe.causes?.[1]).not.toContain("cmt_SECRET_TOKEN_2");
    expect(safe.error).toContain("third failure");
    expect(safe.error).not.toContain("fourth should be omitted");
  });

  it("gives settleLaneStop outerDeadline headroom above forceAfterMs so ~2s graceful stop is not forced", async () => {
    vi.useFakeTimers();
    try {
      const { settleLaneStop } = await import("../../agent-driver/src/controller/logical-session-lane.js");
      const lane = {
        stop: () => new Promise<void>((resolve) => {
          setTimeout(resolve, 2_000);
        }),
      };
      const ctx = {
        backend: "codex",
        hostReleaseTimeoutMs: 5_000,
        launch: { launchId: "l1" },
        host: { onRawOutput: vi.fn() },
        terminalResult: null,
      } as never;

      const promise = settleLaneStop(ctx, lane as never, "shutdown", 2_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(promise).resolves.toEqual({ status: "stopped", forced: false });
    } finally {
      vi.useRealTimers();
    }
  });
});
