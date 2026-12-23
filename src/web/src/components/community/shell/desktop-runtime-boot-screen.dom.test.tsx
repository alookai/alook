import React from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { DesktopRuntimeBootScreen } from "./desktop-runtime-boot-screen"

vi.mock("@/components/brand/alook-loading/alook-loading", () => ({
  AlookLoading: ({ paused, label }: { paused?: boolean; label?: string }) => (
    <div data-testid="mock-alook-loading" data-paused={String(Boolean(paused))} aria-label={label} />
  ),
}))

describe("DesktopRuntimeBootScreen", () => {
  it("renders pure baseline Logo with hidden status/progress during <220ms fast check", () => {
    render(<DesktopRuntimeBootScreen phase="checking" checkingRevealed={false} />)
    expect(screen.getByTestId("desktop-runtime-boot")).toHaveAttribute("data-boot-phase", "checking")
    expect(screen.getByTestId("mock-alook-loading")).toHaveAttribute("data-paused", "false")
    expect(screen.queryByText("Preparing Alook…")).toBeNull()
    expect(screen.queryByRole("button", { name: /Try again/i })).toBeNull()
  })

  it("renders Downloading components… with strictly monotonic scaleX progress bar, tabular byte readout, and truthful starting hints", () => {
    const view = render(
      <DesktopRuntimeBootScreen
        phase="downloading"
        downloadedBytes={24.6 * 1024 * 1024}
        totalBytes={52.8 * 1024 * 1024}
      />,
    )
    expect(screen.getByText("Downloading components…")).toBeVisible()
    expect(screen.getByText("24.6 MB / 52.8 MB")).toBeVisible()
    const progressbar = screen.getByRole("progressbar", { name: "Setup progress" })
    expect(progressbar).toHaveAttribute("aria-valuenow", "34")
    expect(view.container.querySelector('[data-slot="desktop-runtime-boot-progress-shimmer"]')).toBeNull()

    // Indeterminate download renders GPU-composited shimmer with motion-reduce guard.
    view.rerender(<DesktopRuntimeBootScreen phase="downloading" downloadedBytes={1024} totalBytes={null} />)
    const indeterminateShimmer = view.container.querySelector('[data-slot="desktop-runtime-boot-progress-shimmer"]')
    expect(indeterminateShimmer).not.toBeNull()
    expect(indeterminateShimmer?.className).toContain("alook-boot-progress-shimmer")
    expect(indeterminateShimmer?.className).toContain("motion-reduce:animate-none")

    view.rerender(<DesktopRuntimeBootScreen phase="verifying" />)
    expect(screen.getByRole("progressbar", { name: "Setup progress" })).toHaveAttribute("aria-valuenow", "76")
    expect(view.container.querySelector('[data-slot="desktop-runtime-boot-progress-shimmer"]')).not.toBeNull()

    view.rerender(
      <DesktopRuntimeBootScreen phase="starting" startingStage="auto_pair" startingElapsedMs={1_500} />,
    )
    expect(screen.getByText("Starting up…")).toBeVisible()
    expect(screen.getByText("Setting up this computer…")).toBeVisible()
    expect(screen.getByRole("progressbar", { name: "Setup progress" })).toHaveAttribute("aria-valuenow", "82")
    const startingShimmer = view.container.querySelector('[data-slot="desktop-runtime-boot-progress-shimmer"]')
    expect(startingShimmer).not.toBeNull()
    expect(startingShimmer?.className).toContain("motion-reduce:animate-none")
    const meta = view.container.querySelector('[data-slot="desktop-runtime-boot-meta"]')
    expect(meta?.className).not.toContain("-translate-y-2")

    view.rerender(
      <DesktopRuntimeBootScreen phase="starting" startingStage="auto_pair" startingElapsedMs={9_000} />,
    )
    expect(screen.getByText("Checking installed tools…")).toBeVisible()
    expect(screen.getByRole("progressbar", { name: "Setup progress" })).toHaveAttribute("aria-valuenow", "88")

    // Paused disables shimmer cleanly.
    view.rerender(
      <DesktopRuntimeBootScreen phase="starting" startingStage="auto_pair" startingElapsedMs={9_000} paused />,
    )
    expect(view.container.querySelector('[data-slot="desktop-runtime-boot-progress-shimmer"]')).toBeNull()
  })

  it("renders only a single Try again button on offline and online errors with Logo paused and zero Continue offline button", () => {
    const onRetry = vi.fn()
    const view = render(
      <DesktopRuntimeBootScreen
        phase="error"
        offline
        onRetry={onRetry}
      />,
    )

    expect(screen.getByTestId("mock-alook-loading")).toHaveAttribute("data-paused", "true")
    expect(screen.getByText("Couldn’t finish setup.")).toBeVisible()
    expect(screen.getByText("You’re offline. Reconnect and try again.")).toBeVisible()
    const offlineButtons = screen.getAllByRole("button")
    expect(offlineButtons).toHaveLength(1)
    expect(offlineButtons[0]).toHaveAccessibleName(/Try again/i)
    expect(screen.queryByRole("button", { name: /Continue offline/i })).toBeNull()
    fireEvent.click(offlineButtons[0]!)
    expect(onRetry).toHaveBeenCalledTimes(1)

    view.rerender(
      <DesktopRuntimeBootScreen
        phase="error"
        offline={false}
        errorMessage="Check your connection and try again."
        onRetry={onRetry}
      />,
    )
    expect(screen.getByText("Check your connection and try again.")).toBeVisible()
    expect(screen.getAllByRole("button")).toHaveLength(1)
    expect(screen.queryByRole("button", { name: /Continue offline/i })).toBeNull()
  })

  it("centers Logo and fixed-height expanded tray as one optical unit without absolute top-full overhang", () => {
    const { container } = render(
      <DesktopRuntimeBootScreen
        phase="error"
        offline
        onRetry={vi.fn()}
      />,
    )
    const tray = container.querySelector('[data-slot="desktop-runtime-boot-tray"]')
    expect(tray).not.toBeNull()
    expect(tray?.className).not.toContain("absolute")
    expect(tray?.className).not.toContain("top-full")
    expect(tray?.className).not.toContain("w-72")
    expect(tray?.className).toMatch(/\bh-36\b/)
    expect(tray?.className).toMatch(/\b(w-80|max-w-sm)\b/)
  })
})
