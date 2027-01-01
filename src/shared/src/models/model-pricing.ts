import type { DailyUsageBreakdownEntry } from "./provider-telemetry";

/**
 * Public API list rates in USD per 1,000,000 tokens across the four mutually
 * exclusive token buckets. Used to compute API-equivalent value estimates
 * (not flat-rate subscription invoices).
 */
export interface ModelPricing {
  readonly inputPerM: number;
  readonly outputPerM: number;
  readonly cacheReadPerM: number;
  readonly cacheWritePerM: number;
}

export interface EstimatedBreakdownCost {
  readonly usd: number;
  readonly pricing: ModelPricing;
  readonly cacheSplitKnown: boolean;
}

/**
 * Cross-agent SSOT static list-rate table (USD / 1M tokens).
 *
 * Rules:
 * - One canonical official entry per model; alternative codenames, preview IDs,
 *   and versioned aliases map 1-hop via `MODEL_ALIASES` (zero duplicated price objects).
 * - No `startsWith` family guessing: unknown SKUs stay unpriced (`null`)
 *   rather than silently borrowing a sibling model's price tier.
 * - Provider-qualified overrides (`cursor/*`, `agy/gpt-oss-120b`) exist only
 *   where the host publishes distinct proprietary or host-specific pricing.
 * - Anthropic, GPT-5.6+/6, and Qwen bill cache writes separately (typically 1.25x
 *   input at 5m/30m TTL); providers without a separate cache-write fee mirror input
 *   (or 0 where unpublished like Cursor / Grok Build).
 */
