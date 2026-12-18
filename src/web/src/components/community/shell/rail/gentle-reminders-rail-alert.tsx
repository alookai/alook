"use client"

import { useCallback, useState } from "react"
import { ArrowRight, Gauge } from "@/components/icons/lucide"
import { MachineQuotaCard } from "@/components/community/bots/bot-quota-summary"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useInboxOutsideDismiss } from "@/hooks/community/use-inbox-outside-dismiss"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { useRailGentleReminders, type RailGentleReminder } from "@/lib/community/rail/gentle-reminders"
import { tid } from "@/lib/community/testids"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"

const OUTSIDE_DISMISS_EXEMPT = `[data-testid="${tid.serverRailGentleRemindersPopover}"], [data-testid="${tid.serverRailGentleReminders}"]`
const NOOP_SELECT_DAY = () => {}

function isOutsideDismissExempt(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  return !el || Boolean(el.closest(OUTSIDE_DISMISS_EXEMPT))
}

function GentleRemindersRailAlertView({
  reminders,
  onDismiss,
  onNavigate,
}: {
  reminders: readonly RailGentleReminder[]
  onDismiss: (reminder: RailGentleReminder) => void
  onNavigate?: (href: string) => void
}) {
  const isMobile = useIsMobile()
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  useInboxOutsideDismiss(open && isMobile && reminders.length > 0, close, isOutsideDismissExempt)

  if (reminders.length === 0) return null

  const first = reminders[0]!
  const label = reminders.length === 1
    ? `Low quota · ${first.title} (${first.remainingPercent}% left)`
    : `Low quota · ${reminders.length} CLIs under 5%`

  return (
    <Popover open={open} onOpenChange={setOpen} modal={false}>
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={(
            <div className="relative flex w-full justify-center">
              <PopoverTrigger
                render={(
                  <button
                    type="button"
                    data-testid={tid.serverRailGentleReminders}
                    data-slot="community-server-rail-gentle-reminders"
                    data-open={open ? "true" : undefined}
                    aria-label={label}
                    className="relative grid size-11 shrink-0 place-items-center rounded-lg border-0 bg-transparent p-0 text-muted-foreground transition-transform duration-150 hover:bg-sidebar-accent/70 hover:text-foreground active:scale-95 data-[open=true]:bg-sidebar-accent/70 data-[open=true]:text-foreground motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-10"
                  >
                    <span className="relative inline-flex items-center justify-center">
                      <Gauge className="size-5 shrink-0" aria-hidden="true" />
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute -top-0.5 -right-2 size-2 rounded-full bg-destructive"
                      />
                    </span>
                  </button>
                )}
              />
            </div>
          )}
        />
        <TooltipContent side="right" sideOffset={8}>{label}</TooltipContent>
      </Tooltip>

      <PopoverContent
        side={isMobile ? "top" : "right"}
        align={isMobile ? "start" : "end"}
        alignOffset={isMobile ? 6 : undefined}
        sideOffset={10}
        initialFocus={(openType) => openType === "keyboard"}
        finalFocus={false}
        data-testid={tid.serverRailGentleRemindersPopover}
        data-slot="community-server-rail-gentle-reminders-popover"
        className="flex max-h-[min(34rem,calc(var(--app-overlay-safe-height)-2rem))] w-[calc(100vw-1.5rem)] max-w-96 flex-col overflow-hidden p-0 sm:w-96"
      >
        <div className="flex items-baseline justify-between gap-2 border-b border-border/60 px-4 py-3">
          <h2 className="truncate text-sm font-medium text-foreground">Low CLI quota</h2>
          <span className="shrink-0 text-xs text-muted-foreground">Under 5% left</span>
        </div>

        <ScrollArea
          className="flex min-h-0 flex-1 flex-col"
          viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
          contentClassName="flex flex-col gap-3 p-4"
        >
          {reminders.map((item) => (
            <div
              key={item.id}
              data-testid={tid.serverRailGentleReminderRow(item.id)}
              className="flex min-w-0 flex-col gap-1.5"
            >
              <div className="flex items-center justify-between gap-2 px-0.5 text-xs text-muted-foreground">
                <span className="truncate font-medium">{item.machineName}</span>
                <button
                  type="button"
                  data-testid={tid.serverRailGentleReminderDismiss(item.id)}
                  onClick={() => {
                    if (reminders.length <= 1) close()
                    onDismiss(item)
                  }}
                  className="-my-2 inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-xs font-medium text-muted-foreground transition-opacity duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:my-0 sm:min-h-6 sm:px-1.5"
                >
                  Dismiss
                </button>
              </div>
              <MachineQuotaCard
                entry={item.quotaEntry}
                selectedDay={null}
                onSelectDay={NOOP_SELECT_DAY}
                hideHistory
              />
            </div>
          ))}
        </ScrollArea>

        <div className="border-t border-border/60 p-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid={tid.serverRailGentleRemindersAction}
            onClick={() => {
              close()
              onNavigate?.(first.actionHref)
            }}
            className="w-full justify-between"
          >
            <span>{first.actionLabel}</span>
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function GentleRemindersRailAlert({
  onNavigate,
}: {
  onNavigate?: (href: string) => void
}) {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const registry = useOptionalCommunityDbRegistry()
  const enabled = !isPreview && hydratedClient && Boolean(registry)
  const { reminders, dismiss } = useRailGentleReminders(enabled)

  if (!enabled || reminders.length === 0) return null
  return <GentleRemindersRailAlertView reminders={reminders} onDismiss={dismiss} onNavigate={onNavigate} />
}
