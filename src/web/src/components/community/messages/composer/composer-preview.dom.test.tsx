import { describe, expect, it } from "vitest"
import { render } from "@/test/react-dom-harness"
import { ComposerPreview } from "./composer-preview"

describe("ComposerPreview", () => {
  it("renders default placeholder copy and supports custom children", () => {
    const defaultView = render(<ComposerPreview />)
    expect(defaultView.getByText("Message /general")).toBeVisible()
    defaultView.unmount()

    const customView = render(
      <ComposerPreview hasText>
        <span>Custom draft</span>
      </ComposerPreview>,
    )
    expect(customView.getByText("Custom draft")).toBeVisible()
    customView.unmount()
  })
})
