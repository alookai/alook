"use client"

import { common_filter_all } from "#paraglide/messages/common_filter_all"
import { common_time_yesterday } from "#paraglide/messages/common_time_yesterday"
import { home_demo_today } from "#paraglide/messages/home_demo_today"
import { getLocale } from "#paraglide/runtime"
import { community_bots_activity_empty_desc } from "#paraglide/messages/community_bots_activity_empty_desc"
import { community_bots_activity_empty_label } from "#paraglide/messages/community_bots_activity_empty_label"
import { community_bots_activity_filter_aria } from "#paraglide/messages/community_bots_activity_filter_aria"
import { community_bots_activity_filter_errors } from "#paraglide/messages/community_bots_activity_filter_errors"
import {
  community_bots_activity_filter_errors_count,
} from "#paraglide/messages/community_bots_activity_filter_errors_count"
import {
  community_bots_activity_filter_lifecycle,
} from "#paraglide/messages/community_bots_activity_filter_lifecycle"
import { community_bots_activity_load_error } from "#paraglide/messages/community_bots_activity_load_error"
import { community_bots_activity_load_older } from "#paraglide/messages/community_bots_activity_load_older"
import { community_bots_activity_log_label } from "#paraglide/messages/community_bots_activity_log_label"
import { community_bots_activity_no_matches } from "#paraglide/messages/community_bots_activity_no_matches"
import { community_bots_privacy_bot_label } from "#paraglide/messages/community_bots_privacy_bot_label"
import {
  community_shell_daemon_update_status_offline,
} from "#paraglide/messages/community_shell_daemon_update_status_offline"
import {
  community_shell_rail_active_sessions_title,
} from "#paraglide/messages/community_shell_rail_active_sessions_title"
import { tools_breadcrumb_label } from "#paraglide/messages/tools_breadcrumb_label"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { EmptyState } from "../empty-state"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { Activity } from "@/components/icons/lucide";

import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useVirtualizer } from "@tanstack/react-virtual"
import { useVirtualCursorPagination } from "@/hooks/community/use-virtual-cursor-pagination"
import { COMMUNITY_VIRTUALIZER_REACT_OPTIONS } from "@/hooks/community/virtualizer-react-options"
import { VirtualRows } from "@/components/community/messages/list/virtual-cursor-list"
import { AgentAvatar } from "@/components/avatar"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { useBotAuditLog } from "@/hooks/community/use-bot-audit-log"
import type { BotSummary } from "@/hooks/community/use-bots"
import { tid } from "@/lib/community/testids"
import { BotActivityRow } from "./bot-activity-row"
import { compareAuditEventsNewestFirst, type AuditEvent } from "@/lib/community/models/audit"

const DAY_DIVIDER_HEIGHT = 33

export type BotActivityFilter = "all" | "errors" | "tools" | "lifecycle"

export function filterBotActivityEvents(
  events: readonly AuditEvent[],
  filter: BotActivityFilter,
): AuditEvent[] {
  if (filter === "all") return events as AuditEvent[]
  if (filter === "errors") return events.filter((event) => event.kind === "error")
  if (filter === "tools") {
    return events.filter((event) => event.kind === "tool_call" || event.kind === "cli_invocation")
  }
  return events.filter((event) =>
    event.kind === "wake_trigger"
    || event.kind === "turn_interrupt"
    || event.kind === "session_reset"
    || event.kind === "nap"
    || event.kind === "model_changed"
    || event.kind === "provider_changed"
  )
}

