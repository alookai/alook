import { afterEach, describe, expect, it, vi } from "vitest"
import { act, render, waitFor } from "@/test/react-dom-harness"

afterEach(() => {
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
})
