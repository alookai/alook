import { afterEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { UserBarExtensionSlot } from "../user-bar/user-bar-extension-slot"
import { installInboxOutsideDismissGuard } from "@/hooks/community/use-inbox-outside-dismiss"
import {
  businessSchemaLifecycle,
  registerAutoReloadBlocker,
  registerAutoReloadCleanlinessProbe,
} from "@/lib/business-schema-lifecycle"
import { WEB_BUILD_ID } from "@/lib/web-build"

afterEach(() => {
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
  sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.doUnmock("./community-inbox-popover")
  vi.doUnmock("./inbox-deck-placeholders")
  vi.resetModules()
})

describe("community-inbox-popover-lazy", () => {
  it("swallows failed hover/focus preload rejections without unhandledRejection and recovers on retry", async () => {
    let attempt = 0
    const loaderSpy = vi.fn()
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)

    try {
      vi.resetModules()
      vi.doMock("./community-inbox-popover", () => {
        attempt += 1
        loaderSpy(attempt)
        if (attempt === 1) {
          return Promise.reject(new Error("ChunkLoadError: Loading inbox chunk failed"))
        }
        return Promise.resolve({
          InboxPopover: ({ liveUnreadMessages }: { liveUnreadMessages?: boolean }) => (
            <div data-testid="recovered-inbox-popover" data-live={String(Boolean(liveUnreadMessages))}>
              Inbox recovered #{attempt}
            </div>
          ),
        })
      })

      const { LazyInboxPopover, preloadInboxPopover } = await import("./community-inbox-popover-lazy")

      preloadInboxPopover()
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(loaderSpy).toHaveBeenCalledTimes(1)
      expect(unhandled).not.toHaveBeenCalled()

      preloadInboxPopover()
      const view = render(
        <LazyInboxPopover
          unreads={[]}
          unreadDms={[]}
          mentions={[]}
          marked={[]}
          hasProjectedUnreads
          hasProjectedMentions
          liveUnreadMessages
          onOpenThread={vi.fn()}
        />,
      )

      await waitFor(() => {
        expect(view.getByTestId("recovered-inbox-popover")).toHaveTextContent("Inbox recovered #2")
      })
      expect(loaderSpy).toHaveBeenCalledTimes(2)
      expect(unhandled).not.toHaveBeenCalled()
      view.unmount()
    } finally {
      process.off("unhandledRejection", unhandled)
    }
  })

  it("preloads inbox-work-thread-card alongside InboxPopover and renders aligned InboxWorkThreadCardSkeleton without bare Loading text", async () => {
    const workCardPreloadSpy = vi.fn()
    vi.resetModules()
    vi.doMock("./community-inbox-popover", () => ({
      InboxPopover: () => <div data-testid="mock-inbox-popover" />,
    }))
    vi.doMock("./inbox-deck-placeholders", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./inbox-deck-placeholders")>()
      return {
        ...actual,
        preloadInboxWorkThreadCard: workCardPreloadSpy,
      }
    })
    const { preloadInboxPopover } = await import("./community-inbox-popover-lazy")
    preloadInboxPopover()
    expect(workCardPreloadSpy).toHaveBeenCalledTimes(1)

    const { InboxWorkThreadCardSkeleton } = await import("./inbox-deck-placeholders")
    const view = render(<InboxWorkThreadCardSkeleton needsInput={false} />)
    expect(view.container.querySelector('[data-slot="inbox-work-thread-card-skeleton"]')).not.toBeNull()
    expect(view.container.textContent).not.toContain("Loading")
    view.unmount()
  })

  it("frames LazyInboxPopover failure with pointer-events-auto inside UserBarExtensionSlot so Reload/Try again clicks are not dismissed by outside-dismiss guard", async () => {
    const replace = vi.fn()
    const baseWindow = window
    vi.stubGlobal("window", new Proxy(baseWindow, {
      get(target, key) {
        if (key === "location") return { href: "https://alook.test/c/me", origin: "https://alook.test", replace, reload: vi.fn() }
        return Reflect.get(target, key, target)
      },
    }))
    vi.stubGlobal("navigator", { onLine: true })
    let version = { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-inbox-next" }
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(version), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    })))
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    const removeBlocker = registerAutoReloadBlocker(() => true)

    try {
      vi.resetModules()
      vi.doMock("./community-inbox-popover", () => Promise.reject(
        Object.assign(new Error("Loading chunk inbox failed"), { name: "ChunkLoadError" }),
      ))
      const { LazyInboxPopover } = await import("./community-inbox-popover-lazy")
      const onDismiss = vi.fn()
      const removeOutsideGuard = installInboxOutsideDismissGuard(document, onDismiss)

      try {
        const view = render(
          <UserBarExtensionSlot
            active="inbox"
            presentation="popup"
            interactive={false}
            onDismiss={onDismiss}
            inbox={
              <LazyInboxPopover
                loadControl={{ dismiss: onDismiss }}
                unreads={[]}
                unreadDms={[]}
                mentions={[]}
                marked={[]}
                hasProjectedUnreads
                hasProjectedMentions={false}
                onOpenThread={vi.fn()}
              />
            }
          />,
        )

        const reloadButton = await screen.findByRole("button", { name: "Reload" })
        const statusCard = view.container.querySelector('[data-slot="inbox-load-status"]')
        expect(statusCard).not.toBeNull()
        expect(statusCard?.className).toContain("pointer-events-auto")
        expect(screen.getByRole("alert")).toHaveTextContent("A newer version is available.")

        fireEvent.pointerDown(reloadButton)
        fireEvent.click(reloadButton)
        expect(onDismiss).not.toHaveBeenCalled()
        await waitFor(() => expect(replace).toHaveBeenCalledOnce())
        view.unmount()

        // Same-build transient error still renders clickable framed Try again
        businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
        version = { schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: WEB_BUILD_ID }
        const view2 = render(
          <UserBarExtensionSlot
            active="inbox"
            presentation="popup"
            interactive={false}
            onDismiss={onDismiss}
            inbox={
              <LazyInboxPopover
                loadControl={{ dismiss: onDismiss }}
                unreads={[]}
                unreadDms={[]}
                mentions={[]}
                marked={[]}
                hasProjectedUnreads
                hasProjectedMentions={false}
                onOpenThread={vi.fn()}
              />
            }
          />,
        )
        const retryButton = await screen.findByRole("button", { name: "Try again" })
        expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load Inbox.")
        fireEvent.pointerDown(retryButton)
        fireEvent.click(retryButton)
        expect(onDismiss).not.toHaveBeenCalled()
        view2.unmount()
      } finally {
        removeOutsideGuard()
      }
    } finally {
      removeBlocker()
      removeProbe()
    }
  })
})
