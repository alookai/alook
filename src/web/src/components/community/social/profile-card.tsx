"use client"

import { Button } from "@/components/ui/button"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useEffect, type ComponentProps, type CSSProperties, type ReactNode } from "react"
import { Bot, Check, LoaderCircle, MessagesSquare, Shield, UserPlus, UserRound } from "@/components/icons/lucide";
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
import { communityWsInterruptAgent } from "@/hooks/community/use-community-ws"
import { deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"
import { BotMarkSticker } from "./bot-mark-sticker"
import { ProfileRunningBotsCard } from "./profile-running-bots-card"
import styles from "./profile-card.module.css"
import { useRunningOwnedBots, type RunningOwnedBot } from "@/hooks/community/use-running-owned-bots"
import { useBots } from "@/hooks/community/use-bots"
import {
  resolveAuditPreviewPlacement,
  useProfileSecondaryPosition,
} from "./profile-secondary-position"

export { ProfileRunningBotsCard, resolveAuditPreviewPlacement }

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
  onOpenBotAudit?: (botId: string) => void
  initialStatusEmoji?: string | null
  initialStatusText?: string | null
  activityStatusEmoji?: string | null
  activityStatusText?: string | null
  // Static card surface for contexts such as product previews. The regular
  // profile interaction still uses the anchored popover / mobile sheet.
  secondaryCard?: ReactNode
  runningBots?: RunningOwnedBot[]
  embedded?: boolean
  extension?: boolean
}

export function ProfileCard(props: ProfileCardProps) {
  if (props.isSelf && props.data.userId) {
    if (props.runningBots !== undefined) {
      return <ProfileCardContent {...props} hasSelfRunningBots={props.runningBots.length > 0} />
    }
    return <SelfProfileCard {...props} />
  }
  return <ProfileCardContent {...props} hasSelfRunningBots={false} />
}

function OwnedBotMarkSticker(props: ComponentProps<typeof BotMarkSticker>) {
  const { bots } = useBots()
  const bot = bots.find((bot) => bot.id === props.botId)
  const canInterrupt = Boolean(bot && bot.runtime !== "agy")
  return <BotMarkSticker {...props} showStop={canInterrupt && props.showStop} onStop={() => {
    if (canInterrupt) props.onStop()
  }} />
}

function SelfProfileCard(props: ProfileCardProps) {
  const { runningBots } = useRunningOwnedBots()
  return <ProfileCardContent {...props} runningBots={runningBots} hasSelfRunningBots={runningBots.length > 0} />
}

