"use client"

import { EyeOff } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

const HIDDEN_BOT_TOOLTIP_COPY = "Hidden as human in this server. Only you see this."

export function HiddenBotBadge({
  userId,
  className,
}: {
  userId: string
  className?: string
}) {
  return (
    <TooltipProvider delay={150}>
      <Tooltip>
        <TooltipTrigger
          delay={80}
          render={
            <Badge
              variant="outline"
              data-testid={tid.hiddenBotBadge(userId)}
              className={cn(
                "h-4.5 shrink-0 gap-1 border-border/70 bg-muted/60 px-1.5 py-0 text-xs font-medium leading-none text-muted-foreground [&>svg]:size-2.5!",
                className,
              )}
            />
          }
        >
          <EyeOff aria-hidden="true" />
          <span>Hidden</span>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={6} className="text-xs">
          {HIDDEN_BOT_TOOLTIP_COPY}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
