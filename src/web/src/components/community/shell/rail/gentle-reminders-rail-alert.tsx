"use client"

import { useState } from "react"
import { community_shell_rail_usage_low_badge } from "#paraglide/messages/community_shell_rail_usage_low_badge"
import {
  community_shell_rail_usage_low_many,
} from "#paraglide/messages/community_shell_rail_usage_low_many"
import {
  community_shell_rail_usage_low_one,
} from "#paraglide/messages/community_shell_rail_usage_low_one"
import { community_shell_rail_usage_low_title } from "#paraglide/messages/community_shell_rail_usage_low_title"
import { community_shell_rail_usage_low_view } from "#paraglide/messages/community_shell_rail_usage_low_view"
import { tools_shell_dismiss } from "#paraglide/messages/tools_shell_dismiss"
import { errors_lazy_target_usage_summary } from "#paraglide/messages/errors_lazy_target_usage_summary"
import { ArrowRight, Gauge, Monitor } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { useRailGentleReminders } from "@/lib/community/rail/gentle-reminders"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { tid } from "@/lib/community/testids"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"

const LazyMachineQuotaCard = createPreloadableLazy(
  () => import("../shell-overlays-bundle").then((m) => m.MachineQuotaCard),
  undefined,
  { stage: "usage summary", displayLabel: errors_lazy_target_usage_summary },
).Component

export function GentleRemindersRailAlert({
  onNavigate,
  onPopoverOpen,
}: {
  onNavigate?: (href: string) => void
  onPopoverOpen?: () => void
}) {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const registry = useOptionalCommunityDbRegistry()
  const enabled = !isPreview && hydratedClient && Boolean(registry)
  const isMobile = useIsMobile()
  const { reminders, dismiss } = useRailGentleReminders(enabled)
  const [open, setOpen] = useState(false)
  const [hadReminders, setHadReminders] = useState(false)

  const hasReminders = enabled && reminders.length > 0
  if (hasReminders !== hadReminders) {
    setHadReminders(hasReminders)
    if (!hasReminders && open) setOpen(false)
  }

  if (!hasReminders) return null

  const first = reminders[0]!
  const label = reminders.length === 1
    ? community_shell_rail_usage_low_one({
        agent: first.title,
        percent: first.remainingPercent,
      })
    : community_shell_rail_usage_low_many({ count: reminders.length })

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (next) onPopoverOpen?.()
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange} modal={false}>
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
        data-testid={tid.serverRailGentleRemindersPopover}
        data-slot="community-server-rail-gentle-reminders-popover"
        className="flex max-h-[min(34rem,calc(var(--app-overlay-safe-height)-2rem))] w-[calc(100vw-1.5rem)] max-w-96 flex-col overflow-hidden p-0 sm:w-96"
      >
        <div className="flex items-baseline justify-between gap-2 px-4 pt-3.5 pb-1">
          <h2 className="truncate text-sm font-medium text-foreground">
            {community_shell_rail_usage_low_title()}
          </h2>
          <span className="shrink-0 text-xs text-muted-foreground">
            {community_shell_rail_usage_low_badge()}
          </span>
        </div>

        <ScrollArea
          className="flex min-h-0 flex-1 flex-col"
          viewportClassName="min-h-0 flex-1 overflow-x-hidden overflow-y-auto scroll-fade-y scroll-fade-4"
          contentClassName="flex flex-col gap-3 px-4 py-2.5"
        >
          {reminders.map((item) => (
            <div
              key={item.id}
              data-testid={tid.serverRailGentleReminderRow(item.id)}
              className="flex min-w-0 flex-col gap-1.5"
            >
              <div className="flex items-center justify-between gap-2 px-0.5 text-xs">
                <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                  <Monitor className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{item.machineName}</span>
                </span>
                <button
                  type="button"
                  data-testid={tid.serverRailGentleReminderDismiss(item.id)}
                  onClick={() => {
                    if (reminders.length <= 1) setOpen(false)
                    dismiss(item)
                  }}
                  className="-my-2 inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-xs font-medium text-muted-foreground transition-opacity duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:my-0 sm:min-h-6 sm:px-1.5"
                >
                  {tools_shell_dismiss()}
                </button>
              </div>
              <LazyMachineQuotaCard
                loadControl={{
                  active: open,
                  fallback: <Skeleton className="h-24 w-full rounded-xl" />,
                }}
                entry={item.quotaEntry}
                headlineLimitOverride={item.triggeringLimit}
                hideHistory
              />
            </div>
          ))}
        </ScrollArea>

        <div className="px-3 pt-1 pb-3">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid={tid.serverRailGentleRemindersAction}
            onClick={() => {
              setOpen(false)
              onNavigate?.("/c/me/bots")
            }}
            className="w-full justify-between"
          >
            <span>{community_shell_rail_usage_low_view()}</span>
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
