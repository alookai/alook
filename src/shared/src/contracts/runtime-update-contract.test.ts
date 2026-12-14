import { describe, expect, it } from "vitest";
import {
  getRuntimeManualUpdateCommand,
  HostRuntimeUpdateStatusFrameSchema,
  isKnownRuntimeId,
  KNOWN_RUNTIME_IDS,
  MachineUpdateRuntimeCommandSchema,
  RUNTIME_LATEST_VERSION_SOURCES,
  RUNTIME_UPDATE_ERROR_MESSAGE_MAX,
  RuntimeLatestVersionsResponseSchema,
} from "./runtime-update-contract";
import { HostCommandSchema } from "../community/cli-contract";

describe("runtime-update-contract", () => {
  it("strictly validates machine:update_runtime and rejects extra fields like command/path/version", () => {
    const valid = {
      type: "machine:update_runtime" as const,
      requestId: "req_123",
      runtimeId: "claude" as const,
    };
    expect(MachineUpdateRuntimeCommandSchema.parse(valid)).toEqual(valid);
    expect(HostCommandSchema.parse(valid)).toEqual(valid);

    for (const bad of [
      { ...valid, command: "rm -rf /" },
      { ...valid, path: "/usr/local/bin/claude" },
      { ...valid, version: "9.9.9" },
      { type: "machine:update_runtime", requestId: "req_123", runtimeId: "unknown-cli" },
      { type: "machine:update_runtime", requestId: "", runtimeId: "claude" },
    ]) {
      expect(MachineUpdateRuntimeCommandSchema.safeParse(bad).success).toBe(false);
      expect(HostCommandSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("validates runtime_update_status uplink frames and bounds errorMessage length", () => {
    const okFrame = {
      type: "runtime_update_status" as const,
      requestId: "req_123",
      runtimeId: "codex-cli" as const,
      status: "succeeded" as const,
      previousVersion: "0.10.0",
      newVersion: "0.11.0",
    };
    expect(HostRuntimeUpdateStatusFrameSchema.parse(okFrame)).toEqual(okFrame);

    const failedFrame = {
      type: "runtime_update_status" as const,
      requestId: "req_123",
      runtimeId: "claude" as const,
      status: "failed" as const,
      previousVersion: "1.0.0",
      errorCode: "update_failed",
      errorMessage: "x".repeat(RUNTIME_UPDATE_ERROR_MESSAGE_MAX),
    };
    expect(HostRuntimeUpdateStatusFrameSchema.parse(failedFrame)).toEqual(failedFrame);

    expect(HostRuntimeUpdateStatusFrameSchema.safeParse({
      ...failedFrame,
      errorMessage: "x".repeat(RUNTIME_UPDATE_ERROR_MESSAGE_MAX + 1),
    }).success).toBe(false);

    expect(HostRuntimeUpdateStatusFrameSchema.safeParse({
      ...okFrame,
      machineId: "spoofed_machine",
    }).success).toBe(false);
  });

  it("maps manual update commands statically by (runtimeId, installMethod) and returns null for app_managed/IDE runtimes", () => {
    expect(getRuntimeManualUpdateCommand("claude", "npm")).toBe("npm install -g @anthropic-ai/claude-code@latest");
    expect(getRuntimeManualUpdateCommand("claude", "pnpm")).toBe("pnpm add -g @anthropic-ai/claude-code@latest");
    expect(getRuntimeManualUpdateCommand("claude", "brew")).toBe("brew upgrade --cask claude-code");
    expect(getRuntimeManualUpdateCommand("claude", "native")).toBe("claude update");
    expect(getRuntimeManualUpdateCommand("claude", "unknown")).toBe("claude update");
    expect(getRuntimeManualUpdateCommand("claude", "app_managed")).toBeNull();

    expect(getRuntimeManualUpdateCommand("codex-cli", "npm")).toBe("npm install -g @openai/codex@latest");
    expect(getRuntimeManualUpdateCommand("codex-cli", "pnpm")).toBe("pnpm add -g @openai/codex@latest");
    expect(getRuntimeManualUpdateCommand("codex-cli", "brew")).toBe("brew upgrade codex");

    expect(getRuntimeManualUpdateCommand("opencode", "npm")).toBe("npm install -g opencode-ai@latest");
    expect(getRuntimeManualUpdateCommand("opencode", "pnpm")).toBe("pnpm add -g opencode-ai@latest");
    expect(getRuntimeManualUpdateCommand("opencode", "brew")).toBe("brew upgrade opencode");
    expect(getRuntimeManualUpdateCommand("opencode", "native")).toBe("opencode upgrade");

    expect(getRuntimeManualUpdateCommand("pi", "npm")).toBe("npm install -g @earendil-works/pi-coding-agent@latest");
    expect(getRuntimeManualUpdateCommand("pi", "pnpm")).toBe("pnpm add -g @earendil-works/pi-coding-agent@latest");

    for (const id of ["codex-app", "agy", "cursor", "cursor-sdk", "grok", "nonexistent"]) {
      expect(getRuntimeManualUpdateCommand(id, "unknown")).toBeNull();
    }
  });

  it("covers every known runtime in RUNTIME_LATEST_VERSION_SOURCES and marks IDE/app-managed runtimes as none", () => {
    expect(Object.keys(RUNTIME_LATEST_VERSION_SOURCES).sort()).toEqual([...KNOWN_RUNTIME_IDS].sort());
    expect(RUNTIME_LATEST_VERSION_SOURCES.agy).toEqual({ kind: "none" });
    expect(RUNTIME_LATEST_VERSION_SOURCES.cursor).toEqual({ kind: "none" });
    expect(RUNTIME_LATEST_VERSION_SOURCES["codex-app"]).toEqual({ kind: "none" });
    expect(RUNTIME_LATEST_VERSION_SOURCES.claude).toEqual({ kind: "npm", packageName: "@anthropic-ai/claude-code" });
    expect(isKnownRuntimeId("claude")).toBe(true);
    expect(isKnownRuntimeId("not-a-runtime")).toBe(false);

    expect(RuntimeLatestVersionsResponseSchema.parse({
      versions: { claude: "2.1.0", agy: null, cursor: null },
      fetchedAt: "2026-12-14T10:00:00.000Z",
    })).toEqual({
      versions: { claude: "2.1.0", agy: null, cursor: null },
      fetchedAt: "2026-12-14T10:00:00.000Z",
    });
  });
});
