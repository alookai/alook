import { formatModelLabel } from "@alook/shared"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"

const SNAPSHOT_DATE_SUFFIX_RE = /-\d{8}$/

const KNOWN_PROVIDER_LOGOS = new Set([
  "claude",
  "openai",
  "codex",
  "codex-app",
  "codex-cli",
  "opencode",
  "openclaw",
  "hermes",
  "pi",
  "pi-durable",
  "qoder",
  "copilot",
  "cursor",
  "cursor-sdk",
  "devin",
  "gemini",
  "antigravity",
  "agy",
  "kimi",
  "grok",
])

export function hasKnownProviderLogo(provider: string | null | undefined): boolean {
  return Boolean(provider && KNOWN_PROVIDER_LOGOS.has(provider))
}

export function modelLogoProvider(model: string | null, backendId: string): string {
  if (model) {
    const normalized = model.toLowerCase()
    if (/(^|[\s/:_.-])(claude|anthropic|opus|sonnet|haiku)/.test(normalized)) return "claude"
    if (/(^|[\s/:_.-])(gpt|openai|codex|(?:o1|o3|o4)(?=$|[\s/:_.-]))/.test(normalized)) return "openai"
    if (/(^|[\s/:_.-])gemini/.test(normalized)) return "gemini"
    if (/(^|[\s/:_.-])grok/.test(normalized)) return "grok"
    if (/(^|[\s/:_.-])(kimi|moonshot)/.test(normalized)) return "kimi"
    if (/(^|[\s/:_.-])(swe(?=$|[\s/:_.-]|\d)|devin)/.test(normalized)) return "devin"
  }
  return backendId
}

export function resolveKnownRuntimeLogoProvider(
  runtime: string | null | undefined,
): string | null {
  const normalized = runtime?.trim().toLowerCase() ?? ""
  return hasKnownProviderLogo(normalized) ? normalized : null
}

export function formatSessionModelLabel(
  runtime: string | null | undefined,
  model: string | null | undefined,
): string | null {
  const normalizedRuntime = runtime?.trim().toLowerCase() || null
  const formatted = formatModelLabel(normalizedRuntime, model ?? null)
  if (formatted) {
    const stripped = formatted.replace(SNAPSHOT_DATE_SUFFIX_RE, "")
    return stripped || formatted
  }
  return normalizedRuntime ? runtimeLabel(normalizedRuntime) : null
}

export function resolveTaskModelDisplay(
  task: { backend?: string | null; model?: string | null },
  fallbackModelProvider?: string | null,
  fallbackModelLabel?: string | null,
): { modelProvider: string | null; displayModelLabel: string | null; modelTitle: string | undefined } {
  const taskBackend = task.backend?.trim() || null
  const rawTaskModel = task.model?.trim() || null
  const modelProvider = taskBackend
    ? resolveKnownRuntimeLogoProvider(taskBackend)
    : resolveKnownRuntimeLogoProvider(modelLogoProvider(rawTaskModel, fallbackModelProvider ?? ""))
  const effectiveRuntime = taskBackend ?? modelProvider ?? fallbackModelProvider ?? null
  const displayModelLabel = rawTaskModel
    ? formatSessionModelLabel(effectiveRuntime, rawTaskModel)
    : (taskBackend
        ? formatSessionModelLabel(taskBackend, null)
        : formatSessionModelLabel(fallbackModelProvider, fallbackModelLabel))
  const modelTitle = rawTaskModel || (taskBackend ? runtimeLabel(taskBackend) : null) || fallbackModelLabel || undefined
  return { modelProvider, displayModelLabel, modelTitle }
}
