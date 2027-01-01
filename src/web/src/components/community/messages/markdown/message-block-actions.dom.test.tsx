import { useState } from "react"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { DiagramPlugin } from "streamdown/core"
import { act, createMatchMediaMock, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { TooltipProvider } from "@/components/ui/tooltip"
import technostalgiaCss from "@/components/brand/technostalgia-community.css?raw"
import { requestNativeBack } from "@/components/ui/native-back-layer"
import {
  clearMermaidSvgCache,
  MESSAGE_BLOCK_EXPANDED_STORAGE_KEY,
  useMermaidDiagram,
  usePersistedBlockExpanded,
} from "@/hooks/community/use-message-block-actions"
import { sanitizeMermaidSvg } from "@/lib/mermaid-svg-sanitizer"
import * as streamdownPlugins from "@/lib/streamdown-plugins"
import { mermaid as defaultMermaidPlugin } from "@/lib/streamdown-plugins"
import { ShareImageRenderContext } from "@/components/remote-image/share-image-context"
import { tid } from "@/lib/community/testids"
import { HtmlAttachmentPreview } from "../media/html-attachment-preview"
import { ChannelPill, MentionPill, ServerPill } from "./inline-marks"
import {
  MessageBlockActionBar,
  MessageBlockActionButton,
  MessageBlockActionsContext,
} from "./message-block-action-bar"
import { MessageBlockFullscreenModal } from "./message-block-fullscreen-modal"
import { preloadMessageBodyExtras } from "./message-body-extras-lazy"
import { CodeBlockSheetBody } from "../media/code-block-sheet"

beforeAll(async () => {
  await preloadMessageBodyExtras()
})
import {
  classifyInlineTableOneLineColumns,
  formatTableDimensions,
  measureTableDimensions,
  TableBlockSheetBody,
} from "../media/table-block-sheet"
import { preloadMarkdownBlockSheets } from "../media/markdown-block-sheets-lazy"
import { MessageBodyView } from "./message-body-view"
import { MessagePaneNavigationProvider } from "../message-pane-navigation"
import { MessageRow } from "../message-row"
import { ShareCard } from "../share-card"

vi.mock("../media/markdown-block-sheets-bundle", async () => ({
  CodeBlockSheet: (await import("../media/code-block-sheet")).CodeBlockSheet,
  TableBlockSheet: (await import("../media/table-block-sheet")).TableBlockSheet,
}))

beforeAll(async () => {
  await preloadMarkdownBlockSheets()
})
import { InboxMessagePreview } from "../../shell/inbox/inbox-message-preview"

const htmlAttachment = {
  id: "html-1",
  name: "report.html",
  contentType: "text/html",
  kind: "file" as const,
  url: "/preview/attachment.html",
  size: "1 KB",
}

function dispatchFrameMessage(frame: HTMLIFrameElement, data: unknown) {
  fireEvent(window, new MessageEvent("message", { data, source: frame.contentWindow, origin: "null" }))
}

function triggerResizeObservers() {
  for (const callback of resizeCallbacks) {
    callback([], {} as ResizeObserver)
  }
}

const resizeCallbacks = new Set<ResizeObserverCallback>()

function installControlledResizeObserver() {
  resizeCallbacks.clear()
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
        resizeCallbacks.add(cb)
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resizeCallbacks.delete(this.cb)
      }
    },
  )
}

