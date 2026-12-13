import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { isPresenceOnline } from "@alook/shared"
import { BarChart3, Bot, HelpCircle } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Card } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import dynamic from "next/dynamic"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { tid } from "@/lib/community/testids"
import { HomeMobileHeader } from "../home-mobile-header"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { BotActiveSummary } from "./bot-active-summary"
import { renderBotMachineGroup } from "./bot-list-machine-group"
import { renderBotListOverlaySlots } from "./bot-list-overlays"
import type { BotListController, BotListProps } from "./bot-list-types"

const CreateTile = dynamic(
  () => import("@/components/community/onboarding-tiles/create-tile").then((m) => m.CreateTile),
  { loading: () => null },
)
const BotTokenUsagePanel = dynamic(
  () => import("./bot-token-usage-chart").then((m) => m.BotTokenUsagePanel),
  { loading: () => null },
)
const BotTokenUsageSkeleton = dynamic(
  () => import("./bot-token-usage-chart").then((m) => m.BotTokenUsageSkeleton),
  { loading: () => null },
)

function BotCardSkeleton() {
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-start justify-between gap-3">
        <Skeleton className="size-10 shrink-0 rounded-full" />
        <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-2.5 sm:items-end">
          <div className="flex min-w-0 flex-1 flex-col gap-1 sm:min-w-55">
            <Skeleton className="h-6 w-40 max-w-full rounded" />
            <Skeleton className="h-4 w-48 max-w-full rounded" />
          </div>
        </div>
        <Skeleton className="size-8 shrink-0 rounded-md" />
      </div>
    </Card>
  )
}

