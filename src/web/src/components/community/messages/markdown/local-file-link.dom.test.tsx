import { describe, expect, it, vi, beforeEach } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { LocalFileLinkPill } from "./local-file-link"

const copyTextMock = vi.hoisted(() => vi.fn(async () => true))

vi.mock("@/lib/clipboard", () => ({
  copyTextToClipboard: copyTextMock,
}))

describe("LocalFileLinkPill", () => {
  beforeEach(() => {
    copyTextMock.mockReset()
    copyTextMock.mockResolvedValue(true)
  })

  it("renders accessible copy label, copies path on click, and updates copied labels", async () => {
    const view = render(
      <LocalFileLinkPill data-file-path="/workspace/app/index.ts">index.ts</LocalFileLinkPill>,
    )
    const button = view.getByRole("button", { name: "Copy local file path /workspace/app/index.ts" })
    expect(button).toHaveAttribute("title", "/workspace/app/index.ts")
    expect(button).toHaveTextContent("index.ts")

    await act(async () => {
      fireEvent.click(button)
    })

    expect(copyTextMock).toHaveBeenCalledWith("/workspace/app/index.ts")
    await waitFor(() => {
      expect(button).toHaveAttribute("data-copied", "true")
      expect(button).toHaveAttribute("title", "Copied: /workspace/app/index.ts")
      expect(button).toHaveAttribute("aria-label", "Copied path /workspace/app/index.ts")
    })
    view.unmount()
  })

  it("falls back to generic local file reference label when path is missing", () => {
    const view = render(<LocalFileLinkPill>notes.md</LocalFileLinkPill>)
    const button = view.getByRole("button", { name: "Local file reference" })
    expect(button).not.toHaveAttribute("title")
    fireEvent.click(button)
    expect(copyTextMock).not.toHaveBeenCalled()
    view.unmount()
  })
})
