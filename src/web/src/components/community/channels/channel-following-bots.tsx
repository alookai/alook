"use client"

import { createContext, useCallback, useContext, useId, useMemo, useState, type ReactNode } from "react"
import { CircleStop, RotateCcw, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useBots } from "@/hooks/community/use-bots"
import { communityWsInterruptAgent } from "@/hooks/community/use-community-ws"
import {
  formatFollowingBotAbsoluteTime,
  formatFollowingBotRelativeTime,
  useChannelFollowingBots,
  useChannelFollowingBotsDrawerState,
  useDmFollowingBots,
  useServerFollowingBots,
  type ChannelFollowingBot,
  type FollowingBotsFilter,
} from "@/hooks/community/use-channel-following-bots"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { Avatar } from "../avatar"

const COMPACT_THRESHOLD = 4
const MAX_CHANNEL_ROW_BOTS = 3
const EMPTY_RUNNING_BOT_NAMES: readonly string[] = []

const SidebarFollowingBotsContext = createContext<
  Record<string, ChannelFollowingBot[]> | undefined
>(undefined)

export function ServerFollowingBotsProvider({
  serverId,
  enabled,
  children,
}: {
  serverId: string
  enabled: boolean
  children: ReactNode
}) {
  const map = useServerFollowingBots(serverId, enabled)
  return (
    <SidebarFollowingBotsContext value={map}>
      {children}
    </SidebarFollowingBotsContext>
  )
}

function DmFollowingBotsQueryProvider({
  enabled,
  children,
}: {
  enabled: boolean
  children: ReactNode
}) {
  const map = useDmFollowingBots(enabled)
  return (
    <SidebarFollowingBotsContext value={map}>
      {children}
    </SidebarFollowingBotsContext>
  )
}

export function DmFollowingBotsProvider({
  enabled,
  previewChannels,
  children,
}: {
  enabled: boolean
  previewChannels?: Record<string, ChannelFollowingBot[]>
  children: ReactNode
}) {
  if (previewChannels) {
    return (
      <SidebarFollowingBotsContext value={previewChannels}>
        {children}
      </SidebarFollowingBotsContext>
    )
  }
  return <DmFollowingBotsQueryProvider enabled={enabled}>{children}</DmFollowingBotsQueryProvider>
}

function FollowingBotsWorkingIndicator({
  active = true,
  size = "sm",
}: {
  active?: boolean
  size?: "sm" | "md"
}) {
  const barClass = cn(
    "w-0.5 rounded-full",
    active ? "following-bots-working-bar bg-(--status-online)" : "bg-muted-foreground/60",
  )
  return (
    <span
      data-slot="following-bots-working"
      data-active={active ? "true" : "false"}
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5",
        size === "md" ? "h-3.5" : "h-3",
      )}
    >
      <span className={cn(barClass, size === "md" ? "h-2.5" : "h-2")} />
      <span className={cn(barClass, size === "md" ? "h-3.5" : "h-3")} />
      <span className={cn(barClass, size === "md" ? "h-3" : "h-2.5")} />
    </span>
  )
}

export function ChannelRowFollowingBots({
  channelId,
  active = false,
  showAvatars = true,
  previewBots,
  className,
}: {
  channelId: string
  active?: boolean
  showAvatars?: boolean
  previewBots?: readonly ChannelFollowingBot[]
  className?: string
}) {
  const map = useContext(SidebarFollowingBotsContext)
  const bots = previewBots ?? map?.[channelId]
  const runningBots = useMemo(() => {
    if (!bots?.length) return []
    return bots.filter((bot) => bot.running)
  }, [bots])

  if (runningBots.length === 0) return null

  const visibleBots = runningBots.slice(0, MAX_CHANNEL_ROW_BOTS)
  const overflowCount = runningBots.length - visibleBots.length
  const label = runningBots.length === 1
    ? `${visibleBots[0]!.name} is running`
    : overflowCount > 0
      ? `${visibleBots.map((bot) => bot.name).join(", ")} and ${overflowCount} more are running`
      : `${visibleBots.map((bot) => bot.name).join(", ")} are running`

  return (
    <span
      data-testid={tid.channelRowFollowingBots(channelId)}
      aria-label={label}
      title={label}
      className={cn("pointer-events-none ml-auto inline-flex shrink-0 items-center gap-1.5", className)}
    >
      {showAvatars && (
        <span data-slot="following-bots-avatars-group" className="inline-flex items-center gap-1">
          <span data-slot="following-bots-avatars" className="inline-flex items-center -space-x-1">
            {visibleBots.map((bot) => (
              <span
                key={bot.id}
                className={cn(
                  "inline-flex rounded-full ring-1",
                  active ? "ring-sidebar-accent" : "ring-sidebar",
                )}
              >
                <Avatar
                  label={bot.name}
                  seed={bot.id}
                  src={bot.avatar ?? undefined}
                  size={16}
                />
              </span>
            ))}
          </span>
          {overflowCount > 0 && (
            <span
              data-slot="following-bots-overflow"
              className="text-xs font-medium tabular-nums text-muted-foreground"
            >
              +{overflowCount}
            </span>
          )}
        </span>
      )}
      <FollowingBotsWorkingIndicator />
    </span>
  )
}

