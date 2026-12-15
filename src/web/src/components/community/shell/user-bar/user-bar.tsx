"use client"

import { IconButton } from "@/components/ui/icon-button"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import {
  cloneElement,
  isValidElement,
  memo,
  useId,
  useRef,
  useState,
  type RefObject,
  type ReactNode,
} from "react"
import { CircleAlert, Download, LoaderCircle, Settings } from "@/components/icons/lucide";
import { isMobile } from "@alook/shared"
import { InboxUnreadIndicator } from "../inbox/inbox-unread-indicator"
import { Avatar } from "../../community-avatar"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import type { MachineSummary } from "@/hooks/community/use-machines"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { Presence } from "@/lib/community/models/people"
import type { Breakpoint } from "@/hooks/use-mobile"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import {
  COMMUNITY_USER_BAR_HEIGHT_CSS,
  COMMUNITY_USER_BAR_NATIVE_MOBILE_HEIGHT_CSS,
  COMMUNITY_USER_BAR_NATIVE_MOBILE_WITH_INBOX_HEIGHT_CSS,
  COMMUNITY_USER_BAR_WITH_INBOX_HEIGHT_CSS,
} from "../shell-frame-geometry"
import { UserBarExtensionDrawer } from "./user-bar-extension-drawer"
import { UserBarExtensionSlot } from "./user-bar-extension-slot"
import { UserBarPopover } from "./user-bar-popover"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import styles from "./user-bar.module.css"
import { USER_BAR_INTERACTIVE_SELECTOR } from "@/hooks/community/use-inbox-outside-dismiss"
import {
  type UserBarExtensionKind,
  type UserBarUpdatePhase,
  type UserBarUpdateState,
} from "./user-bar-extension-state"

type UserBarExtension = {
  active: UserBarExtensionKind
  inbox: ReactNode
  profile: ReactNode
  profileCompanion?: ReactNode
  update: UserBarUpdateState | null
  updateBadgePhase: Exclude<UserBarUpdatePhase, "expanded"> | null
  eligibleMachines: readonly MachineSummary[]
  onOpenUpdate: () => void
  onRequestUpdate: () => void
  onDismiss: () => void
  dismissSuspended?: boolean
}

