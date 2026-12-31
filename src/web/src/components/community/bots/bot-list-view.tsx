import { agents_preview_my_bots } from "#paraglide/messages/agents_preview_my_bots"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_filter_all } from "#paraglide/messages/common_filter_all"
import { common_state_retrying } from "#paraglide/messages/common_state_retrying"
import { common_status_online } from "#paraglide/messages/common_status_online"
import { community_bots_browse_roles } from "#paraglide/messages/community_bots_browse_roles"
import {
  community_bots_check_machines_error_desc,
} from "#paraglide/messages/community_bots_check_machines_error_desc"
import {
  community_bots_check_machines_error_title,
} from "#paraglide/messages/community_bots_check_machines_error_title"
import { community_bots_checking_machines } from "#paraglide/messages/community_bots_checking_machines"
import { community_bots_connect_machine } from "#paraglide/messages/community_bots_connect_machine"
import { community_bots_connect_machine_desc } from "#paraglide/messages/community_bots_connect_machine_desc"
import {
  community_bots_connect_machine_first,
} from "#paraglide/messages/community_bots_connect_machine_first"
import { community_bots_empty_desc } from "#paraglide/messages/community_bots_empty_desc"
import { community_bots_empty_title } from "#paraglide/messages/community_bots_empty_title"
import {
  community_bots_limit_reached_delete,
} from "#paraglide/messages/community_bots_limit_reached_delete"
import {
  community_bots_limit_reached_upgrade,
} from "#paraglide/messages/community_bots_limit_reached_upgrade"
import {
  community_bots_list_filter_status_aria,
} from "#paraglide/messages/community_bots_list_filter_status_aria"
import { community_bots_list_founder_plan } from "#paraglide/messages/community_bots_list_founder_plan"
import { community_bots_list_help_aria } from "#paraglide/messages/community_bots_list_help_aria"
import { community_bots_list_no_offline_desc } from "#paraglide/messages/community_bots_list_no_offline_desc"
import { community_bots_list_no_offline_title } from "#paraglide/messages/community_bots_list_no_offline_title"
import { community_bots_list_no_online_desc } from "#paraglide/messages/community_bots_list_no_online_desc"
import { community_bots_list_no_online_title } from "#paraglide/messages/community_bots_list_no_online_title"
import {
  community_bots_list_token_usage_error,
} from "#paraglide/messages/community_bots_list_token_usage_error"
import {
  community_bots_machine_status_unknown,
} from "#paraglide/messages/community_bots_machine_status_unknown"
import { community_bots_needs_agent_title } from "#paraglide/messages/community_bots_needs_agent_title"
import {
  community_shell_daemon_update_status_offline,
} from "#paraglide/messages/community_shell_daemon_update_status_offline"
import { home_demo_manage } from "#paraglide/messages/home_demo_manage"
import { home_demo_my_bots_tabs_aria } from "#paraglide/messages/home_demo_my_bots_tabs_aria"
import { home_demo_usage } from "#paraglide/messages/home_demo_usage"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { BarChart3, Bot, HelpCircle } from "@/components/icons/lucide";
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Card } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { Tabs, TabsContent, TabsCount, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { tid } from "@/lib/community/testids"
import { HomeMobileHeader } from "../home-mobile-header"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { canUpgradePlan } from "@/lib/billing/plan-upgrade"
import { resolveOwnedBotOnlineState } from "@/lib/community/bots/bot-activity-status"
import { needsAgentOnOnlineMachines } from "@/lib/community/bots/machines"
import { trackEmptyStateCtaClick } from "@/hooks/community/use-empty-state-telemetry"
import { AgentInstallShortcutCards } from "../machines/agent-install-shortcuts"
import { CapacityUpgradeStrip } from "../billing/plan-upgrade-prompts"
import { BotActiveSummary } from "./bot-active-summary"
import { renderBotMachineGroup } from "./bot-list-machine-group"
import { renderBotListOverlaySlots } from "./bot-list-overlays"
import { BotListSkeleton } from "./bot-list-skeleton"
import { BotTokenUsagePanelSlot, preloadBotTokenUsagePanel } from "./bot-token-usage-panel-lazy"
import { BotTokenUsageSkeleton } from "./bot-token-usage-skeleton"
import type { BotListController, BotListProps } from "./bot-list-types"

export { BotListSkeleton }

const CreateTile = createPreloadableLazy(
  () => import("@/components/community/onboarding-tiles/create-tile").then((mod) => mod.CreateTile),
  undefined, { silent: true },
).Component

export function renderBotListView(
  { onBack }: BotListProps,
  controller: BotListController,
  overlaySlots?: ReturnType<typeof renderBotListOverlaySlots>,
) {
  const backBar = <HomeMobileHeader title={agents_preview_my_bots()} onBack={onBack} />

  if (controller.isLoading && controller.bots.length === 0) {
    return (
      <BotListSkeleton
        onBack={onBack}
        activeTab={controller.activeTab}
        usageSlot={<BotTokenUsageSkeleton />}
      />
    )
  }

  if (controller.initialError) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {backBar}
        <ConversationResolutionErrorFrame as="div" source="bot_list" error={controller.initialLoadError} retrying={controller.retryingInitialLoad} onRetry={controller.retryInitialLoad} />
      </div>
    )
  }

  const overlays = overlaySlots ?? renderBotListOverlaySlots(controller)
  const helpButton = (
    <IconButton
      variant="ghost"
      size="icon"
      tooltip={community_bots_list_help_aria()}
      aria-label={community_bots_list_help_aria()}
      onClick={() => controller.setHelpOpen(true)}
      className="text-muted-foreground hover:text-foreground"
    >
      <HelpCircle className="size-5" />
    </IconButton>
  )

  if (controller.bots.length === 0) {
    const machinesError = Boolean(controller.machinesError)
    const needsMachine =
      !controller.machinesLoading
      && !controller.machinesUnknown
      && !machinesError
      && controller.machines.length === 0
    const needsAgent =
      controller.needsAgent
      ?? (!needsMachine
        && needsAgentOnOnlineMachines(controller.machines, {
          loading: controller.machinesLoading,
          unknown: controller.machinesUnknown,
          error: machinesError,
        }))
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {backBar}
        <ScrollArea
          className="min-h-0 flex-1"
          viewportClassName="scroll-fade-y scroll-fade-4"
          contentClassName="flex min-h-full flex-col gap-6 px-4 py-4 sm:p-6"
        >
          <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-1 flex-col gap-6`}>
            <header className="flex min-w-0 items-center justify-between gap-4">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <h1
                  className={
                    onBack
                      ? "text-xl font-medium text-foreground max-sm:sr-only"
                      : "text-xl font-medium text-foreground"
                  }
                >
                  {agents_preview_my_bots()}
                </h1>
              </div>
              {helpButton}
            </header>
            {needsAgent ? (
              <div
                data-slot="empty-state"
                data-testid={tid.botsNeedsAgentState}
                className="flex flex-1 flex-col items-center justify-center gap-5 px-4 py-12 text-center"
              >
                <h2 className="text-lg font-medium text-foreground">
                  {community_bots_needs_agent_title()}
                </h2>
                <AgentInstallShortcutCards onSelect={controller.openInstallAgent} />
                {controller.planSummary?.isFounder && (
                  <p className="text-sm text-muted-foreground">
                    {community_bots_list_founder_plan()}
                  </p>
                )}
              </div>
            ) : (
              <div
                data-slot="empty-state"
                className="flex flex-1 flex-col items-center justify-center gap-4 px-4 py-12 text-center"
              >
                <div className="w-full max-w-70 overflow-hidden rounded-xl">
                  <div className="aspect-200/130 w-full">
                    <CreateTile />
                  </div>
                </div>
                <div className="flex flex-col gap-1">
                  <h2 className="text-lg font-medium text-foreground">
                    {machinesError
                      ? community_bots_check_machines_error_title()
                      : needsMachine
                        ? community_bots_connect_machine_first()
                        : community_bots_empty_title()}
                  </h2>
                  <p className="max-w-md text-sm text-muted-foreground">
                    {machinesError
                      ? community_bots_check_machines_error_desc()
                      : needsMachine
                        ? community_bots_connect_machine_desc()
                        : community_bots_empty_desc()}
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2.5">
                  <div data-onboarding-target="create-bot" className="w-fit">
                    {machinesError && controller.retryMachines ? (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => {
                          trackEmptyStateCtaClick("bots", "machines_error", "retry_machines")
                          controller.retryMachines?.()
                        }}
                        disabled={controller.retryingMachines}
                      >
                        <span>
                          {controller.retryingMachines
                            ? common_state_retrying()
                            : common_action_retry()}
                        </span>
                      </Button>
                    ) : (
                      <Button
                        onClick={() => {
                          if (needsMachine) {
                            trackEmptyStateCtaClick("bots", "no_machine", "connect_machine")
                            controller.openMachines()
                          } else {
                            trackEmptyStateCtaClick("bots", "ready", "create_bot")
                            controller.openCreate()
                          }
                        }}
                        disabled={
                          controller.machinesLoading ||
                          controller.machinesUnknown ||
                          (!needsMachine && controller.isCreateDisabled && !controller.canShowLimit)
                        }
                        data-testid={!needsMachine ? tid.createBot : undefined}
                      >
                        <span>
                          {controller.machinesLoading
                            ? community_bots_checking_machines()
                            : controller.machinesUnknown
                              ? community_bots_machine_status_unknown()
                              : needsMachine
                                ? community_bots_connect_machine()
                                : controller.createLabel}
                        </span>
                      </Button>
                    )}
                  </div>
                  {!machinesError &&
                  !needsMachine &&
                  !controller.machinesLoading &&
                  !controller.machinesUnknown &&
                  controller.openBrowseRoles ? (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        trackEmptyStateCtaClick("bots", "ready", "browse_roles")
                        controller.openBrowseRoles?.()
                      }}
                      disabled={controller.isCreateDisabled && !controller.canShowLimit}
                    >
                      {community_bots_browse_roles()}
                    </Button>
                  ) : null}
                </div>
                {controller.planSummary?.isFounder && (
                  <p className="text-sm text-muted-foreground">
                    {community_bots_list_founder_plan()}
                  </p>
                )}
              </div>
            )}
          </div>
        </ScrollArea>
        {overlays.help}
        {overlays.create}
        {overlays.roles}
        {overlays.installAgent}
        {overlays.billing}
      </div>
    )
  }

  const canUpgradeBots = canUpgradePlan("bot", controller.planSummary, controller.billingOffers)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {backBar}
      <ScrollArea className="min-h-0 flex-1" viewportClassName="scroll-fade-y scroll-fade-4" contentClassName="flex flex-col gap-6 p-6">
        <div data-slot="home-tab-column" className={`${HOME_TAB_COLUMN_CLASS} flex flex-col gap-6`}>
          <header className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h1
                className={
                  onBack
                    ? "text-xl font-medium text-foreground max-sm:sr-only"
                    : "text-xl font-medium text-foreground"
                }
              >
                {agents_preview_my_bots()}
              </h1>
              {!controller.hidePlanSummary ? (
                <BotActiveSummary onViewPlan={controller.viewPlan} summary={controller.planSummary} isFounder={controller.planSummary?.isFounder} />
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {helpButton}
              <div data-onboarding-target="create-bot" className="w-fit">
                <Button
                  onClick={controller.openCreate}
                  disabled={controller.isCreateDisabled && !controller.canShowLimit}
                  data-testid={tid.createBot}
                  title={
                    controller.isCreateDisabled
                      ? canUpgradeBots
                        ? community_bots_limit_reached_upgrade()
                        : community_bots_limit_reached_delete()
                      : undefined
                  }
                >{controller.createLabel}</Button>
              </div>
            </div>
          </header>

          <CapacityUpgradeStrip kind="bot" summary={controller.planSummary} offers={controller.billingOffers} onUpgrade={controller.viewPlan} testId={tid.myBotsCapacityBanner} />

          <Tabs
            value={controller.activeTab ?? "manage"}
            onValueChange={(value) => {
              if (value === "manage" || value === "usage") controller.setActiveTab?.(value)
            }}
            className="flex-1 gap-6"
          >
            <TabsList aria-label={home_demo_my_bots_tabs_aria()} className="shrink-0">
              <TabsTrigger value="manage" data-testid={tid.myBotsTab("manage")}>
                <Bot aria-hidden="true" className="size-4" />
                {home_demo_manage()}
              </TabsTrigger>
              <TabsTrigger
                value="usage"
                data-testid={tid.myBotsTab("usage")}
                onMouseEnter={() => {
                  preloadBotTokenUsagePanel()
                  controller.prefetchUsage?.()
                }}
                onFocus={() => {
                  preloadBotTokenUsagePanel()
                  controller.prefetchUsage?.()
                }}
              >
                <BarChart3 aria-hidden="true" className="size-4" />
                {home_demo_usage()}
              </TabsTrigger>
            </TabsList>
            <TabsContent value="manage" className="flex flex-col gap-4">
              {(() => {
                const statusFilter = controller.statusFilter ?? "all"
                const isBotOnline = (bot: BotListController["bots"][number]) => {
                  const runtime = controller.botRuntimeById?.get(bot.id)
                  const presence = controller.profilesByUserId.get(bot.id)?.presence ?? bot.presence
                  if (bot.isActive === undefined && !runtime) return presence === "online"
                  return resolveOwnedBotOnlineState(
                    bot,
                    presence,
                    runtime,
                    controller.botRuntimeHydrated,
                  ).online
                }
                const onlineBots = controller.bots.filter(isBotOnline).length
                const offlineBots = controller.bots.length - onlineBots
                const filteredGroups = statusFilter === "all"
                  ? controller.groups
                  : controller.groups
                      .map((group) => ({
                        ...group,
                        bots: group.bots.filter((bot) =>
                          statusFilter === "online" ? isBotOnline(bot) : !isBotOnline(bot),
                        ),
                      }))
                      .filter((group) => group.bots.length > 0)
                return (
                  <>
                    {controller.bots.length > 1 && controller.setStatusFilter && (
                      <Tabs
                        value={statusFilter}
                        onValueChange={(value) => {
                          if (value === "all" || value === "online" || value === "offline") {
                            controller.setStatusFilter?.(value)
                          }
                        }}
                        data-slot="bot-status-filter"
                        className="w-fit"
                      >
                        <TabsList size="sm" aria-label={community_bots_list_filter_status_aria()}>
                          {(
                            [
                              { id: "all", label: common_filter_all(), count: controller.bots.length },
                              { id: "online", label: common_status_online(), count: onlineBots },
                              {
                                id: "offline",
                                label: community_shell_daemon_update_status_offline(),
                                count: offlineBots,
                              },
                            ] as const
                          ).map((option) => (
                            <TabsTrigger key={option.id} value={option.id} className="tabular-nums">
                              <span>{option.label}</span>{" "}
                              <TabsCount>{option.count}</TabsCount>
                            </TabsTrigger>
                          ))}
                        </TabsList>
                      </Tabs>
                    )}
                    {filteredGroups.length === 0 ? (
                      <Card className="flex flex-col items-center justify-center gap-2 p-8 text-center">
                        <p className="text-sm font-medium text-foreground">
                          {statusFilter === "online"
                            ? community_bots_list_no_online_title()
                            : community_bots_list_no_offline_title()}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {statusFilter === "online"
                            ? community_bots_list_no_online_desc()
                            : community_bots_list_no_offline_desc()}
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
              {controller.usageLoading && !controller.usageError ? (
                <BotTokenUsageSkeleton />
              ) : controller.usageError ? (
                <Alert
                  variant="error"
                  action={(
                    <Button
                      variant="outline"
                      size="sm"
                      loading={controller.usageLoading}
                      loadingText={common_state_retrying()}
                      onClick={() => controller.retryUsageLoad?.()}
                    >
                      <span>{common_action_retry()}</span>
                    </Button>
                  )}
                >
                  {community_bots_list_token_usage_error()}
                </Alert>
              ) : (
                <BotTokenUsagePanelSlot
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
      {overlays.roles}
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
