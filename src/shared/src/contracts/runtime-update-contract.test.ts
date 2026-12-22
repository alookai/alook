import { describe, expect, it } from "vitest";
import {
  isKnownRuntimeId,
  KNOWN_RUNTIME_IDS,
  MachineUpdateRuntimeCommandSchema,
  RUNTIME_LATEST_VERSION_SOURCES,
  RuntimeLatestVersionsResponseSchema,
} from "./runtime-update-contract";
import { HostCommandSchema } from "../community/cli-contract";

describe("runtime-update-contract", () => {
  it("strictly validates machine:update_runtime and rejects extra fields like command/path/version/requestId", () => {
    const valid = {
      type: "machine:update_runtime" as const,
      runtimeId: "claude" as const,
    };
    expect(MachineUpdateRuntimeCommandSchema.parse(valid)).toEqual(valid);
    expect(HostCommandSchema.parse(valid)).toEqual(valid);

    for (const bad of [
      { ...valid, command: "rm -rf /" },
      { ...valid, path: "/usr/local/bin/claude" },
      { ...valid, version: "9.9.9" },
      { ...valid, requestId: "req_123" },
      { type: "machine:update_runtime", runtimeId: "unknown-cli" },
    ]) {
      expect(MachineUpdateRuntimeCommandSchema.safeParse(bad).success).toBe(false);
      expect(HostCommandSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("covers every known runtime in RUNTIME_LATEST_VERSION_SOURCES and marks non-updatable runtimes as none", () => {
    expect(Object.keys(RUNTIME_LATEST_VERSION_SOURCES).sort()).toEqual([...KNOWN_RUNTIME_IDS].sort());
    for (const id of ["codex-app", "cursor-sdk", "qoder", "copilot", "pi-durable"] as const) {
      expect(RUNTIME_LATEST_VERSION_SOURCES[id]).toEqual({ kind: "none" });
    }
    const npmIds = KNOWN_RUNTIME_IDS.filter((id) => RUNTIME_LATEST_VERSION_SOURCES[id].kind === "npm").sort();
    expect(npmIds).toEqual(["claude", "codex-cli", "grok", "opencode", "pi"]);
    expect(RUNTIME_LATEST_VERSION_SOURCES.claude).toEqual({ kind: "npm", packageName: "@anthropic-ai/claude-code" });
    expect(RUNTIME_LATEST_VERSION_SOURCES.grok).toEqual({ kind: "npm", packageName: "@xai-official/grok" });
    expect(RUNTIME_LATEST_VERSION_SOURCES.agy.kind).toBe("json-version");
    expect(RUNTIME_LATEST_VERSION_SOURCES.cursor).toMatchObject({ kind: "acp-registry", agentId: "cursor" });
    expect(RUNTIME_LATEST_VERSION_SOURCES.devin).toMatchObject({ kind: "acp-registry", agentId: "devin" });
    expect(isKnownRuntimeId("claude")).toBe(true);
    expect(isKnownRuntimeId("devin")).toBe(true);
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
