"use client"

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { useRouter } from "next/navigation"
import {
  Bot,
  CalendarDays,
  Monitor,
  Search,
  Shield,
  Users,
  X,
} from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { EntityIcon } from "@/components/community/entity-icon"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { ServerIcon } from "@/components/community/server-icon"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaRoot, ScrollAreaViewport, ScrollAreaContent, ScrollBar } from "@/components/ui/scroll-area"
import { useQuickSwitcherShortcut } from "@/hooks/community/use-quick-switcher-shortcut"
import { useSlidingListIndicator } from "@/hooks/use-sliding-list-indicator"
import { useChannelRefDirectory } from "@/hooks/community/use-channel-ref-directory"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"
import {
  useCanonicalServersById,
  useDmProjection,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { avatarInitial } from "@/lib/community/media/avatar"
import { channelHref, dmHref, serverRootHref } from "@/lib/community/navigation/community-route"
import {
  canonicalCommunityLeafPathname,
  getRecentCommunityRoutes,
  recentCommunityRoutesKey,
  recordRecentCommunityRoute,
} from "@/lib/community/navigation/last-community-route"
import { readNavigationMemory, subscribeNavigationMemory } from "@/lib/community/navigation/navigation-memory"
import type { GroupDmMemberPreview } from "@/lib/community/models/people"
import { cn } from "@/lib/utils"
import styles from "./quick-switcher-dialog.module.css"

type QuickSwitcherItemKind =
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
  /** Server name for channels/forums/threads. */
  subtitle?: string
  /** Parent channel name for threads. */
  parentChannelName?: string
  href: string
  keywords?: string
  avatar?: string
  avatarSeed?: string
  serverId?: string
  serverInitial?: string
  serverIcon?: string | null
  memberPreviews?: readonly GroupDmMemberPreview[]
  /** Discriminator for DMs and servers (rendered inline next to primary name). */
  discriminator?: string
  /** Member count for group DMs. */
  memberCount?: number
  /** Sort hint for recency ordering (e.g. lastMessageAt epoch ms). */
  recentAt?: number
  /** Lower rank = opened more recently in this account's visit footprint (0 = most recent). */
  visitedRank?: number
}

const HOME_ITEMS: readonly QuickSwitcherItem[] = [
  { id: "home:friends", kind: "home", label: "Friends", href: "/c/me", keywords: "home contacts people" },
  { id: "home:machines", kind: "home", label: "Machines", href: "/c/me/machines", keywords: "home devices connectors hosts" },
  { id: "home:bots", kind: "home", label: "My Bots", href: "/c/me/bots", keywords: "home agents automation" },
  { id: "home:schedule", kind: "home", label: "Schedule", href: "/c/me/schedule", keywords: "home cron reminders timers" },
  { id: "home:privacy", kind: "home", label: "Privacy", href: "/c/me/privacy", keywords: "home filters pii security" },
]

