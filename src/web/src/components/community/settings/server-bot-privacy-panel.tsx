"use client"

import { useId, useMemo } from "react"
import type { AlookServerBotPreference } from "@alook/sdk"
import { AgentAvatar } from "@/components/avatar"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { useBots } from "@/hooks/community/use-bots"
import {
  useServerMyPreferences,
  useServerPrivacyMutation,
} from "@/hooks/community/use-server-preferences"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { tid } from "@/lib/community/testids"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"

export interface ServerBotPrivacyItem {
  readonly id: string
  readonly name: string
  readonly image?: string | null
  readonly hideMyBots: boolean
  readonly allowBotInPrivateWithoutOwner: boolean
}

const BOT_SERVER_PERMISSIONS = [
  {
    key: "hideMyBots",
    label: "Hide my bots",
    description:
      "Show your bots as normal members to others here. Toggling updates all bots here and the default for new ones.",
    shortLabel: "Hide",
    mixedNoun: "hidden",
    serverTestId: tid.serverHideMyBotsSwitch,
    botTestId: tid.serverBotHideSwitch,
    botAriaLabel: (name: string) => `Hide ${name}`,
    serverTelemetry: "hide_my_bots",
    botTelemetry: "bot_hide_my_bots",
  },
  {
    key: "allowBotInPrivateWithoutOwner",
    label: "Let others add my bots to private channels I'm not in",
    description:
      "Allow teammates to add your bots to private channels you aren't in. Toggling updates all bots here and the default for new ones.",
    shortLabel: "Private invites",
    mixedNoun: "allowed",
    serverTestId: tid.serverBotPrivacySwitch,
    botTestId: tid.serverBotPrivateSwitch,
    botAriaLabel: (name: string) => `Allow private invites for ${name}`,
    serverTelemetry: "allow_private_without_owner",
    botTelemetry: "bot_allow_private_without_owner",
  },
] as const

type BotServerPermissionKey = (typeof BOT_SERVER_PERMISSIONS)[number]["key"]

export interface BotServerPreferenceToggle {
  readonly key: BotServerPermissionKey
  readonly checked: boolean
  readonly botId?: string
}

export function trackBotVisibilityToggle(
  surface: "server_settings" | "privacy_visibility",
  toggle: BotServerPreferenceToggle,
) {
  const perm = BOT_SERVER_PERMISSIONS.find((item) => item.key === toggle.key)
  if (!perm) return
  trackAnalyticsEvent({
    kind: "interaction",
    name: "privacy.visibility_toggle",
    surface,
    target: toggle.botId ? perm.botTelemetry : perm.serverTelemetry,
    value: toggle.checked ? 1 : 0,
  })
}

export function buildServerBotPrivacyItems(
  preferences: readonly AlookServerBotPreference[],
  bots: readonly { readonly id: string; readonly name: string; readonly image?: string | null }[],
): ServerBotPrivacyItem[] {
  const botById = new Map(bots.map((bot) => [bot.id, bot]))
  return preferences.flatMap((entry) => {
    const bot = botById.get(entry.botId)
    if (!bot) return []
    return [{
      id: bot.id,
      name: bot.name,
      image: bot.image,
      hideMyBots: entry.hideMyBots,
      allowBotInPrivateWithoutOwner: entry.allowBotInPrivateWithoutOwner,
    }]
  })
}

function PreferenceSwitchRow({
  label,
  description,
  mixedBadge,
  testId,
  checked,
  disabled,
  onCheckedChange,
}: {
  label: string
  description: string
  mixedBadge: string | null
  testId: string
  checked: boolean
  disabled: boolean
  onCheckedChange: (checked: boolean) => void
}) {
  const badgeId = useId()
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm leading-snug font-medium text-foreground">{label}</span>
          {mixedBadge ? (
            <span
              id={badgeId}
              className="rounded-full bg-muted px-2 py-0.5 text-2xs leading-tight font-medium text-muted-foreground tabular-nums"
            >
              {mixedBadge}
            </span>
          ) : null}
        </div>
        <p className="max-w-[60ch] text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
      <Switch
        data-testid={testId}
        aria-label={label}
        aria-describedby={mixedBadge ? badgeId : undefined}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
        className="mt-0.5 shrink-0"
      />
    </div>
  )
}

