"use client"

import * as m from "#paraglide/messages"
import { useLayoutEffect } from "react"
import { useAtom, useCreateAtom, useCreateStore } from "@tanstack/react-store"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  clearAllPersistedCaches,
  getPersistedCacheSizeBytes,
} from "@/lib/query-persister"
import { mediaCache } from "@/lib/media-cache"
import {
  clearPartnerThemeTokenCache,
  getPartnerThemeTokenCacheBytes,
} from "@/lib/theme/partner-theme-token-cache"

export type StorageSizeState = "loading" | "unavailable" | number

const CACHE_SIZE_QUERY_KEY = ["device", "cache", "size"] as const
const MEDIA_CACHE_SIZE_QUERY_KEY = ["device", "media-cache", "size"] as const
const THEME_ASSETS_CACHE_SIZE_QUERY_KEY = ["device", "theme-assets-cache", "size"] as const

function toStorageSizeState(isPending: boolean, isError: boolean, data: number | undefined): StorageSizeState {
  if (isPending) return "loading"
  if (isError || data === undefined) return "unavailable"
  return data
}

function formatClearError(error: unknown, label: string, suggestClosingTabs: boolean): string {
  const rawMsg = error instanceof DOMException
    ? ""
    : error instanceof Error
      ? error.message.trim()
      : ""
  if (!rawMsg || /indexeddb|cachestorage/i.test(rawMsg)) {
    return suggestClosingTabs
      ? m.community_settings_storage_clear_error_tabs({ label })
      : m.community_settings_storage_clear_error_refresh({ label })
  }
  return rawMsg
}

export function useStorageSettings() {
  const [confirmTemporaryClearOpen, setConfirmTemporaryClearOpen] = useAtom(useCreateAtom(false))
  const [clearError, setClearError] = useAtom(useCreateAtom<string | null>(null))
  const queryClient = useQueryClient()
  const temporarySize = useQuery({
    queryKey: CACHE_SIZE_QUERY_KEY,
    queryFn: ({ signal }) => getPersistedCacheSizeBytes(signal),
    retry: false,
    staleTime: 0,
  })
  const mediaSize = useQuery({
    queryKey: MEDIA_CACHE_SIZE_QUERY_KEY,
    queryFn: ({ signal }) => mediaCache.getUsageBytes(signal, { category: "media" }),
    retry: false,
    staleTime: 0,
  })
  const themeAssetsSize = useQuery({
    queryKey: THEME_ASSETS_CACHE_SIZE_QUERY_KEY,
    queryFn: async ({ signal }) =>
      (await mediaCache.getUsageBytes(signal, { category: "theme-assets" }))
      + getPartnerThemeTokenCacheBytes(),
    retry: false,
    staleTime: 0,
  })
  const clearTemporaryMutation = useMutation({ mutationFn: clearAllPersistedCaches })
  const clearMediaMutation = useMutation({ mutationFn: () => mediaCache.clearCategory("media") })
  const clearThemeAssetsMutation = useMutation({
    mutationFn: async () => {
      await mediaCache.clearCategory("theme-assets")
      clearPartnerThemeTokenCache()
    },
  })
  const view = useCreateStore({ active: true, generation: 0 })

  useLayoutEffect(() => {
    view.setState((state) => ({ ...state, active: true }))
    return () => view.setState((state) => ({ active: false, generation: state.generation + 1 }))
  }, [view])

  const runClear = async (options: {
    queryKey: readonly string[]
    mutate: () => Promise<void>
    label: string
    suggestClosingTabs: boolean
    closeConfirm?: boolean
  }) => {
    setClearError(null)
    const generation = view.get().generation
    const query = queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true })
    const assertActive = () => {
      const state = view.get()
      if (!state.active || state.generation !== generation) {
        throw new DOMException("Retired cache settings view", "AbortError")
      }
    }
    try {
      await queryClient.cancelQueries({ queryKey: options.queryKey, exact: true })
      assertActive()
      await options.mutate()
      assertActive()
      if (query && queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true }) === query) {
        await queryClient.refetchQueries({ queryKey: options.queryKey, exact: true })
      }
      assertActive()
      if (options.closeConfirm) setConfirmTemporaryClearOpen(false)
    } catch (error) {
      try { assertActive() } catch { return }
      if (error instanceof DOMException && error.name === "AbortError") return
      setClearError(formatClearError(error, options.label, options.suggestClosingTabs))
      if (options.closeConfirm) setConfirmTemporaryClearOpen(false)
    }
  }

  return {
    confirmTemporaryClearOpen,
    setConfirmTemporaryClearOpen,
    clearError,
    temporaryFilesSize: toStorageSizeState(temporarySize.isPending, temporarySize.isError, temporarySize.data),
    mediaCacheSize: toStorageSizeState(mediaSize.isPending, mediaSize.isError, mediaSize.data),
    themeAssetsSize: toStorageSizeState(
      themeAssetsSize.isPending,
      themeAssetsSize.isError,
      themeAssetsSize.data,
    ),
    clearingTemporaryFiles: clearTemporaryMutation.isPending,
    clearingMediaCache: clearMediaMutation.isPending,
    clearingThemeAssets: clearThemeAssetsMutation.isPending,
    clearTemporaryFiles: () => runClear({
      queryKey: CACHE_SIZE_QUERY_KEY,
      mutate: () => clearTemporaryMutation.mutateAsync(),
      label: m.community_settings_storage_item_temp_files(),
      suggestClosingTabs: true,
      closeConfirm: true,
    }),
    clearMediaCache: () => runClear({
      queryKey: MEDIA_CACHE_SIZE_QUERY_KEY,
      mutate: () => clearMediaMutation.mutateAsync(),
      label: m.community_settings_storage_item_saved_images(),
      suggestClosingTabs: false,
    }),
    clearThemeAssets: () => runClear({
      queryKey: THEME_ASSETS_CACHE_SIZE_QUERY_KEY,
      mutate: () => clearThemeAssetsMutation.mutateAsync(),
      label: m.community_settings_storage_item_theme_assets(),
      suggestClosingTabs: false,
    }),
  }
}
