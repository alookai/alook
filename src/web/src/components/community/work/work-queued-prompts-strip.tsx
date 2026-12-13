"use client"

import { memo } from "react"
import type { WorkQueuedPrompt } from "@alook/shared"
import { Paperclip } from "lucide-react"
import { X } from "@/components/icons/lucide"
import { Card, CardContent } from "@/components/ui/card"
import { IconButton } from "@/components/ui/icon-button"
import { cn } from "@/lib/utils"

export const WorkQueuedPromptsList = memo(function WorkQueuedPromptsList({
  prompts,
  removingIds,
  animateEnter = true,
  onRemove,
}: {
  prompts: readonly WorkQueuedPrompt[]
  removingIds?: ReadonlySet<string>
  animateEnter?: boolean
  onRemove: (queueId: string) => void
}) {
  if (prompts.length === 0) return null

  return (
    <Card
      size="sm"
      data-testid="work-queued-prompts"
      className={cn(
        "gap-1 border border-border/75 bg-card py-1.5 ring-0 shadow-(--e1)",
        animateEnter && "alook-work-tray-unfold",
      )}
    >
      <CardContent className="flex min-w-0 flex-col gap-0.5 px-3">
        {prompts.map((item, idx) => {
          const attachmentCount = item.attachments?.length ?? 0
          const label = item.content.trim()
            || (attachmentCount === 1 ? "1 attachment" : `${attachmentCount} attachments`)
          return (
            <div
              key={item.id}
              data-testid={`work-queued-prompt-${item.id}`}
              className="flex min-h-11 min-w-0 items-center gap-2 rounded-md text-xs text-foreground/90 sm:min-h-7"
            >
              <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground/75">
                {idx + 1}.
              </span>
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {attachmentCount > 0 && item.content.trim().length > 0 && (
                <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-xs tabular-nums text-muted-foreground">
                  <Paperclip className="size-3" aria-hidden="true" />
                  <span>{attachmentCount}</span>
                </span>
              )}
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                tooltip="Remove queued prompt"
                disabled={Boolean(removingIds?.has(item.id))}
                data-testid={`work-queued-remove-${item.id}`}
                onClick={() => onRemove(item.id)}
                className="-mr-2 size-11 shrink-0 text-muted-foreground hover:text-foreground sm:-mr-1 sm:size-5"
              >
                <X className="size-3" />
              </IconButton>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
})
