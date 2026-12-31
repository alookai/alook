"use client"

import { useMemo } from "react"
import { community_bots_visibility_empty_desc } from "#paraglide/messages/community_bots_visibility_empty_desc"
import { community_bots_visibility_empty_title } from "#paraglide/messages/community_bots_visibility_empty_title"
import { community_bots_visibility_intro } from "#paraglide/messages/community_bots_visibility_intro"
import {
  community_bots_visibility_load_prefs_error,
} from "#paraglide/messages/community_bots_visibility_load_prefs_error"
import {
  community_bots_visibility_load_servers_error,
} from "#paraglide/messages/community_bots_visibility_load_servers_error"
import { community_bots_visibility_loading_aria } from "#paraglide/messages/community_bots_visibility_loading_aria"
import { community_bots_visibility_sync_note } from "#paraglide/messages/community_bots_visibility_sync_note"
import {
  community_bots_visibility_tooltip_hidden_all,
} from "#paraglide/messages/community_bots_visibility_tooltip_hidden_all"
import {
  community_bots_visibility_tooltip_hidden_mixed,
} from "#paraglide/messages/community_bots_visibility_tooltip_hidden_mixed"
import {
  community_bots_visibility_tooltip_hidden_none,
} from "#paraglide/messages/community_bots_visibility_tooltip_hidden_none"
import {
  community_bots_visibility_tooltip_private_mixed,
} from "#paraglide/messages/community_bots_visibility_tooltip_private_mixed"
import {
  community_bots_visibility_tooltip_private_on,
} from "#paraglide/messages/community_bots_visibility_tooltip_private_on"
import {
  community_bots_visibility_tooltip_readonly_mixed,
} from "#paraglide/messages/community_bots_visibility_tooltip_readonly_mixed"
import { community_members_perm_read_only } from "#paraglide/messages/community_members_perm_read_only"
import type { AlookServerBotPreference, BotAccessMode } from "@alook/sdk"
import { EyeOff } from "@/components/icons/lucide"
import { ServerIcon } from "@/components/community/server-icon"
import {
  buildServerBotPrivacyItems,
  ServerBotPrivacyView,
  toServerPrivacyUpdateInput,
  trackBotVisibilityToggle,
  type BotServerPreferenceToggle,
} from "@/components/community/settings/server-bot-privacy-panel"
import {
  EmbeddedServerRailShell,
  type EmbeddedRailServerItem,
} from "@/components/community/shell/rail/embedded-server-rail-shell"
import { Skeleton } from "@/components/ui/skeleton"
import { useBots } from "@/hooks/community/use-bots"
import {
  useAllServerMyPreferences,
  useServerPrivacyMutation,
} from "@/hooks/community/use-server-preferences"
import { useServers } from "@/hooks/community/use-servers"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import type { ServerBadge } from "@alook/shared/community-resources"
import { tid } from "@/lib/community/testids"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"

export interface BotVisibilityServerItem {
  readonly id: string
  readonly name: string
  readonly initial: string
  readonly icon?: string | null
  readonly official?: boolean
  readonly badge?: ServerBadge | null
  readonly hideMyBots: boolean
  readonly allowBotInPrivateWithoutOwner: boolean
  readonly botAccessMode?: BotAccessMode
  readonly botPreferences: readonly AlookServerBotPreference[]
}

interface BotVisibilityBotInfo {
  readonly id: string
  readonly name: string
  readonly image?: string | null
}

