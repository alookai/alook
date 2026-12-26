"use client"

import "@/app/community-utilities.css"
import "@/components/brand/technostalgia-community.css"
import { useMemo } from "react"
import { usePathname } from "next/navigation"
import { useQuery } from "@tanstack/react-query"
import { formatDashboardUpdated, parseDashboardContent } from "@alook/shared/dashboard"
import { AlookDashboardView } from "@/components/community/pages/alook-dashboard-view"
import { ArtifactErrorState, PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { NotFoundContent } from "@/components/layout/not-found-content"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { PublicQueryProvider } from "@/lib/application-owner"

const PUBLIC_DASHBOARD_PATH = /^\/d\/([A-Za-z0-9_-]{32,64})\/?$/
const PUBLIC_DASHBOARD_POLL_MS = 10_000

interface PublicDashboardPayload {
  title: string
  markdown: string
  updatedAt?: string
  etag?: string
}

async function fetchPublicDashboard(token: string, signal?: AbortSignal): Promise<PublicDashboardPayload> {
  const res = await fetch(`/api/public/pages/${encodeURIComponent(token)}/dashboard`, {
    method: "GET",
    credentials: "omit",
    signal,
  })
  if (!res.ok) throw Object.assign(new Error(`Dashboard request failed (${res.status})`), { status: res.status })
  const body = (await res.json()) as Partial<PublicDashboardPayload> | null
  if (!body || typeof body.title !== "string" || !body.title || typeof body.markdown !== "string") {
    throw new Error("Invalid dashboard response")
  }
  return { title: body.title, markdown: body.markdown, updatedAt: body.updatedAt, etag: body.etag }
}

const LoadingShell = () => (
  <div className="relative min-h-dvh bg-background">
    <PageLoadingOverlay compact label="Opening Dashboard…" />
  </div>
)

function PublicDashboardInner({ token }: { token: string }) {
  const query = useQuery({
    queryKey: ["public-dashboard", token],
    queryFn: ({ signal }) => fetchPublicDashboard(token, signal),
    refetchInterval: PUBLIC_DASHBOARD_POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
  })
  const parsed = useMemo(() => (query.data ? parseDashboardContent(query.data.markdown) : null), [query.data])
  const errStatus = (query.error as { status?: number } | null)?.status
  if (errStatus === 404) return <NotFoundContent homeHref="/" />
  if (query.isPending && !query.data) return <LoadingShell />
  const errorDesc = !query.data
    ? (query.error instanceof Error ? query.error.message : "Dashboard unavailable.")
    : parsed && !parsed.ok ? parsed.error : null
  if (errorDesc || !query.data || !parsed?.ok) {
    return (
      <div className="flex min-h-dvh flex-col bg-background">
        <ArtifactErrorState
          error={{ kind: "error", title: "Could not display dashboard", description: errorDesc ?? "Dashboard unavailable.", retryable: true }}
          onRetry={() => { void query.refetch() }}
        />
      </div>
    )
  }
  return (
    <div className="min-h-dvh bg-background">
      <AlookDashboardView
        title={query.data.title} content={parsed.data} schemaKey={query.data.etag}
        updatedLabel={formatDashboardUpdated(query.data.updatedAt)}
      />
    </div>
  )
}

export function DashboardShellClient() {
  const hydrated = useHydratedClient()
  const pathname = usePathname()
  if (!hydrated) return <LoadingShell />
  const token = pathname ? PUBLIC_DASHBOARD_PATH.exec(pathname)?.[1] ?? null : null
  if (!token) return <NotFoundContent homeHref="/" />
  return <PublicQueryProvider><PublicDashboardInner token={token} /></PublicQueryProvider>
}
