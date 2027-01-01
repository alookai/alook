"use client"

import * as m from "#paraglide/messages"
import { auth_state_sending } from "#paraglide/messages/auth_state_sending"
import {
  community_social_profile_accept_friend_request,
} from "#paraglide/messages/community_social_profile_accept_friend_request"
import { community_social_profile_accepting } from "#paraglide/messages/community_social_profile_accepting"
import { community_social_profile_add_friend } from "#paraglide/messages/community_social_profile_add_friend"
import {
  community_social_profile_hidden_group_hint,
} from "#paraglide/messages/community_social_profile_hidden_group_hint"
import {
  community_social_profile_hidden_group_previewing,
} from "#paraglide/messages/community_social_profile_hidden_group_previewing"
import {
  community_social_profile_hidden_server_hint,
} from "#paraglide/messages/community_social_profile_hidden_server_hint"
import {
  community_social_profile_hidden_server_previewing,
} from "#paraglide/messages/community_social_profile_hidden_server_previewing"
import {
  community_social_profile_message_placeholder,
} from "#paraglide/messages/community_social_profile_message_placeholder"
import { community_social_profile_no_bio } from "#paraglide/messages/community_social_profile_no_bio"
import { community_social_profile_open_owner_aria } from "#paraglide/messages/community_social_profile_open_owner_aria"
import { common_action_back } from "#paraglide/messages/common_action_back"
import { community_members_hidden_badge } from "#paraglide/messages/community_members_hidden_badge"
import { community_social_profile_close } from "#paraglide/messages/community_social_profile_close"
import { community_social_profile_open_dm } from "#paraglide/messages/community_social_profile_open_dm"
import { community_social_profile_request_sent } from "#paraglide/messages/community_social_profile_request_sent"
import { community_social_profile_send_message } from "#paraglide/messages/community_social_profile_send_message"
import { community_social_profile_set_status } from "#paraglide/messages/community_social_profile_set_status"
import { community_social_profile_view_as_others } from "#paraglide/messages/community_social_profile_view_as_others"
import { community_social_profile_viewing_as_others } from "#paraglide/messages/community_social_profile_viewing_as_others"
import { Button } from "@/components/ui/button"
import { isImeConfirming } from "@/lib/ime"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useEffect, useMemo, type ComponentProps, type CSSProperties, type ReactNode } from "react"
import { Bot, Check, Eye, EyeOff, LoaderCircle, MessagesSquare, Shield, UserPlus, UserRound } from "@/components/icons/lucide";
import { pickMaskedBotStatus } from "@alook/shared"
import { cn } from "@/lib/utils"
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { ComposerSendButton } from "../messages/composer/composer-send-button"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { Avatar } from "../community-avatar"
import { profileBannerBackground } from "@/lib/avatar/profile-banner"
import { resolveAvatar } from "@/lib/avatar/resolve"
import { StatusEditor, hasStatus } from "./status-editor"
import type {
  OwnerProfileRef,
  Profile,
} from "@/components/community/social/profile-types"
import type { Breakpoint } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry, useCanonicalCommunityProfile } from "@/lib/community-db/projections"
import { avatarInitial } from "@/lib/community/media/avatar"
import { tid } from "@/lib/community/testids"
import { BOT_STEER_ACK_EVENT } from "@alook/shared/analytics"
import {
  useAnalyticsOpenTimer,
  useFinishAnalyticsTimerOnPaint,
} from "@/hooks/community/use-analytics-timer"
import { communityWsInterruptAgent } from "@/hooks/community/use-community-ws"
import { finishBotSteerAck, startBotSteerAck } from "@/lib/community/analytics/bot-interaction-spans"
import {
  isOwnedBotRuntimeOnline,
  resolveScopedMemberBotState,
} from "@/lib/community/bots/bot-activity-status"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"
import { useCommunityWsSelector } from "@/stores/community/ws-store"
import type { HiddenBotScope } from "../members/hidden-bot-badge"
import { BotMarkSticker } from "./bot-mark-sticker"
import styles from "./profile-card.module.css"
import { useBots } from "@/hooks/community/use-bots"
import {
  resolveAuditPreviewPlacement,
  useProfileSecondaryPosition,
} from "./profile-secondary-position"

export { resolveAuditPreviewPlacement }

const EMPTY_OWNED_BOT_TUPLE = [undefined, false, undefined] as const

