"use client"

import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_state_retrying } from "#paraglide/messages/common_state_retrying"
import { community_settings_notif_bot_all_hint } from "#paraglide/messages/community_settings_notif_bot_all_hint"
import {
  community_settings_notif_bot_forbidden_title,
} from "#paraglide/messages/community_settings_notif_bot_forbidden_title"
import {
  community_settings_notif_bot_mentions_hint,
} from "#paraglide/messages/community_settings_notif_bot_mentions_hint"
import {
  community_settings_notif_bot_mentions_label,
} from "#paraglide/messages/community_settings_notif_bot_mentions_label"
import { community_settings_notif_bot_off_hint } from "#paraglide/messages/community_settings_notif_bot_off_hint"
import {
  community_settings_notif_bot_refresh_error,
} from "#paraglide/messages/community_settings_notif_bot_refresh_error"
import {
  community_settings_notif_bot_update_error,
} from "#paraglide/messages/community_settings_notif_bot_update_error"
import {
  community_settings_notif_bots_load_error,
} from "#paraglide/messages/community_settings_notif_bots_load_error"
import { community_settings_notif_for_bot_aria } from "#paraglide/messages/community_settings_notif_for_bot_aria"
import { community_settings_notif_human_all_hint } from "#paraglide/messages/community_settings_notif_human_all_hint"
import {
  community_settings_notif_human_mentions_hint,
} from "#paraglide/messages/community_settings_notif_human_mentions_hint"
import { community_settings_notif_this_bot } from "#paraglide/messages/community_settings_notif_this_bot"
import { community_settings_notif_off } from "#paraglide/messages/community_settings_notif_off"
import {
  community_settings_notif_use_server_default,
} from "#paraglide/messages/community_settings_notif_use_server_default"
import {
  community_settings_notif_use_server_default_hint,
} from "#paraglide/messages/community_settings_notif_use_server_default_hint"
import {
  community_settings_notif_your_server_aria,
} from "#paraglide/messages/community_settings_notif_your_server_aria"
import { community_settings_trust_notif_all } from "#paraglide/messages/community_settings_trust_notif_all"
import { community_settings_trust_notif_mentions } from "#paraglide/messages/community_settings_trust_notif_mentions"
import { community_settings_server_notif_actor_aria } from "#paraglide/messages/community_settings_server_notif_actor_aria"
import { community_settings_server_notif_actor_self } from "#paraglide/messages/community_settings_server_notif_actor_self"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useMemo } from "react"
import {
  NOTIF_LEVELS,
  notifLevelDisplay,
  USE_SERVER_DEFAULT,
  type ServerDefaultNotificationLevel,
} from "@alook/shared"
import { Button } from "@/components/ui/button"
import { FieldLabel } from "@/components/ui/field"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useBots } from "@/hooks/community/use-bots"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import {
  resolveServerNotificationDisplayLevel,
  useBotNotificationSetting,
  useSetBotNotificationSetting,
} from "@/hooks/community/use-notification-settings"
import { useServerMyPreferences } from "@/hooks/community/use-server-preferences"
import { getErrorMessage, toastApiError } from "@/lib/api/client"
import { SERVER_ERROR_MAP } from "@/lib/community/servers/server-error-map"
import { getNotifLevelCopy } from "@/lib/community/channels/notif-level-copy"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { serverNotificationActorDescription } from "./settings-types"

