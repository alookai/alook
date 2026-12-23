import React from "react"
import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { useOptionalOpenUserSettings } from "./use-open-user-settings"

describe("useOptionalOpenUserSettings", () => {
  it("returns undefined outside a community registry or before openUserSettings is registered, then reacts when registered", () => {
    const standalone = renderHook(() => useOptionalOpenUserSettings("appearance"))
    expect(standalone.result.current).toBeUndefined()
    standalone.unmount()

    const queryClient = new QueryClient()
    const registry = createCommunityDbRegistry(queryClient, "viewer-1")
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <CommunityDbProvider registry={registry}>{children}</CommunityDbProvider>
    )
    const { result, unmount } = renderHook(() => useOptionalOpenUserSettings("appearance"), { wrapper })
    expect(result.current).toBeUndefined()

    const openUserSettings = vi.fn()
    act(() => {
      registry.runtime.ui.actions.registerUiHandlers({ openUserSettings })
    })
    expect(result.current).toBeTypeOf("function")
    result.current?.()
    expect(openUserSettings).toHaveBeenCalledExactlyOnceWith("appearance")
    unmount()
  })
})
