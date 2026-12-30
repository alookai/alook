"use client"

import { community_channels_dm_mention_always_send_here } from "#paraglide/messages/community_channels_dm_mention_always_send_here"
import { community_channels_dm_mention_creating } from "#paraglide/messages/community_channels_dm_mention_creating"
import { community_channels_dm_mention_group_desc } from "#paraglide/messages/community_channels_dm_mention_group_desc"
import { community_channels_dm_mention_group_title } from "#paraglide/messages/community_channels_dm_mention_group_title"
import { community_channels_dm_mention_send_here } from "#paraglide/messages/community_channels_dm_mention_send_here"
import { community_channels_dm_mention_start_group } from "#paraglide/messages/community_channels_dm_mention_start_group"
import { LoaderCircle } from "@/components/icons/lucide"
import { AvatarGroup, AvatarGroupCount } from "@/components/ui/avatar"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { tid } from "@/lib/community/testids"
import { Avatar } from "../../community-avatar"
import { formatProposedGroupNames, type DmMentionGroupParticipant } from "./dm-mention-group"

const MAX_VISIBLE_AVATARS = 5

export function DmMentionGroupDialog({
  open,
  members,
  pending = false,
  error = null,
  onOpenChange,
  onAccept,
  onDismiss,
  onMute,
}: {
  open: boolean
  members: readonly DmMentionGroupParticipant[]
  pending?: boolean
  error?: string | null
  onOpenChange: (open: boolean) => void
  onAccept: () => void
  onDismiss: () => void
  onMute: () => void
}) {
  const visibleMembers = members.slice(0, MAX_VISIBLE_AVATARS)
  const overflowCount = Math.max(0, members.length - MAX_VISIBLE_AVATARS)

  return (
    <Dialog open={open} onOpenChange={(next) => { if (next || !pending) onOpenChange(next) }}>
      <DialogContent data-testid={tid.dmMentionGroupDialog} showCloseButton={!pending} className="gap-4 sm:max-w-sm">
        <div className="flex flex-col items-center pt-2 text-center">
          <AvatarGroup
            data-slot="dm-mention-group-avatars"
            aria-hidden="true"
            className="mb-3.5 items-center justify-center -space-x-2.5 *:data-[slot=avatar]:ring-popover"
          >
            {visibleMembers.map((member) => (
              <Avatar key={member.userId} label={member.avatar} seed={member.userId} size={44} />
            ))}
            {overflowCount > 0 && (
              <AvatarGroupCount className="size-11 bg-secondary text-xs font-semibold tabular-nums text-secondary-foreground ring-popover">
                +{overflowCount}
              </AvatarGroupCount>
            )}
          </AvatarGroup>

          <DialogHeader className="items-center gap-1.5 text-center">
            <DialogTitle className="font-heading text-lg font-bold leading-snug tracking-tight text-foreground text-balance">
              {community_channels_dm_mention_group_title()}
            </DialogTitle>
            <DialogDescription className="max-w-[30ch] text-sm leading-relaxed text-muted-foreground text-balance">
              {community_channels_dm_mention_group_desc({ names: formatProposedGroupNames(members) })}
            </DialogDescription>
          </DialogHeader>

          {error && (
            <p role="alert" className="mt-3 max-w-[32ch] rounded-xl bg-destructive/10 px-3 py-1.5 text-xs leading-snug text-destructive">
              {error}
            </p>
          )}
        </div>

        <div className="flex flex-col items-center gap-2 pt-1">
          <div className="grid w-full grid-cols-2 gap-2">
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={pending}
              data-testid={tid.dmMentionGroupDismiss}
              onClick={onDismiss}
              className="h-11 w-full border-foreground/15 bg-background/95 hover:bg-card dark:border-foreground/20 dark:bg-foreground/10 dark:hover:bg-foreground/15 sm:h-10"
            >
              {community_channels_dm_mention_send_here()}
            </Button>
            <Button
              type="button"
              variant="default"
              size="lg"
              disabled={pending}
              aria-busy={pending || undefined}
              data-testid={tid.dmMentionGroupAccept}
              onClick={onAccept}
              className="h-11 w-full sm:h-10"
            >
              {pending ? (
                <>
                  <LoaderCircle aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
                  <span>{community_channels_dm_mention_creating()}</span>
                </>
              ) : (
                <span>{community_channels_dm_mention_start_group()}</span>
              )}
            </Button>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={pending}
            data-testid={tid.dmMentionGroupMute}
            onClick={onMute}
            className="h-8 rounded-full px-3 text-xs font-medium text-muted-foreground hover:text-foreground sm:h-7"
          >
            {community_channels_dm_mention_always_send_here()}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