export function FollowingBotsToggleButton({
  open,
  totalCount,
  runningCount,
  showCount = true,
  controlsId,
  onToggle,
}: {
  open: boolean
  totalCount: number
  runningCount: number
  showCount?: boolean
  controlsId?: string
  onToggle: () => void
}) {
  const hoverCapable = useHoverCapable()

  if (totalCount === 0) return null

  const label = runningCount > 0
    ? `${open ? "Hide" : "Show"} following bots (${totalCount} following, ${runningCount} running)`
    : `${open ? "Hide" : "Show"} following bots (${totalCount} following)`

  const button = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-testid={tid.followingBotsToggle}
      aria-label={label}
      aria-expanded={open}
      aria-controls={open ? controlsId : undefined}
      onClick={onToggle}
      className={cn(
        "gap-1.5 px-2.5 text-muted-foreground hover:text-foreground",
        open && "bg-accent text-foreground",
      )}
    >
      <FollowingBotsWorkingIndicator active={runningCount > 0} size="md" />
      {showCount && (
        <span className="text-xs font-medium tabular-nums">
          {totalCount}
        </span>
      )}
    </Button>
  )

  return hoverCapable && !open ? (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  ) : button
}

function FollowingBotRow({
  bot,
  nowMs,
  showInlineState = false,
  onOpenProfile,
  canStop = false,
  stopping = false,
  onStop,
}: {
  bot: ChannelFollowingBot
  nowMs: number
  showInlineState?: boolean
  onOpenProfile?: OpenProfile
  canStop?: boolean
  stopping?: boolean
  onStop?: () => void
}) {
  const relativeTime = formatFollowingBotRelativeTime(bot.lastActivityAt, nowMs)
  const absoluteTime = formatFollowingBotAbsoluteTime(bot.lastActivityAt)

  const identity = (
    <>
      <Avatar
        label={bot.name}
        seed={bot.id}
        src={bot.avatar ?? undefined}
        size={24}
        presence={bot.running ? "online" : "offline"}
        dim={!bot.running}
        ringColor="var(--popover)"
      />
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-sm leading-tight",
          bot.running ? "font-medium text-foreground" : "text-muted-foreground",
        )}
        title={bot.name}
      >
        {bot.name}
      </span>
    </>
  )

  return (
    <li
      data-testid={tid.followingBotsRow(bot.id)}
      data-running={bot.running ? "true" : "false"}
      className="flex min-h-8 min-w-0 items-center gap-2 rounded-lg px-2 py-1 transition-colors duration-150 hover:bg-accent/50"
    >
      {onOpenProfile ? (
        <button
          type="button"
          onClick={(event) => onOpenProfile(bot.name, event, bot.discriminator, bot.id)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          {identity}
        </button>
      ) : (
        identity
      )}
      {showInlineState ? (
        <span className="inline-flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          <Badge
            variant={bot.running ? "secondary" : "outline"}
            className={cn(
              "shrink-0 gap-1 px-1.5",
              bot.running
                ? "bg-(--status-online)/15 text-foreground"
                : "text-muted-foreground",
            )}
          >
            {bot.running && (
              <span
                aria-hidden
                className="size-1.5 shrink-0 rounded-full bg-(--status-online)"
              />
            )}
            {bot.running ? "Running" : "Idle"}
          </Badge>
          <time
            dateTime={bot.lastActivityAt}
            title={absoluteTime}
            className="tabular-nums"
          >
            {relativeTime}
          </time>
        </span>
      ) : (
        <>
          <span className="sr-only">{bot.running ? "Running" : "Idle"}</span>
          <time
            dateTime={bot.lastActivityAt}
            title={absoluteTime}
            className="shrink-0 text-xs tabular-nums text-muted-foreground"
          >
            {relativeTime}
          </time>
        </>
      )}
      {bot.running && canStop && onStop && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={stopping}
          aria-label={`Stop ${bot.name}`}
          onClick={onStop}
          className="h-6 shrink-0 gap-1 px-1.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          <CircleStop className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{stopping ? "Stopping…" : "Stop"}</span>
        </Button>
      )}
    </li>
  )
}

