"use client"

import type { ReactNode } from "react"
import * as m from "#paraglide/messages"
import { Activity, ArrowRight, Bot, Monitor } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { BotPrivacyPanelShell, type PrivacyBotOption } from "./bot-privacy-panel-shell"

function LocalTriggersInfoPopover() {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        render={<Button variant="ghost" size="sm" type="button" />}
        data-testid="local-triggers-info-trigger"
        className={cn(
          "max-sm:-ml-2 min-h-11 gap-1.5 px-2 text-xs text-muted-foreground",
          "hover:text-foreground sm:min-h-7 sm:h-7",
        )}
      >
        <Monitor aria-hidden="true" className="size-3.5 shrink-0" />
        {m.community_bots_local_triggers_info_local_only()}
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        data-testid="local-triggers-info-popover"
        className="flex w-[min(22rem,calc(var(--app-safe-width)-2rem))] flex-col gap-3 p-4"
      >
        <PopoverTitle className="text-sm font-semibold leading-tight">
          {m.community_bots_local_triggers_info_title()}
        </PopoverTitle>
        <div
          aria-label={m.community_bots_local_triggers_info_flow_label()}
          className="flex flex-wrap items-center justify-center gap-1.5 rounded-lg bg-muted/50 px-3 py-2.5"
        >
          <Badge variant="secondary" className="gap-1">
            <Monitor aria-hidden="true" className="size-3" />
            {m.community_bots_local_triggers_info_computer()}
          </Badge>
          <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <Badge variant="outline" className="gap-1 bg-background">
            <Activity aria-hidden="true" className="size-3" />
            {m.community_bots_local_triggers_heading()}
          </Badge>
          <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <Badge variant="secondary" className="gap-1">
            <Bot aria-hidden="true" className="size-3" />
            {m.community_bots_local_triggers_info_wake_bot()}
          </Badge>
        </div>
        <ul className="space-y-1.5 text-xs leading-relaxed text-muted-foreground">
          <li>{m.community_bots_local_triggers_info_bullet_1()}</li>
          <li>{m.community_bots_local_triggers_info_bullet_2()}</li>
        </ul>
      </PopoverContent>
    </Popover>
  )
}

export function BotLocalTriggersPanel({
  bots,
  selectedId,
  onSelect,
  emptyAction,
  embedded = false,
  children,
}: {
  bots: readonly PrivacyBotOption[]
  selectedId: string
  onSelect: (id: string) => void
  emptyAction?: ReactNode
  embedded?: boolean
  children: ReactNode
}) {
  return (
    <BotPrivacyPanelShell
      bots={bots}
      selectedId={selectedId}
      onSelect={onSelect}
      intro={m.community_bots_local_triggers_intro()}
      infoPopover={<LocalTriggersInfoPopover />}
      emptyDescription={m.community_bots_local_triggers_no_bots_desc()}
      emptyAction={emptyAction}
      headingId="local-triggers-heading"
      botLabelId="local-triggers-bot-label"
      selectTestId="local-triggers-bot-select"
      embedded={embedded}
    >
      {children}
    </BotPrivacyPanelShell>
  )
}

export function BotLocalTriggersWorkspace({
  action,
  reload,
  children,
}: {
  action: ReactNode
  reload?: ReactNode
  children: ReactNode
}) {
  return (
    <section
      className="flex min-w-0 w-full max-w-2xl flex-col gap-4"
      aria-labelledby="local-triggers-list-heading"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 id="local-triggers-list-heading" className="text-base font-medium">
            {m.community_bots_local_triggers_heading()}
          </h3>
          <p className="text-xs text-muted-foreground">
            {m.community_bots_local_triggers_subtitle()}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {action}
          {reload}
        </div>
      </div>
      {children}
    </section>
  )
}
