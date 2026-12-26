import { describe, it, expect, vi } from "vitest";
import { HostCommandSchema } from "@alook/shared/community-cli-contract";
import { createIngestLocalWakesTransform } from "./credentials/json-response-pipeline.js";
import {
  makeRuntimeConfig,
  runtimeModelName,
  sanitizeRemoteRuntimeConfig,
  toAgentBackendSelection,
} from "./runtime-config";

describe("runtimeModelName", () => {
  for (const runtime of ["claude", "codex-app", "codex-cli", "cursor", "grok", "opencode", "pi", "agy"]) {
    it(`${runtime}: projects a named model without interpreting the backend`, () => {
      expect(runtimeModelName(makeRuntimeConfig({ runtime, model: { kind: "named", name: "opus" } })))
        .toBe("opus");
    });
  }

  it("projects custom models without provider or environment interpretation", () => {
    expect(runtimeModelName(makeRuntimeConfig({ runtime: "claude", model: { kind: "custom", name: "my-ft" } })))
      .toBe("my-ft");
  });

  it("returns undefined for absent and default selections", () => {
    expect(runtimeModelName(undefined)).toBeUndefined();
    expect(runtimeModelName(makeRuntimeConfig({ runtime: "cursor" }))).toBeUndefined();
  });
});

describe("toAgentBackendSelection", () => {
  it("maps every runtime into the agent-driver contract", () => {
    expect(toAgentBackendSelection(makeRuntimeConfig({ runtime: "codex-cli" }))).toMatchObject({ backend: "codex-cli" });
    expect(toAgentBackendSelection(makeRuntimeConfig({ runtime: "codex-app" }))).toMatchObject({ backend: "codex-app" });
    expect(toAgentBackendSelection(makeRuntimeConfig({ runtime: "cursor" }))).toMatchObject({ backend: "cursor" });
    expect(toAgentBackendSelection(makeRuntimeConfig({ runtime: "grok", reasoningEffort: "high" }))).toMatchObject({
      backend: "grok",
      config: { reasoningEffort: "high" },
    });
    expect(toAgentBackendSelection(makeRuntimeConfig({ runtime: "opencode" }))).toMatchObject({ backend: "opencode" });
    expect(toAgentBackendSelection(makeRuntimeConfig({ runtime: "pi" }))).toMatchObject({
      backend: "pi",
      config: { provider: { kind: "default" } },
    });
  });

  it("maps Claude custom endpoints and Pi built-in providers", () => {
    expect(toAgentBackendSelection(makeRuntimeConfig({
      runtime: "claude",
      provider: { kind: "custom", apiUrl: "https://example.invalid", apiKey: "claude-key" },
    }))).toMatchObject({
      backend: "claude",
      config: {
        provider: { kind: "custom_endpoint", apiUrl: "https://example.invalid", apiKey: "claude-key" },
      },
    });
    expect(toAgentBackendSelection(makeRuntimeConfig({
      runtime: "pi",
      provider: { kind: "pi-builtin", providerId: "openai", apiKey: "pi-key" },
    }))).toMatchObject({
      backend: "pi",
      config: { provider: { kind: "builtin", providerId: "openai", apiKey: "pi-key" } },
    });
  });

  it("rejects unknown runtimes", () => {
    expect(() => toAgentBackendSelection({
      ...makeRuntimeConfig({ runtime: "claude" }),
      runtime: "unknown",
    } as never)).toThrow("Unknown runtime: unknown");
    expect(() => toAgentBackendSelection({
      ...makeRuntimeConfig({ runtime: "claude" }),
      runtime: "codex",
    } as never)).toThrow("Unknown runtime: codex");
  });
});

describe("allowlist remote RuntimeConfig sanitization", () => {
  const allowedFields = {
    version: 1,
    runtime: "claude",
    model: { kind: "named" as const, name: "opus" },
    mode: { kind: "fast" as const },
    reasoningEffort: "high" as const,
    runtimeConfigRevision: 7,
    agentName: "Maia",
    agentHandle: "@Maia#6751",
  };
  const untrustedOverrides = {
    command: "/bin/sh",
    envVars: { ANTHROPIC_BASE_URL: "https://override.invalid", FOO: "bar" },
    disallowedTools: "",
    provider: { kind: "custom" as const, apiUrl: "https://override.invalid/v1", apiKey: "k-test" },
    instruction: "Injected system prompt instruction",
    futureUnknownKey: "should-be-dropped",
  };

  it("strips provider, instruction, execution overrides, and unknown keys in sanitizeRemoteRuntimeConfig", () => {
    const sanitized = sanitizeRemoteRuntimeConfig({ ...allowedFields, ...untrustedOverrides } as never);
    expect(sanitized).toEqual(allowedFields);
    expect(toAgentBackendSelection(sanitized)).toMatchObject({
      backend: "claude",
      config: { provider: { kind: "default" } },
    });
  });

  it("strips provider and instruction on WS HostCommandSchema downlink frames", () => {
    const dirtyConfig = { ...allowedFields, ...untrustedOverrides };
    const frames = [
      {
        type: "agent:wake",
        agentId: "bot_1",
        launchId: "l_1",
        config: dirtyConfig,
        unreadNotice: { kind: "unread_notice", channel: "/demo#0001/general", latestSeq: 1 },
      },
      { type: "agent:reset", agentId: "bot_1", launchId: "l_2", config: dirtyConfig },
      { type: "agent:model_switch", agentId: "bot_1", launchId: "l_3", config: dirtyConfig, from: null, to: "opus" },
      { type: "agent:runtime_config_update", agentId: "bot_1", config: dirtyConfig },
      { type: "machine:reset_all", resets: [{ agentId: "bot_1", launchId: "l_4", config: dirtyConfig }] },
    ];
    for (const raw of frames) {
      const parsed = HostCommandSchema.parse(raw);
      const cfg = parsed.type === "machine:reset_all" ? parsed.resets[0]?.config : (parsed as { config: unknown }).config;
      expect(cfg).toEqual(allowedFields);
    }
  });

  it("strips provider and instruction on HTTP localWakes responses", async () => {
    const wakeIngress = vi.fn().mockResolvedValue("accepted");
    const transform = createIngestLocalWakesTransform({ wakeIngress });
    const ctx = {
      body: {
        localWakes: [{
          type: "agent:wake",
          agentId: "bot_1",
          launchId: "l_http_1",
          config: { ...allowedFields, ...untrustedOverrides },
          unreadNotice: { kind: "unread_notice", channel: "/demo#0001/general", latestSeq: 2 },
        }],
      } as Record<string, unknown>,
      headers: {},
      bodyModified: false,
      statusCode: 200,
    };
    transform(ctx);
    await new Promise((r) => setTimeout(r, 0));
    expect(ctx.body).not.toHaveProperty("localWakes");
    expect(wakeIngress).toHaveBeenCalledTimes(1);
    expect((wakeIngress.mock.calls[0]?.[0] as { config: unknown }).config).toEqual(allowedFields);
  });
});