export const MODEL_PRICING = {
  // Anthropic (platform.claude.com/docs/en/about-claude/pricing)
  "claude-fable-5-2": { inputPerM: 8, outputPerM: 40, cacheReadPerM: 0.2, cacheWritePerM: 10 },
  "claude-fable-5-1": { inputPerM: 10, outputPerM: 50, cacheReadPerM: 0.25, cacheWritePerM: 12.5 },
  "claude-fable-5": { inputPerM: 10, outputPerM: 50, cacheReadPerM: 1, cacheWritePerM: 12.5 },
  "claude-mythos-5-2": { inputPerM: 8, outputPerM: 40, cacheReadPerM: 0.2, cacheWritePerM: 10 },
  "claude-mythos-5-1": { inputPerM: 10, outputPerM: 50, cacheReadPerM: 0.25, cacheWritePerM: 12.5 },
  "claude-mythos-5": { inputPerM: 10, outputPerM: 50, cacheReadPerM: 1, cacheWritePerM: 12.5 },
  "claude-opus-5-6": { inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 5 },
  "claude-opus-5-5": { inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 5 },
  "claude-opus-5": { inputPerM: 5, outputPerM: 25, cacheReadPerM: 0.5, cacheWritePerM: 6.25 },
  "claude-sonnet-5-6": { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2.5 },
  "claude-sonnet-5-5": { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2.5 },
  "claude-sonnet-5": { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.2, cacheWritePerM: 2.5 },
  "claude-haiku-5-5": { inputPerM: 0.1, outputPerM: 0.5, cacheReadPerM: 0.01, cacheWritePerM: 0.125 },
  "claude-opus-4-8": { inputPerM: 5, outputPerM: 25, cacheReadPerM: 0.5, cacheWritePerM: 6.25 },
  "claude-opus-4-7": { inputPerM: 5, outputPerM: 25, cacheReadPerM: 0.5, cacheWritePerM: 6.25 },
  "claude-opus-4-6": { inputPerM: 5, outputPerM: 25, cacheReadPerM: 0.5, cacheWritePerM: 6.25 },
  "claude-opus-4-5": { inputPerM: 5, outputPerM: 25, cacheReadPerM: 0.5, cacheWritePerM: 6.25 },
  "claude-sonnet-4-6": { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
  "claude-sonnet-4-5": { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
  "claude-haiku-4-5": { inputPerM: 1, outputPerM: 5, cacheReadPerM: 0.1, cacheWritePerM: 1.25 },
  "claude-opus-4-1": { inputPerM: 15, outputPerM: 75, cacheReadPerM: 1.5, cacheWritePerM: 18.75 },
  "claude-opus-4": { inputPerM: 15, outputPerM: 75, cacheReadPerM: 1.5, cacheWritePerM: 18.75 },
  "claude-sonnet-4": { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75 },
  "claude-haiku-3-5": { inputPerM: 0.8, outputPerM: 4, cacheReadPerM: 0.08, cacheWritePerM: 1 },

  // OpenAI (developers.openai.com/api/docs/pricing)
  "gpt-6.3-astra": { inputPerM: 8, outputPerM: 40, cacheReadPerM: 0.4, cacheWritePerM: 10 },
  "gpt-6.2-astra": { inputPerM: 8, outputPerM: 40, cacheReadPerM: 0.4, cacheWritePerM: 10 },
  "gpt-6-astra": { inputPerM: 10, outputPerM: 50, cacheReadPerM: 1, cacheWritePerM: 12.5 },
  "gpt-6.2-sol": { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2.5 },
  "gpt-6.1-sol": { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 2.5 },
  "gpt-6.1-terra": { inputPerM: 1, outputPerM: 5, cacheReadPerM: 0.05, cacheWritePerM: 1.25 },
  "gpt-6-sol": { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.2, cacheWritePerM: 2.5 },
  "gpt-6-luna": { inputPerM: 0.1, outputPerM: 0.5, cacheReadPerM: 0.01, cacheWritePerM: 0.125 },
  "gpt-5.6-sol": { inputPerM: 5, outputPerM: 30, cacheReadPerM: 0.5, cacheWritePerM: 6.25 },
  "gpt-5.6-terra": { inputPerM: 2, outputPerM: 12, cacheReadPerM: 0.2, cacheWritePerM: 2.5 },
  "gpt-5.6-luna": { inputPerM: 0.2, outputPerM: 1.2, cacheReadPerM: 0.02, cacheWritePerM: 0.25 },
  "gpt-5.5": { inputPerM: 5, outputPerM: 30, cacheReadPerM: 0.5, cacheWritePerM: 5 },
  "gpt-5.5-pro": { inputPerM: 30, outputPerM: 180, cacheReadPerM: 30, cacheWritePerM: 30 },
  "gpt-5.4": { inputPerM: 2.5, outputPerM: 15, cacheReadPerM: 0.25, cacheWritePerM: 2.5 },
  "gpt-5.4-pro": { inputPerM: 30, outputPerM: 180, cacheReadPerM: 30, cacheWritePerM: 30 },
  "gpt-5.4-mini": { inputPerM: 0.75, outputPerM: 4.5, cacheReadPerM: 0.075, cacheWritePerM: 0.75 },
  "gpt-5.4-nano": { inputPerM: 0.2, outputPerM: 1.25, cacheReadPerM: 0.02, cacheWritePerM: 0.2 },
  "gpt-5.3-codex": { inputPerM: 1.75, outputPerM: 14, cacheReadPerM: 0.175, cacheWritePerM: 1.75 },
  "gpt-5.2-codex": { inputPerM: 1.75, outputPerM: 14, cacheReadPerM: 0.175, cacheWritePerM: 1.75 },
  "gpt-5.2": { inputPerM: 1.75, outputPerM: 14, cacheReadPerM: 0.175, cacheWritePerM: 1.75 },
  "gpt-5.2-pro": { inputPerM: 21, outputPerM: 168, cacheReadPerM: 21, cacheWritePerM: 21 },
  "gpt-5.1-codex": { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125, cacheWritePerM: 1.25 },
  "gpt-5.1-codex-mini": { inputPerM: 0.25, outputPerM: 2, cacheReadPerM: 0.025, cacheWritePerM: 0.25 },
  "gpt-5.1": { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125, cacheWritePerM: 1.25 },
  "gpt-5-codex": { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125, cacheWritePerM: 1.25 },
  "gpt-5": { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125, cacheWritePerM: 1.25 },
  "gpt-5-mini": { inputPerM: 0.25, outputPerM: 2, cacheReadPerM: 0.025, cacheWritePerM: 0.25 },
  "gpt-5-nano": { inputPerM: 0.05, outputPerM: 0.4, cacheReadPerM: 0.005, cacheWritePerM: 0.05 },
  "gpt-4.1": { inputPerM: 2, outputPerM: 8, cacheReadPerM: 0.5, cacheWritePerM: 2 },
  "gpt-4.1-mini": { inputPerM: 0.4, outputPerM: 1.6, cacheReadPerM: 0.1, cacheWritePerM: 0.4 },
  "gpt-4.1-nano": { inputPerM: 0.1, outputPerM: 0.4, cacheReadPerM: 0.025, cacheWritePerM: 0.1 },
  "gpt-4o": { inputPerM: 2.5, outputPerM: 10, cacheReadPerM: 1.25, cacheWritePerM: 2.5 },
  "gpt-4o-mini": { inputPerM: 0.15, outputPerM: 0.6, cacheReadPerM: 0.075, cacheWritePerM: 0.15 },
  "o3": { inputPerM: 2, outputPerM: 8, cacheReadPerM: 0.5, cacheWritePerM: 2 },
  "o3-mini": { inputPerM: 1.1, outputPerM: 4.4, cacheReadPerM: 0.55, cacheWritePerM: 1.1 },
  "o4-mini": { inputPerM: 1.1, outputPerM: 4.4, cacheReadPerM: 0.275, cacheWritePerM: 1.1 },

  // Google Gemini (ai.google.dev/gemini-api/docs/pricing, cloud.google.com/vertex-ai/generative-ai/pricing)
  "gemini-4-carbon": { inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 4 },
  "gemini-4-argon": { inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 4 },
  "gemini-4-neon": { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.15, cacheWritePerM: 3 },
  "gemini-helium": { inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.075, cacheWritePerM: 1.5 },
  "gemini-4-hydrogen": { inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.075, cacheWritePerM: 1.5 },
  "gemini-3.8-flash": { inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.15, cacheWritePerM: 1.5 },
  "gemini-3.7-flash": { inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.15, cacheWritePerM: 1.5 },
  "gemini-3.6-flash": { inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.15, cacheWritePerM: 1.5 },
  "gemini-3.5-flash": { inputPerM: 1.5, outputPerM: 9, cacheReadPerM: 0.15, cacheWritePerM: 1.5 },
  "gemini-3.5-flash-lite": { inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.03, cacheWritePerM: 0.3 },
  "gemini-3.1-pro": { inputPerM: 2, outputPerM: 12, cacheReadPerM: 0.2, cacheWritePerM: 2 },
  "gemini-3.1-flash-lite": { inputPerM: 0.25, outputPerM: 1.5, cacheReadPerM: 0.025, cacheWritePerM: 0.25 },
  "gemini-3-flash": { inputPerM: 0.5, outputPerM: 3, cacheReadPerM: 0.05, cacheWritePerM: 0.5 },
  "gemini-2.5-pro": { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125, cacheWritePerM: 1.25 },
  "gemini-2.5-flash": { inputPerM: 0.3, outputPerM: 2.5, cacheReadPerM: 0.03, cacheWritePerM: 0.3 },
  "gemini-2.5-flash-lite": { inputPerM: 0.1, outputPerM: 0.4, cacheReadPerM: 0.01, cacheWritePerM: 0.1 },

  // xAI Grok (docs.x.ai/developers/pricing)
  "grok-5-beta": { inputPerM: 1, outputPerM: 3, cacheReadPerM: 0.1, cacheWritePerM: 1 },
  "grok-4.7": { inputPerM: 2, outputPerM: 6, cacheReadPerM: 0.5, cacheWritePerM: 2 },
  "grok-4.6": { inputPerM: 2, outputPerM: 6, cacheReadPerM: 0.5, cacheWritePerM: 2 },
  "grok-4.5": { inputPerM: 2, outputPerM: 6, cacheReadPerM: 0.3, cacheWritePerM: 2 },
  "grok-4.3": { inputPerM: 1.25, outputPerM: 2.5, cacheReadPerM: 0.2, cacheWritePerM: 1.25 },
  "grok-build-0.1": { inputPerM: 1, outputPerM: 2, cacheReadPerM: 0.2, cacheWritePerM: 1 },
  "grok-4.20": { inputPerM: 1.25, outputPerM: 2.5, cacheReadPerM: 0.2, cacheWritePerM: 1.25 },
  "grok-4": { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.75, cacheWritePerM: 3 },
  "grok-3": { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.75, cacheWritePerM: 3 },
  "grok-3-mini": { inputPerM: 0.3, outputPerM: 0.5, cacheReadPerM: 0.075, cacheWritePerM: 0.3 },

  // DeepSeek / Alibaba Qwen / Moonshot Kimi / MiniMax / Z.AI GLM
  "deepseek-v4-pro": { inputPerM: 1.32, outputPerM: 3.96, cacheReadPerM: 0.044, cacheWritePerM: 1.32 },
  "deepseek-v4.1-flash": { inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.006, cacheWritePerM: 0.3 },
  "qwen4-max": { inputPerM: 1.5, outputPerM: 4.5, cacheReadPerM: 0.15, cacheWritePerM: 1.875 },
  "qwen4-35b-a3b": { inputPerM: 0.06, outputPerM: 0.36, cacheReadPerM: 0.006, cacheWritePerM: 0.075 },
  "qwen3.8-max": { inputPerM: 2, outputPerM: 6, cacheReadPerM: 0.17, cacheWritePerM: 2.5 },
  "qwen3.8-2.4t-a95b": { inputPerM: 2, outputPerM: 6, cacheReadPerM: 0.2, cacheWritePerM: 2.5 },
  "qwen3.8-27b": { inputPerM: 0.5, outputPerM: 3, cacheReadPerM: 0.05, cacheWritePerM: 0.625 },
  "qwen3.8-flash": { inputPerM: 0.15, outputPerM: 0.47, cacheReadPerM: 0.015, cacheWritePerM: 0.1875 },
  "qwen3.8-omni-flash": { inputPerM: 0.15, outputPerM: 0.47, cacheReadPerM: 0.016, cacheWritePerM: 0.15 },
  "qwen3.7-max": { inputPerM: 2.5, outputPerM: 7.5, cacheReadPerM: 0.25, cacheWritePerM: 3.125 },
  "qwen3.7-plus": { inputPerM: 0.4, outputPerM: 1.6, cacheReadPerM: 0.04, cacheWritePerM: 0.5 },
  "qwen3.7-flash": { inputPerM: 0.03, outputPerM: 0.13, cacheReadPerM: 0.003, cacheWritePerM: 0.0375 },
  "qwen3.6-plus": { inputPerM: 0.5, outputPerM: 3, cacheReadPerM: 0.05, cacheWritePerM: 0.625 },
  "qwen3.6-flash": { inputPerM: 0.25, outputPerM: 1.5, cacheReadPerM: 0.025, cacheWritePerM: 0.3125 },
  "qwen3.6-27b": { inputPerM: 0.6, outputPerM: 3.6, cacheReadPerM: 0.6, cacheWritePerM: 0.6 },
  "qwen3.6-35b-a3b": { inputPerM: 0.375, outputPerM: 2.25, cacheReadPerM: 0.375, cacheWritePerM: 0.375 },
  "kimi-k3.2-flash": { inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.006, cacheWritePerM: 0.3 },
  "kimi-k3.1-pro": { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.2, cacheWritePerM: 2 },
  "kimi-k3.1-pro-highspeed": { inputPerM: 4, outputPerM: 20, cacheReadPerM: 0.2, cacheWritePerM: 4 },
  "kimi-k3": { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3 },
  "kimi-k2.7-code": { inputPerM: 0.95, outputPerM: 4, cacheReadPerM: 0.19, cacheWritePerM: 0.95 },
  "kimi-k2.7-code-highspeed": { inputPerM: 1.9, outputPerM: 8, cacheReadPerM: 0.38, cacheWritePerM: 1.9 },
  "kimi-k2.6": { inputPerM: 0.95, outputPerM: 4, cacheReadPerM: 0.16, cacheWritePerM: 0.95 },
  "minimax-m4": { inputPerM: 0.8, outputPerM: 3.1, cacheReadPerM: 0.05, cacheWritePerM: 0.8 },
  "minimax-m4-highspeed": { inputPerM: 1.6, outputPerM: 6.2, cacheReadPerM: 0.1, cacheWritePerM: 1.6 },
  "minimax-m3": { inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.06, cacheWritePerM: 0.3 },
  "minimax-m3.1-flash": { inputPerM: 0.15, outputPerM: 0.6, cacheReadPerM: 0.015, cacheWritePerM: 0.15 },
  "minimax-m2.7": { inputPerM: 0.3, outputPerM: 1.2, cacheReadPerM: 0.06, cacheWritePerM: 0.375 },
  "minimax-m2.7-highspeed": { inputPerM: 0.6, outputPerM: 2.4, cacheReadPerM: 0.06, cacheWritePerM: 0.375 },
  "glm-5.4": { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26, cacheWritePerM: 1.4 },
  "glm-5.3": { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26, cacheWritePerM: 1.4 },
  "glm-5.3-flash": { inputPerM: 0.15, outputPerM: 0.5, cacheReadPerM: 0.03, cacheWritePerM: 0.15 },
  "glm-5.3-flashx": { inputPerM: 0.37, outputPerM: 1.25, cacheReadPerM: 0.075, cacheWritePerM: 0.37 },
  "glm-5.2": { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26, cacheWritePerM: 1.4 },
  "glm-5.1": { inputPerM: 1.4, outputPerM: 4.4, cacheReadPerM: 0.26, cacheWritePerM: 1.4 },
  "glm-5": { inputPerM: 1, outputPerM: 3.2, cacheReadPerM: 0.2, cacheWritePerM: 1 },
  "glm-4.7": { inputPerM: 0.6, outputPerM: 2.2, cacheReadPerM: 0.11, cacheWritePerM: 0.6 },
  "glm-4.7-flash": { inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0 },
  "glm-4.6": { inputPerM: 0.6, outputPerM: 2.2, cacheReadPerM: 0.11, cacheWritePerM: 0.6 },
  "glm-4.6v": { inputPerM: 0.3, outputPerM: 0.9, cacheReadPerM: 0.05, cacheWritePerM: 0.3 },
  "glm-4.5": { inputPerM: 0.6, outputPerM: 2.2, cacheReadPerM: 0.11, cacheWritePerM: 0.6 },
  "glm-4.5v": { inputPerM: 0.6, outputPerM: 1.8, cacheReadPerM: 0.11, cacheWritePerM: 0.6 },
  "glm-4.5-air": { inputPerM: 0.2, outputPerM: 1.1, cacheReadPerM: 0.03, cacheWritePerM: 0.2 },

  // Provider-qualified Cursor / Grok Build models (cursor.com/docs/models-and-pricing)
  "cursor/auto": { inputPerM: 1.25, outputPerM: 6, cacheReadPerM: 0.25, cacheWritePerM: 0 },
  "cursor/composer-2.5-fast": { inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.5, cacheWritePerM: 0 },
  "cursor/composer-2.5": { inputPerM: 0.5, outputPerM: 2.5, cacheReadPerM: 0.2, cacheWritePerM: 0 },
  "cursor/composer-2-fast": { inputPerM: 1.5, outputPerM: 7.5, cacheReadPerM: 0.35, cacheWritePerM: 0 },
  "cursor/composer-2": { inputPerM: 0.5, outputPerM: 2.5, cacheReadPerM: 0.2, cacheWritePerM: 0 },
  "cursor/composer-1.5": { inputPerM: 3.5, outputPerM: 17.5, cacheReadPerM: 0.35, cacheWritePerM: 0 },
  "cursor/composer-1": { inputPerM: 1.25, outputPerM: 10, cacheReadPerM: 0.125, cacheWritePerM: 0 },
  "cursor/grok-5-beta": { inputPerM: 1, outputPerM: 3, cacheReadPerM: 0.1, cacheWritePerM: 0 },
  "cursor/grok-4.7": { inputPerM: 2, outputPerM: 6, cacheReadPerM: 0.5, cacheWritePerM: 0 },
  "cursor/grok-4.7-fast": { inputPerM: 4, outputPerM: 12, cacheReadPerM: 1, cacheWritePerM: 0 },
  "cursor/grok-4.6": { inputPerM: 2, outputPerM: 6, cacheReadPerM: 0.5, cacheWritePerM: 0 },
  "cursor/grok-4.6-fast": { inputPerM: 4, outputPerM: 12, cacheReadPerM: 1, cacheWritePerM: 0 },
  "cursor/grok-4.5": { inputPerM: 2, outputPerM: 6, cacheReadPerM: 0.5, cacheWritePerM: 0 },
  "cursor/grok-4.5-fast": { inputPerM: 4, outputPerM: 18, cacheReadPerM: 1, cacheWritePerM: 0 },

  // Antigravity Vertex AI partner model
  "agy/gpt-oss-120b": { inputPerM: 0.09, outputPerM: 0.36, cacheReadPerM: 0.09, cacheWritePerM: 0.09 },
} as const satisfies Record<string, ModelPricing>;

type CanonicalModelId = keyof typeof MODEL_PRICING;

/**
 * Strictly 1-hop alias map: alternative codenames, preview IDs, and versioned
 * endpoints -> their single canonical key in `MODEL_PRICING`.
 */
export const MODEL_ALIASES: Readonly<Record<string, CanonicalModelId>> = {
  // Google Gemini preview & codename aliases
  "gemini-4-helium": "gemini-helium",
  "gemini-carbon": "gemini-4-carbon",
  "gemini-argon": "gemini-4-argon",
  "gemini-neon": "gemini-4-neon",
  "gemini-hydrogen": "gemini-4-hydrogen",
  "gemini-3.1-pro-preview": "gemini-3.1-pro",
  "gemini-3.1-pro-preview-customtools": "gemini-3.1-pro",
  "gemini-3.1-flash-lite-preview": "gemini-3.1-flash-lite",
  "gemini-3-flash-preview": "gemini-3-flash",

  // DeepSeek endpoint & version aliases (api-docs.deepseek.com/quick_start/pricing)
  "deepseek-flash": "deepseek-v4.1-flash",
  "deepseek-chat": "deepseek-v4.1-flash",
  "deepseek-reasoner": "deepseek-v4.1-flash",
  "deepseek-v4-flash": "deepseek-v4.1-flash",
  "deepseek-v4-flash-0731": "deepseek-v4.1-flash",
  "deepseek-v4-flash-vision-exp": "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1214": "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-1017": "deepseek-v4.1-flash",
  "deepseek-v4-pro-0813": "deepseek-v4-pro",

  // OpenAI & xAI Grok aliases
  "gpt-5.6": "gpt-5.6-sol",
  "grok-4.20-multi-agent": "grok-4.20",
  "grok-4.20-multi-agent-0309": "grok-4.20",
  "grok-4.20-0309-reasoning": "grok-4.20",
  "grok-4.20-0309-non-reasoning": "grok-4.20",

  // Moonshot Kimi short aliases
  "k3": "kimi-k3",
  "k3.1-pro": "kimi-k3.1-pro",
  "k3.1-pro-highspeed": "kimi-k3.1-pro-highspeed",
  "k3.2-flash": "kimi-k3.2-flash",
  "kimi-k2-6": "kimi-k2.6",

  // Alibaba Qwen & Z.AI GLM snapshot / edition aliases
  "qwen3.8-max-0902": "qwen3.8-max",
  "qwen3.7-max-preview": "qwen3.7-max",
  "glm-5.3-flashx-legal": "glm-5.3-flashx",

  // Provider-qualified Cursor / Grok Build aliases
  "cursor/grok-4.7-build-fast": "cursor/grok-4.7-fast",
};

const UNPRICEABLE_MODELS: ReadonlySet<string> = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
  "mythos",
  "default",
  "unknown",
]);

