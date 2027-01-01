"use client"

import type { ComponentType, ReactNode } from "react"
import {
  community_bots_local_triggers_info_local_only,
} from "#paraglide/messages/community_bots_local_triggers_info_local_only"
import { community_bots_pii_empty_no_bots } from "#paraglide/messages/community_bots_pii_empty_no_bots"
import { community_bots_pii_filters_desc } from "#paraglide/messages/community_bots_pii_filters_desc"
import { community_bots_pii_filters_heading } from "#paraglide/messages/community_bots_pii_filters_heading"
import { community_bots_pii_info_bullet_1 } from "#paraglide/messages/community_bots_pii_info_bullet_1"
import { community_bots_pii_info_bullet_2 } from "#paraglide/messages/community_bots_pii_info_bullet_2"
import { community_bots_pii_info_flow_label } from "#paraglide/messages/community_bots_pii_info_flow_label"
import { community_bots_pii_info_title } from "#paraglide/messages/community_bots_pii_info_title"
import { community_bots_pii_intro } from "#paraglide/messages/community_bots_pii_intro"
import { community_bots_pii_local_filters } from "#paraglide/messages/community_bots_pii_local_filters"
import { community_bots_pii_playground_desc } from "#paraglide/messages/community_bots_pii_playground_desc"
import { community_bots_pii_playground_heading } from "#paraglide/messages/community_bots_pii_playground_heading"
import { community_bots_privacy_bot_label } from "#paraglide/messages/community_bots_privacy_bot_label"
import { community_bots_privacy_create_bot_title } from "#paraglide/messages/community_bots_privacy_create_bot_title"
import { community_bots_privacy_heading } from "#paraglide/messages/community_bots_privacy_heading"
import { ArrowRight, Bot, MessageSquare, Shield } from "@/components/icons/lucide"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { AgentAvatar } from "@/components/avatar"
import { cn } from "@/lib/utils"

const CreateTile = createPreloadableLazy(
  () => import("@/components/community/onboarding-tiles/create-tile").then((mod) => mod.CreateTile),
  undefined, { silent: true },
).Component
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectTrigger, SelectValue } from "@/components/ui/select"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { BotSelectMenuContent, BotSelectMenuItem } from "./bot-select-menu"

type IconComponent = ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>

export interface PrivacyBotOption {
  readonly id: string
  readonly name: string
  readonly image?: string | null
  readonly machineId?: string
}

export interface PrivacyPanelShellConfig {
  readonly intro: string
  readonly infoPopover?: ReactNode
  readonly emptyDescription: string
  readonly headingId: string
  readonly botLabelId: string
  readonly selectTestId: string
}

export function PrivacyLocalInfoPopover({
  icon: TriggerIcon,
  label,
  title,
  flowLabel,
  steps,
  bullets,
  triggerTestId,
  contentTestId,
}: {
  icon: IconComponent
  label: string
  title: string
  flowLabel: string
  steps: readonly { readonly icon: IconComponent; readonly label: string; readonly emphasized?: boolean }[]
  bullets: readonly string[]
  triggerTestId?: string
  contentTestId?: string
}) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        render={<Button variant="ghost" size="sm" type="button" />}
        data-testid={triggerTestId}
        className={
          "max-sm:-ml-2 gap-1.5 px-2 text-xs text-muted-foreground "
          + "hover:text-foreground"
        }
      >
        <TriggerIcon aria-hidden="true" className="size-3.5 shrink-0" />
        {label}
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        data-testid={contentTestId}
        className="flex w-88 max-w-[calc(var(--app-safe-width)-2rem)] flex-col gap-3 p-4"
      >
        <PopoverTitle className="text-sm font-semibold leading-tight">{title}</PopoverTitle>
        <div
          aria-label={flowLabel}
          className="flex flex-wrap items-center justify-center gap-1.5 rounded-lg bg-muted/50 px-3 py-2.5"
        >
          {steps.map((step, idx) => {
            const StepIcon = step.icon
            return (
              <span key={step.label} className="inline-flex items-center gap-1.5">
                <Badge
                  variant={step.emphasized ? "outline" : "secondary"}
                  className={cn("gap-1", step.emphasized && "bg-background")}
                >
                  <StepIcon aria-hidden="true" className="size-3" />
                  {step.label}
                </Badge>
                {idx < steps.length - 1 ? (
                  <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                ) : null}
              </span>
            )
          })}
        </div>
        <ul className="space-y-1.5 text-xs leading-relaxed text-muted-foreground">
          {bullets.map((bullet) => <li key={bullet}>{bullet}</li>)}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

