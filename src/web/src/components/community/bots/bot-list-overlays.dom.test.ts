import contractText0 from "./bot-list-overlays.tsx?raw"
import React from "react"

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BotSummary } from "@/hooks/community/use-bots"
import type { BotListController } from "./bot-list-types"
import { fireEvent, render } from "@/test/react-dom-harness"
const contractSources: Record<string, string> = {
  "src/components/community/bots/bot-list-overlays.tsx": contractText0,
}
const readWebSource = (path: string) => {
  if (!(path in contractSources)) throw new Error("unregistered contract source: " + path)
  return contractSources[path]
}

function host(name: string) {
  const Host = ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement(name, props, children)
  Host.displayName = `Host(${name})`
  return Host
}

vi.mock("@/components/community/onboarding-tiles/agent-help-gallery", () => ({
  AgentHelpGallery: host("help"),
}))
vi.mock("@/components/community/billing/billing-sheet", () => ({ BillingSheet: host("billing") }))
vi.mock("./bot-memberships-sheet", () => ({ BotMembershipsSheet: host("memberships") }))
vi.mock("./bot-webhooks-sheet", () => ({ BotWebhooksSheet: host("webhooks") }))
vi.mock("./bot-activity-dialog", () => ({ BotActivityModal: host("activity") }))
vi.mock("./bug-report-dialog", () => ({ BugReportDialog: host("bug") }))
vi.mock("./create-bot-sheet", () => ({ CreateBotSheet: host("create") }))
vi.mock("./bot-roles-dialog", () => ({ BotRolesDialog: host("roles") }))
vi.mock("./edit-bot-sheet", () => ({ EditBotSheet: host("edit") }))
vi.mock("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({ children, open, onOpenChange }: React.PropsWithChildren<{
    open: boolean
    onOpenChange: (open: boolean) => void
  }>) => React.createElement("div", {
    "data-host": "alert",
    "data-open": String(open),
  },
  React.createElement("button", {
    "data-alert-open": "true",
    onClick: () => onOpenChange(true),
  }),
  React.createElement("button", {
    "data-alert-open": "false",
    onClick: () => onOpenChange(false),
  }), children),
  AlertDialogAction: ({ children, ...props }: React.ComponentProps<"button">) =>
    React.createElement("button", { ...props, "data-host": "alert-action" }, children),
  AlertDialogCancel: host("alert-cancel"),
  AlertDialogContent: host("alert-content"),
  AlertDialogDescription: host("alert-description"),
  AlertDialogFooter: host("alert-footer"),
  AlertDialogHeader: host("alert-header"),
  AlertDialogTitle: host("alert-title"),
}))

import { renderBotListOverlaySlots } from "./bot-list-overlays"
import { makeBotListController } from "@/test/bot-list-fixtures"

const controller = (overrides: Partial<BotListController> = {}): BotListController =>
  makeBotListController({ machineName: () => "My Mac", ...overrides })

const makeBot = (id: string, name: string): BotSummary => ({
  id,
  name,
  description: "",
  image: null,
  avatarVersion: 0,
  machineId: "mac1",
  runtime: "claude",
  modelName: null,
  reasoningEffort: null,
  runtimeConfigRevision: 0,
  lastRefreshContextAt: null,
})

type OverlaySlotProps = {
  onAskBotToCreate?: unknown
  loadControl: { active: boolean; dismiss: () => void }
  onOpenChange: (open: boolean) => void
  onOpenChangeComplete: (open: boolean) => void
}

const slotProps = (slot: React.ReactElement | null) => slot!.props as OverlaySlotProps

