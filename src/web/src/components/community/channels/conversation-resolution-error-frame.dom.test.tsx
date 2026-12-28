import { expect, it, vi } from "vitest"
import { fireEvent, render } from "@/test/react-dom-harness"
import { ApiError } from "@/lib/errors"
import { ConversationResolutionErrorFrame } from "./conversation-resolution-error-frame"

it("keeps retry accessible and blocks duplicate requests", () => {
  const onRetry = vi.fn()
  const view = render(<ConversationResolutionErrorFrame retrying={false} onRetry={onRetry} />)
  expect(view.getByRole("alert")).toHaveTextContent("Something went wrong.")
  fireEvent.click(view.getByRole("button", { name: "Retry" }))
  expect(onRetry).toHaveBeenCalledTimes(1)
  view.rerender(<ConversationResolutionErrorFrame retrying onRetry={onRetry} />)
  const pending = view.getByRole("button", { name: "Retrying…" })
  expect(pending).toBeDisabled()
  fireEvent.click(pending)
  expect(onRetry).toHaveBeenCalledTimes(1)
  expect(view.getByRole("alert")).toHaveTextContent("Couldn't load this conversation")
})

it("renders classified ApiError copy and hides raw internal Error messages", () => {
  const blocked = new ApiError("Couldn't connect. Try another network.", 403, undefined, "/api/community/channels", {
    kind: "network_blocked",
    code: "network_blocked",
    retryable: true,
    isJson: false,
    traceId: "cf_ray_1234",
  })
  const view = render(<ConversationResolutionErrorFrame retrying={false} onRetry={vi.fn()} error={blocked} />)
  expect(view.getByRole("alert")).toHaveTextContent("Couldn't connect. Try another network.")
  expect(view.getByRole("alert")).not.toHaveTextContent("Ref:")

  view.rerender(
    <ConversationResolutionErrorFrame
      retrying={false}
      onRetry={vi.fn()}
      error={new Error("SQLITE_BUSY at db.ts:42")}
    />,
  )
  expect(view.getByRole("alert")).toHaveTextContent("Something went wrong.")
  expect(view.getByRole("alert")).not.toHaveTextContent("SQLITE_BUSY")
})