describe("MessageBlockActionBar & MessageBlockFullscreenModal primitives", () => {
  afterEach(() => {
    window.localStorage.removeItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)
    document.body.style.removeProperty("--app-edge-fade-color")
    clearMermaidSvgCache()
    resizeCallbacks.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("renders a sticky zero-height hover/focus-within/touch pill with composable button slots", async () => {
    vi.stubGlobal("matchMedia", createMatchMediaMock((query) => query.includes("hover: hover")))
    const onClick = vi.fn()
    const view = renderCommunity(
      <TooltipProvider delay={0}>
        <MessageBlockActionsContext value={true}>
          <div className="group/block relative">
            <MessageBlockActionBar ariaLabel="Custom actions">
              <MessageBlockActionButton label="Copy item" onClick={onClick}>
                <span>C</span>
              </MessageBlockActionButton>
            </MessageBlockActionBar>
          </div>
        </MessageBlockActionsContext>
      </TooltipProvider>,
    )

    const overlay = view.container.querySelector<HTMLElement>('[data-slot="message-block-action-bar-overlay"]')!
    expect(overlay).not.toBeNull()
    expect(overlay.className).toContain("pointer-events-none")
    expect(overlay.className).toContain("absolute")
    expect(overlay.className).toContain("inset-0")
    expect(overlay.className).toContain("z-20")
    expect(overlay.className).toContain("p-1.5")

    const stickyHost = view.container.querySelector<HTMLElement>('[data-slot="message-block-action-bar-sticky"]')!
    expect(stickyHost).not.toBeNull()
    expect(stickyHost.parentElement).toBe(overlay)
    expect(stickyHost.className).toContain("sticky")
    expect(stickyHost.className).toContain("top-1.5")
    expect(stickyHost.className).toContain("flex")
    expect(stickyHost.className).toContain("w-full")
    expect(stickyHost.className).toContain("justify-end")
    expect(stickyHost.className).toContain("pointer-events-none")
    expect(stickyHost.className).not.toContain("h-0")

    const bar = view.getByRole("toolbar", { name: "Custom actions" })
    expect(bar.parentElement).toBe(stickyHost)
    expect(bar.className).toContain("[@media(hover:hover)]:opacity-0")
    expect(bar.className).toContain("[@media(hover:hover)]:backdrop-blur-none")
    expect(bar.className).toContain("group-hover/block:opacity-100")
    expect(bar.className).toContain("group-hover/block:backdrop-blur-xs")
    expect(bar.className).toContain("group-focus-within/block:opacity-100")
    expect(bar.className).toContain("group-focus-within/block:backdrop-blur-xs")
    expect(bar.className).toContain("motion-reduce:transition-none")

    // Resting button mounts zero tooltip portals; tooltip mounts lazily on hover and unmounts on leave
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull()
    const button = view.getByRole("button", { name: "Copy item" })
    fireEvent.pointerEnter(button, { pointerType: "mouse" })
    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe("Copy item")
    })
    fireEvent.pointerLeave(button, { pointerType: "mouse" })
    await waitFor(() => {
      expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull()
    })

    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it("renders MessageBlockFullscreenModal opaque by default (theme viewport color, no black tint) and supports translucent ImageLightbox-style backdrop", () => {
    document.body.style.setProperty("--app-edge-fade-color", "rgb(18, 22, 28)")
    const onOpenChange = vi.fn()
    const opaqueView = renderCommunity(
      <MessageBlockFullscreenModal
        open={true}
        onOpenChange={onOpenChange}
        title="Code preview"
        blockKind="code"
      >
        <div data-testid="canvas-body">Inside canvas</div>
      </MessageBlockFullscreenModal>,
    )

    const modal = document.querySelector<HTMLElement>('[data-message-block-fullscreen="code"]')!
    expect(modal).not.toBeNull()
    expect(modal).toHaveAttribute("data-message-block-backdrop", "opaque")
    expect(modal.className).toContain("inset-0")
    expect(modal.className).toContain("size-full")
    expect(modal.className).not.toContain("h-dvh")
    expect(modal.className).not.toContain("w-screen")
    expect(modal.className).toContain("max-w-none")
    expect(modal.className).toContain("rounded-none")
    expect(modal.className).toContain("border-0")
    expect(modal.className).toContain("p-0")
    expect(modal.className).not.toContain("rounded-xl")
    expect(modal.className).not.toContain("max-w-5xl")

    const opaqueOverlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!
    expect(opaqueOverlay).not.toBeNull()
    expect(opaqueOverlay.className).toContain("bg-(--app-edge-fade-color,var(--app-bg))")
    expect(opaqueOverlay.className).not.toContain("bg-black/10")
    expect(opaqueOverlay.style.getPropertyValue("--app-edge-fade-color")).toBe("rgb(18, 22, 28)")

    const canvas = modal.querySelector<HTMLElement>("[data-message-block-fullscreen-canvas]")!
    expect(canvas.style.getPropertyValue("--app-edge-fade-color")).toBe("rgb(18, 22, 28)")
    expect(canvas.className).toContain("size-full")
    expect(canvas.className).toContain("bg-(--app-edge-fade-color,var(--app-bg))")
    expect(canvas.className).not.toContain("rounded-xl")
    expect(canvas.className).not.toContain("shadow-2xl")

    const toolbar = modal.querySelector<HTMLElement>('[role="toolbar"]')!
    expect(toolbar.className).toContain("absolute")
    expect(toolbar.className).toContain("top-3")
    expect(toolbar.className).toContain("right-3")
    expect(toolbar.className).toContain("z-30")

    // Clicking inside the canvas content does not close
    fireEvent.click(screen.getByTestId("canvas-body"))
    expect(onOpenChange).not.toHaveBeenCalled()

    // Clicking backdrop outside content closes
    fireEvent.click(canvas)
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Clicking Close closes
    onOpenChange.mockClear()
    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Escape closes
    onOpenChange.mockClear()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Exempt from Technostalgia paper-sticker dialog frame and reset as a frameless viewer
    expect(technostalgiaCss).toContain("[data-message-block-fullscreen],")
    expect(technostalgiaCss).toContain('.alook-tn [data-slot="dialog-content"][data-message-block-fullscreen],')

    opaqueView.unmount()

    // Explicit translucent mode preserves the frosted ImageLightbox-style backdrop
    renderCommunity(
      <MessageBlockFullscreenModal
        open={true}
        onOpenChange={onOpenChange}
        title="Translucent preview"
        blockKind="mermaid"
        backdrop="translucent"
      >
        <div>Translucent body</div>
      </MessageBlockFullscreenModal>,
    )
    const translucentModal = document.querySelector<HTMLElement>('[data-message-block-fullscreen="mermaid"]')!
    expect(translucentModal).toHaveAttribute("data-message-block-backdrop", "translucent")
    const translucentOverlay = document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!
    expect(translucentOverlay.className).toContain("bg-black/10")
    expect(translucentOverlay.style.getPropertyValue("--app-edge-fade-color")).toBe("")
    expect(translucentOverlay.className).toContain("backdrop-blur-xs")
    expect(translucentOverlay.className).not.toContain("bg-(--app-edge-fade-color,var(--app-bg))")
    const translucentCanvas = translucentModal.querySelector<HTMLElement>("[data-message-block-fullscreen-canvas]")!
    expect(translucentCanvas.className).toContain("bg-transparent")
    expect(translucentCanvas.className).not.toContain("bg-(--app-edge-fade-color,var(--app-bg))")
  })

  it("handles requestNativeBack(document) by returning 'requested' and closing only the fullscreen modal", async () => {
    const onParentOpenChange = vi.fn()
    function ModalWithParentLayer() {
      const [open, setOpen] = useState(true)
      return (
        <Dialog open={true} onOpenChange={onParentOpenChange}>
          <DialogContent aria-label="Parent sheet" showCloseButton={false}>
            <div data-testid="parent-surface">Parent</div>
            <MessageBlockFullscreenModal
              open={open}
              onOpenChange={setOpen}
              title="Table preview"
              blockKind="table"
            >
              <div>Modal body</div>
            </MessageBlockFullscreenModal>
          </DialogContent>
        </Dialog>
      )
    }

    renderCommunity(<ModalWithParentLayer />)
    expect(document.querySelector('[data-message-block-fullscreen="table"]')).not.toBeNull()

    let result: string | undefined
    act(() => {
      result = requestNativeBack(document)
    })
    expect(result).toBe("requested")
    expect(onParentOpenChange).not.toHaveBeenCalled()
    await waitFor(() => expect(document.querySelector('[data-message-block-fullscreen="table"]')).toBeNull())
    expect(screen.getByTestId("parent-surface")).toBeInTheDocument()
  })
})

describe("Per-block unified actions and fullscreen modals", () => {
  afterEach(() => {
    window.localStorage.removeItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)
    document.body.style.removeProperty("--app-edge-fade-color")
    clearMermaidSvgCache()
    resizeCallbacks.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("HTML Preview defaults to expanded, exposes overflow-only Collapse/Expand, caps expanded height at 2000px, and opens Fullscreen modal", () => {
    const view = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <div data-slot="scroll-area-viewport" data-testid="html-viewport">
          <HtmlAttachmentPreview attachment={htmlAttachment} />
        </div>
      </MessageBlockActionsContext>,
    )
    const viewport = view.getByTestId("html-viewport")
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 600 })
    fireEvent(window, new Event("resize"))

    const frame = view.getByTestId(tid.htmlPreviewFrame("html-1")) as HTMLIFrameElement
    const previewRoot = view.getByTestId(tid.htmlPreview("html-1"))
    dispatchFrameMessage(frame, { type: "alook-html-height", height: 200 })
    dispatchFrameMessage(frame, { type: "alook-html-ready" })

    expect(previewRoot).toHaveAttribute("data-expanded", "true")
    expect(frame.style.height).toBe("200px")
    expect(view.queryByRole("button", { name: "Collapse preview" })).toBeNull()
    expect(view.queryByRole("button", { name: "Expand preview" })).toBeNull()
    expect(view.queryByRole("button", { name: /copy/i })).toBeNull()
    expect(view.getByRole("button", { name: "View fullscreen" })).toBeInTheDocument()

    dispatchFrameMessage(frame, { type: "alook-html-height", height: 900 })
    dispatchFrameMessage(frame, { type: "alook-html-scroll", scrollTop: 0, scrollHeight: 900, clientHeight: 900 })
    expect(frame.style.height).toBe("900px")
    const collapseButton = view.getByRole("button", { name: "Collapse preview" })
    expect(collapseButton).toHaveAttribute("aria-pressed", "true")
    expect(collapseButton.querySelector("svg.lucide-chevrons-down-up")).not.toBeNull()

    fireEvent.click(collapseButton)
    expect(previewRoot).not.toHaveAttribute("data-expanded")
    expect(frame.style.height).toBe("300px")
    const expandButton = view.getByRole("button", { name: "Expand preview" })
    expect(expandButton).toHaveAttribute("aria-pressed", "false")
    expect(expandButton.querySelector("svg.lucide-chevrons-up-down")).not.toBeNull()

    fireEvent.click(expandButton)
    expect(frame.style.height).toBe("900px")

    dispatchFrameMessage(frame, { type: "alook-html-height", height: 2800 })
    dispatchFrameMessage(frame, { type: "alook-html-scroll", scrollTop: 0, scrollHeight: 2800, clientHeight: 2000 })
    expect(frame.style.height).toBe("2000px")

    expect(previewRoot.className).toContain("overflow-clip")
    expect(previewRoot.className).not.toContain("overflow-hidden")

    fireEvent.click(view.getByRole("button", { name: "View fullscreen" }))
    const modal = document.querySelector<HTMLElement>('[data-message-block-fullscreen="html"]')!
    expect(modal).not.toBeNull()
    expect(modal.className).toContain("bg-transparent")
    const fullscreenIframe = modal.querySelector("iframe")!
    expect(fullscreenIframe.parentElement?.className).toContain("bg-transparent")
    expect(fullscreenIframe.parentElement?.className).not.toContain("bg-background")
    const fullscreenScroller = modal.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    expect(fullscreenScroller).not.toBeNull()
    expect(fullscreenScroller.className).toContain("overflow-y-auto")
    expect(fullscreenScroller.className).toContain("overscroll-y-contain")
    expect(fullscreenScroller.className).toContain("[-webkit-overflow-scrolling:touch]")
    const modalToolbar = modal.querySelector('[role="toolbar"]')!
    expect(Array.from(modalToolbar.querySelectorAll("button")).map((b) => b.getAttribute("aria-label"))).toEqual(["Close"])

    fireEvent.click(screen.getByRole("button", { name: "Close" }))
    expect(document.querySelector('[data-message-block-fullscreen="html"]')).toBeNull()
  })

  it("Markdown Table uses one-click HTML+Markdown copy with check feedback, overflow-only Expand, and minimal Fullscreen modal", async () => {
    installControlledResizeObserver()
    const clipboardWrite = vi.fn().mockResolvedValue(undefined)
    const clipboardWriteText = vi.fn().mockResolvedValue(undefined)
    const writtenItems: Array<Record<string, Blob>> = []
    class MockClipboardItem {
      data: Record<string, Blob>
      constructor(data: Record<string, Blob>) {
        this.data = data
        writtenItems.push(data)
      }
    }
    vi.stubGlobal("ClipboardItem", MockClipboardItem)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: clipboardWrite, writeText: clipboardWriteText },
    })

    const tableMd = [
      "| Feature | Owner |",
      "| --- | --- |",
      "| Scroll | Web |",
      "| Blocks | UI |",
    ].join("\n")

    const view = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBodyView plugins={{}} text={tableMd} />
      </MessageBlockActionsContext>,
    )
    const wrapper = view.container.querySelector<HTMLElement>('[data-streamdown="table-wrapper"]')!
    const scrollBox = wrapper.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!

    // One-click copy: no dropdown menu, writes both text/html and text/plain Markdown
    const copyButton = view.getByRole("button", { name: "Copy table" })
    fireEvent.click(copyButton)

    await waitFor(() => {
      expect(clipboardWrite).toHaveBeenCalledTimes(1)
      expect(view.getByRole("button", { name: "Copied" })).toBeInTheDocument()
    })
    expect(writtenItems).toHaveLength(1)
    const htmlPayload = await writtenItems[0]!["text/html"]!.text()
    const markdownPayload = await writtenItems[0]!["text/plain"]!.text()
    expect(htmlPayload).toContain("<table")
    expect(htmlPayload).toContain("Scroll")
    expect(markdownPayload).toContain("| Feature | Owner |")
    expect(markdownPayload).toContain("| Scroll | Web |")

    expect(wrapper).toHaveAttribute("data-expanded", "true")
    expect(scrollBox.style.maxHeight).toBe("")
    expect(view.queryByRole("button", { name: "Collapse table" })).toBeNull()
    expect(view.queryByRole("button", { name: "Expand table" })).toBeNull()

    Object.defineProperties(scrollBox, {
      clientHeight: { configurable: true, value: 640 },
      scrollHeight: { configurable: true, value: 640 },
    })
    act(() => { triggerResizeObservers() })
    const collapseTableButton = view.getByRole("button", { name: "Collapse table" })
    expect(collapseTableButton).toHaveAttribute("aria-pressed", "true")
    expect(collapseTableButton.querySelector("svg.lucide-chevrons-down-up")).not.toBeNull()
    expect(scrollBox.style.maxHeight).toBe("")

    fireEvent.click(collapseTableButton)
    expect(wrapper).not.toHaveAttribute("data-expanded")
    expect(scrollBox.style.maxHeight).toBe("300px")
    const expandButton = view.getByRole("button", { name: "Expand table" })
    expect(expandButton).toHaveAttribute("aria-pressed", "false")
    expect(expandButton.querySelector("svg.lucide-chevrons-up-down")).not.toBeNull()

    fireEvent.click(expandButton)
    expect(wrapper).toHaveAttribute("data-expanded", "true")
    expect(scrollBox.style.maxHeight).toBe("")

    // Fullscreen opens cohesive TableBlockSheet with Wrap, Copy, and Close controls
    fireEvent.click(view.getByRole("button", { name: "View fullscreen" }))
    const sheet = document.querySelector<HTMLElement>('[data-message-block-fullscreen="table"]')!
    expect(sheet).not.toBeNull()
    expect(sheet).toHaveTextContent("Table")
    expect(sheet).toHaveTextContent("2 rows · 2 cols")
    expect(sheet.querySelector<HTMLElement>('[data-streamdown="table"]')?.className).not.toContain("bg-background")
    const sheetBody = sheet.querySelector<HTMLElement>(`[data-testid="${tid.tablePreview}"]`)!
    expect(sheetBody).toHaveAttribute("data-table-wrap", "false")
    expect(sheetBody).toHaveAttribute("data-pin-first-col", "false")
    const sheetToolbar = sheet.querySelector('[role="toolbar"]')!
    expect(Array.from(sheetToolbar.querySelectorAll("button")).map((b) => b.getAttribute("aria-label"))).toEqual([
      "Wrap cells",
      "Copy table",
      "Close table preview",
    ])

    const wrapBtn = sheet.querySelector<HTMLButtonElement>(`[data-testid="${tid.tablePreviewWrap}"]`)!
    expect(wrapBtn).toHaveAttribute("aria-pressed", "false")
    fireEvent.click(wrapBtn)
    expect(wrapBtn).toHaveAttribute("aria-pressed", "true")
    expect(wrapBtn).toHaveAttribute("aria-label", "Disable cell wrap")
    expect(sheetBody).toHaveAttribute("data-table-wrap", "true")

    clipboardWrite.mockClear()
    const sheetCopyBtn = sheet.querySelector<HTMLButtonElement>(`[data-testid="${tid.tablePreviewCopy}"]`)!
    fireEvent.click(sheetCopyBtn)
    await waitFor(() => {
      expect(clipboardWrite).toHaveBeenCalledTimes(1)
      expect(sheetCopyBtn).toHaveAttribute("aria-label", "Copied")
    })

    clipboardWrite.mockRejectedValueOnce(new Error("denied"))
    clipboardWriteText.mockRejectedValueOnce(new Error("denied"))
    fireEvent.click(sheetCopyBtn)
    await waitFor(() => {
      expect(sheetCopyBtn).toHaveAttribute("aria-label", "Copy failed")
    })

    fireEvent.click(screen.getByRole("button", { name: "Close table preview" }))
    await waitFor(() => expect(document.querySelector('[data-message-block-fullscreen="table"]')).toBeNull())
  })

  it("TableBlockSheetBody pins first column for 3+ cols, tracks scroll hints without rerenders, and measures/classifies tables", () => {
    installControlledResizeObserver()
    const bodyView = renderCommunity(
      <TableBlockSheetBody wrap={false} pinFirstColumn>
        <thead>
          <tr>
            <th>Period</th>
            <th>Impressions</th>
            <th>CTR</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Yesterday</td>
            <td>201</td>
            <td>6.47%</td>
          </tr>
        </tbody>
      </TableBlockSheetBody>,
    )
    const host = bodyView.getByTestId(tid.tablePreview)
    expect(host).toHaveAttribute("data-pin-first-col", "true")
    expect(host).toHaveAttribute("data-table-wrap", "false")

    const viewport = host.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    Object.defineProperties(viewport, {
      clientWidth: { configurable: true, writable: true, value: 300 },
      scrollWidth: { configurable: true, writable: true, value: 600 },
      scrollLeft: { configurable: true, writable: true, value: 0 },
      scrollTop: { configurable: true, writable: true, value: 0 },
    })
    act(() => { triggerResizeObservers() })
    expect(host).toHaveAttribute("data-scrolled-x", "false")
    expect(host).toHaveAttribute("data-scrolled-y", "false")
    expect(host).toHaveAttribute("data-has-more-x", "true")

    viewport.scrollLeft = 120
    viewport.scrollTop = 40
    act(() => { fireEvent.scroll(viewport) })
    expect(host).toHaveAttribute("data-scrolled-x", "true")
    expect(host).toHaveAttribute("data-scrolled-y", "true")
    expect(host).toHaveAttribute("data-has-more-x", "true")

    viewport.scrollLeft = 300
    act(() => { fireEvent.scroll(viewport) })
    expect(host).toHaveAttribute("data-has-more-x", "false")

    expect(measureTableDimensions(
      <>
        <thead><tr><th>A</th><th>B</th><th>C</th></tr></thead>
        <tbody>
          <tr><td>1</td><td>2</td><td>3</td></tr>
          <tr><td>4</td><td>5</td><td>6</td></tr>
        </tbody>
      </>,
    )).toEqual({ rows: 2, cols: 3 })
    expect(formatTableDimensions(2, 3)).toBe("2 rows · 3 cols")
    expect(formatTableDimensions(1, 1)).toBe("1 row · 1 col")
    expect(classifyInlineTableOneLineColumns({
      tagName: "table",
      children: [
        {
          tagName: "thead",
          children: [{
            tagName: "tr",
            children: [
              { tagName: "th", children: [{ type: "text", value: "CTR" }] },
              { tagName: "th", children: [{ type: "text", value: "Notes" }] },
            ],
          }],
        },
        {
          tagName: "tbody",
          children: [{
            tagName: "tr",
            children: [
              { tagName: "td", children: [{ type: "text", value: "6.47%" }] },
              { tagName: "td", children: [{ type: "text", value: "A very long explanatory description that should wrap cleanly inside the cell" }] },
            ],
          }],
        },
      ],
    })).toEqual([1])
  })

  it("Code blocks and RedactedCode provide Copy, overflow-only Expand, and minimal Fullscreen modal", async () => {
    installControlledResizeObserver()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    const markdown = [
      "```ts",
      "const greeting = 'hello'",
      "```",
      "",
      "```sh",
      "export TOKEN=[REDACTED_API_KEY]",
      "```",
    ].join("\n")

    const view = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBodyView plugins={{}} text={markdown} />
      </MessageBlockActionsContext>,
    )

    const copyButtons = view.getAllByRole("button", { name: "Copy code" })
    expect(copyButtons).toHaveLength(2)
    fireEvent.click(copyButtons[0]!)
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("const greeting = 'hello'\n")
      expect(view.getByRole("button", { name: "Copied" })).toBeInTheDocument()
    })

    const codeBodies = Array.from(view.container.querySelectorAll<HTMLElement>('[data-streamdown="code-block-body"]'))
    expect(codeBodies).toHaveLength(2)
    expect(codeBodies[0]!.closest('[data-expanded="true"]')).toBeNull()
    expect(codeBodies[1]!.closest('[data-expanded="true"]')).toBeNull()
    expect(view.queryByRole("button", { name: "Expand code" })).toBeNull()
    expect(view.queryByRole("button", { name: "Collapse code" })).toBeNull()
    Object.defineProperties(codeBodies[0]!, {
      clientHeight: { configurable: true, value: 448 },
      scrollHeight: { configurable: true, value: 920 },
    })
    act(() => { triggerResizeObservers() })
    const expandButton = view.getByRole("button", { name: "Expand code" })
    expect(expandButton.querySelector("svg.lucide-chevrons-up-down")).not.toBeNull()
    fireEvent.click(expandButton)
    expect(codeBodies[0]!.closest('[data-expanded="true"]')).not.toBeNull()
    expect(view.getByRole("button", { name: "Collapse code" }).querySelector("svg.lucide-chevrons-down-up")).not.toBeNull()

    // Open fullscreen on the TypeScript code block -> cohesive CodeBlockSheet with default wrap ON
    const fullscreenButtons = view.getAllByRole("button", { name: "View fullscreen" })
    fireEvent.click(fullscreenButtons[0]!)
    const tsSheet = document.querySelector<HTMLElement>('[data-message-block-fullscreen="code"]')!
    expect(tsSheet).not.toBeNull()
    expect(tsSheet).toHaveTextContent("TypeScript")
    expect(tsSheet).toHaveTextContent("1 line")
    const tsToolbar = tsSheet.querySelector('[role="toolbar"]')!
    expect(Array.from(tsToolbar.querySelectorAll("button")).map((b) => b.getAttribute("aria-label"))).toEqual([
      "Disable line wrap",
      "Copy code",
      "Close code preview",
    ])
    const wrapBtn = tsSheet.querySelector<HTMLButtonElement>(`[data-testid="${tid.codePreviewWrap}"]`)!
    expect(wrapBtn).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(wrapBtn)
    expect(wrapBtn).toHaveAttribute("aria-pressed", "false")
    expect(wrapBtn).toHaveAttribute("aria-label", "Wrap lines")
    fireEvent.click(wrapBtn)
    expect(wrapBtn).toHaveAttribute("aria-pressed", "true")

    writeText.mockClear()
    const sheetCopyBtn = tsSheet.querySelector<HTMLButtonElement>(`[data-testid="${tid.codePreviewCopy}"]`)!
    fireEvent.click(sheetCopyBtn)
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("const greeting = 'hello'\n")
      expect(sheetCopyBtn).toHaveAttribute("aria-label", "Copied")
    })

    writeText.mockRejectedValueOnce(new Error("denied"))
    fireEvent.click(sheetCopyBtn)
    await waitFor(() => {
      expect(sheetCopyBtn).toHaveAttribute("aria-label", "Copy failed")
    })

    fireEvent.click(screen.getByRole("button", { name: "Close code preview" }))
    await waitFor(() => expect(document.querySelector('[data-message-block-fullscreen="code"]')).toBeNull())

    // Open fullscreen on the 2nd code block and verify content is preserved inside CodeBlockSheet
    fireEvent.click(fullscreenButtons[1]!)
    const shellSheet = document.querySelector<HTMLElement>('[data-message-block-fullscreen="code"]')!
    expect(shellSheet).not.toBeNull()
    expect(shellSheet).toHaveTextContent("Shell")
    expect(shellSheet).toHaveTextContent("1 line")
    fireEvent.click(screen.getByRole("button", { name: "Close code preview" }))
    await waitFor(() => expect(document.querySelector('[data-message-block-fullscreen="code"]')).toBeNull())
  })

  it("CodeBlockSheetBody adapts gutter width, supports hidden line numbers, and renders compact large plain-text blocks", async () => {
    const largeContent = Array.from({ length: 2_005 }, (_, i) => `row-${i + 1}`).join("\n")
    const largeView = renderCommunity(
      <CodeBlockSheetBody content={largeContent} language={null} wrap={false} startLine={1} showLineNumbers />,
    )
    const gutter = largeView.container.querySelector("pre[data-code-preview-line-numbers]")
    expect(gutter).not.toBeNull()
    expect(gutter?.parentElement?.className).toContain("grid-cols-[3.5rem_minmax(0,1fr)]")
    largeView.unmount()

    const mediumContent = Array.from({ length: 120 }, (_, i) => `item-${i + 1}`).join("\n")
    const mediumView = renderCommunity(
      <CodeBlockSheetBody content={mediumContent} language={null} wrap showLineNumbers />,
    )
    expect(mediumView.container.querySelector("[data-code-preview-line-numbers]")?.parentElement?.className).toContain(
      "grid-cols-[2.75rem_minmax(0,1fr)]",
    )
    mediumView.unmount()

    const noNumbersView = renderCommunity(
      <CodeBlockSheetBody content={"alpha\nbeta"} language={null} wrap showLineNumbers={false} />,
    )
    expect(noNumbersView.container.querySelector("[data-code-preview-line-numbers]")).toBeNull()
    expect(noNumbersView.container.querySelector("code")?.className).toContain("wrap-anywhere")
    noNumbersView.unmount()
  })

  it("Mermaid blocks provide Copy, overflow-only Expand, and Fullscreen modal with zoom bar and Close", async () => {
    installControlledResizeObserver()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    const mockMermaidPlugin: DiagramPlugin = {
      name: "mermaid",
      type: "diagram",
      language: "mermaid",
      getMermaid: () => ({
        initialize: () => {},
        render: async () => ({
          svg: '<svg viewBox="0 0 200 100"><g class="node"><rect width="80" height="40" /></g></svg>',
        }),
      }),
    }

    const chart = "flowchart LR\n  A --> B"
    const view = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBodyView plugins={{ mermaid: mockMermaidPlugin }} text={`\`\`\`mermaid\n${chart}\n\`\`\``} />
      </MessageBlockActionsContext>,
    )

    await waitFor(() => expect(view.container.querySelector('[data-streamdown="mermaid"] svg')).not.toBeNull())

    // Copy raw Mermaid source
    fireEvent.click(view.getByRole("button", { name: "Copy diagram text" }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(`${chart}\n`)
      expect(view.getByRole("button", { name: "Copied" })).toBeInTheDocument()
    })

    const mermaidViewport = view.container.querySelector<HTMLElement>('[data-streamdown="mermaid"]')!
    const mermaidBlock = view.container.querySelector<HTMLElement>('[data-streamdown="mermaid-block"]')!
    expect(mermaidBlock).toHaveAttribute("data-expanded", "true")
    expect(mermaidViewport.className).toContain("max-h-none")
    expect(view.queryByRole("button", { name: "Collapse diagram" })).toBeNull()
    expect(view.queryByRole("button", { name: "Expand diagram" })).toBeNull()

    Object.defineProperties(mermaidViewport, {
      clientHeight: { configurable: true, value: 720 },
      scrollHeight: { configurable: true, value: 720 },
    })
    act(() => { triggerResizeObservers() })
    const collapseDiagramButton = view.getByRole("button", { name: "Collapse diagram" })
    expect(collapseDiagramButton).toHaveAttribute("aria-pressed", "true")
    expect(collapseDiagramButton.querySelector("svg.lucide-chevrons-down-up")).not.toBeNull()

    fireEvent.click(collapseDiagramButton)
    expect(mermaidBlock).not.toHaveAttribute("data-expanded")
    expect(mermaidViewport.className).toContain("max-h-96")
    const expandDiagramButton = view.getByRole("button", { name: "Expand diagram" })
    expect(expandDiagramButton).toHaveAttribute("aria-pressed", "false")
    expect(expandDiagramButton.querySelector("svg.lucide-chevrons-up-down")).not.toBeNull()

    fireEvent.click(expandDiagramButton)
    expect(mermaidBlock).toHaveAttribute("data-expanded", "true")
    expect(mermaidViewport.className).toContain("max-h-none")

    expect(mermaidBlock.className).toContain("overflow-clip")
    expect(mermaidBlock.className).not.toContain("overflow-hidden")

    // Fullscreen modal includes Mermaid zoom bar + Close
    fireEvent.click(view.getByRole("button", { name: "View fullscreen" }))
    const modal = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-message-block-fullscreen="mermaid"]')
      expect(el).not.toBeNull()
      return el!
    })
    expect(modal.querySelector<HTMLElement>('[role="img"]')?.className).not.toContain("bg-background")
    const modalToolbar = modal.querySelector('[role="toolbar"]')!
    expect(Array.from(modalToolbar.querySelectorAll("button")).map((b) => b.getAttribute("aria-label"))).toEqual([
      "Zoom out",
      "Reset zoom",
      "Zoom in",
      "Close",
    ])

    const canvas = modal.querySelector<HTMLElement>("[data-zoom-scale]")!
    expect(canvas).toHaveAttribute("data-zoom-scale", "1")
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }))
    expect(canvas).toHaveAttribute("data-zoom-scale", "1.25")
    fireEvent.click(screen.getByRole("button", { name: "Zoom out" }))
    expect(canvas).toHaveAttribute("data-zoom-scale", "1")
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }))
    fireEvent.click(screen.getByRole("button", { name: "Reset zoom" }))
    expect(canvas).toHaveAttribute("data-zoom-scale", "1")
  })

  it("sanitizes Mermaid SVG returned by a plugin before caching and injecting into the DOM", async () => {
    const mockMermaidPlugin: DiagramPlugin = {
      name: "mermaid",
      type: "diagram",
      language: "mermaid",
      getMermaid: () => ({
        initialize: () => {},
        render: async () => ({
          svg: '<svg viewBox="0 0 200 100" onload="alert(1)"><style>@import url("https://evil.example/x.css"); .edge { marker-end: url(#arrowhead); }</style><defs><marker id="arrowhead"><path d="M0 0 L10 5 L0 10 z" /></marker></defs><script>alert(2)</script><foreignObject width="50" height="20"><div>bad</div></foreignObject><g onclick="alert(3)"><a href="javascript:alert(4)"><path d="M0 0 L80 40" marker-end="url(#arrowhead)" /></a><text>Clean Label</text></g></svg>',
        }),
      }),
    }

    const view = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBodyView plugins={{ mermaid: mockMermaidPlugin }} text={"```mermaid\nflowchart LR\n  A --> B\n```"} />
      </MessageBlockActionsContext>,
    )

    const svg = await waitFor(() => {
      const el = view.container.querySelector('[data-streamdown="mermaid"] svg')
      expect(el).not.toBeNull()
      return el!
    })

    expect(svg.getAttribute("onload")).toBeNull()
    expect(svg.querySelector("script")).toBeNull()
    expect(svg.querySelector("foreignObject, foreignobject")).toBeNull()
    expect(svg.querySelector("g")?.getAttribute("onclick")).toBeNull()
    expect(svg.querySelector("a")?.getAttribute("href")).toBeNull()
    expect(svg.querySelector("style")?.textContent).not.toContain("@import")
    expect(svg.querySelector("style")?.textContent).toContain("url(#arrowhead)")
    expect(svg.querySelector("path[marker-end]")?.getAttribute("marker-end")).toBe("url(#arrowhead)")
    expect(svg.querySelector("text")?.textContent).toBe("Clean Label")
    view.unmount()

    clearMermaidSvgCache()
    const parseSpy = vi.spyOn(DOMParser.prototype, "parseFromString")
    const getMermaidSpy = vi.spyOn(defaultMermaidPlugin, "getMermaid").mockReturnValue({
      initialize: () => {},
      render: async () => ({
        svg: sanitizeMermaidSvg('<svg viewBox="0 0 80 40"><script>alert(1)</script><text>Single Pass</text></svg>'),
      }),
    })
    try {
      const defaultView = renderCommunity(
        <MessageBlockActionsContext value={true}>
          <MessageBodyView plugins={{ mermaid: defaultMermaidPlugin }} text={"```mermaid\nflowchart LR\n  X --> Y\n```"} />
        </MessageBlockActionsContext>,
      )
      await waitFor(() => {
        const renderedSvg = defaultView.container.querySelector('[data-streamdown="mermaid"] svg')
        expect(renderedSvg?.querySelector("text")?.textContent).toBe("Single Pass")
      })
      expect(defaultView.container.querySelector('[data-streamdown="mermaid"] script')).toBeNull()
      expect(parseSpy).toHaveBeenCalledTimes(2)
      defaultView.unmount()
    } finally {
      getMermaidSpy.mockRestore()
      parseSpy.mockRestore()
    }
  })

  it("persists collapsed overrides for default-expanded blocks and expanded overrides for default-collapsed blocks across remount with a 200-entry LRU cap", async () => {
    installControlledResizeObserver()
    const seed = Array.from({ length: 200 }, (_, i) => `seed:code:o${i}`)
    window.localStorage.setItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY, JSON.stringify(seed))

    const tableMd = "| A | B |\n| --- | --- |\n| 1 | 2 |"
    const first = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBodyView messageId="msg-42" plugins={{}} text={tableMd} />
      </MessageBlockActionsContext>,
    )
    const scrollBox = first.container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    Object.defineProperties(scrollBox, {
      clientHeight: { configurable: true, value: 640 },
      scrollHeight: { configurable: true, value: 640 },
    })
    act(() => { triggerResizeObservers() })

    expect(first.container.querySelector('[data-streamdown="table-wrapper"]')).toHaveAttribute("data-expanded", "true")
    fireEvent.click(first.getByRole("button", { name: "Collapse table" }))
    const storedAfterCollapse = JSON.parse(window.localStorage.getItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY) ?? "[]") as string[]
    expect(storedAfterCollapse).toHaveLength(200)
    expect(storedAfterCollapse[0]).toBe("seed:code:o1")
    expect(storedAfterCollapse.at(-1)).toMatch(/^!collapsed:msg-42:table:/)

    first.unmount()
    const remounted = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBodyView messageId="msg-42" plugins={{}} text={tableMd} />
      </MessageBlockActionsContext>,
    )
    const remountedScroll = remounted.container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    Object.defineProperties(remountedScroll, {
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, value: 640 },
    })
    act(() => { triggerResizeObservers() })
    expect(remounted.container.querySelector('[data-streamdown="table-wrapper"]')).not.toHaveAttribute("data-expanded")
    expect(remountedScroll.style.maxHeight).toBe("300px")
    expect(remounted.getByRole("button", { name: "Expand table" })).toBeInTheDocument()

    fireEvent.click(remounted.getByRole("button", { name: "Expand table" }))
    const storedAfterReexpand = JSON.parse(window.localStorage.getItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY) ?? "[]") as string[]
    expect(storedAfterReexpand.some((key) => key.includes("msg-42:table:"))).toBe(false)
    remounted.unmount()

    window.localStorage.setItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY, JSON.stringify(["html:html-1"]))
    const htmlLegacy = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <div data-slot="scroll-area-viewport" data-testid="html-vp-persist">
          <HtmlAttachmentPreview attachment={htmlAttachment} />
        </div>
      </MessageBlockActionsContext>,
    )
    Object.defineProperty(htmlLegacy.getByTestId("html-vp-persist"), "clientHeight", { configurable: true, value: 600 })
    fireEvent(window, new Event("resize"))
    const frame1 = htmlLegacy.getByTestId(tid.htmlPreviewFrame("html-1")) as HTMLIFrameElement
    dispatchFrameMessage(frame1, { type: "alook-html-height", height: 900 })
    dispatchFrameMessage(frame1, { type: "alook-html-ready" })
    expect(htmlLegacy.getByTestId(tid.htmlPreview("html-1"))).toHaveAttribute("data-expanded", "true")
    fireEvent.click(htmlLegacy.getByRole("button", { name: "Collapse preview" }))
    expect(JSON.parse(window.localStorage.getItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY) ?? "[]")).toEqual(["!collapsed:html:html-1"])
    htmlLegacy.unmount()

    const htmlRemounted = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <div data-slot="scroll-area-viewport" data-testid="html-vp-remount">
          <HtmlAttachmentPreview attachment={htmlAttachment} />
        </div>
      </MessageBlockActionsContext>,
    )
    Object.defineProperty(htmlRemounted.getByTestId("html-vp-remount"), "clientHeight", { configurable: true, value: 600 })
    fireEvent(window, new Event("resize"))
    const frame2 = htmlRemounted.getByTestId(tid.htmlPreviewFrame("html-1")) as HTMLIFrameElement
    dispatchFrameMessage(frame2, { type: "alook-html-height", height: 900 })
    dispatchFrameMessage(frame2, { type: "alook-html-ready" })
    expect(htmlRemounted.getByTestId(tid.htmlPreview("html-1"))).not.toHaveAttribute("data-expanded")
    expect(frame2.style.height).toBe("300px")
    fireEvent.click(htmlRemounted.getByRole("button", { name: "Expand preview" }))
    expect(window.localStorage.getItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)).toBeNull()
    htmlRemounted.unmount()

    const mockMermaidPlugin: DiagramPlugin = {
      name: "mermaid",
      type: "diagram",
      language: "mermaid",
      getMermaid: () => ({
        initialize: () => {},
        render: async () => ({ svg: '<svg viewBox="0 0 200 600"><rect width="200" height="600" /></svg>' }),
      }),
    }
    const mermaidMd = "```mermaid\nflowchart TD\n  A --> B\n```"
    const mermaidFirst = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBodyView messageId="msg-42" plugins={{ mermaid: mockMermaidPlugin }} text={mermaidMd} />
      </MessageBlockActionsContext>,
    )
    await waitFor(() => expect(mermaidFirst.container.querySelector('[data-streamdown="mermaid"] svg')).not.toBeNull())
    const mermaidVp1 = mermaidFirst.container.querySelector<HTMLElement>('[data-streamdown="mermaid"]')!
    Object.defineProperties(mermaidVp1, {
      clientHeight: { configurable: true, value: 600 },
      scrollHeight: { configurable: true, value: 600 },
    })
    act(() => { triggerResizeObservers() })
    fireEvent.click(mermaidFirst.getByRole("button", { name: "Collapse diagram" }))
    expect(JSON.parse(window.localStorage.getItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY) ?? "[]")[0]).toMatch(/^!collapsed:msg-42:mermaid:/)
    mermaidFirst.unmount()

    const mermaidSecond = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBodyView messageId="msg-42" plugins={{ mermaid: mockMermaidPlugin }} text={mermaidMd} />
      </MessageBlockActionsContext>,
    )
    expect(mermaidSecond.container.querySelector('[data-streamdown="mermaid-block"]')).not.toHaveAttribute("data-expanded")
    expect(mermaidSecond.container.querySelector<HTMLElement>('[data-streamdown="mermaid"]')?.className).toContain("max-h-96")
    mermaidSecond.unmount()

    window.localStorage.removeItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)
    const codeMd = "```ts\nconst ok = true\n```"
    const codeFirst = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBodyView messageId="msg-43" plugins={{}} text={codeMd} />
      </MessageBlockActionsContext>,
    )
    const codeBody = codeFirst.container.querySelector<HTMLElement>('[data-streamdown="code-block-body"]')!
    Object.defineProperties(codeBody, {
      clientHeight: { configurable: true, value: 448 },
      scrollHeight: { configurable: true, value: 920 },
    })
    act(() => { triggerResizeObservers() })
    fireEvent.click(codeFirst.getByRole("button", { name: "Expand code" }))
    expect(JSON.parse(window.localStorage.getItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY) ?? "[]")[0]).toMatch(/^msg-43:code:/)
    codeFirst.unmount()

    const codeSecond = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBodyView messageId="msg-43" plugins={{}} text={codeMd} />
      </MessageBlockActionsContext>,
    )
    expect(codeSecond.container.querySelector('[data-message-block-wrapper="code"]')).toHaveAttribute("data-expanded", "true")
    fireEvent.click(codeSecond.getByRole("button", { name: "Collapse code" }))
    expect(window.localStorage.getItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)).toBeNull()
  })
})

