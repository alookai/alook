"use client"

import { useDownloadCatalog } from "@/hooks/use-download-catalog"
import { DownloadPageView } from "./download-page"

export function DownloadPageClient() {
  const { catalog, loading } = useDownloadCatalog()
  return <DownloadPageView catalog={catalog} loading={loading} />
}
