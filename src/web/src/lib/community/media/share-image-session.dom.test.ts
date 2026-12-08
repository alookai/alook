import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act } from "@/test/react-dom-harness"
import { createContext, destroyContext, domToForeignObjectSvg } from "modern-screenshot"
import {
  capturePreparedShareImage,
  prepareShareImageSession,
} from "./share-image-session"

const FONT_CSS = "@font-face{font-family:Brand;src:url(data:font/woff2;base64,AA==)}"

vi.mock("modern-screenshot", () => ({
  createContext: vi.fn(),
  destroyContext: vi.fn(),
  domToForeignObjectSvg: vi.fn(),
}))

class DecodableImage {
  onload: ((event: Event) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  naturalWidth = 2
  naturalHeight = 2
  decode = vi.fn().mockResolvedValue(undefined)

  set src(_value: string) {
    queueMicrotask(() => this.onload?.(new Event("load")))
  }
}

function sourceCard(markup: string): HTMLElement {
  const wrapper = document.createElement("div")
  wrapper.innerHTML = `
    <div data-share-card-source style="width:320px;background-color:rgb(255,255,255);--card:rgb(255,255,255)">
      ${markup}
      <span data-share-brand data-share-brand-font="Brand" style="font-family:Brand;font-weight:700">Alook</span>
    </div>
  `
  const source = wrapper.firstElementChild as HTMLElement
  document.body.appendChild(source)
  return source
}

function imageResponse(
  bytes = new Uint8Array([1, 2, 3]),
  contentType = "image/png",
): Response {
  return new Response(bytes, {
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(bytes.byteLength),
    },
  })
}

function dataUrlResponse(bytes: Uint8Array) {
  return {
    ok: true,
    blob: vi.fn().mockResolvedValue(new Blob([bytes], { type: "image/png" })),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function prepare(
  source: HTMLElement,
  fetchAsset: typeof fetch = vi.fn(),
  maxSessionAssetBytes?: number,
) {
  return prepareShareImageSession(source, {
    fetchAsset,
    getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
    maxSessionAssetBytes,
    staticizeAsset: async (blob) => blob,
    waitForPaint: vi.fn().mockResolvedValue(undefined),
  })
}

function measureTableLayout(bodyWidth = 240) {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
    return this.hasAttribute("data-share-body-id") ? bodyWidth : 320
  })
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
    const width = this instanceof HTMLTableElement
      ? Number(this.dataset.measuredWidth)
      : this.hasAttribute("data-share-body-id")
        ? bodyWidth
        : this.matches("[data-share-card-source], [data-share-card]")
          ? Number.parseFloat(this.style.width) || 320
          : 320
    return new DOMRect(0, 0, width, 180)
  })
}

function cellContentNodes(element: Element): unknown[] {
  return [...element.childNodes].map(node => ({
    name: node.nodeName,
    text: node.nodeValue,
    children: node instanceof Element ? cellContentNodes(node) : [],
  }))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(createContext).mockImplementation(async () => ({
    fontCssTexts: new Map([["brand", FONT_CSS]]),
  }) as unknown as Awaited<ReturnType<typeof createContext>>)
  vi.mocked(domToForeignObjectSvg).mockResolvedValue(
    document.createElementNS("http://www.w3.org/2000/svg", "svg"),
  )
  vi.stubGlobal("Image", DecodableImage)
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 180))
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: {
      load: vi.fn().mockResolvedValue([{} as FontFace]),
      ready: Promise.resolve(),
      check: vi.fn(() => true),
    },
  })
})

