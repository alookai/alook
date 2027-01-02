import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { DesktopPaneContext, type DesktopPaneContent } from "@/contexts/community/desktop-pane-context"
import { ApplicationOwnerProvider, createApplicationOwner } from "@/lib/application-owner"
import * as apiClient from "@/lib/api/client"
import { MessageOpenArtifactCard, OpenArtifactCard } from "./open-artifact-card"
import { tid } from "@/lib/community/testids"

const preloadSpies = vi.hoisted(() => ({
  openArtifactSheet: vi.fn(async () => undefined),
  docSheetSurface: vi.fn(async () => undefined),
}))

vi.mock("./open-artifact-lazy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./open-artifact-lazy")>()
  return {
    ...actual,
    preloadOpenArtifactSheet: preloadSpies.openArtifactSheet,
  }
})

vi.mock("@/components/community/pages/alook-doc-sheet-lazy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/community/pages/alook-doc-sheet-lazy")>()
  return {
    ...actual,
    preloadAlookDocSheetSurface: preloadSpies.docSheetSurface,
  }
})

afterEach(() => {
  preloadSpies.openArtifactSheet.mockClear()
  preloadSpies.docSheetSurface.mockClear()
})

describe("OpenArtifactCard", () => {
  it("renders a real cover image inside the convex plastic-glass frame with zero iframes and invokes onOpen", () => {
    const onOpen = vi.fn()
    const firstPage = { kind: "alook_page" as const, id: "pg_launch", type: "page", title: "Q4 Launch Brief" }
    const secondPage = { kind: "alook_page" as const, id: "pg_demo", type: "page", title: "Interactive Demo" }

    const { container } = render(
      <div>
        <OpenArtifactCard page={firstPage} sourceMessageId="msg_1" onOpen={onOpen} />
        <OpenArtifactCard page={secondPage} onOpen={onOpen} />
      </div>,
    )

    expect(container.querySelectorAll("iframe").length).toBe(0)

    const firstBtn = screen.getByTestId(tid.openArtifactCard("pg_launch"))
    const secondBtn = screen.getByTestId(tid.openArtifactCard("pg_demo"))

    expect(firstBtn.textContent).toContain("Q4 Launch Brief")
    expect(firstBtn.textContent).toContain("Page")
    expect(firstBtn.getAttribute("data-page-type")).toBe("page")
    expect(firstBtn.getAttribute("data-has-cover")).toBe("true")
    expect(secondBtn.textContent).toContain("Interactive Demo")
    expect(secondBtn.textContent).toContain("Page")

    const firstImg = firstBtn.querySelector("img") as HTMLImageElement | null
    const secondImg = secondBtn.querySelector("img") as HTMLImageElement | null
    expect(firstImg?.getAttribute("src")).toBe("/api/community/pages/pg_launch/cover?sourceMessageId=msg_1")
    expect(firstImg?.getAttribute("loading")).toBe("lazy")
    expect(firstImg?.getAttribute("decoding")).toBe("async")
    expect(secondImg?.getAttribute("src")).toBe("/api/community/pages/pg_demo/cover")

    fireEvent.click(firstBtn)
    fireEvent.click(secondBtn)
    expect(onOpen).toHaveBeenNthCalledWith(1, { ...firstPage, sourceMessageId: "msg_1" })
    expect(onOpen).toHaveBeenNthCalledWith(2, secondPage)
  })

  it("falls back in-place to the lightweight page SVG on 404/onError and retries when sourceMessageId changes", () => {
    const view = render(
      <OpenArtifactCard
        page={{ kind: "alook_page", id: "pg_nocover", type: "page", title: "Hiring Plan" }}
        sourceMessageId="msg_1"
      />,
    )

    const button = screen.getByTestId(tid.openArtifactCard("pg_nocover"))
    const img = button.querySelector("img") as HTMLImageElement
    expect(img).not.toBeNull()

    fireEvent.error(img)
    expect(button.getAttribute("data-has-cover")).toBe("false")
    expect(button.querySelector("img")).toBeNull()
    expect(button.querySelector('svg[data-fallback-kind="page"]')).not.toBeNull()

    view.rerender(
      <OpenArtifactCard
        page={{ kind: "alook_page", id: "pg_nocover", type: "page", title: "Hiring Plan" }}
        sourceMessageId="msg_2"
      />,
    )
    expect(button.getAttribute("data-has-cover")).toBe("true")
    expect(button.querySelector("img")?.getAttribute("src")).toBe(
      "/api/community/pages/pg_nocover/cover?sourceMessageId=msg_2",
    )
  })

  it("disables opening when disabled is true", () => {
    const onOpen = vi.fn()
    const lockedPage = { kind: "alook_page" as const, id: "pg_disabled", type: "page", title: "Locked" }
    render(<OpenArtifactCard page={lockedPage} onOpen={onOpen} disabled />)

    const button = screen.getByTestId(tid.openArtifactCard("pg_disabled")) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(onOpen).not.toHaveBeenCalled()
  })

  it("keeps the button hit-box stationary by nesting the visual frame inside an inner surface wrapper", () => {
    const page = { kind: "alook_page" as const, id: "pg_surface", type: "page", title: "Hover Target" }
    render(<OpenArtifactCard page={page} />)

    const button = screen.getByTestId(tid.openArtifactCard("pg_surface"))
    expect(button.tagName).toBe("BUTTON")
    expect(button.children).toHaveLength(1)
    const surface = button.firstElementChild as HTMLElement
    expect(surface.tagName).toBe("SPAN")
    expect(surface.className).toMatch(/surface/)
  })

  it("debounces intent prefetch on hover/focus, cancels on quick leave, and skips when disabled", () => {
    vi.useFakeTimers()
    try {
      const onPrefetch = vi.fn()
      const page = { kind: "alook_page" as const, id: "pg_prefetch", type: "page", title: "Fast Page" }
      const view = render(<OpenArtifactCard page={page} onPrefetch={onPrefetch} />)
      const button = screen.getByTestId(tid.openArtifactCard("pg_prefetch"))

      fireEvent.pointerEnter(button)
      vi.advanceTimersByTime(30)
      fireEvent.pointerLeave(button)
      vi.advanceTimersByTime(50)
      expect(onPrefetch).not.toHaveBeenCalled()

      fireEvent.pointerEnter(button)
      vi.advanceTimersByTime(50)
      expect(onPrefetch).toHaveBeenCalledTimes(1)

      fireEvent.focus(button)
      vi.advanceTimersByTime(50)
      expect(onPrefetch).toHaveBeenCalledTimes(2)

      view.rerender(<OpenArtifactCard page={page} onPrefetch={onPrefetch} disabled />)
      fireEvent.pointerEnter(button)
      vi.advanceTimersByTime(100)
      expect(onPrefetch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("renders Docs cards with paper text excerpt or editorial fallback SVG and zero cover image requests", () => {
    const onOpen = vi.fn()
    const docWithExcerpt = {
      kind: "alook_page" as const,
      id: "pg_doc_1",
      type: "docs",
      title: "Architecture Spec",
      excerpt: "Plain Markdown stored in R2 with atomic ETag locking.",
    }
    const docWithoutExcerpt = {
      kind: "alook_page" as const,
      id: "pg_doc_2",
      type: "docs",
      title: "Empty Notes",
    }

    render(
      <div>
        <OpenArtifactCard page={docWithExcerpt} sourceMessageId="msg_9" onOpen={onOpen} />
        <OpenArtifactCard page={docWithoutExcerpt} onOpen={onOpen} />
      </div>,
    )

    const excerptBtn = screen.getByTestId(tid.openArtifactCard("pg_doc_1"))
    expect(excerptBtn.getAttribute("data-page-type")).toBe("docs")
    expect(excerptBtn.getAttribute("data-has-cover")).toBe("false")
    expect(excerptBtn.querySelector("img")).toBeNull()
    expect(excerptBtn.textContent).toContain("Doc")
    expect(screen.getByTestId(tid.docCardExcerpt).textContent).toContain("Plain Markdown stored in R2")

    const fallbackBtn = screen.getByTestId(tid.openArtifactCard("pg_doc_2"))
    expect(fallbackBtn.querySelector("img")).toBeNull()
    expect(fallbackBtn.querySelector('svg[data-fallback-kind="docs"]')).not.toBeNull()

    fireEvent.click(excerptBtn)
    expect(onOpen).toHaveBeenCalledWith({ ...docWithExcerpt, sourceMessageId: "msg_9" })
  })

  it("triggers Doc prefetch immediately on pointerDown without waiting for hover debounce", () => {
    const onPrefetch = vi.fn()
    const doc = {
      kind: "alook_page" as const,
      id: "pg_doc_tap",
      type: "docs",
      title: "Tap Spec",
      excerpt: "Immediate pointerdown prefetch.",
    }
    render(<OpenArtifactCard page={doc} onPrefetch={onPrefetch} />)
    fireEvent.pointerDown(screen.getByTestId(tid.openArtifactCard("pg_doc_tap")))
    expect(onPrefetch).toHaveBeenCalledTimes(1)
  })

  it("loads Slide 1 cover image for Slides cards and gracefully falls back to excerpt or SlidesFallbackSvg on error", () => {
    const onOpen = vi.fn()
    const slidesWithCover = {
      kind: "alook_page" as const,
      id: "pg_slides_1",
      type: "slides",
      title: "Q4 Keynote",
      excerpt: "Ship faster with agents in chat.",
    }
    const slidesLegacy = {
      kind: "alook_page" as const,
      id: "pg_slides_legacy",
      type: "slides",
      title: "Legacy Deck",
    }

    render(
      <div>
        <OpenArtifactCard page={slidesWithCover} sourceMessageId="msg_slides_1" onOpen={onOpen} />
        <OpenArtifactCard page={slidesLegacy} onOpen={onOpen} />
      </div>,
    )

    const coverBtn = screen.getByTestId(tid.openArtifactCard("pg_slides_1"))
    expect(coverBtn.getAttribute("data-page-type")).toBe("slides")
    expect(coverBtn.getAttribute("data-has-cover")).toBe("true")
    expect(coverBtn.textContent).toContain("Q4 Keynote")
    expect(coverBtn.textContent).toContain("Slides")
    expect(coverBtn.querySelector("svg.lucide-presentation")).not.toBeNull()
    const coverImg = coverBtn.querySelector("img") as HTMLImageElement | null
    expect(coverImg?.getAttribute("src")).toBe("/api/community/pages/pg_slides_1/cover?sourceMessageId=msg_slides_1")

    // On 404/onError, drops <img> cleanly and reveals excerpt fallback
    fireEvent.error(coverImg!)
    expect(coverBtn.getAttribute("data-has-cover")).toBe("false")
    expect(coverBtn.querySelector("img")).toBeNull()
    expect(screen.getByTestId(tid.docCardExcerpt).textContent).toContain("Ship faster with agents in chat.")

    // Legacy deck without excerpt falls back to SlidesFallbackSvg on 404/onError
    const legacyBtn = screen.getByTestId(tid.openArtifactCard("pg_slides_legacy"))
    expect(legacyBtn.getAttribute("data-has-cover")).toBe("true")
    const legacyImg = legacyBtn.querySelector("img") as HTMLImageElement | null
    expect(legacyImg?.getAttribute("src")).toBe("/api/community/pages/pg_slides_legacy/cover")
    fireEvent.error(legacyImg!)
    expect(legacyBtn.getAttribute("data-has-cover")).toBe("false")
    expect(legacyBtn.querySelector("img")).toBeNull()
    expect(legacyBtn.querySelector('svg[data-fallback-kind="slides"]')).not.toBeNull()

    fireEvent.click(coverBtn)
    expect(onOpen).toHaveBeenCalledWith({ ...slidesWithCover, sourceMessageId: "msg_slides_1" })
  })

  it("renders Dashboard cards with 0ms KPI preview or excerpt fallback and zero cover image requests", () => {
    const onOpen = vi.fn()
    const onPrefetch = vi.fn()
    const dashWithKpis = {
      kind: "alook_page" as const, id: "pg_dash_kpi", type: "dashboard", title: "Q4 Product Pulse",
      excerpt: "Total MRR: $225K ▲+17.0% · Churn: 1.8% ▽-0.3pp",
    }
    const dashFallback = {
      kind: "alook_page" as const, id: "pg_dash_fallback", type: "dashboard", title: "Ops Overview",
      excerpt: "Plain description without KPI pairs.",
    }
    render(
      <div>
        <OpenArtifactCard page={dashWithKpis} sourceMessageId="msg_dash_1" onOpen={onOpen} onPrefetch={onPrefetch} />
        <OpenArtifactCard page={dashFallback} onOpen={onOpen} />
      </div>,
    )
    const kpiBtn = screen.getByTestId(tid.openArtifactCard("pg_dash_kpi"))
    expect(kpiBtn.getAttribute("data-page-type")).toBe("dashboard")
    expect(kpiBtn.getAttribute("data-has-cover")).toBe("false")
    expect(kpiBtn.querySelector("img")).toBeNull()
    const kpiPreview = kpiBtn.querySelector('[data-dashboard-preview="true"]')!
    expect(kpiPreview).not.toBeNull()
    expect(kpiPreview).toHaveClass("size-full")
    expect(kpiPreview).not.toHaveClass("min-h-full")
    expect(kpiPreview.parentElement?.className).toMatch(/viewportDashboard/)
    const valueRow = screen.getByText("$225K").parentElement!
    expect(valueRow).toHaveClass("flex-wrap", "items-baseline", "justify-between")
    expect(kpiBtn.textContent).toMatch(/\$225K.*\+17\.0%.*Dashboard|Dashboard.*\$225K.*\+17\.0%/)
    const fallbackBtn = screen.getByTestId(tid.openArtifactCard("pg_dash_fallback"))
    expect(fallbackBtn.querySelector("img")).toBeNull()
    const fallbackExcerpt = fallbackBtn.querySelector(`[data-testid="${tid.docCardExcerpt}"]`)!
    expect(fallbackExcerpt).not.toBeNull()
    expect(fallbackExcerpt.parentElement?.className).not.toMatch(/viewportDashboard/)
    expect(fallbackBtn.textContent).toContain("Plain description without KPI pairs.")
    fireEvent.pointerDown(kpiBtn)
    expect(onPrefetch).toHaveBeenCalledTimes(1)
    fireEvent.click(kpiBtn)
    expect(onOpen).toHaveBeenCalledWith({ ...dashWithKpis, sourceMessageId: "msg_dash_1" })
  })

  it("skips passive Doc/Sheet CSS preload on mount inside user-bar popovers while keeping channel mount & pointerdown prefetch", () => {
    const docPage = {
      kind: "alook_page" as const,
      id: "pg_inbox_doc",
      type: "docs",
      title: "Architecture Brief",
      excerpt: "Zero stylesheet injection during popover cold open.",
    }

    const popoverView = render(
      <div data-alook="user-bar-extension" data-extension="inbox">
        <OpenArtifactCard page={docPage} />
      </div>,
    )
    expect(preloadSpies.openArtifactSheet).not.toHaveBeenCalled()
    expect(preloadSpies.docSheetSurface).not.toHaveBeenCalled()

    const inboxBtn = screen.getByTestId(tid.openArtifactCard("pg_inbox_doc"))
    fireEvent.pointerDown(inboxBtn)
    expect(preloadSpies.openArtifactSheet).toHaveBeenCalledTimes(1)
    expect(preloadSpies.docSheetSurface).toHaveBeenCalledTimes(1)
    popoverView.unmount()

    preloadSpies.openArtifactSheet.mockClear()
    preloadSpies.docSheetSurface.mockClear()

    // In the primary channel surface, passive mount-time preload remains immediate for instant Doc open.
    const channelView = render(<OpenArtifactCard page={docPage} />)
    expect(preloadSpies.openArtifactSheet).toHaveBeenCalledTimes(1)
    expect(preloadSpies.docSheetSurface).toHaveBeenCalledTimes(1)
    channelView.unmount()
  })

  it("renders Game cards with Gamepad2 icon, Play pill, cover fallback SVG, localized copy, and game pane icon", () => {
    const onOpen = vi.fn()
    const onPrefetch = vi.fn()
    const openPane = vi.fn<(item: DesktopPaneContent) => void>()
    const gamePage = {
      kind: "alook_page" as const,
      id: "pg_game_1",
      type: "game",
      title: "Starlight Rally",
    }

    const view = render(
      <OpenArtifactCard
        page={gamePage}
        sourceMessageId="msg_g1"
        onOpen={onOpen}
        onPrefetch={onPrefetch}
      />,
    )

    const cardBtn = screen.getByTestId(tid.openArtifactCard("pg_game_1"))
    expect(cardBtn.getAttribute("data-page-type")).toBe("game")
    expect(cardBtn.getAttribute("data-has-cover")).toBe("true")
    expect(cardBtn.querySelector("svg.lucide-gamepad-2")).not.toBeNull()
    expect(cardBtn.textContent).toContain("Starlight Rally")
    expect(cardBtn.textContent).toContain("Game")
    expect(cardBtn.textContent).toContain("Play")
    expect(cardBtn.textContent).not.toContain("Open")

    const coverImg = cardBtn.querySelector("img") as HTMLImageElement | null
    expect(coverImg?.getAttribute("src")).toBe("/api/community/pages/pg_game_1/cover?sourceMessageId=msg_g1")
    fireEvent.load(coverImg!)
    expect(coverImg!.className).toMatch(/coverImageLoaded/)

    fireEvent.error(coverImg!)
    expect(cardBtn.getAttribute("data-has-cover")).toBe("false")
    expect(cardBtn.querySelector("img")).toBeNull()
    expect(cardBtn.querySelector('svg[data-fallback-kind="game"]')).not.toBeNull()

    fireEvent.pointerDown(cardBtn)
    expect(onPrefetch).toHaveBeenCalledTimes(1)
    expect(preloadSpies.openArtifactSheet).toHaveBeenCalled()
    expect(preloadSpies.docSheetSurface).not.toHaveBeenCalled()

    fireEvent.click(cardBtn)
    expect(onOpen).toHaveBeenCalledWith({ ...gamePage, sourceMessageId: "msg_g1" })
    view.unmount()

    // Desktop side pane opens game artifacts with icon: "game"
    const paneView = render(
      <DesktopPaneContext value={openPane}>
        <OpenArtifactCard page={gamePage} sourceMessageId="msg_g1" onOpen={onOpen} />
      </DesktopPaneContext>,
    )
    fireEvent.click(screen.getByTestId(tid.openArtifactCard("pg_game_1")))
    expect(openPane).toHaveBeenCalledTimes(1)
    expect(openPane.mock.calls[0]?.[0]).toMatchObject({
      key: "page:pg_game_1",
      title: "Starlight Rally",
      icon: "game",
    })
    paneView.unmount()

    // Localized zh-CN Game subtitle and Play pill via globalThis.__ALOOK_LOCALE__
    const globalLocale = globalThis as { __ALOOK_LOCALE__?: string }
    const prevLocale = globalLocale.__ALOOK_LOCALE__
    globalLocale.__ALOOK_LOCALE__ = "zh-CN"
    try {
      const zhView = render(<OpenArtifactCard page={gamePage} onOpen={onOpen} />)
      const zhBtn = screen.getByTestId(tid.openArtifactCard("pg_game_1"))
      expect(zhBtn.textContent).toContain("游戏") // cjk-fixture
      expect(zhBtn.textContent).toContain("开始玩") // cjk-fixture
      zhView.unmount()
    } finally {
      if (prevLocale === undefined) delete globalLocale.__ALOOK_LOCALE__
      else globalLocale.__ALOOK_LOCALE__ = prevLocale
    }
  })

  it("keeps viewer-token prefetch active on MessageOpenArtifactCard even when onOpenPage is passed", async () => {
    const apiSpy = vi.spyOn(apiClient, "apiFetch").mockResolvedValue({
      embedUrl: "https://art-msg.alook.page/_p/v1/sig/index.html",
      directUrl: "https://art-msg.alook.page/_p/v1/sig/index.html",
      contentOrigin: "https://art-msg.alook.page",
      allowedOrigins: ["https://art-msg.alook.page"],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    const onOpenPage = vi.fn()
    const owner = createApplicationOwner("test-msg-prefetch")
    const page = { kind: "alook_page" as const, id: "pg_msg_pref", type: "page", title: "Inbox Page" }
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <MessageOpenArtifactCard page={page} sourceMessageId="msg_inbox_1" onOpenPage={onOpenPage} />
      </ApplicationOwnerProvider>,
    )
    try {
      const btn = screen.getByTestId(tid.openArtifactCard("pg_msg_pref"))
      fireEvent.pointerDown(btn)
      expect(apiSpy).toHaveBeenCalledWith(
        "/api/community/pages/pg_msg_pref/viewer-token",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ sourceMessageId: "msg_inbox_1" }) }),
      )
      fireEvent.click(btn)
      expect(onOpenPage).toHaveBeenCalledWith({ ...page, sourceMessageId: "msg_inbox_1" })
    } finally {
      view.unmount()
      owner.queryClient.clear()
      apiSpy.mockRestore()
    }
  })
})