// Profile card — popover anchored at the click point on desktop, bottom sheet on mobile.
// Identity, about, status, and presence are read from the global profile map
// whenever a userId is present. Static cards use their supplied display data.
function ProfileCardContent({ data, x, y, bp, onClose, onMessage, canMessage = false, friendAction = null, onAddFriend, onAcceptFriend, isSelf, onUpdateStatus, onOpenOwnerProfile, onOpenBotAudit, initialStatusEmoji, initialStatusText, activityStatusEmoji, activityStatusText, secondaryCard, runningBots, embedded, extension, hasSelfRunningBots }: ProfileCardProps & {
  hasSelfRunningBots: boolean
}) {
  const registry = useOptionalCommunityDbRegistry()
  const [msg, setMsg] = useAtom(useCreateAtom(""))
  const [open, setOpen] = useAtom(useCreateAtom(true))
  const [interruptPending, setInterruptPending] = useAtom(useCreateAtom(false))
  const mobile = bp === "mobile"
  const globalProfile = useCanonicalCommunityProfile(data.userId)
  const liveStatus = data.userId
    ? {
        statusEmoji: globalProfile?.statusEmoji,
        statusText: globalProfile?.statusText,
      }
    : undefined
  const presence = data.userId ? (globalProfile?.presence ?? "offline") : data.presence
  const botPresence = presence === "online" || presence === "offline" ? presence : "offline"
  const botIdentity = data.identity?.kind === "bot" ? data.identity : null
  const isBotProfile = Boolean(botIdentity) || (Boolean(data.userId) && globalProfile?.kind === "bot")
  const rawCardStatus = resolveCardStatus(liveStatus, initialStatusEmoji, initialStatusText)
  const cardBotState = isBotProfile
    ? deriveBotRuntimeState({ statusEmoji: rawCardStatus.emoji, statusText: rawCardStatus.text }, botPresence)
    : null
  const statusEmoji = cardBotState ? cardBotState.statusEmoji : rawCardStatus.emoji
  const statusText = cardBotState ? cardBotState.statusText : rawCardStatus.text
  const activityStatus = resolveCardStatus(liveStatus, activityStatusEmoji, activityStatusText)
  const botRuntimeState = deriveBotRuntimeState(
    { statusEmoji: activityStatus.emoji, statusText: activityStatus.text },
    botPresence,
  )
  const activityIdle = !botRuntimeState.isWorking
  useEffect(() => {
    if (!interruptPending) return
    if (activityIdle) {
      setInterruptPending(false)
      return
    }
    const timer = globalThis.setTimeout(() => setInterruptPending(false), 10_000)
    return () => globalThis.clearTimeout(timer)
  }, [activityIdle, interruptPending, setInterruptPending])
  const name = data.userId
    ? (globalProfile?.name ?? data.name ?? "Deleted user")
    : (data.name ?? "Deleted user")
  const avatar = data.userId
    ? (globalProfile?.avatar ?? avatarInitial(name))
    : (data.avatar ?? avatarInitial(name))
  const discriminator = data.userId ? globalProfile?.discriminator : data.discriminator
  const about = data.userId ? globalProfile?.aboutMe : data.about
  const mutual = data.mutual ?? 0
  const botRuntime = botIdentity
    ? (data.userId ? (globalProfile?.botRuntime ?? botIdentity.runtime ?? null) : (botIdentity.runtime ?? null))
    : null
  const botRuntimeLabel = botRuntime ? runtimeLabel(botRuntime) : null
  const showOwnedBotCard = Boolean(botIdentity?.ownedByViewer && data.userId)
  const showSelfRunningBots = Boolean(isSelf && data.userId && hasSelfRunningBots)
  const showSecondaryCards = Boolean(secondaryCard) || showOwnedBotCard || showSelfRunningBots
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
  const backdropSeed = resolveProfileBackdropSeed(avatar, data.userId, name)
  const close = () => setOpen(false)
  const canSendMessage = !isSelf && canMessage && !!data.userId && !!onMessage
  const canShowFriendAction = !isSelf && !canSendMessage && !!data.userId && !!friendAction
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
    communityWsInterruptAgent(registry.runtime, data.userId)
  }
  const card = (
    <>
      <div
        data-profile-banner=""
        className="relative -m-2 mb-0 h-16 overflow-hidden rounded-t-lg"
        style={profileBannerStyle(backdropSeed)}
      />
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
            <div className="rounded-full ring-[5px] ring-popover">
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
                <Button variant="ghost" size="sm" title={statusText || undefined} style={{ translate: "0 -50%" }} className="h-auto absolute left-full top-[68.5px] ml-2 flex max-w-32 items-center gap-2 rounded-full border border-border bg-secondary px-2 py-0.5 text-[13px] whitespace-nowrap text-secondary-foreground shadow-(--e1) hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
                  {hasStatus(statusEmoji, statusText) ? (
                    <>
                      {statusEmoji && <span>{statusEmoji}</span>}
                      {statusText && <span className="min-w-0 truncate">{statusText}</span>}
                    </>
                  ) : (
                    <span className="text-muted-foreground">Set a status</span>
                  )}
                </Button>
              </StatusEditor>
            ) : (
              hasStatus(statusEmoji, statusText) && (
                <div data-testid={tid.statusPill} title={statusText || undefined} className="h-auto absolute left-full top-[68.5px] ml-2 flex max-w-32 -translate-y-1/2 items-center gap-2 rounded-full border border-border bg-secondary px-2 py-0.5 text-[13px] whitespace-nowrap text-secondary-foreground shadow-(--e1)">
                  {statusEmoji && <span>{statusEmoji}</span>}
                  {statusText && <span className="min-w-0 truncate">{statusText}</span>}
                </div>
              )
            )}
          </div>
        </div>
        <div className="rounded-lg bg-card p-4">
          <div className="flex min-w-0 items-baseline text-xl font-semibold leading-tight tracking-[-0.015em]">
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
            title={about || undefined}
            className="mt-2 line-clamp-4 wrap-break-word text-[15px] text-muted-foreground"
          >
            {about || "No bio yet."}
          </p>
          {(botIdentity || data.contextLabel || mutual > 0) && (
            <div className="mt-6 flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {botIdentity && (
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
                        Bot
                      </>
                    )}
                  </Badge>
                  <button
                    type="button"
                    data-testid={tid.profileOwnerLink}
                    className="group/owner flex h-11 min-w-0 max-w-full items-center rounded-full text-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-5"
                    onClick={() => onOpenOwnerProfile?.(botIdentity.ownerProfile)}
                    aria-label={`Open owner profile @${botIdentity.ownerProfile.handle}`}
                  >
                    <Badge
                      variant="secondary"
                      className="pointer-events-none min-w-0 max-w-full transition-colors group-hover/owner:bg-accent group-active/owner:bg-accent/80"
                    >
                      <UserRound className="size-3 shrink-0" aria-hidden />
                      <span className="min-w-0 truncate">@{displayOwnerHandle(botIdentity.ownerProfile.handle)}</span>
                    </Badge>
                  </button>
                </>
              )}
              {data.contextLabel && (
                <Badge data-testid={tid.profileContextBadge} variant="secondary" className="h-5 gap-1 text-xs">
                  <Shield className="size-3" /> {data.contextLabel}
                </Badge>
              )}
              {mutual > 0 && <span className="tabular-nums">{mutual} mutual server{mutual > 1 ? "s" : ""}</span>}
            </div>
          )}
          {canSendMessage && (
            <TooltipProvider>
              <div className="mt-4 flex items-center gap-1.5">
                <div className="relative flex-1">
                  <Input
                    value={msg}
                    onChange={(e) => setMsg(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || e.nativeEvent.isComposing) return
                      send()
                    }}
                    className="h-9 pr-10 text-[15px]"
                    placeholder={`Message @${name}`}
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
                    <TooltipContent>Send message</TooltipContent>
                  </Tooltip>
                </div>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        size="icon-lg"
                        aria-label="Open DM"
                        onClick={openDm}
                      >
                        <MessagesSquare className="size-4" />
                      </Button>
                    }
                  />
                  <TooltipContent>Open DM</TooltipContent>
                </Tooltip>
              </div>
            </TooltipProvider>
          )}
          {canShowFriendAction && (
            <div className="mt-4">
              {friendAction.status === "none" ? (
                <Button
                  type="button"
                  data-testid={tid.profileAddFriend}
                  disabled={Boolean(friendAction.pending) || !onAddFriend}
                  onClick={() => {
                    if (data.userId) onAddFriend?.(data.userId)
                  }}
                  className="h-11 w-full gap-2 sm:h-9"
                >
                  {friendAction.pending ? (
                    <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  ) : (
                    <UserPlus className="size-4" aria-hidden="true" />
                  )}
                  <span>{friendAction.pending ? "Sending…" : "Add friend"}</span>
                </Button>
              ) : friendAction.status === "incoming" ? (
                <Button
                  type="button"
                  data-testid={tid.profileAcceptFriend}
                  disabled={Boolean(friendAction.pending) || !onAcceptFriend}
                  onClick={() => onAcceptFriend?.(friendAction.friendshipId)}
                  className="h-11 w-full gap-2 sm:h-9"
                >
                  {friendAction.pending ? (
                    <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  ) : (
                    <Check className="size-4" aria-hidden="true" />
                  )}
                  <span>{friendAction.pending ? "Accepting…" : "Accept friend request"}</span>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  disabled
                  data-testid={tid.profileFriendRequestSent}
                  className="h-11 w-full gap-2 sm:h-9"
                >
                  <Check className="size-4" aria-hidden="true" />
                  <span>Request sent</span>
                </Button>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  )

  const secondaryCards = secondaryCard ?? (showSelfRunningBots ? (
    <ProfileRunningBotsCard
      runningBots={runningBots}
      onOpenBotAudit={onOpenBotAudit}
    />
  ) : showOwnedBotCard && data.userId ? (
    <OwnedBotMarkSticker
      botId={data.userId}
      active={botRuntimeState.isWorking}
      showStop={botRuntimeState.canStop
        || (interruptPending && !activityIdle)}
      stopPending={interruptPending}
      onStop={interruptAgent}
    />
  ) : null)

  if (extension)
    return <div data-testid={tid.profileCard} data-alook="profile-card" className={mobile ? "w-full overflow-hidden rounded-t-xl rounded-b-none border-x border-t border-b-0 border-border/40 bg-muted p-2 [clip-path:inset(-2rem_-2rem_0)]" : "w-full"}>{card}</div>

  if (embedded)
    return (
      <div className="flex w-full flex-col gap-2">
        {secondaryCards}
        <div data-testid={tid.profileCard} data-alook="profile-card" className="w-full overflow-hidden rounded-xl border border-border bg-popover p-2 shadow-(--e2)">{card}</div>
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
          <SheetTitle className="sr-only">{name} profile</SheetTitle>
          <SheetClose className="sr-only">Close profile</SheetClose>
          <div className="flex flex-col gap-2">
            {secondaryCards}
            <div data-testid={tid.profileCard} data-alook="profile-card" className="overflow-hidden rounded-xl border border-border bg-popover p-2 shadow-(--e2)">{card}</div>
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
        data-alook-profile-card-popover=""
        aria-label={`${name} profile`}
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
        <div ref={cardRef} data-testid={tid.profileCard} data-alook="profile-card" className="overflow-hidden rounded-xl border border-border bg-popover p-2 shadow-(--e2)">
          {card}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function profileBannerStyle(seed: string): CSSProperties {
  return { background: profileBannerBackground(seed) }
}