afterEach(() => {
  document.body.replaceChildren()
  delete (document as Document & { fonts?: FontFaceSet }).fonts
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("prepareShareImageSession", () => {
  it("prepares an image-free source with default options", async () => {
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      callback(1)
      return 1
    })
    vi.stubGlobal("requestAnimationFrame", requestFrame)
    const source = sourceCard("<span>default options</span>")

    const prepared = await prepareShareImageSession(source)

    expect(prepared.markup).toContain("default options")
    expect(createContext).toHaveBeenCalledWith(expect.any(HTMLElement), {
      autoDestruct: false,
      fetch: { bypassingCache: false },
      filter: expect.any(Function),
    })
    const filter = vi.mocked(createContext).mock.calls[0]![1]!.filter!
    expect(filter(document.createElement("img"))).toBe(false)
    expect(filter(document.createElement("span"))).toBe(true)
    expect(domToForeignObjectSvg).toHaveBeenCalledTimes(1)
    expect(destroyContext).toHaveBeenCalledTimes(1)
    expect(Object.isFrozen(prepared)).toBe(true)
  })

  it("freezes every rich table cell without clipping and keeps the card width locked without widening", async () => {
    measureTableLayout()
    const longToken = "complete-unbroken-cell-content".repeat(12)
    const source = sourceCard(`
      <div data-share-body-id="table-body" style="max-height:48px;-webkit-line-clamp:2;display:-webkit-box;overflow:hidden">
        <div data-table-viewport style="max-height:24px;overflow:auto">
          <table data-measured-width="320.4">
            <thead><tr><th>First column</th><th>Second column</th></tr></thead>
            <tbody>
              <tr><td>before <strong>emphasis</strong> <a href="/about">link</a> after</td><td>${longToken}</td></tr>
              <tr><td>complete last row</td><td><code>final rich content</code></td></tr>
            </tbody>
          </table>
        </div>
        <div data-table-viewport style="max-height:24px;overflow:hidden">
          <table data-measured-width="270.2"><tbody><tr><td>second complete table</td></tr></tbody></table>
        </div>
      </div>
    `)
    source.setAttribute("data-share-card-width", "560")
    const original = source.outerHTML
    const expectedCells = [...source.querySelectorAll("th,td")].map(cell => ({ text: cell.textContent, content: cellContentNodes(cell) }))
    const expectedRows = source.querySelectorAll("tr").length

    const prepared = await prepare(source)
    const output = document.createElement("div")
    output.innerHTML = prepared.markup
    const frozen = output.firstElementChild as HTMLElement
    const body = frozen.querySelector<HTMLElement>("[data-share-body-id]")!
    const cells = [...frozen.querySelectorAll<HTMLElement>("th,td")]

    expect(source.outerHTML).toBe(original)
    expect(frozen.querySelectorAll("tr")).toHaveLength(expectedRows)
    expect(cells.map(cell => cell.textContent)).toEqual(expectedCells.map(cell => cell.text))
    expect(frozen.textContent).toContain(longToken)
    expect(frozen.textContent).toContain("complete last row")
    expect(body.style.maxHeight).toBe("none")
    expect(body.style.display).toBe("block")
    expect(body.style.overflow).toBe("visible")
    for (const viewport of frozen.querySelectorAll<HTMLElement>("[data-table-viewport]")) {
      expect(viewport.style.maxHeight).toBe("none")
      expect(viewport.style.overflow).toBe("visible")
    }
    for (const table of frozen.querySelectorAll("table")) {
      expect(table.style.tableLayout).toBe("auto")
      expect(table.style.width).toBe("100%")
      expect(table.style.maxWidth).toBe("100%")
    }
    for (const [index, cell] of cells.entries()) {
      const content = cell.firstElementChild as HTMLElement
      expect(cellContentNodes(content)).toEqual(expectedCells[index]!.content)
      expect(content.style.width).not.toBe("max-content")
      expect(content.style.maxWidth).toBe("240px")
      expect(content.style.whiteSpace).toBe("normal")
      expect(content.style.overflowWrap).toBe("anywhere")
      expect(content.style.wordBreak).toBe("normal")
    }
    expect(frozen.style.width).toBe("560px")
    expect(frozen.dataset.shareCardWidth).toBe("560")
    expect(prepared.width).toBe(560)
    expect(Object.isFrozen(prepared)).toBe(true)
  })

  it("uses the card width for a table without a body container and keeps a fitting card unchanged", async () => {
    measureTableLayout()
    const source = sourceCard(`
      <div data-table-viewport style="max-height:24px;overflow:auto">
        <table data-measured-width="200"><tbody><tr><td>root <em>fallback</em> content</td></tr></tbody></table>
      </div>
    `)
    const original = source.outerHTML
    const originalContent = cellContentNodes(source.querySelector("td")!)

    const prepared = await prepare(source)
    const output = document.createElement("div")
    output.innerHTML = prepared.markup
    const frozen = output.firstElementChild as HTMLElement
    const viewport = frozen.querySelector<HTMLElement>("[data-table-viewport]")!
    const cell = frozen.querySelector("td")!
    const content = cell.firstElementChild as HTMLElement

    expect(source.outerHTML).toBe(original)
    expect(frozen.querySelector("[data-share-body-id]")).toBeNull()
    expect(frozen.querySelector("table")!.style.tableLayout).toBe("auto")
    expect(viewport.style.maxHeight).toBe("none")
    expect(viewport.style.overflow).toBe("visible")
    expect(cell.textContent).toBe("root fallback content")
    expect(cellContentNodes(content)).toEqual(originalContent)
    expect(content.style.maxWidth).toBe("320px")
    expect(content.style.whiteSpace).toBe("normal")
    expect(content.style.overflowWrap).toBe("anywhere")
    expect(frozen.style.width).toBe("320px")
    expect(prepared.width).toBe(320)
  })

  it("reuses loaded pixels once for deferred duplicate images without fetching or decoding source bytes", async () => {
    const live = document.createElement("img")
    live.src = "/loaded.png"
    Object.defineProperties(live, {
      complete: { value: true },
      naturalWidth: { value: 800 },
      naturalHeight: { value: 400 },
    })
    document.body.appendChild(live)
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => callback(new Blob(["pixels"], { type: "image/png" })))
    const fetchAsset = vi.fn()
    const staticizeAsset = vi.fn()
    const source = sourceCard('<img data-share-image-src="/loaded.png"><img data-share-image-src="/loaded.png">')

    const prepared = await prepareShareImageSession(source, {
      fetchAsset, staticizeAsset, waitForPaint: async () => {},
    })

    expect(fetchAsset).not.toHaveBeenCalled()
    expect(staticizeAsset).not.toHaveBeenCalled()
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(live, 0, 0, 640, 320)
    expect(prepared.markup.match(/data-share-byte-backed=/g)).toHaveLength(2)
    expect(prepared.markup).not.toContain("data-share-image-src")
    expect(live.isConnected).toBe(true)
    expect(live.getAttribute("src")).toBe("/loaded.png")
    expect(source.querySelector("img")?.hasAttribute("src")).toBe(false)
  })

  it("falls back to the asset path when the browser protects loaded cross-origin pixels", async () => {
    const live = document.createElement("img")
    live.src = "https://images.example.test/photo.png"
    Object.defineProperties(live, {
      complete: { value: true }, naturalWidth: { value: 10 }, naturalHeight: { value: 10 },
    })
    document.body.appendChild(live)
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(() => { throw new DOMException("Protected pixels", "SecurityError") })
    const fetchAsset = vi.fn().mockResolvedValue(imageResponse())
    const source = sourceCard('<img data-share-image-src="https://images.example.test/photo.png">')

    const prepared = await prepare(source, fetchAsset)

    expect(fetchAsset).toHaveBeenCalledTimes(1)
    expect(prepared.markup).toContain("data-share-byte-backed")
  })

  it.each(["missing context", "encoder failure", "static budget"])("does not refetch a loaded image after %s", async (failure) => {
    const live = document.createElement("img")
    live.src = "/loaded.png"
    Object.defineProperties(live, {
      complete: { value: true }, naturalWidth: { value: 10 }, naturalHeight: { value: 10 },
    })
    document.body.appendChild(live)
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(failure === "missing context"
      ? null : { drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      if (failure === "encoder failure") throw new Error("Encoder failed")
      const blob = new Blob(["pixels"], { type: "image/png" })
      Object.defineProperty(blob, "size", { value: 10 * 1024 * 1024 + 1 })
      callback(blob)
    })
    const fetchAsset = vi.fn()
    const source = sourceCard('<img data-share-image-src="/loaded.png">')

    await expect(prepare(source, fetchAsset)).rejects.toMatchObject({ stage: "assets" })

    expect(fetchAsset).not.toHaveBeenCalled()
    expect(live.isConnected).toBe(true)
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it.each([false, true])("keeps identity-proxy failures separate from content sharing the same URL (loaded=%s)", async (loaded) => {
    const url = "https://images.example.test/shared.png"
    if (loaded) {
      const live = document.createElement("img")
      live.src = url
      Object.defineProperties(live, {
        complete: { value: true }, naturalWidth: { value: 10 }, naturalHeight: { value: 10 },
      })
      document.body.appendChild(live)
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
      vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(() => { throw new DOMException("Protected pixels", "SecurityError") })
    }
    const source = sourceCard(`<span data-share-identity-id="peer"><img data-remote-image-kind="identity" data-share-image-src="${url}"></span><img data-share-image-src="${url}" alt="content">`)
    const fetchAsset = vi.fn(async (input: RequestInfo | URL) => (
      String(input).startsWith("/api/community/share-image/avatar/")
        ? new Response(null, { status: 404 }) : imageResponse()
    ))

    const prepared = await prepare(source, fetchAsset)

    expect(fetchAsset.mock.calls.map(([input]) => input)).toEqual([
      "/api/community/share-image/avatar/peer", url,
    ])
    expect(prepared.markup).toContain("data-share-identity-fallback")
    expect(prepared.markup).toContain('alt="content"')
    expect(prepared.markup).toContain("data-share-byte-backed")
  })

  it("resolves same-origin images to immutable bytes without mutating the React source", async () => {
    const source = sourceCard('<img src="/content.png" alt="content">')
    const fetchAsset = vi.fn().mockResolvedValue(imageResponse())

    const prepared = await prepare(source, fetchAsset)

    expect(fetchAsset).toHaveBeenCalledTimes(1)
    expect(fetchAsset.mock.calls[0]![0]).toMatch(/\/content\.png$/)
    expect(fetchAsset.mock.calls[0]![1]).toMatchObject({
      credentials: "same-origin",
      redirect: "error",
    })
    expect(prepared.markup).toContain("data-share-card=\"\"")
    expect(prepared.markup).not.toContain("data-share-card-source")
    expect(prepared.markup).toContain("data:image/png;base64,AQID")
    expect(prepared.markup).toContain("data-share-byte-backed=\"true\"")
    expect(prepared.markup).toContain("animation: none !important")
    expect(prepared.fontEmbedCSS).toBe(FONT_CSS)
    expect(source.querySelector("img")?.getAttribute("src")).toBe("/content.png")
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
    expect(Object.isFrozen(prepared)).toBe(true)
  })

  it("normalizes an external visible avatar through the scoped same-origin route", async () => {
    const source = sourceCard(`
      <div data-share-identity-id="user 1">
        <img data-avatar-photo-state="ready" src="https://avatars.githubusercontent.com/u/1?v=4">
      </div>
    `)
    const fetchAsset = vi.fn().mockResolvedValue(imageResponse())

    const prepared = await prepare(source, fetchAsset)

    expect(fetchAsset).toHaveBeenCalledWith(
      "/api/community/share-image/avatar/user%201",
      expect.objectContaining({ credentials: "same-origin", redirect: "error" }),
    )
    expect(prepared.markup).not.toContain("avatars.githubusercontent.com")
    expect(prepared.markup).toContain("data:image/png;base64,AQID")
  })

  it("encodes the format-defined default frame as a static PNG before ready", async () => {
    const bitmap = { width: 8, height: 8, close: vi.fn() }
    const createBitmap = vi.fn().mockResolvedValue(bitmap)
    const drawImage = vi.fn()
    vi.stubGlobal("createImageBitmap", createBitmap)
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      drawImage,
    }) as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(new Blob([new Uint8Array([9])], { type: "image/png" }))
    })
    const source = sourceCard('<img src="/animated.gif" alt="animated">')
    const fetchAsset = vi.fn().mockResolvedValue(imageResponse(
      new Uint8Array([71, 73, 70]),
      "image/gif",
    ))

    const prepared = await prepareShareImageSession(source, {
      fetchAsset,
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })

    expect(createBitmap).toHaveBeenCalledTimes(1)
    expect(createBitmap.mock.calls[0]![0]).toMatchObject({ type: "image/gif", size: 3 })
    expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 8, 8)
    expect(prepared.markup).toContain("data:image/png;base64,CQ==")
    expect(prepared.markup).not.toContain("data:image/gif")
    expect(bitmap.close).toHaveBeenCalledTimes(1)
  })

  it("uses the largest occurrence target for a repeated asset regardless of DOM order", async () => {
    const run = async (order: readonly ["small", "large"] | readonly ["large", "small"]) => {
      vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function () {
        if (!(this instanceof HTMLImageElement)) return new DOMRect(0, 0, 320, 180)
        return this.dataset.size === "large"
          ? new DOMRect(0, 0, 80, 40)
          : new DOMRect(0, 0, 20, 10)
      })
      const source = sourceCard(order.map((size) => (
        `<img data-size="${size}" src="/same.png">`
      )).join(""))
      const targets: Array<{ width: number; height: number }> = []
      const staticizeAsset = vi.fn(async (_blob: Blob, target: { width: number; height: number }) => {
        targets.push(target)
        return new Blob([JSON.stringify(target)], { type: "image/png" })
      })
      const fetchAsset = vi.fn(() => Promise.resolve(imageResponse()))
      const prepared = await prepareShareImageSession(source, {
        fetchAsset,
        getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
        staticizeAsset,
        waitForPaint: vi.fn().mockResolvedValue(undefined),
      })
      const parsed = document.createElement("div")
      parsed.innerHTML = prepared.markup
      const card = parsed.firstElementChild as HTMLElement
      document.body.appendChild(card)
      const sources = [...card.querySelectorAll<HTMLImageElement>("img")]
        .map((image) => image.src)
      const exported = await capturePreparedShareImage(card, FONT_CSS, async (capture) => {
        const captureSources = [...capture.querySelectorAll<HTMLImageElement>("img")]
          .map((image) => image.src)
        expect(captureSources).toEqual(sources)
        return new Blob([sources[0]!], { type: "image/png" })
      })
      card.remove()
      source.remove()
      return {
        exportBytes: [...new Uint8Array(await exported.arrayBuffer())],
        fetchAsset,
        sources,
        staticizeAsset,
        targets,
      }
    }

    const smallFirst = await run(["small", "large"])
    const largeFirst = await run(["large", "small"])

    for (const result of [smallFirst, largeFirst]) {
      expect(result.fetchAsset).toHaveBeenCalledTimes(1)
      expect(result.staticizeAsset).toHaveBeenCalledTimes(1)
      expect(result.targets).toEqual([{ width: 160, height: 80 }])
      expect(new Set(result.sources).size).toBe(1)
    }
    expect(smallFirst.sources[0]).toBe(largeFirst.sources[0])
    expect(smallFirst.exportBytes).toEqual(largeFirst.exportBytes)
  })

  it("derives deferred content image target from CSS max-height and card width instead of broken alt-text rect", async () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function () {
      if (this instanceof HTMLImageElement) return new DOMRect(0, 0, 68, 18)
      return new DOMRect(0, 0, 358, 520)
    })
    const source = sourceCard(
      `<img data-share-image-src="/portrait.png" alt="IMG_4832.png" style="max-height: 300px; max-width: 100%;">`,
    )
    const targets: Array<{ width: number; height: number }> = []
    const staticizeAsset = vi.fn(async (_blob: Blob, target: { width: number; height: number }) => {
      targets.push(target)
      return new Blob(["ok"], { type: "image/png" })
    })
    const fetchAsset = vi.fn(() => Promise.resolve(imageResponse()))

    await prepareShareImageSession(source, {
      fetchAsset,
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      staticizeAsset,
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })

    expect(targets).toEqual([{ width: 716, height: 600 }])
    source.remove()
  })

  it("keeps unsupported decode semantics split between content and identity", async () => {
    vi.stubGlobal("createImageBitmap", vi.fn().mockRejectedValue(new Error("codec unavailable")))
    const fetchAsset = vi.fn(() => Promise.resolve(imageResponse()))
    const content = sourceCard('<img src="/content.webp">')

    await expect(prepareShareImageSession(content, {
      fetchAsset,
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({ stage: "assets" })

    content.remove()
    const identity = sourceCard(`
      <div data-share-identity-id="u1">
        <img data-avatar-photo-state="ready" src="/avatar.webp">
      </div>
    `)
    const prepared = await prepareShareImageSession(identity, {
      fetchAsset,
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })
    expect(prepared.markup).toContain("data-share-identity-fallback=\"beam\"")
    expect(prepared.markup).not.toContain("<img")
  })

  it("treats peak decoded dimension overflow as a hard budget error for identities", async () => {
    const bitmap = { width: 16_385, height: 1, close: vi.fn() }
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(bitmap))
    const source = sourceCard(`
      <div data-share-identity-id="u1">
        <img data-avatar-photo-state="ready" src="/avatar.png">
      </div>
    `)

    await expect(prepareShareImageSession(source, {
      fetchAsset: vi.fn().mockResolvedValue(imageResponse()),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({
      stage: "assets",
      cause: { name: "ShareImageSessionBudgetError" },
    })
    expect(bitmap.close).toHaveBeenCalledTimes(1)
    expect(source.querySelector("[data-share-identity-fallback]")).toBeNull()
  })

  it("allows multiple 12MP phone photos and Retina screenshots by counting downscaled output pixels rather than closed source bitmaps", async () => {
    const bitmaps = [
      { width: 4_032, height: 3_024, close: vi.fn() },
      { width: 4_032, height: 3_024, close: vi.fn() },
      { width: 2_880, height: 1_800, close: vi.fn() },
    ]
    vi.stubGlobal("createImageBitmap", vi.fn()
      .mockResolvedValueOnce(bitmaps[0])
      .mockResolvedValueOnce(bitmaps[1])
      .mockResolvedValueOnce(bitmaps[2]))
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      drawImage: vi.fn(),
    }) as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(new Blob([new Uint8Array([9])], { type: "image/png" }))
    })
    const source = sourceCard('<img src="/photo1.png"><img src="/photo2.png"><img src="/retina.png">')

    const prepared = await prepareShareImageSession(source, {
      fetchAsset: vi.fn(() => Promise.resolve(imageResponse())),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })

    expect(prepared.markup.match(/data-share-byte-backed=/g)).toHaveLength(3)
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledTimes(1)
  })

  it("caps summed retained output pixels across unique session assets", async () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function () {
      if (this instanceof HTMLImageElement) return new DOMRect(0, 0, 2_048, 2_048)
      return new DOMRect(0, 0, 320, 180)
    })
    const bitmaps = Array.from({ length: 5 }, () => ({ width: 2_048, height: 2_048, close: vi.fn() }))
    const createBitmap = vi.fn()
    for (const bitmap of bitmaps) createBitmap.mockResolvedValueOnce(bitmap)
    vi.stubGlobal("createImageBitmap", createBitmap)
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => ({
      drawImage: vi.fn(),
    }) as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(new Blob([new Uint8Array([9])], { type: "image/png" }))
    })
    const source = sourceCard(bitmaps.map((_, index) => `<img src="/big-${index}.png">`).join(""))

    await expect(prepareShareImageSession(source, {
      fetchAsset: vi.fn(() => Promise.resolve(imageResponse())),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({
      stage: "assets",
      cause: { name: "ShareImageSessionBudgetError" },
    })
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledTimes(1)
    expect(source.querySelector("[data-share-byte-backed]")).toBeNull()
  })

  it("treats oversized static PNG output as a hard budget error for identities", async () => {
    const source = sourceCard(`
      <div data-share-identity-id="u1">
        <img data-avatar-photo-state="ready" src="/avatar.png">
      </div>
    `)
    const oversizedPng = {
      type: "image/png",
      size: 10 * 1024 * 1024 + 1,
    } as Blob

    await expect(prepareShareImageSession(source, {
      fetchAsset: vi.fn().mockResolvedValue(imageResponse()),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      staticizeAsset: vi.fn().mockResolvedValue(oversizedPng),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({
      stage: "assets",
      cause: { name: "ShareImageSessionBudgetError" },
    })
    expect(source.querySelector("[data-share-identity-fallback]")).toBeNull()
  })

  it("fetches external content without credentials and fails the session atomically on error", async () => {
    const source = sourceCard('<img src="https://cdn.example/photo.png" alt="content">')
    const fetchAsset = vi.fn().mockRejectedValue(new Error("CORS denied"))

    await expect(prepare(source, fetchAsset)).rejects.toMatchObject({ stage: "assets" })
    expect(fetchAsset).toHaveBeenCalledWith(
      "https://cdn.example/photo.png",
      expect.objectContaining({ credentials: "omit", redirect: "error" }),
    )
    expect(source.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example/photo.png")
    expect(source.querySelector("[data-share-identity-fallback]")).toBeNull()
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("seeds nested avatar fallbacks by stable identity instead of the changing photo URL", async () => {
    const markup = (url: string) => `
      <div data-share-identity-id="u1" aria-label="Alice">
        <span data-avatar-kind="photo">
          <img data-avatar-photo-state="error" src="${url}">
        </span>
      </div>
    `
    const fetchAsset = vi.fn().mockRejectedValue(new Error("offline"))
    const first = sourceCard(markup("https://avatars.githubusercontent.com/u/1?v=old"))
    const firstPrepared = await prepare(first, fetchAsset)
    first.remove()
    const second = sourceCard(markup("https://avatars.githubusercontent.com/u/1?v=new"))
    const secondPrepared = await prepare(second, fetchAsset)

    expect(firstPrepared.markup).toBe(secondPrepared.markup)
    expect(firstPrepared.markup).toContain("data-share-identity-fallback=\"beam\"")
    expect(firstPrepared.markup).not.toContain("<img")
    expect(first.querySelector("img")).not.toBeNull()
  })

  it("counts a repeated asset once against the session byte budget", async () => {
    const fetchAsset = vi.fn().mockResolvedValue(imageResponse())
    const source = sourceCard('<img src="/warm.png"><img src="/warm.png">')

    const prepared = await prepare(source, fetchAsset, 3)

    expect(fetchAsset).toHaveBeenCalledTimes(1)
    expect(prepared.markup.match(/data:image\/png;base64,AQID/g)).toHaveLength(2)
  })

  it("accepts unique assets totaling exactly the aggregate session byte budget", async () => {
    const source = sourceCard('<img src="/one.png"><img src="/two.png">')
    const fetchAsset = vi.fn((input: string | URL | Request) => Promise.resolve(
      imageResponse(String(input).endsWith("one.png")
        ? new Uint8Array([1, 2])
        : new Uint8Array([3, 4, 5])),
    ))

    const prepared = await prepare(source, fetchAsset, 5)

    expect(fetchAsset).toHaveBeenCalledTimes(2)
    expect(prepared.markup).toContain("data:image/png;base64,AQI=")
    expect(prepared.markup).toContain("data:image/png;base64,AwQF")
  })

  it("fails atomically when unique assets exceed the aggregate session byte budget", async () => {
    const source = sourceCard('<img src="/one.png"><img src="/two.png">')
    const fetchAsset = vi.fn(() => Promise.resolve(imageResponse()))

    await expect(prepare(source, fetchAsset, 5)).rejects.toMatchObject({
      stage: "assets",
      cause: { name: "ShareImageSessionBudgetError" },
    })

    expect(fetchAsset).toHaveBeenCalledTimes(2)
    expect(source.querySelectorAll('img[src$=".png"]')).toHaveLength(2)
    expect(source.querySelector("[data-share-byte-backed]")).toBeNull()
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("does not downgrade an aggregate byte overflow to an avatar fallback", async () => {
    const source = sourceCard(`
      <div data-share-identity-id="u1">
        <img data-avatar-photo-state="ready" src="https://avatars.githubusercontent.com/u/1?v=4">
      </div>
    `)
    const fetchAsset = vi.fn(() => Promise.resolve(
      imageResponse(new Uint8Array([1, 2, 3, 4, 5, 6])),
    ))

    await expect(prepare(source, fetchAsset, 5)).rejects.toMatchObject({
      stage: "assets",
      cause: { name: "ShareImageSessionBudgetError" },
    })

    expect(source.querySelector("img")).not.toBeNull()
    expect(source.querySelector("[data-share-identity-fallback]")).toBeNull()
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("starts a fresh aggregate byte budget when preparation is retried", async () => {
    const source = sourceCard('<img src="/one.png"><img src="/two.png">')
    const firstFetch = vi.fn(() => Promise.resolve(imageResponse()))

    await expect(prepare(source, firstFetch, 5)).rejects.toMatchObject({ stage: "assets" })

    const retryFetch = vi.fn(() => Promise.resolve(imageResponse(new Uint8Array([1, 2]))))
    const prepared = await prepare(source, retryFetch, 5)

    expect(retryFetch).toHaveBeenCalledTimes(2)
    expect(prepared.markup.match(/data:image\/png;base64,AQI=/g)).toHaveLength(2)
    expect(source.querySelector("[data-share-byte-backed]")).toBeNull()
  })

  it.each([
    ["first then second", ["one", "two"]],
    ["second then first", ["two", "one"]],
  ] as const)("fails over-budget concurrent assets when they finish %s", async (_label, order) => {
    const source = sourceCard('<img src="/one.png"><img src="/two.png">')
    const responses = {
      one: deferred<Response>(),
      two: deferred<Response>(),
    }
    const fetchAsset = vi.fn((input: string | URL | Request) => (
      String(input).endsWith("one.png") ? responses.one.promise : responses.two.promise
    ))
    const preparation = prepare(source, fetchAsset, 5)
    const assertion = expect(preparation).rejects.toMatchObject({
      stage: "assets",
      cause: { name: "ShareImageSessionBudgetError" },
    })
    await vi.waitFor(() => expect(fetchAsset).toHaveBeenCalledTimes(2))

    for (const key of order) {
      responses[key].resolve(imageResponse())
      await Promise.resolve()
    }

    await assertion
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("cancels remaining response reads when the aggregate byte budget is exceeded", async () => {
    const source = sourceCard('<img src="/overflow.png"><img src="/blocked.png">')
    const overflow = deferred<Response>()
    const blockedPull = vi.fn(() => new Promise<void>(() => {}))
    const blockedCancel = vi.fn()
    const blockedResponse = new Response(new ReadableStream<Uint8Array>({
      pull: blockedPull,
      cancel: blockedCancel,
    }), { headers: { "Content-Type": "image/png" } })
    const fetchAsset = vi.fn((input: string | URL | Request) => (
      String(input).endsWith("overflow.png") ? overflow.promise : Promise.resolve(blockedResponse)
    ))
    const preparation = prepare(source, fetchAsset, 5)
    const assertion = expect(preparation).rejects.toMatchObject({
      stage: "assets",
      cause: { name: "ShareImageSessionBudgetError" },
    })
    await vi.waitFor(() => expect(blockedPull).toHaveBeenCalled())

    overflow.resolve(imageResponse(new Uint8Array([1, 2, 3, 4, 5, 6])))

    await assertion
    await vi.waitFor(() => expect(blockedCancel).toHaveBeenCalled())
  })

  it("uses an identity fallback when an avatar request never settles", async () => {
    vi.useFakeTimers()
    const source = sourceCard('<div data-share-identity-id="u1"><img data-avatar-photo-state="ready" src="/avatar.png"></div>')
    let requestSignal: AbortSignal | undefined
    const fetchAsset = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    const pending = prepareShareImageSession(source, {
      fetchAsset,
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
      timeoutMs: 25,
    })
    const assertion = expect(pending).resolves.toMatchObject({
      markup: expect.stringContaining('data-share-identity-fallback="beam"'),
    })
    await act(async () => vi.advanceTimersByTimeAsync(25))
    await assertion
    expect(requestSignal?.aborted).toBe(true)
    expect(source.querySelector("img")?.getAttribute("src")).toBe("/avatar.png")
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("retains identity fallback and content failure for images without a source", async () => {
    const identity = sourceCard('<img data-remote-image-kind="identity">')
    await expect(prepare(identity)).resolves.toMatchObject({
      markup: expect.stringContaining('data-share-identity-fallback="beam"'),
    })
    const content = sourceCard("<img>")
    await expect(prepare(content)).rejects.toMatchObject({ stage: "assets", timedOut: false })
  })

  it("times out a non-cooperative asset request", async () => {
    vi.useFakeTimers()
    const source = sourceCard('<img src="/pending.png">')
    const fetchAsset = vi.fn(() => new Promise<Response>(() => {}))
    const pending = prepareShareImageSession(source, {
      fetchAsset,
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
      timeoutMs: 25,
    })
    const assertion = expect(pending).rejects.toMatchObject({ stage: "assets", timedOut: true })

    await act(async () => vi.advanceTimersByTimeAsync(25))

    await assertion
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("resolves inline font variables before the embedder collects font families", async () => {
    const source = sourceCard('<span style="font-family:var(--font-body)">Message</span>')
    const brand = source.querySelector<HTMLElement>("[data-share-brand]")!
    brand.style.fontFamily = "var(--font-brand)"
    const nativeComputedStyle = window.getComputedStyle.bind(window)
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
      const computed = nativeComputedStyle(element, pseudo)
      if (element instanceof HTMLElement && element.style.fontFamily.startsWith("var(")) {
        return new Proxy(computed, {
          get(target, key) {
            if (key === "fontFamily") return element.hasAttribute("data-share-brand") ? "Brand" : "Body"
            const value = Reflect.get(target, key)
            return typeof value === "function" ? value.bind(target) : value
          },
        })
      }
      return computed
    })
    const getFontCSS = vi.fn(async (card: HTMLElement) => {
      expect(card.querySelector<HTMLElement>("[data-share-brand]")!.style.fontFamily).toBe("Brand")
      expect(card.querySelector<HTMLElement>("span")!.style.fontFamily).toBe("Body")
      return FONT_CSS
    })
    await expect(prepareShareImageSession(source, { getFontCSS, waitForPaint: async () => undefined }))
      .resolves.toMatchObject({ fontEmbedCSS: FONT_CSS })
    expect(brand.style.fontFamily).toBe("var(--font-brand)")
    expect(getFontCSS).toHaveBeenCalledTimes(1)
  })

  it.each(["body", "decode"])("falls back when avatar %s stalls", async (stage) => {
    vi.useFakeTimers()
    const cancel = vi.fn()
    const response = stage === "body"
      ? new Response(new ReadableStream({ cancel }), { headers: { "Content-Type": "image/png" } })
      : imageResponse()
    const source = sourceCard('<img data-remote-image-kind="identity" src="/avatar.png">')
    const pending = prepareShareImageSession(source, {
      fetchAsset: vi.fn().mockResolvedValue(response),
      staticizeAsset: stage === "decode" ? () => new Promise(() => {}) : async (blob) => blob,
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
      timeoutMs: 25,
    })
    await Promise.all([
      expect(pending).resolves.toMatchObject({ markup: expect.stringContaining('data-share-identity-fallback="beam"') }),
      act(async () => vi.advanceTimersByTimeAsync(25)),
    ])
    if (stage === "body") expect(cancel).toHaveBeenCalled()
  })

  it("does not turn external cancellation of a stalled avatar into fallback", async () => {
    const controller = new AbortController()
    const started = deferred<void>()
    const source = sourceCard('<img data-remote-image-kind="identity" src="/avatar.png">')
    const pending = prepareShareImageSession(source, {
      fetchAsset: vi.fn(() => {
        started.resolve()
        return new Promise<Response>(() => {})
      }),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
      signal: controller.signal,
    })
    const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await started.promise
    controller.abort()
    await assertion
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("treats an empty font embed as a hard preparation failure", async () => {
    const source = sourceCard("<span>hello</span>")

    await expect(prepareShareImageSession(source, {
      getFontCSS: vi.fn().mockResolvedValue(""),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({ stage: "fonts", timedOut: false })
  })

  it("times out while waiting for unresolved source placeholders", async () => {
    vi.useFakeTimers()
    const source = sourceCard('<span data-slot="skeleton">loading</span>')
    const pending = prepareShareImageSession(source, {
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
      timeoutMs: 25,
    })
    const assertion = expect(pending).rejects.toMatchObject({ stage: "source", timedOut: true })

    await act(async () => vi.advanceTimersByTimeAsync(25))

    await assertion
  })

  it("uses requestAnimationFrame for default paint waits", async () => {
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      callback(1)
      return 1
    })
    vi.stubGlobal("requestAnimationFrame", requestFrame)
    const source = sourceCard("<span>ready</span>")

    const prepared = await prepareShareImageSession(source, {
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
    })

    expect(prepared.markup).toContain("ready")
    expect(requestFrame).toHaveBeenCalledTimes(4)
  })

  it("falls back to resolved paint waits when requestAnimationFrame is unavailable", async () => {
    vi.stubGlobal("requestAnimationFrame", undefined)
    const source = sourceCard("<span>ready</span>")

    const prepared = await prepareShareImageSession(source, {
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
    })

    expect(prepared.markup).toContain("ready")
  })

  it("waits through irrelevant source mutations until the skeleton is removed", async () => {
    const source = sourceCard('<span data-slot="skeleton">loading</span>')
    const pending = prepare(source)

    source.appendChild(document.createElement("span"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    source.querySelector('[data-slot="skeleton"]')!.remove()

    await expect(pending).resolves.toMatchObject({ fontEmbedCSS: FONT_CSS })
  })

  it("handles a source skeleton disappearing during observer setup", async () => {
    const disconnect = vi.fn()
    class RaceMutationObserver {
      constructor(_callback: MutationCallback) {}

      observe(target: Node) {
        ;(target as Element).querySelector('[data-slot="skeleton"]')?.remove()
      }

      disconnect() {
        disconnect()
      }
    }
    vi.stubGlobal("MutationObserver", RaceMutationObserver)
    const source = sourceCard('<span data-slot="skeleton">loading</span>')

    await expect(prepare(source)).resolves.toMatchObject({ fontEmbedCSS: FONT_CSS })
    expect(disconnect).toHaveBeenCalled()
  })

  it("propagates an external abort while waiting for the source", async () => {
    const controller = new AbortController()
    const source = sourceCard('<span data-slot="skeleton">loading</span>')
    const pending = prepareShareImageSession(source, {
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      signal: controller.signal,
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })

    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  })

  it("counts padded base64 data URLs while ignoring ASCII whitespace", async () => {
    const readDataUrl = vi.fn().mockResolvedValue(dataUrlResponse(new Uint8Array([7])))
    vi.stubGlobal("fetch", readDataUrl)
    const source = sourceCard('<img alt="inline">')
    source.querySelector("img")!.setAttribute("src", "data:image/png;BASE64,A\tA\f\r\n == ")

    const prepared = await prepare(source, vi.fn(), 1)

    expect(readDataUrl).toHaveBeenCalledTimes(1)
    expect(prepared.markup).toContain("data:image/png;base64,Bw==")
  })

  it("counts percent escapes and UTF-8 code points in non-base64 data URLs", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(dataUrlResponse(new Uint8Array([8]))))
    const source = sourceCard('<img alt="inline">')
    source.querySelector("img")!.setAttribute("src", "data:image/png,A%20é€😀")

    const prepared = await prepare(source, vi.fn(), 11)

    expect(prepared.markup).toContain("data:image/png;base64,CA==")
  })

  it("rejects malformed and unreadable data URLs atomically", async () => {
    const malformed = sourceCard('<img src="data:image/png;base64" alt="malformed">')
    await expect(prepare(malformed)).rejects.toMatchObject({ stage: "assets" })
    malformed.remove()

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })))
    const unreadable = sourceCard('<img src="data:image/png;base64,AQ==" alt="unreadable">')
    await expect(prepare(unreadable)).rejects.toMatchObject({ stage: "assets" })
  })

  it("fails when the platform static decoder is unavailable or returns no pixels", async () => {
    vi.stubGlobal("createImageBitmap", undefined)
    const unavailable = sourceCard('<img src="/content.png">')
    await expect(prepareShareImageSession(unavailable, {
      fetchAsset: vi.fn().mockResolvedValue(imageResponse()),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({ stage: "assets" })
    unavailable.remove()

    const bitmap = { width: 0, height: 2, close: vi.fn() }
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(bitmap))
    const empty = sourceCard('<img src="/empty.png">')
    await expect(prepareShareImageSession(empty, {
      fetchAsset: vi.fn().mockResolvedValue(imageResponse()),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({ stage: "assets" })
    expect(bitmap.close).toHaveBeenCalledTimes(1)
  })

  it("rejects unsupported, declared-oversized, and streamed-oversized responses", async () => {
    const unsupported = sourceCard('<img src="/asset.svg">')
    await expect(prepare(unsupported, vi.fn().mockResolvedValue(
      imageResponse(new Uint8Array([1]), "image/svg+xml"),
    ))).rejects.toMatchObject({ stage: "assets" })
    unsupported.remove()

    const declared = sourceCard('<img src="/declared.png">')
    await expect(prepare(declared, vi.fn().mockResolvedValue(new Response(new Uint8Array([1]), {
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(25 * 1024 * 1024 + 1),
      },
    })))).rejects.toMatchObject({ stage: "assets" })
    declared.remove()

    const streamed = sourceCard('<img src="/streamed.png">')
    const oversized = new Uint8Array(25 * 1024 * 1024 + 1)
    const response = new Response(new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(oversized)
        streamController.close()
      },
    }), { headers: { "Content-Type": "image/png" } })
    await expect(prepare(streamed, vi.fn().mockResolvedValue(response)))
      .rejects.toMatchObject({ stage: "assets" })
  })

  it("accepts raw assets above 10 MB up to the 25 MB per-asset / 100 MB session limits", async () => {
    const source = sourceCard('<img src="/twelve-mb.png">')
    const bodylessLarge = {
      ok: true,
      headers: new Headers({ "Content-Type": "image/png", "Content-Length": String(12 * 1024 * 1024) }),
      body: null,
      blob: vi.fn().mockResolvedValue({
        size: 12 * 1024 * 1024,
        type: "image/png",
      } as Blob),
    } as unknown as Response

    await expect(prepareShareImageSession(source, {
      fetchAsset: vi.fn().mockResolvedValue(bodylessLarge),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      staticizeAsset: vi.fn().mockResolvedValue(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" })),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).resolves.toMatchObject({ fontEmbedCSS: FONT_CSS })
  })

  it("reads bodyless responses and enforces their post-read size", async () => {
    const bodyless = sourceCard('<img src="/bodyless.png">')
    const bodylessResponse = {
      ok: true,
      headers: new Headers({ "Content-Type": "image/png" }),
      body: null,
      blob: vi.fn().mockResolvedValue(new Blob([new Uint8Array([1, 2, 3])], {
        type: "image/png",
      })),
    } as unknown as Response

    await expect(prepare(bodyless, vi.fn().mockResolvedValue(bodylessResponse), 3))
      .resolves.toMatchObject({ fontEmbedCSS: FONT_CSS })
    expect(bodylessResponse.blob).toHaveBeenCalledTimes(1)
    bodyless.remove()

    const oversized = sourceCard('<img src="/bodyless-large.png">')
    const oversizedResponse = {
      ok: true,
      headers: new Headers({ "Content-Type": "image/png" }),
      body: null,
      blob: vi.fn().mockResolvedValue({
        size: 25 * 1024 * 1024 + 1,
        type: "image/png",
      } as Blob),
    } as unknown as Response
    await expect(prepare(oversized, vi.fn().mockResolvedValue(oversizedResponse)))
      .rejects.toMatchObject({ stage: "assets" })
  })

  it("fails atomically when FileReader cannot encode or read the static PNG", async () => {
    class NonStringFileReader extends EventTarget {
      result: string | ArrayBuffer | null = new ArrayBuffer(0)
      error: DOMException | null = null

      abort() {}

      readAsDataURL() {
        queueMicrotask(() => this.dispatchEvent(new Event("load")))
      }
    }
    vi.stubGlobal("FileReader", NonStringFileReader)
    const nonString = sourceCard('<img src="/non-string.png">')
    await expect(prepare(nonString, vi.fn().mockResolvedValue(imageResponse())))
      .rejects.toMatchObject({ stage: "assets" })
    nonString.remove()

    class ErrorFileReader extends EventTarget {
      result: string | ArrayBuffer | null = null
      error: DOMException | null = null

      abort() {}

      readAsDataURL() {
        queueMicrotask(() => this.dispatchEvent(new Event("error")))
      }
    }
    vi.stubGlobal("FileReader", ErrorFileReader)
    const unreadable = sourceCard('<img src="/unreadable.png">')
    await expect(prepare(unreadable, vi.fn().mockResolvedValue(imageResponse())))
      .rejects.toMatchObject({ stage: "assets" })
  })

  it("fails when installed PNG bytes have no pixels or reject decode", async () => {
    class ZeroPixelImage extends DecodableImage {
      naturalWidth = 0
    }
    vi.stubGlobal("Image", ZeroPixelImage)
    const zeroPixel = sourceCard('<img src="/zero.png">')
    await expect(prepare(zeroPixel, vi.fn().mockResolvedValue(imageResponse())))
      .rejects.toMatchObject({ stage: "assets" })
    zeroPixel.remove()

    class RejectingDecodeImage extends DecodableImage {
      decode = vi.fn().mockRejectedValue(new Error("decode rejected"))
    }
    vi.stubGlobal("Image", RejectingDecodeImage)
    const rejected = sourceCard('<img src="/rejected.png">')
    await expect(prepare(rejected, vi.fn().mockResolvedValue(imageResponse())))
      .rejects.toMatchObject({ stage: "assets" })
  })

  it("rejects an unsupported staticizer MIME type while accepting JPEG and WebP", async () => {
    const unsupported = sourceCard('<img src="/content.png">')
    await expect(prepareShareImageSession(unsupported, {
      fetchAsset: vi.fn().mockResolvedValue(imageResponse()),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      staticizeAsset: vi.fn().mockResolvedValue(new Blob(["gif"], { type: "image/gif" })),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({ stage: "assets" })
    unsupported.remove()

    const jpegSource = sourceCard('<img src="/photo.jpg">')
    const jpegPrepared = await prepareShareImageSession(jpegSource, {
      fetchAsset: vi.fn().mockResolvedValue(imageResponse(new Uint8Array([1, 2, 3]), "image/jpeg")),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      staticizeAsset: vi.fn().mockResolvedValue(new Blob([new Uint8Array([4, 5, 6])], { type: "image/jpeg" })),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })
    expect(jpegPrepared.markup).toContain("data:image/jpeg;base64,BAUG")
    jpegSource.remove()
  })

  it("encodes opaque photographic images as JPEG 0.92 and keeps transparent PNGs lossless", async () => {
    const bitmap = { width: 400, height: 300, close: vi.fn() }
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(bitmap))
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback, type) => {
      callback(new Blob([new Uint8Array([9])], { type: type ?? "image/png" }))
    })
    const opaquePixels = new Uint8ClampedArray(400 * 300 * 4).fill(255)
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: opaquePixels })),
    } as unknown as CanvasRenderingContext2D)

    const opaqueSource = sourceCard('<img src="/opaque.png">')
    const opaquePrepared = await prepareShareImageSession(opaqueSource, {
      fetchAsset: vi.fn().mockResolvedValue(imageResponse()),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), "image/jpeg", 0.92)
    expect(opaquePrepared.markup).toContain("data:image/jpeg;base64,CQ==")
    opaqueSource.remove()

    toBlob.mockClear()
    const transparentPixels = new Uint8ClampedArray(400 * 300 * 4).fill(255)
    transparentPixels[3] = 128
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: transparentPixels })),
    } as unknown as CanvasRenderingContext2D)

    const alphaSource = sourceCard('<img src="/alpha.png">')
    const alphaPrepared = await prepareShareImageSession(alphaSource, {
      fetchAsset: vi.fn().mockResolvedValue(imageResponse()),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), "image/png")
    expect(alphaPrepared.markup).toContain("data:image/png;base64,CQ==")
  })

  it("decouples serial staticize queue wait from per-asset timeouts", async () => {
    vi.useFakeTimers()
    const source = sourceCard('<img src="/a.png"><img src="/b.png"><img src="/c.png">')
    const staticizeAsset = vi.fn(async (blob: Blob) => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return blob
    })
    const pending = prepareShareImageSession(source, {
      fetchAsset: vi.fn(() => Promise.resolve(imageResponse())),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      staticizeAsset,
      waitForPaint: vi.fn().mockResolvedValue(undefined),
      timeoutMs: 30,
    })

    await act(async () => vi.advanceTimersByTimeAsync(75))

    await expect(pending).resolves.toMatchObject({ fontEmbedCSS: FONT_CSS })
    expect(staticizeAsset).toHaveBeenCalledTimes(3)
  })

  it("derives deferred image target width from data-share-content-column instead of outer card width", async () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function () {
      if (this instanceof HTMLImageElement) return new DOMRect(0, 0, 20, 16)
      if (this.hasAttribute("data-share-content-column")) return new DOMRect(0, 0, 436, 400)
      return new DOMRect(0, 0, 560, 520)
    })
    const source = sourceCard(`
      <div data-share-content-column="">
        <img data-share-image-src="/column-photo.png" style="max-height: 300px; max-width: 100%;">
      </div>
    `)
    const targets: Array<{ width: number; height: number }> = []
    await prepareShareImageSession(source, {
      fetchAsset: vi.fn().mockResolvedValue(imageResponse()),
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      staticizeAsset: async (blob, target) => {
        targets.push(target)
        return blob
      },
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })
    expect(targets).toEqual([{ width: 872, height: 600 }])
  })

  it("reuses a live DOM thumbnail when data-share-image-thumbnail-src already covers target dimensions", async () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function () {
      if (this instanceof HTMLImageElement) return new DOMRect(0, 0, 200, 150)
      return new DOMRect(0, 0, 436, 300)
    })
    const liveThumb = document.createElement("img")
    liveThumb.src = "/photo-thumb.jpg"
    Object.defineProperties(liveThumb, {
      complete: { value: true },
      naturalWidth: { value: 900 },
      naturalHeight: { value: 600 },
    })
    document.body.appendChild(liveThumb)
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(new Blob(["pixels"], { type: "image/png" }))
    })
    const fetchAsset = vi.fn()
    const source = sourceCard(
      '<img data-share-image-src="/photo-original.png" data-share-image-thumbnail-src="/photo-thumb.jpg" width="900" height="600">',
    )

    const prepared = await prepareShareImageSession(source, {
      fetchAsset,
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })

    expect(fetchAsset).not.toHaveBeenCalled()
    expect(drawImage).toHaveBeenCalledTimes(1)
    expect(prepared.markup).toContain('data-share-byte-backed="true"')
  })

  it("reuses live DOM thumbnail imgs with zero fetches for multi-image ShareCard grids", async () => {
    for (let index = 0; index < 4; index += 1) {
      const liveThumb = document.createElement("img")
      liveThumb.src = `/thumb-${index}.jpg`
      Object.defineProperties(liveThumb, {
        complete: { value: true },
        naturalWidth: { value: 640 },
        naturalHeight: { value: 480 },
      })
      document.body.appendChild(liveThumb)
    }
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) => {
      callback(new Blob(["pixels"], { type: "image/png" }))
    })
    const fetchAsset = vi.fn()
    const source = sourceCard(
      Array.from({ length: 4 }, (_, index) => `<img data-share-image-src="/thumb-${index}.jpg">`).join(""),
    )

    const prepared = await prepareShareImageSession(source, {
      fetchAsset,
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })

    expect(fetchAsset).not.toHaveBeenCalled()
    expect(drawImage).toHaveBeenCalledTimes(4)
    expect(prepared.markup.match(/data-share-byte-backed=/g)).toHaveLength(4)
  })

  it("degrades blocked or SVG external markdown images to inline fallback chips without failing the session", async () => {
    const source = sourceCard(`
      <div data-streamdown="image-wrapper">
        <img data-streamdown="image" data-share-image-src="https://shields.example/badge.svg" alt="CI badge">
      </div>
      <img data-share-image-src="/ok.png" alt="attachment">
    `)
    const fetchAsset = vi.fn(async (input: RequestInfo | URL) => (
      String(input).includes("shields.example")
        ? imageResponse(new Uint8Array([1]), "image/svg+xml")
        : imageResponse()
    ))

    const prepared = await prepare(source, fetchAsset)

    expect(prepared.assets.get("content:https://shields.example/badge.svg")).toBeNull()
    expect(prepared.markup).toContain('data-share-image-fallback="unavailable"')
    expect(prepared.markup).toContain("CI badge")
    expect(prepared.markup).toContain('data-share-byte-backed="true"')
    expect(prepared.markup).not.toContain("shields.example")
  })

  it("unclips nested ScrollArea table viewports, code blocks, and Mermaid viewports while stripping action bars and scrollbars", async () => {
    const source = sourceCard(`
      <div data-share-body-id="rich-body">
        <div data-slot="message-block-action-bar-overlay"><div data-slot="message-block-action-bar-sticky"><button>Copy</button></div></div>
        <div data-slot="message-block-action-bar-sticky"><button>Legacy</button></div>
        <div data-slot="scroll-area">
          <div data-slot="scroll-area-viewport" style="max-height:300px;overflow:auto;mask-image:linear-gradient(black,transparent)">
            <div data-slot="scroll-area-content">
              <table><tbody><tr><td>Cell</td></tr></tbody></table>
            </div>
          </div>
          <div data-slot="scroll-area-scrollbar"></div>
        </div>
        <div data-streamdown="code-block-body" style="max-height:448px;overflow:auto">const x = 1</div>
        <div data-streamdown="mermaid" style="max-height:384px;overflow:auto"><svg></svg></div>
      </div>
    `)

    const prepared = await prepare(source)
    const parsed = document.createElement("div")
    parsed.innerHTML = prepared.markup
    const frozen = parsed.firstElementChild as HTMLElement

    expect(frozen.querySelector('[data-slot="message-block-action-bar-overlay"]')).toBeNull()
    expect(frozen.querySelector('[data-slot="message-block-action-bar-sticky"]')).toBeNull()
    expect(frozen.querySelector('[data-slot="scroll-area-scrollbar"]')).toBeNull()
    const tableViewport = frozen.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    expect(tableViewport.style.maxHeight).toBe("none")
    expect(tableViewport.style.overflow).toBe("visible")
    expect(tableViewport.style.maskImage).toBe("none")
    const codeBody = frozen.querySelector<HTMLElement>('[data-streamdown="code-block-body"]')!
    expect(codeBody.style.maxHeight).toBe("none")
    expect(codeBody.style.overflow).toBe("visible")
    const mermaid = frozen.querySelector<HTMLElement>('[data-streamdown="mermaid"]')!
    expect(mermaid.style.maxHeight).toBe("none")
    expect(mermaid.style.overflow).toBe("visible")
  })

  it("waits for data-share-pending elements before finalizing source preparation", async () => {
    const source = sourceCard('<div data-share-pending="true">Loading diagram…</div>')
    const pendingPrepare = prepare(source)
    await new Promise((resolve) => setTimeout(resolve, 0))
    source.querySelector('[data-share-pending="true"]')!.removeAttribute("data-share-pending")
    await expect(pendingPrepare).resolves.toMatchObject({ fontEmbedCSS: FONT_CSS })
  })

  it("replaces a bare failed identity image using its measured geometry", async () => {
    const source = sourceCard('<img data-avatar-photo-state="error" src="/avatar.png">')

    const prepared = await prepare(source, vi.fn().mockRejectedValue(new Error("offline")))

    expect(prepared.markup).toContain('data-share-identity-fallback="beam"')
    expect(prepared.markup).toContain("width: 320px")
    expect(prepared.markup).toContain("height: 180px")
    expect(prepared.markup).not.toContain("<img")
  })

  it("marks image frames ready and removes placeholders and direct statuses", async () => {
    const source = sourceCard(`
      <span data-remote-image-frame data-remote-image-state="loading">
        <img src="/content.png" loading="lazy" crossorigin="anonymous" srcset="/large.png 2x">
        <span data-remote-image-placeholder>loading</span>
        <span role="status">loading</span>
      </span>
    `)

    const prepared = await prepare(source, vi.fn().mockResolvedValue(imageResponse()))

    expect(prepared.markup).toContain('data-remote-image-state="ready"')
    expect(prepared.markup).not.toContain("data-remote-image-placeholder")
    expect(prepared.markup).not.toContain('role="status"')
    expect(prepared.markup).not.toContain("srcset=")
    expect(prepared.markup).not.toContain("crossorigin=")
    expect(prepared.markup).not.toContain("loading=")
  })

  it("loads only the explicit primary face instead of the computed fallback list", async () => {
    const primaryFace = { family: "caveat", status: "loaded" } as FontFace
    vi.mocked(document.fonts.load).mockImplementation(async (font) => {
      if (font.includes("Fallback")) {
        throw new DOMException("Fallback font has no source", "NetworkError")
      }
      return [primaryFace]
    })
    const source = sourceCard("<span>font guard</span>")
    const brand = source.querySelector<HTMLElement>("[data-share-brand]")!
    brand.dataset.shareBrandFont = "caveat"
    brand.style.fontFamily = 'caveat, "caveat Fallback"'

    await expect(prepare(source)).resolves.toMatchObject({ fontEmbedCSS: FONT_CSS })
    expect(getComputedStyle(brand).fontFamily).toBe('caveat, "caveat Fallback"')
    expect(document.fonts.load).toHaveBeenCalledTimes(1)
    expect(document.fonts.load).toHaveBeenCalledWith('700 14px "caveat"', "Alook")
  })

  it("resolves primary computed hashed font family ahead of dataset.shareBrandFont", async () => {
    const primaryFace = { family: "font-7f3698", status: "loaded" } as FontFace
    vi.mocked(document.fonts.load).mockImplementation(async (font) => (
      font === '700 14px "font-7f3698"' ? [primaryFace] : []
    ))
    const source = sourceCard("<span>hashed font guard</span>")
    const brand = source.querySelector<HTMLElement>("[data-share-brand]")!
    brand.dataset.shareBrandFont = "caveat"
    brand.style.fontFamily = '"font-7f3698", "font-7f3698 Fallback", cursive'

    await expect(prepare(source)).resolves.toMatchObject({ fontEmbedCSS: FONT_CSS })
    expect(document.fonts.load).toHaveBeenCalledTimes(1)
    expect(document.fonts.load).toHaveBeenCalledWith('700 14px "font-7f3698"', "Alook")
  })

  it.each([
    ["unresolved css variable", "var(--font-brand)"],
    ["generic family", "sans-serif"],
    ["unset font-family", ""],
  ])("falls back to dataset.shareBrandFont when computed font-family is %s", async (_label, computedFont) => {
    const primaryFace = { family: "caveat", status: "loaded" } as FontFace
    vi.mocked(document.fonts.load).mockImplementation(async (font) => (
      font === '700 14px "caveat"' ? [primaryFace] : []
    ))
    const source = sourceCard("<span>fallback font guard</span>")
    const brand = source.querySelector<HTMLElement>("[data-share-brand]")!
    brand.dataset.shareBrandFont = "caveat"
    brand.style.fontFamily = computedFont

    await expect(prepare(source)).resolves.toMatchObject({ fontEmbedCSS: FONT_CSS })
    expect(document.fonts.load).toHaveBeenCalledTimes(1)
    expect(document.fonts.load).toHaveBeenCalledWith('700 14px "caveat"', "Alook")
  })

  it.each([
    ["missing", null],
    ["empty", " \t "],
  ])("keeps a %s primary brand marker without computed font as a hard preparation failure", async (_label, marker) => {
    const source = sourceCard("<span>font guard</span>")
    const brand = source.querySelector<HTMLElement>("[data-share-brand]")!
    brand.style.fontFamily = ""
    if (marker === null) brand.removeAttribute("data-share-brand-font")
    else brand.dataset.shareBrandFont = marker
    const getFontCSS = vi.fn().mockResolvedValue(FONT_CSS)

    await expect(prepareShareImageSession(source, {
      getFontCSS,
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({ stage: "fonts", timedOut: false })
    expect(document.fonts.load).not.toHaveBeenCalled()
    expect(getFontCSS).not.toHaveBeenCalled()
  })

  it("keeps an empty brand font match as a hard preparation failure", async () => {
    vi.mocked(document.fonts.load).mockResolvedValue([])
    const source = sourceCard("<span>font guard</span>")
    const getFontCSS = vi.fn().mockResolvedValue(FONT_CSS)

    await expect(prepareShareImageSession(source, {
      getFontCSS,
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({ stage: "fonts", timedOut: false })
    expect(getFontCSS).not.toHaveBeenCalled()
  })

  it("keeps a rejected brand font load as a hard preparation failure", async () => {
    vi.mocked(document.fonts.load).mockRejectedValue(new Error("font load rejected"))
    const source = sourceCard("<span>font guard</span>")
    const getFontCSS = vi.fn().mockResolvedValue(FONT_CSS)

    await expect(prepareShareImageSession(source, {
      getFontCSS,
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({ stage: "fonts", timedOut: false })
    expect(getFontCSS).not.toHaveBeenCalled()
  })

  it("keeps a rejected font readiness wait as a hard preparation failure", async () => {
    const readiness = deferred<FontFaceSet>()
    Object.defineProperty(document.fonts, "ready", {
      configurable: true,
      value: readiness.promise,
    })
    const source = sourceCard("<span>font guard</span>")
    const getFontCSS = vi.fn().mockResolvedValue(FONT_CSS)
    const pending = prepareShareImageSession(source, {
      getFontCSS,
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })
    const assertion = expect(pending).rejects.toMatchObject({ stage: "fonts", timedOut: false })
    await vi.waitFor(() => expect(document.fonts.load).toHaveBeenCalledTimes(1))

    readiness.reject(new Error("font readiness rejected"))

    await assertion
    expect(getFontCSS).not.toHaveBeenCalled()
  })

  it("rejects invalid session byte budgets before asset preparation", async () => {
    const source = sourceCard("<span>invalid budget</span>")

    await expect(prepareShareImageSession(source, {
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      maxSessionAssetBytes: 0,
      waitForPaint: vi.fn().mockResolvedValue(undefined),
    })).rejects.toMatchObject({ stage: "assets" })
  })

  it("rejects a URL image inserted after the preparation snapshot", async () => {
    const source = sourceCard("<span>late image</span>")
    let paints = 0
    const waitForPaint = vi.fn(async () => {
      paints += 1
      if (paints !== 3) return
      document.querySelector<HTMLElement>("[data-share-detached-tree] [data-share-card-source]")
        ?.insertAdjacentHTML("beforeend", '<img src="/late.png">')
    })

    await expect(prepareShareImageSession(source, {
      getFontCSS: vi.fn().mockResolvedValue(FONT_CSS),
      waitForPaint,
    })).rejects.toMatchObject({ stage: "assets" })
  })

  it("wraps an unexpected post-asset installation error as a freeze failure", async () => {
    const source = sourceCard('<img src="/content.png">')
    const removeAttribute = Element.prototype.removeAttribute
    vi.spyOn(Element.prototype, "removeAttribute").mockImplementation(function (name) {
      if (this instanceof HTMLImageElement && name === "srcset") {
        throw new Error("install failed")
      }
      return removeAttribute.call(this, name)
    })

    await expect(prepare(source, vi.fn().mockResolvedValue(imageResponse())))
      .rejects.toMatchObject({ stage: "freeze", cause: { message: "install failed" } })
  })
})

describe("capturePreparedShareImage", () => {
  const webkitUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"

  beforeEach(() => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("AppleWebKit/537.36 Chrome/146.0 Safari/537.36")
  })

  it("returns the second WebKit rasterization after warming the same frozen resources", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(webkitUserAgent)
    const preview = sourceCard('<img src="data:image/png;base64,AQID">')
    const warmup = new Blob(["missing image"], { type: "image/png" })
    const final = new Blob(["complete image"], { type: "image/png" })
    const rasterize = vi.fn().mockResolvedValueOnce(warmup).mockResolvedValueOnce(final)

    await expect(capturePreparedShareImage(preview, FONT_CSS, rasterize)).resolves.toBe(final)
    expect(rasterize).toHaveBeenCalledTimes(2)
    expect(rasterize.mock.calls[0]).toEqual(rasterize.mock.calls[1])
    expect(rasterize.mock.calls[0]![1]).toMatchObject({
      features: { fixSvgXmlDecode: false },
    })
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("steps down raster scale 2 -> 1.5 -> 1 when maxBytes is exceeded", async () => {
    const preview = sourceCard("<span>large card</span>")
    const oversize2x = { type: "image/png", size: 12 * 1024 * 1024 } as Blob
    const oversize15x = { type: "image/png", size: 11 * 1024 * 1024 } as Blob
    const fitting1x = { type: "image/png", size: 4 * 1024 * 1024 } as Blob
    const rasterize = vi.fn()
      .mockResolvedValueOnce(oversize2x)
      .mockResolvedValueOnce(oversize15x)
      .mockResolvedValueOnce(fitting1x)

    const result = await capturePreparedShareImage(preview, FONT_CSS, rasterize, {
      maxBytes: 10 * 1024 * 1024,
    })

    expect(result).toBe(fitting1x)
    expect(rasterize.mock.calls.map(([, opts]) => opts?.scale)).toEqual([2, 1.5, 1])
  })

  it("waits for data-share-pending elements before rasterizing a ready preview", async () => {
    const ready = sourceCard('<div data-share-pending="true">Pending</div>')
    const rasterize = vi.fn().mockResolvedValue(new Blob(["png"], { type: "image/png" }))
    const pendingCapture = capturePreparedShareImage(ready, FONT_CSS, rasterize)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rasterize).not.toHaveBeenCalled()
    ready.querySelector('[data-share-pending="true"]')!.remove()
    await expect(pendingCapture).resolves.toBeInstanceOf(Blob)
    expect(rasterize).toHaveBeenCalledTimes(1)
  })

  it("rejects an empty WebKit warmup without publishing or retrying it", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(webkitUserAgent)
    const rasterize = vi.fn().mockResolvedValue(null)
    await expect(capturePreparedShareImage(sourceCard("ready"), FONT_CSS, rasterize))
      .rejects.toMatchObject({ stage: "rasterize", cause: { message: "Rasterizer returned no warmup image" } })
    expect(rasterize).toHaveBeenCalledTimes(1)
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("does not start the final rasterization after cancelling WebKit warmup", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(webkitUserAgent)
    const controller = new AbortController()
    const warmup = deferred<Blob>()
    const rasterize = vi.fn(() => warmup.promise)
    const pending = capturePreparedShareImage(sourceCard("ready"), FONT_CSS, rasterize, { signal: controller.signal })
    const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" })
    await vi.waitFor(() => expect(rasterize).toHaveBeenCalledTimes(1))
    controller.abort()
    warmup.resolve(new Blob(["warmup"], { type: "image/png" }))
    await assertion
    await Promise.resolve()
    expect(rasterize).toHaveBeenCalledTimes(1)
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("keeps WebKit warmup within the capture deadline", async () => {
    vi.useFakeTimers()
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(webkitUserAgent)
    const rasterize = vi.fn(() => new Promise<Blob>(() => {}))
    const pending = capturePreparedShareImage(sourceCard("ready"), FONT_CSS, rasterize, { timeoutMs: 25 })
    const assertion = expect(pending).rejects.toMatchObject({ stage: "rasterize", timedOut: true })
    await act(async () => vi.advanceTimersByTimeAsync(25))
    await assertion
    expect(rasterize).toHaveBeenCalledTimes(1)
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("rasterizes a detached byte-backed clone with the prepared font CSS", async () => {
    const preview = sourceCard('<img src="data:image/png;base64,AQID">')
    preview.removeAttribute("data-share-card-source")
    preview.setAttribute("data-share-card", "")
    const blob = new Blob(["png"], { type: "image/png" })
    const rasterize = vi.fn(async (node: HTMLElement) => {
      expect(node).not.toBe(preview)
      expect(node.parentElement?.dataset.shareDetachedTree).toBe("true")
      expect(node.dataset.shareCaptureTree).toBe("true")
      node.setAttribute("data-mutated-during-capture", "")
      return blob
    })

    const result = await capturePreparedShareImage(preview, FONT_CSS, rasterize)

    expect(result).toBe(blob)
    expect(rasterize).toHaveBeenCalledWith(expect.any(HTMLElement), expect.objectContaining({
      scale: 2,
      font: { cssText: FONT_CSS },
      fetch: { bypassingCache: false },
      timeout: expect.any(Number),
    }))
    expect(preview.hasAttribute("data-mutated-during-capture")).toBe(false)
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("installs a die-cut sticker SVG frame and exports with a transparent canvas when data-share-sticker is set", async () => {
    for (const dark of [false, true]) {
      document.documentElement.classList.toggle("dark", dark)
      const source = sourceCard("<span>sticker share card</span>")
      source.setAttribute("data-share-sticker", "")
      const prepared = await prepare(source)
      expect(prepared.backgroundColor).toBe("transparent")
      expect(prepared.markup).toContain("data-share-sticker-frame")
      expect(prepared.markup).toContain(dark ? "#2c2f38" : "#fffdf8")

      const parsed = document.createElement("div")
      parsed.innerHTML = prepared.markup
      const readyCard = parsed.firstElementChild as HTMLElement
      document.body.appendChild(readyCard)
      const rasterize = vi.fn().mockResolvedValue(new Blob(["png"], { type: "image/png" }))
      await capturePreparedShareImage(readyCard, FONT_CSS, rasterize)
      expect(rasterize).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({ backgroundColor: null, scale: 2 }),
      )
      readyCard.remove()
      source.remove()
    }
    document.documentElement.classList.remove("dark")
  })

  it("prefers unscaled offsetWidth over transform-scaled bounding rect width during capture", async () => {
    const preview = sourceCard("<span>scaled card</span>")
    preview.setAttribute("data-share-sticker", "")
    vi.spyOn(preview, "offsetWidth", "get").mockReturnValue(640)
    vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 608, 220))
    const rasterize = vi.fn(async (node: HTMLElement) => {
      expect(node.parentElement?.style.width).toBe("640px")
      return new Blob(["png"], { type: "image/png" })
    })

    await capturePreparedShareImage(preview, FONT_CSS, rasterize)
    expect(rasterize).toHaveBeenCalledTimes(1)
  })

  it("prefers declared data-share-card-width over transform-scaled bounding rect width when offsetWidth is unavailable", async () => {
    const preview = sourceCard("<span>fixed-width card</span>")
    preview.setAttribute("data-share-sticker", "")
    preview.setAttribute("data-share-card-width", "680")
    preview.style.width = "680px"
    vi.spyOn(preview, "offsetWidth", "get").mockReturnValue(0)
    vi.spyOn(preview, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 340, 220))
    const rasterize = vi.fn(async (node: HTMLElement) => {
      expect(node.parentElement?.style.width).toBe("680px")
      return new Blob(["png"], { type: "image/png" })
    })

    await capturePreparedShareImage(preview, FONT_CSS, rasterize)
    expect(rasterize).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ width: 680, scale: 2, backgroundColor: null }),
    )
  })

  it("re-syncs sticker frame and passes final scrollHeight when card grows after preview", async () => {
    const preview = sourceCard("<span>highlighted card</span>")
    preview.setAttribute("data-share-sticker", "")
    const staleFrame = document.createElementNS("http://www.w3.org/2000/svg", "svg")
    staleFrame.setAttribute("data-share-sticker-frame", "")
    staleFrame.setAttribute("width", "640")
    staleFrame.setAttribute("height", "200")
    preview.insertBefore(staleFrame, preview.firstChild)

    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(640)
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(342)
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 200))
    const rasterize = vi.fn(async (node: HTMLElement) => {
      const frame = node.querySelector("[data-share-sticker-frame]")
      expect(frame?.getAttribute("height")).toBe("342")
      expect(frame?.getAttribute("viewBox")).toBe("0 0 640 342")
      return new Blob(["png"], { type: "image/png" })
    })

    await capturePreparedShareImage(preview, FONT_CSS, rasterize)
    expect(rasterize).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ width: 640, height: 342, backgroundColor: null, scale: 2 }),
    )
  })

  it("rejects a ready preview that still contains a URL-backed image", async () => {
    const preview = sourceCard('<img src="https://cdn.example/not-ready.png">')
    const rasterize = vi.fn()

    await expect(capturePreparedShareImage(preview, FONT_CSS, rasterize)).rejects.toMatchObject({
      stage: "rasterize",
    })
    expect(rasterize).not.toHaveBeenCalled()
  })

  it("times out a non-cooperative rasterizer and removes its detached tree", async () => {
    vi.useFakeTimers()
    const preview = sourceCard("<span>ready</span>")
    const rasterize = vi.fn(() => new Promise<Blob | null>(() => {}))
    const pending = capturePreparedShareImage(preview, FONT_CSS, rasterize, { timeoutMs: 25 })
    const assertion = expect(pending).rejects.toMatchObject({
      stage: "rasterize",
      timedOut: true,
    })

    await act(async () => vi.advanceTimersByTimeAsync(25))

    await assertion
    expect(document.querySelector("[data-share-detached-tree]")).toBeNull()
  })

  it("copies highlight, code-block, link, destructive, and popover CSS variables onto the frozen root", async () => {
    const vars = [
      ["--warning", "oklch(0.62 0.11 75)"],
      ["--font-mono", "ui-monospace, monospace"],
      ["--code-block-bg", "#24292e"],
      ["--code-block-fg", "#e1e4e8"],
      ["--code-block-border", "rgba(255, 255, 255, 0.08)"],
      ["--link", "oklch(0.5 0.18 270)"],
      ["--destructive", "oklch(0.577 0.245 27.325)"],
      ["--popover", "oklch(1 0.003 80)"],
      ["--popover-foreground", "oklch(0.18 0.03 230)"],
    ] as const
    for (const [name, value] of vars) {
      document.documentElement.style.setProperty(name, value)
    }
    try {
      const source = sourceCard("<mark data-hl>highlighted</mark>")
      const prepared = await prepare(source)
      const output = document.createElement("div")
      output.innerHTML = prepared.markup
      const frozen = output.firstElementChild as HTMLElement
      for (const [name, value] of vars) {
        expect(frozen.style.getPropertyValue(name)).toBe(value)
      }
    } finally {
      for (const [name] of vars) {
        document.documentElement.style.removeProperty(name)
      }
    }
  })

  it("skips Ma Shan Zheng slice fetches on English share cards while embedding only matching unicode-range slices for CJK brand text", async () => {
    const styleEl = document.createElement("style")
    styleEl.textContent = [
      `@font-face { font-family: "Ma Shan Zheng"; font-style: normal; font-weight: 400; }`,
      `@font-face { font-family: "Ma Shan Zheng"; font-style: normal; font-weight: 400; }`,
    ].join("\n")
    document.head.appendChild(styleEl)
    const sliceDescriptors = [
      {
        src: 'url("/fonts/ma-shan-zheng/5.3.2/files/ma-shan-zheng-116-400-normal.woff2") format("woff2")',
        unicodeRange: "U+798f",
      },
      {
        src: 'url("/fonts/ma-shan-zheng/5.3.2/files/ma-shan-zheng-119-400-normal.woff2") format("woff2")',
        unicodeRange: "U+4e00",
      },
    ]
    Array.from(styleEl.sheet!.cssRules).forEach((rule, index) => {
      const declaration = (rule as CSSFontFaceRule).style
      const original = declaration.getPropertyValue.bind(declaration)
      vi.spyOn(declaration, "getPropertyValue").mockImplementation((name) => {
        if (name === "src") return sliceDescriptors[index]!.src
        if (name === "font-weight") return "400 700"
        if (name === "unicode-range") return sliceDescriptors[index]!.unicodeRange
        return original(name)
      })
    })

    let seenBrandFontDuringExtract = ""
    vi.mocked(createContext).mockImplementation(async (node) => {
      const card = node as HTMLElement
      seenBrandFontDuringExtract = card.querySelector<HTMLElement>("[data-share-brand]")?.style.fontFamily ?? ""
      return { fontCssTexts: new Map([["brand", FONT_CSS]]) } as never
    })
    vi.mocked(domToForeignObjectSvg).mockResolvedValue(document.createElementNS("http://www.w3.org/2000/svg", "svg"))

    try {
      const fetchAsset = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "Content-Type": "font/woff2" },
      }))

      const englishSource = sourceCard("<span>Hello English</span>")
      const englishBrand = englishSource.querySelector<HTMLElement>("[data-share-brand]")!
      englishBrand.style.fontFamily = '"Brand", "Ma Shan Zheng", cursive'

      const englishSession = await prepareShareImageSession(englishSource, {
        fetchAsset,
        waitForPaint: async () => undefined,
      })
      expect(seenBrandFontDuringExtract).toBe('"Brand", cursive')
      expect(fetchAsset).not.toHaveBeenCalled()
      expect(englishSession.fontEmbedCSS).toBe(FONT_CSS)
      expect(englishSession.markup).toContain("Ma Shan Zheng")

      const cjkSource = sourceCard('<span style=\'font-family:"Brand", "Ma Shan Zheng", cursive\'>\u798f Alook</span>')
      const cjkBrand = cjkSource.querySelector<HTMLElement>("[data-share-brand]")!
      cjkBrand.style.fontFamily = '"Brand", "Ma Shan Zheng", cursive'

      const cjkSession = await prepareShareImageSession(cjkSource, {
        fetchAsset,
        waitForPaint: async () => undefined,
      })
      expect(fetchAsset).toHaveBeenCalledTimes(1)
      expect(String(fetchAsset.mock.calls[0]?.[0])).toContain("/fonts/ma-shan-zheng/5.3.2/files/ma-shan-zheng-116-400-normal.woff2")
      expect(cjkSession.fontEmbedCSS).toContain("Ma Shan Zheng")
      expect(cjkSession.fontEmbedCSS).toContain("font-weight:400 700")
      expect(cjkSession.fontEmbedCSS).toContain("data:font/woff2;base64,AQIDBA==")
      expect(cjkSession.fontEmbedCSS).not.toContain("ma-shan-zheng-119")
    } finally {
      styleEl.remove()
    }
  })
})
