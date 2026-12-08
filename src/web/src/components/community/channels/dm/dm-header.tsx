import type { ReactNode } from "react"
import { Bell, BellOff, RotateCcw } from "@/components/icons/lucide";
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

export function DmHeader({ dm, onBack, titleAs: Title = "h1", titleState = "ready", notifLevel, onSetNotifLevel, onRetryIdentity, retryingIdentity, extraActions }: {
  dm: DM
  onBack?: () => void
  titleAs?: "h1" | "div"
  titleState?: MessageHeaderTitleState
  notifLevel?: NotifLevel
  onSetNotifLevel?: (level: NotifLevel) => void
  onRetryIdentity?: () => void
  retryingIdentity?: boolean
  extraActions?: ReactNode
}) {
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
      actions={extraActions || onRetryIdentity || notifLevel ? <>{extraActions}{onRetryIdentity && <RetryRecipient onRetry={onRetryIdentity} retrying={retryingIdentity} />}
        {notifLevel && <DmNotifDropdown level={notifLevel} onSetLevel={onSetNotifLevel} />}</> : undefined}
    />
  )
}

function RetryRecipient({ onRetry, retrying }: { onRetry: () => void; retrying?: boolean }) {
  return <IconButton variant="ghost" size="icon-sm" className="size-11 sm:size-7" tooltip="Retry recipient" disabled={retrying}
    onClick={onRetry}><RotateCcw className="size-4" /></IconButton>
}

function DmNotifDropdown({ level, onSetLevel }: { level: NotifLevel; onSetLevel?: (level: NotifLevel) => void }) {
  const hoverCapable = useHoverCapable()
  const muted = level === "Nothing"
  const triggerButton = (
    <Button variant="ghost" size="icon-sm" className={muted ? "text-destructive" : "text-muted-foreground"} aria-label="Direct message notifications" />
  )
  const triggerIcon = muted ? <BellOff className="size-4" /> : <Bell className="size-4" />
  return (
    <DropdownMenu>
      {hoverCapable ? (
        <Tooltip>
          <DropdownMenuTrigger render={<TooltipTrigger render={triggerButton} />}>
            {triggerIcon}
          </DropdownMenuTrigger>
          <TooltipContent>Direct message notifications</TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger render={triggerButton}>
          {triggerIcon}
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuRadioGroup
          value={level}
          onValueChange={(next) => onSetLevel?.(next as NotifLevel)}
        >
          {NOTIF_LEVELS.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.display} closeOnClick>
              <span className="min-w-0 flex-1">{option.label}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <div className="px-2 py-1.5 text-xs text-muted-foreground">Changes clear existing unread in this conversation.</div>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function DmHeaderSkeleton({ onBack, onRetryIdentity, retryingIdentity, titleState = "pending" }: { onBack?: () => void; onRetryIdentity?: () => void; retryingIdentity?: boolean; titleState?: Exclude<MessageHeaderTitleState, "ready"> }) {
  return (
    <MessageHeader
      leading={onBack && onRetryIdentity ? <MessageHeaderMobileBack onNavigate={onBack} /> : onBack ? (
        <div data-slot="loading-mobile-leading" aria-hidden className="grid size-11 shrink-0 place-items-center sm:hidden">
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
