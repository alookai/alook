import { agents_detail_badge_group_chat } from "#paraglide/messages/agents_detail_badge_group_chat"
import { agents_preview_my_bots } from "#paraglide/messages/agents_preview_my_bots"
import { community_bots_privacy_heading } from "#paraglide/messages/community_bots_privacy_heading"
import {
  community_onboarding_privacy_channel_label,
} from "#paraglide/messages/community_onboarding_privacy_channel_label"
import { community_schedule_heading } from "#paraglide/messages/community_schedule_heading"
import { community_settings_channel_type_forum } from "#paraglide/messages/community_settings_channel_type_forum"
import {
  community_shell_quick_switcher_group_members,
} from "#paraglide/messages/community_shell_quick_switcher_group_members"
import { community_shell_quick_switcher_kind_dm } from "#paraglide/messages/community_shell_quick_switcher_kind_dm"
import {
  community_shell_quick_switcher_kind_group,
} from "#paraglide/messages/community_shell_quick_switcher_kind_group"
import { community_shell_quick_switcher_kw_bots } from "#paraglide/messages/community_shell_quick_switcher_kw_bots"
import {
  community_shell_quick_switcher_kw_friends,
} from "#paraglide/messages/community_shell_quick_switcher_kw_friends"
import {
  community_shell_quick_switcher_kw_machines,
} from "#paraglide/messages/community_shell_quick_switcher_kw_machines"
import {
  community_shell_quick_switcher_kw_privacy,
} from "#paraglide/messages/community_shell_quick_switcher_kw_privacy"
import {
  community_shell_quick_switcher_kw_schedule,
} from "#paraglide/messages/community_shell_quick_switcher_kw_schedule"
import { community_social_friends_tab } from "#paraglide/messages/community_social_friends_tab"
import { home_demo_thread_title } from "#paraglide/messages/home_demo_thread_title"
import { home_preview_machines_heading } from "#paraglide/messages/home_preview_machines_heading"
import { seo_home_breadcrumb } from "#paraglide/messages/seo_home_breadcrumb"
import { tools_mcp_server_trigger } from "#paraglide/messages/tools_mcp_server_trigger"
import { getLocale } from "#paraglide/runtime"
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

export function getHomeItems(): QuickSwitcherItem[] {
  return [
    {
      id: "home:friends",
      kind: "home",
      label: community_social_friends_tab(),
      href: "/c/me",
      keywords: community_shell_quick_switcher_kw_friends(),
    },
    {
      id: "home:machines",
      kind: "home",
      label: home_preview_machines_heading(),
      href: "/c/me/machines",
      keywords: community_shell_quick_switcher_kw_machines(),
    },
    {
      id: "home:bots",
      kind: "home",
      label: agents_preview_my_bots(),
      href: "/c/me/bots",
      keywords: community_shell_quick_switcher_kw_bots(),
    },
    {
      id: "home:schedule",
      kind: "home",
      label: community_schedule_heading(),
      href: "/c/me/schedule",
      keywords: community_shell_quick_switcher_kw_schedule(),
    },
    {
      id: "home:privacy",
      kind: "home",
      label: community_bots_privacy_heading(),
      href: "/c/me/privacy",
      keywords: community_shell_quick_switcher_kw_privacy(),
    },
  ]
}

const KIND_LABEL_GETTERS: Readonly<Record<QuickSwitcherItemKind, () => string>> = {
  channel: community_onboarding_privacy_channel_label,
  forum: community_settings_channel_type_forum,
  thread: home_demo_thread_title,
  dm: community_shell_quick_switcher_kind_dm,
  group_dm: community_shell_quick_switcher_kind_group,
  server: tools_mcp_server_trigger,
  home: seo_home_breadcrumb,
}

export function getKindLabel(kind: QuickSwitcherItemKind): string {
  return KIND_LABEL_GETTERS[kind]()
}

