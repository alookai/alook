import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DiagramPlugin } from "streamdown/core"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { clearMermaidSvgCache, useMermaidDiagram } from "./use-message-block-actions"

describe("useMermaidDiagram shared theme MutationObserver", () => {
  let observers: Array<{ cb: MutationCallback; disconnected: boolean }> = []

  beforeEach(() => {
    observers = []
    document.documentElement.classList.remove("dark")
    document.documentElement.removeAttribute("data-color-mode")
    document.documentElement.removeAttribute("data-theme")
    clearMermaidSvgCache()
    vi.stubGlobal(
      "MutationObserver",
      class {
        entry: { cb: MutationCallback; disconnected: boolean }
        constructor(cb: MutationCallback) {
          this.entry = { cb, disconnected: false }
          observers.push(this.entry)
        }
        observe() {}
        disconnect() {
          this.entry.disconnected = true
        }
        takeRecords() {
          return []
        }
      },
    )
  })

  afterEach(() => {
    clearMermaidSvgCache()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("shares a single documentElement MutationObserver across concurrent diagrams and disconnects on last unmount", async () => {
    const renderCalls: Array<{ chart: string; dark: boolean }> = []
    const plugin: DiagramPlugin = {
      name: "mermaid",
      type: "diagram",
      language: "mermaid",
      getMermaid: () => ({
        initialize: vi.fn(),
        render: vi.fn(async (_id: string, chart: string) => {
          const dark = document.documentElement.classList.contains("dark")
          renderCalls.push({ chart, dark })
          return { svg: `<svg data-dark="${dark}">${chart}</svg>` }
        }),
      }),
    }

    const h1 = renderHook(() => useMermaidDiagram(plugin, "graph TD; A-->B"))
    const h2 = renderHook(() => useMermaidDiagram(plugin, "graph TD; B-->C"))
    const h3 = renderHook(() => useMermaidDiagram(plugin, "graph TD; C-->D"))

    expect(observers).toHaveLength(1)
    expect(observers[0]!.disconnected).toBe(false)

    await waitFor(() => {
      expect(h1.result.current.svg).toContain('data-dark="false"')
      expect(h2.result.current.svg).toContain('data-dark="false"')
      expect(h3.result.current.svg).toContain('data-dark="false"')
    })
    const initialCalls = renderCalls.length

    // Unchanged theme signature mutation does not trigger re-render
    act(() => {
      observers[0]!.cb([], {} as MutationObserver)
    })
    expect(renderCalls.length).toBe(initialCalls)

    // Toggling dark notifies all 3 mounted diagrams via the single shared observer
    document.documentElement.classList.add("dark")
    act(() => {
      observers[0]!.cb([], {} as MutationObserver)
    })
    await waitFor(() => {
      expect(h1.result.current.svg).toContain('data-dark="true"')
      expect(h2.result.current.svg).toContain('data-dark="true"')
      expect(h3.result.current.svg).toContain('data-dark="true"')
    })

    h1.unmount()
    h2.unmount()
    expect(observers[0]!.disconnected).toBe(false)

    h3.unmount()
    expect(observers[0]!.disconnected).toBe(true)
  })

  it("reconciles theme changes cleanly and stays safe when MutationObserver is unavailable", async () => {
    vi.stubGlobal("MutationObserver", undefined)
    const plugin: DiagramPlugin = {
      name: "mermaid",
      type: "diagram",
      language: "mermaid",
      getMermaid: () => ({
        initialize: vi.fn(),
        render: vi.fn(async (_id: string, chart: string) => ({
          svg: `<svg data-dark="${document.documentElement.classList.contains("dark")}">${chart}</svg>`,
        })),
      }),
    }
    const hook = renderHook(() => useMermaidDiagram(plugin, "graph TD; X-->Y"))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(hook.result.current.svg).toContain('data-dark="false"')
    hook.unmount()
  })
})