const BEDROCK_VENDOR_RE =
  /^(?:[a-z][a-z0-9_-]*[/:])*(?:(?:us|eu|apac|global|au|ca|in|jp)\.)?(?:anthropic|openai|xai|zai|moonshotai|deepseek|qwen|minimax|google)\.([^/]+)$/;
const BEDROCK_VERSION_RE = /-v\d+(?::\d+)?$/;
const DATE_OR_LATEST_RE = /(?:-20\d{6}|-20\d{2}-\d{2}-\d{2}|-latest)$/;
const EFFORT_SUFFIX_RE = /-(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/;
const OPENCODE_VARIANT_SUFFIX_RE = /#(?:none|minimal|low|medium|high|xhigh|max|ultra|persistent|thinking)$/;
const COLON_VARIANT_SUFFIX_RE = /:(?:thinking|free|exacto|extended|nitro|floor|online|beta)$/;
const CLAUDE_THINKING_SUFFIX_RE = /-thinking$/;
const CLAUDE_FAMILY_FIRST_RE = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d+))?$/;
const CLAUDE_VERSION_FIRST_RE = /^claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku|fable|mythos)$/;

function normalizeBackendNamespace(backendId: string | null | undefined): string | null {
  if (!backendId) return null;
  const normalized = backendId.trim().toLowerCase();
  if (normalized === "cursor-sdk" || normalized === "cursor" || normalized === "grok") return "cursor";
  if (normalized === "agy" || normalized === "antigravity") return "agy";
  return normalized || null;
}

