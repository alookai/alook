import { describe, it, expect } from "vitest";
import {
  resolveModelConfig,
  requiresExplicitModel,
  formatModelLabel,
  isObservedModelMatchingSelection,
  modelSelectState,
  modelNameFromSelect,
  MODEL_SELECT_DEFAULT,
  MODEL_SELECT_CUSTOM,
} from "./bot-model";

describe("resolveModelConfig", () => {
  it("treats null, empty, and whitespace-only as default", () => {
    for (const v of [null, "", "   "]) {
      expect(resolveModelConfig(v)).toEqual({ kind: "default" });
    }
  });

  it("resolves every non-empty stored model as launchable named config", () => {
    expect(resolveModelConfig("opus")).toEqual({
      kind: "named",
      name: "opus",
    });
    expect(resolveModelConfig("my-ft")).toEqual({ kind: "named", name: "my-ft" });
  });
});

describe("formatModelLabel", () => {
  it("strips exactly one runtime- prefix", () => {
    expect(formatModelLabel("claude", "claude-opus-4-6")).toBe("opus-4-6");
  });
  it("leaves a non-prefixed id unchanged", () => {
    expect(formatModelLabel("codex", "gpt-5.4")).toBe("gpt-5.4");
  });
  it("returns null for a default (null) model", () => {
    expect(formatModelLabel("claude", null)).toBeNull();
    expect(formatModelLabel(null, null)).toBeNull();
  });
  it("never empties a name equal to the bare runtime", () => {
    expect(formatModelLabel("claude", "claude")).toBe("claude");
  });
});

describe("isObservedModelMatchingSelection", () => {
  it("matches exact formatted models across runtimes", () => {
    expect(isObservedModelMatchingSelection("claude", "claude-sonnet-4-6", "claude-sonnet-4-6")).toBe(true);
    expect(isObservedModelMatchingSelection("agy", "gemini-4-neon", "gemini-4-neon")).toBe(true);
  });

  it("matches legacy combined Antigravity selections against split observations", () => {
    expect(isObservedModelMatchingSelection("agy", "gemini-4-neon", "gemini-4-neon-high")).toBe(true);
    expect(isObservedModelMatchingSelection("antigravity", "gemini-3.1-pro", "gemini-3.1-pro-low")).toBe(true);
  });

  it("matches legacy combined Antigravity observations only when reasoning effort matches or is unset", () => {
    expect(isObservedModelMatchingSelection("agy", "gemini-4-neon-high", "gemini-4-neon", "high")).toBe(true);
    expect(isObservedModelMatchingSelection("agy", "gemini-4-neon-high", "gemini-4-neon", null)).toBe(true);
    expect(isObservedModelMatchingSelection("agy", "gemini-4-neon-high", "gemini-4-neon", "low")).toBe(false);
  });

  it("rejects real mismatches, non-effort suffixes, non-Antigravity suffixes, and null inputs", () => {
    expect(isObservedModelMatchingSelection("agy", "gemini-4-neon", "gemini-4-carbon")).toBe(false);
    expect(isObservedModelMatchingSelection("agy", "gemini-4-neon", "gemini-4-neon-preview")).toBe(false);
    expect(isObservedModelMatchingSelection("claude", "claude-sonnet-4-6", "claude-opus-4-6")).toBe(false);
    expect(isObservedModelMatchingSelection("claude", "claude-sonnet-4-6", "claude-sonnet-4-6-high")).toBe(false);
    expect(isObservedModelMatchingSelection("agy", null, "gemini-4-neon-high")).toBe(false);
    expect(isObservedModelMatchingSelection("agy", "gemini-4-neon", null)).toBe(false);
  });
});

describe("modelSelectState / modelNameFromSelect round-trip", () => {
  it("round-trips default", () => {
    const s = modelSelectState(["opus", "sonnet", "haiku"], null);
    expect(s).toEqual({ selectValue: MODEL_SELECT_DEFAULT, customName: "" });
    expect(modelNameFromSelect(s.selectValue, s.customName)).toBeNull();
  });
  it("round-trips a catalog id", () => {
    const s = modelSelectState(["opus", "sonnet", "haiku"], "opus");
    expect(s).toEqual({ selectValue: "opus", customName: "" });
    expect(modelNameFromSelect(s.selectValue, s.customName)).toBe("opus");
  });
  it("round-trips a custom name", () => {
    const s = modelSelectState(["opus", "sonnet", "haiku"], "my-ft");
    expect(s).toEqual({ selectValue: MODEL_SELECT_CUSTOM, customName: "my-ft" });
    expect(modelNameFromSelect(s.selectValue, s.customName)).toBe("my-ft");
  });
  it("maps a cleared select (null) and an empty custom to null", () => {
    expect(modelNameFromSelect(null, "ignored")).toBeNull();
    expect(modelNameFromSelect(MODEL_SELECT_CUSTOM, "")).toBeNull();
    expect(modelNameFromSelect(MODEL_SELECT_CUSTOM, "   ")).toBeNull();
  });
});

it.each(["opencode", "pi-durable", "cursor-sdk"])("%s requires a selected model", (runtime) => {
  expect(requiresExplicitModel(runtime)).toBe(true);
});
it.each(["codex", "claude", "cursor", "pi", "qoder", "copilot", "unknown"])("%s preserves runtime defaults", (runtime) => {
  expect(requiresExplicitModel(runtime)).toBe(false);
});
