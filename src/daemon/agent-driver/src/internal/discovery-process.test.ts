import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SpawnedProcessHandle } from "./adapter.js";
import {
  DiscoveryProcessError,
  mapAcpDiscoveryError,
  runAcpProbeProcess,
} from "./discovery-process.js";

function silentProcess(): SpawnedProcessHandle & { kill: ReturnType<typeof vi.fn> } {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: {
      destroyed: false,
      writableEnded: false,
      writable: true,
      write: vi.fn(() => true),
      on: vi.fn(),
    },
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  });
  return proc as unknown as SpawnedProcessHandle & { kill: ReturnType<typeof vi.fn> };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("discovery-process helpers", () => {
  it("distinguishes timeout, output limit, transport, process, and generic ACP errors", () => {
    expect(mapAcpDiscoveryError("agy", new DiscoveryProcessError("timeout", "timed out"))).toBe(
      "agy_acp_probe_timeout",
    );
    expect(mapAcpDiscoveryError("agy", new DiscoveryProcessError("timeout", "timed out", true))).toBe(
      "agy_acp_probe_timeout",
    );
    expect(mapAcpDiscoveryError("agy", new DiscoveryProcessError("output_limit", "too large"))).toBe(
      "agy_acp_output_limit",
    );
    expect(mapAcpDiscoveryError("agy", new DiscoveryProcessError("transport_unavailable", "closed"))).toBe(
      "agy_acp_transport_unavailable",
    );
    expect(mapAcpDiscoveryError("agy", new DiscoveryProcessError("write_failed", "epipe"))).toBe(
      "agy_acp_transport_unavailable",
    );
    expect(mapAcpDiscoveryError("agy", new DiscoveryProcessError("process_failed", "enoent"))).toBe(
      "agy_acp_process_failed",
    );
    expect(mapAcpDiscoveryError("agy", new DiscoveryProcessError("transport_failed", "reset"))).toBe(
      "agy_acp_process_failed",
    );
    expect(mapAcpDiscoveryError("agy", new DiscoveryProcessError("cleanup_failed", "stuck"))).toBe(
      "agy_acp_probe_failed",
    );
    expect(mapAcpDiscoveryError("agy", new DiscoveryProcessError("request_failed", "bad"))).toBe(
      "agy_acp_probe_failed",
    );
    expect(mapAcpDiscoveryError("agy", new Error("command failed"))).toBe("agy_acp_probe_failed");
    expect(mapAcpDiscoveryError("agy", null)).toBe("agy_acp_probe_failed");
  });

  it.each([
    ["win32", undefined, 30_000],
    ["linux", undefined, 15_000],
    ["win32", 5_000, 30_000],
    ["linux", 5_000, 5_000],
  ] as const)(
    "applies the %s default timeout (defaultTimeoutMs=%s -> %dms) inside runAcpProbeProcess",
    async (platform, defaultTimeoutMs, expectedMs) => {
      vi.useFakeTimers();
      vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      const proc = silentProcess();
      let settled = false;
      const pending = runAcpProbeProcess<string>({
        binary: "agy",
        args: ["acp"],
        label: "AGY",
        ...(defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs }),
        deps: {
          spawn: () => proc,
          cleanup: async () => {},
        },
        onSpawnError: () => "spawn_failed",
        onMalformedJson: (session) => session.finish("malformed"),
        onStart: () => {},
        onMessage: () => {},
        onExit: (session) => session.finish("exited"),
        onError: (error) => mapAcpDiscoveryError("agy", error),
      }).then((result) => {
        settled = true;
        return result;
      });

      await vi.advanceTimersByTimeAsync(expectedMs - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBe("agy_acp_probe_timeout");
    },
  );
});
