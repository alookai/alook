import { describe, it, expect } from "vitest";
import { buildClaudeArgs } from "./launch.js";
import type { AdapterLaunchConfig } from "../../internal/adapter.js";
import type { ClaudeConfig } from "../../contract.js";

function makeRuntimeConfig(overrides: Partial<ClaudeConfig> = {}): ClaudeConfig {
  return {
    model: { kind: "default" },
    provider: { kind: "default" },
    mode: "default",
    environment: {},
    ...overrides,
  };
}

/**
 * Consistent-drivers plan: Claude no longer hard-codes `--model sonnet` when
 * the caller didn't pick one. `{kind:"default"}` finally means "let the CLI
 * decide" across every driver, matching every non-claude driver's behavior.
 */
describe("buildClaudeArgs — model flag is conditional", () => {
  it("requests provider user-message acknowledgements for persistent turn ownership", () => {
    expect(buildClaudeArgs({ runtimeConfig: makeRuntimeConfig() })).toContain("--replay-user-messages");
  });

  it("omits --model when runtimeConfig.model.kind === 'default'", () => {
    const config: AdapterLaunchConfig = { runtimeConfig: makeRuntimeConfig() };
    const args = buildClaudeArgs(config);
    expect(args).not.toContain("--model");
  });

  it("emits --model <name> when a named model is set", () => {
    const config: AdapterLaunchConfig = {
      runtimeConfig: makeRuntimeConfig({ model: { kind: "named", name: "opus" } }),
    };
    const args = buildClaudeArgs(config);
    const modelIdx = args.indexOf("--model");
    expect(modelIdx).toBeGreaterThan(-1);
    expect(args[modelIdx + 1]).toBe("opus");
  });

  it("passes --resume <sessionId> when resuming", () => {
    const config: AdapterLaunchConfig = {
      sessionId: "sess-42",
      runtimeConfig: makeRuntimeConfig(),
    };
    const args = buildClaudeArgs(config);
    const idx = args.indexOf("--resume");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("sess-42");
  });

  it("rejects shell injection payloads in model, reasoningEffort, sessionId, and disallowedTools (RedTeam #10)", () => {
    expect(() =>
      buildClaudeArgs({
        runtimeConfig: makeRuntimeConfig({ model: { kind: "named", name: "opus&calc.exe" } }),
      }),
    ).toThrow(/model/i);
    expect(() =>
      buildClaudeArgs({
        runtimeConfig: makeRuntimeConfig({ reasoningEffort: "high|whoami" }),
      }),
    ).toThrow(/reasoningEffort/i);
    expect(() =>
      buildClaudeArgs({
        sessionId: "sess&calc.exe",
        runtimeConfig: makeRuntimeConfig(),
      }),
    ).toThrow(/sessionId/i);
    expect(() =>
      buildClaudeArgs({
        runtimeConfig: makeRuntimeConfig({ disallowedTools: "EnterPlanMode&calc.exe" }),
      }),
    ).toThrow(/disallowedTools/i);
  });
});
