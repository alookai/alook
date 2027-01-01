import { clampScore, decodeHashConfig, encodeHashConfig, gradeFromScore, type AuditCheck, type AuditGrade } from "./tool-shared"
import { buildToolEmbedCode, toolUrl } from "./tools-catalog"

type ContextModelId = "claude-200k" | "claude-1m" | "claude-haiku" | "codex-200k" | "codex-400k" | "gemini-1m"
export type IgnoreStackId = "node" | "python" | "rust" | "go" | "secrets" | "logs"
export type ContextWaterfallSegmentId = "system" | "instructions" | "mcp" | "workspace"
export type ContextModelSpec = { id: ContextModelId; label: string; shortLabel: string; provider: "Anthropic" | "OpenAI" | "Google"; windowTokens: number; systemBaseline: number; compactPct: number; proseCharsPerTok: number; codeCharsPerTok: number; jsonCharsPerTok: number; inputUsdPer1M: number }
export type ContextCalcConfig = { modelId: ContextModelId; claudeMdText: string; mcpTools: number; loadedSkills: number; workspaceText: string; cacheTurns: number; longPauses: number; ignoreStacks: IgnoreStackId[] }

const CONTEXT_CALCULATOR_SLUG = "claude-context-window-calculator"
export const CONTEXT_CALCULATOR_URL = toolUrl(CONTEXT_CALCULATOR_SLUG)
const MCP_TOKENS_PER_TOOL = 620
const SKILL_TOKENS_PER_FILE = 180
const AVG_TOKENS_PER_TURN = 3_500

export const CONTEXT_MODELS: readonly ContextModelSpec[] = [
  { id: "claude-200k", label: "Claude Sonnet / Opus (200K)", shortLabel: "Claude 200K", provider: "Anthropic", windowTokens: 200_000, systemBaseline: 3_400, compactPct: 80, proseCharsPerTok: 4.1, codeCharsPerTok: 3.3, jsonCharsPerTok: 2.9, inputUsdPer1M: 3 },
  { id: "claude-1m", label: "Claude Opus / Sonnet (1M extended)", shortLabel: "Claude 1M", provider: "Anthropic", windowTokens: 1_000_000, systemBaseline: 3_400, compactPct: 80, proseCharsPerTok: 4.1, codeCharsPerTok: 3.3, jsonCharsPerTok: 2.9, inputUsdPer1M: 15 },
  { id: "claude-haiku", label: "Claude Haiku (200K)", shortLabel: "Haiku 200K", provider: "Anthropic", windowTokens: 200_000, systemBaseline: 3_200, compactPct: 80, proseCharsPerTok: 4.1, codeCharsPerTok: 3.3, jsonCharsPerTok: 2.9, inputUsdPer1M: 1 },
  { id: "codex-200k", label: "OpenAI Codex / GPT (200K)", shortLabel: "Codex 200K", provider: "OpenAI", windowTokens: 200_000, systemBaseline: 2_800, compactPct: 85, proseCharsPerTok: 4.3, codeCharsPerTok: 3.7, jsonCharsPerTok: 3.3, inputUsdPer1M: 2.5 },
  { id: "codex-400k", label: "OpenAI Codex / GPT (400K)", shortLabel: "Codex 400K", provider: "OpenAI", windowTokens: 400_000, systemBaseline: 2_800, compactPct: 85, proseCharsPerTok: 4.3, codeCharsPerTok: 3.7, jsonCharsPerTok: 3.3, inputUsdPer1M: 2.5 },
  { id: "gemini-1m", label: "Gemini (1M)", shortLabel: "Gemini 1M", provider: "Google", windowTokens: 1_000_000, systemBaseline: 2_600, compactPct: 85, proseCharsPerTok: 4.2, codeCharsPerTok: 3.8, jsonCharsPerTok: 3.4, inputUsdPer1M: 1.25 },
]

