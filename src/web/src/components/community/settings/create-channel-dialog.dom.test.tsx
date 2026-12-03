import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@/test/react-dom-harness"
import { MAX_CHANNEL_NAME_LENGTH } from "@ameyateams/shared"
import { CreateChannelDialog } from "./create-channel-dialog"

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }))

describe("CreateChannelDialog name limit", () => {
  it("counts the channel name and blocks creating over the limit", async () => {
    const onCreate = vi.fn()
    render(<CreateChannelDialog category="" onClose={() => {}} onCreate={onCreate} />)
    const input = await screen.findByLabelText("Channel name")

    fireEvent.change(input, { target: { value: "c".repeat(MAX_CHANNEL_NAME_LENGTH + 1) } })
    expect(screen.getByText(`${MAX_CHANNEL_NAME_LENGTH + 1} / ${MAX_CHANNEL_NAME_LENGTH}`, { exact: false })).toBeInTheDocument()
    expect(input).toHaveAttribute("aria-invalid", "true")
    const submit = screen.getByTestId("community-create-channel-submit")
    expect(submit).toBeDisabled()
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onCreate).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: "release-notes" } })
    expect(submit).not.toBeDisabled()
    fireEvent.click(submit)
    expect(onCreate).toHaveBeenCalledWith({ name: "release-notes", type: "text" })
  })
})