export const UserBar = memo(function UserBar({ breakpoint, user, onOpenProfile, onEditProfile, inbox, inboxBar, hasUnread, unreadCount, unreadCountPartial, inboxOpen, inboxOpening = false, onInboxOpenChange, onInboxPrefetch, extension }: {
  breakpoint: Breakpoint
  user: { id: string; name: string; avatar: string; presence?: Presence; runningBotCount?: number }
  onOpenProfile?: OpenProfile
  onEditProfile?: () => void
  inbox?: ReactNode
  inboxBar?: ReactNode
  hasUnread: boolean
  unreadCount?: number
  unreadCountPartial?: boolean
  inboxOpen?: boolean
  inboxOpening?: boolean
  onInboxOpenChange?: (open: boolean) => void
  onInboxPrefetch?: () => void
  extension?: UserBarExtension
}) {
  const nativeMobile = useHydratedClient() && isMobile()
  const hasInboxBar = Boolean(inboxBar)
  const mobile = breakpoint === "mobile"
  const joinedMobileExtension = mobile && Boolean(
    extension
    && extension.active !== "none"
    && extension.active !== "inbox",
  )
  const baseUserBarHeightCss = nativeMobile
    ? COMMUNITY_USER_BAR_NATIVE_MOBILE_HEIGHT_CSS
    : COMMUNITY_USER_BAR_HEIGHT_CSS
  const userBarHeightCss = hasInboxBar && !joinedMobileExtension
    ? nativeMobile
      ? COMMUNITY_USER_BAR_NATIVE_MOBILE_WITH_INBOX_HEIGHT_CSS
      : COMMUNITY_USER_BAR_WITH_INBOX_HEIGHT_CSS
    : baseUserBarHeightCss
  const extensionId = useId()
  const profileTriggerRef = useRef<HTMLButtonElement>(null)
  const profileNameTriggerRef = useRef<HTMLButtonElement>(null)
  const lastProfileTriggerRef = useRef<HTMLButtonElement | null>(null)
  const inboxTriggerRef = useRef<HTMLButtonElement>(null)
  const updateBadgeRef = useRef<HTMLButtonElement>(null)
  const stackRef = useRef<HTMLDivElement>(null)
  const baseRef = useRef<HTMLDivElement>(null)
  const [pendingExtensionFocus, setPendingExtensionFocus] = useAtom(useCreateAtom<UserBarExtensionKind>("none"))
  const [popoverDismissNonce, setPopoverDismissNonce] = useState(0)
  const hasOpenExtension = Boolean(
    inboxOpen
    || inboxOpening
    || (extension && extension.active !== "none"),
  )
  const dismissOpenSlot = () => {
    setPendingExtensionFocus("none")
    setPopoverDismissNonce((count) => count + 1)
    if (extension && extension.active !== "none") {
      extension.onDismiss()
      return
    }
    if (inboxOpen || inboxOpening) onInboxOpenChange?.(false)
  }
  const dismissExtensionWithFocus = () => {
    if (!extension || extension.active === "none") return
    const active = extension.active
    extension.onDismiss()
    globalThis.requestAnimationFrame(() => {
      if (active === "inbox") {
        const trigger = inboxTriggerRef.current
          ?? stackRef.current?.querySelector<HTMLButtonElement>(`[data-testid='${tid.inboxTrigger}']`)
          ?? null
        trigger?.focus()
      }
      else if (active === "profile") {
        const trigger = lastProfileTriggerRef.current
        const style = trigger ? getComputedStyle(trigger) : null
        const visible = trigger?.isConnected && style?.display !== "none" && style?.visibility !== "hidden"
        const focusTarget = visible ? trigger : profileTriggerRef.current
        focusTarget?.focus()
      }
      else updateBadgeRef.current?.focus()
    })
  }
  const extensionContent = extension && extension.active !== "none" ? (
    <UserBarExtensionSlot
      id={extensionId}
      active={extension.active}
      inbox={extension.inbox}
      profile={extension.profile}
      profileCompanion={mobile ? extension.profileCompanion : undefined}
      update={extension.update}
      eligibleMachines={extension.eligibleMachines}
      onDismiss={dismissExtensionWithFocus}
      onDismissOutside={extension.onDismiss}
      onRequestUpdate={extension.onRequestUpdate}
      interactive={mobile}
      animate={mobile}
      dismissSuspended={extension.dismissSuspended}
      presentation={mobile ? "slot" : "popup"}
      userBarHeightCss={userBarHeightCss}
      focusOnOpen={pendingExtensionFocus === extension.active}
      onInitialFocus={() => {
        if (pendingExtensionFocus === extension.active) {
          setPendingExtensionFocus("none")
        }
      }}
    />
  ) : null
  const renderedInboxBar = isValidElement<{
    ariaControls?: string
    onRequestFocus?: () => void
  }>(inboxBar)
    ? cloneElement(inboxBar, {
      ariaControls: extensionId,
      onRequestFocus: () => {
        if (!inboxOpen && !inboxOpening) setPendingExtensionFocus("inbox")
        else if (inboxOpening) setPendingExtensionFocus("none")
      },
    })
    : inboxBar
  return (
    <div
      data-alook="user-bar"
      data-testid={tid.userBar}
      style={nativeMobile ? { paddingBottom: "0.25rem" } : undefined}
      className="@container/user-bar w-full min-w-0 max-w-full shrink-0 overflow-x-clip px-3 pb-3 pt-0 sm:px-2 sm:pb-3"
      onClick={(e) => {
        if (extension && extension.active !== "none") return
        if (!(inboxOpen || inboxOpening)) return
        if (!(e.target instanceof Element)) return
        if (e.target.closest(`[data-testid='${tid.userBarExtension}']`)) return
        if (e.target.closest(USER_BAR_INTERACTIVE_SELECTOR)?.closest(`[data-testid='${tid.userBar}']`)) return
        dismissOpenSlot()
      }}
    >
      {mobile
        ? <UserBarExtensionDrawer onDismiss={dismissExtensionWithFocus} dismissSuspended={extension?.dismissSuspended} userBarHeightCss={userBarHeightCss}>{extensionContent}</UserBarExtensionDrawer>
        : extension && (
          <UserBarPopover
            open={Boolean(extensionContent)}
            anchor={hasInboxBar ? stackRef : baseRef}
            inbox={extension.active === "inbox"}
            modeKey={extension.active}
            dismissNonce={popoverDismissNonce}
            companion={extension.active === "profile" ? extension.profileCompanion : undefined}
            onDismiss={extension.onDismiss}
            onEscape={dismissExtensionWithFocus}
            dismissSuspended={extension.dismissSuspended}
          >
            {extensionContent}
          </UserBarPopover>
        )}
      <div ref={stackRef} className="relative flex w-full flex-col">
        {hasInboxBar && (mobile ? (
          <div
            data-slot="community-inbox-bar-collapse"
            data-collapsed={joinedMobileExtension ? "true" : undefined}
            aria-hidden={joinedMobileExtension || undefined}
            inert={joinedMobileExtension}
            className={styles.inboxCollapse}
          >
            <div className={styles.inboxCollapseInner}>
              {renderedInboxBar}
            </div>
          </div>
        ) : renderedInboxBar)}
        <div
          ref={baseRef}
          data-slot="community-user-bar-base"
          data-inbox-dock-joined={hasInboxBar ? "true" : undefined}
          data-extension-joined={joinedMobileExtension ? "true" : undefined}
          className={cn(
            styles.base,
            "flex items-center gap-3 border border-border/40 bg-muted px-2",
            hasInboxBar || joinedMobileExtension
              ? "rounded-b-xl"
              : "rounded-xl",
          )}
        >
          <Inner
            extensionId={extensionId}
            breakpoint={breakpoint}
            user={user}
            onOpenProfile={onOpenProfile}
            onEditProfile={onEditProfile}
            inbox={inbox}
            hasUnread={hasUnread}
            unreadCount={unreadCount}
            unreadCountPartial={unreadCountPartial}
            inboxOpen={inboxOpen}
            inboxOpening={inboxOpening}
            onInboxOpenChange={(nextOpen) => {
              if (!nextOpen) setPopoverDismissNonce((count) => count + 1)
              onInboxOpenChange?.(nextOpen)
            }}
            onInboxPrefetch={onInboxPrefetch}
            hasOpenExtension={hasOpenExtension}
            dismissOpenSlot={dismissOpenSlot}
            profileTriggerRef={profileTriggerRef}
            profileNameTriggerRef={profileNameTriggerRef}
            lastProfileTriggerRef={lastProfileTriggerRef}
            inboxTriggerRef={inboxTriggerRef}
            updateBadgeRef={updateBadgeRef}
            onRequestExtensionFocus={setPendingExtensionFocus}
            extension={extension}
          />
        </div>
      </div>
    </div>
  )
})

