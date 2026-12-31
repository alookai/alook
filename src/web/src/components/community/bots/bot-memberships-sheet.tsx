"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useLayoutEffect } from "react"
import {
  community_bots_memberships_empty_channels,
} from "#paraglide/messages/community_bots_memberships_empty_channels"
import { community_bots_memberships_empty_label } from "#paraglide/messages/community_bots_memberships_empty_label"
import { community_bots_memberships_group_chats } from "#paraglide/messages/community_bots_memberships_group_chats"
import { community_bots_memberships_leave_aria } from "#paraglide/messages/community_bots_memberships_leave_aria"
import { community_bots_memberships_leave_failed } from "#paraglide/messages/community_bots_memberships_leave_failed"
import {
  community_bots_memberships_leave_channel,
} from "#paraglide/messages/community_bots_memberships_leave_channel"
import {
  community_bots_memberships_leave_channel_desc,
} from "#paraglide/messages/community_bots_memberships_leave_channel_desc"
import { community_bots_memberships_leave_group } from "#paraglide/messages/community_bots_memberships_leave_group"
import {
  community_bots_memberships_leave_group_desc,
} from "#paraglide/messages/community_bots_memberships_leave_group_desc"
import {
  community_bots_memberships_leave_public_desc,
} from "#paraglide/messages/community_bots_memberships_leave_public_desc"
import {
  community_bots_memberships_leave_server_desc,
} from "#paraglide/messages/community_bots_memberships_leave_server_desc"
import { community_bots_memberships_leaving } from "#paraglide/messages/community_bots_memberships_leaving"
import { community_bots_memberships_load_error } from "#paraglide/messages/community_bots_memberships_load_error"
import { community_bots_memberships_loading_aria } from "#paraglide/messages/community_bots_memberships_loading_aria"
import {
  community_bots_memberships_owner_cannot_leave,
} from "#paraglide/messages/community_bots_memberships_owner_cannot_leave"
import {
  community_bots_memberships_private_channel_aria,
} from "#paraglide/messages/community_bots_memberships_private_channel_aria"
import {
  community_bots_memberships_refresh_error,
} from "#paraglide/messages/community_bots_memberships_refresh_error"
import {
  community_bots_memberships_refresh_tooltip,
} from "#paraglide/messages/community_bots_memberships_refresh_tooltip"
import {
  community_bots_memberships_remove_in_title,
} from "#paraglide/messages/community_bots_memberships_remove_in_title"
import { community_bots_memberships_remove_title } from "#paraglide/messages/community_bots_memberships_remove_title"
import { community_bots_memberships_title } from "#paraglide/messages/community_bots_memberships_title"
import { community_shell_rail_leave_server } from "#paraglide/messages/community_shell_rail_leave_server"
import { LogOut, MessageSquareLock, Network, Users } from "@/components/icons/lucide";
import { AgentAvatar } from "@/components/avatar"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import { CommunitySheet } from "../shell/community-sheet"
import { ServerIcon } from "../server-icon"
import { EmptyState } from "../empty-state"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { EntityIcon } from "../entity-icon"
import { avatarInitial } from "@/lib/community/media/avatar"
import { tid } from "@/lib/community/testids"
import { getErrorMessage } from "@/lib/api/client"
import { useBotMemberships, type BotMembershipTarget } from "@/hooks/community/use-bot-memberships"

