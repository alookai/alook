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
  }
  return backendId
}

export function resolveKnownModelLogoProvider(
  model: string | null | undefined,
  backendId?: string | null,
): string | null {
  const resolved = modelLogoProvider(model ?? null, backendId?.trim().toLowerCase() ?? "")
  return hasKnownProviderLogo(resolved) ? resolved : null
}
