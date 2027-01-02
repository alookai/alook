"use client"

import { useEffect, useState } from "react"
import { RETIRED_DOWNLOAD_TARGET_IDS } from "@alook/shared/release-manifest"
import type { DownloadCatalog } from "@/lib/download-catalog"
import { DOWNLOAD_TARGETS, type DownloadInstaller, type DownloadTargetId } from "@/lib/download-platforms"

type DownloadCatalogState = {
  catalog: DownloadCatalog
  loading: boolean
}

const VALID_TARGET_IDS = new Set<string>(DOWNLOAD_TARGETS.map((target) => target.id))

function parseInstaller(value: unknown): DownloadInstaller | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  if (
    typeof item.id !== "string"
    || !VALID_TARGET_IDS.has(item.id)
    || typeof item.version !== "string"
    || typeof item.url !== "string"
    || typeof item.bytes !== "number"
    || !Number.isFinite(item.bytes)
  ) {
    return null
  }
  return {
    id: item.id as DownloadTargetId,
    version: item.version,
    url: item.url,
    bytes: item.bytes,
  }
}

function parseDownloadCatalog(value: unknown): DownloadCatalog | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.installers) || typeof record.unavailable !== "boolean") return null
  const installers: DownloadInstaller[] = []
  const seenRetiredIds = new Set<string>()
  for (const raw of record.installers) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const rawId = (raw as Record<string, unknown>).id
      if (typeof rawId === "string" && RETIRED_DOWNLOAD_TARGET_IDS.has(rawId)) {
        if (seenRetiredIds.has(rawId)) return null
        seenRetiredIds.add(rawId)
        continue
      }
    }
    const parsed = parseInstaller(raw)
    if (!parsed) return null
    installers.push(parsed)
  }
  return { installers, unavailable: record.unavailable }
}

const UNAVAILABLE_CATALOG: DownloadCatalog = { installers: [], unavailable: true }

export function useDownloadCatalog(enabled = true): DownloadCatalogState {
  const [state, setState] = useState<DownloadCatalogState>({
    catalog: { installers: [], unavailable: false },
    loading: enabled,
  })

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    void fetch("/api/releases/catalog", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return UNAVAILABLE_CATALOG
        return parseDownloadCatalog(await response.json()) ?? UNAVAILABLE_CATALOG
      })
      .catch(() => UNAVAILABLE_CATALOG)
      .then((catalog) => {
        if (!controller.signal.aborted) {
          setState({ catalog, loading: false })
        }
      })
    return () => {
      controller.abort()
    }
  }, [enabled])

  return state
}
