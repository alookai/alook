// Independent iframe and origin policy for static HTML Alook Pages.
// Kept strictly separate from `html-preview-policy.ts` so HTML attachment
// sandboxing rules are never relaxed.
export const OPEN_ARTIFACT_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-downloads allow-popups"

export const OPEN_ARTIFACT_FRAME_ALLOW =
  "clipboard-read; clipboard-write; fullscreen"

export type OpenArtifactThemeScheme = "light" | "dark"

export function normalizeAllowedOrigin(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes("*")) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
  if (parsed.origin === "null") return null
  if (parsed.username || parsed.password) return null
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null
  return parsed.origin
}

export function normalizeAllowedOrigins(origins: readonly string[]): string[] {
  const normalized = new Set<string>()
  for (const raw of origins) {
    const origin = normalizeAllowedOrigin(raw)
    if (origin) normalized.add(origin)
  }
  return Array.from(normalized)
}

export type VerifiedOpenArtifactEmbed =
  | { ok: true; url: string; origin: string }
  | { ok: false; reason: "invalid-url" | "untrusted-origin" }

export function verifyOpenArtifactEmbedUrl(
  candidateUrl: string,
  allowedOrigins: readonly string[],
): VerifiedOpenArtifactEmbed {
  const trimmed = candidateUrl.trim()
  if (!trimmed) return { ok: false, reason: "invalid-url" }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, reason: "invalid-url" }
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "invalid-url" }
  }
  if (parsed.origin === "null" || parsed.username || parsed.password) {
    return { ok: false, reason: "invalid-url" }
  }
  const allowlist = new Set(normalizeAllowedOrigins(allowedOrigins))
  if (!allowlist.has(parsed.origin)) {
    return { ok: false, reason: "untrusted-origin" }
  }
  return { ok: true, url: parsed.toString(), origin: parsed.origin }
}

export function isSafeExternalHttpUrl(candidateUrl: string): string | null {
  const trimmed = candidateUrl.trim()
  if (!trimmed) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
  if (parsed.origin === "null" || parsed.username || parsed.password) return null
  return parsed.toString()
}
