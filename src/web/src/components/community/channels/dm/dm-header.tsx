import type { ReactNode } from "react"
import { PinOff } from "lucide-react"
import { AtSign, Bell, BellOff, Pin, RotateCcw } from "@/components/icons/lucide";
import { NOTIF_LEVELS, type NotifLevel } from "@alook/shared"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { Avatar } from "../../community-avatar"
import type { DM } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import { MessageHeader, MessageHeaderMobileBack, MessageHeaderTitlePlaceholder, type MessageHeaderTitleState } from "../message-header"

export function DmHeader({ dm, onBack, titleAs: Title = "h1", titleState = "ready", notifLevel, onSetNotifLevel, onTogglePin, onRetryIdentity, retryingIdentity, extraActions }: {
  dm: DM
  onBack?: () => void
  titleAs?: "h1" | "div"
  titleState?: MessageHeaderTitleState
  notifLevel?: NotifLevel
  onSetNotifLevel?: (level: NotifLevel) => void
  onTogglePin?: () => void
  onRetryIdentity?: () => void
  retryingIdentity?: boolean
  extraActions?: ReactNode
}) {
  const isPinned = Boolean(dm.pinnedAt)
  return (
    <MessageHeader
      testId={tid.dmHeader}
      leading={onBack ? <MessageHeaderMobileBack onNavigate={onBack} /> : undefined}
      identityClassName="gap-2"
      identity={(
        <>
          <Avatar label={dm.avatar} seed={dm.userId} size={24} presence={dm.status} />
          {titleState === "ready" ? <Title data-testid={tid.dmHeaderTitle} className="min-w-0 truncate font-heading text-base font-medium leading-[1.15] tracking-[-0.015em]">
            {dm.name}
            {dm.discriminator && (
              <span className="ml-1 text-xs font-normal tracking-wide text-muted-foreground">
                #{dm.discriminator}
              </span>
            )}
          </Title> : <MessageHeaderTitlePlaceholder state={titleState} />}
        </>
      )}
      actions={extraActions || onTogglePin || onRetryIdentity || notifLevel ? <>{extraActions}{onTogglePin && (
        <IconButton
          variant="ghost"
          size="icon-sm"
          data-testid={tid.dmHeaderPinToggle}
          aria-pressed={isPinned}
          tooltip={isPinned ? "Unpin conversation" : "Pin conversation to top"}
          className={isPinned ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground"}
          onClick={onTogglePin}
        >
          {isPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
        </IconButton>
      )}{onRetryIdentity && <RetryRecipient onRetry={onRetryIdentity} retrying={retryingIdentity} />}
        {notifLevel && <DmNotifDropdown level={notifLevel} onSetLevel={onSetNotifLevel} />}</> : undefined}
    />
  )
}

function RetryRecipient({ onRetry, retrying }: { onRetry: () => void; retrying?: boolean }) {
  return <IconButton variant="ghost" size="icon-sm" className="size-11 sm:size-7" tooltip="Retry recipient" disabled={retrying}
    onClick={onRetry}><RotateCcw className="size-4" /></IconButton>
}

const DM_NOTIF_OPTIONS = NOTIF_LEVELS.filter((option) => option.value !== "mentions")
const DM_LEGACY_MENTIONS_LEVEL: NotifLevel = NOTIF_LEVELS.find((option) => option.value === "mentions")!.display

function DmNotifDropdown({ level, onSetLevel }: { level: NotifLevel; onSetLevel?: (level: NotifLevel) => void }) {
  const hoverCapable = useHoverCapable()
  const muted = level === "Nothing"
  const legacyMentions = level === DM_LEGACY_MENTIONS_LEVEL
  const notifState = muted ? "muted" : legacyMentions ? "mentions" : "all"
  const tooltipLabel = muted
    ? "Direct message notifications · Muted"
    : legacyMentions
      ? "Direct message notifications · Replies only (legacy)"
      : "Direct message notifications · Every message"
  const triggerButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      data-notif-state={notifState}
      className={muted ? "text-destructive" : legacyMentions ? "text-foreground" : "text-muted-foreground hover:text-foreground"}
      aria-label="Direct message notifications"
    />
  )
  const triggerIcon = muted ? (
    <BellOff className="size-4" />
  ) : legacyMentions ? (
    <span className="relative inline-flex items-center justify-center">
      <Bell className="size-4" />
      <span
        aria-hidden="true"
        data-notif-indicator="mentions"
        className="pointer-events-none absolute -right-1.5 -bottom-1 flex size-3.5 items-center justify-center rounded-full bg-background text-primary ring-1 ring-border/80"
      >
        <AtSign className="size-2.5" />
      </span>
    </span>
  ) : (
    <Bell className="size-4" />
  )
  return (
    <DropdownMenu>
      {hoverCapable ? (
        <Tooltip>
          <DropdownMenuTrigger render={<TooltipTrigger render={triggerButton} />}>
            {triggerIcon}
          </DropdownMenuTrigger>
          <TooltipContent>{tooltipLabel}</TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger render={triggerButton}>
          {triggerIcon}
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent align="end" className="w-60">
        {legacyMentions && (
          <div className="px-2 py-1.5 text-xs text-muted-foreground">
            Currently set to replies only. Choose Every message or Muted to update.
          </div>
        )}
        <DropdownMenuRadioGroup
          value={level}
          onValueChange={(next) => onSetLevel?.(next as NotifLevel)}
        >
          {DM_NOTIF_OPTIONS.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.display} closeOnClick>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm">{option.label}</span>
                <span className="text-xs text-muted-foreground">{option.hint}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function DmHeaderSkeleton({ onBack, onRetryIdentity, retryingIdentity, titleState = "pending" }: { onBack?: () => void; onRetryIdentity?: () => void; retryingIdentity?: boolean; titleState?: Exclude<MessageHeaderTitleState, "ready"> }) {
  return (
    <MessageHeader
      leading={onBack && onRetryIdentity ? <MessageHeaderMobileBack onNavigate={onBack} /> : onBack ? (
        <div data-slot="loading-mobile-leading" aria-hidden className="-ml-3 grid size-11 shrink-0 place-items-center sm:hidden">
          <Skeleton className="size-6 rounded-md" />
        </div>
      ) : undefined}
      identityClassName="gap-2"
      identity={(
        <>
          <Skeleton className="size-6 rounded-full" />
          <MessageHeaderTitlePlaceholder state={titleState} />
        </>
      )}
      actions={onRetryIdentity ? <RetryRecipient onRetry={onRetryIdentity} retrying={retryingIdentity} /> : <Skeleton className="size-7 rounded-md" />}
    />
  )
}
