import { describe, expect, it } from "vitest";
import {
  projectMachineBackends,
  projectModelOptions,
  visibleRuntimes,
} from "./machine-options";

describe("community-machine-options shared projections", () => {
  it("filters legacy aliases unless explicitly selected", () => {
    const input = [
      { id: "codex" },
      { id: "antigravity" },
      { id: "codex-app" },
      { id: "claude" },
    ];
    expect(visibleRuntimes(input).map((r) => r.id)).toEqual(["codex-app", "claude"]);
    expect(visibleRuntimes(input, "codex").map((r) => r.id)).toEqual(["codex", "codex-app", "claude"]);
  });

  it("projects machine backends with and without catalog metadata", () => {
    const runtimes = [
      { id: "codex", status: "healthy" as const, version: "0.0" },
      {
        id: "codex-app",
        status: "healthy" as const,
        version: "1.2",
        reasoning: {
          updateMode: "live_next_turn" as const,
          catalogOrigin: "native_report" as const,
          models: [],
        },
      },
      { id: "opencode", status: "unhealthy" as const, version: "0.9" },
    ];
    expect(projectMachineBackends(runtimes)).toEqual([
      {
        id: "codex-app",
        version: "1.2",
        health: "healthy",
        modelRequired: false,
        catalogState: "reported",
        catalogOrigin: "native_report",
      },
      {
        id: "opencode",
        version: "0.9",
        health: "unhealthy",
        modelRequired: true,
        catalogState: "not_reported",
        catalogOrigin: "unknown",
      },
    ]);
    expect(projectMachineBackends(runtimes, { includeCatalogMetadata: false })).toEqual([
      { id: "codex-app", version: "1.2", health: "healthy", modelRequired: false },
      { id: "opencode", version: "0.9", health: "unhealthy", modelRequired: true },
    ]);
  });

  it("projects model options for full catalog and specific model lookups", () => {
    const runtime = {
      id: "codex-cli",
      reasoning: {
        updateMode: "live_next_turn" as const,
        catalogOrigin: "native_report" as const,
        defaultModelId: "gpt-5",
        models: [
          {
            id: "gpt-5",
            displayName: "GPT-5",
            supportedReasoningEfforts: [{ value: "high" }],
            defaultReasoningEffort: "high",
          },
        ],
      },
    };
    expect(projectModelOptions("m1", runtime)).toEqual({
      machineId: "m1",
      backendId: "codex-cli",
      source: "stored_report",
      readAt: expect.any(String),
      observedAt: null,
      catalogOrigin: "native_report",
      catalogState: "reported",
      modelRequired: false,
      defaultModelId: "gpt-5",
      models: [
        {
          id: "gpt-5",
          displayName: "GPT-5",
          reasoningEfforts: [{ value: "high" }],
          defaultReasoningEffort: "high",
        },
      ],
    });
    expect(projectModelOptions("m1", runtime, "gpt-5")).toMatchObject({
      inCatalog: true,
      model: { id: "gpt-5", displayName: "GPT-5", defaultReasoningEffort: "high" },
    });
    expect(projectModelOptions("m1", runtime, "unknown-model")).toMatchObject({
      inCatalog: false,
      model: { id: "unknown-model", reasoningEfforts: null, defaultReasoningEffort: null },
    });
  });

  it("surfaces shared adapter_suggestions reasoning efforts for out-of-catalog Claude models", () => {
    const efforts = [{ value: "low" }, { value: "high" }, { value: "max" }];
    const claudeRuntime = {
      id: "claude",
      reasoning: {
        updateMode: "context_preserving_restart" as const,
        catalogOrigin: "adapter_suggestions" as const,
        models: [
          { id: "opus", supportedReasoningEfforts: efforts },
          { id: "sonnet", supportedReasoningEfforts: efforts },
          { id: "haiku", supportedReasoningEfforts: efforts },
        ],
      },
    };
    expect(projectModelOptions("m1", claudeRuntime, "claude-opus-5-6")).toMatchObject({
      inCatalog: false,
      catalogOrigin: "adapter_suggestions",
      model: {
        id: "claude-opus-5-6",
        reasoningEfforts: efforts,
        defaultReasoningEffort: null,
      },
    });

    const olderClaudeRuntime = {
      id: "claude",
      reasoning: {
        updateMode: "unsupported" as const,
        catalogOrigin: "adapter_suggestions" as const,
        models: [
          { id: "opus", supportedReasoningEfforts: [] },
          { id: "sonnet", supportedReasoningEfforts: [] },
          { id: "haiku", supportedReasoningEfforts: [] },
        ],
      },
    };
    expect(projectModelOptions("m1", olderClaudeRuntime, "claude-opus-5-6")).toMatchObject({
      inCatalog: false,
      model: {
        id: "claude-opus-5-6",
        reasoningEfforts: null,
        defaultReasoningEffort: null,
      },
    });
  });
});