function formatServerTooltip(server: BotVisibilityServerItem): string {
  const n = server.botPreferences.length
  const pick = (count: number, fallback: boolean, mixed: string, on: string, off: string | null = null) =>
    n > 0 && count > 0 && count < n ? mixed : (n > 0 ? count === n : fallback) ? on : off
  const hidden = server.botPreferences.filter((i) => i.hideMyBots).length
  const priv = server.botPreferences.filter((i) => i.allowBotInPrivateWithoutOwner).length
  const ro = server.botPreferences.filter((i) => i.botAccessMode === "read_only").length
  return [
    server.name,
    pick(
      hidden,
      server.hideMyBots,
      community_bots_visibility_tooltip_hidden_mixed({ count: String(hidden), total: String(n) }),
      community_bots_visibility_tooltip_hidden_all(),
      community_bots_visibility_tooltip_hidden_none(),
    ),
    pick(
      priv,
      server.allowBotInPrivateWithoutOwner,
      community_bots_visibility_tooltip_private_mixed({ count: String(priv), total: String(n) }),
      community_bots_visibility_tooltip_private_on(),
    ),
    pick(
      ro,
      server.botAccessMode === "read_only",
      community_bots_visibility_tooltip_readonly_mixed({ count: String(ro), total: String(n) }),
      community_members_perm_read_only(),
    ),
  ].filter(Boolean).join(" · ")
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
  pendingBotIds,
  onToggle,
}: {
  servers: readonly BotVisibilityServerItem[]
  bots: readonly BotVisibilityBotInfo[]
  botsLoading?: boolean
  botsError?: boolean
  onRetryBots?: () => void
  selectedServerId?: string | null
  onSelectServer: (serverId: string) => void
  disabledServerIds?: ReadonlySet<string>
  pendingBotIds?: ReadonlySet<string>
  onToggle: (serverId: string, toggle: BotServerPreferenceToggle) => void
}) {
  const activeServer =
    (selectedServerId ? servers.find((s) => s.id === selectedServerId) : undefined) ?? servers[0]
  const railServers = useMemo<EmbeddedRailServerItem[]>(
    () =>
      servers.map((server) => ({
        id: server.id,
        name: server.name,
        initial: server.initial,
        icon: server.icon,
        official: server.official,
        badge: server.badge,
        tooltip: formatServerTooltip(server),
      })),
    [servers],
  )

  if (!activeServer) {
    return (
      <div className="flex w-full flex-1 flex-col gap-6 pb-6 sm:pb-8">
        <p className="text-sm leading-relaxed text-muted-foreground">
          {community_bots_visibility_intro()}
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
            <h2 className="text-base font-medium text-foreground">
              {community_bots_visibility_empty_title()}
            </h2>
            <p className="max-w-md text-sm text-muted-foreground">
              {community_bots_visibility_empty_desc()}
            </p>
          </div>
        </div>
      </div>
    )
  }

  const activeBotRows = buildServerBotPrivacyItems(activeServer.botPreferences, bots)

  return (
    <div className="flex w-full flex-1 flex-col gap-5">
      <p className="text-sm leading-relaxed text-muted-foreground">
        {community_bots_visibility_intro()}{" "}
        {community_bots_visibility_sync_note()}
      </p>

      <EmbeddedServerRailShell
        servers={railServers}
        activeKey={activeServer.id}
        onSelectServer={onSelectServer}
        railSlot="privacy-visibility-rail"
        serverSlot="privacy-visibility-rail-server"
        serverTestId={tid.privacyVisibilityRailServer}
        className="min-h-104 flex-1 rounded-b-none border-b-0"
      >
        <div className="flex min-h-11 shrink-0 items-center gap-2.5 px-4 pt-3.5 pb-1 sm:px-5 sm:pt-4 sm:pb-1">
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

        <div className="flex flex-1 flex-col p-4 pt-3 pb-6 sm:p-5 sm:pt-3.5 sm:pb-8">
          <ServerBotPrivacyView
            hideMyBots={activeServer.hideMyBots}
            allowWithoutOwner={activeServer.allowBotInPrivateWithoutOwner}
            botAccessMode={activeServer.botAccessMode}
            bots={activeBotRows}
            ownedBotCount={activeServer.botPreferences.length}
            botsLoading={botsLoading}
            botsError={botsError}
            onRetryBots={onRetryBots}
            disabled={disabledServerIds?.has(activeServer.id)}
            pendingBotIds={pendingBotIds}
            helpSurface="privacy_visibility"
            onToggle={(toggle) => onToggle(activeServer.id, toggle)}
          />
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
  const { updatePrivacy, pendingServerIds, getPendingBotIds } = useServerPrivacyMutation()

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
          badge: server.badge,
          hideMyBots: pref?.hideMyBots ?? true,
          allowBotInPrivateWithoutOwner: pref?.allowBotInPrivateWithoutOwner ?? false,
          botAccessMode: pref?.botAccessMode ?? "read_write",
          botPreferences: pref?.botPreferences ?? [],
        }
      }),
    [prefsByServer, serversQuery.servers],
  )

  const isLoading =
    (serversQuery.isPending && serversQuery.servers.length === 0)
    || (prefsQuery.isPending && !prefsQuery.data)

  if (isLoading) {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label={community_bots_visibility_loading_aria()}
        className="flex flex-1 flex-col gap-5 pb-6 sm:pb-8"
      >
        <Skeleton className="h-5 w-88 max-w-full rounded" />
        <Skeleton className="min-h-104 w-full flex-1 rounded-2xl" />
      </div>
    )
  }

  if (serversQuery.isError && serversQuery.servers.length === 0) {
    return (
      <div className="pb-6 sm:pb-8">
        <ConversationResolutionErrorFrame
          as="div"
          title={community_bots_visibility_load_servers_error()}
          source="bot_visibility"
          error={serversQuery.error}
          retrying={serversQuery.isFetching}
          onRetry={() => { void serversQuery.refetch() }}
        />
      </div>
    )
  }

  if (prefsQuery.isError && !prefsQuery.data) {
    return (
      <div className="pb-6 sm:pb-8">
        <ConversationResolutionErrorFrame
          as="div"
          title={community_bots_visibility_load_prefs_error()}
          source="bot_visibility"
          error={prefsQuery.error}
          retrying={prefsQuery.isFetching}
          onRetry={() => { void prefsQuery.refetch() }}
        />
      </div>
    )
  }

  const activeServerId =
    (requestedServerId && items.some((s) => s.id === requestedServerId)
      ? requestedServerId
      : items[0]?.id) ?? ""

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
      pendingBotIds={activeServerId ? getPendingBotIds(activeServerId) : undefined}
      onToggle={(serverId, toggle) => {
        trackBotVisibilityToggle("privacy_visibility", toggle)
        void updatePrivacy(toServerPrivacyUpdateInput(serverId, toggle))
      }}
    />
  )
}
