import { describe, expect, it } from "vitest";
import {
  estimateBreakdownCostUsd,
  formatEstimatedUsd,
  resolveModelPricing,
} from "./model-pricing";

describe("model pricing", () => {
  it("prices MiniMax-M4 using the published API rates", () => {
    expect(resolveModelPricing("MiniMax-M4")).toEqual({
      inputPerM: 0.8,
      outputPerM: 3.1,
      cacheReadPerM: 0.05,
      cacheWritePerM: 0.8,
    });
  });

  it("resolves exact canonical and normalized provider/model variants", () => {
    expect(resolveModelPricing("claude-sonnet-4-6", "claude")).toEqual({
      inputPerM: 3,
      outputPerM: 15,
      cacheReadPerM: 0.3,
      cacheWritePerM: 3.75,
    });
    expect(resolveModelPricing("claude-sonnet-4.6[1m]", "claude")).toEqual(
      resolveModelPricing("claude-sonnet-4-6"),
    );
    expect(resolveModelPricing("us.anthropic.claude-opus-4-6-20260301-v1:0[1m]", "claude")).toEqual(
      resolveModelPricing("claude-opus-4-6"),
    );
    expect(resolveModelPricing("openai/gpt-5.4-2026-03-05", "codex")).toEqual({
      inputPerM: 2.5,
      outputPerM: 15,
      cacheReadPerM: 0.25,
      cacheWritePerM: 2.5,
    });
    expect(resolveModelPricing("gemini-3.1-pro-high", "agy")).toEqual(
      resolveModelPricing("gemini-3.1-pro"),
    );
    expect(resolveModelPricing("claude-opus-4-6-thinking", "agy")).toEqual(
      resolveModelPricing("claude-opus-4-6"),
    );
    expect(resolveModelPricing("auto", "cursor-sdk")).toEqual({
      inputPerM: 1.25,
      outputPerM: 6,
      cacheReadPerM: 0.25,
      cacheWritePerM: 0,
    });
  });

  it("refuses to guess unknown SKUs, bare family names, or double-tagged models", () => {
    expect(resolveModelPricing(null, "claude")).toBeNull();
    expect(resolveModelPricing("opus", "claude")).toBeNull();
    expect(resolveModelPricing("sonnet", "claude")).toBeNull();
    expect(resolveModelPricing("<synthetic>", "claude")).toBeNull();
    expect(resolveModelPricing("auto", "opencode")).toBeNull();
    expect(resolveModelPricing("claude-sonnet-4-6[1m][2m]", "claude")).toBeNull();
    expect(resolveModelPricing("gpt-5.4-experimental-unknown", "codex")).toBeNull();
    expect(resolveModelPricing("claude-opus-4-6-thinking", "claude")).toBeNull();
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
