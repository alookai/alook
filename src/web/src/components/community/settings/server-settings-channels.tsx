"use client"

import * as m from "#paraglide/messages"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_loading_channels } from "#paraglide/messages/common_loading_channels"
import { common_state_retrying } from "#paraglide/messages/common_state_retrying"
import { community_settings_channels_admin_only } from "#paraglide/messages/community_settings_channels_admin_only"
import { community_settings_channels_change_hint } from "#paraglide/messages/community_settings_channels_change_hint"
import { community_settings_channels_created_sr } from "#paraglide/messages/community_settings_channels_created_sr"
import { community_settings_channels_creator_sr } from "#paraglide/messages/community_settings_channels_creator_sr"
import {
  community_settings_channels_default_notif_aria,
} from "#paraglide/messages/community_settings_channels_default_notif_aria"
import { community_settings_channels_deleted_user } from "#paraglide/messages/community_settings_channels_deleted_user"
import { community_settings_channels_group_aria } from "#paraglide/messages/community_settings_channels_group_aria"
import {
  community_settings_channels_server_default,
} from "#paraglide/messages/community_settings_channels_server_default"
import { community_shell_server_no_channels } from "#paraglide/messages/community_shell_server_no_channels"
import { community_settings_channels_load_error } from "#paraglide/messages/community_settings_channels_load_error"
import { community_settings_channels_server_default_prefix } from "#paraglide/messages/community_settings_channels_server_default_prefix"
import { getLocale } from "#paraglide/runtime"
import { useCallback, useMemo } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { Bell, Hash, Lock } from "@/components/icons/lucide"
import type { ChannelDefaultNotificationLevel, ServerDefaultNotificationLevel } from "@alook/shared"
import { Button } from "@/components/ui/button"
import { SURFACE_TONAL_CLASS } from "@/components/ui/surface"
import { IconButton } from "@/components/ui/icon-button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useBrandCjkFont } from "@/hooks/use-brand-cjk-font"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { cn } from "@/lib/utils"
import { getErrorMessage, toastApiError } from "@/lib/api/client"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { SERVER_ERROR_MAP } from "@/lib/community/servers/server-error-map"
import { useRenameChannel } from "@/hooks/community/mutations"
import { useServerAdminChannels, type AdminChannel } from "@/hooks/community/use-server-admin-channels"
import {
  CHANNEL_DEFAULT_NOTIFICATION_INHERIT,
  fromChannelDefaultNotificationSelectValue,
  getChannelDefaultNotificationOptions,
  serverDefaultNotificationLabel,
} from "@/lib/community/channels/default-notification-options"
import { tid } from "@/lib/community/testids"
import { EmptyState } from "../empty-state"
import { NotifBellGlyph } from "../channels/channel-header"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import {
  CHANNEL_CATEGORY_HEADER_CLASS,
  ChannelCategoryChevron,
  ChannelCategoryIcon,
  ChannelRowIcon,
} from "../channels/sidebar/channel-tree-primitives"
import { MentionPill } from "../messages/markdown/inline-marks"

const channelCreatedAtFormatCache = new Map<string, Intl.DateTimeFormat>()

function getChannelCreatedAtFormat(): Intl.DateTimeFormat {
  const locale = getLocale()
  let fmt = channelCreatedAtFormatCache.get(locale)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    })
    channelCreatedAtFormatCache.set(locale, fmt)
  }
  return fmt
}

type FormattedAdminChannel = AdminChannel & { createdAtLabel: string }

function groupChannels(channels: AdminChannel[]) {
  const createdAtFmt = getChannelCreatedAtFormat()
  const groups = new Map<string, { name: string; private: boolean; channels: FormattedAdminChannel[] }>()
  for (const channel of channels) {
    const key = channel.category?.id ?? "__uncategorized__"
    const group = groups.get(key) ?? {
      name: channel.category?.name ?? m.community_settings_channels_uncategorized(),
      private: channel.category?.private ?? false,
      channels: [],
    }
    const ts = new Date(channel.createdAt)
    group.channels.push({
      ...channel,
      createdAtLabel: Number.isNaN(ts.getTime()) ? channel.createdAt : createdAtFmt.format(ts),
    })
    groups.set(key, group)
  }
  return [...groups.entries()]
}

