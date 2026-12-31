import React from "react"
import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"

vi.mock("@/contexts/community/desktop-pane-context", () => ({
  useDesktopPaneGuard: () => {},
  useDesktopPaneItem: () => null,
}))

vi.mock("@/hooks/use-auto-reload-blocker", () => ({
  useAutoReloadBlocker: () => {},
}))

vi.mock("@/hooks/community/use-slides-stage", () => ({
  useSlideKeyboardNav: () => {},
}))

const mockDocData = vi.hoisted(() => ({
  id: "page_slides_1",
  title: "Q4 Deck",
  markdown: "# Slide One\n\nBody text\n\n---\n\n## Slide Two\n\nDetails",
  etag: "etag_1",
  canEdit: true,
  themeCss: null as string | null,
}))

vi.mock("@/hooks/community/use-page-viewer-prefetch", () => ({
  useAlookDocQuery: () => ({
    data: mockDocData,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}))

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  PopoverTrigger: ({
    render: trigger,
    children,
  }: React.PropsWithChildren<{ render?: React.ReactElement }>) =>
    trigger ? React.cloneElement(trigger, undefined, children) : <>{children}</>,
  PopoverContent: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
}))

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: React.PropsWithChildren) => <>{children}</>,
  TooltipTrigger: ({
    render: trigger,
    children,
  }: React.PropsWithChildren<{ render?: React.ReactElement }>) =>
    trigger ? React.cloneElement(trigger, undefined, children) : <>{children}</>,
  TooltipContent: () => null,
}))

vi.mock("./alook-slides-stage", () => ({
  SlideStage: ({ slide }: { slide: { layout: string; tone: string; accent?: string } }) => (
    <div
      data-testid="mock-slide-stage"
      data-layout={slide.layout}
      data-tone={slide.tone}
      data-accent={slide.accent ?? ""}
    />
  ),
  SlideThumb: () => <div data-testid="mock-slide-thumb" />,
}))

import { AlookSlidesSheetSurface } from "./alook-slides-sheet-body"

describe("AlookSlidesSheetSurface", () => {
  it("applies slide layout, custom slide color, and slide background tone while editing", () => {
    render(
      <AlookSlidesSheetSurface
        openNonce={1}
        page={{ kind: "alook_page", id: "page_slides_1", title: "Q4 Deck", type: "slides" }}
        open
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(title) => <h1>{title}</h1>}
        shareTrigger={() => null}
      />,
    )

    fireEvent.click(screen.getByTestId(tid.slidesStyleTrigger))

    fireEvent.click(screen.getByRole("button", { name: "Image & text" }))
    expect(screen.getByTestId("mock-slide-stage")).toHaveAttribute("data-layout", "split")

    const colorInput = screen.getByLabelText("Custom slide color")
    fireEvent.change(colorInput, { target: { value: "#22AA66" } })
    fireEvent.click(screen.getByRole("button", { name: "Apply to this slide" }))
    expect(screen.getByTestId("mock-slide-stage")).toHaveAttribute("data-accent", "#22AA66")

    fireEvent.click(screen.getByRole("tab", { name: "Dark" }))
    expect(screen.getByTestId("mock-slide-stage")).toHaveAttribute("data-tone", "inverted")
  })

  it("loads Zhi Mang Xing only when slides render CJK brand accents without any ServerIcon", () => {
    document.getElementById("alook-brand-cjk-font")?.remove()
    mockDocData.markdown = "<!-- theme: alook-light -->\n\n# Ship *Fast*"
    mockDocData.themeCss = null
    const view = render(
      <AlookSlidesSheetSurface
        openNonce={1}
        page={{ kind: "alook_page", id: "page_slides_1", title: "Q4 Deck", type: "slides" }}
        open
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(title) => <h1>{title}</h1>}
        shareTrigger={() => null}
      />,
    )
    expect(document.getElementById("alook-brand-cjk-font")).toBeNull()

    mockDocData.markdown = "<!-- theme: alook-light -->\n\n# 2026 *\u8def\u7ebf\u56fe*"
    view.rerender(
      <AlookSlidesSheetSurface
        openNonce={2}
        page={{ kind: "alook_page", id: "page_slides_1", title: "Q4 Deck", type: "slides" }}
        open
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(title) => <h1>{title}</h1>}
        shareTrigger={() => null}
      />,
    )
    expect(document.getElementById("alook-brand-cjk-font")).not.toBeNull()
    document.getElementById("alook-brand-cjk-font")?.remove()
    mockDocData.markdown = "# Slide One\n\nBody text\n\n---\n\n## Slide Two\n\nDetails"
  })

  it("updates markdown in the Slide text editor and exits edit mode on Cancel", () => {
    render(
      <AlookSlidesSheetSurface
        openNonce={1}
        page={{ kind: "alook_page", id: "page_slides_1", title: "Q4 Deck", type: "slides" }}
        open
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
        onClose={vi.fn()}
        titleSlot={(title) => <h1>{title}</h1>}
        shareTrigger={() => null}
      />,
    )

    fireEvent.click(screen.getByTestId(tid.slidesEditButton))
    fireEvent.click(screen.getByTestId(tid.slidesMdTrigger))

    const mdInput = screen.getByLabelText("Slide text")
    fireEvent.change(mdInput, { target: { value: "# Updated Slide" } })
    expect(mdInput).toHaveValue("# Updated Slide")

    fireEvent.click(screen.getByTestId(tid.slidesCancelButton))
    expect(screen.getByTestId(tid.slidesEditButton)).toBeInTheDocument()
    expect(screen.getByLabelText("Slide text")).toHaveAttribute("readonly")

    fireEvent.click(screen.getByRole("button", { name: "Slide 2" }))
    expect(screen.getByTestId(tid.slidesCounter)).toHaveTextContent("02 / 02")

    fireEvent.click(screen.getByTestId(tid.slidesGridTrigger))
    expect(screen.getByText("Slide 2")).toBeInTheDocument()

    // Reorder slides in edit mode, pick an accent swatch, and close slide text panel
    fireEvent.click(screen.getByTestId(tid.slidesEditButton))
    fireEvent.click(screen.getByRole("button", { name: "Move up" }))
    fireEvent.click(screen.getByRole("button", { name: "Move down" }))
    fireEvent.click(screen.getByTestId(tid.slidesStyleTrigger))
    const accentButtons = screen.getAllByRole("button", { name: /^Accent #/ })
    fireEvent.click(accentButtons[0]!)
    fireEvent.click(screen.getByRole("button", { name: "Close slide text" }))
    expect(screen.queryByLabelText("Slide text")).not.toBeInTheDocument()
  })
})