export function SettingsNotifications({
  serverId,
  serverName,
  level,
  serverDefaultNotificationLevel,
  hasServerOverride,
  onSetLevel,
  showDescription = true,
}: {
  serverId: string
  serverName?: string
  level?: string
  serverDefaultNotificationLevel?: ServerDefaultNotificationLevel
  hasServerOverride?: boolean
  onSetLevel?: (l: string) => void
  showDescription?: boolean
}) {
  const { bots } = useBots()
  const prefsQuery = useServerMyPreferences(serverId, bots.length > 0)
  const memberOwnedBotIds = prefsQuery.data?.memberOwnedBotIds
  const serverBots = useMemo(() => {
    if (!memberOwnedBotIds || memberOwnedBotIds.length === 0) return []
    const memberSet = new Set(memberOwnedBotIds)
    return bots.filter((bot) => memberSet.has(bot.id))
  }, [bots, memberOwnedBotIds])
  const [selectedBotId, setSelectedBotId] = useAtom(useCreateAtom<string | null>(null))
  const selectedBot = selectedBotId ? serverBots.find((bot) => bot.id === selectedBotId) ?? null : null
  const botId = selectedBot?.id ?? null
  const botSetting = useBotNotificationSetting(botId, { kind: "server", id: serverId })
  const setBotSetting = useSetBotNotificationSetting()
  const notificationView = useCommunityViewSource(
    `bot-server-notifications:${serverId}:${botId}`,
    Boolean(botId),
  )
  const showServerDefaultOption = serverDefaultNotificationLevel !== undefined
  const selectedLevel = botId
    ? botSetting.data === undefined
      ? ""
      : showServerDefaultOption && botSetting.data.level === null
        ? USE_SERVER_DEFAULT
        : notifLevelDisplay((botSetting.data.level ?? "all") as "all" | "mentions" | "nothing")
    : showServerDefaultOption && !hasServerOverride
      ? USE_SERVER_DEFAULT
      : resolveServerNotificationDisplayLevel(level, serverDefaultNotificationLevel)
  const botDisplayName = selectedBot?.name ?? community_settings_notif_this_bot()
  const serverDefaultLabel =
    serverDefaultNotificationLevel === "mentions"
      ? community_settings_trust_notif_mentions()
      : community_settings_trust_notif_all()
  const botCopy = {
    all: {
      label: community_settings_trust_notif_all(),
      hint: community_settings_notif_bot_all_hint(),
    },
    mentions: {
      label: community_settings_notif_bot_mentions_label(),
      hint: community_settings_notif_bot_mentions_hint(),
    },
    nothing: {
      label: community_settings_notif_off(),
      hint: community_settings_notif_bot_off_hint(),
    },
  } as const
  const humanHint: Partial<Record<"all" | "mentions" | "nothing", string>> = {
    all: community_settings_notif_human_all_hint(),
    mentions: community_settings_notif_human_mentions_hint(),
  }
  const levels: Array<{
    value: string
    raw: "all" | "mentions" | "nothing" | null
    label: string
    hint: string
  }> = [
    ...(showServerDefaultOption
      ? [{
          value: USE_SERVER_DEFAULT,
          raw: null,
          label: community_settings_notif_use_server_default({ level: serverDefaultLabel }),
          hint: community_settings_notif_use_server_default_hint(),
        }]
      : []),
    ...NOTIF_LEVELS.map((l) => {
      const copy = getNotifLevelCopy(l.value)
      return {
        value: l.display,
        raw: l.value,
        label: botId ? botCopy[l.value].label : copy.label,
        hint: botId ? botCopy[l.value].hint : (humanHint[l.value] ?? copy.hint),
      }
    }),
  ]
  const update = (display: string, raw: "all" | "mentions" | "nothing" | null) => {
    if (!botId) return onSetLevel?.(display)
    if (!botSetting.confirmed) return
    setBotSetting.mutate(
      { botId, scope: { kind: "server", id: serverId }, level: raw, assertActive: notificationView.capture() },
      {
        onError: (error) =>
          toastApiError(error, community_settings_notif_bot_update_error(), {
            map: SERVER_ERROR_MAP,
          }),
      },
    )
  }

  return (
    <div className="w-full space-y-2">
      {(showDescription || botId) && (
        <div className="mb-3 text-sm text-muted-foreground">
          {serverNotificationActorDescription({ serverName, botName: botId ? botDisplayName : null })}
        </div>
      )}
      {bots.length > 0 && prefsQuery.isError && !prefsQuery.data && (
        <div role="alert" className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
          <span>
            {getErrorMessage(
              prefsQuery.error,
              community_settings_notif_bots_load_error(),
              SERVER_ERROR_MAP,
            )}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={prefsQuery.isFetching}
            onClick={() => { void prefsQuery.refetch() }}
          >
            {prefsQuery.isFetching ? common_state_retrying() : common_action_retry()}
          </Button>
        </div>
      )}
      {serverBots.length > 0 && (
        <Tabs
          value={botId ?? "__self__"}
          onValueChange={(v) => setSelectedBotId(v === "__self__" ? null : v)}
          className="mb-4 max-w-full"
        >
          <div className="max-w-full overflow-x-auto scrollbar-none py-2 -my-2">
            <TabsList
              size="sm"
              aria-label={community_settings_server_notif_actor_aria()}
              className="w-max max-w-none flex-nowrap"
            >
              <TabsTrigger value="__self__">{community_settings_server_notif_actor_self()}</TabsTrigger>
              {serverBots.map((bot) => (
                <TabsTrigger key={bot.id} value={bot.id}>{bot.name}</TabsTrigger>
              ))}
            </TabsList>
          </div>
        </Tabs>
      )}
      {botId && botSetting.isError && (
        <ConversationResolutionErrorFrame
          as="div"
          source="server_bot_notifications"
          error={botSetting.error}
          title={
            botSetting.forbidden
              ? community_settings_notif_bot_forbidden_title()
              : community_settings_notif_bot_refresh_error()
          }
          retrying={botSetting.isFetching}
          onRetry={() => { void botSetting.refetch() }}
        />
      )}
      <RadioGroup
        value={selectedLevel}
        aria-label={
          botId
            ? community_settings_notif_for_bot_aria({ name: botDisplayName })
            : community_settings_notif_your_server_aria()
        }
        onValueChange={(value) => {
          const choice = levels.find((item) => item.value === value)
          if (choice) update(choice.value, choice.raw)
        }}
      >
        {levels.map((l) => (
          <FieldLabel
            key={l.value}
            variant="option"
            data-selected={selectedLevel === l.value || undefined}
            className="min-h-11 items-center gap-3 p-2"
          >
            <RadioGroupItem
              value={l.value}
              disabled={Boolean(botId && (!botSetting.confirmed || setBotSetting.isPending))}
            />
            <div className="min-w-0 flex-1">
              <div className="text-sm font-medium">{l.label}</div>
              <div className="text-xs text-muted-foreground">{l.hint}</div>
            </div>
          </FieldLabel>
        ))}
      </RadioGroup>
    </div>
  )
}