export function BotMembershipsSheet({ bot, open, onOpenChange }: {
  bot: { id: string; name: string; image?: string | null }
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const memberships = useBotMemberships(bot.id, open)
  const [target, setTarget] = useAtom(useCreateAtom<(BotMembershipTarget & { botId: string; assertActive: ReturnType<typeof memberships.capture> }) | null>(null))
  const [error, setError] = useAtom(useCreateAtom<string | null>(null))
  useLayoutEffect(() => { setTarget(null); setError(null) }, [bot.id, open, setTarget, setError])
  const select = (next: BotMembershipTarget) => { if (!memberships.confirmed) return; setError(null); setTarget({ ...next, botId: bot.id, assertActive: memberships.capture() }) }
  const confirm = async () => {
    if (!target || target.botId !== bot.id || memberships.pending || !memberships.confirmed) return
    const assert = target.assertActive
    try {
      assert()
      if (await memberships.leave(target)) { assert(); setTarget(null); setError(null) }
    } catch (cause) {
      try { assert() } catch { return }
      setError(getErrorMessage(cause, community_bots_memberships_leave_failed()))
    }
  }
  const groupDms = memberships.data?.groupDms ?? []
  const servers = memberships.data?.servers ?? []
  return <>
    <CommunitySheet
      open={open}
      onOpenChange={(next) => {
        if (!next) setTarget(null)
        onOpenChange(next)
      }}
      title={community_bots_memberships_title()}
      description={(
        <span className="flex min-w-0 items-center gap-2">
          <AgentAvatar name={bot.name} avatarUrl={bot.image} seed={bot.id} size={24} />
          <span className="min-w-0 truncate" title={bot.name}>{bot.name}</span>
        </span>
      )}
      contentTestId={tid.botMembershipsSheet}
      bodyClassName="flex flex-col"
    >
      {memberships.isError && memberships.data && (
        <ConversationResolutionErrorFrame
          as="div"
          title={community_bots_memberships_refresh_error()}
          source="bot_memberships_refresh"
          error={memberships.error}
          retrying={memberships.isFetching}
          onRetry={() => { void memberships.refetch() }}
        />
      )}
      {memberships.isPending && !memberships.data ? (
        <div
          className="space-y-6"
          aria-label={community_bots_memberships_loading_aria()}
          aria-busy="true"
        >
          {[0, 1, 2].map((i) => (
            <div key={i} className="space-y-3">
              <Skeleton className="h-4 w-36" />
              <Skeleton className="ml-6 h-9 w-3/4" />
              <Skeleton className="ml-6 h-9 w-2/3" />
            </div>
          ))}
        </div>
      ) : memberships.isError && !memberships.data ? (
          <ConversationResolutionErrorFrame
            as="div"
            title={community_bots_memberships_load_error()}
            source="bot_memberships"
            error={memberships.error}
            retrying={memberships.isFetching}
            onRetry={() => { void memberships.refetch() }}
          />
        )
        : servers.length === 0 && groupDms.length === 0 ? (
          <EmptyState icon={Network} label={community_bots_memberships_empty_label({ botName: bot.name })} />
        )
        : <div className="space-y-6">
          {servers.map((server) => <section key={server.id} data-testid={tid.botMembershipsServer(server.id)}>
            <div className="flex min-h-11 items-center gap-2">
              <ServerIcon id={server.id} name={server.name} initial={avatarInitial(server.name)} icon={server.icon} size={16} className="shrink-0 rounded-sm" />
              <h3 className="min-w-0 flex-1 truncate text-sm font-medium" title={server.name}>{server.name}</h3>
              <IconButton
                variant="ghost"
                size="icon"
                className="size-11 shrink-0 text-muted-foreground hover:text-destructive sm:size-7"
                disabled={!memberships.confirmed || memberships.pending || !server.canLeave}
                tooltipWhenDisabled
                aria-label={community_bots_memberships_leave_aria({ name: server.name })}
                tooltip={
                  !memberships.confirmed
                    ? community_bots_memberships_refresh_tooltip()
                    : server.canLeave
                      ? community_shell_rail_leave_server()
                      : community_bots_memberships_owner_cannot_leave()
                }
                data-testid={tid.botMembershipsLeave(server.id)}
                onClick={() => select({ kind: "server", id: server.id, ref: server.handle, name: server.name })}
              >
                <LogOut className="size-4" aria-hidden="true" />
              </IconButton>
            </div>
            {server.channels.length === 0 ? (
              <p className="py-3 pl-6 text-sm text-muted-foreground">
                {community_bots_memberships_empty_channels()}
              </p>
            ) : server.channels.map((channel) => (
              <div
                key={channel.id}
                data-testid={tid.botMembershipsChannel(channel.id)}
                className="flex min-h-11 items-center gap-2 rounded-md"
              >
                <span className="flex w-4 shrink-0 justify-center">
                  {channel.visibility === "private" && (
                    <MessageSquareLock
                      className="size-3 translate-x-2 text-muted-foreground"
                      aria-label={community_bots_memberships_private_channel_aria()}
                    />
                  )}
                </span>
              <EntityIcon kind={channel.type} className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate text-sm" title={channel.name}>{channel.name}</span>
              <IconButton
                variant="ghost"
                size="icon"
                className="size-11 shrink-0 text-muted-foreground hover:text-destructive sm:size-7"
                disabled={
                  !memberships.confirmed
                  || memberships.pending
                  || (channel.visibility === "private" ? !channel.canLeave : !server.canLeave)
                }
                tooltipWhenDisabled
                aria-label={community_bots_memberships_leave_aria({ name: channel.name })}
                tooltip={
                  !memberships.confirmed
                    ? community_bots_memberships_refresh_tooltip()
                    : !channel.canLeave && !server.canLeave
                      ? community_bots_memberships_owner_cannot_leave()
                      : community_bots_memberships_leave_channel()
                }
                data-testid={tid.botMembershipsLeave(channel.id)}
                onClick={() => select(
                  channel.visibility === "private"
                    ? {
                        kind: "channel",
                        id: channel.id,
                        ref: channel.id,
                        resourceId: channel.channelId,
                        name: channel.name,
                        serverName: server.name,
                      }
                    : {
                        kind: "server",
                        id: server.id,
                        ref: server.handle,
                        name: server.name,
                        publicChannelName: channel.name,
                      },
                )}
              >
                <LogOut className="size-4" aria-hidden="true" />
              </IconButton>
            </div>))}
          </section>)}
          {groupDms.length > 0 && <section data-testid={tid.botMembershipsGroupDms}>
            <div className="flex min-h-11 items-center gap-2">
              <Users className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <h3 className="min-w-0 flex-1 truncate text-sm font-medium">
                {community_bots_memberships_group_chats()}
              </h3>
            </div>
            {groupDms.map((group) => <div key={group.id} data-testid={tid.botMembershipsChannel(group.id)} className="flex min-h-11 items-center gap-2 rounded-md">
              <span className="flex w-4 shrink-0 justify-center" />
              <Users className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-sm" title={group.name}>{group.name}</span>
              {group.memberCount != null && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{group.memberCount}</span>}
              <IconButton
                variant="ghost"
                size="icon"
                className="size-11 shrink-0 text-muted-foreground hover:text-destructive sm:size-7"
                disabled={!memberships.confirmed || memberships.pending || !group.canLeave}
                tooltipWhenDisabled
                aria-label={community_bots_memberships_leave_aria({ name: group.name })}
                tooltip={
                  !memberships.confirmed
                    ? community_bots_memberships_refresh_tooltip()
                    : community_bots_memberships_leave_group()
                }
                data-testid={tid.botMembershipsLeave(group.id)}
                onClick={() => select({
                  kind: "group_dm",
                  id: group.id,
                  ref: group.id,
                  resourceId: group.channelId,
                  name: group.name,
                })}
              >
                <LogOut className="size-4" aria-hidden="true" />
              </IconButton>
            </div>)}
          </section>}
        </div>}
    </CommunitySheet>
    <ConfirmDialog
      alert
      open={open && target !== null && target.botId === bot.id}
      onOpenChange={(next) => { if (!next && !memberships.pending) setTarget(null) }}
      title={
        target?.publicChannelName
          ? community_bots_memberships_remove_in_title({
              botName: bot.name,
              channel: target.publicChannelName,
              server: target.name,
            })
          : target?.kind === "channel"
            ? community_bots_memberships_remove_in_title({
                botName: bot.name,
                channel: target.name,
                server: target.serverName ?? "",
              })
            : community_bots_memberships_remove_title({
                botName: bot.name,
                target: target?.name ?? "",
              })
      }
      description={
        target?.publicChannelName
          ? community_bots_memberships_leave_public_desc({ server: target.name })
          : target?.kind === "server"
            ? community_bots_memberships_leave_server_desc()
            : target?.kind === "group_dm"
              ? community_bots_memberships_leave_group_desc()
              : community_bots_memberships_leave_channel_desc()
      }
      error={error}
      confirmLabel={
        target?.kind === "server"
          ? community_shell_rail_leave_server()
          : target?.kind === "group_dm"
            ? community_bots_memberships_leave_group()
            : community_bots_memberships_leave_channel()
      }
      loadingLabel={community_bots_memberships_leaving()}
      loading={memberships.pending}
      confirmDisabled={!memberships.confirmed}
      confirmTestId={tid.botMembershipsConfirm}
      actionClassName="min-h-11 sm:min-h-0"
      showLoadingSpinner
      onConfirm={() => void confirm()}
    />
  </>
}
