import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { render as renderDom, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { AdvancedSettings } from "./user-settings"

const cache = vi.hoisted(() => ({
  clearAll: vi.fn(),
  size: vi.fn(),
  mediaClearAll: vi.fn(),
  mediaSize: vi.fn(),
}))

vi.mock("@/lib/query-persister", () => ({
  clearAllPersistedCaches: cache.clearAll,
  getPersistedCacheSizeBytes: cache.size,
  formatBytes: (bytes: number) => bytes === 1536 ? "1.5 KB" : bytes === 4096 ? "4 KB" : `${bytes} B`,
}))

vi.mock("@/lib/media-cache", () => ({
  mediaCache: {
    getUsageBytes: cache.mediaSize,
    clearAll: cache.mediaClearAll,
  },
}))

vi.mock("@/components/ui/confirm-dialog", () => ({
  ConfirmDialog: ({ open, onConfirm }: { open: boolean; onConfirm: () => Promise<void> }) => (
    open ? <button onClick={() => { void onConfirm() }}>Confirm clear cache</button> : null
  ),
}))

function render(element: React.ReactNode) {
  const client = new QueryClient()
  return renderDom(element, { wrapper: ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> })
}

describe("AdvancedSettings cache size", () => {
  beforeEach(() => {
    cache.clearAll.mockReset()
    cache.size.mockReset()
    cache.mediaClearAll.mockReset()
    cache.mediaSize.mockReset()
    cache.mediaSize.mockResolvedValue(0)
    cache.mediaClearAll.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("shows loading before the all-account cache total resolves", async () => {
    let resolveSize!: (bytes: number) => void
    cache.size.mockReturnValue(new Promise<number>((resolve) => { resolveSize = resolve }))

    render(<AdvancedSettings />)

    expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("Calculating…")
    resolveSize(1536)
    await waitFor(() => {
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("1.5 KB")
    })
  })

  it("shows an empty cache as 0 B", async () => {
    cache.size.mockResolvedValue(0)

    render(<AdvancedSettings />)

    await waitFor(() => {
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("0 B")
    })
  })

  it("shows unavailable when IndexedDB cannot be read", async () => {
    cache.size.mockRejectedValue(new Error("IndexedDB unavailable"))

    render(<AdvancedSettings />)

    await waitFor(() => {
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("Unavailable")
    })
  })

  it("shows 0 B after clearing and before the reload frame", async () => {
    const user = setupUser()
    cache.size.mockResolvedValueOnce(2048).mockResolvedValue(0)
    cache.clearAll.mockResolvedValue(undefined)
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1))
    render(<AdvancedSettings />)
    await waitFor(() => {
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("2048 B")
    })

    await user.click(screen.getByRole("button", { name: "Clear temporary files" }))
    await user.click(screen.getByRole("button", { name: "Confirm clear cache" }))

    await waitFor(() => {
      expect(cache.clearAll).toHaveBeenCalledOnce()
      expect(cache.mediaClearAll).not.toHaveBeenCalled()
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("0 B")
    })
  })

  it("measures and clears cached images independently of temporary files", async () => {
    const user = setupUser()
    let resolveMediaSize!: (bytes: number) => void
    cache.size.mockResolvedValue(1536)
    cache.mediaSize
      .mockReturnValueOnce(new Promise<number>((resolve) => { resolveMediaSize = resolve }))
      .mockResolvedValue(0)

    render(<AdvancedSettings />)

    expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveTextContent("Calculating…")
    resolveMediaSize(4096)
    await waitFor(() => {
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("1.5 KB")
      expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveTextContent("4 KB")
    })

    await user.click(screen.getByTestId(tid.settingsMediaCacheClear))

    await waitFor(() => {
      expect(cache.mediaClearAll).toHaveBeenCalledOnce()
      expect(cache.clearAll).not.toHaveBeenCalled()
      expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveTextContent("0 B")
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("1.5 KB")
    })
  })

  it("shows unavailable and plain error guidance when cached images fail to read or clear", async () => {
    const user = setupUser()
    cache.size.mockResolvedValue(0)
    cache.mediaSize.mockRejectedValue(new Error("IndexedDB unavailable"))
    cache.mediaClearAll.mockRejectedValue(new Error("IndexedDB transaction aborted"))

    render(<AdvancedSettings />)

    await waitFor(() => {
      expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveTextContent("Unavailable")
    })

    await user.click(screen.getByRole("button", { name: "Clear saved images" }))
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Couldn’t finish clearing saved images. Refresh the page and try again.",
      )
    })
  })

  it("renders Storage rows without divide-y hairlines, with Paraglide descriptions and sans tabular-nums sizes", async () => {
    cache.size.mockResolvedValue(2048)
    cache.mediaSize.mockResolvedValue(4096)
    const { container } = render(<AdvancedSettings />)
    await waitFor(() => {
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("2048 B")
      expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveTextContent("4 KB")
    })
    expect(container.querySelector(".divide-y")).toBeNull()
    expect(screen.getByText("Saved images")).toBeInTheDocument()
    expect(screen.getByText("App data saved on this device to load chats faster.")).toBeInTheDocument()
    expect(screen.getByText("Images saved on this device so they open faster.")).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsCacheSize)).toHaveClass("tabular-nums")
    expect(screen.getByTestId(tid.settingsCacheSize)).not.toHaveClass("font-mono")
    expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveClass("tabular-nums")
    expect(screen.getByTestId(tid.settingsMediaCacheSize)).not.toHaveClass("font-mono")
  })
})
