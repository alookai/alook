import { describe, expect, it } from "vitest";
import { DiscoveryProcessError } from "./discovery-process.js";
import {
  classifyCommandOutputProbeError,
  classifyDiscoveryProcessError,
  computeRemainingModelDiscoveryTimeoutMs,
  makeModelDiscoveryError,
  MODEL_DISCOVERY_PROBE_TIMEOUT_MS,
  WINDOWS_DIRECT_MODEL_DISCOVERY_PROBE_TIMEOUT_MS,
} from "./model-discovery-error.js";

const ANALYTICS_SLUG_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/;

describe("model-discovery-error", () => {
  it("computes remaining direct-spawn budget for POSIX (12s) and Win32 (15s) with 1s floor", () => {
    expect(MODEL_DISCOVERY_PROBE_TIMEOUT_MS).toBe(12_000);
    expect(WINDOWS_DIRECT_MODEL_DISCOVERY_PROBE_TIMEOUT_MS).toBe(15_000);

    expect(computeRemainingModelDiscoveryTimeoutMs(1_000, "linux", 1_000)).toBe(12_000);
    expect(computeRemainingModelDiscoveryTimeoutMs(1_000, "darwin", 2_500)).toBe(10_500);
    expect(computeRemainingModelDiscoveryTimeoutMs(1_000, "linux", 12_500)).toBe(1_000);
    expect(computeRemainingModelDiscoveryTimeoutMs(1_000, "linux", 50_000)).toBe(1_000);
    expect(computeRemainingModelDiscoveryTimeoutMs(5_000, "linux", 4_000)).toBe(12_000);

    expect(computeRemainingModelDiscoveryTimeoutMs(1_000, "win32", 1_000)).toBe(15_000);
    expect(computeRemainingModelDiscoveryTimeoutMs(1_000, "win32", 5_000)).toBe(11_000);
    expect(computeRemainingModelDiscoveryTimeoutMs(1_000, "win32", 15_500)).toBe(1_000);
  });

  it("classifies command output probe failures into 0-PII closed slugs without leaking raw text", () => {
    const cases = [
      ["ETIMEDOUT", "timeout", "opencode_model_probe_timeout"],
      ["ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "output_limit", "opencode_model_probe_output_limit"],
      ["1", "exit_nonzero", "opencode_model_probe_exit_nonzero"],
      ["127", "exit_nonzero", "opencode_model_probe_exit_nonzero"],
      ["SIGTERM", "exit_nonzero", "opencode_model_probe_exit_nonzero"],
      ["ENOENT", "spawn_error", "opencode_model_probe_spawn_error"],
      ["EACCES", "spawn_error", "opencode_model_probe_spawn_error"],
      ["UNKNOWN_spawn_-4058_cmd_shell", "spawn_error", "opencode_model_probe_spawn_error"],
      ["unsafe_windows_shell_args", "spawn_error", "opencode_model_probe_spawn_error"],
      [
        "Bearer sk-secret-token /home/alice/private.key",
        "probe_failed",
        "opencode_model_probe_failed",
      ],
    ] as const;

    for (const [raw, expectedReason, expectedCode] of cases) {
      const result = classifyCommandOutputProbeError("opencode_model", raw);
      expect(result.reason).toBe(expectedReason);
      expect(result.code).toBe(expectedCode);
      expect(ANALYTICS_SLUG_RE.test(result.code)).toBe(true);
      expect(result.message).not.toContain("sk-secret");
      expect(result.message).not.toContain("/home/alice");
    }
  });

  it("classifies DiscoveryProcessError codes and normalizes prefixes safely", () => {
    expect(classifyDiscoveryProcessError("codex_model", new DiscoveryProcessError("timeout", "t"))).toMatchObject({
      reason: "timeout",
      code: "codex_model_probe_timeout",
    });
    expect(classifyDiscoveryProcessError("codex_model", new DiscoveryProcessError("output_limit", "o"))).toMatchObject({
      reason: "output_limit",
      code: "codex_model_probe_output_limit",
    });
    for (const code of [
      "transport_unavailable",
      "write_failed",
      "transport_failed",
      "process_failed",
      "request_failed",
    ] as const) {
      expect(
        classifyDiscoveryProcessError("cursor_model", new DiscoveryProcessError(code, "secret /home/u")),
      ).toMatchObject({
        reason: "protocol_error",
        code: "cursor_model_probe_protocol_error",
      });
    }
    expect(
      classifyDiscoveryProcessError("cursor_model", new DiscoveryProcessError("cleanup_failed", "c")),
    ).toMatchObject({
      reason: "probe_failed",
      code: "cursor_model_probe_failed",
    });
    expect(classifyDiscoveryProcessError("cursor_model", new Error("boom"))).toMatchObject({
      reason: "probe_failed",
      code: "cursor_model_probe_failed",
    });
    expect(makeModelDiscoveryError("cursor-sdk_model", "parse_empty")).toMatchObject({
      reason: "parse_empty",
      code: "cursor_sdk_model_catalog_empty",
    });
    expect(makeModelDiscoveryError("   ", "auth_required")).toMatchObject({
      reason: "auth_required",
      code: "model_probe_auth_required",
    });
  });
});
