"use client"

import { AlertCircle } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { useHasDocumentUpdate } from "@/hooks/use-auto-reload-blocker"
import { reloadForLatestDocument } from "./business-schema-lifecycle"
import { reportClientError } from "./client-errors"

export function ViewRecovery({ compact, chunk, retry }: { compact?: boolean; chunk?: boolean; retry: () => void }) {
  const Element = compact ? "div" : "main"
  const hasDocumentUpdate = useHasDocumentUpdate()
  const updateAvailable = Boolean(chunk) && hasDocumentUpdate
  return (
    <Element
      data-slot="community-chunk-load-error"
      className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-4 p-4 text-center"
    >
      <div role="alert" className="flex w-full max-w-sm flex-col items-center gap-2">
        <div
          data-slot="empty-state-icon"
          className="mb-1 grid size-12 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground"
        >
          <AlertCircle className="size-6" aria-hidden />
        </div>
        <p className="text-sm leading-snug font-medium">
          {updateAvailable ? "A newer version is available" : chunk ? "Couldn't load this view" : "Couldn't display this view"}
        </p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {updateAvailable
            ? "Reload to get the latest version."
            : chunk ? "A newer version may be available, or your connection was interrupted." : "Try opening this view again."}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {!updateAvailable && (
          <Button variant="outline" size={compact ? "sm" : "lg"} onClick={retry}>
            Try again
          </Button>
        )}
        <Button
          size={compact ? "sm" : "lg"}
          onClick={() => {
            reportClientError(new Error("View recovery reload"), {
              kind: chunk ? "chunk_load" : "react_boundary",
              boundary: "view_recovery",
              code: "reload",
              force: true,
            })
            void reloadForLatestDocument()
          }}
        >
          Reload
        </Button>
      </div>
    </Element>
  )
}