const SAMPLE_CLAUDE_MD = `# CLAUDE.md — Monorepo Rules\n- Package manager: pnpm 9 (never npm install)\n- Web checks: pnpm --filter @app/web test && pnpm --filter @app/web typecheck\n- Always reuse @/components/ui/* primitives and keep zero custom CSS\n- Never edit .env, production migrations, or billing config without explicit approval\n- Work inside a dedicated git worktree; never stash or reset teammate edits`
const SAMPLE_PR_DIFF = `diff --git a/src/web/src/lib/auth/session.ts b/src/web/src/lib/auth/session.ts\n+export async function verifyWorkspaceSession(db: D1Database, workspaceId: string, token: string) {\n+  const row = await db.select().from(sessions).where(and(eq(sessions.workspaceId, workspaceId), eq(sessions.tokenHash, sha256(token)))).get()\n+  if (!row || row.expiresAt < new Date().toISOString()) return null\n+  return { userId: row.userId, workspaceId: row.workspaceId, role: row.role }\n+}\n\nTask: Review this diff for tenant isolation, edge cases on clock skew, and add targeted Vitest unit tests without widening query scans.`
const SAMPLE_LOCKFILE_BLOAT = `${SAMPLE_PR_DIFF}\n\n# Pasted package-lock.json excerpt\n{"name":"monorepo","lockfileVersion":3,"packages":{"node_modules/react":{"version":"19.0.0","integrity":"sha512-abcdef0123456789"}}}\n${"  at handleRequest (/repo/node_modules/next/dist/server/base-server.js:412:18)\n".repeat(45)}`

export const CONTEXT_PRESETS: ReadonlyArray<{ id: string; label: string; description: string; config: ContextCalcConfig }> = [
  { id: "monorepo-30-mcp", label: "Large Monorepo + 30 MCP tools + PR Diff", description: "Realistic Claude Code session with CLAUDE.md, 30 MCP tools (~18.6K tok), and a PR diff.", config: { modelId: "claude-200k", claudeMdText: SAMPLE_CLAUDE_MD, mcpTools: 30, loadedSkills: 6, workspaceText: SAMPLE_PR_DIFF, cacheTurns: 12, longPauses: 2, ignoreStacks: ["node", "secrets", "logs"] } },
  { id: "lean-repo", label: "Lean Repo (5 MCP tools)", description: "Trim baseline keeping pre-turn overhead under 4% of a 200K context window.", config: { modelId: "claude-200k", claudeMdText: SAMPLE_CLAUDE_MD, mcpTools: 5, loadedSkills: 2, workspaceText: SAMPLE_PR_DIFF, cacheTurns: 8, longPauses: 0, ignoreStacks: ["node", "secrets"] } },
  { id: "heavy-bloat-compact", label: "Compaction Risk (220 MCP tools + Lockfile)", description: "Crosses the 80% auto-compaction line with noisy logs, large CLAUDE.md, and lockfile paste.", config: { modelId: "claude-200k", claudeMdText: `${SAMPLE_CLAUDE_MD}\n${"- Legacy architecture note, historical sprint checklist item, and duplicated style manual guidance.\n".repeat(420)}`, mcpTools: 220, loadedSkills: 30, workspaceText: SAMPLE_LOCKFILE_BLOAT.repeat(10), cacheTurns: 20, longPauses: 3, ignoreStacks: ["node", "python", "secrets", "logs"] } },
  { id: "codex-compare", label: "Codex 200K Comparison", description: "Same monorepo inputs measured with OpenAI Codex / GPT tokenization ratios.", config: { modelId: "codex-200k", claudeMdText: SAMPLE_CLAUDE_MD, mcpTools: 20, loadedSkills: 4, workspaceText: SAMPLE_PR_DIFF, cacheTurns: 10, longPauses: 1, ignoreStacks: ["node", "rust", "secrets"] } },
]
export const DEFAULT_CONTEXT_CONFIG: ContextCalcConfig = CONTEXT_PRESETS[0].config

