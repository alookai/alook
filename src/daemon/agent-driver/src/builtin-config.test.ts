import { describe, expect, it } from "vitest";
import { toBuiltinBackendSelection, type BuiltinRuntimeConfigInput } from "./builtin-config.js";

function config(runtime: string, overrides: Partial<BuiltinRuntimeConfigInput> = {}): BuiltinRuntimeConfigInput {
  return {
    runtime,
    model: { kind: "default" },
    mode: { kind: "default" },
    ...overrides,
  };
}

describe("builtin config boundary", () => {
  it("owns Claude endpoint and Pi provider interpretation inside the package", () => {
    expect(toBuiltinBackendSelection(config("claude", {
      provider: { kind: "custom", apiUrl: "https://example.invalid", apiKey: "claude-key" },
    }))).toMatchObject({
      backend: "claude",
      config: { provider: { kind: "custom_endpoint", apiUrl: "https://example.invalid", apiKey: "claude-key" } },
    });
    expect(toBuiltinBackendSelection(config("pi", {
      provider: { kind: "pi-builtin", providerId: "openai", apiKey: "pi-key" },
    }))).toMatchObject({
      backend: "pi",
      config: { provider: { kind: "builtin", providerId: "openai", apiKey: "pi-key" } },
    });
    expect(toBuiltinBackendSelection(config("claude", {
      provider: { kind: "default" },
    }))).toMatchObject({
      backend: "claude",
      config: { provider: { kind: "default" } },
    });
  });

  it.each(["codex-app", "codex-cli", "cursor", "devin", "grok", "opencode", "pi", "agy"])("maps %s without daemon-side switches", (runtime) => {
    expect(toBuiltinBackendSelection(config(runtime))).toMatchObject({ backend: runtime });
  });

  it("maps Devin reasoning without provider configuration", () => {
    expect(toBuiltinBackendSelection(config("devin", {
      reasoningEffort: "high",
      provider: { kind: "custom", apiUrl: "https://example.invalid", apiKey: "must-not-leak" },
    }))).toEqual({
      backend: "devin",
      config: {
        model: { kind: "default" },
        command: undefined,
        environment: undefined,
        reasoningEffort: "high",
      },
    });
  });

  it("maps Grok reasoning without provider configuration", () => {
    expect(toBuiltinBackendSelection(config("grok", {
      reasoningEffort: "xhigh",
      provider: { kind: "custom", apiUrl: "https://example.invalid", apiKey: "must-not-leak" },
    }))).toEqual({
      backend: "grok",
      config: {
        model: { kind: "default" },
        command: undefined,
        environment: undefined,
        reasoningEffort: "xhigh",
      },
    });
  });

  it("rejects unknown and retired runtime ids", () => {
    expect(() => toBuiltinBackendSelection(config("unknown"))).toThrow("Unknown runtime: unknown");
    expect(() => toBuiltinBackendSelection(config("antigravity"))).toThrow("Unknown runtime: antigravity");
    expect(() => toBuiltinBackendSelection(config("codex"))).toThrow("Unknown runtime: codex");
  });

  it.each([{ kind: "default" } as const, { kind: "named", name: "gemini-3.8-flash-high" } as const])(
    "forwards AGY native model, effort and launch fields for %j",
    (model) => {
      expect(toBuiltinBackendSelection(config("agy", {
        model,
        command: "native-agy",
        envVars: { GEMINI_HOME: "native-home" },
        reasoningEffort: "low",
        provider: { kind: "custom", apiUrl: "https://example.invalid", apiKey: "foreign-provider" },
      }))).toEqual({
        backend: "agy",
        config: { model, command: "native-agy", environment: { GEMINI_HOME: "native-home" }, reasoningEffort: "low" },
      });
    },
  );
});

it.each(["codex-app", "codex-cli"] as const)("preserves all native settings for %s", (runtime) => {
  expect(toBuiltinBackendSelection({ runtime, model: { kind: "named", name: "native-model" }, mode: { kind: "fast" }, reasoningEffort: "high", command: "/custom/codex", envVars: { CODEX_HOME: "/custom/home" } })).toEqual({ backend: runtime, config: { model: { kind: "named", name: "native-model" }, command: "/custom/codex", environment: { CODEX_HOME: "/custom/home" }, mode: "fast", reasoningEffort: "high" } })
})