export function UserBarSkeleton({ showInboxBar = false }: { showInboxBar?: boolean } = {}) {
  const nativeMobile = useHydratedClient() && isMobile()
  return (
    <div
      data-testid={tid.initialUserBarPending}
      style={nativeMobile ? { paddingBottom: "0.25rem" } : undefined}
      aria-hidden
      className="@container/user-bar flex w-full min-w-0 max-w-full shrink-0 flex-col overflow-x-clip px-3 pb-3 pt-0 sm:px-2 sm:pb-3"
    >
      {showInboxBar && (
        <SkeletonGroup className="flex h-9 w-full items-center justify-between rounded-t-xl border border-b-0 border-border/40 bg-muted px-2">
          <div className="flex items-center gap-2">
            <div className="grid w-7 shrink-0 place-items-center">
              <Skeleton className="size-4 rounded" />
            </div>
            <Skeleton className="h-3.5 w-11 rounded" />
          </div>
          <div className="grid w-11 shrink-0 place-items-center sm:w-7">
            <Skeleton className="h-3.5 w-4 rounded" />
          </div>
        </SkeletonGroup>
      )}
      <SkeletonGroup className={cn(
        styles.base,
        showInboxBar
          ? "flex items-center gap-3 rounded-b-xl border border-border/40 bg-muted px-2"
          : "flex items-center gap-3 rounded-xl border border-border/40 bg-muted px-2",
      )}>
        <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
          <div className={styles.target}><Skeleton className={cn(styles.visual, "rounded-full")} /></div>
          <div className={cn(styles.name, "flex min-w-0 flex-1 items-center sm:@max-[156px]/user-bar:hidden")}>
            <Skeleton className="h-3.5 w-full rounded" />
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <div className={cn(styles.target, styles.actionTarget)}><Skeleton className={cn(styles.visual, "rounded-lg")} /></div>
            {!showInboxBar && (
              <div className={cn(styles.target, styles.actionTarget)}><Skeleton className={cn(styles.visual, "rounded-lg")} /></div>
            )}
          </div>
        </div>
      </SkeletonGroup>
    </div>
  )
}