// Live cards resolve status from the global profile map. Seed props are used
// only by static, id-less showcase cards.
export function resolveCardStatus(
  overlay: {
    statusEmoji?: string | null
    statusText?: string | null
  } | undefined,
  seedEmoji: string | null | undefined,
  seedText: string | null | undefined,
): { emoji: string | null; text: string | null } {
  if (overlay) {
    return {
      emoji: overlay.statusEmoji ?? null,
      text: overlay.statusText ?? null,
    }
  }
  return { emoji: seedEmoji ?? null, text: seedText ?? null }
}

export function resolveProfileBackdropSeed(
  avatar: string | null | undefined,
  userId: string | null | undefined,
  name: string,
): string {
  const fallbackSeed = userId ?? name
  const resolved = resolveAvatar(avatar, fallbackSeed)
  return resolved.kind === "beam" ? resolved.seed : fallbackSeed
}

export function displayOwnerHandle(handle: string): string {
  return handle.replace(/#\d+$/, "")
}

export type ProfileFriendAction =
  | { status: "none"; pending?: boolean }
  | { status: "outgoing"; friendshipId: string }
  | { status: "incoming"; friendshipId: string; pending?: boolean }

type ProfileCardProps = {
  data: Profile
  x: number
  y: number
  bp: Breakpoint
  onClose: () => void
  onMessage?: (userId: string, text: string) => void
  canMessage?: boolean
  friendAction?: ProfileFriendAction | null
  onAddFriend?: (userId: string) => void
  onAcceptFriend?: (friendshipId: string) => void
  isSelf?: boolean

  onUpdateStatus?: (emoji: string | null, text: string | null) => void
  onOpenOwnerProfile?: (owner: OwnerProfileRef) => void
  initialStatusEmoji?: string | null
  initialStatusText?: string | null
  // Static card surface for contexts such as product previews. The regular
  // profile interaction still uses the anchored popover / mobile sheet.
  secondaryCard?: ReactNode
  embedded?: boolean
  extension?: boolean
  hiddenInServer?: boolean
  hiddenScope?: HiddenBotScope | null
  maskedStatus?: { emoji: string | null; text: string | null } | null
  defaultPreviewAsOthers?: boolean
}

export function ProfileCard(props: ProfileCardProps) {
  return <ProfileCardContent {...props} />
}

function OwnedBotMarkSticker(props: ComponentProps<typeof BotMarkSticker>) {
  const { bots } = useBots()
  const bot = bots.find((bot) => bot.id === props.botId)
  const canInterrupt = Boolean(bot && bot.runtime !== "agy")
  return <BotMarkSticker {...props} showStop={canInterrupt && props.showStop} onStop={() => {
    if (canInterrupt) props.onStop()
  }} />
}

// Profile card — popover anchored at the click point on desktop, bottom sheet on mobile.
// Identity, about, status, and presence are read from the global profile map
// whenever a userId is present. Static cards use their supplied display data.
function ProfileCardContent({
  data,
  x,
  y,
  bp,
  onClose,
  onMessage,
  canMessage = false,
  friendAction = null,
  onAddFriend,
  onAcceptFriend,
  isSelf,
  onUpdateStatus,
  onOpenOwnerProfile,
  initialStatusEmoji,
  initialStatusText,
  secondaryCard,
  embedded,
  extension,
  hiddenInServer = false,
  hiddenScope = null,
  maskedStatus = null,
  defaultPreviewAsOthers = false,
}: ProfileCardProps) {
  const registry = useOptionalCommunityDbRegistry()
  const [msg, setMsg] = useAtom(useCreateAtom(""))
  const [open, setOpen] = useAtom(useCreateAtom(true))
  const [interruptPending, setInterruptPending] = useAtom(useCreateAtom(false))
  const [cloakState, setCloakState] = useAtom(
    useCreateAtom({ preview: Boolean(defaultPreviewAsOthers), generation: 0 }),
  )
  const previewAsOthers = cloakState.preview
  const cloakGeneration = cloakState.generation
  const mobile = bp === "mobile"
  const globalProfile = useCanonicalCommunityProfile(data.userId)
  const botIdentity = data.identity?.kind === "bot" ? data.identity : null
  const effectiveHiddenScope: HiddenBotScope | null =
    hiddenScope ?? (hiddenInServer ? "server" : null)
  const canPreviewHidden = Boolean(
    effectiveHiddenScope && botIdentity?.ownedByViewer && !isSelf && !extension,
  )
  const previewingAsOthers = canPreviewHidden && previewAsOthers
  const cloakPhase: "idle" | "cloak" | "uncloak" = !canPreviewHidden || cloakGeneration === 0
    ? "idle"
    : previewAsOthers
      ? "cloak"
      : "uncloak"
  const isScopedHidden = Boolean(data.scoped) && !botIdentity
  const isExplicitHuman = data.identity?.kind === "human"
  const ownedBotId = !isScopedHidden && !isExplicitHuman && data.userId
    && (Boolean(botIdentity?.ownedByViewer) || isViewerOwnedBotProfile(globalProfile, registry?.accountId))
    ? data.userId
    : null
  const [ownedBotRuntime, ownedBotRuntimeHydrated, channelAccessScopes] = useCommunityWsSelector(
    registry?.runtime.ws,
    (state) => (
      ownedBotId
        ? ([state.botRuntimeById.get(ownedBotId), state.botRuntimeHydrated, state.channelAccessScopes] as const)
        : EMPTY_OWNED_BOT_TUPLE
    ),
    { enabled: Boolean(ownedBotId), compare: (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] },
  )
  const liveStatus = isScopedHidden
    ? {
        statusEmoji: data.statusEmoji !== undefined ? data.statusEmoji : (initialStatusEmoji ?? null),
        statusText: data.statusText !== undefined ? data.statusText : (initialStatusText ?? null),
      }
    : data.userId
      ? { statusEmoji: globalProfile?.statusEmoji, statusText: globalProfile?.statusText }
      : undefined
  const rawPresence = data.userId ? (globalProfile?.presence ?? "offline") : data.presence
  const presence = ownedBotRuntime
    ? (isOwnedBotRuntimeOnline(ownedBotRuntime) ? "online" : "offline")
    : ownedBotId && ownedBotRuntimeHydrated
      ? "offline"
      : rawPresence
  const botPresence = presence === "online" || presence === "offline" ? presence : "offline"
  const isBotProfile = !isScopedHidden && !isExplicitHuman
    && (Boolean(botIdentity) || (Boolean(data.userId) && globalProfile?.kind === "bot"))
  const rawCardStatus = resolveCardStatus(liveStatus, initialStatusEmoji, initialStatusText)
  const cardStatusFields = { statusEmoji: rawCardStatus.emoji, statusText: rawCardStatus.text }
  const { statusEmoji, statusText, runtimeState: botRuntimeState } = resolveScopedMemberBotState({
    userId: data.userId ?? "",
    isScopedBot: isBotProfile,
    liveProfile: { kind: globalProfile?.kind, ...cardStatusFields, presence: botPresence },
    resourceProfile: isScopedHidden ? null : cardStatusFields,
    scopedStatus: cardStatusFields,
    ownedRuntime: ownedBotRuntime,
    ownedRuntimeHydrated: Boolean(ownedBotId) && ownedBotRuntimeHydrated,
    channelAccessScopes,
    presence: botPresence,
  })
  const mainIdle = ownedBotRuntime
    ? (!isOwnedBotRuntimeOnline(ownedBotRuntime) || ownedBotRuntime.state !== "working")
    : !(botRuntimeState?.isWorking)
  useAnalyticsOpenTimer(BOT_STEER_ACK_EVENT, Boolean(data.userId), Boolean(data.userId), data.userId ?? undefined)
  useFinishAnalyticsTimerOnPaint(
    BOT_STEER_ACK_EVENT,
    Boolean(data.userId && mainIdle),
    data.userId ?? undefined,
    { matchId: data.userId ?? undefined },
  )
  useEffect(() => {
    if (!interruptPending) return
    if (mainIdle) {
      setInterruptPending(false)
      return
    }
    const timer = globalThis.setTimeout(() => setInterruptPending(false), 10_000)
    return () => globalThis.clearTimeout(timer)
  }, [interruptPending, mainIdle, setInterruptPending])
  const name = data.userId
    ? (globalProfile?.name ?? data.name ?? m.community_settings_channels_deleted_user())
    : (data.name ?? m.community_settings_channels_deleted_user())
  const avatar = data.userId
    ? (globalProfile?.avatar ?? avatarInitial(name))
    : (data.avatar ?? avatarInitial(name))
  const discriminator = data.userId ? globalProfile?.discriminator : data.discriminator
  const about = isScopedHidden ? (data.about ?? "") : data.userId ? globalProfile?.aboutMe : data.about
  const mutual = data.mutual ?? 0
  const botRuntime = botIdentity
    ? (data.scoped
        ? (botIdentity.runtime ?? null)
        : data.userId
          ? (globalProfile?.botRuntime ?? botIdentity.runtime ?? null)
          : (botIdentity.runtime ?? null))
    : null
  const botRuntimeLabel = botRuntime ? runtimeLabel(botRuntime) : null
  const showOwnedBotCard = Boolean(botIdentity?.ownedByViewer && data.userId)
  const hasSecondaryCard = secondaryCard !== undefined ? Boolean(secondaryCard) : showOwnedBotCard
  const showSecondaryCards = !previewingAsOthers && hasSecondaryCard
  const {
    popoverRef,
    cardRef,
    previewRef,
    position: previewPosition,
    ready: previewReady,
  } = useProfileSecondaryPosition(
    showSecondaryCards && !mobile && !embedded && !extension,
    data.userId,
    x,
    y,
  )
  // Virtual point anchor avoids Floating UI walking shell DOM ancestors via
  // getOverflowAncestors(getComputedStyle) on every open/close cycle.
  const pointAnchor = useMemo(
    () => ({
      getBoundingClientRect: () => ({
        x,
        y,
        width: 0,
        height: 0,
        top: y,
        left: x,
        right: x,
        bottom: y,
        toJSON: () => ({ x, y, width: 0, height: 0, top: y, left: x, right: x, bottom: y }),
      }),
    }),
    [x, y],
  )
  const backdropSeed = resolveProfileBackdropSeed(avatar, data.userId, name)
  const close = () => {
    setCloakState({ preview: false, generation: 0 })
    setOpen(false)
  }
  const maskedPreset = previewingAsOthers && !maskedStatus && data.userId ? pickMaskedBotStatus(data.userId) : null
  const resolvedMaskedStatus = previewingAsOthers
    ? (maskedStatus ?? (maskedPreset ? { emoji: maskedPreset.statusEmoji, text: maskedPreset.statusText } : null))
    : null
  const displayBotIdentity = previewingAsOthers ? null : botIdentity
  const displayStatusEmoji = previewingAsOthers ? (resolvedMaskedStatus?.emoji ?? null) : statusEmoji
  const displayStatusText = previewingAsOthers ? (resolvedMaskedStatus?.text ?? null) : statusText
  const displayAbout = previewingAsOthers ? "" : about
  const canSendMessage = !previewingAsOthers && !isSelf && canMessage && !!data.userId && !!onMessage
  const canShowFriendAction = !previewingAsOthers && !isSelf && !canSendMessage && !!data.userId && !!friendAction
  const send = () => {
    const text = msg.trim()
    if (!canSendMessage || !text || !data.userId) return
    onMessage?.(data.userId, text)
    setMsg("")
    if (mobile && (embedded || extension)) onClose()
    else close()
  }
  const openDm = () => {
    if (!canSendMessage || !data.userId) return
    onMessage?.(data.userId, "")
    if (mobile && (embedded || extension)) onClose()
    else close()
  }
  const interruptAgent = () => {
    if (!registry?.runtime.lifecycle.get().active || !data.userId || interruptPending) return
    setInterruptPending(true)
    const steerToken = startBotSteerAck({
      surface: "profile_card",
      target: "stop_turn",
      matchId: data.userId,
    })
    if (communityWsInterruptAgent(registry.runtime, data.userId) === false) {
      finishBotSteerAck(data.userId, { outcome: "error", errorCode: "ws_disconnected", token: steerToken })
    }
  }
  const card = (
    <>
      {canPreviewHidden && cloakPhase !== "idle" && (
        <div
          key={`veil-${cloakGeneration}`}
          aria-hidden="true"
          data-cloak-phase={cloakPhase}
          className={styles.shadowCloakVeil}
        />
      )}
      <div
        data-profile-banner=""
        className="relative -m-2 mb-0 h-16 overflow-hidden rounded-t-lg"
        style={profileBannerStyle(backdropSeed)}
      >
        {canPreviewHidden && (
          <div
            aria-hidden="true"
            data-active={previewingAsOthers ? "true" : "false"}
            className={styles.bannerCloakVignette}
          />
        )}
        {canPreviewHidden && (
          <TooltipProvider delay={150}>
            <Tooltip>
              <TooltipTrigger
                delay={80}
                render={
                  <button
                    type="button"
                    data-testid={tid.profileHiddenPreviewToggle}
                    aria-pressed={previewingAsOthers}
                    onClick={() =>
                      setCloakState((current) => ({
                        preview: !current.preview,
                        generation: current.generation + 1,
                      }))
                    }
                    className={cn(
                      "absolute top-2.5 right-2.5 z-30 inline-flex h-auto min-h-6 max-w-[calc(100%-3.25rem-82px)] min-w-0 cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium leading-snug shadow-(--e1) backdrop-blur-md transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                      previewingAsOthers
                        ? "border-foreground/15 bg-foreground text-background hover:bg-foreground/90"
                        : "border-border/80 bg-popover/90 text-foreground hover:bg-popover",
                    )}
                  />
                }
              >
                {previewingAsOthers ? (
                  <>
                    <Eye className="size-3 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 truncate">{community_social_profile_viewing_as_others()}</span>
                    <span aria-hidden="true" className="shrink-0 opacity-50">·</span>
                    <span className="shrink-0 opacity-80">{common_action_back()}</span>
                  </>
                ) : (
                  <>
                    <EyeOff className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="shrink-0">{community_members_hidden_badge()}</span>
                    <span aria-hidden="true" className="shrink-0 text-muted-foreground/60">·</span>
                    <span className="min-w-0 truncate text-muted-foreground">
                      {community_social_profile_view_as_others()}
                    </span>
                  </>
                )}
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={6} className="max-w-64 text-xs">
                {effectiveHiddenScope === "group"
                  ? previewingAsOthers
                    ? community_social_profile_hidden_group_previewing()
                    : community_social_profile_hidden_group_hint()
                  : previewingAsOthers
                    ? community_social_profile_hidden_server_previewing()
                    : community_social_profile_hidden_server_hint()}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        )}
      </div>
      <div className="px-2 pb-2">
        {/* `pl-4` — the card body below has its own `p-4`, so its text sits
            16px in from this row's container; without matching padding here
            the avatar (flush left) reads as un-aligned with the name/bio
            under it. */}
        <div className="-mt-10 mb-2 flex pl-4">
          {/* `size=77` (64 * 1.2), `ring-[5px]` (round(77*0.0625), matching
              `avatar.tsx`'s own dot-ring formula so the frame keeps the
              same ratio it had at 64px), `-mt-10` (~half of 77, rounded to
              the nearest Tailwind step) keeps the same banner-overlap
              proportion the 64px avatar had at `-mt-8`. */}
          <div className={`relative ${styles.profileAvatar}`}>
            <div className={cn("rounded-full", styles.profileAvatarRing)}>
              <Avatar
                label={avatar}
                seed={data.userId}
                size={77}
                presence={presence}
                ringColor={extension && mobile ? "var(--community-user-bar-surface, var(--muted))" : "var(--popover)"}
              />
            </div>
            {/* Status sits on the same row as the presence dot, just to its
                right, instead of floating over the avatar's corner. The dot
                (`avatar.tsx`'s `AvatarBadge`) is `absolute right-0 bottom-0`
                sized to `size*0.22` — at `size=77` that's a 17px dot flush
                with the avatar's bottom-right corner, so its vertical
                center sits at `77 - 17/2 = 68.5px` from the avatar's top.
                `top-[68.5px] -translate-y-1/2` centers the pill on that
                same line; `left-full ml-2` starts it 8px past the avatar's
                (and therefore the dot's) right edge. */}
            {isSelf ? (
              <StatusEditor
                emoji={statusEmoji}
                text={statusText}
                onChange={(emoji, text) => onUpdateStatus?.(emoji, text)}
                side="bottom"
                align="start"
              >
                {/* `border-border` gives the pill a defined edge — `bg-secondary`
                    alone is only ~6% lighter than the popover behind it (see
                    globals.css dark-mode tokens), which read as nearly invisible.
                    `shadow-(--e1)` lifts it off the banner it now overlaps.
                    `max-w-32 truncate` — the pill's containing block for
                    `max-w` purposes is this small avatar-sized wrapper, not
                    the card, so it needs its own explicit cap rather than
                    `max-w-full`. `px-2 py-0.5` (tighter than the original
                    `px-2.5 py-1`) keeps the pill itself compact; emoji and
                    term are split into separate spans under the row's
                    `gap-2` (instead of one text node with a plain space)
                    so the space between *them* can be tuned independently
                    of the pill's outer padding. `whitespace-nowrap` — this
                    box only sets `left` (no `right`), and its containing
                    block (the 77px avatar wrapper) is narrower than `left`
                    itself, so the browser's shrink-to-fit width calc has
                    ~0px of "available width" to work with and falls back to
                    min-content — i.e. wraps at every word — without an
                    explicit no-wrap. `title` — native tooltip so a
                    `truncate`-clipped term is still readable on hover,
                    without wrestling `StatusEditor`'s `PopoverTrigger
                    render={children}` (which clones this exact element) or
                    nesting an interactive `Tooltip.Trigger` inside a
                    `<button>` that's already a trigger for something else. */}
                <Button
                  variant="ghost"
                  size="sm"
                  title={statusText || undefined}
                  style={{ translate: "0 -50%" }}
                  className={cn(
                    "h-auto absolute left-full top-[68.5px] ml-2 flex max-w-32 items-center gap-2 rounded-full",
                    "border border-border bg-secondary px-2 py-0.5 text-xs whitespace-nowrap text-secondary-foreground",
                    "shadow-(--e1) hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                  )}
                >
                  {hasStatus(statusEmoji, statusText) ? (
                    <>
                      {statusEmoji && <span>{statusEmoji}</span>}
                      {statusText && <span className="min-w-0 truncate">{statusText}</span>}
                    </>
                  ) : (
                    <span className="text-muted-foreground">{community_social_profile_set_status()}</span>
                  )}
                </Button>
              </StatusEditor>
            ) : (
              hasStatus(displayStatusEmoji, displayStatusText) && (
                <div className="absolute left-full top-[68.5px] ml-2 -translate-y-1/2">
                  <div
                    key={canPreviewHidden && cloakGeneration > 0 ? `status-${cloakGeneration}` : undefined}
                    data-testid={tid.statusPill}
                    title={displayStatusText || undefined}
                    className={cn(
                      "h-auto flex max-w-32 items-center gap-2 rounded-full border border-border bg-secondary px-2 py-0.5 text-xs whitespace-nowrap text-secondary-foreground shadow-(--e1)",
                      cloakPhase !== "idle" && styles.cloakStatusMorph,
                    )}
                  >
                    {displayStatusEmoji && <span>{displayStatusEmoji}</span>}
                    {displayStatusText && <span className="min-w-0 truncate">{displayStatusText}</span>}
                  </div>
                </div>
              )
            )}
          </div>
        </div>
        <div className="rounded-lg bg-card p-4">
          <div className="flex min-w-0 items-baseline text-xl font-semibold leading-tight tracking-tight">
            <span className="min-w-0 truncate">{name}</span>
            {discriminator && (
              <span className="ml-1.5 shrink-0 text-sm font-normal tracking-wide tabular-nums text-muted-foreground">
                #{discriminator}
              </span>
            )}
          </div>
          {/* Bio reads directly under the name, no shouty label — it isn't
              the card's focal point, so it doesn't need a header announcing
              it. Role + mutual-server count are lower-priority context, so
              they move down here too, as one quiet caption row — `mt-6`
              (not `mt-4`) so the gap reads unambiguously as a group boundary
              (a step past DESIGN.md's 16px between-groups token) rather than
              just tighter line spacing off the bio above it. */}
          <p
            key={canPreviewHidden && cloakGeneration > 0 ? `bio-${cloakGeneration}` : undefined}
            title={displayAbout || undefined}
            className={cn(
              "mt-2 line-clamp-4 wrap-break-word text-base text-muted-foreground",
              cloakPhase !== "idle" && styles.cloakBodyMorph,
            )}
          >
            {displayAbout || community_social_profile_no_bio()}
          </p>
          {(displayBotIdentity || data.contextLabel || mutual > 0) && (
            <div
              key={canPreviewHidden && cloakGeneration > 0 ? `meta-${cloakGeneration}` : undefined}
              className={cn(
                "mt-6 flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground",
                cloakPhase !== "idle" && styles.cloakBodyMorph,
              )}
            >
              {displayBotIdentity && (
                <>
                  <Badge
                    data-testid={tid.profileBotBadge}
                    variant="secondary"
                    title={botRuntimeLabel ?? undefined}
                    className="h-5 max-w-full shrink gap-1 text-xs"
                  >
                    {botRuntime && botRuntimeLabel ? (
                      <>
                        <ProviderLogo provider={botRuntime} className="size-3 shrink-0" />
                        <span className="min-w-0 truncate">{botRuntimeLabel}</span>
                      </>
                    ) : (
                      <>
                        <Bot className="size-3 shrink-0" aria-hidden />
                        {m.community_bots_privacy_bot_label()}
                      </>
                    )}
                  </Badge>
                  <button
                    type="button"
                    data-testid={tid.profileOwnerLink}
                    className="group/owner flex h-11 min-w-0 max-w-full items-center rounded-full text-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-5"
                    onClick={() => onOpenOwnerProfile?.(displayBotIdentity.ownerProfile)}
                    aria-label={community_social_profile_open_owner_aria({
                      handle: displayBotIdentity.ownerProfile.handle,
                    })}
                  >
                    <Badge
                      variant="secondary"
                      className="pointer-events-none min-w-0 max-w-full transition-colors group-hover/owner:bg-accent group-active/owner:bg-accent/80"
                    >
                      <UserRound className="size-3 shrink-0" aria-hidden />
                      <span className="min-w-0 truncate">@{displayOwnerHandle(displayBotIdentity.ownerProfile.handle)}</span>
                    </Badge>
                  </button>
                </>
              )}
              {data.contextLabel && (
                <Badge data-testid={tid.profileContextBadge} variant="secondary" className="h-5 gap-1 text-xs">
                  <Shield className="size-3" /> {data.contextLabel}
                </Badge>
              )}
              {mutual > 0 && <span className="tabular-nums">{`${mutual} ${mutual === 1 ? "mutual server" : "mutual servers"}`}</span>}
            </div>
          )}
          {canSendMessage && (
            <TooltipProvider>
              <div
                key={canPreviewHidden && cloakGeneration > 0 ? `dm-${cloakGeneration}` : undefined}
                className={cn(
                  "mt-4 flex items-center gap-1.5",
                  cloakPhase !== "idle" && styles.cloakBodyMorph,
                )}
              >
                <div className="relative min-w-0 flex-1">
                  <Input
                    value={msg}
                    onChange={(e) => setMsg(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || isImeConfirming(e)) return
                      send()
                    }}
                    className="h-9 pr-9 placeholder:text-sm"
                    placeholder={community_social_profile_message_placeholder({ name })}
                  />
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <ComposerSendButton
                          size="sm"
                          disabled={!msg.trim()}
                          onClick={send}
                        />
                      }
                    />
                    <TooltipContent>{community_social_profile_send_message()}</TooltipContent>
                  </Tooltip>
                </div>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        size="icon-lg"
                        aria-label={community_social_profile_open_dm()}
                        onClick={openDm}
                      >
                        <MessagesSquare className="size-4" />
                      </Button>
                    }
                  />
                  <TooltipContent>{community_social_profile_open_dm()}</TooltipContent>
                </Tooltip>
              </div>
            </TooltipProvider>
          )}
          {canShowFriendAction && (
            <div className="mt-4">
              {friendAction.status === "none" ? (
                <Button
                  type="button"
                  size="lg"
                  data-testid={tid.profileAddFriend}
                  disabled={Boolean(friendAction.pending) || !onAddFriend}
                  onClick={() => {
                    if (data.userId) onAddFriend?.(data.userId)
                  }}
                  className="w-full gap-2"
                >
                  {friendAction.pending ? (
                    <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  ) : (
                    <UserPlus className="size-4" aria-hidden="true" />
                  )}
                  <span>
                    {friendAction.pending
                      ? auth_state_sending()
                      : community_social_profile_add_friend()}
                  </span>
                </Button>
              ) : friendAction.status === "incoming" ? (
                <Button
                  type="button"
                  size="lg"
                  data-testid={tid.profileAcceptFriend}
                  disabled={Boolean(friendAction.pending) || !onAcceptFriend}
                  onClick={() => onAcceptFriend?.(friendAction.friendshipId)}
                  className="w-full gap-2"
                >
                  {friendAction.pending ? (
                    <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  ) : (
                    <Check className="size-4" aria-hidden="true" />
                  )}
                  <span>
                    {friendAction.pending
                      ? community_social_profile_accepting()
                      : community_social_profile_accept_friend_request()}
                  </span>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  disabled
                  data-testid={tid.profileFriendRequestSent}
                  className="w-full gap-2"
                >
                  <Check className="size-4" aria-hidden="true" />
                  <span>{community_social_profile_request_sent()}</span>
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  )

  const secondaryCards = previewingAsOthers
    ? null
    : (secondaryCard !== undefined ? secondaryCard : (showOwnedBotCard && data.userId ? (
        <OwnedBotMarkSticker
          botId={data.userId}
          active={Boolean(botRuntimeState?.isWorking)}
          showStop={Boolean(botRuntimeState?.canStop)
            || (interruptPending && !mainIdle)}
          stopPending={interruptPending}
          onStop={interruptAgent}
        />
      ) : null))

  if (extension)
    return (
      <div
        data-testid={tid.profileCard}
        data-alook="profile-card"
        className={mobile
          ? "w-full overflow-hidden rounded-t-xl rounded-b-none border-x border-t border-b-0 border-border/40 bg-muted p-2 [clip-path:inset(-2rem_-2rem_0)]"
          : "w-full overflow-hidden rounded-xl border border-border bg-popover p-2 shadow-(--e2)"}
      >
        {card}
      </div>
    )

  const profileCardShellClass = cn(
    "relative overflow-hidden rounded-xl border border-border bg-popover p-2 shadow-(--e2)",
    canPreviewHidden && styles.profileCardShell,
  )
  const profileCardCloakPhase = cloakPhase !== "idle" ? cloakPhase : undefined

  if (embedded)
    return (
      <div className="flex w-full flex-col gap-2">
        {secondaryCards}
        <div
          data-testid={tid.profileCard}
          data-alook="profile-card"
          data-cloak-phase={profileCardCloakPhase}
          className={cn("w-full", profileCardShellClass)}
        >
          {card}
        </div>
      </div>
    )

  const handleOverlayOpenChange = (
    nextOpen: boolean,
    eventDetails?: { reason?: string; event?: Event; cancel?: () => void },
  ) => {
    if (
      !nextOpen
      && eventDetails?.reason === "outside-press"
      && eventDetails.event?.target instanceof Element
      && eventDetails.event.target.closest("[data-slot='tooltip-content']")
    ) {
      eventDetails.cancel?.()
      return
    }
    if (!nextOpen) setCloakState({ preview: false, generation: 0 })
    setOpen(nextOpen)
  }

  if (mobile)
    return (
      <Sheet
        open={open}
        onOpenChange={handleOverlayOpenChange}
        onOpenChangeComplete={(nowOpen) => { if (!nowOpen) onClose() }}
        modal
      >
        <SheetContent
          side="bottom"
          showOverlay
          showCloseButton={false}
          className="data-[side=bottom]:border-t-0 bg-transparent p-3 shadow-none"
        >
          <SheetTitle className="sr-only">
            {m.community_social_profile_aria_named({ name })}
          </SheetTitle>
          <SheetClose className="sr-only">{community_social_profile_close()}</SheetClose>
          <div className="flex flex-col gap-2">
            {secondaryCards}
            <div
              data-testid={tid.profileCard}
              data-alook="profile-card"
              data-cloak-phase={profileCardCloakPhase}
              className={profileCardShellClass}
            >
              {card}
            </div>
          </div>
        </SheetContent>
      </Sheet>
    )

  return (
    <Popover open={open} onOpenChange={handleOverlayOpenChange} onOpenChangeComplete={(nowOpen) => { if (!nowOpen) onClose() }}>
      <PopoverTrigger
        aria-hidden
        tabIndex={-1}
        className="pointer-events-none fixed size-0"
        style={{ left: x, top: y }}
      />
      <PopoverContent
        ref={popoverRef}
        anchor={pointAnchor}
        positionMethod="fixed"
        disableAnchorTracking
        data-alook-profile-card-popover=""
        aria-label={m.community_social_profile_aria_named({ name })}
        side="right"
        align="start"
        sideOffset={8}
        className={`relative w-75 border-0 bg-transparent p-0 shadow-none ${secondaryCards && !previewReady ? "overflow-hidden" : "overflow-visible"}`}
      >
        {secondaryCards && (
          <div
            ref={previewRef}
            data-testid={tid.botAuditPreviewDock}
            data-placement={previewPosition?.placement}
            data-measurement-ready={previewReady ? "true" : "false"}
            aria-hidden={!previewReady}
            className="absolute w-full"
            style={{
              left: previewPosition?.left ?? 0,
              top: previewPosition?.top ?? 0,
              height: previewPosition?.height,
              visibility: previewReady ? "visible" : "hidden",
              pointerEvents: previewReady ? undefined : "none",
            }}
          >
            {secondaryCards}
          </div>
        )}
        <div
          ref={cardRef}
          data-testid={tid.profileCard}
          data-alook="profile-card"
          data-cloak-phase={profileCardCloakPhase}
          className={profileCardShellClass}
        >
          {card}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function profileBannerStyle(seed: string): CSSProperties {
  return { background: profileBannerBackground(seed) }
}
