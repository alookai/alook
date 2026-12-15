"use client"

import { ChevronDown, MessageSquareLock, MessagesSquare } from "@/components/icons/lucide"
import { cn } from "@/lib/utils"
import type { EntityKind } from "@/lib/community/models/navigation"
import { EntityIcon } from "../../entity-icon"

export const CHANNEL_CATEGORY_HEADER_CLASS =
  "group flex w-full touch-manipulation items-center gap-1 rounded px-1 py-1 text-xs font-semibold text-muted-foreground/80 select-none hover:text-foreground"

export const ChannelCategoryIcon = ({ isPrivate, privateLabel }: { isPrivate?: boolean; privateLabel?: string }) =>
  isPrivate
    ? <MessageSquareLock className="pointer-events-none size-3 shrink-0" aria-label={privateLabel} aria-hidden={privateLabel ? undefined : "true"} />
    : <MessagesSquare className="pointer-events-none size-3 shrink-0" aria-hidden="true" />

export const ChannelCategoryChevron = ({ open }: { open: boolean }) => (
  <ChevronDown className={cn("pointer-events-none size-3 shrink-0 transition-transform duration-180 ease-out motion-reduce:transition-none", !open && "-rotate-90")} aria-hidden="true" />
)

export const ChannelRowIcon = ({ kind, className }: { kind?: EntityKind; className?: string }) => (
  <span className={cn("pointer-events-none grid size-5 shrink-0 place-items-center opacity-70", className)}>
    <EntityIcon kind={kind} className="size-4" />
  </span>
)
