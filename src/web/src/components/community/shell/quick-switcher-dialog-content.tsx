"use client"

import {
  memo, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type RefObject,
} from "react"
import { messagePreviewText } from "@alook/shared"
import { community_messages_picker_clear_search } from "#paraglide/messages/community_messages_picker_clear_search"
import { common_action_jump } from "#paraglide/messages/common_action_jump"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_state_retrying } from "#paraglide/messages/common_state_retrying"
import { seo_home_breadcrumb } from "#paraglide/messages/seo_home_breadcrumb"
import {
  community_shell_quick_switcher_close_aria,
} from "#paraglide/messages/community_shell_quick_switcher_close_aria"
import { community_shell_quick_switcher_dm } from "#paraglide/messages/community_shell_quick_switcher_dm"
import {
  community_shell_quick_switcher_error_title,
} from "#paraglide/messages/community_shell_quick_switcher_error_title"
import {
  community_shell_quick_switcher_filter_channels,
} from "#paraglide/messages/community_shell_quick_switcher_filter_channels"
import {
  community_shell_quick_switcher_filter_people,
} from "#paraglide/messages/community_shell_quick_switcher_filter_people"
import {
  community_shell_quick_switcher_hint_move,
} from "#paraglide/messages/community_shell_quick_switcher_hint_move"
import {
  community_shell_quick_switcher_input_aria,
} from "#paraglide/messages/community_shell_quick_switcher_input_aria"
import {
  community_shell_quick_switcher_input_placeholder,
} from "#paraglide/messages/community_shell_quick_switcher_input_placeholder"
import {
  community_shell_quick_switcher_loading_desc,
} from "#paraglide/messages/community_shell_quick_switcher_loading_desc"
import {
  community_shell_quick_switcher_loading_title,
} from "#paraglide/messages/community_shell_quick_switcher_loading_title"
import { community_shell_quick_switcher_new_tab } from "#paraglide/messages/community_shell_quick_switcher_new_tab"
import {
  community_shell_quick_switcher_no_matches_desc,
} from "#paraglide/messages/community_shell_quick_switcher_no_matches_desc"
import {
  community_shell_quick_switcher_no_matches_title,
} from "#paraglide/messages/community_shell_quick_switcher_no_matches_title"
import {
  community_shell_quick_switcher_partial_error,
} from "#paraglide/messages/community_shell_quick_switcher_partial_error"
import {
  community_shell_quick_switcher_results_aria,
} from "#paraglide/messages/community_shell_quick_switcher_results_aria"
import { community_shell_quick_switcher_title } from "#paraglide/messages/community_shell_quick_switcher_title"
import { community_shell_spotlight_whats_new } from "#paraglide/messages/community_shell_spotlight_whats_new"
import {
  community_shell_spotlight_whats_new_keywords,
} from "#paraglide/messages/community_shell_spotlight_whats_new_keywords"
import { tools_mcp_server_trigger } from "#paraglide/messages/tools_mcp_server_trigger"
import { QueryClient, QueryClientContext, QueryClientProvider } from "@tanstack/react-query"
import { useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { cancelAnalyticsTimer, startAnalyticsTimer } from "@/lib/analytics-foundation"
import { isImeConfirming } from "@/lib/ime"
import { Bot, CalendarDays, Monitor, Search, Shield, Tag, Users, X } from "@/components/icons/lucide"
import { AlookLogoMark } from "@/components/brand/alook-logo-mark"
import { Avatar } from "@/components/community/community-avatar"
import { EntityIcon } from "@/components/community/entity-icon"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { ServerIcon } from "@/components/community/server-icon"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaRoot, ScrollAreaViewport, ScrollAreaContent, ScrollBar } from "@/components/ui/scroll-area"
import { useDms } from "@/hooks/community/use-dms"
import { openFeatureSpotlightModal } from "@/hooks/community/use-community-dialog-triggers"
import { useLatestFeatureSpotlight } from "@/hooks/community/use-feature-spotlight"
import { useAnalyticsOpenTimer, useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { useDeferredOptionScroll, useProgressiveRenderLimit } from "@/hooks/use-deferred-mount"
import { useSlidingListIndicator } from "@/hooks/use-sliding-list-indicator"
import { useChannelRefDirectory } from "@/hooks/community/use-channel-ref-directory"
import {
  useCanonicalServersById, useDmProjection, useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import { avatarInitial } from "@/lib/community/media/avatar"
import { channelHref, dmHref, serverRootHref } from "@/lib/community/navigation/community-route"
import {
  getRecentCommunityRoutes, recentCommunityRoutesKey, recordRecentCommunityRoute,
} from "@/lib/community/navigation/last-community-route"
import { readNavigationMemory, subscribeNavigationMemory } from "@/lib/community/navigation/navigation-memory"
import { cn } from "@/lib/utils"
import {
  computeHighlightSegments, createWhatsNewQuickSwitcherItem, filterQuickSwitcherItems,
  footprintPathnameForItem, formatQuickSwitcherGroupMeta, getHomeItems, getKindLabel,
  parseQuickSwitcherQuery, WHATS_NEW_QUICK_SWITCHER_ID, type QuickSwitcherItem,
} from "./quick-switcher-model"
import styles from "./quick-switcher-dialog.module.css"

export { filterQuickSwitcherItems }
export type { QuickSwitcherItem }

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
  if (item.kind === "forum") {
    glyph = <EntityIcon kind="forum" className={iconClass} />
  } else if (item.kind === "thread") {
    glyph = <EntityIcon kind="thread" className={iconClass} />
  } else if (item.id === "home:friends") {
    glyph = <Users className={iconClass} aria-hidden="true" />
  } else if (item.id === "home:machines") {
    glyph = <Monitor className={iconClass} aria-hidden="true" />
  } else if (item.id === "home:bots") {
    glyph = <Bot className={iconClass} aria-hidden="true" />
  } else if (item.id === "home:schedule") {
    glyph = <CalendarDays className={iconClass} aria-hidden="true" />
  } else if (item.id === "home:privacy") {
    glyph = <Shield className={iconClass} aria-hidden="true" />
  } else if (item.id === WHATS_NEW_QUICK_SWITCHER_ID) {
    glyph = <Tag className={iconClass} aria-hidden="true" />
  }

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
    return (
      <span className="truncate text-xs text-muted-foreground">
        {community_shell_quick_switcher_dm()}
      </span>
    )
  }
  if (item.kind === "group_dm") {
    const label = formatQuickSwitcherGroupMeta(item.memberCount)
    return <span className="truncate text-xs text-muted-foreground">{label}</span>
  }
  if (item.kind === "server") {
    return (
      <span className="truncate text-xs text-muted-foreground">
        {tools_mcp_server_trigger()}
      </span>
    )
  }
  return <span className="truncate text-xs text-muted-foreground">{item.subtitle ?? seo_home_breadcrumb()}</span>
}

