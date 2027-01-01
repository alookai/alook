import { useState, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DiagramPlugin } from "streamdown/core"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { toast } from "sonner"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import { TooltipProvider } from "@/components/ui/tooltip"
import {
  clearMermaidSvgCache,
  useMermaidDiagram,
} from "@/hooks/community/use-message-block-actions"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import * as streamdownPlugins from "@/lib/streamdown-plugins"
import { MermaidDiagramBlock } from "./mermaid-diagram-block"
import { LazyMermaidDiagramBlock } from "./mermaid-diagram-block-lazy"

function makePlugin(
  renderImpl: (id: string, chart: string) => Promise<{ svg: string }>,
): DiagramPlugin {
  return {
    name: "mermaid",
    type: "diagram",
    language: "mermaid",
    getMermaid: () => ({
      initialize: vi.fn(),
      render: vi.fn(renderImpl),
    }),
  }
}

describe("MermaidDiagramBlock", () => {
  const originalClipboard = navigator.clipboard

  beforeEach(() => {
    clearMermaidSvgCache()
    document.documentElement.classList.remove("dark")
    document.documentElement.removeAttribute("data-color-mode")
    document.documentElement.removeAttribute("data-theme")
    document.documentElement.removeAttribute("data-alook-theme")
  })

  afterEach(() => {
    clearMermaidSvgCache()
    Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true })
    vi.restoreAllMocks()
  })

  it("lazily loads default mermaid plugin on mount, renders with explicit toolbar, copies inline without toast, and emits 0-PII telemetry", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    const toastSuccessSpy = vi.spyOn(toast, "success")
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent")
    const getMermaidSpy = vi.spyOn(streamdownPlugins.mermaid, "getMermaid").mockReturnValue({
      initialize: vi.fn(),
      render: vi.fn(async (_id: string, src: string) => ({
        svg: `<svg viewBox="0 0 160 80"><g class="node"><rect width="120" height="40" /></g><text>${src.includes("API") ? "API" : "OK"}</text></svg>`,
      })),
    })

    const chart = "flowchart LR\n  Client --> API"
    const view = render(
      <TooltipProvider>
        <LazyMermaidDiagramBlock chart={chart} surface="doc" showActions />
      </TooltipProvider>,
    )

    await waitFor(() => {
      expect(view.container.querySelector('[data-streamdown="mermaid"] svg')).not.toBeNull()
    })
    expect(getMermaidSpy).toHaveBeenCalled()

    // Explicit toolbar renders even without MessageBlockActionsContext
    const copyBtn = view.getByRole("button", { name: "Copy diagram text" })
    fireEvent.click(copyBtn)
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(chart)
      expect(view.getByRole("button", { name: "Copied" })).toBeInTheDocument()
    })
    expect(toastSuccessSpy).not.toHaveBeenCalled()

    // 0-PII telemetry emitted for doc surface without chart contents
    const diagramEvents = trackSpy.mock.calls
      .map((call) => call[0])
      .filter((event) => event.name === "diagram.render")
    expect(diagramEvents).toEqual([
      expect.objectContaining({
        kind: "operation",
        name: "diagram.render",
        surface: "doc",
        target: "mermaid",
        outcome: "ok",
      }),
    ])
    expect(JSON.stringify(diagramEvents)).not.toContain("Client")
    expect(JSON.stringify(diagramEvents)).not.toContain("flowchart")
    view.unmount()
  })

  it("clears stale SVG on valid-to-invalid transition, renders calm Alert fallback, retries cleanly, and reports error sub-reasons", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent")
    let failNext = false
    let emptyNext = false
    const plugin = makePlugin(async (_id, chart) => {
      if (chart.includes("BROKEN") || failNext) {
        throw new Error("Syntax error in text")
      }
      if (emptyNext) {
        return { svg: "<script>alert(1)</script>" }
      }
      return { svg: `<svg viewBox="0 0 120 60"><text>Rendered</text></svg>` }
    })

    const view = render(
      <TooltipProvider>
        <MermaidDiagramBlock
          chart="flowchart LR\n  A --> B"
          plugin={plugin}
          surface="dashboard"
          showActions
          compact
        />
      </TooltipProvider>,
    )

    await waitFor(() => {
      expect(view.container.querySelector('[data-streamdown="mermaid"] svg')).not.toBeNull()
    })

    // Valid -> invalid chart must clear stale SVG and display calm Alert + raw source
    view.rerender(
      <TooltipProvider>
        <MermaidDiagramBlock
          chart="flowchart BROKEN >>>"
          plugin={plugin}
          surface="dashboard"
          showActions
          compact
        />
      </TooltipProvider>,
    )

    const alert = await waitFor(() => view.getByRole("alert"))
    expect(alert).toHaveAttribute("data-slot", "alert")
    expect(alert).toHaveAttribute("data-variant", "error")
    expect(alert.textContent).toContain("Couldn't draw this diagram.")
    expect(view.container.querySelector('[data-streamdown="mermaid"] [role="img"] svg')).toBeNull()
    expect(view.container.querySelector("pre")?.textContent).toBe("flowchart BROKEN >>>")
    expect(view.getByRole("button", { name: "View fullscreen" })).toBeDisabled()

    // Retry failure -> success recovery
    failNext = true
    view.rerender(
      <TooltipProvider>
        <MermaidDiagramBlock
          chart="flowchart LR\n  Retry --> Path"
          plugin={plugin}
          surface="dashboard"
          showActions
          compact
        />
      </TooltipProvider>,
    )
    await waitFor(() => expect(view.getByRole("alert")).toBeInTheDocument())

    failNext = false
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    await waitFor(() => {
      expect(view.container.querySelector('[data-streamdown="mermaid"] svg')).not.toBeNull()
    })

    // Empty sanitized SVG triggers empty_svg_sanitized error
    emptyNext = true
    view.rerender(
      <TooltipProvider>
        <MermaidDiagramBlock
          chart="flowchart LR\n  Sanitize --> Empty"
          plugin={plugin}
          surface="chat"
          showActions
        />
      </TooltipProvider>,
    )
    await waitFor(() => expect(view.getByRole("alert")).toBeInTheDocument())

    const errorCodes = trackSpy.mock.calls
      .map((call) => call[0])
      .filter((event) => event.name === "diagram.render" && event.outcome === "error")
      .map((event) => event.errorCode)
    expect(errorCodes).toEqual(expect.arrayContaining(["render_error", "empty_svg_sanitized"]))
    view.unmount()
  })

  it("re-renders live on dark class and data-alook-theme mutations, and sanitizes hostile SVG", async () => {
    const plugin = makePlugin(async () => {
      const dark = document.documentElement.classList.contains("dark")
      const pack = document.documentElement.getAttribute("data-alook-theme") ?? "default"
      return {
        svg: `<svg viewBox="0 0 120 60" onload="alert(1)"><script>alert(2)</script><a href="javascript:alert(3)"><text>${dark ? "dark" : "light"}:${pack}</text></a></svg>`,
      }
    })

    const view = render(
      <TooltipProvider>
        <MermaidDiagramBlock chart="graph TD; A-->B" plugin={plugin} surface="doc" showActions />
      </TooltipProvider>,
    )

    await waitFor(() => {
      expect(view.container.querySelector('[data-streamdown="mermaid"] svg')?.textContent).toBe("light:default")
    })
    const svg = view.container.querySelector('[data-streamdown="mermaid"] svg')!
    expect(svg.getAttribute("onload")).toBeNull()
    expect(svg.querySelector("script")).toBeNull()
    expect(svg.querySelector("a")?.getAttribute("href")).toBeNull()

    act(() => {
      document.documentElement.classList.add("dark")
    })
    await waitFor(() => {
      expect(view.container.querySelector('[data-streamdown="mermaid"] svg')?.textContent).toBe("dark:default")
    })

    act(() => {
      document.documentElement.setAttribute("data-alook-theme", "forest")
    })
    await waitFor(() => {
      expect(view.container.querySelector('[data-streamdown="mermaid"] svg')?.textContent).toBe("dark:forest")
    })
    view.unmount()
  })

  it("closes only the nested fullscreen Dialog on Escape while keeping the enclosing Sheet open, and supports zoom, keyboard, backdrop, quote, and side-pane actions", async () => {
    const plugin = makePlugin(async () => ({
      svg: '<svg viewBox="0 0 200 100"><text>Nested Flow</text></svg>',
    }))
    const onQuoteBlock = vi.fn()
    const openedPanes: ReactNode[] = []

    function SheetHost() {
      const [sheetOpen, setSheetOpen] = useState(true)
      const [paneBody, setPaneBody] = useState<ReactNode>(null)
      return (
        <TooltipProvider>
          <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
            <SheetContent>
              <SheetTitle className="sr-only">Doc Sheet</SheetTitle>
              <MermaidDiagramBlock
                chart="flowchart LR\n  Sheet --> Modal"
                plugin={plugin}
                surface="doc"
                showActions
                onQuoteBlock={onQuoteBlock}
              />
              <MermaidDiagramBlock
                chart="flowchart LR\n  Side --> Pane"
                plugin={plugin}
                surface="chat"
                showActions
                canOpenSidePane
                onOpenSidePane={(body) => {
                  openedPanes.push(body)
                  setPaneBody(body)
                }}
              />
              {paneBody}
            </SheetContent>
          </Sheet>
        </TooltipProvider>
      )
    }

    const view = render(<SheetHost />)

    await waitFor(() => {
      expect(document.querySelectorAll('[data-streamdown="mermaid"] svg')).toHaveLength(2)
    })

    // Quote callback works when supplied
    fireEvent.click(screen.getByRole("button", { name: "Quote block" }))
    expect(onQuoteBlock).toHaveBeenCalledOnce()

    // Open fullscreen modal from inside Sheet
    fireEvent.click(screen.getByRole("button", { name: "View fullscreen" }))
    const modal = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-message-block-fullscreen="mermaid"]')
      expect(el).not.toBeNull()
      return el!
    })
    const canvas = modal.querySelector<HTMLElement>("[data-zoom-scale]")!
    fireEvent.keyDown(canvas, { key: "+" })
    expect(canvas).toHaveAttribute("data-zoom-scale", "1.25")
    fireEvent.keyDown(canvas, { key: "-" })
    expect(canvas).toHaveAttribute("data-zoom-scale", "1")
    fireEvent.keyDown(canvas, { key: "+" })
    fireEvent.keyDown(canvas, { key: "0" })
    expect(canvas).toHaveAttribute("data-zoom-scale", "1")

    // Escape closes fullscreen Dialog ONLY, leaving parent Sheet open
    fireEvent.keyDown(modal, { key: "Escape" })
    await waitFor(() => {
      expect(document.querySelector('[data-message-block-fullscreen="mermaid"]')).toBeNull()
    })
    expect(document.querySelector('[data-slot="sheet-content"]')).not.toBeNull()

    // Reopen and close via backdrop click
    fireEvent.click(screen.getByRole("button", { name: "View fullscreen" }))
    const modal2 = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-message-block-fullscreen="mermaid"]')
      expect(el).not.toBeNull()
      return el!
    })
    fireEvent.click(modal2.querySelector<HTMLElement>("[data-zoom-scale]")!)
    await waitFor(() => {
      expect(document.querySelector('[data-message-block-fullscreen="mermaid"]')).toBeNull()
    })

    // Side-pane callback renders MermaidPaneView and can expand to fullscreen
    fireEvent.click(screen.getByRole("button", { name: "Open in side panel" }))
    expect(openedPanes).toHaveLength(1)
    await waitFor(() => {
      expect(document.querySelector('[data-streamdown="mermaid-side-panel"]')).not.toBeNull()
    })
    fireEvent.click(screen.getByRole("button", { name: "Expand to full screen" }))
    await waitFor(() => {
      expect(document.querySelector('[data-message-block-fullscreen="mermaid"]')).not.toBeNull()
    })
    view.unmount()
  })

  it("emits plugin_unavailable telemetry when plugin is missing and not pending", () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent")
    function MissingPluginProbe() {
      const { error } = useMermaidDiagram(undefined, "graph TD; A-->B", false, {
        telemetrySurface: "doc",
        pluginPending: false,
      })
      return <div data-testid="missing-err">{error}</div>
    }
    const view = render(<MissingPluginProbe />)
    expect(view.getByTestId("missing-err").textContent).toBeTruthy()
    expect(trackSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "operation",
        name: "diagram.render",
        surface: "doc",
        target: "mermaid",
        outcome: "error",
        errorCode: "plugin_unavailable",
      }),
    )
    view.unmount()
  })
})
