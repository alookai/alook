import { isPresenceOnline } from "@alook/shared"
import { community_bots_delete_confirm_desc } from "#paraglide/messages/community_bots_delete_confirm_desc"
import { community_bots_list_restart_all } from "#paraglide/messages/community_bots_list_restart_all"
import { community_bots_list_restart_all_desc } from "#paraglide/messages/community_bots_list_restart_all_desc"
import { community_bots_list_restart_all_title } from "#paraglide/messages/community_bots_list_restart_all_title"
import { community_bots_list_restart_desc } from "#paraglide/messages/community_bots_list_restart_desc"
import { community_bots_list_restart_title } from "#paraglide/messages/community_bots_list_restart_title"
import {
  community_bots_local_triggers_delete_action,
} from "#paraglide/messages/community_bots_local_triggers_delete_action"
import {
  community_bots_local_triggers_delete_title,
} from "#paraglide/messages/community_bots_local_triggers_delete_title"
import { community_machines_action_restart } from "#paraglide/messages/community_machines_action_restart"
import { community_machines_this_computer } from "#paraglide/messages/community_machines_this_computer"
import { overlayLoad } from "@/lib/overlay-load"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"

const AgentHelpGallery = createPreloadableLazy(
  () => import("@/components/community/onboarding-tiles/agent-help-gallery").then((m) => m.AgentHelpGallery),
).Component
const BotRolesDialog = createPreloadableLazy(
  () => import("./bot-roles-dialog").then((m) => m.BotRolesDialog),
).Component
const CreateBotSheet = createPreloadableLazy(
  () => import("./create-bot-sheet").then((m) => m.CreateBotSheet),
).Component
const EditBotSheet = createPreloadableLazy(
  () => import("./edit-bot-sheet").then((m) => m.EditBotSheet),
).Component
const BotWebhooksSheet = createPreloadableLazy(
  () => import("./bot-webhooks-sheet").then((m) => m.BotWebhooksSheet),
).Component
const AgentInstallDialog = createPreloadableLazy(
  () => import("../shell/desktop-onboarding-dialog").then((m) => m.AgentInstallDialog),
).Component
Object.assign(AgentHelpGallery, { displayName: "AgentHelpGallery" })
Object.assign(BotRolesDialog, { displayName: "BotRolesDialog" })
Object.assign(CreateBotSheet, { displayName: "CreateBotSheet" })
Object.assign(EditBotSheet, { displayName: "EditBotSheet" })
Object.assign(BotWebhooksSheet, { displayName: "BotWebhooksSheet" })
Object.assign(AgentInstallDialog, { displayName: "AgentInstallDialog" })

import { BotMembershipsSheet } from "./bot-memberships-sheet"
import { BotActivityModal } from "./bot-activity-dialog"
import { BugReportDialog } from "./bug-report-dialog"
import type { BotListController, BotListOverlaySlots } from "./bot-list-types"
import { BillingSheet } from "@/components/community/billing/billing-sheet"

