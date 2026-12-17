import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { createPreloadableLazy } from "./preloadable-lazy"

describe("createPreloadableLazy", () => {
  it("recovers both mounted consumers when one retries a shared rejected load", async () => {
    const loader = vi.fn(async () => {
      return function RetryPanel({ label }: { label: string }) {
        return <div>{label}</div>
      }
    }).mockRejectedValueOnce(new Error("offline"))
    const lazy = createPreloadableLazy(loader, undefined, {
      errorFallback: retry => <button type="button" onClick={retry}>Retry</button>,
    })
    render(<><lazy.Component label="First" /><lazy.Component label="Second" /></>)

    await waitFor(() => expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(2))
    expect(loader).toHaveBeenCalledOnce()
    fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]!)
    await waitFor(() => {
      expect(screen.getByText("First")).toBeVisible()
      expect(screen.getByText("Second")).toBeVisible()
    })
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull()
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it("renders synchronously on the first frame after preload resolves", async () => {
    const loader = vi.fn(async () => {
      return function PreloadedPanel({ label }: { label: string }) {
        return <div data-testid="preloaded-panel">{label}</div>
      }
    })
    const lazy = createPreloadableLazy(loader, () => <div data-testid="loading">Loading…</div>)

    await lazy.preload()
    render(<lazy.Component label="Instant" />)

    expect(screen.getByTestId("preloaded-panel").textContent).toBe("Instant")
    expect(screen.queryByTestId("loading")).toBeNull()
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it("renders fallback until cold load resolves, and clears pending promise after rejection", async () => {
    let resolveSecond!: (value: React.ComponentType<{ label: string }>) => void
    const loader = vi.fn<() => Promise<React.ComponentType<{ label: string }>>>()
      .mockRejectedValueOnce(new Error("transient chunk error"))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveSecond = resolve
      }))

    const lazy = createPreloadableLazy(loader, () => <div data-testid="fallback">Opening…</div>)

    await expect(lazy.preload()).rejects.toThrow("transient chunk error")

    render(<lazy.Component label="Recovered" />)
    expect(screen.getByTestId("fallback").textContent).toBe("Opening…")

    await act(async () => {
      resolveSecond(function RecoveredPanel({ label }: { label: string }) {
        return <div data-testid="recovered-panel">{label}</div>
      })
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(screen.getByTestId("recovered-panel").textContent).toBe("Recovered")
    })
    expect(loader).toHaveBeenCalledTimes(2)
  })
})
