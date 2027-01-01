"use client"

import { community_messages_emoji_loading } from "#paraglide/messages/community_messages_emoji_loading"
import { errors_lazy_target_emoji } from "#paraglide/messages/errors_lazy_target_emoji"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { ReactNode, ReactElement } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { useCommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"

const EmojiPicker = createPreloadableLazy(
  () => import("./emoji-picker-interactive").then(m => m.default),
  () => <EmojiPickerSkeleton />,
  { stage: "emoji", displayLabel: errors_lazy_target_emoji },
).Component

export function EmojiPickerPopover(props: {
  children: ReactNode
  onPick: (emoji: string) => void
  side?: "top" | "bottom" | "left" | "right"
  align?: "start" | "center" | "end"
  open?: boolean
  onOpenChange?: (open: boolean) => void
  onOpenChangeComplete?: (open: boolean) => void
}) {
  const preview = useCommunityPreviewNavigation()
  const [uncontrolledOpen, setUncontrolledOpen] = useAtom(useCreateAtom(false))
  const open = props.open ?? uncontrolledOpen
  const setBoth = (value: boolean) => {
    if (props.open === undefined) setUncontrolledOpen(value)
    props.onOpenChange?.(value)
  }
  if (preview) return <>{props.children}</>
  return (
    <Popover open={open} onOpenChange={setBoth} onOpenChangeComplete={props.onOpenChangeComplete}>
      <PopoverTrigger render={props.children as ReactElement} />
      <PopoverContent side={props.side ?? "top"} align={props.align ?? "end"} className="w-auto border-none bg-transparent p-0 shadow-none">
        <EmojiPicker loadControl={{ active: open, dismiss: () => setBoth(false) }} onPick={(emoji) => { props.onPick(emoji); setBoth(false) }} />
      </PopoverContent>
    </Popover>
  )
}

function EmojiPickerSkeleton() {
  return (
    <div
      role="status"
      aria-label={community_messages_emoji_loading()}
      aria-busy="true"
      className="w-80 rounded-xl border border-border bg-popover p-3 shadow-(--e2)"
    >
      <span className="sr-only">{community_messages_emoji_loading()}</span>
      <div aria-hidden="true" className="space-y-3">
        <Skeleton className="h-9 w-full rounded-lg" />
        <div className="flex items-center justify-between gap-1.5 px-1">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="size-5 rounded-md" />
          ))}
        </div>
        <Skeleton className="h-3 w-20 rounded" />
        <div className="grid grid-cols-8 gap-2">
          {Array.from({ length: 32 }).map((_, i) => (
            <Skeleton key={i} className="size-7 rounded-md" />
          ))}
        </div>
      </div>
    </div>
  )
}