export function buildPiiPrivacyShellConfig(): PrivacyPanelShellConfig {
  return {
    intro: community_bots_pii_intro(),
    infoPopover: (
      <PrivacyLocalInfoPopover
        icon={Shield}
        label={community_bots_local_triggers_info_local_only()}
        title={community_bots_pii_info_title()}
        flowLabel={community_bots_pii_info_flow_label()}
        steps={[
          { icon: Bot, label: community_bots_privacy_bot_label() },
          { icon: Shield, label: community_bots_pii_local_filters(), emphasized: true },
          { icon: MessageSquare, label: "Alook" },
        ]}
        bullets={[
          community_bots_pii_info_bullet_1(),
          community_bots_pii_info_bullet_2(),
        ]}
      />
    ),
    emptyDescription: community_bots_pii_empty_no_bots(),
    headingId: "pii-heading",
    botLabelId: "pii-bot-label",
    selectTestId: "pii-bot-select",
  }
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
}: PrivacyPanelShellConfig & {
  bots: readonly PrivacyBotOption[]
  selectedId: string
  onSelect: (id: string) => void
  emptyAction?: ReactNode
  embedded?: boolean
  children: ReactNode
}) {
  const selected = bots.find(bot => bot.id === selectedId)
  const content = (
    <div className="flex w-full flex-1 flex-col gap-6">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <p className="text-sm leading-relaxed text-muted-foreground">{intro}</p>
        {infoPopover}
      </div>
      {bots.length ? (
        <div className="flex flex-col items-start gap-2 pb-2">
          <label id={botLabelId} className="text-sm font-medium">
            {community_bots_privacy_bot_label()}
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
        // Same empty-state shape as My Bots and Machines: tile, title, text, action.
        <div data-slot="empty-state" className="flex flex-1 flex-col items-center justify-center gap-4 py-12 text-center">
          <div className="w-full max-w-70 overflow-hidden rounded-xl">
            <div className="aspect-200/130 w-full"><CreateTile /></div>
          </div>
          <div className="flex flex-col gap-1">
            <h2 className="text-lg leading-snug font-medium text-foreground">
              {community_bots_privacy_create_bot_title()}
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
            {community_bots_privacy_heading()}
          </h1>
        </header>
        {content}
      </section>
    </ScrollArea>
  )
}

export function BotPiiPanel(props: {
  bots: readonly PrivacyBotOption[]
  selectedId: string
  onSelect: (id: string) => void
  emptyAction?: ReactNode
  embedded?: boolean
  children: ReactNode
}) {
  return <BotPrivacyPanelShell {...buildPiiPrivacyShellConfig()} {...props} />
}

export function BotPiiWorkspace({ action, reload, children, playground }: {
  action: ReactNode
  reload?: ReactNode
  children: ReactNode
  playground: ReactNode
}) {
  return <div className="@container grid min-w-0 gap-8 @min-4xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
    <section className="flex min-w-0 flex-col gap-4" aria-labelledby="pii-filters-heading">
      <div className="flex flex-col items-start gap-2.5 @md:flex-row @md:items-center @md:justify-between @md:gap-3">
        <div className="min-w-0">
          <h3 id="pii-filters-heading" className="text-base font-medium">
            {community_bots_pii_filters_heading()}
          </h3>
          <p className="text-xs text-muted-foreground">{community_bots_pii_filters_desc()}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">{action}{reload}</div>
      </div>
      {children}
    </section>
    <section className="flex min-w-0 flex-col gap-4" aria-labelledby="pii-playground-heading">
      <div>
        <h3 id="pii-playground-heading" className="text-base font-medium">
          {community_bots_pii_playground_heading()}
        </h3>
        <p className="text-xs text-muted-foreground">{community_bots_pii_playground_desc()}</p>
      </div>
      {playground}
    </section>
  </div>
}
