"use client"

import {
  community_messages_route_open_inbox,
} from "#paraglide/messages/community_messages_route_open_inbox"
import { community_shell_inbox_close_label } from "#paraglide/messages/community_shell_inbox_close_label"
import {
  community_shell_inbox_dock_aria_unread,
} from "#paraglide/messages/community_shell_inbox_dock_aria_unread"
import {
  community_shell_userbar_open_profile,
} from "#paraglide/messages/community_shell_userbar_open_profile"
import {
  community_shell_userbar_open_profile_running_many,
} from "#paraglide/messages/community_shell_userbar_open_profile_running_many"
import {
  community_shell_userbar_open_profile_running_one,
} from "#paraglide/messages/community_shell_userbar_open_profile_running_one"
import { home_preview_inbox } from "#paraglide/messages/home_preview_inbox"
import {
  legal_privacy_delete_step_1_user_settings,
} from "#paraglide/messages/legal_privacy_delete_step_1_user_settings"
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
import { Settings } from "@/components/icons/lucide";
import { isMobile } from "@alook/shared/mode"
import { InboxUnreadIndicator } from "../inbox/inbox-unread-indicator"
import { Avatar } from "../../community-avatar"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { Presence } from "@/lib/community/models/people"
import type { Breakpoint } from "@/hooks/use-mobile"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import {
  COMMUNITY_USER_BAR_DESKTOP_HEIGHT_CSS,
  COMMUNITY_USER_BAR_HEIGHT_CSS,
  COMMUNITY_USER_BAR_NATIVE_MOBILE_HEIGHT_CSS,
} from "../shell-frame-geometry"
import { UserBarExtensionDrawer } from "./user-bar-extension-drawer"
import { UserBarExtensionSlot } from "./user-bar-extension-slot"
import { UserBarPopover } from "./user-bar-popover"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import styles from "./user-bar.module.css"
import { USER_BAR_INTERACTIVE_SELECTOR } from "@/hooks/community/use-inbox-outside-dismiss"
import { preloadUserSettings } from "../../settings/user-settings-lazy"
const RUNNING_BOTS_CONIC_STYLE = {
  background: "conic-gradient(from 30deg, var(--running-bots-accent), var(--running-bots-primary), var(--running-bots-accent))",
} as const

type UserBarSlotKind = "none" | "inbox" | "profile"

type UserBarExtension = {
  active: UserBarSlotKind
  inbox: ReactNode
  profile: ReactNode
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
  const mobile = breakpoint === "mobile"
  const joinedMobileExtension = mobile && Boolean(
    extension
    && extension.active !== "none"
    && extension.active !== "inbox",
  )
  const userBarHeightCss = mobile
    ? (nativeMobile ? COMMUNITY_USER_BAR_NATIVE_MOBILE_HEIGHT_CSS : COMMUNITY_USER_BAR_HEIGHT_CSS)
    : COMMUNITY_USER_BAR_DESKTOP_HEIGHT_CSS
  const extensionId = useId()
  const profileTriggerRef = useRef<HTMLButtonElement>(null)
  const profileNameTriggerRef = useRef<HTMLButtonElement>(null)
  const lastProfileTriggerRef = useRef<HTMLButtonElement | null>(null)
  const inboxTriggerRef = useRef<HTMLButtonElement>(null)
  const baseRef = useRef<HTMLDivElement>(null)
  const [pendingExtensionFocus, setPendingExtensionFocus] = useAtom(useCreateAtom<UserBarSlotKind>("none"))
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
          ?? baseRef.current?.querySelector<HTMLButtonElement>(`[data-testid='${tid.inboxTrigger}']`)
        trigger?.focus()
      } else if (active === "profile") {
        const trigger = lastProfileTriggerRef.current
        const style = trigger ? getComputedStyle(trigger) : null
        const visible = trigger?.isConnected && style?.display !== "none" && style?.visibility !== "hidden"
        const focusTarget = visible ? trigger : profileTriggerRef.current
        focusTarget?.focus()
      }
    })
  }
  const clearPendingExtensionFocus = () => {
    if (extension && pendingExtensionFocus === extension.active) {
      setPendingExtensionFocus("none")
    }
  }
  const extensionContent = extension && extension.active !== "none" ? (
    <UserBarExtensionSlot
      id={extensionId}
      active={extension.active}
      inbox={extension.inbox}
      profile={extension.profile}
      onDismiss={dismissExtensionWithFocus}
      onDismissOutside={extension.onDismiss}
      interactive={mobile}
      animate={mobile}
      dismissSuspended={extension.dismissSuspended}
      presentation={mobile ? "slot" : "popup"}
      userBarHeightCss={userBarHeightCss}
      focusOnOpen={pendingExtensionFocus === extension.active}
      onInitialFocus={clearPendingExtensionFocus}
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
            anchor={baseRef}
            inbox={extension.active === "inbox"}
            modeKey={extension.active}
            dismissNonce={popoverDismissNonce}
            onDismiss={extension.onDismiss}
            onEscape={dismissExtensionWithFocus}
            onInitialFocus={clearPendingExtensionFocus}
            dismissSuspended={extension.dismissSuspended}
          >
            {extensionContent}
          </UserBarPopover>
        )}
      <div className="relative w-full">
        <div
          ref={baseRef}
          data-slot="community-user-bar-base"
          data-extension-joined={joinedMobileExtension ? "true" : undefined}
          className={cn(
            styles.base,
            "flex items-center gap-3 border border-border/40 bg-muted pl-2.5 pr-1.5 sm:px-2",
            joinedMobileExtension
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
            inboxBar={renderedInboxBar}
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
            onRequestExtensionFocus={setPendingExtensionFocus}
            extension={extension}
          />
        </div>
      </div>
    </div>
  )
})