const KIND_LABELS: Record<QuickSwitcherItemKind, string> = {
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

function footprintPathnameForItem(item: Pick<QuickSwitcherItem, "id" | "href">): string | null {
  if (item.id === "home:friends") return "/c/me/friends"
  return canonicalCommunityLeafPathname(item.href)
}

type ParsedQuery = {
  raw: string
  normalized: string
  tokens: string[]
  sigil: "channel" | "dm" | null
}

function parseQuickSwitcherQuery(rawQuery: string): ParsedQuery {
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

type FuzzyMatchResult = {
  score: number
  indices: number[]
}

/**
 * Ordered subsequence fuzzy matcher (e.g. `dc` -> `design-crit`, `rel` -> `release-ops`).
 * Rewards exact matches, prefixes, contiguous runs, and word-boundary initials.
 */
function fuzzyMatchField(text: string, token: string): FuzzyMatchResult | null {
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
    // Prefer a word-boundary hit when one exists for this character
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

  // Reject scattered mid-word noise (e.g. "alli" matching random letters across a long thread title)
  // while keeping genuine word-initial acronyms like "dcrt" -> "design-crit" or "spms" -> "Spotlight motion spec".
  if (token.length >= 3 && boundaryHits < Math.ceil(token.length / 2)) {
    return null
  }

  return { score: Math.max(12, score), indices }
}

function scoreItem(item: QuickSwitcherItem, parsed: ParsedQuery): number {
  const { raw, normalized, tokens, sigil } = parsed
  if (tokens.length === 0) {
    if (sigil === "channel") {
      return item.kind === "channel" || item.kind === "forum" || item.kind === "thread" ? 50 : -1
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
    if (item.kind === "channel" || item.kind === "forum" || item.kind === "thread") score += 28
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

function QuickSwitcherLeading({ item, active }: { item: QuickSwitcherItem; active: boolean }) {
  if (item.kind === "dm") {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center">
        <Avatar
          label={item.avatar ?? avatarInitial(item.label)}
          seed={item.avatarSeed ?? item.id}
          size={32}
        />
      </span>
    )
  }

  if (item.kind === "group_dm") {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center">
        <GroupDmAvatar members={item.memberPreviews ?? []} size={32} />
      </span>
    )
  }

  if (item.kind === "server") {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center">
        <ServerIcon
          id={item.serverId ?? item.id}
          name={item.label}
          initial={item.serverInitial ?? avatarInitial(item.label)}
          icon={item.serverIcon}
          size={32}
          className="rounded-lg"
        />
      </span>
    )
  }

  const iconClass = cn(
    "size-4 shrink-0 transition-colors duration-120",
    active ? "text-foreground" : "text-muted-foreground",
  )

  let glyph = <EntityIcon kind="text" className={iconClass} />
  if (item.kind === "forum") glyph = <EntityIcon kind="forum" className={iconClass} />
  else if (item.kind === "thread") glyph = <EntityIcon kind="thread" className={iconClass} />
  else if (item.id === "home:friends") glyph = <Users className={iconClass} aria-hidden="true" />
  else if (item.id === "home:machines") glyph = <Monitor className={iconClass} aria-hidden="true" />
  else if (item.id === "home:bots") glyph = <Bot className={iconClass} aria-hidden="true" />
  else if (item.id === "home:schedule") glyph = <CalendarDays className={iconClass} aria-hidden="true" />
  else if (item.id === "home:privacy") glyph = <Shield className={iconClass} aria-hidden="true" />

  return (
    <span className={cn(styles.leadingGlyph, "shrink-0")}>
      {glyph}
    </span>
  )
}

function QuickSwitcherRowMeta({ item }: { item: QuickSwitcherItem }) {
  if (item.kind === "channel" || item.kind === "forum" || item.kind === "thread") {
    const context = item.parentChannelName && item.subtitle
      ? `${item.subtitle} › ${item.parentChannelName}`
      : item.subtitle ?? item.parentChannelName
    if (!context) return null
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        {item.serverId && item.subtitle && (
          <ServerIcon
            id={item.serverId}
            name={item.subtitle}
            initial={item.serverInitial ?? avatarInitial(item.subtitle)}
            icon={item.serverIcon}
            size={14}
            className="shrink-0 rounded-sm"
          />
        )}
        <span className="truncate">{context}</span>
      </span>
    )
  }
  if (item.kind === "dm") {
    return <span className="truncate text-xs text-muted-foreground">Direct message</span>
  }
  if (item.kind === "group_dm") {
    const label = item.memberCount && item.memberCount > 0
      ? `Group · ${item.memberCount} members`
      : "Group chat"
    return <span className="truncate text-xs text-muted-foreground">{label}</span>
  }
  if (item.kind === "server") {
    return <span className="truncate text-xs text-muted-foreground">Server</span>
  }
  return <span className="truncate text-xs text-muted-foreground">Home</span>
}

function HighlightMatch({ text, query }: { text: string; query: string }) {
  const { tokens } = parseQuickSwitcherQuery(query)
  if (tokens.length === 0) return <>{text}</>

  const matched = new Set<number>()
  for (const token of tokens) {
    const res = fuzzyMatchField(text, token)
    if (!res) continue
    for (const idx of res.indices) matched.add(idx)
  }
  if (matched.size === 0) return <>{text}</>

  const segments: Array<{ value: string; hit: boolean }> = []
  let i = 0
  while (i < text.length) {
    const hit = matched.has(i)
    let j = i + 1
    while (j < text.length && matched.has(j) === hit) j += 1
    segments.push({ value: text.slice(i, j), hit })
    i = j
  }

  return (
    <>
      {segments.map((seg, idx) =>
        seg.hit ? (
          <span key={idx} className={styles.matchHit}>
            {seg.value}
          </span>
        ) : (
          <span key={idx}>{seg.value}</span>
        ),
      )}
    </>
  )
}

function QuickSwitcherPaletteBody({
  items,
  onSelect,
  onClose,
}: {
  items: readonly QuickSwitcherItem[]
  onSelect: (item: QuickSwitcherItem) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState("")
  const [activeIndex, setActiveIndex] = useState(0)
  const [inputFocused, setInputFocused] = useState(true)
  const [navigatingList, setNavigatingList] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const indicatorRef = useRef<HTMLDivElement>(null)
  const optionNodesRef = useRef(new Map<string, HTMLElement>())
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null)
  const touchScrollStartYRef = useRef<number | null>(null)

  const flatResults = useMemo(() => filterQuickSwitcherItems(items, query), [items, query])

  const clampedIndex = flatResults.length === 0 ? 0 : Math.min(activeIndex, flatResults.length - 1)
  const activeItem = flatResults[clampedIndex]

  useSlidingListIndicator(listboxRef, indicatorRef, optionNodesRef, activeItem?.id, flatResults)

  const handleSelect = useCallback((item: QuickSwitcherItem) => {
    onSelect(item)
    onClose()
  }, [onClose, onSelect])

  const scrollOptionIntoView = useCallback((index: number) => {
    const target = flatResults[index]
    if (!target) return
    const node = optionNodesRef.current.get(target.id)
    node?.scrollIntoView?.({ block: "nearest" })
  }, [flatResults])

  const handleOptionPointerMove = useCallback((index: number, clientX: number, clientY: number) => {
    const previous = lastPointerPosRef.current
    if (previous && previous.x === clientX && previous.y === clientY) return
    lastPointerPosRef.current = { x: clientX, y: clientY }
    setActiveIndex((current) => (current === index ? current : index))
  }, [])

  const applyPrefix = useCallback((prefix: string) => {
    setQuery((prev) => {
      const stripped = prev.replace(/^[/#@]\s*/, "")
      return `${prefix}${stripped}`
    })
    setActiveIndex(0)
    setNavigatingList(false)
    setInputFocused(true)
    inputRef.current?.focus()
  }, [])

  return (
    <>
      <DialogTitle className="sr-only">Quick Switcher</DialogTitle>
      <div className="shrink-0 px-3.5 pt-3.5 pb-2">
        <div
          data-slot="quick-switcher-search-well"
          data-focused={inputFocused && !navigatingList ? "true" : undefined}
          className={cn("flex h-11 items-center gap-2.5 px-3", styles.searchWell)}
        >
          <Search
            className={cn(
              "size-4.5 shrink-0 transition-colors duration-150",
              query ? "text-foreground" : "text-muted-foreground",
            )}
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            type="text"
            autoFocus
            role="combobox"
            aria-label="Jump to server, channel, or conversation"
            aria-expanded="true"
            aria-controls="quick-switcher-listbox"
            aria-activedescendant={activeItem ? `quick-switcher-opt-${activeItem.id}` : undefined}
            placeholder="Jump to server, channel, thread, @user…"
            value={query}
            onFocus={() => {
              setInputFocused(true)
              setNavigatingList(false)
            }}
            onBlur={() => setInputFocused(false)}
            onMouseDown={() => setNavigatingList(false)}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIndex(0)
              setNavigatingList(false)
            }}
            onKeyDown={(event) => {
              const legacyKeyCode = (event.nativeEvent as unknown as { keyCode?: number }).keyCode
              if (event.nativeEvent.isComposing || event.key === "Process" || legacyKeyCode === 229) return
              if (event.key === "ArrowDown") {
                event.preventDefault()
                setNavigatingList(true)
                const next = flatResults.length === 0 ? 0 : (clampedIndex + 1) % flatResults.length
                setActiveIndex(next)
                scrollOptionIntoView(next)
              } else if (event.key === "ArrowUp") {
                event.preventDefault()
                setNavigatingList(true)
                const next = flatResults.length === 0 ? 0 : (clampedIndex - 1 + flatResults.length) % flatResults.length
                setActiveIndex(next)
                scrollOptionIntoView(next)
              } else if (event.key === "Enter") {
                if (!activeItem) return
                event.preventDefault()
                handleSelect(activeItem)
              }
            }}
            className="h-9 min-w-0 flex-1 border-none bg-transparent px-0.5 text-base text-foreground caret-primary shadow-none outline-none placeholder:text-muted-foreground/60"
          />
          {query ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {flatResults.length > 0 && (
                <span className="font-mono text-xs text-muted-foreground/80 tabular-nums">
                  {flatResults.length}
                </span>
              )}
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                tooltip="Clear search"
                onClick={() => {
                  setQuery("")
                  setActiveIndex(0)
                  setNavigatingList(false)
                  setInputFocused(true)
                  inputRef.current?.focus()
                }}
              >
                <X className="size-3.5" aria-hidden="true" />
              </IconButton>
            </div>
          ) : (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Quick Switcher"
              className={cn(styles.keycap, styles.keycapButton, styles.desktopOnly, "shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-ring")}
            >
              ESC
            </button>
          )}
        </div>
      </div>

      <ScrollAreaRoot
        data-base-ui-swipe-ignore=""
        className="flex min-h-0 w-full min-w-0 flex-1 flex-col"
      >
        <ScrollAreaViewport
          onTouchStart={(event) => {
            touchScrollStartYRef.current = event.touches[0]?.clientY ?? null
          }}
          onTouchMove={(event) => {
            const startY = touchScrollStartYRef.current
            const touch = event.touches[0]
            if (startY === null || !touch) return
            if (Math.abs(touch.clientY - startY) > 8) {
              touchScrollStartYRef.current = null
              if (document.activeElement === inputRef.current) {
                inputRef.current?.blur()
              }
            }
          }}
          onTouchEnd={() => {
            touchScrollStartYRef.current = null
          }}
          onTouchCancel={() => {
            touchScrollStartYRef.current = null
          }}
          className="min-h-0 max-h-[min(24rem,calc(var(--app-overlay-safe-height,76dvh)-5.5rem))] w-full flex-1 touch-pan-y overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4 sm:max-h-[min(24rem,calc(var(--app-overlay-safe-height,76dvh)-7rem))]"
        >
          <ScrollAreaContent className="w-full min-w-0">
            {flatResults.length === 0 ? (
              <div className={cn("px-6 py-10 text-center", styles.sectionEnter)}>
                <p className="text-sm font-medium text-foreground">No matches</p>
                <p className="mt-2 text-xs text-muted-foreground">
                  No servers, channels, threads, or handles match “{query.trim()}”.
                </p>
              </div>
            ) : (
              <div
                ref={listboxRef}
                id="quick-switcher-listbox"
                role="listbox"
                aria-label="Quick Switcher results"
                className="relative flex w-full min-w-0 flex-col gap-0.5 px-2.5 pt-1 pb-2.5"
              >
                <div
                  ref={indicatorRef}
                  aria-hidden="true"
                  className={styles.activeIndicator}
                />
                {flatResults.map((item, index) => {
                  const active = index === clampedIndex
                  return (
                    <div
                      key={item.id}
                      ref={(node) => {
                        if (node) optionNodesRef.current.set(item.id, node)
                        else optionNodesRef.current.delete(item.id)
                      }}
                      id={`quick-switcher-opt-${item.id}`}
                      role="option"
                      aria-selected={active}
                      className="w-full min-w-0"
                    >
                      <button
                        type="button"
                        onPointerMove={(event) => {
                          if (event.pointerType === "touch") return
                          handleOptionPointerMove(index, event.clientX, event.clientY)
                        }}
                        onClick={() => handleSelect(item)}
                        className={cn(
                          styles.rowButton,
                          "flex min-h-13 w-full min-w-0 items-center gap-3 rounded-lg px-2.5 py-2 text-left outline-none sm:min-h-12",
                          active ? "text-foreground" : "text-foreground/85",
                        )}
                      >
                        <QuickSwitcherLeading item={item} active={active} />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex min-w-0 items-baseline gap-1.5">
                            <span className="min-w-0 truncate text-sm font-medium leading-snug">
                              <HighlightMatch text={item.label} query={query} />
                            </span>
                            {item.discriminator && (
                              <span className="shrink-0 font-mono text-xs text-muted-foreground/80">
                                #<HighlightMatch text={item.discriminator} query={query} />
                              </span>
                            )}
                          </span>
                          <QuickSwitcherRowMeta item={item} />
                        </span>
                        <span
                          data-slot="quick-switcher-kind-tag"
                          className={cn(styles.kindTag, "shrink-0")}
                        >
                          {KIND_LABELS[item.kind]}
                        </span>
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollAreaRoot>

      <div
        className={cn(
          styles.footerBar,
          "hidden shrink-0 items-center justify-between gap-4 px-4 py-2.5 text-xs text-muted-foreground sm:flex",
        )}
      >
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => applyPrefix("/")}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className={cn(styles.keycap, styles.keycapButton)}>/</span>
            <span>Channels</span>
          </button>
          <button
            type="button"
            onClick={() => applyPrefix("@")}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className={cn(styles.keycap, styles.keycapButton)}>@</span>
            <span>People</span>
          </button>
        </div>
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <kbd className={styles.keycap}>↑</kbd>
            <kbd className={styles.keycap}>↓</kbd>
            <span className="ml-0.5">Move</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <kbd className={styles.keycap}>↵</kbd>
            <span>Jump</span>
          </span>
        </div>
      </div>
    </>
  )
}

export function QuickSwitcherPalette({
  items,
  open = true,
  onSelect,
  onClose,
}: {
  items: readonly QuickSwitcherItem[]
  open?: boolean
  onSelect: (item: QuickSwitcherItem) => void
  onClose: () => void
}) {
  return (
    <Dialog open={open} swipeEnabled={false} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent
        data-slot="quick-switcher-dialog"
        data-alook="quick-switcher-dialog"
        showCloseButton={false}
        disableContentAnimation
        overlayClassName={cn("backdrop-blur-none", styles.backdrop)}
        className={cn(
          styles.surface,
          "top-3 flex translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl border-0 p-0 ring-0 sm:top-[14vh] sm:max-w-140",
        )}
      >
        <QuickSwitcherPaletteBody
          items={items}
          onSelect={onSelect}
          onClose={onClose}
        />
      </DialogContent>
    </Dialog>
  )
}

function ConnectedQuickSwitcherBody({ onClose }: { onClose: () => void }) {
  const router = useRouter()
  const servers = useCanonicalServersById()
  const dms = useDmProjection({ includePresence: false })
  const registry = useOptionalCommunityDbRegistry()
  const { directory } = useChannelRefDirectory(true)
  const accountId = registry?.accountId ?? null
  const recentSnapshot = useSyncExternalStore(
    subscribeNavigationMemory,
    () => (accountId ? readNavigationMemory(recentCommunityRoutesKey(accountId)) : null),
    () => null,
  )

  const navItems = useMemo<QuickSwitcherItem[]>(() => {
    const out: QuickSwitcherItem[] = []
    const seenChannels = new Set<string>()
    const channelsById = registry?.collections.channels

    if (channelsById) {
      for (const channel of channelsById.values()) {
        if (!channel.serverId) continue
        const server = servers.get(channel.serverId)
        if (!server) continue
        const recentAt = channel.lastMessageAt ? Date.parse(channel.lastMessageAt) : 0
        if (channel.type === "text" || channel.type === "forum") {
          if (!channel.name) continue
          seenChannels.add(channel.id)
          out.push({
            id: `ch:${channel.id}`,
            kind: channel.type === "forum" ? "forum" : "channel",
            label: channel.name,
            subtitle: server.name,
            href: channelHref(channel.serverId, channel.id),
            keywords: server.discriminator ? `${server.name}#${server.discriminator}` : undefined,
            serverId: server.id,
            serverInitial: avatarInitial(server.name),
            serverIcon: server.icon,
            recentAt: Number.isFinite(recentAt) ? recentAt : 0,
          })
        } else if (channel.type === "thread") {
          const parent = channel.parentChannelId ? channelsById.get(channel.parentChannelId) : undefined
          const opener = channel.parentMessageId
            ? registry.collections.messages.get(channel.parentMessageId)
            : undefined
          const title = (channel.name?.trim() || opener?.content?.replace(/\s+/g, " ").trim().slice(0, 72) || "")
          if (!title) continue
          seenChannels.add(channel.id)
          out.push({
            id: `th:${channel.id}`,
            kind: "thread",
            label: title,
            subtitle: server.name,
            parentChannelName: parent?.name ?? undefined,
            href: channelHref(channel.serverId, channel.id),
            keywords: server.discriminator ? `${server.name}#${server.discriminator}` : undefined,
            serverId: server.id,
            serverInitial: avatarInitial(server.name),
            serverIcon: server.icon,
            recentAt: Number.isFinite(recentAt) ? recentAt : 0,
          })
        }
      }
    }

    for (const dirServer of directory) {
      const server = servers.get(dirServer.id)
      const serverName = server?.name ?? dirServer.name
      const serverDisc = server?.discriminator ?? dirServer.discriminator
      for (const channel of dirServer.channels) {
        if (!channel.name || seenChannels.has(channel.id)) continue
        seenChannels.add(channel.id)
        out.push({
          id: `ch:${channel.id}`,
          kind: channel.type === "forum" ? "forum" : "channel",
          label: channel.name,
          subtitle: serverName,
          href: channelHref(dirServer.id, channel.id),
          keywords: serverDisc ? `${serverName}#${serverDisc}` : undefined,
          serverId: dirServer.id,
          serverInitial: avatarInitial(serverName),
          serverIcon: server?.icon,
        })
      }
    }

    for (const dm of dms ?? []) {
      const isGroup = dm.kind === "group_dm"
      const memberKeywords = dm.memberPreviews?.map((m) => m.name).join(" ") ?? ""
      const recentAt = dm.activityAt ? Date.parse(dm.activityAt) : 0
      out.push({
        id: `dm:${dm.id}`,
        kind: isGroup ? "group_dm" : "dm",
        label: dm.name,
        href: dmHref(dm.id),
        discriminator: !isGroup && dm.discriminator ? dm.discriminator : undefined,
        memberCount: isGroup ? dm.memberCount : undefined,
        keywords: [
          dm.discriminator ? `${dm.name}#${dm.discriminator} @${dm.name}#${dm.discriminator}` : `@${dm.name}`,
          memberKeywords,
        ].filter(Boolean).join(" "),
        avatar: dm.avatar,
        avatarSeed: dm.userId,
        memberPreviews: dm.memberPreviews,
        recentAt: Number.isFinite(recentAt) ? recentAt : 0,
      })
    }

    for (const server of servers.values()) {
      out.push({
        id: `server:${server.id}`,
        kind: "server",
        label: server.name,
        href: serverRootHref(server.id),
        discriminator: server.discriminator || undefined,
        keywords: server.discriminator ? `${server.name}#${server.discriminator}` : undefined,
        serverId: server.id,
        serverInitial: avatarInitial(server.name),
        serverIcon: server.icon,
      })
    }

    out.push(...HOME_ITEMS)

    const recentRoutes = accountId && recentSnapshot ? getRecentCommunityRoutes(accountId) : []
    if (recentRoutes.length > 0) {
      const rankByPath = new Map<string, number>()
      for (let i = 0; i < recentRoutes.length; i += 1) {
        rankByPath.set(recentRoutes[i]!, i)
      }
      return out.map((item) => {
        const key = footprintPathnameForItem(item)
        const rank = key ? rankByPath.get(key) : undefined
        return rank !== undefined ? { ...item, visitedRank: rank } : item
      })
    }
    return out
  }, [accountId, directory, dms, recentSnapshot, registry, servers])

  const handleSelect = useCallback((item: QuickSwitcherItem) => {
    const accountId = registry?.accountId
    if (accountId) {
      const key = footprintPathnameForItem(item)
      if (key) recordRecentCommunityRoute(accountId, key)
    }
    router.push(item.href)
  }, [registry, router])

  return (
    <QuickSwitcherPaletteBody
      items={navItems}
      onSelect={handleSelect}
      onClose={onClose}
    />
  )
}

export function QuickSwitcherDialog() {
  const preview = useCommunityPreviewNavigation()
  const [open, setOpen] = useState(false)
  const [rendered, setRendered] = useState(false)
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const captureFocusOrigin = useCallback(() => {
    if (typeof document === "undefined") return
    const active = document.activeElement
    returnFocusRef.current = active instanceof HTMLElement && active !== document.body && active !== document.documentElement
      ? active
      : null
  }, [])
  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) {
      captureFocusOrigin()
      setRendered(true)
    }
    setOpen(nextOpen)
  }, [captureFocusOrigin])
  const toggleOpen = useCallback(() => {
    setOpen((prev) => {
      const next = !prev
      if (next) {
        captureFocusOrigin()
        setRendered(true)
      }
      return next
    })
  }, [captureFocusOrigin])
  const openPalette = useCallback(() => {
    captureFocusOrigin()
    setRendered(true)
    setOpen(true)
  }, [captureFocusOrigin])
  useQuickSwitcherShortcut(!preview, toggleOpen, openPalette)

  if (preview) return null

  return (
    <Dialog
      open={open}
      swipeEnabled={false}
      onOpenChange={handleOpenChange}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) setRendered(false)
      }}
    >
      <DialogContent
        data-slot="quick-switcher-dialog"
        data-alook="quick-switcher-dialog"
        showCloseButton={false}
        disableContentAnimation
        finalFocus={(closeType) => (
          closeType === "keyboard" && returnFocusRef.current?.isConnected
            ? returnFocusRef.current
            : false
        )}
        overlayClassName={cn("backdrop-blur-none", styles.backdrop)}
        className={cn(
          styles.surface,
          "top-3 flex translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl border-0 p-0 ring-0 sm:top-[14vh] sm:max-w-140",
        )}
      >
        {rendered ? <ConnectedQuickSwitcherBody onClose={() => setOpen(false)} /> : null}
      </DialogContent>
    </Dialog>
  )
}
