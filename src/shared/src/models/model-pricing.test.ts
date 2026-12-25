import { describe, expect, it } from "vitest";
import {
  estimateBreakdownCostUsd,
  formatEstimatedUsd,
  MODEL_ALIASES,
  MODEL_PRICING,
  resolveModelPricing,
} from "./model-pricing";

describe("model pricing", () => {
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
    expect(resolveModelPricing("claude-opus-5-6", "claude")).toEqual({
      inputPerM: 4,
      outputPerM: 20,
      cacheReadPerM: 0.2,
      cacheWritePerM: 5,
    });
    expect(resolveModelPricing("claude-sonnet-5-6", "claude")).toEqual({
      inputPerM: 2,
      outputPerM: 10,
      cacheReadPerM: 0.1,
      cacheWritePerM: 2.5,
    });
    expect(resolveModelPricing("kimi-k2.6", "opencode")).toEqual({
      inputPerM: 0.95,
      outputPerM: 4,
      cacheReadPerM: 0.16,
      cacheWritePerM: 0.95,
    });
    expect(resolveModelPricing("kimi-k2-6", "opencode")).toBe(resolveModelPricing("kimi-k2.6"));
    expect(resolveModelPricing("gemini-4-carbon", "agy")).toEqual({
      inputPerM: 4,
      outputPerM: 20,
      cacheReadPerM: 0.2,
      cacheWritePerM: 4,
    });
    expect(resolveModelPricing("gemini-4-argon", "agy")).toEqual({
      inputPerM: 4,
      outputPerM: 20,
      cacheReadPerM: 0.2,
      cacheWritePerM: 4,
    });
    expect(resolveModelPricing("gemini-3.5-flash", "opencode")).toEqual({
      inputPerM: 1.5,
      outputPerM: 9,
      cacheReadPerM: 0.15,
      cacheWritePerM: 1.5,
    });
    expect(resolveModelPricing("openrouter/google/gemini-3.5-flash", "opencode")).toBe(
      MODEL_PRICING["gemini-3.5-flash"],
    );
    expect(resolveModelPricing("gpt-6.3-astra", "codex-app")).toEqual({
      inputPerM: 8,
      outputPerM: 40,
      cacheReadPerM: 0.4,
      cacheWritePerM: 10,
    });
    expect(resolveModelPricing("gpt-6.2-sol", "codex-cli")).toEqual({
      inputPerM: 2,
      outputPerM: 10,
      cacheReadPerM: 0.1,
      cacheWritePerM: 2.5,
    });
    expect(resolveModelPricing("grok-4.7", "opencode")).toEqual({
      inputPerM: 2,
      outputPerM: 6,
      cacheReadPerM: 0.5,
      cacheWritePerM: 2,
    });
    expect(resolveModelPricing("deepseek-v4-pro-0813")).toEqual({
      inputPerM: 1.32,
      outputPerM: 3.96,
      cacheReadPerM: 0.044,
      cacheWritePerM: 1.32,
    });
    expect(resolveModelPricing("deepseek-v4.1-flash-1214")).toBe(resolveModelPricing("deepseek-v4.1-flash"));
    expect(resolveModelPricing("deepseek-flash")).toBe(resolveModelPricing("deepseek-v4.1-flash"));
    expect(resolveModelPricing("qwen4-max")).toEqual({
      inputPerM: 1.5,
      outputPerM: 4.5,
      cacheReadPerM: 0.15,
      cacheWritePerM: 1.875,
    });
    expect(resolveModelPricing("qwen3.7-max", "opencode")).toEqual({
      inputPerM: 2.5,
      outputPerM: 7.5,
      cacheReadPerM: 0.25,
      cacheWritePerM: 3.125,
    });
    for (const variant of [
      "openrouter/qwen/qwen3.7-max",
      "qwen3.7-max-preview",
      "qwen3.7-max-2026-06-08",
    ]) {
      expect(resolveModelPricing(variant, "opencode"), variant).toBe(MODEL_PRICING["qwen3.7-max"]);
    }
    expect(resolveModelPricing("openrouter/qwen/qwen3.8-max-0902", "opencode")).toBe(MODEL_PRICING["qwen3.8-max"]);
    expect(resolveModelPricing("openrouter/z-ai/glm-5.3-flashx-legal", "opencode")).toBe(
      MODEL_PRICING["glm-5.3-flashx"],
    );
    expect(resolveModelPricing("kimi-k3.2-flash", "opencode")).toEqual({
      inputPerM: 0.3,
      outputPerM: 1.2,
      cacheReadPerM: 0.006,
      cacheWritePerM: 0.3,
    });
    expect(resolveModelPricing("k3.2-flash")).toBe(MODEL_PRICING["kimi-k3.2-flash"]);
    expect(resolveModelPricing("moonshotai/kimi-k3.2-flash", "opencode")).toBe(MODEL_PRICING["kimi-k3.2-flash"]);
    expect(resolveModelPricing("kimi-k2.7-code", "opencode")).toEqual({
      inputPerM: 0.95,
      outputPerM: 4,
      cacheReadPerM: 0.19,
      cacheWritePerM: 0.95,
    });
    expect(resolveModelPricing("kimi-k2.7-code-highspeed", "opencode")).toEqual({
      inputPerM: 1.9,
      outputPerM: 8,
      cacheReadPerM: 0.38,
      cacheWritePerM: 1.9,
    });
    expect(resolveModelPricing("gpt-5.6", "codex")).toBe(MODEL_PRICING["gpt-5.6-sol"]);
    expect(resolveModelPricing("openai/gpt-5.6", "opencode")).toBe(MODEL_PRICING["gpt-5.6-sol"]);
    for (const variant of [
      "grok-4.20",
      "x-ai/grok-4.20",
      "grok-4.20-multi-agent",
      "x-ai/grok-4.20-multi-agent",
      "grok-4.20-multi-agent-0309",
      "grok-4.20-0309-reasoning",
      "grok-4.20-0309-non-reasoning",
    ]) {
      expect(resolveModelPricing(variant, "opencode"), variant).toBe(MODEL_PRICING["grok-4.20"]);
    }
    expect(resolveModelPricing("kimi-k3.1-pro-highspeed")).toEqual({
      inputPerM: 4,
      outputPerM: 20,
      cacheReadPerM: 0.2,
      cacheWritePerM: 4,
    });
    expect(resolveModelPricing("k3.1-pro")).toBe(resolveModelPricing("kimi-k3.1-pro"));
    expect(resolveModelPricing("MiniMax-M4")).toEqual({
      inputPerM: 0.8,
      outputPerM: 3.1,
      cacheReadPerM: 0.05,
      cacheWritePerM: 0.8,
    });
    expect(resolveModelPricing("MiniMax-M4-Highspeed")).toEqual({
      inputPerM: 1.6,
      outputPerM: 6.2,
      cacheReadPerM: 0.1,
      cacheWritePerM: 1.6,
    });
    expect(resolveModelPricing("glm-5.4")).toEqual({
      inputPerM: 1.4,
      outputPerM: 4.4,
      cacheReadPerM: 0.26,
      cacheWritePerM: 1.4,
    });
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
    expect(resolveModelPricing("gemini-4-carbon-ultra", "agy")).toBe(MODEL_PRICING["gemini-4-carbon"]);
    expect(resolveModelPricing("gpt-6.3-astra-ultra", "devin")).toBe(MODEL_PRICING["gpt-6.3-astra"]);
    expect(resolveModelPricing("google/gemini-helium#xhigh", "opencode")).toBe(MODEL_PRICING["gemini-helium"]);
    expect(resolveModelPricing("openai/gpt-6.3-astra#high", "opencode")).toBe(MODEL_PRICING["gpt-6.3-astra"]);

    expect(resolveModelPricing("grok-4.6[effort=high,fast=true]", "cursor-sdk")).toBe(
      MODEL_PRICING["cursor/grok-4.6-fast"],
    );
    expect(resolveModelPricing("grok-4.6-fast[effort=high,fast=true]", "cursor-sdk")).toBe(
      MODEL_PRICING["cursor/grok-4.6-fast"],
    );
    expect(resolveModelPricing("composer-2.5[fast=true]", "cursor-sdk")).toBe(
      MODEL_PRICING["cursor/composer-2.5-fast"],
    );
    expect(resolveModelPricing("grok-4.6[effort=high]", "cursor-sdk")).toBe(MODEL_PRICING["cursor/grok-4.6"]);
    expect(resolveModelPricing("grok-4.6[effort=high,fast=false]", "cursor-sdk")).toBe(
      MODEL_PRICING["cursor/grok-4.6"],
    );

    expect(resolveModelPricing("anthropic/claude-sonnet-4-6:thinking", "opencode")).toBe(
      MODEL_PRICING["claude-sonnet-4-6"],
    );
    expect(resolveModelPricing("claude-sonnet-4-6:thinking", "opencode")).toBe(MODEL_PRICING["claude-sonnet-4-6"]);
    expect(resolveModelPricing("anthropic:claude-sonnet-4-6", "opencode")).toBe(MODEL_PRICING["claude-sonnet-4-6"]);
    expect(resolveModelPricing("anthropic:claude-sonnet-4-6:thinking", "opencode")).toBe(
      MODEL_PRICING["claude-sonnet-4-6"],
    );
    expect(resolveModelPricing("anthropic/claude-sonnet-4-6:exacto", "opencode")).toBe(
      MODEL_PRICING["claude-sonnet-4-6"],
    );
    expect(resolveModelPricing("moonshotai/kimi-k2.6:free", "opencode")).toBe(MODEL_PRICING["kimi-k2.6"]);
  });

  it("resolves exact canonical, Bedrock, date-stamped, and provider-qualified variants", () => {
    expect(resolveModelPricing("claude-sonnet-4-6", "claude")).toEqual({
      inputPerM: 3,
      outputPerM: 15,
      cacheReadPerM: 0.3,
      cacheWritePerM: 3.75,
    });
    expect(resolveModelPricing("claude-sonnet-4.6[1m]", "claude")).toBe(
      resolveModelPricing("claude-sonnet-4-6"),
    );
    expect(resolveModelPricing("us.anthropic.claude-opus-4-6-20260301-v1:0[1m]", "claude")).toBe(
      resolveModelPricing("claude-opus-4-6"),
    );
    expect(resolveModelPricing("openai/gpt-5.4-2026-03-05", "codex")).toEqual({
      inputPerM: 2.5,
      outputPerM: 15,
      cacheReadPerM: 0.25,
      cacheWritePerM: 2.5,
    });
    expect(resolveModelPricing("gpt-5.4-xhigh", "codex")).toBe(resolveModelPricing("gpt-5.4"));
    expect(resolveModelPricing("gemini-3.1-pro-high", "agy")).toBe(
      resolveModelPricing("gemini-3.1-pro"),
    );
    expect(resolveModelPricing("gemini-3.1-pro-preview-customtools", "opencode")).toBe(
      resolveModelPricing("gemini-3.1-pro"),
    );
    expect(resolveModelPricing("gpt-oss-120b-high", "agy")).toBe(MODEL_PRICING["agy/gpt-oss-120b"]);
    expect(resolveModelPricing("auto", "cursor-sdk")).toEqual({
      inputPerM: 1.25,
      outputPerM: 6,
      cacheReadPerM: 0.25,
      cacheWritePerM: 0,
    });
    expect(resolveModelPricing("grok-4.6-fast", "cursor")).toEqual({
      inputPerM: 4,
      outputPerM: 12,
      cacheReadPerM: 1,
      cacheWritePerM: 0,
    });
    expect(resolveModelPricing("composer-2.5", "grok")).toBe(MODEL_PRICING["cursor/composer-2.5"]);
    expect(resolveModelPricing("grok-4.5", "grok")).toBe(MODEL_PRICING["cursor/grok-4.5"]);
    expect(resolveModelPricing("grok-4.5", "opencode")).toBe(MODEL_PRICING["grok-4.5"]);
    expect(resolveModelPricing("grok-4.7-build-fast", "grok")).toBe(MODEL_PRICING["cursor/grok-4.7-fast"]);
    expect(resolveModelPricing("grok-4.7-build-fast", "cursor")).toBe(MODEL_PRICING["cursor/grok-4.7-fast"]);
    expect(resolveModelPricing("gpt-6.3-astra-persistent", "codex-cli")).toBe(MODEL_PRICING["gpt-6.3-astra"]);
    expect(resolveModelPricing("openai/gpt-6.3-astra#persistent", "opencode")).toBe(MODEL_PRICING["gpt-6.3-astra"]);
    expect(resolveModelPricing("openrouter/google/gemini-3.1-flash-lite-preview", "pi")).toBe(
      MODEL_PRICING["gemini-3.1-flash-lite"],
    );
  });

  it("normalizes Amazon Bedrock regional prefixes, bare -v1 suffixes, and non-Anthropic vendors", () => {
    const opus46 = MODEL_PRICING["claude-opus-4-6"];
    for (const id of [
      "amazon-bedrock/anthropic.claude-opus-4-6-v1",
      "amazon-bedrock/eu.anthropic.claude-opus-4-6-v1",
      "amazon-bedrock/au.anthropic.claude-opus-4-6-v1",
      "amazon-bedrock/ca.anthropic.claude-opus-4-6-v1",
      "amazon-bedrock/in.anthropic.claude-opus-4-6-v1",
      "amazon-bedrock/jp.anthropic.claude-opus-4-6-v1",
    ]) {
      expect(resolveModelPricing(id, "opencode"), id).toBe(opus46);
    }

    expect(resolveModelPricing("amazon-bedrock/global.openai.gpt-6.3-astra", "pi")).toBe(
      MODEL_PRICING["gpt-6.3-astra"],
    );
    expect(resolveModelPricing("amazon-bedrock/global.xai.grok-4.7", "pi")).toBe(MODEL_PRICING["grok-4.7"]);
    expect(resolveModelPricing("amazon-bedrock/global.zai.glm-5.4", "pi")).toBe(MODEL_PRICING["glm-5.4"]);
    expect(resolveModelPricing("amazon-bedrock/global.moonshotai.kimi-k3", "pi")).toBe(MODEL_PRICING["kimi-k3"]);
    expect(resolveModelPricing("openai.com/gpt-5", "opencode")).toBe(MODEL_PRICING["gpt-5"]);
  });

  it("refuses to guess unknown SKUs, bare family names, prototype keys, or double-tagged models", () => {
    expect(resolveModelPricing(null, "claude")).toBeNull();
    expect(resolveModelPricing("opus", "claude")).toBeNull();
    expect(resolveModelPricing("opus-high", "claude")).toBeNull();
    expect(resolveModelPricing("sonnet", "claude")).toBeNull();
    expect(resolveModelPricing("mythos", "claude")).toBeNull();
    expect(resolveModelPricing("<synthetic>", "claude")).toBeNull();
    expect(resolveModelPricing("auto", "opencode")).toBeNull();
    expect(resolveModelPricing("grok-4.6-fast", "opencode")).toBeNull();
    expect(resolveModelPricing("grok-4.7-build-fast", "opencode")).toBeNull();
    expect(resolveModelPricing("grok-4.6[effort=high,fast=true]", "opencode")).toBeNull();
    expect(resolveModelPricing("claude-opus-5-6#unknown", "opencode")).toBeNull();
    expect(resolveModelPricing("opus#high", "opencode")).toBeNull();
    expect(resolveModelPricing("vendor/model:auto", "cursor-sdk")).toBeNull();
    expect(resolveModelPricing("anthropic/claude-sonnet-4-6:unknown", "opencode")).toBeNull();
    expect(resolveModelPricing("gpt-oss-120b", "opencode")).toBeNull();
    expect(resolveModelPricing("amazon-bedrock/openai.gpt-oss-120b", "pi")).toBeNull();
    expect(resolveModelPricing("openai.agy/gpt-oss-120b", "opencode")).toBeNull();
    expect(resolveModelPricing("xai.cursor/grok-4.7-build-fast", "opencode")).toBeNull();
    expect(resolveModelPricing("claude-sonnet-4-6[1m][2m]", "claude")).toBeNull();
    expect(resolveModelPricing("gpt-5.4-experimental-unknown", "codex")).toBeNull();
    expect(resolveModelPricing("claude-opus-4-6-turbo", "claude")).toBeNull();
    expect(resolveModelPricing("openrouter/z-ai/glm-5.3:tee", "opencode")).toBeNull();
    expect(resolveModelPricing("amazon-bedrock/global.openai.gpt-6.2-astra-ultrafast", "opencode")).toBeNull();
    expect(resolveModelPricing("amazon-bedrock/global.moonshotai.kimi-k3.1", "opencode")).toBeNull();
    expect(resolveModelPricing("constructor")).toBeNull();
    expect(resolveModelPricing("__proto__")).toBeNull();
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