export function UserBarSkeleton() {
  const nativeMobile = useHydratedClient() && isMobile()
  return (
    <div
      data-testid={tid.initialUserBarPending}
      style={nativeMobile ? { paddingBottom: "0.25rem" } : undefined}
      aria-hidden
      className="@container/user-bar flex w-full min-w-0 max-w-full shrink-0 flex-col overflow-x-clip px-3 pb-3 pt-0 sm:px-2 sm:pb-3"
    >
      <SkeletonGroup className={cn(styles.base, "flex items-center gap-3 rounded-xl border border-border/40 bg-muted pl-2.5 pr-1.5 sm:px-2")}>
        <div className="flex min-w-0 flex-1 items-center justify-between gap-2.5">
          <div className={styles.target}><Skeleton className={cn(styles.visual, "rounded-full")} /></div>
          <div className={cn(styles.name, "flex min-w-0 flex-1 items-center sm:@max-[208px]/user-bar:hidden")}>
            <Skeleton className="h-4 w-full rounded" />
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            <div className={cn(styles.target, styles.actionTarget)}><Skeleton className={cn(styles.visual, "rounded-lg")} /></div>
            <div className={cn(styles.target, styles.actionTarget)}><Skeleton className={cn(styles.visual, "rounded-lg")} /></div>
          </div>
        </div>
      </SkeletonGroup>
    </div>
  )
}