describe("Inline mention/channel/server pills inside narrow fixed-layout table cells", () => {
  it("clamps MentionPill, ChannelPill (including serverPrefix), and ServerPill to container width", () => {
    const view = renderCommunity(
      <table className="w-64 table-fixed">
        <tbody>
          <tr>
            <td className="w-20">
              <MentionPill>@VeryLongMentionHandleName</MentionPill>
            </td>
            <td className="w-20">
              <ChannelPill serverPrefix="VeryLongServerWorkspace">engineering-release</ChannelPill>
            </td>
            <td className="w-20">
              <ServerPill>VeryLongServerWorkspaceName</ServerPill>
            </td>
          </tr>
        </tbody>
      </table>,
    )

    const mention = view.getByText("@VeryLongMentionHandleName")
    expect(mention.className).toContain("max-w-[min(100%,12rem)]")
    expect(mention.className).toContain("truncate")

    const channelName = view.getByText("engineering-release")
    const channelPill = channelName.parentElement!
    expect(channelPill.className).toContain("max-w-[min(100%,16rem)]")
    expect(channelPill.className).toContain("min-w-0")
    expect(channelPill.className).toContain("overflow-hidden")

    const serverPrefix = view.getByText("VeryLongServerWorkspace /")
    expect(serverPrefix.className).toContain("min-w-0")
    expect(serverPrefix.className).toContain("truncate")
    expect(serverPrefix.className).not.toContain("shrink-0")

    const serverName = view.getByText("VeryLongServerWorkspaceName")
    const serverPill = serverName.parentElement!
    expect(serverPill.className).toContain("max-w-[min(100%,16rem)]")
    expect(serverPill.className).toContain("min-w-0")
    expect(serverPill.className).toContain("overflow-hidden")
  })

  it("caches localStorage once across usePersistedBlockExpanded reads and refreshes both default-collapsed and default-expanded blocks on storage events", () => {
    window.localStorage.setItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY, JSON.stringify(["block-a"]))
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem")

    function Probe({ id, defaultExpanded = false }: { id: string; defaultExpanded?: boolean }) {
      const [expanded] = usePersistedBlockExpanded(id, { defaultExpanded })
      return <span data-testid={`probe-${id}`}>{expanded ? "open" : "closed"}</span>
    }

    const view = renderCommunity(
      <>
        <Probe id="block-a" />
        <Probe id="block-b" />
        <Probe id="rich-a" defaultExpanded />
        <Probe id="rich-b" defaultExpanded />
      </>,
    )

    expect(view.getByTestId("probe-block-a").textContent).toBe("open")
    expect(view.getByTestId("probe-block-b").textContent).toBe("closed")
    expect(view.getByTestId("probe-rich-a").textContent).toBe("open")
    expect(view.getByTestId("probe-rich-b").textContent).toBe("open")
    expect(getItemSpy).toHaveBeenCalledTimes(1)

    view.rerender(
      <>
        <Probe id="block-a" />
        <Probe id="block-b" />
        <Probe id="rich-a" defaultExpanded />
        <Probe id="rich-b" defaultExpanded />
      </>,
    )
    expect(getItemSpy).toHaveBeenCalledTimes(1)

    window.localStorage.setItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY, JSON.stringify(["block-b", "!collapsed:rich-a"]))
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: MESSAGE_BLOCK_EXPANDED_STORAGE_KEY }))
    })
    expect(view.getByTestId("probe-block-a").textContent).toBe("closed")
    expect(view.getByTestId("probe-block-b").textContent).toBe("open")
    expect(view.getByTestId("probe-rich-a").textContent).toBe("closed")
    expect(view.getByTestId("probe-rich-b").textContent).toBe("open")
    expect(getItemSpy).toHaveBeenCalledTimes(2)

    window.localStorage.removeItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: MESSAGE_BLOCK_EXPANDED_STORAGE_KEY }))
    })
    expect(view.getByTestId("probe-block-b").textContent).toBe("closed")
    expect(view.getByTestId("probe-rich-a").textContent).toBe("open")
  })

  it("in share mode, Mermaid disables htmlLabels, exposes data-share-pending while loading, caches SVG across remounts, lifts max-h-96, and hides block action bars", async () => {
    let resolveRender!: (value: { svg: string }) => void
    const renderSpy = vi.fn(() => new Promise<{ svg: string }>((resolve) => {
      resolveRender = resolve
    }))
    const getMermaidSpy = vi.fn(() => ({
      initialize: () => {},
      render: renderSpy,
    }))
    const mockMermaidPlugin: DiagramPlugin = {
      name: "mermaid",
      type: "diagram",
      language: "mermaid",
      getMermaid: getMermaidSpy,
    }
    const markdown = "```mermaid\ngraph TD;\n  A-->B;\n```"

    const first = renderCommunity(
      <ShareImageRenderContext value={true}>
        <MessageBodyView plugins={{ mermaid: mockMermaidPlugin }} text={markdown} />
      </ShareImageRenderContext>,
    )

    expect(first.container.querySelector('[data-slot="message-block-action-bar-sticky"]')).toBeNull()
    const pendingMermaid = first.container.querySelector('[data-share-pending="true"]')!
    expect(pendingMermaid).not.toBeNull()
    expect(pendingMermaid).toHaveAttribute("role", "status")
    expect(pendingMermaid).toHaveAttribute("aria-busy", "true")
    expect(pendingMermaid.querySelector(".sr-only")).toHaveTextContent("Loading diagram…")
    expect(pendingMermaid.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(4)
    const viewport = first.container.querySelector<HTMLElement>('[data-streamdown="mermaid"]')!
    expect(viewport.className).toContain("max-h-none")
    expect(viewport.className).not.toContain("max-h-96")
    expect(getMermaidSpy).toHaveBeenCalledWith({
      securityLevel: "strict",
      htmlLabels: false,
      secure: [
        "secure",
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "suppressErrorRendering",
        "maxEdges",
        "themeCSS",
        "htmlLabels",
        "flowchart",
        "class",
        "fontFamily",
        "altFontFamily",
      ],
    })

    await act(async () => {
      resolveRender({ svg: '<svg data-testid="cached-mermaid"><text>A to B</text></svg>' })
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(first.container.querySelector('[data-share-pending="true"]')).toBeNull()
      expect(first.getByTestId("cached-mermaid")).toBeInTheDocument()
    })
    first.unmount()

    // Second mount in share mode renders cached SVG synchronously without another render call.
    const second = renderCommunity(
      <ShareImageRenderContext value={true}>
        <MessageBodyView plugins={{ mermaid: mockMermaidPlugin }} text={markdown} />
      </ShareImageRenderContext>,
    )
    expect(second.container.querySelector('[data-share-pending="true"]')).toBeNull()
    expect(second.getByTestId("cached-mermaid")).toBeInTheDocument()
    expect(renderSpy).toHaveBeenCalledTimes(1)
  })

  it("renders inline HTML preview markers as static summary cards without iframes in share mode", () => {
    const view = renderCommunity(
      <ShareImageRenderContext value={true}>
        <MessageBodyView
          plugins={{}}
          text={"See report:\n\n[alook-html-preview](html-1)"}
          attachments={[{ ...htmlAttachment, sizeBytes: 1024 }]}
        />
      </ShareImageRenderContext>,
    )
    expect(view.container.querySelector("iframe")).toBeNull()
    const card = view.container.querySelector("[data-share-html-preview]")!
    expect(card).toBeInTheDocument()
    expect(card.textContent).toContain("report.html")
    expect(card.textContent).toContain("Web preview")
  })

  it("shows MessageBlockActionBar only in main message surfaces and hides it in default previews, InboxMessagePreview, and ShareCard", () => {
    const richText = [
      "| A | B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "```ts",
      "const ok = true",
      "```",
      "",
      "```sh",
      "export KEY=[REDACTED_API_KEY]",
      "```",
    ].join("\n")

    // Default context (unwrapped previews) hides block action bars
    const bare = renderCommunity(<MessageBodyView plugins={{}} text={richText} />)
    expect(bare.container.querySelector('[data-slot="message-block-action-bar-sticky"]')).toBeNull()
    bare.unmount()

    // InboxMessagePreview hides block action bars
    const inbox = renderCommunity(
      <InboxMessagePreview
        message={{
          id: "inbox-rich",
          type: "chat",
          authorId: "u1",
          authorName: "Alice",
          content: richText,
          createdAt: "2026-12-03T06:00:00.000Z",
          grouped: false,
        }}
      />,
    )
    expect(inbox.container.querySelector('[data-slot="message-block-action-bar-sticky"]')).toBeNull()
    inbox.unmount()

    // MessageRow enables block action bars in the main message area
    const row = renderCommunity(
      <MessageRow
        m={{
          id: "row-rich",
          type: "chat",
          authorId: "u1",
          authorName: "Alice",
          content: richText,
          createdAt: "2026-12-03T06:00:00.000Z",
          grouped: false,
        }}
        hoverCapable={true}
        onOpenThread={() => {}}
      />,
    )
    expect(row.container.querySelectorAll('[data-slot="message-block-action-bar-header"]')).toHaveLength(3)
    for (const header of row.container.querySelectorAll<HTMLElement>('[data-slot="message-block-action-bar-header"]')) {
      expect(header.className).toContain("sticky")
      expect(header.className).toContain("top-0")
      expect(header.querySelector('[data-slot="message-block-action-bar"]')).not.toBeNull()
    }
    row.unmount()

    // Custom className (e.g. HtmlAttachmentPreview pr-3.5 z-30) overrides overlay padding/z-index cleanly
    const customOverlayView = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <div className="group/block relative">
          <MessageBlockActionBar ariaLabel="Override actions" className="pr-3.5 z-30">
            <MessageBlockActionButton label="Expand" onClick={() => {}}>
              <span>E</span>
            </MessageBlockActionButton>
          </MessageBlockActionBar>
        </div>
      </MessageBlockActionsContext>,
    )
    const customOverlay = customOverlayView.container.querySelector<HTMLElement>('[data-slot="message-block-action-bar-overlay"]')!
    expect(customOverlay.className).toContain("p-1.5")
    expect(customOverlay.className).toContain("pr-3.5")
    expect(customOverlay.className).toContain("z-30")
    expect(customOverlay.className).not.toContain("z-20")
    customOverlayView.unmount()

    // ShareCard hides block action bars and renders table/code/redacted blocks default-expanded without max-h-164 clipping
    const share = renderCommunity(
      <ShareCard
        mode="ready"
        profilesByUserId={new Map()}
        messages={[
          {
            id: "share-rich",
            type: "chat",
            authorId: "u1",
            authorName: "Alice",
            content: richText,
            createdAt: "2026-12-03T06:00:00.000Z",
            grouped: false,
          },
        ]}
      />,
    )
    expect(share.container.querySelector('[data-slot="message-block-action-bar-sticky"]')).toBeNull()
    const body = share.container.querySelector<HTMLElement>('[data-share-body-id="share-rich"]')!
    expect(body.className).not.toContain("max-h-164")
    expect(body.className).not.toContain("overflow-hidden")
    const tableWrapper = share.container.querySelector<HTMLElement>('[data-streamdown="table-wrapper"]')!
    expect(tableWrapper).toHaveAttribute("data-expanded", "true")
    const tableViewport = tableWrapper.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    expect(tableViewport.style.maxHeight).toBe("none")
    expect(tableViewport.style.overflow).toBe("visible")
    const expandedBlocks = share.container.querySelectorAll('[data-expanded="true"]')
    expect(expandedBlocks.length).toBeGreaterThanOrEqual(3)
  })

  it("exposes Quote block across all 5 embedded blocks in main message surfaces and hides it in ShareCard, Inbox, read-only, selectMode, and failed messages", async () => {
    installControlledResizeObserver()
    const onQuoteBlock = vi.fn()
    const diagramPlugin: DiagramPlugin = {
      name: "mermaid",
      type: "diagram",
      language: "mermaid",
      getMermaid: () => ({
        initialize: () => {},
        render: async () => ({ svg: '<svg viewBox="0 0 100 40"><text>Flow</text></svg>' }),
      }),
    }

    const allBlocksMarkdown = [
      "```ts",
      "const count = 42",
      "```",
      "",
      "```sh",
      "TOKEN=[REDACTED_API_KEY]",
      "```",
      "",
      "```mermaid",
      "flowchart LR",
      "  A --> B",
      "```",
      "",
      "| Service | Status |",
      "| --- | --- |",
      "| web | ok |",
    ].join("\n")

    // 1. Main message surface with quoting enabled exposes Quote block on all 5 blocks
    const mainView = renderCommunity(
      <MessageBlockActionsContext value={{ enabled: true, messageId: "m-5blocks", onQuoteBlock }}>
        <MessageBodyView
          messageId="m-5blocks"
          text={allBlocksMarkdown}
          plugins={{ mermaid: diagramPlugin }}
        />
        <HtmlAttachmentPreview attachment={htmlAttachment} />
      </MessageBlockActionsContext>,
    )

    // Bring HTML preview to ready state
    const frame = mainView.getByTestId(tid.htmlPreviewFrame(htmlAttachment.id)) as HTMLIFrameElement
    dispatchFrameMessage(frame, { type: "alook-html-height", height: 220 })
    dispatchFrameMessage(frame, { type: "alook-html-ready" })
    await waitFor(() => {
      expect(mainView.getByTestId(tid.htmlPreview(htmlAttachment.id))).toHaveAttribute("data-html-preview-status", "ready")
    })

    const quoteButtons = mainView.getAllByRole("button", { name: "Quote block" })
    expect(quoteButtons).toHaveLength(5)
    for (const btn of quoteButtons) {
      fireEvent.click(btn)
    }

    expect(onQuoteBlock).toHaveBeenCalledTimes(5)
    const payloads = onQuoteBlock.mock.calls.map((call) => call[0])
    expect(payloads).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "code",
        preview: "ts · const count = 42",
        quotedText: "```ts\nconst count = 42\n```",
      }),
      expect.objectContaining({
        kind: "code",
        preview: "sh · TOKEN=[REDACTED_API_KEY]",
        quotedText: "```sh\nTOKEN=[REDACTED_API_KEY]\n```",
      }),
      expect.objectContaining({
        kind: "mermaid",
        preview: "Diagram",
        quotedText: "```mermaid\nflowchart LR\n  A --> B\n```",
      }),
      expect.objectContaining({
        kind: "table",
        preview: "Table · Service",
        quotedText: "| Service | Status |\n| --- | --- |\n| web | ok |",
      }),
      expect.objectContaining({
        kind: "html",
        preview: "report.html",
        quotedText: "[Web preview: report.html]",
      }),
    ]))
    mainView.unmount()

    // 2. MessageRow hides Quote block when read-only (no onQuoteBlockId), in selectMode, or on failed messages
    const rowMessage = {
      id: "m-row-guard",
      type: "chat" as const,
      authorId: "u1",
      authorName: "Alice",
      content: "```ts\nconst x = 1\n```",
      createdAt: "2026-12-03T06:00:00.000Z",
      grouped: false,
    }

    const readOnlyRow = renderCommunity(
      <MessageRow m={rowMessage} hoverCapable onOpenThread={() => {}} />,
    )
    expect(readOnlyRow.queryByRole("button", { name: "Quote block" })).toBeNull()
    readOnlyRow.unmount()

    const selectRow = renderCommunity(
      <MessageRow m={rowMessage} hoverCapable selectMode onQuoteBlockId={vi.fn()} onOpenThread={() => {}} />,
    )
    expect(selectRow.queryByRole("button", { name: "Quote block" })).toBeNull()
    selectRow.unmount()

    const failedRow = renderCommunity(
      <MessageRow m={{ ...rowMessage, failed: true }} hoverCapable onQuoteBlockId={vi.fn()} onOpenThread={() => {}} />,
    )
    expect(failedRow.queryByRole("button", { name: "Quote block" })).toBeNull()
    failedRow.unmount()

    // 3. InboxMessagePreview and ShareCard never expose Quote block
    const inboxView = renderCommunity(
      <InboxMessagePreview
        message={rowMessage}
      />,
    )
    expect(inboxView.queryByRole("button", { name: "Quote block" })).toBeNull()
    inboxView.unmount()

    // 4. Long blockquote card collapses at >2 lines (max-h-10), toggles Expand quote / Collapse quote via MessageBlockActionBar without triggering card jump, and jumps on card click
    const jumpToSeq = vi.fn()
    const longBqView = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessagePaneNavigationProvider channelId="dm-1" jumpToSeq={jumpToSeq}>
          <MessageBodyView
            messageId="m-long-bq"
            text={["> #9581", "> line 1", "> line 2", "> line 3", "> line 4"].join("\n")}
            plugins={undefined}
          />
        </MessagePaneNavigationProvider>
      </MessageBlockActionsContext>,
    )
    const bq = longBqView.container.querySelector<HTMLElement>('blockquote[data-slot="message-blockquote"]')!
    const bqContent = bq.querySelector<HTMLElement>('[data-slot="message-blockquote-content"]')!
    expect(bq).toHaveAttribute("data-jumpable", "true")
    expect(bq).not.toHaveTextContent("#9581")
    Object.defineProperties(bqContent, {
      clientHeight: { configurable: true, value: 40 },
      scrollHeight: { configurable: true, value: 84 },
    })
    act(() => { triggerResizeObservers() })

    const actionBar = bq.querySelector<HTMLElement>('[data-slot="message-block-action-bar"]')
    expect(actionBar).not.toBeNull()
    const expandBtn = longBqView.getByRole("button", { name: "Expand quote" })
    expect(expandBtn).toHaveAttribute("aria-pressed", "false")
    expect(bqContent.className).toContain("line-clamp-2")
    expect(bqContent.className).not.toContain("max-h-10")

    fireEvent.click(expandBtn)
    expect(jumpToSeq).not.toHaveBeenCalled()
    const collapseBtn = longBqView.getByRole("button", { name: "Collapse quote" })
    expect(collapseBtn).toHaveAttribute("aria-pressed", "true")
    expect(bq).toHaveAttribute("data-expanded", "true")
    expect(bqContent.className).not.toContain("line-clamp-2")

    fireEvent.click(collapseBtn)
    expect(jumpToSeq).not.toHaveBeenCalled()
    expect(longBqView.getByRole("button", { name: "Expand quote" })).toHaveAttribute("aria-pressed", "false")

    // Clicking the card body jumps to #9581
    fireEvent.click(bq)
    expect(jumpToSeq).toHaveBeenCalledExactlyOnceWith(9581)
  })

  it("keeps Mermaid side-panel fullscreen working after the source message unmounts on channel switch", async () => {
    const { DesktopChatPane } = await import("@/components/community/shell/desktop-tabs/desktop-chat-pane")
    const resizeCallbacks = new Map<Element, (width: number) => void>()
    vi.stubGlobal("ResizeObserver", class implements ResizeObserver {
      constructor(private readonly cb: ResizeObserverCallback) {}
      observe(target: Element) {
        resizeCallbacks.set(target, width => this.cb([{ target, contentRect: new DOMRect(0, 0, width, 600) } as ResizeObserverEntry], this))
      }
      unobserve(target: Element) { resizeCallbacks.delete(target) }
      disconnect() {}
    })
    const mermaidPlugin = {
      name: "mermaid" as const,
      type: "diagram" as const,
      language: "mermaid",
      getMermaid: () => ({
        initialize: vi.fn(),
        render: vi.fn(async () => ({ svg: '<svg viewBox="0 0 120 60"><rect width="120" height="60" /></svg>' })),
      }),
    }
    const view = renderCommunity(
      <DesktopChatPane active enablePane>
        <MessageBlockActionsContext value={true}>
          <MessageBodyView
            messageId="m-mermaid-pane"
            text={"```mermaid\ngraph TD\n  A-->B\n```"}
            plugins={{ mermaid: mermaidPlugin }}
          />
        </MessageBlockActionsContext>
      </DesktopChatPane>,
    )
    act(() => resizeCallbacks.get(view.container.firstElementChild!)?.(960))
    const openBtn = await view.findByRole("button", { name: "Open in side panel" })
    await waitFor(() => expect(openBtn).toBeEnabled())
    fireEvent.click(openBtn)
    expect(view.container.querySelector('[data-streamdown="mermaid-side-panel"]')).not.toBeNull()

    // Unmount source message (simulating channel switch in Home)
    view.rerender(<DesktopChatPane active enablePane><div data-testid="other-channel" /></DesktopChatPane>)
    const sidePanel = view.container.querySelector('[data-streamdown="mermaid-side-panel"]')!
    expect(sidePanel).not.toBeNull()

    // Dragging disables CSS transform transition and blocks native dragstart ghosting
    const canvas = sidePanel.querySelector<HTMLElement>('[role="region"][data-zoom-scale]')!
    const svgLayer = canvas.querySelector<HTMLElement>('[role="img"]')!
    expect(svgLayer).toHaveClass("transition-transform")
    expect(canvas).toHaveAttribute("draggable", "false")
    const dragEvent = new Event("dragstart", { bubbles: true, cancelable: true })
    svgLayer.dispatchEvent(dragEvent)
    expect(dragEvent.defaultPrevented).toBe(true)

    fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 140, clientY: 130 })
    expect(canvas).toHaveAttribute("data-dragging", "true")
    expect(svgLayer).toHaveClass("transition-none")
    expect(svgLayer).not.toHaveClass("transition-transform")

    fireEvent.pointerUp(canvas, { pointerId: 1, clientX: 140, clientY: 130 })
    expect(canvas).not.toHaveAttribute("data-dragging")
    expect(svgLayer).toHaveClass("transition-transform")

    // Direct lostpointercapture ends drag while bubbled child lostpointercapture is ignored.
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 2, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(canvas, { pointerId: 2, clientX: 130, clientY: 120 })
    expect(canvas).toHaveAttribute("data-dragging", "true")

    const bubbledLost = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(bubbledLost, "pointerId", { value: 2 })
    fireEvent(svgLayer, bubbledLost)
    expect(canvas).toHaveAttribute("data-dragging", "true")

    const directLost = new Event("lostpointercapture", { bubbles: true })
    Object.defineProperty(directLost, "pointerId", { value: 2 })
    fireEvent(canvas, directLost)
    expect(canvas).not.toHaveAttribute("data-dragging")

    fireEvent.click(view.getByRole("button", { name: "Expand to full screen" }))
    await waitFor(() => {
      expect(document.querySelector('[data-streamdown="mermaid-fullscreen"]')).not.toBeNull()
    })
    view.unmount()
  })

  it("uses theme-aware code-block border and hover tokens instead of hardcoded white alpha utilities", () => {
    const view = renderCommunity(
      <MessageBlockActionsContext value={true}>
        <MessageBlockActionBar placement="header" tone="code" ariaLabel="Code actions" leading="ts">
          <MessageBlockActionButton label="Copy" onClick={() => {}}>
            Copy
          </MessageBlockActionButton>
        </MessageBlockActionBar>
      </MessageBlockActionsContext>,
    )
    const header = view.container.querySelector<HTMLElement>(
      '[data-slot="message-block-action-bar-header"][data-tone="code"]',
    )
    expect(header).not.toBeNull()
    expect(header!.className).toContain("border-(--code-block-border,oklch(1_0_0/8%))")
    expect(header!.className).not.toContain("border-white/10")

    const buttons = Array.from(
      header!.querySelectorAll<HTMLButtonElement>('[data-slot="message-block-action-button"]'),
    )
    expect(buttons.length).toBeGreaterThan(0)
    for (const btn of buttons) {
      expect(btn.className).not.toContain("hover:bg-white/10")
      expect(btn.className).not.toContain("focus-visible:bg-white/10")
    }
    view.unmount()
  })

  it("returns plain-language diagram errors when Mermaid plugin is missing or rejects", async () => {
    function MermaidProbe({ plugin }: { plugin: DiagramPlugin | undefined }) {
      const { error } = useMermaidDiagram(plugin, "graph LR\nA-->B")
      return <div data-testid="mermaid-error">{error ?? ""}</div>
    }

    clearMermaidSvgCache()
    const missing = renderCommunity(<MermaidProbe plugin={undefined} />)
    expect(missing.getByTestId("mermaid-error")).toHaveTextContent("Diagrams aren't available right now.")
    missing.unmount()

    const failingPlugin = {
      name: "mermaid",
      type: "diagram",
      language: "mermaid",
      getMermaid: () => ({
        initialize: vi.fn(),
        render: vi.fn().mockRejectedValue(new Error("syntax error")),
      }),
    } as unknown as DiagramPlugin
    const failed = renderCommunity(<MermaidProbe plugin={failingPlugin} />)
    await waitFor(() => {
      expect(failed.getByTestId("mermaid-error")).toHaveTextContent("Couldn't display this diagram.")
    })
    failed.unmount()
  })

  it("dynamically loads renderMermaidForShare when useMermaidDiagram runs in shareMode with default plugin", async () => {
    const shareSpy = vi
      .spyOn(streamdownPlugins, "renderMermaidForShare")
      .mockResolvedValue({ svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>Shared</text></svg>' })

    function ShareMermaidProbe() {
      const { svg, error } = useMermaidDiagram(defaultMermaidPlugin, "graph TD\nA-->B", true)
      return (
        <div>
          <div data-testid="share-svg">{svg ?? ""}</div>
          <div data-testid="share-err">{error ?? ""}</div>
        </div>
      )
    }

    clearMermaidSvgCache()
    const view = renderCommunity(<ShareMermaidProbe />)
    try {
      await waitFor(() => {
        expect(shareSpy).toHaveBeenCalledWith(expect.stringMatching(/^alook-mermaid-/), "graph TD\nA-->B")
        expect(view.getByTestId("share-svg")).toHaveTextContent("<svg")
      })
      expect(view.getByTestId("share-err")).toHaveTextContent("")
    } finally {
      view.unmount()
      shareSpy.mockRestore()
    }
  })
})
