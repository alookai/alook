"use client"

import {
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react"
import { QueryClientContext } from "@tanstack/react-query"
import { useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import {
  Bot,
  CalendarDays,
  Monitor,
  Pointer,
  Search,
  Shield,
  Users,
  X,
} from "@/components/icons/lucide"
import { AlookLogoMark } from "@/components/brand/alook-logo-mark"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Avatar } from "@/components/community/community-avatar"
import { EntityIcon } from "@/components/community/entity-icon"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { ServerIcon } from "@/components/community/server-icon"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaRoot, ScrollAreaViewport, ScrollAreaContent, ScrollBar } from "@/components/ui/scroll-area"
import { useDms } from "@/hooks/community/use-dms"
import { useWorkThreads } from "@/hooks/community/use-work-threads"
import { useDeferredOptionScroll, useProgressiveRenderLimit } from "@/hooks/use-deferred-mount"
import { useSlidingListIndicator } from "@/hooks/use-sliding-list-indicator"
import { useChannelRefDirectory } from "@/hooks/community/use-channel-ref-directory"
import {
  useCanonicalServersById,
  useDmProjection,
  useOptionalCommunityDbRegistry,
} from "@/lib/community-db/projections"
import type { MachinesResponse } from "@/lib/community/bots/machines"
import { avatarInitial } from "@/lib/community/media/avatar"
import { channelHref, dmHref, serverRootHref } from "@/lib/community/navigation/community-route"
import {
  getRecentCommunityRoutes,
  recentCommunityRoutesKey,
  recordRecentCommunityRoute,
} from "@/lib/community/navigation/last-community-route"
import { setLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import { readNavigationMemory, subscribeNavigationMemory } from "@/lib/community/navigation/navigation-memory"
import type { WorkThreadsListData } from "@/lib/community/ws/work-events"
import { communityKeys } from "@/lib/query-keys"
import { cn } from "@/lib/utils"
import {
  buildWorkThreadQuickSwitcherItems,
  filterQuickSwitcherItems,
  footprintPathnameForItem,
  fuzzyMatchField,
  hasKnownWorkProviderLogo,
  HOME_ITEMS,
  KIND_LABELS,
  parseQuickSwitcherQuery,
  workRuntimeDisplayName,
  workThreadStatusLabel,
  type QuickSwitcherItem,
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
  if (item.kind === "work_thread") {
    glyph = hasKnownWorkProviderLogo(item.workRuntime)
      ? <ProviderLogo provider={item.workRuntime!} className="size-4 shrink-0" />
      : <Pointer className={iconClass} aria-hidden="true" />
  } else if (item.kind === "forum") {
    glyph = <EntityIcon kind="forum" className={iconClass} />
  } else if (item.kind === "thread") {
    glyph = <EntityIcon kind="thread" className={iconClass} />
  } else if (item.id === "home:threads") {
    glyph = <Pointer className={iconClass} aria-hidden="true" />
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
  }

  return (
    <span className={cn(styles.leadingGlyph, "shrink-0")}>
      {glyph}
    </span>
  )
}

function QuickSwitcherRowMeta({ item }: { item: QuickSwitcherItem }) {
  if (item.kind === "work_thread") {
    const statusLabel = workThreadStatusLabel(item.workStatus)
    const details = [
      item.archived ? "Archived" : undefined,
      item.subtitle,
      item.gitBranch,
    ].filter((part): part is string => Boolean(part))
    const detailText = details.length > 0
      ? details.join(" · ")
      : item.workRuntime
        ? workRuntimeDisplayName(item.workRuntime)
        : "Work thread"

    return (
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        {statusLabel && (
          <span
            data-slot="quick-switcher-work-status"
            className={cn(
              "shrink-0 font-medium",
              item.workStatus === "waiting_input" ? "text-warning" : "text-(--status-online)",
            )}
          >
            {statusLabel}
          </span>
        )}
        {statusLabel && detailText && <span aria-hidden="true" className="shrink-0">·</span>}
        {detailText && <span className="truncate">{detailText}</span>}
      </span>
    )
  }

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
  return <span className="truncate text-xs text-muted-foreground">{item.subtitle ?? "Home"}</span>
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
          seg.value
        ),
      )}
    </>
  )
}

