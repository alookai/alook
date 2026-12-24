import type { GroupDmMemberPreview } from "@/lib/community/models/people"
import { canonicalCommunityLeafPathname } from "@/lib/community/navigation/last-community-route"

export type QuickSwitcherItemKind =
  | "home"
  | "server"
  | "channel"
  | "forum"
  | "thread"
  | "dm"
  | "group_dm"

export type QuickSwitcherItem = {
  id: string
  kind: QuickSwitcherItemKind
  label: string
  subtitle?: string
  parentChannelName?: string
  href: string
  keywords?: string
  avatar?: string
  avatarSeed?: string
  serverId?: string
  serverInitial?: string
  serverIcon?: string | null
  memberPreviews?: readonly GroupDmMemberPreview[]
  discriminator?: string
  memberCount?: number
  recentAt?: number
  visitedRank?: number
}

export const HOME_ITEMS: readonly QuickSwitcherItem[] = [
  { id: "home:friends", kind: "home", label: "Friends", href: "/c/me", keywords: "home contacts people" },
  { id: "home:machines", kind: "home", label: "Machines", href: "/c/me/machines", keywords: "home devices connectors hosts" },
  { id: "home:bots", kind: "home", label: "My Bots", href: "/c/me/bots", keywords: "home agents automation" },
  { id: "home:schedule", kind: "home", label: "Schedule", href: "/c/me/schedule", keywords: "home cron reminders timers" },
  { id: "home:privacy", kind: "home", label: "Privacy", href: "/c/me/privacy", keywords: "home filters pii security" },
]

export const KIND_LABELS: Record<QuickSwitcherItemKind, string> = {
  channel: "Channel",
  forum: "Forum",
  thread: "Thread",
  dm: "DM",
  group_dm: "Group",
  server: "Server",
  home: "Home",
}

const FALLBACK_KIND_PRIORITY: Record<QuickSwitcherItemKind, number> = {
  channel: 0,
  forum: 1,
  dm: 2,
  group_dm: 2,
  thread: 3,
  server: 4,
  home: 5,
}

const DEFAULT_FOOTPRINT_LIMIT = 10
const DEFAULT_EMPTY_LIMIT = 12
const MAX_SEARCH_RESULTS = 24

export function footprintPathnameForItem(item: Pick<QuickSwitcherItem, "id" | "href">): string | null {
  if (item.id === "home:friends") return "/c/me/friends"
  return canonicalCommunityLeafPathname(item.href)
}

export type ParsedQuery = {
  raw: string
  normalized: string
  tokens: string[]
  sigil: "channel" | "dm" | null
}

export function parseQuickSwitcherQuery(rawQuery: string): ParsedQuery {
  const trimmed = rawQuery.trim()
  let sigil: "channel" | "dm" | null = null
  let stripped = trimmed
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) {
    sigil = "channel"
    stripped = trimmed.slice(1).trim()
  } else if (trimmed.startsWith("@")) {
    sigil = "dm"
    stripped = trimmed.slice(1).trim()
  }
  const normalized = stripped.toLowerCase()
  const tokens = normalized ? normalized.split(/\s+/).filter(Boolean) : []
  return { raw: trimmed, normalized, tokens, sigil }
}

function isWordBoundary(text: string, index: number): boolean {
  if (index === 0) return true
  const prev = text[index - 1]!
  const curr = text[index]!
  if (prev === " " || prev === "-" || prev === "_" || prev === "/" || prev === "." || prev === "#") {
    return true
  }
  return prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z"
}

export type FuzzyMatchResult = {
  score: number
  indices: number[]
}

export function fuzzyMatchField(text: string, token: string): FuzzyMatchResult | null {
  if (!token) return null
  const lower = text.toLowerCase()
  if (lower === token) {
    return { score: 120, indices: Array.from({ length: text.length }, (_, i) => i) }
  }
  const subIdx = lower.indexOf(token)
  if (subIdx >= 0) {
    const indices = Array.from({ length: token.length }, (_, i) => subIdx + i)
    if (subIdx === 0) return { score: 96, indices }
    if (isWordBoundary(text, subIdx)) return { score: 84, indices }
    return { score: 72 - Math.min(subIdx, 18), indices }
  }

  const indices: number[] = []
  let searchFrom = 0
  let score = 36
  let consecutive = 0
  let boundaryHits = 0

  for (let ti = 0; ti < token.length; ti++) {
    const ch = token[ti]!
    let found = -1
    let boundaryHit = -1
    for (let i = searchFrom; i < lower.length; i++) {
      if (lower[i] !== ch) continue
      if (found < 0) found = i
      if (isWordBoundary(text, i)) {
        boundaryHit = i
        break
      }
    }
    const pick = boundaryHit >= 0 ? boundaryHit : found
    if (pick < 0) return null

    if (indices.length > 0 && pick === indices[indices.length - 1]! + 1) {
      consecutive += 1
      score += 6 + Math.min(consecutive * 2, 10)
    } else {
      consecutive = 0
      if (indices.length > 0) {
        score -= Math.min(pick - indices[indices.length - 1]! - 1, 6)
      }
    }
    if (isWordBoundary(text, pick)) {
      boundaryHits += 1
      score += 10
    }
    if (pick === 0) score += 8
    indices.push(pick)
    searchFrom = pick + 1
  }

  if (token.length >= 3 && boundaryHits < Math.ceil(token.length / 2)) {
    return null
  }

  return { score: Math.max(12, score), indices }
}

