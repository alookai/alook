"use client"

import { memo } from "react"
import type { WorkQueuedPrompt } from "@alook/shared"
import { ListOrdered, Paperclip } from "lucide-react"
import { X } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"

export const WorkQueuedPromptsStrip = memo(function WorkQueuedPromptsStrip({
  prompts,
  removingIds,
  onRemove,
}: {
  prompts: readonly WorkQueuedPrompt[]
  removingIds?: ReadonlySet<string>
  onRemove: (queueId: string) => void
}) {
  if (prompts.length === 0) return null

  return (
    <div
      data-testid="work-queued-prompts"
      className="pointer-events-auto mb-1.5 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end)"
    >
      <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border/70 bg-card px-2.5 py-1.5 shadow-(--e1)">
        <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <ListOrdered className="size-3.5 shrink-0" aria-hidden="true" />
          <span>Queued ({prompts.length})</span>
        </div>
        <div className="flex min-w-0 flex-col gap-0.5">
          {prompts.map((item, idx) => {
            const attachmentCount = item.attachments?.length ?? 0
            const label = item.content.trim()
              || (attachmentCount === 1 ? "1 attachment" : `${attachmentCount} attachments`)
            return (
              <div
                key={item.id}
                data-testid={`work-queued-prompt-${item.id}`}
                className="flex min-h-9 min-w-0 items-center gap-2 rounded-md px-1 text-xs text-foreground/90 sm:min-h-7"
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
                  className="-mr-1.5 size-9 shrink-0 text-muted-foreground hover:text-foreground sm:-mr-1 sm:size-5"
                >
                  <X className="size-3" />
                </IconButton>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
})
