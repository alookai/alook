"use client"

import { errors_lazy_target_feedback } from "#paraglide/messages/errors_lazy_target_feedback"
import { useCallback, useContext, useState } from "react"
import { QueryClientContext } from "@tanstack/react-query"
import * as m from "#paraglide/messages"
import type { UserFeedbackReply } from "@alook/shared"
import { PenLine } from "@/components/icons/lucide"
import { Popover, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { trackFeedbackOpened, useLatestUserFeedbackReply } from "@/hooks/community/use-zen-feedback"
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

export type FeedbackRailTriggerViewProps = {
  initialOpen?: boolean
  latestReply?: UserFeedbackReply | null
  onMarkReplyRead?: (id: string) => void
  onDismissReply?: (id: string) => void
}

export function FeedbackRailTriggerView({
  initialOpen = false,
  latestReply = null,
  onMarkReplyRead,
  onDismissReply,
}: FeedbackRailTriggerViewProps) {
  const isMobile = useIsMobile()
  const [open, setOpen] = useState(initialOpen)
  const [draft, setDraft] = useState("")
  const [sent, setSent] = useState(false)
  const [dismissedReplyId, setDismissedReplyId] = useState<string | null>(null)
  const [localReadReplyId, setLocalReadReplyId] = useState<string | null>(null)

  const visibleReply = latestReply && latestReply.id !== dismissedReplyId ? latestReply : null
  const hasUnreadReply = Boolean(visibleReply?.unread && visibleReply.id !== localReadReplyId)

  const preload = useCallback(() => {
    void LazyFeedbackPopover.preload().catch(() => undefined)
  }, [])

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen && !open) {
      preload()
      try { trackFeedbackOpened() } catch {}
      if (visibleReply?.unread && visibleReply.id !== localReadReplyId) {
        if (onMarkReplyRead) onMarkReplyRead(visibleReply.id)
        else setLocalReadReplyId(visibleReply.id)
      }
    }
    setOpen(nextOpen)
    if (!nextOpen) setSent(false)
  }, [localReadReplyId, onMarkReplyRead, open, preload, visibleReply])

  const handleClose = useCallback(() => {
    setOpen(false)
    setSent(false)
  }, [])

  const handleDismissReply = useCallback(() => {
    if (!visibleReply) return
    if (onDismissReply) onDismissReply(visibleReply.id)
    else setDismissedReplyId(visibleReply.id)
  }, [onDismissReply, visibleReply])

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

  const triggerLabel = hasUnreadReply
    ? m.community_shell_feedback_trigger_reply()
    : m.community_shell_feedback_trigger()

  return (
    <Popover open={open} onOpenChange={handleOpenChange} modal={false}>
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={(
            <div className="group relative flex w-full justify-center">
              <RailIndicator active={open} unread={hasUnreadReply} />
              <div className="relative size-10 shrink-0">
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
                          : hasUnreadReply
                            ? [
                              "rounded-full border border-primary/35 bg-primary/5 text-foreground",
                              "hover:rounded-2xl hover:border-foreground/30 hover:bg-accent",
                            ]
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
                {hasUnreadReply && !open && (
                  <span
                    aria-hidden="true"
                    data-slot="feedback-unread-dot"
                    className="pointer-events-none absolute top-0.5 right-0.5 z-2 h-2.5 w-2.5 rounded-full bg-primary ring-2 ring-(--app-frame)"
                  />
                )}
              </div>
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
          latestReply={visibleReply}
          onDismissReply={handleDismissReply}
          onDraftChange={setDraft}
          onSent={() => setSent(true)}
          onSendError={handleSendError}
          onAutoClose={handleClose}
        />
      )}
    </Popover>
  )
}

function FeedbackRailTriggerLive() {
  const { latestReply, markRead, dismiss } = useLatestUserFeedbackReply()
  return (
    <FeedbackRailTriggerView
      latestReply={latestReply}
      onMarkReplyRead={markRead}
      onDismissReply={dismiss}
    />
  )
}

export function FeedbackRailTrigger() {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const queryClient = useContext(QueryClientContext)
  if (isPreview || !hydratedClient) return null
  if (!queryClient) return <FeedbackRailTriggerView />
  return <FeedbackRailTriggerLive />
}