export function ServerBotPrivacyView({
  hideMyBots,
  allowWithoutOwner,
  bots = [],
  ownedBotCount,
  botsLoading = false,
  botsError = false,
  onRetryBots,
  disabled = false,
  pendingBotIds,
  onToggle,
}: {
  hideMyBots: boolean
  allowWithoutOwner: boolean
  bots?: readonly ServerBotPrivacyItem[]
  ownedBotCount?: number
  botsLoading?: boolean
  botsError?: boolean
  onRetryBots?: () => void
  disabled?: boolean
  pendingBotIds?: ReadonlySet<string>
  onToggle: (toggle: BotServerPreferenceToggle) => void
}) {
  const totalBots = ownedBotCount ?? bots.length
  const hasResolvedBots = bots.length > 0
  const serverControlsDisabled = disabled || Boolean(pendingBotIds && pendingBotIds.size > 0)
  const serverDefaults: Record<BotServerPermissionKey, boolean> = {
    hideMyBots,
    allowBotInPrivateWithoutOwner: allowWithoutOwner,
  }

  return (
    <div className="flex flex-col gap-7">
      <div className="space-y-5">
        {BOT_SERVER_PERMISSIONS.map((perm) => {
          const activeCount = bots.filter((bot) => bot[perm.key]).length
          const isMixed = hasResolvedBots && activeCount > 0 && activeCount < bots.length
          const checked = hasResolvedBots ? activeCount === bots.length : serverDefaults[perm.key]
          return (
            <PreferenceSwitchRow
              key={perm.key}
              label={perm.label}
              description={perm.description}
              mixedBadge={isMixed ? `${activeCount} of ${bots.length} ${perm.mixedNoun}` : null}
              testId={perm.serverTestId}
              checked={checked}
              disabled={serverControlsDisabled}
              onCheckedChange={(next) => onToggle({ key: perm.key, checked: next })}
            />
          )
        })}
      </div>

      <div className="@container flex flex-col gap-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">Your bots in this server</h3>
          {totalBots > 0 ? (
            <span className="text-2xs text-muted-foreground/80 tabular-nums">
              {totalBots} {totalBots === 1 ? "bot" : "bots"}
            </span>
          ) : null}
        </div>

        {totalBots === 0 ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            None of your bots are in this server yet. These settings apply automatically once one joins.
          </p>
        ) : botsLoading && bots.length === 0 ? (
          <div role="status" aria-label="Loading bots" className="flex flex-col gap-2">
            {Array.from({ length: totalBots }, (_, index) => (
              <Skeleton key={index} className="h-11 w-full rounded-xl" />
            ))}
          </div>
        ) : bots.length === 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {totalBots === 1
                ? "1 of your bots is in this server — couldn't load its details."
                : `${totalBots} of your bots are in this server — couldn't load their details.`}
            </span>
            {botsError && onRetryBots ? (
              <Button type="button" variant="outline" size="xs" onClick={onRetryBots}>
                Retry
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {bots.map((bot) => {
              const rowDisabled = disabled || Boolean(pendingBotIds?.has(bot.id))
              return (
                <div
                  key={bot.id}
                  className={[
                    "flex flex-col gap-2.5 rounded-xl bg-muted/40 px-3.5 py-2.5",
                    "@md:flex-row @md:items-center @md:justify-between @md:gap-4",
                  ].join(" ")}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <AgentAvatar
                      name={bot.name}
                      avatarUrl={bot.image}
                      seed={bot.id}
                      size={24}
                      className="size-6 shrink-0 [&_svg]:size-full!"
                      alt=""
                    />
                    <span className="min-w-0 truncate text-sm leading-snug font-medium text-foreground">
                      {bot.name}
                    </span>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 @md:justify-end @md:gap-5">
                    {BOT_SERVER_PERMISSIONS.map((perm) => (
                      <label
                        key={perm.key}
                        className={[
                          "inline-flex cursor-pointer items-center gap-2 text-xs leading-snug",
                          "text-muted-foreground select-none has-disabled:cursor-not-allowed",
                        ].join(" ")}
                      >
                        <span>{perm.shortLabel}</span>
                        <Switch
                          size="sm"
                          data-testid={perm.botTestId(bot.id)}
                          aria-label={perm.botAriaLabel(bot.name)}
                          checked={bot[perm.key]}
                          disabled={rowDisabled}
                          onCheckedChange={(next) =>
                            onToggle({ botId: bot.id, key: perm.key, checked: next })
                          }
                        />
                      </label>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

export function ServerBotPrivacyPanel({ serverId }: { serverId: string }) {
  const prefsQuery = useServerMyPreferences(serverId, true)
  const botsQuery = useBots()
  const { updatePrivacy, isServerPending, getPendingBotIds } = useServerPrivacyMutation()

  const hideMyBots = prefsQuery.data?.hideMyBots ?? true
  const allowWithoutOwner = prefsQuery.data?.allowBotInPrivateWithoutOwner ?? false
  const botPreferences = prefsQuery.data?.botPreferences

  const botRows = useMemo(
    () => buildServerBotPrivacyItems(botPreferences ?? [], botsQuery.bots),
    [botPreferences, botsQuery.bots],
  )

  if (prefsQuery.isLoading && !prefsQuery.data) {
    return (
      <div className="space-y-3 py-1">
        <Skeleton className="h-20 w-full rounded-xl" />
        <Skeleton className="h-20 w-full rounded-xl" />
        <Skeleton className="h-14 w-full rounded-xl" />
      </div>
    )
  }

  if (prefsQuery.isError && !prefsQuery.data) {
    return (
      <ConversationResolutionErrorFrame
        as="div"
        title="Could not load bot privacy settings."
        source="server_bot_privacy"
        error={prefsQuery.error}
        retrying={prefsQuery.isFetching}
        onRetry={() => { void prefsQuery.refetch() }}
      />
    )
  }

  return (
    <ServerBotPrivacyView
      hideMyBots={hideMyBots}
      allowWithoutOwner={allowWithoutOwner}
      bots={botRows}
      ownedBotCount={botPreferences?.length ?? 0}
      botsLoading={botsQuery.isPending || botsQuery.profilesPending}
      botsError={Boolean(botsQuery.isError)}
      onRetryBots={() => { void botsQuery.refetch() }}
      disabled={isServerPending(serverId)}
      pendingBotIds={getPendingBotIds(serverId)}
      onToggle={(toggle) => {
        trackBotVisibilityToggle("server_settings", toggle)
        void updatePrivacy({
          serverId,
          ...(toggle.botId ? { botId: toggle.botId } : {}),
          [toggle.key]: toggle.checked,
        })
      }}
    />
  )
}