function Inner({ extensionId, breakpoint, user, onOpenProfile, onEditProfile, inbox, inboxBar, hasUnread, unreadCount, unreadCountPartial, inboxOpen, inboxOpening, onInboxOpenChange, onInboxPrefetch, hasOpenExtension, dismissOpenSlot, profileTriggerRef, profileNameTriggerRef, lastProfileTriggerRef, inboxTriggerRef, onRequestExtensionFocus, extension }: {
  extensionId: string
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
  inboxOpening: boolean
  onInboxOpenChange?: (open: boolean) => void
  onInboxPrefetch?: () => void
  hasOpenExtension: boolean
  dismissOpenSlot: () => void
  profileTriggerRef: RefObject<HTMLButtonElement | null>
  profileNameTriggerRef: RefObject<HTMLButtonElement | null>
  lastProfileTriggerRef: RefObject<HTMLButtonElement | null>
  inboxTriggerRef: RefObject<HTMLButtonElement | null>
  onRequestExtensionFocus: (extension: UserBarSlotKind) => void
  extension?: UserBarExtension
}) {
  const inboxDescriptionId = useId()
  const mobile = breakpoint === "mobile"
  const runningBotCount = user.runningBotCount ?? 0
  const hasRunningBots = runningBotCount > 0
  return (
    <div className="flex min-w-0 flex-1 items-center justify-between gap-2.5">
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
      }}
        className={cn(
          styles.target,
          "rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0",
          "focus-visible:ring-offset-muted focus-visible:outline-none sm:focus-visible:ring-offset-4",
        )}
        aria-label={
          hasRunningBots
            ? runningBotCount === 1
              ? community_shell_userbar_open_profile_running_one()
              : community_shell_userbar_open_profile_running_many({ count: String(runningBotCount) })
            : community_shell_userbar_open_profile()
        }
        aria-expanded={extension ? extension.active === "profile" : undefined}
        aria-controls={extension?.active === "profile" ? extensionId : undefined}
      >
        <span className={cn(styles.visual, "relative grid place-items-center rounded-full")}>
          {hasRunningBots && (
            <>
              <span
                data-testid={tid.userBarRunningBotsGlow}
                aria-hidden
                style={RUNNING_BOTS_CONIC_STYLE}
                className={cn(styles.runningBotsGlow, "user-bar-running-bots-glow pointer-events-none absolute -inset-1.5 rounded-full opacity-40")}
              />
              <span
                data-testid={tid.userBarRunningBotsRing}
                aria-hidden
                style={RUNNING_BOTS_CONIC_STYLE}
                className="pointer-events-none absolute -inset-0.5 rounded-full"
              />
            </>
          )}
          <span className="relative size-full rounded-full">
            <Avatar label={user.avatar} seed={user.id} size={36} presence={user.presence} ringColor="var(--muted)" />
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
      }} className={cn(styles.name, "min-w-0 flex-1 text-left rounded sm:@max-[208px]/user-bar:hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none")} aria-expanded={extension ? extension.active === "profile" : undefined} aria-controls={extension?.active === "profile" ? extensionId : undefined}>
        <div data-testid={tid.userBarName} className="truncate text-base font-medium leading-snug">{user.name}</div>
      </button>
      <div
        data-slot="community-user-bar-actions"
        className="flex shrink-0 items-center gap-1 sm:gap-1.5"
      >
        {inboxBar ?? (inbox ? (() => {
          const effectiveUnreadCount = unreadCount ?? (hasUnread ? 1 : 0)
          const effectivePartial = unreadCountPartial ?? (unreadCount === undefined && hasUnread)
          const showUnreadButton = effectiveUnreadCount > 0 && !inboxOpen
          const showsNumericUnreadCount = showUnreadButton && effectiveUnreadCount <= 99 && !effectivePartial
          const baseInboxLabel = mobile
            ? (inboxOpen || inboxOpening
              ? community_shell_inbox_close_label()
              : community_messages_route_open_inbox())
            : home_preview_inbox()
          const inboxAriaLabel = showsNumericUnreadCount
            ? community_shell_inbox_dock_aria_unread({
                baseLabel: baseInboxLabel,
                count: effectiveUnreadCount,
              })
            : baseInboxLabel
          return (
          <IconButton variant={showUnreadButton ? "unread" : "ghost"} size="icon-sm"
            ref={inboxTriggerRef}
            type="button"
            data-testid={tid.inboxTrigger}
            className={cn(
              showUnreadButton
                ? "relative size-9 rounded-full max-sm:mx-1 sm:size-8.5"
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
            tooltip={inboxOpen || inboxOpening ? null : home_preview_inbox()}
            aria-label={inboxAriaLabel}
            aria-busy={inboxOpening || undefined}
            aria-describedby={inboxDescriptionId}
            aria-expanded={inboxOpen}
            aria-pressed={mobile ? inboxOpen : undefined}
            aria-controls={inboxOpen && extension ? extensionId : undefined}
            onPointerEnter={onInboxPrefetch}
            onPointerDown={onInboxPrefetch}
            onTouchStart={onInboxPrefetch}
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
        })() : null)}
        <IconButton variant="ghost" size="icon-sm"
          onPointerEnter={preloadUserSettings}
          onFocus={preloadUserSettings}
          onTouchStart={preloadUserSettings}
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
          tooltip={legal_privacy_delete_step_1_user_settings()}
          data-testid={tid.userSettingsOpen}
        >
          <Settings className="size-4.5" />
        </IconButton>
      </div>
    </div>
  )
}