export function renderBotListOverlaySlots(
  controller: BotListController,
): BotListOverlaySlots {
  return {
    billing: <BillingSheet open={controller.billingOpen && controller.canShowLimit} onOpenChange={controller.setBillingOpen} summary={controller.planSummary} offers={controller.billingOffers} onViewPlan={controller.viewPlan} />,
    create: (
      <CreateBotSheet
        loadControl={overlayLoad(() => controller.setCreateOpen(false), controller.createOpen)}
        open={controller.createOpen}
        onOpenChange={controller.setCreateOpen}
        initialTemplateId={controller.initialCreateTemplateId ?? null}
        onAskBotToCreate={controller.bots.length ? controller.askBotToCreate : undefined}
        askingBotToCreate={controller.startingBotChat}
      />
    ),
    roles: controller.setRolesOpen ? (
      <BotRolesDialog
        loadControl={overlayLoad(() => controller.setRolesOpen?.(false), Boolean(controller.rolesOpen))}
        open={Boolean(controller.rolesOpen)}
        onOpenChange={controller.setRolesOpen}
        hasOnlineMachine={controller.machines.some((machine) => isPresenceOnline(machine.status))}
        onPickRole={(id) => controller.openCreateWithTemplate?.(id)}
        onStartBlank={() => controller.openCreateWithTemplate?.(null)}
      />
    ) : null,
    installAgent: controller.setInstallAgentOpen ? (
      <AgentInstallDialog
        loadControl={overlayLoad(
          () => controller.setInstallAgentOpen?.(false),
          Boolean(controller.installAgentOpen),
        )}
        open={Boolean(controller.installAgentOpen)}
        onOpenChange={controller.setInstallAgentOpen}
        initialAgentId={controller.installAgentId ?? null}
        machines={controller.machines}
        onRefreshMachines={controller.refreshMachinesForInstall}
      />
    ) : null,
    help: (
      <AgentHelpGallery loadControl={overlayLoad(() => controller.setHelpOpen(false), controller.helpOpen)} open={controller.helpOpen} onOpenChange={controller.setHelpOpen} />
    ),
    edit: (
      <EditBotSheet loadControl={overlayLoad(() => controller.setEditOpen(false), controller.editOpen)}
        bot={controller.editingBot}
        open={controller.editOpen}
        onOpenChange={controller.setEditOpen}
      />
    ),
    memberships: controller.membershipBot ? <BotMembershipsSheet key={`memberships:${controller.membershipsGeneration}`} bot={controller.membershipBot} open={controller.membershipsOpen} onOpenChange={controller.setMembershipsOpen} /> : null,
    webhooks: controller.webhooksBot ? (
      <BotWebhooksSheet
        key={`webhooks:${controller.webhooksGeneration}`}
        loadControl={overlayLoad(() => controller.setWebhooksOpen(false), controller.webhooksOpen)}
        bot={controller.webhooksBot}
        open={controller.webhooksOpen}
        onOpenChange={controller.setWebhooksOpen}
        pendingGmailOAuth={controller.pendingGmailOAuth}
        onConsumeGmailOAuth={controller.consumeGmailOAuth}
      />
    ) : null,
    activity: (
      <BotActivityModal
        key={`activity:${controller.activityGeneration}`}
        bot={controller.activityBot}
        open={controller.activityOpen}
        onOpenChange={controller.onActivityOpenChange}
        onOpenChangeComplete={(open) => controller.onActivityOpenChangeComplete(
          open,
          controller.activityGeneration,
        )}
      />
    ),
    bug: controller.bugReportBot ? (
      <BugReportDialog
        key={`bug:${controller.bugReportBot.id}`}
        bot={controller.bugReportBot}
        open={controller.bugReportOpen}
        onOpenChange={controller.setBugReportOpen}
      />
    ) : null,
    deleteDialog: (
      <ConfirmDialog
        alert
        open={!!controller.confirmDelete}
        onOpenChange={(open) => !open && controller.setConfirmDelete(null)}
        title={community_bots_local_triggers_delete_title({
          name: controller.confirmDelete?.name ?? "",
        })}
        description={community_bots_delete_confirm_desc()}
        confirmLabel={community_bots_local_triggers_delete_action()}
        onConfirm={controller.deleteConfirmedBot}
      />
    ),
    resetDialog: (
      <ConfirmDialog
        alert
        open={!!controller.confirmReset}
        onOpenChange={(open) => !open && controller.setConfirmReset(null)}
        title={community_bots_list_restart_title()}
        description={community_bots_list_restart_desc()}
        confirmLabel={community_machines_action_restart()}
        confirmTestId="bot-reset-confirm"
        onConfirm={controller.resetConfirmedBot}
      />
    ),
    resetMachineDialog: (
      <ConfirmDialog
        alert
        open={!!controller.confirmResetMachine}
        onOpenChange={(open) => !open && controller.setConfirmResetMachine(null)}
        title={community_bots_list_restart_all_title({
          machine: controller.confirmResetMachine
            ? controller.machineName(controller.confirmResetMachine)
            : community_machines_this_computer(),
        })}
        description={community_bots_list_restart_all_desc()}
        confirmLabel={community_bots_list_restart_all()}
        confirmTestId="machine-reset-all-confirm"
        onConfirm={controller.resetConfirmedMachine}
      />
    ),
  }
}
