import staticContractInput0 from "./thread-split-view.module.css?raw"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createElement, createRef } from "react"
import { renderToString } from "react-dom/server"
import { Group, Panel, Separator, type GroupImperativeHandle } from "react-resizable-panels"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { ThreadSplitView } from "./thread-split-view"
import styles from "./thread-split-view.module.css"
import { ChannelHeader, ChannelHeaderSkeleton } from "./channel-header"
import { ThreadPanelActions } from "./thread-panel-actions"

const storageKey = "react-resizable-panels:community-thread-split-layout"
const saved = { parent: 57.538, thread: 42.462 }

function panelFlexShare(container: HTMLElement, panelId: string): number {
  const panels = Array.from(container.querySelectorAll<HTMLElement>("[data-panel]"))
  const target = container.querySelector<HTMLElement>(`#${panelId}`)
  const grow = Number(target?.style.flexGrow)
  const total = panels.reduce((sum, node) => sum + Number(node.style.flexGrow), 0)
  return Number.isFinite(grow) && grow > 0 && Number.isFinite(total) && total >= 1
    ? (grow / total) * 100
    : Number.NaN
}

function nativeGeometry(initialWidth: number) {
  let width = initialWidth
  const observers = new Set<{ notify: () => void }>()
  const elementWidth = (element: HTMLElement): number => {
    if (width === 0) return 0
    if (element.hasAttribute("data-separator")) return 1
    if (element.hasAttribute("data-panel")) {
      const siblings = Array.from(element.parentElement?.children ?? [])
        .filter(node => node.hasAttribute("data-panel")) as HTMLElement[]
      const weight = (node: HTMLElement) => parseFloat(node.style.flexGrow || node.style.flexBasis) || 0
      const total = siblings.reduce((sum, node) => sum + weight(node), 0)
      return Math.round((width - 1) * weight(element) / (total || 100))
    }
    return width
  }
  const elementLeft = (element: HTMLElement) => {
    const siblings = Array.from(element.parentElement?.children ?? []) as HTMLElement[]
    return element.parentElement?.hasAttribute("data-group")
      ? siblings.slice(0, siblings.indexOf(element)).reduce((left, node) => left + elementWidth(node), 0)
      : 0
  }
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(elementLeft(this), 0, elementWidth(this), 800)
  })
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) { return elementLeft(this) })
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) { return elementWidth(this) })
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return elementWidth(this) })
  vi.stubGlobal("ResizeObserver", class {
    targets = new Set<Element>()
    constructor(private callback: ResizeObserverCallback) { observers.add(this) }
    notify = () => {
      const entries = [...this.targets].filter(target => target.isConnected).map(target => ({
        target,
        contentRect: target.getBoundingClientRect(),
        borderBoxSize: [{ inlineSize: elementWidth(target as HTMLElement), blockSize: 800 }],
        contentBoxSize: [{ inlineSize: elementWidth(target as HTMLElement), blockSize: 800 }],
        devicePixelContentBoxSize: [{ inlineSize: elementWidth(target as HTMLElement), blockSize: 800 }],
      }))
      if (entries.length) this.callback(entries as ResizeObserverEntry[], this as unknown as ResizeObserver)
    }
    observe(target: Element) { this.targets.add(target); queueMicrotask(this.notify) }
    disconnect() { this.targets.clear(); observers.delete(this) }
    unobserve(target: Element) { this.targets.delete(target) }
  })
  return async (nextWidth: number) => {
    width = nextWidth
    await act(async () => { for (const observer of [...observers]) observer.notify() })
  }
}

