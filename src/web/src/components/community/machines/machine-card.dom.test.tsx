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
    fireEvent.click(await view.findByRole("menuitem", { name: "Refresh…" }))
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

  it("shows Stop only online and disables it during dispatch", async () => {
    const onStop = vi.fn()
    const view = render(<MachineCard machine={{ ...stable, status: "online" }} onDelete={() => {}} onReconnect={() => {}} onStop={onStop} />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    fireEvent.click(await view.findByRole("menuitem", { name: "Stop" }))
    expect(onStop).toHaveBeenCalledOnce()
    view.rerender(<MachineCard machine={{ ...stable, status: "online" }} onDelete={() => {}} onReconnect={() => {}} onStop={onStop} stopping />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    expect(await view.findByRole("menuitem", { name: "Sending stop…" })).toHaveAttribute("aria-disabled", "true")
    view.unmount()
  })

  it.each(["offline", undefined] as const)("omits Stop when status is %s", async status => {
    const view = render(<MachineCard machine={{ ...stable, status }} onDelete={() => {}} onReconnect={() => {}} onStop={() => {}} />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    await view.findByRole("menuitem", { name: "Reconnect…" })
    expect(view.queryByRole("menuitem", { name: "Stop" })).toBeNull()
    expect(view.queryByRole("menuitem", { name: "Refresh…" })).toBeNull()
  })

  it("shows the stable card and unknown observations until live data arrives", () => {
    const view = render(<MachineCard machine={stable} onDelete={() => {}} onReconnect={() => {}} />)
    expect(view.getByText("Computer")).toBeInTheDocument()
    expect(view.getByText("Status unknown")).toBeInTheDocument()
    expect(view.getByText("Status unknown")).toHaveAttribute("data-presence", "unknown")
    expect(view.getByText("Last seen unknown")).toBeInTheDocument()
    expect(view.queryByText("Offline")).toBeNull()
    expect(view.queryByText("Never seen")).toBeNull()
    view.rerender(<MachineCard machine={{ ...stable, status: "online", lastSeenAt: null }} onDelete={() => {}} onReconnect={() => {}} />)
    expect(view.getByText("Online")).toBeInTheDocument()
    expect(view.getByText("Online")).toHaveAttribute("data-presence", "online")
    expect(view.getByText("Never seen")).toBeInTheDocument()
  })
})

describe("machine identity on the card", () => {
  const paired: MachineSummary = { ...stable, hostname: "MOHANKUMAR", displayName: "MOHANKUMAR", nickname: "billing-api", description: "Runs the billing bots", workingDirectory: "/home/me/projects/billing-api", status: "online" }

  it("titles the card with the nickname and keeps hostname, pairing folder and description visible", () => {
    const view = render(<MachineCard machine={paired} onDelete={() => {}} onReconnect={() => {}} />)
    expect(view.getByText("billing-api")).toBeInTheDocument()
    expect(view.getByText(/MOHANKUMAR · darwin · arm64/)).toBeInTheDocument()
    expect(view.getByText("/home/me/projects/billing-api")).toHaveClass("font-mono")
    expect(view.getByText("Runs the billing bots")).toHaveClass("truncate")
  })

  it("does not repeat the hostname when there is no nickname", () => {
    const view = render(<MachineCard machine={{ ...paired, nickname: null, description: null, workingDirectory: null }} onDelete={() => {}} onReconnect={() => {}} />)
    expect(view.getAllByText(/MOHANKUMAR/)).toHaveLength(1)
    expect(view.queryByText(/Paired from/)).toBeNull()
  })

  it("offers Rename in the actions menu", async () => {
    const onRename = vi.fn()
    const view = render(<MachineCard machine={paired} onDelete={() => {}} onReconnect={() => {}} onRename={onRename} />)
    fireEvent.click(view.getByRole("button", { name: "Machine actions" }))
    fireEvent.click(await view.findByRole("menuitem", { name: "Rename…" }))
    expect(onRename).toHaveBeenCalledOnce()
  })
})

describe("machine presence on the card", () => {
  it("shows Stale with a warning pill when the server has not renewed for 45s", () => {
    const lastSeenAt = new Date(Date.now() - 50_000).toISOString()
    const view = render(<MachineCard machine={{ ...stable, status: "online", lastSeenAt }} onDelete={() => {}} onReconnect={() => {}} />)
    const pill = view.container.querySelector("[data-slot=presence-status]")!
    expect(pill).toHaveAttribute("data-presence", "stale")
    expect(pill).toHaveTextContent("Stale")
    expect(view.getByText("Last seen · 50s ago")).toBeInTheDocument()
  })
})
