"use client"

import "@/app/community-utilities.css"
import "@/components/brand/technostalgia-community.css"
import { useState } from "react"
import { usePathname } from "next/navigation"
import {
  community_pages_dashboard_load_error_desc,
} from "#paraglide/messages/community_pages_dashboard_load_error_desc"
import {
  community_pages_dashboard_open_error_title,
} from "#paraglide/messages/community_pages_dashboard_open_error_title"
import * as m from "#paraglide/messages"
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  DashboardSurfaceState,
  dashboardPollInterval,
  isTerminalDashboardStatus,
} from "@/components/community/pages/alook-dashboard-view"
import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { NotFoundContent } from "@/components/layout/not-found-content"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { getDocumentSsrLocale, toCompiledLocale } from "@/lib/i18n/locale"
import { useLocaleDictReady } from "@/lib/i18n/locale-dict-client"

const PUBLIC_DASHBOARD_PATH = /^\/d\/([A-Za-z0-9_-]{43})\/?$/

interface PublicDashboardPayload {
  title: string
  markdown: string
  updatedAt?: string
  etag?: string
}

async function fetchPublicDashboard(
  token: string,
  previous?: PublicDashboardPayload,
  signal?: AbortSignal,
): Promise<PublicDashboardPayload> {
  const headers = previous?.etag ? { "If-None-Match": `"${previous.etag}"` } : undefined
  const res = await fetch(`/api/public/pages/${encodeURIComponent(token)}/dashboard`, {
    method: "GET",
    cache: "no-store",
    credentials: "omit",
    ...(headers ? { headers } : {}),
    signal,
  })
  if (res.status === 304 && previous) return previous
  if (!res.ok) throw Object.assign(new Error(`Dashboard request failed (${res.status})`), { status: res.status })
  const body = (await res.json()) as Partial<PublicDashboardPayload> | null
  if (!body || typeof body.title !== "string" || !body.title || typeof body.markdown !== "string") {
    throw new Error("Invalid dashboard response")
  }
  return { title: body.title, markdown: body.markdown, updatedAt: body.updatedAt, etag: body.etag }
}

function PublicDashboardInner({ token }: { token: string }) {
  const queryClient = useQueryClient()
  const queryKey = ["public-dashboard", token] as const
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchPublicDashboard(token, queryClient.getQueryData<PublicDashboardPayload>(queryKey), signal),
    refetchInterval: (q) => dashboardPollInterval(q.state.error),
    refetchIntervalInBackground: false,
    retry: false,
  })
  const errStatus = (query.error as { status?: number } | null)?.status
  if (errStatus === 404 || errStatus === 410) return <NotFoundContent homeHref="/" />
  const fetchError = query.isError && (!query.data || isTerminalDashboardStatus(errStatus))
    ? {
        kind: "error" as const,
        title: community_pages_dashboard_open_error_title(),
        description: community_pages_dashboard_load_error_desc(),
        retryable: true,
      }
    : null
  return (
    <div className="relative flex min-h-dvh flex-col bg-background">
      <DashboardSurfaceState
        loading={query.isPending}
        fetchError={fetchError}
        data={query.data ?? null}
        dashboardId={token}
        onRetry={() => { void query.refetch() }}
      />
    </div>
  )
}

export function DashboardShellClient() {
  const hydrated = useHydratedClient()
  const dictReady = useLocaleDictReady()
  const pathname = usePathname()
  const [queryClient] = useState(() => new QueryClient())
  if (!hydrated || !dictReady) {
    const labelOptions = hydrated ? undefined : { locale: toCompiledLocale(getDocumentSsrLocale()) }
    return (
      <div className="relative min-h-dvh bg-background">
        <PageLoadingOverlay compact label={m.community_pages_opening_dashboard({}, labelOptions)} />
      </div>
    )
  }
  const token = pathname ? PUBLIC_DASHBOARD_PATH.exec(pathname)?.[1] ?? null : null
  if (!token) return <NotFoundContent homeHref="/" />
  return (
    <QueryClientProvider client={queryClient}>
      <PublicDashboardInner token={token} />
    </QueryClientProvider>
  )
}
