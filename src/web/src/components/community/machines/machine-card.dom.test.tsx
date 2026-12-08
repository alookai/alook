import { describe, expect, it, vi } from "vitest"
import { render, fireEvent } from "@/test/react-dom-harness"
import { MachineCard } from "./machine-card"
import type { MachineSummary } from "@/hooks/community/use-machines"

const stable: MachineSummary = { id: "machine", hostname: "host", displayName: "Computer", platform: "darwin", arch: "arm64", osRelease: "24", daemonVersion: "1", createdAt: "created", updatedAt: "updated" }
describe("restored machine observations", () => {
  it("offers Refresh separately from Update and Stop", async () => {
    const onRefresh = vi.fn()
    const onUpdate = vi.fn()
    const onStop = vi.fn()
    const view = render(<MachineCard machine={{ ...stable, status: "online" }} onDelete={() => {}} onReconnect={() => {}} onRefresh={onRefresh} onUpdate={onUpdate} onStop={onStop} />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    fireEvent.click(await view.findByRole("menuitem", { name: "Restart…" }))
    expect(onRefresh).toHaveBeenCalledOnce()
    expect(onUpdate).not.toHaveBeenCalled()
    expect(onStop).not.toHaveBeenCalled()
  })

  it.each(["online", "offline"] as const)("blocks competing commands during refresh delivery while %s", async status => {
    const action = vi.fn()
    const view = render(<MachineCard machine={{ ...stable, status }} onDelete={action} onReconnect={action} onRefresh={action} onUpdate={action} onStop={action} refreshing />)
    expect(view.queryByRole("status")).toBeNull()
    expect(view.queryByRole("button", { name: "Reconnect" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    const items = await view.findAllByRole("menuitem")
    for (const item of items) {
      expect(item).toHaveAttribute("aria-disabled", "true")
      fireEvent.click(item)
    }
    expect(action).not.toHaveBeenCalled()
  })

  it("shows Stop only online (without Reconnect) and disables it during dispatch", async () => {
    const onStop = vi.fn()
    const view = render(<MachineCard machine={{ ...stable, status: "online" }} onDelete={() => {}} onReconnect={() => {}} onStop={onStop} />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    expect(view.queryByRole("menuitem", { name: "Reconnect…" })).toBeNull()
    fireEvent.click(await view.findByRole("menuitem", { name: "Disconnect…" }))
    expect(onStop).toHaveBeenCalledOnce()
    view.rerender(<MachineCard machine={{ ...stable, status: "online" }} onDelete={() => {}} onReconnect={() => {}} onStop={onStop} stopping />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    expect(await view.findByRole("menuitem", { name: "Disconnecting…" })).toHaveAttribute("aria-disabled", "true")
    expect(view.queryByRole("menuitem", { name: "Reconnect…" })).toBeNull()
    view.unmount()
  })

  it.each(["offline", undefined] as const)("omits Stop and Restart when status is %s and shows Reconnect", async status => {
    const view = render(<MachineCard machine={{ ...stable, status }} onDelete={() => {}} onReconnect={() => {}} onStop={() => {}} />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    await view.findByRole("menuitem", { name: "Reconnect…" })
    expect(view.queryByRole("menuitem", { name: "Disconnect…" })).toBeNull()
    expect(view.queryByRole("menuitem", { name: "Restart…" })).toBeNull()
  })

  it("shows the stable card and unknown observations until live data arrives", () => {
    const view = render(<MachineCard machine={stable} onDelete={() => {}} onReconnect={() => {}} />)
    expect(view.getByText("Computer")).toBeInTheDocument()
    expect(view.getByText("Checking…")).toBeInTheDocument()
    expect(view.getByText("Checking…")).toHaveAttribute("data-presence", "unknown")
    expect(view.getByText("Checking last seen…")).toBeInTheDocument()
    expect(view.queryByText("Offline")).toBeNull()
    expect(view.queryByText("Not connected yet")).toBeNull()
    view.rerender(<MachineCard machine={{ ...stable, status: "online", lastSeenAt: null }} onDelete={() => {}} onReconnect={() => {}} />)
    expect(view.getByText("Online")).toBeInTheDocument()
    expect(view.getByText("Online")).toHaveAttribute("data-presence", "online")
    expect(view.getByText("Not connected yet")).toBeInTheDocument()
  })

  it("shows a Copy fix prompt button on a runtime error banner", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    const view = render(
      <MachineCard
        machine={{
          ...stable,
          status: "online",
          lastRuntimeError: {
            requested: "claude",
            available: [],
            at: "2026-11-30T10:00:00Z",
          },
          availableRuntimes: [{ id: "claude", status: "unhealthy", lastError: "claude CLI exited with status 1" }],
        }}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )

    expect(view.getByText("AI agent not ready")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Copy fix prompt" }))
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    const copied = writeText.mock.calls[0]?.[0] as string
    expect(copied).toContain("Help me fix Claude (claude) on Computer")
    expect(copied).toContain("https://alook.ai/agent.md")
    expect(copied).toContain("daemon probe --backend claude")
    expect(copied).toContain("Reported error: Needed claude, found: none")
  })

  it("omits --backend when lastRuntimeError.requested is empty", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    const view = render(
      <MachineCard
        machine={{
          ...stable,
          status: "online",
          lastRuntimeError: {
            requested: "",
            available: [],
            at: "2026-11-30T10:00:00Z",
          },
        }}
        onDelete={() => {}}
        onReconnect={() => {}}
      />,
    )

    fireEvent.click(view.getByRole("button", { name: "Copy fix prompt" }))
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    const copied = writeText.mock.calls[0]?.[0] as string
    expect(copied).toContain("Help me fix your AI agent on Computer so Alook can use it.")
    expect(copied).toContain("run `npx --yes @alook/daemon@latest daemon probe`")
    expect(copied).not.toContain("--backend")
  })
})
