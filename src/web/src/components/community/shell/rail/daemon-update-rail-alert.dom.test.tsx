import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, setupUser } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import type { UserBarUpdateState } from "../user-bar/user-bar-extension-state"
import { DaemonUpdatePanel, DaemonUpdateRailAlert } from "./daemon-update-rail-alert"

const mobileState = vi.hoisted(() => ({ isMobile: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mobileState.isMobile }))
afterEach(() => { mobileState.isMobile = false })

function makeUpdate(values: Partial<UserBarUpdateState> = {}): UserBarUpdateState {
  return {
    phase: "expanded",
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

describe("DaemonUpdatePanel", () => {
  it.each([
    [["machine-1"], "Update the connector on your machine to get the latest improvements."],
    [["machine-1", "machine-2"], "Update the connector on your machines to get the latest improvements."],
  ])("renders exact initial update copy for %d eligible machines", (targetMachineIds, description) => {
    render(
      <DaemonUpdatePanel
        update={makeUpdate({ targetMachineIds })}
        eligibleMachines={machines}
        onRequestUpdate={vi.fn()}
      />,
    )

    expect(screen.getByText("Connector update available")).toBeInTheDocument()
    expect(screen.getByText(description)).toBeInTheDocument()
    expect(screen.getByText("Studio Mac")).toBeInTheDocument()
    expect(screen.getByTestId(tid.daemonUpdateAction)).toBeEnabled()
  })

  it("keeps accepted machines in Updating until live eligibility clears", () => {
    render(
      <DaemonUpdatePanel
        update={makeUpdate({ phase: "updating", acceptedMachineIds: ["machine-1"] })}
        eligibleMachines={machines}
        onRequestUpdate={vi.fn()}
      />,
    )

    expect(screen.getByText("Updating connectors")).toBeInTheDocument()
    expect(screen.getByText(/disappear once finished/)).toBeInTheDocument()
    expect(screen.queryByTestId(tid.daemonUpdateAction)).not.toBeInTheDocument()
  })

  it("shows Updating and a failure-only Retry together after a partial dispatch", async () => {
    const onRequestUpdate = vi.fn()
    const user = setupUser()
    render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1", "machine-2"],
          acceptedMachineIds: ["machine-1"],
          failedMachineIds: ["machine-2"],
        })}
        eligibleMachines={machines}
        onRequestUpdate={onRequestUpdate}
      />,
    )

    expect(screen.getByText("1 machine is updating. 1 update didn’t start.")).toBeInTheDocument()
    const action = screen.getByTestId(tid.daemonUpdateAction)
    expect(action).toHaveTextContent("Retry")
    await user.click(action)
    expect(onRequestUpdate).toHaveBeenCalledOnce()
  })

  it("renders specific failure reasons in retry copy when available", () => {
    render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1"],
          failedMachineIds: ["machine-1"],
          failureReasons: {
            "machine-1": "Permission denied — check npm permissions or update manually on this machine.",
          },
        })}
        eligibleMachines={machines}
        onRequestUpdate={vi.fn()}
      />,
    )

    expect(
      screen.getByText("Permission denied — check npm permissions or update manually on this machine."),
    ).toBeInTheDocument()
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
    ["collapsedBadge", "Open machine update"],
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
        update={makeUpdate({ phase: "expanded" })}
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
    mobileState.isMobile = true
    render(
      <DaemonUpdateRailAlert
        update={makeUpdate({ phase: "expanded" })}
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
          update={makeUpdate({ phase: "collapsedBadge" })}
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
          update={makeUpdate({ phase: "expanded" })}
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

  it("renders App update available + Reload alone when hasDocumentUpdate is true and combines with Daemon update", async () => {
    const onReloadDocument = vi.fn()
    const onRequestUpdate = vi.fn()
    const onOpenChange = vi.fn()
    const user = setupUser()

    const alone = render(
      <DaemonUpdateRailAlert
        update={null}
        eligibleMachines={[]}
        open={false}
        onOpenChange={onOpenChange}
        onRequestUpdate={onRequestUpdate}
        hasDocumentUpdate
        onReloadDocument={onReloadDocument}
      />,
    )

    const trigger = screen.getByTestId(tid.daemonUpdateBadge)
    expect(trigger).toHaveAttribute("aria-label", "App update available")
    expect(trigger).toHaveAttribute("data-update-phase", "app-update")
    await user.click(trigger)
    expect(onOpenChange).toHaveBeenCalledOnce()
    expect(onOpenChange.mock.calls[0]?.[0]).toBe(true)

    alone.rerender(
      <DaemonUpdateRailAlert
        update={null}
        eligibleMachines={[]}
        open
        onOpenChange={onOpenChange}
        onRequestUpdate={onRequestUpdate}
        hasDocumentUpdate
        onReloadDocument={onReloadDocument}
      />,
    )
    expect(await screen.findByText("App update available")).toBeVisible()
    expect(screen.queryByTestId(tid.daemonUpdateNotice)).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Reload" }))
    expect(onReloadDocument).toHaveBeenCalledOnce()

    // Continuity: Daemon update arriving while popover is open keeps it open with combined label and both panels.
    onReloadDocument.mockClear()
    alone.rerender(
      <DaemonUpdateRailAlert
        update={makeUpdate({ phase: "expanded" })}
        eligibleMachines={machines}
        open
        onOpenChange={onOpenChange}
        onRequestUpdate={onRequestUpdate}
        hasDocumentUpdate
        onReloadDocument={onReloadDocument}
      />,
    )
    expect(screen.getByTestId(tid.daemonUpdateBadge)).toHaveAttribute("aria-label", "App & machine update available")
    expect(screen.getByText("App update available")).toBeVisible()
    expect(screen.getByText("Connector update available")).toBeVisible()
    await user.click(screen.getByTestId(tid.daemonUpdateAction))
    expect(onRequestUpdate).toHaveBeenCalledOnce()

    // Combined labels for updating and retry phases.
    alone.rerender(
      <DaemonUpdateRailAlert
        update={makeUpdate({ phase: "updating", acceptedMachineIds: ["machine-1"] })}
        eligibleMachines={machines}
        open
        onOpenChange={onOpenChange}
        onRequestUpdate={onRequestUpdate}
        hasDocumentUpdate
        onReloadDocument={onReloadDocument}
      />,
    )
    expect(screen.getByTestId(tid.daemonUpdateBadge)).toHaveAttribute(
      "aria-label",
      "Machine update in progress · App update available",
    )

    alone.rerender(
      <DaemonUpdateRailAlert
        update={makeUpdate({ phase: "retry", failedMachineIds: ["machine-1"] })}
        eligibleMachines={machines}
        open
        onOpenChange={onOpenChange}
        onRequestUpdate={onRequestUpdate}
        hasDocumentUpdate
        onReloadDocument={onReloadDocument}
      />,
    )
    expect(screen.getByTestId(tid.daemonUpdateBadge)).toHaveAttribute(
      "aria-label",
      "Retry machine update · App update available",
    )
    alone.unmount()
  })

  it("shows Reloading… busy feedback and resets if onReloadDocument returns false or rejects", async () => {
    const user = setupUser()
    let resolveFirst!: (value: boolean) => void
    const onReloadDocument = vi.fn()
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveFirst = resolve }))
      .mockRejectedValueOnce(new Error("reload blocked"))

    render(
      <DaemonUpdateRailAlert
        update={null}
        eligibleMachines={[]}
        open
        onOpenChange={vi.fn()}
        onRequestUpdate={vi.fn()}
        hasDocumentUpdate
        onReloadDocument={onReloadDocument}
      />,
    )

    const reloadButton = await screen.findByRole("button", { name: "Reload" })
    await user.click(reloadButton)
    expect(screen.getByRole("button", { name: "Reloading…" })).toBeDisabled()

    // Resolving false resets the button so user can try again.
    resolveFirst(false)
    expect(await screen.findByRole("button", { name: "Reload" })).toBeEnabled()

    // Rejecting also resets cleanly without leaving the button stuck disabled.
    await user.click(screen.getByRole("button", { name: "Reload" }))
    expect(await screen.findByRole("button", { name: "Reload" })).toBeEnabled()
    expect(onReloadDocument).toHaveBeenCalledTimes(2)
  })
})
