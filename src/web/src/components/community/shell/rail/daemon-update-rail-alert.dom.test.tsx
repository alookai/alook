import { afterEach, describe, expect, it, vi } from "vitest"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { RAIL_DOCK_TID } from "@/lib/community/rail/rail-dock-preference"
import { fireEvent, render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import type { UserBarUpdateState } from "../user-bar/user-bar-extension-state"
import { DaemonUpdatePanel, DaemonUpdateRailAlert } from "./daemon-update-rail-alert"
import { RailLowerMenuView } from "./rail-status-dock"

const mocks = vi.hoisted(() => ({
  isMobile: false,
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.isMobile }))
afterEach(() => {
  mocks.isMobile = false
})

function makeUpdate(values: Partial<UserBarUpdateState> = {}): UserBarUpdateState {
  return {
    phase: "available",
    targetMachineIds: ["machine-1"],
    acceptedMachineIds: [],
    failedMachineIds: [],
    pendingMachineIds: [],
    ...values,
  }
}

const machines = [{
  id: "machine-1",
  hostname: "studio-mac",
  displayName: "Studio Mac",
  platform: "darwin",
  arch: "arm64",
  osRelease: "26.0",
  daemonVersion: "0.1.34",
  lastSeenAt: null,
  status: "online" as const,
  availableRuntimes: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}]

function makeMachine(
  id: string,
  overrides: Partial<MachineSummary> = {},
): MachineSummary {
  return {
    ...machines[0]!,
    id,
    ...overrides,
  }
}

describe("DaemonUpdatePanel", () => {
  it.each([
    [["machine-1"], "Update Alook on your machine to get the latest improvements."],
    [["machine-1", "machine-2"], "Update Alook on your machines to get the latest improvements."],
  ])("renders initial update copy and Ready machine entity rows for %o", (targetMachineIds, description) => {
    const list = targetMachineIds.length === 1
      ? machines
      : [
          machines[0]!,
          makeMachine("machine-2", { hostname: "linux-build-box.local", displayName: "Linux Build Box" }),
        ]
    render(
      <DaemonUpdatePanel
        update={makeUpdate({ targetMachineIds })}
        eligibleMachines={list}
        onRequestUpdate={vi.fn()}
      />,
    )

    const heading = screen.getByRole("heading", { name: "Machine update available" })
    expect(heading.querySelector("svg")).toBeNull()
    expect(screen.getByText(description)).toHaveClass("text-muted-foreground")

    const rows = screen.getByTestId(tid.daemonUpdateNotice).querySelectorAll("[data-slot='daemon-update-machine-row']")
    expect(rows).toHaveLength(list.length)
    for (const row of rows) {
      expect(row.querySelector("[data-slot='daemon-update-machine-name']")).toHaveClass("text-foreground")
      expect(row.querySelector("[data-slot='daemon-update-machine-status']")).toHaveTextContent("Ready")
    }
    expect(screen.getByText("Studio Mac")).toBeInTheDocument()
    expect(screen.getByTestId(tid.daemonUpdateAction)).toBeEnabled()
  })

  it("renders a single updating hostname as a primary-foreground entity row with Updating status", () => {
    const hostMachine = makeMachine("machine-host", {
      displayName: "",
      hostname: "Studio-MacBook-Pro.local",
    })
    render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "updating",
          targetMachineIds: [hostMachine.id],
          acceptedMachineIds: [hostMachine.id],
        })}
        eligibleMachines={[hostMachine]}
        onRequestUpdate={vi.fn()}
      />,
    )

    const notice = screen.getByTestId(tid.daemonUpdateNotice)
    const heading = screen.getByRole("heading", { name: "Updating machines" })
    expect(heading.querySelector("svg")).toBeNull()
    expect(screen.getByText(/disappear once finished/)).toHaveClass("text-muted-foreground")
    const nameEl = notice.querySelector("[data-slot='daemon-update-machine-name']")
    expect(nameEl).toHaveTextContent("Studio-MacBook-Pro.local")
    expect(nameEl).toHaveClass("text-foreground", "font-medium")
    expect(nameEl).not.toHaveClass("text-muted-foreground")
    expect(notice.querySelector("[data-slot='daemon-update-machine-status']")).toHaveTextContent("Updating")
    expect(screen.queryByTestId(tid.daemonUpdateAction)).not.toBeInTheDocument()

    const pluralUpdating = render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "updating",
          targetMachineIds: ["machine-1", "machine-2"],
          acceptedMachineIds: ["machine-1", "machine-2"],
        })}
        eligibleMachines={[
          machines[0]!,
          makeMachine("machine-2", { hostname: "box-2.local", displayName: "Box 2" }),
        ]}
        onRequestUpdate={vi.fn()}
      />,
    )
    expect(pluralUpdating.getByText(/2 machines are updating\./)).toBeInTheDocument()
    pluralUpdating.unmount()
  })

  it("renders mixed Updating and Ready machine rows with an enabled Update button", () => {
    const list = [
      machines[0]!,
      makeMachine("machine-2", { hostname: "linux-build-box.local", displayName: "Linux Build Box" }),
    ]
    render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "updating",
          targetMachineIds: ["machine-1", "machine-2"],
          pendingMachineIds: ["machine-1"],
        })}
        eligibleMachines={list}
        onRequestUpdate={vi.fn()}
      />,
    )

    expect(screen.getByText("1 machine is updating. 1 machine is ready to update.")).toBeInTheDocument()
    const rows = screen.getByTestId(tid.daemonUpdateNotice).querySelectorAll("[data-slot='daemon-update-machine-row']")
    expect(rows[0]).toHaveTextContent("Studio Mac")
    expect(rows[0]).toHaveTextContent("Updating")
    expect(rows[1]).toHaveTextContent("Linux Build Box")
    expect(rows[1]).toHaveTextContent("Ready")
    expect(screen.getByTestId(tid.daemonUpdateAction)).toHaveTextContent("Update")
    expect(screen.getByTestId(tid.daemonUpdateAction)).toBeEnabled()
  })

  it("uses plural ready and failed machine counts when multiple targets are ready or failed", () => {
    const m2 = makeMachine("machine-2", { hostname: "box-2.local", displayName: "Box 2" })
    const m3 = makeMachine("machine-3", { hostname: "box-3.local", displayName: "Box 3" })
    const readyView = render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "updating",
          targetMachineIds: ["machine-1", "machine-2", "machine-3"],
          pendingMachineIds: ["machine-1"],
        })}
        eligibleMachines={[machines[0]!, m2, m3]}
        onRequestUpdate={vi.fn()}
      />,
    )
    expect(readyView.getByText("1 machine is updating. 2 machines are ready to update.")).toBeInTheDocument()
    readyView.unmount()

    const multiUpdatingView = render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "updating",
          targetMachineIds: ["machine-1", "machine-2", "machine-3"],
          pendingMachineIds: ["machine-1", "machine-2"],
        })}
        eligibleMachines={[machines[0]!, m2, m3]}
        onRequestUpdate={vi.fn()}
      />,
    )
    expect(
      multiUpdatingView.getByText("2 machines are updating. 1 machine is ready to update."),
    ).toBeInTheDocument()
    multiUpdatingView.unmount()

    const failedView = render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1", "machine-2"],
          failedMachineIds: ["machine-1", "machine-2"],
        })}
        eligibleMachines={[machines[0]!, m2]}
        onRequestUpdate={vi.fn()}
      />,
    )
    expect(failedView.getByText("2 updates didn't start.")).toBeInTheDocument()
    failedView.unmount()
  })

  it("attaches per-machine failureReasons to the failed row and falls back to header copy if unshown", async () => {
    const onRequestUpdate = vi.fn()
    const user = setupUser()
    const linuxBox = makeMachine("machine-2", {
      hostname: "linux-build-box.local",
      displayName: "Linux Build Box",
      status: "online",
    })
    const reason = "Permission denied — check folder permissions or update manually on this machine."
    const view = render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1", "machine-2"],
          acceptedMachineIds: ["machine-1"],
          failedMachineIds: ["machine-2"],
          failureReasons: { "machine-2": reason },
        })}
        eligibleMachines={[machines[0]!, linuxBox]}
        onRequestUpdate={onRequestUpdate}
      />,
    )

    expect(screen.getByText("1 machine is updating. 1 update didn't start.")).toBeInTheDocument()
    const rows = screen.getByTestId(tid.daemonUpdateNotice).querySelectorAll("[data-slot='daemon-update-machine-row']")
    expect(rows[0]).toHaveTextContent("Studio Mac")
    expect(rows[0]).toHaveTextContent("Updating")
    expect(rows[1]).toHaveTextContent("Linux Build Box")
    expect(rows[1]).toHaveTextContent("Failed")
    expect(rows[1]).toHaveTextContent(reason)
    const action = screen.getByTestId(tid.daemonUpdateAction)
    expect(action).toHaveTextContent("Retry")
    await user.click(action)
    expect(onRequestUpdate).toHaveBeenCalledOnce()

    view.rerender(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1", "machine-2"],
          acceptedMachineIds: ["machine-1"],
          failedMachineIds: ["machine-2"],
          failureReasons: { "machine-2": reason },
        })}
        eligibleMachines={machines}
        onRequestUpdate={onRequestUpdate}
      />,
    )
    expect(screen.getByText(`1 machine is updating. ${reason}`)).toBeInTheDocument()
  })

  it("disables Retry and shows Offline status and reason when all failed eligible machines are offline", () => {
    const view = render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1"],
          failedMachineIds: ["machine-1"],
          failureReasons: { "machine-1": "Update didn’t finish." },
        })}
        eligibleMachines={[makeMachine("machine-1", { status: "offline" })]}
        onRequestUpdate={vi.fn()}
      />,
    )

    expect(screen.getByText("1 machine is offline.")).toBeInTheDocument()
    const row = screen.getByTestId(tid.daemonUpdateNotice).querySelector("[data-slot='daemon-update-machine-row']")
    expect(row).toHaveTextContent("Offline")
    expect(row).toHaveTextContent("Update didn’t finish.")
    expect(screen.getByTestId(tid.daemonUpdateAction)).toBeDisabled()

    view.rerender(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1", "machine-2"],
          failedMachineIds: ["machine-1", "machine-2"],
        })}
        eligibleMachines={[
          makeMachine("machine-1", { status: "offline" }),
          makeMachine("machine-2", { displayName: "Linux Box", status: "offline" }),
        ]}
        onRequestUpdate={vi.fn()}
      />,
    )
    expect(screen.getByText("2 machines are offline.")).toBeInTheDocument()
  })

  it("wraps machine rows in ScrollArea only when more than 3 machines are listed", () => {
    const fourMachines = [
      makeMachine("m1", { displayName: "Studio Mac" }),
      makeMachine("m2", { displayName: "Linux Build Box" }),
      makeMachine("m3", { displayName: "Mini Server" }),
      makeMachine("m4", { displayName: "Lab Desktop" }),
    ]
    const view = render(
      <DaemonUpdatePanel
        update={makeUpdate({ targetMachineIds: ["m1", "m2", "m3"] })}
        eligibleMachines={fourMachines.slice(0, 3)}
        onRequestUpdate={vi.fn()}
      />,
    )
    expect(screen.getByTestId(tid.daemonUpdateNotice).querySelector("[data-slot='scroll-area']")).toBeNull()

    view.rerender(
      <DaemonUpdatePanel
        update={makeUpdate({ targetMachineIds: ["m1", "m2", "m3", "m4"] })}
        eligibleMachines={fourMachines}
        onRequestUpdate={vi.fn()}
      />,
    )
    expect(screen.getByTestId(tid.daemonUpdateNotice).querySelector("[data-slot='scroll-area']")).not.toBeNull()
  })

  it("keeps the Rail action enabled when an offline failed machine has an online unattempted sibling", async () => {
    const onRequestUpdate = vi.fn()
    const user = setupUser()
    const offlineFailed = makeMachine("machine-1", { status: "offline" })
    const onlineOutdated = makeMachine("machine-2", {
      hostname: "linux-box",
      displayName: "Linux Box",
      status: "online",
    })

    const view = render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1", "machine-2"],
          failedMachineIds: ["machine-1"],
          failureReasons: { "machine-1": "Update didn’t finish." },
        })}
        eligibleMachines={[offlineFailed, onlineOutdated]}
        onRequestUpdate={onRequestUpdate}
      />,
    )

    const action = screen.getByTestId(tid.daemonUpdateAction)
    expect(action).toBeEnabled()
    expect(action).toHaveTextContent("Update")
    await user.click(action)
    expect(onRequestUpdate).toHaveBeenCalledOnce()

    view.rerender(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1", "machine-2"],
          acceptedMachineIds: ["machine-2"],
          failedMachineIds: ["machine-1"],
          failureReasons: { "machine-1": "Update didn’t finish." },
        })}
        eligibleMachines={[offlineFailed, onlineOutdated]}
        onRequestUpdate={onRequestUpdate}
      />,
    )
    expect(screen.getByTestId(tid.daemonUpdateAction)).toBeDisabled()
  })
})