export function BotListSkeleton({
  onBack,
  reserveBackSlot = false,
  activeTab = "manage",
}: {
  onBack?: () => void
  reserveBackSlot?: boolean
  activeTab?: BotListController["activeTab"]
} = {}) {
  const showBackBar = reserveBackSlot || Boolean(onBack)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <HomeMobileHeader title="My Bots" reserveBackSlot={showBackBar} />
      <ScrollArea className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4" contentClassName="flex flex-col gap-6 p-6">
        <SkeletonGroup data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-col gap-6`}>
          <header className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <Skeleton className={showBackBar ? "hidden h-6 w-24 rounded sm:block" : "h-6 w-24 rounded"} />
              <Skeleton className="h-4 w-full max-w-80 rounded" />
            </div>
            <div className="flex items-center gap-1">
              <Skeleton className="size-9 rounded-md" />
              <Skeleton className="h-9 w-28 rounded-md" />
            </div>
          </header>
          <Skeleton className="h-11 w-48 rounded-lg sm:h-9" />
          {activeTab === "usage" ? (
            <BotTokenUsageSkeleton />
          ) : (
            <div className="flex flex-col gap-6">
              <div className="flex flex-col gap-3 rounded-lg p-1">
                <div className="flex h-7 items-center gap-2 px-1">
                  <Skeleton className="size-3 rounded" />
                  <Skeleton className="size-3.5 rounded" />
                  <Skeleton className="h-3 w-28 rounded" />
                  <Skeleton className="size-1.5 rounded-full" />
                  <Skeleton className="ml-auto h-7 w-20 rounded-md" />
                </div>
                <div className="flex flex-col gap-3">
                  <BotCardSkeleton />
                  <BotCardSkeleton />
                  <BotCardSkeleton />
                </div>
              </div>
            </div>
          )}
        </SkeletonGroup>
      </ScrollArea>
    </div>
  )
}

export function renderBotListView(
  { onBack }: BotListProps,
  controller: BotListController,
  overlaySlots?: ReturnType<typeof renderBotListOverlaySlots>,
) {
  const backBar = <HomeMobileHeader title="My Bots" onBack={onBack} />

  if (controller.isLoading && controller.bots.length === 0) {
    return <BotListSkeleton onBack={onBack} activeTab={controller.activeTab} />
  }

  if (controller.initialError) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {backBar}
        <ConversationResolutionErrorFrame as="div" retrying={controller.retryingInitialLoad} onRetry={controller.retryInitialLoad} />
      </div>
    )
  }

  const overlays = overlaySlots ?? renderBotListOverlaySlots(controller)

  if (controller.bots.length === 0) {
    const needsMachine = !controller.machinesLoading && !controller.machinesUnknown && controller.machines.length === 0
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {backBar}
        <div data-slot="empty-state" className="flex flex-1 flex-col items-center justify-center gap-4 p-12 text-center">
          <div className="w-full max-w-70 overflow-hidden rounded-xl">
            <div className="aspect-200/130 w-full">
              <CreateTile />
            </div>
          </div>
          <div className="flex flex-col gap-1">
            <h2 className="text-lg font-medium text-foreground">
              {needsMachine ? "Connect a machine first" : "No bots yet"}
            </h2>
            <p className="max-w-md text-sm text-muted-foreground">
              {needsMachine
                ? "Bots need a connected machine to run. Connect one first, then come back to create your bot."
                : "Create a bot and chat with it from anywhere — spin up servers and share it with family and friends."}
            </p>
          </div>
          <div data-onboarding-target="create-bot" className="w-fit">
            <Button
              onClick={needsMachine ? controller.openMachines : controller.openCreate}
              disabled={controller.machinesLoading || controller.machinesUnknown || !needsMachine && controller.isCreateDisabled && !controller.canShowLimit}
              data-testid={!needsMachine ? tid.createBot : undefined}
            >
              {controller.machinesLoading ? "Checking machines…" : controller.machinesUnknown ? "Machine status unknown" : needsMachine ? "Connect a machine" : controller.createLabel}
            </Button>
          </div>
          {controller.planSummary?.isFounder && <p className="text-sm text-muted-foreground">Founder plan</p>}
        </div>
        {overlays.create}
        {overlays.billing}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {backBar}
      <ScrollArea className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4" contentClassName="flex flex-col gap-6 p-6">
        <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-col gap-6`}>
          <header className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h1 className={onBack ? "text-xl font-medium text-foreground max-sm:sr-only" : "text-xl font-medium text-foreground"}>My Bots</h1>
              <BotActiveSummary onViewPlan={controller.viewPlan} summary={controller.planSummary} isFounder={controller.planSummary?.isFounder} />
            </div>
            <div className="flex items-center gap-1">
              <IconButton
                variant="ghost"
                size="icon"
                tooltip="How your agent works"
                onClick={() => controller.setHelpOpen(true)}
                className="text-muted-foreground hover:text-foreground"
              >
                <HelpCircle className="size-5" />
              </IconButton>
              <div data-onboarding-target="create-bot" className="w-fit">
                <Button
                  onClick={controller.openCreate}
                  disabled={controller.isCreateDisabled && !controller.canShowLimit}
                  data-testid={tid.createBot}
                  title={controller.isCreateDisabled ? "Bot limit reached. Delete a bot or change plan to create another." : undefined}
                >{controller.createLabel}</Button>
              </div>
            </div>
          </header>

          <Tabs
            value={controller.activeTab ?? "manage"}
            onValueChange={(value) => {
              if (value === "manage" || value === "usage") controller.setActiveTab?.(value)
            }}
            className="flex-1 gap-6"
          >
            <TabsList aria-label="My Bots sections" className="h-auto w-fit shrink-0 scrollbar-none">
              <TabsTrigger value="manage" data-testid={tid.myBotsTab("manage")} className="min-h-11 px-4 sm:min-h-9">
                <Bot aria-hidden="true" className="size-4" />
                Manage
              </TabsTrigger>
              <TabsTrigger
                value="usage"
                data-testid={tid.myBotsTab("usage")}
                onMouseEnter={() => controller.prefetchUsage?.()}
                onFocus={() => controller.prefetchUsage?.()}
                className="min-h-11 px-4 sm:min-h-9"
              >
                <BarChart3 aria-hidden="true" className="size-4" />
                Usage
              </TabsTrigger>
            </TabsList>
            <TabsContent value="manage" className="flex flex-col gap-4">
              {(() => {
                const statusFilter = controller.statusFilter ?? "all"
                const onlineBots = controller.bots.filter((bot) => isPresenceOnline(bot.presence)).length
                const offlineBots = controller.bots.length - onlineBots
                const filteredGroups = statusFilter === "all"
                  ? controller.groups
                  : controller.groups
                      .map((group) => ({
                        ...group,
                        bots: group.bots.filter((bot) =>
                          statusFilter === "online"
                            ? isPresenceOnline(bot.presence)
                            : !isPresenceOnline(bot.presence),
                        ),
                      }))
                      .filter((group) => group.bots.length > 0)
                return (
                  <>
                    {controller.bots.length > 1 && controller.setStatusFilter && (
                      <div
                        role="group"
                        aria-label="Filter bots by status"
                        data-slot="bot-status-filter"
                        className="flex flex-wrap items-center gap-1.5"
                      >
                        {(
                          [
                            { id: "all", label: `All ${controller.bots.length}` },
                            { id: "online", label: `Online ${onlineBots}` },
                            { id: "offline", label: `Offline ${offlineBots}` },
                          ] as const
                        ).map((option) => (
                          <button
                            key={option.id}
                            type="button"
                            aria-pressed={statusFilter === option.id}
                            onClick={() => controller.setStatusFilter?.(option.id)}
                            className={`rounded-full border px-3 py-1 text-xs font-medium tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${statusFilter === option.id ? "border-foreground/20 bg-foreground text-background" : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"}`}
                          >
                            {option.label}
                          </button>
                        ))}
                      </div>
                    )}
                    {filteredGroups.length === 0 ? (
                      <Card className="flex flex-col items-center justify-center gap-2 p-8 text-center">
                        <p className="text-sm font-medium text-foreground">
                          {statusFilter === "online" ? "No online bots" : "No offline bots"}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {statusFilter === "online"
                            ? "None of your bots are currently connected."
                            : "All of your bots are currently online."}
                        </p>
                      </Card>
                    ) : (
                      <div className="flex flex-col gap-6">
                        {filteredGroups.map((group) => renderBotMachineGroup(group, controller))}
                      </div>
                    )}
                  </>
                )
              })()}
            </TabsContent>
            <TabsContent value="usage" className="flex flex-col">
              {controller.usageLoading ? (
                <BotTokenUsageSkeleton />
              ) : controller.usageError ? (
                <Card data-shell="cassette" className="flex flex-col items-center justify-center gap-3 p-8 text-center">
                  <p className="text-sm font-medium text-foreground">Couldn&apos;t load token usage</p>
                  <Button variant="outline" size="sm" onClick={() => controller.retryUsageLoad?.()}>
                    Retry
                  </Button>
                </Card>
              ) : (
                <BotTokenUsagePanel
                  groups={controller.usageGroups ?? controller.groups}
                  machineName={controller.machineName}
                  windowDays={controller.usageWindowDays ?? 30}
                  onWindowDaysChange={(days) => controller.setUsageWindowDays?.(days)}
                />
              )}
            </TabsContent>
          </Tabs>
        </div>
      </ScrollArea>

      {overlays.create}
      {overlays.billing}
      {overlays.help}
      {overlays.edit}
      {overlays.memberships}
      {overlays.webhooks}
      {overlays.activity}
      {overlays.bug}
      {overlays.deleteDialog}
      {overlays.resetDialog}
      {overlays.resetMachineDialog}
    </div>
  )
}
