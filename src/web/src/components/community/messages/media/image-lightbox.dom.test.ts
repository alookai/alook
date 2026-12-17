import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { act, fireEvent, mockElementGeometry, waitFor, type RenderResult } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children, onOpenChange, onOpenChangeComplete }: {
    children: React.ReactNode
    onOpenChange: (open: boolean) => void
    onOpenChangeComplete: (open: boolean) => void
  }) => React.createElement("div", { "data-testid": "dialog-mock" },
    React.createElement("button", {
      "data-dialog-open-change": "true",
      onClick: () => onOpenChange(true),
    }),
    React.createElement("button", {
      "data-dialog-open-change": "false",
      onClick: () => onOpenChange(false),
    }),
    React.createElement("button", {
      "data-dialog-close-complete": "",
      onClick: () => onOpenChangeComplete(false),
    }),
    children,
  ),
  DialogContent: ({ children }: { children: React.ReactNode }) => React.createElement("section", null, children),
}))

import { ImageLightbox } from "./image-lightbox"

function renderLightbox(image: React.ComponentProps<typeof ImageLightbox>["image"], onClose = vi.fn()) {
  return { renderer: render(React.createElement(ImageLightbox, { image, onClose })), onClose }
}

function image(renderer: RenderResult, testId: string): HTMLImageElement {
  return renderer.container.querySelector<HTMLImageElement>(`[data-testid="${testId}"]`)!
}

function lightboxStage(renderer: RenderResult) {
  return renderer.getByTestId(tid.imageLightbox).querySelector<HTMLElement>('[data-alook="image-lightbox-stage"]')!
}

function holdClose(stage: HTMLElement) {
  let finish!: () => void
  let cancel!: () => void
  const finished = new Promise<void>((resolve, reject) => {
    finish = resolve
    cancel = () => reject(new DOMException("Cancelled", "AbortError"))
  })
  const animate = vi.fn(() => ({ finished, cancel: vi.fn() }) as unknown as Animation)
  stage.animate = animate
  return { animate, finish, cancel }
}

function prepareImage(
  element: HTMLImageElement,
  width: number,
  height: number,
  decode: () => Promise<void>,
) {
  Object.defineProperties(element, {
    decode: { configurable: true, value: decode },
    naturalHeight: { configurable: true, value: height },
    naturalWidth: { configurable: true, value: width },
  })
}

async function loadImage(
  element: HTMLImageElement,
  width: number,
  height: number,
  decode: () => Promise<void>,
) {
  prepareImage(element, width, height, decode)
  fireEvent.load(element)
  await act(async () => {
    await Promise.resolve()
  })
}

async function loadThumbnail(renderer: RenderResult, width: number, height: number) {
  await loadImage(image(renderer, tid.imageLightboxThumbnail), width, height, () => Promise.resolve())
}

