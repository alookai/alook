import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { expect, it, vi } from "vitest"
import { businessSchemaLifecycle } from "@/lib/business-schema-lifecycle"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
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

    // Never renders scattered document-update Reload buttons inside message bubbles even when availableBuildId is set
    await act(async () => {
      businessSchemaLifecycle.setState(s => ({ ...s, availableBuildId: "build-formatting-next" }))
    })
    expect(view.queryByRole("button", { name: "Reload" })).toBeNull()
    expect(view.getByRole("button", { name: "Retry formatting" })).toBeVisible()
    await act(async () => {
      businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    })

    vi.doUnmock("./message-body-full")
    fireEvent.click(view.getByRole("button", { name: "Retry formatting" }))
    await waitFor(() => expect(view.container.querySelector(".katex")).not.toBeNull())
    expect(view.queryByRole("alert")).toBeNull()
    expect(view.getByText("Neighbor")).toBeVisible()
  } finally {
    businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
    vi.doUnmock("./message-body-full")
  }
})

it("shows slow-loading formatting status while full Markdown plugins are pending", async () => {
  vi.useFakeTimers()
  vi.resetModules()
  vi.doMock("./message-body-full", () => new Promise(() => {}))
  try {
    const { MessageBody: FreshMessageBody } = await import("./message-body")
    const view = render(<FreshMessageBody text={"$$x^2$$"} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(view.getByRole("status")).toHaveTextContent("Still loading formatting…")
    view.unmount()
  } finally {
    vi.doUnmock("./message-body-full")
    vi.useRealTimers()
  }
})
