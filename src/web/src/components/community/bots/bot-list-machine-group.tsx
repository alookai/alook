import { community_bots_list_actions_tooltip } from "#paraglide/messages/community_bots_list_actions_tooltip"
import { community_bots_list_activate } from "#paraglide/messages/community_bots_list_activate"
import {
  community_bots_list_activation_unknown,
} from "#paraglide/messages/community_bots_list_activation_unknown"
import { community_bots_list_bring_online } from "#paraglide/messages/community_bots_list_bring_online"
import { community_bots_list_collapse_machine } from "#paraglide/messages/community_bots_list_collapse_machine"
import { community_bots_list_deactivate } from "#paraglide/messages/community_bots_list_deactivate"
import { community_bots_list_expand_machine } from "#paraglide/messages/community_bots_list_expand_machine"
import { community_bots_list_report_problem } from "#paraglide/messages/community_bots_list_report_problem"
import { community_bots_list_restart_all } from "#paraglide/messages/community_bots_list_restart_all"
import {
  community_bots_local_triggers_delete_action,
} from "#paraglide/messages/community_bots_local_triggers_delete_action"
import { community_bots_memberships_title } from "#paraglide/messages/community_bots_memberships_title"
import { community_machines_action_restart } from "#paraglide/messages/community_machines_action_restart"
import {
  community_messages_bot_error_view_activity,
} from "#paraglide/messages/community_messages_bot_error_view_activity"
import { home_demo_chat } from "#paraglide/messages/home_demo_chat"
import { home_demo_edit } from "#paraglide/messages/home_demo_edit"
import { home_demo_triggers } from "#paraglide/messages/home_demo_triggers"
import { Network, Activity, ChevronDown, Link2, Monitor, MoreVertical, RotateCcw } from "@/components/icons/lucide";
import { isPresenceOnline } from "@alook/shared"
import { animateExpandReveal } from "@/hooks/use-surface-continuity-motion"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import { resolveOwnedBotOnlineState } from "@/lib/community/bots/bot-activity-status"
import { BotCardView } from "./bot-card-view"
import { MachineQuotaSummary } from "./bot-quota-summary"
import type { BotListController, BotMachineGroup } from "./bot-list-types"

function BotActionsMenuTrigger() {
  return (
    <Tooltip>
      <DropdownMenuTrigger
        render={
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                aria-label={community_bots_list_actions_tooltip()}
                className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <MoreVertical className="size-4" />
              </Button>
            }
          />
        }
      />
      <TooltipContent>{community_bots_list_actions_tooltip()}</TooltipContent>
    </Tooltip>
  )
}