function findTrailingContextTagStart(value: string): number {
  if (!value.endsWith("]")) return -1;
  let open = -1;
  for (let i = value.length - 2; i >= 0; i -= 1) {
    const ch = value[i];
    if (ch === "]") break;
    if (ch === "[") open = i;
  }
  return open !== -1 && open < value.length - 2 ? open : -1;
}

function stripSingleContextTag(value: string): string | null {
  const tagStart = findTrailingContextTagStart(value);
  if (tagStart === -1) return value;
  const stripped = value.slice(0, tagStart);
  // Reject double-tagged ids (e.g. `claude-sonnet-4-6[1m][2m]`) rather than guessing.
  if (findTrailingContextTagStart(stripped) !== -1) return null;
  const tag = value.slice(tagStart + 1, -1);
  const isFast = tag.split(",").some((part) => part.trim() === "fast=true");
  return isFast && !stripped.endsWith("-fast") ? `${stripped}-fast` : stripped;
}

function stripRoutingPrefix(value: string): string {
  const slash = value.lastIndexOf("/");
  const afterSlash = slash === -1 ? value : value.slice(slash + 1);
  const withoutVariant = afterSlash.replace(COLON_VARIANT_SUFFIX_RE, "");
  if (slash !== -1) return withoutVariant;
  const colon = withoutVariant.lastIndexOf(":");
  return colon === -1 ? withoutVariant : withoutVariant.slice(colon + 1);
}

