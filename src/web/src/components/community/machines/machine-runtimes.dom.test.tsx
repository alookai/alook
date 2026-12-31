import { describe, expect, it, vi } from "vitest"
import { RUNTIME_UPDATE_CAPABILITY } from "@alook/shared"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { MachineRuntimes } from "./machine-runtimes"

describe("MachineRuntimes unavailable disclosure", () => {
  it("collapses unhealthy runtimes by default when healthy ones exist and toggles on click", () => {
    render(
      <MachineRuntimes
        runtimes={[
          { id: "claude", status: "healthy" },
          { id: "codex-cli", status: "unhealthy", lastError: "spawn_enoent" },
          { id: "pi", status: "unhealthy" },
        ]}
      />,
    )

    expect(screen.getByText("Claude")).toBeInTheDocument()
    expect(screen.queryByText("Codex CLI")).not.toBeInTheDocument()
    expect(screen.queryByText("Pi")).not.toBeInTheDocument()

    const toggle = screen.getByRole("button", { name: "+2 unavailable" })
    expect(toggle).toHaveAttribute("aria-expanded", "false")

    fireEvent.click(toggle)
    expect(screen.getByText("Codex CLI")).toBeInTheDocument()
    expect(screen.getByText("Pi")).toBeInTheDocument()
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(toggle).toHaveTextContent("Hide unavailable")

    fireEvent.click(toggle)
    expect(screen.queryByText("Codex CLI")).not.toBeInTheDocument()
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(toggle).toHaveTextContent("+2 unavailable")
  })

  it("renders unhealthy runtimes directly without a toggle when no healthy runtimes exist", () => {
    render(
      <MachineRuntimes
        runtimes={[
          { id: "codex-cli", status: "unhealthy" },
          { id: "pi", status: "unhealthy" },
        ]}
      />,
    )

    expect(screen.getByText("Codex CLI")).toBeInTheDocument()
    expect(screen.getByText("Pi")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /^\+\d+ unavailable$/i })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Hide unavailable" })).not.toBeInTheDocument()
  })

  it("opens an interactive fix popover on unhealthy chip click with collapsible technical details and copyable fix prompt", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    render(
      <MachineRuntimes
        machineName="Gus's MacBook"
        runtimes={[
          { id: "cursor", status: "unhealthy", lastError: "cursor CLI not found on PATH" },
        ]}
      />,
    )

    fireEvent.click(screen.getByRole("button", { name: "Cursor unavailable — view fix instructions" }))

    expect(await screen.findByText("Cursor isn't ready")).toBeInTheDocument()
    expect(screen.queryByText("cursor CLI not found on PATH")).not.toBeInTheDocument()

    const detailsToggle = screen.getByRole("button", { name: "Technical details" })
    expect(detailsToggle).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(detailsToggle)
    expect(detailsToggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByText("cursor CLI not found on PATH")).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Copy fix prompt for your AI agent" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    const copied = writeText.mock.calls[0]?.[0] as string
    expect(copied).toContain("Help me fix Cursor (cursor) on Gus's MacBook")
    expect(copied).toContain("https://alook.ai/agent.md")
    expect(copied).toContain("daemon probe --backend cursor")
    expect(copied).toContain("Reported error: cursor CLI not found on PATH")
  })
})

