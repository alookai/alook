export type ToolCatalogEntry = {
  readonly slug: string
  readonly href: string
  readonly url: string
  readonly name: string
  readonly shortName: string
  readonly category: string
  readonly summary: string
  readonly hubSummary: string
  readonly features: readonly string[]
}

export const TOOLS_HUB_URL = "https://alook.ai/tools"
export const toolUrl = (slug: string) => `${TOOLS_HUB_URL}/${slug}`

const RAW_TOOLS = [
  { slug: "agents-md-generator", name: "AGENTS.md & CLAUDE.md Generator", shortName: "AGENTS.md Generator", category: "Repo instructions", summary: "Generate clean instruction files from 8 stack presets, export multi-tool bundles, or audit an existing file locally in seconds.", hubSummary: "Generate repo instructions from stack presets, export multi-tool bundles, or audit existing files.", features: ["8 stack presets", "Multi-tool bundle", "Local readiness auditor"] },
  { slug: "agent-rules-converter", name: "Agent Rules Converter & Linter", shortName: "Rules Converter", category: "Rules migration", summary: "Convert and validate CLAUDE.md, AGENTS.md, .cursorrules, Cursor .mdc, and Copilot rules locally. Export an @AGENTS.md single-source bundle with zero login.", hubSummary: "Convert CLAUDE.md, AGENTS.md, .cursorrules, and .mdc files locally or export an @AGENTS.md kit.", features: ["6 rule formats", "@AGENTS.md 3-file kit", "6-check linter & Auto-Fix"] },
  { slug: "claude-code-session-viewer", name: "Claude Code & Codex Session Viewer & Redactor", shortName: "Session Viewer", category: "Transcript inspection", summary: "Inspect Claude Code and Codex JSONL session logs, auto-redact API keys, emails, and local paths, and export PR-ready Markdown or HTML.", hubSummary: "Inspect JSONL transcripts, scrub secrets and local paths, and export clean PR handoffs.", features: ["Claude Code & Codex JSONL", "Secret & PII redactor", "Markdown & HTML export"] },
  { slug: "mcp-config-converter", name: "MCP Config Converter & Validator", shortName: "MCP Converter", category: "MCP configuration", summary: "Convert MCP configs across Claude Code, Codex TOML, Cursor, OpenCode, and VS Code, add 12 presets, and sanitize hardcoded secrets locally.", hubSummary: "Convert MCP configs across five coding clients and sanitize hardcoded secrets locally.", features: ["5 formats + claude mcp add", "12 MCP server presets", "Secret & Windows npx audit"] },
  { slug: "skill-md-generator", name: "SKILL.md Generator & Linter", shortName: "SKILL.md Generator", category: "Agent skills", summary: "Build compliant SKILL.md files with YAML frontmatter, trigger boundaries, and directory scaffolding, or lint and auto-fix existing skills.", hubSummary: "Build compliant SKILL.md files with frontmatter guards or lint and auto-fix existing skills.", features: ["YAML frontmatter guard", "6 skill templates", "0–100 linter & auto-fix"] },
  { slug: "ai-agent-cost-calculator", name: "AI Agent Cost Calculator", shortName: "Cost Calculator", category: "Team budgeting", summary: "Estimate monthly and annual AI coding agent spend across Claude Code, Codex, Cursor, and API teams—and compare cloud seat markup vs zero-markup Alook plans.", hubSummary: "Compare monthly and annual coding agent spend against zero-markup local team plans.", features: ["4 team presets", "Zero-markup tier matcher", "Markdown & share link"] },
  { slug: "claude-code-guardrails-builder", name: "Claude Code Guardrails & Hooks Builder", shortName: "Guardrails Builder", category: "Safety & hooks", summary: "Build and validate Claude Code settings.json permissions, PreToolUse hooks, and subagent roles locally—and simulate bash commands against deny, ask, and allow.", hubSummary: "Build settings.json permissions and PreToolUse hooks, then simulate deny, ask, and allow live.", features: ["deny > ask > allow simulator", "Hooks & JSON validator", "Subagent role templates"] },
  { slug: "claude-context-window-calculator", name: "Claude Code Context Window & Token Calculator", shortName: "Context Calculator", category: "Context & tokens", summary: "Count tokens and visualize Claude Code, Codex, and Gemini context budgets locally—audit CLAUDE.md and MCP overhead, prompt caching, and .claudeignore bloat.", hubSummary: "Measure CLAUDE.md and MCP token overhead, prompt caching break-even, and compaction headroom.", features: ["Context waterfall & /compact", "5m vs 1h prompt caching", "Bloat audit & .claudeignore"] },
  { slug: "codex-config-generator", name: "Codex CLI config.toml Generator & Validator", shortName: "Codex Config", category: "Codex configuration", summary: "Generate and validate OpenAI Codex CLI config.toml files locally—configure Codex sandbox_mode, approval_policy, Responses API providers, and CLI -c overrides.", hubSummary: "Build and validate Codex CLI config.toml files, custom providers, and CLI -c overrides.", features: ["Global / Project / Profile", "6-check validator & Auto-Fix", "7-layer CLI -c builder"] },
  { slug: "opencode-config-generator", name: "OpenCode opencode.json Config Builder & Linter", shortName: "OpenCode Config", category: "OpenCode configuration", summary: "Build, lint, and convert opencode.json and opencode.jsonc files locally—configure OpenRouter, Ollama, agent permissions, MCP servers, and Global + Project merges.", hubSummary: "Build, lint, and convert opencode.json or jsonc files with providers, agents, and merges.", features: ["Lossless JSONC → JSON", "6-bug linter & Auto-Fix", "Global + Project merge"] },
] as const

export const LIVE_TOOLS: readonly ToolCatalogEntry[] = RAW_TOOLS.map((t) => ({ ...t, href: `/tools/${t.slug}`, url: toolUrl(t.slug) }))
export const getOtherTools = (currentSlug: string): readonly ToolCatalogEntry[] => LIVE_TOOLS.filter((t) => t.slug !== currentSlug)

export function buildToolEmbedCode(slug: string, title: string, poweredByLabel?: string, height = 760): string {
  const url = toolUrl(slug)
  const iframe = `<iframe src="${url}?embed=1" title="${title}" width="100%" height="${height}" allow="clipboard-write" style="border:1px solid #d6cec0;border-radius:16px" loading="lazy"></iframe>`
  return poweredByLabel
    ? `${iframe}\n<p style="margin-top:8px;font-size:13px">Powered by <a href="${url}" target="_blank" rel="noopener">${poweredByLabel}</a></p>`
    : iframe
}