export function renderBotMachineGroup(
  { machineId, machine, bots }: BotMachineGroup,
  controller: BotListController,
) {
  const machineOnline = isPresenceOnline(machine?.status)
  const collapsed = controller.collapsedMachines.has(machineId)
  const label = controller.machineName(machineId)
  return (
    <div
      key={machineId}
      ref={(element) => {
        controller.groupRefs.current[machineId] = element
      }}
      className={[
        "flex flex-col gap-3 rounded-lg p-1 transition-colors duration-500",
        controller.highlightId === machineId ? "bg-primary/5 ring-2 ring-primary/40" : "",
      ].join(" ")}
    >
      <div className="flex flex-col gap-1 px-1">
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="flex min-w-0 items-center gap-2 rounded-md text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            aria-expanded={!collapsed}
            aria-label={
              collapsed
                ? community_bots_list_expand_machine({ machine: label })
                : community_bots_list_collapse_machine({ machine: label })
            }
            onClick={() => {
              const expanding = collapsed
              controller.setCollapsedMachines((current) => {
                const next = new Set(current)
                if (next.has(machineId)) next.delete(machineId)
                else next.add(machineId)
                return next
              })
              if (expanding) {
                requestAnimationFrame(() => {
                  const cards = controller.groupRefs.current[machineId]?.querySelector<HTMLElement>("[data-bot-machine-cards]")
                  animateExpandReveal(cards ?? null)
                })
              }
            }}
          >
            <ChevronDown
              className={`size-3 shrink-0 text-muted-foreground transition-transform duration-180 ease-out motion-reduce:transition-none ${collapsed ? "-rotate-90" : ""}`}
            />
            <Monitor className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate font-mono text-xs font-medium text-muted-foreground">
              {label}
            </span>
            <span
              className={[
                "inline-block size-1.5 shrink-0 rounded-full",
                machine?.status === undefined ? "bg-muted-foreground" : machineOnline ? "bg-status-online" : "bg-status-offline",
              ].join(" ")}
            />
          </button>
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto h-7 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => controller.setConfirmResetMachine(machineId)}
          >
            <RotateCcw className="size-3.5" />
            {community_bots_list_restart_all()}
          </Button>
        </div>
        <div className="pl-5">
          <MachineQuotaSummary machineId={machineId} entries={machine?.quota} />
        </div>
      </div>
      <div data-bot-machine-cards="" className="flex flex-col gap-3" hidden={collapsed}>
        {bots.map((bot) => {
          const { online, statusKnown } = resolveOwnedBotOnlineState(
            bot,
            controller.profilesByUserId.get(bot.id)?.presence,
            controller.botRuntimeById?.get(bot.id),
            controller.botRuntimeHydrated,
          )
          const activePending = controller.pendingActiveBotIds.has(bot.id)
          return (
            <BotCardView
              key={bot.id}
              bot={bot}
              online={online === true}
              statusKnown={statusKnown}
              contextUsage={online ? controller.botContextUsageById?.get(bot.id) ?? null : null}
              onClick={() => { void controller.chatWithBot(bot) }}
              statusAction={statusKnown && (!bot.isActive || (!online && machine?.status !== undefined)) && (
                <Button
                  size="sm"
                  variant={bot.isActive ? "default" : "outline"}
                  className="h-6 shrink-0 px-2 text-xs"
                  disabled={!bot.isActive && activePending}
                  aria-busy={!bot.isActive && activePending || undefined}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (!bot.isActive) {
                      void controller.setBotActive(bot, true)
                    } else if (machine) {
                      controller.bringMachineOnline(machine.id)
                    }
                  }}
                >
                  {bot.isActive ? community_bots_list_bring_online() : community_bots_list_activate()}
                </Button>
              )}
              actions={(
                <DropdownMenu>
                  <BotActionsMenuTrigger />
                  <DropdownMenuContent
                    align="end"
                    className="w-auto min-w-36 max-w-56"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <DropdownMenuItem onClick={() => controller.chatWithBot(bot)}>
                      <span className="size-4" aria-hidden /> {home_demo_chat()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-testid={tid.botMembershipsMenu(bot.id)}
                      onClick={() => controller.openMemberships(bot)}
                    >
                      <Network className="size-4" /> {community_bots_memberships_title()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-testid={tid.botWebhooksMenu(bot.id)}
                      onClick={() => controller.openWebhooks(bot)}
                    >
                      <Link2 className="size-4" /> {home_demo_triggers()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => controller.openActivity(bot)}
                    >
                      <Activity className="size-4" /> {community_messages_bot_error_view_activity()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={() => {
                        controller.setEditingBot(bot)
                        controller.setEditOpen(true)
                      }}
                    >
                      <span className="size-4" aria-hidden /> {home_demo_edit()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-testid={`bot-reset-session-item`}
                      onClick={() => controller.setConfirmReset(bot)}
                    >
                      <RotateCcw className="size-4" /> {community_machines_action_restart()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-testid={tid.botReportProblemItem}
                      onClick={() => {
                        controller.setBugReportBot({ id: bot.id, name: bot.name })
                        controller.setBugReportOpen(true)
                      }}
                    >
                      <span className="size-4" aria-hidden /> {community_bots_list_report_problem()}
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      data-testid={tid.botActive(bot.id)}
                      disabled={activePending || bot.isActive === undefined}
                      aria-busy={activePending || undefined}
                      onClick={() => { void controller.setBotActive(bot, !bot.isActive) }}
                    >
                      <span className="size-4" aria-hidden />{" "}
                      <span>
                        {bot.isActive === undefined
                          ? community_bots_list_activation_unknown()
                          : bot.isActive
                            ? community_bots_list_deactivate()
                            : community_bots_list_activate()}
                      </span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => controller.setConfirmDelete(bot)}
                    >
                      <span className="size-4" aria-hidden /> {community_bots_local_triggers_delete_action()}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            />
          )
        })}
      </div>
    </div>
  )
}
