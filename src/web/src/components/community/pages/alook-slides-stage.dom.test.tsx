import React from "react"
import { describe, expect, it, vi } from "vitest"
import type { SlideItem } from "@alook/shared/slide-markdown"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { SlideStage } from "./alook-slides-stage"

describe("SlideStage inline editing", () => {
  it("shows plain-language quote and standard placeholders and updates slide body on change", () => {
    const onChangeSlide = vi.fn()
    const standardSlide: SlideItem = {
      layout: "default",
      tone: "surface",
      clicks: false,
      body: "## Agenda\n\n- First point",
    }
    const quoteSlide: SlideItem = {
      layout: "quote",
      tone: "surface",
      clicks: false,
      body: "> Keep it simple",
    }

    const view = render(
      <SlideStage
        slide={standardSlide}
        assetBaseUrl=""
        clickStep={0}
        editable
        onChangeSlide={onChangeSlide}
      />,
    )
    const bodyInput = screen.getByLabelText("Slide content")
    expect(bodyInput).toHaveAttribute("placeholder", "Write text, bullet points, or drop an image…")
    fireEvent.change(bodyInput, { target: { value: "- Updated point" } })
    expect(onChangeSlide).toHaveBeenCalledWith({ body: "## Agenda\n\n- Updated point" })

    view.rerender(
      <SlideStage
        slide={quoteSlide}
        assetBaseUrl=""
        clickStep={0}
        editable
        onChangeSlide={onChangeSlide}
      />,
    )
    const quoteInput = screen.getByLabelText("Slide content")
    expect(quoteInput).toHaveAttribute("placeholder", "Start each line with > (example: > Quote text)")
    fireEvent.change(quoteInput, { target: { value: "> Ship clarity" } })
    expect(onChangeSlide).toHaveBeenCalledWith({ body: "> Ship clarity" })
    view.unmount()
  })
})