export function ServerSettingsChannelsView({
  channels,
  isError = false,
  error,
  isFetching = false,
  forbidden = false,
  onRetry,
  serverDefaultNotificationLevel = "all",
  pendingByChannelId,
  onSetChannelDefaultNotificationLevel,
}: {
  channels?: AdminChannel[]
  isError?: boolean
  error?: unknown
  isFetching?: boolean
  forbidden?: boolean
  onRetry?: () => void
  serverDefaultNotificationLevel?: ServerDefaultNotificationLevel
  pendingByChannelId?: ReadonlyMap<string, ChannelDefaultNotificationLevel | null>
  onSetChannelDefaultNotificationLevel?: (channelId: string, level: ChannelDefaultNotificationLevel | null) => void
}) {
  const [collapsed, setCollapsed] = useAtom(useCreateAtom<Set<string>>(new Set<string>()))
  const hoverCapable = useHoverCapable()
  const groupedChannels = useMemo(() => (channels ? groupChannels(channels) : null), [channels])
  useBrandCjkFont(groupedChannels?.map(([, group]) => group.name))
  const notifOptions = useMemo(() => getChannelDefaultNotificationOptions(serverDefaultNotificationLevel), [serverDefaultNotificationLevel])
  const serverDefaultDisplay = serverDefaultNotificationLabel(serverDefaultNotificationLevel)

  if (forbidden) {
    return (
      <div role="alert" className="flex flex-1 flex-col">
        <EmptyState icon={Lock} label={community_settings_channels_admin_only()} />
      </div>
    )
  }
  if (isError && !channels) {
    return (
      <ConversationResolutionErrorFrame
        as="div"
        title={community_settings_channels_load_error()}
        source="server_channels"
        error={error}
        retrying={isFetching}
        onRetry={onRetry ?? (() => undefined)}
      />
    )
  }

  return (
    <div data-slot="community-settings-channels" data-testid={tid.settingsChannels} className={channels?.length === 0 ? "flex flex-1 flex-col gap-4" : "space-y-4"}>
      {isError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          <p>{getErrorMessage(error, m.community_settings_channels_refresh_error(), SERVER_ERROR_MAP)}</p>
          <Button
            variant="ghost"
            className="min-w-11"
            loading={isFetching}
            loadingText={common_state_retrying()}
            onClick={onRetry}
          >
            <span>{common_action_retry()}</span>
          </Button>
        </div>
      )}
      {!channels && !isError && <ServerSettingsChannelsSkeleton />}
      {channels?.length === 0 && <EmptyState icon={Hash} label={community_shell_server_no_channels()} />}
      {channels && channels.length > 0 && (
        <div
          data-testid={tid.settingsChannelsServerDefault}
          className={`flex flex-wrap items-center justify-between gap-x-3 gap-y-1 ${SURFACE_TONAL_CLASS} px-3.5 py-2.5 text-xs`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <Bell className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="text-muted-foreground">
              {community_settings_channels_server_default_prefix()}
            </span>
            <span className="font-medium text-foreground">{serverDefaultDisplay}</span>
          </div>
          <span className="text-muted-foreground">
            {community_settings_channels_change_hint()}
          </span>
        </div>
      )}
      {groupedChannels && groupedChannels.map(([id, group]) => {
        const open = !collapsed.has(id)
        return (
          <section
            key={id}
            aria-label={community_settings_channels_group_aria({ name: group.name })}
            className="mb-4"
          >
            <button
              type="button"
              data-slot="channel-category-header"
              aria-label={community_settings_channels_group_aria({ name: group.name })}
              aria-expanded={open}
              className={cn(CHANNEL_CATEGORY_HEADER_CLASS, "min-h-11 cursor-pointer focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-0")}
              onClick={() => setCollapsed((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next })}
            >
              <ChannelCategoryIcon
                isPrivate={group.private}
                privateLabel={m.community_settings_channels_private_group()}
              />
              <span className="pointer-events-none flex-1 truncate text-left">{group.name}</span>
              <ChannelCategoryChevron open={open} />
            </button>
            {open && (
              <ul className="mt-1 space-y-1 rounded-md">
                {group.channels.map((channel) => {
                  const isPending = pendingByChannelId?.has(channel.id) ?? false
                  const level: ChannelDefaultNotificationLevel | null = isPending
                    ? (pendingByChannelId?.get(channel.id) ?? null)
                    : (channel.defaultNotificationLevel ?? null)
                  const bellState = level === "nothing" ? "muted" : level === "mentions" ? "mentions" : "all"
                  const stateClass = level === "nothing"
                    ? "bg-destructive/10 text-destructive hover:bg-destructive/15 hover:text-destructive"
                    : level ? "bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary" : "text-muted-foreground/55 hover:text-foreground"
                  const noAccess = channel.hasChannelAccess === false
                  const tooltip = noAccess
                    ? m.community_settings_channels_private_join_hint()
                    : level === null
                      ? m.community_settings_channels_uses_server_default({ level: serverDefaultDisplay })
                      : m.community_settings_channels_channel_default_tip({
                          level: notifOptions.find((o) => o.value === level)?.label ?? level,
                        })
                  const trigger = (
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      disabled={isPending || !onSetChannelDefaultNotificationLevel || noAccess}
                      data-testid={tid.settingsChannelNotifSelect(channel.id)}
                      data-notif-level={level ?? "inherit"}
                      aria-label={community_settings_channels_default_notif_aria({ channelName: channel.name })}
                      className={cn("size-10 shrink-0 sm:size-7", stateClass, isPending && "opacity-50")}
                    />
                  )
                  return (
                    <li key={channel.id} data-testid={tid.settingsChannel(channel.id)}>
                      <div data-slot="settings-channel-row" className="group relative flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground transition-colors duration-150 hover:bg-sidebar-accent/60">
                        <div className="flex min-w-0 flex-1 items-start gap-2">
                          <ChannelRowIcon kind={channel.type} className="mt-0.5" />
                          <div className="min-w-0 flex-1">
                            <span title={channel.name} className="block text-sm font-semibold leading-5 text-foreground wrap-anywhere">{channel.name}</span>
                            <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground/80">
                              <span className="sr-only">{community_settings_channels_creator_sr()}</span>
                              <span className="min-w-0 max-w-44 truncate">
                                {channel.creator ? (
                                  <MentionPill label={`@${channel.creator.handle}`}>
                                    @{channel.creator.handle}
                                  </MentionPill>
                                ) : (
                                  <span>{community_settings_channels_deleted_user()}</span>
                                )}
                              </span>
                              <span aria-hidden="true" className="shrink-0 opacity-50">·</span>
                              <time dateTime={channel.createdAt} title={channel.createdAt} className="shrink-0 whitespace-nowrap tabular-nums">
                                <span className="sr-only">{community_settings_channels_created_sr()}</span>
                                {channel.createdAtLabel}
                              </time>
                            </div>
                          </div>
                        </div>
                        {noAccess ? (
                          <IconButton
                            variant="ghost"
                            size="icon-sm"
                            disabled
                            tooltipWhenDisabled
                            tooltip={tooltip}
                            data-testid={tid.settingsChannelNotifSelect(channel.id)}
                            data-notif-level={level ?? "inherit"}
                            aria-label={community_settings_channels_default_notif_aria({ channelName: channel.name })}
                            className={cn("size-10 shrink-0 sm:size-7", stateClass)}
                          >
                            <NotifBellGlyph state={bellState} />
                          </IconButton>
                        ) : (
                          <DropdownMenu>
                            {hoverCapable ? (
                              <Tooltip>
                                <DropdownMenuTrigger render={<TooltipTrigger render={trigger} />}><NotifBellGlyph state={bellState} /></DropdownMenuTrigger>
                                <TooltipContent>{tooltip}</TooltipContent>
                              </Tooltip>
                            ) : (
                              <DropdownMenuTrigger render={trigger}><NotifBellGlyph state={bellState} /></DropdownMenuTrigger>
                            )}
                            <DropdownMenuContent align="end" className="w-64">
                              <DropdownMenuRadioGroup
                                value={level ?? CHANNEL_DEFAULT_NOTIFICATION_INHERIT}
                                onValueChange={(v) => {
                                  if (!v || !onSetChannelDefaultNotificationLevel) return
                                  const next = fromChannelDefaultNotificationSelectValue(v)
                                  if (next !== level) onSetChannelDefaultNotificationLevel(channel.id, next)
                                }}
                              >
                                {notifOptions.map((o) => (
                                  <DropdownMenuRadioItem key={o.value} value={o.value} closeOnClick data-testid={tid.settingsChannelNotifOption(channel.id, o.value)}>
                                    <span className="flex min-w-0 flex-1 flex-col">
                                      <span className="text-sm">
                                        {o.value === CHANNEL_DEFAULT_NOTIFICATION_INHERIT
                                          ? community_settings_channels_server_default()
                                          : o.label}
                                      </span>
                                      <span className="text-xs text-muted-foreground">{o.desc}</span>
                                    </span>
                                  </DropdownMenuRadioItem>
                                ))}
                              </DropdownMenuRadioGroup>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}

export function ServerSettingsChannels({ serverId, serverDefaultNotificationLevel = "all" }: { serverId: string; serverDefaultNotificationLevel?: ServerDefaultNotificationLevel }) {
  const { channels, isError, error, isFetching, refetch, forbidden } = useServerAdminChannels(serverId, true)
  const renameChannel = useRenameChannel()
  const [pendingByChannelId, setPendingByChannelId] = useAtom(useCreateAtom<Map<string, ChannelDefaultNotificationLevel | null>>(new Map()))
  const onSetDefault = useCallback((channelId: string, level: ChannelDefaultNotificationLevel | null) => {
    setPendingByChannelId((cur) => new Map(cur).set(channelId, level))
    void renameChannel.mutateAsync({ serverId, channelId, defaultNotificationLevel: level })
      .catch((error) =>
        toastApiError(error, m.community_settings_channels_notif_update_error(), {
          map: CHANNEL_ERROR_MAP,
        }),
      )
      .finally(() => setPendingByChannelId((cur) => { if (!cur.has(channelId)) return cur; const next = new Map(cur); next.delete(channelId); return next }))
  }, [renameChannel, serverId, setPendingByChannelId])
  return (
    <ServerSettingsChannelsView
      channels={channels}
      isError={isError}
      error={error}
      isFetching={isFetching}
      forbidden={forbidden}
      onRetry={() => { void refetch() }}
      serverDefaultNotificationLevel={serverDefaultNotificationLevel}
      pendingByChannelId={pendingByChannelId}
      onSetChannelDefaultNotificationLevel={onSetDefault}
    />
  )
}

const CHANNEL_SKELETON_GROUPS = [
  { headerWidth: "w-24", rows: ["w-28", "w-36", "w-24"] },
  { headerWidth: "w-28", rows: ["w-32", "w-24"] },
] as const

function ServerSettingsChannelsSkeleton() {
  return (
    <div
      role="status"
      aria-label={common_loading_channels()}
      aria-busy="true"
      className="space-y-4"
    >
      <span className="sr-only">{common_loading_channels()}</span>
      <div aria-hidden="true" className="flex items-center justify-between gap-3 rounded-lg border border-border/50 bg-muted/35 px-3 py-2">
        <Skeleton className="h-3.5 w-44 rounded" />
        <Skeleton className="hidden h-3 w-36 rounded sm:block" />
      </div>
      {CHANNEL_SKELETON_GROUPS.map((group, groupIndex) => (
        <div key={groupIndex} aria-hidden="true" className="mb-4">
          <div className="flex min-h-11 w-full items-center gap-1 rounded px-1 py-1 sm:min-h-0">
            <Skeleton className="size-3 shrink-0 rounded-sm" />
            <Skeleton className={`h-4 ${group.headerWidth} rounded`} />
            <div className="flex-1" />
            <Skeleton className="size-3 shrink-0 rounded-sm" />
          </div>
          <ul className="mt-1 space-y-1 rounded-md">
            {group.rows.map((nameWidth, rowIndex) => (
              <li key={rowIndex}>
                <div className="flex w-full items-center gap-2 rounded-md px-2 py-1.5">
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <Skeleton className="mt-0.5 size-5 shrink-0 rounded" />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <Skeleton className={`h-4 ${nameWidth} rounded`} />
                      <div className="flex items-center gap-1.5">
                        <Skeleton className="h-4 w-20 rounded-full" />
                        <Skeleton className="h-3 w-24 rounded" />
                      </div>
                    </div>
                  </div>
                  <Skeleton className="size-10 shrink-0 rounded-md sm:size-7" />
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}
