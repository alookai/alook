import { describe, expect, it } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectTrigger,
  SelectValue,
} from "./select"

describe("Select scroll buttons", () => {
  it("anchors scroll arrows edge-to-edge so the rounded popup clips them cleanly", async () => {
    const host = document.createElement("div")
    document.body.appendChild(host)
    try {
      const view = render(
        <Select open value="a">
          <SelectTrigger aria-label="Example">
            <SelectValue />
          </SelectTrigger>
          <SelectContent portalContainer={host}>
            <SelectScrollUpButton keepMounted />
            <SelectItem value="a">Option A</SelectItem>
            <SelectScrollDownButton keepMounted />
          </SelectContent>
        </Select>,
      )
      await act(async () => {})
      const up = host.querySelector('[data-slot="select-scroll-up-button"]')
      const down = host.querySelector('[data-slot="select-scroll-down-button"]')
      expect(up).toHaveClass("inset-x-0", "top-0")
      expect(down).toHaveClass("inset-x-0", "bottom-0")
      view.unmount()
    } finally {
      host.remove()
    }
  })
})
