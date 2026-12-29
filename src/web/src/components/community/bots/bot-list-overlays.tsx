import { isPresenceOnline } from "@alook/shared"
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
Object.assign(AgentHelpGallery, { displayName: "AgentHelpGallery" })
Object.assign(BotRolesDialog, { displayName: "BotRolesDialog" })
Object.assign(CreateBotSheet, { displayName: "CreateBotSheet" })
Object.assign(EditBotSheet, { displayName: "EditBotSheet" })
Object.assign(BotWebhooksSheet, { displayName: "BotWebhooksSheet" })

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
        title={`Delete ${controller.confirmDelete?.name}?`}
        description="This bot will be removed from every server and stop working right away. Its local memory and workspace files on the connected machine will be permanently deleted. Past messages remain in history with the bot's current name and avatar."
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
        description="All bots on this machine will stop current work and start fresh. Saved memory and tasks stay safe."
        confirmLabel="Restart all"
        confirmTestId="machine-reset-all-confirm"
        onConfirm={controller.resetConfirmedMachine}
      />
    ),
  }
}
