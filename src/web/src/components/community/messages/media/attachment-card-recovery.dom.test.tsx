import { useState } from "react"
import { expect, it, vi } from "vitest"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { fireEvent } from "@/test/react-dom-harness"
import { CommunityChunkErrorBoundary } from "../../shell/community-chunk-error-boundary"
import { AttachmentCard } from "./attachment-card"

it("keeps video import and render failures local and preserves file actions and the draft", async () => {
  let imports = 0
  let broken = true
  vi.doMock("./video-attachment-block", () => {
    if (++imports === 1) throw new Error("Video module unavailable")
    return {
      VideoAttachmentBlock: function Video() {
        if (broken) throw new TypeError("Invalid player state")
        return <div>Player ready</div>
      },
    }
  })
  function Channel() {
    const [draft, setDraft] = useState("")
    return (
      <CommunityChunkErrorBoundary resetKey="channel">
        <div>Previous message</div>
        <AttachmentCard attachment={{ kind: "file", name: "clip.mp4", contentType: "video/mp4", url: "/clip", size: "42 B", sizeBytes: 42 }} />
        <input aria-label="Composer" value={draft} onChange={event => setDraft(event.target.value)} />
      </CommunityChunkErrorBoundary>
    )
  }
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    const view = render(<Channel />)
    const composer = view.getByRole("textbox")
    fireEvent.change(composer, { target: { value: "Keep this draft" } })
    expect(await view.findByRole("alert")).toHaveTextContent("Couldn't load video")
    expect(view.getByRole("button", { name: /Download clip.mp4/ })).toBeEnabled()
    fireEvent.click(view.getByRole("button", { name: "Try again" }))
    expect(await view.findByRole("alert")).toHaveTextContent("Couldn’t display this content")
    expect(view.getByText("Previous message")).toBeVisible()
    expect(view.getByRole("button", { name: /Download clip.mp4/ })).toBeEnabled()
    broken = false
    fireEvent.click(view.getByRole("button", { name: "Try again" }))
    expect(view.getByText("Player ready")).toBeVisible()
    expect(view.getByRole("textbox")).toBe(composer)
    expect(composer).toHaveValue("Keep this draft")
    expect(imports).toBe(2)
  } finally {
    vi.doUnmock("./video-attachment-block")
    consoleError.mockRestore()
  }
})
