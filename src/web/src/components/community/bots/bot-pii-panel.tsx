"use client"

import type { ReactNode } from "react"
import { ArrowRight, Bot, MessageSquare, Shield } from "@/components/icons/lucide"
import dynamic from "next/dynamic"
import { AgentAvatar } from "@/components/avatar"

const CreateTile = dynamic(
  () => import("@/components/community/onboarding-tiles/create-tile").then((m) => m.CreateTile),
  { loading: () => null },
)
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { HomeMobileHeader } from "../home-mobile-header"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { BotSelectMenuContent, BotSelectMenuItem } from "./bot-select-menu"

export function BotPiiSkeleton({ reserveBackSlot = false }: { reserveBackSlot?: boolean } = {}) {
  return (
    <div role="status" aria-busy="true" aria-label="Loading privacy" className="flex min-h-0 flex-1 flex-col">
      <HomeMobileHeader title="Privacy" reserveBackSlot={reserveBackSlot} />
      <ScrollArea className="min-h-0 flex-1" viewportClassName="min-h-0 flex-1 scroll-fade-y scroll-fade-4" contentClassName="flex min-h-full flex-col p-4 sm:p-8">
        <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-1 flex-col gap-6 sm:gap-8`}>
          <Skeleton className="hidden h-7 w-24 rounded sm:block" />
          <Skeleton className="h-5 w-80 max-w-full rounded" />
          <Skeleton className="h-12 w-full rounded-md sm:max-w-xs" />
        </div>
      </ScrollArea>
    </div>
  )
}

function PiiLocalInfoPopover() {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        render={<Button variant="ghost" size="sm" type="button" />}
        className="h-9 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground sm:h-7"
      >
        <Shield aria-hidden="true" className="size-3.5 shrink-0" />
        Local only
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        className="flex w-88 max-w-[calc(var(--app-safe-width)-2rem)] flex-col gap-3 p-4"
      >
        <PopoverTitle className="text-sm font-semibold leading-tight">How local filtering works</PopoverTitle>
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
          <li>Runs on your computer — Alook servers never store your filters.</li>
          <li>Only outgoing bot messages are filtered; messages sent to your bot are untouched.</li>
        </ul>
      </PopoverContent>
    </Popover>
  )
}

export function BotPiiPanel({ bots, selectedId, onSelect, emptyAction, children }: {
  bots: readonly { id: string; name: string; image?: string | null }[]
  selectedId: string
  onSelect: (id: string) => void
  emptyAction?: ReactNode
  children: ReactNode
}) {
  const selected = bots.find(bot => bot.id === selectedId)
  return (
    <ScrollArea
      className="@container flex min-h-0 flex-1 flex-col"
      viewportClassName="min-h-0 flex-1 scroll-fade-y scroll-fade-4"
      contentClassName="flex min-h-full flex-col p-4 sm:p-8"
    >
      <section aria-labelledby="pii-heading" data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-1 flex-col gap-6 sm:gap-8`}>
        <header className="max-sm:sr-only">
          <h1 id="pii-heading" className="text-xl font-medium text-foreground">Privacy</h1>
        </header>
        <div className="flex w-full flex-1 flex-col gap-6">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="text-sm leading-relaxed text-muted-foreground">
              Redact sensitive info before your bot sends messages.
            </p>
            <PiiLocalInfoPopover />
          </div>
          {bots.length ? (
            <div className="flex flex-col gap-6">
              <div className="flex flex-col items-start gap-2">
                <label id="pii-bot-label" className="text-sm font-medium">Bot</label>
                <div className="w-full sm:max-w-xs">
                  <Select value={selectedId} onValueChange={value => { if (value) onSelect(value) }} items={bots.map(bot => ({ value: bot.id, label: bot.name }))}>
                    <SelectTrigger aria-labelledby="pii-bot-label" data-testid="pii-bot-select" className="min-h-12 w-full px-4"><SelectValue>{selected ? <><AgentAvatar name={selected.name} avatarUrl={selected.image} seed={selected.id} size={32} className="size-8 [&_svg]:size-full!" alt="" /><span className="truncate text-base font-medium">{selected.name}</span></> : null}</SelectValue></SelectTrigger>
                    <BotSelectMenuContent>{bots.map(bot => <BotSelectMenuItem key={bot.id} value={bot.id}><span className="flex min-w-0 items-center gap-2"><AgentAvatar name={bot.name} avatarUrl={bot.image} seed={bot.id} size={24} className="size-6 [&_svg]:size-full!" alt="" /><span className="truncate">{bot.name}</span></span></BotSelectMenuItem>)}</BotSelectMenuContent>
                  </Select>
                </div>
              </div>
              <Separator />
            </div>
          ) : null}
          {bots.length ? children : (
            // Same empty-state shape as My Bots and Machines: tile, title, text, action.
            <div data-slot="empty-state" className="flex flex-1 flex-col items-center justify-center gap-4 py-12 text-center">
              <div className="w-full max-w-70 overflow-hidden rounded-xl">
                <div className="aspect-200/130 w-full"><CreateTile /></div>
              </div>
              <div className="flex flex-col gap-1">
                <h2 className="text-lg font-medium text-foreground">Create a bot first</h2>
                <p className="max-w-md text-sm text-muted-foreground">Filters belong to a bot. Create one in My Bots, then manage its filters here.</p>
              </div>
              {emptyAction}
            </div>
          )}
        </div>
      </section>
    </ScrollArea>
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
          <h3 id="pii-filters-heading" className="text-base font-medium">Active filters</h3>
          <p className="text-xs text-muted-foreground">Runs top to bottom.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">{action}{reload}</div>
      </div>
      {children}
    </section>
    <section className="flex min-w-0 flex-col gap-4" aria-labelledby="pii-playground-heading">
      <div>
        <h3 id="pii-playground-heading" className="text-base font-medium">Test a message</h3>
        <p className="text-xs text-muted-foreground">Preview what your bot would send.</p>
      </div>
      {playground}
    </section>
  </div>
}