describe("MachineRuntimes healthy CLI update popover", () => {
  it("dispatches one-click update with pending lock, closes popover on success, and reflects server-updated version", async () => {
    let resolveTrigger!: (ok: boolean) => void
    const onTrigger = vi.fn(() => new Promise<boolean>((resolve) => { resolveTrigger = resolve }))
    const baseProps = {
      machineId: "m1",
      machineName: "Work MacBook",
      machineOnline: true,
      machineCapabilities: [RUNTIME_UPDATE_CAPABILITY],
      latestVersions: { claude: "1.0.5" },
      runtimes: [
        {
          id: "claude",
          version: "1.0.2",
          status: "healthy" as const,
          installMethod: "native" as const,
          updateCapability: "supported" as const,
        },
      ],
      onTriggerRuntimeUpdate: onTrigger,
    }

    const view = render(<MachineRuntimes {...baseProps} />)

    const chip = view.getByTestId(tid.machineRuntimeChip("m1", "claude"))
    expect(chip.querySelector('[data-slot="runtime-update-dot"]')).not.toBeNull()
    expect(chip).toHaveAttribute("aria-label", "Claude v1.0.2 — update available to v1.0.5")

    fireEvent.click(chip)
    const popover = await view.findByTestId(tid.machineRuntimePopover("m1", "claude"))
    expect(popover).toHaveTextContent("v1.0.2")
    expect(popover).toHaveTextContent("v1.0.5")
    expect(popover).toHaveTextContent("Installed natively")

    const updateBtn = view.getByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))
    expect(updateBtn).toHaveTextContent("Update")
    fireEvent.click(updateBtn)
    expect(onTrigger).toHaveBeenCalledTimes(1)
    expect(onTrigger).toHaveBeenCalledWith({ machineId: "m1", runtimeId: "claude" })
    await waitFor(() => expect(view.getByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))).toBeDisabled())

    // Double-click while request is pending does not dispatch a second request.
    fireEvent.click(view.getByTestId(tid.machineRuntimeUpdateButton("m1", "claude")))
    expect(onTrigger).toHaveBeenCalledTimes(1)

    resolveTrigger(true)
    await waitFor(() => expect(view.queryByTestId(tid.machineRuntimePopover("m1", "claude"))).toBeNull())

    // Once server state reports v1.0.5, chip dot clears and popover shows Up to date.
    view.rerender(
      <MachineRuntimes
        {...baseProps}
        runtimes={[{ ...baseProps.runtimes[0]!, version: "1.0.5" }]}
      />,
    )
    expect(chip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()
    fireEvent.click(chip)
    const refreshedPopover = await view.findByTestId(tid.machineRuntimePopover("m1", "claude"))
    expect(refreshedPopover).toHaveTextContent("v1.0.5 · Up to date")

    // While latestVersions is unavailable, never falsely claim "Up to date".
    view.rerender(
      <MachineRuntimes
        {...baseProps}
        latestVersions={undefined}
        runtimes={[{ ...baseProps.runtimes[0]!, version: "1.0.5" }]}
      />,
    )
    expect(refreshedPopover).toHaveTextContent("v1.0.5")
    expect(refreshedPopover).not.toHaveTextContent("Up to date")
  })

  it("shows one-line copyable manual command for outdated manual runtimes while keeping chip calm and hiding updates for app_managed or capability-missing runtimes", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    const view = render(
      <MachineRuntimes
        machineId="m1"
        machineOnline
        machineCapabilities={[]}
        latestVersions={{ opencode: "1.3.1", pi: "2.5.0", claude: "1.0.5", cursor: "0.50.0" }}
        runtimes={[
          {
            id: "opencode",
            version: "1.2.0",
            status: "healthy",
            installMethod: "brew",
            updateCapability: "manual",
          },
          {
            id: "pi",
            version: "2.4.0",
            status: "healthy",
            installMethod: "npm",
            updateCapability: "manual",
          },
          {
            id: "claude",
            version: "1.0.2",
            status: "healthy",
            installMethod: "npm",
            updateCapability: "supported",
          },
          {
            id: "cursor",
            version: "0.49.1",
            status: "healthy",
            installMethod: "app_managed",
            updateCapability: "app_managed",
          },
        ]}
        onTriggerRuntimeUpdate={vi.fn()}
      />,
    )

    const opencodeChip = view.getByTestId(tid.machineRuntimeChip("m1", "opencode"))
    expect(opencodeChip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()
    fireEvent.click(opencodeChip)
    const opencodePopover = await view.findByTestId(tid.machineRuntimePopover("m1", "opencode"))
    expect(opencodePopover).toHaveTextContent("v1.2.0")
    expect(opencodePopover).toHaveTextContent("v1.3.1")
    expect(opencodePopover).toHaveTextContent("Installed via Homebrew")
    expect(opencodePopover).toHaveTextContent("brew upgrade opencode")
    fireEvent.click(view.getByRole("button", { name: "Copy update command" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("brew upgrade opencode"))
    fireEvent.click(opencodeChip)
    await waitFor(() => expect(view.queryByTestId(tid.machineRuntimePopover("m1", "opencode"))).toBeNull())

    const piChip = view.getByTestId(tid.machineRuntimeChip("m1", "pi"))
    expect(piChip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()
    fireEvent.click(piChip)
    const piPopover = await view.findByTestId(tid.machineRuntimePopover("m1", "pi"))
    expect(piPopover).toHaveTextContent("npm install -g @earendil-works/pi-coding-agent@latest")
    fireEvent.click(piChip)
    await waitFor(() => expect(view.queryByTestId(tid.machineRuntimePopover("m1", "pi"))).toBeNull())

    const claudeChip = view.getByTestId(tid.machineRuntimeChip("m1", "claude"))
    expect(claudeChip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()
    fireEvent.click(claudeChip)
    const claudePopover = await view.findByTestId(tid.machineRuntimePopover("m1", "claude"))
    expect(claudePopover.className).toContain("w-[min(17.5rem,280px,calc(var(--app-safe-width)-2rem))]")
    expect(claudePopover).toHaveTextContent("v1.0.2")
    expect(claudePopover).not.toHaveTextContent("v1.0.5")
    expect(view.queryByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))).toBeNull()
    fireEvent.click(claudeChip)
    await waitFor(() => expect(view.queryByTestId(tid.machineRuntimePopover("m1", "claude"))).toBeNull())

    const cursorChip = view.getByTestId(tid.machineRuntimeChip("m1", "cursor"))
    expect(cursorChip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()
    fireEvent.click(cursorChip)
    const cursorPopover = await view.findByTestId(tid.machineRuntimePopover("m1", "cursor"))
    expect(cursorPopover).toHaveTextContent("Managed by its desktop app")
    expect(cursorPopover).not.toHaveTextContent("v0.50.0")
  })

  it("shows a calm warning strip with Refresh strictly when machine is online with explicit empty runtimes array", () => {
    const onRefresh = vi.fn()
    const onlineEmpty = render(
      <MachineRuntimes
        machineId="m1"
        machineOnline
        runtimes={[]}
        onRefresh={onRefresh}
      />,
    )
    const strip = onlineEmpty.container.querySelector('[data-slot="machine-runtimes-empty"]')
    expect(strip).not.toBeNull()
    expect(strip).not.toHaveAttribute("role", "status")
    expect(strip).toHaveTextContent("No AI agents found on this machine")
    fireEvent.click(onlineEmpty.getByRole("button", { name: "Restart Alook" }))
    expect(onRefresh).toHaveBeenCalledOnce()

    onlineEmpty.rerender(<MachineRuntimes machineId="m1" machineOnline runtimes={[]} />)
    expect(onlineEmpty.queryByRole("button", { name: "Restart Alook" })).toBeNull()

    // Undefined runtimes, offline machine, or suppressEmptyNotice all stay silent.
    onlineEmpty.rerender(<MachineRuntimes machineId="m1" machineOnline runtimes={undefined} onRefresh={onRefresh} />)
    expect(onlineEmpty.container.querySelector('[data-slot="machine-runtimes-empty"]')).toBeNull()

    onlineEmpty.rerender(<MachineRuntimes machineId="m1" machineOnline={false} runtimes={[]} onRefresh={onRefresh} />)
    expect(onlineEmpty.container.querySelector('[data-slot="machine-runtimes-empty"]')).toBeNull()

    onlineEmpty.rerender(<MachineRuntimes machineId="m1" machineOnline runtimes={[]} suppressEmptyNotice onRefresh={onRefresh} />)
    expect(onlineEmpty.container.querySelector('[data-slot="machine-runtimes-empty"]')).toBeNull()
  })

  it("uses natural phrasing in unhealthy popover and foreground entity in healthy popover", async () => {
    const unhealthy = [{ id: "claude", status: "unhealthy" as const }]
    const namedView = render(<MachineRuntimes machineId="m1" machineName="Studio Mac" runtimes={unhealthy} />)
    fireEvent.click(namedView.getByRole("button", { name: /Claude unavailable/i }))
    expect(
      await namedView.findByText(
        "Make sure Claude is installed and signed in on Studio Mac, then restart Alook there.",
      ),
    ).toBeInTheDocument()
    namedView.unmount()

    const healthyNoVersion = render(
      <MachineRuntimes machineId="m1" machineName="Studio Mac" runtimes={[{ id: "claude", status: "healthy" }]} />,
    )
    fireEvent.click(healthyNoVersion.getByTestId(tid.machineRuntimeChip("m1", "claude")))
    const machineEntity = await healthyNoVersion.findByText("Studio Mac")
    expect(machineEntity).toHaveClass("font-medium", "text-foreground")
    expect(machineEntity.closest("p")?.textContent).toBe("Installed on Studio Mac")
    healthyNoVersion.unmount()

    const unnamedView = render(<MachineRuntimes machineId="m2" runtimes={unhealthy} />)
    fireEvent.click(unnamedView.getByRole("button", { name: /Claude unavailable/i }))
    expect(
      await unnamedView.findByText(
        "Make sure Claude is installed and signed in on this machine, then restart Alook.",
      ),
    ).toBeInTheDocument()
  })

  it("shows Up to date alongside install method inside multi-account runtime popover", async () => {
    const view = render(
      <MachineRuntimes
        machineId="m1"
        machineName="Studio Mac"
        machineOnline
        machineCapabilities={[RUNTIME_UPDATE_CAPABILITY]}
        latestVersions={{ claude: "1.0.5" }}
        runtimes={[
          {
            id: "claude",
            status: "healthy",
            version: "1.0.5",
            installMethod: "npm",
            updateCapability: "supported",
          },
        ]}
        getRuntimePool={() => ({
          poolId: "claude",
          activeAccountId: "default",
          autoSwitchEnabled: false,
          switchThresholdPercent: 5,
          accounts: [
            { id: "default", label: "Default", isDefault: true, order: 0, status: "ready" },
            { id: "work", label: "Work", isDefault: false, order: 1, status: "ready" },
          ],
        })}
      />,
    )
    fireEvent.click(view.getByTestId(tid.machineRuntimeChip("m1", "claude")))
    const popover = await view.findByTestId(tid.machineRuntimePopover("m1", "claude"))
    expect(popover).toHaveTextContent("Up to date")
  })

  it("handles clipboard errors gracefully when copying manual update command or fix prompt", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard denied"))
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })

    const manualView = render(
      <MachineRuntimes
        machineId="m1"
        machineName="Studio Mac"
        machineOnline
        machineCapabilities={[RUNTIME_UPDATE_CAPABILITY]}
        latestVersions={{ opencode: "2.0.0" }}
        runtimes={[
          {
            id: "opencode",
            status: "healthy",
            version: "1.0.0",
            installMethod: "brew",
            updateCapability: "manual",
          },
        ]}
      />,
    )
    fireEvent.click(manualView.getByTestId(tid.machineRuntimeChip("m1", "opencode")))
    fireEvent.click(await manualView.findByRole("button", { name: "Copy update command" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    manualView.unmount()

    const unhealthyView = render(
      <MachineRuntimes
        machineId="m2"
        machineName="Studio Mac"
        runtimes={[{ id: "claude", status: "unhealthy" }]}
      />,
    )
    fireEvent.click(unhealthyView.getByRole("button", { name: /Claude unavailable/i }))
    fireEvent.click(await unhealthyView.findByRole("button", { name: "Copy fix prompt for your AI agent" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2))
  })
})
