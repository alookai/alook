import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import vm from "node:vm"
import { afterEach, describe, expect, it, vi } from "vitest"
import { prepareHtmlPreview } from "./html-attachment-preview"
import { HTML_PREVIEW_ANNOTATE_SCRIPT } from "./html-preview-annotate-script"

type JsdomWindow = Window & typeof globalThis
const { JSDOM } = createRequire(new URL("../../../web/package.json", import.meta.url))("jsdom") as {
  JSDOM: new (html: string, opts: Record<string, unknown>) => { window: JsdomWindow }
}
const [START_MARKER, END_MARKER] = ["// @alook-annotate-script-start", "// @alook-annotate-script-end"]
const cleanups: Array<() => void> = []

function extractSlice(source: string): string {
  const [s, e] = [source.indexOf(START_MARKER), source.indexOf(END_MARKER)]
  if (s < 0 || e <= s) throw new Error("missing annotate script markers")
  return source.slice(s + START_MARKER.length, e)
}

function mountPreview(bodyHtml: string) {
  const prepared = prepareHtmlPreview(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
    parentOrigin: "https://alook.ai",
  })
  const messages: Array<{ data: Record<string, unknown>, targetOrigin: string }> = []
  const shadows: ShadowRoot[] = []
  const rafQueue = new Map<number, FrameRequestCallback>()
  let [rafSeq, hitTarget]: [number, Element | null] = [0, null]
  const parentStub = {
    postMessage: (data: Record<string, unknown>, targetOrigin: string) => messages.push({ data, targetOrigin }),
  }
  const { window: win } = new JSDOM(prepared, {
    url: "https://preview.alook.page/_att/test", runScripts: "dangerously", pretendToBeVisual: true,
    beforeParse(w: JsdomWindow) {
      Object.defineProperty(w, "parent", { value: parentStub, configurable: true })
      w.requestAnimationFrame = ((cb: FrameRequestCallback) => (rafQueue.set(++rafSeq, cb), rafSeq)) as
        typeof w.requestAnimationFrame
      w.cancelAnimationFrame = ((id: number) => { rafQueue.delete(id) }) as typeof w.cancelAnimationFrame
      const orig = w.Element.prototype.attachShadow
      w.Element.prototype.attachShadow = function (init: ShadowRootInit) {
        const r = orig.call(this, init)
        shadows.push(r)
        return r
      }
      Object.defineProperty(w.document, "elementFromPoint", { value: () => hitTarget, configurable: true })
    },
  })
  Object.defineProperty(win.document.documentElement, "clientWidth", { value: 600, configurable: true })
  Object.defineProperty(win.document.documentElement, "clientHeight", { value: 800, configurable: true })
  const flushRafs = () => {
    for (let pass = 0; pass < 4 && rafQueue.size > 0; pass += 1) {
      const entries = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of entries) cb(16)
    }
  }
  const sendFromParent = (data: Record<string, unknown>, origin = "https://alook.ai") =>
    win.dispatchEvent(new win.MessageEvent("message", { data, origin, source: parentStub as unknown as Window }))
  const clickAt = (el: Element | null, x = 30, y = 30, target: EventTarget = win) => {
    hitTarget = el
    target.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, clientX: x, clientY: y }))
  }
  flushRafs()
  cleanups.push(() => win.close())
  return { win, messages, shadows, flushRafs, sendFromParent, clickAt }
}

function stubRect(el: Element, left = 20, top = 20, width = 80, height = 30) {
  Object.defineProperty(el, "getBoundingClientRect", {
    value: () => ({
      left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}),
    }),
    configurable: true,
  })
}

afterEach(() => { while (cleanups.length) cleanups.pop()?.() })