export function formatQuickSwitcherGroupMeta(memberCount?: number): string {
  return memberCount && memberCount > 0
    ? community_shell_quick_switcher_group_members({ count: String(memberCount) })
    : agents_detail_badge_group_chat()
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

type PreparedQuickSwitcherItem = {
  readonly locale: string
  readonly labelLower: string
  readonly subtitleLower: string
  readonly parentLower: string
  readonly keywordsLower: string
}

const preparedItemCache = new WeakMap<QuickSwitcherItem, PreparedQuickSwitcherItem>()

function getPreparedItem(item: QuickSwitcherItem): PreparedQuickSwitcherItem {
  const locale = getLocale()
  const cached = preparedItemCache.get(item)
  if (cached && cached.locale === locale) return cached
  const prepared: PreparedQuickSwitcherItem = {
    locale,
    labelLower: item.label.toLowerCase(),
    subtitleLower: item.subtitle ? item.subtitle.toLowerCase() : "",
    parentLower: item.parentChannelName ? item.parentChannelName.toLowerCase() : "",
    keywordsLower: item.keywords ? item.keywords.toLowerCase() : "",
  }
  preparedItemCache.set(item, prepared)
  return prepared
}

function scoreLowerField(
  text: string,
  lower: string,
  token: string,
  outIndices?: number[],
): number {
  if (!token) return -1
  if (lower === token) {
    if (outIndices) {
      for (let i = 0; i < text.length; i++) outIndices.push(i)
    }
    return 120
  }
  const subIdx = lower.indexOf(token)
  if (subIdx >= 0) {
    if (outIndices) {
      for (let i = 0; i < token.length; i++) outIndices.push(subIdx + i)
    }
    if (subIdx === 0) return 96
    if (isWordBoundary(text, subIdx)) return 84
    return 72 - Math.min(subIdx, 18)
  }

  let searchFrom = 0
  let prevPick = -1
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
    if (pick < 0) return -1

    if (prevPick >= 0 && pick === prevPick + 1) {
      consecutive += 1
      score += 6 + Math.min(consecutive * 2, 10)
    } else {
      consecutive = 0
      if (prevPick >= 0) {
        score -= Math.min(pick - prevPick - 1, 6)
      }
    }
    if (isWordBoundary(text, pick)) {
      boundaryHits += 1
      score += 10
    }
    if (pick === 0) score += 8
    outIndices?.push(pick)
    prevPick = pick
    searchFrom = pick + 1
  }

  if (token.length >= 3 && boundaryHits < Math.ceil(token.length / 2)) {
    return -1
  }

  return Math.max(12, score)
}

export function fuzzyMatchField(text: string, token: string): FuzzyMatchResult | null {
  if (!token) return null
  const indices: number[] = []
  const score = scoreLowerField(text, text.toLowerCase(), token, indices)
  return score >= 0 ? { score, indices } : null
}

function isChannelLikeKind(kind: QuickSwitcherItemKind): boolean {
  return kind === "channel" || kind === "forum" || kind === "thread"
}

function scoreWeightedField(
  text: string | undefined,
  lower: string,
  token: string,
  weight: number,
  best: number,
): number {
  if (!text) return best
  const raw = scoreLowerField(text, lower, token)
  if (raw < 0) return best
  const weighted = raw * weight
  return weighted > best ? weighted : best
}

