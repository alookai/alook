export type ToolCatalogEntry = {
  readonly slug: string
  readonly href: string
  readonly url: string
  readonly name: string
  readonly shortName: string
  readonly category: string
  readonly summary: string
  readonly features: readonly string[]
}

export const TOOLS_HUB_URL = "https://alook.ai/tools"
export const toolUrl = (slug: string) => `${TOOLS_HUB_URL}/${slug}`

const RAW_TOOLS = [
  { slug: "agents-md-generator", name: "AGENTS.md & CLAUDE.md Generator", shortName: "AGENTS.md Generator", category: "Repo instructions", summary: "Generate clean instruction files from 8 stack presets, export multi-tool bundles, or audit an existing file locally in seconds.", features: ["8 stack presets", "Multi-tool bundle", "Local readiness auditor"] },
  { slug: "claude-code-session-viewer", name: "Claude Code & Codex Session Viewer & Redactor", shortName: "Session Viewer", category: "Transcript inspection", summary: "Inspect Claude Code and Codex JSONL session logs, auto-redact API keys, emails, and local paths, and export PR-ready Markdown or HTML.", features: ["Claude Code & Codex JSONL", "Secret & PII redactor", "Markdown & HTML export"] },
  { slug: "mcp-config-converter", name: "MCP Config Converter & Validator", shortName: "MCP Converter", category: "MCP configuration", summary: "Convert MCP configs across Claude Code, Codex TOML, Cursor, OpenCode, and VS Code, add 12 presets, and sanitize hardcoded secrets locally.", features: ["5 formats + Codex TOML", "12 MCP server presets", "Secret & Windows npx audit"] },
  { slug: "skill-md-generator", name: "SKILL.md Generator & Linter", shortName: "SKILL.md Generator", category: "Agent skills", summary: "Build compliant SKILL.md files with YAML frontmatter, trigger boundaries, and directory scaffolding, or lint and auto-fix existing skills.", features: ["YAML frontmatter guard", "6 skill templates", "0–100 linter & auto-fix"] },
  { slug: "ai-agent-cost-calculator", name: "AI Agent Cost Calculator", shortName: "Cost Calculator", category: "Team budgeting", summary: "Estimate monthly and annual AI coding agent spend across Claude Code, Codex, Cursor, and API teams—and compare cloud seat markup vs zero-markup Alook plans.", features: ["4 team presets", "Zero-markup tier matcher", "Markdown & share link"] },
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
