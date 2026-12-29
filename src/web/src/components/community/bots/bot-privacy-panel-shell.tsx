"use client"

import type { ReactNode } from "react"
import * as m from "#paraglide/messages"
import { AgentAvatar } from "@/components/avatar"
import { Loader2 } from "@/components/icons/lucide"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { BotSelectMenuContent, BotSelectMenuItem } from "./bot-select-menu"

const CreateTile = createPreloadableLazy(
  () => import("@/components/community/onboarding-tiles/create-tile").then((mod) => mod.CreateTile),
  undefined,
  { silent: true },
).Component

export interface PrivacyBotOption {
  readonly id: string
  readonly name: string
  readonly image?: string | null
}

export function LocalMachineFetchingState({
  label,
  rows = 3,
}: {
  label: string
  rows?: number
}) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      data-slot="local-fetching-state"
      className="flex flex-col gap-4"
    >
      <div className="flex items-start gap-3 rounded-xl bg-muted/35 px-4 py-3">
        <Loader2
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p data-slot="local-fetching-title" className="text-sm font-medium leading-snug text-foreground">
            {m.community_bots_privacy_fetching_title()}
          </p>
          <p data-slot="local-fetching-body" className="text-xs leading-relaxed text-muted-foreground">
            {m.community_bots_privacy_fetching_body()}
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-4" aria-hidden="true">
        {Array.from({ length: rows }, (_, idx) => (
          <Skeleton key={idx} className="h-24 w-full rounded-xl" />
        ))}
      </div>
    </div>
  )
}

export function BotPrivacyPanelShell({
  bots,
  selectedId,
  onSelect,
  intro,
  infoPopover,
  emptyDescription,
  emptyAction,
  headingId,
  botLabelId,
  selectTestId,
  embedded = false,
  children,
}: {
  bots: readonly PrivacyBotOption[]
  selectedId: string
  onSelect: (id: string) => void
  intro: string
  infoPopover?: ReactNode
  emptyDescription: string
  emptyAction?: ReactNode
  headingId: string
  botLabelId: string
  selectTestId: string
  embedded?: boolean
  children: ReactNode
}) {
  const selected = bots.find((bot) => bot.id === selectedId)
  const content = (
    <div className="flex w-full flex-1 flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <p className="text-sm leading-relaxed text-muted-foreground">{intro}</p>
        {infoPopover}
      </div>
      {bots.length ? (
        <div className="flex flex-col items-start gap-2 pb-2">
          <label id={botLabelId} className="text-sm font-medium">
            {m.community_bots_privacy_bot_label()}
          </label>
          <div className="w-full sm:max-w-xs">
            <Select
              value={selectedId}
              onValueChange={(value) => {
                if (value) onSelect(value)
              }}
              items={bots.map((bot) => ({ value: bot.id, label: bot.name }))}
            >
              <SelectTrigger aria-labelledby={botLabelId} data-testid={selectTestId} className="min-h-12 w-full px-4">
                <SelectValue>
                  {selected ? (
                    <>
                      <AgentAvatar
                        name={selected.name}
                        avatarUrl={selected.image}
                        seed={selected.id}
                        size={32}
                        className="size-8 [&_svg]:size-full!"
                        alt=""
                      />
                      <span className="truncate text-base font-medium">{selected.name}</span>
                    </>
                  ) : null}
                </SelectValue>
              </SelectTrigger>
              <BotSelectMenuContent>
                {bots.map((bot) => (
                  <BotSelectMenuItem key={bot.id} value={bot.id}>
                    <span className="flex min-w-0 items-center gap-2">
                      <AgentAvatar
                        name={bot.name}
                        avatarUrl={bot.image}
                        seed={bot.id}
                        size={24}
                        className="size-6 [&_svg]:size-full!"
                        alt=""
                      />
                      <span className="truncate">{bot.name}</span>
                    </span>
                  </BotSelectMenuItem>
                ))}
              </BotSelectMenuContent>
            </Select>
          </div>
        </div>
      ) : null}
      {bots.length ? children : (
        <div data-slot="empty-state" className="flex flex-1 flex-col items-center justify-center gap-4 py-12 text-center">
          <div className="w-full max-w-70 overflow-hidden rounded-xl">
            <div className="aspect-200/130 w-full"><CreateTile /></div>
          </div>
          <div className="flex flex-col gap-1">
            <h2 className="text-lg font-medium text-foreground">
              {m.community_bots_privacy_create_bot_title()}
            </h2>
            <p className="max-w-md text-sm text-muted-foreground">{emptyDescription}</p>
          </div>
          {emptyAction}
        </div>
      )}
    </div>
  )
  if (embedded) return content
  return (
    <ScrollArea
      className="@container flex min-h-0 flex-1 flex-col"
      viewportClassName="min-h-0 flex-1 scroll-fade-y scroll-fade-4"
      contentClassName="flex min-h-full flex-col p-4 sm:p-8"
    >
      <section
        aria-labelledby={headingId}
        data-slot="home-tab-column"
        className={`${HOME_TAB_COLUMN_CLASS} flex flex-1 flex-col gap-6 sm:gap-8`}
      >
        <header className="max-sm:sr-only">
          <h1 id={headingId} className="text-xl font-medium text-foreground">
            {m.community_bots_privacy_heading()}
          </h1>
        </header>
        {content}
      </section>
    </ScrollArea>
  )
}