function scoreItem(item: QuickSwitcherItem, parsed: ParsedQuery, rawLower: string, isNumericHandle: boolean): number {
  const { tokens, sigil } = parsed
  if (tokens.length === 0) {
    if (sigil === "channel") {
      return isChannelLikeKind(item.kind) ? 50 : -1
    }
    if (sigil === "dm") {
      return item.kind === "dm" || item.kind === "group_dm" ? 50 : -1
    }
    return 0
  }

  const prepared = getPreparedItem(item)
  if (isNumericHandle && prepared.keywordsLower.includes(rawLower)) return 98

  let totalScore = 0
  let labelTokenHits = 0

  for (let ti = 0; ti < tokens.length; ti++) {
    const token = tokens[ti]!
    const labelScore = scoreLowerField(item.label, prepared.labelLower, token)
    let bestTokenScore = labelScore
    bestTokenScore = scoreWeightedField(item.subtitle, prepared.subtitleLower, token, 0.65, bestTokenScore)
    bestTokenScore = scoreWeightedField(item.parentChannelName, prepared.parentLower, token, 0.6, bestTokenScore)
    bestTokenScore = scoreWeightedField(item.keywords, prepared.keywordsLower, token, 0.55, bestTokenScore)

    if (bestTokenScore < 0) return -1
    totalScore += bestTokenScore
    if (labelScore >= 0 && bestTokenScore === labelScore) labelTokenHits += 1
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

function insertTopK<T>(top: T[], candidate: T, limit: number, compare: (a: T, b: T) => number): void {
  if (limit <= 0) return
  if (top.length === limit && compare(candidate, top[limit - 1]!) >= 0) return
  let lo = 0
  let hi = top.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (compare(candidate, top[mid]!) < 0) hi = mid
    else lo = mid + 1
  }
  top.splice(lo, 0, candidate)
  if (top.length > limit) top.pop()
}

function compareUnvisitedItems(a: QuickSwitcherItem, b: QuickSwitcherItem): number {
  return (b.recentAt ?? 0) - (a.recentAt ?? 0)
    || FALLBACK_KIND_PRIORITY[a.kind] - FALLBACK_KIND_PRIORITY[b.kind]
    || a.label.localeCompare(b.label)
}

function compareScoredEntries(
  a: { item: QuickSwitcherItem; score: number },
  b: { item: QuickSwitcherItem; score: number },
): number {
  return b.score - a.score
    || (a.item.visitedRank ?? Number.POSITIVE_INFINITY) - (b.item.visitedRank ?? Number.POSITIVE_INFINITY)
    || (b.item.recentAt ?? 0) - (a.item.recentAt ?? 0)
    || a.item.label.localeCompare(b.item.label)
}

export function filterQuickSwitcherItems(
  items: readonly QuickSwitcherItem[],
  rawQuery: string,
): QuickSwitcherItem[] {
  const parsed = parseQuickSwitcherQuery(rawQuery)
  if (!parsed.raw) {
    const footprint: QuickSwitcherItem[] = []
    for (const item of items) {
      if (item.visitedRank !== undefined) {
        insertTopK(footprint, item, DEFAULT_FOOTPRINT_LIMIT, (a, b) => a.visitedRank! - b.visitedRank!)
      }
    }
    const remaining = Math.max(0, DEFAULT_EMPTY_LIMIT - footprint.length)
    if (remaining === 0) return footprint
    const topUnvisited: QuickSwitcherItem[] = []
    for (const item of items) {
      if (item.visitedRank === undefined) {
        insertTopK(topUnvisited, item, remaining, compareUnvisitedItems)
      }
    }
    return [...footprint, ...topUnvisited]
  }

  const rawLower = parsed.raw.toLowerCase()
  const isNumericHandle = parsed.raw.startsWith("#") && /^\d{1,4}$/.test(parsed.normalized)
  const topScored: Array<{ item: QuickSwitcherItem; score: number }> = []
  for (const item of items) {
    const score = scoreItem(item, parsed, rawLower, isNumericHandle)
    if (score >= 0) {
      insertTopK(topScored, { item, score }, MAX_SEARCH_RESULTS, compareScoredEntries)
    }
  }
  return topScored.map((entry) => entry.item)
}

export const WHATS_NEW_QUICK_SWITCHER_ID = "action:whats-new"

export function createWhatsNewQuickSwitcherItem(
  releaseVersion: string,
  label: string,
  keywords: string,
): QuickSwitcherItem {
  return {
    id: WHATS_NEW_QUICK_SWITCHER_ID,
    kind: "home",
    label,
    subtitle: `v${releaseVersion}`,
    href: "#whats-new",
    keywords,
  }
}

export function computeHighlightSegments(
  text: string,
  tokens: readonly string[],
): Array<{ value: string; hit: boolean }> | null {
  if (tokens.length === 0) return null
  const matched = new Set<number>()
  for (const token of tokens) {
    const res = fuzzyMatchField(text, token)
    if (!res) continue
    for (const idx of res.indices) matched.add(idx)
  }
  if (matched.size === 0) return null
  const segments: Array<{ value: string; hit: boolean }> = []
  let i = 0
  while (i < text.length) {
    const hit = matched.has(i)
    let j = i + 1
    while (j < text.length && matched.has(j) === hit) j += 1
    segments.push({ value: text.slice(i, j), hit })
    i = j
  }
  return segments
}