const HighlightMatch = memo(function HighlightMatch({
  text,
  tokens,
}: {
  text: string
  tokens: readonly string[]
}) {
  const segments = computeHighlightSegments(text, tokens)
  if (!segments) return <>{text}</>
  return (
    <>
      {segments.map((seg, idx) =>
        seg.hit ? (
          <span key={idx} className={styles.matchHit}>
            {seg.value}
          </span>
        ) : (
          seg.value
        ),
      )}
    </>
  )
})

const QuickSwitcherOptionRow = memo(function QuickSwitcherOptionRow({
  item,
  index,
  active,
  tokens,
  registerNode,
  onPointerMoveItem,
  onSelectItem,
}: {
  item: QuickSwitcherItem
  index: number
  active: boolean
  tokens: readonly string[]
  registerNode: (id: string, node: HTMLElement | null) => void
  onPointerMoveItem: (index: number, clientX: number, clientY: number) => void
  onSelectItem: (item: QuickSwitcherItem) => void
}) {
  const bindNode = useCallback(
    (node: HTMLDivElement | null) => registerNode(item.id, node),
    [item.id, registerNode],
  )
  return (
    <div
      ref={bindNode}
      id={`quick-switcher-opt-${item.id}`}
      role="option"
      aria-selected={active}
      className="w-full min-w-0"
    >
      <button
        type="button"
        onPointerMove={(event) => {
          if (event.pointerType === "touch") return
          onPointerMoveItem(index, event.clientX, event.clientY)
        }}
        onClick={() => onSelectItem(item)}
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
              <HighlightMatch text={item.label} tokens={tokens} />
            </span>
            {item.discriminator && (
              <span className="shrink-0 font-mono text-xs text-muted-foreground/80">
                #<HighlightMatch text={item.discriminator} tokens={tokens} />
              </span>
            )}
          </span>
          <QuickSwitcherRowMeta item={item} />
        </span>
        <span
          data-slot="quick-switcher-kind-tag"
          className={cn(styles.kindTag, "shrink-0")}
        >
          {getKindLabel(item.kind)}
        </span>
      </button>
    </div>
  )
})

