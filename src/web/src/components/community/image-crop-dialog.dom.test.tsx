import { useEffect } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { toast } from "sonner"
import { fireEvent, mockElementGeometry, render, screen, waitFor } from "@/test/react-dom-harness"
import { canStartSwipe } from "@/components/ui/swipe-gesture-policy"
import * as imageCrop from "@/lib/community/media/image-crop"

let isMobile = false

vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => isMobile,
}))

type CropArea = { x: number; y: number; width: number; height: number }

vi.mock("react-easy-crop", () => ({
  default: function MockCropper({
    zoom,
    onCropComplete,
  }: {
    zoom: number
    onCropComplete?: (area: CropArea, pixels: CropArea) => void
  }) {
    useEffect(() => {
      onCropComplete?.(
        { x: 0, y: 0, width: 100, height: 100 },
        { x: 0, y: 0, width: 100, height: 100 },
      )
    }, [onCropComplete])
    return <div data-testid="mock-cropper" data-zoom={zoom.toFixed(2)} />
  },
}))

import { ImageCropDialog } from "./image-crop-dialog"

const hitTest = Object.getOwnPropertyDescriptor(document, "elementFromPoint")

function dispatchPointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  { x, y = 210, pointerType = "mouse", buttons }: { x: number; y?: number; pointerType?: string; buttons: number },
) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    pointerType: { value: pointerType },
    pointerId: { value: 1 },
    isPrimary: { value: true },
    clientX: { value: x },
    clientY: { value: y },
    button: { value: 0 },
    buttons: { value: buttons },
  })
  fireEvent(target, event)
}

function dispatchTouch(
  target: Element,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  x: number,
  y = 210,
) {
  const point = { clientX: x, clientY: y, identifier: 7, target }
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    touches: { value: type === "touchend" || type === "touchcancel" ? [] : [point] },
    changedTouches: { value: [point] },
  })
  fireEvent(target, event)
}

function stubPointerCapture(element: HTMLElement) {
  const captured = new Set<number>()
  const setDesc = Object.getOwnPropertyDescriptor(element, "setPointerCapture")
  const hasDesc = Object.getOwnPropertyDescriptor(element, "hasPointerCapture")
  const relDesc = Object.getOwnPropertyDescriptor(element, "releasePointerCapture")
  Object.defineProperties(element, {
    setPointerCapture: { configurable: true, value: (id: number) => { captured.add(id) } },
    hasPointerCapture: { configurable: true, value: (id: number) => captured.has(id) },
    releasePointerCapture: { configurable: true, value: (id: number) => { captured.delete(id) } },
  })
  return () => {
    for (const [key, desc] of [
      ["setPointerCapture", setDesc],
      ["hasPointerCapture", hasDesc],
      ["releasePointerCapture", relDesc],
    ] as const) {
      if (desc) Object.defineProperty(element, key, desc)
      else Reflect.deleteProperty(element, key)
    }
  }
}

beforeEach(() => {
  isMobile = false
})

afterEach(() => {
  vi.restoreAllMocks()
  if (hitTest) Object.defineProperty(document, "elementFromPoint", hitTest)
  else Reflect.deleteProperty(document, "elementFromPoint")
})

