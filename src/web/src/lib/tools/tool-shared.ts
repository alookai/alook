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

export function decodeHashConfig(hash: string): Record<string, unknown> | null {
  const match = hash.match(/cfg=([A-Za-z0-9_-]+)/)
  if (!match) return null
  try {
    const padded = match[1].replace(/-/g, "+").replace(/_/g, "/") + "===".slice((match[1].length + 3) % 4)
    const raw: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))))
    return isRecord(raw) ? raw : null
  } catch { return null }
}
