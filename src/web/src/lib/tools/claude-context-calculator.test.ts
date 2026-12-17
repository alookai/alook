import { describe, expect, it } from "vitest"
import {
  CONTEXT_PRESETS,
  DEFAULT_CONTEXT_CONFIG,
  auditContextBloat,
  buildContextCalculatorEmbedCode,
  buildContextReportMarkdown,
  calculateContextWaterfall,
  calculatePromptCaching,
  decodeContextConfigFromHash,
  encodeContextConfigToHash,
  estimateCodeAwareTokens,
  generateClaudeIgnore,
  getContextModel,
} from "./claude-context-calculator"

describe("claude-context-calculator", () => {
  it("differentiates token counts across Claude, Codex, and Gemini on code and JSON", () => {
    const sample = `export async function run(id: string) {\n  const payload = {"workspaceId": id, "flags": ["a", "b", "c"]}\n  return JSON.stringify(payload)\n}`
    const claude = estimateCodeAwareTokens(sample, getContextModel("claude-200k")).tokens
    const codex = estimateCodeAwareTokens(sample, getContextModel("codex-200k")).tokens
    const gemini = estimateCodeAwareTokens(sample, getContextModel("gemini-1m")).tokens
    expect(claude).toBeGreaterThan(codex)
    expect(codex).toBeGreaterThanOrEqual(gemini)
  })

  it("computes MCP/CLAUDE.md waterfall overhead and flags >=80% auto-compaction zone", () => {
    const healthy = calculateContextWaterfall(DEFAULT_CONTEXT_CONFIG)
    expect(healthy.isCompactionZone).toBe(false)
    expect(healthy.mcpTokens).toBe(30 * 620)
    expect(healthy.totalUsed).toBe(healthy.fixedOverhead + healthy.workspaceTokens)

    const compactionPreset = CONTEXT_PRESETS.find((p) => p.id === "heavy-bloat-compact")!
    const overloaded = calculateContextWaterfall(compactionPreset.config)
    expect(overloaded.usedPct).toBeGreaterThanOrEqual(80)
    expect(overloaded.isCompactionZone).toBe(true)
    expect(overloaded.remainingTurns).toBe(0)

    const audit = auditContextBloat(compactionPreset.config, overloaded)
    const ids = audit.checks.map((c) => c.id)
    expect(ids).toEqual(expect.arrayContaining(["compact-zone", "claude-md-bloat", "mcp-tax", "lockfile-or-logs"]))
    expect(audit.grade).toBe("F")
  })

  it("calculates 5-min vs 1-hour prompt caching break-even and pause crossover", () => {
    const turn1 = calculatePromptCaching(20_000, 1, 0, 3)
    expect(turn1.winner).toBe("none")

    const steadyLoop = calculatePromptCaching(20_000, 10, 0, 3)
    expect(steadyLoop.winner).toBe("5m")
    expect(steadyLoop.ttl5m.breakEvenTurn).toBe(2)
    expect(steadyLoop.ttl5m.savingsPct).toBeGreaterThan(70)

    const pausedLoop = calculatePromptCaching(20_000, 10, 3, 3)
    expect(pausedLoop.winner).toBe("1h")
    expect(pausedLoop.ttl1h.breakEvenTurn).toBe(3)
    expect(pausedLoop.ttl1h.usd).toBeLessThan(pausedLoop.ttl5m.usd)
  })

  it("generates stack-scoped .claudeignore, Markdown reports, hash round-trips, and embed snippets", () => {
    const ignore = generateClaudeIgnore(["node", "secrets"])
    expect(ignore).toContain("node_modules/")
    expect(ignore).toContain("pnpm-lock.yaml")
    expect(ignore).toContain(".env.*")
    expect(ignore).not.toContain("Cargo.lock")

    const wf = calculateContextWaterfall(DEFAULT_CONTEXT_CONFIG)
    const cache = calculatePromptCaching(wf.totalUsed, 12, 2, wf.model.inputUsdPer1M)
    const md = buildContextReportMarkdown(DEFAULT_CONTEXT_CONFIG, wf, cache)
    expect(md).toContain("# Context Window Audit")
    expect(md).toContain("5-min TTL")
    expect(md).toContain("1-hour TTL")

    const custom = { ...DEFAULT_CONTEXT_CONFIG, modelId: "codex-400k" as const, mcpTools: 45, loadedSkills: 9, cacheTurns: 18, longPauses: 4 }
    const decoded = decodeContextConfigFromHash(encodeContextConfigToHash(custom))
    expect(decoded).toMatchObject({ modelId: "codex-400k", mcpTools: 45, loadedSkills: 9, cacheTurns: 18, longPauses: 4 })

    const embed = buildContextCalculatorEmbedCode()
    expect(embed).toContain('src="https://alook.ai/tools/claude-context-window-calculator?embed=1"')
    expect(embed).toContain('allow="clipboard-write"')
  })
})
