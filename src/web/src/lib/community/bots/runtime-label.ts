const backendLabels = new Map([
  ["claude", "Claude"],
  ["codex", "Codex (automatic)"],
  ["codex-app", "Codex App"],
  ["codex-cli", "Codex CLI"],
  ["cursor", "Cursor"],
  ["cursor-sdk", "Cursor SDK"],
  ["devin", "Devin"],
  ["grok", "Grok"],
  ["opencode", "OpenCode"],
  ["pi", "Pi"],
  ["pi-durable", "Pi Durable"],
  ["antigravity", "Antigravity"],
  ["agy", "Antigravity CLI"],
  ["qoder", "Qoder"],
  ["copilot", "GitHub Copilot"],
])

const compactBackendLabels = new Map([
  ["codex", "Codex"],
  ["codex-app", "Codex"],
  ["claude", "Claude"],
  ["gemini", "Gemini"],
  ["opencode", "OpenCode"],
])

export function runtimeLabel(runtime: string): string {
  return backendLabels.get(runtime) ?? runtime
}

export function compactRuntimeLabel(runtime: string): string {
  return compactBackendLabels.get(runtime) ?? runtimeLabel(runtime)
}

const SLASH_PROVIDER_PREFIX_RE = /^(?:[a-z0-9_-]+\/)+/i
const DOT_PROVIDER_PREFIX_RE = /^(?:(?:us|eu|ap|apac|global|us-gov)\.)?(?:anthropic|openai|google|meta|amazon|mistral|cohere|deepseek|xai)\./i
const MODEL_VERSION_SUFFIX_RE = /(?:-v\d+(?::\d+)?|:\d+|:latest)$/i
const MODEL_DATE_SUFFIX_RE = /(?:[-@]\d{8}|-\d{4}-\d{2}-\d{2})$/
const CLAUDE_FAMILY_FIRST_RE = /^claude-(sonnet|opus|haiku)-(\d+)(?:[.-](\d+))?$/i
const CLAUDE_VERSION_FIRST_RE = /^claude-(\d+)(?:[.-](\d+))?-(sonnet|opus|haiku)$/i
const CLAUDE_BARE_ALIAS_RE = /^(sonnet|opus|haiku)$/i

export function formatWorkModelShortLabel(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return "Default"
  const normalized = trimmed
    .replace(SLASH_PROVIDER_PREFIX_RE, "")
    .replace(DOT_PROVIDER_PREFIX_RE, "")
    .replace(MODEL_VERSION_SUFFIX_RE, "")
    .replace(MODEL_DATE_SUFFIX_RE, "")
    .replace(MODEL_VERSION_SUFFIX_RE, "")
    .trim()
  if (!normalized) return trimmed

  const familyFirst = CLAUDE_FAMILY_FIRST_RE.exec(normalized)
  if (familyFirst) {
    const family = familyFirst[1]!.charAt(0).toUpperCase() + familyFirst[1]!.slice(1).toLowerCase()
    const version = familyFirst[3] ? `${familyFirst[2]}.${familyFirst[3]}` : familyFirst[2]!
    return `${family} ${version}`
  }

  const versionFirst = CLAUDE_VERSION_FIRST_RE.exec(normalized)
  if (versionFirst) {
    const family = versionFirst[3]!.charAt(0).toUpperCase() + versionFirst[3]!.slice(1).toLowerCase()
    const version = versionFirst[2] ? `${versionFirst[1]}.${versionFirst[2]}` : versionFirst[1]!
    return `${family} ${version}`
  }

  const bareAlias = CLAUDE_BARE_ALIAS_RE.exec(normalized)
  if (bareAlias) {
    return bareAlias[1]!.charAt(0).toUpperCase() + bareAlias[1]!.slice(1).toLowerCase()
  }

  return normalized
}

export function formatWorkTurnMetadata(
  model?: string | null,
  effort?: string | null,
): { label: string; title?: string } {
  const fullModelId = model?.trim() || undefined
  const shortModel = formatWorkModelShortLabel(fullModelId ?? "")
  const trimmedEffort = effort?.trim() || undefined
  return {
    label: trimmedEffort ? `${shortModel} · ${trimmedEffort}` : shortModel,
    title: fullModelId,
  }
}

export { visibleRuntimes } from "@alook/shared"
