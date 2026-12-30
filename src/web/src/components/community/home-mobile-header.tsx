"use client"

import { common_action_back } from "#paraglide/messages/common_action_back"
import { ChevronLeft } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"

export function HomeMobileHeader({
  title,
  onBack,
  reserveBackSlot = false,
  titleTestId,
}: {
  title: string
  onBack?: () => void
  reserveBackSlot?: boolean
  titleTestId?: string
}) {
  if (!onBack && !reserveBackSlot) return null
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border/40 px-4 sm:hidden">
      {onBack ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={onBack}
          className="shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={common_action_back()}
        >
          <ChevronLeft className="size-5" />
        </Button>
      ) : (
        <Skeleton data-slot="loading-back-placeholder" aria-hidden className="size-7 shrink-0 rounded-md" />
      )}
      <span data-testid={titleTestId} className="truncate text-base font-semibold">
        {title}
      </span>
    </header>
  )
}
