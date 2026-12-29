"use client"

import type { ComponentType, ReactNode } from "react"
import { isPresenceOnline } from "@alook/shared"
import * as m from "#paraglide/messages"
import { AgentAvatar } from "@/components/avatar"
import { ChevronRight, Loader2 } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Select, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { SURFACE_TONAL_CLASS } from "@/components/ui/surface"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { useBots } from "@/hooks/community/use-bots"
import { useMachines } from "@/hooks/community/use-machines"
import { useRequestedBotSelection } from "@/hooks/community/use-requested-bot-selection"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import { useUiHandlers } from "@/stores/community"
import { useCommunityWsStore } from "@/stores/community/ws"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { BotPiiSkeleton } from "./bot-pii-skeleton"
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
  readonly machineId?: string
}

export interface PrivacyStarterPreset {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>
  readonly prompt: string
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
      <div className="flex items-start gap-3 rounded-xl bg-muted/40 px-4 py-3">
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

export function PrivacyStatusBanner({
  role = "status",
  message,
  action,
}: {
  role?: "status" | "alert"
  message: string
  action?: ReactNode
}) {
  return (
    <div
      role={role}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-xl",
        "bg-muted/40 px-4 py-3 text-sm text-muted-foreground",
      )}
    >
      <span>{message}</span>
      {action}
    </div>
  )
}

function DefaultReconnectMachineButton({ machineId }: { machineId: string }) {
  const uiHandlers = useUiHandlers()
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="min-h-11 shrink-0 sm:min-h-8"
      onClick={() => {
        uiHandlers.cancelPendingNavigation?.()
        uiHandlers.navigatePath?.(`/c/me/machines?reconnect=${encodeURIComponent(machineId)}`)
      }}
    >
      {m.community_bots_privacy_reconnect_machine()}
    </Button>
  )
}

export function PrivacyReconnectMachineButton({
  machineId,
  onReconnectMachine,
}: {
  machineId: string
  onReconnectMachine?: () => void
}) {
  if (onReconnectMachine) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11 shrink-0 sm:min-h-8"
        onClick={onReconnectMachine}
      >
        {m.community_bots_privacy_reconnect_machine()}
      </Button>
    )
  }
  return <DefaultReconnectMachineButton machineId={machineId} />
}

export function PrivacyStarterPresets({
  slot,
  icon: HeaderIcon,
  title,
  description,
  presets,
  testIdPrefix,
  disabled = false,
  onSelectPreset,
}: {
  slot: string
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>
  title: string
  description: string
  presets: readonly PrivacyStarterPreset[]
  testIdPrefix: string
  disabled?: boolean
  onSelectPreset?: (prompt: string) => void
}) {
  return (
    <div data-slot={slot} className="flex flex-col gap-4">
      <div className={`flex items-start gap-3 ${SURFACE_TONAL_CLASS} p-4`}>
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
          <HeaderIcon aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {presets.map((preset) => {
          const Icon = preset.icon
          return (
            <Button
              key={preset.id}
              type="button"
              variant="ghost"
              disabled={disabled || !onSelectPreset}
              data-testid={`${testIdPrefix}-${preset.id}`}
              onClick={() => onSelectPreset?.(preset.prompt)}
              className={cn(
                "h-auto min-h-11 w-full items-start justify-start gap-3 rounded-xl",
                "bg-muted/25 p-3 text-left font-normal whitespace-normal hover:bg-accent/50",
              )}
            >
              <span
                className={cn(
                  "mt-0.5 grid size-7 shrink-0 place-items-center",
                  "rounded-md bg-muted text-muted-foreground",
                )}
              >
                <Icon aria-hidden="true" className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">{preset.title}</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                  {preset.description}
                </span>
              </span>
              <ChevronRight aria-hidden="true" className="mt-1 size-4 shrink-0 text-muted-foreground" />
            </Button>
          )
        })}
      </div>
    </div>
  )
}

function OpenBotsButton() {
  const uiHandlers = useUiHandlers()
  const { router } = useCommunityModuleLocation()
  return (
    <Button
      onClick={() => {
        uiHandlers.cancelPendingNavigation?.()
        router.push("/c/me/bots")
      }}
    >
      {m.community_bots_privacy_open_my_bots()}
    </Button>
  )
}

export function BotPrivacyManagedPanel({
  requestedBotId,
  onSelectBot,
  onReconnectMachine,
  embedded = false,
  errorSource,
  renderShell,
  renderPipeline,
}: {
  requestedBotId?: string
  onSelectBot?: (id: string) => void
  onReconnectMachine?: (machineId: string) => void
  embedded?: boolean
  errorSource: string
  renderShell: (props: {
    bots: readonly PrivacyBotOption[]
    selectedId: string
    onSelect: (id: string) => void
    emptyAction: ReactNode
    embedded: boolean
    children: ReactNode
  }) => ReactNode
  renderPipeline: (props: {
    owner: string
    bot: { id: string; name: string; image?: string | null; machineId: string }
    online: boolean
    onReconnectMachine?: () => void
  }) => ReactNode
}) {
  const owner = useCommunityWsStore((state) => `${state.profileViewerId}:${state.profileAccountEpoch}`)
  const bots = useBots()
  const machines = useMachines()
  const { chosenId, selectBot } = useRequestedBotSelection(requestedBotId, onSelectBot)
  const selected = bots.bots.find((bot) => bot.id === chosenId) ?? bots.bots[0]

  if (bots.isPending || bots.profilesPending) {
    if (embedded) {
      return (
        <div
          role="status"
          aria-busy="true"
          aria-label={m.community_bots_privacy_loading_bots()}
          className="flex flex-col gap-6"
        >
          <Skeleton className="h-5 w-80 max-w-full rounded" />
          <Skeleton className="h-12 w-full rounded-md sm:max-w-xs" />
        </div>
      )
    }
    return <BotPiiSkeleton includeHeader={false} label={m.community_bots_privacy_loading_bots()} />
  }

  if (bots.isError && !bots.data) {
    const errorFrame = (
      <ConversationResolutionErrorFrame
        as="div"
        title={m.community_bots_privacy_bots_error()}
        source={errorSource}
        error={bots.error}
        retrying={bots.isFetching}
        onRetry={() => {
          void bots.refetch()
        }}
      />
    )
    if (embedded) return errorFrame
    return (
      <div className="flex min-h-0 flex-1 flex-col p-6">
        <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex min-h-0 flex-1 flex-col`}>
          {errorFrame}
        </div>
      </div>
    )
  }

  const machine = machines.machines.find((item) => item.id === selected?.machineId)

  return renderShell({
    bots: bots.bots,
    selectedId: selected?.id ?? "",
    onSelect: selectBot,
    emptyAction: <OpenBotsButton />,
    embedded,
    children:
      selected && machines.isPending ? (
        <Skeleton className="h-20 w-full" />
      ) : selected && machine?.status === undefined ? (
        <div role="status" className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">
            {m.community_bots_privacy_machine_status_unknown()}
          </p>
          <Button
            variant="outline"
            onClick={() => {
              void machines.refetch()
            }}
          >
            {m.common_action_retry()}
          </Button>
        </div>
      ) : selected ? (
        renderPipeline({
          owner,
          bot: selected,
          online: isPresenceOnline(machine?.status),
          onReconnectMachine: onReconnectMachine ? () => onReconnectMachine(selected.machineId) : undefined,
        })
      ) : null,
  })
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
        <div
          data-slot="empty-state"
          className="flex flex-1 flex-col items-center justify-center gap-4 py-12 text-center"
        >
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
