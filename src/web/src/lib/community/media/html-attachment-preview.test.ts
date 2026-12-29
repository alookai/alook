import { createRequire } from "node:module"
import { describe, expect, it, vi } from "vitest"

type JsdomWindow = Window & typeof globalThis
interface JsdomOptions {
  url?: string
  runScripts?: "dangerously" | "outside-only"
  pretendToBeVisual?: boolean
  beforeParse?: (window: JsdomWindow) => void
}
interface JsdomInstance {
  window: JsdomWindow
}
interface JsdomConstructor {
  new (html?: string, options?: JsdomOptions): JsdomInstance
}
const { JSDOM } = createRequire(import.meta.url)("jsdom") as { JSDOM: JsdomConstructor }
import {
  buildHtmlPreviewCsp,
  buildHtmlPreviewSandboxShell,
  computeHtmlPreviewSandboxVersion,
  HTML_PREVIEW_CSP,
  HtmlPreviewValidationError,
  isBlockedHtmlPreviewFetchMetadata,
  prepareHtmlPreview,
  readHtmlPreview,
  serveHtmlPreviewSandboxShell,
  serveSandboxedHtmlPreview,
} from "@alook/shared/html-attachment-preview"
import { HTML_PREVIEW_SANDBOX_VERSION } from "@alook/shared/html-preview-rules"
import {
  buildHtmlPreviewSandboxUrl,
  canFallbackToWorkerHtmlPreview,
  clearHtmlPreviewSandboxUnavailable,
  fetchHtmlPreviewSource,
  HTML_PREVIEW_SANDBOX_COOLDOWN_MS,
  isHtmlPreviewSandboxUnavailable,
  markHtmlPreviewSandboxUnavailable,
  MAX_HTML_PREVIEW_BYTES,
  MAX_HTML_SOURCE_PREVIEW_BYTES,
  readHtmlSourcePreview,
  resolveHtmlPreviewSandboxOrigin,
  truncateHtmlSourcePreview,
  verifyHtmlPreviewUrl,
} from "./html-preview-policy"
import { MAX_SELECTION_QUOTE_CHARS } from "../messages/message-selection-quote"

const stream = (text: string) => new Response(text).body!
describe("HTML preview response preparation", () => {
  it("reads UTF-8 split across byte chunks", async () => {
    const bytes = new TextEncoder().encode("<p>€€</p>")
    const body = new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); controller.close() } })
    expect(await readHtmlPreview(body)).toBe("<p>€€</p>")
  })
  it.each(["", " \n", "a\0b"])("rejects empty or binary input", async (text) => {
    await expect(readHtmlPreview(stream(text))).rejects.toBeInstanceOf(HtmlPreviewValidationError)
  })
  it("rejects invalid UTF-8 and overflow based on real bytes", async () => {
    await expect(readHtmlPreview(new Response(new Uint8Array([255])).body!)).rejects.toThrow("UTF-8")
    const cancel = vi.fn()
    const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(MAX_HTML_PREVIEW_BYTES + 1)) }, cancel })
    await expect(readHtmlPreview(body)).rejects.toThrow("limit")
    expect(cancel).toHaveBeenCalledOnce()
  })
  it("cancels a pending read when its request aborts", async () => {
    const abort = new AbortController(), cancel = vi.fn()
    const result = readHtmlPreview(new ReadableStream({ cancel }), abort.signal)
    abort.abort()
    await expect(result).rejects.toMatchObject({ name: "AbortError" })
    expect(cancel).toHaveBeenCalledOnce()
  })
  it.each(['<style>body{height:100vh}</style>', '<p style="min-height:50dvh">x</p>', "<div style='height:80svh'>x</div>"])("rejects CSS viewport feedback loops", (html) => {
    expect(() => prepareHtmlPreview(html)).toThrow(HtmlPreviewValidationError)
  })
  it("does not reject ordinary text, comments or base64 containing vh", () => {
    expect(() => prepareHtmlPreview('<p>100vh</p><!-- style="height:100vh" --><img src="data:image/png;base64,100vhAA">')).not.toThrow()
  })
  it("runs the bootstrap before original scripts for documents and fragments", () => {
    for (const html of ['<!doctype html><html><head><script>original()</script></head><body>x</body></html>', '<script>original()</script><p>x</p>', '<!-- <head> --><p>x</p>']) {
      const result = prepareHtmlPreview(html)
      expect(result).toContain(html.replace(/^<!doctype html>/i, ""))
      expect(result.indexOf("alook-html-ready")).toBeLessThan(result.indexOf("original()") === -1 ? result.length : result.indexOf("original()"))
    }
    expect(HTML_PREVIEW_CSP).toContain("sandbox allow-scripts;")
    expect(HTML_PREVIEW_CSP).not.toContain("allow-forms")
    expect(HTML_PREVIEW_CSP).not.toContain("allow-same-origin")
    expect(HTML_PREVIEW_CSP).not.toContain("allow-popups")
    expect(HTML_PREVIEW_CSP).not.toContain("allow-downloads")
    expect(HTML_PREVIEW_CSP).not.toContain("https:")
    expect(HTML_PREVIEW_CSP).toContain("script-src 'unsafe-inline' 'unsafe-eval'")
    expect(HTML_PREVIEW_CSP).toContain("style-src 'unsafe-inline'")
    expect(HTML_PREVIEW_CSP).toContain("img-src data: blob:")
    expect(HTML_PREVIEW_CSP).toContain("font-src data:")
    expect(HTML_PREVIEW_CSP).toContain("media-src data: blob:")
    expect(HTML_PREVIEW_CSP).toContain("connect-src 'none'")
    expect(HTML_PREVIEW_CSP).toContain("form-action 'none'")
    expect(HTML_PREVIEW_CSP).toContain("frame-src 'none'")
    expect(HTML_PREVIEW_CSP).toContain("worker-src 'none'")
    expect(HTML_PREVIEW_CSP).toContain("child-src 'none'")
    expect(HTML_PREVIEW_CSP).toContain("base-uri 'none'")
  })
})