export const IGNORE_STACKS: ReadonlyArray<{ id: IgnoreStackId; label: string; lines: readonly string[] }> = [
  { id: "node", label: "Node / Next.js", lines: ["node_modules/", ".next/", "dist/", "build/", "coverage/", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"] },
  { id: "python", label: "Python", lines: ["__pycache__/", ".venv/", "venv/", "*.pyc", ".pytest_cache/", "poetry.lock", "uv.lock"] },
  { id: "rust", label: "Rust", lines: ["target/", "Cargo.lock"] },
  { id: "go", label: "Go", lines: ["vendor/", "bin/", "*.test"] },
  { id: "secrets", label: "Secrets (.env & keys)", lines: [".env", ".env.*", "!.env.example", "*.pem", "*.key", "*.p12", "secrets/"] },
  { id: "logs", label: "Logs & Media", lines: ["*.log", "*.min.js", "*.map", "*.sqlite", "*.db", "*.png", "*.jpg", "*.mp4", "*.zip"] },
]

export const getContextModel = (id: string): ContextModelSpec => CONTEXT_MODELS.find((m) => m.id === id) ?? CONTEXT_MODELS[0]
export const formatTokens = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 10_000 ? `${(n / 1_000).toFixed(1)}K` : n.toLocaleString())

export function estimateCodeAwareTokens(text: string, model: ContextModelSpec) {
  const chars = text.length
  if (chars === 0) return { tokens: 0, chars: 0, words: 0, lines: 0 }
  const words = text.trim() ? text.trim().split(/\s+/).length : 0, lines = text.split("\n")
  let tokenSum = 0
  for (const line of lines) {
    const len = line.length + 1, t = line.trim()
    const isJson = /^[\[\]{}]/.test(t) || /"[^"]+"\s*:/.test(t)
    const isCode = !isJson && ((line.match(/[{}()[\];=<>|&/*+]/g) ?? []).length >= 3 || /^(import|export|const|let|function|class|def|fn|pub|return|diff --git|\+|-)\b/.test(t))
    tokenSum += len / (isJson ? model.jsonCharsPerTok : isCode ? model.codeCharsPerTok : model.proseCharsPerTok)
  }
  return { tokens: Math.max(1, Math.round(tokenSum)), chars, words, lines: lines.length }
}

export function calculateContextWaterfall(config: ContextCalcConfig) {
  const model = getContextModel(config.modelId)
  const claudeStats = estimateCodeAwareTokens(config.claudeMdText, model)
  const workStats = estimateCodeAwareTokens(config.workspaceText, model)
  const mcpTokens = Math.max(0, config.mcpTools) * MCP_TOKENS_PER_TOOL
  const skillTokens = Math.max(0, config.loadedSkills) * SKILL_TOKENS_PER_FILE
  const instructionAndSkills = claudeStats.tokens + skillTokens
  const fixedOverhead = model.systemBaseline + instructionAndSkills + mcpTokens
  const totalUsed = fixedOverhead + workStats.tokens
  const usedPct = Math.round((totalUsed / model.windowTokens) * 1000) / 10
  const overheadPct = Math.round((fixedOverhead / model.windowTokens) * 1000) / 10
  const compactThreshold = Math.round(model.windowTokens * (model.compactPct / 100))
  const tokensUntilCompact = Math.max(0, compactThreshold - totalUsed)
  const isCompactionZone = usedPct >= model.compactPct
  const pct = (n: number) => Math.min(100, Math.round((n / model.windowTokens) * 1000) / 10)
  return {
    model, claudeStats, workStats, systemBaseline: model.systemBaseline, instructionTokens: claudeStats.tokens, skillTokens, instructionAndSkills, mcpTokens, workspaceTokens: workStats.tokens, fixedOverhead, totalUsed, usedPct, overheadPct, compactThreshold, tokensUntilCompact, isCompactionZone, remainingTurns: Math.floor(tokensUntilCompact / AVG_TOKENS_PER_TURN),
    segments: [
      {
        id: "system" as ContextWaterfallSegmentId,
        tokens: model.systemBaseline,
        pct: pct(model.systemBaseline),
        barClass: "bg-foreground/35",
      },
      {
        id: "instructions" as ContextWaterfallSegmentId,
        tokens: instructionAndSkills,
        pct: pct(instructionAndSkills),
        barClass: "bg-primary/55",
      },
      {
        id: "mcp" as ContextWaterfallSegmentId,
        tokens: mcpTokens,
        pct: pct(mcpTokens),
        barClass: "bg-warning",
      },
      {
        id: "workspace" as ContextWaterfallSegmentId,
        tokens: workStats.tokens,
        pct: pct(workStats.tokens),
        barClass: "bg-primary",
      },
    ],
  }
}

export function calculatePromptCaching(prefixTokens: number, turns: number, longPauses: number, inputUsdPer1M: number) {
  const safePrefix = Math.max(0, prefixTokens), safeTurns = Math.max(1, Math.min(40, Math.round(turns))), safePauses = Math.max(0, Math.min(safeTurns - 1, Math.round(longPauses)))
  const uncachedTokens = safePrefix * safeTurns, writes5m = 1 + safePauses, reads5m = Math.max(0, safeTurns - writes5m)
  const tokens5m = Math.round(safePrefix * (writes5m * 1.25 + reads5m * 0.1))
  const tokens1h = Math.round(safePrefix * (2.0 + Math.max(0, safeTurns - 1) * 0.1))
  const pack = (toks: number, breakEvenTurn: number, writes: number) => ({ tokens: toks, usd: (toks / 1_000_000) * inputUsdPer1M, savingsPct: uncachedTokens > 0 ? Math.round(((uncachedTokens - toks) / uncachedTokens) * 100) : 0, breakEvenTurn, writes })
  const winner: "none" | "5m" | "1h" = tokens1h < tokens5m && tokens1h < uncachedTokens ? "1h" : tokens5m < uncachedTokens ? "5m" : "none"
  return { prefixTokens: safePrefix, turns: safeTurns, longPauses: safePauses, uncached: pack(uncachedTokens, 1, safeTurns), ttl5m: pack(tokens5m, 2, writes5m), ttl1h: pack(tokens1h, 3, 1), winner }
}

export function auditContextBloat(config: ContextCalcConfig, wf: ReturnType<typeof calculateContextWaterfall>): { score: number; grade: AuditGrade; summary: string; checks: AuditCheck[] } {
  let score = 100
  const checks: AuditCheck[] = []
  if (wf.isCompactionZone) { score -= 35; checks.push({ id: "compact-zone", status: "error", title: `Context at ${wf.usedPct}% (compaction zone)`, detail: `Usage crossed the ${wf.model.compactPct}% auto-compaction line (${formatTokens(wf.compactThreshold)} tokens), risking detail loss.`, fix: "Run /compact early, disable unused MCP servers, or split work across dedicated agents." }) }
  else checks.push({ id: "headroom-ok", status: "pass", title: `${formatTokens(wf.tokensUntilCompact)} tokens before compaction`, detail: `Current load (${wf.usedPct}%) stays under the ${wf.model.compactPct}% threshold with ~${wf.remainingTurns} turns of headroom.` })

  if (wf.instructionTokens > 4_000) { score -= 22; checks.push({ id: "claude-md-bloat", status: "warning", title: `CLAUDE.md exceeds 4,000 tokens (${formatTokens(wf.instructionTokens)})`, detail: "Every token in CLAUDE.md rides along on every turn and crowds out source code.", fix: "Trim root rules to 40–120 lines and move specialized playbooks into on-demand SKILL.md files." }) }
  else checks.push({ id: "claude-md-lean", status: "pass", title: `Lean CLAUDE.md (${formatTokens(wf.instructionTokens)} tokens)`, detail: "Root repo rules stay within the recommended 4,000-token ceiling." })

  const mcpPct = (wf.mcpTokens / wf.model.windowTokens) * 100
  if (mcpPct > 15) { score -= 25; checks.push({ id: "mcp-tax", status: "error", title: `MCP tool schemas eat ${mcpPct.toFixed(1)}% of window`, detail: `${config.mcpTools} attached MCP tools consume ~${formatTokens(wf.mcpTokens)} tokens before turn 1.`, fix: "Keep only active project MCP servers enabled per repo." }) }
  else if (mcpPct > 7) { score -= 10; checks.push({ id: "mcp-moderate", status: "warning", title: `Moderate MCP schema tax (${formatTokens(wf.mcpTokens)} tokens)`, detail: `${config.mcpTools} MCP tools use ${mcpPct.toFixed(1)}% of your window at startup.`, fix: "Trim idle MCP integrations to preserve multi-turn headroom." }) }
  else checks.push({ id: "mcp-clean", status: "pass", title: `Low MCP overhead (${formatTokens(wf.mcpTokens)} tokens)`, detail: `${config.mcpTools} MCP tools keep pre-turn overhead tight.` })

  if (/lockfileVersion|"integrity":\s*"sha512|at\s+\S+\s+\([^)]+:\d+:\d+\)/i.test(config.workspaceText)) { score -= 18; checks.push({ id: "lockfile-or-logs", status: "warning", title: "Lockfile or repetitive stack trace detected", detail: "Pasting lockfiles, minified bundles, or repeated traces burns low-signal tokens.", fix: "Add lockfiles and logs to .claudeignore and paste only the failing 20 lines." }) }
  const finalScore = clampScore(score)
  const summary = finalScore >= 80 ? "Healthy context budget with solid multi-turn headroom." : finalScore >= 55 ? "Moderate pre-turn tax — trim MCP tools or CLAUDE.md before long tasks." : "High context bloat — expect early auto-compaction and recall drift."
  return { score: finalScore, grade: gradeFromScore(finalScore), summary, checks }
}

export const generateClaudeIgnore = (stacks: readonly IgnoreStackId[]): string =>
  ["# Generated locally by Alook Context Window Calculator", "# Exclude high-token, low-signal files from coding agent context", "", ...IGNORE_STACKS.filter((s) => stacks.includes(s.id)).flatMap((s) => [`# ${s.label}`, ...s.lines, ""])].join("\n")

export const buildContextReportMarkdown = (config: ContextCalcConfig, wf: ReturnType<typeof calculateContextWaterfall>, cache: ReturnType<typeof calculatePromptCaching>): string =>
  [`# Context Window Audit — ${wf.model.label}`, "", `- **Estimated total used**: ${formatTokens(wf.totalUsed)} / ${formatTokens(wf.model.windowTokens)} (${wf.usedPct}%)`, `- **Pre-turn fixed overhead**: ${formatTokens(wf.fixedOverhead)} (${wf.overheadPct}% — System ${formatTokens(wf.systemBaseline)}, CLAUDE.md & ${config.loadedSkills} skills ${formatTokens(wf.instructionAndSkills)}, ${config.mcpTools} MCP tools ${formatTokens(wf.mcpTokens)})`, `- **Workspace prompt & code**: ${formatTokens(wf.workspaceTokens)} (${wf.workStats.chars.toLocaleString()} chars · ${wf.workStats.words.toLocaleString()} words)`, `- **Auto-compaction headroom (${wf.model.compactPct}%)**: ${wf.isCompactionZone ? "In compaction zone" : `${formatTokens(wf.tokensUntilCompact)} tokens (~${wf.remainingTurns} turns)`}`, `- **Prompt caching (${cache.turns} turns, ${cache.longPauses} pauses >5m)**: No cache $${cache.uncached.usd.toFixed(3)} · 5-min TTL $${cache.ttl5m.usd.toFixed(3)} (${cache.ttl5m.savingsPct}% saved) · 1-hour TTL $${cache.ttl1h.usd.toFixed(3)} (${cache.ttl1h.savingsPct}% saved)`, ""].join("\n")

export const encodeContextConfigToHash = (c: ContextCalcConfig): string => encodeHashConfig({ m: c.modelId, t: c.mcpTools, s: c.loadedSkills, ct: c.cacheTurns, lp: c.longPauses, ig: c.ignoreStacks })

export function decodeContextConfigFromHash(hash: string): ContextCalcConfig | null {
  const raw = decodeHashConfig(hash)
  if (!raw) return null
  const num = (v: unknown, min: number, max: number, fb: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fb)
  const ignoreStacks = Array.isArray(raw.ig) ? raw.ig.filter((x): x is IgnoreStackId => IGNORE_STACKS.some((s) => s.id === x)) : DEFAULT_CONTEXT_CONFIG.ignoreStacks
  return { ...DEFAULT_CONTEXT_CONFIG, modelId: CONTEXT_MODELS.some((m) => m.id === raw.m) ? (raw.m as ContextModelId) : DEFAULT_CONTEXT_CONFIG.modelId, mcpTools: num(raw.t, 0, 250, DEFAULT_CONTEXT_CONFIG.mcpTools), loadedSkills: num(raw.s, 0, 60, DEFAULT_CONTEXT_CONFIG.loadedSkills), cacheTurns: num(raw.ct, 1, 40, DEFAULT_CONTEXT_CONFIG.cacheTurns), longPauses: num(raw.lp, 0, 10, DEFAULT_CONTEXT_CONFIG.longPauses), ignoreStacks: ignoreStacks.length > 0 ? ignoreStacks : DEFAULT_CONTEXT_CONFIG.ignoreStacks }
}

export const buildContextCalculatorEmbedCode = () => buildToolEmbedCode(CONTEXT_CALCULATOR_SLUG, "Claude Code Context Window & Token Calculator by Alook", "Alook Context Window Calculator", 820)