describe("ThreadSplitView actual native persistence", () => {
  it.each(["full", "pending", "split"] as const)("keeps unresolved native content behind resolution before %s admission", async mode => {
    nativeGeometry(905)
    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} })
    const write = vi.spyOn(Storage.prototype, "setItem")
    const thread = createElement("input", { defaultValue: "Keep target draft" })
    const parent = createElement("span", null, "Parent")
    const view = render(createElement(ThreadSplitView, { split: false, conversationSubtype: "unknown", resolvingParent: true, parent, thread }))
    try {
      const group = view.container.querySelector("[data-group]")!
      const panel = view.container.querySelector("#thread")!
      const input = panel.querySelector("input")!
      expect(group).toHaveAttribute("aria-hidden", "true")
      expect(group).toHaveAttribute("inert")
      expect(group).toHaveClass("invisible")
      expect(view.getByLabelText("Resolving conversation")).toBeVisible()
      view.rerender(createElement(ThreadSplitView, { split: mode === "split", layoutPending: mode === "pending", conversationSubtype: "thread", parent, thread }))
      expect(view.container.querySelector("[data-group]")).toBe(group)
      expect(view.container.querySelector("#thread")).toBe(panel)
      expect(panel.querySelector("input")).toBe(input)
      expect(input.value).toBe("Keep target draft")
      expect(group).not.toHaveAttribute("aria-hidden")
      expect(group).not.toHaveAttribute("inert")
      expect(group).not.toHaveClass("invisible")
      expect(view.queryByLabelText("Resolving conversation")).toBeNull()
      await act(async () => { await Promise.resolve() })
      expect(write).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })

  it("applies pending stylesheet geometry to the native group flex items", () => {
    const browser = window
    let html: string
    try {
      vi.stubGlobal("window", undefined)
      html = renderToString(createElement(ThreadSplitView, {
        split: false, layoutPending: true,
        parent: createElement(ChannelHeader, { channel: "Parent", rightPanel: null, onToggle: () => {} }),
        thread: createElement(ChannelHeader, {
          channel: "Thread", kind: "thread", rightPanel: null, onToggle: () => {},
          mobileBack: () => {}, mobileBackDisplay: "always", onRename: () => {},
          endActions: createElement(ThreadPanelActions, { onFullscreen: () => {}, onClose: () => {} }),
        }),
      }))
    } finally { vi.stubGlobal("window", browser) }
    const ssr = document.createElement("div")
    ssr.innerHTML = html
    const css = staticContractInput0
    const selectors = [...css.matchAll(/(\.layout\[data-layout-pending\][^{}]+)\{/g)]
      .map(match => match[1].trim().replace(/\.([\w-]+)/g, (_, name: string) => `.${styles[name]}`))
    expect(selectors.length).toBeGreaterThan(0)
    for (const selector of selectors) {
      const items = ssr.querySelectorAll(selector)
      expect(items.length, selector).toBeGreaterThan(0)
      for (const item of items) {
        if (item.matches("[data-panel], [data-separator]")) {
          expect(item.parentElement, selector).toHaveAttribute("data-group")
        } else {
          expect(item.matches("[data-channel-header-full], [data-thread-panel-actions], [data-channel-header-icon]"), selector).toBe(true)
          expect(item.closest("[data-panel]"), selector).toHaveAttribute("id", "thread")
        }
      }
    }
  })

  it.each([false, true].flatMap(loading => [false, true].map(split => ({ loading, split }))))(
    "keeps native header slots through hydration and measurement with loading=$loading split=$split",
    async ({ loading, split }) => {
      nativeGeometry(905)
      const onFullscreen = vi.fn()
      const onClose = vi.fn()
      const onBack = vi.fn()
      const node = (mode: "pending" | "split" | "full") => createElement(ThreadSplitView, {
        split: mode === "split", layoutPending: mode === "pending",
        parent: createElement(ChannelHeader, { channel: "Parent", rightPanel: null, onToggle: () => {} }),
        thread: createElement("div", null,
          loading ? <ChannelHeaderSkeleton
            kind="thread" compactActions={mode === "split"} layoutPending={mode === "pending"}
          /> : createElement(ChannelHeader, {
            channel: "Thread", kind: "thread", rightPanel: null, onToggle: () => {},
            mobileBack: mode === "split" ? undefined : onBack, mobileBackDisplay: "always",
            compactActions: mode === "split",
            endActions: mode === "full" ? undefined : createElement(ThreadPanelActions, { onFullscreen, onClose }),
          }),
          createElement("input", { defaultValue: "Keep draft" })),
      })
      const browser = window
      let html: string
      try {
        vi.stubGlobal("window", undefined)
        html = renderToString(node("pending"))
      } finally { vi.stubGlobal("window", browser) }
      const container = document.createElement("div")
      container.innerHTML = html
      document.body.appendChild(container)
      const thread = container.querySelector("#thread")!
      const header = thread.querySelector("header")!
      const identity = header.querySelector("[data-slot=message-header-identity]")!
      const actions = header.querySelector("[data-slot=message-header-actions]")!
      const compact = actions.querySelector("[data-thread-panel-actions]")!
      const parentHeader = container.querySelector("#parent header")!
      const input = thread.querySelector("input")!
      expect(thread.querySelectorAll("header")).toHaveLength(1)
      expect(header.querySelector("[data-channel-header-full]")).not.toBeNull()
      expect(actions.querySelector("[data-channel-header-full]")).not.toBeNull()
      expect(compact).not.toBeNull()
      if (loading) expect(thread.querySelectorAll("button")).toHaveLength(0)
      const error = vi.spyOn(console, "error").mockImplementation(() => {})
      const view = render(node("pending"), { container, hydrate: true })
      try {
        view.rerender(node(split ? "split" : "full"))
        expect(thread.querySelector("header")).toBe(header)
        expect(header.querySelector("[data-slot=message-header-identity]")).toBe(identity)
        expect(header.querySelector("[data-slot=message-header-actions]")).toBe(actions)
        expect(container.querySelector("#parent header")).toBe(split ? parentHeader : null)
        expect(thread.querySelector("input")).toBe(input)
        expect(input.value).toBe("Keep draft")
        if (split) {
          expect(actions.querySelector("[data-thread-panel-actions]")).toBe(compact)
          if (!loading) {
            fireEvent.click(thread.querySelector("[aria-label='Open thread full screen']")!)
            fireEvent.click(thread.querySelector("[aria-label='Close thread']")!)
            expect(onFullscreen).toHaveBeenCalledOnce()
            expect(onClose).toHaveBeenCalledOnce()
          }
        } else {
          expect(actions.querySelector("[data-thread-panel-actions]")).toBeNull()
          if (!loading) {
            fireEvent.click(thread.querySelector("[aria-label=Back]")!)
            expect(onBack).toHaveBeenCalledOnce()
          }
        }
        expect(error.mock.calls.filter(call => call.some(value => /hydrat/i.test(String(value))))).toEqual([])
      } finally {
        view.unmount()
        container.remove()
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
      }
    },
  )

  it.each([false, true].flatMap(hydrate => (["split", "full", "pending"] as const).flatMap(startMode => [false, true]
    .map(startZero => ({ hydrate, startMode, startZero })))))(
    "restores with hydration=$hydrate mode=$startMode zero=$startZero",
    async ({ hydrate, startMode, startZero }) => {
      localStorage.setItem(storageKey, JSON.stringify(saved))
      const read = vi.spyOn(Storage.prototype, "getItem")
      const write = vi.spyOn(Storage.prototype, "setItem")
      const error = vi.spyOn(console, "error").mockImplementation(() => {})
      const resize = nativeGeometry(startZero ? 0 : 1225)
      const parent = createElement("span", null, "Parent")
      const thread = createElement("input", { defaultValue: "unsent child" })
      const node = createElement(ThreadSplitView, {
        split: startMode === "split", layoutPending: startMode === "pending",
        conversationSubtype: startMode === "full" ? "unknown" : "thread", parent, thread,
      })
      const browser = window
      let html = ""
      if (hydrate) {
        try {
          vi.stubGlobal("window", undefined)
          html = renderToString(node)
        } finally { vi.stubGlobal("window", browser) }
        expect(html).toContain("flex-basis:44%")
        if (startMode === "pending") {
          const ssr = document.createElement("div")
          ssr.innerHTML = html
          expect(ssr.querySelector("main")).toHaveAttribute("data-layout-pending", "true")
          expect(ssr.querySelectorAll("[data-panel]")).toHaveLength(2)
          expect(ssr.querySelector("[data-separator]")).toHaveAttribute("aria-disabled", "true")
          expect(ssr.querySelector("[data-separator]")).not.toHaveAttribute("tabindex")
          expect(ssr.querySelector("#parent")?.textContent).toBe("Parent")
        }
      }
      const container = document.createElement("div")
      container.innerHTML = html
      document.body.appendChild(container)
      const view = render(node, { container, hydrate })
      try {
        const group = container.querySelector("[data-group]")
        const input = container.querySelector("input")
        if (startMode !== "split") {
          view.rerender(createElement(ThreadSplitView, { split: true, conversationSubtype: "thread", parent, thread }))
          expect(container.querySelector("[data-group]")).toBe(group)
          expect(container.querySelector("input")).toBe(input)
          expect(input?.value).toBe("unsent child")
        }
        if (startZero) {
          await act(async () => { await Promise.resolve() })
          await resize(1225)
          expect(container.querySelector("[data-group]")).toBe(group)
          expect(container.querySelector("input")).toBe(input)
        }
        await waitFor(() => expect(read).toHaveBeenCalledWith(storageKey))
        const panel = container.querySelector("#thread") as HTMLElement
        await waitFor(() => expect(panelFlexShare(container, "thread")).toBeCloseTo(saved.thread, 2))
        expect(panel.style.flexBasis).toBe("0px")
        expect(error.mock.calls.filter(call => call.some(value => /hydrat/i.test(String(value))))).toEqual([])
        expect(localStorage.getItem(storageKey)).toBe(JSON.stringify(saved))
        expect(write).not.toHaveBeenCalled()
      } finally {
        view.unmount()
        container.remove()
        localStorage.removeItem(storageKey)
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
      }
    },
  )

  it("defers native application until its geometry callback reports a usable layout", async () => {
    const resize = nativeGeometry(0)
    const groupRef = createRef<GroupImperativeHandle>()
    const changed = vi.fn()
    const view = render(createElement(Group, { id: "zero-native-public", groupRef, onLayoutChanged: changed },
      createElement(Panel, { id: "parent", defaultSize: "56%", minSize: 320 }, "Parent"),
      createElement(Separator),
      createElement(Panel, { id: "thread", defaultSize: "44%", minSize: 360, maxSize: 800 }, "Child")))
    try {
      await act(async () => { await Promise.resolve() })
      expect(groupRef.current?.getLayout()).toEqual({})
      expect(changed).not.toHaveBeenCalled()
      let ignored: unknown
      act(() => { ignored = groupRef.current?.setLayout(saved) })
      expect(ignored).not.toEqual(saved)
      expect(groupRef.current?.getLayout()).toEqual({})
      await resize(1225)
      expect(changed).toHaveBeenCalled()
      expect(groupRef.current?.getLayout()).toEqual({ parent: 56, thread: 44 })
      act(() => { groupRef.current?.setLayout(saved) })
      expect(groupRef.current?.getLayout()).toEqual(saved)
      const panel = view.container.querySelector("#thread") as HTMLElement
      expect(panelFlexShare(view.container, "thread")).toBeCloseTo(saved.thread, 2)
      expect(panel.style.flexBasis).toBe("0px")
    } finally {
      view.unmount()
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })

  it("saves a subsequent native keyboard resize after applying the stored layout", async () => {
    nativeGeometry(1225)
    localStorage.setItem(storageKey, JSON.stringify(saved))
    const view = render(createElement(ThreadSplitView, { split: true, parent: "Parent", thread: "Child" }))
    try {
      await waitFor(() => expect(panelFlexShare(view.container, "thread")).toBeCloseTo(saved.thread, 2))
      expect(localStorage.getItem(storageKey)).toBe(JSON.stringify(saved))
      const separator = view.container.querySelector("[data-separator]") as HTMLElement
      act(() => { separator.focus() })
      fireEvent.keyDown(separator, { key: "ArrowLeft" })
      await waitFor(() => expect(localStorage.getItem(storageKey)).not.toBe(JSON.stringify(saved)))
      const stored = JSON.parse(localStorage.getItem(storageKey)!) as typeof saved
      expect(stored.thread).toBeCloseTo(panelFlexShare(view.container, "thread"), 2)
      expect(stored.parent + stored.thread).toBeCloseTo(100, 2)
    } finally {
      view.unmount()
      localStorage.removeItem(storageKey)
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })

  it("overrides panel inner overflow:auto to hidden and decouples steady-state messages from inline-size containment", () => {
    nativeGeometry(1225)
    const css = staticContractInput0
    expect(css).not.toMatch(/\.layout\s*\{[^}]*container\s*:/s)
    expect(css).toMatch(/\.pendingLayout\s*\{[^}]*container:\s*thread-split\s*\/\s*inline-size/s)
    expect(css).toMatch(/\.modeProbe\s*\{[^}]*container:\s*thread-split-probe\s*\/\s*inline-size/s)
    expect(css).toMatch(/@container\s+thread-split-probe\s*\(min-width:\s*880px\)\s*\{[^}]*\.modeMarker\s*\{[^}]*--thread-split-mode:\s*split/s)

    const markerNodes: Array<HTMLElement | null> = []
    const modeMarkerRef = (node: HTMLElement | null) => { markerNodes.push(node) }
    const renderMode = (mode: "pending" | "split" | "full") => createElement(ThreadSplitView, {
      split: mode === "split",
      layoutPending: mode === "pending",
      modeMarkerRef,
      parent: createElement("div", { "data-testid": "parent-body" }, "Parent"),
      thread: createElement("div", { "data-testid": "thread-body" }, "Thread"),
    })

    const browser = window
    let ssrHtml: string
    try {
      vi.stubGlobal("window", undefined)
      ssrHtml = renderToString(renderMode("pending"))
    } finally { vi.stubGlobal("window", browser) }
    const ssr = document.createElement("div")
    ssr.innerHTML = ssrHtml
    for (const id of ["parent", "thread"] as const) {
      const inner = ssr.querySelector(`#${id}`)?.firstElementChild as HTMLElement | null
      expect(inner?.style.overflow).toBe("hidden")
    }
    expect(ssr.querySelector("main")).toHaveClass(styles.pendingLayout)

    const view = render(renderMode("pending"))
    try {
      const main = view.container.querySelector("main")!
      const group = view.container.querySelector("[data-group]")!
      const probe = view.container.querySelector("[data-thread-split-probe]") as HTMLElement
      const marker = markerNodes.at(-1)!
      expect(probe).toBeInstanceOf(HTMLElement)
      expect(probe).toHaveClass(styles.modeProbe)
      expect(probe.parentElement).toBe(main)
      expect(probe.contains(group)).toBe(false)
      expect(marker.parentElement).toBe(probe)
      expect(marker).toHaveClass(styles.modeMarker)
      expect(main).toHaveClass(styles.pendingLayout)

      for (const mode of ["split", "full", "split"] as const) {
        view.rerender(renderMode(mode))
        expect(view.container.querySelector("main")).toBe(main)
        expect(main).not.toHaveClass(styles.pendingLayout)
        expect(main).not.toHaveAttribute("data-layout-pending")
        expect(view.container.querySelector("[data-thread-split-probe]")).toBe(probe)
        expect(marker.parentElement).toBe(probe)
        for (const id of ["parent", "thread"] as const) {
          const panel = view.container.querySelector(`#${id}`) as HTMLElement
          const inner = panel.firstElementChild as HTMLElement
          expect(inner.style.overflow).toBe("hidden")
        }
      }
    } finally {
      view.unmount()
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })

  it("preserves primary parent DOM, scrollTop, and user-resized split layout across desktop open/close", async () => {
    nativeGeometry(1225)
    localStorage.removeItem(storageKey)
    const parent = createElement(
      "div",
      { "data-testid": "retained-parent-scroll" },
      createElement("input", { "data-testid": "retained-parent-draft", defaultValue: "" }),
    )
    const view = render(createElement(ThreadSplitView, {
      split: false,
      conversationSubtype: "text",
      parent,
      thread: null,
    }))
    try {
      const group = view.container.querySelector("[data-group]") as HTMLElement
      const scroll = view.getByTestId("retained-parent-scroll") as HTMLElement
      const draft = view.getByTestId("retained-parent-draft") as HTMLInputElement
      const hiddenSeparator = view.container.querySelector("[data-separator]") as HTMLElement
      expect(hiddenSeparator).toHaveAttribute("hidden")
      expect(hiddenSeparator).toHaveAttribute("aria-hidden", "true")
      expect(view.queryByTestId("community-thread-split-parent")).toBeNull()

      scroll.scrollTop = 96
      draft.value = "Keep draft across toggle"

      view.rerender(createElement(ThreadSplitView, {
        split: true,
        conversationSubtype: "thread",
        parent,
        thread: createElement("span", null, "Thread A"),
      }))
      expect(view.container.querySelector("[data-group]")).toBe(group)
      expect(view.getByTestId("retained-parent-scroll")).toBe(scroll)
      expect(view.getByTestId("retained-parent-draft")).toBe(draft)
      expect(scroll.scrollTop).toBe(96)
      expect(draft.value).toBe("Keep draft across toggle")
      expect(view.getByTestId("community-thread-split-parent")).toBeInTheDocument()

      const separator = view.container.querySelector("[data-separator]") as HTMLElement
      expect(separator).toBe(hiddenSeparator)
      expect(separator).not.toHaveAttribute("hidden")

      // Perform two consecutive resizes to prove the second drag is never clobbered by the first.
      act(() => { separator.focus() })
      fireEvent.keyDown(separator, { key: "ArrowLeft" })
      await waitFor(() => expect(localStorage.getItem(storageKey)).not.toBeNull())
      const afterFirstResize = panelFlexShare(view.container, "thread")
      fireEvent.keyDown(separator, { key: "ArrowLeft" })
      await waitFor(() => expect(panelFlexShare(view.container, "thread")).toBeGreaterThan(afterFirstResize))
      const afterSecondResize = panelFlexShare(view.container, "thread")

      // Close back to primary desktop channel: parent stays mounted without losing DOM or draft.
      view.rerender(createElement(ThreadSplitView, {
        split: false,
        conversationSubtype: "text",
        parent,
        thread: null,
      }))
      expect(view.container.querySelector("[data-group]")).toBe(group)
      expect(view.getByTestId("retained-parent-scroll")).toBe(scroll)
      expect(view.getByTestId("retained-parent-draft")).toBe(draft)
      expect(scroll.scrollTop).toBe(96)
      expect(draft.value).toBe("Keep draft across toggle")
      expect(view.queryByTestId("community-thread-split-parent")).toBeNull()
      expect(separator).toHaveAttribute("hidden")

      // Reopen split: parent stays mounted and user-resized thread share is preserved.
      view.rerender(createElement(ThreadSplitView, {
        split: true,
        conversationSubtype: "thread",
        parent,
        thread: createElement("span", null, "Thread B"),
      }))
      expect(view.container.querySelector("[data-group]")).toBe(group)
      expect(view.getByTestId("retained-parent-scroll")).toBe(scroll)
      expect(view.getByTestId("retained-parent-draft")).toBe(draft)
      expect(scroll.scrollTop).toBe(96)
      expect(draft.value).toBe("Keep draft across toggle")
      expect(panelFlexShare(view.container, "thread")).toBeCloseTo(afterSecondResize, 2)
    } finally {
      view.unmount()
      localStorage.removeItem(storageKey)
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    }
  })
})
