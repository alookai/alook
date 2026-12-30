"use client"

import { useState, type MouseEvent } from "react"
import { community_members_hidden_badge } from "#paraglide/messages/community_members_hidden_badge"
import { EyeOff } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

export type HiddenBotScope = "server" | "group"

const HIDDEN_BOT_TOOLTIP_COPY: Record<HiddenBotScope, string> = {
  server: "Shown as a normal member here. Only you can see it's a bot.",
  group: "Shown as a normal member to people who aren't your friends. Only you can see it's a bot.",
}

type BadgeOpenMode = "closed" | "hover" | "tap"

export function HiddenBotBadge({
  userId,
  scope = "server",
  className,
}: {
  userId: string
  scope?: HiddenBotScope
  className?: string
}) {
  const [openMode, setOpenMode] = useState<BadgeOpenMode>("closed")

  const handleClick = (event: MouseEvent<HTMLSpanElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setOpenMode((prev) => (prev === "tap" ? "closed" : "tap"))
  }

  return (
    <TooltipProvider delay={150}>
      <Tooltip
        open={openMode !== "closed"}
        onOpenChange={(nextOpen, eventDetails) => {
          if (nextOpen) {
            setOpenMode((prev) => (prev === "closed" ? "hover" : prev))
            return
          }
          if (eventDetails.reason === "trigger-hover" || eventDetails.reason === "trigger-focus") {
            setOpenMode((prev) => (prev === "hover" ? "closed" : prev))
            return
          }
          setOpenMode("closed")
        }}
      >
        <TooltipTrigger
          delay={80}
          closeOnClick={false}
          render={
            <Badge
              variant="outline"
              data-testid={tid.hiddenBotBadge(userId)}
              onClick={handleClick}
              className={cn(
                "relative h-4.5 shrink-0 cursor-pointer touch-manipulation gap-1 overflow-visible border-border/70 bg-muted/60 px-1.5 py-0 text-xs font-medium leading-none text-muted-foreground max-sm:after:absolute max-sm:after:-inset-x-1.5 max-sm:after:-inset-y-2.5 max-sm:after:content-[''] [&>svg]:size-2.5!",
                className,
              )}
            />
          }
        >
          <EyeOff aria-hidden="true" />
          <span>{community_members_hidden_badge()}</span>
        </TooltipTrigger>
        <TooltipContent data-touch-allowed="true" side="top" sideOffset={6} className="text-xs">
          {HIDDEN_BOT_TOOLTIP_COPY[scope]}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
