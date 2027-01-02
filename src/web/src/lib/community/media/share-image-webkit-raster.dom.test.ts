import { afterEach, describe, expect, it, vi } from "vitest"

const loadMediaMock = vi.hoisted(() => vi.fn())

vi.mock("modern-screenshot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("modern-screenshot")>()
  return {
    ...actual,
    loadMedia: loadMediaMock,
  }
})

import {
  createShareRasterizeOptions,
  forceSyncShareImageNode,
  isWebKitShareBrowser,
  rasterizeWebKitSingleSvg,
  setSyncShareImageDecoding,
  throwIfAborted,
} from "./share-image-webkit-raster"

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAF"
  + "AAH/iZk9HQAAAABJRU5ErkJggg=="

afterEach(() => {
  vi.restoreAllMocks()
  loadMediaMock.mockReset()
  document.body.innerHTML = ""
})

describe("share-image-webkit-raster", () => {
  it("forces sync decoding and eager loading on HTMLImageElement and cross-realm IMG nodes only", () => {
    const img = document.createElement("img")
    img.setAttribute("decoding", "async")
    img.setAttribute("loading", "lazy")

    forceSyncShareImageNode(img)

    expect(img.decoding).toBe("sync")
    expect(img.getAttribute("decoding")).toBe("sync")
    expect(img.loading).toBe("eager")
    expect(img.getAttribute("loading")).toBe("eager")

    const attrs = new Map<string, string>()
    const crossRealmImg = {
      nodeType: 1,
      tagName: "img",
      decoding: "async",
      loading: "lazy",
      setAttribute(name: string, value: string) {
        attrs.set(name, value)
      },
    }
    forceSyncShareImageNode(crossRealmImg as unknown as Node)
    expect(crossRealmImg.decoding).toBe("sync")
    expect(crossRealmImg.loading).toBe("eager")
    expect(attrs.get("decoding")).toBe("sync")
    expect(attrs.get("loading")).toBe("eager")

    const div = document.createElement("div")
    forceSyncShareImageNode(div)
    expect(div.hasAttribute("decoding")).toBe(false)
    expect(div.hasAttribute("loading")).toBe(false)

    const text = document.createTextNode("plain")
    forceSyncShareImageNode(text)

    const decodingOnly = document.createElement("img")
    decodingOnly.setAttribute("decoding", "async")
    setSyncShareImageDecoding(decodingOnly)
    expect(decodingOnly.decoding).toBe("sync")
    expect(decodingOnly.getAttribute("decoding")).toBe("sync")
    expect(decodingOnly.hasAttribute("loading")).toBe(false)
  })

  it("detects WebKit browsers and builds shared rasterize options with onCloneEachNode", () => {
    expect(isWebKitShareBrowser(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    )).toBe(true)
    expect(isWebKitShareBrowser(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/146.0 Safari/537.36",
    )).toBe(false)
    expect(isWebKitShareBrowser(
      "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/146.0 Mobile Safari/537.36",
    )).toBe(false)

    const wkOpts = createShareRasterizeOptions({
      width: 320,
      height: 180,
      scale: 2,
      backgroundColor: "#ffffff",
      fontEmbedCSS: "",
      timeoutMs: 15_000,
      isWebKit: true,
    })
    expect(wkOpts.onCloneEachNode).toBe(forceSyncShareImageNode)
    expect(wkOpts.features).toEqual({ fixSvgXmlDecode: false })

    const chromiumOpts = createShareRasterizeOptions({
      width: 320,
      height: 180,
      scale: 2,
      backgroundColor: null,
      fontEmbedCSS: "",
      timeoutMs: 15_000,
      isWebKit: false,
    })
    expect(chromiumOpts.onCloneEachNode).toBe(forceSyncShareImageNode)
    expect(chromiumOpts.features).toBeUndefined()

    const aborted = new AbortController()
    aborted.abort()
    expect(() => throwIfAborted(aborted.signal)).toThrow("Share image capture aborted")
    expect(() => throwIfAborted(undefined)).not.toThrow()
  })

  it("serializes cloned foreignObject images with decoding=sync and loading=eager via real XMLSerializer", async () => {
    const card = document.createElement("div")
    card.style.width = "320px"
    card.style.height = "160px"
    card.innerHTML = [
      `<img data-case="async-lazy" src="${TINY_PNG_DATA_URL}" decoding="async" loading="lazy" alt="a">`,
      `<img data-case="auto" src="${TINY_PNG_DATA_URL}" decoding="auto" alt="b">`,
      `<img data-case="omitted" src="${TINY_PNG_DATA_URL}" alt="c">`,
    ].join("")
    document.body.appendChild(card)
    for (const img of card.querySelectorAll("img")) {
      Object.defineProperty(img, "complete", { value: true, configurable: true })
      Object.defineProperty(img, "naturalWidth", { value: 1, configurable: true })
      Object.defineProperty(img, "naturalHeight", { value: 1, configurable: true })
    }

    let serializedSvg = ""
    loadMediaMock.mockImplementation(async (dataUrl: string) => {
      serializedSvg = decodeURIComponent(dataUrl.replace(/^data:image\/svg\+xml;charset=utf-8,/, ""))
      return { decode: vi.fn().mockResolvedValue(undefined) } as unknown as HTMLImageElement
    })

    const outBlob = new Blob(["png-bytes"], { type: "image/png" })
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,")
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      fillStyle: "",
      fillRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => cb(outBlob))
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })

    const result = await rasterizeWebKitSingleSvg(card, {
      width: 320,
      height: 160,
      scales: [2],
      backgroundColor: "#ffffff",
      fontEmbedCSS: "",
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    })

    expect(result).toBe(outBlob)
    expect(loadMediaMock).toHaveBeenCalledTimes(1)
    expect(serializedSvg).not.toContain('decoding="async"')
    expect(serializedSvg).not.toContain('decoding="auto"')
    expect(serializedSvg).not.toContain('loading="lazy"')

    const parsed = new DOMParser().parseFromString(serializedSvg, "image/svg+xml")
    const imgs = [...parsed.querySelectorAll("img")]
    expect(imgs).toHaveLength(3)
    for (const img of imgs) {
      expect(img.getAttribute("decoding")).toBe("sync")
      expect(img.getAttribute("loading")).toBe("eager")
    }
  })
})