export function FollowingBotsTray({
  id,
  open,
  bots,
  runningCount,
  showCount = true,
  loading = false,
  error = false,
  filter = null,
  nowMs,
  onFilterChange,
  onRetry,
  onClose,
  onOpenProfile,
  canStopBot,
  onStopBot,
  stoppingBotIds,
}: {
  id?: string
  open: boolean
  bots: readonly ChannelFollowingBot[]
  runningCount: number
  showCount?: boolean
  loading?: boolean
  error?: boolean
  filter?: FollowingBotsFilter | null
  nowMs?: number
  onFilterChange?: (filter: FollowingBotsFilter) => void
  onRetry?: () => void
  onClose: () => void
  onOpenProfile?: OpenProfile
  canStopBot?: (botId: string) => boolean
  onStopBot?: (botId: string) => void
  stoppingBotIds?: ReadonlySet<string>
}) {
  const headingId = useId()
  const [fallbackNowMs] = useState<number>(() => Date.now())
  const totalCount = bots.length
  const { runningBots, idleBots } = useMemo(() => {
    const running: ChannelFollowingBot[] = []
    const idle: ChannelFollowingBot[] = []
    for (const bot of bots) {
      if (bot.running) running.push(bot)
      else idle.push(bot)
    }
    return { runningBots: running, idleBots: idle }
  }, [bots])
  const showTabs = idleBots.length > 0 && Boolean(onFilterChange)
  const effectiveFilter: FollowingBotsFilter = showTabs
    ? (filter ?? (runningBots.length > 0 ? "running" : "idle"))
    : "running"
  const activeBots = effectiveFilter === "idle" ? idleBots : runningBots
  const resolvedNowMs = nowMs ?? fallbackNowMs

  if (!open) return null

  const useMultiColumn = Math.max(runningBots.length, idleBots.length) > COMPACT_THRESHOLD
  const showInlineState = !useMultiColumn

  return (
    <section
      id={id}
      data-testid={tid.followingBotsTray}
      aria-labelledby={headingId}
      className={cn(
        "alook-tray-enter absolute inset-x-3 top-2 z-20 flex flex-col overflow-hidden rounded-2xl bg-popover text-popover-foreground shadow-(--e2) ring-1 ring-foreground/10 sm:inset-x-auto sm:right-3",
        useMultiColumn ? "sm:w-md" : showTabs ? "sm:w-96" : "sm:w-80",
      )}
    >
      <div className="flex min-h-10 shrink-0 items-center gap-2 px-4 pt-2 pb-1">
        <FollowingBotsWorkingIndicator active={runningCount > 0} size="sm" />
        <h2
          id={headingId}
          className="text-xs font-semibold tracking-tight text-foreground"
        >
          Following
        </h2>
        {showCount && (
          <span className="text-xs tabular-nums text-muted-foreground">
            {totalCount}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {showTabs && (
            <Tabs
              value={effectiveFilter}
              onValueChange={(value) => {
                if (value === "running" || value === "idle") onFilterChange?.(value)
              }}
            >
              <TabsList className="h-7">
                <TabsTrigger
                  value="running"
                  data-testid={tid.followingBotsFilterRunning}
                  className="px-2 py-0 text-xs tabular-nums"
                >
                  Running {runningCount}
                </TabsTrigger>
                <TabsTrigger
                  value="idle"
                  data-testid={tid.followingBotsFilterIdle}
                  className="px-2 py-0 text-xs tabular-nums"
                >
                  Idle {idleBots.length}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          )}
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            tooltip="Hide following bots"
            className="-mr-1 text-muted-foreground hover:text-foreground"
          >
            <X className="size-4" />
          </IconButton>
        </div>
      </div>

      <ScrollArea
        className="max-h-64"
        viewportClassName="max-h-64 overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4"
        contentClassName="px-2 pt-1 pb-3"
      >
        {loading && totalCount === 0 ? (
          <div
            aria-label="Loading following bots"
            className="space-y-1"
          >
            {Array.from({ length: 3 }).map((_, index) => (
              <div
                key={index}
                className="flex min-h-8 items-center gap-2 px-2 py-1"
              >
                <Skeleton className="size-6 shrink-0 rounded-full" />
                <Skeleton className="h-3.5 w-24 rounded" />
                <Skeleton className="ml-auto h-3 w-10 rounded" />
              </div>
            ))}
          </div>
        ) : error && totalCount === 0 ? (
          <div
            role="alert"
            className="flex min-h-8 items-center justify-between gap-2 px-2 py-1 text-xs text-muted-foreground"
          >
            <span>Couldn&apos;t load following bots.</span>
            {onRetry && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onRetry}
                className="h-7 gap-1 px-2 text-xs text-foreground"
              >
                <RotateCcw className="size-3.5" aria-hidden />
                <span>Retry</span>
              </Button>
            )}
          </div>
        ) : activeBots.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">
            {totalCount === 0
              ? "No bots are following this conversation."
              : effectiveFilter === "running"
                ? "No following bots are running right now."
                : "No following bots are idle right now."}
          </p>
        ) : (
          <ul
            className={cn(
              "grid grid-cols-1 gap-x-2 gap-y-0.5",
              useMultiColumn && activeBots.length > 1 && "sm:grid-cols-2",
            )}
          >
            {activeBots.map((bot) => (
              <FollowingBotRow
                key={bot.id}
                bot={bot}
                nowMs={resolvedNowMs}
                showInlineState={showInlineState}
                onOpenProfile={onOpenProfile}
                canStop={canStopBot?.(bot.id)}
                stopping={stoppingBotIds?.has(bot.id)}
                onStop={onStopBot ? () => onStopBot(bot.id) : undefined}
              />
            ))}
          </ul>
        )}
      </ScrollArea>
    </section>
  )
}