function stripEffortSuffix(value: string): string {
  if (value.startsWith("claude-") && CLAUDE_THINKING_SUFFIX_RE.test(value)) {
    return value.replace(CLAUDE_THINKING_SUFFIX_RE, "");
  }
  return value.replace(EFFORT_SUFFIX_RE, "");
}

function normalizeClaudeId(form: string): string | null {
  const familyFirst = CLAUDE_FAMILY_FIRST_RE.exec(form);
  if (familyFirst) {
    return `claude-${familyFirst[1]}-${familyFirst[2]}${familyFirst[3] ? `-${familyFirst[3]}` : ""}`;
  }
  const versionFirst = CLAUDE_VERSION_FIRST_RE.exec(form);
  if (versionFirst) {
    return `claude-${versionFirst[3]}-${versionFirst[1]}${versionFirst[2] ? `-${versionFirst[2]}` : ""}`;
  }
  return null;
}

function normalizeCanonicalModel(raw: string, namespace: string | null): string[] {
  const withoutHashVariant = raw.replace(OPENCODE_VARIANT_SUFFIX_RE, "");
  const bedrock = BEDROCK_VENDOR_RE.exec(withoutHashVariant);
  const base = bedrock?.[1] ? bedrock[1].replace(BEDROCK_VERSION_RE, "") : stripRoutingPrefix(withoutHashVariant);
  if (!base || UNPRICEABLE_MODELS.has(base)) return [];

  const forms: string[] = [];
  const addForm = (id: string) => {
    if (id && !UNPRICEABLE_MODELS.has(id) && !forms.includes(id)) forms.push(id);
  };

  addForm(base);
  const withoutDate = base.replace(DATE_OR_LATEST_RE, "");
  addForm(withoutDate);

  // Strip reasoning-effort / thinking suffixes across all agents (does not alter token list price).
  const withoutEffort = stripEffortSuffix(withoutDate);
  addForm(withoutEffort);
  addForm(withoutEffort.replace(DATE_OR_LATEST_RE, ""));

  // Claude dot/dash & version-first normalization (`claude-4.6-sonnet` / `claude-sonnet-5.5` -> `claude-sonnet-5-5`).
  for (const form of [...forms]) {
    const normalized = normalizeClaudeId(form);
    if (normalized) addForm(normalized);
  }

  // Provider-qualified overrides win over canonical entries when present (e.g. `cursor/*`, `agy/gpt-oss-120b`).
  return namespace ? [...forms.map((form) => `${namespace}/${form}`), ...forms] : forms;
}

