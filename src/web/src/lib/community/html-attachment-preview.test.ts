import { JSDOM } from "jsdom"
import { describe, expect, it, vi } from "vitest"
import { HTML_PREVIEW_CSP, HtmlPreviewValidationError, prepareHtmlPreview, readHtmlPreview } from "./html-attachment-preview"
import { MAX_HTML_PREVIEW_BYTES } from "./html-preview-policy"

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
    expect(HTML_PREVIEW_CSP).toContain("sandbox allow-scripts allow-forms")
    expect(HTML_PREVIEW_CSP).not.toContain("allow-same-origin")
    expect(HTML_PREVIEW_CSP).not.toContain("allow-popups")
    expect(HTML_PREVIEW_CSP).not.toContain("allow-downloads")
    expect(HTML_PREVIEW_CSP).toContain("connect-src 'none'")
    expect(HTML_PREVIEW_CSP).toContain("form-action 'none'")
    expect(HTML_PREVIEW_CSP).toContain("frame-src 'none'")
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
})
