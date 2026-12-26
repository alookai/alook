"use client"

import { useMemo } from "react"
import { EyeOff, MessageSquareLock } from "@/components/icons/lucide"
import { AgentAvatar } from "@/components/avatar"
import { ServerIcon } from "@/components/community/server-icon"
import { ServerBotPrivacyView } from "@/components/community/settings/server-bot-privacy-panel"
import {
  EmbeddedServerRailShell,
  type EmbeddedRailServerItem,
} from "@/components/community/shell/rail/embedded-server-rail-shell"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { useBots } from "@/hooks/community/use-bots"
import {
  useAllServerMyPreferences,
  useServerPrivacyMutation,
} from "@/hooks/community/use-server-preferences"
import { useServers } from "@/hooks/community/use-servers"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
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
}

interface BotVisibilityBotInfo {
  readonly id: string
  readonly name: string
  readonly image?: string | null
}

function formatServerTooltip(server: BotVisibilityServerItem): string {
  const visibility = server.hideMyBots ? "Bots hidden" : "Bots visible"
  return server.allowBotInPrivateWithoutOwner
    ? `${server.name} · ${visibility} · Private invites on`
    : `${server.name} · ${visibility}`
}

export function BotVisibilityPanel({
  servers,
  bots,
  botsLoading = false,
  botsError = false,
  onRetryBots,
  selectedServerId,
  onSelectServer,
  disabledServerIds,
  onToggleHideMyBots,
  onToggleAllowWithoutOwner,
}: {
  servers: readonly BotVisibilityServerItem[]
  bots: readonly BotVisibilityBotInfo[]
  botsLoading?: boolean
  botsError?: boolean
  onRetryBots?: () => void
  selectedServerId?: string | null
  onSelectServer: (serverId: string) => void
  disabledServerIds?: ReadonlySet<string>
  onToggleHideMyBots: (serverId: string, checked: boolean) => void
  onToggleAllowWithoutOwner: (serverId: string, checked: boolean) => void
}) {
  const activeServer =
    (selectedServerId ? servers.find((s) => s.id === selectedServerId) : undefined) ?? servers[0]
  const botById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots])
  const railServers = useMemo<EmbeddedRailServerItem[]>(
    () =>
      servers.map((server) => ({
        id: server.id,
        name: server.name,
        initial: server.initial,
        icon: server.icon,
        official: server.official,
        tooltip: formatServerTooltip(server),
      })),
    [servers],
  )

  const hiddenCount = servers.filter((server) => server.hideMyBots).length
  const privateAllowedCount = servers.filter((server) => server.allowBotInPrivateWithoutOwner).length

  if (!activeServer) {
    return (
      <div className="flex w-full flex-1 flex-col gap-6">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Choose how your bots appear and join private channels in each server.
        </p>
        <div
          data-slot="empty-state"
          className={[
            "flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl",
            "border border-border/50 bg-muted/20 px-6 py-16 text-center",
          ].join(" ")}
        >
          <span className="grid size-11 place-items-center rounded-xl bg-muted text-muted-foreground">
            <EyeOff className="size-5" aria-hidden />
          </span>
          <div className="flex flex-col gap-1">
            <h2 className="text-base font-medium text-foreground">No servers yet</h2>
            <p className="max-w-md text-sm text-muted-foreground">
              Join or create a server to choose how your bots appear there.
            </p>
          </div>
        </div>
      </div>
    )
  }

  const ownedBotIds = activeServer.memberOwnedBotIds
  const activeOwnedBots = ownedBotIds
    .map((id) => botById.get(id))
    .filter((bot): bot is BotVisibilityBotInfo => Boolean(bot))

  return (
    <div className="flex w-full flex-1 flex-col gap-5">
      <div className="flex flex-col gap-2">
        <p className="text-sm leading-relaxed text-muted-foreground">
          Choose how your bots appear and join private channels in each server. Changes stay synced with Server Settings.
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
                ? "Private invites off everywhere"
                : `Private invites allowed in ${privateAllowedCount} of ${servers.length}`}
            </span>
          </span>
        </div>
      </div>

      <EmbeddedServerRailShell
        servers={railServers}
        activeKey={activeServer.id}
        onSelectServer={onSelectServer}
        railSlot="privacy-visibility-rail"
        serverSlot="privacy-visibility-rail-server"
        serverTestId={tid.privacyVisibilityRailServer}
        className="min-h-104"
        railViewportClassName="max-h-140"
      >
        <div className="flex min-h-12 shrink-0 items-center gap-2.5 border-b border-border/50 px-4 py-2.5">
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

        <div className="flex flex-1 flex-col gap-5 p-4 sm:p-5">
          <ServerBotPrivacyView
            hideMyBots={activeServer.hideMyBots}
            allowWithoutOwner={activeServer.allowBotInPrivateWithoutOwner}
            disabled={disabledServerIds?.has(activeServer.id)}
            onToggleHideMyBots={(checked) => onToggleHideMyBots(activeServer.id, checked)}
            onToggleAllowWithoutOwner={(checked) => onToggleAllowWithoutOwner(activeServer.id, checked)}
          />

          <div className="flex flex-col gap-2 pt-1">
            <h3 className="text-xs font-medium text-muted-foreground">
              Your bots in this server
            </h3>
            {ownedBotIds.length === 0 ? (
              <p className="text-xs leading-relaxed text-muted-foreground">
                None of your bots are in this server yet. These settings apply automatically once one joins.
              </p>
            ) : botsLoading && activeOwnedBots.length === 0 ? (
              <div role="status" aria-label="Loading bots" className="flex flex-wrap items-center gap-2">
                {ownedBotIds.map((id) => (
                  <Skeleton key={id} className="h-6.5 w-20 rounded-full" />
                ))}
              </div>
            ) : activeOwnedBots.length === 0 ? (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="tabular-nums">
                  {ownedBotIds.length === 1
                    ? "1 of your bots is in this server — couldn’t load its name."
                    : `${ownedBotIds.length} of your bots are in this server — couldn’t load their names.`}
                </span>
                {botsError && onRetryBots ? (
                  <Button type="button" variant="outline" size="xs" onClick={onRetryBots}>
                    Retry
                  </Button>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {activeOwnedBots.map((bot) => (
                  <span
                    key={bot.id}
                    className={[
                      "inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted/65",
                      "py-1 pr-2.5 pl-1.5 text-xs font-medium text-foreground",
                    ].join(" ")}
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
            )}
          </div>
        </div>
      </EmbeddedServerRailShell>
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
  const { updateServerPrivacy, pendingServerIds } = useServerPrivacyMutation()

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
        }
      }),
    [prefsByServer, serversQuery.servers],
  )

  const isLoading =
    (serversQuery.isPending && serversQuery.servers.length === 0)
    || (prefsQuery.isPending && !prefsQuery.data)

  if (isLoading) {
    return (
      <div role="status" aria-busy="true" aria-label="Loading bot visibility" className="flex flex-col gap-5">
        <Skeleton className="h-5 w-88 max-w-full rounded" />
        <Skeleton className="h-104 w-full rounded-2xl" />
      </div>
    )
  }

  if (serversQuery.isError && serversQuery.servers.length === 0) {
    return (
      <ConversationResolutionErrorFrame
        as="div"
        title="Could not load your servers."
        source="bot_visibility"
        error={serversQuery.error}
        retrying={serversQuery.isFetching}
        onRetry={() => { void serversQuery.refetch() }}
      />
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
    trackAnalyticsEvent({
      kind: "interaction",
      name: "privacy.visibility_toggle",
      surface: "privacy_visibility",
      target,
      value: checked ? 1 : 0,
    })
    void updateServerPrivacy({ serverId, ...payload })
  }

  return (
    <BotVisibilityPanel
      servers={items}
      bots={botsQuery.bots}
      botsLoading={botsQuery.isPending || botsQuery.profilesPending}
      botsError={Boolean(botsQuery.isError)}
      onRetryBots={() => { void botsQuery.refetch() }}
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
      disabledServerIds={pendingServerIds}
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