function lookupPricing(candidate: string): ModelPricing | null {
  if (Object.hasOwn(MODEL_PRICING, candidate)) {
    return MODEL_PRICING[candidate as CanonicalModelId];
  }
  if (Object.hasOwn(MODEL_ALIASES, candidate)) {
    const canonical = MODEL_ALIASES[candidate];
    return canonical ? MODEL_PRICING[canonical] : null;
  }
  return null;
}

export function resolveModelPricing(
  model: string | null | undefined,
  backendId?: string | null,
): ModelPricing | null {
  if (!model) return null;
  const trimmed = model.trim().toLowerCase();
  if (!trimmed || UNPRICEABLE_MODELS.has(trimmed)) return null;

  const withoutTag = stripSingleContextTag(trimmed);
  if (withoutTag === null) return null;

  const namespace = normalizeBackendNamespace(backendId);
  for (const candidate of normalizeCanonicalModel(withoutTag, namespace)) {
    const found = lookupPricing(candidate);
    if (found) return found;
  }
  return null;
}

export function estimateBreakdownCostUsd(
  entry: Pick<DailyUsageBreakdownEntry, "backendId" | "model" | "metrics">,
): EstimatedBreakdownCost | null {
  const pricing = resolveModelPricing(entry.model, entry.backendId);
  if (!pricing) return null;

  const input = entry.metrics.input ?? 0;
  const output = entry.metrics.output ?? 0;
  const totalCache = entry.metrics.cache ?? 0;
  const hasExplicitRead = entry.metrics.cacheRead !== undefined && entry.metrics.cacheRead !== null;
  const hasExplicitWrite = entry.metrics.cacheWrite !== undefined && entry.metrics.cacheWrite !== null;

  let cacheRead = 0;
  let cacheWrite = 0;
  let cacheSplitKnown = true;

  if (hasExplicitRead || hasExplicitWrite) {
    cacheRead = entry.metrics.cacheRead ?? 0;
    cacheWrite = entry.metrics.cacheWrite ?? 0;
  } else if (totalCache > 0) {
    // Legacy breakdown without read/write split: use cacheRead rate as a conservative
    // lower bound unless read and write share the same rate or write is unbilled.
    cacheRead = totalCache;
    cacheWrite = 0;
    cacheSplitKnown = pricing.cacheReadPerM === pricing.cacheWritePerM || pricing.cacheWritePerM === 0;
  }

  const usd = (
    input * pricing.inputPerM
    + output * pricing.outputPerM
    + cacheRead * pricing.cacheReadPerM
    + cacheWrite * pricing.cacheWritePerM
  ) / 1_000_000;

  return { usd, pricing, cacheSplitKnown };
}

export function formatEstimatedUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  if (usd >= 100) return `$${Math.round(usd).toLocaleString("en-US")}`;
  return `$${usd.toFixed(2)}`;
}
