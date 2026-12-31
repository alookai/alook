"use client"

import { createContext, useContext, useMemo, type ReactNode } from "react"
import * as m from "#paraglide/messages"
import {
  useDmFollowingBots,
  useServerFollowingBots,
  type ChannelFollowingBot,
} from "@/hooks/community/use-channel-following-bots"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { Avatar } from "../community-avatar"

const MAX_CHANNEL_ROW_BOTS = 3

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

export function FollowingBotsWorkingIndicator({
  active = true,
  size = "sm",
  className,
}: {
  active?: boolean
  size?: "sm" | "md"
  className?: string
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
        className,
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
  indicatorClassName,
}: {
  channelId: string
  active?: boolean
  showAvatars?: boolean
  previewBots?: readonly ChannelFollowingBot[]
  className?: string
  indicatorClassName?: string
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
    ? m.community_channels_following_one({ name: visibleBots[0]!.name })
    : overflowCount > 0
      ? m.community_channels_following_overflow({
          names: visibleBots.map((bot) => bot.name).join(", "),
          count: overflowCount,
        })
      : m.community_channels_following_many({
          names: visibleBots.map((bot) => bot.name).join(", "),
        })

  return (
    <span
      data-slot="channel-row-following-bots"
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
      <FollowingBotsWorkingIndicator className={indicatorClassName} />
    </span>
  )
}
