import { describe, expect, it, vi } from "vitest"
import { useState } from "react"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { characterCountLevel } from "./character-counter"
import { InputWithCounter } from "./input-with-counter"
import { TextareaWithCounter } from "./textarea-with-counter"

function ControlledInput({ initial, max, onOverLimitChange }: { initial: string; max: number; onOverLimitChange?: (over: boolean) => void }) {
  const [value, setValue] = useState(initial)
  return <InputWithCounter label="Nickname" value={value} onChange={setValue} maxLength={max} onOverLimitChange={onOverLimitChange} />
}

function ControlledTextarea({ initial, max }: { initial: string; max: number }) {
  const [value, setValue] = useState(initial)
  return <TextareaWithCounter label="Description" value={value} onChange={setValue} maxLength={max} />
}

describe("character counter levels", () => {
  it("is muted below 90%, warning from 90% and destructive at or over the limit", () => {
    expect(characterCountLevel(8, 10)).toBe("ok")
    expect(characterCountLevel(9, 10)).toBe("near")
    expect(characterCountLevel(10, 10)).toBe("full")
    expect(characterCountLevel(12, 10)).toBe("full")
  })
})

describe("InputWithCounter", () => {
  it("shows the live count and keeps pasted text over the limit instead of truncating it", () => {
    const onOverLimitChange = vi.fn()
    render(<ControlledInput initial="" max={10} onOverLimitChange={onOverLimitChange} />)
    const input = screen.getByLabelText("Nickname") as HTMLInputElement
    expect(input.hasAttribute("maxlength")).toBe(false)
    expect(screen.getByText("0 / 10", { exact: false })).toBeTruthy()

    fireEvent.change(input, { target: { value: "twelve chars" } })

    expect(input.value).toBe("twelve chars")
    const counter = document.querySelector("[data-slot=character-counter]")!
    expect(counter.textContent).toContain("12 / 10")
    expect(counter.getAttribute("data-level")).toBe("full")
    expect(input.getAttribute("aria-invalid")).toBe("true")
    expect(input.getAttribute("aria-describedby")).toContain(counter.id)
    expect(onOverLimitChange).toHaveBeenLastCalledWith(true)

    fireEvent.change(input, { target: { value: "short" } })
    expect(onOverLimitChange).toHaveBeenLastCalledWith(false)
    expect(input.hasAttribute("aria-invalid")).toBe(false)
  })
})

describe("TextareaWithCounter", () => {
  it("warns near the limit without marking the field invalid", () => {
    render(<ControlledTextarea initial="" max={20} />)
    const textarea = screen.getByLabelText("Description")
    fireEvent.change(textarea, { target: { value: "x".repeat(18) } })
    const counter = document.querySelector("[data-slot=character-counter]")!
    expect(counter.textContent).toContain("18 / 20")
    expect(counter.getAttribute("data-level")).toBe("near")
    expect(textarea.hasAttribute("aria-invalid")).toBe(false)
  })
})