export function useConversationFollowingBots(
  channelId: string | null,
  options?: { enabled?: boolean; showCount?: boolean; onOpenProfile?: OpenProfile },
) {
  const trayId = useId()
  const enabled = options?.enabled ?? true
  const showCount = options?.showCount ?? true
  const onOpenProfile = options?.onOpenProfile
  const drawer = useChannelFollowingBotsDrawerState(channelId)
  const query = useChannelFollowingBots(channelId, { enabled })
  const hasFollowingBots = enabled && query.bots.length > 0
  const registry = useOptionalCommunityDbRegistry()
  const ownedBotsQuery = useBots({ enabled: drawer.open && hasFollowingBots })
  const ownedBotIds = useMemo(
    () => new Set(ownedBotsQuery.bots.map((bot) => bot.id)),
    [ownedBotsQuery.bots],
  )
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set())
  const runningBotIds = useMemo(
    () => new Set(query.bots.filter((bot) => bot.running).map((bot) => bot.id)),
    [query.bots],
  )
  const activeStoppingIds = useMemo(() => {
    if (stoppingIds.size === 0) return stoppingIds
    const next = new Set<string>()
    for (const id of stoppingIds) {
      if (runningBotIds.has(id)) next.add(id)
    }
    return next
  }, [runningBotIds, stoppingIds])
  const runningBotNames = useMemo(() => {
    if (!hasFollowingBots || query.runningCount === 0) return EMPTY_RUNNING_BOT_NAMES
    return query.bots.filter((bot) => bot.running).map((bot) => bot.name)
  }, [hasFollowingBots, query.bots, query.runningCount])
  const canStopBot = useCallback(
    (botId: string) => Boolean(registry?.runtime.lifecycle.get().active) && ownedBotIds.has(botId),
    [ownedBotIds, registry],
  )
  const handleStopBot = useCallback(
    (botId: string) => {
      if (!registry?.runtime.lifecycle.get().active) return
      setStoppingIds((prev) => {
        if (prev.has(botId)) return prev
        const next = new Set(prev)
        next.add(botId)
        return next
      })
      communityWsInterruptAgent(registry.runtime, botId)
    },
    [registry],
  )

  const toggle = hasFollowingBots ? (
    <FollowingBotsToggleButton
      open={drawer.open}
      totalCount={query.bots.length}
      runningCount={query.runningCount}
      showCount={showCount}
      controlsId={trayId}
      onToggle={drawer.toggle}
    />
  ) : null

  const tray = hasFollowingBots ? (
    <FollowingBotsTray
      id={trayId}
      open={drawer.open}
      bots={query.bots}
      runningCount={query.runningCount}
      showCount={showCount}
      loading={query.isPending && query.data === undefined}
      error={query.isError}
      filter={drawer.filter}
      nowMs={drawer.nowMs}
      onFilterChange={drawer.setFilter}
      onRetry={() => { void query.refetch() }}
      onClose={drawer.close}
      onOpenProfile={onOpenProfile}
      canStopBot={canStopBot}
      onStopBot={handleStopBot}
      stoppingBotIds={activeStoppingIds}
    />
  ) : null

  return { toggle, tray, runningBotNames, openTray: drawer.openTray }
}
