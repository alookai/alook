"use client"

import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import {
  errors_view_recovery_check_connection,
} from "#paraglide/messages/errors_view_recovery_check_connection"
import {
  errors_view_recovery_display_failed,
} from "#paraglide/messages/errors_view_recovery_display_failed"
import {
  errors_view_recovery_load_failed,
} from "#paraglide/messages/errors_view_recovery_load_failed"
import {
  errors_view_recovery_try_opening_again,
} from "#paraglide/messages/errors_view_recovery_try_opening_again"
import { AlertCircle } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"

export function ViewRecovery({ compact, chunk, retry }: { compact?: boolean; chunk?: boolean; retry: () => void }) {
  const Element = compact ? "div" : "main"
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
          {chunk ? errors_view_recovery_load_failed() : errors_view_recovery_display_failed()}
        </p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {chunk
            ? errors_view_recovery_check_connection()
            : errors_view_recovery_try_opening_again()}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button variant="outline" size={compact ? "sm" : "lg"} onClick={retry}>
          {common_action_try_again()}
        </Button>
      </div>
    </Element>
  )
}
