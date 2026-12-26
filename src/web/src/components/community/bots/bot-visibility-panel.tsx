"use client"

import { useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { Bot, EyeOff, MessageSquareLock } from "@/components/icons/lucide"
import { AgentAvatar } from "@/components/avatar"
import { ServerIcon } from "@/components/community/server-icon"
import { ServerBotPrivacyView } from "@/components/community/settings/server-bot-privacy-panel"
import { RailIndicator, ServerRailActiveTab } from "@/components/community/shell/rail/rail-indicator"
import { RailServerIcon } from "@/components/community/shell/rail/rail-server-icon"
import { AppSurface } from "@/components/ui/app-surface"
import { Badge } from "@/components/ui/badge"
import { ScrollAreaRoot, ScrollAreaViewport } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useBots } from "@/hooks/community/use-bots"
import {
  useAllServerMyPreferences,
  useUpdateServerMyPreferences,
} from "@/hooks/community/use-server-preferences"
import { useServerRailActiveTab } from "@/hooks/community/use-server-rail-active-tab"
import { useServers } from "@/hooks/community/use-servers"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { toastApiError } from "@/lib/api/client"
import { tid } from "@/lib/community/testids"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"

export interface BotVisibilityServerItem {
  readonly id: string
  readonly name: string
  readonly initial: string
  readonly icon?: string | null
  readonly official?: boolean
  readonly hideMyBots: boolean
  readonly allowBotInPrivateWithoutOwner: boolean
  readonly memberOwnedBotIds: readonly string[]
  readonly unattendedChannelCount?: number
}

interface BotVisibilityBotInfo {
  readonly id: string
  readonly name: string
  readonly image?: string | null
}

const SHELL_SURFACE_CLASS =
  "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-tl-xl rounded-tr-none rounded-br-none rounded-bl-none bg-sidebar ring-0 border-l border-t border-border/40 shadow-none"

function formatBotCountLabel(count: number): string {
  if (count === 0) return "No bots in server"
  return count === 1 ? "1 of your bots" : `${count} of your bots`
}

