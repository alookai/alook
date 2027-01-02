import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { common_status_unavailable } from "#paraglide/messages/common_status_unavailable"
import { pricing_action_unavailable } from "#paraglide/messages/pricing_action_unavailable"
import { setLocale } from "#paraglide/runtime"
import { render as renderDom, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { AdvancedSettings } from "./user-settings"

const cache = vi.hoisted(() => ({
  clearAll: vi.fn(),
  size: vi.fn(),
  mediaClearCategory: vi.fn(),
  mediaSize: vi.fn(),
  themeTokenBytes: vi.fn(),
  themeTokenClear: vi.fn(),
}))

vi.mock("@/lib/query-persister", () => ({
  clearAllPersistedCaches: cache.clearAll,
  getPersistedCacheSizeBytes: cache.size,
  formatBytes: (bytes: number) =>
    bytes === 1536 ? "1.5 KB" : bytes === 4096 ? "4 KB" : bytes === 6144 ? "6 KB" : `${bytes} B`,
}))

vi.mock("@/lib/media-cache", () => ({
  mediaCache: {
    getUsageBytes: cache.mediaSize,
    clearCategory: cache.mediaClearCategory,
  },
}))

vi.mock("@/lib/theme/partner-theme-token-cache", () => ({
  getPartnerThemeTokenCacheBytes: cache.themeTokenBytes,
  clearPartnerThemeTokenCache: cache.themeTokenClear,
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
    cache.mediaClearCategory.mockReset()
    cache.mediaSize.mockReset()
    cache.themeTokenBytes.mockReset()
    cache.themeTokenClear.mockReset()
    cache.mediaSize.mockResolvedValue(0)
    cache.mediaClearCategory.mockResolvedValue(undefined)
    cache.themeTokenBytes.mockReturnValue(0)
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

    const first = render(<AdvancedSettings />)
    await waitFor(() => {
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("Unavailable")
    })
    first.unmount()

    setLocale("ko")
    try {
      const second = render(<AdvancedSettings />)
      await waitFor(() => {
        expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent(common_status_unavailable())
      })
      expect(screen.getByTestId(tid.settingsCacheSize)).not.toHaveTextContent(pricing_action_unavailable())
      second.unmount()
    } finally {
      setLocale("en")
    }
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
      expect(cache.mediaClearCategory).not.toHaveBeenCalled()
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("0 B")
    })
  })

  it("measures and clears saved images and theme assets independently of temporary files", async () => {
    const user = setupUser()
    let resolveMediaSize!: (bytes: number) => void
    cache.size.mockResolvedValue(1536)
    cache.mediaSize.mockImplementation((_signal?: AbortSignal, opts?: { category?: string }) => {
      if (opts?.category === "theme-assets") return Promise.resolve(4096)
      return new Promise<number>((resolve) => { resolveMediaSize = resolve })
    })
    cache.themeTokenBytes.mockReturnValue(2048)

    render(<AdvancedSettings />)

    expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveTextContent("Calculating…")
    resolveMediaSize(4096)
    await waitFor(() => {
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("1.5 KB")
      expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveTextContent("4 KB")
      expect(screen.getByTestId(tid.settingsThemeAssetsCacheSize)).toHaveTextContent("6 KB")
    })

    cache.mediaSize.mockImplementation((_signal?: AbortSignal, opts?: { category?: string }) =>
      Promise.resolve(opts?.category === "theme-assets" ? 4096 : 0),
    )
    await user.click(screen.getByTestId(tid.settingsMediaCacheClear))

    await waitFor(() => {
      expect(cache.mediaClearCategory).toHaveBeenCalledWith("media")
      expect(cache.themeTokenClear).not.toHaveBeenCalled()
      expect(cache.clearAll).not.toHaveBeenCalled()
      expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveTextContent("0 B")
      expect(screen.getByTestId(tid.settingsThemeAssetsCacheSize)).toHaveTextContent("6 KB")
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("1.5 KB")
    })

    cache.mediaSize.mockResolvedValue(0)
    cache.themeTokenBytes.mockReturnValue(0)
    await user.click(screen.getByTestId(tid.settingsThemeAssetsCacheClear))

    await waitFor(() => {
      expect(cache.mediaClearCategory).toHaveBeenCalledWith("theme-assets")
      expect(cache.themeTokenClear).toHaveBeenCalledOnce()
      expect(screen.getByTestId(tid.settingsThemeAssetsCacheSize)).toHaveTextContent("0 B")
      expect(screen.getByTestId(tid.settingsCacheSize)).toHaveTextContent("1.5 KB")
    })
  })

  it("shows unavailable and plain error guidance when cached images fail to read or clear", async () => {
    const user = setupUser()
    cache.size.mockResolvedValue(0)
    cache.mediaSize.mockRejectedValue(new Error("IndexedDB unavailable"))
    cache.mediaClearCategory.mockRejectedValue(new Error("IndexedDB transaction aborted"))

    render(<AdvancedSettings />)

    await waitFor(() => {
      expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveTextContent("Unavailable")
      expect(screen.getByTestId(tid.settingsThemeAssetsCacheSize)).toHaveTextContent("Unavailable")
    })

    await user.click(screen.getByRole("button", { name: "Clear saved images" }))
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Couldn’t finish clearing saved images. Refresh the page and try again.",
      )
    })

    await user.click(screen.getByRole("button", { name: "Clear theme assets" }))
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Couldn’t finish clearing theme assets. Refresh the page and try again.",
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
      expect(screen.getByTestId(tid.settingsThemeAssetsCacheSize)).toHaveTextContent("4 KB")
    })
    expect(container.querySelector(".divide-y")).toBeNull()
    expect(screen.getByText("Saved images")).toBeInTheDocument()
    expect(screen.getByText("Theme assets")).toBeInTheDocument()
    expect(screen.getByText("App data saved on this device to load chats faster.")).toBeInTheDocument()
    expect(screen.getByText("Images saved on this device so they open faster.")).toBeInTheDocument()
    expect(screen.getByText("Server theme art saved on this device.")).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsCacheSize)).toHaveClass("tabular-nums")
    expect(screen.getByTestId(tid.settingsCacheSize)).not.toHaveClass("font-mono")
    expect(screen.getByTestId(tid.settingsMediaCacheSize)).toHaveClass("tabular-nums")
    expect(screen.getByTestId(tid.settingsMediaCacheSize)).not.toHaveClass("font-mono")
    expect(screen.getByTestId(tid.settingsThemeAssetsCacheSize)).toHaveClass("tabular-nums")
    expect(screen.getByTestId(tid.settingsThemeAssetsCacheSize)).not.toHaveClass("font-mono")
  })
})