describe("ImageLightbox", () => {
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    })
    vi.stubGlobal("cancelAnimationFrame", vi.fn())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("enables cached-original controls immediately without decode or a scheduled reveal", () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode")
    const decode = vi.fn(() => new Promise<void>(() => {}))
    Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: decode })
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true)
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(1000)
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(500)
    const schedule = vi.fn()
    vi.stubGlobal("requestAnimationFrame", schedule)
    try {
      for (let mount = 0; mount < 2; mount++) {
        const { renderer } = renderLightbox({ originalUrl: "/cached-original", thumbnailUrl: "/cached-thumbnail", name: "cached" })
        expect(renderer.queryByTestId(tid.imageLightboxLoading)).not.toBeInTheDocument()
        expect(image(renderer, tid.imageLightboxOriginal)).toHaveStyle({ maxWidth: "1000px", maxHeight: "500px" })
        expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
        renderer.unmount()
      }
      expect(decode).not.toHaveBeenCalled()
      expect(schedule).not.toHaveBeenCalled()
    } finally {
      if (descriptor) Object.defineProperty(HTMLImageElement.prototype, "decode", descriptor)
      else delete (HTMLImageElement.prototype as Partial<HTMLImageElement>).decode
    }
  })

  it("recreates a failed original on online after its old node is removed and fences the old decode", async () => {
    let finish!: () => void
    const oldDecode = new Promise<void>((resolve) => { finish = resolve })
    const { renderer } = renderLightbox({ originalUrl: "/original?v=3&size=640", thumbnailUrl: "/thumbnail", name: "photo" })
    await loadThumbnail(renderer, 640, 480)
    const thumbnail = image(renderer, tid.imageLightboxThumbnail)
    const old = image(renderer, tid.imageLightboxOriginal)
    prepareImage(old, 640, 480, () => oldDecode)
    fireEvent.load(old)
    fireEvent.error(old)
    expect(old.isConnected).toBe(false)
    expect(renderer.queryByTestId(tid.imageLightboxOriginal)).not.toBeInTheDocument()
    fireEvent(window, new Event("online"))
    const retried = image(renderer, tid.imageLightboxOriginal)
    expect(retried).not.toBe(old)
    expect(retried).toHaveAttribute("src", "/original?v=3&size=640")
    expect(image(renderer, tid.imageLightboxThumbnail)).toBe(thumbnail)

    await act(async () => { finish(); await oldDecode })
    expect(retried).toHaveAttribute("data-remote-image-state", "pending")
    fireEvent.error(old)
    expect(retried).toHaveAttribute("data-remote-image-state", "pending")
    await loadImage(retried, 640, 480, () => Promise.resolve())
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
    expect(renderer.queryByTestId(tid.imageLightboxError)).not.toBeInTheDocument()
    fireEvent(window, new Event("online"))
    expect(image(renderer, tid.imageLightboxOriginal)).toBe(retried)
  })

  it("keeps one region and both known dimension caps through decode", async () => {
    let resolveDecode!: () => void
    const decodePromise = new Promise<void>((resolve) => { resolveDecode = resolve })
    const { renderer } = renderLightbox({
      originalUrl: "/original",
      thumbnailUrl: "/thumbnail",
      name: "photo",
      width: 800,
      height: 450,
    })
    const frame = renderer.getByTestId(tid.imageLightbox)
    const thumbnail = image(renderer, tid.imageLightboxThumbnail)
    const original = image(renderer, tid.imageLightboxOriginal)

    expect(frame.style.width).toBe("")
    expect(frame.style.aspectRatio).toBe("")
    expect(thumbnail).toHaveStyle({ maxWidth: "800px", maxHeight: "450px" })
    expect(original).toHaveStyle({ maxWidth: "800px", maxHeight: "450px" })
    expect(frame).toHaveAttribute("data-native-context-menu", "true")

    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()

    expect(renderer.getByTestId(tid.imageLightboxLoading))
      .toHaveTextContent("Loading original image")

    await loadThumbnail(renderer, 200, 112)

    prepareImage(original, 800, 450, () => decodePromise)
    fireEvent.load(original)
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()

    await act(async () => {
      resolveDecode()
      await decodePromise
    })
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()

    expect(renderer.getByTestId(tid.imageLightbox)).toBe(frame)
    expect(frame.style.width).toBe("")
    expect(frame.style.aspectRatio).toBe("")
    expect(thumbnail).toHaveStyle({ maxWidth: "800px", maxHeight: "450px" })
    expect(original).toHaveStyle({ maxWidth: "800px", maxHeight: "450px" })
  })

  it("keeps the thumbnail and retries only the failed original", async () => {
    const { renderer } = renderLightbox({
      originalUrl: "/original",
      thumbnailUrl: "/thumbnail",
      name: "photo",
      width: 640,
      height: 480,
    })
    await loadThumbnail(renderer, 640, 480)
    fireEvent.error(image(renderer, tid.imageLightboxOriginal))

    expect(renderer.queryAllByTestId(tid.imageLightboxOriginal)).toHaveLength(0)
    expect(image(renderer, tid.imageLightboxThumbnail)).toHaveAttribute("src", "/thumbnail")

    expect(renderer.getByTestId(tid.imageLightboxError))
      .toHaveTextContent("Failed to load original image")
    expect(renderer.getByTestId(tid.imageLightboxRetry)).toHaveTextContent("Retry")

    fireEvent.click(renderer.getByTestId(tid.imageLightboxRetry))
    const retriedOriginal = image(renderer, tid.imageLightboxOriginal)
    expect(retriedOriginal).toHaveAttribute("src", "/original")
    expect(renderer.queryAllByTestId(tid.imageLightboxError)).toHaveLength(0)

    await loadImage(retriedOriginal, 640, 480, () => Promise.resolve())
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
  })

  it("learns legacy dimension caps after decode without replacing the region", async () => {
    let resolveDecode!: () => void
    const decodePromise = new Promise<void>((resolve) => { resolveDecode = resolve })
    const { renderer } = renderLightbox({
      originalUrl: "/legacy-original",
      thumbnailUrl: "/legacy-thumbnail",
      name: "legacy",
    })
    const frame = renderer.getByTestId(tid.imageLightbox)

    expect(frame.style.aspectRatio).toBe("")
    await loadThumbnail(renderer, 200, 100)
    expect(renderer.getByTestId(tid.imageLightbox)).toBe(frame)

    const original = image(renderer, tid.imageLightboxOriginal)
    prepareImage(original, 1000, 500, () => decodePromise)
    fireEvent.load(original)
    expect(original.style.maxWidth).toBe("")
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()

    await act(async () => {
      resolveDecode()
      await decodePromise
    })
    expect(renderer.getByTestId(tid.imageLightbox)).toBe(frame)
    expect(frame.style.width).toBe("")
    expect(frame.style.aspectRatio).toBe("")
    expect(original).toHaveStyle({ maxWidth: "1000px", maxHeight: "500px" })
    expect(image(renderer, tid.imageLightboxThumbnail)).toHaveStyle({ maxWidth: "1000px", maxHeight: "500px" })
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
  })

  it("treats a decode failure like an original load failure", async () => {
    const { renderer } = renderLightbox({
      originalUrl: "/original",
      thumbnailUrl: "/thumbnail",
      name: "photo",
    })
    await loadThumbnail(renderer, 640, 480)
    await loadImage(
      image(renderer, tid.imageLightboxOriginal),
      640,
      480,
      () => Promise.reject(new Error("decode failed")),
    )
    expect(renderer.getByTestId(tid.imageLightboxError)).toBeInTheDocument()

  })

  it("ignores late load, decode, and error callbacks from a retried attempt", async () => {
    let resolveOldDecode!: () => void
    const oldDecode = new Promise<void>((resolve) => { resolveOldDecode = resolve })
    const { renderer } = renderLightbox({
      originalUrl: "/original",
      thumbnailUrl: "/thumbnail",
      name: "photo",
      width: 640,
      height: 480,
    })
    await loadThumbnail(renderer, 640, 480)
    const oldOriginal = image(renderer, tid.imageLightboxOriginal)

    prepareImage(oldOriginal, 640, 480, () => oldDecode)
    fireEvent.load(oldOriginal)
    fireEvent.error(oldOriginal)
    fireEvent.click(renderer.getByTestId(tid.imageLightboxRetry))
    const retriedOriginal = image(renderer, tid.imageLightboxOriginal)

    fireEvent.error(oldOriginal)
    expect(renderer.queryAllByTestId(tid.imageLightboxError)).toHaveLength(0)
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()

    await act(async () => {
      resolveOldDecode()
      await oldDecode
    })
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()

    await loadImage(retriedOriginal, 640, 480, () => Promise.resolve())
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
  })

  it("shows an explicit original-loading fallback when no thumbnail exists", () => {
    const { renderer } = renderLightbox({ originalUrl: "/original", name: "legacy" })
    expect(renderer.getByTestId(tid.imageLightboxLoading))
      .toHaveTextContent("Loading original image")
    expect(renderer.getByTestId(tid.imageLightbox).style.aspectRatio).toBe("")
  })

  it("keeps a slow original pending and enables controls after late success", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const { renderer } = renderLightbox({ originalUrl: "/stalled", name: "stalled" })
    const loading = renderer.getByTestId(tid.imageLightboxLoading)

    await act(async () => vi.advanceTimersByTime(30_000))
    expect(renderer.getByTestId(tid.imageLightboxLoading)).toBe(loading)
    expect(renderer.queryByTestId(tid.imageLightboxError)).not.toBeInTheDocument()
    await loadImage(image(renderer, tid.imageLightboxOriginal), 800, 600, () => Promise.resolve())
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
    expect(renderer.queryByTestId(tid.imageLightboxLoading)).not.toBeInTheDocument()
  })

  it("enables original controls independently of a pending or late thumbnail", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const { renderer } = renderLightbox({ originalUrl: "/original", thumbnailUrl: "/stalled-thumbnail", name: "Photo" })
    await act(async () => vi.advanceTimersByTime(30_000))
    expect(image(renderer, tid.imageLightboxThumbnail)).toHaveAttribute("data-remote-image-state", "pending")
    await loadImage(image(renderer, tid.imageLightboxOriginal), 1200, 600, () => Promise.resolve())
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
    expect(image(renderer, tid.imageLightboxThumbnail)).toHaveAttribute("data-remote-image-state", "pending")
    expect(renderer.queryByTestId(tid.imageLightboxLoading)).not.toBeInTheDocument()
    await loadThumbnail(renderer, 512, 256)

    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
  })

  it("settles cold-thumbnail then original readiness without a scheduled reveal", async () => {
    const schedule = vi.fn()
    vi.stubGlobal("requestAnimationFrame", schedule)
    vi.stubGlobal("cancelAnimationFrame", vi.fn())

    try {
      const { renderer } = renderLightbox({
        originalUrl: "/original",
        thumbnailUrl: "/cold-thumbnail",
        name: "cold",
        width: 1200,
        height: 630,
      })
      const frame = () => renderer.getByTestId(tid.imageLightbox)
      const original = image(renderer, tid.imageLightboxOriginal)

      expect(renderer.getByTestId(tid.imageLightboxLoading)).toBeInTheDocument()
      await loadThumbnail(renderer, 512, 269)

      expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()
      await loadImage(original, 1200, 630, () => Promise.resolve())
      expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()

      expect(schedule).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("preserves the dialog close callback", () => {
    const { renderer, onClose } = renderLightbox({ originalUrl: "/original", name: "photo" })
    fireEvent.click(renderer.container.querySelector('[data-dialog-open-change="true"]')!)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(renderer.container.querySelector('[data-dialog-open-change="false"]')!)
    expect(onClose).toHaveBeenCalledOnce()
  })

  const gallery = [
    { key: "a:0", originalUrl: "/a", name: "first" },
    { key: "a:1", originalUrl: "/b", name: "second" },
    { key: "b:0", originalUrl: "/c", name: "third" },
  ]

  it.each([
    { target: "same key", index: 0, outcome: "finish" },
    { target: "same key", index: 0, outcome: "cancel" },
    { target: "different image", index: 1, outcome: "finish" },
    { target: "different image", index: 1, outcome: "cancel" },
  ])("keeps a reopened $target visible after a stale $outcome", async ({ index, outcome }) => {
    const originRect = { left: 10, top: 20, width: 80, height: 60 }
    const first = { ...gallery[0]!, originRect }
    const next = { ...gallery[index]!, originRect }
    const onClose = vi.fn()
    const viewer = (photo: typeof first) => React.createElement(React.Fragment, null,
      React.createElement("div", { "data-lightbox-source": first.key, "data-testid": "first-source" }),
      React.createElement("div", { "data-lightbox-source": gallery[1]!.key, "data-testid": "second-source" }),
      React.createElement(ImageLightbox, { image: photo, onClose }),
    )
    const renderer = render(viewer(first))
    const firstSource = renderer.getByTestId("first-source")
    const nextSource = renderer.getByTestId(index === 0 ? "first-source" : "second-source")
    const close = () => fireEvent.click(renderer.getByRole("button", { name: "Close image preview" }))
    const oldStage = lightboxStage(renderer)
    const oldImage = image(renderer, tid.imageLightboxOriginal)
    await loadImage(oldImage, 800, 600, () => Promise.resolve())
    mockElementGeometry(firstSource, originRect)
    mockElementGeometry(renderer.getByTestId(tid.imageLightbox), { left: 0, top: 0, width: 1000, height: 800 })
    const stale = holdClose(oldStage)
    close()
    expect(stale.animate).toHaveBeenCalledOnce()
    expect(firstSource.style.opacity).toBe("0")
    expect(onClose).not.toHaveBeenCalled()

    renderer.rerender(viewer(next))
    expect(nextSource.style.opacity).toBe("0")
    await loadImage(image(renderer, tid.imageLightboxOriginal), 800, 600, () => Promise.resolve())
    await act(async () => {
      if (outcome === "finish") stale.finish()
      else stale.cancel()
    })

    const stage = lightboxStage(renderer)
    const original = image(renderer, tid.imageLightboxOriginal)
    expect(stage).not.toBe(oldStage)
    expect(original).not.toBe(oldImage)
    expect(stage).toBeVisible()
    expect(original).toHaveAttribute("src", next.originalUrl)
    expect(original).toHaveAttribute("data-remote-image-state", "ready")
    expect(original).toBeVisible()
    expect(renderer.getByRole("toolbar", { name: "Image controls" })).not.toHaveAttribute("data-closing")
    expect(nextSource.style.opacity).toBe("0")
    if (index !== 0) expect(firstSource.style.opacity).toBe("")
    expect(onClose).not.toHaveBeenCalled()

    const current = holdClose(stage)
    close()
    close()
    expect(current.animate).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { current.finish() })
    expect(onClose).toHaveBeenCalledOnce()
    expect(stage.style.opacity).toBe("0")
    expect(nextSource.style.opacity).toBe("")
  })

  it("does not hide a cancelled stage and reopens the same object before dialog exit completes", async () => {
    const photo = { ...gallery[0]!, originRect: { left: 10, top: 20, width: 80, height: 60 } }
    const { renderer, onClose } = renderLightbox(photo)
    const stage = lightboxStage(renderer)
    const flight = holdClose(stage)
    fireEvent.click(renderer.getByRole("button", { name: "Close image preview" }))
    expect(flight.animate).toHaveBeenCalledOnce()
    await act(async () => { flight.cancel() })
    expect(stage.style.opacity).toBe("")
    expect(onClose).toHaveBeenCalledOnce()
    renderer.rerender(React.createElement(ImageLightbox, { image: null, onClose }))
    expect(lightboxStage(renderer)).toBe(stage)
    renderer.rerender(React.createElement(ImageLightbox, { image: photo, onClose }))
    fireEvent.click(renderer.container.querySelector("[data-dialog-close-complete]")!)
    expect(lightboxStage(renderer)).not.toBe(stage)
    expect(lightboxStage(renderer)).toBeVisible()
    expect(renderer.getByRole("toolbar", { name: "Image controls" })).not.toHaveAttribute("data-closing")
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("opens the selected image, switches in order, and stops at both ends", () => {
    const { renderer, onClose } = renderLightbox({ ...gallery[1], images: gallery })
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
    fireEvent.click(renderer.getByRole("button", { name: "Previous image" }))
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/a")
    expect(renderer.getByRole("button", { name: "Previous image" })).toBeDisabled()
    fireEvent.click(renderer.getByRole("button", { name: "Next image" }))
    fireEvent.click(renderer.getByRole("button", { name: "Next image" }))
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/c")
    expect(renderer.getByRole("status", { name: "Image 3 of 3" })).toBeVisible()
    expect(renderer.getByRole("button", { name: "Next image" })).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
  })
  it("hides navigation for a standalone image", () => {
    const { renderer } = renderLightbox(gallery[0])
    expect(renderer.queryByRole("button", { name: "Next image" })).toBeNull()
  })
  it("supports consecutive keyboard navigation while originals load", () => {
    const { renderer } = renderLightbox({ ...gallery[0], images: gallery })
    let frame = renderer.getByTestId(tid.imageLightbox)
    frame.focus()
    fireEvent.keyDown(frame, { key: "ArrowRight" })
    frame = renderer.getByTestId(tid.imageLightbox)
    expect(frame).toHaveFocus()
    fireEvent.keyDown(frame, { key: "ArrowRight" })
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/c")
  })
  it("preserves zoomed keyboard pan and resets zoom when the image changes", async () => {
    const { renderer } = renderLightbox({ ...gallery[0], images: gallery })
    const frame = renderer.getByTestId(tid.imageLightbox)
    mockElementGeometry(frame, { left: 100, top: 100, width: 400, height: 300 })
    await loadImage(image(renderer, tid.imageLightboxOriginal), 800, 600, () => Promise.resolve())
    fireEvent.click(renderer.getByRole("button", { name: "Zoom in" }))
    fireEvent.keyDown(frame, { key: "ArrowRight" })
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/a")
    expect(frame.dataset.zoomScale).toBe("1.5")
    fireEvent.click(renderer.getByRole("button", { name: "Next image" }))
    expect(renderer.getByTestId(tid.imageLightbox).dataset.zoomScale).toBe("1")
  })
  it("swipes fitted images left to next and right to previous, clamps at ends, and ignores short drags, pinches, or cancellations", async () => {
    const { renderer, onClose } = renderLightbox({ ...gallery[0], images: gallery })
    let frame = renderer.getByTestId(tid.imageLightbox)
    pointer(frame, "pointerdown", 1, 200, 200)
    pointer(frame, "pointermove", 1, 300, 205)
    pointer(frame, "pointerup", 1, 300, 205)
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/a")
    pointer(frame, "pointerdown", 1, 300, 200)
    pointer(frame, "pointermove", 1, 270, 200)
    pointer(frame, "pointerup", 1, 270, 200)
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/a")
    pointer(frame, "pointerdown", 1, 300, 200)
    pointer(frame, "pointermove", 1, 200, 205)
    pointer(frame, "pointerup", 1, 200, 205)
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
    frame = renderer.getByTestId(tid.imageLightbox)
    pointer(frame, "pointerdown", 1, 300, 200)
    pointer(frame, "pointerdown", 2, 350, 200)
    pointer(frame, "pointermove", 1, 200, 200)
    pointer(frame, "pointerup", 1, 200, 200)
    pointer(frame, "pointerup", 2, 350, 200)
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
    pointer(frame, "pointerdown", 1, 300, 200)
    pointer(frame, "pointercancel", 1, 200, 200)
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
    pointer(frame, "pointerdown", 1, 200, 200)
    pointer(frame, "pointermove", 1, 300, 205)
    pointer(frame, "pointerup", 1, 300, 205)
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/a")
    expect(onClose).not.toHaveBeenCalled()
  })
  it("can leave an errored image and ignores the previous image's late load", () => {
    const { renderer } = renderLightbox({ ...gallery[0], images: gallery })
    const old = image(renderer, tid.imageLightboxOriginal)
    fireEvent.error(old)
    expect(renderer.getByTestId(tid.imageLightboxError)).toBeVisible()
    fireEvent.click(renderer.getByRole("button", { name: "Next image" }))
    fireEvent.load(old)
    expect(renderer.queryByTestId(tid.imageLightboxError)).toBeNull()
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
  })

  async function readyPreview(width = 800, height = 600, legacy = false) {
    const result = renderLightbox({ originalUrl: "/zoom-original", thumbnailUrl: "/zoom-thumbnail", name: "detail", ...(legacy ? {} : { width, height }) })
    const frame = result.renderer.getByTestId(tid.imageLightbox)
    mockElementGeometry(frame, { left: 100, top: 100, width: 400, height: 300, clientWidth: 400, clientHeight: 300 })
    await loadImage(image(result.renderer, tid.imageLightboxOriginal), width, height, () => Promise.resolve())
    return { ...result, frame, original: image(result.renderer, tid.imageLightboxOriginal) }
  }

  function pointer(frame: HTMLElement, type: string, id: number, x: number, y: number, button = 0) {
    const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button })
    Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: "touch" } })
    fireEvent(frame, event)
  }

  it("zooms around the wheel pointer without moving the frame or zooming the page", async () => {
    const { frame, original, renderer } = await readyPreview()
    const frameStyle = frame.getAttribute("style")
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, clientX: 400, clientY: 250, deltaY: -Math.log(2) / 0.002 })
    fireEvent(frame, wheel)
    expect(wheel.defaultPrevented).toBe(true)
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(2)
    expect(original.style.transform).toBe("translate(-100px, 0px) scale(2)")
    expect(image(renderer, tid.imageLightboxThumbnail).style.transform).toBe(original.style.transform)
    expect(frame.getAttribute("style")).toBe(frameStyle)
    expect(original).toHaveAttribute("draggable", "false")
    expect(frame.style.touchAction).toBe("none")
  })

  it("allows dragging beyond the image region and ignores a right-button drag", async () => {
    const { frame, original, renderer } = await readyPreview()
    const captures = new Set<number>()
    const release = vi.fn((id: number) => captures.delete(id))
    Object.assign(frame, {
      setPointerCapture: (id: number) => captures.add(id),
      hasPointerCapture: (id: number) => captures.has(id),
      releasePointerCapture: release,
    })
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    pointer(frame, "pointerdown", 1, 300, 250)
    pointer(frame, "pointermove", 1, 2000, 1800)
    expect(original.style.transform).toBe("translate(1700px, 1550px) scale(2)")
    pointer(frame, "pointerup", 1, 2000, 1800)
    expect(release).toHaveBeenCalledWith(1)
    expect(captures.size).toBe(0)
    pointer(frame, "pointermove", 1, 100, 100)
    expect(original.style.transform).toBe("translate(1700px, 1550px) scale(2)")
    fireEvent.click(renderer.getByRole("button", { name: "Fit image" }))
    pointer(frame, "pointerdown", 2, 300, 250, 2)
    pointer(frame, "pointermove", 2, 500, 400, 2)
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1)")
  })

  it.each([
    { name: "portrait", width: 100, height: 400 },
    { name: "landscape", width: 400, height: 100 },
    { name: "small image", width: 80, height: 40 },
    { name: "legacy portrait", width: 100, height: 400, legacy: true },
  ])("freely pans a $name without fitted-bitmap bounds", async ({ width, height, legacy }) => {
    const { frame, original } = await readyPreview(width, height, legacy)
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    pointer(frame, "pointerdown", 1, 300, 250)
    pointer(frame, "pointermove", 1, 2000, 1800)
    expect(original.style.transform).toBe("translate(1700px, 1550px) scale(2)")
    pointer(frame, "pointermove", 1, -2000, -1800)
    expect(original.style.transform).toBe("translate(-2300px, -2050px) scale(2)")
  })

  it("pinches with two pointers, continues panning with one, and stops on cancellation", async () => {
    const { frame, original } = await readyPreview()
    pointer(frame, "pointerdown", 1, 250, 250)
    pointer(frame, "pointerdown", 2, 350, 250)
    pointer(frame, "pointermove", 1, 200, 250)
    pointer(frame, "pointermove", 2, 400, 250)
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(2)
    expect(original.style.transform).toBe("translate(0px, 0px) scale(2)")
    pointer(frame, "pointerup", 1, 200, 250)
    pointer(frame, "pointermove", 2, 450, 280)
    expect(original.style.transform).toBe("translate(50px, 30px) scale(2)")
    pointer(frame, "pointercancel", 2, 450, 280)
    pointer(frame, "pointermove", 2, 2000, 2000)
    expect(original.style.transform).toBe("translate(50px, 30px) scale(2)")
  })

  it("shrinks below fit and zooms beyond eight while keeping fit and close accessible", async () => {
    const { frame, renderer, onClose } = await readyPreview()
    fireEvent.wheel(frame, { cancelable: true, clientX: 300, clientY: 250, deltaY: -Math.log(16) / 0.005, ctrlKey: true })
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(16)
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
    fireEvent.wheel(frame, { cancelable: true, clientX: 300, clientY: 250, deltaY: Math.log(64) / 0.005, ctrlKey: true })
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(0.25)
    expect(renderer.getByRole("button", { name: "Zoom out" })).toBeEnabled()
    fireEvent.click(renderer.getByRole("button", { name: "Fit image" }))
    expect(frame.dataset.zoomScale).toBe("1")
    expect(renderer.getByRole("button", { name: "Zoom out" })).toBeEnabled()
    fireEvent.click(renderer.getByRole("button", { name: "Zoom out" }))
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(2 / 3)
    fireEvent.click(renderer.getByRole("button", { name: "Zoom in" }))
    expect(frame.dataset.zoomScale).toBe("1")
    for (let step = 0; step < 6; step++) fireEvent.click(renderer.getByRole("button", { name: "Zoom in" }))
    expect(Number(frame.dataset.zoomScale)).toBeGreaterThan(8)
    fireEvent.click(renderer.getByRole("button", { name: "Close image preview" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("recovers a freely translated fit and ignores nonrepresentable zoom transforms", async () => {
    const { frame, original, renderer } = await readyPreview()
    pointer(frame, "pointerdown", 1, 300, 250)
    pointer(frame, "pointermove", 1, 800, 750)
    pointer(frame, "pointerup", 1, 800, 750)
    expect(original.style.transform).toBe("translate(500px, 500px) scale(1)")
    expect(renderer.getByRole("button", { name: "Fit image" })).toBeEnabled()
    fireEvent.click(renderer.getByRole("button", { name: "Fit image" }))
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1)")
    expect(renderer.getByRole("button", { name: "Fit image" })).toBeDisabled()
    for (const deltaY of [-1e10, 1e10]) {
      fireEvent.wheel(frame, { cancelable: true, deltaY, ctrlKey: true })
      expect(original.style.transform).toBe("translate(0px, 0px) scale(1)")
    }
    fireEvent.keyDown(frame, { key: "-" })
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(2 / 3)
    fireEvent.doubleClick(frame)
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1)")
  })

  it("supports keyboard zoom and pan, double-click reset, and a fresh view for a new image", async () => {
    const { frame, original, renderer } = await readyPreview()
    fireEvent.keyDown(frame, { key: "+" })
    fireEvent.keyDown(frame, { key: "ArrowRight" })
    expect(original.style.transform).toBe("translate(-40px, 0px) scale(1.5)")
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })
    fireEvent(frame, tab)
    expect(tab.defaultPrevented).toBe(false)
    expect(original.style.transform).toBe("translate(-40px, 0px) scale(1.5)")
    fireEvent.doubleClick(frame)
    expect(frame.dataset.zoomScale).toBe("1")
    fireEvent.keyDown(frame, { key: "+" })
    fireEvent.keyDown(frame, { key: "0" })
    expect(frame.dataset.zoomScale).toBe("1")
    fireEvent.keyDown(frame, { key: "+" })
    renderer.rerender(React.createElement(ImageLightbox, { image: { originalUrl: "/next-original", name: "next", width: 800, height: 600 }, onClose: vi.fn() }))
    expect(renderer.getByTestId(tid.imageLightbox).dataset.zoomScale).toBe("1")
  })

  it("does not intercept wheel or enable zoom until the original is decoded", async () => {
    const { renderer } = renderLightbox({ originalUrl: "/pending-original", name: "pending" })
    const frame = renderer.getByTestId(tid.imageLightbox)
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 })
    fireEvent(frame, wheel)
    expect(wheel.defaultPrevented).toBe(false)
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()
    expect(renderer.getByRole("button", { name: "Close image preview" })).toBeEnabled()
    fireEvent.error(image(renderer, tid.imageLightboxOriginal))
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()
    expect(renderer.getByTestId(tid.imageLightboxRetry)).toBeVisible()
  })

  it("preserves free pan on resize, cancels its drag, and disconnects on close", async () => {
    let resize!: ResizeObserverCallback
    const disconnect = vi.fn()
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resize = callback }
      observe = vi.fn()
      disconnect = disconnect
    })
    const { frame, original, renderer } = await readyPreview()
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    pointer(frame, "pointerdown", 1, 300, 250)
    pointer(frame, "pointermove", 1, 1000, 1000)
    mockElementGeometry(frame, { left: 100, top: 100, width: 200, height: 150 })
    act(() => resize([], {} as ResizeObserver))
    expect(original.style.transform).toBe("translate(700px, 750px) scale(2)")
    pointer(frame, "pointermove", 1, 1200, 1200)
    expect(original.style.transform).toBe("translate(700px, 750px) scale(2)")
    renderer.unmount()
    expect(disconnect).toHaveBeenCalledOnce()
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 })
    fireEvent(frame, wheel)
    expect(wheel.defaultPrevented).toBe(false)
  })

  it("preserves portrait pan after an orientation change without reloading the image", async () => {
    let resize!: ResizeObserverCallback
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resize = callback }
      observe = vi.fn()
      disconnect = vi.fn()
    })
    const { frame, original, renderer } = await readyPreview(100, 400)
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    pointer(frame, "pointerdown", 1, 300, 250)
    pointer(frame, "pointermove", 1, 1000, 1000)
    expect(original.style.transform).toBe("translate(700px, 750px) scale(2)")
    mockElementGeometry(frame, { left: 100, top: 100, width: 600, height: 200 })
    act(() => resize([], {} as ResizeObserver))
    expect(original.style.transform).toBe("translate(700px, 750px) scale(2)")
    expect(image(renderer, tid.imageLightboxOriginal)).toBe(original)
    expect(original).toHaveAttribute("data-remote-image-state", "ready")
    expect(original).toHaveAttribute("src", "/zoom-original")
    pointer(frame, "pointermove", 1, -2000, -1800)
    expect(original.style.transform).toBe("translate(700px, 750px) scale(2)")
    fireEvent.click(renderer.getByRole("button", { name: "Fit image" }))
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1)")
  })

  it("closes when clicking non-image backdrop or letterbox space, but stays open when clicking the painted image, controls, or dragging", async () => {
    const { frame, original, renderer, onClose } = await readyPreview(100, 400)

    fireEvent.click(original, { clientX: 300, clientY: 250 })
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(renderer.getByRole("toolbar", { name: "Image controls" }))
    expect(onClose).not.toHaveBeenCalled()

    pointer(frame, "pointerdown", 1, 300, 250)
    pointer(frame, "pointermove", 1, 160, 250)
    pointer(frame, "pointerup", 1, 160, 250)
    fireEvent.click(frame, { clientX: 160, clientY: 250 })
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(renderer.getByRole("button", { name: "Fit image" }))

    fireEvent.click(original, { clientX: 160, clientY: 250 })
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(frame.parentElement!, { clientX: 120, clientY: 40 })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it("restores native image callout/selection, preserves stationary long-press holds, and does not close after contextmenu", async () => {
    const { frame, original, renderer, onClose } = await readyPreview(800, 600)
    const thumbnail = image(renderer, tid.imageLightboxThumbnail)

    expect(original).toHaveClass("select-auto", "[-webkit-touch-callout:default]")
    expect(thumbnail).toHaveClass("select-auto", "[-webkit-touch-callout:default]")
    expect(original.style.userSelect).toBe("auto")
    expect(frame).toHaveAttribute("data-native-context-menu", "true")

    pointer(frame, "pointerdown", 1, 300, 250)
    pointer(frame, "pointermove", 1, 303, 252)
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1)")

    const context = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 303, clientY: 252 })
    fireEvent(original, context)
    expect(context.defaultPrevented).toBe(false)

    pointer(frame, "pointerup", 1, 303, 252)
    fireEvent.click(frame, { clientX: 120, clientY: 120 })
    expect(onClose).not.toHaveBeenCalled()
  })

  it("downloads the active lightbox image from the toolbar and updates across gallery navigation", async () => {
    const createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:lightbox-image")
    const revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([137, 80, 78, 71]), {
      status: 200,
      headers: { "content-type": "image/png" },
    }))
    try {
      const { renderer } = renderLightbox({ ...gallery[0], images: gallery })
      const downloadBtn = renderer.getByRole("button", { name: "Download first" })

      fireEvent.click(downloadBtn)
      await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(1))
      expect(fetchMock).toHaveBeenCalledWith("/a", expect.objectContaining({ credentials: "same-origin" }))
      expect(anchorClick.mock.contexts[0]).toMatchObject({ href: "blob:lightbox-image", download: "first" })

      fireEvent.click(renderer.getByRole("button", { name: "Next image" }))
      const nextDownloadBtn = renderer.getByRole("button", { name: "Download second" })

      fireEvent.click(nextDownloadBtn)
      await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(2))
      expect(fetchMock).toHaveBeenCalledWith("/b", expect.objectContaining({ credentials: "same-origin" }))
      expect(anchorClick.mock.contexts[1]).toMatchObject({ href: "blob:lightbox-image", download: "second" })
      expect(createObjectUrl).toHaveBeenCalledTimes(2)
      expect(revokeObjectUrl).not.toHaveBeenCalled()
    } finally {
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
      anchorClick.mockRestore()
      fetchMock.mockRestore()
    }
  })

})
