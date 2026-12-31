"use client"

import { common_action_hide } from "#paraglide/messages/common_action_hide"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { community_billing_cap_unit_bot_one } from "#paraglide/messages/community_billing_cap_unit_bot_one"
import { community_billing_cap_unit_bot_other } from "#paraglide/messages/community_billing_cap_unit_bot_other"
import { community_bots_privacy_loading_bots } from "#paraglide/messages/community_bots_privacy_loading_bots"
import { community_members_perm_read_only } from "#paraglide/messages/community_members_perm_read_only"
import {
  community_onboarding_privacy_gallery_title,
} from "#paraglide/messages/community_onboarding_privacy_gallery_title"
import {
  community_onboarding_privacy_private_pill,
} from "#paraglide/messages/community_onboarding_privacy_private_pill"
import { community_settings_bot_privacy_empty } from "#paraglide/messages/community_settings_bot_privacy_empty"
import { community_settings_bot_privacy_enable_all } from "#paraglide/messages/community_settings_bot_privacy_enable_all"
import {
  community_settings_bot_privacy_hide_bot_aria,
} from "#paraglide/messages/community_settings_bot_privacy_hide_bot_aria"
import { community_settings_bot_privacy_hide_desc } from "#paraglide/messages/community_settings_bot_privacy_hide_desc"
import { community_settings_bot_privacy_hide_label } from "#paraglide/messages/community_settings_bot_privacy_hide_label"
import { community_settings_bot_privacy_load_error } from "#paraglide/messages/community_settings_bot_privacy_load_error"
import {
  community_settings_bot_privacy_mixed_allowed,
} from "#paraglide/messages/community_settings_bot_privacy_mixed_allowed"
import {
  community_settings_bot_privacy_mixed_hidden,
} from "#paraglide/messages/community_settings_bot_privacy_mixed_hidden"
import {
  community_settings_bot_privacy_mixed_readonly,
} from "#paraglide/messages/community_settings_bot_privacy_mixed_readonly"
import {
  community_settings_bot_privacy_partial_many,
} from "#paraglide/messages/community_settings_bot_privacy_partial_many"
import {
  community_settings_bot_privacy_partial_one,
} from "#paraglide/messages/community_settings_bot_privacy_partial_one"
import {
  community_settings_bot_privacy_private_bot_aria,
} from "#paraglide/messages/community_settings_bot_privacy_private_bot_aria"
import {
  community_settings_bot_privacy_private_desc,
} from "#paraglide/messages/community_settings_bot_privacy_private_desc"
import {
  community_settings_bot_privacy_readonly_bot_aria,
} from "#paraglide/messages/community_settings_bot_privacy_readonly_bot_aria"
import {
  community_settings_bot_privacy_readonly_desc,
} from "#paraglide/messages/community_settings_bot_privacy_readonly_desc"
import {
  community_settings_bot_privacy_readonly_label,
} from "#paraglide/messages/community_settings_bot_privacy_readonly_label"
import { community_settings_bot_privacy_your_bots } from "#paraglide/messages/community_settings_bot_privacy_your_bots"
import { useId, useMemo, useState } from "react"
import type { AlookServerBotPreference, BotAccessMode } from "@alook/sdk"
import { HelpCircle } from "@/components/icons/lucide"
import { AgentAvatar } from "@/components/avatar"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { useBots } from "@/hooks/community/use-bots"
import {
  useServerMyPreferences,
  useServerPrivacyMutation,
  type UpdateServerMyPreferencesInput,
} from "@/hooks/community/use-server-preferences"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { tid } from "@/lib/community/testids"
import { overlayLoad } from "@/lib/overlay-load"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"

const botPrivacyHelpGalleryLazy = createPreloadableLazy(() =>
  import("@/components/community/onboarding-tiles/bot-privacy-help-gallery").then((m) => m.BotPrivacyHelpGallery),
)
const BotPrivacyHelpGallery = botPrivacyHelpGalleryLazy.Component
Object.assign(BotPrivacyHelpGallery, { displayName: "BotPrivacyHelpGallery" })
const preloadBotPrivacyHelpGallery = () => {
  void botPrivacyHelpGalleryLazy.preload().catch(() => undefined)
}

interface BotServerPermissionState {
  readonly hideMyBots: boolean
  readonly allowBotInPrivateWithoutOwner: boolean
  readonly botAccessMode?: BotAccessMode
}