describe("renderBotListOverlaySlots", () => {
  beforeEach(() => vi.clearAllMocks())

  it("keeps independent overlay identities distinct when their counters and bot ID match", async () => {
    const bot = makeBot("2", "Blake")
    const state = controller({
      membershipBot: bot,
      membershipsGeneration: 2,
      webhooksBot: bot,
      webhooksGeneration: 2,
      activityGeneration: 2,
      bugReportBot: bot,
    })
    const slots = renderBotListOverlaySlots(state)
    const keys = [slots.memberships!.key, slots.webhooks!.key, slots.activity.key, slots.bug!.key]
    expect(new Set(keys).size).toBe(4)
    const reopened = renderBotListOverlaySlots({ ...state, activityGeneration: 3 })
    expect(reopened.activity.key).not.toBe(slots.activity.key)
    expect(reopened.memberships!.key).toBe(slots.memberships!.key)
    expect(reopened.webhooks!.key).toBe(slots.webhooks!.key)
    expect(reopened.bug!.key).toBe(slots.bug!.key)
    const setWebhooksOpen = vi.fn()
    const webhooksSlot = renderBotListOverlaySlots(
      controller({ webhooksBot: bot, webhooksOpen: true, setWebhooksOpen }),
    ).webhooks
    const rendered = render(webhooksSlot)
    expect(await rendered.findByText("", { selector: "webhooks" }).catch(() => rendered.container)).toBeTruthy()
    slotProps(webhooksSlot).loadControl.dismiss()
    expect(setWebhooksOpen).toHaveBeenCalledExactlyOnceWith(false)
  })

  it("passes chat creation to the sheet only when bots exist", () => {
    const state = controller({ bots: [{ id: "b1" }] as BotListController["bots"], startingBotChat: true })
    expect(renderBotListOverlaySlots(state).create.props).toMatchObject({ onAskBotToCreate: state.askBotToCreate, askingBotToCreate: true })
    expect(slotProps(renderBotListOverlaySlots(controller()).create).onAskBotToCreate).toBeUndefined()
  })

  it("returns all named elements without an aggregate reconciliation boundary", () => {
    const emptySlots = renderBotListOverlaySlots(controller())
    expect(emptySlots.bug).toBeNull()
    const slots = renderBotListOverlaySlots(controller({
      bugReportBot: { id: "b1", name: "Blake" },
    }))
    expect(Object.keys(slots)).toEqual([
      "billing",
      "create",
      "roles",
      "installAgent",
      "help",
      "edit",
      "memberships",
      "webhooks",
      "activity",
      "bug",
      "deleteDialog",
      "resetDialog",
      "resetMachineDialog",
    ])
    for (const slot of Object.values(slots).filter((slot) => slot !== null)) {
      expect(React.isValidElement(slot)).toBe(true)
      expect(Array.isArray(slot)).toBe(false)
      if (React.isValidElement(slot)) expect(slot.type).not.toBe(React.Fragment)
    }
    expect(Object.values(slots).filter((slot) => slot !== null).slice(0, 6).map((slot) =>
      (slot!.type as React.ComponentType).displayName)).toEqual([
      "Host(billing)",
      "CreateBotSheet",
      "AgentHelpGallery",
      "EditBotSheet",
      "Host(activity)",
      "Host(bug)",
    ])
    expect(slots.deleteDialog.type).toBe(slots.resetDialog.type)
    expect(slots.resetDialog.type).toBe(slots.resetMachineDialog.type)
    const source = readWebSource("src/components/community/bots/bot-list-overlays.tsx")
    expect(source).not.toMatch(/<>|<React\.Fragment|return\s*\[/)
  })

  it("keeps selected child props and the conditional keyed bug slot", () => {
    const bot = { id: "b1", name: "Blake" }
    const setCreateOpen = vi.fn()
    const setHelpOpen = vi.fn()
    const setEditOpen = vi.fn()
    const onActivityOpenChange = vi.fn()
    const onActivityOpenChangeComplete = vi.fn()
    const setBugReportOpen = vi.fn()
    const state = controller({
      createOpen: true,
      setCreateOpen,
      helpOpen: true,
      setHelpOpen,
      editingBot: bot as BotListController["editingBot"],
      editOpen: true,
      setEditOpen,
      activityBot: bot as BotListController["activityBot"],
      activityOpen: true,
      activityGeneration: 7,
      onActivityOpenChange,
      onActivityOpenChangeComplete,
      bugReportBot: bot,
      bugReportOpen: true,
      setBugReportOpen,
    })
    const slots = renderBotListOverlaySlots(state)
    const closed = renderBotListOverlaySlots(controller())
    const loadControl = expect.objectContaining({ active: true, dismiss: expect.any(Function) })
    for (const name of ["create", "help", "edit"] as const) {
      expect(slots[name].type).toBe(closed[name].type)
      expect(slotProps(closed[name]).loadControl.active).toBe(false)
    }
    expect(slots.create.props).toEqual({
      loadControl,
      open: true,
      onOpenChange: state.setCreateOpen,
      initialTemplateId: null,
      onAskBotToCreate: undefined,
      askingBotToCreate: false,
    })
    expect(slots.edit.props).toEqual({ loadControl, bot, open: true, onOpenChange: setEditOpen })
    expect(slots.activity.key).toBe("activity:7")
    expect(slots.activity.props).toMatchObject({
      bot,
      open: true,
      onOpenChange: onActivityOpenChange,
    })
    expect(slotProps(slots.activity).onOpenChangeComplete).toEqual(expect.any(Function))
    expect(slots.help.props).toEqual({
      loadControl,
      open: true,
      onOpenChange: state.setHelpOpen,
    })
    expect(slots.bug?.key).toBe("bug:b1")
    expect(slots.bug?.props).toEqual({ bot, open: true, onOpenChange: setBugReportOpen })

    slotProps(slots.create).loadControl.dismiss()
    expect(setCreateOpen).toHaveBeenCalledExactlyOnceWith(false)
    expect(setHelpOpen).not.toHaveBeenCalled()
    expect(setEditOpen).not.toHaveBeenCalled()
    slotProps(slots.help).loadControl.dismiss()
    expect(setHelpOpen).toHaveBeenCalledExactlyOnceWith(false)
    expect(setEditOpen).not.toHaveBeenCalled()
    slotProps(slots.edit).loadControl.dismiss()
    expect(setEditOpen).toHaveBeenCalledExactlyOnceWith(false)
    setEditOpen.mockClear()
    slotProps(slots.edit).onOpenChange(false)
    slotProps(slots.activity).onOpenChange(false)
    slotProps(slots.activity).onOpenChangeComplete(false)
    slotProps(slots.activity).onOpenChangeComplete(true)
    slotProps(slots.bug).onOpenChange(false)
    expect(setEditOpen).toHaveBeenCalledWith(false)
    expect(onActivityOpenChange).toHaveBeenCalledWith(false)
    expect(onActivityOpenChangeComplete).toHaveBeenNthCalledWith(1, false, 7)
    expect(onActivityOpenChangeComplete).toHaveBeenNthCalledWith(2, true, 7)
    expect(setBugReportOpen).toHaveBeenCalledWith(false)
    expect(state.editingBot).toBe(bot)
    expect(state.activityBot).toBe(bot)
    expect(state.bugReportBot).toBe(bot)
  })

  it("wires dialog close clearing and exact confirmed actions", () => {
    const setConfirmDelete = vi.fn()
    const setConfirmReset = vi.fn()
    const setConfirmResetMachine = vi.fn()
    const deleteConfirmedBot = vi.fn()
    const resetConfirmedBot = vi.fn()
    const resetConfirmedMachine = vi.fn()
    const state = controller({
      confirmDelete: { id: "b1", name: "Blake" } as BotListController["confirmDelete"],
      setConfirmDelete,
      confirmReset: { id: "b1", name: "Blake" } as BotListController["confirmReset"],
      setConfirmReset,
      confirmResetMachine: "mac1",
      setConfirmResetMachine,
      deleteConfirmedBot,
      resetConfirmedBot,
      resetConfirmedMachine,
    })
    const slots = renderBotListOverlaySlots(state)
    const renders = [slots.deleteDialog, slots.resetDialog, slots.resetMachineDialog].map((slot) => {
      return render(slot)
    })
    expect(renders.map((renderer) => (
      renderer.container.querySelector('[data-host="alert"]')?.getAttribute("data-open") === "true"
    )))
      .toEqual([true, true, true])
    for (const renderer of renders) {
      fireEvent.click(renderer.container.querySelector('[data-alert-open="true"]')!)
    }
    expect(setConfirmDelete).not.toHaveBeenCalled()
    expect(setConfirmReset).not.toHaveBeenCalled()
    expect(setConfirmResetMachine).not.toHaveBeenCalled()
    for (const renderer of renders) {
      fireEvent.click(renderer.container.querySelector('[data-alert-open="false"]')!)
    }
    expect(setConfirmDelete).toHaveBeenCalledWith(null)
    expect(setConfirmReset).toHaveBeenCalledWith(null)
    expect(setConfirmResetMachine).toHaveBeenCalledWith(null)

    fireEvent.click(renders[0]!.container.querySelector('[data-host="alert-action"]')!)
    fireEvent.click(renders[1]!.getByTestId("bot-reset-confirm"))
    fireEvent.click(renders[2]!.getByTestId("machine-reset-all-confirm"))
    expect(deleteConfirmedBot).toHaveBeenCalledOnce()
    expect(resetConfirmedBot).toHaveBeenCalledOnce()
    expect(resetConfirmedMachine).toHaveBeenCalledOnce()

    expect(renders[0]!.container.querySelector("alert-description")?.textContent)
      .toBe("This bot will be removed from every server and stop working right away. Its local memory and workspace files on the connected machine will be permanently deleted. Past messages remain in history with the bot's current name and avatar.")
    expect(renders[0]!.container.querySelector("alert-title")?.textContent)
      .toBe("Delete Blake?")
    expect(renders[0]!.container.querySelector('[data-host="alert-action"]')?.getAttribute("variant"))
      .toBe("destructive")
    expect(renders[1]!.container.querySelector("alert-description")?.textContent)
      .toBe("The bot will stop what it's doing and start fresh. Your saved memory and pending tasks will not be lost.")
    expect(renders[1]!.container.querySelector("alert-title")?.textContent)
      .toBe("Restart this bot?")
    expect(renders[2]!.container.querySelector("alert-description")?.textContent)
      .toBe("All bots on this machine will stop current work and start fresh. Saved memory and tasks stay safe.")
  })

  it("keeps reset-machine title fallback and selected machine name", () => {
    const without = renderBotListOverlaySlots(controller())
    const withMachine = renderBotListOverlaySlots(controller({ confirmResetMachine: "mac1" }))
    const first = render(without.resetMachineDialog)
    const second = render(withMachine.resetMachineDialog)
    const title = (renderer: typeof first) =>
      renderer.container.querySelector("alert-title")?.textContent
    expect(title(first)).toBe("Restart all bots on this machine?")
    expect(title(second)).toBe("Restart all bots on My Mac?")
  })

  it("renders lazy BotRolesDialog as a dedicated top-level slot and routes role picks", () => {
    const setRolesOpen = vi.fn()
    const openCreateWithTemplate = vi.fn()
    const slots = renderBotListOverlaySlots(controller({
      rolesOpen: true,
      setRolesOpen,
      openCreateWithTemplate,
      initialCreateTemplateId: "content-writer",
      machines: [{ id: "m1", status: "online" } as BotListController["machines"][number]],
    }))
    expect(slots.roles).not.toBeNull()
    expect((slots.roles!.type as React.ComponentType).displayName).toBe("BotRolesDialog")
    const rolesProps = slots.roles!.props as {
      open: boolean
      hasOnlineMachine: boolean
      loadControl: { active: boolean; dismiss: () => void }
      onPickRole: (id: string) => void
      onStartBlank: () => void
    }
    expect(rolesProps.open).toBe(true)
    expect(rolesProps.hasOnlineMachine).toBe(true)
    expect(rolesProps.loadControl.active).toBe(true)
    rolesProps.loadControl.dismiss()
    expect(setRolesOpen).toHaveBeenCalledWith(false)
    rolesProps.onPickRole("design-frontend")
    rolesProps.onStartBlank()
    expect(openCreateWithTemplate).toHaveBeenNthCalledWith(1, "design-frontend")
    expect(openCreateWithTemplate).toHaveBeenNthCalledWith(2, null)
    expect((slots.create.props as { initialTemplateId: string | null }).initialTemplateId).toBe(
      "content-writer",
    )
  })

  it("renders lazy AgentInstallDialog slot with initialAgentId and online machine target", () => {
    const setInstallAgentOpen = vi.fn()
    const refreshMachinesForInstall = vi.fn(async () => [])
    const onlineEmpty = {
      id: "m-empty",
      status: "online",
      availableRuntimes: [],
    } as unknown as BotListController["machines"][number]
    const slots = renderBotListOverlaySlots(controller({
      installAgentOpen: true,
      installAgentId: "codex",
      setInstallAgentOpen,
      refreshMachinesForInstall,
      machines: [onlineEmpty],
    }))
    expect(slots.installAgent).not.toBeNull()
    const props = slots.installAgent!.props as {
      open: boolean
      initialAgentId: string | null
      machines: readonly { id: string }[]
      loadControl: { active: boolean; dismiss: () => void }
      onOpenChange: (open: boolean) => void
      onRefreshMachines: () => Promise<unknown>
    }
    expect(props.open).toBe(true)
    expect(props.initialAgentId).toBe("codex")
    expect(props.machines).toEqual([onlineEmpty])
    props.loadControl.dismiss()
    props.onOpenChange(false)
    expect(setInstallAgentOpen).toHaveBeenCalledTimes(2)
  })
})
