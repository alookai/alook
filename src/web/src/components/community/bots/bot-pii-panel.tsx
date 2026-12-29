"use client"

import type { ReactNode } from "react"
import { ArrowRight, Bot, MessageSquare, Shield } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { BotPrivacyPanelShell, type PrivacyBotOption } from "./bot-privacy-panel-shell"

function PiiLocalInfoPopover() {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        render={<Button variant="ghost" size="sm" type="button" />}
        className="max-sm:-ml-2 min-h-11 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground sm:min-h-7 sm:h-7"
      >
        <Shield aria-hidden="true" className="size-3.5 shrink-0" />
        Local only
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        className="flex w-[min(22rem,calc(var(--app-safe-width)-2rem))] flex-col gap-3 p-4"
      >
        <PopoverTitle className="text-sm font-semibold leading-tight">How local checks work</PopoverTitle>
        <div
          aria-label="Bot to local filters to Alook"
          className="flex flex-wrap items-center justify-center gap-1.5 rounded-lg bg-muted/50 px-3 py-2.5"
        >
          <Badge variant="secondary" className="gap-1">
            <Bot aria-hidden="true" className="size-3" />
            Bot
          </Badge>
          <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <Badge variant="outline" className="gap-1 bg-background">
            <Shield aria-hidden="true" className="size-3" />
            Local filters
          </Badge>
          <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <Badge variant="secondary" className="gap-1">
            <MessageSquare aria-hidden="true" className="size-3" />
            Alook
          </Badge>
        </div>
        <ul className="space-y-1.5 text-xs leading-relaxed text-muted-foreground">
          <li>Runs on your computer — Alook servers never see your rules.</li>
          <li>Checks outgoing messages, files, and images, and stops the send if a filter matches.</li>
        </ul>
      </PopoverContent>
    </Popover>
  )
}

export function BotPiiPanel({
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
      intro="Checks outgoing messages, files, and images on your computer and blocks anything that matches."
      infoPopover={<PiiLocalInfoPopover />}
      emptyDescription="Filters belong to a bot. Create one in My Bots, then manage its filters here."
      emptyAction={emptyAction}
      headingId="pii-heading"
      botLabelId="pii-bot-label"
      selectTestId="pii-bot-select"
      embedded={embedded}
    >
      {children}
    </BotPrivacyPanelShell>
  )
}

export function BotPiiWorkspace({ action, reload, children, playground }: {
  action: ReactNode
  reload?: ReactNode
  children: ReactNode
  playground: ReactNode
}) {
  return <div className="grid min-w-0 gap-8 @min-4xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
    <section className="flex min-w-0 flex-col gap-4" aria-labelledby="pii-filters-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 id="pii-filters-heading" className="text-base font-medium">Your filters</h3>
          <p className="text-xs text-muted-foreground">Checked top to bottom.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">{action}{reload}</div>
      </div>
      {children}
    </section>
    <section className="flex min-w-0 flex-col gap-4" aria-labelledby="pii-playground-heading">
      <div>
        <h3 id="pii-playground-heading" className="text-base font-medium">Test a message</h3>
        <p className="text-xs text-muted-foreground">Check if a draft would be blocked or allowed.</p>
      </div>
      {playground}
    </section>
  </div>
}
