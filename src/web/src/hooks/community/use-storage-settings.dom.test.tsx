import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  getPersistedCacheSizeBytes: vi.fn<() => Promise<number>>(),
  clearAllPersistedCaches: vi.fn<() => Promise<void>>(),
  getUsageBytes: vi.fn<() => Promise<number>>(),
  clearCategory: vi.fn<(category: string) => Promise<void>>(),
  getPartnerThemeTokenCacheBytes: vi.fn<() => number>(),
  clearPartnerThemeTokenCache: vi.fn<() => void>(),
}))

vi.mock("@/lib/query-persister", () => ({
  getPersistedCacheSizeBytes: () => mocks.getPersistedCacheSizeBytes(),
  clearAllPersistedCaches: () => mocks.clearAllPersistedCaches(),
}))

vi.mock("@/lib/media-cache", () => ({
  mediaCache: {
    getUsageBytes: () => mocks.getUsageBytes(),
    clearCategory: (category: string) => mocks.clearCategory(category),
  },
}))

vi.mock("@/lib/theme/partner-theme-token-cache", () => ({
  getPartnerThemeTokenCacheBytes: () => mocks.getPartnerThemeTokenCacheBytes(),
  clearPartnerThemeTokenCache: () => mocks.clearPartnerThemeTokenCache(),
}))

import { useStorageSettings } from "./use-storage-settings"

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  }
}

describe("useStorageSettings localization", () => {
  beforeEach(() => {
    mocks.getPersistedCacheSizeBytes.mockResolvedValue(1024)
    mocks.getUsageBytes.mockResolvedValue(2048)
    mocks.getPartnerThemeTokenCacheBytes.mockReturnValue(256)
    mocks.clearAllPersistedCaches.mockResolvedValue(undefined)
    mocks.clearCategory.mockResolvedValue(undefined)
  })

  afterEach(() => {
    setLocale("en", { reload: false })
    vi.clearAllMocks()
  })

  it("localizes temporary, media, and theme asset clear error fallbacks across locales", async () => {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      mocks.clearAllPersistedCaches.mockRejectedValueOnce(new Error("IndexedDB locked"))
      mocks.clearCategory
        .mockRejectedValueOnce(new DOMException("Blocked", "InvalidStateError"))
        .mockRejectedValueOnce(new Error("CacheStorage quota error"))

      const { result, unmount } = renderHook(() => useStorageSettings(), {
        wrapper: createWrapper(),
      })

      await waitFor(() => {
        expect(result.current.temporaryFilesSize).toBe(1024)
      })

      await act(async () => {
        await result.current.clearTemporaryFiles()
      })
      expect(result.current.clearError).toBe(
        m.community_settings_storage_clear_error_tabs({
          label: m.community_settings_storage_item_temp_files(),
        }),
      )

      await act(async () => {
        await result.current.clearMediaCache()
      })
      expect(result.current.clearError).toBe(
        m.community_settings_storage_clear_error_refresh({
          label: m.community_settings_storage_item_saved_images(),
        }),
      )

      await act(async () => {
        await result.current.clearThemeAssets()
      })
      expect(result.current.clearError).toBe(
        m.community_settings_storage_clear_error_refresh({
          label: m.community_settings_storage_item_theme_assets(),
        }),
      )

      unmount()
    }
  })
})