export interface ServerBotPrivacyItem extends BotServerPermissionState {
  readonly id: string
  readonly name: string
  readonly image?: string | null
}

type ServerPrivacyPatch = Omit<UpdateServerMyPreferencesInput, "serverId" | "botId">

const BOT_SERVER_PERMISSIONS = [
  {
    key: "hideMyBots",
    getLabel: () => community_settings_bot_privacy_hide_label(),
    getDescription: () => community_settings_bot_privacy_hide_desc(),
    getShortLabel: () => common_action_hide(),
    getMixedBadge: (count: number, total: number) =>
      community_settings_bot_privacy_mixed_hidden({ count: String(count), total: String(total) }),
    serverTestId: tid.serverHideMyBotsSwitch,
    botTestId: tid.serverBotHideSwitch,
    botAriaLabel: (name: string) => community_settings_bot_privacy_hide_bot_aria({ name }),
    telemetry: "hide_my_bots",
    read: (s: BotServerPermissionState) => s.hideMyBots,
    toPatch: (checked: boolean): ServerPrivacyPatch => ({ hideMyBots: checked }),
  },
  {
    key: "allowBotInPrivateWithoutOwner",
    getLabel: () => community_onboarding_privacy_private_pill(),
    getDescription: () => community_settings_bot_privacy_private_desc(),
    getShortLabel: () => community_onboarding_privacy_private_pill(),
    getMixedBadge: (count: number, total: number) =>
      community_settings_bot_privacy_mixed_allowed({ count: String(count), total: String(total) }),
    serverTestId: tid.serverBotPrivacySwitch,
    botTestId: tid.serverBotPrivateSwitch,
    botAriaLabel: (name: string) => community_settings_bot_privacy_private_bot_aria({ name }),
    telemetry: "allow_private_without_owner",
    read: (s: BotServerPermissionState) => s.allowBotInPrivateWithoutOwner,
    toPatch: (checked: boolean): ServerPrivacyPatch => ({ allowBotInPrivateWithoutOwner: checked }),
  },
  {
    key: "readOnly",
    getLabel: () => community_settings_bot_privacy_readonly_label(),
    getDescription: () => community_settings_bot_privacy_readonly_desc(),
    getShortLabel: () => community_members_perm_read_only(),
    getMixedBadge: (count: number, total: number) =>
      community_settings_bot_privacy_mixed_readonly({ count: String(count), total: String(total) }),
    serverTestId: tid.serverReadOnlyBotsSwitch,
    botTestId: tid.serverBotReadOnlySwitch,
    botAriaLabel: (name: string) => community_settings_bot_privacy_readonly_bot_aria({ name }),
    telemetry: "read_only",
    read: (s: BotServerPermissionState) => (s.botAccessMode ?? "read_write") === "read_only",
    toPatch: (checked: boolean): ServerPrivacyPatch => ({ botAccessMode: checked ? "read_only" : "read_write" }),
  },
] as const

type BotServerPermissionDef = (typeof BOT_SERVER_PERMISSIONS)[number]
type BotServerPermissionKey = BotServerPermissionDef["key"]
type BotPrivacySurface = "server_settings" | "privacy_visibility"

const PERMISSION_BY_KEY = new Map<BotServerPermissionKey, BotServerPermissionDef>(
  BOT_SERVER_PERMISSIONS.map((perm) => [perm.key, perm]),
)

export interface BotServerPreferenceToggle {
  readonly key: BotServerPermissionKey
  readonly checked: boolean
  readonly botId?: string
}

export function toServerPrivacyUpdateInput(
  serverId: string,
  toggle: BotServerPreferenceToggle,
): UpdateServerMyPreferencesInput {
  const patch = PERMISSION_BY_KEY.get(toggle.key)!.toPatch(toggle.checked)
  return toggle.botId ? { serverId, botId: toggle.botId, ...patch } : { serverId, ...patch }
}

export function trackBotVisibilityToggle(surface: BotPrivacySurface, toggle: BotServerPreferenceToggle) {
  const perm = PERMISSION_BY_KEY.get(toggle.key)
  if (!perm) return
  trackAnalyticsEvent({
    kind: "interaction",
    name: "privacy.visibility_toggle",
    surface,
    target: toggle.botId ? `bot_${perm.telemetry}` : perm.telemetry,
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
    return bot
      ? [{
          id: bot.id,
          name: bot.name,
          image: bot.image,
          hideMyBots: entry.hideMyBots,
          allowBotInPrivateWithoutOwner: entry.allowBotInPrivateWithoutOwner,
          botAccessMode: entry.botAccessMode ?? "read_write",
        }]
      : []
  })
}