describe("DaemonUpdateRailAlert", () => {
  it("renders nothing when no update is active", () => {
    const { container } = render(
      <DaemonUpdateRailAlert
        update={null}
        eligibleMachines={[]}
        open={false}
        onOpenChange={vi.fn()}
        onRequestUpdate={vi.fn()}
      />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it.each([
    ["available", "Open machine update"],
    ["updating", "Machine update in progress"],
    ["retry", "Retry machine update"],
  ] as const)("renders the %s rail trigger and opens without dispatching an update", async (phase, label) => {
    const onOpenChange = vi.fn()
    const onRequestUpdate = vi.fn()
    const user = setupUser()
    render(
      <DaemonUpdateRailAlert
        update={makeUpdate({ phase })}
        eligibleMachines={machines}
        open={false}
        onOpenChange={onOpenChange}
        onRequestUpdate={onRequestUpdate}
      />,
    )

    const trigger = screen.getByTestId(tid.daemonUpdateBadge)
    expect(trigger).toHaveAttribute("aria-label", label)
    expect(trigger).toHaveAttribute("data-update-phase", phase)
    const icon = trigger.querySelector("svg")
    expect(icon).not.toBeNull()
    if (phase === "updating") {
      expect(icon?.getAttribute("class")).toContain("animate-spin")
    } else {
      expect(icon?.getAttribute("class") ?? "").not.toContain("animate-spin")
    }
    await user.click(trigger)
    expect(onOpenChange).toHaveBeenCalledOnce()
    expect(onOpenChange.mock.calls[0]?.[0]).toBe(true)
    expect(onRequestUpdate).not.toHaveBeenCalled()
  })

  it("renders the update popover panel when open and dispatches update requests", async () => {
    const onRequestUpdate = vi.fn()
    const user = setupUser()
    render(
      <DaemonUpdateRailAlert
        update={makeUpdate()}
        eligibleMachines={machines}
        open
        onOpenChange={vi.fn()}
        onRequestUpdate={onRequestUpdate}
      />,
    )

    expect(await screen.findByTestId(tid.serverRailDaemonUpdatePopover)).toBeVisible()
    expect(screen.getByTestId(tid.daemonUpdateNotice)).toBeVisible()
    await user.click(screen.getByTestId(tid.daemonUpdateAction))
    expect(onRequestUpdate).toHaveBeenCalledOnce()
  })

  it("places the popover above the rail with a 44px touch target on mobile", async () => {
    mocks.isMobile = true
    render(
      <DaemonUpdateRailAlert
        update={makeUpdate()}
        eligibleMachines={machines}
        open
        onOpenChange={vi.fn()}
        onRequestUpdate={vi.fn()}
      />,
    )

    expect(screen.getByTestId(tid.daemonUpdateBadge).className).toContain("size-11")
    const popover = await screen.findByTestId(tid.serverRailDaemonUpdatePopover)
    expect(popover).toHaveAttribute("data-side", "top")
  })

  it("does not steal focus from a focused composer when auto-opening", async () => {
    const view = render(
      <>
        <input aria-label="Composer draft" />
        <DaemonUpdateRailAlert
          update={makeUpdate()}
          eligibleMachines={machines}
          open={false}
          onOpenChange={vi.fn()}
          onRequestUpdate={vi.fn()}
        />
      </>,
    )

    const composer = screen.getByLabelText("Composer draft")
    composer.focus()
    expect(composer).toHaveFocus()

    view.rerender(
      <>
        <input aria-label="Composer draft" />
        <DaemonUpdateRailAlert
          update={makeUpdate()}
          eligibleMachines={machines}
          open
          onOpenChange={vi.fn()}
          onRequestUpdate={vi.fn()}
        />
      </>,
    )

    expect(await screen.findByTestId(tid.serverRailDaemonUpdatePopover)).toBeVisible()
    expect(composer).toHaveFocus()
  })

  it("returns null when no machine daemon update is active (never renders document-update prompts)", () => {
    const view = render(
      <DaemonUpdateRailAlert
        update={null}
        eligibleMachines={[]}
        open={false}
        onOpenChange={vi.fn()}
        onRequestUpdate={vi.fn()}
      />,
    )
    expect(view.container.firstChild).toBeNull()
    expect(screen.queryByTestId(tid.daemonUpdateBadge)).not.toBeInTheDocument()
  })

  it("suppresses the popover while the lower-rail context menu is open and restores it on close", async () => {
    const onOpenChange = vi.fn()
    render(
      <TooltipProvider>
        <RailLowerMenuView showCombo showTasks onToggleCombo={vi.fn()} onToggleTasks={vi.fn()}>
          <DaemonUpdateRailAlert
            update={makeUpdate()}
            eligibleMachines={machines}
            open
            onOpenChange={onOpenChange}
            onRequestUpdate={vi.fn()}
          />
        </RailLowerMenuView>
      </TooltipProvider>,
    )

    expect(await screen.findByTestId(tid.serverRailDaemonUpdatePopover)).toBeVisible()

    // Right-click lower rail -> menu opens and suppresses DaemonUpdateRailAlert popover
    fireEvent.contextMenu(screen.getByTestId(RAIL_DOCK_TID.lowerSection))
    const menu = await waitFor(() => screen.getByTestId(RAIL_DOCK_TID.dockMenu))
    expect(screen.queryByTestId(tid.serverRailDaemonUpdatePopover)).toBeNull()

    // Clicking trigger while menu is open does not fire onOpenChange(true)
    fireEvent.click(screen.getByTestId(tid.daemonUpdateBadge))
    expect(onOpenChange).not.toHaveBeenCalledWith(true)

    // Closing menu restores open popover
    fireEvent.keyDown(menu, { key: "Escape" })
    await waitFor(() => expect(screen.queryByTestId(RAIL_DOCK_TID.dockMenu)).toBeNull())
    expect(await screen.findByTestId(tid.serverRailDaemonUpdatePopover)).toBeVisible()
  })
})
