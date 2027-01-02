import * as m from "#paraglide/messages"
import { community_channels_dm_legacy_mentions_note } from "#paraglide/messages/community_channels_dm_legacy_mentions_note"
import { community_channels_dm_notifications_aria } from "#paraglide/messages/community_channels_dm_notifications_aria"
import { getNotifLevelCopy } from "@/lib/community/channels/notif-level-copy"
import { NOTIF_LEVELS, type NotifLevel } from "@alook/shared"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { Avatar } from "../../community-avatar"
import { BotWorkingBadge } from "../../social/bot-working-badge"
import type { DM } from "@/lib/community/models/people"
import { tid } from "@/lib/community/testids"
import { NotifBellGlyph } from "../channel-header"
import { MessageHeader, MessageHeaderMobileBack, MessageHeaderTitlePlaceholder, type MessageHeaderTitleState } from "../message-header"
import { DmHeaderSkeleton, RetryRecipient } from "./dm-header-skeleton"

export { DmHeaderSkeleton }

export function DmHeader({ dm, onBack, titleAs: Title = "h1", titleState = "ready", notifLevel, onSetNotifLevel, onRetryIdentity, retryingIdentity }: {
  dm: DM
  onBack?: () => void
  titleAs?: "h1" | "div"
  titleState?: MessageHeaderTitleState
  notifLevel?: NotifLevel
  onSetNotifLevel?: (level: NotifLevel) => void
  onRetryIdentity?: () => void
  retryingIdentity?: boolean
}) {
  return (
    <MessageHeader
      testId={tid.dmHeader}
      leading={onBack ? <MessageHeaderMobileBack onNavigate={onBack} /> : undefined}
      identityClassName="gap-2"
      identity={(
        <>
          <Avatar label={dm.avatar} seed={dm.userId} size={24} presence={dm.status} />
          {titleState === "ready" ? (
            <>
              <Title data-testid={tid.dmHeaderTitle} className="min-w-0 truncate font-heading text-base font-medium leading-snug tracking-tight">
                {dm.name}
                {dm.discriminator && (
                  <span className="ml-1 text-xs font-normal tracking-wide text-muted-foreground">
                    #{dm.discriminator}
                  </span>
                )}
              </Title>
              {dm.kind !== "group_dm" && dm.peerKind === "bot" && dm.userId && (
                <BotWorkingBadge userId={dm.userId} authorName={dm.name} />
              )}
            </>
          ) : <MessageHeaderTitlePlaceholder state={titleState} />}
        </>
      )}
      actions={onRetryIdentity || notifLevel ? <>{onRetryIdentity && <RetryRecipient onRetry={onRetryIdentity} retrying={retryingIdentity} />}
        {notifLevel && <DmNotifDropdown level={notifLevel} onSetLevel={onSetNotifLevel} />}</> : undefined}
    />
  )
}

const DM_NOTIF_OPTIONS = NOTIF_LEVELS.filter((option) => option.value !== "mentions")
const DM_LEGACY_MENTIONS_LEVEL: NotifLevel = NOTIF_LEVELS.find((option) => option.value === "mentions")!.display

function DmNotifDropdown({ level, onSetLevel }: { level: NotifLevel; onSetLevel?: (level: NotifLevel) => void }) {
  const hoverCapable = useHoverCapable()
  const muted = level === "Nothing"
  const legacyMentions = level === DM_LEGACY_MENTIONS_LEVEL
  const notifState = muted ? "muted" : legacyMentions ? "mentions" : "all"
  const tooltipLabel = muted
    ? m.community_channels_dm_notif_muted()
    : legacyMentions
      ? m.community_channels_dm_notif_replies()
      : m.community_channels_dm_notif_all()
  const triggerButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      data-notif-state={notifState}
      className={muted ? "text-destructive" : legacyMentions ? "text-foreground" : "text-muted-foreground hover:text-foreground"}
      aria-label={community_channels_dm_notifications_aria()}
    />
  )
  const triggerIcon = <NotifBellGlyph state={notifState} />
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
            {community_channels_dm_legacy_mentions_note()}
          </div>
        )}
        <DropdownMenuRadioGroup
          value={level}
          onValueChange={(next) => onSetLevel?.(next as NotifLevel)}
        >
          {DM_NOTIF_OPTIONS.map((option) => {
            const copy = getNotifLevelCopy(option.value)
            return (
              <DropdownMenuRadioItem key={option.value} value={option.display} closeOnClick>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-sm">{copy.label}</span>
                  <span className="text-xs text-muted-foreground">{copy.hint}</span>
                </span>
              </DropdownMenuRadioItem>
            )
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
