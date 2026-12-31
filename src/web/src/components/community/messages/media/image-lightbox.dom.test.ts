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
    React.createElement("button", { "data-dialog-open-change": "true", onClick: () => onOpenChange(true) }),
    React.createElement("button", { "data-dialog-open-change": "false", onClick: () => onOpenChange(false) }),
    React.createElement("button", { "data-dialog-close-complete": "", onClick: () => onOpenChangeComplete(false) }),
    children,
  ),
  DialogContent: ({ children }: { children: React.ReactNode }) => React.createElement("section", null, children),
}))

import { ImageLightbox } from "./image-lightbox"
import { computePaintedImageRect } from "./image-lightbox-layout"
import {
  resetTransferCapabilitiesForTest,
  setTransferCapabilitiesOverrideForTest,
} from "@/lib/transfer"

const DEFAULT_FRAME_RECT = { left: 100, top: 100, width: 400, height: 300, clientWidth: 400, clientHeight: 300 }
type LightboxImageInput = NonNullable<React.ComponentProps<typeof ImageLightbox>["image"]>

const renderLightbox = (image: React.ComponentProps<typeof ImageLightbox>["image"], onClose = vi.fn()) => ({
  renderer: render(React.createElement(ImageLightbox, { image, onClose })),
  onClose,
})
const renderPhoto = (overrides: Partial<LightboxImageInput> = {}, onClose = vi.fn()) =>
  renderLightbox({ originalUrl: "/original", thumbnailUrl: "/thumbnail", name: "photo", ...overrides }, onClose)
const image = (renderer: RenderResult, testId: string) =>
  renderer.container.querySelector<HTMLImageElement>(`[data-testid="${testId}"]`)!
const lightboxStage = (renderer: RenderResult) =>
  renderer.getByTestId(tid.imageLightbox).querySelector<HTMLElement>('[data-alook="image-lightbox-stage"]')!

function renderFramedPhoto(
  overrides: Partial<LightboxImageInput> = {},
  rect: Parameters<typeof mockElementGeometry>[1] = DEFAULT_FRAME_RECT,
) {
  const result = renderPhoto(overrides)
  const frame = result.renderer.getByTestId(tid.imageLightbox)
  mockElementGeometry(frame, rect)
  return { ...result, frame }
}

function deferredVoid() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return {
    promise,
    resolveAndFlush: () =>
      act(async () => {
        resolve()
        await promise
      }),
  }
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

function prepareImage(element: HTMLImageElement, width: number, height: number, decode: () => Promise<void>) {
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
  decode: () => Promise<void> = () => Promise.resolve(),
) {
  prepareImage(element, width, height, decode)
  fireEvent.load(element)
  await act(async () => { await Promise.resolve() })
}

const loadThumbnail = (renderer: RenderResult, width: number, height: number) =>
  loadImage(image(renderer, tid.imageLightboxThumbnail), width, height)

function expectOriginalState(renderer: RenderResult, original: HTMLImageElement, state: "pending" | "ready") {
  expect(original).toHaveAttribute("data-remote-image-state", state)
  if (state === "pending") expect(renderer.getByTestId(tid.imageLightboxOriginalLoading)).toBeVisible()
  else expect(renderer.queryByTestId(tid.imageLightboxOriginalLoading)).not.toBeInTheDocument()
  expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
}

function dispatchWheel(frame: HTMLElement, init: WheelEventInit) {
  const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init })
  fireEvent(frame, wheel)
  return wheel
}

function pointer(frame: HTMLElement, type: string, id: number, x: number, y: number, button = 0) {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button })
  Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: "touch" } })
  fireEvent(frame, event)
}

function dragPointer(
  frame: HTMLElement,
  id: number,
  from: [number, number],
  to: [number, number],
  options: { up?: boolean; button?: number } = {},
) {
  const button = options.button ?? 0
  pointer(frame, "pointerdown", id, from[0], from[1], button)
  pointer(frame, "pointermove", id, to[0], to[1], button)
  if (options.up !== false) pointer(frame, "pointerup", id, to[0], to[1], button)
}

function pinchPointers(
  frame: HTMLElement,
  p1: [[number, number], [number, number]],
  p2: [[number, number], [number, number]],
  releaseBoth = false,
) {
  pointer(frame, "pointerdown", 1, p1[0][0], p1[0][1])
  pointer(frame, "pointerdown", 2, p2[0][0], p2[0][1])
  pointer(frame, "pointermove", 1, p1[1][0], p1[1][1])
  pointer(frame, "pointermove", 2, p2[1][0], p2[1][1])
  if (releaseBoth) {
    pointer(frame, "pointerup", 1, p1[1][0], p1[1][1])
    pointer(frame, "pointerup", 2, p2[1][0], p2[1][1])
  }
}

function installPointerCaptureMock(frame: HTMLElement) {
  const captures = new Set<number>()
  const release = vi.fn((id: number) => captures.delete(id))
  Object.assign(frame, {
    setPointerCapture: (id: number) => captures.add(id),
    hasPointerCapture: (id: number) => captures.has(id),
    releasePointerCapture: release,
  })
  return { captures, release }
}

function installResizeObserverMock() {
  let resize!: ResizeObserverCallback
  const disconnect = vi.fn()
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resize = callback }
    observe = vi.fn()
    disconnect = disconnect
  })
  return { triggerResize: () => act(() => resize([], {} as ResizeObserver)), disconnect }
}