describe("generated HTML bootstrap", () => {
  it.each(["light dark", "only light"])("preserves the author's %s scheme and internal colors while overriding document backgrounds", async (scheme) => {
    const dom = new JSDOM(prepareHtmlPreview(`<!doctype html><html style="background:#102030!important"><head><style data-authored>:root{color-scheme:${scheme};background:#ff0000!important}html,body{background:linear-gradient(red,blue)!important}#authored{background:#73a3b2;color:#112233}</style></head><body style="background:#203040!important"><section id="authored">Original colors</section><input id="state" value="original"></body></html>`), {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: vi.fn() } })
        window.requestAnimationFrame = vi.fn(() => 0)
      },
    })
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      const { document } = dom.window
      const input = document.querySelector<HTMLInputElement>("#state")!
      input.value = "retained edit"
      for (const dark of [false, true, false]) {
        dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window.parent, data: { type: "alook-html-theme", dark, variables: { "--background": dark ? "#121314" : "#ffffff", "--foreground": dark ? "#eeeeee" : "#111111" } } }))
        document.head.appendChild(document.querySelector("style[data-authored]")!)
        expect(dom.window.getComputedStyle(document.documentElement).colorScheme).toBe(scheme)
        for (const element of [document.documentElement, document.body]) expect(dom.window.getComputedStyle(element).backgroundColor).toBe("rgba(0, 0, 0, 0)")
        const authored = dom.window.getComputedStyle(document.querySelector("#authored")!)
        expect(authored.backgroundColor).toBe("rgb(115, 163, 178)")
        expect(authored.color).toBe("rgb(17, 34, 51)")
        expect(document.querySelector("#state")).toBe(input)
        expect(input.value).toBe("retained edit")
      }
    } finally { dom.window.close() }
  })

  it("keeps root/body backgrounds transparent after style writes and body replacement with one observer", async () => {
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0, observerCount = 0, mutationCalls = 0
    const dom = new JSDOM(prepareHtmlPreview('<html style="background:red!important;padding:17px;color:#123456"><body style="background:blue!important;margin:12px;padding:7px"><section id="card" style="background:#73a3b2">Card</section><input id="state" value="original"></body></html>'), {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: vi.fn() } })
        window.requestAnimationFrame = callback => { frames.set(++frameId, callback); return frameId }
        const NativeObserver = window.MutationObserver
        window.MutationObserver = class extends NativeObserver {
          constructor(callback: MutationCallback) {
            super((records, observer) => { mutationCalls += 1; callback(records, observer) })
            observerCount += 1
          }
        }
      },
    })
    try {
      await new Promise<void>(resolve => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      const { document } = dom.window
      const input = document.querySelector<HTMLInputElement>("#state")!
      input.value = "retained edit"
      async function settle() {
        for (let cycle = 0; cycle < 5; cycle += 1) {
          await Promise.resolve()
          for (const [id, callback] of [...frames]) { frames.delete(id); callback(0) }
        }
        await Promise.resolve()
        expect(frames.size).toBe(0)
      }
      function canvas() {
        for (const element of [document.documentElement, document.body]) {
          expect(element.style.getPropertyValue("background")).toBe("transparent")
          expect(element.style.getPropertyPriority("background")).toBe("important")
          expect(dom.window.getComputedStyle(element).backgroundColor).toBe("rgba(0, 0, 0, 0)")
        }
        expect(document.documentElement.style.padding).toBe("17px")
        expect(dom.window.getComputedStyle(document.documentElement).color).toBe("rgb(18, 52, 86)")
        expect(document.body.style.margin).toBe("12px")
        expect(document.body.style.padding).toBe("7px")
        expect(dom.window.getComputedStyle(document.querySelector("#card")!).backgroundColor).toBe("rgb(115, 163, 178)")
        expect(document.querySelector("#state")).toBe(input)
        expect(input.value).toBe("retained edit")
      }
      await settle()
      canvas()
      expect(observerCount).toBe(1)
      document.documentElement.style.setProperty("background", "linear-gradient(red,blue)", "important")
      document.body.style.cssText = "background:yellow!important;margin:12px;padding:7px"
      await settle()
      canvas()
      const replacement = document.createElement("body")
      replacement.style.cssText = "background:purple!important;margin:12px;padding:7px"
      while (document.body.firstChild) replacement.appendChild(document.body.firstChild)
      document.body.replaceWith(replacement)
      await settle()
      canvas()
      const calls = mutationCalls
      for (const dark of [true, false, true]) {
        dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window.parent,
          data: { type: "alook-html-theme", dark, variables: { "--background": dark ? "#121314" : "#ffffff" } } }))
      }
      await settle()
      canvas()
      expect(observerCount).toBe(1)
      expect(mutationCalls - calls).toBeLessThanOrEqual(2)
    } finally { frames.clear(); dom.window.close() }
  })

  it("requests the host theme, reports readiness and rejects a different sender", async () => {
    const post = vi.fn()
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    const dom = new JSDOM(prepareHtmlPreview('<html><head><title>Fixture</title></head><body><button>Works</button><script>document.body.dataset.original="executed"</script></body></html>'), {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: post } })
        window.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId }
        window.cancelAnimationFrame = (id) => { frames.delete(id) }
      },
    })
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      expect(dom.window.document.title).toBe("Fixture")
      expect(dom.window.document.body.dataset.original).toBe("executed")
      expect(post).toHaveBeenCalledWith({ type: "alook-html-theme-request" }, "*")
      expect(post).toHaveBeenCalledWith({ type: "alook-html-ready" }, "*")
      const data = { type: "alook-html-theme", dark: true, variables: { "--background": "#123456", "--foreground": "#abcdef", "--bad": "red;}<script>" } }
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window, data }))
      expect(dom.window.document.documentElement.classList.contains("dark")).toBe(false)
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window.parent, data }))
      expect(dom.window.document.documentElement.classList.contains("dark")).toBe(true)
      expect(dom.window.document.getElementById("alook-preview-theme")!.textContent).toContain("--background:#123456")
      expect(dom.window.document.getElementById("alook-preview-theme")!.textContent).not.toContain("--bad")
      const fontCss = "@font-face{font-family:'PreviewSans';src:url(data:font/woff2;base64,AA)}"
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window.parent, data: { ...data, fontSheet: fontCss } }))
      expect(dom.window.document.getElementById("alook-preview-fonts")!.textContent).toBe(fontCss)
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window.parent, data: { type: "alook-html-theme", dark: false, variables: { "--background": "#ffffff" } } }))
      expect(dom.window.document.getElementById("alook-preview-fonts")!.textContent).toBe(fontCss)
      expect(dom.window.document.getElementById("alook-preview-theme")!.textContent).toContain("--background:#ffffff")
      for (const [id, callback] of frames) { frames.delete(id); callback(0) }
      expect(post).toHaveBeenCalledWith({ type: "alook-html-height", height: 80 }, "*")
      expect(post).toHaveBeenCalledWith({ type: "alook-html-scroll", scrollTop: 0, scrollHeight: 0, clientHeight: 768 }, "*")
    } finally { frames.clear(); dom.window.close() }
  })

  it("hides native iframe scrollbars, enables overscroll chaining, and accepts scroll-to only from parent", async () => {
    const post = vi.fn()
    const scrollTo = vi.fn()
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    const prepared = prepareHtmlPreview("<!doctype html><html><body><p>Tall content</p></body></html>")
    expect(prepared).toContain("overscroll-behavior:auto")
    expect(prepared).toContain("scrollbar-width:none")
    expect(prepared).toContain("-ms-overflow-style:none")
    expect(prepared).toContain("::-webkit-scrollbar{display:none;width:0;height:0}")

    const dom = new JSDOM(prepared, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: post } })
        window.scrollTo = scrollTo
        window.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId }
        window.cancelAnimationFrame = (id) => { frames.delete(id) }
      },
    })
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      const root = dom.window.document.documentElement
      Object.defineProperty(root, "scrollHeight", { configurable: true, value: 1200 })
      Object.defineProperty(root, "clientHeight", { configurable: true, value: 400 })
      for (const [id, callback] of [...frames]) { frames.delete(id); callback(0) }
      expect(post).toHaveBeenCalledWith({ type: "alook-html-scroll", scrollTop: 0, scrollHeight: 1200, clientHeight: 400 }, "*")

      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window, data: { type: "alook-html-scroll-to", top: 250 } }))
      expect(scrollTo).not.toHaveBeenCalled()

      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window.parent, data: { type: "alook-html-scroll-to", top: 250 } }))
      expect(scrollTo).toHaveBeenCalledWith(0, 250)

      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window.parent, data: { type: "alook-html-scroll-to", top: 9999 } }))
      expect(scrollTo).toHaveBeenLastCalledWith(0, 800)
    } finally { frames.clear(); dom.window.close() }
  })

  it("prioritizes host theme variables over author :root fallbacks and reports the actual used color scheme", async () => {
    const post = vi.fn()
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    const dom = new JSDOM(prepareHtmlPreview(`<!doctype html><html><head><style data-authored>:root{color-scheme:light;--card:#ffffff;--foreground:#111111}#panel{background:var(--card);color:var(--foreground)}</style></head><body><div id="panel">Panel</div></body></html>`), {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: post } })
        window.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId }
      },
    })
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", {
        source: dom.window.parent,
        data: {
          type: "alook-html-theme",
          dark: true,
          variables: { "--card": "#1d1e22", "--foreground": "#f3f4f6", "--empty": "" },
        },
      }))
      dom.window.document.head.appendChild(dom.window.document.querySelector("style[data-authored]")!)
      await Promise.resolve()
      for (const [id, callback] of [...frames]) { frames.delete(id); callback(0) }
      const themeSheet = dom.window.document.getElementById("alook-preview-theme")!.textContent!
      expect(themeSheet).toContain("--card:#1d1e22!important;")
      expect(themeSheet).toContain("--foreground:#f3f4f6!important;")
      expect(themeSheet).not.toContain("--empty:")
      expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "alook-html-theme-applied" }), "*")
      expect(post).toHaveBeenCalledWith({ type: "alook-html-scheme", colorScheme: "light" }, "*")
      expect(dom.window.getComputedStyle(dom.window.document.documentElement).getPropertyValue("--card").trim()).toBe("#1d1e22")
    } finally { frames.clear(); dom.window.close() }
  })

  it("reports dark/light used scheme for light dark documents and reacts to prefers-color-scheme changes", async () => {
    const post = vi.fn()
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    let matchesDark = true
    const listeners = new Set<() => void>()
    const dom = new JSDOM(prepareHtmlPreview(`<!doctype html><html><head><style data-authored>:root{color-scheme:light dark}</style></head><body><p>Adaptive</p></body></html>`), {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: post } })
        window.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId }
        window.matchMedia = vi.fn(() => ({
          get matches() { return matchesDark },
          media: "(prefers-color-scheme: dark)",
          onchange: null,
          addEventListener: (_type: string, listener: () => void) => { listeners.add(listener) },
          removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener) },
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => true,
        })) as unknown as typeof window.matchMedia
      },
    })
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", {
        source: dom.window.parent,
        data: { type: "alook-html-theme", dark: true, variables: { "--background": "#121314" } },
      }))
      dom.window.document.head.appendChild(dom.window.document.querySelector("style[data-authored]")!)
      expect(post).toHaveBeenCalledWith({ type: "alook-html-theme-applied", colorScheme: "dark" }, "*")
      matchesDark = false
      for (const listener of listeners) listener()
      expect(post).toHaveBeenCalledWith({ type: "alook-html-scheme", colorScheme: "light" }, "*")
    } finally { frames.clear(); dom.window.close() }
  })

  it("avoids rewriting inline background when browsers serialize the shorthand as none", async () => {
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    const dom = new JSDOM(prepareHtmlPreview("<!doctype html><html><body><p>Hello</p></body></html>"), {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: vi.fn() } })
        window.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId }
      },
    })
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      const rootStyle = dom.window.document.documentElement.style
      const bodyStyle = dom.window.document.body.style
      const setSpies = [rootStyle, bodyStyle].map((style) => {
        vi.spyOn(style, "getPropertyValue").mockImplementation((prop) => {
          if (prop === "background") return "none"
          if (prop === "background-color") return "transparent"
          if (prop === "background-image") return "initial"
          return ""
        })
        vi.spyOn(style, "getPropertyPriority").mockImplementation((prop) => (
          prop === "background-color" || prop === "background-image" ? "important" : ""
        ))
        return vi.spyOn(style, "setProperty")
      })
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", {
        source: dom.window.parent,
        data: { type: "alook-html-theme", dark: true, variables: { "--background": "#121314" } },
      }))
      for (const spy of setSpies) expect(spy).not.toHaveBeenCalled()
    } finally { frames.clear(); dom.window.close() }
  })

  it("reports updated author colorScheme before alook-html-ready on DOMContentLoaded", async () => {
    const sent: unknown[] = []
    const dom = new JSDOM(prepareHtmlPreview(`<!doctype html><html><head><style data-authored>:root{color-scheme:light}</style></head><body><p>Late scheme</p></body></html>`), {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", {
          value: {
            postMessage: (msg: unknown) => {
              sent.push(msg)
              if (typeof msg === "object" && msg !== null && (msg as { type?: string }).type === "alook-html-theme-request") {
                window.dispatchEvent(new window.MessageEvent("message", {
                  source: window.parent,
                  data: { type: "alook-html-theme", dark: true, variables: { "--background": "#121314" } },
                }))
              }
            },
          },
        })
        window.requestAnimationFrame = vi.fn(() => 0)
      },
    })
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      const schemeIdx = sent.findIndex((msg) => typeof msg === "object" && msg !== null && (msg as { type?: string; colorScheme?: string }).type === "alook-html-scheme" && (msg as { colorScheme?: string }).colorScheme === "light")
      const readyIdx = sent.findIndex((msg) => typeof msg === "object" && msg !== null && (msg as { type?: string }).type === "alook-html-ready")
      expect(schemeIdx).toBeGreaterThanOrEqual(0)
      expect(readyIdx).toBeGreaterThan(schemeIdx)
    } finally { dom.window.close() }
  })

  it("reports iframe text selections on selectionchange, mouseup, touchend, and scroll, caps text, ignores form inputs, reports blur, and clears only for parent", async () => {
    const post = vi.fn()
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    const longBody = `${"x".repeat(MAX_SELECTION_QUOTE_CHARS - 2)}🚀tail-overflow`
    const html = `<!doctype html><html><body>
      <p id="prose">Hello   iframe selection world</p>
      <p id="long">${longBody}</p>
      <input id="field" value="secret input text">
      <textarea id="area">secret textarea text</textarea>
      <div id="editable" contenteditable="true">editable draft text</div>
    </body></html>`
    const dom = new JSDOM(prepareHtmlPreview(html), {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: post } })
        window.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId }
        window.cancelAnimationFrame = (id) => { frames.delete(id) }
      },
    })
    const flushFrames = () => {
      for (const [id, callback] of [...frames]) {
        frames.delete(id)
        callback(0)
      }
    }
    const setRange = (node: Node, start: number, end: number, rect: { top: number; left: number; right: number; bottom: number; width: number; height: number }) => {
      const range = dom.window.document.createRange()
      range.setStart(node, start)
      range.setEnd(node, end)
      range.getBoundingClientRect = () => ({ ...rect, x: rect.left, y: rect.top, toJSON: () => rect })
      const sel = dom.window.getSelection()!
      sel.removeAllRanges()
      sel.addRange(range)
      return range
    }
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      flushFrames()
      post.mockClear()

      // 1. Reports active selection on selectionchange with bounding rect
      const proseText = dom.window.document.getElementById("prose")!.firstChild!
      const rect1 = { top: 24, left: 16, right: 180, bottom: 44, width: 164, height: 20 }
      const range = setRange(proseText, 0, proseText.textContent!.length, rect1)
      dom.window.document.dispatchEvent(new dom.window.Event("selectionchange"))
      flushFrames()
      expect(post).toHaveBeenCalledWith({
        type: "alook-html-selection",
        text: "Hello   iframe selection world",
        rect: rect1,
      }, "*")

      // 2. Scroll updates selection rect; mouseup/touchend with identical rect dedupe cleanly
      post.mockClear()
      dom.window.document.dispatchEvent(new dom.window.Event("mouseup", { bubbles: true }))
      flushFrames()
      expect(post).not.toHaveBeenCalled()

      const rect2 = { top: 8, left: 16, right: 180, bottom: 28, width: 164, height: 20 }
      range.getBoundingClientRect = () => ({ ...rect2, x: rect2.left, y: rect2.top, toJSON: () => rect2 })
      dom.window.dispatchEvent(new dom.window.Event("scroll"))
      flushFrames()
      expect(post).toHaveBeenCalledWith({
        type: "alook-html-selection",
        text: "Hello   iframe selection world",
        rect: rect2,
      }, "*")

      // 3. touchend reports newly adjusted selection
      post.mockClear()
      const rect3 = { top: 10, left: 20, right: 120, bottom: 30, width: 100, height: 20 }
      setRange(proseText, 0, 5, rect3)
      dom.window.document.dispatchEvent(new dom.window.Event("touchend", { bubbles: true }))
      flushFrames()
      expect(post).toHaveBeenCalledWith({
        type: "alook-html-selection",
        text: "Hello",
        rect: rect3,
      }, "*")

      // 4. Blur emits reason: "blur" synchronously when a selection was active
      post.mockClear()
      dom.window.dispatchEvent(new dom.window.Event("blur"))
      expect(post).toHaveBeenCalledWith({
        type: "alook-html-selection",
        text: "",
        rect: null,
        reason: "blur",
      }, "*")
      // Subsequent blur with no active selection is a no-op
      post.mockClear()
      dom.window.dispatchEvent(new dom.window.Event("blur"))
      expect(post).not.toHaveBeenCalled()

      // 5. Caps over-long selections at MAX_SELECTION_QUOTE_CHARS without splitting surrogate pairs
      post.mockClear()
      const longText = dom.window.document.getElementById("long")!.firstChild!
      setRange(longText, 0, longText.textContent!.length, rect1)
      dom.window.document.dispatchEvent(new dom.window.Event("selectionchange"))
      flushFrames()
      const longCall = post.mock.calls.find(([msg]) => (msg as { type?: string }).type === "alook-html-selection")?.[0] as { text: string }
      expect(longCall.text.length).toBeLessThanOrEqual(MAX_SELECTION_QUOTE_CHARS)
      expect(longCall.text.endsWith("…")).toBe(true)
      const prevCode = longCall.text.charCodeAt(longCall.text.length - 2)
      expect(prevCode < 0xd800 || prevCode > 0xdbff).toBe(true)

      // 6. alook-html-clear-selection ignores non-parent source and clears ranges for parent
      expect(dom.window.getSelection()!.isCollapsed).toBe(false)
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window, data: { type: "alook-html-clear-selection" } }))
      expect(dom.window.getSelection()!.isCollapsed).toBe(false)
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window.parent, data: { type: "alook-html-clear-selection" } }))
      expect(dom.window.getSelection()!.isCollapsed).toBe(true)

      // 7. Ignores selections inside textarea, contenteditable, and active input controls
      post.mockClear()
      const areaText = dom.window.document.getElementById("area")!.firstChild!
      setRange(areaText, 0, 6, rect1)
      dom.window.document.dispatchEvent(new dom.window.Event("selectionchange"))
      flushFrames()
      expect(post).not.toHaveBeenCalled()

      const editableText = dom.window.document.getElementById("editable")!.firstChild!
      setRange(editableText, 0, 8, rect1)
      dom.window.document.dispatchEvent(new dom.window.Event("selectionchange"))
      flushFrames()
      expect(post).not.toHaveBeenCalled()

      const inputEl = dom.window.document.getElementById("field") as HTMLInputElement
      inputEl.focus()
      inputEl.setSelectionRange(0, 6)
      dom.window.document.dispatchEvent(new dom.window.Event("selectionchange"))
      flushFrames()
      expect(post).not.toHaveBeenCalled()
    } finally { frames.clear(); dom.window.close() }
  })

  it("contains wide unwrapped tables without DOM mutation, skips wrapped/narrow tables, and restores when widened", async () => {
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    const prepared = prepareHtmlPreview(`<!doctype html><html><body>
      <div id="card" style="background:#fff;padding:16px">
        <table id="wide"><tr><th>A</th><th>B</th><th>C</th></tr><tr><td>1</td><td>2</td><td>3</td></tr></table>
        <table id="narrow"><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
        <div id="author-wrap" style="overflow-x:auto"><table id="wrapped"><tr><th>A</th><th>B</th></tr></table></div>
      </div>
    </body></html>`)
    expect(prepared).toContain('table[data-alook-overflow-x="table"]{display:block!important;max-width:100%!important;min-width:0!important;overflow-x:auto!important')
    expect(prepared).toContain('overscroll-behavior-x:contain')

    const dom = new JSDOM(prepared, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: vi.fn() } })
        window.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId }
        window.cancelAnimationFrame = (id) => { frames.delete(id) }
      },
    })
    const flushFrames = () => {
      for (let cycle = 0; cycle < 4; cycle += 1) {
        for (const [id, callback] of [...frames]) {
          frames.delete(id)
          callback(0)
        }
      }
    }
    const mockBox = (el: Element, { clientWidth, scrollWidth, right, width = clientWidth }: { clientWidth: number; scrollWidth: number; right: number; width?: number }) => {
      Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth })
      Object.defineProperty(el, "scrollWidth", { configurable: true, value: scrollWidth })
      const left = right - width
      el.getBoundingClientRect = () => ({
        x: left, y: 0, top: 0, left, bottom: 100, right, width, height: 100,
        toJSON: () => ({}),
      })
    }
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      const root = dom.window.document.documentElement
      const card = dom.window.document.getElementById("card")!
      const wide = dom.window.document.getElementById("wide")!
      const narrow = dom.window.document.getElementById("narrow")!
      const authorWrap = dom.window.document.getElementById("author-wrap")!
      const wrapped = dom.window.document.getElementById("wrapped")!

      mockBox(root, { clientWidth: 390, scrollWidth: 900, right: 390 })
      mockBox(card, { clientWidth: 374, scrollWidth: 900, right: 382 })
      mockBox(wide, { clientWidth: 860, scrollWidth: 860, right: 880 })
      mockBox(narrow, { clientWidth: 342, scrollWidth: 342, right: 366 })
      mockBox(authorWrap, { clientWidth: 342, scrollWidth: 860, right: 366 })
      mockBox(wrapped, { clientWidth: 860, scrollWidth: 860, right: 880 })

      dom.window.dispatchEvent(new dom.window.Event("resize"))
      flushFrames()

      expect(wide.getAttribute("data-alook-overflow-x")).toBe("table")
      expect(wide.parentElement).toBe(card)
      expect(narrow.getAttribute("data-alook-overflow-x")).toBeNull()
      expect(wrapped.getAttribute("data-alook-overflow-x")).toBeNull()

      // Still narrow -> stays contained without oscillating
      mockBox(wide, { clientWidth: 342, scrollWidth: 860, right: 366 })
      dom.window.dispatchEvent(new dom.window.Event("resize"))
      flushFrames()
      expect(wide.getAttribute("data-alook-overflow-x")).toBe("table")

      // Widened past needed width -> restores native table layout
      mockBox(root, { clientWidth: 1200, scrollWidth: 1200, right: 1200 })
      mockBox(card, { clientWidth: 1168, scrollWidth: 1168, right: 1184 })
      mockBox(wide, { clientWidth: 1136, scrollWidth: 860, right: 1152 })
      dom.window.dispatchEvent(new dom.window.Event("resize"))
      flushFrames()
      expect(wide.getAttribute("data-alook-overflow-x")).toBeNull()
    } finally { frames.clear(); dom.window.close() }
  })

  it("contains innermost non-table overflowing block container, skips absolute overlays, and preserves scrollX on vertical scroll-to", async () => {
    const scrollTo = vi.fn()
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    const dom = new JSDOM(prepareHtmlPreview(`<!doctype html><html><body>
      <div id="card" style="display:block;overflow-x:visible;background:#fff">
        <div id="grid" style="display:grid;overflow-x:visible"></div>
        <div id="overlay" style="display:block;position:absolute;overflow-x:visible"></div>
      </div>
    </body></html>`), {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: vi.fn() } })
        Object.defineProperty(window, "scrollX", { configurable: true, value: 145 })
        window.scrollTo = scrollTo
        window.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId }
        window.cancelAnimationFrame = (id) => { frames.delete(id) }
      },
    })
    const flushFrames = () => {
      for (const [id, callback] of [...frames]) {
        frames.delete(id)
        callback(0)
      }
    }
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      const root = dom.window.document.documentElement
      const card = dom.window.document.getElementById("card")!
      const grid = dom.window.document.getElementById("grid")!
      const overlay = dom.window.document.getElementById("overlay")!

      Object.defineProperty(root, "clientWidth", { configurable: true, value: 390 })
      Object.defineProperty(root, "scrollWidth", { configurable: true, value: 920 })
      Object.defineProperty(root, "scrollHeight", { configurable: true, value: 1200 })
      Object.defineProperty(root, "clientHeight", { configurable: true, value: 400 })
      // Once #grid gets marked, #card no longer overflows
      Object.defineProperty(card, "clientWidth", { configurable: true, value: 374 })
      Object.defineProperty(card, "scrollWidth", {
        configurable: true,
        get: () => (grid.getAttribute("data-alook-overflow-x") === "container" ? 374 : 920),
      })
      Object.defineProperty(grid, "clientWidth", { configurable: true, value: 342 })
      Object.defineProperty(grid, "scrollWidth", { configurable: true, value: 900 })
      Object.defineProperty(overlay, "clientWidth", { configurable: true, value: 100 })
      Object.defineProperty(overlay, "scrollWidth", { configurable: true, value: 500 })

      dom.window.dispatchEvent(new dom.window.Event("resize"))
      flushFrames()

      expect(grid.getAttribute("data-alook-overflow-x")).toBe("container")
      expect(card.getAttribute("data-alook-overflow-x")).toBeNull()
      expect(overlay.getAttribute("data-alook-overflow-x")).toBeNull()

      dom.window.dispatchEvent(new dom.window.MessageEvent("message", { source: dom.window.parent, data: { type: "alook-html-scroll-to", top: 210 } }))
      expect(scrollTo).toHaveBeenCalledWith(145, 210)
    } finally { frames.clear(); dom.window.close() }
  })

  it("locks parentOrigin in bootstrap postMessage and rejects foreign-origin host messages", async () => {
    const post = vi.fn()
    const dom = new JSDOM(
      prepareHtmlPreview("<!doctype html><html><body><p>Isolated</p></body></html>", {
        parentOrigin: "https://alook.ai",
      }),
      {
        runScripts: "dangerously",
        beforeParse(window) {
          Object.defineProperty(window, "parent", { value: { postMessage: post } })
          window.requestAnimationFrame = () => 0
        },
      },
    )
    try {
      await new Promise<void>((resolve) =>
        dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }),
      )
      expect(post).toHaveBeenCalledWith({ type: "alook-html-theme-request" }, "https://alook.ai")
      expect(post).toHaveBeenCalledWith({ type: "alook-html-ready" }, "https://alook.ai")

      dom.window.dispatchEvent(
        new dom.window.MessageEvent("message", {
          source: dom.window.parent,
          origin: "https://evil.example",
          data: { type: "alook-html-theme", dark: true, variables: { "--background": "#000000" } },
        }),
      )
      expect(dom.window.document.documentElement.classList.contains("dark")).toBe(false)

      dom.window.dispatchEvent(
        new dom.window.MessageEvent("message", {
          source: dom.window.parent,
          origin: "https://alook.ai",
          data: { type: "alook-html-theme", dark: true, variables: { "--background": "#121314" } },
        }),
      )
      expect(dom.window.document.documentElement.classList.contains("dark")).toBe(true)
    } finally {
      dom.window.close()
    }
  })

  it("builds explicit frame-ancestors CSP, validates isolated preview URLs, and enforces Fetch Metadata modes", () => {
    const prodCsp = buildHtmlPreviewCsp(["https://alook.ai"])
    expect(prodCsp).toContain("sandbox allow-scripts;")
    expect(prodCsp).toContain("frame-ancestors https://alook.ai")
    expect(prodCsp).not.toContain("frame-ancestors 'self'")
    expect(buildHtmlPreviewCsp(["https://*.alook.ai"])).toContain("frame-ancestors 'self'")

    expect(isBlockedHtmlPreviewFetchMetadata(new Headers())).toBe(true)
    expect(isBlockedHtmlPreviewFetchMetadata(new Headers(), { allowCrossSite: true })).toBe(false)
    expect(
      isBlockedHtmlPreviewFetchMetadata(
        new Headers({ "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate", "sec-fetch-site": "cross-site" }),
        { allowCrossSite: true },
      ),
    ).toBe(false)
    expect(
      isBlockedHtmlPreviewFetchMetadata(
        new Headers({ "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "cross-site" }),
        { allowCrossSite: true },
      ),
    ).toBe(true)
    expect(
      isBlockedHtmlPreviewFetchMetadata(
        new Headers({ "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate", "sec-fetch-site": "none" }),
        { allowCrossSite: true },
      ),
    ).toBe(true)

    expect(verifyHtmlPreviewUrl("https://preview.alook.page/_att/abc.def?v=1", "https://alook.ai")).toEqual({
      ok: true,
      url: "https://preview.alook.page/_att/abc.def?v=1",
      origin: "https://preview.alook.page",
    })
    expect(verifyHtmlPreviewUrl("https://staging-preview.alook.page/_att/abc.def", "https://staging.alook.ai")).toEqual({
      ok: true,
      url: "https://staging-preview.alook.page/_att/abc.def",
      origin: "https://staging-preview.alook.page",
    })
    expect(verifyHtmlPreviewUrl("http://preview.alook.page.localhost:3000/_att/abc.def", "http://localhost:3000")).toEqual({
      ok: true,
      url: "http://preview.alook.page.localhost:3000/_att/abc.def",
      origin: "http://preview.alook.page.localhost:3000",
    })
    for (const bad of [
      "https://alook.ai/c/preview/channels/c1/attachments/a1?preview=html",
      "https://alook.page/_att/abc.def",
      "https://preview.alook.page./_att/abc.def",
      "https://preview.alook.page/api/health",
      "http://preview.alook.page.localhost:3000/_att/abc.def",
      "http://preview.alook.page.localhost:4000/_att/abc.def",
    ]) {
      expect(verifyHtmlPreviewUrl(bad, "https://alook.ai"), bad).toEqual({ ok: false })
    }
  })

  it("emits unclamped naturalHeight up to 20000px only above 2000px and omits it again after shrinking", async () => {
    const post = vi.fn()
    const frames = new Map<number, FrameRequestCallback>()
    let frameId = 0
    const dom = new JSDOM(prepareHtmlPreview("<!doctype html><html><body><p>Tall doc</p></body></html>"), {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: post } })
        window.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId }
        window.cancelAnimationFrame = (id) => { frames.delete(id) }
      },
    })
    const flushFrames = () => {
      for (const [id, callback] of [...frames]) {
        frames.delete(id)
        callback(0)
      }
    }
    try {
      await new Promise<void>((resolve) => dom.window.document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }))
      const root = dom.window.document.documentElement
      const body = dom.window.document.body
      let mockScrollH = 3450
      let mockClientH = 800
      let mockRectH = 3450
      Object.defineProperty(root, "scrollHeight", { configurable: true, get: () => mockScrollH })
      Object.defineProperty(root, "clientHeight", { configurable: true, get: () => mockClientH })
      Object.defineProperty(body, "scrollHeight", { configurable: true, get: () => mockRectH })
      root.getBoundingClientRect = () => ({
        x: 0, y: 0, top: 0, left: 0, width: 390, height: mockRectH, right: 390, bottom: mockRectH, toJSON: () => ({}),
      })

      post.mockClear()
      dom.window.dispatchEvent(new dom.window.Event("resize"))
      flushFrames()
      expect(post).toHaveBeenCalledWith({ type: "alook-html-height", height: 2000, naturalHeight: 3450 }, "*")

      // Pathologically tall document caps naturalHeight at 20000 while keeping inline height at 2000
      post.mockClear()
      mockScrollH = 45_000
      mockRectH = 45_000
      dom.window.dispatchEvent(new dom.window.Event("resize"))
      flushFrames()
      expect(post).toHaveBeenCalledWith({ type: "alook-html-height", height: 2000, naturalHeight: 20_000 }, "*")

      // Shrinking back <= 2000 omits naturalHeight cleanly
      post.mockClear()
      mockClientH = 20_000
      mockScrollH = 20_000
      mockRectH = 920
      dom.window.dispatchEvent(new dom.window.Event("resize"))
      flushFrames()
      expect(post).toHaveBeenCalledWith({ type: "alook-html-height", height: 920 }, "*")
    } finally {
      frames.clear()
      dom.window.close()
    }
  })

  it("emits bounded private Cache-Control in serveSandboxedHtmlPreview and falls back to private, no-store on zero/invalid/error responses", async () => {
    const iframeHeaders = new Headers({
      "sec-fetch-dest": "iframe",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "cross-site",
    })
    const row = {
      filename: "report.html",
      contentType: "text/html",
      size: 64,
      r2Key: "att/report.html",
    }
    const bucket = (html: string | null) => ({
      COMMUNITY_MEDIA: {
        get: vi.fn(async () => (html === null ? null : { body: stream(html) })),
      },
    })

    const bounded = await serveSandboxedHtmlPreview(
      { signal: new AbortController().signal, headers: iframeHeaders },
      bucket("<!doctype html><html><body><p>Cached</p></body></html>"),
      row,
      { allowCrossSite: true, frameAncestors: ["https://alook.ai"], parentOrigin: "https://alook.ai", cacheMaxAgeSec: 412.9 },
    )
    expect(bounded.status).toBe(200)
    expect(bounded.headers.get("cache-control")).toBe("private, max-age=412")
    expect(bounded.headers.get("content-security-policy")).toContain("sandbox allow-scripts;")
    expect(bounded.headers.get("x-content-type-options")).toBe("nosniff")
    expect(bounded.headers.get("referrer-policy")).toBe("no-referrer")
    expect(bounded.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")

    const clamped = await serveSandboxedHtmlPreview(
      { signal: new AbortController().signal, headers: iframeHeaders },
      bucket("<!doctype html><html><body><p>Clamped</p></body></html>"),
      row,
      { allowCrossSite: true, cacheMaxAgeSec: 9999 },
    )
    expect(clamped.headers.get("cache-control")).toBe("private, max-age=900")

    for (const cacheMaxAgeSec of [undefined, 0, -5, Number.NaN]) {
      const noStore = await serveSandboxedHtmlPreview(
        { signal: new AbortController().signal, headers: iframeHeaders },
        bucket("<!doctype html><html><body><p>NoStore</p></body></html>"),
        row,
        { allowCrossSite: true, cacheMaxAgeSec },
      )
      expect(noStore.headers.get("cache-control")).toBe("private, no-store")
    }

    const nonHtml = await serveSandboxedHtmlPreview(
      { signal: new AbortController().signal, headers: iframeHeaders },
      bucket("x"),
      { ...row, filename: "img.png", contentType: "image/png" },
      { allowCrossSite: true, cacheMaxAgeSec: 600 },
    )
    expect(nonHtml.status).toBe(415)
    expect(nonHtml.headers.get("cache-control")).toBe("private, no-store")

    const oversized = await serveSandboxedHtmlPreview(
      { signal: new AbortController().signal, headers: iframeHeaders },
      bucket("x"),
      { ...row, size: MAX_HTML_PREVIEW_BYTES + 1 },
      { allowCrossSite: true, cacheMaxAgeSec: 600 },
    )
    expect(oversized.status).toBe(422)
    expect(oversized.headers.get("cache-control")).toBe("private, no-store")

    const missing = await serveSandboxedHtmlPreview(
      { signal: new AbortController().signal, headers: iframeHeaders },
      bucket(null),
      row,
      { allowCrossSite: true, cacheMaxAgeSec: 600 },
    )
    expect(missing.status).toBe(502)
    expect(missing.headers.get("cache-control")).toBe("private, no-store")

    const invalid = await serveSandboxedHtmlPreview(
      { signal: new AbortController().signal, headers: iframeHeaders },
      bucket("<style>body{height:100vh}</style>"),
      row,
      { allowCrossSite: true, cacheMaxAgeSec: 600 },
    )
    expect(invalid.status).toBe(422)
    expect(invalid.headers.get("cache-control")).toBe("private, no-store")
  })

  it(
    "includes body{padding:4px} inside @layer alook-base and serves immutable /_sandbox shell with strict guards",
    async () => {
    const prepared = prepareHtmlPreview("<!doctype html><html><body><p>Edge</p></body></html>")
    expect(prepared).toContain("@layer alook-base{*,*::before,*::after{box-sizing:border-box}body{padding:4px}")

    const docBlocked = serveHtmlPreviewSandboxShell(
      {
        method: "GET",
        headers: new Headers({
          "sec-fetch-dest": "document",
          "sec-fetch-mode": "navigate",
          "sec-fetch-site": "none",
        }),
      },
      { frameAncestors: ["https://alook.ai"] },
    )
    expect(docBlocked.status).toBe(403)
    const headBlocked = serveHtmlPreviewSandboxShell(
      {
        method: "HEAD",
        headers: new Headers({
          "sec-fetch-dest": "document",
          "sec-fetch-mode": "navigate",
          "sec-fetch-site": "none",
        }),
      },
      { frameAncestors: ["https://alook.ai"] },
    )
    expect(headBlocked.status).toBe(403)
    expect(await headBlocked.text()).toBe("")

    const iframeHeaders = new Headers({
      "sec-fetch-dest": "iframe",
      "sec-fetch-mode": "navigate",
      "sec-fetch-site": "cross-site",
    })
    expect(HTML_PREVIEW_SANDBOX_VERSION).toBe(computeHtmlPreviewSandboxVersion())

    const shellRes = serveHtmlPreviewSandboxShell(
      { method: "GET", headers: iframeHeaders },
      { frameAncestors: ["https://alook.ai"], requestedVersion: HTML_PREVIEW_SANDBOX_VERSION },
    )
    expect(shellRes.status).toBe(200)
    expect(shellRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable")
    expect(shellRes.headers.get("content-security-policy")).toBe(buildHtmlPreviewCsp(["https://alook.ai"]))
    expect(shellRes.headers.get("x-content-type-options")).toBe("nosniff")
    expect(shellRes.headers.get("referrer-policy")).toBe("no-referrer")
    expect(shellRes.headers.get("vary")).toBe("Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site, Origin")

    const unversionedRes = serveHtmlPreviewSandboxShell(
      { method: "GET", headers: iframeHeaders },
      { frameAncestors: ["https://alook.ai"] },
    )
    expect(unversionedRes.headers.get("cache-control")).toBe("private, max-age=300, must-revalidate")
    const mismatchedRes = serveHtmlPreviewSandboxShell(
      { method: "GET", headers: iframeHeaders },
      { frameAncestors: ["https://alook.ai"], requestedVersion: "mismatched" },
    )
    expect(mismatchedRes.headers.get("cache-control")).toBe("private, max-age=300, must-revalidate")

    const headRes = serveHtmlPreviewSandboxShell(
      { method: "HEAD", headers: iframeHeaders },
      { frameAncestors: ["https://alook.ai"], requestedVersion: HTML_PREVIEW_SANDBOX_VERSION },
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable")
    expect(await headRes.text()).toBe("")

    // Execute the shell script in JSDOM: verify ready ping, origin/source check, vh rejection, and single-shot write
    const postMessage = vi.fn()
    const shellHtml = buildHtmlPreviewSandboxShell({ allowedParentOrigins: ["https://alook.ai"] })
    const dom = new JSDOM(shellHtml, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage } })
      },
    })
    try {
      expect(postMessage).toHaveBeenCalledWith({ type: "alook-html-shell-ready" }, "https://alook.ai")

      // Foreign origin and non-parent source must be ignored
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", {
        source: dom.window.parent,
        origin: "https://evil.example",
        data: { type: "alook-html-render", html: "<p>Spoofed</p>" },
      }))
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", {
        source: dom.window,
        origin: "https://alook.ai",
        data: { type: "alook-html-render", html: "<p>WrongSource</p>" },
      }))

      // Ping from allowed parent re-emits ready while unloaded
      postMessage.mockClear()
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", {
        source: dom.window.parent,
        origin: "https://alook.ai",
        data: { type: "alook-html-shell-ping" },
      }))
      expect(postMessage).toHaveBeenCalledWith({ type: "alook-html-shell-ready" }, "https://alook.ai")

      // Valid render calls document.open/write/close once and locks against second render
      const openSpy = vi
        .spyOn(dom.window.document, "open")
        .mockImplementation((() => dom.window.document) as typeof dom.window.document.open)
      const writeSpy = vi.spyOn(dom.window.document, "write").mockImplementation(() => undefined)
      const closeSpy = vi.spyOn(dom.window.document, "close").mockImplementation(() => undefined)
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", {
        source: dom.window.parent,
        origin: "https://alook.ai",
        data: { type: "alook-html-render", html: "<!doctype html><html><body><p>OK</p></body></html>" },
      }))
      expect(openSpy).toHaveBeenCalledTimes(1)
      expect(writeSpy).toHaveBeenCalledTimes(1)
      expect(writeSpy.mock.calls[0]?.[0]).toContain("body{padding:4px}")
      expect(writeSpy.mock.calls[0]?.[0]).toContain('const PARENT_ORIGIN = "https://alook.ai";')
      expect(closeSpy).toHaveBeenCalledTimes(1)

      // Second render attempt is ignored by the single-shot loaded guard
      dom.window.dispatchEvent(new dom.window.MessageEvent("message", {
        source: dom.window.parent,
        origin: "https://alook.ai",
        data: { type: "alook-html-render", html: "<p>Second</p>" },
      }))
      expect(writeSpy).toHaveBeenCalledTimes(1)
    } finally {
      dom.window.close()
    }

    // Viewport-height rejection posts alook-html-render-error without writing
    const errPost = vi.fn()
    const errDom = new JSDOM(shellHtml, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window, "parent", { value: { postMessage: errPost } })
      },
    })
    try {
      errDom.window.dispatchEvent(new errDom.window.MessageEvent("message", {
        source: errDom.window.parent,
        origin: "https://alook.ai",
        data: { type: "alook-html-render", html: "<style>.x{height:100dvh}</style><p>bad</p>" },
      }))
      expect(errPost).toHaveBeenCalledWith(
        { type: "alook-html-render-error", error: "Use content height instead of viewport height units" },
        "https://alook.ai",
      )
    } finally {
      errDom.window.close()
    }

    // Sandbox URL resolution, worker fallback guard, cooldown TTL, and unbounded local fetch validation
    expect(canFallbackToWorkerHtmlPreview(undefined)).toBe(true)
    expect(canFallbackToWorkerHtmlPreview(null)).toBe(true)
    expect(canFallbackToWorkerHtmlPreview(MAX_HTML_PREVIEW_BYTES)).toBe(true)
    expect(canFallbackToWorkerHtmlPreview(MAX_HTML_PREVIEW_BYTES + 1)).toBe(false)
    expect(resolveHtmlPreviewSandboxOrigin("https://alook.ai")).toBe("https://preview.alook.page")
    expect(resolveHtmlPreviewSandboxOrigin("https://staging.alook.ai")).toBe("https://staging-preview.alook.page")
    expect(resolveHtmlPreviewSandboxOrigin("http://localhost:3000")).toBe("http://preview.alook.page.localhost:3000")
    expect(resolveHtmlPreviewSandboxOrigin("http://127.0.0.1:4100")).toBe("http://preview.alook.page.localhost:4100")
    expect(resolveHtmlPreviewSandboxOrigin("https://selfhosted.example")).toBeNull()
    expect(resolveHtmlPreviewSandboxOrigin("http://selfhosted.example")).toBeNull()
    expect(resolveHtmlPreviewSandboxOrigin("not-a-valid-origin")).toBeNull()
    expect(buildHtmlPreviewSandboxUrl("/api/community/channels/c1/attachments/a1", "https://alook.ai"))
      .toBe(`https://preview.alook.page/_sandbox?v=${HTML_PREVIEW_SANDBOX_VERSION}`)
    expect(buildHtmlPreviewSandboxUrl("/preview/demo.html", "https://alook.ai")).toBeNull()

    clearHtmlPreviewSandboxUnavailable()
    expect(isHtmlPreviewSandboxUnavailable("https://preview.alook.page", 1_000)).toBe(false)
    markHtmlPreviewSandboxUnavailable("https://preview.alook.page", 1_000)
    expect(isHtmlPreviewSandboxUnavailable("https://preview.alook.page", 1_000 + HTML_PREVIEW_SANDBOX_COOLDOWN_MS - 1))
      .toBe(true)
    expect(isHtmlPreviewSandboxUnavailable("https://preview.alook.page", 1_000 + HTML_PREVIEW_SANDBOX_COOLDOWN_MS))
      .toBe(false)
    markHtmlPreviewSandboxUnavailable("https://preview.alook.page", 2_000)
    clearHtmlPreviewSandboxUnavailable("https://preview.alook.page")
    expect(isHtmlPreviewSandboxUnavailable("https://preview.alook.page", 2_000)).toBe(false)

    await expect(fetchHtmlPreviewSource("/preview/demo.html")).rejects.toThrow("Unsupported")
    const fetchSpy = vi.fn(async () => new Response("<p>raw</p>", { status: 200 }))
    vi.stubGlobal("fetch", fetchSpy)
    try {
      expect(await fetchHtmlPreviewSource("/api/community/channels/c1/attachments/a1")).toBe("<p>raw</p>")
      fetchSpy.mockResolvedValueOnce(new Response("   ", { status: 200 }))
      await expect(fetchHtmlPreviewSource("/api/community/channels/c1/attachments/a1")).rejects.toThrow("Invalid HTML")
      fetchSpy.mockResolvedValueOnce(new Response("<style>.a{height:100vh}</style><p>bad</p>", { status: 200 }))
      await expect(fetchHtmlPreviewSource("/api/community/channels/c1/attachments/a1"))
        .rejects.toThrow("viewport height")

      // Large (>2 MiB) HTML succeeds on local client streaming and arrayBuffer paths (unbounded local /_sandbox)
      const largePayload = `<p>${"a".repeat(MAX_HTML_PREVIEW_BYTES + 32)}</p>`
      const largeBytes = new TextEncoder().encode(largePayload)
      const mid = Math.floor(largeBytes.byteLength / 2)
      const largeStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(largeBytes.subarray(0, mid))
          controller.enqueue(largeBytes.subarray(mid))
          controller.close()
        },
      })
      fetchSpy.mockResolvedValueOnce(new Response(largeStream, {
        status: 200,
        headers: { "content-length": String(largeBytes.byteLength) },
      }))
      expect(await fetchHtmlPreviewSource("/api/community/channels/c1/attachments/a1")).toBe(largePayload)

      // /_sandbox shell renders >2 MiB HTML directly without size rejection
      const largePost = vi.fn()
      const largeDom = new JSDOM(shellHtml, {
        runScripts: "dangerously",
        beforeParse(window) {
          Object.defineProperty(window, "parent", { value: { postMessage: largePost } })
        },
      })
      try {
        const lOpen = vi.spyOn(largeDom.window.document, "open")
          .mockImplementation((() => largeDom.window.document) as typeof largeDom.window.document.open)
        const lWrite = vi.spyOn(largeDom.window.document, "write").mockImplementation(() => undefined)
        const lClose = vi.spyOn(largeDom.window.document, "close").mockImplementation(() => undefined)
        largeDom.window.dispatchEvent(new largeDom.window.MessageEvent("message", {
          source: largeDom.window.parent,
          origin: "https://alook.ai",
          data: { type: "alook-html-render", html: largePayload },
        }))
        expect(lOpen).toHaveBeenCalledTimes(1)
        expect(lWrite).toHaveBeenCalledTimes(1)
        expect(lClose).toHaveBeenCalledTimes(1)
        expect(largePost).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "alook-html-render-error" }),
          expect.anything(),
        )
      } finally {
        largeDom.window.close()
      }

      // Null-body test-shim fallback accepts >2 MiB HTML and still enforces UTF-8 / non-empty validity
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        arrayBuffer: async () => largeBytes.buffer.slice(0),
      } as unknown as Response)
      expect(await fetchHtmlPreviewSource("/api/community/channels/c1/attachments/a1")).toBe(largePayload)
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        arrayBuffer: async () => new TextEncoder().encode("   ").buffer,
      } as unknown as Response)
      await expect(fetchHtmlPreviewSource("/api/community/channels/c1/attachments/a1")).rejects.toThrow("Invalid HTML")
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        arrayBuffer: async () => new TextEncoder().encode("<p>shim</p>").buffer,
      } as unknown as Response)
      expect(await fetchHtmlPreviewSource("/api/community/channels/c1/attachments/a1")).toBe("<p>shim</p>")

      fetchSpy.mockResolvedValueOnce(new Response("nope", { status: 404 }))
      await expect(fetchHtmlPreviewSource("/api/community/channels/c1/attachments/a1")).rejects.toThrow("404")
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("bounds HTML source preview via encodeInto and streaming reader cancellation", async () => {
    expect(truncateHtmlSourcePreview("<p>hi</p>", 32)).toEqual({ text: "<p>hi</p>", truncated: false })
    expect(truncateHtmlSourcePreview("abcdef", 10)).toEqual({ text: "abcdef", truncated: false })
    expect(truncateHtmlSourcePreview("a€b", 3)).toEqual({ text: "a", truncated: true })
    expect(truncateHtmlSourcePreview("x".repeat(MAX_HTML_SOURCE_PREVIEW_BYTES + 16))).toEqual({
      text: "x".repeat(MAX_HTML_SOURCE_PREVIEW_BYTES),
      truncated: true,
    })

    // Streamed body <= limit reads cleanly without truncation
    expect(await readHtmlSourcePreview(new Response("<p>ok</p>"), undefined, 32)).toEqual({
      text: "<p>ok</p>",
      truncated: false,
    })

    // Streamed body > limit cancels reader early instead of buffering full payload
    let chunksPulled = 0
    let cancelled = false
    const chunk = new Uint8Array(6).fill(97)
    const bigStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1
        controller.enqueue(chunk)
      },
      cancel() {
        cancelled = true
      },
    })
    expect(await readHtmlSourcePreview(new Response(bigStream), undefined, 10)).toEqual({
      text: "aaaaaaaaaa",
      truncated: true,
    })
    expect(cancelled).toBe(true)
    expect(chunksPulled).toBeLessThanOrEqual(3)

    // Exact-boundary first chunk followed by a second chunk still detects truncation
    const exactBoundary = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("1234"))
        controller.enqueue(new TextEncoder().encode("5"))
        controller.close()
      },
    })
    expect(await readHtmlSourcePreview(new Response(exactBoundary), undefined, 4)).toEqual({
      text: "1234",
      truncated: true,
    })

    // Aborted signal cancels streaming reader and rejects
    let abortCancelled = false
    const ac = new AbortController()
    const pendingStream = new ReadableStream<Uint8Array>({
      cancel() {
        abortCancelled = true
      },
    })
    const pendingRead = readHtmlSourcePreview(new Response(pendingStream), ac.signal, 32)
    ac.abort()
    await expect(pendingRead).rejects.toThrow()
    expect(abortCancelled).toBe(true)

    // Bodyless Response fallback handles both bounded and truncated arrayBuffer()
    const smallShim = {
      ok: true,
      body: null,
      arrayBuffer: async () => new TextEncoder().encode("abcd").buffer,
    } as unknown as Response
    expect(await readHtmlSourcePreview(smallShim, undefined, 4)).toEqual({ text: "abcd", truncated: false })
    expect(await readHtmlSourcePreview(smallShim, undefined, 3)).toEqual({ text: "abc", truncated: true })
  })
})
