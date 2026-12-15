import { describe, expect, it, vi } from "vitest"
import { RUNTIME_UPDATE_CAPABILITY } from "@alook/shared"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import {
  runtimeUpdateKey,
  type RuntimeUpdateEntry,
} from "@/lib/community/bots/runtime-updates"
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
  it("supports one-click update for supported online runtimes and shows queued, updating, failed retry, and server-updated states", async () => {
    const onTrigger = vi.fn()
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
          installMethod: "npm" as const,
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
    expect(popover).toHaveTextContent("Installed via npm")

    const updateBtn = view.getByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))
    expect(updateBtn).toHaveTextContent("Update")
    fireEvent.click(updateBtn)
    expect(onTrigger).toHaveBeenCalledWith({ machineId: "m1", runtimeId: "claude" })

    const now = Date.now()
    const queuedMap = new Map<string, RuntimeUpdateEntry>([
      [runtimeUpdateKey("m1", "claude"), { status: "queued", requestId: "req-1", updatedAt: now }],
    ])
    view.rerender(<MachineRuntimes {...baseProps} updateStates={queuedMap} />)
    expect(view.getByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))).toHaveTextContent("Queued…")
    expect(view.getByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))).toBeDisabled()

    const updatingMap = new Map<string, RuntimeUpdateEntry>([
      [runtimeUpdateKey("m1", "claude"), { status: "updating", requestId: "req-1", updatedAt: now }],
    ])
    view.rerender(<MachineRuntimes {...baseProps} updateStates={updatingMap} />)
    expect(view.getByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))).toHaveTextContent("Updating…")
    expect(view.getByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))).toBeDisabled()

    const failedMap = new Map<string, RuntimeUpdateEntry>([
      [runtimeUpdateKey("m1", "claude"), { status: "failed", requestId: "req-1", updatedAt: now, errorMessage: "npm exited with code 1" }],
    ])
    view.rerender(<MachineRuntimes {...baseProps} updateStates={failedMap} />)
    expect(popover).toHaveTextContent("npm exited with code 1")
    const retryBtn = view.getByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))
    expect(retryBtn).toHaveTextContent("Try again")
    fireEvent.click(retryBtn)
    expect(onTrigger).toHaveBeenCalledTimes(2)

    // Brief succeeded hold prevents flashing back to "Update" before community:machine.updated arrives.
    const succeededMap = new Map<string, RuntimeUpdateEntry>([
      [runtimeUpdateKey("m1", "claude"), { status: "succeeded", requestId: "req-2", updatedAt: now, newVersion: "1.0.5" }],
    ])
    view.rerender(<MachineRuntimes {...baseProps} updateStates={succeededMap} />)
    expect(popover).toHaveTextContent("Updated to v1.0.5")
    expect(chip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()
    expect(view.queryByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))).toBeNull()

    // Once server state reports v1.0.5 and transient client state clears, chip reflects Up to date cleanly.
    view.rerender(
      <MachineRuntimes
        {...baseProps}
        runtimes={[{ ...baseProps.runtimes[0]!, version: "1.0.5" }]}
        updateStates={new Map()}
      />,
    )
    expect(popover).toHaveTextContent("v1.0.5 · Up to date")
    expect(chip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()

    // While latestVersions is unavailable (loading or failed), never falsely claim "Up to date".
    view.rerender(
      <MachineRuntimes
        {...baseProps}
        latestVersions={undefined}
        runtimes={[{ ...baseProps.runtimes[0]!, version: "1.0.5" }]}
        updateStates={new Map()}
      />,
    )
    expect(popover).toHaveTextContent("v1.0.5")
    expect(popover).not.toHaveTextContent("Up to date")
  })

  it("re-enables the update dot and Update button immediately when a newer latestVersion ships even with stale succeeded state", async () => {
    const onTrigger = vi.fn()
    const baseProps = {
      machineId: "m1",
      machineName: "Work MacBook",
      machineOnline: true,
      machineCapabilities: [RUNTIME_UPDATE_CAPABILITY],
      runtimes: [
        {
          id: "claude",
          version: "1.0.5",
          status: "healthy" as const,
          installMethod: "npm" as const,
          updateCapability: "supported" as const,
        },
      ],
      updateStates: new Map<string, RuntimeUpdateEntry>([
        [runtimeUpdateKey("m1", "claude"), { status: "succeeded", requestId: "req-1", updatedAt: Date.now(), newVersion: "1.0.5" }],
      ]),
      onTriggerRuntimeUpdate: onTrigger,
    }

    const view = render(<MachineRuntimes {...baseProps} latestVersions={{ claude: "1.0.5" }} />)
    const chip = view.getByTestId(tid.machineRuntimeChip("m1", "claude"))
    expect(chip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()

    view.rerender(<MachineRuntimes {...baseProps} latestVersions={{ claude: "1.0.6" }} />)
    expect(chip.querySelector('[data-slot="runtime-update-dot"]')).not.toBeNull()

    fireEvent.click(chip)
    const popover = await view.findByTestId(tid.machineRuntimePopover("m1", "claude"))
    expect(popover).toHaveTextContent("v1.0.5")
    expect(popover).toHaveTextContent("v1.0.6")
    const updateBtn = view.getByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))
    expect(updateBtn).toHaveTextContent("Update")
    fireEvent.click(updateBtn)
    expect(onTrigger).toHaveBeenCalledWith({ machineId: "m1", runtimeId: "claude" })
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

    const piChip = view.getByTestId(tid.machineRuntimeChip("m1", "pi"))
    expect(piChip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()
    fireEvent.click(piChip)
    const piPopover = await view.findByTestId(tid.machineRuntimePopover("m1", "pi"))
    expect(piPopover).toHaveTextContent("npm install -g @earendil-works/pi-coding-agent@latest")

    // Supported runtime on an older daemon without runtime-update-v1 does not surface update UI.
    const claudeChip = view.getByTestId(tid.machineRuntimeChip("m1", "claude"))
    expect(claudeChip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()
    fireEvent.click(claudeChip)
    const claudePopover = await view.findByTestId(tid.machineRuntimePopover("m1", "claude"))
    expect(claudePopover).toHaveTextContent("v1.0.2")
    expect(claudePopover).not.toHaveTextContent("v1.0.5")
    expect(view.queryByTestId(tid.machineRuntimeUpdateButton("m1", "claude"))).toBeNull()

    // App-managed runtime shows calm info without an update dot.
    const cursorChip = view.getByTestId(tid.machineRuntimeChip("m1", "cursor"))
    expect(cursorChip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()
    fireEvent.click(cursorChip)
    const cursorPopover = await view.findByTestId(tid.machineRuntimePopover("m1", "cursor"))
    expect(cursorPopover).toHaveTextContent("Managed by its desktop app")
    expect(cursorPopover).not.toHaveTextContent("v0.50.0")
  })

  it("shows tidy up-to-date status popover for supported runtimes already on latest", async () => {
    const view = render(
      <MachineRuntimes
        machineId="m1"
        machineOnline
        latestVersions={{ pi: "2.4.0" }}
        runtimes={[
          {
            id: "pi",
            version: "2.4.0",
            status: "healthy",
            installMethod: "pnpm",
            updateCapability: "supported",
          },
        ]}
      />,
    )

    const piChip = view.getByTestId(tid.machineRuntimeChip("m1", "pi"))
    expect(piChip.querySelector('[data-slot="runtime-update-dot"]')).toBeNull()
    fireEvent.click(piChip)
    const piPopover = await view.findByTestId(tid.machineRuntimePopover("m1", "pi"))
    expect(piPopover).toHaveTextContent("v2.4.0 · Up to date")
    expect(piPopover).toHaveTextContent("Installed via pnpm")
  })
})