function isChannelLikeKind(kind: QuickSwitcherItemKind): boolean {
  return kind === "channel" || kind === "forum" || kind === "thread"
}

function scoreItem(item: QuickSwitcherItem, parsed: ParsedQuery): number {
  const { raw, normalized, tokens, sigil } = parsed
  if (tokens.length === 0) {
    if (sigil === "channel") {
      return isChannelLikeKind(item.kind) ? 50 : -1
    }
    if (sigil === "dm") {
      return item.kind === "dm" || item.kind === "group_dm" ? 50 : -1
    }
    return 0
  }

  const rawLower = raw.toLowerCase()
  const keywords = item.keywords ?? ""
  const handleMatch =
    raw.startsWith("#")
    && /^\d{1,4}$/.test(normalized)
    && keywords.toLowerCase().includes(rawLower)

  if (handleMatch) return 98

  const fields: Array<{ text: string; weight: number }> = [
    { text: item.label, weight: 1.0 },
    ...(item.subtitle ? [{ text: item.subtitle, weight: 0.65 }] : []),
    ...(item.parentChannelName ? [{ text: item.parentChannelName, weight: 0.6 }] : []),
    ...(keywords ? [{ text: keywords, weight: 0.55 }] : []),
  ]

  let totalScore = 0
  let labelTokenHits = 0

  for (const token of tokens) {
    let bestTokenScore = -1
    let matchedLabel = false
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]!
      const res = fuzzyMatchField(field.text, token)
      if (!res) continue
      const weighted = res.score * field.weight
      if (weighted > bestTokenScore) {
        bestTokenScore = weighted
        matchedLabel = i === 0
      }
    }
    if (bestTokenScore < 0) return -1
    totalScore += bestTokenScore
    if (matchedLabel) labelTokenHits += 1
  }

  let score = Math.round(totalScore / tokens.length)
  if (labelTokenHits === tokens.length) score += 12

  if (sigil === "channel") {
    if (isChannelLikeKind(item.kind)) score += 28
    else score -= 35
  } else if (sigil === "dm") {
    if (item.kind === "dm" || item.kind === "group_dm") score += 28
    else score -= 35
  }

  return score
}

export function filterQuickSwitcherItems(
  items: readonly QuickSwitcherItem[],
  rawQuery: string,
): QuickSwitcherItem[] {
  const parsed = parseQuickSwitcherQuery(rawQuery)
  if (!parsed.raw) {
    const visited: QuickSwitcherItem[] = []
    const unvisited: QuickSwitcherItem[] = []
    for (const item of items) {
      if (item.visitedRank !== undefined) visited.push(item)
      else unvisited.push(item)
    }
    visited.sort((a, b) => a.visitedRank! - b.visitedRank!)
    const footprint = visited.slice(0, DEFAULT_FOOTPRINT_LIMIT)
    const remaining = Math.max(0, DEFAULT_EMPTY_LIMIT - footprint.length)
    if (remaining === 0) return footprint
    unvisited.sort(
      (a, b) =>
        (b.recentAt ?? 0) - (a.recentAt ?? 0)
        || FALLBACK_KIND_PRIORITY[a.kind] - FALLBACK_KIND_PRIORITY[b.kind]
        || a.label.localeCompare(b.label),
    )
    return [...footprint, ...unvisited.slice(0, remaining)]
  }

  const scored: Array<{ item: QuickSwitcherItem; score: number }> = []
  for (const item of items) {
    const score = scoreItem(item, parsed)
    if (score >= 0) scored.push({ item, score })
  }

  scored.sort(
    (a, b) =>
      b.score - a.score
      || (a.item.visitedRank ?? Number.POSITIVE_INFINITY) - (b.item.visitedRank ?? Number.POSITIVE_INFINITY)
      || (b.item.recentAt ?? 0) - (a.item.recentAt ?? 0)
      || a.item.label.localeCompare(b.item.label),
  )
  return scored.slice(0, MAX_SEARCH_RESULTS).map((entry) => entry.item)
}
