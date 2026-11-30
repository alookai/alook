import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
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