// Mount the visible rows synchronously, then hydrate up to the viewport cap
// (7-8 rows fit in the 24rem list) in small animation-frame chunks so open,
// fuzzy-filter keystrokes, and Escape close stay safely under 25% style recalc.
const QUICK_SWITCHER_INITIAL_RENDER_LIMIT = 6
const QUICK_SWITCHER_FILTERED_INITIAL_LIMIT = 4
const QUICK_SWITCHER_SETTLED_RENDER_LIMIT = 8
const QUICK_SWITCHER_FILTERED_SETTLED_LIMIT = 8
const QUICK_SWITCHER_SETTLED_STEP = 2
const QUICK_SWITCHER_RENDER_STEP = 12

type QuickSwitcherAsyncStatus = {
  loading: boolean
  error: boolean
  retrying?: boolean
  onRetry?: () => void
}

function QuickSwitcherPaletteBody({
  items,
  asyncStatus,
  inputRef: externalInputRef,
  onSelect,
  onClose,
}: {
  items: readonly QuickSwitcherItem[]
  asyncStatus?: QuickSwitcherAsyncStatus
  inputRef?: RefObject<HTMLInputElement | null>
  onSelect: (item: QuickSwitcherItem) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState("")
  const [querySeq, setQuerySeq] = useState(0)
  const querySeqRef = useRef(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const [inputFocused, setInputFocused] = useState(true)
  const [navigatingList, setNavigatingList] = useState(false)
  const localInputRef = useRef<HTMLInputElement>(null)
  const inputRef = externalInputRef ?? localInputRef
  const listboxRef = useRef<HTMLDivElement>(null)
  const indicatorRef = useRef<HTMLDivElement>(null)
  const optionNodesRef = useRef(new Map<string, HTMLElement>())
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null)
  const touchScrollStartYRef = useRef<number | null>(null)

  const parsedQuery = useMemo(() => parseQuickSwitcherQuery(query), [query])
  const flatResults = useMemo(() => filterQuickSwitcherItems(items, query), [items, query])

  const clampedIndex = flatResults.length === 0 ? 0 : Math.min(activeIndex, flatResults.length - 1)
  const activeItem = flatResults[clampedIndex]
  const isFilteredQuery = parsedQuery.raw.length > 0
  const { effectiveLimit: effectiveRenderLimit, expandBy: expandRenderLimit } = useProgressiveRenderLimit(
    query,
    flatResults.length,
    isFilteredQuery ? QUICK_SWITCHER_FILTERED_INITIAL_LIMIT : QUICK_SWITCHER_INITIAL_RENDER_LIMIT,
    isFilteredQuery ? QUICK_SWITCHER_FILTERED_SETTLED_LIMIT : QUICK_SWITCHER_SETTLED_RENDER_LIMIT,
    QUICK_SWITCHER_SETTLED_STEP,
    clampedIndex + 3,
  )
  const visibleResults = useMemo(
    () => (effectiveRenderLimit >= flatResults.length ? flatResults : flatResults.slice(0, effectiveRenderLimit)),
    [effectiveRenderLimit, flatResults],
  )
  const visibleResultsKey = useMemo(
    () => visibleResults.map((item) => item.id).join("\0"),
    [visibleResults],
  )

  useSlidingListIndicator(listboxRef, indicatorRef, optionNodesRef, activeItem?.id, visibleResultsKey)
  useAnalyticsOpenTimer("search.query", true)
  useFinishAnalyticsTimerOnPaint(
    "search.query",
    isFilteredQuery && querySeq > 0,
    String(querySeq),
    { matchId: String(querySeq) },
  )

  const recordSearchQueryChange = useCallback((nextValue: string) => {
    if (nextValue.trim().length > 0) {
      const nextSeq = ++querySeqRef.current
      startAnalyticsTimer("search.query", "search.query", {
        surface: "quick_switcher",
        target: "warm",
        matchId: String(nextSeq),
        emitPhaseSpans: false,
      })
      setQuerySeq(nextSeq)
    } else {
      cancelAnalyticsTimer("search.query")
    }
  }, [])

  const registerOptionNode = useCallback((id: string, node: HTMLElement | null) => {
    if (node) optionNodesRef.current.set(id, node)
    else optionNodesRef.current.delete(id)
  }, [])

  const handleSelect = useCallback((item: QuickSwitcherItem) => {
    onSelect(item)
    onClose()
  }, [onClose, onSelect])

  const scrollOptionById = useDeferredOptionScroll(optionNodesRef)
  const scrollOptionIntoView = useCallback((index: number) => {
    const target = flatResults[index]
    if (!target) return
    scrollOptionById(target.id)
  }, [flatResults, scrollOptionById])

  const handleOptionPointerMove = useCallback((index: number, clientX: number, clientY: number) => {
    const previous = lastPointerPosRef.current
    if (previous && previous.x === clientX && previous.y === clientY) return
    lastPointerPosRef.current = { x: clientX, y: clientY }
    setActiveIndex((current) => (current === index ? current : index))
  }, [])

  const applyPrefix = useCallback((prefix: string) => {
    const stripped = query.replace(/^[/#@]\s*/, "")
    const nextValue = `${prefix}${stripped}`
    setQuery(nextValue)
    recordSearchQueryChange(nextValue)
    setActiveIndex(0)
    setNavigatingList(false)
    setInputFocused(true)
    inputRef.current?.focus()
  }, [inputRef, query, recordSearchQueryChange])

  return (
    <>
      <DialogTitle className="sr-only">{community_shell_quick_switcher_title()}</DialogTitle>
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
            role="combobox"
            aria-label={community_shell_quick_switcher_input_aria()}
            aria-expanded="true"
            aria-controls="quick-switcher-listbox"
            aria-activedescendant={activeItem ? `quick-switcher-opt-${activeItem.id}` : undefined}
            placeholder={community_shell_quick_switcher_input_placeholder()}
            value={query}
            onFocus={() => {
              setInputFocused(true)
              setNavigatingList(false)
            }}
            onBlur={() => setInputFocused(false)}
            onMouseDown={() => setNavigatingList(false)}
            onChange={(event) => {
              const nextValue = event.target.value
              setQuery(nextValue)
              recordSearchQueryChange(nextValue)
              setActiveIndex(0)
              setNavigatingList(false)
            }}
            onKeyDown={(event) => {
              if (isImeConfirming(event)) return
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
            className="alook-touch-input h-9 min-w-0 flex-1 max-sm:min-h-11 pointer-coarse:min-h-11 border-none bg-transparent px-0.5 text-base text-foreground caret-primary shadow-none outline-none placeholder:text-muted-foreground/60"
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
                tooltip={community_messages_picker_clear_search()}
                onClick={() => {
                  setQuery("")
                  recordSearchQueryChange("")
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
              aria-label={community_shell_quick_switcher_close_aria()}
              className={cn(
                styles.keycap,
                styles.keycapButton,
                styles.desktopOnly,
                "shrink-0 outline-none",
              )}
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
          onScroll={(event) => {
            if (effectiveRenderLimit >= flatResults.length) return
            const el = event.currentTarget
            if (el.scrollTop + el.clientHeight >= el.scrollHeight - 120) {
              expandRenderLimit(QUICK_SWITCHER_RENDER_STEP)
            }
          }}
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
              asyncStatus?.loading ? (
                <div role="status" aria-busy="true" data-slot="quick-switcher-loading" className={cn("px-6 py-10 text-center", styles.sectionEnter)}>
                  <p className="text-sm font-medium text-foreground">
                    {community_shell_quick_switcher_loading_title()}
                  </p>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {community_shell_quick_switcher_loading_desc()}
                  </p>
                </div>
              ) : asyncStatus?.error ? (
                <div role="alert" data-slot="quick-switcher-error" className={cn("flex flex-col items-center gap-3 px-6 py-10 text-center", styles.sectionEnter)}>
                  <p className="text-sm font-medium text-foreground">
                    {community_shell_quick_switcher_error_title()}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {community_shell_quick_switcher_partial_error()}
                  </p>
                  {asyncStatus.onRetry && (
                    <Button type="button" variant="outline" size="sm" disabled={asyncStatus.retrying} onClick={asyncStatus.onRetry}>
                      {asyncStatus.retrying ? common_state_retrying() : common_action_retry()}
                    </Button>
                  )}
                </div>
              ) : (
                <div className={cn("px-6 py-10 text-center", styles.sectionEnter)}>
                  <p className="text-sm font-medium text-foreground">
                    {community_shell_quick_switcher_no_matches_title()}
                  </p>
                  <p className="mt-2 text-xs text-muted-foreground">
                    {community_shell_quick_switcher_no_matches_desc({ query: query.trim() })}
                  </p>
                </div>
              )
            ) : (
              <div
                ref={listboxRef}
                id="quick-switcher-listbox"
                role="listbox"
                aria-label={community_shell_quick_switcher_results_aria()}
                className="relative flex w-full min-w-0 flex-col gap-0.5 px-2.5 pt-1 pb-2.5"
              >
                <div
                  ref={indicatorRef}
                  aria-hidden="true"
                  className={styles.activeIndicator}
                />
                {visibleResults.map((item, index) => (
                  <QuickSwitcherOptionRow
                    key={item.id}
                    item={item}
                    index={index}
                    active={index === clampedIndex}
                    tokens={parsedQuery.tokens}
                    registerNode={registerOptionNode}
                    onPointerMoveItem={handleOptionPointerMove}
                    onSelectItem={handleSelect}
                  />
                ))}
              </div>
            )}
            {flatResults.length > 0 && asyncStatus?.error && asyncStatus.onRetry && (
              <div role="alert" data-slot="quick-switcher-partial-error" className="mx-2.5 mb-2.5 flex items-center justify-between gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <span>{community_shell_quick_switcher_partial_error()}</span>
                <Button
                  type="button" variant="ghost" size="sm" disabled={asyncStatus.retrying} onClick={asyncStatus.onRetry}
                  className="min-w-11 px-2 text-xs text-destructive hover:bg-destructive/12 hover:text-destructive sm:min-w-0"
                >
                  {asyncStatus.retrying ? common_state_retrying() : common_action_retry()}
                </Button>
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
            <span>{community_shell_quick_switcher_filter_channels()}</span>
          </button>
          <button
            type="button"
            onClick={() => applyPrefix("@")}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-sm text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className={cn(styles.keycap, styles.keycapButton)}>@</span>
            <span>{community_shell_quick_switcher_filter_people()}</span>
          </button>
        </div>
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <kbd className={styles.keycap}>↑</kbd>
            <kbd className={styles.keycap}>↓</kbd>
            <span className="ml-0.5">{community_shell_quick_switcher_hint_move()}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <kbd className={styles.keycap}>↵</kbd>
            <span>{common_action_jump()}</span>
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
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <Dialog open={open} swipeEnabled={false} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent
        data-slot="quick-switcher-dialog"
        data-alook="quick-switcher-dialog"
        showCloseButton={false}
        disableContentAnimation
        initialFocus={inputRef}
        overlayClassName={cn("backdrop-blur-none", styles.backdrop)}
        className={cn(
          styles.surface,
          "top-3 flex translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl border-0 p-0 ring-0 sm:top-[14vh] sm:max-w-140",
        )}
      >
        <QuickSwitcherPaletteBody
          items={items}
          inputRef={inputRef}
          onSelect={onSelect}
          onClose={onClose}
        />
      </DialogContent>
    </Dialog>
  )
}

function ConnectedQuickSwitcherBody({
  openInNewTab = false,
  inputRef,
  onClose,
}: {
  openInNewTab?: boolean
  inputRef?: RefObject<HTMLInputElement | null>
  onClose: () => void
}) {
  const router = useRouter()
  const desktopTabs = useOptionalDesktopTabActions()
  const servers = useCanonicalServersById()
  const registry = useOptionalCommunityDbRegistry()
  const dmsQuery = useDms(true)
  const latestSpotlight = useLatestFeatureSpotlight(true)
  const dms = useDmProjection({ includePresence: false })
  const channelRefDirectory = useChannelRefDirectory(true)
  const { directory, refetch: refetchDirectory } = channelRefDirectory
  const refetchDms = dmsQuery.refetch
  const directoryLoading = Boolean(channelRefDirectory.isLoading)
  const directoryError = Boolean(channelRefDirectory.isError)
  const dmsLoading = Boolean(registry) && !dmsQuery.isDisplayReady && !dmsQuery.isInitialError && dmsQuery.isPending && dmsQuery.fetchStatus !== "idle"
  const dmsError = Boolean(registry) && dmsQuery.isInitialError
  const onRetrySources = useCallback(() => {
    if (directoryError) void refetchDirectory?.({ cancelRefetch: false })
    if (dmsError) void refetchDms({ cancelRefetch: false })
  }, [directoryError, dmsError, refetchDirectory, refetchDms])
  const asyncStatus = useMemo<QuickSwitcherAsyncStatus>(() => ({
    loading: directoryLoading || dmsLoading,
    error: directoryError || dmsError,
    retrying: Boolean(channelRefDirectory.isFetching || dmsQuery.isFetching),
    onRetry: onRetrySources,
  }), [channelRefDirectory.isFetching, directoryError, directoryLoading, dmsError, dmsLoading, dmsQuery.isFetching, onRetrySources])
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
          const title = channel.name?.trim() || (opener ? messagePreviewText(opener, { maxLineLength: 72 }) : "")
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

    out.push(...getHomeItems())
    if (latestSpotlight) {
      out.push(createWhatsNewQuickSwitcherItem(
        latestSpotlight.releaseVersion,
        community_shell_spotlight_whats_new(),
        community_shell_spotlight_whats_new_keywords(),
      ))
    }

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
  }, [accountId, directory, dms, latestSpotlight, recentSnapshot, registry, servers])

  const handleSelect = useCallback((item: QuickSwitcherItem) => {
    if (item.id === WHATS_NEW_QUICK_SWITCHER_ID) {
      onClose()
      openFeatureSpotlightModal()
      return
    }
    const currentAccountId = registry?.accountId
    if (currentAccountId) {
      const key = footprintPathnameForItem(item)
      if (key) recordRecentCommunityRoute(currentAccountId, key)
    }
    if (openInNewTab && desktopTabs) {
      desktopTabs.openInTab(item.href, { activate: true })
      return
    }
    router.push(item.href)
  }, [desktopTabs, onClose, openInNewTab, registry, router])

  return (
    <QuickSwitcherPaletteBody
      items={navItems}
      asyncStatus={asyncStatus}
      inputRef={inputRef}
      onSelect={handleSelect}
      onClose={onClose}
    />
  )
}

export function QuickSwitcherDialogContent({
  open,
  rendered,
  returnFocusRef,
  onOpenChange,
  onOpenChangeComplete,
  openInNewTab = false,
}: {
  open: boolean
  rendered: boolean
  returnFocusRef: RefObject<HTMLElement | null>
  onOpenChange: (nextOpen: boolean) => void
  onOpenChangeComplete: (nextOpen: boolean) => void
  openInNewTab?: boolean
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  useFinishAnalyticsTimerOnPaint(
    "quick_switcher.open",
    open && rendered,
    openInNewTab ? "new_tab" : "palette",
    { chunkReady: open && rendered },
  )
  const existingQueryClient = useContext(QueryClientContext)
  const [fallbackQueryClient] = useState(() => (existingQueryClient ? null : new QueryClient({ defaultOptions: { queries: { retry: false } } })))
  const body = (
    <ConnectedQuickSwitcherBody
      openInNewTab={openInNewTab}
      inputRef={inputRef}
      onClose={() => onOpenChange(false)}
    />
  )
  const wrappedBody = existingQueryClient ? body : <QueryClientProvider client={fallbackQueryClient!}>{body}</QueryClientProvider>

  return (
    <Dialog
      open={open}
      swipeEnabled={false}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
    >
      <DialogContent
        data-slot="quick-switcher-dialog"
        data-alook="quick-switcher-dialog"
        data-new-tab={openInNewTab ? "true" : undefined}
        showCloseButton={false}
        disableContentAnimation
        initialFocus={inputRef}
        finalFocus={(closeType) => (
          closeType === "keyboard" && returnFocusRef.current?.isConnected
            ? returnFocusRef.current
            : false
        )}
        overlayClassName={cn("backdrop-blur-none", styles.backdrop, openInNewTab && "top-(--app-shell-top)! bg-background! *:data-[slot=app-edge-fade]:hidden")}
        className={cn(
          styles.surface,
          openInNewTab
            ? "top-[7vh] flex max-h-[calc(100%-2rem)] translate-y-0 flex-col items-center gap-6 overflow-visible border-0 bg-transparent p-0 shadow-none ring-0 sm:top-[10vh] sm:max-w-140"
            : "top-3 flex translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl border-0 p-0 ring-0 sm:top-[14vh] sm:max-w-140",
        )}
      >
        {rendered && (openInNewTab ? (
          <>
            <div className="flex shrink-0 flex-col items-center gap-2.5 select-none">
              <AlookLogoMark className="size-11" aria-hidden="true" />
              <h2
                className="text-2xl font-semibold tracking-tight text-foreground"
                style={{ fontFamily: "var(--font-brand)" }}
              >
                {community_shell_quick_switcher_new_tab()}
              </h2>
            </div>
            <div data-slot="new-tab-surface" className="flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-2xl">
              {wrappedBody}
            </div>
          </>
        ) : wrappedBody)}
      </DialogContent>
    </Dialog>
  )
}
