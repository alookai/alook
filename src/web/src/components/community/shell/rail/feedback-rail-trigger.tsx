"use client"

import { errors_lazy_target_feedback } from "#paraglide/messages/errors_lazy_target_feedback"
import { useCallback, useState } from "react"
import * as m from "#paraglide/messages"
import { PenLine } from "@/components/icons/lucide"
import { Popover, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { tid } from "@/lib/community/testids"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"
import { RailIndicator } from "./rail-indicator"

const LazyFeedbackPopover = createPreloadableLazy(
  () => import("./feedback-rail-popover-body").then((mod) => mod.FeedbackRailPopover),
  () => null,
  { stage: "feedback", displayLabel: errors_lazy_target_feedback },
)

export function FeedbackRailTriggerView({ initialOpen = false }: { initialOpen?: boolean }) {
  const isMobile = useIsMobile()
  const [open, setOpen] = useState(initialOpen)
  const [draft, setDraft] = useState("")
  const [sent, setSent] = useState(false)

  const preload = useCallback(() => {
    void LazyFeedbackPopover.preload().catch(() => undefined)
  }, [])

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen && !open) {
      preload()
      void import("@/hooks/community/use-zen-feedback")
        .then(({ trackFeedbackOpened }) => { trackFeedbackOpened() })
        .catch(() => {})
    }
    setOpen(nextOpen)
    if (!nextOpen) setSent(false)
  }, [open, preload])

  const handleClose = useCallback(() => {
    setOpen(false)
    setSent(false)
  }, [])

  const handleSendError = useCallback((saved: string) => {
    setSent(false)
    setDraft((current) => (current.trim() ? current : saved))
  }, [])

  const handleLoadFailure = useCallback(() => {
    handleClose()
    void import("sonner")
      .then(({ toast }) => { toast.error(m.community_shell_feedback_error_load()) })
      .catch(() => {})
  }, [handleClose])

  const triggerLabel = m.community_shell_feedback_trigger()

  return (
    <Popover open={open} onOpenChange={handleOpenChange} modal={false}>
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={(
            <div className="group relative flex w-full justify-center">
              <RailIndicator active={open} />
              <PopoverTrigger
                render={(
                  <button
                    type="button"
                    data-testid={tid.serverRailFeedback}
                    data-slot="community-server-rail-feedback"
                    data-open={open ? "true" : undefined}
                    aria-label={triggerLabel}
                    onPointerEnter={preload}
                    onPointerDown={preload}
                    onFocus={preload}
                    className={cn(
                      "grid size-10 shrink-0 place-items-center transition duration-150 motion-reduce:transition-none",
                      "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:scale-95",
                      open
                        ? "rounded-2xl border border-border bg-accent text-foreground"
                        : [
                          "rounded-full border border-dashed border-foreground/15 text-muted-foreground",
                          "hover:rounded-2xl hover:border-foreground/30 hover:bg-accent hover:text-foreground",
                        ],
                    )}
                  >
                    <PenLine className="size-5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  </button>
                )}
              />
            </div>
          )}
        />
        <TooltipContent side="right" sideOffset={8}>{triggerLabel}</TooltipContent>
      </Tooltip>

      {open && (
        <LazyFeedbackPopover.Component
          loadControl={{ dismiss: handleClose, onFailure: handleLoadFailure }}
          isMobile={isMobile}
          draft={draft}
          sent={sent}
          onDraftChange={setDraft}
          onSent={() => setSent(true)}
          onSendError={handleSendError}
          onAutoClose={handleClose}
        />
      )}
    </Popover>
  )
}

export function FeedbackRailTrigger() {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  if (isPreview || !hydratedClient) return null
  return <FeedbackRailTriggerView />
}
