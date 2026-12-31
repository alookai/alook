"use client"

import * as m from "#paraglide/messages"
import { Badge } from "@/components/ui/badge"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

export function TypingIndicator({
  names,
  className,
}: {
  names: string[]
  className?: string
}) {
  if (names.length === 0) return null
  const label = names.length === 1
    ? m.community_messages_typing_single({ name: names[0]! })
    : names.length <= 3
      ? m.community_messages_typing_list({
        names: names.slice(0, -1).join(", "),
        last: names[names.length - 1]!,
      })
      : m.community_messages_typing_many({ count: String(names.length) })
  return (
    <Badge
      variant="ghost"
      data-testid={tid.typingIndicator}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={cn(
        "pointer-events-none h-8 border-border bg-background min-w-0 max-w-full gap-2 text-muted-foreground",
        className,
      )}
    >
      <span className="flex shrink-0 gap-1">
        <span className="size-1.5 rounded-full bg-muted-foreground motion-safe:animate-[typing-dot_1.4s_ease-in-out_infinite]" />
        <span className="size-1.5 rounded-full bg-muted-foreground motion-safe:animate-[typing-dot_1.4s_ease-in-out_160ms_infinite]" />
        <span className="size-1.5 rounded-full bg-muted-foreground motion-safe:animate-[typing-dot_1.4s_ease-in-out_320ms_infinite]" />
      </span>
      <span className="min-w-0 truncate">{label}</span>
    </Badge>
  )
}
