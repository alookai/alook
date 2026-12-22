import { createElement, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { renderHook } from "@/test/react-dom-harness"

const dbRail = vi.hoisted(() => ({
  current: {
    servers: [],
    folders: [{ id: "db-folder", name: "Canonical", position: 0, servers: [] }],
  },
}))
const registryActive = vi.hoisted(() => ({ current: true }))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useServerRailProjection: () => registryActive.current ? dbRail.current : null,
  useServerRailStructure: () => registryActive.current ? dbRail.current : null,
  useOptionalCommunityDbRegistry: () => registryActive.current
    ? {
        isOnlineAccount: () => true,
        authenticationBindings: { subscribe: () => ({ unsubscribe: () => undefined }) },
      }
    : null,
}))
vi.mock("@/lib/api/client", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }))

import { useFolders } from "./use-folders"

describe("useFolders canonical projection", () => {
  it("prefers the canonical rail while the transport query is pending", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: PropsWithChildren) => createElement(
      QueryClientProvider,
      { client },
      children,
    )
    const rendered = renderHook(useFolders, { wrapper })

    expect(rendered.result.current.folders).toEqual(dbRail.current.folders)
    rendered.unmount()
    client.clear()
  })

  it("does not expose old transport DTOs without a canonical registry", () => {
    registryActive.current = false
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
    client.setQueryData(["community", "folders"], {
      folders: [{ id: "query-folder", name: "Query", position: 0, servers: [] }],
    })
    const wrapper = ({ children }: PropsWithChildren) => createElement(
      QueryClientProvider,
      { client },
      children,
    )
    const rendered = renderHook(useFolders, { wrapper })

    expect(rendered.result.current.folders).toEqual([])
    rendered.unmount()
    client.clear()
    registryActive.current = true
  })
})