function setTransferCaps(enabled: boolean) {
  setTransferCapabilitiesOverrideForTest({
    copyText: true,
    copyImage: enabled,
    saveImageToPhotos: enabled,
    saveVideoToPhotos: enabled,
    saveToFiles: true,
    shareText: enabled,
    shareFile: enabled,
    maxFileBytes: 100 * 1024 * 1024,
    maxCopyImageBytes: 10 * 1024 * 1024,
    nativeMobileTransfer: enabled,
  })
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
    resetTransferCapabilitiesForTest()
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
    const oldDecode = deferredVoid()
    const { renderer } = renderPhoto({ originalUrl: "/original?v=3&size=640" })
    await loadThumbnail(renderer, 640, 480)
    const thumbnail = image(renderer, tid.imageLightboxThumbnail)
    const old = image(renderer, tid.imageLightboxOriginal)
    prepareImage(old, 640, 480, () => oldDecode.promise)
    fireEvent.load(old)
    fireEvent.error(old)
    expect(old.isConnected).toBe(false)
    expect(renderer.queryByTestId(tid.imageLightboxOriginal)).not.toBeInTheDocument()
    fireEvent(window, new Event("online"))
    const retried = image(renderer, tid.imageLightboxOriginal)
    expect(retried).not.toBe(old)
    expect(retried).toHaveAttribute("src", "/original?v=3&size=640")
    expect(image(renderer, tid.imageLightboxThumbnail)).toBe(thumbnail)

    await oldDecode.resolveAndFlush()
    expect(retried).toHaveAttribute("data-remote-image-state", "pending")
    fireEvent.error(old)
    expect(retried).toHaveAttribute("data-remote-image-state", "pending")
    await loadImage(retried, 640, 480)
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
    expect(renderer.queryByTestId(tid.imageLightboxError)).not.toBeInTheDocument()
    fireEvent(window, new Event("online"))
    expect(image(renderer, tid.imageLightboxOriginal)).toBe(retried)
  })

  it("keeps one region and both known dimension caps through decode", async () => {
    const decode = deferredVoid()
    const { renderer } = renderPhoto({ width: 800, height: 450 })
    const frame = renderer.getByTestId(tid.imageLightbox)
    const thumbnail = image(renderer, tid.imageLightboxThumbnail)
    const original = image(renderer, tid.imageLightboxOriginal)

    expect(frame.style.width).toBe("")
    expect(frame.style.aspectRatio).toBe("")
    expect(thumbnail).toHaveStyle({ maxWidth: "800px", maxHeight: "450px" })
    expect(original).toHaveStyle({ maxWidth: "800px", maxHeight: "450px" })
    expect(frame).toHaveAttribute("data-native-context-menu", "true")
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()
    expect(renderer.getByTestId(tid.imageLightboxLoading)).toHaveTextContent("Loading original image")

    await loadThumbnail(renderer, 200, 112)
    expect(renderer.queryByTestId(tid.imageLightboxLoading)).not.toBeInTheDocument()
    expect(renderer.getByTestId(tid.imageLightboxOriginalLoading)).toHaveTextContent("Loading original…")
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()

    prepareImage(original, 800, 450, () => decode.promise)
    fireEvent.load(original)
    expectOriginalState(renderer, original, "pending")

    await decode.resolveAndFlush()
    expectOriginalState(renderer, original, "ready")

    expect(renderer.getByTestId(tid.imageLightbox)).toBe(frame)
    expect(frame.style.width).toBe("")
    expect(frame.style.aspectRatio).toBe("")
    expect(thumbnail).toHaveStyle({ maxWidth: "800px", maxHeight: "450px" })
    expect(original).toHaveStyle({ maxWidth: "800px", maxHeight: "450px" })
  })

  it("keeps the thumbnail and retries only the failed original", async () => {
    const { renderer } = renderPhoto({ width: 640, height: 480 })
    await loadThumbnail(renderer, 640, 480)
    fireEvent.error(image(renderer, tid.imageLightboxOriginal))

    expect(renderer.queryAllByTestId(tid.imageLightboxOriginal)).toHaveLength(0)
    expect(image(renderer, tid.imageLightboxThumbnail)).toHaveAttribute("src", "/thumbnail")
    expect(renderer.getByTestId(tid.imageLightboxError)).toHaveTextContent("Failed to load original image")
    expect(renderer.getByTestId(tid.imageLightboxRetry)).toHaveTextContent("Retry")

    fireEvent.click(renderer.getByTestId(tid.imageLightboxRetry))
    const retriedOriginal = image(renderer, tid.imageLightboxOriginal)
    expect(retriedOriginal).toHaveAttribute("src", "/original")
    expect(renderer.queryAllByTestId(tid.imageLightboxError)).toHaveLength(0)

    await loadImage(retriedOriginal, 640, 480)
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
  })

  it("learns legacy dimension caps after decode without replacing the region", async () => {
    const decode = deferredVoid()
    const { renderer } = renderPhoto({
      originalUrl: "/legacy-original",
      thumbnailUrl: "/legacy-thumbnail",
      name: "legacy",
    })
    const frame = renderer.getByTestId(tid.imageLightbox)

    expect(frame.style.aspectRatio).toBe("")
    await loadThumbnail(renderer, 200, 100)
    expect(renderer.getByTestId(tid.imageLightbox)).toBe(frame)

    const original = image(renderer, tid.imageLightboxOriginal)
    prepareImage(original, 1000, 500, () => decode.promise)
    fireEvent.load(original)
    expect(original.style.maxWidth).toBe("")
    expectOriginalState(renderer, original, "pending")

    await decode.resolveAndFlush()
    expect(renderer.getByTestId(tid.imageLightbox)).toBe(frame)
    expect(frame.style.width).toBe("")
    expect(frame.style.aspectRatio).toBe("")
    expect(original).toHaveStyle({ maxWidth: "1000px", maxHeight: "500px" })
    expect(image(renderer, tid.imageLightboxThumbnail)).toHaveStyle({ maxWidth: "1000px", maxHeight: "500px" })
    expectOriginalState(renderer, original, "ready")
  })

  it("treats a decode failure like an original load failure", async () => {
    const { renderer } = renderPhoto()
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
    const oldDecode = deferredVoid()
    const { renderer } = renderPhoto({ width: 640, height: 480 })
    await loadThumbnail(renderer, 640, 480)
    const oldOriginal = image(renderer, tid.imageLightboxOriginal)

    prepareImage(oldOriginal, 640, 480, () => oldDecode.promise)
    fireEvent.load(oldOriginal)
    fireEvent.error(oldOriginal)
    fireEvent.click(renderer.getByTestId(tid.imageLightboxRetry))
    const retriedOriginal = image(renderer, tid.imageLightboxOriginal)

    fireEvent.error(oldOriginal)
    expect(renderer.queryAllByTestId(tid.imageLightboxError)).toHaveLength(0)
    expectOriginalState(renderer, retriedOriginal, "pending")

    await oldDecode.resolveAndFlush()
    expectOriginalState(renderer, retriedOriginal, "pending")

    await loadImage(retriedOriginal, 640, 480)
    expectOriginalState(renderer, retriedOriginal, "ready")
  })

  it("shows an explicit original-loading fallback when no thumbnail exists", () => {
    const { renderer } = renderLightbox({ originalUrl: "/original", name: "legacy" })
    expect(renderer.getByTestId(tid.imageLightboxLoading)).toHaveTextContent("Loading original image")
    expect(renderer.getByTestId(tid.imageLightbox).style.aspectRatio).toBe("")
  })

  it("keeps a slow original pending and enables controls after late success", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const { renderer } = renderLightbox({ originalUrl: "/stalled", name: "stalled" })
    const loading = renderer.getByTestId(tid.imageLightboxLoading)

    await act(async () => vi.advanceTimersByTime(30_000))
    expect(renderer.getByTestId(tid.imageLightboxLoading)).toBe(loading)
    expect(renderer.queryByTestId(tid.imageLightboxError)).not.toBeInTheDocument()
    await loadImage(image(renderer, tid.imageLightboxOriginal), 800, 600)
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
    expect(renderer.queryByTestId(tid.imageLightboxLoading)).not.toBeInTheDocument()
  })

  it("enables original controls independently of a pending or late thumbnail", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const { renderer } = renderPhoto({ thumbnailUrl: "/stalled-thumbnail", name: "Photo" })
    await act(async () => vi.advanceTimersByTime(30_000))
    expect(image(renderer, tid.imageLightboxThumbnail)).toHaveAttribute("data-remote-image-state", "pending")
    await loadImage(image(renderer, tid.imageLightboxOriginal), 1200, 600)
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
      const { renderer } = renderPhoto({
        thumbnailUrl: "/cold-thumbnail",
        name: "cold",
        width: 1200,
        height: 630,
      })
      const original = image(renderer, tid.imageLightboxOriginal)

      expect(renderer.getByTestId(tid.imageLightboxLoading)).toBeInTheDocument()
      await loadThumbnail(renderer, 512, 269)

      expect(renderer.queryByTestId(tid.imageLightboxLoading)).not.toBeInTheDocument()
      expectOriginalState(renderer, original, "pending")
      await loadImage(original, 1200, 630)
      expectOriginalState(renderer, original, "ready")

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
  it("navigates zoomed gallery images with unmodified arrows after wheel or button zoom and resets zoom", async () => {
    const { renderer } = renderLightbox({ ...gallery[0], images: gallery })
    let frame = renderer.getByTestId(tid.imageLightbox)
    mockElementGeometry(frame, DEFAULT_FRAME_RECT)
    await loadImage(image(renderer, tid.imageLightboxOriginal), 800, 600, () => Promise.resolve())

    // Wheel-zoom while focus sits on a toolbar button: focus moves to frame and ArrowRight navigates
    const zoomInButton = renderer.getByRole("button", { name: "Zoom in" })
    zoomInButton.focus()
    expect(zoomInButton).toHaveFocus()
    const wheel = dispatchWheel(frame, { clientX: 300, clientY: 250, deltaY: -Math.log(2) / 0.002 })
    expect(wheel.defaultPrevented).toBe(true)
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(2)
    expect(frame).toHaveFocus()

    fireEvent.keyDown(frame, { key: "ArrowRight" })
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
    frame = renderer.getByTestId(tid.imageLightbox)
    expect(frame.dataset.zoomScale).toBe("1")
    expect(frame).toHaveFocus()

    // Button-zoom keeps ArrowRight navigation working even while focus stays on the toolbar button
    mockElementGeometry(frame, DEFAULT_FRAME_RECT)
    await loadImage(image(renderer, tid.imageLightboxOriginal), 800, 600, () => Promise.resolve())
    const secondZoomIn = renderer.getByRole("button", { name: "Zoom in" })
    secondZoomIn.focus()
    fireEvent.click(secondZoomIn)
    expect(frame.dataset.zoomScale).toBe("1.5")
    expect(secondZoomIn).toHaveFocus()

    fireEvent.keyDown(secondZoomIn, { key: "ArrowRight" })
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/c")
    frame = renderer.getByTestId(tid.imageLightbox)
    expect(frame.dataset.zoomScale).toBe("1")
    expect(frame).toHaveFocus()

    // Wheel-zoom on last image then ArrowLeft navigates back and resets zoom
    mockElementGeometry(frame, DEFAULT_FRAME_RECT)
    await loadImage(image(renderer, tid.imageLightboxOriginal), 800, 600, () => Promise.resolve())
    dispatchWheel(frame, { clientX: 300, clientY: 250, deltaY: -Math.log(2) / 0.002 })
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(2)
    fireEvent.keyDown(frame, { key: "ArrowLeft" })
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
    frame = renderer.getByTestId(tid.imageLightbox)
    expect(frame.dataset.zoomScale).toBe("1")
    expect(frame).toHaveFocus()
  })

  it("pans zoomed gallery with Shift+Arrow and unmodified ArrowUp/ArrowDown without navigating", async () => {
    const { renderer } = renderLightbox({ ...gallery[1], images: gallery })
    const frame = renderer.getByTestId(tid.imageLightbox)
    mockElementGeometry(frame, DEFAULT_FRAME_RECT)
    const original = image(renderer, tid.imageLightboxOriginal)
    await loadImage(original, 800, 600, () => Promise.resolve())

    fireEvent.click(renderer.getByRole("button", { name: "Zoom in" }))
    expect(frame.dataset.zoomScale).toBe("1.5")

    fireEvent.keyDown(frame, { key: "ArrowRight", shiftKey: true })
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
    expect(original.style.transform).toBe("translate(-40px, 0px) scale(1.5)")

    fireEvent.keyDown(frame, { key: "ArrowLeft", shiftKey: true })
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1.5)")

    fireEvent.keyDown(frame, { key: "ArrowUp" })
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
    expect(original.style.transform).toBe("translate(0px, 40px) scale(1.5)")

    fireEvent.keyDown(frame, { key: "ArrowDown" })
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1.5)")

    fireEvent.keyDown(frame, { key: "ArrowUp", shiftKey: true })
    expect(original.style.transform).toBe("translate(0px, 40px) scale(1.5)")
    fireEvent.keyDown(frame, { key: "ArrowDown", shiftKey: true })
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1.5)")

    for (const modifier of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }]) {
      const event = new KeyboardEvent("keydown", {
        key: "ArrowRight",
        bubbles: true,
        cancelable: true,
        ...modifier,
      })
      fireEvent(frame, event)
      expect(event.defaultPrevented).toBe(false)
      expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/b")
      expect(original.style.transform).toBe("translate(0px, 0px) scale(1.5)")
    }
  })

  it("clamps zoomed gallery boundary arrows without crashing or erroneously panning", async () => {
    const { renderer } = renderLightbox({ ...gallery[0], images: gallery })
    let frame = renderer.getByTestId(tid.imageLightbox)
    mockElementGeometry(frame, DEFAULT_FRAME_RECT)
    let original = image(renderer, tid.imageLightboxOriginal)
    await loadImage(original, 800, 600, () => Promise.resolve())

    fireEvent.click(renderer.getByRole("button", { name: "Zoom in" }))
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1.5)")

    const leftAtStart = new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })
    fireEvent(frame, leftAtStart)
    expect(leftAtStart.defaultPrevented).toBe(true)
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/a")
    expect(frame.dataset.zoomScale).toBe("1.5")
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1.5)")

    fireEvent.keyDown(frame, { key: "ArrowRight" })
    fireEvent.keyDown(renderer.getByTestId(tid.imageLightbox), { key: "ArrowRight" })
    frame = renderer.getByTestId(tid.imageLightbox)
    mockElementGeometry(frame, DEFAULT_FRAME_RECT)
    original = image(renderer, tid.imageLightboxOriginal)
    await loadImage(original, 800, 600, () => Promise.resolve())

    fireEvent.click(renderer.getByRole("button", { name: "Zoom in" }))
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1.5)")

    const rightAtEnd = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })
    fireEvent(frame, rightAtEnd)
    expect(rightAtEnd.defaultPrevented).toBe(true)
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/c")
    expect(frame.dataset.zoomScale).toBe("1.5")
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1.5)")
  })

  it("pans zoomed single-image previews with unmodified arrow keys in all four directions", async () => {
    const { frame, original } = await readyPreview()
    fireEvent.keyDown(frame, { key: "+" })
    expect(frame.dataset.zoomScale).toBe("1.5")

    fireEvent.keyDown(frame, { key: "ArrowRight" })
    expect(original.style.transform).toBe("translate(-40px, 0px) scale(1.5)")
    fireEvent.keyDown(frame, { key: "ArrowLeft" })
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1.5)")
    fireEvent.keyDown(frame, { key: "ArrowUp" })
    expect(original.style.transform).toBe("translate(0px, 40px) scale(1.5)")
    fireEvent.keyDown(frame, { key: "ArrowDown" })
    expect(original.style.transform).toBe("translate(0px, 0px) scale(1.5)")
  })

  it("announces accurate keyboard instructions in gallery and single-image aria-labels", () => {
    const multi = renderLightbox({ ...gallery[0], images: gallery })
    expect(multi.renderer.getByTestId(tid.imageLightbox)).toHaveAttribute(
      "aria-label",
      "Image preview. Use left and right arrows to change image, plus and minus to zoom, "
      + "Shift plus arrow keys or up and down arrows to pan, and zero to fit.",
    )
    multi.renderer.unmount()

    const single = renderLightbox(gallery[0])
    expect(single.renderer.getByTestId(tid.imageLightbox)).toHaveAttribute(
      "aria-label",
      "Image preview. Use plus and minus to zoom, arrow keys to pan, and zero to fit.",
    )
  })
  it("swipes fitted images left to next and right to previous, clamps at ends, and ignores short drags, pinches, or cancellations", async () => {
    const { renderer, onClose } = renderLightbox({ ...gallery[0], images: gallery })
    let frame = renderer.getByTestId(tid.imageLightbox)
    dragPointer(frame, 1, [200, 200], [300, 205])
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/a")
    dragPointer(frame, 1, [300, 200], [270, 200])
    expect(image(renderer, tid.imageLightboxOriginal)).toHaveAttribute("src", "/a")
    dragPointer(frame, 1, [300, 200], [200, 205])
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
    dragPointer(frame, 1, [200, 200], [300, 205])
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
    const result = renderFramedPhoto({
      originalUrl: "/zoom-original",
      thumbnailUrl: "/zoom-thumbnail",
      name: "detail",
      ...(legacy ? {} : { width, height }),
    })
    const original = image(result.renderer, tid.imageLightboxOriginal)
    await loadImage(original, width, height)
    return { ...result, original }
  }

  it("zooms around the wheel pointer without moving the frame or zooming the page", async () => {
    const { frame, original, renderer } = await readyPreview()
    const frameStyle = frame.getAttribute("style")
    const wheel = dispatchWheel(frame, { clientX: 400, clientY: 250, deltaY: -Math.log(2) / 0.002 })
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
    const { captures, release } = installPointerCaptureMock(frame)
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    dragPointer(frame, 1, [300, 250], [2000, 1800], { up: false })
    expect(original.style.transform).toBe("translate(1700px, 1550px) scale(2)")
    pointer(frame, "pointerup", 1, 2000, 1800)
    expect(release).toHaveBeenCalledWith(1)
    expect(captures.size).toBe(0)
    pointer(frame, "pointermove", 1, 100, 100)
    expect(original.style.transform).toBe("translate(1700px, 1550px) scale(2)")
    fireEvent.click(renderer.getByRole("button", { name: "Fit image" }))
    dragPointer(frame, 2, [300, 250], [500, 400], { up: false, button: 2 })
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
    dragPointer(frame, 1, [300, 250], [2000, 1800], { up: false })
    expect(original.style.transform).toBe("translate(1700px, 1550px) scale(2)")
    pointer(frame, "pointermove", 1, -2000, -1800)
    expect(original.style.transform).toBe("translate(-2300px, -2050px) scale(2)")
  })

  it("pinches with two pointers, continues panning with one, and stops on cancellation", async () => {
    const { frame, original } = await readyPreview()
    pinchPointers(frame, [[250, 250], [200, 250]], [[350, 250], [400, 250]])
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
    dragPointer(frame, 1, [300, 250], [800, 750])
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
    const wheel = dispatchWheel(frame, { deltaY: -100 })
    expect(wheel.defaultPrevented).toBe(false)
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()
    expect(renderer.getByTestId(tid.imageLightboxLoading)).toBeVisible()
    expect(renderer.queryByTestId(tid.imageLightboxOriginalLoading)).not.toBeInTheDocument()
    expect(renderer.getByRole("button", { name: "Close image preview" })).toBeEnabled()
    fireEvent.error(image(renderer, tid.imageLightboxOriginal))
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()
    expect(renderer.queryByTestId(tid.imageLightboxOriginalLoading)).not.toBeInTheDocument()
    expect(renderer.getByTestId(tid.imageLightboxRetry)).toBeVisible()
  })

  it("preserves free pan on resize, cancels its drag, and disconnects on close", async () => {
    const { triggerResize, disconnect } = installResizeObserverMock()
    const { frame, original, renderer } = await readyPreview()
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    dragPointer(frame, 1, [300, 250], [1000, 1000], { up: false })
    mockElementGeometry(frame, { left: 100, top: 100, width: 200, height: 150 })
    triggerResize()
    expect(original.style.transform).toBe("translate(700px, 750px) scale(2)")
    pointer(frame, "pointermove", 1, 1200, 1200)
    expect(original.style.transform).toBe("translate(700px, 750px) scale(2)")
    renderer.unmount()
    expect(disconnect).toHaveBeenCalledOnce()
    const wheel = dispatchWheel(frame, { deltaY: -100 })
    expect(wheel.defaultPrevented).toBe(false)
  })

  it("preserves portrait pan after an orientation change without reloading the image", async () => {
    const { triggerResize } = installResizeObserverMock()
    const { frame, original, renderer } = await readyPreview(100, 400)
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    dragPointer(frame, 1, [300, 250], [1000, 1000], { up: false })
    expect(original.style.transform).toBe("translate(700px, 750px) scale(2)")
    mockElementGeometry(frame, { left: 100, top: 100, width: 600, height: 200 })
    triggerResize()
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

    dragPointer(frame, 1, [300, 250], [160, 250])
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

    dragPointer(frame, 1, [300, 250], [303, 252], { up: false })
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
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
    )
    try {
      const { renderer } = renderLightbox({ ...gallery[0], images: gallery })
      const expectDownload = async (label: string, url: string, download: string, index: number) => {
        fireEvent.click(renderer.getByRole("button", { name: label }))
        await waitFor(() => expect(anchorClick).toHaveBeenCalledTimes(index + 1))
        expect(fetchMock).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: "same-origin" }))
        expect(anchorClick.mock.contexts[index]).toMatchObject({ href: "blob:lightbox-image", download })
      }
      await expectDownload("Download first", "/a", "first", 0)
      fireEvent.click(renderer.getByRole("button", { name: "Next image" }))
      await expectDownload("Download second", "/b", "second", 1)
      expect(createObjectUrl).toHaveBeenCalledTimes(2)
      expect(revokeObjectUrl).not.toHaveBeenCalled()
    } finally {
      createObjectUrl.mockRestore()
      revokeObjectUrl.mockRestore()
      anchorClick.mockRestore()
      fetchMock.mockRestore()
    }
  })

  it("unlocks progressive zoom, pan, wheel, pinch, double-click, keyboard, and toolbar controls on thumbnail while showing the loading pill", async () => {
    const { renderer, frame } = renderFramedPhoto({
      originalUrl: "/slow-original",
      thumbnailUrl: "/fast-thumbnail",
      name: "progressive",
      width: 1200,
      height: 800,
    })

    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeDisabled()
    expect(renderer.getByRole("button", { name: "Zoom out" })).toBeDisabled()
    expect(renderer.getByRole("button", { name: "Fit image" })).toBeDisabled()
    expect(frame.tabIndex).toBe(-1)
    expect(frame.style.touchAction).toBe("")
    expect(renderer.getByTestId(tid.imageLightboxLoading)).toBeVisible()

    await loadThumbnail(renderer, 300, 200)

    const pill = renderer.getByTestId(tid.imageLightboxOriginalLoading)
    expect(pill).toBeVisible()
    expect(pill).toHaveTextContent("Loading original…")
    expect(pill).toHaveAttribute("role", "status")
    expect(pill).toHaveAttribute("aria-live", "polite")
    expect(pill).toHaveClass("pointer-events-none", "alook-lightbox-chrome")
    expect(renderer.queryByTestId(tid.imageLightboxLoading)).not.toBeInTheDocument()

    expect(frame.tabIndex).toBe(0)
    expect(frame).toHaveClass("cursor-grab")
    expect(frame.style.touchAction).toBe("none")
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
    expect(renderer.getByRole("button", { name: "Zoom out" })).toBeEnabled()
    expect(renderer.getByRole("button", { name: "Fit image" })).toBeDisabled()

    const thumbnail = image(renderer, tid.imageLightboxThumbnail)

    // Toolbar Zoom in / Fit / Zoom out
    fireEvent.click(renderer.getByRole("button", { name: "Zoom in" }))
    expect(frame.dataset.zoomScale).toBe("1.5")
    expect(renderer.getByRole("button", { name: "Fit image" })).toBeEnabled()
    fireEvent.click(renderer.getByRole("button", { name: "Zoom out" }))
    expect(frame.dataset.zoomScale).toBe("1")

    // Wheel zoom around pointer
    const wheel = dispatchWheel(frame, { clientX: 400, clientY: 250, deltaY: -Math.log(2) / 0.002 })
    expect(wheel.defaultPrevented).toBe(true)
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(2)
    expect(thumbnail.style.transform).toBe("translate(-100px, 0px) scale(2)")

    // Double-click resets when zoomed, then zooms to 2x at center
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    expect(frame.dataset.zoomScale).toBe("1")
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    expect(frame.dataset.zoomScale).toBe("2")

    // Pointer pan on thumbnail
    dragPointer(frame, 1, [300, 250], [350, 280])
    expect(thumbnail.style.transform).toBe("translate(50px, 30px) scale(2)")

    // Keyboard pan, zoom, and fit
    fireEvent.keyDown(frame, { key: "ArrowRight" })
    expect(thumbnail.style.transform).toBe("translate(10px, 30px) scale(2)")
    fireEvent.keyDown(frame, { key: "+" })
    expect(frame.dataset.zoomScale).toBe("3")
    fireEvent.keyDown(frame, { key: "0" })
    expect(thumbnail.style.transform).toBe("translate(0px, 0px) scale(1)")

    // Two-finger pinch zoom on thumbnail
    pinchPointers(frame, [[250, 250], [200, 250]], [[350, 250], [400, 250]], true)
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(2)
  })

  it("swaps HD original in place without resetting zoom, dropping an active drag, or replaying open flight", async () => {
    const originRect = { left: 20, top: 30, width: 120, height: 90 }
    const { renderer, frame } = renderFramedPhoto({
      key: "swap:0",
      originalUrl: "/hd-original",
      thumbnailUrl: "/hd-thumbnail",
      name: "swap-photo",
      width: 1200,
      height: 900,
      originRect,
    })
    const stage = lightboxStage(renderer)
    const animate = vi.fn(
      () => ({ cancel: vi.fn(), addEventListener: vi.fn(), finished: Promise.resolve() }) as unknown as Animation,
    )
    stage.animate = animate
    const { captures, release } = installPointerCaptureMock(frame)

    await loadThumbnail(renderer, 300, 225)
    expect(animate).toHaveBeenCalledTimes(1)
    expect(renderer.getByTestId(tid.imageLightboxOriginalLoading)).toBeVisible()

    const thumbnail = image(renderer, tid.imageLightboxThumbnail)
    const original = image(renderer, tid.imageLightboxOriginal)
    expect(thumbnail).toHaveClass("opacity-100", "pointer-events-auto")
    expect(original).toHaveClass("opacity-0", "pointer-events-none")

    // Zoom and begin an active drag on the thumbnail
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    dragPointer(frame, 9, [300, 250], [360, 290], { up: false })
    expect(captures.has(9)).toBe(true)
    expect(thumbnail.style.transform).toBe("translate(60px, 40px) scale(2)")

    // Original finishes loading & decoding mid-drag
    await loadImage(original, 1200, 900)

    expect(renderer.queryByTestId(tid.imageLightboxOriginalLoading)).not.toBeInTheDocument()
    expect(original).toHaveClass("opacity-100", "pointer-events-auto")
    expect(thumbnail).toHaveClass("opacity-0", "pointer-events-none")
    expect(frame.dataset.zoomScale).toBe("2")
    expect(original.style.transform).toBe("translate(60px, 40px) scale(2)")
    expect(animate).toHaveBeenCalledTimes(1)
    expect(captures.has(9)).toBe(true)
    expect(release).not.toHaveBeenCalled()

    // Continuing the same active drag keeps panning smoothly
    pointer(frame, "pointermove", 9, 390, 310)
    expect(original.style.transform).toBe("translate(90px, 60px) scale(2)")
    pointer(frame, "pointerup", 9, 390, 310)
    expect(release).toHaveBeenCalledWith(9)
  })

  it("compensates scale for zoomed or panned legacy images without metadata dimensions while keeping fitted cap learning", async () => {
    const frameBounds = { left: 0, top: 0, width: 1000, height: 800, clientWidth: 1000, clientHeight: 800 }

    // 1. Zoomed + panned small legacy image keeps identical painted rect after original reveals dimensions
    const zoomed = renderFramedPhoto(
      { originalUrl: "/legacy-small-original", thumbnailUrl: "/legacy-small-thumbnail", name: "legacy-small" },
      frameBounds,
    )

    await loadThumbnail(zoomed.renderer, 200, 100)
    fireEvent.doubleClick(zoomed.frame, { clientX: 500, clientY: 400 })
    dragPointer(zoomed.frame, 1, [500, 400], [550, 370])
    expect(image(zoomed.renderer, tid.imageLightboxThumbnail).style.transform).toBe("translate(50px, -30px) scale(2)")

    const beforeRect = computePaintedImageRect({
      frame: frameBounds,
      natural: { width: 200, height: 100 },
      maxDimensions: undefined,
      view: { scale: 2, x: 50, y: -30 },
    })!

    const original = image(zoomed.renderer, tid.imageLightboxOriginal)
    await loadImage(original, 300, 150)

    expect(original).toHaveStyle({ maxWidth: "300px", maxHeight: "150px" })
    const afterScale = Number(zoomed.frame.dataset.zoomScale)
    expect(afterScale).toBeCloseTo(2 * (1000 / 300), 5)
    expect(original.style.transform).toBe(`translate(50px, -30px) scale(${afterScale})`)

    const afterRect = computePaintedImageRect({
      frame: frameBounds,
      natural: { width: 300, height: 150 },
      maxDimensions: { width: 300, height: 150 },
      view: { scale: afterScale, x: 50, y: -30 },
    })!
    expect(afterRect.left).toBeCloseTo(beforeRect.left, 4)
    expect(afterRect.top).toBeCloseTo(beforeRect.top, 4)
    expect(afterRect.width).toBeCloseTo(beforeRect.width, 4)
    expect(afterRect.height).toBeCloseTo(beforeRect.height, 4)
    zoomed.renderer.unmount()

    // 2. Fitted legacy small image (scale === 1, x === 0, y === 0) still learns maxWidth/maxHeight at scale 1
    const fitted = renderFramedPhoto(
      {
        originalUrl: "/legacy-small-fitted-original",
        thumbnailUrl: "/legacy-small-fitted-thumbnail",
        name: "legacy-small-fitted",
      },
      frameBounds,
    )
    await loadThumbnail(fitted.renderer, 200, 100)
    await loadImage(image(fitted.renderer, tid.imageLightboxOriginal), 300, 150)

    expect(fitted.frame.dataset.zoomScale).toBe("1")
    expect(image(fitted.renderer, tid.imageLightboxOriginal)).toHaveStyle({ maxWidth: "300px", maxHeight: "150px" })
  })

  it("keeps the thumbnail zoomable on original error and preserves view across Retry until original loads", async () => {
    const { renderer, onClose, frame } = renderFramedPhoto({
      originalUrl: "/flaky-original",
      thumbnailUrl: "/stable-thumbnail",
      name: "flaky",
      width: 800,
      height: 600,
    })

    await loadThumbnail(renderer, 400, 300)
    fireEvent.click(renderer.getByRole("button", { name: "Zoom in" }))
    dragPointer(frame, 1, [300, 250], [380, 225])
    expect(image(renderer, tid.imageLightboxThumbnail).style.transform).toBe("translate(80px, -25px) scale(1.5)")

    // Original errors out: thumbnail stays zoomable/pannable alongside error retry bar
    fireEvent.error(image(renderer, tid.imageLightboxOriginal))
    expect(renderer.queryByTestId(tid.imageLightboxOriginalLoading)).not.toBeInTheDocument()
    expect(renderer.getByTestId(tid.imageLightboxError)).toBeVisible()
    expect(renderer.getByRole("button", { name: "Zoom in" })).toBeEnabled()
    expect(renderer.getByRole("button", { name: "Zoom out" })).toBeEnabled()
    expect(renderer.getByRole("button", { name: "Fit image" })).toBeEnabled()
    expect(image(renderer, tid.imageLightboxThumbnail).style.transform).toBe("translate(80px, -25px) scale(1.5)")

    // User keeps zooming and panning while errored
    fireEvent.click(renderer.getByRole("button", { name: "Zoom in" }))
    const expectedScale = 1.5 * 1.5
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(expectedScale)
    const zoomedErroredTransform = image(renderer, tid.imageLightboxThumbnail).style.transform

    // Clicking the error bar or Retry keeps lightbox open, preserves view, and restores loading pill
    fireEvent.click(renderer.getByTestId(tid.imageLightboxError))
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(renderer.getByTestId(tid.imageLightboxRetry))
    expect(onClose).not.toHaveBeenCalled()
    expect(renderer.queryByTestId(tid.imageLightboxError)).not.toBeInTheDocument()
    expect(renderer.getByTestId(tid.imageLightboxOriginalLoading)).toBeVisible()
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(expectedScale)
    expect(image(renderer, tid.imageLightboxThumbnail).style.transform).toBe(zoomedErroredTransform)

    // Retried original loads in place with identical view
    const retriedOriginal = image(renderer, tid.imageLightboxOriginal)
    await loadImage(retriedOriginal, 800, 600)
    expect(renderer.queryByTestId(tid.imageLightboxOriginalLoading)).not.toBeInTheDocument()
    expect(Number(frame.dataset.zoomScale)).toBeCloseTo(expectedScale)
    expect(retriedOriginal.style.transform).toBe(zoomedErroredTransform)
  })

  it("hit-tests backdrop clicks against the painted zoomed thumbnail while original is pending", async () => {
    const { renderer, onClose, frame } = renderFramedPhoto({
      originalUrl: "/pending-backdrop-original",
      thumbnailUrl: "/ready-backdrop-thumbnail",
      name: "portrait-thumb",
      width: 100,
      height: 400,
    })

    await loadThumbnail(renderer, 100, 400)
    const thumbnail = image(renderer, tid.imageLightboxThumbnail)
    // At 1x in 400x300 frame (center 300,250), painted width = 75 (x: 262.5..337.5). Zoom to 2x -> width = 150 (x: 225..375).
    fireEvent.doubleClick(frame, { clientX: 300, clientY: 250 })
    expect(frame.dataset.zoomScale).toBe("2")

    // Inside zoomed thumbnail (x=240 is outside 1x width 262.5..337.5, inside 2x width 225..375) -> stays open
    fireEvent.click(thumbnail, { clientX: 240, clientY: 250 })
    expect(onClose).not.toHaveBeenCalled()

    // Outside zoomed thumbnail (x=150) -> closes
    fireEvent.click(thumbnail, { clientX: 150, clientY: 250 })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("adapts lightbox toolbar actions to platform capabilities with zero dead buttons", () => {
    setTransferCaps(false)
    const { renderer: webLimited } = renderLightbox({ originalUrl: "/pic.png", name: "pic.png" })
    expect(webLimited.queryByTestId(tid.lightboxCopyImage)).not.toBeInTheDocument()
    expect(webLimited.queryByTestId(tid.lightboxSavePhotos)).not.toBeInTheDocument()
    expect(webLimited.queryByTestId(tid.lightboxShare)).not.toBeInTheDocument()
    expect(webLimited.getByRole("button", { name: "Download pic.png" })).toBeInTheDocument()
    webLimited.unmount()

    setTransferCaps(true)
    const { renderer: mobile } = renderLightbox({ originalUrl: "/pic.png", name: "pic.png" })
    expect(mobile.getByTestId(tid.lightboxCopyImage)).toHaveAttribute("aria-label", "Copy pic.png")
    expect(mobile.getByTestId(tid.lightboxSavePhotos)).toHaveAttribute("aria-label", "Save photo pic.png")
    expect(mobile.getByTestId(tid.lightboxShare)).toHaveAttribute("aria-label", "Share pic.png")
    expect(mobile.queryByRole("button", { name: /^(Save file|Download) pic\.png$/ })).not.toBeInTheDocument()
    const closeBtn = mobile.getByRole("button", { name: "Close image preview" })
    expect(closeBtn.previousElementSibling).toHaveAttribute("data-slot", "separator")
    expect(closeBtn.previousElementSibling).toHaveAttribute("data-orientation", "vertical")
    mobile.unmount()

    setTransferCapabilitiesOverrideForTest({
      copyText: true,
      copyImage: true,
      saveImageToPhotos: false,
      saveVideoToPhotos: false,
      saveToFiles: true,
      shareText: true,
      shareFile: true,
      maxFileBytes: 100 * 1024 * 1024,
      maxCopyImageBytes: 10 * 1024 * 1024,
      nativeMobileTransfer: true,
    })
    const { renderer: mobileFallback } = renderLightbox({ originalUrl: "/pic.png", name: "pic.png" })
    expect(mobileFallback.queryByTestId(tid.lightboxSavePhotos)).not.toBeInTheDocument()
    expect(mobileFallback.getByRole("button", { name: "Save file pic.png" })).toBeInTheDocument()
  })

  it("wires Copy, Save photo, Share, and download cancel/error actions on the lightbox toolbar", async () => {
    setTransferCaps(true)
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]), {
        status: 200,
        headers: { "content-type": "image/png" },
      }))
      .mockRejectedValue(new Error("network down"))
    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mobile_transfer_capabilities") {
        return {
          saveToPhotos: true,
          saveVideoToPhotos: true,
          saveToFiles: true,
          shareOut: true,
          copyImage: true,
        }
      }
      if (cmd === "file_save_begin") return { attemptId: (args!.payload as { attemptId: string }).attemptId }
      if (cmd === "file_save_write_chunk") {
        const p = args!.payload as { attemptId: string; sequence: number; offset: number; data: string }
        return {
          attemptId: p.attemptId,
          sequence: p.sequence + 1,
          bytes: p.offset + Buffer.from(p.data, "base64").byteLength,
        }
      }
      if (cmd === "file_save_commit_action") {
        const p = args!.payload as { attemptId: string; bytes: number }
        return {
          attemptId: p.attemptId,
          status: "saved",
          name: "pic.png",
          mime: "image/png",
          bytes: p.bytes,
          sha256: "a".repeat(64),
          destination: "photos",
        }
      }
      return undefined
    })
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: { core: { invoke } } })
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone")
    const { renderer } = renderLightbox({ originalUrl: "/pic.png", name: "pic.png" })

    // Trigger Save photo success, Copy, and Share toolbar handlers
    fireEvent.click(renderer.getByTestId(tid.lightboxSavePhotos))
    await waitFor(() => expect(renderer.getByTestId(tid.lightboxSavePhotos))
      .toHaveAttribute("aria-label", "Saved pic.png to Photos"))
    fireEvent.click(renderer.getByTestId(tid.lightboxCopyImage))
    await waitFor(() => expect(renderer.getByTestId(tid.lightboxCopyImage)).toBeEnabled())
    fireEvent.click(renderer.getByTestId(tid.lightboxShare))
    await waitFor(() => expect(renderer.getByTestId(tid.lightboxShare)).toBeEnabled())
    expect(renderer.queryByRole("button", { name: /^(Save file|Download) pic\.png$/ })).not.toBeInTheDocument()
    Reflect.deleteProperty(window, "__TAURI__")
    renderer.unmount()

    // Fallback without Save to Photos renders Save file and supports cancel + error recovery
    setTransferCapabilitiesOverrideForTest({
      copyText: true,
      copyImage: true,
      saveImageToPhotos: false,
      saveVideoToPhotos: false,
      saveToFiles: true,
      shareText: true,
      shareFile: true,
      maxFileBytes: 100 * 1024 * 1024,
      maxCopyImageBytes: 10 * 1024 * 1024,
      nativeMobileTransfer: true,
    })
    const { renderer: fallback } = renderLightbox({ originalUrl: "/pic.png", name: "pic.png" })
    let resolveDownload!: (res: Response) => void
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveDownload = resolve }),
    )
    const dlBtn = fallback.getByRole("button", { name: "Save file pic.png" })
    fireEvent.click(dlBtn)
    await waitFor(() => expect(fallback.getByRole("button", { name: "Cancel pic.png" })).toBeInTheDocument())
    fireEvent.click(fallback.getByRole("button", { name: "Cancel pic.png" }))
    resolveDownload(new Response("ok"))
    await waitFor(() => expect(fallback.getByRole("button", { name: "Save file pic.png" })).toBeInTheDocument())

    fireEvent.click(fallback.getByRole("button", { name: "Save file pic.png" }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
  })

  it("emits media_preview.open pointerdown-to-paint E2E and split spans for image_lightbox", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const { startMediaPreviewOpen } = await import("@/lib/community/analytics/overlay-open-spans")
    const analytics = captureAnalyticsBeaconEvents()

    try {
      startMediaPreviewOpen("image_lightbox", "/span-photo.png", { pointerDown: true })
      const { renderer } = renderLightbox({ originalUrl: "/span-photo.png", name: "span-photo.png" })
      await loadImage(image(renderer, tid.imageLightboxOriginal), 800, 600)
      await act(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined))))
      })
      const events = await analytics.flushAndRead()
      expect(events.some((e) => (
        e.name === "media_preview.open" && e.surface === "image_lightbox" && e.outcome === "ok"
      ))).toBe(true)
      expect(events.some((e) => e.name === "ui.span.fetch" && e.surface === "media_preview.open")).toBe(true)
      expect(events.some((e) => e.name === "ui.span.paint_gpu" && e.surface === "media_preview.open")).toBe(true)
      expect(JSON.stringify(events)).not.toContain("span-photo.png")
      renderer.unmount()
    } finally {
      analytics.restore()
    }
  })

})