function Inner({ extensionId, breakpoint, user, onOpenProfile, onEditProfile, inbox, hasUnread, unreadCount, unreadCountPartial, inboxOpen, inboxOpening, onInboxOpenChange, onInboxPrefetch, hasOpenExtension, dismissOpenSlot, profileTriggerRef, profileNameTriggerRef, lastProfileTriggerRef, inboxTriggerRef, updateBadgeRef, onRequestExtensionFocus, extension }: {
  extensionId: string
  breakpoint: Breakpoint
  user: { id: string; name: string; avatar: string; presence?: Presence; runningBotCount?: number }
  onOpenProfile?: OpenProfile
  onEditProfile?: () => void
  inbox?: ReactNode
  hasUnread: boolean
  unreadCount?: number
  unreadCountPartial?: boolean
  inboxOpen?: boolean
  inboxOpening: boolean
  onInboxOpenChange?: (open: boolean) => void
  onInboxPrefetch?: () => void
  hasOpenExtension: boolean
  dismissOpenSlot: () => void
  profileTriggerRef: RefObject<HTMLButtonElement | null>
  profileNameTriggerRef: RefObject<HTMLButtonElement | null>
  lastProfileTriggerRef: RefObject<HTMLButtonElement | null>
  inboxTriggerRef: RefObject<HTMLButtonElement | null>
  updateBadgeRef: RefObject<HTMLButtonElement | null>
  onRequestExtensionFocus: (extension: UserBarExtensionKind) => void
  extension?: UserBarExtension
}) {
  const inboxDescriptionId = useId()
  const mobile = breakpoint === "mobile"
  const runningBotCount = user.runningBotCount ?? 0
  const hasRunningBots = runningBotCount > 0
  const updateBadgeLabel = extension?.updateBadgePhase === "retry"
    ? "Retry machine update"
    : extension?.updateBadgePhase === "updating"
      ? "Machine update in progress"
      : "Open machine update"
  const UpdateBadgeIcon = extension?.updateBadgePhase === "retry"
    ? CircleAlert
    : extension?.updateBadgePhase === "updating"
      ? LoaderCircle
      : Download
  return (
    <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
      <button ref={profileTriggerRef} onClick={(e) => {
        if (hasOpenExtension) {
          dismissOpenSlot()
          return
        }
        lastProfileTriggerRef.current = e.currentTarget
        if (extension) {
          onRequestExtensionFocus("profile")
        }
        onOpenProfile?.(user.name, e, undefined, user.id)
      }} className={cn(styles.target, "rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0 focus-visible:ring-offset-muted focus-visible:outline-none sm:focus-visible:ring-offset-4")} aria-label={hasRunningBots
        ? `Open profile. ${runningBotCount} running ${runningBotCount === 1 ? "bot" : "bots"}.`
        : "Open profile"} aria-expanded={extension ? extension.active === "profile" : undefined} aria-controls={extension?.active === "profile" ? extensionId : undefined}>
        <span className={cn(styles.visual, "relative grid place-items-center rounded-full")}>
          {hasRunningBots && (
            <>
              <span
                data-testid={tid.userBarRunningBotsGlow}
                aria-hidden
                className="user-bar-running-bots-glow pointer-events-none absolute -inset-1 rounded-full opacity-40 blur-[5px] [background:conic-gradient(from_30deg,var(--running-bots-accent),var(--running-bots-primary),var(--running-bots-accent))]"
              />
              <span
                data-testid={tid.userBarRunningBotsRing}
                aria-hidden
                className="pointer-events-none absolute -inset-px rounded-full [background:conic-gradient(from_30deg,var(--running-bots-accent),var(--running-bots-primary),var(--running-bots-accent))]"
              />
            </>
          )}
          <span className="relative rounded-full">
            <Avatar label={user.avatar} seed={user.id} size={28} presence={user.presence} ringColor="var(--muted)" />
          </span>
        </span>
      </button>
      <button ref={profileNameTriggerRef} onClick={(e) => {
        if (hasOpenExtension) {
          dismissOpenSlot()
          return
        }
        lastProfileTriggerRef.current = e.currentTarget
        if (extension) {
          onRequestExtensionFocus("profile")
        }
        onOpenProfile?.(user.name, e, undefined, user.id)
      }} className={cn(styles.name, "min-w-0 flex-1 text-left rounded sm:@max-[156px]/user-bar:hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none")} aria-expanded={extension ? extension.active === "profile" : undefined} aria-controls={extension?.active === "profile" ? extensionId : undefined}>
        <div data-testid={tid.userBarName} className="truncate text-sm font-medium leading-tight">{user.name}</div>
      </button>
      <div className="flex shrink-0 items-center gap-1">
        {extension?.updateBadgePhase && (
          <IconButton variant="ghost" size="icon-sm"
            ref={updateBadgeRef}
            type="button"
            data-testid={tid.daemonUpdateBadge}
            className={cn(
              styles.target,
              styles.actionTarget,
              styles.squareButton,
              styles.update,
              "rounded-lg focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              extension.updateBadgePhase === "retry" ? "bg-warning/15 text-warning" : "text-secondary-foreground",
            )}
            tooltip={updateBadgeLabel}
            onClick={() => {
              onRequestExtensionFocus("update")
              extension.onOpenUpdate()
            }}
          >
            <UpdateBadgeIcon className={cn(
              "size-4",
              extension.updateBadgePhase === "updating" && "animate-spin motion-reduce:animate-none",
            )} />
          </IconButton>
        )}
        {inbox ? (() => {
          const effectiveUnreadCount = unreadCount ?? (hasUnread ? 1 : 0)
          const effectivePartial = unreadCountPartial ?? (unreadCount === undefined && hasUnread)
          const showUnreadButton = effectiveUnreadCount > 0 && !inboxOpen
          const showsNumericUnreadCount = showUnreadButton && effectiveUnreadCount <= 99 && !effectivePartial
          const baseInboxLabel = mobile ? (inboxOpen || inboxOpening ? "Close Inbox" : "Open Inbox") : "Inbox"
          const inboxAriaLabel = showsNumericUnreadCount
            ? `${baseInboxLabel}, ${effectiveUnreadCount} unread`
            : baseInboxLabel
          return (
          <IconButton variant={showUnreadButton ? "unread" : "ghost"} size="icon-sm"
            ref={inboxTriggerRef}
            type="button"
            data-testid={tid.inboxTrigger}
            className={cn(
              showUnreadButton
                ? "relative size-7 rounded-full max-sm:mx-2 max-sm:after:absolute max-sm:after:-inset-2 max-sm:after:content-['']"
                : cn(
                  styles.target,
                  styles.actionTarget,
                  styles.squareButton,
                  styles.inbox,
                  "rounded-lg text-muted-foreground aria-expanded:text-foreground",
                  mobile && "active:text-foreground",
                ),
              "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            )}
            tooltip={inboxOpen || inboxOpening ? null : "Inbox"}
            aria-label={inboxAriaLabel}
            aria-busy={inboxOpening || undefined}
            aria-describedby={inboxDescriptionId}
            aria-expanded={inboxOpen}
            aria-pressed={mobile ? inboxOpen : undefined}
            aria-controls={inboxOpen && extension ? extensionId : undefined}
            onPointerEnter={onInboxPrefetch}
            onFocus={onInboxPrefetch}
            onClick={() => {
              if (!inboxOpen && !inboxOpening) onRequestExtensionFocus("inbox")
              if (inboxOpening) onRequestExtensionFocus("none")
              onInboxOpenChange?.(!inboxOpen && !inboxOpening)
            }}
          >
            <InboxUnreadIndicator
              descriptionId={inboxDescriptionId}
              count={effectiveUnreadCount}
              partial={effectivePartial}
              open={Boolean(inboxOpen)}
            />
          </IconButton>
          )
        })() : null}
        <IconButton variant="ghost" size="icon-sm"
          onClick={() => {
            dismissOpenSlot()
            onEditProfile?.()
          }}
          className={cn(
            styles.target,
            styles.actionTarget,
            styles.squareButton,
            "rounded-lg text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
            mobile && "active:text-foreground",
          )}
          tooltip="User settings"
          data-testid={tid.userSettingsOpen}
        >
          <Settings className="size-4" />
        </IconButton>
      </div>
    </div>
  )
}
