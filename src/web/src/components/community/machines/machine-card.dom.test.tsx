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
    fireEvent.click(view.getByRole("button", { name: "Computer actions" }))
    fireEvent.click(await view.findByRole("menuitem", { name: "Restart & reload…" }))
    expect(onRefresh).toHaveBeenCalledOnce()
    expect(onUpdate).not.toHaveBeenCalled()
    expect(onStop).not.toHaveBeenCalled()
  })

  it.each(["online", "offline"] as const)("blocks competing commands during refresh delivery while %s", async status => {
    const action = vi.fn()
    const view = render(<MachineCard machine={{ ...stable, status }} onDelete={action} onReconnect={action} onRefresh={action} onUpdate={action} onStop={action} refreshing />)
    expect(view.queryByRole("status")).toBeNull()
    expect(view.queryByRole("button", { name: "Reconnect" })).toBeNull()
    fireEvent.click(view.getByRole("button", { name: "Computer actions" }))
    const items = await view.findAllByRole("menuitem")
    for (const item of items) {
      expect(item).toHaveAttribute("aria-disabled", "true")
      fireEvent.click(item)
    }
    expect(action).not.toHaveBeenCalled()
  })

  it("shows Stop only online and disables it during dispatch", async () => {
    const onStop = vi.fn()
    const view = render(<MachineCard machine={{ ...stable, status: "online" }} onDelete={() => {}} onReconnect={() => {}} onStop={onStop} />)
    fireEvent.click(view.getByRole("button", { name: "Computer actions" }))
    fireEvent.click(await view.findByRole("menuitem", { name: "Disconnect…" }))
    expect(onStop).toHaveBeenCalledOnce()
    view.rerender(<MachineCard machine={{ ...stable, status: "online" }} onDelete={() => {}} onReconnect={() => {}} onStop={onStop} stopping />)
    fireEvent.click(view.getByRole("button", { name: "Computer actions" }))
    expect(await view.findByRole("menuitem", { name: "Disconnecting…" })).toHaveAttribute("aria-disabled", "true")
    view.unmount()
  })

  it.each(["offline", undefined] as const)("omits Stop when status is %s", async status => {
    const view = render(<MachineCard machine={{ ...stable, status }} onDelete={() => {}} onReconnect={() => {}} onStop={() => {}} />)
    fireEvent.click(view.getByRole("button", { name: "Computer actions" }))
    await view.findByRole("menuitem", { name: "Reconnect…" })
    expect(view.queryByRole("menuitem", { name: "Disconnect…" })).toBeNull()
    expect(view.queryByRole("menuitem", { name: "Restart & reload…" })).toBeNull()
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
})
