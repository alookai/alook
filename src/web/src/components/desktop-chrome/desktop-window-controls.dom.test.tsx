import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { DesktopWindowControls } from "./desktop-window-controls"

describe("DesktopWindowControls", () => {
  it("invokes windowActions and reflects native maximizeButtonState", () => {
    const minimize = vi.fn(async () => {})
    const toggleMaximize = vi.fn(async () => {})
    const close = vi.fn(async () => {})
    const reportMaximizeButtonRect = vi.fn()

    const view = render(
      <DesktopWindowControls
        isMaximized={false}
        supportsSnapHover={true}
        maximizeButtonState="hover"
        windowActions={{ minimize, toggleMaximize, close, reportMaximizeButtonRect }}
      />,
    )

    const maxBtn = view.getByTestId("desktop-window-maximize")
    expect(maxBtn).toHaveAttribute("data-native-state", "hover")

    fireEvent.click(view.getByTestId("desktop-window-minimize"))
    fireEvent.click(maxBtn)
    fireEvent.click(view.getByTestId("desktop-window-close"))

    expect(minimize).toHaveBeenCalledTimes(1)
    expect(toggleMaximize).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it("reports raw CSS-px maximize rect when supportsSnapHover is active and clears to null when an overlay opens or on unmount", async () => {
    const reportMaximizeButtonRect = vi.fn()
    const view = render(
      <DesktopWindowControls
        isMaximized={false}
        supportsSnapHover={true}
        maximizeButtonState="idle"
        windowActions={{
          minimize: async () => {},
          toggleMaximize: async () => {},
          close: async () => {},
          reportMaximizeButtonRect,
        }}
      />,
    )

    const maxBtn = view.getByTestId("desktop-window-maximize")
    vi.spyOn(maxBtn, "getBoundingClientRect").mockReturnValue({
      x: 1108,
      y: 0,
      width: 46,
      height: 38,
      top: 0,
      right: 1154,
      bottom: 38,
      left: 1108,
      toJSON: () => ({}),
    } as DOMRect)

    act(() => {
      window.dispatchEvent(new Event("resize"))
    })
    expect(reportMaximizeButtonRect).toHaveBeenLastCalledWith({
      x: 1108,
      y: 0,
      width: 46,
      height: 38,
    })

    // Opening a modal dialog must immediately report null so HTTRANSPARENT never punches through.
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "dialog")
    document.body.appendChild(dialog)
    await waitFor(() => {
      expect(reportMaximizeButtonRect).toHaveBeenLastCalledWith(null)
    })

    dialog.remove()
    await waitFor(() => {
      expect(reportMaximizeButtonRect).toHaveBeenLastCalledWith({
        x: 1108,
        y: 0,
        width: 46,
        height: 38,
      })
    })

    view.unmount()
    expect(reportMaximizeButtonRect).toHaveBeenLastCalledWith(null)
  })
})