export function BotVisibilityPanel({
  servers,
  bots,
  selectedServerId,
  onSelectServer,
  disabledServerIds,
  onToggleHideMyBots,
  onToggleAllowWithoutOwner,
}: {
  servers: readonly BotVisibilityServerItem[]
  bots: readonly BotVisibilityBotInfo[]
  selectedServerId?: string | null
  onSelectServer: (serverId: string) => void
  disabledServerIds?: ReadonlySet<string>
  onToggleHideMyBots: (serverId: string, checked: boolean) => void
  onToggleAllowWithoutOwner: (serverId: string, checked: boolean) => void
}) {
  const [railNavNode, setRailNavNode] = useState<HTMLElement | null>(null)
  const navRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const attachNavRef = (node: HTMLElement | null) => {
    navRef.current = node
    setRailNavNode((prev) => (prev === node ? prev : node))
  }

  const activeServer = (selectedServerId ? servers.find((s) => s.id === selectedServerId) : undefined)
    ?? servers[0]

  const activeTab = useServerRailActiveTab({
    navRef,
    scrollRef,
    activeKey: activeServer?.id ?? "",
    layoutKey: `${railNavNode ? "m" : "u"}:${servers.length}`,
    hidden: !activeServer,
  })

  const botById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots])
  const hiddenCount = servers.filter((server) => server.hideMyBots).length
  const privateAllowedCount = servers.filter((server) => server.allowBotInPrivateWithoutOwner).length

  if (!activeServer) {
    return (
      <div className="flex w-full flex-1 flex-col gap-6">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Manage how your bots appear and join private channels in each server.
        </p>
        <div
          data-slot="empty-state"
          className="flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl border border-border/50 bg-muted/20 px-6 py-16 text-center"
        >
          <span className="grid size-11 place-items-center rounded-xl bg-muted text-muted-foreground">
            <EyeOff className="size-5" aria-hidden />
          </span>
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-medium text-foreground">No servers yet</h2>
            <p className="max-w-md text-sm text-muted-foreground">
              Join or create a server to configure bot visibility and private-channel access here.
            </p>
          </div>
        </div>
      </div>
    )
  }

  const activeOwnedBots = activeServer.memberOwnedBotIds
    .map((id) => botById.get(id))
    .filter((bot): bot is BotVisibilityBotInfo => Boolean(bot))

  return (
    <div className="flex w-full flex-1 flex-col gap-5">
      <div className="flex flex-col gap-2">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Manage how your bots appear and join private channels in each server. Changes stay synced with Server Settings.
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground tabular-nums">
          <span className="inline-flex items-center gap-1.5">
            <EyeOff className="size-3.5 shrink-0 text-foreground/75" aria-hidden />
            <span>
              Hidden in <strong className="font-medium text-foreground">{hiddenCount}</strong> of{" "}
              <strong className="font-medium text-foreground">{servers.length}</strong>{" "}
              {servers.length === 1 ? "server" : "servers"}
            </span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <MessageSquareLock className="size-3.5 shrink-0 text-foreground/75" aria-hidden />
            <span>
              {privateAllowedCount === 0
                ? "Private-channel invites restricted in all servers"
                : `Private-channel invites allowed in ${privateAllowedCount} of ${servers.length}`}
            </span>
          </span>
        </div>
      </div>

      <div
        data-slot="community-shell-root"
        className="flex min-h-104 flex-1 overflow-hidden rounded-2xl border border-border/60 bg-(--app-frame)"
      >
        <div data-community-rail="" className="flex min-h-0">
          <nav
            ref={attachNavRef}
            data-alook="server-rail"
            aria-label="Servers"
            data-slot="privacy-visibility-rail"
            className="group/rail isolate relative flex min-h-0 w-14 shrink-0 flex-col items-center overflow-visible pt-1"
          >
            {activeTab && <ServerRailActiveTab geometry={activeTab} />}

            <ScrollAreaRoot
              data-slot="community-server-rail-viewport"
              className="relative z-1 flex min-h-0 w-full flex-1 flex-col items-center"
            >
              <ScrollAreaViewport
                ref={scrollRef}
                className="h-auto max-h-140 min-h-0 w-full shrink overflow-y-auto overflow-x-clip overscroll-contain scroll-fade-y scroll-fade-4 pt-2 pb-2 thin-scrollbar"
              >
                <div className="flex w-full flex-col items-center gap-2.5">
                  {servers.map((server, index) => {
                    const isActive = activeServer.id === server.id
                    const hasOpenSetting = !server.hideMyBots || server.allowBotInPrivateWithoutOwner
                    return (
                      <Tooltip key={server.id}>
                        <TooltipTrigger
                          render={(
                            <div
                              data-rail-active-tab-target={isActive ? (index === 0 ? "home" : "server") : undefined}
                              className="group relative flex w-full justify-center"
                            >
                              <RailIndicator active={isActive} />
                              <div data-rail-active-tab-box="" className="relative size-10">
                                <button
                                  type="button"
                                  aria-label={server.name}
                                  aria-pressed={isActive}
                                  data-slot="privacy-visibility-rail-server"
                                  data-testid={tid.privacyVisibilityRailServer(server.id)}
                                  onClick={() => onSelectServer(server.id)}
                                  className="group/server absolute top-1/2 left-1/2 z-1 grid size-11 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                >
                                  <RailServerIcon
                                    server={{
                                      id: server.id,
                                      name: server.name,
                                      initial: server.initial,
                                      icon: server.icon ?? undefined,
                                      official: server.official,
                                      active: isActive,
                                      unread: false,
                                      mentions: 0,
                                    }}
                                    active={isActive}
                                  />
                                  {hasOpenSetting && (
                                    <span
                                      aria-hidden="true"
                                      className="pointer-events-none absolute right-0.5 bottom-0.5 z-2 size-2.5 rounded-full bg-warning ring-2 ring-(--app-frame)"
                                    />
                                  )}
                                </button>
                              </div>
                            </div>
                          )}
                        />
                        <TooltipContent side="right" sideOffset={8}>
                          {server.name} · {server.hideMyBots ? "Bots hidden" : "Bots visible"}
                        </TooltipContent>
                      </Tooltip>
                    )
                  })}
                </div>
              </ScrollAreaViewport>
            </ScrollAreaRoot>
          </nav>
        </div>

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col pt-2">
          <AppSurface
            data-slot="community-app-surface"
            data-alook="app-surface"
            className={SHELL_SURFACE_CLASS}
          >
            <div className="flex min-h-12 shrink-0 items-center justify-between gap-3 border-b border-border/50 px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <ServerIcon
                  id={activeServer.id}
                  name={activeServer.name}
                  initial={activeServer.initial}
                  icon={activeServer.icon}
                  size={24}
                  className="shrink-0 rounded-lg"
                />
                <h2 className="min-w-0 truncate text-sm leading-snug font-semibold text-foreground">
                  {activeServer.name}
                </h2>
              </div>
              <Badge variant="secondary" className="shrink-0 gap-1 font-normal text-muted-foreground tabular-nums">
                <Bot className="size-3 shrink-0" aria-hidden />
                <span>{formatBotCountLabel(activeServer.memberOwnedBotIds.length)}</span>
              </Badge>
            </div>

            <div className="flex flex-1 flex-col gap-5 p-4 sm:p-5">
              <ServerBotPrivacyView
                hideMyBots={activeServer.hideMyBots}
                allowWithoutOwner={activeServer.allowBotInPrivateWithoutOwner}
                unattendedChannelCount={activeServer.unattendedChannelCount ?? 0}
                disabled={disabledServerIds?.has(activeServer.id)}
                onToggleHideMyBots={(checked) => onToggleHideMyBots(activeServer.id, checked)}
                onToggleAllowWithoutOwner={(checked) => onToggleAllowWithoutOwner(activeServer.id, checked)}
              />

              <div className="flex flex-col gap-2 pt-1">
                <h3 className="text-xs font-medium text-muted-foreground">
                  Your bots in this server
                </h3>
                {activeOwnedBots.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {activeOwnedBots.map((bot) => (
                      <span
                        key={bot.id}
                        className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted/65 py-1 pr-2.5 pl-1.5 text-xs font-medium text-foreground"
                      >
                        <AgentAvatar
                          name={bot.name}
                          avatarUrl={bot.image}
                          seed={bot.id}
                          size={18}
                          className="size-4.5 shrink-0 [&_svg]:size-full!"
                          alt=""
                        />
                        <span className="truncate leading-snug">{bot.name}</span>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    None of your bots are in this server yet. These settings apply automatically once one joins.
                  </p>
                )}
              </div>
            </div>
          </AppSurface>
        </div>
      </div>
    </div>
  )
}

export function BotVisibilityView({
  requestedServerId,
  onSelectServer,
}: {
  requestedServerId?: string
  onSelectServer?: (serverId: string) => void
}) {
  const serversQuery = useServers()
  const prefsQuery = useAllServerMyPreferences(true)
  const botsQuery = useBots()
  const updatePrefs = useUpdateServerMyPreferences()
  const [pendingServers, setPendingServers] = useState<ReadonlySet<string>>(() => new Set())

  const prefsByServer = useMemo(
    () => new Map((prefsQuery.data?.preferences ?? []).map((item) => [item.serverId, item])),
    [prefsQuery.data?.preferences],
  )

  const items = useMemo<BotVisibilityServerItem[]>(
    () =>
      serversQuery.servers.map((server) => {
        const pref = prefsByServer.get(server.id)
        return {
          id: server.id,
          name: server.name,
          initial: server.initial,
          icon: server.icon,
          official: server.official,
          hideMyBots: pref?.hideMyBots ?? true,
          allowBotInPrivateWithoutOwner: pref?.allowBotInPrivateWithoutOwner ?? false,
          memberOwnedBotIds: pref?.memberOwnedBotIds ?? [],
          unattendedChannelCount: pref?.unattendedPrivateChannels?.length ?? 0,
        }
      }),
    [prefsByServer, serversQuery.servers],
  )

  const isLoading = (serversQuery.isPending && serversQuery.servers.length === 0)
    || (prefsQuery.isPending && !prefsQuery.data)

  if (isLoading) {
    return (
      <div role="status" aria-busy="true" aria-label="Loading bot visibility" className="flex flex-col gap-5">
        <Skeleton className="h-5 w-88 max-w-full rounded" />
        <Skeleton className="h-104 w-full rounded-2xl" />
      </div>
    )
  }

  if (prefsQuery.isError && !prefsQuery.data) {
    return (
      <ConversationResolutionErrorFrame
        as="div"
        title="Could not load bot visibility settings."
        source="bot_visibility"
        error={prefsQuery.error}
        retrying={prefsQuery.isFetching}
        onRetry={() => { void prefsQuery.refetch() }}
      />
    )
  }

  const runServerMutation = (
    serverId: string,
    payload: { hideMyBots?: boolean; allowBotInPrivateWithoutOwner?: boolean },
    target: "hide_my_bots" | "allow_private_without_owner",
    checked: boolean,
  ) => {
    setPendingServers((prev) => new Set(prev).add(serverId))
    trackAnalyticsEvent({
      kind: "interaction",
      name: "privacy.visibility_toggle",
      surface: "privacy_visibility",
      target,
      value: checked ? 1 : 0,
    })
    updatePrefs.mutate(
      { serverId, ...payload },
      {
        onSuccess: (res) => {
          if (payload.allowBotInPrivateWithoutOwner === false && res.joinedChannels.length > 0) {
            const count = res.joinedChannels.length
            toast(`Bot privacy updated — you joined ${count} private ${count === 1 ? "channel" : "channels"}.`)
          } else {
            toast("Bot privacy updated")
          }
        },
        onError: (error) => toastApiError(error, "Failed to update bot privacy"),
        onSettled: () => {
          setPendingServers((prev) => {
            if (!prev.has(serverId)) return prev
            const next = new Set(prev)
            next.delete(serverId)
            return next
          })
        },
      },
    )
  }

  return (
    <BotVisibilityPanel
      servers={items}
      bots={botsQuery.bots}
      selectedServerId={requestedServerId}
      onSelectServer={(serverId) => {
        trackAnalyticsEvent({
          kind: "interaction",
          name: "privacy.visibility_server_select",
          surface: "privacy_visibility",
          target: "server",
        })
        onSelectServer?.(serverId)
      }}
      disabledServerIds={pendingServers}
      onToggleHideMyBots={(serverId, checked) => {
        runServerMutation(serverId, { hideMyBots: checked }, "hide_my_bots", checked)
      }}
      onToggleAllowWithoutOwner={(serverId, checked) => {
        runServerMutation(
          serverId,
          { allowBotInPrivateWithoutOwner: checked },
          "allow_private_without_owner",
          checked,
        )
      }}
    />
  )
}
