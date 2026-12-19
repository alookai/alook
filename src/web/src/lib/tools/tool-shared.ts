export type AuditStatus = "error" | "warning" | "pass"
export type AuditGrade = "A" | "B" | "C" | "D" | "F"
export type AuditCheck = { id: string; status: AuditStatus; title: string; detail: string; fix?: string }

export const TOOL_CONTAINER_CLASS = "mx-auto w-[calc(100%-32px)] max-w-295 sm:w-[calc(100%-48px)]"

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

export const pluralize = (n: number, singular: string, plural = `${singular}s`): string =>
  `${n} ${n === 1 ? singular : plural}`

export const estimateTokens = (text: string): number => Math.max(1, Math.round(text.length / 4))
export const clampScore = (score: number): number => Math.max(0, Math.min(100, score))

export function gradeFromScore(score: number, cutoffs: readonly [number, number, number, number] = [90, 75, 60, 40]): AuditGrade {
  if (score >= cutoffs[0]) return "A"
  if (score >= cutoffs[1]) return "B"
  if (score >= cutoffs[2]) return "C"
  if (score >= cutoffs[3]) return "D"
  return "F"
}

export function encodeHashConfig(value: unknown): string {
  let binary = ""
  for (const b of new TextEncoder().encode(JSON.stringify(value))) binary += String.fromCharCode(b)
  return `#cfg=${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`
}

export const RULE_FORBID_RE = /\b(?:never|do not|don't|forbid|forbidden|avoid|prohibit|must not|disallowed|ban)\b/i
export const RULE_CONCRETE_CMD_RE = /(?:```[\s\S]*?```|`[^`]*(?:pnpm|npm|yarn|bun|pytest|vitest|jest|cargo|go test|go vet|ruff|mypy|tsc|eslint|oxlint|make)[^`]*`|\b(?:pnpm|npm run|yarn|bun run|uv run|poetry run|pytest|cargo test|go test)\b)/i
export const RULE_FILLER_PHRASES = ["write clean code", "follow best practices", "write bug-free code", "write high quality code", "be helpful and accurate", "think step by step"] as const

export function detectPackageManagers(text: string): { js: string[]; py: string[] } {
  const active = text.split(/\r?\n/).filter((l) => !RULE_FORBID_RE.test(l)).join("\n").toLowerCase()
  const js = [/\bpnpm\s+(?:install|add|run|exec|test|build|lint|dev|typecheck|--filter)\b/.test(active) && "pnpm", /\byarn\s+(?:install|add|run|test|build|lint|dev)\b/.test(active) && "yarn", /\bbun\s+(?:install|add|run|test|build|lint|dev)\b/.test(active) && "bun", /\bnpm\s+(?:ci|install|run|test|exec)\b/.test(active) && "npm"].filter((x): x is string => Boolean(x))
  const py = [/\buv\s+(?:sync|run|add|pip)\b/.test(active) && "uv", /\bpoetry\s+(?:install|run|add)\b/.test(active) && "poetry", /\bpip\s+install\b/.test(active) && "pip"].filter((x): x is string => Boolean(x))
  return { js, py }
}

export function decodeHashConfig(hash: string): Record<string, unknown> | null {
  const match = hash.match(/cfg=([A-Za-z0-9_-]+)/)
  if (!match) return null
  try {
    const padded = match[1].replace(/-/g, "+").replace(/_/g, "/") + "===".slice((match[1].length + 3) % 4)
    const raw: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))))
    return isRecord(raw) ? raw : null
  } catch { return null }
}
