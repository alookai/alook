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

export function resolveServerBotPreferences(input: {
  readonly hideMyBots: boolean
  readonly allowBotInPrivateWithoutOwner: boolean
  readonly memberOwnedBotIds?: readonly string[]
  readonly botPreferences?: readonly AlookServerBotPreference[]
}): readonly AlookServerBotPreference[] {
  if (input.botPreferences) return input.botPreferences
  return (input.memberOwnedBotIds ?? []).map((botId) => ({
    botId,
    hideMyBots: input.hideMyBots,
    allowBotInPrivateWithoutOwner: input.allowBotInPrivateWithoutOwner,
  }))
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
  onToggleHideMyBots,
  onToggleAllowWithoutOwner,
  onToggleBotHide,
  onToggleBotAllowWithoutOwner,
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
  onToggleHideMyBots: (checked: boolean) => void
  onToggleAllowWithoutOwner: (checked: boolean) => void
  onToggleBotHide?: (botId: string, checked: boolean) => void
  onToggleBotAllowWithoutOwner?: (botId: string, checked: boolean) => void
}) {
  const hideMixedId = useId()
  const privateMixedId = useId()
  const totalBots = ownedBotCount ?? bots.length
  const hiddenBotCount = bots.filter((bot) => bot.hideMyBots).length
  const privateBotCount = bots.filter((bot) => bot.allowBotInPrivateWithoutOwner).length
  const hasResolvedBots = bots.length > 0
  const hasPendingBots = Boolean(pendingBotIds && pendingBotIds.size > 0)
  const serverControlsDisabled = disabled || hasPendingBots
  const isMixedHide = hasResolvedBots && hiddenBotCount > 0 && hiddenBotCount < bots.length
  const isMixedPrivate = hasResolvedBots && privateBotCount > 0 && privateBotCount < bots.length
  const effectiveHideChecked = hasResolvedBots ? hiddenBotCount === bots.length : hideMyBots
  const effectivePrivateChecked = hasResolvedBots
    ? privateBotCount === bots.length
    : allowWithoutOwner

  return (
    <div className="flex flex-col gap-7">
      <div className="space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm leading-snug font-medium text-foreground">
                Hide my bots
              </span>
              {isMixedHide ? (
                <span
                  id={hideMixedId}
                  className="rounded-full bg-muted px-2 py-0.5 text-2xs leading-tight font-medium text-muted-foreground tabular-nums"
                >
                  {hiddenBotCount} of {bots.length} hidden
                </span>
              ) : null}
            </div>
            <p className="max-w-[60ch] text-xs leading-relaxed text-muted-foreground">
              Show your bots as normal members to others here. Toggling updates all bots here and
              the default for new ones.
            </p>
          </div>
          <Switch
            data-testid={tid.serverHideMyBotsSwitch}
            aria-label="Hide my bots"
            aria-describedby={isMixedHide ? hideMixedId : undefined}
            checked={effectiveHideChecked}
            disabled={serverControlsDisabled}
            onCheckedChange={onToggleHideMyBots}
            className="mt-0.5 shrink-0"
          />
        </div>

        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm leading-snug font-medium text-foreground">
                Let others add my bots to private channels I&apos;m not in
              </span>
              {isMixedPrivate ? (
                <span
                  id={privateMixedId}
                  className="rounded-full bg-muted px-2 py-0.5 text-2xs leading-tight font-medium text-muted-foreground tabular-nums"
                >
                  {privateBotCount} of {bots.length} allowed
                </span>
              ) : null}
            </div>
            <p className="max-w-[60ch] text-xs leading-relaxed text-muted-foreground">
              Allow teammates to add your bots to private channels you aren&apos;t in. Toggling updates
              all bots here and the default for new ones.
            </p>
          </div>
          <Switch
            data-testid={tid.serverBotPrivacySwitch}
            aria-label="Let others add my bots to private channels I'm not in"
            aria-describedby={isMixedPrivate ? privateMixedId : undefined}
            checked={effectivePrivateChecked}
            disabled={serverControlsDisabled}
            onCheckedChange={onToggleAllowWithoutOwner}
            className="mt-0.5 shrink-0"
          />
        </div>
      </div>

      <div className="@container flex flex-col gap-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            Your bots in this server
          </h3>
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
                    <label className="inline-flex cursor-pointer items-center gap-2 text-xs leading-snug text-muted-foreground select-none has-disabled:cursor-not-allowed">
                      <span>Hide</span>
                      <Switch
                        size="sm"
                        data-testid={tid.serverBotHideSwitch(bot.id)}
                        aria-label={`Hide ${bot.name}`}
                        checked={bot.hideMyBots}
                        disabled={rowDisabled || !onToggleBotHide}
                        onCheckedChange={(checked) => onToggleBotHide?.(bot.id, checked)}
                      />
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-2 text-xs leading-snug text-muted-foreground select-none has-disabled:cursor-not-allowed">
                      <span>Private invites</span>
                      <Switch
                        size="sm"
                        data-testid={tid.serverBotPrivateSwitch(bot.id)}
                        aria-label={`Allow private invites for ${bot.name}`}
                        checked={bot.allowBotInPrivateWithoutOwner}
                        disabled={rowDisabled || !onToggleBotAllowWithoutOwner}
                        onCheckedChange={(checked) =>
                          onToggleBotAllowWithoutOwner?.(bot.id, checked)
                        }
                      />
                    </label>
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
  const { updateServerPrivacy, updateBotPrivacy, isServerPending, getPendingBotIds } =
    useServerPrivacyMutation()

  const hideMyBots = prefsQuery.data?.hideMyBots ?? true
  const allowWithoutOwner = prefsQuery.data?.allowBotInPrivateWithoutOwner ?? false
  const botPreferences = prefsQuery.data?.botPreferences
  const ownedBotIds = prefsQuery.data?.memberOwnedBotIds

  const botRows = useMemo<ServerBotPrivacyItem[]>(() => {
    const entries = resolveServerBotPreferences({
      hideMyBots,
      allowBotInPrivateWithoutOwner: allowWithoutOwner,
      memberOwnedBotIds: ownedBotIds,
      botPreferences,
    })
    return buildServerBotPrivacyItems(entries, botsQuery.bots)
  }, [allowWithoutOwner, botPreferences, botsQuery.bots, hideMyBots, ownedBotIds])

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
      ownedBotCount={botPreferences?.length ?? ownedBotIds?.length ?? 0}
      botsLoading={botsQuery.isPending || botsQuery.profilesPending}
      botsError={Boolean(botsQuery.isError)}
      onRetryBots={() => { void botsQuery.refetch() }}
      disabled={isServerPending(serverId)}
      pendingBotIds={getPendingBotIds(serverId)}
      onToggleHideMyBots={(checked) => {
        trackServerBotPrivacyToggle("hide_my_bots", checked)
        void updateServerPrivacy({ serverId, hideMyBots: checked })
      }}
      onToggleAllowWithoutOwner={(checked) => {
        trackServerBotPrivacyToggle("allow_private_without_owner", checked)
        void updateServerPrivacy({ serverId, allowBotInPrivateWithoutOwner: checked })
      }}
      onToggleBotHide={(botId, checked) => {
        trackServerBotPrivacyToggle("bot_hide_my_bots", checked)
        void updateBotPrivacy({ serverId, botId, hideMyBots: checked })
      }}
      onToggleBotAllowWithoutOwner={(botId, checked) => {
        trackServerBotPrivacyToggle("bot_allow_private_without_owner", checked)
        void updateBotPrivacy({ serverId, botId, allowBotInPrivateWithoutOwner: checked })
      }}
    />
  )
}

function trackServerBotPrivacyToggle(
  target:
    | "hide_my_bots"
    | "allow_private_without_owner"
    | "bot_hide_my_bots"
    | "bot_allow_private_without_owner",
  checked: boolean,
) {
  trackAnalyticsEvent({
    kind: "interaction",
    name: "privacy.visibility_toggle",
    surface: "server_settings",
    target,
    value: checked ? 1 : 0,
  })
}
