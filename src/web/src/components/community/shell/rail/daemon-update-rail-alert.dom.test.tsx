import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen, setupUser } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import type { UserBarUpdateState } from "../user-bar/user-bar-extension-state"
import { DaemonUpdatePanel, DaemonUpdateRailAlert } from "./daemon-update-rail-alert"

const mocks = vi.hoisted(() => ({
  isMobile: false,
  reloadForLatestDocument: vi.fn(),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.isMobile }))
vi.mock("@/lib/business-schema-lifecycle", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/business-schema-lifecycle")>(),
  reloadForLatestDocument: (...args: unknown[]) => mocks.reloadForLatestDocument(...args),
}))
afterEach(() => {
  mocks.isMobile = false
  mocks.reloadForLatestDocument.mockReset()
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

describe("DaemonUpdatePanel", () => {
  it.each([
    [["machine-1"], "Update the connector on your machine to get the latest improvements."],
    [["machine-1", "machine-2"], "Update the connector on your machines to get the latest improvements."],
  ])("renders exact initial update copy for %o", (targetMachineIds, description) => {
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

  it("shows Updating and a failure-only Retry together after a partial dispatch (with or without specific reason)", async () => {
    const onRequestUpdate = vi.fn()
    const user = setupUser()
    const view = render(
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

    view.rerender(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1", "machine-2"],
          acceptedMachineIds: ["machine-1"],
          failedMachineIds: ["machine-2"],
          failureReasons: { "machine-2": "Permission denied — check npm permissions or update manually on this machine." },
        })}
        eligibleMachines={machines}
        onRequestUpdate={onRequestUpdate}
      />,
    )
    expect(
      screen.getByText("1 machine is updating. Permission denied — check npm permissions or update manually on this machine."),
    ).toBeInTheDocument()
  })

  it("disables Retry and indicates Machine is offline when all failed eligible machines are offline", () => {
    render(
      <DaemonUpdatePanel
        update={makeUpdate({
          phase: "retry",
          targetMachineIds: ["machine-1"],
          failedMachineIds: ["machine-1"],
          failureReasons: { "machine-1": "Update didn’t finish." },
        })}
        eligibleMachines={[{ ...machines[0]!, status: "offline" }]}
        onRequestUpdate={vi.fn()}
      />,
    )

    expect(screen.getByText("Update didn’t finish. Machine is offline.")).toBeInTheDocument()
    expect(screen.getByTestId(tid.daemonUpdateAction)).toBeDisabled()
  })

  it("keeps the Rail action enabled when a failed machine is offline while another outdated machine is online and unattempted, and disables when the other online machine is already updating", async () => {
    const onRequestUpdate = vi.fn()
    const user = setupUser()
    const offlineFailed = { ...machines[0]!, id: "machine-1", status: "offline" as const }
    const onlineOutdated = { ...machines[0]!, id: "machine-2", hostname: "linux-box", displayName: "Linux Box", status: "online" as const }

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

  it("renders App update available + Reload alone when hasDocumentUpdate is true and combines with Daemon update", async () => {
    mocks.reloadForLatestDocument.mockResolvedValue(true)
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
      />,
    )
    expect(await screen.findByText("App update available")).toBeVisible()
    expect(screen.queryByTestId(tid.daemonUpdateNotice)).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Reload" }))
    expect(mocks.reloadForLatestDocument).toHaveBeenCalledOnce()

    alone.rerender(
      <DaemonUpdateRailAlert
        update={makeUpdate()}
        eligibleMachines={machines}
        open
        onOpenChange={onOpenChange}
        onRequestUpdate={onRequestUpdate}
        hasDocumentUpdate
      />,
    )
    expect(screen.getByTestId(tid.daemonUpdateBadge)).toHaveAttribute("aria-label", "App & machine update available")
    expect(screen.getByText("App update available")).toBeVisible()
    expect(screen.getByText("Connector update available")).toBeVisible()
    await user.click(screen.getByTestId(tid.daemonUpdateAction))
    expect(onRequestUpdate).toHaveBeenCalledOnce()

    alone.rerender(
      <DaemonUpdateRailAlert
        update={makeUpdate({ phase: "updating", acceptedMachineIds: ["machine-1"] })}
        eligibleMachines={machines}
        open
        onOpenChange={onOpenChange}
        onRequestUpdate={onRequestUpdate}
        hasDocumentUpdate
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
      />,
    )
    expect(screen.getByTestId(tid.daemonUpdateBadge)).toHaveAttribute(
      "aria-label",
      "Retry machine update · App update available",
    )
    alone.unmount()
  })

  it("shows Reloading… busy feedback and resets if reloadForLatestDocument returns false or rejects", async () => {
    const user = setupUser()
    let resolveFirst!: (value: boolean) => void
    mocks.reloadForLatestDocument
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
      />,
    )

    await user.click(await screen.findByRole("button", { name: "Reload" }))
    expect(screen.getByRole("button", { name: "Reloading…" })).toBeDisabled()

    resolveFirst(false)
    expect(await screen.findByRole("button", { name: "Reload" })).toBeEnabled()

    await user.click(screen.getByRole("button", { name: "Reload" }))
    expect(await screen.findByRole("button", { name: "Reload" })).toBeEnabled()
    expect(mocks.reloadForLatestDocument).toHaveBeenCalledTimes(2)
  })
})
