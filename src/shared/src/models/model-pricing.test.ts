import { describe, expect, it } from "vitest";
import {
  estimateBreakdownCostUsd,
  formatEstimatedUsd,
  MODEL_ALIASES,
  MODEL_PRICING,
  resolveModelPricing,
} from "./model-pricing";

describe("model pricing", () => {
  const rate = (inputPerM: number, outputPerM: number, cacheReadPerM: number, cacheWritePerM: number) => ({
    inputPerM,
    outputPerM,
    cacheReadPerM,
    cacheWritePerM,
  });

  const expectRates = (
    cases: ReadonlyArray<[string, string | undefined, readonly [number, number, number, number]]>,
  ) => {
    for (const [model, backend, [i, o, cr, cw]] of cases) {
      expect(resolveModelPricing(model, backend), `${model} (${backend ?? "none"})`).toEqual(rate(i, o, cr, cw));
    }
  };

  const expectCanonical = (
    cases: ReadonlyArray<[string, string | undefined, keyof typeof MODEL_PRICING]>,
  ) => {
    for (const [model, backend, target] of cases) {
      expect(resolveModelPricing(model, backend), `${model} (${backend ?? "none"})`).toBe(MODEL_PRICING[target]);
    }
  };

  it("enforces MODEL_ALIASES 1-hop SSOT integrity and valid pricing bounds", () => {
    const canonicalKeys = new Set(Object.keys(MODEL_PRICING));
    const aliasEntries = Object.entries(MODEL_ALIASES);
    expect(aliasEntries.length).toBeGreaterThan(0);

    for (const [alias, target] of aliasEntries) {
      expect(canonicalKeys.has(target), `alias ${alias} -> missing target ${target}`).toBe(true);
      expect(canonicalKeys.has(alias), `alias ${alias} duplicates a MODEL_PRICING key`).toBe(false);
      expect(Object.hasOwn(MODEL_ALIASES, target), `alias ${alias} -> ${target} chains to another alias`).toBe(false);
    }

    for (const [model, pricing] of Object.entries(MODEL_PRICING)) {
      for (const value of [pricing.inputPerM, pricing.outputPerM, pricing.cacheReadPerM, pricing.cacheWritePerM]) {
        expect(Number.isFinite(value) && value >= 0, `${model} has invalid price ${value}`).toBe(true);
      }
    }
  });

  it("prices Gemini Helium and all effort levels consistently across agents", () => {
    const expected = {
      inputPerM: 1.5,
      outputPerM: 7.5,
      cacheReadPerM: 0.075,
      cacheWritePerM: 1.5,
    };
    const canonical = resolveModelPricing("gemini-helium");
    expect(canonical).toEqual(expected);

    const variants = [
      "gemini-helium",
      "gemini-helium-none",
      "gemini-helium-minimal",
      "gemini-helium-low",
      "gemini-helium-medium",
      "gemini-helium-high",
      "gemini-helium-xhigh",
      "gemini-helium-max",
      "gemini-4-helium",
      "gemini-4-helium-xhigh",
      "google/gemini-helium-high",
    ];
    for (const variant of variants) {
      for (const backendId of [undefined, "agy", "antigravity", "gemini", "opencode", "pi"]) {
        expect(resolveModelPricing(variant, backendId), `${variant} (${backendId ?? "none"})`).toBe(canonical);
      }
    }
  });

  it("uses verified official list rates for updated and newly added models", () => {
    expectRates([
      ["claude-opus-5-6", "claude", [4, 20, 0.2, 5]],
      ["claude-sonnet-5-6", "claude", [2, 10, 0.1, 2.5]],
      ["kimi-k2.6", "opencode", [0.95, 4, 0.16, 0.95]],
      ["gemini-4-carbon", "agy", [4, 20, 0.2, 4]],
      ["gemini-4-argon", "agy", [4, 20, 0.2, 4]],
      ["gemini-3.8-flash", "agy", [1.5, 7.5, 0.15, 1.5]],
      ["gemini-3.7-flash", "opencode", [1.5, 7.5, 0.15, 1.5]],
      ["gemini-3.6-flash", "opencode", [1.5, 7.5, 0.15, 1.5]],
      ["gemini-3.5-flash", "opencode", [1.5, 9, 0.15, 1.5]],
      ["gpt-6.3-astra", "codex-app", [8, 40, 0.4, 10]],
      ["gpt-6.2-sol", "codex-cli", [2, 10, 0.1, 2.5]],
      ["grok-5-beta", "opencode", [1, 3, 0.1, 1]],
      ["grok-5-beta", "cursor-sdk", [1, 3, 0.1, 0]],
      ["grok-4.7", "opencode", [2, 6, 0.5, 2]],
      ["deepseek-v4-pro-0813", undefined, [1.32, 3.96, 0.044, 1.32]],
      ["qwen4-max", undefined, [1.5, 4.5, 0.15, 1.875]],
      ["qwen4-35b-a3b", "opencode", [0.06, 0.36, 0.006, 0.075]],
      ["qwen3.8-2.4t-a95b", "opencode", [2, 6, 0.2, 2.5]],
      ["qwen3.8-27b", "opencode", [0.5, 3, 0.05, 0.625]],
      ["qwen3.8-omni-flash", "opencode", [0.15, 0.47, 0.016, 0.15]],
      ["qwen3.7-max", "opencode", [2.5, 7.5, 0.25, 3.125]],
      ["qwen3.7-flash", "opencode", [0.03, 0.13, 0.003, 0.0375]],
      ["qwen3.6-plus", "opencode", [0.5, 3, 0.05, 0.625]],
      ["qwen3.6-27b", "opencode", [0.6, 3.6, 0.6, 0.6]],
      ["qwen3.6-35b-a3b", "opencode", [0.375, 2.25, 0.375, 0.375]],
      ["kimi-k3.2-flash", "opencode", [0.3, 1.2, 0.006, 0.3]],
      ["kimi-k2.7-code", "opencode", [0.95, 4, 0.19, 0.95]],
      ["kimi-k2.7-code-highspeed", "opencode", [1.9, 8, 0.38, 1.9]],
      ["kimi-k3.1-pro-highspeed", undefined, [4, 20, 0.2, 4]],
      ["MiniMax-M4", undefined, [0.8, 3.1, 0.05, 0.8]],
      ["MiniMax-M4-Highspeed", undefined, [1.6, 6.2, 0.1, 1.6]],
      ["glm-5.4", undefined, [1.4, 4.4, 0.26, 1.4]],
      ["glm-4.7-flash", "opencode", [0, 0, 0, 0]],
      ["glm-4.6", "opencode", [0.6, 2.2, 0.11, 0.6]],
      ["glm-4.6v", "opencode", [0.3, 0.9, 0.05, 0.3]],
      ["glm-4.5", "pi", [0.6, 2.2, 0.11, 0.6]],
      ["glm-4.5v", "pi", [0.6, 1.8, 0.11, 0.6]],
      ["glm-4.5-air", "opencode", [0.2, 1.1, 0.03, 0.2]],
      ["deepseek-v4-flash-0731", "opencode", [0.3, 1.2, 0.006, 0.3]],
    ]);
    expectCanonical([
      ["kimi-k2-6", "opencode", "kimi-k2.6"],
      ["gemini-3.8-flash-high", "agy", "gemini-3.8-flash"],
      ["openrouter/google/gemini-3.8-flash", "opencode", "gemini-3.8-flash"],
      ["google/gemini-3.6-flash", "opencode", "gemini-3.6-flash"],
      ["openrouter/google/gemini-3.5-flash", "opencode", "gemini-3.5-flash"],
      ["deepseek-v4.1-flash-1214", undefined, "deepseek-v4.1-flash"],
      ["deepseek-v4-flash-0731", undefined, "deepseek-v4.1-flash"],
      ["openrouter/deepseek/deepseek-v4-flash-0731", "opencode", "deepseek-v4.1-flash"],
      ["deepseek-flash", undefined, "deepseek-v4.1-flash"],
      ["openrouter/qwen/qwen4-35b-a3b", "opencode", "qwen4-35b-a3b"],
      ["openrouter/qwen/qwen3.8-2.4t-a95b", "opencode", "qwen3.8-2.4t-a95b"],
      ["openrouter/qwen/qwen3.8-27b", "opencode", "qwen3.8-27b"],
      ["openrouter/qwen/qwen3.8-omni-flash", "opencode", "qwen3.8-omni-flash"],
      ["openrouter/qwen/qwen3.7-max", "opencode", "qwen3.7-max"],
      ["qwen3.7-max-preview", "opencode", "qwen3.7-max"],
      ["qwen3.7-max-2026-06-08", "opencode", "qwen3.7-max"],
      ["openrouter/qwen/qwen3.7-flash", "opencode", "qwen3.7-flash"],
      ["qwen3.7-flash-2026-07-15", "opencode", "qwen3.7-flash"],
      ["openrouter/qwen/qwen3.6-plus", "opencode", "qwen3.6-plus"],
      ["openrouter/qwen/qwen3.6-27b", "opencode", "qwen3.6-27b"],
      ["openrouter/qwen/qwen3.6-27b", "pi", "qwen3.6-27b"],
      ["openrouter/qwen/qwen3.6-35b-a3b", "opencode", "qwen3.6-35b-a3b"],
      ["openrouter/qwen/qwen3.6-35b-a3b", "pi", "qwen3.6-35b-a3b"],
      ["openrouter/qwen/qwen3.8-max-0902", "opencode", "qwen3.8-max"],
      ["openrouter/z-ai/glm-5.3-flashx-legal", "opencode", "glm-5.3-flashx"],
      ["openrouter/z-ai/glm-4.7-flash", "opencode", "glm-4.7-flash"],
      ["openrouter/z-ai/glm-4.6", "opencode", "glm-4.6"],
      ["openrouter/z-ai/glm-4.6v", "opencode", "glm-4.6v"],
      ["openrouter/z-ai/glm-4.6v", "pi", "glm-4.6v"],
      ["openrouter/z-ai/glm-4.5", "pi", "glm-4.5"],
      ["openrouter/z-ai/glm-4.5v", "pi", "glm-4.5v"],
      ["openrouter/z-ai/glm-4.5-air", "opencode", "glm-4.5-air"],
      ["openrouter/z-ai/glm-4.5-air", "pi", "glm-4.5-air"],
      ["k3.2-flash", undefined, "kimi-k3.2-flash"],
      ["moonshotai/kimi-k3.2-flash", "opencode", "kimi-k3.2-flash"],
      ["gpt-5.6", "codex", "gpt-5.6-sol"],
      ["openai/gpt-5.6", "opencode", "gpt-5.6-sol"],
      ["grok-4.20", "opencode", "grok-4.20"],
      ["x-ai/grok-4.20", "opencode", "grok-4.20"],
      ["grok-4.20-multi-agent", "opencode", "grok-4.20"],
      ["x-ai/grok-4.20-multi-agent", "opencode", "grok-4.20"],
      ["grok-4.20-multi-agent-0309", "opencode", "grok-4.20"],
      ["grok-4.20-0309-reasoning", "opencode", "grok-4.20"],
      ["grok-4.20-0309-non-reasoning", "opencode", "grok-4.20"],
      ["k3.1-pro", undefined, "kimi-k3.1-pro"],
    ]);
  });

  it("normalizes Claude effort, thinking, dot/dash, and version-first IDs to the exact same SSOT reference across agents", () => {
    const opus55 = resolveModelPricing("claude-opus-5-5");
    expect(opus55).toEqual({
      inputPerM: 4,
      outputPerM: 20,
      cacheReadPerM: 0.2,
      cacheWritePerM: 5,
    });

    for (const variant of [
      "claude-opus-5-5",
      "claude-opus-5-5-thinking",
      "claude-opus-5.5-thinking",
      "claude-5.5-opus",
      "claude-5.5-opus-thinking",
      "claude-opus-5-5-high",
      "claude-opus-5-5-xhigh",
      "claude-opus-5-5-max",
      "claude-opus-5-5-20260901-thinking",
    ]) {
      for (const backendId of ["agy", "claude", "pi", "opencode"]) {
        expect(resolveModelPricing(variant, backendId), `${variant} (${backendId})`).toBe(opus55);
      }
    }

    const sonnet55 = resolveModelPricing("claude-sonnet-5-5");
    expect(resolveModelPricing("claude-sonnet-5.5-thinking", "claude")).toBe(sonnet55);
    expect(resolveModelPricing("claude-sonnet-5.5-thinking", "agy")).toBe(sonnet55);
    expect(resolveModelPricing("claude-4.6-sonnet-thinking", "pi")).toBe(resolveModelPricing("claude-sonnet-4-6"));
    expect(resolveModelPricing("claude-opus-4-6-thinking", "claude")).toBe(resolveModelPricing("claude-opus-4-6"));
    expect(resolveModelPricing("claude-mythos-5.2-high", "claude")).toBe(resolveModelPricing("claude-mythos-5-2"));

    const opus56 = resolveModelPricing("claude-opus-5-6");
    const sonnet56 = resolveModelPricing("claude-sonnet-5-6");
    for (const backendId of ["claude", "agy", "opencode", "devin", "cursor-sdk"]) {
      for (const variant of [
        "claude-opus-5-6",
        "claude-opus-5.6-thinking",
        "claude-5.6-opus-ultra",
        "anthropic/claude-opus-5-6#high",
        "anthropic/claude-opus-5-6#xhigh",
        "anthropic/claude-opus-5-6#ultra",
        "anthropic/claude-opus-5-6#thinking",
        "anthropic/claude-opus-5-6:thinking",
      ]) {
        expect(resolveModelPricing(variant, backendId), `${variant} (${backendId})`).toBe(opus56);
      }
      expect(resolveModelPricing("claude-sonnet-5.6-ultra", backendId)).toBe(sonnet56);
      expect(resolveModelPricing("anthropic/claude-sonnet-5-6#thinking", backendId)).toBe(sonnet56);
      expect(resolveModelPricing("moonshotai/kimi-k2.6", backendId)).toBe(MODEL_PRICING["kimi-k2.6"]);
      expect(resolveModelPricing("moonshotai/kimi-k2-6#high", backendId)).toBe(MODEL_PRICING["kimi-k2.6"]);
    }
  });

  it("normalizes -ultra, OpenCode #variant, Cursor fast=true bracket tags, and colon variant suffixes", () => {
    expectCanonical([
      ["gemini-4-carbon-none", "agy", "gemini-4-carbon"],
      ["gemini-4-carbon-ultra", "agy", "gemini-4-carbon"],
      ["gpt-6.3-astra-ultra", "devin", "gpt-6.3-astra"],
      ["google/gemini-helium#none", "opencode", "gemini-helium"],
      ["google/gemini-helium#xhigh", "opencode", "gemini-helium"],
      ["openai/gpt-6.3-astra#high", "opencode", "gpt-6.3-astra"],
      ["grok-4.6[effort=high,fast=true]", "cursor-sdk", "cursor/grok-4.6-fast"],
      ["grok-4.6-fast[effort=high,fast=true]", "cursor-sdk", "cursor/grok-4.6-fast"],
      ["composer-2.5[fast=true]", "cursor-sdk", "cursor/composer-2.5-fast"],
      ["grok-4.6[effort=high]", "cursor-sdk", "cursor/grok-4.6"],
      ["grok-4.6[effort=high,fast=false]", "cursor-sdk", "cursor/grok-4.6"],
      ["anthropic/claude-sonnet-4-6:thinking", "opencode", "claude-sonnet-4-6"],
      ["claude-sonnet-4-6:thinking", "opencode", "claude-sonnet-4-6"],
      ["anthropic:claude-sonnet-4-6", "opencode", "claude-sonnet-4-6"],
      ["anthropic:claude-sonnet-4-6:thinking", "opencode", "claude-sonnet-4-6"],
      ["anthropic/claude-sonnet-4-6:exacto", "opencode", "claude-sonnet-4-6"],
      ["moonshotai/kimi-k2.6:free", "opencode", "kimi-k2.6"],
    ]);
  });

  it("resolves exact canonical, Bedrock, date-stamped, and provider-qualified variants", () => {
    expectRates([
      ["claude-sonnet-4-6", "claude", [3, 15, 0.3, 3.75]],
      ["openai/gpt-5.4-2026-03-05", "codex", [2.5, 15, 0.25, 2.5]],
      ["auto", "cursor-sdk", [1.25, 6, 0.25, 0]],
      ["grok-4.6-fast", "cursor", [4, 12, 1, 0]],
    ]);
    expectCanonical([
      ["claude-sonnet-4.6[1m]", "claude", "claude-sonnet-4-6"],
      ["us.anthropic.claude-opus-4-6-20260301-v1:0[1m]", "claude", "claude-opus-4-6"],
      ["gpt-5.4-xhigh", "codex", "gpt-5.4"],
      ["gemini-3.1-pro-high", "agy", "gemini-3.1-pro"],
      ["gemini-3.1-pro-preview-customtools", "opencode", "gemini-3.1-pro"],
      ["gpt-oss-120b-high", "agy", "agy/gpt-oss-120b"],
      ["composer-2.5", "grok", "cursor/composer-2.5"],
      ["grok-5-beta", "grok", "cursor/grok-5-beta"],
      ["grok-5-beta[effort=high]", "cursor-sdk", "cursor/grok-5-beta"],
      ["grok-5-beta-max", "cursor", "cursor/grok-5-beta"],
      ["x-ai/grok-5-beta", "opencode", "grok-5-beta"],
      ["grok-4.5", "grok", "cursor/grok-4.5"],
      ["grok-4.5", "opencode", "grok-4.5"],
      ["grok-4.7-build-fast", "grok", "cursor/grok-4.7-fast"],
      ["grok-4.7-build-fast", "cursor", "cursor/grok-4.7-fast"],
      ["gpt-6.3-astra-persistent", "codex-cli", "gpt-6.3-astra"],
      ["openai/gpt-6.3-astra#persistent", "opencode", "gpt-6.3-astra"],
      ["openrouter/google/gemini-3.1-flash-lite-preview", "pi", "gemini-3.1-flash-lite"],
    ]);
  });

  it("normalizes Amazon Bedrock regional prefixes, bare -v1 suffixes, and non-Anthropic vendors", () => {
    expectCanonical([
      ["amazon-bedrock/anthropic.claude-opus-4-6-v1", "opencode", "claude-opus-4-6"],
      ["amazon-bedrock/eu.anthropic.claude-opus-4-6-v1", "opencode", "claude-opus-4-6"],
      ["amazon-bedrock/au.anthropic.claude-opus-4-6-v1", "opencode", "claude-opus-4-6"],
      ["amazon-bedrock/ca.anthropic.claude-opus-4-6-v1", "opencode", "claude-opus-4-6"],
      ["amazon-bedrock/in.anthropic.claude-opus-4-6-v1", "opencode", "claude-opus-4-6"],
      ["amazon-bedrock/jp.anthropic.claude-opus-4-6-v1", "opencode", "claude-opus-4-6"],
      ["amazon-bedrock/global.openai.gpt-6.3-astra", "pi", "gpt-6.3-astra"],
      ["amazon-bedrock/global.xai.grok-4.7", "pi", "grok-4.7"],
      ["amazon-bedrock/global.zai.glm-5.4", "pi", "glm-5.4"],
      ["amazon-bedrock/global.moonshotai.kimi-k3", "pi", "kimi-k3"],
      ["openai.com/gpt-5", "opencode", "gpt-5"],
    ]);
  });

  it("refuses to guess unknown SKUs, bare family names, prototype keys, or double-tagged models", () => {
    const unknownCases: ReadonlyArray<[string | null, string?]> = [
      [null, "claude"],
      ["opus", "claude"],
      ["opus-none", "claude"],
      ["opus-high", "claude"],
      ["sonnet", "claude"],
      ["mythos", "claude"],
      ["<synthetic>", "claude"],
      ["auto", "opencode"],
      ["grok-4.6-fast", "opencode"],
      ["grok-4.7-build-fast", "opencode"],
      ["grok-4.6[effort=high,fast=true]", "opencode"],
      ["grok-5-beta-fast", "cursor"],
      ["grok-5-beta[fast=true]", "cursor-sdk"],
      ["claude-opus-5-6#unknown", "opencode"],
      ["opus#none", "opencode"],
      ["opus#high", "opencode"],
      ["vendor/model:auto", "cursor-sdk"],
      ["anthropic/claude-sonnet-4-6:unknown", "opencode"],
      ["gpt-oss-120b", "opencode"],
      ["amazon-bedrock/openai.gpt-oss-120b", "pi"],
      ["openai.agy/gpt-oss-120b", "opencode"],
      ["xai.cursor/grok-4.7-build-fast", "opencode"],
      ["claude-sonnet-4-6[1m][2m]", "claude"],
      ["gpt-5.4-experimental-unknown", "codex"],
      ["claude-opus-4-6-turbo", "claude"],
      ["openrouter/z-ai/glm-5.3:tee", "opencode"],
      ["amazon-bedrock/global.openai.gpt-6.2-astra-ultrafast", "opencode"],
      ["amazon-bedrock/global.moonshotai.kimi-k3.1", "opencode"],
      ["constructor"],
      ["__proto__"],
    ];
    for (const [model, backend] of unknownCases) {
      expect(resolveModelPricing(model, backend), `${String(model)} (${backend ?? "none"})`).toBeNull();
    }
  });

  it("computes exact 4-bucket API-equivalent cost with separate cacheRead and cacheWrite", () => {
    const estimate = estimateBreakdownCostUsd({
      backendId: "claude",
      model: "claude-sonnet-4-6",
      metrics: {
        input: 1_000_000,
        output: 500_000,
        cache: 1_200_000,
        cacheRead: 1_000_000,
        cacheWrite: 200_000,
      },
    });
    expect(estimate).not.toBeNull();
    // 1M * $3 + 0.5M * $15 + 1M * $0.30 + 0.2M * $3.75 = 3 + 7.5 + 0.3 + 0.75 = $11.55
    expect(estimate!.usd).toBeCloseTo(11.55, 6);
    expect(estimate!.cacheSplitKnown).toBe(true);
  });

  it("prices free glm-4.7-flash as $0.00 and qwen3.8-omni-flash with implicit cache read and mirrored write", () => {
    const freeEstimate = estimateBreakdownCostUsd({
      backendId: "opencode",
      model: "openrouter/z-ai/glm-4.7-flash",
      metrics: {
        input: 1_000_000,
        output: 500_000,
        cache: 250_000,
      },
    });
    expect(freeEstimate).not.toBeNull();
    expect(freeEstimate!.usd).toBe(0);
    expect(freeEstimate!.cacheSplitKnown).toBe(true);

    const omniEstimate = estimateBreakdownCostUsd({
      backendId: "opencode",
      model: "openrouter/qwen/qwen3.8-omni-flash",
      metrics: {
        input: 1_000_000,
        output: 1_000_000,
        cache: 1_500_000,
        cacheRead: 1_000_000,
        cacheWrite: 500_000,
      },
    });
    expect(omniEstimate).not.toBeNull();
    // 1M * $0.15 + 1M * $0.47 + 1M * $0.016 + 0.5M * $0.15 = 0.15 + 0.47 + 0.016 + 0.075 = $0.711
    expect(omniEstimate!.usd).toBeCloseTo(0.711, 6);
    expect(omniEstimate!.cacheSplitKnown).toBe(true);
  });

  it("falls back conservatively to cacheRead rate when legacy breakdown omits cache split", () => {
    const estimate = estimateBreakdownCostUsd({
      backendId: "claude",
      model: "claude-sonnet-4-6",
      metrics: {
        input: 1_000_000,
        output: 0,
        cache: 1_000_000,
      },
    });
    expect(estimate).not.toBeNull();
    expect(estimate!.usd).toBeCloseTo(3.3, 6);
    expect(estimate!.cacheSplitKnown).toBe(false);
  });

  it("formats estimated USD cleanly across ranges", () => {
    expect(formatEstimatedUsd(0)).toBe("$0.00");
    expect(formatEstimatedUsd(0.004)).toBe("<$0.01");
    expect(formatEstimatedUsd(12.4)).toBe("$12.40");
    expect(formatEstimatedUsd(142.6)).toBe("$143");
    expect(formatEstimatedUsd(1240.2)).toBe("$1,240");
  });
});
