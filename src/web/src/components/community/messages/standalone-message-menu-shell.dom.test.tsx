import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import type { RenderMsg } from "@/lib/community/models/message"
import { Message } from "./message"
import { MessageOverlayHostProvider } from "./message-overlay-host"
import { preloadMessageRichBlocks } from "./message-rich-blocks-lazy"

vi.mock("@/hooks/community/use-message-marked", () => ({
  useMessageMarked: () => ({ data: { marked: false } }),
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalCommunityIdentity: () => ({ userId: "u1", name: "Alice", discriminator: "", avatar: "A", avatarVersion: 0 }),
}))

function sampleMessage(overrides: Partial<RenderMsg> = {}): RenderMsg {
  return {
    id: "m1",
    seq: 1,
    type: "chat",
    authorId: "u1",
    authorName: "Alice",
    content: "Hello standalone shell",
    createdAt: "2026-01-01T00:00:00.000Z",
    grouped: false,
    ...overrides,
  }
}

describe("StandaloneMessageMenuShell isolation and embed rendering", () => {
  beforeAll(async () => {
    await preloadMessageRichBlocks()
  })

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} })
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("mounts zero standalone context/dropdown triggers when rendered inside MessageOverlayHostProvider", async () => {
    const onCopy = vi.fn()
    const view = renderCommunity(
      <MessageOverlayHostProvider>
        <Message m={sampleMessage()} onCopy={onCopy} onReply={() => {}} />
      </MessageOverlayHostProvider>,
    )

    expect(view.container.querySelectorAll('[data-slot="context-menu-trigger"]')).toHaveLength(0)
    expect(view.container.querySelectorAll('[data-slot="dropdown-menu-trigger"]')).toHaveLength(0)

    const row = view.container.querySelector<HTMLElement>("[data-page-swipe-reply-row]")!
    fireEvent.contextMenu(row, { button: 2, clientX: 80, clientY: 90 })
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible())
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Text" }))
    expect(onCopy).toHaveBeenCalledWith(undefined)

    view.unmount()
  })

  it("mounts StandaloneMessageMenuShell outside MessageOverlayHostProvider with hover toolbar and touch menu parity", async () => {
    const onReply = vi.fn()
    const onCopy = vi.fn()
    const view = renderCommunity(
      <Message m={sampleMessage()} hoverCapable={false} onReply={onReply} onCopy={onCopy} />,
    )

    expect(view.container.querySelectorAll('[data-slot="context-menu-trigger"]')).toHaveLength(1)
    expect(view.container.querySelectorAll('[data-slot="dropdown-menu-trigger"]')).toHaveLength(1)

    const body = view.container.querySelector<HTMLElement>("[data-community-message-body]")!
    fireEvent.pointerDown(body, { pointerType: "touch", pointerId: 3, button: 0, clientX: 60, clientY: 120 })
    fireEvent.touchStart(body)
    fireEvent.touchEnd(body)
    fireEvent.click(body, { button: 0, clientX: 60, clientY: 120 })

    await waitFor(() => expect(document.querySelector("[data-message-touch-menu][data-open]")).not.toBeNull())
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply" }))
    expect(onReply).toHaveBeenCalledTimes(1)

    view.unmount()
  })

  it("renders MessageEmbedList cards cleanly with author, title, fields, and footer", () => {
    const view = renderCommunity(
      <MessageOverlayHostProvider>
        <Message
          readOnly
          m={sampleMessage({
            embeds: [
              {
                color: "#3b82f6",
                author: { name: "Alook Bot", url: "https://example.com/bot" },
                provider: "Alook",
                title: "Build Report",
                url: "https://example.com/report",
                desc: "All checks passed",
                fields: [{ name: "Status", value: "Green", inline: true }],
                footer: { text: "v1.0" },
              },
            ],
          })}
        />
      </MessageOverlayHostProvider>,
    )

    expect(view.getByText("Alook Bot")).toBeVisible()
    expect(view.getByText("Build Report")).toBeVisible()
    expect(view.getByText("All checks passed")).toBeVisible()
    expect(view.getByText("Status")).toBeVisible()
    expect(view.getByText("Green")).toBeVisible()
    expect(view.getByText("v1.0")).toBeVisible()

    view.unmount()
  })

  it.each(["hosted", "standalone"] as const)(
    "keeps touch swipe-reply rows transparent without bg-background and slides the Reply affordance via GPU transform (%s)",
    (mode) => {
      const onReply = vi.fn()
      const element = <Message m={sampleMessage()} hoverCapable={false} onReply={onReply} />
      const view = renderCommunity(
        mode === "hosted"
          ? <MessageOverlayHostProvider>{element}</MessageOverlayHostProvider>
          : element,
      )

      const row = view.container.querySelector<HTMLElement>("[data-page-swipe-reply-row]")!
      const body = view.container.querySelector<HTMLElement>("[data-community-message-body]")!
      const affordance = view.container.querySelector<HTMLElement>("[data-mobile-reply-affordance]")!

      expect(row).toHaveClass("z-10", "touch-pan-y")
      expect(row).not.toHaveClass("bg-background")
      expect(affordance).toHaveClass("pointer-events-none", "right-0")
      expect(affordance.style.opacity).toBe("0")
      expect(affordance.style.transform).toBe("")

      fireEvent.pointerDown(body, { pointerType: "touch", pointerId: 1, clientX: 180, clientY: 100 })
      fireEvent.pointerMove(body, { pointerType: "touch", pointerId: 1, clientX: 156, clientY: 100 })
      expect(row.style.transform).toBe("translate3d(-24px, 0, 0)")
      expect(affordance.style.opacity).toBe("0.5")
      expect(affordance.style.transform).toBe("translate3d(24px, 0, 0)")

      fireEvent.pointerMove(body, { pointerType: "touch", pointerId: 1, clientX: 110, clientY: 100 })
      expect(row.style.transform).toBe("translate3d(-70px, 0, 0)")
      expect(affordance.style.opacity).toBe("1")
      expect(affordance.style.transform).toBe("translate3d(0px, 0, 0)")

      fireEvent.pointerCancel(body, { pointerType: "touch", pointerId: 1 })
      expect(row.style.transform).toBe("")
      expect(affordance.style.opacity).toBe("0")
      expect(affordance.style.transform).toBe("")
      expect(onReply).not.toHaveBeenCalled()

      view.unmount()
    },
  )
})
