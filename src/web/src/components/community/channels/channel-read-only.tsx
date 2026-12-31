"use client"

import { community_members_perm_read_only } from "#paraglide/messages/community_members_perm_read_only"
import { community_channels_read_only_manage_aria } from "#paraglide/messages/community_channels_read_only_manage_aria"
import { community_channels_read_only_notice } from "#paraglide/messages/community_channels_read_only_notice"
import {
  community_channels_readonly_leave_private_desc,
} from "#paraglide/messages/community_channels_readonly_leave_private_desc"
import { ChevronRight, PencilOff } from "@/components/icons/lucide"
import { Card, CardContent } from "@/components/ui/card"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

export function getPrivateChannelLeaveDescription(): string {
  return community_channels_readonly_leave_private_desc()
}

export function ChannelReadOnlyBanner() {
  return (
    <div data-testid={tid.channelReadOnlyBanner} className="px-4 pb-4 pt-2">
      <Card size="sm" className="bg-muted/35">
        <CardContent className="flex items-center gap-2 text-xs text-muted-foreground">
          <PencilOff className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{community_channels_read_only_notice()}</span>
        </CardContent>
      </Card>
    </div>
  )
}

export function ChannelReadOnlyWriterNotice({
  canManagePosters = false,
  onManagePosters,
  inline = false,
}: {
  canManagePosters?: boolean
  onManagePosters?: () => void
  inline?: boolean
}) {
  const canJumpToManage = Boolean(canManagePosters && onManagePosters)

  return (
    <div
      data-testid={tid.channelReadOnlyWriterNotice}
      className={cn(
        "flex items-center justify-end",
        inline
          ? "h-full shrink-0"
          : "pl-(--community-composer-inline-start) pr-(--community-composer-inline-end) pt-1 pb-1.5",
      )}
    >
      {canJumpToManage ? (
        <button
          type="button"
          data-testid={tid.channelReadOnlyManagePosters}
          onClick={onManagePosters}
          aria-label={community_channels_read_only_manage_aria()}
          className={cn(
            "inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/80 px-2.5 text-xs font-medium leading-none text-foreground/90 transition-colors hover:border-border hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            inline
              ? "h-full bg-popover shadow-(--e2)"
              : "bg-muted/45 py-1",
          )}
        >
          <PencilOff className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span>{community_members_perm_read_only()}</span>
          <ChevronRight className="size-3 shrink-0 opacity-60" aria-hidden="true" />
        </button>
      ) : (
        <span
          className={cn(
            "inline-flex items-center gap-1 text-xs leading-none text-muted-foreground",
            inline ? "h-full rounded-full bg-background px-2.5" : "px-1 py-1",
          )}
        >
          <PencilOff className="size-3 shrink-0" aria-hidden="true" />
          <span>{community_members_perm_read_only()}</span>
        </span>
      )}
    </div>
  )
}