describe("ImageCropDialog zoom slider inside overlay Dialog", () => {
  it("drags smoothly via desktop mouse pointer events through the dialog portal and releases dragging state", () => {
    const onCancel = vi.fn()
    render(
      <ImageCropDialog
        imageSrc="blob:crop-source"
        originalFileName="avatar.png"
        maskShape="circle"
        onCancel={onCancel}
        onCropped={vi.fn()}
      />,
    )

    const slider = document.querySelector<HTMLElement>('[data-slot="slider"]')!
    const control = document.querySelector<HTMLElement>('[data-slot="slider-control"]')!
    const track = document.querySelector<HTMLElement>('[data-slot="slider-track"]')!
    const thumb = document.querySelector<HTMLElement>('[data-slot="slider-thumb"]')!
    const input = screen.getByRole("slider")

    const restoreControl = mockElementGeometry(control, { left: 100, right: 300, top: 200, bottom: 220, width: 200, height: 20 })
    const restoreTrack = mockElementGeometry(track, { left: 100, right: 300, top: 207, bottom: 213, width: 200, height: 6 })
    const restoreThumb = mockElementGeometry(thumb, { left: 92, right: 108, top: 202, bottom: 218, width: 16, height: 16 })
    const restoreCapture = stubPointerCapture(control)

    try {
      expect(input).toHaveValue("1")
      expect(screen.getByTestId("mock-cropper")).toHaveAttribute("data-zoom", "1.00")

      dispatchPointer(thumb, "pointerdown", { x: 100, buttons: 1 })
      expect(slider).toHaveAttribute("data-dragging")

      dispatchPointer(control, "pointermove", { x: 200, buttons: 1 })
      expect(Number(input.getAttribute("aria-valuenow") ?? (input as HTMLInputElement).value)).toBeCloseTo(2, 1)
      expect(Number(screen.getByTestId("mock-cropper").getAttribute("data-zoom"))).toBeCloseTo(2, 1)

      dispatchPointer(control, "pointermove", { x: 250, buttons: 1 })
      expect(Number(screen.getByTestId("mock-cropper").getAttribute("data-zoom"))).toBeCloseTo(2.5, 1)

      dispatchPointer(control, "pointerup", { x: 250, buttons: 0 })
      expect(slider).not.toHaveAttribute("data-dragging")

      dispatchPointer(control, "pointermove", { x: 120, buttons: 0 })
      expect(Number(screen.getByTestId("mock-cropper").getAttribute("data-zoom"))).toBeCloseTo(2.5, 1)
      expect(onCancel).not.toHaveBeenCalled()
    } finally {
      restoreCapture()
      restoreThumb()
      restoreTrack()
      restoreControl()
    }
  })

  it("drags smoothly via mobile touch events without triggering drawer swipe-dismiss", () => {
    isMobile = true
    const onCancel = vi.fn()
    render(
      <ImageCropDialog
        imageSrc="blob:crop-source"
        originalFileName="icon.png"
        maskShape="square"
        onCancel={onCancel}
        onCropped={vi.fn()}
      />,
    )

    const viewport = document.querySelector<HTMLElement>('[data-swipe-viewport="overlay"]')!
    const popup = document.querySelector<HTMLElement>('[data-slot="dialog-content"]')!
    const slider = document.querySelector<HTMLElement>('[data-slot="slider"]')!
    const control = document.querySelector<HTMLElement>('[data-slot="slider-control"]')!
    const track = document.querySelector<HTMLElement>('[data-slot="slider-track"]')!
    const thumb = document.querySelector<HTMLElement>('[data-slot="slider-thumb"]')!

    expect(slider).toHaveAttribute("data-base-ui-swipe-ignore", "")
    for (const part of [slider, control, track, thumb]) {
      expect(canStartSwipe({ target: part, root: viewport, x: 40, y: 210, enabled: true, kind: "overlay", pointerType: "touch" })).toBe(false)
    }

    const restorePopup = mockElementGeometry(popup, { width: 390, height: 600, offsetWidth: 390, offsetHeight: 600, clientWidth: 390, clientHeight: 600 })
    const restoreControl = mockElementGeometry(control, { left: 40, right: 240, top: 200, bottom: 220, width: 200, height: 20 })
    const restoreTrack = mockElementGeometry(track, { left: 40, right: 240, top: 207, bottom: 213, width: 200, height: 6 })
    const restoreThumb = mockElementGeometry(thumb, { left: 32, right: 48, top: 202, bottom: 218, width: 16, height: 16 })
    const restoreCapture = stubPointerCapture(control)
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => thumb })

    try {
      dispatchPointer(thumb, "pointerdown", { x: 40, pointerType: "touch", buttons: 1 })
      dispatchTouch(thumb, "touchstart", 40)
      dispatchTouch(thumb, "touchmove", 140)
      expect(Number(screen.getByTestId("mock-cropper").getAttribute("data-zoom"))).toBeCloseTo(2, 1)
      expect(popup).not.toHaveAttribute("data-swiping")

      dispatchTouch(thumb, "touchmove", 240)
      expect(Number(screen.getByTestId("mock-cropper").getAttribute("data-zoom"))).toBeCloseTo(3, 1)
      expect(popup).not.toHaveAttribute("data-swiping")

      dispatchTouch(thumb, "touchend", 240)
      dispatchPointer(control, "pointerup", { x: 240, pointerType: "touch", buttons: 0 })

      expect(slider).not.toHaveAttribute("data-dragging")
      expect(popup).toHaveAttribute("data-open")
      expect(popup).not.toHaveAttribute("data-swiping")
      expect(onCancel).not.toHaveBeenCalled()
    } finally {
      restoreCapture()
      restoreThumb()
      restoreTrack()
      restoreControl()
      restorePopup()
    }
  })

  it("allows mobile touch dragging inside the cropper region to reach document touch listeners", () => {
    isMobile = true
    const observed: string[] = []
    const onTouch = (event: Event) => { observed.push(event.type) }
    document.addEventListener("touchmove", onTouch)
    document.addEventListener("touchend", onTouch)

    try {
      render(
        <ImageCropDialog
          imageSrc="blob:crop-source"
          originalFileName="icon.png"
          maskShape="square"
          onCancel={vi.fn()}
          onCropped={vi.fn()}
        />,
      )

      const cropper = screen.getByTestId("mock-cropper")
      dispatchTouch(cropper, "touchstart", 80, 120)
      dispatchTouch(cropper, "touchmove", 180, 120)
      dispatchTouch(cropper, "touchend", 180, 120)

      expect(observed).toEqual(["touchmove", "touchend"])
    } finally {
      document.removeEventListener("touchmove", onTouch)
      document.removeEventListener("touchend", onTouch)
    }
  })

  it("closes the dialog when Cancel is clicked", () => {
    render(
      <ImageCropDialog
        imageSrc="blob:crop-source"
        originalFileName="avatar.png"
        maskShape="circle"
        onCancel={vi.fn()}
        onCropped={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    const popup = document.querySelector<HTMLElement>('[data-slot="dialog-content"]')
    expect(popup === null || !popup.hasAttribute("data-open")).toBe(true)
  })

  it("toasts localized error copy when blob creation returns null or rejects", async () => {
    const toastErrorSpy = vi.spyOn(toast, "error").mockImplementation(() => "")
    const blobSpy = vi.spyOn(imageCrop, "getCroppedIconBlob")
    setLocale("zh-CN", { reload: false })
    try {
      const view = render(
        <ImageCropDialog
          imageSrc="blob:crop-source"
          originalFileName="avatar.png"
          maskShape="circle"
          onCancel={vi.fn()}
          onCropped={vi.fn()}
        />,
      )
      const saveBtn = view.getByRole("button", { name: m.tools_codex_save_prefix().trim() })

      blobSpy.mockResolvedValueOnce(null)
      fireEvent.click(saveBtn)
      await waitFor(() => {
        expect(toastErrorSpy).toHaveBeenCalledWith(m.community_shell_image_crop_failed())
      })

      toastErrorSpy.mockClear()
      blobSpy.mockRejectedValueOnce("non-error")
      fireEvent.click(saveBtn)
      await waitFor(() => {
        expect(toastErrorSpy).toHaveBeenCalledWith(m.community_shell_image_crop_failed())
      })
      view.unmount()
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