describe("HTML_PREVIEW_ANNOTATE_SCRIPT single-source contract and behavior", () => {
  it("contains Rust slice markers, compiles standalone, and forbids backticks, interpolation, and vh", () => {
    const slice = extractSlice(readFileSync(new URL("./html-preview-annotate-script.ts", import.meta.url), "utf8"))
    expect(extractSlice(HTML_PREVIEW_ANNOTATE_SCRIPT)).toBe(slice)
    expect(slice).not.toContain("`")
    expect(slice).not.toContain("${")
    expect(slice).not.toMatch(/\d(?:d|s|l)?vh\b/i)
    expect(() => new vm.Script(`(() => {\nfunction send() {}\n${slice}\n})()`)).not.toThrow()
  })

  it("captures clicks/shadow/SVG, isolates CSS vars (P1-1), caps pickedEls, and keeps newer picks", () => {
    const h = mountPreview(
      "<style>:root{--primary:222.2 47.4% 11.2%;--primary-foreground:210 40% 98%;--background:0 0% 100%;}</style>"
      + '<button id="save-btn" class="css-1a2b3c primary-btn">Save   changes\u0007</button>'
      + '<div id="shadow-host"></div>'
      + '<svg id="chart-icon" aria-label="Trend icon"><path id="line-path" d="M0 0 L10 10"></path></svg>',
    )
    const btn = h.win.document.getElementById("save-btn")!
    const btnClick = vi.fn()
    btn.addEventListener("click", btnClick)
    stubRect(btn)
    expect(h.win.document.querySelectorAll("[data-alook-annotator]").length).toBe(0)
    btn.click()
    expect(btnClick).toHaveBeenCalledOnce()

    const shadowHost = h.win.document.getElementById("shadow-host")!
    const openShadow = shadowHost.attachShadow({ mode: "open" })
    const innerSpan = h.win.document.createElement("span")
    innerSpan.className = "badge-chip btn_9f8e7d"
    innerSpan.textContent = "A".repeat(220)
    stubRect(innerSpan, 20, 60)
    openShadow.appendChild(innerSpan)
    Object.defineProperty(openShadow, "elementFromPoint", { value: () => innerSpan, configurable: true })

    h.sendFromParent({ type: "alook-html-annotate-mode", enabled: true })
    expect(h.win.document.querySelectorAll('[data-alook-annotator="1"]').length).toBe(2)
    expect(h.win.document.querySelector('alook-annotate-overlay[data-alook-annotator="1"]')!.shadowRoot).toBeNull()
    const css = h.shadows.at(-1)?.querySelector("style")?.textContent ?? ""
    expect(css).toContain(":host{position:fixed!important;inset:0!important;display:block!important;")
    expect(css).toContain("border:0!important;background:transparent!important;pointer-events:none!important;")
    expect(css).toContain("z-index:2147483647!important}")
    expect(css).not.toMatch(/var\(--(?:primary|primary-foreground|background)\b/)
    expect(css).toContain("var(--alook-annotate-accent,#2563eb)")
    expect(css).not.toContain(".pin")

    h.clickAt(btn, 50, 40, btn)
    expect(btnClick).toHaveBeenCalledOnce()
    h.clickAt(shadowHost, 60, 80)
    h.clickAt(h.win.document.getElementById("line-path")!, 90, 90)
    h.clickAt(btn, 600, 40)
    h.clickAt(h.win.document.body, 50, 40)
    expect(h.messages.filter((m) => m.data.type === "alook-html-annotate-pick").map((m) => m.data)).toEqual([
      {
        type: "alook-html-annotate-pick", id: 1, tag: "button", selector: "#save-btn", text: "Save changes",
        rect: { top: 20, left: 20, width: 80, height: 30 },
      },
      {
        type: "alook-html-annotate-pick", id: 2, tag: "span", selector: "span.badge-chip", text: "A".repeat(160),
        rect: { top: 60, left: 20, width: 80, height: 30 },
      },
      { type: "alook-html-annotate-pick", id: 3, tag: "svg", selector: "#chart-icon", text: "Trend icon" },
    ])

    h.sendFromParent({ type: "alook-html-annotate-pins", activeId: 2 })
    expect(h.shadows.at(-1)!.querySelectorAll(".hl")).toHaveLength(1)
    expect(h.shadows.at(-1)!.querySelectorAll(".pin")).toHaveLength(0)
    for (let i = 0; i < 35; i += 1) h.clickAt(btn, 40, 40)
    h.sendFromParent({ type: "alook-html-annotate-pins", activeId: 2 })
    expect(h.shadows.at(-1)!.querySelectorAll(".hl")).toHaveLength(1)
    h.sendFromParent({ type: "alook-html-annotate-pins", activeId: 1 })
    expect(h.shadows.at(-1)!.querySelectorAll(".hl")).toHaveLength(0)
  })

  it("preserves active highlight across Done->Annotate, skips offscreen, flushes repaint, handles Esc", async () => {
    const h = mountPreview(
      '<button id="first">One</button><button id="above">A</button><button id="below">B</button>',
    )
    const root = h.win.document.documentElement
    root.style.setProperty("opacity", "0.9")
    const [first, above, below] = ["first", "above", "below"]
      .map((id) => h.win.document.getElementById(id)!)
    stubRect(first, 20, 20)
    stubRect(above, 20, -60)
    stubRect(below, 20, 800)
    const baseHeightMsgs = h.messages.filter((m) => m.data.type === "alook-html-height").length

    h.sendFromParent({ type: "alook-html-annotate-mode", enabled: true })
    for (const el of [first, above, below]) h.clickAt(el)
    h.sendFromParent({ type: "alook-html-annotate-pins", activeId: 2 })
    expect(h.shadows.at(-1)!.querySelectorAll(".hl")).toHaveLength(0)
    h.sendFromParent({ type: "alook-html-annotate-pins", activeId: 3 })
    expect(h.shadows.at(-1)!.querySelectorAll(".hl")).toHaveLength(0)
    h.clickAt(first)
    h.sendFromParent({ type: "alook-html-annotate-pins", activeId: 4 })
    expect(h.shadows.at(-1)!.querySelectorAll(".hl")).toHaveLength(1)

    const hostEl = h.win.document.querySelector('alook-annotate-overlay[data-alook-annotator="1"]') as HTMLElement
    h.sendFromParent({ type: "alook-html-annotate-mode", enabled: false })
    expect(hostEl.isConnected).toBe(false)
    expect(root.getAttribute("data-alook-repaint")).toBe("1")
    h.flushRafs()
    expect(root.hasAttribute("data-alook-repaint")).toBe(false)
    expect(root.style.getPropertyValue("opacity")).toBe("0.9")

    h.sendFromParent({ type: "alook-html-annotate-mode", enabled: true })
    expect(h.shadows.at(-1)!.querySelectorAll(".hl")).toHaveLength(1)
    h.win.dispatchEvent(new h.win.KeyboardEvent("keydown", { key: "Escape", isComposing: true, cancelable: true }))
    const ime = new h.win.KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    Object.defineProperty(ime, "keyCode", { value: 229 })
    h.win.dispatchEvent(ime)
    expect(h.messages.filter((m) => m.data.type === "alook-html-annotate-escape")).toHaveLength(0)
    const esc = new h.win.KeyboardEvent("keydown", { key: "Escape", cancelable: true })
    h.win.dispatchEvent(esc)
    expect(esc.defaultPrevented).toBe(true)
    expect(h.messages.filter((m) => m.data.type === "alook-html-annotate-escape")).toHaveLength(1)

    h.sendFromParent({ type: "alook-html-annotate-mode", enabled: false })
    h.sendFromParent({ type: "alook-html-annotate-pins", activeId: null })
    h.sendFromParent({ type: "alook-html-annotate-mode", enabled: true })
    h.sendFromParent({ type: "alook-html-annotate-pins", activeId: 4 })
    expect(h.shadows.at(-1)!.querySelectorAll(".hl").length).toBe(0)
    await Promise.resolve()
    h.flushRafs()
    expect(h.messages.filter((m) => m.data.type === "alook-html-height").length).toBe(baseHeightMsgs)
  })

  it("extracts React Fiber component chain (max 4, unwrapping memo/forwardRef) and sanitized source", () => {
    const h = mountPreview(
      '<button id="r1">Pay</button><button id="r2">Retry</button><button id="r3">Raw</button>'
      + '<button id="r4">Mac</button><button id="r5">Wsl</button><button id="r6">Lin</button>'
      + '<button id="r7">Home</button><button id="r8">Bare</button>',
    )
    const [r1, r2, r3, r4, r5, r6, r7, r8] = ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"]
      .map((id) => h.win.document.getElementById(id)!)
    for (const el of [r1, r2, r3, r4, r5, r6, r7, r8]) stubRect(el)

    function SaveButton() {}
    function ActionBar() {}
    function PricingCard() {}
    function PricingSection() {}
    function AppShell() {}
    function Fragment() {}
    function a() {}
    const rootFiber = { type: AppShell, return: null }
    const sectionFiber = { type: PricingSection, return: rootFiber }
    const cardFiber = { type: { render: PricingCard }, return: sectionFiber }
    const skippedFiber = { type: Fragment, return: cardFiber }
    const minifiedFiber = { type: a, return: skippedFiber }
    const barFiber = { type: { type: ActionBar }, return: minifiedFiber }
    const dupBtnFiber = { type: { displayName: "SaveButton" }, return: barFiber }
    const btnFiber = {
      type: SaveButton,
      return: dupBtnFiber,
      _debugSource: { fileName: "/Users/alice/Desktop/secret/src/components/PricingCard.tsx", lineNumber: 42 },
    }
    ;(r1 as unknown as Record<string, unknown>).__reactFiber$test1 = { type: "button", return: btnFiber }

    const react19Fiber = {
      type: { displayName: "RetryButton" },
      return: null,
      _debugStack: {
        stack: [
          "Error: react-stack-top-frame",
          "    at http://localhost:5173/node_modules/react-dom/cjs/react-dom.js:99:1",
          "http://localhost:5173/@fs/C%3A/Users/bob/Widget.tsx?t=9:18:7",
        ].join("\n"),
      },
    }
    ;(r2 as unknown as Record<string, unknown>).__reactFiber$test2 = { type: "button", return: react19Fiber }
    ;(r3 as unknown as Record<string, unknown>).__reactFiber$bad = {
      type: "button",
      get return() { throw new Error("hostile getter") },
    }
    const setDebugFile = (el: Element, fileName: string, lineNumber: number) => {
      ;(el as unknown as Record<string, unknown>).__reactFiber$p = {
        type: "button",
        return: { type: { displayName: "Card" }, return: null, _debugSource: { fileName, lineNumber } },
      }
    }
    setDebugFile(r4, "/private/Users/alice/Widget.tsx", 7)
    setDebugFile(r5, "/mnt/c/Users/alice/Widget.tsx", 8)
    setDebugFile(r6, "/var/home/alice/Widget.tsx", 9)
    setDebugFile(r7, "src/components/home/Hero.tsx", 12)
    setDebugFile(r8, "/System/Volumes/Data/Users/alice", 15)

    h.sendFromParent({ type: "alook-html-annotate-mode", enabled: true })
    for (const el of [r1, r2, r3, r4, r5, r6, r7, r8]) h.clickAt(el)
    const defRect = { top: 20, left: 20, width: 80, height: 30 }
    expect(h.messages.filter((m) => m.data.type === "alook-html-annotate-pick").map((m) => m.data)).toEqual([
      {
        type: "alook-html-annotate-pick", id: 1, tag: "button", selector: "#r1", text: "Pay", rect: defRect,
        components: "PricingSection > PricingCard > ActionBar > SaveButton",
        source: "src/components/PricingCard.tsx:42",
      },
      {
        type: "alook-html-annotate-pick", id: 2, tag: "button", selector: "#r2", text: "Retry", rect: defRect,
        components: "RetryButton", source: "Widget.tsx:18",
      },
      { type: "alook-html-annotate-pick", id: 3, tag: "button", selector: "#r3", text: "Raw", rect: defRect },
      { type: "alook-html-annotate-pick", id: 4, tag: "button", selector: "#r4", text: "Mac", rect: defRect,
        components: "Card", source: "Widget.tsx:7" },
      { type: "alook-html-annotate-pick", id: 5, tag: "button", selector: "#r5", text: "Wsl", rect: defRect,
        components: "Card", source: "Widget.tsx:8" },
      { type: "alook-html-annotate-pick", id: 6, tag: "button", selector: "#r6", text: "Lin", rect: defRect,
        components: "Card", source: "Widget.tsx:9" },
      { type: "alook-html-annotate-pick", id: 7, tag: "button", selector: "#r7", text: "Home", rect: defRect,
        components: "Card", source: "src/components/home/Hero.tsx:12" },
      { type: "alook-html-annotate-pick", id: 8, tag: "button", selector: "#r8", text: "Bare", rect: defRect,
        components: "Card" },
    ])
  })

  it("navigates DOM tree with Arrow keys (skipping scripts/hidden/SVG internals) and picks on Enter", () => {
    const h = mountPreview(
      '<section id="sec"><button id="a">A</button><script>void 0</script><span id="hid">H</span>'
      + '<span id="vis" style="visibility:hidden">V</span>'
      + '<button id="b">B</button><svg id="ic"><path id="p" d="M0 0"></path></svg></section>'
      + '<input id="ed-in" /><div id="ed-ce" contenteditable="true"><span id="ed-sp">Hi</span></div>',
    )
    const [sec, a, hid, vis, b, ic, p, edIn, edSp] = ["sec", "a", "hid", "vis", "b", "ic", "p", "ed-in", "ed-sp"]
      .map((id) => h.win.document.getElementById(id)!)
    stubRect(sec, 10, 10, 300, 120)
    stubRect(a, 20, 20, 60, 24)
    stubRect(hid, 0, 0, 0, 0)
    stubRect(vis, 50, 20, 30, 24)
    stubRect(b, 90, 20, 60, 24)
    stubRect(ic, 160, 20, 24, 24)
    stubRect(p, 162, 22, 10, 10)
    stubRect(edIn, 10, 140, 120, 24)
    stubRect(edSp, 10, 170, 120, 24)
    const sh = h.win.document.createElement("div")
    sh.id = "sh"
    stubRect(sh, 200, 20, 40, 24)
    const shInner = h.win.document.createElement("span")
    shInner.id = "sh-in"
    shInner.textContent = "In"
    stubRect(shInner, 202, 22, 30, 18)
    sh.attachShadow({ mode: "open" }).appendChild(shInner)
    sec.appendChild(sh)
    const key = (k: string, init: KeyboardEventInit = {}) => {
      const ev = new h.win.KeyboardEvent("keydown", { key: k, cancelable: true, ...init })
      h.win.dispatchEvent(ev)
      return ev
    }

    h.sendFromParent({ type: "alook-html-annotate-mode", enabled: true })
    expect(key("ArrowDown", { metaKey: true }).defaultPrevented).toBe(false)
    expect(key("ArrowDown", { shiftKey: true }).defaultPrevented).toBe(false)
    expect(key("ArrowDown").defaultPrevented).toBe(true) // seeds #sec
    expect(key("ArrowDown").defaultPrevented).toBe(true) // -> #a
    expect(key("ArrowRight").defaultPrevented).toBe(true) // skips script, zero-rect #hid & hidden #vis -> #b
    expect(key("ArrowRight").defaultPrevented).toBe(true) // -> #ic (<svg>)
    expect(key("ArrowDown").defaultPrevented).toBe(true) // stays on #ic (never enters <path>)
    expect(key("ArrowRight").defaultPrevented).toBe(true) // -> #sh (shadow host)
    expect(key("ArrowDown").defaultPrevented).toBe(true) // enters open shadow -> #sh-in
    expect(key("Enter").defaultPrevented).toBe(true) // picks #sh-in
    expect(key("ArrowUp").defaultPrevented).toBe(true) // exits shadow -> #sh
    expect(key("ArrowLeft").defaultPrevented).toBe(true) // -> #ic
    expect(key("ArrowLeft").defaultPrevented).toBe(true) // -> #b
    ;(edIn as HTMLInputElement).focus()
    expect(key("ArrowRight").defaultPrevented).toBe(false) // focused <input> never hijacked
    expect(key("Enter").defaultPrevented).toBe(false)
    ;(edIn as HTMLInputElement).blur()
    const ceEv = new h.win.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    edSp.dispatchEvent(ceEv)
    expect(ceEv.defaultPrevented).toBe(false) // contenteditable descendant never hijacked
    expect(key("Enter", { isComposing: true }).defaultPrevented).toBe(false)
    expect(key("Enter").defaultPrevented).toBe(true) // picks #b
    expect(key("ArrowUp").defaultPrevented).toBe(true) // -> #sec
    expect(key("ArrowUp").defaultPrevented).toBe(true) // stays on #sec (never body/html)
    expect(key("Enter").defaultPrevented).toBe(true) // picks #sec
    ;(edIn as HTMLInputElement).focus()
    expect(key("Escape").defaultPrevented).toBe(true) // Escape still exits even from focused <input>
    expect(h.messages.filter((m) => m.data.type === "alook-html-annotate-escape")).toHaveLength(1)

    expect(h.messages.filter((m) => m.data.type === "alook-html-annotate-pick").map((m) => m.data.selector)).toEqual([
      "#sh-in", "#b", "#sec",
    ])
  })
})
