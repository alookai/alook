import dynamic from "next/dynamic"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"

const AgentHelpGallery = dynamic(
  () => import("@/components/community/onboarding-tiles/agent-help-gallery").then((m) => m.AgentHelpGallery),
  { loading: () => null },
)
AgentHelpGallery.displayName = "AgentHelpGallery"
const CreateBotSheet = dynamic(
  () => import("./create-bot-sheet").then((m) => m.CreateBotSheet),
  { loading: () => null },
)
CreateBotSheet.displayName = "CreateBotSheet"
const EditBotSheet = dynamic(
  () => import("./edit-bot-sheet").then((m) => m.EditBotSheet),
  { loading: () => null },
)
EditBotSheet.displayName = "EditBotSheet"
import { BotMembershipsSheet } from "./bot-memberships-sheet"
import { BotWebhooksSheet } from "./bot-webhooks-sheet"
import { BotActivityModal } from "./bot-activity-dialog"
import { BugReportDialog } from "./bug-report-dialog"
import type { BotListController, BotListOverlaySlots } from "./bot-list-types"
import { BillingSheet } from "@/components/community/billing/billing-sheet"

export function renderBotListOverlaySlots(
  controller: BotListController,
): BotListOverlaySlots {
  return {
    billing: <BillingSheet open={controller.billingOpen && controller.canShowLimit} onOpenChange={controller.setBillingOpen} limit={controller.planSummary?.limit ?? 0} onViewPlan={controller.viewPlan} />,
    create: (
      <CreateBotSheet
        open={controller.createOpen}
        onOpenChange={controller.setCreateOpen}
        onAskBotToCreate={controller.bots.length ? controller.askBotToCreate : undefined}
        askingBotToCreate={controller.startingBotChat}
      />
    ),
    help: (
      <AgentHelpGallery open={controller.helpOpen} onOpenChange={controller.setHelpOpen} />
    ),
    edit: (
      <EditBotSheet
        bot={controller.editingBot}
        open={controller.editOpen}
        onOpenChange={controller.setEditOpen}
      />
    ),
    memberships: controller.membershipBot ? <BotMembershipsSheet key={`memberships:${controller.membershipsGeneration}`} bot={controller.membershipBot} open={controller.membershipsOpen} onOpenChange={controller.setMembershipsOpen} /> : null,
    webhooks: controller.webhooksBot ? <BotWebhooksSheet key={`webhooks:${controller.webhooksGeneration}`} bot={controller.webhooksBot} open={controller.webhooksOpen} onOpenChange={controller.setWebhooksOpen} /> : null,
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
        title={`Delete ${controller.confirmDelete?.name}?`}
        description="This bot will be removed from every server and stop working right away. Past messages remain in history with the bot's current name and avatar."
        confirmLabel="Delete"
        onConfirm={controller.deleteConfirmedBot}
      />
    ),
    resetDialog: (
      <ConfirmDialog
        alert
        open={!!controller.confirmReset}
        onOpenChange={(open) => !open && controller.setConfirmReset(null)}
        title="Restart this bot?"
        description="The bot will stop what it's doing and start fresh. Your saved memory and pending tasks will not be lost."
        confirmLabel="Restart"
        confirmTestId="bot-reset-confirm"
        onConfirm={controller.resetConfirmedBot}
      />
    ),
    resetMachineDialog: (
      <ConfirmDialog
        alert
        open={!!controller.confirmResetMachine}
        onOpenChange={(open) => !open && controller.setConfirmResetMachine(null)}
        title={`Restart all bots on ${controller.confirmResetMachine ? controller.machineName(controller.confirmResetMachine) : "this machine"}?`}
        description="Every bot on this machine will start a fresh session. Any that aren't currently running will wake up too."
        confirmLabel="Restart all"
        confirmTestId="machine-reset-all-confirm"
        onConfirm={controller.resetConfirmedMachine}
      />
    ),
  }
}