// Mount the visible rows synchronously, then hydrate up to the viewport cap
// (7-8 rows fit in the 24rem list) in small animation-frame chunks so open,
// fuzzy-filter keystrokes, and Escape close stay safely under 25% style recalc.
const QUICK_SWITCHER_INITIAL_RENDER_LIMIT = 8
const QUICK_SWITCHER_FILTERED_INITIAL_LIMIT = 4
const QUICK_SWITCHER_SETTLED_RENDER_LIMIT = 12
const QUICK_SWITCHER_FILTERED_SETTLED_LIMIT = 8
const QUICK_SWITCHER_SETTLED_STEP = 4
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
  onSelect,
  onClose,
}: {
  items: readonly QuickSwitcherItem[]
  asyncStatus?: QuickSwitcherAsyncStatus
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
  const isFilteredQuery = query.trim().length > 0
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

  useSlidingListIndicator(listboxRef, indicatorRef, optionNodesRef, activeItem?.id, visibleResults)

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
                  <p className="text-sm font-medium text-foreground">Loading results…</p>
                  <p className="mt-2 text-xs text-muted-foreground">Fetching channels, direct messages, and threads.</p>
                </div>
              ) : asyncStatus?.error ? (
                <div role="alert" data-slot="quick-switcher-error" className={cn("flex flex-col items-center gap-3 px-6 py-10 text-center", styles.sectionEnter)}>
                  <p className="text-sm font-medium text-foreground">Couldn&apos;t load all results</p>
                  <p className="text-xs text-muted-foreground">Some channels, direct messages, or threads failed to load.</p>
                  {asyncStatus.onRetry && (
                    <Button type="button" variant="outline" size="sm" disabled={asyncStatus.retrying} onClick={asyncStatus.onRetry}>
                      {asyncStatus.retrying ? "Retrying…" : "Retry"}
                    </Button>
                  )}
                </div>
              ) : (
                <div className={cn("px-6 py-10 text-center", styles.sectionEnter)}>
                  <p className="text-sm font-medium text-foreground">No matches</p>
                  <p className="mt-2 text-xs text-muted-foreground">
                    No servers, channels, threads, or handles match “{query.trim()}”.
                  </p>
                </div>
              )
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
                {visibleResults.map((item, index) => {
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
                {asyncStatus?.error && asyncStatus.onRetry && (
                  <div role="alert" data-slot="quick-switcher-partial-error" className="mt-1 flex items-center justify-between gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    <span>Some channels, DMs, or threads couldn&apos;t load</span>
                    <Button type="button" variant="ghost" size="sm" disabled={asyncStatus.retrying} className="h-7 px-2 text-xs text-destructive hover:bg-destructive/12 hover:text-destructive" onClick={asyncStatus.onRetry}>
                      {asyncStatus.retrying ? "Retrying…" : "Retry"}
                    </Button>
                  </div>
                )}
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

type QuickSwitcherDmsStatus = { loading: boolean; error: boolean; fetching: boolean; refetch?: () => void }
const IDLE_DMS_STATUS: QuickSwitcherDmsStatus = { loading: false, error: false, fetching: false }

type ConnectedQuickSwitcherBodyProps = {
  workThreadsData: WorkThreadsListData | undefined
  workThreadsLoading?: boolean
  workThreadsError?: boolean
  workThreadsFetching?: boolean
  onRetryWorkThreads?: () => void
  onSelectThreads?: () => void
  onSelectWorkThread?: (channelId: string) => void
  openInNewTab?: boolean
  onClose: () => void
}

function ConnectedQuickSwitcherWithDms(props: ConnectedQuickSwitcherBodyProps) {
  const registry = useOptionalCommunityDbRegistry()
  const dmsQuery = useDms(true)
  const retryDms = useCallback(() => { void dmsQuery.refetch({ cancelRefetch: false }) }, [dmsQuery])
  const dmsStatus = useMemo<QuickSwitcherDmsStatus>(() => ({
    loading: Boolean(registry) && !dmsQuery.isDisplayReady && !dmsQuery.isInitialError && dmsQuery.isPending,
    error: Boolean(registry) && dmsQuery.isInitialError,
    fetching: dmsQuery.isFetching,
    refetch: retryDms,
  }), [dmsQuery.isDisplayReady, dmsQuery.isFetching, dmsQuery.isInitialError, dmsQuery.isPending, registry, retryDms])
  return <ConnectedQuickSwitcherInner {...props} dmsStatus={dmsStatus} />
}

function ConnectedQuickSwitcherBody(props: ConnectedQuickSwitcherBodyProps) {
  return useContext(QueryClientContext)
    ? <ConnectedQuickSwitcherWithDms {...props} />
    : <ConnectedQuickSwitcherInner {...props} dmsStatus={IDLE_DMS_STATUS} />
}

function ConnectedQuickSwitcherInner({
  workThreadsData, workThreadsLoading = false, workThreadsError = false, workThreadsFetching = false,
  onRetryWorkThreads, dmsStatus, onSelectThreads, onSelectWorkThread, openInNewTab = false, onClose,
}: ConnectedQuickSwitcherBodyProps & { dmsStatus: QuickSwitcherDmsStatus }) {
  const router = useRouter()
  const desktopTabs = useOptionalDesktopTabActions()
  const queryClient = useContext(QueryClientContext)
  const servers = useCanonicalServersById()
  const dms = useDmProjection({ includePresence: false })
  const registry = useOptionalCommunityDbRegistry()
  const channelRefDirectory = useChannelRefDirectory(true)
  const { directory } = channelRefDirectory
  const directoryLoading = Boolean(channelRefDirectory.isLoading)
  const directoryError = Boolean(channelRefDirectory.isError)
  const onRetrySources = useCallback(() => {
    if (directoryError) void channelRefDirectory.refetch?.({ cancelRefetch: false })
    if (dmsStatus.error) dmsStatus.refetch?.()
    if (workThreadsError) onRetryWorkThreads?.()
  }, [channelRefDirectory, directoryError, dmsStatus, onRetryWorkThreads, workThreadsError])
  const asyncStatus = useMemo<QuickSwitcherAsyncStatus>(() => ({
    loading: directoryLoading || dmsStatus.loading || workThreadsLoading,
    error: directoryError || dmsStatus.error || workThreadsError,
    retrying: Boolean(dmsStatus.fetching || workThreadsFetching),
    onRetry: onRetrySources,
  }), [directoryError, directoryLoading, dmsStatus.error, dmsStatus.fetching, dmsStatus.loading, onRetrySources, workThreadsError, workThreadsFetching, workThreadsLoading])
  const accountId = registry?.accountId ?? null
  const recentSnapshot = useSyncExternalStore(
    subscribeNavigationMemory,
    () => (accountId ? readNavigationMemory(recentCommunityRoutesKey(accountId)) : null),
    () => null,
  )

  const cachedMachines = queryClient?.getQueryData<MachinesResponse>(communityKeys.machines())?.machines
  const machineNameById = useMemo(() => {
    if (!cachedMachines?.length) return undefined
    return new Map(
      cachedMachines.map((machine) => {
        const displayName = machine.displayName?.trim()
        const hostname = machine.hostname?.trim()
        const label = displayName && hostname && displayName !== hostname
          ? `${displayName} ${hostname}`
          : (displayName || hostname || "")
        return [machine.id, label] as const
      }),
    )
  }, [cachedMachines])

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

    out.push(...buildWorkThreadQuickSwitcherItems(workThreadsData, machineNameById))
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
  }, [accountId, directory, dms, machineNameById, recentSnapshot, registry, servers, workThreadsData])

  const handleSelect = useCallback((item: QuickSwitcherItem) => {
    const currentAccountId = registry?.accountId
    if (currentAccountId) {
      const key = footprintPathnameForItem(item)
      if (key) recordRecentCommunityRoute(currentAccountId, key)
    }
    if (openInNewTab && desktopTabs) {
      if (item.kind === "work_thread" && item.workThreadChannelId) {
        setLastWorkThreadId(item.workThreadChannelId)
      }
      desktopTabs.openInTab(item.href, { activate: true })
      return
    }
    if (item.id === "home:threads" && onSelectThreads) {
      onSelectThreads()
      return
    }
    if (item.kind === "work_thread" && item.workThreadChannelId) {
      setLastWorkThreadId(item.workThreadChannelId)
      if (onSelectWorkThread) {
        onSelectWorkThread(item.workThreadChannelId)
        return
      }
    }
    router.push(item.href)
  }, [desktopTabs, onSelectThreads, onSelectWorkThread, openInNewTab, registry, router])

  return (
    <QuickSwitcherPaletteBody
      items={navItems}
      asyncStatus={asyncStatus}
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
  onSelectThreads,
  onSelectWorkThread,
  openInNewTab = false,
}: {
  open: boolean
  rendered: boolean
  returnFocusRef: RefObject<HTMLElement | null>
  onOpenChange: (nextOpen: boolean) => void
  onOpenChangeComplete: (nextOpen: boolean) => void
  onSelectThreads?: () => void
  onSelectWorkThread?: (channelId: string) => void
  openInNewTab?: boolean
}) {
  const workThreadsQuery = useWorkThreads({ enabled: open })
  const retryWorkThreads = useCallback(() => {
    void workThreadsQuery.refetch?.({ cancelRefetch: false })
  }, [workThreadsQuery])
  const workThreadsBodyProps = {
    workThreadsData: workThreadsQuery.data,
    workThreadsLoading: open && Boolean(workThreadsQuery.isPending) && workThreadsQuery.data === undefined,
    workThreadsError: open && Boolean(workThreadsQuery.isError) && workThreadsQuery.data === undefined,
    workThreadsFetching: Boolean(workThreadsQuery.isFetching),
    onRetryWorkThreads: retryWorkThreads,
  }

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
              <h2 className="text-2xl font-semibold tracking-tight text-foreground" style={{ fontFamily: "var(--font-brand)" }}>New tab</h2>
            </div>
            <div data-slot="new-tab-surface" className="flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-2xl">
              <ConnectedQuickSwitcherBody {...workThreadsBodyProps} onSelectThreads={onSelectThreads} onSelectWorkThread={onSelectWorkThread} openInNewTab onClose={() => onOpenChange(false)} />
            </div>
          </>
        ) : (
          <ConnectedQuickSwitcherBody {...workThreadsBodyProps} onSelectThreads={onSelectThreads} onSelectWorkThread={onSelectWorkThread} openInNewTab={false} onClose={() => onOpenChange(false)} />
        ))}
      </DialogContent>
    </Dialog>
  )
}
