import { expect, it, vi } from "vitest"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { fireEvent, waitFor } from "@/test/react-dom-harness"
import { CommunityChunkErrorBoundary } from "../../shell/community-chunk-error-boundary"
import { MessageBody } from "./message-body"

it("keeps the channel readable and retries failed Markdown formatting in place", async () => {
  vi.doMock("./message-body-full", () => Promise.reject(new Error("Formatting unavailable")))
  try {
    const view = render(
      <CommunityChunkErrorBoundary resetKey="channel">
        <MessageBody text="Neighbor" />
        <MessageBody text={"**Keep this**\n\n$$x^2$$"} />
      </CommunityChunkErrorBoundary>,
    )
    expect(view.container.querySelector('[data-share-pending="true"]')).not.toBeNull()
    await waitFor(() => expect(view.getByRole("alert")).toBeVisible())
    expect(view.getByText("Neighbor")).toBeVisible()
    expect(view.getByText("Keep this")).toBeVisible()
    expect(view.container.textContent).toContain("$$x^2$$")
    expect(view.container.querySelector('[data-share-pending="true"]')).toBeNull()
    vi.doUnmock("./message-body-full")
    fireEvent.click(view.getByRole("button", { name: "Retry formatting" }))
    await waitFor(() => expect(view.container.querySelector(".katex")).not.toBeNull())
    expect(view.queryByRole("alert")).toBeNull()
    expect(view.getByText("Neighbor")).toBeVisible()
  } finally {
    vi.doUnmock("./message-body-full")
  }
})