function PreferenceSwitchRow({
  label, description, mixedBadge, testId, checked, disabled, onCheckedChange,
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
              className={cn(
                "rounded-full bg-muted px-2 py-0.5 text-2xs leading-tight font-medium",
                "text-muted-foreground tabular-nums",
              )}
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

function CompactRadioCheck({
  label, ariaLabel, testId, checked, disabled, onToggle,
}: {
  label: string
  ariaLabel: string
  testId: string
  checked: boolean
  disabled: boolean
  onToggle: (checked: boolean) => void
}) {
  return (
    <button
      type="button"
      role="checkbox"
      data-testid={testId}
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onToggle(!checked)}
      className={cn(
        "alook-control-touch group/rc relative inline-flex min-h-11 cursor-pointer items-center gap-1.5",
        "rounded-md text-left text-xs leading-snug whitespace-nowrap transition-colors outline-none select-none",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        "disabled:cursor-not-allowed disabled:opacity-50 @md:min-h-0",
        checked ? "text-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "grid size-4 shrink-0 place-items-center rounded-full border transition-colors",
          checked
            ? "border-primary bg-primary text-primary-foreground shadow-xs"
            : "border-foreground/25 bg-background/80 group-hover/rc:border-foreground/45",
        )}
      >
        {checked ? <span className="size-1.5 rounded-full bg-primary-foreground" /> : null}
      </span>
      <span>{label}</span>
    </button>
  )
}

export interface ServerBotPrivacyViewProps {
  hideMyBots: boolean
  allowWithoutOwner: boolean
  botAccessMode?: BotAccessMode
  bots?: readonly ServerBotPrivacyItem[]
  ownedBotCount?: number
  botsLoading?: boolean
  botsError?: boolean
  onRetryBots?: () => void
  disabled?: boolean
  pendingBotIds?: ReadonlySet<string>
  helpSurface?: BotPrivacySurface
  onToggle: (toggle: BotServerPreferenceToggle) => void
}

export function ServerBotPrivacyView({
  hideMyBots, allowWithoutOwner, botAccessMode = "read_write", bots = [], ownedBotCount,
  botsLoading = false, botsError = false, onRetryBots, disabled = false, pendingBotIds,
  helpSurface = "server_settings", onToggle,
}: ServerBotPrivacyViewProps) {
  const [helpOpen, setHelpOpen] = useState(false)
  const totalBots = ownedBotCount ?? bots.length
  const hasResolvedBots = bots.length > 0
  const serverControlsDisabled = disabled || Boolean(pendingBotIds && pendingBotIds.size > 0)
  const serverState: BotServerPermissionState = {
    hideMyBots,
    allowBotInPrivateWithoutOwner: allowWithoutOwner,
    botAccessMode,
  }

  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            {community_settings_bot_privacy_enable_all()}
          </h3>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid={tid.serverBotPrivacyHelp}
            tooltip={community_onboarding_privacy_gallery_title()}
            aria-label={community_onboarding_privacy_gallery_title()}
            onMouseEnter={preloadBotPrivacyHelpGallery}
            onFocus={preloadBotPrivacyHelpGallery}
            onClick={() => {
              setHelpOpen(true)
              trackAnalyticsEvent({
                kind: "interaction",
                name: "privacy.help_open",
                surface: helpSurface,
                target: "bot_privacy_help",
              })
            }}
            className="-mr-1.5 text-muted-foreground hover:text-foreground"
          >
            <HelpCircle className="size-4" />
          </IconButton>
        </div>

        <div className="space-y-5">
          {BOT_SERVER_PERMISSIONS.map((perm) => {
            const activeCount = bots.filter((bot) => perm.read(bot)).length
            const isMixed = hasResolvedBots && activeCount > 0 && activeCount < bots.length
            const checked = hasResolvedBots ? activeCount === bots.length : perm.read(serverState)
            return (
              <PreferenceSwitchRow
                key={perm.key}
                label={perm.getLabel()}
                description={perm.getDescription()}
                mixedBadge={isMixed ? perm.getMixedBadge(activeCount, bots.length) : null}
                testId={perm.serverTestId}
                checked={checked}
                disabled={serverControlsDisabled}
                onCheckedChange={(next) => onToggle({ key: perm.key, checked: next })}
              />
            )
          })}
        </div>
      </div>

      <div className="@container flex flex-col gap-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">
            {community_settings_bot_privacy_your_bots()}
          </h3>
          {totalBots > 0 ? (
            <span className="text-2xs text-muted-foreground/80 tabular-nums">
              {totalBots === 1
                ? community_billing_cap_unit_bot_one()
                : community_billing_cap_unit_bot_other({ count: String(totalBots) })}
            </span>
          ) : null}
        </div>

        {totalBots === 0 ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {community_settings_bot_privacy_empty()}
          </p>
        ) : botsLoading && bots.length === 0 ? (
          <div role="status" aria-label={community_bots_privacy_loading_bots()} className="flex flex-col gap-2">
            {Array.from({ length: totalBots }, (_, index) => (
              <Skeleton key={index} className="h-11 w-full rounded-xl" />
            ))}
          </div>
        ) : bots.length === 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {totalBots === 1
                ? community_settings_bot_privacy_partial_one()
                : community_settings_bot_privacy_partial_many({ count: totalBots })}
            </span>
            {botsError && onRetryBots ? (
              <Button type="button" variant="outline" size="xs" onClick={onRetryBots}>
                {common_action_retry()}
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
                  className={cn(
                    "flex flex-col gap-1.5 rounded-xl bg-muted/40 px-3.5 py-2.5",
                    "@md:flex-row @md:items-center @md:justify-between @md:gap-3",
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <AgentAvatar
                      name={bot.name}
                      avatarUrl={bot.image}
                      seed={bot.id}
                      size={22}
                      className="size-5.5 shrink-0 [&_svg]:size-full!"
                      alt=""
                    />
                    <span className="min-w-0 truncate text-sm leading-snug font-medium text-foreground">
                      {bot.name}
                    </span>
                  </div>

                  <div
                    className={cn(
                      "flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5",
                      "@md:shrink-0 @md:flex-nowrap @md:justify-end @md:gap-x-4",
                    )}
                  >
                    {BOT_SERVER_PERMISSIONS.map((perm) => (
                      <CompactRadioCheck
                        key={perm.key}
                        label={perm.getShortLabel()}
                        ariaLabel={perm.botAriaLabel(bot.name)}
                        testId={perm.botTestId(bot.id)}
                        checked={perm.read(bot)}
                        disabled={rowDisabled}
                        onToggle={(next) => onToggle({ botId: bot.id, key: perm.key, checked: next })}
                      />
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <BotPrivacyHelpGallery
        loadControl={overlayLoad(() => setHelpOpen(false), helpOpen)}
        open={helpOpen}
        onOpenChange={setHelpOpen}
      />
    </div>
  )
}

export function ServerBotPrivacyPanel({ serverId }: { serverId: string }) {
  const prefsQuery = useServerMyPreferences(serverId, true)
  const botsQuery = useBots()
  const { updatePrivacy, isServerPending, getPendingBotIds } = useServerPrivacyMutation()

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
        title={community_settings_bot_privacy_load_error()}
        source="server_bot_privacy"
        error={prefsQuery.error}
        retrying={prefsQuery.isFetching}
        onRetry={() => { void prefsQuery.refetch() }}
      />
    )
  }

  return (
    <ServerBotPrivacyView
      hideMyBots={prefsQuery.data?.hideMyBots ?? true}
      allowWithoutOwner={prefsQuery.data?.allowBotInPrivateWithoutOwner ?? false}
      botAccessMode={prefsQuery.data?.botAccessMode ?? "read_write"}
      bots={botRows}
      ownedBotCount={botPreferences?.length ?? 0}
      botsLoading={botsQuery.isPending || botsQuery.profilesPending}
      botsError={Boolean(botsQuery.isError)}
      onRetryBots={() => { void botsQuery.refetch() }}
      disabled={isServerPending(serverId)}
      pendingBotIds={getPendingBotIds(serverId)}
      helpSurface="server_settings"
      onToggle={(toggle) => {
        trackBotVisibilityToggle("server_settings", toggle)
        void updatePrivacy(toServerPrivacyUpdateInput(serverId, toggle))
      }}
    />
  )
}
