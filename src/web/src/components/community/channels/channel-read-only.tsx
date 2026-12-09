"use client"

import { Lock } from "@/components/icons/lucide"
import { Card, CardContent } from "@/components/ui/card"
import { tid } from "@/lib/community/testids"

export const PRIVATE_CHANNEL_LEAVE_DESCRIPTION =
  "You'll lose access until you're added back. Any of your bots here will also be removed unless you allow unattended bots in Bot privacy."

export function ChannelReadOnlyBadge() {
  return (
    <span
      data-slot="channel-header-read-only"
      data-testid={tid.channelReadOnlyBadge}
      aria-label="Read-only channel"
      className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-xs font-medium leading-none text-muted-foreground"
    >
      <Lock className="size-3 shrink-0" aria-hidden="true" />
      <span className="hidden sm:inline">Read-only</span>
    </span>
  )
}

export function ChannelReadOnlyBanner() {
  return (
    <div data-testid={tid.channelReadOnlyBanner} className="px-4 pb-4 pt-2">
      <Card size="sm" className="bg-muted/35">
        <CardContent className="flex items-center gap-2 text-xs text-muted-foreground">
          <Lock className="size-3.5 shrink-0" aria-hidden="true" />
          <span>This channel is read-only. Only admins and the server owner can post.</span>
        </CardContent>
      </Card>
    </div>
  )
}
