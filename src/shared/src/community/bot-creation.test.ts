import { describe, expect, it } from "vitest"
import { formatReasoningEffortLabel } from "./bot-reasoning-effort"
import { resolveBotCreationConfiguration } from "./bot-creation"

const machine = { id: "machine", status: "online" }
const backends = ["qoder", "copilot", "cursor-sdk", "pi-durable"]

describe("new backend creation configuration", () => {
  it("rejects the retired automatic alias even when an old machine advertises it", () => {
    expect(() => resolveBotCreationConfiguration(machine, { id: "codex", status: "healthy" }, { backendId: "codex" })).toThrow("Choose Codex App or Codex CLI")
  })
  it.each(backends)("preserves the reported %s model and effort", (backendId) => {
    const runtime = { id: backendId, status: "healthy" as const, reasoning: { updateMode: "unsupported" as const, models: [{ id: "provider/model", supportedReasoningEfforts: [{ value: "high" }] }] } }
    expect(resolveBotCreationConfiguration(machine, runtime, { backendId, model: "provider/model", reasoningEffort: "high" }).supported).toBe(true)
    expect(() => resolveBotCreationConfiguration(
      machine,
      runtime,
      { backendId, model: "provider/model", reasoningEffort: "invalid" },
    )).toThrow('doesn\'t support the "Invalid" thinking effort')
    expect(() => resolveBotCreationConfiguration(
      machine,
      runtime,
      { backendId, model: "provider/model", reasoningEffort: "xhigh" },
    )).toThrow('doesn\'t support the "Extra high" thinking effort')
    expect(() => resolveBotCreationConfiguration(machine, { ...runtime, status: "unhealthy" }, { backendId, model: "provider/model" })).toThrow("isn't available on that machine right now")
  })
  it.each(["pi-durable", "cursor-sdk"])("rejects %s without an explicit model", (backendId) => {
    for (const model of [undefined, null, "", "   "]) {
      expect(() => resolveBotCreationConfiguration(machine, { id: backendId, status: "healthy" }, { backendId, model })).toThrow("Choose a model before saving")
    }
  })
  it.each(["qoder", "copilot", "codex-app", "codex-cli"])("keeps %s native defaults", (backendId) => {
    expect(resolveBotCreationConfiguration(machine, { id: backendId, status: "healthy" }, { backendId }).supported).toBe(true)
  })
  it("validates provider/model format across opencode, pi, and pi-durable and universal safe chars across all runtimes", () => {
    for (const backendId of ["opencode", "pi", "pi-durable"]) {
      const runtime = {
        id: backendId,
        status: "healthy" as const,
        reasoning: {
          updateMode: "live_next_turn" as const,
          models: [{ id: "legacy-catalog-model", supportedReasoningEfforts: [] }],
        },
      }
      expect(() => resolveBotCreationConfiguration(
        machine,
        runtime,
        { backendId, model: "claude-sonnet-4-5" },
      )).toThrow("company and model name")
      expect(() => resolveBotCreationConfiguration(
        machine,
        runtime,
        { backendId, model: "provider//" },
      )).toThrow("company and model name")
      expect(resolveBotCreationConfiguration(machine, runtime, { backendId, model: "anthropic/claude-sonnet-4-5" }).supported).toBe(true)
      expect(resolveBotCreationConfiguration(machine, runtime, { backendId, model: "opencode/space-bunny-free#high" }).supported).toBe(true)
      expect(resolveBotCreationConfiguration(machine, runtime, { backendId, model: "legacy-catalog-model" }).supported).toBe(true)
    }
    const claude = { id: "claude", status: "healthy" as const }
    expect(() => resolveBotCreationConfiguration(
      machine,
      claude,
      { backendId: "claude", model: "--bad-flag" },
    )).toThrow("Use only letters, numbers")
    expect(() => resolveBotCreationConfiguration(
      machine,
      claude,
      { backendId: "claude", model: "opus;id" },
    )).toThrow("Use only letters, numbers")
    expect(resolveBotCreationConfiguration(machine, claude, { backendId: "claude", model: "claude-sonnet-4-6" }).supported).toBe(true)
  })

  it("formats reasoning effort labels safely without prototype key leaks", () => {
    expect(formatReasoningEffortLabel("xhigh")).toBe("Extra high")
    expect(formatReasoningEffortLabel("XHIGH")).toBe("Extra high")
    expect(formatReasoningEffortLabel("high")).toBe("High")
    expect(formatReasoningEffortLabel("toString")).toBe("ToString")
    expect(formatReasoningEffortLabel("constructor")).toBe("Constructor")
    expect(formatReasoningEffortLabel("   ")).toBe("")
  })
})
