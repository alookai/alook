import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { AutoResizeTextarea } from "./auto-resize-textarea"

describe("AutoResizeTextarea IME & single-reflow hygiene", () => {
  it("skips scrollHeight reflow during IME composition and runs once per committed change", () => {
    const scrollHeightSpy = vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockReturnValue(64)
    try {
      function Controlled() {
        const [value, setValue] = useState("")
        return <AutoResizeTextarea aria-label="Prompt" value={value} onChange={(e) => setValue(e.target.value)} />
      }
      const view = render(<Controlled />)
      const textarea = view.getByLabelText("Prompt") as HTMLTextAreaElement
      scrollHeightSpy.mockClear()

      // Controlled non-IME change triggers only 1 reflow (effect), not 2 (onChange + effect).
      act(() => { fireEvent.change(textarea, { target: { value: "hello" } }) })
      expect(scrollHeightSpy).toHaveBeenCalledTimes(1)

      // IME composition updates trigger 0 reflows until compositionend.
      scrollHeightSpy.mockClear()
      act(() => {
        fireEvent.compositionStart(textarea)
        fireEvent.change(textarea, { target: { value: "hello ni" } })
        fireEvent.change(textarea, { target: { value: "hello nihao" } })
      })
      expect(scrollHeightSpy).not.toHaveBeenCalled()

      act(() => {
        fireEvent.compositionEnd(textarea)
      })
      expect(scrollHeightSpy).toHaveBeenCalledTimes(1)

      // Abrupt blur mid-composition resets composing state and resizes cleanly.
      scrollHeightSpy.mockClear()
      act(() => {
        fireEvent.compositionStart(textarea)
        fireEvent.change(textarea, { target: { value: "abrupt blur" } })
      })
      expect(scrollHeightSpy).not.toHaveBeenCalled()
      act(() => {
        fireEvent.blur(textarea)
      })
      expect(scrollHeightSpy).toHaveBeenCalledTimes(1)
      scrollHeightSpy.mockClear()
      act(() => {
        fireEvent.change(textarea, { target: { value: "after blur" } })
      })
      expect(scrollHeightSpy).toHaveBeenCalledTimes(1)
      view.unmount()
    } finally {
      scrollHeightSpy.mockRestore()
    }
  })

  it("resizes uncontrolled textarea on non-composing change", () => {
    const scrollHeightSpy = vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockReturnValue(80)
    try {
      const view = render(<AutoResizeTextarea aria-label="Uncontrolled" defaultValue="" />)
      const textarea = view.getByLabelText("Uncontrolled") as HTMLTextAreaElement
      scrollHeightSpy.mockClear()
      act(() => { fireEvent.change(textarea, { target: { value: "line1\nline2" } }) })
      expect(scrollHeightSpy).toHaveBeenCalledTimes(1)
      expect(textarea.style.height).toBe("80px")
      view.unmount()
    } finally {
      scrollHeightSpy.mockRestore()
    }
  })
})