export function BotActivityModal({
  bot,
  open,
  onOpenChange,
  onOpenChangeComplete,
}: {
  bot: BotSummary | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenChangeComplete: (open: boolean) => void
}) {
  // "Live" here means the bot's daemon is currently connected (its WS
  // presence). A viewer with a broken WS wouldn't receive events either, but
  // the daemon-side signal is what determines whether new rows are actually
  // being produced right now.
  const profile = useCanonicalCommunityProfile(bot?.id)
  const online = profile?.presence === "online"
  const {
    events,
    error: activityError,
    isLoading,
    isError,
    refetch,
    isFetching,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
    isFetchNextPageError,
  } = useBotAuditLog(bot?.id ?? null)

  // Live arrivals can interleave with paginated rows; reversal alone is insufficient.
  const allChronological = useMemo(() => [...events].sort((a, b) => compareAuditEventsNewestFirst(b, a)), [events])
  const [activityFilter, setActivityFilter] = useAtom(useCreateAtom<BotActivityFilter>("all"))
  const errorCount = useMemo(
    () => allChronological.reduce((count, event) => count + (event.kind === "error" ? 1 : 0), 0),
    [allChronological],
  )
  const chronological = useMemo(
    () => filterBotActivityEvents(allChronological, activityFilter),
    [allChronological, activityFilter],
  )

  const dateAfter = useMemo(() => chronological.map((event, index) => {
    const next = chronological[index + 1]
    return next && dayKey(next.createdAt) !== dayKey(event.createdAt) ? next.createdAt : null
  }), [chronological])
  const [scrollRoot, setScrollRoot] = useAtom(useCreateAtom<HTMLDivElement | null>(null))
  const [initialized, setInitialized] = useAtom(useCreateAtom(false))
  const setLogBody = useCallback((element: HTMLDivElement | null) => {
    if (element) {
      element.tabIndex = 0
      element.setAttribute("role", "region")
      element.setAttribute("aria-label", community_bots_activity_log_label())
    }
    setScrollRoot(element)
  }, [setScrollRoot])
  const getItemKey = useCallback((index: number) => `${bot?.id ?? ""}:event:${chronological[index]?.id ?? index}`, [chronological, bot?.id])
  const estimateSize = useCallback((index: number) => 44 + (dateAfter[index] ? DAY_DIVIDER_HEIGHT : 0), [dateAfter])
  const visibleDateListener = useRef<(() => void) | undefined>(undefined)
  const notifyVisibleDate = useCallback(() => visibleDateListener.current?.(), [])
  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    onChange: notifyVisibleDate,
    count: chronological.length,
    getScrollElement: () => scrollRoot,
    getItemKey,
    estimateSize,
    anchorTo: "end",
    followOnAppend: initialized,
    scrollEndThreshold: 80,
    paddingStart: DAY_DIVIDER_HEIGHT,
    paddingEnd: 12,
    overscan: 8,
    enabled: scrollRoot !== null,
  })
  const virtualItems = virtualizer.getVirtualItems()
  const scrollRootHeight = scrollRoot?.clientHeight ?? 0
  useLayoutEffect(() => {
    setInitialized(false)
    return () => virtualizer.cancelScroll()
  }, [open, bot?.id, scrollRoot, setInitialized, virtualizer])
  useLayoutEffect(() => {
    if (!open || initialized || !scrollRoot || scrollRootHeight <= 0 || chronological.length === 0
      || virtualItems.length === 0 || !scrollRoot.querySelector("[data-activity-event-id]")) return
    virtualizer.scrollToEnd()
    setInitialized(true)
  }, [chronological, initialized, open, scrollRoot, scrollRootHeight, setInitialized, virtualItems, virtualizer])
  const subscribeVisibleDate = useCallback((listener: () => void) => {
    visibleDateListener.current = listener
    scrollRoot?.addEventListener("scroll", listener)
    return () => {
      if (visibleDateListener.current === listener) visibleDateListener.current = undefined
      scrollRoot?.removeEventListener("scroll", listener)
    }
  }, [scrollRoot])
  const getVisibleDate = useCallback(() => {
    const items = virtualizer.getVirtualItems()
    const offset = (virtualizer.scrollOffset ?? 0) + DAY_DIVIDER_HEIGHT
    const item = items.find(row => row.end - (dateAfter[row.index] ? DAY_DIVIDER_HEIGHT : 0) > offset)
      ?? items.at(-1)
    return chronological[item?.index ?? 0]?.createdAt ?? ""
  }, [virtualizer, dateAfter, chronological])
  const visibleDate = useSyncExternalStore(subscribeVisibleDate, getVisibleDate, getVisibleDate)
  const loadOlder = useCallback(() => {
    void fetchNextPage({ cancelRefetch: false })
  }, [fetchNextPage])
  useVirtualCursorPagination({
    virtualizer,
    count: chronological.length,
    enabled: open && initialized && Boolean(scrollRoot?.clientHeight)
      && Math.abs((virtualizer.scrollOffset ?? 0) - (scrollRoot?.scrollTop ?? 0)) <= 1,
    hasMore: hasNextPage,
    isFetching: isFetching || isFetchingNextPage,
    isError: isFetchNextPageError,
    onLoad: loadOlder,
    edge: "start",
  })

  return (
    <CommunitySheet
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      title={bot?.name ?? community_bots_privacy_bot_label()}
      headerLeading={(
        <AgentAvatar name={bot?.name ?? ""} avatarUrl={bot?.image ?? null} seed={bot?.id} size={32} />
      )}
      description={(
        <span className="flex items-center gap-1.5">
          <span
            className={[
              "inline-block size-1.5 rounded-full",
              online ? "bg-status-online" : "bg-status-offline",
            ].join(" ")}
            aria-hidden
          />
          <span>
            {online
              ? community_shell_rail_active_sessions_title()
              : community_shell_daemon_update_status_offline()}
          </span>
          <span aria-hidden className="text-muted-foreground/40">·</span>
          <span>{community_bots_activity_log_label()}</span>
        </span>
      )}
      headerSubbar={allChronological.length > 0 ? (
        <div
          role="group"
          aria-label={community_bots_activity_filter_aria()}
          data-slot="bot-activity-filter"
          className="flex shrink-0 flex-wrap items-center gap-1.5 bg-background px-4 py-2"
        >
          {(
            [
              { id: "all", label: common_filter_all() },
              {
                id: "errors",
                label: errorCount > 0
                  ? community_bots_activity_filter_errors_count({ count: errorCount })
                  : community_bots_activity_filter_errors(),
              },
              { id: "tools", label: tools_breadcrumb_label() },
              { id: "lifecycle", label: community_bots_activity_filter_lifecycle() },
            ] as const
          ).map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={activityFilter === option.id}
              onClick={() => setActivityFilter(option.id)}
              className={`rounded-full border px-2.5 py-0.5 text-xs font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${activityFilter === option.id ? "border-foreground/20 bg-foreground text-background" : option.id === "errors" && errorCount > 0 ? "border-destructive/30 text-destructive hover:bg-destructive/10" : "border-border text-muted-foreground hover:bg-accent hover:text-foreground"}`}
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : undefined}
      desktopWidth={672}
      resizable
      footer={isFetchNextPageError ? (
        <Button variant="ghost" size="sm"
          type="button"
          onClick={loadOlder}
          disabled={isFetching}
          className="min-h-11 rounded-md px-3 py-1 font-mono text-[0.6875rem] uppercase tracking-wider text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-8"
        >
          {community_bots_activity_load_older()}
        </Button>
      ) : undefined}
      contentTestId={tid.botActivityModal}
      bodyRef={setLogBody}
      bodyClassName="bg-background p-0 [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
      bodyViewportClassName="bg-background [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
    >
      {isLoading && allChronological.length === 0 ? (
        <SkeletonRows />
      ) : isError && allChronological.length === 0 ? (
        <div className="flex h-full flex-col">
          <ConversationResolutionErrorFrame
            as="div"
            title={community_bots_activity_load_error()}
            source="bot_activity"
            error={activityError}
            retrying={isFetching}
            onRetry={() => { void refetch() }}
          />
        </div>
      ) : allChronological.length === 0 ? (
        <div className="flex h-full flex-col">
          <EmptyState
            icon={Activity}
            label={community_bots_activity_empty_label()}
            description={community_bots_activity_empty_desc()}
          />
        </div>
      ) : chronological.length === 0 ? (
        <div className="flex h-48 flex-col items-center justify-center px-6 text-center text-sm text-muted-foreground">
          {community_bots_activity_no_matches()}
        </div>
      ) : (
        <VirtualRows
          items={chronological}
          virtualizer={virtualizer}
          getRowAttributes={(event, index) => ({
            "data-activity-row-key": getItemKey(index),
            "data-activity-event-id": event.id,
          })}
          renderItem={(event, index) => (
            <>
              <BotActivityRow event={event} />
              {dateAfter[index] && <DayDivider date={dateAfter[index]} />}
            </>
          )}
        >
          <div className="sticky top-0 z-10" data-activity-sticky-date={dayKey(visibleDate)}>
            <DayDivider date={visibleDate} />
          </div>
        </VirtualRows>
      )}
    </CommunitySheet>
  )
}

function DayDivider({ date }: { date: string }) {
  return (
    <div
      data-activity-date={dayKey(date)}
      className="bg-background/95 px-4 py-1 backdrop-blur supports-backdrop-filter:bg-background/80"
      style={{ height: DAY_DIVIDER_HEIGHT }}
    >
      <span className="font-mono text-[0.6875rem] font-medium uppercase tracking-wider text-muted-foreground">
        {formatDayLabel(date)}
      </span>
    </div>
  )
}

function SkeletonRows() {
  return (
    <SkeletonGroup className="flex flex-col gap-2 p-4">
      {Array.from({ length: 8 }).map((_, i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="h-3 w-16 rounded" />
          <Skeleton className="h-3 w-10 rounded" />
          <Skeleton className="h-3 flex-1 rounded" />
        </div>
      ))}
    </SkeletonGroup>
  )
}

function dayKey(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

const weekdayFormatters = new Map<string, Intl.DateTimeFormat>()
const monthDayFormatters = new Map<string, Intl.DateTimeFormat>()
const monthDayYearFormatters = new Map<string, Intl.DateTimeFormat>()

function getCachedDateFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const locale = getLocale()
  let formatter = cache.get(locale)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options)
    cache.set(locale, formatter)
  }
  return formatter
}

function formatDayLabel(iso: string): string {
  const d = new Date(iso)
  const now = new Date()
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000)
  if (days === 0) return home_demo_today()
  if (days === 1) return common_time_yesterday()
  if (days < 7) {
    return getCachedDateFormatter(weekdayFormatters, { weekday: "long" }).format(d)
  }
  return d.getFullYear() === now.getFullYear()
    ? getCachedDateFormatter(monthDayFormatters, { month: "short", day: "numeric" }).format(d)
    : getCachedDateFormatter(monthDayYearFormatters, {
        month: "short",
        day: "numeric",
        year: "numeric",
      }).format(d)
}
