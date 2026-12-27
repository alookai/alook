import { describe, it, expect } from "vitest";
import {
  resolveModelConfig,
  requiresExplicitModel,
  requiresProviderModelFormat,
  isCatalogStrictRuntime,
  allowsCustomModelInput,
  isValidModelNameChars,
  isValidProviderModelFormat,
  isValidOpenCodeModelFormat,
  MODEL_FORMAT_CHARS_ERROR,
  PROVIDER_MODEL_FORMAT_ERROR,
  OPENCODE_MODEL_FORMAT_ERROR,
  BOT_MODEL_NAME_MAX_LENGTH,
  validateRuntimeModelFormat,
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

describe("Unified runtime model validation", () => {
  it.each(["opencode", "pi", "pi-durable"])("%s requires provider/model format", (runtime) => {
    expect(requiresProviderModelFormat(runtime)).toBe(true);
  });
  it.each(["claude", "codex-app", "codex-cli", "cursor", "cursor-sdk", "agy", "devin", "grok", "qoder", "copilot", "unknown"])(
    "%s does not require provider/model format",
    (runtime) => {
      expect(requiresProviderModelFormat(runtime)).toBe(false);
    },
  );

  it.each(["agy", "antigravity", "cursor", "devin", "grok", "pi-durable"])(
    "%s is catalog-strict and hides custom input only when a live catalog exists",
    (runtime) => {
      expect(isCatalogStrictRuntime(runtime)).toBe(true);
      expect(allowsCustomModelInput(runtime, ["model-a"])).toBe(false);
      expect(allowsCustomModelInput(runtime, [])).toBe(true);
      expect(allowsCustomModelInput(runtime, undefined)).toBe(true);
    },
  );
  it.each(["claude", "codex-app", "codex-cli", "cursor-sdk", "opencode", "pi", "qoder", "copilot", "unknown"])(
    "%s keeps custom model input available even with a live catalog",
    (runtime) => {
      expect(isCatalogStrictRuntime(runtime)).toBe(false);
      expect(allowsCustomModelInput(runtime, ["model-a"])).toBe(true);
    },
  );

  it.each([
    "anthropic/claude-sonnet-4-5",
    "openai/gpt-5",
    "openrouter/anthropic/claude-sonnet-4-5",
    "opencode/space-bunny-free#high",
    "@org/custom:v2[effort=high,fast=true]",
  ])("accepts valid provider/model id %s across opencode, pi, and pi-durable", (model) => {
    expect(isValidModelNameChars(model)).toBe(true);
    expect(isValidProviderModelFormat(model)).toBe(true);
    expect(isValidOpenCodeModelFormat(model)).toBe(true);
    for (const runtime of ["opencode", "pi", "pi-durable"]) {
      expect(validateRuntimeModelFormat(runtime, model)).toBeUndefined();
    }
  });

  it.each([
    "claude-sonnet-4-5",
    "/claude-sonnet-4-5",
    "anthropic/",
    "provider//",
    "provider//model",
  ])("rejects malformed provider/model id %j across opencode, pi, and pi-durable", (model) => {
    expect(isValidProviderModelFormat(model)).toBe(false);
    for (const runtime of ["opencode", "pi", "pi-durable"]) {
      const expected = model.startsWith("/") ? MODEL_FORMAT_CHARS_ERROR : PROVIDER_MODEL_FORMAT_ERROR;
      expect(validateRuntimeModelFormat(runtime, model)).toBe(expected);
    }
  });

  it.each([
    "-leading-dash",
    "--model=evil",
    "#leading-hash",
    "anthropic / claude-sonnet-4-5",
    "anthropic/claude sonnet",
    "opus&calc",
    "opus|id",
    "opus;rm",
    "opus`id`",
    "opus\nnext",
    "%COMSPEC%",
  ])("rejects unsafe characters %j across all runtimes", (bad) => {
    expect(isValidModelNameChars(bad)).toBe(false);
    expect(isValidProviderModelFormat(bad)).toBe(false);
    for (const runtime of ["claude", "codex-cli", "opencode", "pi", "pi-durable", "cursor-sdk", "grok"]) {
      expect(validateRuntimeModelFormat(runtime, bad)).toBe(MODEL_FORMAT_CHARS_ERROR);
    }
  });

  it("rejects oversized model names and accepts blank values as default", () => {
    const tooLong = `a/${"b".repeat(BOT_MODEL_NAME_MAX_LENGTH)}`;
    expect(isValidModelNameChars(tooLong)).toBe(false);
    expect(validateRuntimeModelFormat("claude", tooLong)).toContain(String(BOT_MODEL_NAME_MAX_LENGTH));
    expect(validateRuntimeModelFormat("opencode", "")).toBeUndefined();
    expect(validateRuntimeModelFormat("opencode", "   ")).toBeUndefined();
    expect(OPENCODE_MODEL_FORMAT_ERROR).toBe(PROVIDER_MODEL_FORMAT_ERROR);
  });

  it("exempts exact catalog IDs from provider/model while preserving universal safe-char enforcement", () => {
    expect(validateRuntimeModelFormat("opencode", "legacy-catalog-id", ["legacy-catalog-id"])).toBeUndefined();
    expect(validateRuntimeModelFormat("pi", "legacy-pi-id", ["legacy-pi-id"])).toBeUndefined();
    expect(validateRuntimeModelFormat("pi-durable", "legacy-pi-id", ["legacy-pi-id"])).toBeUndefined();
    expect(validateRuntimeModelFormat("claude", "claude-sonnet-4-6")).toBeUndefined();
    expect(validateRuntimeModelFormat("grok", "grok-4.6[effort=high,fast=true]")).toBeUndefined();
    expect(validateRuntimeModelFormat("agy", "unlisted-but-safe-model", ["gemini-4-neon-high"])).toBeUndefined();
  });
});
