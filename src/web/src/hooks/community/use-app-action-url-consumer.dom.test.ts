import { QueryClientProvider } from "@tanstack/react-query"
import { renderHook } from "@testing-library/react"
import { createElement, type ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createCommunityQueryOwner } from "@/test/community-query-owner"

const trackAnalyticsEvent = vi.hoisted(() => vi.fn())

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent,
}))

import { useAppActionUrlConsumer } from "./use-app-action-url-consumer"

function makeWrapper(owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: owner.client }, children)
  }
}

describe("useAppActionUrlConsumer", () => {
  beforeEach(() => {
    trackAnalyticsEvent.mockReset()
  })

  it("opens the Tasks panel and clears ?panel=tasks once consumed", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    const replace = vi.fn()

    const { rerender, unmount } = renderHook(
      ({ href }: { href: string }) =>
        useAppActionUrlConsumer(href, "mobile", { replace }),
      {
        initialProps: { href: "/c/me?panel=tasks" },
        wrapper: makeWrapper(owner),
      },
    )

    expect(owner.registry.runtime.ui.get().tasksPanelOpen).toBe(true)
    expect(replace).toHaveBeenCalledTimes(1)
    expect(replace).toHaveBeenCalledWith("/c/me")
    expect(trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "app_action.dispatch",
      surface: "url",
      target: "open_panel.tasks",
      outcome: "ok",
    }))

    // Re-rendering with the same href does not double-dispatch.
    rerender({ href: "/c/me?panel=tasks" })
    expect(replace).toHaveBeenCalledTimes(1)
    expect(trackAnalyticsEvent).toHaveBeenCalledTimes(1)

    // Clearing the query param resets consumption so a future tap can re-open.
    owner.registry.runtime.ui.actions.closeTasksPanel()
    rerender({ href: "/c/me" })
    expect(owner.registry.runtime.ui.get().tasksPanelOpen).toBe(false)

    rerender({ href: "/c/me?panel=tasks" })
    expect(owner.registry.runtime.ui.get().tasksPanelOpen).toBe(true)
    expect(replace).toHaveBeenCalledTimes(2)
    unmount()
  })

  it("ignores non-panel and invalid panel query strings fail-closed", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    const replace = vi.fn()

    for (const href of [
      "/c/me",
      "/c/me/bots",
      "/c/me?panel=unknown",
      "/c/me?panel=tasks&extra=1",
      "/c/channels/srv_1/ch_1?seq=12",
    ]) {
      const { unmount } = renderHook(
        () => useAppActionUrlConsumer(href, "desktop", { replace }),
        { wrapper: makeWrapper(owner) },
      )
      unmount()
    }

    expect(owner.registry.runtime.ui.get().tasksPanelOpen).toBe(false)
    expect(replace).not.toHaveBeenCalled()
    expect(trackAnalyticsEvent).not.toHaveBeenCalled()
  })
})
